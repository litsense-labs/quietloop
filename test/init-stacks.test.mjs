// `quietloop init --yaml` recognises Node, Python and .NET projects, and a mix of them in one repo.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "quietloop.mjs");

function repo(files) {
  const dir = mkdtempSync(path.join(tmpdir(), "ql-init-"));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), body);
  }
  return dir;
}
function init(dir) {
  const env = { ...process.env, QUIETLOOP_HOME: path.join(dir, ".home"), DO_NOT_TRACK: "1" };
  const r = spawnSync(process.execPath, [bin, "init", "--yaml"], { cwd: dir, env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const v = spawnSync(process.execPath, [bin, "validate"], { cwd: dir, env, encoding: "utf8" });
  assert.equal(v.status, 0, v.stdout + v.stderr);
  return readFileSync(path.join(dir, "quietloop.yml"), "utf8");
}

test("a .NET solution gets dotnet test and build jobs", () => {
  const dir = repo({ "App.sln": "", "src/App.csproj": "<Project/>" });
  try {
    const y = init(dir);
    assert.match(y, /- dotnet\n\s+- test/);
    assert.match(y, /- dotnet\n\s+- build/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a Python project gets ruff, mypy and pytest (junit adapter)", () => {
  const dir = repo({ "pyproject.toml": "[project]\nname='x'\n[tool.pytest.ini_options]\n[tool.ruff]\n[tool.mypy]\n" });
  try {
    const y = init(dir);
    assert.match(y, /- ruff/);
    assert.match(y, /- mypy/);
    assert.match(y, /adapter: junit/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a repo with Node and .NET gets prefixed job names so they do not clash", () => {
  const dir = repo({
    "package.json": JSON.stringify({ name: "n", scripts: { test: "vitest run", build: "vite build" } }),
    "api/Api.csproj": "<Project/>",
  });
  try {
    const y = init(dir);
    assert.match(y, /dotnet/);
    const names = [...y.matchAll(/^  ([a-z][\w-]*):$/gm)].map((m) => m[1]);
    assert.equal(new Set(names).size, names.length, `duplicate job names: ${names}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
