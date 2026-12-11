// The workflow platform: quietloop.yml validation, the job engine, safe process execution, the run journal,
// the check-policy pin, claimed results and the new commands. Failure and security paths included.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, existsSync, readdirSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runGraph, validateGraph, GraphError } from "../dist/engine.js";
import { resolveProgram, redact, secretValues, runProcess } from "../dist/exec.js";
import { loadProject, ConfigError, parseDuration, rawGuardConfig } from "../dist/config.js";
import { markInterrupted, findRun, Journal, acquireLock } from "../dist/journal.js";
import { pinRefusal, pinStatus, writePin, policyFingerprint } from "../dist/policy.js";
import { cliArgs, TOOLS } from "../dist/mcp.js";
import { detectYaml } from "../dist/init.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "quietloop.mjs");
const HOME = mkdtempSync(path.join(tmpdir(), "ql-platform-home-"));
const AGENT_VARS = /^(CLAUDECODE|CLAUDE_CODE_ENTRYPOINT|CURSOR_TRACE_ID|CURSOR_AGENT|CODEX_.*|AGENT|AI_AGENT|CI|GITHUB_ACTIONS|QUIETLOOP_POLICY_SHA256|QUIETLOOP_MCP)$/;
const BASE_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !AGENT_VARS.test(k)));
const ENV = { ...BASE_ENV, QUIETLOOP_HOME: HOME, DO_NOT_TRACK: "1" };

function repo(yml, files = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "ql-platform-"));
  const sh = (...a) => spawnSync("git", a, { cwd: dir });
  sh("init", "-q"); sh("config", "user.email", "t@example.com"); sh("config", "user.name", "t");
  writeFileSync(path.join(dir, ".gitignore"), ".claude/state/\n*.xml\n");
  if (yml !== null) writeFileSync(path.join(dir, "quietloop.yml"), yml);
  for (const [f, text] of Object.entries(files)) { mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); writeFileSync(path.join(dir, f), text); }
  sh("add", "-A"); sh("commit", "-qm", "init");
  return dir;
}
const cli = (dir, args, env = {}) => spawnSync(process.execPath, [BIN, ...args], { cwd: dir, encoding: "utf8", env: { ...ENV, ...env } });
const rm = (dir) => rmSync(dir, { recursive: true, force: true });
const node = (code) => JSON.stringify([process.execPath.replace(/\\/g, "/"), "-e", code]);

// ---------------------------------------------------------------- engine

const job = (name, deps, run, extra = {}) => ({ name, deps, retries: 0, optional: false, run, ...extra });
const ok = async () => ({ status: "succeeded" });
const bad = async () => ({ status: "failed", detail: "exit 1", retryable: true });

test("engine: dependencies run first; every job ends SUCCEEDED; events go CREATED → VALIDATED → QUEUED → RUNNING → SUCCEEDED", async () => {
  const order = [];
  const events = [];
  const r = await runGraph([
    job("b", ["a"], async () => { order.push("b"); return { status: "succeeded" }; }),
    job("a", [], async () => { order.push("a"); return { status: "succeeded" }; }),
  ], { concurrency: null, failFast: true, onEvent: (e) => events.push(e) });
  assert.equal(r.state, "SUCCEEDED");
  assert.deepEqual(order, ["a", "b"]);
  assert.deepEqual(events.filter((e) => e.job === "b").map((e) => e.state), ["CREATED", "VALIDATED", "QUEUED", "RUNNING", "SUCCEEDED"]);
});

test("engine: a failed job blocks what needs it and fails the run; fail-fast blocks the rest", async () => {
  const r = await runGraph([job("a", [], bad), job("b", ["a"], ok), job("c", [], ok)], { concurrency: 1, failFast: true });
  assert.equal(r.state, "FAILED");
  assert.equal(r.jobs.get("a").state, "FAILED");
  assert.equal(r.jobs.get("b").state, "BLOCKED");
  assert.match(r.jobs.get("b").reason, /needs a \(failed\)/);
  assert.equal(r.jobs.get("c").state, "BLOCKED");
});

test("engine: an optional failure does not fail the run, but still blocks jobs that need it", async () => {
  const r = await runGraph([job("lint", [], bad, { optional: true }), job("after", ["lint"], ok), job("test", [], ok)], { concurrency: null, failFast: true });
  assert.equal(r.jobs.get("lint").state, "FAILED");
  assert.equal(r.jobs.get("after").state, "BLOCKED");
  assert.equal(r.jobs.get("test").state, "SUCCEEDED");
  assert.equal(r.state, "FAILED", "after is mandatory and was blocked");
  const r2 = await runGraph([job("lint", [], bad, { optional: true }), job("test", [], ok)], { concurrency: null, failFast: true });
  assert.equal(r2.state, "SUCCEEDED");
});

