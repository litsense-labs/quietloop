// Verification receipt: evidence of what ran on exactly this code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "quietloop.mjs");
const HOME = mkdtempSync(path.join(tmpdir(), "ql-receipt-home-"));
const ENV = { ...process.env, QUIETLOOP_HOME: HOME, DO_NOT_TRACK: "1" };

function repo(gates) {
  const dir = mkdtempSync(path.join(tmpdir(), "ql-receipt-"));
  const sh = (...a) => spawnSync("git", a, { cwd: dir });
  sh("init", "-q"); sh("config", "user.email", "t@example.com"); sh("config", "user.name", "t");
  mkdirSync(path.join(dir, ".claude")); mkdirSync(path.join(dir, "src"));
  writeFileSync(path.join(dir, ".gitignore"), ".claude/state/\nreceipt*.json\n");
  writeFileSync(path.join(dir, ".claude", "gates.json"), JSON.stringify({ gates, profiles: { quick: Object.keys(gates), full: Object.keys(gates) } }));
  writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(path.join(dir, "src", "a.test.ts"), 'it("a", () => {\n  expect(a).toBe(1);\n});\n');
  sh("add", "-A"); sh("commit", "-qm", "init");
  return dir;
}
const cli = (dir, ...args) => spawnSync(process.execPath, [BIN, ...args], { cwd: dir, encoding: "utf8", env: ENV });
const json = (dir) => JSON.parse(cli(dir, "receipt", "--json").stdout);

