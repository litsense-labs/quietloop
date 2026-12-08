// quietloop ci: checks, receipt files, job summary, annotations and step outputs for CI.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultBase, annotations } from "../src/ci.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "quietloop.mjs");
const HOME = mkdtempSync(path.join(tmpdir(), "ql-ci-home-"));
// Start from an environment without CI variables, so this suite behaves the same inside GitHub Actions.
const CLEAN = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GITHUB_|RUNNER_|CI$)/.test(k)));
const BASE_ENV = { ...CLEAN, QUIETLOOP_HOME: HOME, DO_NOT_TRACK: "1" };

/** A repo with one commit, then a second commit that swaps an exact assertion for a weak one. */
function repo(config) {
  const dir = mkdtempSync(path.join(tmpdir(), "ql-ci-"));
  const sh = (...a) => spawnSync("git", a, { cwd: dir });
  sh("init", "-q"); sh("config", "user.email", "t@example.com"); sh("config", "user.name", "t");
  mkdirSync(path.join(dir, ".claude")); mkdirSync(path.join(dir, "src"));
  writeFileSync(path.join(dir, ".gitignore"), ".claude/state/\n");
  writeFileSync(path.join(dir, ".claude", "gates.json"), JSON.stringify({ profiles: { full: Object.keys(config.gates) }, ...config }));
  writeFileSync(path.join(dir, "src", "a.test.ts"), 'it("a", () => {\n  expect(a).toBe(1);\n});\n');
  sh("add", "-A"); sh("commit", "-qm", "one");
  writeFileSync(path.join(dir, "src", "a.test.ts"), 'it("a", () => {\n  expect(a).toBeDefined();\n});\n');
  sh("add", "-A"); sh("commit", "-qm", "two");
  return dir;
}

/** Runs `quietloop ci` as GitHub Actions would, with summary / output files in a temp runner dir. */
function ghRun(dir, ...args) {
  const runner = mkdtempSync(path.join(tmpdir(), "ql-ci-runner-"));
  const env = {
    ...BASE_ENV, GITHUB_ACTIONS: "true", CI: "true", RUNNER_TEMP: runner,
    GITHUB_STEP_SUMMARY: path.join(runner, "summary.md"), GITHUB_OUTPUT: path.join(runner, "output.txt"),
    GITHUB_RUN_ID: "7", GITHUB_REPOSITORY: "o/r",
  };
  const r = spawnSync(process.execPath, [BIN, "ci", ...args], { cwd: dir, encoding: "utf8", env });
  const read = (f) => (existsSync(path.join(runner, f)) ? readFileSync(path.join(runner, f), "utf8") : "");
  return { ...r, runner, summary: read("summary.md"), output: read("output.txt") };
}

test("green checks with a tamper finding: receipt files, summary, warning annotation, outputs, exit 0", () => {
  const dir = repo({ gates: { lint: "node -e 0" } });
  try {
    const r = ghRun(dir, "--base", "HEAD~1");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /::warning file=src\/a\.test\.ts,line=2,title=quietloop assert-weakened::expect\(a\)\.toBe\(1\);? -> expect\(a\)\.toBeDefined\(\)/);
    assert.match(r.summary, /VERIFIED, WITH FINDINGS TO REVIEW/);
    assert.match(r.summary, /checked on GitHub Actions run 7 \(o\/r\)/);
    assert.match(r.output, /^verdict=verified-with-findings$/m);
    const receiptPath = /^receipt=(.+)$/m.exec(r.output)[1];
    assert.equal(receiptPath, path.join(r.runner, "quietloop", "quietloop-receipt.json"));
    for (const ext of ["json", "intoto.json", "md"]) assert.ok(existsSync(path.join(r.runner, "quietloop", `quietloop-receipt.${ext}`)), ext);
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
    assert.equal(receipt.environment.ci.provider, "github-actions");
    assert.equal(receipt.code.uncommitted, false, "receipt files are written outside the repo");
    const verify = spawnSync(process.execPath, [BIN, "verify-receipt", path.join(r.runner, "quietloop", "quietloop-receipt.intoto.json")], { cwd: dir, encoding: "utf8", env: BASE_ENV });
    assert.equal(verify.status, 0, verify.stdout + verify.stderr);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("guard.block makes a finding an error annotation and fails the job", () => {
  const dir = repo({ gates: { lint: "node -e 0" }, guard: { block: true } });
  try {
    const r = ghRun(dir, "--base", "HEAD~1");
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /::error file=src\/a\.test\.ts,line=2,title=quietloop assert-weakened::/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a failed check is an error annotation, NOT VERIFIED in the summary, exit 1", () => {
  const dir = repo({ gates: { lint: "node -e 0", test: "node -e \"process.exit(3)\"" } });
  try {
    const r = ghRun(dir, "--base", "HEAD~1");
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /::error title=quietloop%3A test failed::test failed on this code/);
    assert.match(r.summary, /NOT VERIFIED/);
    assert.match(r.output, /^verdict=not-verified$/m);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a base that is not in the clone stops with the fetch-depth hint (exit 2); no base skips only the comparison", () => {
  const dir = repo({ gates: { lint: "node -e 0" } });
  try {
    const missing = ghRun(dir, "--base", "origin/nope");
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /fetch-depth: 0/);
    const none = ghRun(dir, "--base", "0000000000000000000000000000000000000000");
    assert.equal(none.status, 0, none.stdout + none.stderr);
    assert.match(none.stdout, /No earlier commit to compare with/);
    assert.match(none.output, /^verdict=verified$/m);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("outside GitHub Actions: no annotations, receipt files go to .claude/state", () => {
  const dir = repo({ gates: { lint: "node -e 0" } });
  try {
    const r = spawnSync(process.execPath, [BIN, "ci", "--base", "HEAD~1"], { cwd: dir, encoding: "utf8", env: BASE_ENV });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout, /^::/m);
    assert.ok(existsSync(path.join(dir, ".claude", "state", "quietloop-receipt.json")));
    assert.equal(spawnSync(process.execPath, [BIN, "ci", "--changed"], { cwd: dir, encoding: "utf8", env: BASE_ENV }).status, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("defaultBase: pull request target, commit before a push, nothing for a new branch", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ql-ci-event-"));
  try {
    assert.equal(defaultBase({ GITHUB_BASE_REF: "master" }), "origin/master");
    const ev = path.join(dir, "event.json");
    writeFileSync(ev, JSON.stringify({ before: "abc123" }));
    assert.equal(defaultBase({ GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: ev }), "abc123");
    writeFileSync(ev, JSON.stringify({ before: "0000000000000000000000000000000000000000" }));
    assert.equal(defaultBase({ GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: ev }), null);
    assert.equal(defaultBase({}), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("annotations escape workflow-command characters", () => {
  const [line] = annotations({ tamper: [{ id: "config-weakened", file: "a,b:c.yml", line: 3, detail: "50% off\nnext" }] }, [], false);
  assert.equal(line, "::warning file=a%2Cb%3Ac.yml,line=3,title=quietloop config-weakened::50%25 off%0Anext. Check that this change doesn't just hide a problem.");
});
