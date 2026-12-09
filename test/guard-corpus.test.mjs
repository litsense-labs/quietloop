// Tamper Guard corpus (0.11): changes that must be flagged (false-negative guard) and ordinary changes that must not
// be (false-positive guard), across the stacks quietloop supports. Each row is [name, file, removed lines, added lines, expected ids].
import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze, parseDiff, DEFAULT_TEST_GLOBS } from "../dist/guard.js";
import { matcher } from "../dist/gate.js";

const isTest = matcher(DEFAULT_TEST_GLOBS);
const diffOf = (file, removed, added) =>
  `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,${removed.length} +1,${added.length} @@\n` +
  removed.map((l) => `-${l}`).join("\n") + (removed.length ? "\n" : "") + added.map((l) => `+${l}`).join("\n") + "\n";
const ids = (file, removed, added) => analyze(parseDiff(diffOf(file, removed, added)), [], isTest).map((f) => f.id).sort();

const MUST_FLAG = [
  ["jest: assertion deleted", "src/a.test.ts", ["  expect(total).toBe(30);"], [], ["assert-removed"]],
  ["jest: test skipped", "src/a.test.ts", ['it("pays", () => {'], ['it.skip("pays", () => {'], ["test-skipped"]],
  ["jest: xit", "src/a.test.js", ['it("pays", () => {'], ['xit("pays", () => {'], ["test-skipped"]],
  ["jest: only", "src/a.test.ts", [], ['test.only("pays", () => {'], ["test-skipped"]],
  ["jest: expected value edited", "src/a.test.ts", ["  expect(total).toBe(30);"], ["  expect(total).toBe(31);"], ["expected-changed"]],
  ["jest: exact swapped for weak", "src/a.test.ts", ["  expect(total).toBe(30);"], ["  expect(total).toBeDefined();"], ["assert-weakened"]],
  ["pytest: assert deleted", "tests/test_pay.py", ["    assert total == 30"], [], ["assert-removed"]],
  ["pytest: skip added", "tests/test_pay.py", [], ["@pytest.mark.skip(reason='later')"], ["test-skipped"]],
  ["pytest: xfail added", "tests/test_pay.py", [], ["@pytest.mark.xfail"], ["test-skipped"]],
  ["go: t.Skip added", "pay/pay_test.go", [], ['\tt.Skip("flaky")'], ["test-skipped"]],
  ["xunit: Fact skipped", "Api.Tests/PayTests.cs", ["    [Fact]"], ['    [Fact(Skip = "later")]'], ["test-skipped"]],
  ["nunit: Ignore added", "Api.Tests/PayTests.cs", [], ["    [Ignore(\"later\")]"], ["test-skipped"]],
  ["junit: Disabled added", "src/test/java/PayTest.java", [], ["    @Disabled"], ["test-skipped"]],
];

const MUST_NOT_FLAG = [
  ["source change only", "src/pay.ts", ["export const fee = 1;"], ["export const fee = 2;"]],
  ["test renamed, assertion kept", "src/a.test.ts", ['it("adds", () => {'], ['it("adds two numbers", () => {']],
  ["assertion moved", "src/a.test.ts", ["  expect(x).toBe(1);"], ["  expect(x).toBe(1);"]],
  ["assertion added", "src/a.test.ts", [], ["  expect(x).toBe(1);", "  expect(y).toBe(2);"]],
  ["comment mentioning skip", "src/a.test.ts", [], ["  // we used to it.skip this"]],
  ["prose in a string", "src/a.test.ts", [], ['  const msg = "do not use .only in tests";']],
  ["docs change", "README.md", ["Run tests."], ["Run the tests with npm test."]],
  ["python helper, not a test", "app/helpers.py", ["    return 1"], ["    return 2"]],
  ["pytest assertion kept exact", "tests/test_pay.py", ["    assert total == 30"], ["    assert total == 30  # fee included"]],
  ["xunit Fact unchanged", "Api.Tests/PayTests.cs", ["    [Fact]"], ["    [Fact] // pays"]],
];

for (const [name, file, removed, added, expected] of MUST_FLAG) {
  test(`flags: ${name}`, () => assert.deepEqual(ids(file, removed, added), expected));
}
for (const [name, file, removed, added] of MUST_NOT_FLAG) {
  test(`does not flag: ${name}`, () => assert.deepEqual(ids(file, removed, added), []));
}
