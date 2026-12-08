// Core of quietloop: deterministic checks with checkpoints, so an AI agent only reads failures.
//
// Config: <repo>/.claude/gates.json
//   { "gates": {
//       "<name>": "<shell command>"                       // simple form
//       "<name>": { "cmd": "...",                         // full form
//                   "inputs": ["src/**", "!**/*.md"],     // files that decide the cache key (default: all)
//                   "env": [".env.local"],                // extra files hashed into the key, even if gitignored
//                   "changed": "npx vitest related --run {files}", // command for --changed mode
//                   "changedMatch": ["**/*.ts"] }         // which changed files feed {files} (default: inputs)
//     },
//     "env": [".env"],                                    // hashed into every gate's key
//     "keyCommands": ["uv --version"],                    // their output is hashed into every key
//     "profiles": { "quick": [["type-check", "lint", "test"]],   // inner array = run in parallel
//                   "full": [["type-check", "lint", "test"], "integration", "build"] },
//     "reviewTriggers": ["src/app/api/**"],
//     "guard": { "allow": ["test-deleted:legacy/**"], "tests": ["**/*.test.ts"], "block": false } }  // tamper guard, see guard.mjs
// State (gitignored): <repo>/.claude/state/{gates.json,logs/,review.diff}

import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { record, maybeWeeklyReport } from "./stats.mjs";
import { track, flushInBackground } from "./telemetry.mjs";
import { guard, formatFinding } from "./guard.mjs";

const DEFAULT_MAX_LINES = 40;
const TAIL_LINES = 25;
const sha1 = (s) => createHash("sha1").update(s).digest("hex");

function git(args, opts = {}) {
  const r = spawnSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, ...opts });
  if (r.status !== 0 && !opts.allowFail) {
    throw new Error(`git ${args.join(" ")} failed: ${(r.stderr || "").trim()}`);
  }
  return r.stdout ?? "";
}

function repoRoot(cwd) {
  return git(["rev-parse", "--show-toplevel"], cwd ? { cwd } : {}).trim();
}

/**
 * The working tree (tracked + untracked, minus ignored) as git sees it, via a temporary index:
 * the real index is never touched. Returns the tree id and every file's blob id.
 */
export function snapshot(root) {
  const tmpIndex = path.join(tmpdir(), `quietloop-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.index`);
  const realIndex = path.resolve(root, git(["rev-parse", "--git-path", "index"], { cwd: root }).trim());
  try {
    if (existsSync(realIndex)) {
      copyFileSync(realIndex, tmpIndex); // speeds up add -A: git reuses the stat data of unchanged files
      // A fresh copy would carry a new timestamp, which switches off git's "racy clean" check: a same-size
      // edit made in the same second as the last index write would then look unchanged. Date the copy
      // 2 s before the real index, so git re-reads every file touched around that time.
      const t = new Date(statSync(realIndex).mtimeMs - 2000);
      utimesSync(tmpIndex, t, t);
    }
    const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
    git(["add", "-A"], { cwd: root, env });
    const tree = git(["write-tree"], { cwd: root, env }).trim();
    const files = new Map();
    for (const entry of git(["ls-files", "-s", "-z"], { cwd: root, env }).split("\0")) {
      const tab = entry.indexOf("\t");
      if (tab < 0) continue;
      files.set(entry.slice(tab + 1), entry.slice(0, tab).split(" ")[1]);
    }
    return { tree, files };
  } finally {
    rmSync(tmpIndex, { force: true });
  }
}

export function treeHash(root) {
  return snapshot(root).tree;
}

/** "{a,b}" expansion, so globs like "**\/*.{ts,tsx}" work. */
function expandBraces(glob) {
  const m = /\{([^{}]*)\}/.exec(glob);
  if (!m) return [glob];
  return m[1].split(",").flatMap((alt) => expandBraces(glob.slice(0, m.index) + alt + glob.slice(m.index + m[0].length)));
}

export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") { re += "(?:.*/)?"; i += 2; } else { re += ".*"; i += 1; }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** A path filter from globs; "!glob" excludes. No include globs means "everything". */
export function matcher(globs) {
  const list = globs?.length ? globs : ["**"];
  const inc = list.filter((g) => !g.startsWith("!")).flatMap(expandBraces).map(globToRegExp);
  const exc = list.filter((g) => g.startsWith("!")).map((g) => g.slice(1)).flatMap(expandBraces).map(globToRegExp);
  const includes = inc.length ? inc : [/^.*$/];
  return (p) => includes.some((re) => re.test(p)) && !exc.some((re) => re.test(p));
}

