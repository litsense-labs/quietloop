// `quietloop init`: write the check config from the repo's own scripts, and gitignore the state folder.
//   quietloop init            .claude/gates.json (the original format)
//   quietloop init --yaml     quietloop.yml (version 1: jobs with adapters, workflows, retries, timeouts)
//   quietloop init --agents   also add the check rules to AGENTS.md / CLAUDE.md
import { writeAgentRules } from "./agents.js";
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync, appendFileSync } from "node:fs";
import path from "node:path";
import { stringify } from "yaml";
import { configFile } from "./config.js";

interface LegacyGate { cmd: string; inputs: string[]; changed?: string; changedMatch?: string[] }
export interface DetectedConfig { gates: Record<string, LegacyGate>; profiles: { quick: Array<string | string[]>; full: Array<string | string[]> }; reviewTriggers: string[] }
interface Pkg { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> }

const DEFAULT_TRIGGERS = [
  "src/app/api/**",
  "**/actions/**",
  "**/actions.ts",
  "**/models/**",
  "**/migrations/**",
  "**/*auth*",
  "**/permissions*",
  "**/proxy.ts",
  "**/middleware.ts",
];
/** type-check and lint never read docs; tests and build may (some test suites check docs), so they watch everything but .claude. */
export const CODE_INPUTS = ["**", "!**/*.md", "!docs/**", "!.claude/**"];
export const BUILD_INPUTS = ["**", "!.claude/**"];
export const JS_FILES = ["**/*.{ts,tsx,js,jsx,mjs,cjs}"];

/** Build a gates config from package.json scripts (Node) or pyproject.toml (Python). */
export function detectConfig(root: string): DetectedConfig | null {
  const gates: Record<string, LegacyGate> = {};
  const fast: string[] = [];
  const slow: string[] = [];
  const pkgFile = path.join(root, "package.json");
  if (existsSync(pkgFile)) {
    const pkg = JSON.parse(readFileSync(pkgFile, "utf8")) as Pkg;
    const scripts = pkg.scripts ?? {};
    const deps: Record<string, string> = { ...pkg.dependencies, ...pkg.devDependencies };
    const pick = (name: string, candidates: string[], list: string[], extra: (s: string) => Partial<LegacyGate>) => {
      const s = candidates.find((c) => scripts[c]);
      if (!s) return;
      gates[name] = { cmd: `npm run ${s}`, inputs: name === "type-check" || name === "lint" ? CODE_INPUTS : BUILD_INPUTS, ...extra(s) };
      list.push(name);
    };
    const usesEslint = (s: string) => deps.eslint && /^\s*eslint\b/.test(scripts[s]);
    const usesVitest = (s: string) => deps.vitest && /^\s*vitest\b/.test(scripts[s]);
    pick("type-check", ["type-check", "typecheck", "tsc"], fast, () => ({}));
    pick("lint", ["lint"], fast, (s) => (usesEslint(s) ? { changed: "npx eslint {files}", changedMatch: JS_FILES } : {}));
    pick("test", ["test", "test:unit"], fast, (s) => (usesVitest(s) ? { changed: "npx vitest related --run --passWithNoTests {files}", changedMatch: JS_FILES } : {}));
    // A second test runner in the same parallel step overloads laptops (timeouts), so it gets its own step.
    pick("component", ["test:component"], slow, () => ({}));
    pick("integration", ["test:integration"], slow, () => ({}));
    pick("build", ["build"], slow, () => ({}));
  } else if (existsSync(path.join(root, "pyproject.toml"))) {
    const run = existsSync(path.join(root, "uv.lock")) ? "uv run " : "";
    gates["lint"] = { cmd: `${run}ruff check .`, inputs: CODE_INPUTS, changed: `${run}ruff check {files}`, changedMatch: ["**/*.py"] };
    gates["format"] = { cmd: `${run}ruff format --check .`, inputs: CODE_INPUTS, changed: `${run}ruff format --check {files}`, changedMatch: ["**/*.py"] };
    gates["test"] = { cmd: `${run}pytest -q`, inputs: BUILD_INPUTS };
    fast.push("lint", "format", "test");
  }
  if (fast.length + slow.length === 0) return null;
  return {
    gates,
    profiles: { quick: fast.length ? [fast] : [...slow], full: fast.length ? [fast, ...slow] : [...slow] },
    reviewTriggers: DEFAULT_TRIGGERS,
  };
}

export function init(root: string, args: string[] = []): void {
  if (args.includes("--yaml")) return initYaml(root, args);
  if (args.includes("--agents")) {
    const done = writeAgentRules(root);
    console.log(done.length ? `Agent rules: ${done.join(", ")}.` : "Agent rules already up to date in AGENTS.md.");
    if (existsSync(path.join(root, ".claude", "gates.json"))) return;
  }
  const file = path.join(root, ".claude", "gates.json");
  if (existsSync(file) && !args.includes("--force")) {
    console.log(".claude/gates.json already exists (use --force to overwrite).");
  } else {
    const config = detectConfig(root);
    if (!config) {
      console.error("No package.json scripts or pyproject.toml found. Write .claude/gates.json by hand:");
      console.error('{ "gates": { "test": "npm test" }, "profiles": { "quick": ["test"], "full": ["test"] }, "reviewTriggers": [] }');
      process.exit(2);
    }
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(config, null, 2) + "\n");
    const show = (p: Array<string | string[]>) => p.map((x) => (Array.isArray(x) ? `[${x.join(" | ")}]` : x)).join(" → ");
    console.log(`Wrote .claude/gates.json: quick = ${show(config.profiles.quick)}; full = ${show(config.profiles.full)}`);
    console.log("Gates in [ ] run in parallel. Check the inputs and reviewTriggers globs fit this repo.");
  }
  ignoreState(root);
}

