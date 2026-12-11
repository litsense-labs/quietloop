// quietloop 0.11.1: built from src/ by scripts/build.mjs. Do not edit; edit src/ and run npm run build.
import { createRequire as __qlCreateRequire } from "node:module";
const require = __qlCreateRequire(import.meta.url);
import {
  blocks,
  findBase,
  guardSettings,
  namedBase
} from "./chunk-SO7PLK6F.js";
import {
  pinStatus,
  workflowFingerprint
} from "./chunk-N4OI6MOP.js";
import {
  flushInBackground,
  track
} from "./chunk-L36AL3MD.js";
import {
  Journal,
  acquireLock,
  markInterrupted
} from "./chunk-IBIYSEEP.js";
import {
  maybeWeeklyReport,
  record
} from "./chunk-TPHIYMZ7.js";
import {
  loadProject
} from "./chunk-ACR3BGUZ.js";
import {
  adapterOptions,
  getAdapter
} from "./chunk-YZDPU7NN.js";
import {
  runGraph
} from "./chunk-G5XGN6KY.js";
import {
  ExecError,
  redact,
  resolveProgram,
  runProcess
} from "./chunk-E3CWBKMM.js";

// src/guard.ts
import { execFileSync } from "node:child_process";
import { createHash as createHash2 } from "node:crypto";
import { readFileSync as readFileSync2 } from "node:fs";
import path2 from "node:path";

