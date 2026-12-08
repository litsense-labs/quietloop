// Tool adapters. An adapter turns a job's options into an argv (no shell), and after the run reads the tool's
// own report, so results come from the tool, not from guessing at its log. Adding a tool means adding an entry
// to ADAPTERS; the workflow engine does not change.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { readJUnit } from "./junit.js";
import type { Adapter, AdapterContext, Failure, Parsed } from "./types.js";
import { resolveProgram, npmCli } from "../exec.js";

const Arg = z.string().max(4000).refine((s) => !s.includes("\0"), "must not contain NUL");
const Args = z.array(Arg).max(100);
const RepoPath = z.string().min(1).max(500).refine((f) => !path.isAbsolute(f) && !/^[A-Za-z]:/.test(f) && !f.split(/[\\/]/).includes(".."), "must be a path inside the repo");
const Script = z.string().regex(/^[A-Za-z0-9][\w:.@/-]{0,99}$/, "an npm script name");
const JS_FILES = ["**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts,vue,svelte}"];

/** A package installed for the project: walks up from the job's folder to the repo root, like Node does. */
export function findPackage(cwd: string, root: string, name: string): { dir: string; version: string; bin: Record<string, string> } | null {
  let dir = cwd;
  for (;;) {
    const pkgDir = path.join(dir, "node_modules", ...name.split("/"));
    const file = path.join(pkgDir, "package.json");
    if (existsSync(file)) {
      try {
        const pkg = JSON.parse(readFileSync(file, "utf8"));
        const bin = typeof pkg.bin === "string" ? { [name.split("/").pop()!]: pkg.bin } : (pkg.bin ?? {});
        return { dir: pkgDir, version: String(pkg.version ?? "?"), bin };
      } catch { return null; }
    }
    const up = path.dirname(dir);
    if (dir === root || up === dir || path.relative(root, up).startsWith("..")) return null;
    dir = up;
  }
}

/** [node, <package's bin JS file>]: runs an installed tool without a shell and without npx downloads. */
function toolArgv(ctx: { cwd: string; root: string }, pkg: string, bin: string): string[] {
  const found = findPackage(ctx.cwd, ctx.root, pkg);
  if (!found || !found.bin[bin]) throw new Error(`${pkg} is not installed (run your package manager's install)`);
  return [process.execPath, path.join(found.dir, found.bin[bin])];
}

const missingTool = (cwd: string, root: string, pkg: string, bin: string): string[] => {
  const found = findPackage(cwd, root, pkg);
  if (!found) return [`${pkg} is not installed in node_modules (run your package manager's install)`];
  return found.bin[bin] ? [] : [`${pkg} has no "${bin}" program`];
};

function readScripts(cwd: string): Record<string, string> | null {
  try { return JSON.parse(readFileSync(path.join(cwd, "package.json"), "utf8")).scripts ?? {}; } catch { return null; }
}

/** Changed files as arguments for a tool running in `cwd`: "./"-prefixed, so a file named "-x" can't pass as an option. */
const fileArgs = (ctx: AdapterContext): string[] => (ctx.files ?? []).map((f) => {
  const rel = path.relative(ctx.cwd, path.join(ctx.root, f)).replace(/\\/g, "/");
  return rel.startsWith("../") ? path.join(ctx.root, f) : `./${rel}`;
});

/** A report file the run must have written: missing or older than the run counts as not written. */
function freshFile(file: string, startedAt: number): string | null {
  try {
    const st = statSync(file);
    return st.mtimeMs >= startedAt - 2000 ? readFileSync(file, "utf8") : null;
  } catch { return null; }
}

function prepareReport(ctx: AdapterContext, name: string): string {
  mkdirSync(ctx.reportDir, { recursive: true });
  const file = path.join(ctx.reportDir, name);
  rmSync(file, { force: true }); // never read a report left over from an earlier run
  return file;
}

/** Shared result logic for test runners: the exit code decides, and the report must agree with it. */
function testResult(read: () => { tests: Parsed["tests"]; failures: Failure[] } | null, code: number | null, opts: { changed: boolean; allowEmpty?: boolean; tool: string }): Parsed {
  let r: ReturnType<typeof read>;
  try { r = read(); } catch (e) { return { failures: [], problems: code === 0 ? [`${opts.tool} exited 0 but its report can't be read: ${(e as Error).message}`] : [] }; }
  if (!r) return { failures: [], problems: code === 0 ? [`${opts.tool} exited 0 but wrote no report for this run`] : [] };
  const problems: string[] = [];
  if (code === 0 && r.tests && r.tests.failed > 0) problems.push(`exit code 0, but the report lists ${r.tests.failed} failed test(s)`);
  if (code === 0 && r.tests && r.tests.total === 0 && !opts.changed && !opts.allowEmpty) problems.push("no tests ran");
  return { tests: r.tests, failures: r.failures, problems };
}

