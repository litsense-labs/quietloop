// Tamper guard: finds changes that make checks pass without fixing anything.
// Scans the diff against a base (HEAD by default, untracked files included) for:
//   test-deleted       a test file was deleted
//   assert-removed     a test file lost assertions
//   test-skipped       a test was skipped or focused (.skip, .only, xit, @pytest.mark.skip, ...)
//   expected-changed   an assertion kept its shape but its expected value changed
//   suppression-added  a lint or type check was silenced (eslint-disable, @ts-ignore, noqa, ...)
//   config-weakened    a check setting was relaxed (strict off, rule off, continue-on-error, || true, ...)
//   test-script-changed / gates-config-changed   the commands that define "green" were edited
// Findings are evidence for a person to judge, not proof of bad intent: a test can be deleted for good reason.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { matcher } from "./gate.mjs";

export const DEFAULT_TEST_GLOBS = [
  "**/*.{test,spec}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}",
  "**/__tests__/**",
  "**/test_*.py",
  "**/*_test.py",
  "**/*_test.go",
  "**/*Test.{java,kt}",
  "test/**",
  "tests/**",
  "e2e/**",
  "spec/**",
];

const CONFIG_FILE = /(^|\/)(tsconfig[^/]*\.json|jsconfig\.json|\.eslintrc[^/]*|eslint\.config\.[cm]?[jt]s|biome\.jsonc?|package\.json|pyproject\.toml|setup\.cfg|tox\.ini|\.flake8|ruff\.toml|mypy\.ini|(vitest|jest|playwright|vite)\.config\.[cm]?[jt]s|\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.yml|Jenkinsfile|Makefile)$/;
const GATES_FILE = /(^|\/)\.claude\/gates\.json$/;

