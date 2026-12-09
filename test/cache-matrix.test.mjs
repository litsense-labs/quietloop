// Cache correctness matrix (0.11). One test per row of the plan: a cached pass may be reused only while every input that
// could change the result is unchanged. "Documented" rows assert the behaviour we chose to keep and explain it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, appendFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isManifestFor, jobKey, snapshot } from "../dist/gate.js";
import { loadProject } from "../dist/config.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "quietloop.mjs");
const HOME = mkdtempSync(path.join(tmpdir(), "ql-cm-home-"));
const ENV = { ...process.env, QUIETLOOP_HOME: HOME, DO_NOT_TRACK: "1" };

const ql = (dir, args, env = {}) => spawnSync(process.execPath, [BIN, ...args], { cwd: dir, encoding: "utf8", env: { ...ENV, ...env } });
function makeRepo(yml, files = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "ql-cm-"));
  const sh = (args) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  sh(["init", "-q"]);
  sh(["config", "user.email", "t@example.com"]);
  sh(["config", "user.name", "t"]);
  writeFileSync(path.join(dir, ".gitignore"), ".claude/state/\nnode_modules/\n");
  writeFileSync(path.join(dir, "quietloop.yml"), yml);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
  sh(["add", "-A"]);
  sh(["commit", "-qm", "init"]);
  return dir;
}
const cleanup = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
const COUNT = "require('fs').appendFileSync('.claude/state/count','x');\n";
const count = (dir) => { try { return readFileSync(path.join(dir, ".claude/state/count"), "utf8").length; } catch { return 0; } };
/** "pass" (ran), "skip" (cache hit) or "fail" for one job in a run. */
const result = (dir, job, args = ["quick"], env = {}) => {
  const o = ql(dir, args, env).stdout;
  const m = new RegExp(`${job}\\s+(PASS|SKIP|FAIL)`).exec(o);
  return m ? m[1].toLowerCase() : `?${o}`;
};
const keyOfJob = (dir, job, env = {}) => /key ([0-9a-f]{16})/.exec(ql(dir, ["why", job], env).stdout)?.[1];

const TWO_JOBS = `version: 1
jobs:
  api: { run: [node, api.js], inputs: ["src/api/**", "api.js"] }
  web: { run: [node, web.js], inputs: ["src/web/**", "web.js"] }
workflows:
  quick: [[api, web]]
`;
const TWO_FILES = { "api.js": COUNT, "web.js": COUNT, "src/api/a.js": "1\n", "src/web/w.js": "1\n", "tests/api.test.js": "t\n" };

test("same source and environment: cache hit", () => {
  const dir = makeRepo(TWO_JOBS, TWO_FILES);
  try {
    assert.equal(result(dir, "api"), "pass");
    assert.equal(result(dir, "api"), "skip");
    assert.equal(count(dir), 2, "one run per job");
  } finally { cleanup(dir); }
});

test("source change invalidates only the jobs that read it", () => {
  const dir = makeRepo(TWO_JOBS, TWO_FILES);
  try {
    ql(dir, ["quick"]);
    appendFileSync(path.join(dir, "src/api/a.js"), "2\n");
    const o = ql(dir, ["quick"]).stdout;
    assert.match(o, /api\s+PASS/);
    assert.match(o, /web\s+SKIP/, "the other job's inputs did not change");
  } finally { cleanup(dir); }
});

test("test file change invalidates a job whose inputs include tests", () => {
  const yml = TWO_JOBS.replace('inputs: ["src/api/**", "api.js"]', 'inputs: ["src/api/**", "tests/**", "api.js"]');
  const dir = makeRepo(yml, TWO_FILES);
  try {
    ql(dir, ["quick"]);
    appendFileSync(path.join(dir, "tests/api.test.js"), "changed\n");
    assert.equal(result(dir, "api"), "pass");
  } finally { cleanup(dir); }
});

test("lockfile change invalidates a job even when its inputs are narrow", () => {
  const dir = makeRepo(TWO_JOBS, { ...TWO_FILES, "package-lock.json": "{\"v\":1}\n" });
  try {
    ql(dir, ["quick"]);
    assert.equal(result(dir, "api"), "skip");
    writeFileSync(path.join(dir, "package-lock.json"), "{\"v\":2}\n");
    assert.equal(result(dir, "api"), "pass", "api's inputs do not list the lockfile, yet its dependencies changed");
    assert.match(ql(dir, ["why", "api"]).stdout, /manifests: 1 dependency\/version file/);
  } finally { cleanup(dir); }
});

