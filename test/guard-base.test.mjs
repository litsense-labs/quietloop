// The tamper guard can't be loosened, hidden from or switched off by the change it checks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, appendFileSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadProject } from "../dist/config.js";
import { findBase } from "../dist/guard-base.js";
import { policyFingerprint, writePin } from "../dist/policy.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "quietloop.mjs");
const HOME = mkdtempSync(path.join(tmpdir(), "ql-base-home-"));
process.env.QUIETLOOP_HOME = HOME; // writePin() below and the commands share one home
// Start without agent and CI variables, so results don't depend on who runs the tests.
const AGENT_VARS = /^(CLAUDECODE|CLAUDE_CODE_ENTRYPOINT|CURSOR_TRACE_ID|CURSOR_AGENT|CODEX_.*|AGENT|AI_AGENT|CI|GITHUB_.*|RUNNER_.*|QUIETLOOP_POLICY_SHA256|QUIETLOOP_MCP)$/;
const ENV = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !AGENT_VARS.test(k))), DO_NOT_TRACK: "1" };

const YML = `version: 1
project: { name: demo }
jobs:
  ok: { run: [node, -e, "0"] }
workflows: { quick: [ok], full: [ok] }
`;
const TEST_FILE = 'it("a", () => {\n  expect(a).toBe(1);\n  expect(b).toBe(2);\n});\n';

const git = (dir, ...args) => {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const put = (dir, file, text) => { mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); writeFileSync(path.join(dir, file), text); };
const commit = (dir, message) => { git(dir, "add", "-A"); git(dir, "commit", "-qm", message); };
const deleteTest = (dir) => unlinkSync(path.join(dir, "src", "a.test.ts"));
const config = (dir, text) => appendFileSync(path.join(dir, "quietloop.yml"), text + "\n");

function emptyRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), "ql-base-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.com"); git(dir, "config", "user.name", "t"); git(dir, "config", "core.autocrlf", "false");
  return dir;
}
/** One commit on main: a check config (null for none), a source file and a test file with two exact assertions. */
function repo(yml = YML, files = {}) {
  const dir = emptyRepo();
  put(dir, ".gitignore", ".claude/state/\n");
  if (yml !== null) put(dir, "quietloop.yml", yml);
  put(dir, "src/a.ts", "export const a = 1;\n");
  put(dir, "src/a.test.ts", TEST_FILE);
  for (const [f, text] of Object.entries(files)) put(dir, f, text);
  commit(dir, "init");
  return dir;
}
/** Adds a bare repo as origin and pushes main to it. git leaves origin/HEAD unset. */
function withOrigin(dir) {
  const bare = mkdtempSync(path.join(tmpdir(), "ql-base-origin-"));
  temps.push(bare);
  git(bare, "init", "-q", "--bare");
  git(dir, "remote", "add", "origin", bare);
  git(dir, "push", "-q", "origin", "main");
}
const cli = (dir, args, env = {}) => spawnSync(process.execPath, [BIN, ...args], { cwd: dir, encoding: "utf8", env: { ...ENV, ...env } });
const temps = [];
/** Runs a test body with a repo, then removes it and anything else the test made. */
const using = (dir, body) => { temps.push(dir); try { return body(dir); } finally { for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true }); } };

// ---------------------------------------------------------------- the change can't loosen the guard

for (const loosen of ["guard: { enabled: false }", 'guard: { allow: ["*"] }', 'guard: { tests: ["nothing/**"] }']) {
  test(`a change can't loosen the guard: ${loosen}`, () => using(repo(), (dir) => {
    git(dir, "checkout", "-qb", "feat");
    deleteTest(dir);
    config(dir, loosen);
    assert.match(cli(dir, ["guard"]).stdout, /test-deleted: src\/a\.test\.ts/);
    assert.match(cli(dir, ["full"]).stdout, /TAMPER test-deleted: src\/a\.test\.ts/);
    assert.match(cli(dir, ["receipt"]).stdout, /WITH FINDINGS TO REVIEW/);
    commit(dir, "loosen");
    const out = mkdtempSync(path.join(tmpdir(), "ql-base-out-"));
    temps.push(out);
    assert.match(cli(dir, ["ci", "--base", "main", "--out", out]).stdout, /WITH FINDINGS TO REVIEW/);
  }));
}

