import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "quietloop.mjs");
const NO_ADOPTION = { adoption: { quietloop: 0, raw: 0, transcripts: 0 } };

let stats;
beforeEach(async () => {
  process.env.QUIETLOOP_HOME = mkdtempSync(path.join(tmpdir(), "ql-stats-"));
  stats = await import("../src/stats.mjs");
});

test("report totals tokens and time saved from gate events", () => {
  stats.record({ kind: "gate", repo: "app", gate: "lint", outcome: "pass", secs: 60, logChars: 40000, shownChars: 20 });
  stats.record({ kind: "gate", repo: "app", gate: "lint", outcome: "skip", shownChars: 40, savedSecs: 60, savedChars: 40000 });
  stats.record({ kind: "run", repo: "app", profile: "quick", forced: false, result: "pass", shownChars: 40 });
  const r = stats.buildReport(7, NO_ADOPTION);
  assert.match(r, /Tokens an agent would read without quietloop \| ~20k/);
  assert.match(r, /\*\*Tokens saved\*\* \| \*\*~20k \(100%\)\*\*/);
  assert.match(r, /\*\*Check time saved by the cache\*\* \| \*\*1 min\*\*/);
  assert.match(r, /\| app \| 1 \| 0 \| 1 \|/);
  assert.match(r, /\[x\] Token saving at least 70%/);
  assert.match(r, /\[ \] Used in at least 3 repos \(actual 1\)/);
});

test("never stores commands or log text", () => {
  stats.record({ kind: "gate", repo: "app", gate: "test", outcome: "fail", secs: 1, logChars: 10, shownChars: 5 });
  const raw = readFileSync(path.join(process.env.QUIETLOOP_HOME, "runs.jsonl"), "utf8");
  assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ["gate", "kind", "logChars", "outcome", "repo", "secs", "shownChars", "t"]);
});

test("week-1 report is written once, only after 7 days", () => {
  const home = process.env.QUIETLOOP_HOME;
  stats.record({ kind: "run", repo: "app", forced: false, result: "pass", shownChars: 1 });
  stats.maybeWeeklyReport();
  assert.equal(readdirSync(home).some((f) => f.startsWith("report-week1")), false);
  const meta = JSON.parse(readFileSync(path.join(home, "meta.json"), "utf8"));
  meta.firstRun = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString();
  writeFileSync(path.join(home, "meta.json"), JSON.stringify(meta));
  stats.maybeWeeklyReport();
  const reports = readdirSync(home).filter((f) => f.startsWith("report-week1"));
  assert.equal(reports.length, 1);
  assert.match(readFileSync(path.join(home, reports[0]), "utf8"), /# quietloop: 7-day report/);
  const again = JSON.parse(readFileSync(path.join(home, "meta.json"), "utf8"));
  assert.ok(again.weekReport);
});

test("adoption counts quietloop vs raw check commands in transcripts", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ql-proj-"));
  mkdirSync(path.join(dir, "p1"));
  const ts = new Date().toISOString();
  const line = (cmd) => JSON.stringify({ timestamp: ts, message: { content: [{ type: "tool_use", name: "Bash", input: { command: cmd } }] } });
  writeFileSync(path.join(dir, "p1", "s.jsonl"), [line("quietloop full"), line("npm run verify"), line("git status"), line("node ~/tools/gate.mjs")].join("\n"));
  const a = stats.adoption(Date.now() - 86400000, dir);
  assert.deepEqual(a, { quietloop: 2, raw: 1, targeted: 0, transcripts: 1 });
});

test("adoption counts each tool call once, even when its line repeats", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ql-proj-"));
  mkdirSync(path.join(dir, "p1"));
  const ts = new Date().toISOString();
  const line = (id, cmd) => JSON.stringify({ timestamp: ts, message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: cmd } }] } });
  writeFileSync(path.join(dir, "p1", "a.jsonl"), [line("t1", "npm run verify"), line("t1", "npm run verify"), line("t2", "quietloop full")].join("\n"));
  writeFileSync(path.join(dir, "p1", "b.jsonl"), line("t2", "quietloop full"));
  assert.deepEqual(stats.adoption(Date.now() - 86400000, dir), { quietloop: 1, raw: 1, targeted: 0, transcripts: 2 });
});

test("classifyCommand: quietloop only when it is the command run", () => {
  const c = stats.classifyCommand;
  assert.equal(c("quietloop full"), "quietloop");
  assert.equal(c("cd /repo && FOO=1 npx quietloop --changed 2>&1 | tail"), "quietloop");
  assert.equal(c("node ~/.claude/tools/gate.mjs quick"), "quietloop");
  assert.equal(c('cd "/d/dev/quietloop" && git status'), null);
  assert.equal(c("git -C quietloop log --oneline -3"), null);
});

test("classifyCommand: raw checks, but not E2E scripts or text that is not run", () => {
  const c = stats.classifyCommand;
  assert.equal(c("npm run verify 2>&1 | tail -20"), "raw");
  assert.equal(c('cd "/d/app" && export TEMP="/x" && npm run test'), "raw");
  assert.equal(c("npx tsc --noEmit -p tsconfig.json"), "raw");
  assert.equal(c("uv run pytest -q"), "raw");
  assert.equal(c("npx vitest run --project integration"), "raw");
  assert.equal(c("npm run test:e2e -- --grep login"), null);
  assert.equal(c("BASE_URL=http://localhost:3200 npm run test:journey > out.log"), null);
  assert.equal(c('git commit -m "fix: npm run verify was red"'), null);
  assert.equal(c("cat > .github/workflows/ci.yml <<'EOF'\n    steps:\n      - run: npm run verify\nEOF\ngit add ."), null);
  assert.equal(c("git commit -F - <<'EOF'\nran npm run lint\nEOF"), null);
});

test("classifyCommand: single-file test runs are counted apart", () => {
  const c = stats.classifyCommand;
  assert.equal(c("npx vitest run tests/site.test.ts 2>&1 | tail"), "targeted");
  assert.equal(c("npx vitest run --config vitest.integration.config.ts tests/integration/a.test.ts"), "targeted");
  assert.equal(c("uv run pytest -q tests/test_agent.py::test_echo"), "targeted");
  assert.equal(c("npm run test -- src/lib/x.test.ts"), "targeted");
  assert.equal(c("npx vitest run tests/a.test.ts && npm run lint"), "raw");
});

test("report shows single-file runs apart from the adoption percentage", () => {
  const r = stats.buildReport(7, { adoption: { quietloop: 8, raw: 2, targeted: 5, transcripts: 1 } });
  assert.match(r, /8 check commands through quietloop, 2 raw \(80%\); 5 single-file test runs not counted/);
  assert.match(r, /\[x\] Agents used quietloop for at least 80%/);
});

test("report command prints and writes a file", () => {
  const home = process.env.QUIETLOOP_HOME;
  const env = { ...process.env, QUIETLOOP_HOME: home };
  assert.match(spawnSync(process.execPath, [BIN, "report", "--days", "3"], { env, encoding: "utf8" }).stdout, /3-day report/);
  const out = path.join(home, "r.md");
  spawnSync(process.execPath, [BIN, "report", "--out", out], { env, encoding: "utf8" });
  assert.ok(existsSync(out));
  assert.equal(spawnSync(process.execPath, [BIN, "report", "--days", "x"], { env, encoding: "utf8" }).status, 2);
});