test("engine: retries a retryable failure; a non-retryable one (timeout) is not retried", async () => {
  let n = 0;
  const r = await runGraph([job("t", [], async () => (++n < 2 ? { status: "failed", retryable: true } : { status: "succeeded" }), { retries: 2 })], { concurrency: null, failFast: true });
  assert.equal(r.state, "SUCCEEDED");
  assert.equal(r.jobs.get("t").attempts, 2);
  let m = 0;
  const r2 = await runGraph([job("t", [], async () => { m++; return { status: "failed", retryable: false, detail: "timed out" }; }, { retries: 3 })], { concurrency: null, failFast: true });
  assert.equal(r2.state, "FAILED");
  assert.equal(m, 1);
});

test("engine: cancelling stops running jobs and never starts waiting ones", async () => {
  const ac = new AbortController();
  const r = await runGraph([
    job("slow", [], (_a, signal) => new Promise((res) => { signal.addEventListener("abort", () => res({ status: "cancelled" })); setTimeout(() => ac.abort(), 20); })),
    job("later", ["slow"], ok),
  ], { concurrency: null, failFast: true, signal: ac.signal });
  assert.equal(r.state, "CANCELLED");
  assert.equal(r.jobs.get("slow").state, "CANCELLED");
  assert.equal(r.jobs.get("later").state, "CANCELLED");
});

test("engine: concurrency limit is respected; a thrown error is a failure, not a crash", async () => {
  let now = 0, max = 0;
  const tick = async () => { now++; max = Math.max(max, now); await new Promise((r) => setTimeout(r, 15)); now--; return { status: "succeeded" }; };
  await runGraph(["a", "b", "c", "d"].map((n) => job(n, [], tick)), { concurrency: 2, failFast: true });
  assert.equal(max, 2);
  const r = await runGraph([job("boom", [], async () => { throw new Error("kaput"); })], { concurrency: null, failFast: true });
  assert.equal(r.jobs.get("boom").state, "FAILED");
  assert.match(r.jobs.get("boom").reason, /kaput/);
});

test("engine: graph validation refuses cycles, unknown needs and duplicates", () => {
  assert.throws(() => validateGraph([job("a", ["b"], ok), job("b", ["a"], ok)]), (e) => e instanceof GraphError && /cycle: a -> b -> a|cycle: b -> a -> b/.test(e.message));
  assert.throws(() => validateGraph([job("a", ["zzz"], ok)]), /needs zzz/);
  assert.throws(() => validateGraph([job("a", [], ok), job("a", [], ok)]), /twice/);
});

// ---------------------------------------------------------------- config

const GOOD = `version: 1
project: { name: demo }
defaults: { timeout: 2m }
jobs:
  lint:
    run: ${node("process.exit(0)")}
    inputs: ["src/**"]
  test:
    run: ${node("process.exit(0)")}
    needs: [lint]
    retries: 1
    timeout: 30s
  docs:
    shell: "node -e 0"
    optional: true
workflows:
  quick: [[lint, docs]]
  full:
    description: everything
    jobs: [[lint, docs], test]
`;

test("config: a valid quietloop.yml compiles (durations, needs, optional, retries, workflows)", () => {
  const dir = repo(GOOD, { "src/a.js": "1\n" });
  try {
    const p = loadProject(dir);
    assert.equal(p.file, "quietloop.yml");
    assert.equal(p.jobs.test.timeoutMs, 30_000);
    assert.equal(p.jobs.lint.timeoutMs, 120_000);
    assert.deepEqual(p.jobs.test.needs, ["lint"]);
    assert.equal(p.jobs.docs.optional, true);
    assert.deepEqual(p.workflows.full.steps, [["lint", "docs"], ["test"]]);
    assert.equal(p.jobs.lint.exec.kind, "argv");
    assert.equal(p.jobs.docs.exec.kind, "shell");
  } finally { rm(dir); }
});