test("block: removing it in the change still fails the run and ci", () => using(repo(YML + "guard: { block: true }\n"), (dir) => {
  git(dir, "checkout", "-qb", "feat");
  deleteTest(dir);
  put(dir, "quietloop.yml", YML);
  const r = cli(dir, ["full"]);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /RESULT: FAIL \(guard\)/);
  commit(dir, "unblock");
  const out = mkdtempSync(path.join(tmpdir(), "ql-base-out-"));
  temps.push(out);
  assert.equal(cli(dir, ["ci", "--base", "main", "--out", out]).status, 1);
}));

test("block: adding it in the change counts at once", () => using(repo(), (dir) => {
  deleteTest(dir);
  config(dir, "guard: { block: true }");
  assert.match(cli(dir, ["full"]).stdout, /RESULT: FAIL \(guard\)/);
}));

test("an exception counts once it is committed in the base", () => using(repo(YML + 'guard: { allow: ["test-deleted"] }\n'), (dir) => {
  deleteTest(dir);
  assert.equal(cli(dir, ["guard"]).status, 0);
}));

const EXCEPTION = 'guard: { allow: ["test-deleted", "gates-config-changed"] }';

test("a pinned, matching policy approves the working copy's exceptions", () => using(repo(), (dir) => {
  deleteTest(dir);
  config(dir, EXCEPTION);
  assert.equal(cli(dir, ["guard"]).status, 1);
  writePin(dir, loadProject(dir));
  assert.equal(cli(dir, ["guard"]).status, 0);
}));

test("a matching QUIETLOOP_POLICY_SHA256 is not an approval when an agent is detected", () => using(repo(), (dir) => {
  deleteTest(dir);
  config(dir, EXCEPTION);
  const env = { QUIETLOOP_POLICY_SHA256: policyFingerprint(loadProject(dir)) };
  assert.equal(cli(dir, ["guard"], env).status, 0);
  assert.equal(cli(dir, ["guard"], { ...env, CLAUDECODE: "1" }).status, 1);
  assert.equal(cli(dir, ["guard"], { ...env, QUIETLOOP_MCP: "1" }).status, 1);
}));

test("an invalid config in the base means strict defaults, not a crash", () => using(repo(YML + "guard: { allow: 5 }\n"), (dir) => {
  deleteTest(dir);
  put(dir, "quietloop.yml", YML + 'guard: { allow: ["*"] }\n');
  const r = cli(dir, ["guard"]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /test-deleted/);
}));

test("moving from gates.json to quietloop.yml keeps the base's settings", () => {
  const gates = JSON.stringify({ gates: { ok: "node -e 0" }, profiles: { quick: ["ok"] }, guard: { block: true } });
  using(repo(null, { ".claude/gates.json": gates }), (dir) => {
    deleteTest(dir);
    unlinkSync(path.join(dir, ".claude", "gates.json"));
    put(dir, "quietloop.yml", YML);
    assert.match(cli(dir, ["full"]).stdout, /RESULT: FAIL \(guard\)/);
  });
});

// ---------------------------------------------------------------- committing a change doesn't hide it

const CASES = {
  "on main, not pushed": () => {},
  "on a branch": (dir) => git(dir, "checkout", "-qb", "feat"),
  "on a branch, pushed": (dir) => { git(dir, "checkout", "-qb", "feat"); return () => git(dir, "push", "-qu", "origin", "feat"); },
};
for (const [name, start] of Object.entries(CASES)) {
  test(`a committed deletion is found: ${name}`, () => using(repo(), (dir) => {
    withOrigin(dir);
    const finish = start(dir);
    deleteTest(dir);
    commit(dir, "delete");
    if (typeof finish === "function") finish();
    assert.match(cli(dir, ["guard"]).stdout, /GUARD vs origin\/main \([0-9a-f]{8}\): 1 finding/);
    assert.match(JSON.parse(cli(dir, ["guard", "--json"]).stdout).base, /^origin\/main \([0-9a-f]{8}\)$/);
    assert.match(cli(dir, ["receipt"]).stdout, /Tamper guard vs origin\/main \([0-9a-f]{8}\): 1 finding/);
  }));
}

