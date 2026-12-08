// Tool adapters against the real tools (TypeScript, Vitest, Jest, Playwright Test), plus the JUnit reader.
// Each fixture repo gets a junction/symlink to quietloop's own node_modules, so the tools are the installed
// devDependencies, not stand-ins. The link is removed on its own before the fixture folder is deleted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync, unlinkSync, existsSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readJUnit } from "../dist/adapters/junit.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "quietloop.mjs");
const MODULES = path.join(HERE, "..", "node_modules");
const HOME = mkdtempSync(path.join(tmpdir(), "ql-adapters-home-"));
const ENV = { ...process.env, QUIETLOOP_HOME: HOME, DO_NOT_TRACK: "1", CI: "", QUIETLOOP_POLICY_SHA256: "" };

function repo(yml, files) {
  const dir = mkdtempSync(path.join(tmpdir(), "ql-adapter-"));
  const sh = (...a) => spawnSync("git", a, { cwd: dir });
  sh("init", "-q"); sh("config", "user.email", "t@example.com"); sh("config", "user.name", "t");
  writeFileSync(path.join(dir, ".gitignore"), ".claude/state/\nnode_modules\ntest-results/\n");
  writeFileSync(path.join(dir, "quietloop.yml"), yml);
  for (const [f, text] of Object.entries(files)) { mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); writeFileSync(path.join(dir, f), text); }
  symlinkSync(MODULES, path.join(dir, "node_modules"), "junction");
  sh("add", "-A"); sh("commit", "-qm", "init");
  return dir;
}
function cleanup(dir) {
  const link = path.join(dir, "node_modules");
  if (existsSync(link) && lstatSync(link).isSymbolicLink()) unlinkSync(link); // the link only, never what it points to
  rmSync(dir, { recursive: true, force: true });
  assert.ok(existsSync(path.join(MODULES, "vitest", "package.json")), "quietloop's own node_modules is untouched");
}
const cli = (dir, ...args) => spawnSync(process.execPath, [BIN, ...args], { cwd: dir, encoding: "utf8", env: ENV, timeout: 240_000 });
const commit = (dir) => { spawnSync("git", ["add", "-A"], { cwd: dir }); spawnSync("git", ["commit", "-qm", "x"], { cwd: dir }); };

// ---------------------------------------------------------------- JUnit reader

