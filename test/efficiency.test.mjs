// Context and token efficiency: output reduction, bounded log access, MCP response profiles, per-run measurements,
// the efficiency report, and adversarial cache cases. Nothing here may weaken a check: failures, guard findings and
// mandatory results must be visible in every profile.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractErrors } from "../dist/gate.js";
import { readLog, parseLogArgs } from "../dist/log.js";
import { cliArgs, handle, TOOLS } from "../dist/mcp.js";
import { buildEfficiencyReport, efficiencyReport } from "../dist/stats.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "quietloop.mjs");
const HOME = mkdtempSync(path.join(tmpdir(), "ql-eff-home-"));
const ENV = { ...process.env, QUIETLOOP_HOME: HOME, DO_NOT_TRACK: "1" };
process.env.QUIETLOOP_HOME = HOME;
process.env.DO_NOT_TRACK = "1";

const ql = (dir, ...args) => spawnSync(process.execPath, [BIN, ...args], { cwd: dir, encoding: "utf8", env: ENV });

function makeRepo(yml, files = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "ql-eff-"));
  const sh = (args) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  sh(["init", "-q"]);
  sh(["config", "user.email", "t@example.com"]);
  sh(["config", "user.name", "t"]);
  writeFileSync(path.join(dir, ".gitignore"), ".claude/state/\n");
  writeFileSync(path.join(dir, "quietloop.yml"), yml);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
  sh(["add", "-A"]);
  sh(["commit", "-qm", "init"]);
  return dir;
}
const cleanup = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
const call = async (dir, name, args = {}) => (await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, dir)).result;
const size = (r) => JSON.stringify(r).length;

const NOISY_FAIL = [
  'for (let i=0;i<300;i++) console.log("FAIL tests/a"+(i%9)+".test.ts > suite > case "+i);',
  'for (let i=0;i<40;i++){ console.log("AssertionError: expected "+i+" to be 2"); console.log("    at Object.<anonymous> (/x/src/z.test.ts:"+i+":5)"); }',
  'for (let i=0;i<3000;i++) console.log("noise line "+i+" timing "+i+"ms");',
  "process.exitCode = 1;", // not process.exit(1): on Linux it would cut off piped output
].join("\n");
const NOISY_OK = 'for (let i=0;i<4000;i++) console.log("  ok test number "+i);\n';
const YML = `version: 1
project: { name: eff }
jobs:
  ok: { run: [node, ok.js] }
  bad: { run: [node, bad.js] }
workflows:
  quick: [[ok, bad]]
  green: [[ok]]
`;
const FILES = { "ok.js": NOISY_OK, "bad.js": NOISY_FAIL };

// ---- 1. output reduction ----------------------------------------------------------------------------------------

test("repeated messages are shown once with a count, not silently dropped", () => {
  const e = extractErrors(Array.from({ length: 5 }, () => "Error: same message").join("\n"));
  assert.deepEqual(e.lines, ["Error: same message (×5)"]);
});

test("generic lines that differ only by numbers collapse; locations and failing tests never do", () => {
  const generic = extractErrors(Array.from({ length: 9 }, (_, i) => `Error: timeout after ${1000 + i}ms waiting`).join("\n"));
  assert.equal(generic.lines.length, 2);
  assert.match(generic.lines[1], /\+7 similar line\(s\) not shown/);
  const tsc = extractErrors(Array.from({ length: 9 }, (_, i) => `src/a.ts(${i + 1},1): error TS2322: Type 'x' is not assignable`).join("\n"));
  assert.equal(tsc.lines.length, 10, "9 distinct type errors stay (one file header + 9 rows)");
  const fails = extractErrors(Array.from({ length: 9 }, (_, i) => `FAIL case ${i}`).join("\n"));
  assert.equal(fails.lines.length, 9, "9 failing tests are 9 problems");
});

test("a failure keeps its first user-code stack frame, together with it when collapsed", () => {
  const log = Array.from({ length: 6 }, (_, i) => `AssertionError: expected ${i} to be 2\n    at Object.<anonymous> (/node_modules/vitest/a.js:1:1)\n    at Object.<anonymous> (/x/src/z.test.ts:${10 + i}:5)`).join("\n");
  const e = extractErrors(log);
  assert.equal(e.lines.filter((l) => /z\.test\.ts/.test(l)).length, 2, "two kept, the other four are collapsed with their frames");
  assert.ok(!e.lines.some((l) => /node_modules/.test(l)));
  assert.match(e.lines[1], /z\.test\.ts:10:5/);
});

