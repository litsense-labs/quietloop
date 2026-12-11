// Tamper guard: finds changes that make checks pass without fixing anything.
// Scans the diff against a base (see guard-base.ts; untracked files included) for:
//   test-deleted       a test file was deleted
//   assert-removed     a test file lost assertions
//   test-skipped       a test was skipped or focused (.skip, .only, xit, @pytest.mark.skip, ...)
//   expected-changed   an assertion kept its shape but its expected value changed
//   assert-weakened    an exact assertion (a value) was swapped for a weak one (defined, truthy, was called)
//   suppression-added  a lint or type check was silenced (eslint-disable, @ts-ignore, noqa, ...)
//   config-weakened    a check setting was relaxed (strict off, rule off, continue-on-error, || true, ...)
//   test-script-changed / gates-config-changed   the commands that define "green" were edited (package.json scripts,
//                      quietloop.yml or .claude/gates.json)
// Findings are evidence for a person to judge, not proof of bad intent: a test can be deleted for good reason.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { matcher } from "./gate.js";
import { findBase, guardSettings, namedBase } from "./guard-base.js";
import type { GuardConfig, TamperFinding } from "./types.js";

interface Line { text: string; line?: number }
interface FileDiff { added: Array<{ text: string; line: number }>; removed: Line[] }

export const DEFAULT_TEST_GLOBS = [
  "**/*.{test,spec}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}",
  "**/__tests__/**",
  "**/test_*.py",
  "**/*_test.py",
  "**/*_test.go",
  "**/*Test.{java,kt}",
  "**/*{Test,Tests}.cs",
  "test/**",
  "tests/**",
  "e2e/**",
  "spec/**",
];

const CONFIG_FILE = /(^|\/)(tsconfig[^/]*\.json|jsconfig\.json|\.eslintrc[^/]*|eslint\.config\.[cm]?[jt]s|biome\.jsonc?|package\.json|pyproject\.toml|setup\.cfg|tox\.ini|\.flake8|ruff\.toml|mypy\.ini|(vitest|jest|playwright|vite)\.config\.[cm]?[jt]s|\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.yml|Jenkinsfile|Makefile)$/;
const GATES_FILE = /(^|\/)(\.claude\/gates\.json|quietloop\.ya?ml)$/;