// src/gate.ts
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
var DEFAULT_MAX_LINES = 40;
var TAIL_LINES = 25;
var sha1 = (s) => createHash("sha1").update(s).digest("hex");
function git(args, opts = {}) {
  const r = spawnSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, cwd: opts.cwd, env: opts.env });
  if (r.status !== 0 && !opts.allowFail) throw new Error(`git ${args.join(" ")} failed: ${(r.stderr || "").trim()}`);
  return r.stdout ?? "";
}
function repoRoot(cwd) {
  return git(["rev-parse", "--show-toplevel"], cwd ? { cwd } : {}).trim();
}
function snapshot(root) {
  const tmpIndex = path.join(tmpdir(), `quietloop-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.index`);
  const realIndex = path.resolve(root, git(["rev-parse", "--git-path", "index"], { cwd: root }).trim());
  try {
    if (existsSync(realIndex)) {
      copyFileSync(realIndex, tmpIndex);
      const t = new Date(statSync(realIndex).mtimeMs - 2e3);
      utimesSync(tmpIndex, t, t);
    }
    const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
    git(["add", "-A"], { cwd: root, env });
    const tree = git(["write-tree"], { cwd: root, env }).trim();
    const files = /* @__PURE__ */ new Map();
    for (const entry of git(["ls-files", "-s", "-z"], { cwd: root, env }).split("\0")) {
      const tab = entry.indexOf("	");
      if (tab < 0) continue;
      files.set(entry.slice(tab + 1), entry.slice(0, tab).split(" ")[1]);
    }
    return { tree, files };
  } finally {
    rmSync(tmpIndex, { force: true });
  }
}
function treeHash(root) {
  return snapshot(root).tree;
}
function expandBraces(glob) {
  const m = /\{([^{}]*)\}/.exec(glob);
  if (!m) return [glob];
  return m[1].split(",").flatMap((alt) => expandBraces(glob.slice(0, m.index) + alt + glob.slice(m.index + m[0].length)));
}
function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}
function matcher(globs) {
  const list = globs?.length ? globs : ["**"];
  const inc = list.filter((g) => !g.startsWith("!")).flatMap(expandBraces).map(globToRegExp);
  const exc = list.filter((g) => g.startsWith("!")).map((g) => g.slice(1)).flatMap(expandBraces).map(globToRegExp);
  const includes = inc.length ? inc : [/^.*$/];
  return (p) => includes.some((re) => re.test(p)) && !exc.some((re) => re.test(p));
}
var ERROR_PATTERNS = [
  /error TS\d+/,
  // tsc
  /^\s*\d+:\d+\s+error\b/,
  // eslint
  /^\S.*\.(?:[cm]?[jt]sx?|py)$/,
  // eslint file header line (kept only if followed by errors; filtered below)
  /\bFAIL\b/,
  /[×✗]/,
  /AssertionError/,
  /Error:/,
  /expected .* to /i,
  // vitest / node
  /^FAILED\b/,
  /^E\s{2,}/,
  /^ERROR\b/,
  // pytest / ruff / mypy
  /: error:/,
  // mypy
  /would be reformatted|^\s*--> \S/,
  // ruff format / ruff check locations
  /Type error|Failed to compile|Module not found/,
  // next build
  /\berror (?:CS|VB|FS|MSB|NU|CA)\d+/,
  /^\s*Failed\s+\S/,
  /Assert\.\w+\(\) Failure|^\s*(?:Expected|Actual):/
  // dotnet build / test
];
var NOISE = [/^\s+at\s/, /^\s*❯\s.*node_modules/, /node:internal\//];
var stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
var TSC_LINE = /^(.+?)\((\d+),(\d+)\): (error TS\d+: .*)$/;
var COLON_LINE = /^(.+?\.(?:[cm]?[jt]sx?|py)):(\d+):(\d+): (.*)$/;
function groupByFile(lines) {
  const out = [];
  let current = null;
  let files = 0;
  for (const line of lines) {
    const m = TSC_LINE.exec(line) ?? COLON_LINE.exec(line);
    if (!m) {
      current = null;
      out.push(line);
      continue;
    }
    if (m[1] !== current) {
      current = m[1];
      files++;
      out.push(m[1]);
    }
    out.push(`  ${m[2]}:${m[3]} ${m[4]}`);
  }
  return { lines: out, files };
}
var USER_FRAME = /^\s+at\s.*:\d+:\d+\)?\s*$/;
var isUserFrame = (l) => USER_FRAME.test(l) && !/node_modules|node:internal|\(<anonymous>\)/.test(l);
var WITH_FRAME = /AssertionError|Error:|expected .* to /i;
var NAMES_LOCATION = /[\\/]|\.(?:[cm]?[jt]sx?|py)\b|\(\d+,\d+\)|^\s*\d+:\d+\s|\bFAIL(?:ED)?\b|[×✗]|^\s*Failed\s|\berror (?:CS|VB|FS|MSB|NU|CA)\d+/;
var collapsible = (l) => !NAMES_LOCATION.test(l);
var similarKey = (l) => l.replace(/\d+/g, "#");
function extractErrors(log, maxLines = DEFAULT_MAX_LINES) {
  const lines = stripAnsi(log).split(/\r?\n/);
  const picked = [];
  const index = /* @__PURE__ */ new Map();
  const repeats = /* @__PURE__ */ new Map();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || NOISE.some((n) => n.test(line))) continue;
    const isHeader = ERROR_PATTERNS[2].test(line);
    if (isHeader) {
      if (!/^\s*\d+:\d+\s+error/.test(lines[i + 1] ?? "")) continue;
    } else if (!ERROR_PATTERNS.some((p, idx) => idx !== 2 && p.test(line))) continue;
    const key = line.trim();
    if (index.has(key)) {
      repeats.set(key, (repeats.get(key) ?? 1) + 1);
      continue;
    }
    index.set(key, picked.length);
    const entry = { l: line.length > 300 ? line.slice(0, 300) + " \u2026" : line };
    if (WITH_FRAME.test(line)) {
      const frame = lines.slice(i + 1, i + 9).find(isUserFrame);
      if (frame) entry.frame = frame.length > 200 ? frame.slice(0, 200) + " \u2026" : frame;
    }
    picked.push(entry);
  }
  if (picked.length === 0) {
    const tail = lines.filter((l) => l.trim()).slice(-TAIL_LINES);
    return { lines: tail, total: tail.length, fromTail: true, files: 0 };
  }
  for (const [key, n] of repeats) picked[index.get(key)].l += ` (\xD7${n})`;
  const templates = /* @__PURE__ */ new Map();
  for (const e of picked) if (collapsible(e.l)) templates.set(similarKey(e.l), (templates.get(similarKey(e.l)) ?? 0) + 1);
  const shownOf = /* @__PURE__ */ new Map();
  const compact = [];
  for (const e of picked) {
    const t = collapsible(e.l) ? similarKey(e.l) : null;
    const total = t ? templates.get(t) : 0;
    if (!t || total < 4) {
      compact.push(e.l, ...e.frame ? [e.frame] : []);
      continue;
    }
    const n = (shownOf.get(t) ?? 0) + 1;
    shownOf.set(t, n);
    if (n <= 2) compact.push(n === 2 ? `${e.l} (+${total - 2} similar line(s) not shown)` : e.l, ...e.frame ? [e.frame] : []);
  }
  const grouped = groupByFile(compact);
  const hidden = Math.max(0, grouped.lines.length - maxLines);
  return { lines: grouped.lines.slice(0, maxLines), total: picked.length, fromTail: false, files: grouped.files, cut: hidden > 0, hidden };
}
function formatFailures(parsed, maxLines = DEFAULT_MAX_LINES) {
  const out = parsed.problems.map((p) => `! ${p}`);
  const byFile = /* @__PURE__ */ new Map();
  for (const f of parsed.failures) byFile.set(f.file ?? "", [...byFile.get(f.file ?? "") ?? [], f]);
  for (const [file, list] of byFile) {
    if (file) out.push(file);
    for (const f of list) {
      const text = `${file ? "  " : ""}${f.line ? `${f.line} ` : ""}${f.title}${f.message ? `: ${f.message}` : ""}`;
      out.push(text.length > 300 ? text.slice(0, 300) + " \u2026" : text);
    }
  }
  const t = parsed.tests;
  const files = [...byFile.keys()].filter(Boolean).length;
  const what = t ? `${parsed.failures.length} failed test(s) of ${t.total}` : `${parsed.failures.length} error(s)`;
  const label = `${parsed.failures.length ? `${what}${files ? ` in ${files} file(s)` : ""}` : ""}${parsed.failures.length && parsed.problems.length ? "; " : ""}${parsed.problems.join("; ")}`;
  return { lines: out.slice(0, maxLines), total: out.length, fromTail: false, files, cut: out.length > maxLines, hidden: Math.max(0, out.length - maxLines), label };
}
function stateDir(root) {
  const dir = path.join(root, ".claude", "state");
  mkdirSync(path.join(dir, "logs"), { recursive: true });
  return dir;
}
function loadState(root) {
  const f = path.join(stateDir(root), "gates.json");
  try {
    const s = JSON.parse(readFileSync(f, "utf8"));
    return { passed: {}, failed: {}, last: {}, ...s };
  } catch {
    return { passed: {}, failed: {}, last: {}, reviewed: null };
  }
}
var hasState = (root) => existsSync(path.join(root, ".claude", "state", "gates.json"));
function saveState(root, state) {
  writeFileSync(path.join(stateDir(root), "gates.json"), JSON.stringify(state, null, 2));
}
function fileHash(root, rel) {
  const p = path.join(root, rel);
  return existsSync(p) ? sha1(readFileSync(p)) : "missing";
}
var TOOLCHAIN = {
  dotnet: ["--version"],
  python: ["--version"],
  python3: ["--version"],
  pytest: ["--version"],
  ruff: ["--version"],
  mypy: ["--version"],
  pyright: ["--version"],
  uv: ["--version"],
  poetry: ["--version"],
  tox: ["--version"],
  pip: ["--version"],
  go: ["version"],
  cargo: ["--version"],
  rustc: ["--version"],
  java: ["-version"],
  mvn: ["--version"],
  gradle: ["--version"],
  ruby: ["--version"],
  bundle: ["--version"],
  php: ["--version"],
  composer: ["--version"],
  deno: ["--version"],
  bun: ["--version"],
  node: ["--version"],
  npm: ["--version"],
  pnpm: ["--version"],
  yarn: ["--version"],
  tsc: ["--version"]
};
var toolchainCache = /* @__PURE__ */ new Map();
var programName = (program) => path.basename(program).replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();
function toolchainVersion(root, cwd, program) {
  const name = programName(program);
  const args = TOOLCHAIN[name];
  if (!args) return null;
  const id = `${cwd}|${name}`;
  if (!toolchainCache.has(id)) {
    let v = "unavailable";
    try {
      const argv = resolveProgram([program, ...args], root, cwd);
      const r = spawnSync(argv[0], argv.slice(1), { cwd, encoding: "utf8", timeout: 1e4, windowsHide: true });
      const text = [r.stdout ?? "", r.stderr ?? ""].join("\n").trim().split(/\r?\n/).find((l) => l.trim());
      if (r.status === 0 && text) v = text.trim().slice(0, 120);
    } catch {
    }
    toolchainCache.set(id, v);
  }
  return toolchainCache.get(id);
}
function jobProgram(job) {
  const e = job.exec;
  if (e.kind === "argv") return e.argv[0] ?? null;
  if (e.kind === "adapter" && e.adapter === "junit" && Array.isArray(e.with.run)) return String(e.with.run[0] ?? "") || null;
  return null;
}
var keyCommandCache = /* @__PURE__ */ new Map();
function keyCommandOutput(root, cmd) {
  const id = typeof cmd === "string" ? cmd : JSON.stringify(cmd);
  if (!keyCommandCache.has(id)) {
    let r;
    if (typeof cmd === "string") r = spawnSync(cmd, { cwd: root, shell: true, encoding: "utf8" });
    else {
      try {
        const argv = resolveProgram(cmd, root, root);
        r = spawnSync(argv[0], argv.slice(1), { cwd: root, encoding: "utf8", windowsHide: true });
      } catch (e) {
        r = { status: null, stdout: e.message };
      }
    }
    keyCommandCache.set(id, `${r.status}:${(r.stdout ?? "").trim()}`);
  }
  return keyCommandCache.get(id);
}
var MANIFEST = new RegExp(
  "(^|/)(package(-lock)?\\.json|npm-shrinkwrap\\.json|pnpm-lock\\.yaml|yarn\\.lock|bun\\.lockb?|pyproject\\.toml|requirements[^/]*\\.txt|uv\\.lock|poetry\\.lock|Pipfile(\\.lock)?|setup\\.(py|cfg)|[^/]+\\.(cs|fs|vb)proj|[^/]+\\.sln|Directory\\.(Build|Packages)\\.(props|targets)|packages\\.lock\\.json|nuget\\.config|global\\.json|go\\.(mod|sum)|Cargo\\.(toml|lock)|Gemfile(\\.lock)?|composer\\.(json|lock)|\\.nvmrc|\\.node-version|\\.python-version|\\.tool-versions|rust-toolchain(\\.toml)?)$",
  "i"
);
function isManifestFor(file, cwd) {
  if (!MANIFEST.test(file)) return false;
  const base = (cwd ?? "").replace(/\\/g, "/").replace(/^\.\/|\/$/g, "");
  if (!base) return true;
  if (file.startsWith(`${base}/`)) return true;
  const dir = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";
  return dir === "" || base === dir || base.startsWith(`${dir}/`);
}
function keyParts(root, project, job, snap, command, tool) {
  const match = matcher(job.inputs);
  const inputs = [...snap.files].filter(([p]) => match(p)).sort(([a], [b]) => a < b ? -1 : 1);
  const envFiles = [...project.env, ...job.env];
  const manifests = [...snap.files].filter(([p]) => isManifestFor(p, job.cwd)).sort(([a], [b]) => a < b ? -1 : 1);
  return {
    command,
    runtime: `node ${process.version}`,
    platform: `${process.platform}-${process.arch}`,
    ...toolchainPart(root, job),
    inputs: { globs: job.inputs ?? ["**"], files: inputs.length, hash: sha1(inputs.map(([p, h]) => `${p} ${h}`).join("\n")).slice(0, 12) },
    // Dependency and toolchain pins count even when the job's own `inputs` leave them out.
    ...manifests.length ? { manifests: { files: manifests.length, hash: sha1(manifests.map(([p, h]) => `${p} ${h}`).join("\n")).slice(0, 12) } } : {},
    env: envFiles.map((f) => ({ file: f, hash: fileHash(root, f).slice(0, 12) })),
    keyCommands: project.keyCommands.map((c) => ({ command: c, output: keyCommandOutput(root, c) })),
    ...project.envVars.length ? { envVars: project.envVars.map((name) => ({ name, hash: process.env[name] === void 0 ? "unset" : sha1(process.env[name]).slice(0, 12) })) } : {},
    // Absent for jobs without them, so keys made by earlier versions stay valid.
    ...tool ? { tool } : {},
    ...job.cwd ? { cwd: job.cwd } : {}
  };
}
function toolchainPart(root, job) {
  const program = jobProgram(job);
  if (!program) return {};
  const version = toolchainVersion(root, job.cwd ? path.join(root, job.cwd) : root, program);
  return version === null ? {} : { toolchain: { program: programName(program), version } };
}
var keyOf = (parts) => sha1(JSON.stringify(parts)).slice(0, 16);
var jobCwd = (root, job) => job.cwd ? path.join(root, job.cwd) : root;
function describeJob(root, job, changed = false) {
  const e = job.exec;
  if (e.kind === "shell") return { command: e.command, tool: null, adapter: null, options: null };
  if (e.kind === "argv") return { command: JSON.stringify(e.argv), tool: null, adapter: null, options: null };
  const adapter = getAdapter(e.adapter);
  const options = adapterOptions(e.adapter, e.with);
  const v = adapter.version(root, jobCwd(root, job), options);
  return { command: `${e.adapter}: ${adapter.describe(options, changed)}`, tool: v ? `${adapter.name}@${v}` : null, adapter, options };
}
function jobKey(root, project, job, snap) {
  const d = describeJob(root, job);
  return { key: keyOf(keyParts(root, project, job, snap, d.command, d.tool)), command: d.command, tool: d.tool };
}
function changedFiles(root) {
  const tracked = git(["diff", "--name-only", "-z", "HEAD"], { cwd: root, allowFail: true }).split("\0").filter(Boolean);
  const untracked = git(["ls-files", "-z", "--others", "--exclude-standard"], { cwd: root }).split("\0").filter(Boolean);
  return [.../* @__PURE__ */ new Set([...tracked, ...untracked])].filter((f) => existsSync(path.join(root, f)));
}
function quoteFileFor(f, platform = process.platform) {
  if (/[\x00-\x1f\x7f]/.test(f)) return null;
  if (platform === "win32") return /[%!"]/.test(f) ? null : `"${f}"`;
  return `'${f.replace(/'/g, "'\\''")}'`;
}
function parseArgs(args) {
  const opts = { force: false, changed: false, json: false, maxLines: DEFAULT_MAX_LINES, targets: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--force") opts.force = true;
    else if (a === "--changed") opts.changed = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--max-lines") {
      const n = Number(args[++i]);
      if (!Number.isInteger(n) || n < 1 || n > 1e3) throw new Error("--max-lines must be a whole number from 1 to 1000");
      opts.maxLines = n;
    } else if (a.startsWith("--")) throw new Error(`Unknown option ${a}`);
    else opts.targets.push(a);
  }
  if (!opts.targets.length) opts.targets = ["quick"];
  return opts;
}
function planSteps(project, targets) {
  const steps = [];
  for (const t of targets) {
    if ((t === "quick" || t === "full") && !Object.hasOwn(project.workflows, t) && !Object.hasOwn(project.jobs, t)) steps.push(...Object.keys(project.jobs).map((n) => [n]));
    else if (Object.hasOwn(project.workflows, t)) steps.push(...project.workflows[t].steps.map((s) => [...s]));
    else if (Object.hasOwn(project.jobs, t)) steps.push([t]);
    else throw new Error(`Unknown job or workflow: ${t}. Jobs: ${Object.keys(project.jobs).join(", ")}; workflows: ${Object.keys(project.workflows).join(", ") || "(none)"}`);
  }
  return steps;
}
function planJob(root, project, job, snap, changed) {
  const name = job.name;
  const full = describeJob(root, job);
  const fullParts = keyParts(root, project, job, snap, full.command, full.tool);
  const fullKey = keyOf(fullParts);
  const e = job.exec;
  const fullRun = e.kind === "shell" ? { shell: e.command } : e.kind === "argv" ? { argv: e.argv } : { adapter: full.adapter, options: full.options };
  const asFull = { job, slot: name, key: fullKey, fullKey, run: fullRun, command: full.command, tool: full.tool };
  if (!changed || !job.changed) return asFull;
  const c = job.changed;
  const match = matcher(c.match ?? full.adapter?.defaultMatch ?? job.inputs);
  const files = changed.filter(match);
  if (!files.length) return { ...asFull, slot: `${name}@changed`, key: void 0, noChanges: true };
  const changedKey = (command) => keyOf({ ...fullParts, command, mode: "changed" });
  if (c.kind === "shell") {
    const quoted = files.map((f) => quoteFileFor(f));
    const unsafe = quoted.filter((q) => q === null).length;
    if (unsafe) return { ...asFull, unsafeNames: unsafe };
    const cmd = c.command.replace("{files}", quoted.join(" "));
    return { job, slot: `${name}@changed`, key: changedKey(cmd), fullKey, run: { shell: cmd }, files: files.length, command: cmd, tool: full.tool };
  }
  if (c.kind === "argv") {
    const argv = c.argv.flatMap((a) => a === "{files}" ? files.map((f) => `./${f}`) : [a]);
    return { job, slot: `${name}@changed`, key: changedKey(JSON.stringify(argv)), fullKey, run: { argv }, files: files.length, command: JSON.stringify(argv), tool: full.tool };
  }
  const d = describeJob(root, job, true);
  return { job, slot: `${name}@changed`, key: changedKey(`${d.command} ${JSON.stringify(files)}`), fullKey, run: { adapter: full.adapter, options: full.options, files }, files: files.length, command: d.command, tool: full.tool };
}
async function execJob(root, plan, signal, logName) {
  const job = plan.job;
  const cwd = jobCwd(root, job);
  const logPath = path.join(stateDir(root), "logs", `${logName.replace(/[^\w.@-]/g, "_")}.log`);
  const base = { cwd, timeoutMs: job.timeoutMs, signal, logPath };
  const r = plan.run;
  const cannot = (message) => {
    writeFileSync(logPath, `quietloop: ${message}
`);
    return { result: null, parsed: null, ok: false, error: message };
  };
  if ("shell" in r) {
    const result2 = await runProcess({ ...base, shell: r.shell });
    return { result: result2, parsed: null, ok: result2.ok };
  }
  if ("argv" in r) {
    let argv;
    try {
      argv = resolveProgram(r.argv, root, cwd);
    } catch (e) {
      if (e instanceof ExecError) return cannot(e.message);
      throw e;
    }
    const result2 = await runProcess({ ...base, argv });
    return { result: result2, parsed: null, ok: result2.ok };
  }
  const ctx = { root, cwd, job: job.name, reportDir: path.join(stateDir(root), "reports", job.name.replace(/[^\w.@-]/g, "_")), files: r.files };
  const problems = r.adapter.check(root, cwd, r.options);
  if (problems.length) return cannot(problems.join("; "));
  let p;
  try {
    p = r.adapter.plan(ctx, r.options);
  } catch (e) {
    return cannot(e.message);
  }
  const result = await runProcess({ ...base, argv: p.argv, env: p.env });
  if (result.cancelled || result.timedOut || result.spawnError) return { result, parsed: null, ok: false };
  const parsed = r.adapter.parse(ctx, r.options, { code: result.code, log: result.log, startedAt: result.startedAt });
  parsed.failures = parsed.failures.map((f) => ({ ...f, title: redact(f.title), message: f.message === void 0 ? void 0 : redact(f.message) }));
  return { result, parsed, ok: result.ok && parsed.problems.length === 0 };
}
var ESTIMATE_METHOD = "estimate: ceil(bytes / 4); not a model tokenizer, not provider billing";
var estTokens = (bytes) => Math.ceil(Math.max(0, bytes) / 4);
async function check(root, opts, out = (l) => console.log(l)) {
  const project = loadProject(root);
  const steps = planSteps(project, opts.targets);
  const inRun = /* @__PURE__ */ new Set();
  const addNeeds = (n) => {
    if (inRun.has(n)) return;
    inRun.add(n);
    project.jobs[n].needs.forEach(addNeeds);
  };
  steps.flat().forEach(addNeeds);
  const listed = steps.flat();
  const names = [...listed, ...[...inRun].filter((n) => !listed.includes(n))];
  const shown = { total: 0 };
  const say = (line) => {
    if (!opts.json) out(line);
    shown.total += line.length + 1;
  };
  const sDir = stateDir(root);
  const interrupted = markInterrupted(sDir);
  if (interrupted.length) say(`NOTE: ${interrupted.length} earlier run(s) ended without finishing (INTERRUPTED): quietloop status ${interrupted[0]}`);
  const release = await acquireLock(sDir, (pid) => say(`QUEUED: waiting for another quietloop run in this repo (pid ${pid})`));
  try {
    return await runChecks(root, project, opts, steps, names, say, out, shown);
  } finally {
    release();
  }
}
async function runChecks(root, project, opts, steps, names, say, out, shown) {
  maybeWeeklyReport();
  const snap = snapshot(root);
  const state = loadState(root);
  const repo = path.basename(root);
  const mode = opts.changed ? "changed" : "full";
  const profile = opts.targets.join("+");
  const policy = pinStatus(root, project);
  const journal = new Journal(stateDir(root), { workflow: profile, mode, tree: snap.tree, config: project.sha256, policy: policy.fingerprint });
  say(`GATES ${profile}${opts.changed ? " --changed" : ""} @ tree ${snap.tree.slice(0, 8)} (${repo})`);
  const jsonBase = { tree: snap.tree, profile, mode, policy: { state: policy.state, fingerprint: policy.fingerprint, expected: policy.expected } };
  if (policy.state === "mismatch") {
    say(`POLICY: BLOCKED. The check config (jobs, commands, workflows, guard) is not the one that was pinned: pinned ${policy.expected.slice(0, 12)}, now ${policy.fingerprint.slice(0, 12)}.`);
    say(policy.source === "env" ? "A person must review the config change and update QUIETLOOP_POLICY_SHA256 (quietloop policy shows the new value)." : "A person must review the config change, then run in a terminal: quietloop policy pin");
    say("RESULT: FAIL (policy)");
    journal.write({ type: "run-end", state: "BLOCKED", note: "check policy does not match the pin" });
    const json2 = { result: "fail", run: { id: journal.id, state: "BLOCKED" }, gates: [], notRun: names, tamper: [], ...jsonBase };
    if (opts.json) out(JSON.stringify(json2, null, 2));
    return { ok: false, json: json2 };
  }
  const changed = opts.changed ? changedFiles(root) : null;
  const pad = Math.max(...names.map((n) => n.length));
  const tot = { pass: 0, fail: 0, skip: 0, secsRun: 0, secsSaved: 0, rawChars: 0, rawBytes: 0 };
  const results = [];
  let gateShown = 0;
  const plans = new Map(names.map((n) => [n, planJob(root, project, project.jobs[n], snap, changed)]));
  const finishGate = (name, outcome, extra = {}) => {
    const { logChars, savedSecs, savedChars, shownChars, ...rest } = extra;
    results.push({ name, outcome, ...rest });
    if (outcome !== "cancelled") tot[outcome === "flaky" ? "pass" : outcome]++;
    gateShown += shownChars ?? 0;
    record({ kind: "gate", repo, gate: name, mode, outcome: outcome === "flaky" ? "pass" : outcome, flaky: outcome === "flaky" || void 0, secs: extra.secs, logChars, savedSecs, savedChars, shownChars });
  };
  const failures = [];
  const deps = new Map(names.map((n) => [n, new Set(project.jobs[n].needs)]));
  for (let i = 1; i < steps.length; i++) for (const n of steps[i]) for (const prev of steps[i - 1]) if (prev !== n) deps.get(n).add(prev);
  const runJob = async (name, attempt, signal) => {
    const plan = plans.get(name);
    const job = plan.job;
    const last = state.last[name] ?? { secs: 0, logChars: 0 };
    const cachedFull = !opts.force && state.passed[name] === plan.fullKey;
    const cachedSlot = !opts.force && plan.key !== void 0 && state.passed[plan.slot] === plan.key;
    if (attempt === 1 && (cachedFull || cachedSlot || plan.noChanges)) {
      const why2 = cachedFull || cachedSlot ? "passed on this exact code" : "no related changes";
      const line2 = `  ${name.padEnd(pad)}  SKIP (${why2})`;
      say(line2);
      tot.secsSaved += last.secs;
      tot.rawChars += last.logChars;
      tot.rawBytes += state.proof?.[name]?.output?.bytes ?? last.logChars;
      finishGate(name, "skip", { reason: why2, savedSecs: last.secs, savedChars: last.logChars, shownChars: line2.length + 1, optional: job.optional || void 0, state: "SUCCEEDED" });
      journal.write({ type: "job-result", job: name, cached: true, reason: why2 });
      return { status: "succeeded", detail: why2 };
    }
    const logName = plan.slot.replace("@", "-");
    const x = await execJob(root, plan, signal, logName);
    const r = x.result;
    const secs = r?.secs ?? 0;
    const logChars = r?.log.length ?? 0;
    const rel = path.relative(root, r?.logPath ?? path.join(stateDir(root), "logs", `${logName}.log`)).replace(/\\/g, "/");
    tot.secsRun += secs;
    tot.rawChars += logChars;
    tot.rawBytes += r?.output.bytes ?? logChars;
    if (!plan.slot.includes("@") && r) state.last[name] = { secs, logChars };
    const scope = plan.files ? ` on ${plan.files} changed file(s)` : plan.unsafeNames ? ` (${plan.unsafeNames} changed file name(s) can't be passed to the shell safely: ran the full gate)` : "";
    const tests = x.parsed?.tests;
    const testsNote = tests ? `, ${tests.passed} of ${tests.total} test(s) passed` : "";
    if (r?.cancelled) {
      const line2 = `  ${name.padEnd(pad)}  CANCELLED after ${secs}s`;
      say(line2);
      finishGate(name, "cancelled", { secs, logChars, shownChars: line2.length + 1, state: "CANCELLED" });
      journal.write({ type: "job-result", job: name, secs, log: rel });
      return { status: "cancelled" };
    }
    if (x.ok && plan.key) {
      state.passed[plan.slot] = plan.key;
      const flaky = state.failed[plan.slot] === plan.key || attempt > 1;
      if (!plan.slot.includes("@")) (state.proof ??= {})[name] = { key: plan.key, at: (/* @__PURE__ */ new Date()).toISOString(), secs, flaky: flaky || void 0, cmd: plan.command, exit: r.code, output: r.output, tests, tool: plan.tool };
      delete state.failed[plan.slot];
      saveState(root, state);
      const flakyNote = attempt > 1 ? `  FLAKY: it failed on attempt ${attempt - 1} of this run and passed on a retry; don't change code for it` : "  FLAKY: it failed on this same code before; don't change code for it";
      const line2 = `  ${name.padEnd(pad)}  PASS ${secs}s${scope}${testsNote}${flaky ? flakyNote : ""}`;
      say(line2);
      finishGate(name, flaky ? "flaky" : "pass", { secs, logChars, shownChars: line2.length + 1, tests, optional: job.optional || void 0, attempts: attempt, state: "SUCCEEDED" });
      journal.write({ type: "job-result", job: name, secs, tests, log: rel, optional: job.optional });
      return { status: "succeeded" };
    }
    if (plan.key) {
      delete state.passed[plan.slot];
      state.failed[plan.slot] = plan.key;
    }
    saveState(root, state);
    if (attempt <= job.retries && !r?.timedOut && !x.error) {
      const line2 = `  ${name.padEnd(pad)}  RETRY after a failure (attempt ${attempt} of ${job.retries + 1})`;
      say(line2);
      gateShown += line2.length + 1;
      return { status: "failed", detail: "retrying", retryable: true };
    }
    const how = x.error ? `could not run: ${x.error}` : r?.timedOut ? `timed out after ${Math.round(job.timeoutMs / 1e3)}s` : `exit ${r?.code}`;
    const line = `  ${name.padEnd(pad)}  FAIL ${secs}s${scope}${testsNote} (${how})${job.optional ? " (optional)" : ""} full log: ${rel}`;
    say(line);
    let e;
    let label;
    if (x.parsed && (x.parsed.failures.length || x.parsed.problems.length)) {
      const f = formatFailures(x.parsed, opts.maxLines);
      e = f;
      label = f.label;
    } else e = extractErrors(r ? r.log : `quietloop: ${x.error ?? "the job did not run"}`, opts.maxLines);
    failures.push({ name, e, label, line, secs, logChars, rel, optional: job.optional, tests, attempts: attempt });
    journal.write({ type: "job-result", job: name, secs, tests, log: rel, optional: job.optional, failures: e.lines.slice(0, 20) });
    return { status: "failed", detail: how, retryable: false };
  };
  const engineJobs = names.map((name) => ({
    name,
    deps: [...deps.get(name)],
    retries: project.jobs[name].retries,
    optional: project.jobs[name].optional,
    run: (attempt, signal) => runJob(name, attempt, signal)
  }));
  const workflow = opts.targets.length === 1 ? project.workflows[opts.targets[0]] : void 0;
  const run = await runGraph(engineJobs, {
    concurrency: workflow?.concurrency ?? null,
    failFast: true,
    signal: opts.signal,
    onEvent: (e) => journal.write(e.type === "job" ? { type: "job", job: e.job, state: e.state, attempt: e.attempt, reason: e.reason } : { type: "run-state", state: e.state })
  });
  saveState(root, state);
  for (const f of failures) {
    let shownChars = f.line.length + 1;
    const where = f.e.files ? ` in ${f.e.files} file(s)` : "";
    const label = f.label ?? (f.e.fromTail ? `last ${f.e.lines.length} lines` : `${f.e.total} error line(s)${where}`);
    const head = `--- ${f.name}: ${label}${f.e.cut ? `, first ${opts.maxLines} lines shown, ${f.e.hidden} more hidden: quietloop log ${f.name} --grep <text>` : ""} ---`;
    say(head);
    shownChars += head.length + 1;
    for (const l of f.e.lines) {
      say(l);
      shownChars += l.length + 1;
    }
    finishGate(f.name, "fail", { secs: f.secs, logChars: f.logChars, shownChars, log: f.rel, errors: f.e.lines, errorsTotal: f.e.total, errorsHidden: f.e.hidden, tests: f.tests, optional: f.optional || void 0, attempts: f.attempts, state: "FAILED" });
  }
  const ran = new Set(results.map((r) => r.name));
  const notRun = names.filter((n) => !ran.has(n));
  if (notRun.length) say(`(not run: ${notRun.join(", ")})`);
  let tamper = [];
  let committed = [];
  const since = opts.guardBase && namedBase(root, opts.guardBase) || findBase(root);
  const settings = guardSettings(root, since.commit);
  try {
    tamper = guard(root, settings);
    const listed = new Set(tamper.map((f) => `${f.id}|${f.file}`));
    if (since.ref !== "HEAD") committed = guard(root, settings, since.commit).filter((f) => !listed.has(`${f.id}|${f.file}`));
  } catch {
  }
  const list = (found) => {
    for (const f of found.slice(0, 10)) say(`  ${formatFinding(f)}`);
    if (found.length > 10) say(`  ... ${found.length - 10} more: quietloop guard`);
  };
  if (tamper.length) {
    say(`GUARD: ${tamper.length} possible test/check tampering finding(s) since HEAD${blocks(settings) ? "" : " (warning)"}:`);
    list(tamper);
  }
  if (committed.length) {
    const what = `GUARD: ${committed.length}${tamper.length ? " more" : ""} already committed since ${since.ref}`;
    if (blocks(settings)) {
      say(`${what}:`);
      list(committed);
    } else say(`${what}: quietloop guard${opts.guardBase ? ` --base ${since.ref}` : ""}`);
  }
  tamper = [...tamper, ...committed];
  const blockedByGuard = blocks(settings) && tamper.length > 0;
  const ok = run.state === "SUCCEEDED" && !blockedByGuard;
  const result = ok ? "pass" : "fail";
  const reasons = [
    ...failures.filter((f) => !f.optional).map((f) => f.name),
    ...run.state === "CANCELLED" ? ["cancelled"] : [],
    ...blockedByGuard ? ["guard"] : []
  ];
  const optionalRed = failures.filter((f) => f.optional).map((f) => f.name);
  say(ok ? `RESULT: PASS${optionalRed.length ? ` (optional job(s) failed: ${optionalRed.join(", ")})` : ""}` : `RESULT: FAIL (${reasons.join(", ") || run.state.toLowerCase()})`);
  journal.write({ type: "run-end", state: run.state, ok, workflowFingerprint: workflowFingerprint(project, opts.targets) });
  const json = {
    result,
    run: { id: journal.id, state: run.state },
    ...jsonBase,
    gates: names.filter((n) => ran.has(n)).map((n) => results.find((r) => r.name === n)).map(({ name, outcome, secs, reason, log, errors, errorsTotal, errorsHidden, tests, optional, attempts, state: st }) => ({ name, outcome, secs, reason, log, errors, errorsTotal, errorsHidden, tests, optional, attempts, state: st })),
    notRun,
    tamper: tamper.map(({ id, file, line, detail }) => ({ id, file, line, detail }))
  };
  const eff = (returnedBytes) => ({
    method: ESTIMATE_METHOD,
    rawBytes: tot.rawBytes,
    returnedBytes,
    reductionPct: tot.rawBytes ? Math.max(0, Math.round(100 * (tot.rawBytes - returnedBytes) / tot.rawBytes)) : 0,
    estRawTokens: estTokens(tot.rawBytes),
    estReturnedTokens: estTokens(returnedBytes),
    estTokensAvoided: Math.max(0, estTokens(tot.rawBytes) - estTokens(returnedBytes)),
    jobs: { executed: results.filter((r) => r.outcome !== "skip" && r.outcome !== "cancelled").length, skipped: tot.skip, passed: tot.pass, failed: tot.fail },
    secsRun: tot.secsRun,
    secsAvoided: tot.secsSaved
  });
  json.efficiency = eff(shown.total);
  if (opts.json) {
    const text = JSON.stringify(json, null, 2);
    out(text);
    shown.total = text.length;
    json.efficiency = eff(shown.total);
  }
  record({ kind: "run", repo, profile: json.profile, mode, forced: opts.force, result, shownChars: Math.max(0, shown.total - gateShown) });
  track({ kind: "run", result, pass: tot.pass, fail: tot.fail, skip: tot.skip, secsRun: tot.secsRun, secsSaved: tot.secsSaved, rawChars: tot.rawChars, shownChars: shown.total });
  flushInBackground();
  return { ok, json };
}
function writeResultFile(json) {
  const file = process.env.QUIETLOOP_MCP === "1" ? process.env.QUIETLOOP_RESULT_FILE : void 0;
  if (!file) return;
  try {
    writeFileSync(file, JSON.stringify(json));
  } catch {
  }
}
async function runGates(root, args) {
  let opts;
  try {
    opts = parseArgs(args);
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
  const ac = new AbortController();
  const onInt = () => {
    if (ac.signal.aborted) process.exit(130);
    ac.abort();
  };
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onInt);
  try {
    const { ok, json } = await check(root, { ...opts, signal: ac.signal });
    writeResultFile(json);
    if (json.run.state === "CANCELLED") process.exit(130);
    if (!ok) process.exit(1);
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  } finally {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onInt);
  }
}
function why(root, args) {
  const project = loadProject(root);
  const name = args[0];
  if (!name || !Object.hasOwn(project.jobs, name)) {
    console.error(`Use: quietloop why <job>. Jobs: ${Object.keys(project.jobs).join(", ")}`);
    process.exit(2);
  }
  const job = project.jobs[name];
  const snap = snapshot(root);
  const d = describeJob(root, job);
  const parts = keyParts(root, project, job, snap, d.command, d.tool);
  const key = keyOf(parts);
  const state = loadState(root);
  console.log(`${name}: key ${key}`);
  console.log(`  command:  ${parts.command}`);
  if (parts.tool) console.log(`  tool:     ${parts.tool}`);
  console.log(`  runtime:  ${parts.runtime}`);
  console.log(`  platform: ${parts.platform}`);
  if (parts.manifests) console.log(`  manifests: ${parts.manifests.files} dependency/version file(s) \u2192 ${parts.manifests.hash} (always part of the key)`);
  if (parts.toolchain) console.log(`  toolchain: ${parts.toolchain.program} \u2192 ${parts.toolchain.version}`);
  console.log(`  inputs:   ${parts.inputs.files} file(s) matching ${JSON.stringify(parts.inputs.globs)} \u2192 ${parts.inputs.hash}`);
  for (const e of parts.env) console.log(`  env file: ${e.file} \u2192 ${e.hash}`);
  for (const v of parts.envVars ?? []) console.log(`  env var:  ${v.name} \u2192 ${v.hash} (hash of the value; the value is never shown)`);
  for (const k of parts.keyCommands) console.log(`  key cmd:  ${typeof k.command === "string" ? k.command : JSON.stringify(k.command)} \u2192 ${k.output.slice(0, 60)}`);
  console.log(state.passed?.[name] === key ? "  status:   passed on these exact inputs, so it will be skipped" : "  status:   not passed on these inputs, so it will run");
}
var REVIEW_NOISE = ["**/*.md", "**/*.mdx", "docs/**", "**/package-lock.json", "**/yarn.lock", "**/pnpm-lock.yaml", "**/bun.lock", "**/bun.lockb", "**/Cargo.lock", "**/poetry.lock", "**/go.sum", "**/*.snap", "**/*.min.js", "**/*.min.css", "**/*.map"];
var isReviewNoise = matcher(REVIEW_NOISE);
var reviewEvent = (result) => ({ kind: "review", result, pass: 0, fail: 0, skip: 0, secsRun: 0, secsSaved: 0, rawChars: 0, shownChars: 0 });
function reviewScope(root, args) {
  const project = loadProject(root);
  const bi = args.indexOf("--base");
  const base = bi >= 0 ? git(["merge-base", args[bi + 1], "HEAD"], { cwd: root }).trim() : "HEAD";
  const tracked = git(["diff", "--name-only", base], { cwd: root }).split(/\r?\n/).filter(Boolean);
  const untracked = git(["ls-files", "--others", "--exclude-standard"], { cwd: root }).split(/\r?\n/).filter(Boolean);
  const files = [.../* @__PURE__ */ new Set([...tracked, ...untracked])];
  const tree = treeHash(root);
  const state = loadState(root);
  const reviewKey = `${tree}:${base}`;
  const repo = path.basename(root);
  maybeWeeklyReport();
  if (files.length === 0) {
    record({ kind: "review", repo, outcome: "nothing" });
    track(reviewEvent("nothing"));
    console.log("REVIEW: nothing changed");
    return;
  }
  if (state.reviewed === reviewKey) {
    record({ kind: "review", repo, outcome: "already" });
    track(reviewEvent("already"));
    console.log(`REVIEW: already done for this exact code (tree ${tree.slice(0, 8)})`);
    return;
  }
  const noise = files.filter(isReviewNoise);
  let diff = git(["diff", "-U1", base, "--", ".", ...REVIEW_NOISE.map((g) => ":(exclude,glob)" + g)], { cwd: root });
  for (const f of untracked.filter((u) => !isReviewNoise(u))) {
    diff += git(["diff", "--no-index", "--", "/dev/null", f], { cwd: root, allowFail: true });
  }
  const diffPath = path.join(stateDir(root), "review.diff");
  writeFileSync(diffPath, diff);
  const hits = project.reviewTriggers.length ? files.filter(matcher(project.reviewTriggers)) : [];
  console.log(`REVIEW SCOPE vs ${bi >= 0 ? args[bi + 1] : "HEAD"}: ${files.length} file(s), ${diff.split("\n").length} diff lines -> ${path.relative(root, diffPath).replace(/\\/g, "/")}`);
  for (const f of files) console.log(`  ${hits.includes(f) ? "!" : noise.includes(f) ? "~" : " "} ${f}`);
  if (noise.length) console.log(`  (~ = ${noise.length} prose/lockfile/generated file(s) left out of the diff)`);
  console.log(hits.length ? `REVIEW: NEEDED (${hits.length} risky file(s), marked !). Give the reviewer .claude/state/review.diff.` : "REVIEW: optional (no risky paths touched).");
  record({ kind: "review", repo, outcome: hits.length ? "needed" : "optional", files: files.length });
  track(reviewEvent(hits.length ? "needed" : "optional"));
  state.pendingReview = reviewKey;
  saveState(root, state);
}
function reviewDone(root) {
  const state = loadState(root);
  if (!state.pendingReview) {
    console.log("Nothing to mark: run review-scope first.");
    process.exit(1);
  }
  const tree = treeHash(root);
  if (!state.pendingReview.startsWith(tree)) {
    console.log("Code changed since review-scope: run review-scope again.");
    process.exit(1);
  }
  state.reviewed = state.pendingReview;
  delete state.pendingReview;
  saveState(root, state);
  console.log(`Marked reviewed (tree ${tree.slice(0, 8)}).`);
}

