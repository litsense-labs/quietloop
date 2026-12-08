// Phase A + B1: per-gate inputs, hidden inputs, parallel steps, --json, --changed, flaky flag,
// grouped errors, `why`, and the Claude Code auto-check hook.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractErrors, matcher, quoteFileFor } from "../dist/gate.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "quietloop.mjs");
const HOME = mkdtempSync(path.join(tmpdir(), "ql-feat-home-"));
const ENV = { ...process.env, QUIETLOOP_HOME: HOME, DO_NOT_TRACK: "1" };

function makeRepo(config, files = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "ql-feat-"));
  const sh = (a) => spawnSync("git", a, { cwd: dir });
  sh(["init", "-q"]); sh(["config", "user.email", "t@example.com"]); sh(["config", "user.name", "t"]);
  mkdirSync(path.join(dir, ".claude"));
  writeFileSync(path.join(dir, ".gitignore"), ".claude/state/\n.env\n");
  writeFileSync(path.join(dir, ".claude", "gates.json"), JSON.stringify(config));
  for (const [f, c] of Object.entries({ "README.md": "hi\n", "src/a.ts": "a\n", ...files })) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), c);
  }
  sh(["add", "-A"]); sh(["commit", "-qm", "init"]);
  return dir;
}
const run = (dir, ...args) => spawnSync(process.execPath, [BIN, ...args], { cwd: dir, encoding: "utf8", env: ENV });
const counter = (name) => `node -e "require('fs').appendFileSync('.claude/state/${name}','x')"`;
const count = (dir, name) => { const f = path.join(dir, ".claude/state", name); return existsSync(f) ? readFileSync(f, "utf8").length : 0; };
const cleanup = (dir) => rmSync(dir, { recursive: true, force: true });

test("A1: editing a file outside a gate's inputs does not re-run it", () => {
  const dir = makeRepo({ gates: { code: { cmd: counter("code"), inputs: ["**", "!**/*.md"] }, all: counter("all") }, profiles: { quick: ["code", "all"] } });
  try {
    run(dir);
    writeFileSync(path.join(dir, "README.md"), "changed docs\n");
    const r = run(dir);
    assert.match(r.stdout, /code\s+SKIP \(passed on this exact code\)/);
    assert.match(r.stdout, /all\s+PASS/);
    assert.equal(count(dir, "code"), 1);
    writeFileSync(path.join(dir, "src/a.ts"), "changed code\n");
    assert.match(run(dir).stdout, /code\s+PASS/);
  } finally { cleanup(dir); }
});

test("A2: a gitignored env file listed in `env` is part of the key", () => {
  const dir = makeRepo({ gates: { t: { cmd: counter("t"), env: [".env"] } }, profiles: { quick: ["t"] } });
  try {
    run(dir);
    assert.match(run(dir).stdout, /t\s+SKIP/);
    writeFileSync(path.join(dir, ".env"), "DB=other\n");
    assert.match(run(dir).stdout, /t\s+PASS/);
    const why = run(dir, "why", "t");
    assert.match(why.stdout, /env file: \.env/);
    assert.match(why.stdout, /will be skipped/);
  } finally { cleanup(dir); }
});

test("A3: gates in one step run in parallel; a failure stops later steps", () => {
  // Each gate writes when it started and ended; in parallel, every gate starts before any gate ends.
  // (Checking overlap, not wall-clock time, so a busy machine can't make this test fail.)
  const timed = (n) => `node -e "const f=require('fs');f.writeFileSync('.claude/state/${n}.start',String(Date.now()));setTimeout(()=>f.writeFileSync('.claude/state/${n}.end',String(Date.now())),800)"`;
  const sleep = `node -e "setTimeout(()=>{},300)"`;
  const dir = makeRepo({ gates: { a: timed("a"), b: timed("b"), c: timed("c"), bad: "node -e \"process.exit(1)\"", after: counter("after"), s: sleep },
    profiles: { quick: [["a", "b", "c"]], red: [["s", "bad"], "after"] } });
  try {
    const r = run(dir);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const t = (f) => Number(readFileSync(path.join(dir, ".claude/state", f), "utf8"));
    const lastStart = Math.max(t("a.start"), t("b.start"), t("c.start"));
    const firstEnd = Math.min(t("a.end"), t("b.end"), t("c.end"));
    assert.ok(lastStart < firstEnd, `gates ran one after another (last start ${lastStart}, first end ${firstEnd})`);
    const red = run(dir, "red");
    assert.equal(red.status, 1);
    assert.match(red.stdout, /bad\s+FAIL/);
    assert.match(red.stdout, /not run: after/);
    assert.equal(count(dir, "after"), 0);
  } finally { cleanup(dir); }
});