test("the cap is explicit: hidden count is reported and the header says how to get the rest", () => {
  const e = extractErrors(Array.from({ length: 100 }, (_, i) => `f.ts(${i},1): error TS1: e${i}`).join("\n"), 40);
  assert.equal(e.lines.length, 40);
  assert.equal(e.cut, true);
  assert.ok(e.hidden > 0);
  const dir = makeRepo(YML, FILES);
  try {
    const out = ql(dir, "quick").stdout;
    assert.match(out, /first 40 lines shown, \d+ more hidden: quietloop log bad --grep/);
    assert.match(out, /RESULT: FAIL \(bad\)/);
  } finally { cleanup(dir); }
});

// ---- 2. bounded log access ---------------------------------------------------------------------------------------

test("quietloop log: bounded by default and by cap, grep with context, ranges, tail", () => {
  const dir = makeRepo(YML, FILES);
  try {
    ql(dir, "quick");
    const def = readLog(dir, "bad");
    assert.equal(def.returned.length, 60);
    assert.equal(def.truncated, true);
    assert.ok(def.totalLines > 3000);
    assert.equal(readLog(dir, "bad", { max: 100000 }).returned.length, 400, "never more than 400 lines");
    const g = readLog(dir, "bad", { grep: "assertionerror: expected 7 ", context: 1, max: 5 });
    assert.ok(g.matches >= 1);
    assert.match(g.text, /AssertionError: expected 7 to be 2/);
    assert.deepEqual(readLog(dir, "bad", { from: 10, to: 12 }).returned, [10, 11, 12]);
    assert.equal(readLog(dir, "bad", { tail: 3 }).returned.at(-1), def.totalLines);
    const cli = ql(dir, "log", "bad", "--grep", "case 299");
    assert.equal(cli.status, 0);
    assert.match(cli.stdout, /FAIL tests\/a\d\.test\.ts > suite > case 299/);
  } finally { cleanup(dir); }
});

test("quietloop log refuses names that are not plain job names and says when there is no log", () => {
  const dir = makeRepo(YML, FILES);
  try {
    for (const bad of ["../x", "..\\x", "a/b", "-x", "", "x".repeat(200)]) assert.throws(() => readLog(dir, bad), /plain job name/, bad);
    assert.throws(() => readLog(dir, "ok"), /No log for ok/);
    assert.throws(() => parseLogArgs(["bad", "--lines", "9-3"]), /range/);
    assert.throws(() => parseLogArgs(["bad", "--max"]), /whole number/);
    assert.throws(() => parseLogArgs(["bad", "--nope"]), /Unknown option/);
  } finally { cleanup(dir); }
});

// ---- 3. MCP profiles, payload sizes, consistency -------------------------------------------------------------------

test("MCP reply sizes: compact < standard < detailed <= full on a noisy failure; green compact never larger", async () => {
  const dir = makeRepo(YML, FILES);
  try {
    const compact = await call(dir, "run_checks", { profile: "quick", detail: "compact" });
    const standard = await call(dir, "run_checks", { profile: "quick" });
    const detailed = await call(dir, "run_checks", { profile: "quick", detail: "detailed" });
    const full = await call(dir, "run_checks", { profile: "quick", detail: "full" });
    assert.ok(size(compact) < size(standard), `compact ${size(compact)} < standard ${size(standard)}`);
    assert.ok(size(standard) < size(detailed));
    assert.ok(size(detailed) <= size(full));
    assert.ok(size(full) < 40_000, "even full is bounded");
    assert.ok(size(compact) < 1200, `compact failure under 1200 bytes (was ${size(compact)})`);
    const gc = await call(dir, "run_checks", { gates: ["ok"], detail: "compact" });
    const gs = await call(dir, "run_checks", { gates: ["ok"] });
    assert.ok(size(gc) <= size(gs) + 40, `green compact ${size(gc)} vs standard ${size(gs)}`);
    assert.ok(size(gc) < 400);
  } finally { cleanup(dir); }
});