test("config: invalid files are refused with every problem named, never half-loaded", () => {
  const cases = [
    ["version: 2\njobs: {}\nworkflows: {}\n", /version must be 1/],
    ["version: 1\njobs:\n  a: { run: [node], shell: x }\nworkflows: {}\n", /exactly one of adapter, run or shell/],
    ["version: 1\njobs:\n  a: { run: [node], colour: red }\nworkflows: {}\n", /colour|Unrecognized/i],
    ["version: 1\njobs:\n  a: { run: [node], needs: [b] }\n  b: { run: [node], needs: [a] }\nworkflows: {}\n", /cycle/],
    ["version: 1\njobs:\n  a: { run: [node], needs: [nope] }\nworkflows: {}\n", /nope/],
    ["version: 1\njobs:\n  a: { run: [node], cwd: ../outside }\nworkflows: {}\n", /inside the repo/],
    ["version: 1\njobs:\n  a: { run: [node], timeout: forever }\nworkflows: {}\n", /duration|timeout/i],
    ["version: 1\njobs:\n  a: { run: [node] }\nworkflows:\n  w: [missing]\n", /missing/],
    ["version: 1\njobs:\n  a: { adapter: vitest, with: { reporter: evil } }\nworkflows: {}\n", /reporter|Unrecognized/i],
    ["version: 1\njobs:\n  a: { adapter: no-such-tool }\nworkflows: {}\n", /unknown adapter/],
    ["version: 1\njobs:\n  a: { run: [node] }\n  a: { run: [node] }\nworkflows: {}\n", /not valid YAML|duplicate|unique/i],
    ["version: 1\njobs:\n  '--force': { run: [node] }\nworkflows: {}\n", /name|Invalid/i],
  ];
  for (const [yml, re] of cases) {
    const dir = repo(yml);
    try {
      assert.throws(() => loadProject(dir), (e) => e instanceof ConfigError && re.test(e.message), `expected ${re} for:\n${yml}`);
      const v = cli(dir, ["validate"]);
      assert.equal(v.status, 1, v.stdout + v.stderr);
      assert.match(v.stdout, /INVALID/);
      const run = cli(dir, ["quick"]);
      assert.notEqual(run.status, 0, "an invalid config never runs");
    } finally { rm(dir); }
  }
});

test("config: durations parse strictly", () => {
  assert.equal(parseDuration("90s"), 90_000);
  assert.equal(parseDuration("2h"), 7_200_000);
  assert.equal(parseDuration(5), 5000, "a bare number is seconds");
  for (const bad of ["", "5 minutes", "-1s", "1e9h", "10 s"]) assert.ok(Number.isNaN(parseDuration(bad)), `${bad} should not parse`);
  // the 1s..24h range is the schema's job
  for (const t of ["0s", "500ms", "25h"]) {
    const dir = repo(`version: 1\njobs:\n  a: { run: [node], timeout: ${t} }\nworkflows: {}\n`);
    try { assert.throws(() => loadProject(dir), /1s to 24h/); } finally { rm(dir); }
  }
});

test("config: a broken config keeps the guard settings it can validate (the guard never switches off)", () => {
  const dir = repo("version: 1\njobs: {}\nworkflows: {}\nguard:\n  block: true\n  allow: [test-deleted]\nbogus: 1\n");
  try {
    assert.throws(() => loadProject(dir));
    assert.deepEqual(rawGuardConfig(dir).guard, { block: true, allow: ["test-deleted"] });
  } finally { rm(dir); }
});

// ---------------------------------------------------------------- running workflows from quietloop.yml