function ignoreState(root: string): void {
  const gi = path.join(root, ".gitignore");
  const current = existsSync(gi) ? readFileSync(gi, "utf8") : "";
  if (!/^\/?\.claude\/state\/?\s*$/m.test(current)) {
    appendFileSync(gi, `${current && !current.endsWith("\n") ? "\n" : ""}\n# quietloop state\n.claude/state/\n`);
    console.log("Added .claude/state/ to .gitignore.");
  }
}

type YmlJob = Record<string, unknown>;

/**
 * quietloop.yml from package.json: tsc and vitest/jest get their adapters (results read from the tools' own
 * reports, so "0 tests ran" is a failure, not a pass); other scripts run through the npm-script adapter.
 */
interface StackJobs { jobs: Record<string, YmlJob>; fast: string[]; slow: string[] }

function detectNode(root: string): StackJobs | null {
  const pkgFile = path.join(root, "package.json");
  if (!existsSync(pkgFile)) return null;
  const pkg = JSON.parse(readFileSync(pkgFile, "utf8")) as Pkg;
  const scripts = pkg.scripts ?? {};
  const deps: Record<string, string> = { ...pkg.dependencies, ...pkg.devDependencies };
  const find = (c: string[]) => c.find((s) => scripts[s]);
  const plain = (s: string, tool: string) => new RegExp(`^\\s*${tool}(\\s+run)?\\s*$`).test(scripts[s]);
  const jobs: Record<string, YmlJob> = {};
  const fast: string[] = [];
  const slow: string[] = [];
  const tc = find(["type-check", "typecheck", "tsc"]);
  if (tc) { jobs["type-check"] = /^\s*tsc(\s+--noEmit)?\s*$/.test(scripts[tc]) && deps.typescript ? { adapter: "tsc", inputs: CODE_INPUTS } : { adapter: "npm-script", with: { script: tc }, inputs: CODE_INPUTS }; fast.push("type-check"); }
  const lint = find(["lint"]);
  if (lint) {
    // ESLint gets a changed-files command, so it is a plain `run` job (adapter jobs build their own).
    jobs.lint = deps.eslint && /^\s*eslint\b/.test(scripts[lint])
      ? { run: ["npm", "run", lint], inputs: CODE_INPUTS, changed: { run: ["npx", "eslint", "{files}"], match: JS_FILES } }
      : { adapter: "npm-script", with: { script: lint }, inputs: CODE_INPUTS };
    fast.push("lint");
  }
  const test = find(["test", "test:unit"]);
  if (test) {
    if (deps.vitest && plain(test, "vitest")) jobs.test = { adapter: "vitest", inputs: BUILD_INPUTS, changed: true };
    else if (deps.jest && plain(test, "jest")) jobs.test = { adapter: "jest", inputs: BUILD_INPUTS, changed: true };
    else jobs.test = { adapter: "npm-script", with: { script: test }, inputs: BUILD_INPUTS };
    fast.push("test");
  }
  for (const [name, s] of [["component", "test:component"], ["integration", "test:integration"]] as const) {
    if (scripts[s]) { jobs[name] = { adapter: "npm-script", with: { script: s }, inputs: BUILD_INPUTS }; slow.push(name); }
  }
  if (scripts.build) { jobs.build = { adapter: "npm-script", with: { script: "build" }, inputs: BUILD_INPUTS, timeout: "30m" }; slow.push("build"); }
  if (!fast.length && !slow.length) return null;
  return { jobs, fast, slow };
}

/** pytest (JUnit report, so test counts and "0 tests ran" are real), ruff and mypy when the project uses them. */
function detectPython(root: string): StackJobs | null {
  const pyproject = path.join(root, "pyproject.toml");
  const requirements = path.join(root, "requirements.txt");
  if (!existsSync(pyproject) && !existsSync(requirements)) return null;
  const text = [pyproject, requirements].filter(existsSync).map((f) => readFileSync(f, "utf8")).join("\n");
  const uses = (tool: string) => new RegExp(`\\b${tool}\\b`, "i").test(text);
  const prefix = existsSync(path.join(root, "uv.lock")) ? ["uv", "run"] : existsSync(path.join(root, "poetry.lock")) ? ["poetry", "run"] : [];
  const jobs: Record<string, YmlJob> = {};
  const fast: string[] = [];
  if (uses("ruff")) {
    jobs.lint = { run: [...prefix, "ruff", "check", "."], inputs: CODE_INPUTS, changed: { run: [...prefix, "ruff", "check", "{files}"], match: ["**/*.py"] } };
    jobs.format = { run: [...prefix, "ruff", "format", "--check", "."], inputs: CODE_INPUTS, changed: { run: [...prefix, "ruff", "format", "--check", "{files}"], match: ["**/*.py"] } };
    fast.push("lint", "format");
  }
  if (uses("mypy")) { jobs.typecheck = { run: [...prefix, "mypy", "."], inputs: CODE_INPUTS }; fast.push("typecheck"); }
  if (uses("pytest") || existsSync(path.join(root, "tests"))) {
    jobs.test = { adapter: "junit", with: { run: [...prefix, "pytest", "-q", "--junitxml=.claude/state/pytest.xml"], report: ".claude/state/pytest.xml" }, inputs: BUILD_INPUTS };
    fast.push("test");
  }
  return fast.length ? { jobs, fast, slow: [] } : null;
}