test("MCP: a failing mandatory check, its name and a way to get more are in every profile; text and data agree", async () => {
  const dir = makeRepo(YML, FILES);
  try {
    for (const detail of ["compact", "standard", "detailed", "full"]) {
      const r = await call(dir, "run_checks", { profile: "quick", detail });
      const text = r.content[0].text;
      assert.match(text, /FAIL/, detail);
      assert.match(text, /bad/, detail);
      assert.equal(r.isError, false, "a red check is a result, not a tool error");
      if (detail === "standard") assert.equal(r.structuredContent, undefined, "default reply is unchanged: text only");
      else {
        assert.equal(r.structuredContent.result, "fail");
        assert.deepEqual(r.structuredContent.failed.map((f) => f.job), ["bad"]);
        assert.ok(r.structuredContent.failed[0].lines > 100);
      }
    }
    const compact = await call(dir, "run_checks", { profile: "quick", detail: "compact" });
    assert.match(compact.content[0].text, /get_job_log job=bad/);
    const more = await call(dir, "get_job_log", { job: "bad", grep: "case 250", max: 3 });
    assert.match(more.content[0].text, /case 250/);
    assert.ok(size(more) < 600);
  } finally { cleanup(dir); }
});

test("MCP compact: guard findings and an optional failure are shown, and a green run says so in one line", async () => {
  const dir = makeRepo(`version: 1
jobs:
  ok: { run: [node, ok.js] }
  extra: { run: [node, bad.js], optional: true }
workflows:
  quick: [[ok, extra]]
`, FILES);
  try {
    writeFileSync(path.join(dir, "quietloop.yml"), readFileSync(path.join(dir, "quietloop.yml"), "utf8") + "# edited\n");
    const r = await call(dir, "run_checks", { profile: "quick", detail: "compact" });
    const t = r.content[0].text;
    assert.match(t, /^PASS quick: \d+ ran, \d+ cached/);
    assert.match(t, /extra \(optional\)/, "optional failure is reported, not hidden");
    assert.match(t, /GUARD: \d+ possible tampering/, "guard findings survive compaction");
    assert.equal(r.structuredContent.result, "pass");
    assert.ok(r.structuredContent.guardFindings >= 1);
  } finally { cleanup(dir); }
});

test("MCP: cached jobs are counted; a second green call is one short line", async () => {
  const dir = makeRepo(YML, FILES);
  try {
    await call(dir, "run_checks", { gates: ["ok"] });
    const r = await call(dir, "run_checks", { gates: ["ok"], detail: "compact" });
    assert.match(r.content[0].text, /^PASS ok: 0 ran, 1 cached/);
    assert.deepEqual(r.structuredContent, { result: "pass", ran: 0, cached: 1 });
  } finally { cleanup(dir); }
});

test("MCP arguments: detail and get_job_log are validated; unknown or malformed values are refused", () => {
  assert.throws(() => cliArgs("run_checks", { detail: "everything" }), /detail must be one of/);
  assert.throws(() => cliArgs("run_checks", { detail: 3 }), /detail must be one of/);
  assert.throws(() => cliArgs("get_execution_status", { detail: "compact" }), /Unknown argument/);
  assert.deepEqual(cliArgs("run_checks", { gates: ["ok"], detail: "compact" }), ["ok", "--max-lines", "6"]);
  assert.deepEqual(cliArgs("run_checks", { gates: ["ok"], detail: "standard" }), ["ok"], "standard adds nothing");
  assert.deepEqual(cliArgs("get_job_log", { job: "bad", grep: "case 1", lines: "3-9", tail: 5, max: 20, context: 2 }),
    ["log", "bad", "--grep", "case 1", "--lines", "3-9", "--tail", "5", "--max", "20", "--context", "2"]);
  for (const bad of [{ job: "--force" }, { job: "a b" }, { job: "ok", grep: "" }, { job: "ok", grep: "x\ny" }, { job: "ok", grep: "x".repeat(201) },
    { job: "ok", lines: "9" }, { job: "ok", lines: "1-2;rm" }, { job: "ok", tail: 0 }, { job: "ok", tail: 401 }, { job: "ok", max: 1.5 }, { job: "ok", context: 11 }, { job: "ok", tail: "5" }]) {
    assert.throws(() => cliArgs("get_job_log", bad), Error, JSON.stringify(bad));
  }
  assert.throws(() => cliArgs("get_job_log", {}), /job is required/);
});