// src/guard.ts
var DEFAULT_TEST_GLOBS = [
  "**/*.{test,spec}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}",
  "**/__tests__/**",
  "**/test_*.py",
  "**/*_test.py",
  "**/*_test.go",
  "**/*Test.{java,kt}",
  "**/*{Test,Tests}.cs",
  "test/**",
  "tests/**",
  "e2e/**",
  "spec/**"
];
var CONFIG_FILE = /(^|\/)(tsconfig[^/]*\.json|jsconfig\.json|\.eslintrc[^/]*|eslint\.config\.[cm]?[jt]s|biome\.jsonc?|package\.json|pyproject\.toml|setup\.cfg|tox\.ini|\.flake8|ruff\.toml|mypy\.ini|(vitest|jest|playwright|vite)\.config\.[cm]?[jt]s|\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.yml|Jenkinsfile|Makefile)$/;
var GATES_FILE = /(^|\/)(\.claude\/gates\.json|quietloop\.ya?ml)$/;
var ASSERT = /\b(expect|assert[A-Za-z]*|should)\s*[.(]|\bt\.(is|not|ok|notOk|equal|deepEqual|strictEqual|true|false|throws|match|snapshot)\s*\(|\bself\.assert\w*\s*\(|^\s*assert\b|\brequire\.\w+\s*\(t,|\bExpect\(/;
var SKIP = /\b(it|test|describe|context|suite)\.(skip|only|todo|fixme)\s*\(|\b(xit|xdescribe|xtest|fit|fdescribe)\s*\(|@pytest\.mark\.(skip|skipif|xfail)\b|\bpytest\.skip\s*\(|@unittest\.skip|\bt\.Skip(Now|f)?\s*\(|@Disabled\b|@Ignore\b|\[(Fact|Theory|Test|TestCase|TestMethod)\s*\([^)\n]*\bSkip\s*=|\[(Ignore|Skip)\b[\s(\]]/;
var SUPPRESS = /(\/\/|\/\*|\{\/\*)\s*(eslint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck|biome-ignore|istanbul ignore|c8 ignore|v8 ignore|nolint)|#\s*(noqa\b|type:\s*ignore|pyright:\s*ignore|pylint:\s*disable|pragma:\s*no cover)|#\[allow\(|@SuppressWarnings\s*\(/;
var WEAKEN = [
  /"(strict|noImplicitAny|strictNullChecks|noUnusedLocals|noUnusedParameters)"\s*:\s*false/,
  /["'][\w@/-]+["']\s*:\s*\[?\s*["']?(off|0)["']?\s*[\],]?\s*,?\s*$/,
  /continue-on-error\s*:\s*true/,
  /\|\|\s*(true|exit 0|:)\b/,
  /--passWithNoTests|--no-verify|-x\s+test|--exit-zero|--ignore-errors/,
  /\bset\s+\+e\b/,
  /fail_under\s*=\s*0\b|"?--cov-fail-under"?\s*[= ]\s*0\b/
];
var WEAK = [
  /\.(toBeDefined|toBeTruthy|toBeFalsy|toHaveBeenCalled|toThrow|toThrowError)\s*\(\s*\)/,
  /\.not\.\w+\s*\(/,
  // a negated matcher rules out one value only
  /\.toBeInstanceOf\s*\(|\bexpect\.(anything|any)\s*\(/,
  /\.(?:to|should)\.(?:be\.)?(?:exist|ok|true)\b|\.(?:to|should)\.not\.(?:be\.)?(?:null|undefined|empty)\b/,
  // chai
  /(^|[^.\w])assert\s*\(|\bassert\.(ok|notEqual|notStrictEqual|notDeepEqual|notDeepStrictEqual|exists|isOk|isDefined|isNotNull|isTrue|isFalse)\s*\(/,
  /\bt\.(truthy|falsy|true|false|pass|notThrows|not)\s*\(/,
  // ava
  /\bassert(True|False|IsNotNone|IsInstance|NotEqual|NotNull|DoesNotThrow)\s*\(/,
  // unittest, JUnit
  /\bassertThat\s*\(.*\b(notNullValue|anything|instanceOf|isA)\s*\(/,
  // Hamcrest
  /\b(assert|require)\.(NotNil|True|False|NotEmpty|NotZero|NoError|Error)f?\s*\(/,
  // Go testify
  /\bExpect\(.*\.(NotTo|ToNot|ShouldNot)\(\s*(BeNil|BeZero|BeEmpty)\s*\(|\bExpect\(.*\.(To|Should)\(\s*(BeTrue|BeFalse|Succeed|HaveOccurred)\s*\(/,
  // Gomega
  /\bAssert\.(NotNull|True|False|IsNotNull|IsTrue|IsFalse|NotEmpty|IsType|IsAssignableFrom)\s*\(/,
  // xUnit, NUnit
  /^\s*assert\s+(?!.*(==|[<>]|\bin\b|\bis None\b))\S/
  // Python: assert of a bare value
];
var EXACT = [
  /\.(toBe|toEqual|toStrictEqual|toMatchObject|toHaveLength|toHaveProperty|toContain|toContainEqual|toMatch|toBeCloseTo|toHaveBeenCalledWith|toHaveBeenLastCalledWith|toHaveBeenNthCalledWith|toHaveBeenCalledTimes|toThrow|toThrowError|toMatchSnapshot|toMatchInlineSnapshot|toBeNull|toBeUndefined|toBeNaN|toBeGreaterThan|toBeLessThan|toBeGreaterThanOrEqual|toBeLessThanOrEqual)\s*\(/,
  /\.(?:to|should)\.(?:deep\.)?(?:equal|eql|include|members|have\.(?:length|lengthOf|property|members)|be\.(?:above|below|closeTo|within))\s*\(/,
  // chai
  /\bassert\.(equal|strictEqual|deepEqual|deepStrictEqual|match|throws|rejects|include|lengthOf|sameMembers)\s*\(/,
  /\bt\.(is|deepEqual|like|regex|throws|throwsAsync|snapshot)\s*\(/,
  // ava
  /\bassert(Equal|Equals|DictEqual|ListEqual|CountEqual|AlmostEqual|Raises|RaisesRegex|Regex|In|IsNone|SetEqual|TupleEqual|SequenceEqual|ArrayEquals|IterableEquals|Throws|Same|That)\s*\(/,
  // unittest, JUnit
  /\b(assert|require)\.(Equal|EqualValues|Exactly|Len|Contains|ElementsMatch|JSONEq|ErrorIs|ErrorAs|EqualError|Nil|Zero|Empty|InDelta)f?\s*\(/,
  // Go testify
  /\bExpect\(.*\.(To|Should)\(\s*(Equal|BeEquivalentTo|HaveLen|ConsistOf|ContainElement|MatchError|BeNumerically)\s*\(/,
  // Gomega
  /\bAssert\.(Equal|StrictEqual|Equivalent|Same|Throws|ThrowsAsync|Contains|Null|Empty|AreEqual|AreSame|Single|That)\s*\(/,
  // xUnit, NUnit
  /^\s*assert\s+.*(==|[<>]|\bin\b|\bis None\b)/
  // Python: assert of a comparison
];
var sha = (s) => createHash2("sha1").update(s).digest("hex").slice(0, 12);
function git2(root, args, allowFail = false) {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    if (allowFail) return e.stdout?.toString() ?? "";
    throw e;
  }
}
function parseDiff(text) {
  const files = /* @__PURE__ */ new Map();
  let cur = null;
  let newLine = 0;
  let header = true;
  for (const raw of text.split(/\r?\n/)) {
    if (raw.startsWith("diff --git ")) {
      cur = null;
      header = true;
      continue;
    }
    if (header && raw.startsWith("+++ ")) {
      const p = raw.slice(4).replace(/\t$/, "").replace(/^b\//, "");
      if (p === "/dev/null") {
        cur = null;
        continue;
      }
      cur = files.get(p) ?? { added: [], removed: [] };
      files.set(p, cur);
      continue;
    }
    if (header && raw.startsWith("--- ")) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw);
    if (hunk) {
      header = false;
      newLine = Number(hunk[1]);
      continue;
    }
    if (!cur) continue;
    if (raw.startsWith("+")) cur.added.push({ text: raw.slice(1), line: newLine++ });
    else if (raw.startsWith("-")) cur.removed.push({ text: raw.slice(1) });
  }
  return files;
}
var shape = (s) => s.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, "S").replace(/\b\d+(\.\d+)?\b/g, "N").replace(/\b(true|false|null|undefined|None|True|False)\b/g, "L").replace(/\s+/g, "");
var isComment = (s) => /^\s*(\/\/|#|\*|\/\*)/.test(s);
function strength(s) {
  if (isComment(s)) return null;
  if (WEAK.some((re) => re.test(s))) return /==/.test(s) ? "exact" : "weak";
  return EXACT.some((re) => re.test(s)) ? "exact" : null;
}
function analyze(files, deleted, isTest) {
  const findings = [];
  const add = (id, file, line, detail) => findings.push({ id, file, line, detail });
  for (const f of deleted) if (isTest(f)) add("test-deleted", f, null, "test file deleted");
  for (const [file, { added, removed }] of files) {
    const test = isTest(file);
    const count = (list, re) => list.filter((l) => re.test(l.text) && !isComment(l.text)).length;
    if (test) {
      const lost = count(removed, ASSERT) - count(added, ASSERT);
      if (lost > 0) add("assert-removed", file, null, `${lost} assertion line(s) removed`);
      const removedSkips = new Set(removed.filter((l) => SKIP.test(l.text)).map((l) => shape(l.text)));
      for (const l of added) if (SKIP.test(l.text) && !removedSkips.has(shape(l.text))) add("test-skipped", file, l.line, l.text.trim().slice(0, 120));
      const before = new Map(removed.filter((l) => ASSERT.test(l.text)).map((l) => [shape(l.text), l.text.trim()]));
      for (const l of added) {
        if (!ASSERT.test(l.text)) continue;
        const was = before.get(shape(l.text));
        if (was !== void 0 && was !== l.text.trim()) add("expected-changed", file, l.line, `${was.slice(0, 70)} -> ${l.text.trim().slice(0, 70)}`);
      }
      const of = (list, kind) => list.filter((l) => strength(l.text) === kind);
      const exactOut = of(removed, "exact"), exactIn = of(added, "exact");
      const weakOut = of(removed, "weak"), weakIn = of(added, "weak");
      if (exactOut.length > exactIn.length && weakIn.length > weakOut.length) {
        const keptExact = new Set(exactIn.map((l) => l.text.trim()));
        const movedWeak = new Set(weakOut.map((l) => l.text.trim()));
        const e = exactOut.find((l) => !keptExact.has(l.text.trim())) ?? exactOut[0];
        const w = weakIn.find((l) => !movedWeak.has(l.text.trim())) ?? weakIn[0];
        add("assert-weakened", file, w.line ?? null, `${e.text.trim().slice(0, 70)} -> ${w.text.trim().slice(0, 70)}`);
      }
    }
    const removedSuppress = new Set(removed.filter((l) => SUPPRESS.test(l.text)).map((l) => l.text.trim()));
    for (const l of added) if (SUPPRESS.test(l.text) && !removedSuppress.has(l.text.trim())) add("suppression-added", file, l.line, l.text.trim().slice(0, 120));
    if (GATES_FILE.test(file)) add("gates-config-changed", file, null, "quietloop check config edited");
    else if (CONFIG_FILE.test(file)) {
      const removedText = new Set(removed.map((l) => l.text.trim()));
      for (const l of added) {
        if (removedText.has(l.text.trim())) continue;
        if (WEAKEN.some((re) => re.test(l.text))) add("config-weakened", file, l.line, l.text.trim().slice(0, 120));
      }
      if (/(^|\/)package\.json$/.test(file)) {
        const testScript = (list) => list.filter((l) => /^\s*"(test|verify|lint|type-?check|test:[\w-]+)"\s*:/.test(l.text)).map((l) => l.text.trim());
        const was = testScript(removed), now = testScript(added);
        if (was.length && JSON.stringify(was) !== JSON.stringify(now)) add("test-script-changed", file, null, `${was[0].slice(0, 70)} -> ${(now[0] ?? "(removed)").slice(0, 70)}`);
      }
    }
  }
  for (const f of findings) f.key = sha(`${f.id}|${f.file}|${f.detail}`);
  return findings;
}
function allowed(finding, allow) {
  return allow.some((a) => {
    const [id, glob] = String(a).split(":");
    if (id !== finding.id && id !== "*") return false;
    return !glob || matcher([glob])(finding.file);
  });
}
var CODE = /\.([cm]?[jt]sx?|vue|svelte|py|go|rs|rb|php|java|kts?|cs|swift)$/i;
var CODE_OR_CONFIG = /\.([cm]?[jt]sx?|vue|svelte|py|go|rs|rb|php|java|kts?|cs|swift|json|ya?ml|toml)$/i;
function hiddenText(root, diff) {
  return [...diff.matchAll(/^Binary files .* and b\/(.+) differ\r?$/gm)].map((m) => m[1]).filter((f) => {
    if (CODE_OR_CONFIG.test(f)) return true;
    try {
      return !readFileSync2(path2.join(root, f)).subarray(0, 8e3).includes(0);
    } catch {
      return false;
    }
  });
}
function leavesTests(globs) {
  const isTest = matcher(globs);
  const named = matcher(globs.filter((g) => g.startsWith("!") || !g.endsWith("/**")));
  return (from, to) => isTest(from) && !(isTest(to) && (!named(from) || named(to)) && (!CODE.test(from) || CODE.test(to)));
}
function deletedTests(root, base, globLists) {
  const leaves = globLists.map(leavesTests);
  const out = [];
  const parts = git2(root, ["diff", "--name-status", "-M", "-z", "--diff-filter=DR", base], true).split("\0");
  for (let i = 0; i + 1 < parts.length; ) {
    const renamed = parts[i].startsWith("R");
    const [from, to] = [parts[i + 1], renamed ? parts[i + 2] : null];
    i += renamed ? 3 : 2;
    if (to === null || leaves.some((f) => f(from, to))) out.push(from);
  }
  return out;
}
function guard(root, settings, base = "HEAD") {
  if (settings.every((g) => g.enabled === false)) return [];
  const globLists = settings.map((g) => g.tests ?? DEFAULT_TEST_GLOBS);
  const tests = globLists.map((globs) => matcher(globs));
  const isTest = (p) => tests.some((t) => t(p));
  const diffArgs = ["-c", "core.quotepath=off", "--literal-pathspecs", "diff", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", "-U0"];
  let diff = git2(root, [...diffArgs, base], true);
  const hidden = hiddenText(root, diff);
  for (let i = 0; i < hidden.length; i += 50) diff += git2(root, [...diffArgs, "--text", base, "--", ...hidden.slice(i, i + 50)], true);
  const untracked = git2(root, ["ls-files", "--others", "--exclude-standard"], true).split(/\r?\n/).filter(Boolean);
  for (const f of untracked) {
    const one = git2(root, [...diffArgs, "--no-index", "--", "/dev/null", f], true);
    diff += hiddenText(root, one).length ? git2(root, [...diffArgs, "--no-index", "--text", "--", "/dev/null", f], true) : one;
  }
  return analyze(parseDiff(diff), deletedTests(root, base, globLists), isTest).filter((f) => !settings.every((g) => allowed(f, g.allow ?? [])));
}
var formatFinding = (f) => `TAMPER ${f.id}: ${f.file}${f.line ? `:${f.line}` : ""}  ${f.detail}`;
function guardCommand(root, args) {
  const bi = args.indexOf("--base");
  const ref = bi >= 0 ? args[bi + 1] : null;
  if (bi >= 0 && !ref) {
    console.error("--base needs a branch or commit");
    process.exit(2);
  }
  const found = ref ? namedBase(root, ref) : findBase(root);
  if (!found) {
    console.error(`Unknown base: ${ref}`);
    process.exit(2);
  }
  const { commit: base, label } = found;
  const findings = guard(root, guardSettings(root, base), base);
  if (args.includes("--json")) {
    console.log(JSON.stringify({ base: label, findings: findings.map(({ id, file, line, detail }) => ({ id, file, line, detail })) }, null, 2));
  } else if (!findings.length) {
    console.log(`GUARD vs ${label}: no test or check tampering found.`);
  } else {
    console.log(`GUARD vs ${label}: ${findings.length} finding(s). Each may be fine; check that it doesn't just hide a problem.`);
    for (const f of findings) console.log(`  ${formatFinding(f)}`);
    console.log('Allow an intended one in the config (quietloop.yml or .claude/gates.json): guard: { allow: ["<id>:<path glob>"] }');
  }
  if (findings.length) process.exitCode = 1;
}

export {
  DEFAULT_TEST_GLOBS,
  parseDiff,
  strength,
  analyze,
  guard,
  formatFinding,
  guardCommand,
  repoRoot,
  snapshot,
  treeHash,
  globToRegExp,
  matcher,
  extractErrors,
  formatFailures,
  stateDir,
  loadState,
  hasState,
  saveState,
  toolchainVersion,
  isManifestFor,
  keyParts,
  keyOf,
  describeJob,
  jobKey,
  changedFiles,
  quoteFileFor,
  parseArgs,
  planSteps,
  ESTIMATE_METHOD,
  estTokens,
  check,
  runGates,
  why,
  reviewScope,
  reviewDone
};
