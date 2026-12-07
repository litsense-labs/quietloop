// `quietloop init`: write .claude/gates.json from the repo's own scripts, and gitignore the state folder.
import { writeAgentRules } from "./agents.mjs";
import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync } from "node:fs";
import path from "node:path";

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
export function detectConfig(root) {
  const gates = {};
  const fast = [];
  const slow = [];
  const pkgFile = path.join(root, "package.json");
  if (existsSync(pkgFile)) {
    const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
    const scripts = pkg.scripts ?? {};
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const pick = (name, candidates, list, extra) => {
      const s = candidates.find((c) => scripts[c]);
      if (!s) return;
      gates[name] = { cmd: `npm run ${s}`, inputs: name === "type-check" || name === "lint" ? CODE_INPUTS : BUILD_INPUTS, ...extra(s) };
      list.push(name);
    };
    const usesEslint = (s) => deps.eslint && /^\s*eslint\b/.test(scripts[s]);
    const usesVitest = (s) => deps.vitest && /^\s*vitest\b/.test(scripts[s]);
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

export function init(root, args = []) {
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
    const show = (p) => p.map((x) => (Array.isArray(x) ? `[${x.join(" | ")}]` : x)).join(" → ");
    console.log(`Wrote .claude/gates.json: quick = ${show(config.profiles.quick)}; full = ${show(config.profiles.full)}`);
    console.log("Gates in [ ] run in parallel. Check the inputs and reviewTriggers globs fit this repo.");
  }
  const gi = path.join(root, ".gitignore");
  const current = existsSync(gi) ? readFileSync(gi, "utf8") : "";
  if (!/^\/?\.claude\/state\/?\s*$/m.test(current)) {
    appendFileSync(gi, `${current && !current.endsWith("\n") ? "\n" : ""}\n# quietloop state\n.claude/state/\n`);
    console.log("Added .claude/state/ to .gitignore.");
  }
}