test("MCP tool list stays small (it is paid once per session by every agent)", async () => {
  const list = await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const bytes = JSON.stringify(list).length;
  assert.ok(bytes < 3700, `tools/list is ${bytes} bytes; it was 4169 before 0.10`);
  assert.ok(TOOLS.some((t) => t.name === "get_job_log"));
  assert.ok(list.result.tools.every((t) => t.inputSchema.type === "object"));
  const init = await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.ok(JSON.stringify(init).length < 700);
  assert.match(init.result.instructions, /Never weaken tests/);
});

test("MCP: an agent cannot use the new tools to skip a mandatory check or change policy", () => {
  for (const t of TOOLS) assert.ok(!/pin|import|skip|force/i.test(t.name), t.name);
  assert.throws(() => cliArgs("run_checks", { force: true }), /Unknown argument/);
  assert.throws(() => cliArgs("run_checks", { detail: "compact", skip: ["bad"] }), /Unknown argument/);
});

// ---- 4. per-run measurements and the report --------------------------------------------------------------------------

test("--json carries the per-run efficiency record, labelled as an estimate", () => {
  const dir = makeRepo(YML, FILES);
  try {
    const r = ql(dir, "quick", "--json");
    const j = JSON.parse(r.stdout);
    const e = j.efficiency;
    assert.match(e.method, /estimate/);
    assert.match(e.method, /not provider billing/);
    assert.ok(e.rawBytes > 100_000, `raw ${e.rawBytes}`);
    assert.ok(e.returnedBytes > 0 && e.returnedBytes < e.rawBytes);
    assert.equal(e.estRawTokens, Math.ceil(e.rawBytes / 4));
    assert.equal(e.estReturnedTokens, Math.ceil(e.returnedBytes / 4));
    assert.equal(e.estTokensAvoided, e.estRawTokens - e.estReturnedTokens);
    assert.ok(e.reductionPct >= 0 && e.reductionPct <= 100);
    assert.deepEqual(e.jobs, { executed: 2, skipped: 0, passed: 1, failed: 1 });
    const again = JSON.parse(ql(dir, "ok", "--json").stdout).efficiency;
    assert.deepEqual(again.jobs, { executed: 0, skipped: 1, passed: 0, failed: 0 });
    assert.ok(again.rawBytes > 30_000, "a cached job still counts the output the agent would otherwise have read");
    assert.equal(JSON.parse(r.stdout).gates.find((g) => g.name === "bad").errorsTotal > 100, true);
  } finally { cleanup(dir); }
});