test("A7: --json gives a machine-readable result", () => {
  const dir = makeRepo({ gates: { ok: "node -e 0", bad: "node -e \"console.log('src/x.ts(3,4): error TS2322: nope');process.exit(1)\"" }, profiles: { quick: [["ok", "bad"]] } });
  try {
    const r = run(dir, "--json");
    assert.equal(r.status, 1);
    const j = JSON.parse(r.stdout);
    assert.equal(j.result, "fail");
    assert.deepEqual(j.gates.map((g) => [g.name, g.outcome]).sort(), [["bad", "fail"], ["ok", "pass"]]);
    assert.ok(j.gates.find((g) => g.name === "bad").errors.some((l) => /TS2322/.test(l)));
  } finally { cleanup(dir); }
});

test("A4: --changed runs the related command on changed files only, or skips", () => {
  const dir = makeRepo({ gates: { test: { cmd: counter("full"), changed: "node -e \"require('fs').writeFileSync('.claude/state/args', JSON.stringify(process.argv.slice(1)))\" {files}", changedMatch: ["**/*.ts"] } }, profiles: { quick: ["test"] } });
  try {
    assert.match(run(dir, "--changed").stdout, /test\s+SKIP \(no related changes\)/);
    writeFileSync(path.join(dir, "README.md"), "docs only\n");
    assert.match(run(dir, "--changed").stdout, /no related changes/);
    writeFileSync(path.join(dir, "src/b.ts"), "new\n");
    writeFileSync(path.join(dir, "src/a.ts"), "edit\n");
    const r = run(dir, "--changed");
    assert.match(r.stdout, /test\s+PASS \d+s on 2 changed file\(s\)/);
    assert.deepEqual(JSON.parse(readFileSync(path.join(dir, ".claude/state/args"), "utf8")).sort(), ["src/a.ts", "src/b.ts"]);
    assert.equal(count(dir, "full"), 0);
    assert.match(run(dir, "--changed").stdout, /SKIP \(passed on this exact code\)/);
    // A full pass on the same inputs also covers --changed.
    run(dir);
    assert.equal(count(dir, "full"), 1);
  } finally { cleanup(dir); }
});

const ARGS_GATE = { test: { cmd: counter("full"), changed: "node -e \"require('fs').writeFileSync('.claude/state/args', JSON.stringify(process.argv.slice(1)))\" {files}", changedMatch: ["**/*.ts"] } };
const argsOf = (dir) => JSON.parse(readFileSync(path.join(dir, ".claude/state/args"), "utf8")).sort();

test("A4b: --changed passes hostile file names as plain arguments, never as shell code", () => {
  const dir = makeRepo({ gates: ARGS_GATE, profiles: { quick: ["test"] } });
  try {
    const names = ["src/a$(node -e 1>pwned1).ts", "src/b`touch pwned2`.ts", "src/c'; touch pwned3; '.ts", "src/d;touch pwned4.ts"];
    const ok = names.filter((n) => { try { writeFileSync(path.join(dir, n), "x\n"); return true; } catch { return false; } });
    assert.ok(ok.length >= 3, "the file system accepts most of the hostile names");
    const r = run(dir, "--changed");
    assert.match(r.stdout, /test\s+PASS/, r.stdout + r.stderr);
    for (const f of ["pwned1", "pwned2", "pwned3", "pwned4"]) assert.equal(existsSync(path.join(dir, f)), false, `${f} must not be created`);
    assert.deepEqual(argsOf(dir), ok.sort());
  } finally { cleanup(dir); }
});