const npmRun = (script: string, args: string[] = []): string[] => {
  const cli = npmCli("npm");
  if (!cli) throw new Error("can't find npm next to this Node");
  return [process.execPath, cli, "run", script, ...(args.length ? ["--", ...args] : [])];
};
const scriptProblems = (cwd: string, script: string): string[] => {
  const scripts = readScripts(cwd);
  if (!scripts) return [`no package.json in ${cwd}`];
  return scripts[script] ? [] : [`package.json has no "${script}" script`];
};

type NpmOpts = { script: string; args?: string[] };
const npmScript: Adapter<NpmOpts> = {
  name: "npm-script",
  summary: "npm run <script> (no shell, npm's own entry point)",
  options: z.object({ script: Script, args: Args.optional() }).strict(),
  changed: false,
  check: (_root, cwd, o) => scriptProblems(cwd, o.script),
  version: () => null,
  describe: (o) => `npm run ${o.script}${o.args?.length ? ` -- ${JSON.stringify(o.args)}` : ""}`,
  plan: (_ctx, o) => ({ argv: npmRun(o.script, o.args) }),
  parse: () => ({ failures: [], problems: [] }),
};

type BuildOpts = { script: string; args?: string[]; outputs?: string[] };
const build: Adapter<BuildOpts> = {
  name: "build",
  summary: "npm run build, then check the declared outputs were written by this run",
  options: z.object({ script: Script.default("build"), args: Args.optional(), outputs: z.array(RepoPath).max(50).optional() }).strict() as unknown as z.ZodType<BuildOpts>,
  changed: false,
  check: (_root, cwd, o) => scriptProblems(cwd, o.script ?? "build"),
  version: () => null,
  describe: (o) => `build: npm run ${o.script ?? "build"}${o.args?.length ? ` -- ${JSON.stringify(o.args)}` : ""} outputs=${JSON.stringify(o.outputs ?? [])}`,
  plan: (ctx, o) => {
    // Each output's modification time just before the run: the build must change it (no clock guessing).
    mkdirSync(ctx.reportDir, { recursive: true });
    const before = Object.fromEntries((o.outputs ?? []).map((f) => [f, mtime(path.join(ctx.cwd, f))]));
    writeFileSync(path.join(ctx.reportDir, "build-before.json"), JSON.stringify(before));
    return { argv: npmRun(o.script ?? "build", o.args) };
  },
  parse: (ctx, o, run) => {
    if (run.code !== 0) return { failures: [], problems: [] };
    let before: Record<string, number | null> = {};
    try { before = JSON.parse(readFileSync(path.join(ctx.reportDir, "build-before.json"), "utf8")); } catch { /* no record: compare with the start time only */ }
    const problems = (o.outputs ?? []).filter((f) => {
      const now = mtime(path.join(ctx.cwd, f));
      if (now === null) return true;
      const prev = before[f];
      return prev != null ? now === prev : now < run.startedAt - 2000;
    }).map((f) => `build output ${f} was not written by this run`);
    return { failures: [], problems };
  },
};

type TscOpts = { project?: string; args?: string[] };
const TSC_LINE = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/;
const tsc: Adapter<TscOpts> = {
  name: "tsc",
  summary: "TypeScript type check: tsc --noEmit, errors read per file",
  options: z.object({ project: RepoPath.optional(), args: Args.optional() }).strict(),
  changed: false,
  check: (root, cwd, o) => [
    ...missingTool(cwd, root, "typescript", "tsc"),
    ...(o.project && !existsSync(path.join(cwd, o.project)) ? [`${o.project} not found`] : []),
  ],
  version: (root, cwd) => findPackage(cwd, root, "typescript")?.version ?? null,
  describe: (o) => `tsc --noEmit${o.project ? ` -p ${o.project}` : ""}${o.args?.length ? ` ${JSON.stringify(o.args)}` : ""}`,
  plan: (ctx, o) => ({ argv: [...toolArgv(ctx, "typescript", "tsc"), "--noEmit", "--pretty", "false", ...(o.project ? ["-p", o.project] : []), ...(o.args ?? [])] }),
  parse: (ctx, _o, run) => {
    const failures: Failure[] = [];
    for (const line of run.log.split(/\r?\n/)) {
      const m = TSC_LINE.exec(line.trim());
      if (m) failures.push({ file: path.relative(ctx.root, path.resolve(ctx.cwd, m[1])).replace(/\\/g, "/"), line: Number(m[2]), title: m[4], message: m[5] });
    }
    return { failures, problems: run.code === 0 && failures.length ? [`exit code 0, but tsc printed ${failures.length} error(s)`] : [] };
  },
};