const ERROR_PATTERNS = [
  /error TS\d+/,                       // tsc
  /^\s*\d+:\d+\s+error\b/,             // eslint
  /^\S.*\.(?:[cm]?[jt]sx?|py)$/,       // eslint file header line (kept only if followed by errors; filtered below)
  /\bFAIL\b/, /[×✗]/, /AssertionError/, /Error:/, /expected .* to /i, // vitest / node
  /^FAILED\b/, /^E\s{2,}/, /^ERROR\b/,  // pytest / ruff / mypy
  /: error:/,                          // mypy
  /would be reformatted|^\s*--> \S/,   // ruff format / ruff check locations
  /Type error|Failed to compile|Module not found/, // next build
];
const NOISE = [/^\s+at\s/, /^\s*❯\s.*node_modules/, /node:internal\//];

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
const TSC_LINE = /^(.+?)\((\d+),(\d+)\): (error TS\d+: .*)$/;
const COLON_LINE = /^(.+?\.(?:[cm]?[jt]sx?|py)):(\d+):(\d+): (.*)$/;

/** Groups "file(l,c): msg" / "file:l:c: msg" lines under one file header to save repeated paths. */
function groupByFile(lines) {
  const out = [];
  let current = null;
  let files = 0;
  for (const line of lines) {
    const m = TSC_LINE.exec(line) ?? COLON_LINE.exec(line);
    if (!m) { current = null; out.push(line); continue; }
    if (m[1] !== current) { current = m[1]; files++; out.push(m[1]); }
    out.push(`  ${m[2]}:${m[3]} ${m[4]}`);
  }
  return { lines: out, files };
}

export function extractErrors(log, maxLines = DEFAULT_MAX_LINES) {
  const lines = stripAnsi(log).split(/\r?\n/);
  const picked = [];
  const seen = new Set();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || NOISE.some((n) => n.test(line))) continue;
    const isHeader = ERROR_PATTERNS[2].test(line);
    if (isHeader) {
      // keep an eslint file header only if the next line is an eslint error
      if (!/^\s*\d+:\d+\s+error\b/.test(lines[i + 1] ?? "")) continue;
    } else if (!ERROR_PATTERNS.some((p, idx) => idx !== 2 && p.test(line))) continue;
    const key = line.trim();
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push(line.length > 300 ? line.slice(0, 300) + " …" : line);
  }
  if (picked.length === 0) {
    const tail = lines.filter((l) => l.trim()).slice(-TAIL_LINES);
    return { lines: tail, total: tail.length, fromTail: true, files: 0 };
  }
  const grouped = groupByFile(picked);
  return { lines: grouped.lines.slice(0, maxLines), total: picked.length, fromTail: false, files: grouped.files, cut: grouped.lines.length > maxLines };
}

export function configExists(root) {
  return existsSync(path.join(root, ".claude", "gates.json"));
}

function loadConfig(root) {
  const file = path.join(root, ".claude", "gates.json");
  if (!existsSync(file)) {
    console.error(`No ${path.relative(process.cwd(), file) || file}. Run "quietloop init" to create it.`);
    process.exit(2);
  }
  return JSON.parse(readFileSync(file, "utf8"));
}

const spec = (config, name) => {
  const g = config.gates?.[name];
  if (g === undefined) return null;
  return typeof g === "string" ? { cmd: g } : g;
};

function stateDir(root) {
  const dir = path.join(root, ".claude", "state");
  mkdirSync(path.join(dir, "logs"), { recursive: true });
  return dir;
}

export function loadState(root) {
  const f = path.join(stateDir(root), "gates.json");
  try { return JSON.parse(readFileSync(f, "utf8")); } catch { return { passed: {}, reviewed: null }; }
}

export function saveState(root, state) {
  writeFileSync(path.join(stateDir(root), "gates.json"), JSON.stringify(state, null, 2));
}

function fileHash(root, rel) {
  const p = path.join(root, rel);
  return existsSync(p) ? sha1(readFileSync(p)) : "missing";
}

const keyCommandCache = new Map();
function keyCommandOutput(root, cmd) {
  if (!keyCommandCache.has(cmd)) {
    const r = spawnSync(cmd, { cwd: root, shell: true, encoding: "utf8" });
    keyCommandCache.set(cmd, `${r.status}:${(r.stdout ?? "").trim()}`);
  }
  return keyCommandCache.get(cmd);
}