test("report --efficiency: numbers, comparison with the previous period, JSON, no billing claim", () => {
  const home = mkdtempSync(path.join(tmpdir(), "ql-rep-"));
  try {
    const now = Date.now();
    const at = (daysAgo) => new Date(now - daysAgo * 86_400_000).toISOString();
    const ev = [
      { t: at(1), kind: "gate", repo: "r", gate: "a", outcome: "pass", secs: 10, logChars: 4000, shownChars: 40 },
      { t: at(1), kind: "gate", repo: "r", gate: "a", outcome: "skip", savedSecs: 10, savedChars: 4000, shownChars: 40 },
      { t: at(1), kind: "gate", repo: "r", gate: "b", outcome: "fail", secs: 5, logChars: 8000, shownChars: 400 },
      { t: at(1), kind: "run", repo: "r", result: "fail", shownChars: 20 },
      { t: at(2), kind: "run", repo: "r", result: "pass", shownChars: 20 },
      { t: at(2), kind: "mcp", tool: "run_checks", detail: "compact", returnedBytes: 300 },
      { t: at(2), kind: "mcp", tool: "run_checks", detail: "standard", returnedBytes: 700 },
      { t: at(9), kind: "gate", repo: "r", gate: "a", outcome: "pass", secs: 3, logChars: 1000, shownChars: 100 },
    ];
    writeFileSync(path.join(home, "runs.jsonl"), ev.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const prev = process.env.QUIETLOOP_HOME;
    process.env.QUIETLOOP_HOME = home;
    try {
      const r = efficiencyReport(7, now);
      assert.equal(r.current.runs, 2);
      assert.equal(r.current.runsPassed, 1);
      assert.equal(r.current.successRatePct, 50);
      assert.deepEqual(r.current.jobs, { executed: 2, skipped: 1, passed: 1, failed: 1 });
      assert.equal(r.current.cacheHitRatePct, 33);
      assert.equal(r.current.rawBytes, 4000 + 4000 + 8000);
      assert.equal(r.current.returnedBytes, 40 + 40 + 400 + 20 + 20);
      assert.equal(r.current.estTokensAvoided, Math.ceil(16000 / 4) - Math.ceil(520 / 4));
      assert.equal(r.current.secsAvoided, 10);
      assert.equal(r.current.mcp.calls, 2);
      assert.equal(r.current.mcp.byDetail.compact.avgReturnedBytes, 300);
      assert.equal(r.previous.rawBytes, 1000);
      assert.equal(typeof r.tokensAvoidedChangePct, "number");
      const text = buildEfficiencyReport(7, now);
      assert.match(text, /estimates/);
      assert.match(text, /not provider billing/);
      assert.match(text, /Cache hit rate \| 33%/);
      assert.match(text, /compact: 1 call\(s\), 300 bytes/);
      const empty = (() => { process.env.QUIETLOOP_HOME = mkdtempSync(path.join(tmpdir(), "ql-empty-")); return efficiencyReport(7, now); })();
      assert.equal(empty.current.runs, 0);
      assert.equal(empty.tokensAvoidedChangePct, null);
      assert.equal(empty.current.reductionPct, 0, "no data is 0, never NaN");
    } finally { process.env.QUIETLOOP_HOME = prev; }
    const cli = spawnSync(process.execPath, [BIN, "report", "--efficiency", "--json", "--days", "7"], { encoding: "utf8", env: { ...ENV, QUIETLOOP_HOME: home } });
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).current.runs >= 0, true);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// ---- 5. cache: adversarial cases ----------------------------------------------------------------------------------

const CACHE_YML = `version: 1
jobs:
  t:
    run: [node, t.js]
    inputs: ["src/**", "t.js"]
    # (no env here)
workflows:
  quick: [[t]]
`;
const T_JS = "require('fs').appendFileSync('.claude/state/count','x');\n";
const runs = (dir) => (existsCount(dir));
const existsCount = (dir) => { try { return readFileSync(path.join(dir, ".claude/state/count"), "utf8").length; } catch { return 0; } };
const outcome = (dir, ...a) => { const o = ql(dir, "quick", ...a).stdout; return /t\s+SKIP/.test(o) ? "skip" : /t\s+PASS/.test(o) ? "pass" : /t\s+FAIL/.test(o) ? "fail" : o; };

test("cache: edit inside inputs, new untracked file, deleted file re-run; edit outside inputs does not", () => {
  const dir = makeRepo(CACHE_YML, { "t.js": T_JS, "src/a.js": "export const a = 1;\n", "README.md": "x\n" });
  try {
    assert.equal(outcome(dir), "pass");
    assert.equal(outcome(dir), "skip");
    writeFileSync(path.join(dir, "src/a.js"), "export const a = 2;\n");
    assert.equal(outcome(dir), "pass", "edit inside inputs");
    writeFileSync(path.join(dir, "src/new.js"), "x\n");
    assert.equal(outcome(dir), "pass", "new untracked file");
    rmSync(path.join(dir, "src/new.js"));
    assert.equal(outcome(dir), "pass", "deleted file");
    appendFileSync(path.join(dir, "README.md"), "more\n");
    assert.equal(outcome(dir), "skip", "outside inputs: by design a skip, and `quietloop why` says what the key covers");
    assert.equal(runs(dir), 4);
  } finally { cleanup(dir); }
});

test("cache: same-size edit in the same second is still seen", () => {
  const dir = makeRepo(CACHE_YML, { "t.js": T_JS, "src/a.js": "export const a = 1;\n" });
  try {
    assert.equal(outcome(dir), "pass");
    writeFileSync(path.join(dir, "src/a.js"), "export const a = 2;\n");
    assert.equal(outcome(dir), "pass");
  } finally { cleanup(dir); }
});

test("cache: a failure is never cached, and fixing the code re-runs and passes", () => {
  const dir = makeRepo(CACHE_YML, { "t.js": "process.exit(Number(require('fs').readFileSync('src/code.txt','utf8')));\n", "src/code.txt": "1" });
  try {
    assert.equal(outcome(dir), "fail");
    assert.equal(outcome(dir), "fail", "same red code runs again, never a cached green");
    writeFileSync(path.join(dir, "src/code.txt"), "0");
    assert.equal(outcome(dir), "pass");
  } finally { cleanup(dir); }
});

test("cache: envVars put a changed value in the key; the value is never printed or stored in clear", () => {
  const dir = makeRepo(CACHE_YML.replace("workflows:", "envVars: [QL_TEST_MODE]\nworkflows:"), { "t.js": T_JS, "src/a.js": "x\n" });
  const run = (value) => {
    const env = { ...ENV };
    delete env.QL_TEST_MODE;
    if (value !== undefined) env.QL_TEST_MODE = value;
    const o = spawnSync(process.execPath, [BIN, "quick"], { cwd: dir, encoding: "utf8", env }).stdout;
    return /t\s+SKIP/.test(o) ? "skip" : /t\s+PASS/.test(o) ? "pass" : o;
  };
  try {
    assert.equal(run("alpha"), "pass");
    assert.equal(run("alpha"), "skip", "same value: cached");
    assert.equal(run("production-SECRET-value"), "pass", "changed value: re-run");
    assert.equal(run(undefined), "pass", "unset is a different state");
    const why = spawnSync(process.execPath, [BIN, "why", "t"], { cwd: dir, encoding: "utf8", env: { ...ENV, QL_TEST_MODE: "production-SECRET-value" } }).stdout;
    assert.match(why, /env var:\s+QL_TEST_MODE/);
    assert.ok(!why.includes("production-SECRET-value"), "the value is never shown");
    const state = readFileSync(path.join(dir, ".claude/state/gates.json"), "utf8");
    assert.ok(!state.includes("production-SECRET-value"));
  } finally { cleanup(dir); }
});

test("cache: envVars rejects names that are not environment variable names", () => {
  const dir = makeRepo(CACHE_YML.replace("workflows:", "envVars: ['A B; rm -rf']\nworkflows:"), { "t.js": T_JS });
  try {
    const r = ql(dir, "validate");
    assert.notEqual(r.status, 0);
    assert.match(r.stdout + r.stderr, /environment variable name/);
  } finally { cleanup(dir); }
});

test("cache: a config without envVars keeps its policy fingerprint (existing pins stay valid)", () => {
  const dir = makeRepo(CACHE_YML, { "t.js": T_JS });
  try {
    const a = ql(dir, "policy", "show").stdout;
    const withEmpty = CACHE_YML.replace("workflows:", "envVars: []\nworkflows:");
    writeFileSync(path.join(dir, "quietloop.yml"), withEmpty);
    const b = ql(dir, "policy", "show").stdout;
    assert.equal(a, b);
  } finally { cleanup(dir); }
});

test("cache: an interrupted run is marked INTERRUPTED, never cached as green, and the next run executes", async () => {
  const dir = makeRepo(`version: 1
jobs:
  slow: { run: [node, slow.js] }
workflows:
  quick: [[slow]]
`, { "slow.js": "require('fs').appendFileSync('.claude/state/count','x'); setTimeout(()=>{}, 20000);\n" });
  try {
    const child = spawn(process.execPath, [BIN, "quick"], { cwd: dir, env: ENV, stdio: "ignore" });
    await new Promise((r) => setTimeout(r, 2500));
    spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
    if (process.platform !== "win32") child.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 500));
    writeFileSync(path.join(dir, "slow.js"), "require('fs').appendFileSync('.claude/state/count','x');\n");
    const o = ql(dir, "quick").stdout;
    assert.match(o, /slow\s+PASS/, "executed again, not a cached pass");
    assert.match(o, /INTERRUPTED/);
    assert.equal(existsCount(dir) >= 2, true);
  } finally { cleanup(dir); }
});