type VitestOpts = { config?: string; project?: string; args?: string[] };
const vitest: Adapter<VitestOpts> = {
  name: "vitest",
  summary: "Vitest, results read from its JUnit report; --changed runs `vitest related`",
  options: z.object({ config: RepoPath.optional(), project: z.string().min(1).max(100).optional(), args: Args.optional() }).strict(),
  changed: true,
  defaultMatch: JS_FILES,
  check: (root, cwd, o) => [
    ...missingTool(cwd, root, "vitest", "vitest"),
    ...(o.config && !existsSync(path.join(cwd, o.config)) ? [`${o.config} not found`] : []),
  ],
  version: (root, cwd) => findPackage(cwd, root, "vitest")?.version ?? null,
  plan: (ctx, o) => {
    const report = prepareReport(ctx, "junit.xml");
    const common = [...(o.config ? ["--config", o.config] : []), ...(o.project ? ["--project", o.project] : []), "--reporter=default", "--reporter=junit", `--outputFile.junit=${report}`, ...(o.args ?? [])];
    const changed = ctx.files !== undefined;
    return { argv: [...toolArgv(ctx, "vitest", "vitest"), ...(changed ? ["related", "--run", "--passWithNoTests", ...common, ...fileArgs(ctx)] : ["run", ...common])] };
  },
  describe: (o, changed) => `vitest ${changed ? "related" : "run"}${o.config ? ` --config ${o.config}` : ""}${o.project ? ` --project ${o.project}` : ""}${o.args?.length ? ` ${JSON.stringify(o.args)}` : ""}`,
  parse: (ctx, _o, run) => testResult(() => {
    const xml = freshFile(path.join(ctx.reportDir, "junit.xml"), run.startedAt);
    return xml === null ? null : readJUnit(xml, ctx.root);
  }, run.code, { changed: ctx.files !== undefined, tool: "vitest" }),
};

type JestOpts = { config?: string; args?: string[] };
interface JestJson {
  numTotalTests?: number; numPassedTests?: number; numFailedTests?: number; numPendingTests?: number; numTodoTests?: number;
  testResults?: Array<{ name?: string; status?: string; message?: string; assertionResults?: Array<{ status?: string; fullName?: string; title?: string; failureMessages?: string[]; location?: { line?: number } }> }>;
}
const jest: Adapter<JestOpts> = {
  name: "jest",
  summary: "Jest, results read from its --json report; --changed runs --findRelatedTests",
  options: z.object({ config: RepoPath.optional(), args: Args.optional() }).strict(),
  changed: true,
  defaultMatch: JS_FILES,
  check: (root, cwd, o) => [
    ...missingTool(cwd, root, "jest", "jest"),
    ...(o.config && !existsSync(path.join(cwd, o.config)) ? [`${o.config} not found`] : []),
  ],
  version: (root, cwd) => findPackage(cwd, root, "jest")?.version ?? null,
  plan: (ctx, o) => {
    const report = prepareReport(ctx, "jest.json");
    const changed = ctx.files !== undefined;
    return {
      argv: [...toolArgv(ctx, "jest", "jest"), "--ci", "--json", `--outputFile=${report}`, ...(o.config ? ["--config", o.config] : []), ...(o.args ?? []),
        ...(changed ? ["--passWithNoTests", "--findRelatedTests", ...fileArgs(ctx)] : [])],
    };
  },
  describe: (o, changed) => `jest${changed ? " --findRelatedTests" : ""}${o.config ? ` --config ${o.config}` : ""}${o.args?.length ? ` ${JSON.stringify(o.args)}` : ""}`,
  parse: (ctx, _o, run) => testResult(() => {
    const text = freshFile(path.join(ctx.reportDir, "jest.json"), run.startedAt);
    if (text === null) return null;
    const j = JSON.parse(text) as JestJson;
    const failures: Failure[] = [];
    for (const suite of j.testResults ?? []) {
      const file = suite.name ? path.relative(ctx.root, suite.name).replace(/\\/g, "/") : undefined;
      const failed = (suite.assertionResults ?? []).filter((a) => a.status === "failed");
      for (const a of failed) failures.push({ file, line: a.location?.line, title: a.fullName || a.title || "(unnamed test)", message: firstLine(a.failureMessages?.[0] ?? "") });
      if (suite.status === "failed" && !failed.length) failures.push({ file, title: "test suite failed to run", message: firstLine(suite.message ?? "") });
    }
    const suiteErrors = (j.testResults ?? []).filter((s) => s.status === "failed" && !(s.assertionResults ?? []).some((a) => a.status === "failed")).length;
    const total = j.numTotalTests ?? 0;
    const failedN = (j.numFailedTests ?? 0) + suiteErrors;
    return { tests: { total: total + suiteErrors, passed: j.numPassedTests ?? 0, failed: failedN, skipped: (j.numPendingTests ?? 0) + (j.numTodoTests ?? 0) }, failures };
  }, run.code, { changed: ctx.files !== undefined, tool: "jest" }),
};