test("run: a workflow from quietloop.yml runs argv jobs without a shell, caches passes, and journals the run", () => {
  const dir = repo(GOOD, { "src/a.js": "1\n" });
  try {
    const r = cli(dir, ["run", "full"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /lint\s+PASS/);
    assert.match(r.stdout, /test\s+PASS/);
    assert.match(r.stdout, /RESULT: PASS/);
    const again = cli(dir, ["run", "full"]);
    assert.match(again.stdout, /lint\s+SKIP \(passed on this exact code\)/);
    const st = cli(dir, ["status", "last", "--json"]);
    const run = JSON.parse(st.stdout);
    assert.equal(run.state, "SUCCEEDED");
    assert.equal(run.jobs.lint.state, "SUCCEEDED");
    assert.match(cli(dir, ["runs"]).stdout, /SUCCEEDED\s+full/);
  } finally { rm(dir); }
});

test("run: shell metacharacters in an argv job are plain arguments, never run", () => {
  const marker = "pwned.txt";
  const dir = repo(`version: 1\njobs:\n  echo:\n    run: [${JSON.stringify(process.execPath.replace(/\\/g, "/"))}, "-e", "console.log(process.argv[1])", "x; node -e \\"require('fs').writeFileSync('${marker}','1')\\" $(touch ${marker})"]\nworkflows:\n  quick: [echo]\n`);
  try {
    const r = cli(dir, ["quick"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(existsSync(path.join(dir, marker)), false);
  } finally { rm(dir); }
});

test("run: a failing job blocks what needs it; optional failures are reported but do not fail the run", () => {
  const dir = repo(`version: 1
jobs:
  build: { run: ${node("process.exit(3)")} }
  e2e: { run: ${node("0")}, needs: [build] }
  spell: { run: ${node("process.exit(1)")}, optional: true }
  unit: { run: ${node("0")} }
workflows:
  all: [[build, spell, unit], e2e]
  soft: [[spell, unit]]
`);
  try {
    const r = cli(dir, ["run", "all"]);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /build\s+FAIL .*exit 3/);
    assert.match(r.stdout, /not run: .*e2e/);
    const run = JSON.parse(cli(dir, ["status", "--json"]).stdout);
    assert.equal(run.state, "FAILED");
    assert.equal(run.jobs.e2e.state, "BLOCKED");
    const soft = cli(dir, ["run", "soft"]);
    assert.equal(soft.status, 0, soft.stdout);
    assert.match(soft.stdout, /spell\s+FAIL .*\(optional\)/);
    assert.match(soft.stdout, /RESULT: PASS \(optional job\(s\) failed: spell\)/);
  } finally { rm(dir); }
});

test("run: retries mark a pass after a failure as FLAKY; a timeout kills the job and is not retried", () => {
  const flaky = `const f=require('path').join(process.cwd(),'.count');const n=require('fs').existsSync(f)?1:0;require('fs').writeFileSync(f,'1');process.exit(n?0:1)`;
  const dir = repo(`version: 1
jobs:
  flaky: { run: ${node(flaky)}, retries: 1 }
  hang: { run: ${node("setTimeout(()=>{},60000)")}, timeout: 1s, retries: 2 }
workflows:
  f: [flaky]
  h: [hang]
`);
  writeFileSync(path.join(dir, ".gitignore"), ".claude/state/\n.count\n");
  try {
    const r = cli(dir, ["f"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /RETRY after a failure \(attempt 1 of 2\)/);
    assert.match(r.stdout, /flaky\s+PASS .*FLAKY/);
    const t0 = Date.now();
    const h = cli(dir, ["h"]);
    assert.equal(h.status, 1);
    assert.match(h.stdout, /timed out after 1s/);
    assert.doesNotMatch(h.stdout, /RETRY/);
    assert.ok(Date.now() - t0 < 30_000, "the hung job was killed");
  } finally { rm(dir); }
});

test("run: a job's program must exist, and a path program must stay inside the repo", () => {
  const dir = repo(`version: 1
jobs:
  missing: { run: [definitely-not-a-program-xyz] }
  escape: { run: [../../evil.sh] }
workflows:
  a: [missing]
  b: [escape]
`);
  try {
    const a = cli(dir, ["a"]);
    assert.equal(a.status, 1);
    assert.match(a.stdout, /could not run: .*definitely-not-a-program-xyz/);
    const b = cli(dir, ["b"]);
    assert.equal(b.status, 1);
    assert.match(b.stdout + b.stderr, /outside the repo|inside the repo/);
  } finally { rm(dir); }
});

test("run: the default quick/full mean every job when the config defines neither", () => {
  const dir = repo(`version: 1\njobs:\n  a: { run: ${node("0")} }\n  b: { run: ${node("0")} }\nworkflows: {}\n`);
  try {
    const r = cli(dir, []);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /a\s+PASS/);
    assert.match(r.stdout, /b\s+PASS/);
  } finally { rm(dir); }
});

// ---------------------------------------------------------------- exec safety

test("exec: resolveProgram refuses programs outside the repo, unknown programs and Windows .cmd/.bat", () => {
  const dir = repo(null, { "tools/ok.js": "1\n" });
  try {
    assert.equal(resolveProgram(["node", "-v"], dir, dir)[0], process.execPath);
    assert.throws(() => resolveProgram(["../x/run.sh"], dir, dir), /repo/);
    // an absolute path is the config author's explicit choice (like a PATH lookup); it must still exist
    assert.throws(() => resolveProgram([path.join(tmpdir(), "no-such-x.sh")], dir, dir), /not found/);
    assert.throws(() => resolveProgram(["no-such-program-qq"], dir, dir), /not found|can't find/i);
    assert.throws(() => resolveProgram([], dir, dir));
    if (process.platform === "win32") {
      writeFileSync(path.join(dir, "tools", "x.cmd"), "@echo off\n");
      assert.throws(() => resolveProgram(["tools/x.cmd"], dir, dir), /\.cmd|\.bat|shell/);
    }
  } finally { rm(dir); }
});

test("exec: secrets from the environment and common token shapes are redacted from logs", () => {
  const env = { GITHUB_TOKEN: "ghp_abcdefghijklmnopqrstuvwxyz0123456789", MY_SECRET: "s3cr3t-value-123", SHORT_TOKEN: "abc", PATH: "/usr/bin" };
  const vals = secretValues(env);
  assert.ok(vals.includes("s3cr3t-value-123"));
  assert.ok(!vals.includes("abc"), "short values are not treated as secrets");
  const text = redact("token ghp_abcdefghijklmnopqrstuvwxyz0123456789 and s3cr3t-value-123 at https://user:hunter22@example.com/x", vals);
  assert.doesNotMatch(text, /ghp_abc|s3cr3t|hunter22/);
});

test("exec: runProcess writes the redacted log, times out with the process tree killed, and can be cancelled", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ql-exec-"));
  try {
    const secret = "very-secret-value-42";
    const r = await runProcess({ argv: [process.execPath, "-e", `console.log("value=" + process.env.API_SECRET)`], cwd: dir, env: { API_SECRET: secret }, timeoutMs: 20_000, logPath: path.join(dir, "a.log") });
    assert.equal(r.ok, true);
    assert.doesNotMatch(readFileSync(path.join(dir, "a.log"), "utf8"), new RegExp(secret));
    const t = await runProcess({ argv: [process.execPath, "-e", "setInterval(()=>{},1000)"], cwd: dir, timeoutMs: 500, logPath: path.join(dir, "b.log") });
    assert.equal(t.timedOut, true);
    assert.equal(t.ok, false);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const c = await runProcess({ argv: [process.execPath, "-e", "setInterval(()=>{},1000)"], cwd: dir, timeoutMs: 20_000, signal: ac.signal, logPath: path.join(dir, "c.log") });
    assert.equal(c.cancelled, true);
  } finally { rm(dir); }
});

// ---------------------------------------------------------------- journal and lock

test("journal: a run whose process died is marked INTERRUPTED, with its unfinished jobs", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ql-journal-"));
  try {
    const j = new Journal(dir, { workflow: "full", mode: "full", tree: "abc", config: "x" });
    j.write({ type: "job", job: "test", state: "RUNNING", attempt: 1 });
    const file = path.join(dir, "runs", `${j.id}.jsonl`);
    // rewrite the header with a pid that is not running
    const lines = readFileSync(file, "utf8").split("\n");
    const head = JSON.parse(lines[0]); head.pid = 999999; lines[0] = JSON.stringify(head);
    writeFileSync(file, lines.join("\n"));
    assert.deepEqual(markInterrupted(dir), [j.id]);
    const r = findRun(dir, j.id);
    assert.equal(r.state, "INTERRUPTED");
    assert.equal(r.jobs.test.state, "INTERRUPTED");
    assert.deepEqual(markInterrupted(dir), [], "marked once");
    assert.equal(findRun(dir, "../../etc/passwd"), null, "run ids are checked, not used as paths");
  } finally { rm(dir); }
});

test("lock: a run waits (QUEUED) while another live process holds the lock; a dead holder's lock is taken over", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ql-lock-"));
  const holder = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { stdio: "ignore" });
  try {
    writeFileSync(path.join(dir, "run.lock"), JSON.stringify({ pid: holder.pid, at: new Date().toISOString() }));
    let waitedFor = 0;
    const second = acquireLock(dir, (pid) => { waitedFor = pid; });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(waitedFor, holder.pid);
    holder.kill();
    (await second)();
    assert.equal(existsSync(path.join(dir, "run.lock")), false, "released");
    await assert.rejects(acquireLock(dir, () => {}).then((rel) => acquireLock(dir, () => {}).finally(rel)), /already holds/);
    writeFileSync(path.join(dir, "run.lock"), JSON.stringify({ pid: 999999, at: new Date().toISOString() }));
    let waitedDead = false;
    (await acquireLock(dir, () => { waitedDead = true; }))();
    assert.equal(waitedDead, false);
  } finally { holder.kill(); rm(dir); }
});