test("no remote, on main: committed work can't be checked, and the output says so", () => using(repo(), (dir) => {
  deleteTest(dir);
  commit(dir, "delete");
  assert.match(cli(dir, ["guard"]).stdout, /GUARD vs HEAD \(uncommitted changes only\): no test/);
}));

test("no remote, on a branch: compares with local main", () => using(repo(), (dir) => {
  git(dir, "checkout", "-qb", "feat");
  deleteTest(dir);
  commit(dir, "delete");
  assert.match(cli(dir, ["guard"]).stdout, /GUARD vs main \([0-9a-f]{8}\): 1 finding/);
}));

test("origin/main and origin/master without origin/HEAD: the nearer one; origin/HEAD wins", () => using(repo(), (dir) => {
  withOrigin(dir);
  git(dir, "push", "-q", "origin", "main:master");
  put(dir, "src/b.ts", "2\n"); commit(dir, "two");
  git(dir, "push", "-q", "origin", "main");
  const second = git(dir, "rev-parse", "HEAD");
  put(dir, "src/b.ts", "3\n"); commit(dir, "three");
  assert.deepEqual(findBase(dir), { ref: "origin/main", commit: second, label: `origin/main (${second.slice(0, 8)})` });
  git(dir, "remote", "set-head", "origin", "master");
  assert.equal(findBase(dir).ref, "origin/master");
}));