test("cache: output size does not change the key or the result (a very large passing log is cached like any other)", () => {
  const dir = makeRepo(`version: 1
jobs:
  big: { run: [node, big.js] }
workflows:
  quick: [[big]]
`, { "big.js": "for (let i=0;i<60000;i++) console.log('line '+i+' '+'x'.repeat(80));\n" });
  try {
    const first = ql(dir, "quick");
    assert.match(first.stdout, /big\s+PASS/);
    assert.ok(first.stdout.length < 500, "a huge green log prints almost nothing");
    assert.match(ql(dir, "quick").stdout, /big\s+SKIP/);
    assert.ok(readLog(dir, "big").totalLines >= 60000);
  } finally { cleanup(dir); }
});

// ---- 6. agent compatibility ---------------------------------------------------------------------------------------

/** Speaks newline-delimited JSON-RPC to the real `quietloop mcp` process, the way Claude Code and Codex do. */
function mcpSession(dir) {
  const child = spawn(process.execPath, [BIN, "mcp"], { cwd: dir, env: ENV });
  let buf = "";
  const waiting = new Map();
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      waiting.get(msg.id)?.(msg);
    }
  });
  let n = 0;
  const rpc = (method, params) => new Promise((resolve) => { const id = ++n; waiting.set(id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
  const notify = (method) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
  const tool = async (name, args) => (await rpc("tools/call", { name, arguments: args })).result;
  return { rpc, notify, tool, close: () => new Promise((resolve) => { child.once("exit", resolve); child.kill(); }) };
}

test("agent workflow over stdio: invoke, run, read compact result, fetch details, fix, rerun, report the real outcome", async () => {
  const dir = makeRepo(`version: 1
jobs:
  unit: { run: [node, unit.js] }
workflows:
  quick: [[unit]]
`, { "unit.js": "const v = require('fs').readFileSync('value.txt','utf8').trim();\nfor (let i=0;i<500;i++) console.log('log noise '+i);\nif (v !== 'ok') { console.log('AssertionError: expected '+v+' to be ok'); console.log('    at Object.<anonymous> (/repo/unit.test.ts:7:3)'); process.exitCode = 1; }\n", "value.txt": "bad\n" });
  const s = mcpSession(dir);
  try {
    const init = await s.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "codex-or-claude-code", version: "1" } });
    assert.equal(init.result.serverInfo.name, "quietloop");
    s.notify("notifications/initialized");
    const tools = (await s.rpc("tools/list")).result.tools.map((t) => t.name);
    for (const needed of ["run_checks", "get_job_log", "receipt", "guard"]) assert.ok(tools.includes(needed), needed);

    // 1-3. execute a workflow, understand the compact result
    const red = await s.tool("run_checks", { profile: "quick", detail: "compact" });
    assert.match(red.content[0].text, /^FAIL quick/);
    assert.equal(red.structuredContent.result, "fail");
    assert.equal(red.structuredContent.failed[0].job, "unit");
    // 4. retrieve the details it needs
    const detail = await s.tool("get_job_log", { job: "unit", grep: "AssertionError" });
    assert.match(detail.content[0].text, /expected bad to be ok/);
    assert.equal(detail.isError, false);
    // 5-6. fix the code (not the test), rerun
    writeFileSync(path.join(dir, "value.txt"), "ok\n");
    const green = await s.tool("run_checks", { profile: "quick", detail: "compact" });
    assert.match(green.content[0].text, /^PASS quick: 1 ran, 0 cached/);
    // a rerun with nothing changed is cached
    assert.match((await s.tool("run_checks", { profile: "quick", detail: "compact" })).content[0].text, /^PASS quick: 0 ran, 1 cached/);
    // 7. the receipt reports what actually ran; it cannot say more than the checks did
    const receipt = await s.tool("receipt", { workflow: "quick" });
    assert.match(receipt.content[0].text, /unit/);
    assert.match(receipt.content[0].text, /observed|pass/i);
    // nothing in the session allowed a mandatory check to be skipped or the policy changed
    const refused = await s.tool("run_checks", { profile: "quick", skip: ["unit"] });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /Unknown argument/);
  } finally { await s.close(); cleanup(dir); }
});

test("agent instructions never encourage bypassing a check or weakening a test", async () => {
  const { AGENT_RULES } = await import("../dist/agents.js");
  const skill = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "skill", "SKILL.md"), "utf8");
  const mcpInstructions = (await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })).result.instructions;
  for (const [name, text] of [["AGENTS block", AGENT_RULES], ["skill", skill], ["MCP instructions", mcpInstructions]]) {
    assert.match(text, /(never|don't|do not) (delete, skip or )?weaken|weaken or delete/i, `${name} says never to weaken tests`);
    assert.ok(!/\b(skip|bypass|disable|ignore) (the )?(mandatory|failing|required) (check|test|job)/i.test(text), `${name} does not tell the agent to skip required checks`);
    assert.ok(!/delete (the|a|failing) tests? to/i.test(text), name);
  }
  assert.match(AGENT_RULES, /quietloop log/);
  assert.match(skill, /get_job_log/);
  assert.match(AGENT_RULES, /quietloop full/, "full still required before finishing");
});