test("A4c: --changed includes non-ASCII file names", () => {
  const dir = makeRepo({ gates: ARGS_GATE, profiles: { quick: ["test"] } });
  try {
    writeFileSync(path.join(dir, "src/größe.ts"), "x\n");
    assert.match(run(dir, "--changed").stdout, /on 1 changed file\(s\)/);
    assert.deepEqual(argsOf(dir), ["src/größe.ts"]);
  } finally { cleanup(dir); }
});

test("A4d: a name the shell can't take safely runs the full gate instead", () => {
  const dir = makeRepo({ gates: ARGS_GATE, profiles: { quick: ["test"] } });
  const name = process.platform === "win32" ? "src/x%PATH%.ts" : "src/x\ny.ts";
  try {
    writeFileSync(path.join(dir, name), "x\n");
    const r = run(dir, "--changed");
    assert.match(r.stdout, /test\s+PASS/);
    assert.match(r.stdout, /1 changed file name\(s\) can't be passed to the shell safely: ran the full gate/);
    assert.equal(count(dir, "full"), 1);
    assert.equal(existsSync(path.join(dir, ".claude/state/args")), false);
  } finally { cleanup(dir); }
});

test("quoteFileFor quotes for the shell that runs it and refuses what it can't quote", () => {
  assert.equal(quoteFileFor("src/a$(x).ts", "linux"), "'src/a$(x).ts'");
  assert.equal(quoteFileFor("it's.ts", "darwin"), "'it'\\''s.ts'");
  assert.equal(quoteFileFor("a\nb.ts", "linux"), null);
  assert.equal(quoteFileFor("src/a$(x).ts", "win32"), "\"src/a$(x).ts\"");
  assert.equal(quoteFileFor("a%PATH%.ts", "win32"), null);
  assert.equal(quoteFileFor("a!x!.ts", "win32"), null);
  assert.equal(quoteFileFor("a\"b.ts", "win32"), null);
  assert.equal(quoteFileFor("a\tb.ts", "win32"), null);
});

test("A5: fail then pass on the same code is flagged flaky", () => {
  const flaky = `node -e "const f='.claude/state/n';const fs=require('fs');const n=fs.existsSync(f)?1:0;fs.writeFileSync(f,'1');process.exit(n?0:1)"`;
  const dir = makeRepo({ gates: { t: flaky }, profiles: { quick: ["t"] } });
  try {
    assert.equal(run(dir).status, 1);
    const r = run(dir);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /PASS .*FLAKY/);
  } finally { cleanup(dir); }
});

test("A6: errors are grouped by file and capped by --max-lines", () => {
  const log = ["src/a.ts(1,2): error TS1: one", "src/a.ts(3,4): error TS2: two", "src/b.ts(5,6): error TS3: three", "    at Object.<anonymous> (node:internal/x)"].join("\n");
  const e = extractErrors(log);
  assert.deepEqual(e.lines, ["src/a.ts", "  1:2 error TS1: one", "  3:4 error TS2: two", "src/b.ts", "  5:6 error TS3: three"]);
  assert.equal(e.files, 2);
  assert.equal(extractErrors(log, 2).lines.length, 2);
  const dir = makeRepo({ gates: { t: `node -e "for(let i=0;i<9;i++)console.log('f'+i+'.ts(1,1): error TS1: x');process.exit(1)"` }, profiles: { quick: ["t"] } });
  try {
    const r = run(dir, "--max-lines", "4");
    assert.match(r.stdout, /9 error line\(s\) in 9 file\(s\), first 4 lines shown/);
    assert.equal(run(dir, "--max-lines", "0").status, 2);
  } finally { cleanup(dir); }
});