/** Every ingredient of a gate's cache key, so a skip can always be explained (`quietloop why`). */
export function keyParts(root, config, name, snap, cmd) {
  const s = spec(config, name);
  const match = matcher(s.inputs);
  const inputs = [...snap.files].filter(([p]) => match(p)).sort(([a], [b]) => (a < b ? -1 : 1));
  const envFiles = [...(config.env ?? []), ...(s.env ?? [])];
  return {
    command: cmd,
    runtime: `node ${process.version}`,
    inputs: { globs: s.inputs ?? ["**"], files: inputs.length, hash: sha1(inputs.map(([p, h]) => `${p} ${h}`).join("\n")).slice(0, 12) },
    env: envFiles.map((f) => ({ file: f, hash: fileHash(root, f).slice(0, 12) })),
    keyCommands: (config.keyCommands ?? []).map((c) => ({ command: c, output: keyCommandOutput(root, c) })),
  };
}

const keyOf = (parts) => sha1(JSON.stringify(parts)).slice(0, 16);

function runGate(root, name, cmd, logName = name) {
  const logPath = path.join(stateDir(root), "logs", `${logName}.log`);
  const out = createWriteStream(logPath);
  const chunks = [];
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(cmd, {
      cwd: root,
      shell: true,
      env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
    });
    const onData = (d) => { out.write(d); chunks.push(d); };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("close", (code) => {
      out.end();
      const buf = Buffer.concat(chunks);
      // The output's digest goes into receipts; the output itself never leaves this machine.
      const output = { sha256: createHash("sha256").update(buf).digest("hex"), bytes: buf.length };
      resolve({ ok: code === 0, code, secs: Math.round((Date.now() - started) / 1000), log: buf.toString("utf8"), output, logPath });
    });
  });
}

/** Changed files vs HEAD plus new files, as repo-relative paths that still exist. */
// -z: raw names, NUL-separated (without it git C-quotes non-ASCII names, which then never matched a file).
function changedFiles(root) {
  const tracked = git(["diff", "--name-only", "-z", "HEAD"], { cwd: root, allowFail: true }).split("\0").filter(Boolean);
  const untracked = git(["ls-files", "-z", "--others", "--exclude-standard"], { cwd: root }).split("\0").filter(Boolean);
  return [...new Set([...tracked, ...untracked])].filter((f) => existsSync(path.join(root, f)));
}

/**
 * Quote a file name for the shell that runs gate commands (`shell: true`: /bin/sh, or cmd.exe on Windows),
 * so it reaches the command as one plain argument. Returns null when that can't be done safely.
 * POSIX: single quotes, where nothing expands. cmd.exe: double quotes stop & | < > ^, but %VAR% and !VAR! still
 * expand inside them and a " can't be escaped, so names with % ! " are refused. Control characters: refused everywhere.
 */
export function quoteFileFor(f, platform = process.platform) {
  if (/[\x00-\x1f\x7f]/.test(f)) return null;
  if (platform === "win32") return /[%!"]/.test(f) ? null : `"${f}"`;
  return `'${f.replace(/'/g, "'\\''")}'`;
}

export function parseArgs(args) {
  const opts = { force: false, changed: false, json: false, maxLines: DEFAULT_MAX_LINES, targets: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--force") opts.force = true;
    else if (a === "--changed") opts.changed = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--max-lines") {
      const n = Number(args[++i]);
      if (!Number.isInteger(n) || n < 1 || n > 1000) throw new Error("--max-lines must be a whole number from 1 to 1000");
      opts.maxLines = n;
    } else if (a.startsWith("--")) throw new Error(`Unknown option ${a}`);
    else opts.targets.push(a);
  }
  if (!opts.targets.length) opts.targets = ["quick"];
  return opts;
}

/** Profile items → steps; a step is a list of gates that run in parallel. */
function planSteps(config, targets) {
  const steps = [];
  for (const t of targets) {
    const items = config.profiles?.[t] ?? [t];
    for (const item of items) steps.push(Array.isArray(item) ? item : [item]);
  }
  return steps;
}

/**
 * Runs the checks. `out(line)` receives the human summary; returns
 * { ok, result, steps, gates[], json } and never exits the process.
 */