test("verified after a green full run: every check passed on this exact code, with time", () => {
  const dir = repo({ lint: "node -e 0", test: "node -e 0" });
  try {
    assert.equal(json(dir).verdict, "not-verified", "nothing has run yet");
    assert.equal(cli(dir, "full").status, 0);
    const r = json(dir);
    assert.equal(r.verdict, "verified");
    assert.deepEqual(r.checks.map((c) => c.result), ["pass", "pass"]);
    assert.ok(r.checks.every((c) => c.at && c.secs >= 0));
    const md = cli(dir, "receipt");
    assert.equal(md.status, 0);
    assert.match(md.stdout, /VERIFIED/);
    assert.match(md.stdout, /\| lint \| pass \|/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an edit after the run makes old passes not count; a failure shows as FAIL; exit 1 when not verified", () => {
  const dir = repo({ lint: "node -e 0", test: 'node -e "process.exit(require(\'fs\').existsSync(\'BROKEN\') ? 1 : 0)"' });
  try {
    cli(dir, "full");
    writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 2;\n");
    const stale = json(dir);
    assert.equal(stale.verdict, "not-verified");
    assert.deepEqual(stale.checks.map((c) => c.result), ["not-run", "not-run"]);
    writeFileSync(path.join(dir, "BROKEN"), "x");
    cli(dir, "full");
    const r = json(dir);
    assert.equal(r.checks.find((c) => c.name === "test").result, "fail");
    assert.match(r.reasons.join(";"), /test failed/);
    assert.equal(cli(dir, "receipt").status, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("tamper findings are in the receipt and change the verdict", () => {
  const dir = repo({ lint: "node -e 0" });
  try {
    writeFileSync(path.join(dir, "src", "a.test.ts"), 'it.skip("a", () => {\n  expect(a).toBe(1);\n});\n');
    cli(dir, "full");
    const r = json(dir);
    assert.equal(r.verdict, "verified-with-findings");
    assert.equal(r.tamper[0].id, "test-skipped");
    assert.match(cli(dir, "receipt").stdout, /Tamper guard vs HEAD \(uncommitted changes only\): 1 finding/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("verify-receipt: matches only the exact code it was made for", () => {
  const dir = repo({ lint: "node -e 0" });
  try {
    cli(dir, "full");
    assert.equal(cli(dir, "receipt", "--json", "--out", "receipt.json").status, 0);
    assert.ok(JSON.parse(readFileSync(path.join(dir, "receipt.json"), "utf8")).code.tree);
    const ok = cli(dir, "verify-receipt", "receipt.json");
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /RECEIPT MATCHES/);
    writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 3;\n");
    const bad = cli(dir, "verify-receipt", "receipt.json");
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /RECEIPT MISMATCH/);
    assert.equal(cli(dir, "verify-receipt", "nope.json").status, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const LOCAL = { ...ENV, GITHUB_ACTIONS: "", CI: "" };
const cliEnv = (dir, env, ...args) => spawnSync(process.execPath, [BIN, ...args], { cwd: dir, encoding: "utf8", env });

test("receipt: each pass carries its command, exit code and output digest, plus where it ran", () => {
  const dir = repo({ lint: 'node -e "console.log(1)"' });
  try {
    assert.equal(cliEnv(dir, LOCAL, "full").status, 0);
    const r = JSON.parse(cliEnv(dir, LOCAL, "receipt", "--json").stdout);
    assert.equal(r.receipt, 3);
    const [c] = r.checks;
    assert.equal(c.command, 'node -e "console.log(1)"');
    assert.equal(c.exit, 0);
    assert.match(c.output.sha256, /^[0-9a-f]{64}$/);
    assert.ok(c.output.bytes > 0);
    assert.match(r.environment.quietloop, /^\d+\.\d+\.\d+/);
    assert.equal(r.environment.os, `${process.platform}-${process.arch}`);
    assert.equal(r.environment.ci, null);
    assert.match(cliEnv(dir, LOCAL, "receipt").stdout, /checked on a local machine/);
    const gh = { ...LOCAL, GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "42", GITHUB_REPOSITORY: "o/r" };
    const ci = JSON.parse(cliEnv(dir, gh, "receipt", "--json").stdout).environment.ci;
    assert.deepEqual([ci.provider, ci.runId, ci.repository], ["github-actions", "42", "o/r"]);
    const md = cliEnv(dir, gh, "receipt").stdout;
    assert.match(md, /checked on GitHub Actions run 42 \(o\/r\)/);
    assert.match(md, /lint: `node -e "console.log\(1\)"` · exit 0 · output sha256/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("receipt: proof saved by an older version shows unknown evidence as null, not made up", () => {
  const dir = repo({ lint: "node -e 0" });
  try {
    cli(dir, "full");
    const file = path.join(dir, ".claude", "state", "gates.json");
    const state = JSON.parse(readFileSync(file, "utf8"));
    for (const p of Object.values(state.proof)) { delete p.cmd; delete p.exit; delete p.output; }
    writeFileSync(file, JSON.stringify(state));
    const r = json(dir);
    assert.equal(r.verdict, "verified");
    assert.equal(r.checks[0].exit, null);
    assert.equal(r.checks[0].output, null);
    assert.equal(cli(dir, "receipt").status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("in-toto statement: git tree subject, commit subject only for committed code", () => {
  const dir = repo({ lint: "node -e 0" });
  try {
    cli(dir, "full");
    const s = JSON.parse(cli(dir, "receipt", "--in-toto").stdout);
    assert.equal(s._type, "https://in-toto.io/Statement/v1");
    assert.equal(s.predicateType, "https://github.com/litsense-labs/quietloop/receipt/v3");
    assert.equal(s.predicate.receipt, 3);
    assert.deepEqual(s.subject.map((x) => x.name), ["git-tree", "git-commit"]);
    assert.equal(s.subject[0].digest.gitTree, s.predicate.code.tree);
    assert.equal(s.subject[1].digest.gitCommit, s.predicate.code.commit);
    writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 5;\n");
    const dirty = JSON.parse(cli(dir, "receipt", "--in-toto").stdout);
    assert.deepEqual(dirty.subject.map((x) => x.name), ["git-tree"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("verify-receipt reads v1, v2 and in-toto receipts, and refuses a statement whose subject and receipt disagree", () => {
  const dir = repo({ lint: "node -e 0" });
  try {
    cli(dir, "full");
    assert.equal(cli(dir, "receipt", "--in-toto", "--out", "receipt.intoto.json").status, 0);
    assert.equal(cli(dir, "receipt", "--json", "--out", "receipt.json").status, 0);
    const v2 = JSON.parse(readFileSync(path.join(dir, "receipt.json"), "utf8"));
    writeFileSync(path.join(dir, "receipt-v1.json"), JSON.stringify({ receipt: 1, code: { tree: v2.code.tree }, verdict: "verified" }));
    for (const f of ["receipt.json", "receipt.intoto.json", "receipt-v1.json"]) {
      const r = cli(dir, "verify-receipt", f);
      assert.equal(r.status, 0, `${f}: ${r.stdout}${r.stderr}`);
      assert.match(r.stdout, /RECEIPT MATCHES/);
    }
    const st = JSON.parse(readFileSync(path.join(dir, "receipt.intoto.json"), "utf8"));
    // a statement written by 0.8 (predicate type v2) still verifies
    writeFileSync(path.join(dir, "receipt-v2.intoto.json"), JSON.stringify({ ...st, predicateType: "https://github.com/litsense-labs/quietloop/receipt/v2", predicate: { ...st.predicate, receipt: 2 } }));
    assert.equal(cli(dir, "verify-receipt", "receipt-v2.intoto.json").status, 0);
    st.subject[0].digest.gitTree = "0".repeat(40);
    writeFileSync(path.join(dir, "receipt-bad.json"), JSON.stringify(st));
    const bad = cli(dir, "verify-receipt", "receipt-bad.json");
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /subject does not match/);
    writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 9;\n");
    assert.match(cli(dir, "verify-receipt", "receipt.intoto.json").stdout, /RECEIPT MISMATCH/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