test("globs: braces and negation", () => {
  const m = matcher(["src/**/*.{ts,tsx}", "!**/*.test.ts"]);
  assert.ok(m("src/a/b.tsx"));
  assert.ok(!m("src/a/b.test.ts"));
  assert.ok(!m("lib/x.ts"));
  assert.ok(matcher([])("anything/at/all"));
});

// ---- B1: auto-check hook ----
const hook = (dir, sub, input) => spawnSync(process.execPath, [BIN, "hook", sub], { cwd: dir, encoding: "utf8", env: ENV, input: JSON.stringify({ session_id: "s1", cwd: dir, ...input }) });

test("B1: unchanged turn → no-op; red → block with the failing lines; 3 rounds then tell the user; green → stop", () => {
  const dir = makeRepo({ gates: { t: { cmd: "node -e \"const s=require('fs').readFileSync('src/a.ts','utf8');if(s.includes('bad')){console.log('src/a.ts(1,1): error TS2322: bad code');process.exit(1)}\"" } }, profiles: { quick: ["t"] } });
  try {
    assert.equal(hook(dir, "turn-start").status, 0);
    const quiet = hook(dir, "stop");
    assert.equal(quiet.status, 0);
    assert.equal(quiet.stdout, ""); // nothing changed: no checks, Claude may stop

    hook(dir, "turn-start");
    writeFileSync(path.join(dir, "src/a.ts"), "bad\n");
    for (let round = 1; round <= 3; round++) {
      const r = hook(dir, "stop");
      const j = JSON.parse(r.stdout);
      assert.equal(j.decision, "block");
      assert.match(j.reason, new RegExp(`round ${round} of 3`));
      assert.match(j.reason, /error TS2322: bad code/);
    }
    const giveUp = JSON.parse(hook(dir, "stop").stdout);
    assert.equal(giveUp.decision, undefined);
    assert.match(giveUp.systemMessage, /still red after 3 fix rounds/);

    writeFileSync(path.join(dir, "src/a.ts"), "good\n");
    assert.equal(hook(dir, "stop").stdout, ""); // green: Claude may stop
  } finally { cleanup(dir); }
});

test("B1: outside a quietloop repo the hook does nothing", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ql-norepo-"));
  try {
    const r = hook(dir, "stop");
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "");
  } finally { cleanup(dir); }
});

test("B1: hooks install merges into settings, is idempotent, and uninstalls cleanly", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ql-settings-"));
  const file = path.join(dir, "settings.json");
  const mine = { model: "x", hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }], PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo pre" }] }] } };
  writeFileSync(file, JSON.stringify(mine));
  try {
    const opts = ["--settings", file];
    spawnSync(process.execPath, [BIN, "hooks", "install", ...opts], { env: ENV });
    spawnSync(process.execPath, [BIN, "hooks", "install", ...opts], { env: ENV });
    const s = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(s.model, "x");
    assert.equal(s.hooks.Stop.length, 2); // the user's own Stop hook + ours, not duplicated
    assert.ok(s.hooks.Stop.some((g) => g.hooks[0].command === "echo mine"));
    assert.ok(s.hooks.Stop.some((g) => /quietloop\.mjs" hook stop$/.test(g.hooks[0].command)));
    assert.equal(s.hooks.UserPromptSubmit.length, 1);
    assert.match(spawnSync(process.execPath, [BIN, "hooks", "status", ...opts], { env: ENV, encoding: "utf8" }).stdout, /is installed/);
    spawnSync(process.execPath, [BIN, "hooks", "uninstall", ...opts], { env: ENV });
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), mine);
    writeFileSync(file, "{broken");
    const bad = spawnSync(process.execPath, [BIN, "hooks", "install", ...opts], { env: ENV, encoding: "utf8" });
    assert.equal(bad.status, 2);
    assert.equal(readFileSync(file, "utf8"), "{broken"); // never overwrite a file we can't read
  } finally { cleanup(dir); }
});