/** A .NET solution or project in the root or up to two folders down: build, and test through `dotnet test`. */
function detectDotnet(root: string): StackJobs | null {
  const has = (dir: string) => existsSync(dir) && readdirSync(dir, { withFileTypes: true }).some((e) => e.isFile() && /\.(sln|slnx|csproj|fsproj|vbproj)$/i.test(e.name));
  const dirs = [root];
  for (const e of existsSync(root) ? readdirSync(root, { withFileTypes: true }) : []) {
    if (!e.isDirectory() || /^(node_modules|bin|obj|\.git|\.claude)$/i.test(e.name)) continue;
    dirs.push(path.join(root, e.name));
    for (const f of readdirSync(path.join(root, e.name), { withFileTypes: true })) if (f.isDirectory() && !/^(bin|obj|node_modules)$/i.test(f.name)) dirs.push(path.join(root, e.name, f.name));
  }
  if (!dirs.some(has)) return null;
  const jobs: Record<string, YmlJob> = {
    test: { run: ["dotnet", "test", "--nologo"], inputs: BUILD_INPUTS, timeout: "30m" },
    build: { run: ["dotnet", "build", "--nologo", "-c", "Release", "-v", "q"], inputs: BUILD_INPUTS, timeout: "30m" },
  };
  return { jobs, fast: ["test"], slow: ["build"] };
}

export function detectYaml(root: string): { text: string; quick: string[]; full: string[][] } | null {
  const found: Array<[string, StackJobs]> = [];
  for (const [stack, detect] of [["node", detectNode], ["py", detectPython], ["dotnet", detectDotnet]] as const) {
    const d = detect(root);
    if (d) found.push([stack, d]);
  }
  if (!found.length) return null;
  // One stack keeps plain names (lint, test); several get a prefix so names never collide.
  const name = (stack: string, n: string) => (found.length > 1 ? `${stack}-${n}` : n);
  const jobs: Record<string, YmlJob> = {};
  const fastAll: string[] = [];
  const slowAll: string[] = [];
  for (const [stack, d] of found) {
    for (const [n, j] of Object.entries(d.jobs)) jobs[name(stack, n)] = j;
    fastAll.push(...d.fast.map((n) => name(stack, n)));
    slowAll.push(...d.slow.map((n) => name(stack, n)));
  }
  const fast = fastAll;
  const slow = slowAll;
  const quick = fast.length ? fast : slow;
  const full = [...(fast.length ? [fast] : []), ...slow.map((s) => [s])];
  const doc = {
    version: 1,
    project: { name: path.basename(root) },
    defaults: { timeout: "20m" },
    jobs,
    workflows: { quick: { description: "While working: fast checks", jobs: [quick] }, full: { description: "Before a commit: everything", jobs: full } },
    reviewTriggers: DEFAULT_TRIGGERS,
  };
  const text = "# quietloop check config. Docs: https://github.com/litsense-labs/quietloop/blob/main/docs/config.md\n"
    + "# A step's jobs (one list) run in parallel; steps run in order. Check that inputs and reviewTriggers fit this repo.\n"
    + stringify(doc, { lineWidth: 0 });
  return { text, quick, full };
}

function initYaml(root: string, args: string[]): void {
  const existing = configFile(root);
  const file = path.join(root, "quietloop.yml");
  if (existing && !args.includes("--force")) {
    console.log(`${existing} already exists (use --force to write quietloop.yml anyway; quietloop.yml is used before .claude/gates.json).`);
  } else {
    const d = detectYaml(root);
    if (!d) {
      console.error("No package.json scripts, pyproject.toml / requirements.txt or .NET solution found. Write quietloop.yml by hand; see docs/config.md.");
      process.exit(2);
    }
    writeFileSync(file, d.text);
    console.log(`Wrote quietloop.yml: quick = [${d.quick.join(" | ")}]; full = ${d.full.map((s) => `[${s.join(" | ")}]`).join(" → ")}`);
    console.log("Check it with: quietloop validate");
  }
  if (args.includes("--agents")) {
    const done = writeAgentRules(root);
    console.log(done.length ? `Agent rules: ${done.join(", ")}.` : "Agent rules already up to date in AGENTS.md.");
  }
  ignoreState(root);
}
