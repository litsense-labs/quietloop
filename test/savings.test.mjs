// `quietloop savings`: per-process savings and "would have used" figures, from local events only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "quietloop.mjs");
const base = { ...process.env, DO_NOT_TRACK: "1", GITHUB_ACTIONS: "", CI: "" };

function home(events) {
  const dir = mkdtempSync(path.join(tmpdir(), "ql-savings-home-"));
  writeFileSync(path.join(dir, "runs.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return dir;
}
const ago = (hours) => new Date(Date.now() - hours * 3600e3).toISOString();
const run = (h, cwd, ...args) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8", env: { ...base, QUIETLOOP_HOME: h } });

const EVENTS = () => [
  { t: ago(2), kind: "gate", repo: "app", gate: "test", outcome: "pass", secs: 40, logChars: 40000, shownChars: 100 },
  { t: ago(1), kind: "gate", repo: "app", gate: "test", outcome: "skip", savedSecs: 40, savedChars: 40000, shownChars: 90 },
  { t: ago(1), kind: "gate", repo: "web", gate: "lint", outcome: "fail", secs: 5, logChars: 4000, shownChars: 400 },
  { t: ago(500), kind: "gate", repo: "app", gate: "old", outcome: "pass", secs: 1, logChars: 999999, shownChars: 1 },
];

test("savings: per process figures, would-have-used vs used, biggest saving first, old events left out", () => {
  const h = home(EVENTS());
  try {
    const out = JSON.parse(run(h, process.cwd(), "savings", "--json").stdout);
    assert.deepEqual(out.processes.map((p) => p.process), ["test", "lint"]);
    const t = out.processes[0];
    assert.deepEqual([t.ran, t.cached, t.failed], [1, 1, 0]);
    assert.equal(t.wouldHaveUsedTokens, 20000, "the run's full output plus the full output the cache spared: 80,000 bytes / 4");
    assert.equal(t.usedTokens, 48, "190 bytes returned");
    assert.equal(t.savedTokens, 19952);
    assert.equal(t.secsSaved, 40);
    const l = out.processes[1];
    assert.deepEqual([l.ran, l.cached, l.failed], [1, 0, 1]);
    assert.equal(out.total.wouldHaveUsedTokens, 21000);
    assert.equal(out.projects.length, 2, "two projects: a per-project table is included");
    assert.match(out.method, /estimate/);
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test("savings: plain text says what would have been used, what was used, and what was saved, per process", () => {
  const h = home(EVENTS());
  try {
    const r = run(h, process.cwd(), "savings");
    assert.equal(r.status, 0);
    assert.match(r.stdout, /Without quietloop an agent would have read about 21\.0k tokens/);
    assert.match(r.stdout, /process\s+ran\s+cached\s+would have used\s+used\s+saved/);
    assert.match(r.stdout, /test\s+1\s+1\s+~20\.0k/);
    assert.match(r.stdout, /not provider billing/);
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test("savings: nothing recorded gives a plain message, not a crash or invented numbers", () => {
  const h = mkdtempSync(path.join(tmpdir(), "ql-savings-empty-"));
  try {
    const r = run(h, process.cwd(), "savings");
    assert.equal(r.status, 0);
    assert.match(r.stdout, /No checks were recorded/);
    const j = JSON.parse(run(h, process.cwd(), "savings", "--json").stdout);
    assert.equal(j.total.savedTokens, 0);
    assert.deepEqual(j.processes, []);
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test("savings --html writes one self-contained page with escaped names and no scripts", () => {
  const evil = '<script>alert(1)</script>"&';
  const h = home([{ t: ago(1), kind: "gate", repo: "app", gate: evil, outcome: "skip", savedSecs: 3, savedChars: 8000, shownChars: 80 }]);
  const out = mkdtempSync(path.join(tmpdir(), "ql-savings-out-"));
  try {
    const r = run(h, out, "savings", "--html");
    assert.equal(r.status, 0, r.stderr);
    const html = readFileSync(path.join(out, "quietloop-savings.html"), "utf8");
    assert.match(html, /^<!DOCTYPE html>/);
    assert.doesNotMatch(html, /<script/i, "a job name can never become markup");
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(html, /https?:\/\//, "no network references");
    assert.match(html, /By process/);
  } finally { rmSync(h, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
});

test("savings: a bad --days is refused", () => {
  const h = home(EVENTS());
  try {
    assert.equal(run(h, process.cwd(), "savings", "--days", "0").status, 2);
    assert.equal(run(h, process.cwd(), "savings", "--days", "abc").status, 2);
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test("savings: a real run then a cached run shows up under the job's name", () => {
  const h = mkdtempSync(path.join(tmpdir(), "ql-savings-real-"));
  const dir = mkdtempSync(path.join(tmpdir(), "ql-savings-repo-"));
  try {
    const sh = (...a) => spawnSync("git", a, { cwd: dir });
    sh("init", "-q"); sh("config", "user.email", "t@example.com"); sh("config", "user.name", "t");
    mkdirSync(path.join(dir, ".claude"));
    writeFileSync(path.join(dir, ".gitignore"), ".claude/state/\n");
    writeFileSync(path.join(dir, ".claude", "gates.json"), JSON.stringify({ gates: { unit: 'node -e "console.log(\'x\'.repeat(2000))"' }, profiles: { quick: ["unit"], full: ["unit"] } }));
    sh("add", "-A"); sh("commit", "-qm", "init");
    assert.equal(run(h, dir, "full").status, 0);
    assert.equal(run(h, dir, "full").status, 0, "second run is served from the cache");
    const j = JSON.parse(run(h, dir, "savings", "--json").stdout);
    const unit = j.processes.find((p) => p.process === "unit");
    assert.ok(unit, "the job is listed by name");
    assert.equal(unit.ran, 1);
    assert.equal(unit.cached, 1);
    assert.ok(unit.wouldHaveUsedTokens > unit.usedTokens, "the cached run avoided reading the output again");
  } finally { rmSync(h, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }); }
});
