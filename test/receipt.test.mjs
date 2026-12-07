// Verification receipt: proof of what passed on exactly this code.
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
  writeFileSync(path.join(dir, ".gitignore"), ".claude/state/\nreceipt.json\n");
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
    assert.match(cli(dir, "receipt").stdout, /Tamper guard vs HEAD: 1 finding/);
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