// ---------------------------------------------------------------- policy pin

test("policy: pinning is refused in CI, under an AI agent or MCP, and without a terminal", () => {
  assert.match(pinRefusal({ CI: "true" }, true), /not in CI/);
  assert.match(pinRefusal({ CLAUDECODE: "1" }, true), /AI agent/);
  assert.match(pinRefusal({ QUIETLOOP_MCP: "1" }, true), /AI agent/);
  assert.match(pinRefusal({}, false), /interactive terminal/);
  assert.equal(pinRefusal({}, true), null);
  const dir = repo(GOOD, { "src/a.js": "1\n" });
  try {
    const r = cli(dir, ["policy", "pin"], { CLAUDECODE: "1" });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /refused/);
    assert.equal(existsSync(path.join(HOME, "pins.json")) && readFileSync(path.join(HOME, "pins.json"), "utf8").includes(dir.replace(/\\/g, "\\\\")), false);
  } finally { rm(dir); }
});

test("policy: a pinned policy lets runs through; a changed check config is BLOCKED until re-pinned", () => {
  const dir = repo(GOOD, { "src/a.js": "1\n" });
  const home = mkdtempSync(path.join(tmpdir(), "ql-pin-home-"));
  const env = { QUIETLOOP_HOME: home };
  try {
    process.env.QUIETLOOP_HOME = home;
    writePin(dir, loadProject(dir));
    assert.equal(pinStatus(dir, loadProject(dir)).state, "match");
    assert.equal(cli(dir, ["quick"], env).status, 0);
    // an agent weakens the check: the test job no longer tests anything
    writeFileSync(path.join(dir, "quietloop.yml"), GOOD.replace("retries: 1", "retries: 1\n    optional: true"));
    const r = cli(dir, ["full"], env);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /POLICY: BLOCKED/);
    assert.match(r.stdout, /RESULT: FAIL \(policy\)/);
    assert.doesNotMatch(r.stdout, /PASS/);
    assert.equal(cli(dir, ["validate"], env).status, 1);
    const rec = JSON.parse(cli(dir, ["receipt", "--json"], env).stdout);
    assert.equal(rec.verdict, "not-verified");
    assert.equal(rec.policy.pin, "mismatch");
    // formatting-only edits (comments) don't change the policy
    writeFileSync(path.join(dir, "quietloop.yml"), `# a comment\n${GOOD}`);
    assert.equal(cli(dir, ["quick"], env).status, 0);
  } finally { delete process.env.QUIETLOOP_HOME; rm(dir); rm(home); }
});