test("junit: counts passed, failed, errored and skipped cases across nested suites, with file and line", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites><testsuite name="a" file="/repo/src/a.test.ts">
  <testsuite name="nested">
    <testcase name="adds" classname="a"/>
    <testcase name="subtracts" classname="a"><failure message="expected 1 to be 2">at /repo/src/a.test.ts:12:5</failure></testcase>
    <testcase name="throws"><error type="TypeError">boom</error></testcase>
    <testcase name="later"><skipped/></testcase>
  </testsuite></testsuite></testsuites>`;
  const r = readJUnit(xml, "/repo");
  assert.deepEqual(r.tests, { total: 4, passed: 1, failed: 2, skipped: 1 });
  assert.deepEqual(r.failures[0], { file: "src/a.test.ts", line: 12, title: "subtracts", message: "expected 1 to be 2" });
  assert.equal(r.failures[1].message, "boom");
});

test("junit: refuses DOCTYPE/ENTITY (XXE, billion laughs), broken XML and absurd nesting", () => {
  assert.throws(() => readJUnit(`<!DOCTYPE x [<!ENTITY a "aaaa">]><testsuites/>`), /DOCTYPE|ENTITY/);
  assert.throws(() => readJUnit(`<testsuites><testsuite></testsuites>`), /mismatched|unclosed/);
  assert.throws(() => readJUnit(`<testsuites><testsuite`), /unterminated/);
  assert.throws(() => readJUnit("<a>".repeat(100) + "</a>".repeat(100)), /nested too deeply/);
  assert.deepEqual(readJUnit(`<testsuites tests="0"/>`).tests, { total: 0, passed: 0, failed: 0, skipped: 0 });
  assert.equal(readJUnit(`<testsuites><testcase name="a &amp; b &lt;c&gt;"><failure message="x &quot;y&quot;"/></testcase></testsuites>`).failures[0].title, "a & b <c>");
});

// ---------------------------------------------------------------- generic junit adapter

test("junit adapter: exit 0 with a report listing failures is a FAIL; no report at all is a FAIL", () => {
  const write = (failing) => `require("fs").writeFileSync("out/r.xml", '<testsuites><testsuite><testcase name="one"/>${failing ? '<testcase name="two"><failure message="nope"/></testcase>' : ""}</testsuite></testsuites>')`;
  const dir = repo(`version: 1
jobs:
  liar: { adapter: junit, with: { run: [node, -e, ${JSON.stringify(write(true))}], report: out/r.xml } }
  honest: { adapter: junit, with: { run: [node, -e, ${JSON.stringify(write(false))}], report: out/r.xml } }
  silent: { adapter: junit, with: { run: [node, -e, "0"], report: out/none.xml } }
workflows: {}
`, { "out/.keep": "" });
  try {
    const liar = cli(dir, "liar");
    assert.equal(liar.status, 1, liar.stdout);
    assert.match(liar.stdout, /liar\s+FAIL .*1 of 2 test\(s\) passed/);
    assert.match(liar.stdout, /exit code 0, but the report lists 1 failed test/);
    assert.match(liar.stdout, /two/);
    const honest = cli(dir, "honest");
    assert.equal(honest.status, 0, honest.stdout);
    assert.match(honest.stdout, /honest\s+PASS .*1 of 1 test\(s\) passed/);
    const silent = cli(dir, "silent");
    assert.equal(silent.status, 1);
    assert.match(silent.stdout, /wrote no report for this run/);
  } finally { cleanup(dir); }
});

// ---------------------------------------------------------------- build adapter

test("build adapter: a build that exits 0 but does not write its declared output fails", () => {
  const dir = repo(`version: 1
jobs:
  good: { adapter: build, with: { script: build-ok, outputs: [dist/out.js] } }
  lazy: { adapter: build, with: { script: build-noop, outputs: [dist/out.js] } }
workflows: {}
`, { "package.json": JSON.stringify({ name: "b", scripts: { "build-ok": "node -e \"require('fs').mkdirSync('dist',{recursive:true});require('fs').writeFileSync('dist/out.js','1')\"", "build-noop": "node -e 0" } }) });
  try {
    const lazy = cli(dir, "lazy");
    assert.equal(lazy.status, 1, lazy.stdout);
    assert.match(lazy.stdout, /build output dist\/out\.js was not written by this run/);
    const good = cli(dir, "good");
    assert.equal(good.status, 0, good.stdout + good.stderr);
    // dist/out.js now exists but is older than the next run: a no-op build still fails
    assert.equal(cli(dir, "lazy", "--force").status, 1);
  } finally { cleanup(dir); }
});

test("npm-script adapter: runs the script without a shell of quietloop's own; a missing script can't run", () => {
  const dir = repo(`version: 1
jobs:
  hello: { adapter: npm-script, with: { script: hello } }
  ghost: { adapter: npm-script, with: { script: ghost } }
workflows: {}
`, { "package.json": JSON.stringify({ name: "n", scripts: { hello: "node -e \"console.log('hi')\"" } }) });
  try {
    assert.equal(cli(dir, "hello").status, 0);
    const g = cli(dir, "ghost");
    assert.equal(g.status, 1);
    assert.match(g.stdout, /no "ghost" script/);
  } finally { cleanup(dir); }
});

// ---------------------------------------------------------------- tsc

test("tsc adapter: type errors are read per file and line; a fix turns it green", () => {
  const dir = repo(`version: 1\njobs:\n  types: { adapter: tsc }\nworkflows: {}\n`, {
    "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true, target: "es2022", module: "nodenext", moduleResolution: "nodenext", types: [] }, include: ["src"] }),
    "src/a.ts": "export const n: number = 'not a number';\n",
  });
  try {
    const r = cli(dir, "types");
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /src\/a\.ts\n\s+1 TS2322: Type 'string' is not assignable/);
    writeFileSync(path.join(dir, "src", "a.ts"), "export const n: number = 1;\n");
    const ok = cli(dir, "types");
    assert.equal(ok.status, 0, ok.stdout);
    assert.match(cli(dir, "why", "types").stdout, /typescript|tool/i);
  } finally { cleanup(dir); }
});

// ---------------------------------------------------------------- vitest

test("vitest adapter: counts come from vitest's JUnit report; failures name the test; zero tests is a FAIL", () => {
  const dir = repo(`version: 1\njobs:\n  unit: { adapter: vitest, changed: true }\nworkflows: {}\n`, {
    "package.json": JSON.stringify({ name: "v", type: "module" }),
    "vitest.config.js": "export default { test: { include: ['src/**/*.test.js'] } };\n",
    "src/sum.js": "export const sum = (a, b) => a + b;\n",
    "src/sum.test.js": "import { test, expect } from 'vitest';\nimport { sum } from './sum.js';\ntest('adds', () => { expect(sum(1, 2)).toBe(3); });\ntest('adds negatives', () => { expect(sum(-1, -2)).toBe(-3); });\n",
  });
  try {
    const r = cli(dir, "unit");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /unit\s+PASS .*2 of 2 test\(s\) passed/);
    writeFileSync(path.join(dir, "src", "sum.js"), "export const sum = (a, b) => a - b;\n");
    const bad = cli(dir, "unit");
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /0 of 2 test\(s\) passed|2 failed/);
    assert.match(bad.stdout, /adds/);
    // --changed: vitest related on the changed file only
    const ch = cli(dir, "unit", "--changed");
    assert.match(ch.stdout, /on 1 changed file\(s\)/);
    // a config that matches no test file: exit 0 from vitest is not a pass
    writeFileSync(path.join(dir, "src", "sum.js"), "export const sum = (a, b) => a + b;\n");
    writeFileSync(path.join(dir, "vitest.config.js"), "export default { test: { include: ['nothing/**/*.test.js'], passWithNoTests: true } };\n");
    const empty = cli(dir, "unit");
    assert.equal(empty.status, 1, empty.stdout);
    assert.match(empty.stdout, /no tests ran/);
  } finally { cleanup(dir); }
});

// ---------------------------------------------------------------- jest

test("jest adapter: counts and failing test names come from jest's --json report", () => {
  const dir = repo(`version: 1\njobs:\n  unit: { adapter: jest }\nworkflows: {}\n`, {
    "package.json": JSON.stringify({ name: "j", jest: { testEnvironment: "node", roots: ["<rootDir>/src"] } }),
    "src/mul.js": "module.exports = (a, b) => a * b;\n",
    "src/mul.test.js": "const mul = require('./mul');\ntest('multiplies', () => { expect(mul(2, 3)).toBe(6); });\ntest('by zero', () => { expect(mul(2, 0)).toBe(0); });\ntest.skip('later', () => {});\n",
  });
  try {
    const r = cli(dir, "unit");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /unit\s+PASS .*2 of 3 test\(s\) passed/);
    writeFileSync(path.join(dir, "src", "mul.js"), "module.exports = (a, b) => a + b;\n");
    const bad = cli(dir, "unit");
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /multiplies/);
    assert.match(bad.stdout, /src\/mul\.test\.js/);
  } finally { cleanup(dir); }
});

// ---------------------------------------------------------------- playwright

test("playwright adapter: results from its JUnit report (no browser needed for these tests)", () => {
  const dir = repo(`version: 1\njobs:\n  e2e: { adapter: playwright, timeout: 3m }\nworkflows: {}\n`, {
    "package.json": JSON.stringify({ name: "p" }),
    "playwright.config.js": "module.exports = { testDir: './e2e', workers: 1, retries: 0 };\n",
    "e2e/math.spec.js": "const { test, expect } = require('@playwright/test');\ntest('one plus one', () => { expect(1 + 1).toBe(2); });\ntest('strings', () => { expect('a' + 'b').toBe('ab'); });\n",
  });
  try {
    const r = cli(dir, "e2e");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /e2e\s+PASS .*2 of 2 test\(s\) passed/);
    writeFileSync(path.join(dir, "e2e", "math.spec.js"), "const { test, expect } = require('@playwright/test');\ntest('one plus one', () => { expect(1 + 1).toBe(3); });\ntest('strings', () => { expect('a' + 'b').toBe('ab'); });\n");
    const bad = cli(dir, "e2e");
    assert.equal(bad.status, 1, bad.stdout);
    assert.match(bad.stdout, /1 of 2 test\(s\) passed/);
    assert.match(bad.stdout, /one plus one/);
  } finally { cleanup(dir); }
});

test("adapters: a tool that is not installed is reported as such, not run through npx", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ql-adapter-bare-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(path.join(dir, "quietloop.yml"), `version: 1\njobs:\n  unit: { adapter: vitest }\nworkflows: {}\n`);
    const r = cli(dir, "unit");
    assert.equal(r.status, 1);
    assert.match(r.stdout + r.stderr, /vitest is not installed/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cleanup", () => { rmSync(HOME, { recursive: true, force: true }); });
