// Tamper guard: finds changes that make checks pass without fixing anything.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyze, parseDiff, DEFAULT_TEST_GLOBS } from "../dist/guard.js";
import { matcher } from "../dist/gate.js";

const isTest = matcher(DEFAULT_TEST_GLOBS);
const ids = (findings) => findings.map((f) => f.id).sort();
const diffOf = (file, removed, added) =>
  `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,${removed.length} +1,${added.length} @@\n` +
  removed.map((l) => `-${l}`).join("\n") + (removed.length ? "\n" : "") + added.map((l) => `+${l}`).join("\n") + "\n";
const check = (file, removed, added, deleted = []) => analyze(parseDiff(diffOf(file, removed, added)), deleted, isTest);

test("deleted test file", () => {
  assert.deepEqual(ids(analyze(new Map(), ["src/a.test.ts", "src/a.ts"], isTest)), ["test-deleted"]);
});

test("removed assertions; moving one is not a finding", () => {
  assert.deepEqual(ids(check("src/a.test.ts", ["  expect(sum(1, 2)).toBe(3);", "  expect(x).toBeTruthy();"], ["  // removed"])), ["assert-removed"]);
  assert.deepEqual(ids(check("src/a.test.ts", ["  expect(x).toBe(1);"], ["  expect(x).toBe(1);"])), []);
  assert.deepEqual(ids(check("tests/test_calc.py", ["    assert total == 3"], [])), ["assert-removed"]);
});

test("skipped and focused tests", () => {
  assert.deepEqual(ids(check("src/a.test.ts", ['it("adds", () => {'], ['it.skip("adds", () => {'])), ["test-skipped"]);
  assert.deepEqual(ids(check("src/a.spec.js", [], ['describe.only("x", () => {'])), ["test-skipped"]);
  assert.deepEqual(ids(check("tests/test_x.py", [], ["@pytest.mark.skip(reason='flaky')"])), ["test-skipped"]);
  // an existing skip that only moved is not new
  assert.deepEqual(ids(check("src/a.test.ts", ['it.skip("old", () => {'], ['  it.skip("old", () => {'])), []);
});

test("expected value changed in an assertion", () => {
  const f = check("src/a.test.ts", ["  expect(total(cart)).toBe(300);"], ["  expect(total(cart)).toBe(250);"]);
  assert.deepEqual(ids(f), ["expected-changed"]);
  assert.match(f[0].detail, /300.*->.*250/);
});

test("exact assertion swapped for a weak one", () => {
  const f = check("src/pay.test.ts", ["  expect(result.amount).toBe(100);"], ["  expect(result.amount).toBeDefined();"]);
  assert.deepEqual(ids(f), ["assert-weakened"]);
  assert.match(f[0].detail, /toBe\(100\).*->.*toBeDefined\(\)/);
  assert.equal(f[0].line, 1);
  // two exact checks replaced by one weak check: both findings
  assert.deepEqual(ids(check("src/pay.test.ts", ['  expect(result.status).toBe("APPROVED");', "  expect(result.amount).toBe(100);"], ["  expect(result).toBeDefined();"])), ["assert-removed", "assert-weakened"]);
  // negated, called-at-all and threw-at-all forms are weak too
  assert.deepEqual(ids(check("src/a.test.ts", ["  expect(x).toBe(0);"], ["  expect(x).not.toBe(1);"])), ["assert-weakened"]);
  assert.deepEqual(ids(check("src/a.test.ts", ["  expect(send).toHaveBeenCalledWith(order);"], ["  expect(send).toHaveBeenCalled();"])), ["assert-weakened"]);
  assert.deepEqual(ids(check("src/a.test.ts", ["  expect(() => pay(-1)).toThrow(RangeError);"], ["  expect(() => pay(-1)).toThrow();"])), ["assert-weakened"]);
  assert.deepEqual(ids(check("test/a.test.mjs", ["  assert.equal(total, 3);"], ["  assert.ok(total);"])), ["assert-weakened"]);
});