test("policy: a pin applies however the repo path is spelled (Windows case and short names)", { skip: process.platform !== "win32" }, () => {
  const dir = repo(GOOD, { "src/a.js": "1\n" });
  const home = mkdtempSync(path.join(tmpdir(), "ql-pin-case-"));
  try {
    process.env.QUIETLOOP_HOME = home;
    // the same folder, spelled with another case (as a short 8.3 name or a typed path would be)
    const other = dir.replace(/^[a-z]:/i, (d) => (d === d.toUpperCase() ? d.toLowerCase() : d.toUpperCase())).replace(/ql-platform-/i, (s) => s.toUpperCase());
    assert.notEqual(other, dir);
    writePin(other, loadProject(dir));
    assert.equal(pinStatus(dir, loadProject(dir)).state, "match", "pinned under another spelling: must still apply");
  } finally { delete process.env.QUIETLOOP_HOME; rm(dir); rm(home); }
});

test("policy: in CI the expected fingerprint comes from QUIETLOOP_POLICY_SHA256", () => {
  const dir = repo(GOOD, { "src/a.js": "1\n" });
  try {
    const fp = policyFingerprint(loadProject(dir));
    assert.equal(cli(dir, ["quick"], { QUIETLOOP_POLICY_SHA256: fp }).status, 0);
    const r = cli(dir, ["quick"], { QUIETLOOP_POLICY_SHA256: "0".repeat(64) });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /POLICY: BLOCKED/);
  } finally { rm(dir); }
});

test("policy: QUIETLOOP_POLICY_SHA256 can't override a local pin", () => {
  const dir = repo(GOOD, { "src/a.js": "1\n" });
  const home = mkdtempSync(path.join(tmpdir(), "ql-pin-env-"));
  try {
    process.env.QUIETLOOP_HOME = home;
    writePin(dir, loadProject(dir));
    const wrong = pinStatus(dir, loadProject(dir), { QUIETLOOP_POLICY_SHA256: "0".repeat(64) });
    assert.equal(wrong.state, "mismatch", "both must match");
    assert.equal(wrong.source, "env");
    assert.equal(pinStatus(dir, loadProject(dir), { QUIETLOOP_POLICY_SHA256: wrong.fingerprint }).source, "local");
    assert.equal(pinStatus(dir, loadProject(dir), {}).state, "match");
    // an agent weakens the check, then sets the variable to the new fingerprint
    writeFileSync(path.join(dir, "quietloop.yml"), GOOD.replace("retries: 1", "retries: 1\n    optional: true"));
    const fp = policyFingerprint(loadProject(dir));
    const s = pinStatus(dir, loadProject(dir), { QUIETLOOP_POLICY_SHA256: fp });
    assert.equal(s.state, "mismatch");
    assert.equal(s.source, "local");
    assert.equal(s.expected, wrong.fingerprint);
    assert.match(cli(dir, ["full"], { QUIETLOOP_HOME: home, QUIETLOOP_POLICY_SHA256: fp }).stdout, /POLICY: BLOCKED/);
  } finally { delete process.env.QUIETLOOP_HOME; rm(dir); rm(home); }
});

// ---------------------------------------------------------------- claims (import) and receipt v3

