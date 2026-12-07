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
  assert.deepEqual(a, { quietloop: 2, raw: 1, transcripts: 1 });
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