test("which dependency and version files count for which folder (monorepo scope)", () => {
  // root jobs see everything
  for (const f of ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "uv.lock", "poetry.lock", "requirements-dev.txt", "pyproject.toml", "go.sum", "Cargo.lock", "Gemfile.lock",
    "global.json", "Directory.Packages.props", "src/Api/Api.csproj", "app/.nvmrc", ".python-version", ".tool-versions", "svc/package.json"]) assert.ok(isManifestFor(f, undefined), f);
  // a package folder sees its own files and the folders above it, not its siblings
  assert.ok(isManifestFor("packages/a/package.json", "packages/a"));
  assert.ok(isManifestFor("packages/a/src/deep/Thing.csproj", "packages/a"));
  assert.ok(isManifestFor("package-lock.json", "packages/a"), "the root lockfile governs every package");
  assert.ok(isManifestFor("packages/package.json", "packages/a"));
  assert.ok(!isManifestFor("packages/b/package.json", "packages/a"), "a sibling's manifest is not a dependency");
  assert.ok(!isManifestFor("packages/ab/package.json", "packages/a"), "prefix match must respect folder boundaries");
  // ordinary files never count
  for (const f of ["src/index.ts", "README.md", "package.json.bak", "mypackage.json", "notes/requirements.md"]) assert.ok(!isManifestFor(f, undefined), f);
});

test("monorepo: a change in one package's lockfile leaves the other package's job cached", () => {
  const yml = `version: 1
jobs:
  a: { run: [node, ../../job.js], cwd: packages/a, inputs: ["packages/a/src/**"] }
  b: { run: [node, ../../job.js], cwd: packages/b, inputs: ["packages/b/src/**"] }
workflows:
  quick: [[a, b]]
`;
  const dir = makeRepo(yml, { "job.js": "require('fs').appendFileSync(require('path').join(process.cwd(), '../../.claude/state/count'), 'x');\n", "packages/a/src/x.js": "1\n", "packages/b/src/x.js": "1\n", "packages/a/package-lock.json": "1\n", "packages/b/package-lock.json": "1\n" });
  try {
    ql(dir, ["quick"]);
    writeFileSync(path.join(dir, "packages/a/package-lock.json"), "2\n");
    const o = ql(dir, ["quick"]).stdout;
    assert.match(o, /a\s+PASS/);
    assert.match(o, /b\s+SKIP/);
  } finally { cleanup(dir); }
});

test("job command change invalidates", () => {
  const dir = makeRepo(TWO_JOBS, TWO_FILES);
  try {
    ql(dir, ["quick"]);
    const before = keyOfJob(dir, "api");
    writeFileSync(path.join(dir, "quietloop.yml"), TWO_JOBS.replace("[node, api.js]", "[node, api.js, --flag]"));
    assert.notEqual(keyOfJob(dir, "api"), before);
    assert.equal(result(dir, "api"), "pass");
  } finally { cleanup(dir); }
});

test("adapter tool version change invalidates (typescript version is part of the tsc job's key)", () => {
  const yml = "version: 1\njobs:\n  types: { adapter: tsc }\nworkflows:\n  quick: [[types]]\n";
  const dir = makeRepo(yml, { "node_modules/typescript/package.json": JSON.stringify({ name: "typescript", version: "5.0.0" }), "tsconfig.json": "{}\n" });
  try {
    const a = keyOfJob(dir, "types");
    assert.ok(a);
    writeFileSync(path.join(dir, "node_modules/typescript/package.json"), JSON.stringify({ name: "typescript", version: "5.1.0" }));
    assert.notEqual(keyOfJob(dir, "types"), a, "node_modules is gitignored, so only the tool version can tell");
  } finally { cleanup(dir); }
});

test("OS or architecture change: the key differs, so a state folder copied between machines is not reused", async () => {
  const dir = makeRepo(TWO_JOBS, TWO_FILES);
  const real = Object.getOwnPropertyDescriptor(process, "platform");
  const realArch = Object.getOwnPropertyDescriptor(process, "arch");
  try {
    const project = loadProject(dir);
    const snap = snapshot(dir);
    const key = () => jobKey(dir, project, project.jobs.api, snap).key;
    const here = key();
    Object.defineProperty(process, "platform", { value: process.platform === "linux" ? "win32" : "linux" });
    const otherOs = key();
    Object.defineProperty(process, "platform", real);
    Object.defineProperty(process, "arch", { value: process.arch === "arm64" ? "x64" : "arm64" });
    const otherArch = key();
    assert.notEqual(otherOs, here);
    assert.notEqual(otherArch, here);
    assert.notEqual(otherOs, otherArch);
    Object.defineProperty(process, "arch", realArch);
    assert.equal(key(), here, "restoring the platform restores the key");
  } finally {
    Object.defineProperty(process, "platform", real);
    Object.defineProperty(process, "arch", realArch);
    cleanup(dir);
  }
});