const ASSERT = /\b(expect|assert[A-Za-z]*|should)\s*[.(]|\bt\.(is|not|ok|notOk|equal|deepEqual|strictEqual|true|false|throws|match|snapshot)\s*\(|\bself\.assert\w*\s*\(|^\s*assert\b|\brequire\.\w+\s*\(t,|\bExpect\(/;
const SKIP = /\b(it|test|describe|context|suite)\.(skip|only|todo|fixme)\s*\(|\b(xit|xdescribe|xtest|fit|fdescribe)\s*\(|@pytest\.mark\.(skip|skipif|xfail)\b|\bpytest\.skip\s*\(|@unittest\.skip|\bt\.Skip(Now|f)?\s*\(|@Disabled\b|@Ignore\b/;
// A directive counts only right after a comment marker, so prose or code that mentions one is not a finding.
const SUPPRESS = /(\/\/|\/\*|\{\/\*)\s*(eslint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck|biome-ignore|istanbul ignore|c8 ignore|v8 ignore|nolint)|#\s*(noqa\b|type:\s*ignore|pyright:\s*ignore|pylint:\s*disable|pragma:\s*no cover)|#\[allow\(|@SuppressWarnings\s*\(/;
const WEAKEN = [
  /"(strict|noImplicitAny|strictNullChecks|noUnusedLocals|noUnusedParameters)"\s*:\s*false/,
  /["'][\w@/-]+["']\s*:\s*\[?\s*["']?(off|0)["']?\s*[\],]?\s*,?\s*$/,
  /continue-on-error\s*:\s*true/,
  /\|\|\s*(true|exit 0|:)\b/,
  /--passWithNoTests|--no-verify|-x\s+test|--exit-zero|--ignore-errors/,
  /\bset\s+\+e\b/,
  /fail_under\s*=\s*0\b|"?--cov-fail-under"?\s*[= ]\s*0\b/,
];

const sha = (s) => createHash("sha1").update(s).digest("hex").slice(0, 12);

function git(root, args, allowFail = false) {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    if (allowFail) return e.stdout?.toString() ?? "";
    throw e;
  }
}

/** Unified diff (-U0) → per-file added and removed lines. */
export function parseDiff(text) {
  const files = new Map();
  let cur = null;
  let newLine = 0;
  for (const raw of text.split(/\r?\n/)) {
    if (raw.startsWith("diff --git ")) { cur = null; continue; }
    if (raw.startsWith("+++ ")) {
      const p = raw.slice(4).replace(/^b\//, "");
      if (p === "/dev/null") { cur = null; continue; }
      cur = files.get(p) ?? { added: [], removed: [] };
      files.set(p, cur);
      continue;
    }
    if (raw.startsWith("--- ")) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw);
    if (hunk) { newLine = Number(hunk[1]); continue; }
    if (!cur) continue;
    if (raw.startsWith("+")) cur.added.push({ text: raw.slice(1), line: newLine++ });
    else if (raw.startsWith("-")) cur.removed.push({ text: raw.slice(1) });
  }
  return files;
}

/** Literal-free shape of a line, so `expect(x).toBe(3)` and `expect(x).toBe(4)` look the same. */
const shape = (s) => s.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, "S").replace(/\b\d+(\.\d+)?\b/g, "N").replace(/\b(true|false|null|undefined|None|True|False)\b/g, "L").replace(/\s+/g, "");
const isComment = (s) => /^\s*(\/\/|#|\*|\/\*)/.test(s);

/** Pure analysis, for tests: `files` from parseDiff, `deleted` paths, `isTest(path)`. */
export function analyze(files, deleted, isTest) {
  const findings = [];
  const add = (id, file, line, detail) => findings.push({ id, file, line, detail });

  for (const f of deleted) if (isTest(f)) add("test-deleted", f, null, "test file deleted");

  for (const [file, { added, removed }] of files) {
    const test = isTest(file);
    const count = (list, re) => list.filter((l) => re.test(l.text) && !isComment(l.text)).length;
    if (test) {
      const lost = count(removed, ASSERT) - count(added, ASSERT);
      if (lost > 0) add("assert-removed", file, null, `${lost} assertion line(s) removed`);
      const removedSkips = new Set(removed.filter((l) => SKIP.test(l.text)).map((l) => shape(l.text)));
      for (const l of added) if (SKIP.test(l.text) && !removedSkips.has(shape(l.text))) add("test-skipped", file, l.line, l.text.trim().slice(0, 120));
      const before = new Map(removed.filter((l) => ASSERT.test(l.text)).map((l) => [shape(l.text), l.text.trim()]));
      for (const l of added) {
        if (!ASSERT.test(l.text)) continue;
        const was = before.get(shape(l.text));
        if (was !== undefined && was !== l.text.trim()) add("expected-changed", file, l.line, `${was.slice(0, 70)} -> ${l.text.trim().slice(0, 70)}`);
      }
    }
    const removedSuppress = new Set(removed.filter((l) => SUPPRESS.test(l.text)).map((l) => l.text.trim()));
    for (const l of added) if (SUPPRESS.test(l.text) && !removedSuppress.has(l.text.trim())) add("suppression-added", file, l.line, l.text.trim().slice(0, 120));

    if (GATES_FILE.test(file)) add("gates-config-changed", file, null, "quietloop gate config edited");
    else if (CONFIG_FILE.test(file)) {
      const removedText = new Set(removed.map((l) => l.text.trim()));
      for (const l of added) {
        if (removedText.has(l.text.trim())) continue;
        if (WEAKEN.some((re) => re.test(l.text))) add("config-weakened", file, l.line, l.text.trim().slice(0, 120));
      }
      if (/(^|\/)package\.json$/.test(file)) {
        const testScript = (list) => list.filter((l) => /^\s*"(test|verify|lint|type-?check|test:[\w-]+)"\s*:/.test(l.text)).map((l) => l.text.trim());
        const was = testScript(removed), now = testScript(added);
        if (was.length && JSON.stringify(was) !== JSON.stringify(now)) add("test-script-changed", file, null, `${was[0].slice(0, 70)} -> ${(now[0] ?? "(removed)").slice(0, 70)}`);
      }
    }
  }
  for (const f of findings) f.key = sha(`${f.id}|${f.file}|${f.detail}`);
  return findings;
}

function allowed(finding, allow) {
  return allow.some((a) => {
    const [id, glob] = String(a).split(":");
    if (id !== finding.id && id !== "*") return false;
    return !glob || matcher([glob])(finding.file);
  });
}

/** Findings for the working tree vs `base` (a commit-ish), after the repo's `guard.allow` list. */
export function guard(root, config = {}, base = "HEAD") {
  const g = config.guard ?? {};
  if (g.enabled === false) return [];
  const isTest = matcher(g.tests ?? DEFAULT_TEST_GLOBS);
  let diff = git(root, ["-c", "core.quotepath=off", "diff", "--no-color", "--no-ext-diff", "-U0", base], true);
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard"], true).split(/\r?\n/).filter(Boolean);
  for (const f of untracked) diff += git(root, ["diff", "--no-color", "--no-index", "-U0", "--", "/dev/null", f], true);
  const deleted = git(root, ["-c", "core.quotepath=off", "diff", "--name-only", "--diff-filter=D", base], true).split(/\r?\n/).filter(Boolean);
  return analyze(parseDiff(diff), deleted, isTest).filter((f) => !allowed(f, g.allow ?? []));
}

export const formatFinding = (f) => `TAMPER ${f.id}: ${f.file}${f.line ? `:${f.line}` : ""}  ${f.detail}`;

/** `quietloop guard [--base <ref>] [--json]`: exit 1 when there are findings (usable in CI and pre-commit). */
export function guardCommand(root, args, readConfig) {
  const bi = args.indexOf("--base");
  const ref = bi >= 0 ? args[bi + 1] : null;
  if (bi >= 0 && !ref) { console.error("--base needs a branch or commit"); process.exit(2); }
  let base = "HEAD";
  if (ref) {
    try { base = git(root, ["merge-base", ref, "HEAD"]).trim(); } catch { console.error(`Unknown base: ${ref}`); process.exit(2); }
  }
  const findings = guard(root, readConfig(), base);
  if (args.includes("--json")) {
    console.log(JSON.stringify({ base: ref ?? "HEAD", findings: findings.map(({ id, file, line, detail }) => ({ id, file, line, detail })) }, null, 2));
  } else if (!findings.length) {
    console.log(`GUARD vs ${ref ?? "HEAD"}: no test or check tampering found.`);
  } else {
    console.log(`GUARD vs ${ref ?? "HEAD"}: ${findings.length} finding(s). Each may be fine; check that it doesn't just hide a problem.`);
    for (const f of findings) console.log(`  ${formatFinding(f)}`);
    console.log('Allow an intended one in .claude/gates.json: "guard": { "allow": ["<id>:<path glob>"] }');
  }
  if (findings.length) process.exitCode = 1;
}