test("import: a JUnit result from elsewhere is a CLAIM: the receipt says so and the verdict is verified-with-claims", () => {
  const dir = repo(`version: 1
jobs:
  unit: { run: ${node("0")} }
  e2e: { run: ${node("process.exit(1)")} }
workflows:
  full: [[unit], [e2e]]
  quick: [unit]
`);
  try {
    cli(dir, ["quick"]);
    writeFileSync(path.join(dir, "e2e.xml"), `<?xml version="1.0"?><testsuites><testsuite name="e2e" tests="2"><testcase name="login" classname="e2e"/><testcase name="logout" classname="e2e"/></testsuite></testsuites>`);
    const imp = cli(dir, ["import", "e2e", "--junit", "e2e.xml", "--note", "device lab run 77"]);
    assert.equal(imp.status, 0, imp.stdout + imp.stderr);
    assert.match(imp.stdout, /IMPORTED e2e: pass \(2\/2 passed\) as a CLAIMED result/);
    const r = JSON.parse(cli(dir, ["receipt", "--json"]).stdout);
    assert.equal(r.receipt, 3);
    assert.equal(r.verdict, "verified-with-claims");
    const e2e = r.checks.find((c) => c.name === "e2e");
    assert.equal(e2e.evidence, "claimed");
    assert.equal(e2e.claim.note, "device lab run 77");
    assert.equal(r.checks.find((c) => c.name === "unit").evidence, "observed");
    assert.match(cli(dir, ["receipt"]).stdout, /claimed \(junit:e2e\.xml\)/);
    // the claim is for this exact code only
    writeFileSync(path.join(dir, "src.js"), "changed\n");
    assert.equal(JSON.parse(cli(dir, ["receipt", "--json"]).stdout).checks.find((c) => c.name === "e2e").result, "not-run");
  } finally { rm(dir); }
});

test("import: refuses unknown jobs, empty or hostile reports, and multi-line notes", () => {
  const dir = repo(`version: 1\njobs:\n  e2e: { run: ${node("0")} }\nworkflows: {}\n`);
  try {
    writeFileSync(path.join(dir, "empty.xml"), `<testsuites></testsuites>`);
    writeFileSync(path.join(dir, "xxe.xml"), `<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><testsuites><testsuite><testcase name="&e;"/></testsuite></testsuites>`);
    writeFileSync(path.join(dir, "ok.xml"), `<testsuites><testsuite><testcase name="a"/></testsuite></testsuites>`);
    assert.equal(cli(dir, ["import", "nope", "--junit", "ok.xml"]).status, 2);
    assert.match(cli(dir, ["import", "e2e", "--junit", "empty.xml"]).stderr, /no test cases/);
    assert.match(cli(dir, ["import", "e2e", "--junit", "xxe.xml"]).stderr, /not a JUnit report.*(DOCTYPE|entit)/i);
    assert.equal(cli(dir, ["import", "e2e", "--junit", "ok.xml", "--note", "a\nb"]).status, 2);
    assert.equal(cli(dir, ["import", "e2e"]).status, 2);
  } finally { rm(dir); }
});

test("receipt: an optional failure is listed but does not stop verification; --workflow picks the jobs covered", () => {
  const dir = repo(`version: 1
jobs:
  unit: { run: ${node("0")} }
  spell: { run: ${node("process.exit(1)")}, optional: true }
  slow: { run: ${node("0")} }
workflows:
  full: [[unit, spell]]
  nightly: [slow]
`);
  try {
    cli(dir, ["full"]);
    const r = JSON.parse(cli(dir, ["receipt", "--json"]).stdout);
    assert.equal(r.verdict, "verified");
    assert.equal(r.checks.find((c) => c.name === "spell").mandatory, false);
    assert.ok(r.reasons.some((x) => /optional spell failed/.test(x)));
    assert.equal(r.workflow.name, "full");
    const n = JSON.parse(cli(dir, ["receipt", "--json", "--workflow", "nightly"]).stdout);
    assert.deepEqual(n.checks.map((c) => c.name), ["slow"]);
    assert.equal(n.verdict, "not-verified");
    assert.equal(cli(dir, ["receipt", "--workflow", "nope"]).status, 2);
  } finally { rm(dir); }
});

// ---------------------------------------------------------------- read-only commands

test("commands: workflows, validate, detect and status give useful output and JSON", () => {
  const dir = repo(GOOD, { "src/a.js": "1\n", "package.json": JSON.stringify({ name: "x", scripts: { test: "vitest run", lint: "eslint ." } }) });
  try {
    const w = cli(dir, ["workflows"]);
    assert.equal(w.status, 0, w.stderr);
    assert.match(w.stdout, /full: \[lint \| docs\] → test/);
    assert.match(w.stdout, /docs: shell .* optional/);
    const wj = JSON.parse(cli(dir, ["workflows", "--json"]).stdout);
    assert.equal(wj.jobs.test.retries, 1);
    assert.match(wj.workflows.full.fingerprint, /^[0-9a-f]{64}$/);
    const v = cli(dir, ["validate", "--json"]);
    assert.equal(v.status, 0);
    assert.equal(JSON.parse(v.stdout).valid, true);
    const d = JSON.parse(cli(dir, ["detect", "--json"]).stdout);
    assert.equal(d.config, "quietloop.yml");
    assert.equal(d.configValid, true);
    assert.deepEqual(d.scripts.sort(), ["lint", "test"]);
    assert.ok(d.adapters.includes("npm-script"));
    assert.ok(!d.adapters.includes("vitest"), "vitest is not installed in the fixture");
    assert.equal(cli(dir, ["status"]).status, 1, "no runs yet");
    assert.equal(cli(dir, ["status", "nonsense"]).status, 1);
  } finally { rm(dir); }
});