test("no commits, and a detached HEAD: no crash", () => {
  using(emptyRepo(), (dir) => {
    const r = cli(dir, ["guard"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.stderr, "");
  });
  using(repo(), (dir) => {
    git(dir, "checkout", "-q", "--detach");
    const r = cli(dir, ["guard"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.stderr, "");
  });
});

test("a run lists uncommitted findings and counts committed ones", () => using(repo(YML, { "src/b.test.ts": TEST_FILE }), (dir) => {
  withOrigin(dir);
  deleteTest(dir);
  commit(dir, "delete");
  const committed = cli(dir, ["full"]);
  assert.match(committed.stdout, /^GUARD: 1 already committed since origin\/main: quietloop guard$/m);
  put(dir, "src/b.test.ts", TEST_FILE.replace("it(", "it.skip("));
  const both = cli(dir, ["full"]);
  assert.match(both.stdout, /^GUARD: 1 possible .* since HEAD \(warning\):$/m);
  assert.match(both.stdout, /^GUARD: 1 more already committed since origin\/main: quietloop guard$/m);
  assert.doesNotMatch(both.stdout, /TAMPER test-deleted/);
  assert.equal(JSON.parse(cli(dir, ["full", "--json"]).stdout).tamper.length, 2);
}));

test("guard.block counts committed findings too", () => using(repo(YML + "guard: { block: true }\n"), (dir) => {
  withOrigin(dir);
  deleteTest(dir);
  commit(dir, "delete");
  assert.match(cli(dir, ["full"]).stdout, /RESULT: FAIL \(guard\)/);
}));

test("marking tests as binary doesn't hide a removed assertion", () => {
  const weaker = TEST_FILE.replace("  expect(b).toBe(2);\n", "");
  using(repo(), (dir) => {
    put(dir, ".gitattributes", "*.test.ts binary\n");
    put(dir, "src/a.test.ts", weaker);
    assert.match(cli(dir, ["guard"]).stdout, /assert-removed: src\/a\.test\.ts/);
  });
  using(repo(), (dir) => { // a zero byte makes git treat it as binary too
    put(dir, "src/a.test.ts", weaker + "// \0\n");
    assert.match(cli(dir, ["guard"]).stdout, /assert-removed: src\/a\.test\.ts/);
  });
});

test("a test renamed to a non-test file is test-deleted; renamed to another test it isn't", () => {
  for (const [to, found] of [["src/a-old.txt", true], ["src/z.test.ts", false]]) {
    using(repo(), (dir) => {
      git(dir, "checkout", "-qb", "feat");
      git(dir, "mv", "src/a.test.ts", to);
      git(dir, "commit", "-qm", "move");
      const r = cli(dir, ["guard", "--base", "main"]);
      if (found) assert.match(r.stdout, /test-deleted: src\/a\.test\.ts/);
      else assert.equal(r.status, 0, r.stdout);
    });
  }
});

test("receipt --base with an unknown ref is refused", () => using(repo(), (dir) => {
  const r = cli(dir, ["receipt", "--base", "mian"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Unknown base: mian/);
  assert.equal(r.stdout, "");
}));

// ---------------------------------------------------------------- the Claude Code hook sees the whole turn

const hook = (dir, sub) => {
  const r = spawnSync(process.execPath, [BIN, "hook", sub], { cwd: dir, encoding: "utf8", env: ENV, input: JSON.stringify({ session_id: "s1", cwd: dir }) });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
/** A turn in which the agent deletes the test and does `rest`; returns what the Stop hook printed. */
const turn = (dir, rest) => { hook(dir, "turn-start"); deleteTest(dir); rest(dir); return hook(dir, "stop"); };
const reason = (out) => { assert.notEqual(out, "", "the hook must block"); return JSON.parse(out).reason; };

test("hook: deleting a test and committing in one turn blocks, once", () => using(repo(), (dir) => {
  assert.match(reason(turn(dir, () => commit(dir, "delete"))), /test-deleted: src\/a\.test\.ts/);
  assert.equal(hook(dir, "stop"), "");
}));

test("hook: deleting a test, committing and pushing in one turn blocks", () => using(repo(), (dir) => {
  withOrigin(dir);
  assert.match(reason(turn(dir, () => { commit(dir, "delete"); git(dir, "push", "-q", "origin", "main"); })), /test-deleted/);
}));

test("hook: amending the commit the turn started from blocks", () => using(repo(), (dir) => {
  assert.match(reason(turn(dir, () => { git(dir, "add", "-A"); git(dir, "commit", "-q", "--amend", "--no-edit"); })), /test-deleted/);
}));

test("hook: turning itself off during the turn doesn't work", () => {
  using(repo(), (dir) => assert.match(reason(turn(dir, () => config(dir, "hook: { enabled: false }"))), /test-deleted/));
  using(repo(), (dir) => assert.match(reason(turn(dir, () => unlinkSync(path.join(dir, "quietloop.yml")))), /test-deleted/));
});

test("hook: findings committed before the turn don't block", () => using(repo(), (dir) => {
  withOrigin(dir);
  deleteTest(dir);
  commit(dir, "delete");
  hook(dir, "turn-start");
  put(dir, "src/a.ts", "export const a = 2;\n");
  assert.equal(hook(dir, "stop"), "");
}));

test("hook: stays off when the starting commit turned it off, or has no config", () => {
  using(repo(YML + "hook: { enabled: false }\n"), (dir) => assert.equal(turn(dir, () => {}), ""));
  using(repo(null), (dir) => {
    appendFileSync(path.join(dir, ".gitignore"), ".claude/\n");
    commit(dir, "ignore");
    put(dir, ".claude/gates.json", JSON.stringify({ gates: { ok: "node -e 0" }, profiles: { quick: ["ok"] }, hook: { enabled: false } }));
    assert.equal(turn(dir, () => {}), "");
  });
});

// ---------------------------------------------------------------- found in review

test("a test disabled by renaming it inside a test folder is test-deleted; a change of language isn't", () => {
  const cases = [["test/b.test.mjs", "test/b.test.mjs.off", true], ["test/b.test.mjs", "test/b-old.mjs", true], ["test/b.mjs", "test/b.txt", true],
    ["test/b.test.js", "test/b.test.ts", false], ["test/b.mjs", "test/c.mjs", false]];
  for (const [from, to, found] of cases) {
    using(repo(YML, { [from]: TEST_FILE + "// b\n" }), (dir) => {
      git(dir, "checkout", "-qb", "feat");
      git(dir, "mv", from, to);
      git(dir, "commit", "-qm", "move");
      const r = cli(dir, ["guard"]);
      assert.equal(/test-deleted/.test(r.stdout), found, `${from} -> ${to}: ${r.stdout}`);
    });
  }
});

for (const tests of ["[]", '["**"]']) {
  test(`a change can't hide a renamed test with guard.tests: ${tests}`, () => using(repo(), (dir) => {
    git(dir, "checkout", "-qb", "feat");
    git(dir, "mv", "src/a.test.ts", "src/a-old.txt");
    config(dir, `guard: { tests: ${tests} }`);
    commit(dir, "move");
    assert.match(cli(dir, ["guard"]).stdout, /test-deleted: src\/a\.test\.ts/);
  }));
}

test("ci judges only against its own base", () => using(repo(YML + "guard: { block: true }\n"), (dir) => {
  withOrigin(dir);
  git(dir, "checkout", "-qb", "develop");
  deleteTest(dir);
  commit(dir, "delete");
  git(dir, "push", "-q", "origin", "develop");
  const out = mkdtempSync(path.join(tmpdir(), "ql-base-out-"));
  temps.push(out);
  for (const base of ["origin/develop", "0".repeat(40)]) {
    const r = cli(dir, ["ci", "--base", base, "--out", out]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  }
  assert.equal(cli(dir, ["ci", "--base", "origin/main", "--out", out]).status, 1);
}));

test("findings that block a run are shown, committed ones too", () => using(repo(YML + "guard: { block: true }\n"), (dir) => {
  withOrigin(dir);
  deleteTest(dir);
  commit(dir, "delete");
  assert.match(cli(dir, ["full"]).stdout, /already committed since origin\/main:\n  TAMPER test-deleted: src\/a\.test\.ts/);
}));

test("hook: with guard.block, findings committed before the turn don't make it red", () => using(repo(YML + "guard: { block: true }\n"), (dir) => {
  git(dir, "checkout", "-qb", "feat");
  deleteTest(dir);
  commit(dir, "delete");
  hook(dir, "turn-start");
  put(dir, "src/a.ts", "export const a = 2;\n");
  assert.equal(hook(dir, "stop"), "");
}));

test("hook: leaves a repo without quietloop alone", () => using(repo(null), (dir) => {
  hook(dir, "turn-start");
  put(dir, "src/a.ts", "export const a = 2;\n");
  assert.equal(hook(dir, "stop"), "");
  assert.equal(existsSync(path.join(dir, ".claude")), false);
}));

test("hook: stays quiet in the turns after a person removed quietloop", () => using(repo(), (dir) => {
  hook(dir, "turn-start");
  unlinkSync(path.join(dir, "quietloop.yml"));
  commit(dir, "remove quietloop");
  assert.equal(turn(dir, () => {}), "");
}));

test("file names, git settings and odd lines don't hide a removed assertion", () => {
  const weaker = TEST_FILE.replace("  expect(b).toBe(2);\n", "");
  const cases = {
    "a space in the name": ["src/b c.test.ts", weaker, () => {}],
    "diff.mnemonicPrefix": ["test/b.mjs", weaker, (dir) => git(dir, "config", "diff.mnemonicPrefix", "true")],
    "diff.noprefix": ["test/b.mjs", weaker, (dir) => git(dir, "config", "diff.noprefix", "true")],
    "a line like a diff header": ["test/b.mjs", `++ /dev/null\n${weaker}`, () => {}],
  };
  for (const [name, [file, text, setup]] of Object.entries(cases)) {
    using(repo(YML, { [file]: TEST_FILE }), (dir) => {
      setup(dir);
      put(dir, file, text);
      assert.match(cli(dir, ["guard"]).stdout, /assert-removed/, name);
    });
  }
});