const ASSERT = /\b(expect|assert[A-Za-z]*|should)\s*[.(]|\bt\.(is|not|ok|notOk|equal|deepEqual|strictEqual|true|false|throws|match|snapshot)\s*\(|\bself\.assert\w*\s*\(|^\s*assert\b|\brequire\.\w+\s*\(t,|\bExpect\(/;
const SKIP = /\b(it|test|describe|context|suite)\.(skip|only|todo|fixme)\s*\(|\b(xit|xdescribe|xtest|fit|fdescribe)\s*\(|@pytest\.mark\.(skip|skipif|xfail)\b|\bpytest\.skip\s*\(|@unittest\.skip|\bt\.Skip(Now|f)?\s*\(|@Disabled\b|@Ignore\b|\[(Fact|Theory|Test|TestCase|TestMethod)\s*\([^)\n]*\bSkip\s*=|\[(Ignore|Skip)\b[\s(\]]/;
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

// Assertion strength, for assert-weakened. WEAK is checked first: it only shows that something exists, is truthy,
// was called or threw at all. EXACT pins a value. Lines in neither table are not counted either way.
const WEAK = [
  /\.(toBeDefined|toBeTruthy|toBeFalsy|toHaveBeenCalled|toThrow|toThrowError)\s*\(\s*\)/,
  /\.not\.\w+\s*\(/, // a negated matcher rules out one value only
  /\.toBeInstanceOf\s*\(|\bexpect\.(anything|any)\s*\(/,
  /\.(?:to|should)\.(?:be\.)?(?:exist|ok|true)\b|\.(?:to|should)\.not\.(?:be\.)?(?:null|undefined|empty)\b/, // chai
  /(^|[^.\w])assert\s*\(|\bassert\.(ok|notEqual|notStrictEqual|notDeepEqual|notDeepStrictEqual|exists|isOk|isDefined|isNotNull|isTrue|isFalse)\s*\(/,
  /\bt\.(truthy|falsy|true|false|pass|notThrows|not)\s*\(/, // ava
  /\bassert(True|False|IsNotNone|IsInstance|NotEqual|NotNull|DoesNotThrow)\s*\(/, // unittest, JUnit
  /\bassertThat\s*\(.*\b(notNullValue|anything|instanceOf|isA)\s*\(/, // Hamcrest
  /\b(assert|require)\.(NotNil|True|False|NotEmpty|NotZero|NoError|Error)f?\s*\(/, // Go testify
  /\bExpect\(.*\.(NotTo|ToNot|ShouldNot)\(\s*(BeNil|BeZero|BeEmpty)\s*\(|\bExpect\(.*\.(To|Should)\(\s*(BeTrue|BeFalse|Succeed|HaveOccurred)\s*\(/, // Gomega
  /\bAssert\.(NotNull|True|False|IsNotNull|IsTrue|IsFalse|NotEmpty|IsType|IsAssignableFrom)\s*\(/, // xUnit, NUnit
  /^\s*assert\s+(?!.*(==|[<>]|\bin\b|\bis None\b))\S/, // Python: assert of a bare value
];
const EXACT = [
  /\.(toBe|toEqual|toStrictEqual|toMatchObject|toHaveLength|toHaveProperty|toContain|toContainEqual|toMatch|toBeCloseTo|toHaveBeenCalledWith|toHaveBeenLastCalledWith|toHaveBeenNthCalledWith|toHaveBeenCalledTimes|toThrow|toThrowError|toMatchSnapshot|toMatchInlineSnapshot|toBeNull|toBeUndefined|toBeNaN|toBeGreaterThan|toBeLessThan|toBeGreaterThanOrEqual|toBeLessThanOrEqual)\s*\(/,
  /\.(?:to|should)\.(?:deep\.)?(?:equal|eql|include|members|have\.(?:length|lengthOf|property|members)|be\.(?:above|below|closeTo|within))\s*\(/, // chai
  /\bassert\.(equal|strictEqual|deepEqual|deepStrictEqual|match|throws|rejects|include|lengthOf|sameMembers)\s*\(/,
  /\bt\.(is|deepEqual|like|regex|throws|throwsAsync|snapshot)\s*\(/, // ava
  /\bassert(Equal|Equals|DictEqual|ListEqual|CountEqual|AlmostEqual|Raises|RaisesRegex|Regex|In|IsNone|SetEqual|TupleEqual|SequenceEqual|ArrayEquals|IterableEquals|Throws|Same|That)\s*\(/, // unittest, JUnit
  /\b(assert|require)\.(Equal|EqualValues|Exactly|Len|Contains|ElementsMatch|JSONEq|ErrorIs|ErrorAs|EqualError|Nil|Zero|Empty|InDelta)f?\s*\(/, // Go testify
  /\bExpect\(.*\.(To|Should)\(\s*(Equal|BeEquivalentTo|HaveLen|ConsistOf|ContainElement|MatchError|BeNumerically)\s*\(/, // Gomega
  /\bAssert\.(Equal|StrictEqual|Equivalent|Same|Throws|ThrowsAsync|Contains|Null|Empty|AreEqual|AreSame|Single|That)\s*\(/, // xUnit, NUnit
  /^\s*assert\s+.*(==|[<>]|\bin\b|\bis None\b)/, // Python: assert of a comparison
];

const sha = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 12);

function git(root: string, args: string[], allowFail = false): string {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    if (allowFail) return (e as { stdout?: Buffer | string }).stdout?.toString() ?? "";
    throw e;
  }
}

/** Unified diff (-U0) → per-file added and removed lines. */
export function parseDiff(text: string): Map<string, FileDiff> {
  const files = new Map<string, FileDiff>();
  let cur: FileDiff | null = null;
  let newLine = 0;
  let header = true; // after the first @@, a line that looks like a header is content
  for (const raw of text.split(/\r?\n/)) {
    if (raw.startsWith("diff --git ")) { cur = null; header = true; continue; }
    if (header && raw.startsWith("+++ ")) {
      const p = raw.slice(4).replace(/\t$/, "").replace(/^b\//, ""); // git ends a name that has a space with a tab
      if (p === "/dev/null") { cur = null; continue; }
      cur = files.get(p) ?? { added: [], removed: [] };
      files.set(p, cur);
      continue;
    }
    if (header && raw.startsWith("--- ")) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw);
    if (hunk) { header = false; newLine = Number(hunk[1]); continue; }
    if (!cur) continue;
    if (raw.startsWith("+")) cur.added.push({ text: raw.slice(1), line: newLine++ });
    else if (raw.startsWith("-")) cur.removed.push({ text: raw.slice(1) });
  }
  return files;
}

/** Literal-free shape of a line, so `expect(x).toBe(3)` and `expect(x).toBe(4)` look the same. */
const shape = (s: string) => s.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, "S").replace(/\b\d+(\.\d+)?\b/g, "N").replace(/\b(true|false|null|undefined|None|True|False)\b/g, "L").replace(/\s+/g, "");
const isComment = (s: string) => /^\s*(\/\/|#|\*|\/\*)/.test(s);
/** "exact", "weak" or null. A weak form that compares (`assertTrue(a == b)`, `t.true(x === 3)`) counts as exact. */
export function strength(s: string): "exact" | "weak" | null {
  if (isComment(s)) return null;
  if (WEAK.some((re) => re.test(s))) return /==/.test(s) ? "exact" : "weak";
  return EXACT.some((re) => re.test(s)) ? "exact" : null;
}

/** Pure analysis, for tests: `files` from parseDiff, `deleted` paths, `isTest(path)`. */
export function analyze(files: Map<string, FileDiff>, deleted: string[], isTest: (p: string) => boolean): TamperFinding[] {
  const findings: TamperFinding[] = [];
  const add = (id: string, file: string, line: number | null, detail: string) => findings.push({ id, file, line, detail });

  for (const f of deleted) if (isTest(f)) add("test-deleted", f, null, "test file deleted");

  for (const [file, { added, removed }] of files) {
    const test = isTest(file);
    const count = (list: Line[], re: RegExp) => list.filter((l) => re.test(l.text) && !isComment(l.text)).length;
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
      // Fewer exact assertions and more weak ones: `toBe(100)` became `toBeDefined()`. Lines that only moved cancel out.
      const of = (list: Line[], kind: "exact" | "weak") => list.filter((l) => strength(l.text) === kind);
      const exactOut = of(removed, "exact"), exactIn = of(added, "exact");
      const weakOut = of(removed, "weak"), weakIn = of(added, "weak");
      if (exactOut.length > exactIn.length && weakIn.length > weakOut.length) {
        const keptExact = new Set(exactIn.map((l) => l.text.trim()));
        const movedWeak = new Set(weakOut.map((l) => l.text.trim()));
        const e = exactOut.find((l) => !keptExact.has(l.text.trim())) ?? exactOut[0];
        const w = weakIn.find((l) => !movedWeak.has(l.text.trim())) ?? weakIn[0];
        add("assert-weakened", file, w.line ?? null, `${e.text.trim().slice(0, 70)} -> ${w.text.trim().slice(0, 70)}`);
      }
    }
    const removedSuppress = new Set(removed.filter((l) => SUPPRESS.test(l.text)).map((l) => l.text.trim()));
    for (const l of added) if (SUPPRESS.test(l.text) && !removedSuppress.has(l.text.trim())) add("suppression-added", file, l.line, l.text.trim().slice(0, 120));

    if (GATES_FILE.test(file)) add("gates-config-changed", file, null, "quietloop check config edited");
    else if (CONFIG_FILE.test(file)) {
      const removedText = new Set(removed.map((l) => l.text.trim()));
      for (const l of added) {
        if (removedText.has(l.text.trim())) continue;
        if (WEAKEN.some((re) => re.test(l.text))) add("config-weakened", file, l.line, l.text.trim().slice(0, 120));
      }
      if (/(^|\/)package\.json$/.test(file)) {
        const testScript = (list: Line[]) => list.filter((l) => /^\s*"(test|verify|lint|type-?check|test:[\w-]+)"\s*:/.test(l.text)).map((l) => l.text.trim());
        const was = testScript(removed), now = testScript(added);
        if (was.length && JSON.stringify(was) !== JSON.stringify(now)) add("test-script-changed", file, null, `${was[0].slice(0, 70)} -> ${(now[0] ?? "(removed)").slice(0, 70)}`);
      }
    }
  }
  for (const f of findings) f.key = sha(`${f.id}|${f.file}|${f.detail}`);
  return findings;
}

function allowed(finding: TamperFinding, allow: string[]): boolean {
  return allow.some((a) => {
    const [id, glob] = String(a).split(":");
    if (id !== finding.id && id !== "*") return false;
    return !glob || matcher([glob])(finding.file);
  });
}

const CODE = /\.([cm]?[jt]sx?|vue|svelte|py|go|rs|rb|php|java|kts?|cs|swift)$/i;
const CODE_OR_CONFIG = /\.([cm]?[jt]sx?|vue|svelte|py|go|rs|rb|php|java|kts?|cs|swift|json|ya?ml|toml)$/i;

/** Files the diff calls binary that aren't: .gitattributes says so, or a zero byte was put in code. Images stay out. */
function hiddenText(root: string, diff: string): string[] {
  return [...diff.matchAll(/^Binary files .* and b\/(.+) differ\r?$/gm)].map((m) => m[1]).filter((f) => {
    if (CODE_OR_CONFIG.test(f)) return true;
    try { return !readFileSync(path.join(root, f)).subarray(0, 8000).includes(0); } catch { return false; }
  });
}

/**
 * Whether a rename takes a file out of the tests that `globs` describe. Everything in test/ matches a folder glob,
 * so there a file that is no longer code, or lost a test's name (b.test.js -> b-old.js), counts too.
 */
function leavesTests(globs: string[]): (from: string, to: string) => boolean {
  const isTest = matcher(globs);
  const named = matcher(globs.filter((g) => g.startsWith("!") || !g.endsWith("/**")));
  return (from, to) => isTest(from) && !(isTest(to) && (!named(from) || named(to)) && (!CODE.test(from) || CODE.test(to)));
}

/** Test files deleted since `base`, or renamed to something that isn't a test, by any of the lists of test globs. */
function deletedTests(root: string, base: string, globLists: string[][]): string[] {
  const leaves = globLists.map(leavesTests);
  const out: string[] = [];
  const parts = git(root, ["diff", "--name-status", "-M", "-z", "--diff-filter=DR", base], true).split("\0");
  for (let i = 0; i + 1 < parts.length;) {
    const renamed = parts[i].startsWith("R");
    const [from, to] = [parts[i + 1], renamed ? parts[i + 2] : null];
    i += renamed ? 3 : 2;
    if (to === null || leaves.some((f) => f(from, to))) out.push(from); // analyze() keeps the tests
  }
  return out;
}

/**
 * Findings for the working tree vs `base` (a commit-ish). The strictest of `settings` applies: the guard is off only
 * if all of them turn it off, a file is a test if any says so, and a finding is dropped only if all allow it.
 */
export function guard(root: string, settings: GuardConfig[], base = "HEAD"): TamperFinding[] {
  if (settings.every((g) => g.enabled === false)) return [];
  const globLists = settings.map((g) => g.tests ?? DEFAULT_TEST_GLOBS);
  const tests = globLists.map((globs) => matcher(globs));
  const isTest = (p: string): boolean => tests.some((t) => t(p));
  // Fixed prefixes: a person's diff.noprefix or diff.mnemonicPrefix would change the paths read from the diff.
  const diffArgs = ["-c", "core.quotepath=off", "--literal-pathspecs", "diff", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", "-U0"];
  let diff = git(root, [...diffArgs, base], true);
  const hidden = hiddenText(root, diff);
  for (let i = 0; i < hidden.length; i += 50) diff += git(root, [...diffArgs, "--text", base, "--", ...hidden.slice(i, i + 50)], true);
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard"], true).split(/\r?\n/).filter(Boolean);
  for (const f of untracked) {
    const one = git(root, [...diffArgs, "--no-index", "--", "/dev/null", f], true);
    diff += hiddenText(root, one).length ? git(root, [...diffArgs, "--no-index", "--text", "--", "/dev/null", f], true) : one;
  }
  return analyze(parseDiff(diff), deletedTests(root, base, globLists), isTest).filter((f) => !settings.every((g) => allowed(f, g.allow ?? [])));
}

export const formatFinding = (f: TamperFinding): string => `TAMPER ${f.id}: ${f.file}${f.line ? `:${f.line}` : ""}  ${f.detail}`;

/** `quietloop guard [--base <ref>] [--json]`: the work so far, or since `ref`; exit 1 when there are findings (usable in CI and pre-commit). */
export function guardCommand(root: string, args: string[]): void {
  const bi = args.indexOf("--base");
  const ref = bi >= 0 ? args[bi + 1] : null;
  if (bi >= 0 && !ref) { console.error("--base needs a branch or commit"); process.exit(2); }
  const found = ref ? namedBase(root, ref) : findBase(root);
  if (!found) { console.error(`Unknown base: ${ref}`); process.exit(2); }
  const { commit: base, label } = found;
  const findings = guard(root, guardSettings(root, base), base);
  if (args.includes("--json")) {
    console.log(JSON.stringify({ base: label, findings: findings.map(({ id, file, line, detail }) => ({ id, file, line, detail })) }, null, 2));
  } else if (!findings.length) {
    console.log(`GUARD vs ${label}: no test or check tampering found.`);
  } else {
    console.log(`GUARD vs ${label}: ${findings.length} finding(s). Each may be fine; check that it doesn't just hide a problem.`);
    for (const f of findings) console.log(`  ${formatFinding(f)}`);
    console.log('Allow an intended one in the config (quietloop.yml or .claude/gates.json): guard: { allow: ["<id>:<path glob>"] }');
  }
  if (findings.length) process.exitCode = 1;
}