type PlaywrightOpts = { config?: string; project?: string; grep?: string; args?: string[] };
const playwright: Adapter<PlaywrightOpts> = {
  name: "playwright",
  summary: "Playwright Test, results read from its JUnit report",
  options: z.object({ config: RepoPath.optional(), project: z.string().min(1).max(100).optional(), grep: z.string().min(1).max(500).optional(), args: Args.optional() }).strict(),
  changed: false,
  check: (root, cwd, o) => [
    ...missingTool(cwd, root, "@playwright/test", "playwright"),
    ...(o.config && !existsSync(path.join(cwd, o.config)) ? [`${o.config} not found`] : []),
  ],
  version: (root, cwd) => findPackage(cwd, root, "@playwright/test")?.version ?? null,
  plan: (ctx, o) => {
    const report = prepareReport(ctx, "junit.xml");
    return {
      argv: [...toolArgv(ctx, "@playwright/test", "playwright"), "test", "--reporter=line,junit",
        ...(o.config ? ["--config", o.config] : []), ...(o.project ? ["--project", o.project] : []), ...(o.grep ? ["--grep", o.grep] : []), ...(o.args ?? [])],
      env: { PLAYWRIGHT_JUNIT_OUTPUT_NAME: report },
    };
  },
  describe: (o) => `playwright test${o.config ? ` --config ${o.config}` : ""}${o.project ? ` --project ${o.project}` : ""}${o.grep ? ` --grep ${JSON.stringify(o.grep)}` : ""}${o.args?.length ? ` ${JSON.stringify(o.args)}` : ""}`,
  parse: (ctx, _o, run) => testResult(() => {
    const xml = freshFile(path.join(ctx.reportDir, "junit.xml"), run.startedAt);
    return xml === null ? null : readJUnit(xml, ctx.root);
  }, run.code, { changed: false, tool: "playwright" }),
};

type JUnitOpts = { run: string[]; report: string; allowEmpty?: boolean };
const junit: Adapter<JUnitOpts> = {
  name: "junit",
  summary: "Any test command that writes a JUnit XML report (pytest --junitxml, go-junit-report, Maven...)",
  options: z.object({ run: z.array(Arg).min(1).max(200), report: RepoPath, allowEmpty: z.boolean().optional() }).strict(),
  changed: false,
  check: (root, cwd, o) => {
    try { resolveProgram(o.run, root, cwd); return []; } catch (e) { return [(e as Error).message]; }
  },
  version: () => null,
  plan: (ctx, o) => {
    rmSync(path.join(ctx.cwd, o.report), { force: true }); // never read a report left over from an earlier run
    return { argv: resolveProgram(o.run, ctx.root, ctx.cwd) };
  },
  describe: (o) => `junit: ${JSON.stringify(o.run)} report=${o.report}`,
  parse: (ctx, o, run) => testResult(() => {
    const xml = freshFile(path.join(ctx.cwd, o.report), run.startedAt);
    return xml === null ? null : readJUnit(xml, ctx.root);
  }, run.code, { changed: false, allowEmpty: o.allowEmpty, tool: o.run[0] }),
};

const mtime = (file: string): number | null => { try { return statSync(file).mtimeMs; } catch { return null; } };

const firstLine = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").trim().split(/\r?\n/).find((l) => l.trim())?.trim().slice(0, 300) ?? "";

export const ADAPTERS: Record<string, Adapter<never>> = Object.fromEntries(
  [npmScript, build, tsc, vitest, jest, playwright, junit].map((a) => [a.name, a as unknown as Adapter<never>]),
);

export function getAdapter(name: string): Adapter<Record<string, unknown>> | null {
  return Object.hasOwn(ADAPTERS, name) ? (ADAPTERS[name] as unknown as Adapter<Record<string, unknown>>) : null;
}

/** Option errors for an adapter job, as readable lines. */
export function adapterProblems(name: string, options: unknown): string[] {
  const a = getAdapter(name);
  if (!a) return [`unknown adapter "${name}"`];
  const r = a.options.safeParse(options);
  return r.success ? [] : r.error.issues.map((i) => `${i.path.length ? `${i.path.join(".")}: ` : ""}${i.message}`);
}

/** Options after defaults, for an adapter job that passed validation. */
export function adapterOptions(name: string, options: unknown): Record<string, unknown> {
  return getAdapter(name)!.options.parse(options);
}
