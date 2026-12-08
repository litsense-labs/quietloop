import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectConfig } from "../dist/init.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "quietloop.mjs");
const tmp = () => mkdtempSync(path.join(tmpdir(), "gates-init-"));

test("detects Node scripts into quick and full profiles", () => {
  const dir = tmp();
  try {
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ devDependencies: { eslint: "9", vitest: "3" }, scripts: {
      typecheck: "tsc", lint: "eslint", test: "vitest run", "test:integration": "vitest -c i", build: "next build" } }));
    const c = detectConfig(dir);
    assert.deepEqual(c.profiles.quick, [["type-check", "lint", "test"]]);
    assert.deepEqual(c.profiles.full, [["type-check", "lint", "test"], "integration", "build"]);
    assert.equal(c.gates["type-check"].cmd, "npm run typecheck");
    assert.match(c.gates.test.changed, /vitest related .*\{files\}/);
    assert.match(c.gates.lint.changed, /eslint \{files\}/);
    assert.ok(c.gates.lint.inputs.includes("!**/*.md"));
    assert.ok(!c.gates.build.inputs.includes("!**/*.md"));
    assert.ok(!c.gates.test.inputs.includes("!**/*.md")); // tests may read docs
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("only-build repo still gets a quick profile", () => {
  const dir = tmp();
  try {
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { build: "next build" } }));
    assert.deepEqual(detectConfig(dir).profiles.quick, ["build"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("detects a uv Python project", () => {
  const dir = tmp();
  try {
    writeFileSync(path.join(dir, "pyproject.toml"), "[project]\nname='x'\n");
    writeFileSync(path.join(dir, "uv.lock"), "");
    const c = detectConfig(dir);
    assert.equal(c.gates.test.cmd, "uv run pytest -q");
    assert.match(c.gates.lint.changed, /ruff check \{files\}/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("init writes config and gitignore once, and keeps an existing config", () => {
  const dir = tmp();
  try {
    spawnSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { lint: "eslint" } }));
    writeFileSync(path.join(dir, ".gitignore"), "node_modules");
    const r1 = spawnSync(process.execPath, [BIN, "init"], { cwd: dir, encoding: "utf8" });
    assert.equal(r1.status, 0, r1.stderr);
    assert.match(readFileSync(path.join(dir, ".claude/gates.json"), "utf8"), /npm run lint/);
    spawnSync(process.execPath, [BIN, "init"], { cwd: dir, encoding: "utf8" });
    const gi = readFileSync(path.join(dir, ".gitignore"), "utf8");
    assert.equal(gi.match(/\.claude\/state\//g).length, 1);
    assert.match(gi, /^node_modules\n/);
    writeFileSync(path.join(dir, ".claude/gates.json"), '{"gates":{"x":"y"},"profiles":{"quick":["x"]}}');
    const r3 = spawnSync(process.execPath, [BIN, "init"], { cwd: dir, encoding: "utf8" });
    assert.match(r3.stdout, /already exists/);
    assert.match(readFileSync(path.join(dir, ".claude/gates.json"), "utf8"), /"x":"y"/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("help and version", () => {
  assert.match(spawnSync(process.execPath, [BIN, "--help"], { encoding: "utf8" }).stdout, /review-scope/);
  assert.match(spawnSync(process.execPath, [BIN, "--version"], { encoding: "utf8" }).stdout, /^\d+\.\d+\.\d+/);
});

test("a second test runner (component) gets its own step, not the parallel one", () => {
  const dir = tmp();
  try {
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { lint: "eslint", test: "vitest run", "test:component": "vitest run --config c.ts", build: "next build" } }));
    const c = detectConfig(dir);
    assert.deepEqual(c.profiles.full, [["lint", "test"], "component", "build"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