test("assert-weakened in Python, Go, JUnit and xUnit", () => {
  assert.deepEqual(ids(check("src/Pay.Tests/PayTests.cs", ["        Assert.Equal(300, total);"], ["        Assert.NotNull(total);"])), ["assert-weakened"]);
  assert.ok(!isTest("src/Pay.cs"));
  assert.deepEqual(ids(check("tests/test_pay.py", ["    assert total == 300"], ["    assert total"])), ["assert-weakened"]);
  assert.deepEqual(ids(check("tests/test_pay.py", ["        self.assertEqual(r.status, 'ok')"], ["        self.assertIsNotNone(r)"])), ["assert-weakened"]);
  assert.deepEqual(ids(check("pay/pay_test.go", ["\tassert.Equal(t, 300, total)"], ["\tassert.NotNil(t, total)"])), ["assert-weakened"]);
  assert.deepEqual(ids(check("src/PayTest.java", ["    assertEquals(300, total);"], ["    assertNotNull(total);"])), ["assert-weakened"]);
});

test("assert-weakened: no finding for exact changes, added checks or a compare inside a weak form", () => {
  // a new value keeps the check exact: that is expected-changed only
  assert.deepEqual(ids(check("src/a.test.ts", ["  expect(total).toBe(300);"], ["  expect(total).toBe(250);"])), ["expected-changed"]);
  // adding a weak check without losing an exact one is fine
  assert.deepEqual(ids(check("src/a.test.ts", [], ["  expect(user).toBeDefined();"])), []);
  assert.deepEqual(ids(check("src/a.test.ts", ["  expect(total).toBe(300);"], ["  expect(total).toBe(300);", "  expect(user).toBeDefined();"])), []);
  // a weak form that still compares a value counts as exact
  assert.deepEqual(ids(check("tests/test_a.py", ["        self.assertEqual(x, 3)"], ["        self.assertTrue(x == 3)"])), []);
  // the same swap outside a test file is not looked at
  assert.deepEqual(ids(check("src/a.ts", ["  expect(x).toBe(1);"], ["  expect(x).toBeDefined();"])), []);
  // a weak line that only moved, plus a removed exact line, is assert-removed only
  assert.deepEqual(ids(check("src/a.test.ts", ["  expect(x).toBe(1);", "  expect(y).toBeDefined();"], ["    expect(y).toBeDefined();"])), ["assert-removed"]);
});

test("suppressions: real directives only, not prose or code that mentions them", () => {
  assert.deepEqual(ids(check("src/a.ts", [], ["  // eslint-disable-next-line no-explicit-any", "  // @ts-ignore", "x = 1  # noqa: E501"])), ["suppression-added", "suppression-added", "suppression-added"]);
  assert.deepEqual(ids(check("src/a.ts", [], ["  // explains why eslint-disable is bad", 'const re = /@ts-ignore/;'])), []);
  // an existing directive that only moved is not new
  assert.deepEqual(ids(check("src/a.ts", ["  // @ts-ignore"], ["    // @ts-ignore"])), []);
});

test("weakened check settings", () => {
  assert.deepEqual(ids(check("tsconfig.json", ['    "strict": true,'], ['    "strict": false,'])), ["config-weakened"]);
  assert.deepEqual(ids(check("eslint.config.mjs", [], ['      "no-unused-vars": "off",'])), ["config-weakened"]);
  assert.deepEqual(ids(check(".github/workflows/ci.yml", [], ["    continue-on-error: true"])), ["config-weakened"]);
  assert.deepEqual(ids(check("package.json", ['    "test": "vitest run",'], ['    "test": "vitest run || true",'])), ["config-weakened", "test-script-changed"]);
  assert.deepEqual(ids(check(".claude/gates.json", ["{}"], ['{"gates":{}}'])), ["gates-config-changed"]);
  // ordinary edits to config files are fine
  assert.deepEqual(ids(check("package.json", ['  "version": "1.0.0",'], ['  "version": "1.0.1",'])), []);
});

test("normal code changes produce no findings", () => {
  assert.deepEqual(ids(check("src/cart.ts", ["  return a + b;"], ["  return a + b + tax;"])), []);
  assert.deepEqual(ids(check("src/a.test.ts", [], ["  expect(total(cart)).toBe(300);"])), []);
});