test("init --yaml: writes a valid quietloop.yml with adapters for recognised tools", () => {
  const dir = repo(null, { "package.json": JSON.stringify({ name: "x", scripts: { typecheck: "tsc --noEmit", test: "vitest run", lint: "eslint .", build: "vite build" }, devDependencies: { typescript: "5", vitest: "3", eslint: "9" } }) });
  try {
    const d = detectYaml(dir);
    assert.match(d.text, /adapter: tsc/);
    assert.match(d.text, /adapter: vitest/);
    const r = cli(dir, ["init", "--yaml"]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(path.join(dir, "quietloop.yml")));
    const v = cli(dir, ["validate"]);
    assert.equal(v.status, 0, v.stdout + v.stderr);
    assert.match(v.stdout, /^VALID/);
    assert.match(readFileSync(path.join(dir, "quietloop.yml"), "utf8"), /run:\n\s+- npm\n\s+- run\n\s+- lint/);
    assert.match(cli(dir, ["init", "--yaml"]).stdout, /already exists/);
  } finally { rm(dir); }
});

// ---------------------------------------------------------------- MCP

test("mcp: new tools map to fixed CLI arguments and refuse anything else", () => {
  const names = TOOLS.map((t) => t.name);
  for (const n of ["detect_project", "list_workflows", "validate_workflow", "run_workflow", "get_execution_status", "get_execution_report", "verify_receipt"]) assert.ok(names.includes(n), n);
  assert.ok(!names.some((n) => /pin|policy|import|deploy/.test(n)), "no tool lets an agent pin, import claims or deploy");
  assert.deepEqual(cliArgs("run_workflow", { workflow: "full", changed: true }), ["run", "full", "--changed"]);
  assert.deepEqual(cliArgs("get_execution_status", {}), ["status", "last", "--brief"]);
  assert.deepEqual(cliArgs("get_execution_report", { run: "20261208T101010-abcdef" }), ["status", "20261208T101010-abcdef"]);
  assert.deepEqual(cliArgs("verify_receipt", { file: "out/receipt.json" }), ["verify-receipt", "out/receipt.json"]);
  assert.deepEqual(cliArgs("receipt", { workflow: "full" }), ["receipt", "--workflow", "full"]);
  assert.throws(() => cliArgs("run_workflow", {}), /required/);
  assert.throws(() => cliArgs("run_workflow", { workflow: "--force" }), /plain name/);
  assert.throws(() => cliArgs("get_execution_report", { run: "../../x" }), /run id/);
  for (const f of ["../secret.json", "/etc/x.json", "C:/x.json", "-x.json", "a.txt", "a/../../b.json"]) assert.throws(() => cliArgs("verify_receipt", { file: f }), f);
  assert.throws(() => cliArgs("list_workflows", { extra: 1 }), /Unknown argument/);
  assert.throws(() => cliArgs("policy_pin", {}), /Unknown tool/);
});

test("mcp: a call through the server runs list_workflows in the server's directory, marked as agent-driven", async () => {
  const dir = repo(GOOD, { "src/a.js": "1\n" });
  try {
    const child = spawn(process.execPath, [BIN, "mcp"], { cwd: dir, env: ENV, stdio: ["pipe", "pipe", "inherit"] });
    let buf = "";
    const replies = [];
    child.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { replies.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
    const wait = async (n) => { for (let k = 0; k < 400 && replies.length < n; k++) await new Promise((r) => setTimeout(r, 50)); };
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_workflows", arguments: {} } }) + "\n");
    await wait(1);
    assert.match(replies[0].result.content[0].text, /full: \[lint \| docs\] → test/);
    child.stdin.end();
    await new Promise((r) => child.on("close", r));
  } finally { rm(dir); }
});

test("examples: every examples/*/quietloop.yml is valid", () => {
  const examples = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "examples");
  const names = readdirSync(examples).filter((n) => existsSync(path.join(examples, n, "quietloop.yml")));
  assert.ok(names.length >= 3);
  for (const n of names) {
    const yml = readFileSync(path.join(examples, n, "quietloop.yml"), "utf8");
    // the folders the example's jobs run in
    const dirs = Object.fromEntries([...yml.matchAll(/^\s+cwd: (\S+)/gm)].map((m) => [`${m[1]}/.keep`, ""]));
    const dir = repo(yml, dirs);
    try {
      const p = loadProject(dir);
      assert.ok(Object.keys(p.workflows).includes("full"), `${n} has a full workflow`);
      assert.equal(cli(dir, ["validate"]).status, 0, n);
    } finally { rm(dir); }
  }
});

test("cleanup", () => { rm(HOME); });