// A fake `dotnet`/`python` that prints a version taken from a file lets us change "the installed SDK" without installing
// one. Needs an executable script, which Windows can't start without cmd.exe (refused on purpose), so it runs on Linux/macOS.
test("toolchain version change (dotnet / python SDK) invalidates the job that runs it", { skip: process.platform === "win32" && "needs an executable shell shim; covered on Linux and macOS CI" }, () => {
  const bin = mkdtempSync(path.join(tmpdir(), "ql-cm-bin-"));
  const versionFile = path.join(bin, "version.txt");
  writeFileSync(versionFile, "7.0.203\n");
  const shim = path.join(bin, "dotnet");
  writeFileSync(shim, `#!/bin/sh\ncat "${versionFile}"\n`);
  chmodSync(shim, 0o755);
  const yml = "version: 1\njobs:\n  test: { run: [dotnet, test] }\nworkflows:\n  quick: [[test]]\n";
  const dir = makeRepo(yml, { "a.cs": "class A {}\n" });
  const env = { PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  try {
    const a = keyOfJob(dir, "test", env);
    assert.match(ql(dir, ["why", "test"], env).stdout, /toolchain: dotnet → 7\.0\.203/);
    writeFileSync(versionFile, "8.0.100\n");
    const b = keyOfJob(dir, "test", env);
    assert.notEqual(a, b, "upgrading the SDK must not reuse the old green");
    rmSync(shim);
    const gone = ql(dir, ["why", "test"], env).stdout;
    assert.match(gone, /toolchain: dotnet → /);
  } finally { cleanup(dir); rmSync(bin, { recursive: true, force: true }); }
});

test("toolchain probing only starts known toolchain programs, never an arbitrary one", async () => {
  const { toolchainVersion } = await import("../dist/gate.js");
  const dir = makeRepo("version: 1\njobs:\n  x: { run: [node, a.js] }\nworkflows:\n  quick: [[x]]\n", { "a.js": "1\n", "deploy.sh": "#!/bin/sh\necho DEPLOYED > deployed.txt\n" });
  try {
    assert.equal(toolchainVersion(dir, dir, "./deploy.sh"), null);
    assert.equal(toolchainVersion(dir, dir, "rm"), null);
    assert.equal(toolchainVersion(dir, dir, "/bin/sh"), null);
    assert.equal(spawnSync("git", ["status", "--short"], { cwd: dir, encoding: "utf8" }).stdout.includes("deployed.txt"), false, "nothing was executed");
    assert.match(toolchainVersion(dir, dir, "node"), /^v\d+\./);
    assert.equal(toolchainVersion(dir, dir, "definitely-not-installed-go"), null, "unknown program: not probed");
  } finally { cleanup(dir); }
});

test("environment variable change: invalidates only when declared in envVars", () => {
  const withVar = "version: 1\nenvVars: [QL_CM_MODE]\njobs:\n  t: { run: [node, t.js] }\nworkflows:\n  quick: [[t]]\n";
  const without = "version: 1\njobs:\n  t: { run: [node, t.js] }\nworkflows:\n  quick: [[t]]\n";
  for (const [yml, declared] of [[withVar, true], [without, false]]) {
    const dir = makeRepo(yml, { "t.js": COUNT });
    try {
      assert.equal(result(dir, "t", ["quick"], { QL_CM_MODE: "a" }), "pass");
      const second = result(dir, "t", ["quick"], { QL_CM_MODE: "b" });
      assert.equal(second, declared ? "pass" : "skip", declared ? "declared: a changed value re-runs" : "documented: undeclared env is not in the key");
    } finally { cleanup(dir); }
  }
});

test("interrupted and previously failed runs are never reused as green", () => {
  const dir = makeRepo("version: 1\njobs:\n  t: { run: [node, t.js] }\nworkflows:\n  quick: [[t]]\n", { "t.js": "process.exitCode = 1;\n" });
  try {
    assert.equal(result(dir, "t"), "fail");
    assert.equal(result(dir, "t"), "fail", "a failure runs again");
    const state = JSON.parse(readFileSync(path.join(dir, ".claude/state/gates.json"), "utf8"));
    assert.deepEqual(state.passed, {});
  } finally { cleanup(dir); }
});

test("A → B → A: a single remembered key per job means A runs again (documented; multi-key cache deferred)", () => {
  const dir = makeRepo(TWO_JOBS, TWO_FILES);
  try {
    assert.equal(result(dir, "api"), "pass", "A");
    const a = readFileSync(path.join(dir, "src/api/a.js"), "utf8");
    writeFileSync(path.join(dir, "src/api/a.js"), "B\n");
    assert.equal(result(dir, "api"), "pass", "B");
    writeFileSync(path.join(dir, "src/api/a.js"), a);
    assert.equal(result(dir, "api"), "pass", "A again: re-run, never an unverified skip");
    assert.equal(count(dir), 3 + 1, "api ran three times, and web (same counter) once because its inputs never changed");
  } finally { cleanup(dir); }
});

test("external state (generated files, databases, remote services) is not fingerprinted: documented behaviour", () => {
  const yml = "version: 1\njobs:\n  t: { run: [node, t.js], inputs: [\"src/**\", \"t.js\"] }\nworkflows:\n  quick: [[t]]\n";
  const dir = makeRepo(yml, { "t.js": COUNT, "src/a.js": "1\n" });
  try {
    assert.equal(result(dir, "t"), "pass");
    writeFileSync(path.join(dir, "generated.json"), "{\"changed\":true}\n"); // read by the test, not listed in inputs
    assert.equal(result(dir, "t"), "skip", "by design: only declared inputs count; list generated files in inputs/env, or run with --force");
    assert.equal(result(dir, "t", ["quick", "--force"]), "pass", "--force always runs");
  } finally { cleanup(dir); }
});
