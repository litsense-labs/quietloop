import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { globToRegExp, extractErrors } from "../dist/gate.js";

const GATE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "quietloop.mjs");

function makeRepo(gates, extra = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "gate-test-"));
  const sh = (args) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  sh(["init", "-q"]);
  sh(["config", "user.email", "t@example.com"]);
  sh(["config", "user.name", "t"]);
  mkdirSync(path.join(dir, ".claude"));
  writeFileSync(path.join(dir, ".gitignore"), ".claude/state/\n");
  writeFileSync(path.join(dir, ".claude", "gates.json"), JSON.stringify({ gates, profiles: { quick: Object.keys(gates) }, ...extra }));
  writeFileSync(path.join(dir, "a.txt"), "one\n");
  sh(["add", "-A"]);
  sh(["commit", "-qm", "init"]);
  return dir;
}

const STATS_HOME = mkdtempSync(path.join(tmpdir(), "ql-home-"));
const run = (dir, ...args) => spawnSync(process.execPath, [GATE, ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, QUIETLOOP_HOME: STATS_HOME, DO_NOT_TRACK: "1" } });

test("pass, then cached skip, then re-run after an edit", () => {
  const dir = makeRepo({ ok: "node -e \"require('fs').appendFileSync('.claude/state/count','x')\"" });
  try {
    const r1 = run(dir);
    assert.equal(r1.status, 0, r1.stdout + r1.stderr);
    assert.match(r1.stdout, /ok\s+PASS/);
    const r2 = run(dir);
    assert.match(r2.stdout, /ok\s+SKIP/);
    assert.equal(readFileSync(path.join(dir, ".claude/state/count"), "utf8"), "x");
    writeFileSync(path.join(dir, "new.txt"), "untracked change\n");
    const r3 = run(dir);
    assert.match(r3.stdout, /ok\s+PASS/);
    const r4 = run(dir, "--force");
    assert.match(r4.stdout, /ok\s+PASS/);
    assert.equal(readFileSync(path.join(dir, ".claude/state/count"), "utf8"), "xxx");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("stops at the first failure and shows error lines", () => {
  const dir = makeRepo({
    first: "node -e \"console.log('src/x.ts(1,1): error TS2322: bad type'); process.exit(1)\"",
    second: "node -e \"require('fs').writeFileSync('ran','1')\"",
  });
  try {
    const r = run(dir);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /first\s+FAIL/);
    assert.match(r.stdout, /error TS2322: bad type/);
    assert.match(r.stdout, /not run: second/);
    assert.equal(existsSync(path.join(dir, "ran")), false);
    assert.ok(existsSync(path.join(dir, ".claude/state/logs/first.log")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("does not change the real git index", () => {
  const dir = makeRepo({ ok: "node -e 0" });
  try {
    writeFileSync(path.join(dir, "b.txt"), "x\n");
    run(dir);
    const status = spawnSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" }).stdout;
    assert.match(status, /^\?\? b\.txt/m); // still untracked, not staged
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("error lines are capped and fall back to the tail", () => {
  const many = Array.from({ length: 100 }, (_, i) => `f.ts(${i},1): error TS1: e${i}`).join("\n");
  const e = extractErrors(many);
  assert.equal(e.lines.length, 40);
  assert.equal(e.total, 100);
  const quiet = extractErrors(Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n"));
  assert.equal(quiet.fromTail, true);
  assert.equal(quiet.lines.at(-1), "line 59");
});

test("glob matching", () => {
  assert.ok(globToRegExp("src/app/api/**").test("src/app/api/cases/route.ts"));
  assert.ok(globToRegExp("**/permissions.ts").test("permissions.ts"));
  assert.ok(globToRegExp("**/permissions.ts").test("src/lib/permissions.ts"));
  assert.ok(globToRegExp("src/features/*/models/**").test("src/features/x/models/a.ts"));
  assert.ok(!globToRegExp("src/features/*/models/**").test("src/features/x/y/models/a.ts"));
  assert.ok(!globToRegExp("src/app/api/**").test("src/app/page.tsx"));
});

test("review-scope flags risky files, review-done caches it", () => {
  const dir = makeRepo({ ok: "node -e 0" }, { reviewTriggers: ["src/app/api/**"] });
  try {
    assert.match(run(dir, "review-scope").stdout, /nothing changed/);
    mkdirSync(path.join(dir, "src/app/api/x"), { recursive: true });
    writeFileSync(path.join(dir, "src/app/api/x/route.ts"), "export const GET = 1;\n");
    const r = run(dir, "review-scope");
    assert.match(r.stdout, /! src\/app\/api\/x\/route\.ts/);
    assert.match(r.stdout, /REVIEW: NEEDED/);
    assert.match(readFileSync(path.join(dir, ".claude/state/review.diff"), "utf8"), /export const GET/);
    assert.match(run(dir, "review-done").stdout, /Marked reviewed/);
    assert.match(run(dir, "review-scope").stdout, /already done/);
    writeFileSync(path.join(dir, "a.txt"), "two\n");
    assert.match(run(dir, "review-scope").stdout, /REVIEW: NEEDED/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("review-scope leaves prose and lockfiles out of review.diff, keeps them in the file list", () => {
  const dir = makeRepo({ ok: "node -e 0" }, { reviewTriggers: ["src/**"] });
  try {
    mkdirSync(path.join(dir, "src"), { recursive: true });
    mkdirSync(path.join(dir, "docs"), { recursive: true });
    writeFileSync(path.join(dir, "src/x.ts"), "export const REAL_CHANGE = 1;\n");
    writeFileSync(path.join(dir, "docs/notes.md"), "PROSE_ONLY\n");
    writeFileSync(path.join(dir, "package-lock.json"), '{"LOCK_ONLY":1}\n');
    const r = run(dir, "review-scope");
    assert.match(r.stdout, /~ docs\/notes\.md/);
    assert.match(r.stdout, /~ package-lock\.json/);
    assert.match(r.stdout, /2 prose\/lockfile\/generated file\(s\) left out/);
    const diff = readFileSync(path.join(dir, ".claude/state/review.diff"), "utf8");
    assert.match(diff, /REAL_CHANGE/);
    assert.doesNotMatch(diff, /PROSE_ONLY|LOCK_ONLY/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("snapshot sees a same-size edit made in the same second as the last index write (racy git)", async () => {
  const { snapshot } = await import("../dist/gate.js");
  const { statSync, utimesSync } = await import("node:fs");
  const dir = mkdtempSync(path.join(tmpdir(), "gate-racy-"));
  const sh = (args) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  try {
    sh(["init", "-q"]); sh(["config", "user.email", "t@example.com"]); sh(["config", "user.name", "t"]);
    const file = path.join(dir, "a.txt");
    writeFileSync(file, "value=0\n");
    sh(["add", "-A"]); sh(["commit", "-qm", "init"]);
    let prev = snapshot(dir).tree;
    for (let i = 1; i <= 5; i++) {
      const before = statSync(file);
      writeFileSync(file, `value=${i}\n`); // same size, same second
      utimesSync(file, before.atime, before.mtime); // and the same mtime git recorded
      const tree = snapshot(dir).tree;
      assert.notEqual(tree, prev, `edit ${i} must change the snapshot`);
      prev = tree;
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("validate hints when only some jobs ignore docs and markdown, and stays quiet when they agree", () => {
  const noDocs = ["**", "!**/*.md", "!docs/**"];
  const bad = makeRepo({ lint: { cmd: "node -e 0", inputs: noDocs }, test: { cmd: "node -e 0" } });
  const good = makeRepo({ lint: { cmd: "node -e 0", inputs: noDocs }, test: { cmd: "node -e 0", inputs: noDocs } });
  const prose = makeRepo({ lint: { cmd: "node -e 0", inputs: noDocs }, mdlint: { cmd: "markdownlint ." } });
  try {
    const r = run(bad, "validate");
    assert.equal(r.status, 0);
    assert.match(r.stdout, /HINT: inputs differ: lint ignore docs and markdown, but test still re-runs/);
    assert.deepEqual(JSON.parse(run(bad, "validate", "--json").stdout).hints.length, 1);
    assert.doesNotMatch(run(good, "validate").stdout, /HINT/);
    assert.doesNotMatch(run(prose, "validate").stdout, /HINT/);
  } finally { for (const d of [bad, good, prose]) rmSync(d, { recursive: true, force: true }); }
});