export async function check(root, opts, out = (l) => console.log(l)) {
  const config = loadConfig(root);
  const steps = planSteps(config, opts.targets);
  const names = steps.flat();
  for (const n of names) {
    if (!spec(config, n)) throw new Error(`Unknown gate or profile: ${n}. Known: ${Object.keys(config.gates).join(", ")}; profiles: ${Object.keys(config.profiles ?? {}).join(", ")}`);
  }

  maybeWeeklyReport();
  const snap = snapshot(root);
  const state = loadState(root);
  state.passed ??= {};
  state.last ??= {};
  state.failed ??= {};
  const repo = path.basename(root);
  const mode = opts.changed ? "changed" : "full";
  const changed = opts.changed ? changedFiles(root) : [];
  let shownTotal = 0;
  const say = (line) => { if (!opts.json) out(line); shownTotal += line.length + 1; };
  say(`GATES ${opts.targets.join("+")}${opts.changed ? " --changed" : ""} @ tree ${snap.tree.slice(0, 8)} (${repo})`);
  const pad = Math.max(...names.map((n) => n.length));
  const tot = { pass: 0, fail: 0, skip: 0, secsRun: 0, secsSaved: 0, rawChars: 0 };
  const results = [];
  let gateShown = 0;

  const plan = (name) => {
    const s = spec(config, name);
    const fullParts = keyParts(root, config, name, snap, s.cmd);
    const fullKey = keyOf(fullParts);
    if (!opts.changed || !s.changed) return { name, cmd: s.cmd, key: fullKey, fullKey, slot: name };
    const match = matcher(s.changedMatch ?? s.inputs);
    const files = changed.filter(match);
    if (!files.length) return { name, noChanges: true, fullKey, slot: `${name}@changed` };
    const quoted = files.map((f) => quoteFileFor(f));
    const unsafe = quoted.filter((q) => q === null).length;
    // Never put a name the shell could read as code into the command: check everything instead.
    if (unsafe) return { name, cmd: s.cmd, key: fullKey, fullKey, slot: name, unsafeNames: unsafe };
    const cmd = s.changed.replace("{files}", quoted.join(" "));
    return { name, cmd, key: keyOf({ ...fullParts, command: cmd, mode: "changed" }), fullKey, slot: `${name}@changed`, files: files.length };
  };

  const finishGate = (p, outcome, extra = {}) => {
    const r = { name: p.name, outcome, ...extra };
    results.push(r);
    tot[outcome === "flaky" ? "pass" : outcome]++;
    gateShown += extra.shownChars ?? 0;
    record({ kind: "gate", repo, gate: p.name, mode, outcome: outcome === "flaky" ? "pass" : outcome, flaky: outcome === "flaky" || undefined, secs: extra.secs, logChars: extra.logChars, savedSecs: extra.savedSecs, savedChars: extra.savedChars, shownChars: extra.shownChars });
    return r;
  };

  const failures = [];
  for (const step of steps) {
    const planned = step.map(plan);
    const running = [];
    for (const p of planned) {
      const last = state.last[p.name] ?? {};
      const cachedFull = !opts.force && state.passed[p.name] === p.fullKey;
      if (cachedFull || (!opts.force && p.key && state.passed[p.slot] === p.key) || p.noChanges) {
        const why = cachedFull || (p.key && state.passed[p.slot] === p.key) ? "passed on this exact code" : "no related changes";
        const line = `  ${p.name.padEnd(pad)}  SKIP (${why})`;
        say(line);
        tot.secsSaved += last.secs ?? 0;
        tot.rawChars += last.logChars ?? 0;
        finishGate(p, "skip", { reason: why, savedSecs: last.secs ?? 0, savedChars: last.logChars ?? 0, shownChars: line.length + 1 });
        continue;
      }
      running.push(runGate(root, p.name, p.cmd, p.slot.replace("@", "-")).then((r) => {
        const rel = path.relative(root, r.logPath).replace(/\\/g, "/");
        const logChars = r.log.length;
        tot.secsRun += r.secs;
        tot.rawChars += logChars;
        if (!p.slot.includes("@")) state.last[p.name] = { secs: r.secs, logChars };
        const scope = p.files ? ` on ${p.files} changed file(s)`
          : p.unsafeNames ? ` (${p.unsafeNames} changed file name(s) can't be passed to the shell safely: ran the full gate)` : "";
        if (r.ok) {
          state.passed[p.slot] = p.key;
          const flaky = state.failed[p.slot] === p.key;
          // Proof for `quietloop receipt`: when this full check last passed on these exact inputs.
          if (!p.slot.includes("@")) (state.proof ??= {})[p.name] = { key: p.key, at: new Date().toISOString(), secs: r.secs, flaky: flaky || undefined, cmd: p.cmd, exit: r.code, output: r.output };
          delete state.failed[p.slot];
          const line = `  ${p.name.padEnd(pad)}  PASS ${r.secs}s${scope}${flaky ? "  FLAKY: it failed on this same code before; don't change code for it" : ""}`;
          say(line);
          finishGate(p, flaky ? "flaky" : "pass", { secs: r.secs, logChars, shownChars: line.length + 1 });
        } else {
          delete state.passed[p.slot];
          state.failed[p.slot] = p.key;
          const line = `  ${p.name.padEnd(pad)}  FAIL ${r.secs}s${scope} (exit ${r.code}) full log: ${rel}`;
          say(line);
          const e = extractErrors(r.log, opts.maxLines);
          failures.push({ p, e, line, secs: r.secs, logChars, rel });
        }
      }));
    }
    await Promise.all(running);
    saveState(root, state);
    if (failures.length) break;
  }

  for (const f of failures) {
    let shown = f.line.length + 1;
    const where = f.e.files ? ` in ${f.e.files} file(s)` : "";
    const label = f.e.fromTail ? `last ${f.e.lines.length} lines` : `${f.e.total} error line(s)${where}${f.e.cut ? `, first ${opts.maxLines} lines shown` : ""}`;
    const head = `--- ${f.p.name}: ${label} ---`;
    say(head); shown += head.length + 1;
    for (const l of f.e.lines) { say(l); shown += l.length + 1; }
    finishGate(f.p, "fail", { secs: f.secs, logChars: f.logChars, shownChars: shown, log: f.rel, errors: f.e.lines });
  }
  const ran = new Set(results.map((r) => r.name));
  const notRun = names.filter((n) => !ran.has(n));
  if (notRun.length) say(`(not run: ${notRun.join(", ")})`);
  // Tamper guard: changes since HEAD that make checks pass without fixing anything. Warnings unless guard.block.
  let tamper = [];
  try { tamper = guard(root, config); } catch { tamper = []; }
  if (tamper.length) {
    say(`GUARD: ${tamper.length} possible test/check tampering finding(s) since HEAD${config.guard?.block ? "" : " (warning)"}:`);
    for (const f of tamper.slice(0, 10)) say(`  ${formatFinding(f)}`);
    if (tamper.length > 10) say(`  ... ${tamper.length - 10} more: quietloop guard`);
  }
  const blockedByGuard = Boolean(config.guard?.block && tamper.length);
  const ok = failures.length === 0 && !blockedByGuard;
  const result = ok ? "pass" : "fail";
  const reasons = [...failures.map((f) => f.p.name), ...(blockedByGuard ? ["guard"] : [])];
  say(ok ? "RESULT: PASS" : `RESULT: FAIL (${reasons.join(", ")})`);

  const json = {
    result, tree: snap.tree, profile: opts.targets.join("+"), mode,
    gates: names.filter((n) => ran.has(n)).map((n) => results.find((r) => r.name === n)).map(({ name, outcome, secs, reason, log, errors }) => ({ name, outcome, secs, reason, log, errors })),
    notRun,
    tamper: tamper.map(({ id, file, line, detail }) => ({ id, file, line, detail })),
  };
  if (opts.json) {
    const text = JSON.stringify(json, null, 2);
    out(text);
    shownTotal = text.length;
  }
  record({ kind: "run", repo, profile: json.profile, mode, forced: opts.force, result, shownChars: Math.max(0, shownTotal - gateShown) });
  track({ kind: "run", result, pass: tot.pass, fail: tot.fail, skip: tot.skip, secsRun: tot.secsRun, secsSaved: tot.secsSaved, rawChars: tot.rawChars, shownChars: shownTotal });
  flushInBackground();
  return { ok, json };
}

