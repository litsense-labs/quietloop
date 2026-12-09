// .NET build and test output: compile errors and failing tests are kept, progress noise is dropped.
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractErrors } from "../dist/gate.js";

test("dotnet build errors (CS/MSB/NU codes) are extracted", () => {
  const log = [
    "  Determining projects to restore...",
    "Program.cs(5,3): error CS1002: ; expected [C:\\src\\App\\App.csproj]",
    "Svc.cs(12,9): error CS0103: The name 'x' does not exist [C:\\src\\App\\App.csproj]",
    "error NU1101: Unable to find package Foo",
    "Build FAILED.",
  ].join("\n");
  const e = extractErrors(log);
  const text = e.lines.join("\n");
  assert.equal(e.fromTail, false);
  assert.match(text, /CS1002/);
  assert.match(text, /CS0103/);
  assert.match(text, /NU1101/);
});

test("dotnet test failures keep the test name and the assertion, and every distinct failing test is shown", () => {
  const log = [
    "Starting test execution, please wait...",
    "  Passed Api.Tests.Health [4 ms]",
    "  Failed Api.Tests.Orders1 [12 ms]",
    "  Failed Api.Tests.Orders2 [9 ms]",
    "  Failed Api.Tests.Orders3 [8 ms]",
    "  Failed Api.Tests.Orders4 [7 ms]",
    "  Error Message:",
    "   Assert.Equal() Failure: Values differ",
    "Expected: 3",
    "Actual:   2",
  ].join("\n");
  const text = extractErrors(log).lines.join("\n");
  for (const n of ["Orders1", "Orders2", "Orders3", "Orders4"]) assert.match(text, new RegExp(n));
  assert.match(text, /Assert\.Equal\(\) Failure/);
  assert.match(text, /Expected: 3/);
  assert.doesNotMatch(text, /Passed Api/);
});