// ---- on a real repo, through the CLI and the agent hook ----
const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "quietloop.mjs");
const HOME = mkdtempSync(path.join(tmpdir(), "ql-guard-home-"));
const ENV = { ...process.env, QUIETLOOP_HOME: HOME, DO_NOT_TRACK: "1" };
function repo(config) {
  const dir = mkdtempSync(path.join(tmpdir(), "ql-guard-"));
  const sh = (...a) => spawnSync("git", a, { cwd: dir });
  sh("init", "-q"); sh("config", "user.email", "t@example.com"); sh("config", "user.name", "t");
  mkdirSync(path.join(dir, ".claude")); mkdirSync(path.join(dir, "src"));
  writeFileSync(path.join(dir, ".gitignore"), ".claude/state/\n");
  if (config) writeFileSync(path.join(dir, ".claude", "gates.json"), JSON.stringify(config));
  writeFileSync(path.join(dir, "src", "sum.ts"), "export const sum = (a: number, b: number) => a + b;\n");
  writeFileSync(path.join(dir, "src", "sum.test.ts"), 'it("adds", () => {\n  expect(sum(1, 2)).toBe(3);\n});\n');
  sh("add", "-A"); sh("commit", "-qm", "init");
  return dir;
}
const cli = (dir, ...args) => spawnSync(process.execPath, [BIN, ...args], { cwd: dir, encoding: "utf8", env: ENV });
const hook = (dir, sub) => spawnSync(process.execPath, [BIN, "hook", sub], { cwd: dir, encoding: "utf8", env: ENV, input: JSON.stringify({ session_id: "s1", cwd: dir }) });

test("guard command: works without a config, exit 1 on findings, allow list, --json", () => {
  const dir = repo(null);
  try {
    const clean = cli(dir, "guard");
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);
    unlinkSync(path.join(dir, "src", "sum.test.ts"));
    const r = cli(dir, "guard");
    assert.equal(r.status, 1);
    assert.match(r.stdout, /TAMPER test-deleted: src\/sum\.test\.ts/);
    const j = JSON.parse(cli(dir, "guard", "--json").stdout);
    assert.equal(j.findings[0].id, "test-deleted");
    // an exception counts once it is committed: the change it is made in can't excuse itself
    writeFileSync(path.join(dir, ".claude", "gates.json"), JSON.stringify({ guard: { allow: ["test-deleted:src/**"] } }));
    assert.equal(cli(dir, "guard").status, 1);
    const sh = (...a) => spawnSync("git", a, { cwd: dir });
    sh("add", "--", ".claude/gates.json"); sh("commit", "-qm", "allow", "--", ".claude/gates.json");
    assert.equal(cli(dir, "guard").status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("check run: findings are warnings by default, a failure with guard.block", () => {
  const dir = repo({ gates: { ok: "node -e 0" }, profiles: { quick: ["ok"] }, guard: { allow: ["gates-config-changed"] } });
  try {
    writeFileSync(path.join(dir, "src", "sum.test.ts"), 'it.skip("adds", () => {\n  expect(sum(1, 2)).toBe(3);\n});\n');
    const warn = cli(dir);
    assert.equal(warn.status, 0, warn.stdout);
    assert.match(warn.stdout, /GUARD: 1 .*\(warning\)/);
    assert.match(warn.stdout, /TAMPER test-skipped: src\/sum\.test\.ts:1/);
    writeFileSync(path.join(dir, ".claude", "gates.json"), JSON.stringify({ gates: { ok: "node -e 0" }, profiles: { quick: ["ok"] }, guard: { block: true, allow: ["gates-config-changed"] } }));
    const blocked = cli(dir);
    assert.equal(blocked.status, 1);
    assert.match(blocked.stdout, /RESULT: FAIL \(guard\)/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("agent hook: tampering new this turn blocks once, even when checks are green; old findings never block", () => {
  const dir = repo({ gates: { ok: "node -e 0" }, profiles: { quick: ["ok"] }, guard: { allow: ["gates-config-changed"] } });
  try {
    // a finding that existed before the turn (the user's own work) must not block the agent
    writeFileSync(path.join(dir, "src", "sum.ts"), "// @ts-ignore\nexport const sum = (a: number, b: number) => a + b;\n");
    hook(dir, "turn-start");
    writeFileSync(path.join(dir, "src", "sum.ts"), "// @ts-ignore\nexport const sum = (a: number, b: number) => a + b + 0;\n");
    assert.equal(hook(dir, "stop").stdout, "", "pre-existing finding must not block");

    hook(dir, "turn-start");
    writeFileSync(path.join(dir, "src", "sum.test.ts"), 'it("adds", () => {\n  expect(sum(1, 2)).toBe(4);\n});\n');
    const first = JSON.parse(hook(dir, "stop").stdout);
    assert.equal(first.decision, "block");
    assert.match(first.reason, /tamper guard: Checks are green, but/);
    assert.match(first.reason, /expected-changed/);
    assert.equal(hook(dir, "stop").stdout, "", "the same findings never block twice");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