/** CLI entry: prints and sets the exit code. */
async function runGates(root, args) {
  let opts;
  try { opts = parseArgs(args); } catch (e) { console.error(e.message); process.exit(2); }
  try {
    const { ok } = await check(root, opts);
    if (!ok) process.exit(1);
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
}

/** `quietloop why <gate>`: what the cache key is made of and whether it matches the last pass. */
function why(root, args) {
  const config = loadConfig(root);
  const name = args[0];
  if (!name || !spec(config, name)) { console.error(`Use: quietloop why <gate>. Gates: ${Object.keys(config.gates).join(", ")}`); process.exit(2); }
  const snap = snapshot(root);
  const parts = keyParts(root, config, name, snap, spec(config, name).cmd);
  const key = keyOf(parts);
  const state = loadState(root);
  console.log(`${name}: key ${key}`);
  console.log(`  command:  ${parts.command}`);
  console.log(`  runtime:  ${parts.runtime}`);
  console.log(`  inputs:   ${parts.inputs.files} file(s) matching ${JSON.stringify(parts.inputs.globs)} → ${parts.inputs.hash}`);
  for (const e of parts.env) console.log(`  env file: ${e.file} → ${e.hash}`);
  for (const k of parts.keyCommands) console.log(`  key cmd:  ${k.command} → ${k.output.slice(0, 60)}`);
  console.log(state.passed?.[name] === key ? "  status:   passed on these exact inputs, so it will be skipped" : "  status:   not passed on these inputs, so it will run");
}

const reviewEvent = (result) => ({ kind: "review", result, pass: 0, fail: 0, skip: 0, secsRun: 0, secsSaved: 0, rawChars: 0, shownChars: 0 });

function reviewScope(root, args) {
  const config = loadConfig(root);
  const bi = args.indexOf("--base");
  const base = bi >= 0 ? git(["merge-base", args[bi + 1], "HEAD"], { cwd: root }).trim() : "HEAD";
  const tracked = git(["diff", "--name-only", base], { cwd: root }).split(/\r?\n/).filter(Boolean);
  const untracked = git(["ls-files", "--others", "--exclude-standard"], { cwd: root }).split(/\r?\n/).filter(Boolean);
  const files = [...new Set([...tracked, ...untracked])];
  const tree = treeHash(root);
  const state = loadState(root);
  const reviewKey = `${tree}:${base}`;

  const repo = path.basename(root);
  maybeWeeklyReport();
  if (files.length === 0) { record({ kind: "review", repo, outcome: "nothing" }); track(reviewEvent("nothing")); console.log("REVIEW: nothing changed"); return; }
  if (state.reviewed === reviewKey) { record({ kind: "review", repo, outcome: "already" }); track(reviewEvent("already")); console.log(`REVIEW: already done for this exact code (tree ${tree.slice(0, 8)})`); return; }

  let diff = git(["diff", base], { cwd: root });
  for (const f of untracked) {
    diff += git(["diff", "--no-index", "--", "/dev/null", f], { cwd: root, allowFail: true });
  }
  const diffPath = path.join(stateDir(root), "review.diff");
  writeFileSync(diffPath, diff);

  const hits = config.reviewTriggers?.length ? files.filter(matcher(config.reviewTriggers)) : [];
  console.log(`REVIEW SCOPE vs ${bi >= 0 ? args[bi + 1] : "HEAD"}: ${files.length} file(s), ${diff.split("\n").length} diff lines -> ${path.relative(root, diffPath).replace(/\\/g, "/")}`);
  for (const f of files) console.log(`  ${hits.includes(f) ? "!" : " "} ${f}`);
  console.log(hits.length
    ? `REVIEW: NEEDED (${hits.length} risky file(s), marked !). Give the reviewer .claude/state/review.diff.`
    : "REVIEW: optional (no risky paths touched).");
  record({ kind: "review", repo, outcome: hits.length ? "needed" : "optional", files: files.length });
  track(reviewEvent(hits.length ? "needed" : "optional"));
  state.pendingReview = reviewKey;
  saveState(root, state);
}

function reviewDone(root) {
  const state = loadState(root);
  if (!state.pendingReview) { console.log("Nothing to mark: run review-scope first."); process.exit(1); }
  const tree = treeHash(root);
  if (!state.pendingReview.startsWith(tree)) { console.log("Code changed since review-scope: run review-scope again."); process.exit(1); }
  state.reviewed = state.pendingReview;
  delete state.pendingReview;
  saveState(root, state);
  console.log(`Marked reviewed (tree ${tree.slice(0, 8)}).`);
}

export { repoRoot, runGates, reviewScope, reviewDone, why, loadConfig, spec, keyOf };
