// quietloop 0.10.0: built from src/ by scripts/build.mjs. Do not edit; edit src/ and run npm run build.
import { createRequire as __qlCreateRequire } from "node:module";
const require = __qlCreateRequire(import.meta.url);
import {
  writeAgentRules
} from "./chunk-SAB3HWDK.js";
import {
  configFile,
  require_dist
} from "./chunk-MY4WAFOK.js";
import {
  __toESM
} from "./chunk-CQML7SSN.js";

// src/init.ts
var import_yaml = __toESM(require_dist(), 1);
import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync } from "node:fs";
import path from "node:path";
var DEFAULT_TRIGGERS = [
  "src/app/api/**",
  "**/actions/**",
  "**/actions.ts",
  "**/models/**",
  "**/migrations/**",
  "**/*auth*",
  "**/permissions*",
  "**/proxy.ts",
  "**/middleware.ts"
];
var CODE_INPUTS = ["**", "!**/*.md", "!docs/**", "!.claude/**"];
var BUILD_INPUTS = ["**", "!.claude/**"];
var JS_FILES = ["**/*.{ts,tsx,js,jsx,mjs,cjs}"];
function detectConfig(root) {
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
    pick("lint", ["lint"], fast, (s) => usesEslint(s) ? { changed: "npx eslint {files}", changedMatch: JS_FILES } : {});
    pick("test", ["test", "test:unit"], fast, (s) => usesVitest(s) ? { changed: "npx vitest related --run --passWithNoTests {files}", changedMatch: JS_FILES } : {});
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
    reviewTriggers: DEFAULT_TRIGGERS
  };
}
function init(root, args = []) {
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
    const show = (p) => p.map((x) => Array.isArray(x) ? `[${x.join(" | ")}]` : x).join(" \u2192 ");
    console.log(`Wrote .claude/gates.json: quick = ${show(config.profiles.quick)}; full = ${show(config.profiles.full)}`);
    console.log("Gates in [ ] run in parallel. Check the inputs and reviewTriggers globs fit this repo.");
  }
  ignoreState(root);
}
function ignoreState(root) {
  const gi = path.join(root, ".gitignore");
  const current = existsSync(gi) ? readFileSync(gi, "utf8") : "";
  if (!/^\/?\.claude\/state\/?\s*$/m.test(current)) {
    appendFileSync(gi, `${current && !current.endsWith("\n") ? "\n" : ""}
# quietloop state
.claude/state/
`);
    console.log("Added .claude/state/ to .gitignore.");
  }
}
function detectYaml(root) {
  const pkgFile = path.join(root, "package.json");
  if (!existsSync(pkgFile)) return null;
  const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
  const scripts = pkg.scripts ?? {};
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const find = (c) => c.find((s) => scripts[s]);
  const plain = (s, tool) => new RegExp(`^\\s*${tool}(\\s+run)?\\s*$`).test(scripts[s]);
  const jobs = {};
  const fast = [];
  const slow = [];
  const tc = find(["type-check", "typecheck", "tsc"]);
  if (tc) {
    jobs["type-check"] = /^\s*tsc(\s+--noEmit)?\s*$/.test(scripts[tc]) && deps.typescript ? { adapter: "tsc", inputs: CODE_INPUTS } : { adapter: "npm-script", with: { script: tc }, inputs: CODE_INPUTS };
    fast.push("type-check");
  }
  const lint = find(["lint"]);
  if (lint) {
    jobs.lint = deps.eslint && /^\s*eslint\b/.test(scripts[lint]) ? { run: ["npm", "run", lint], inputs: CODE_INPUTS, changed: { run: ["npx", "eslint", "{files}"], match: JS_FILES } } : { adapter: "npm-script", with: { script: lint }, inputs: CODE_INPUTS };
    fast.push("lint");
  }
  const test = find(["test", "test:unit"]);
  if (test) {
    if (deps.vitest && plain(test, "vitest")) jobs.test = { adapter: "vitest", inputs: BUILD_INPUTS, changed: true };
    else if (deps.jest && plain(test, "jest")) jobs.test = { adapter: "jest", inputs: BUILD_INPUTS, changed: true };
    else jobs.test = { adapter: "npm-script", with: { script: test }, inputs: BUILD_INPUTS };
    fast.push("test");
  }
  for (const [name, s] of [["component", "test:component"], ["integration", "test:integration"]]) {
    if (scripts[s]) {
      jobs[name] = { adapter: "npm-script", with: { script: s }, inputs: BUILD_INPUTS };
      slow.push(name);
    }
  }
  if (scripts.build) {
    jobs.build = { adapter: "npm-script", with: { script: "build" }, inputs: BUILD_INPUTS, timeout: "30m" };
    slow.push("build");
  }
  if (!fast.length && !slow.length) return null;
  const quick = fast.length ? fast : slow;
  const full = [...fast.length ? [fast] : [], ...slow.map((s) => [s])];
  const doc = {
    version: 1,
    project: { name: path.basename(root) },
    defaults: { timeout: "20m" },
    jobs,
    workflows: { quick: { description: "While working: fast checks", jobs: [quick] }, full: { description: "Before a commit: everything", jobs: full } },
    reviewTriggers: DEFAULT_TRIGGERS
  };
  const text = "# quietloop check config. Docs: https://github.com/litsense-labs/quietloop/blob/main/docs/config.md\n# A step's jobs (one list) run in parallel; steps run in order. Check that inputs and reviewTriggers fit this repo.\n" + (0, import_yaml.stringify)(doc, { lineWidth: 0 });
  return { text, quick, full };
}
function initYaml(root, args) {
  const existing = configFile(root);
  const file = path.join(root, "quietloop.yml");
  if (existing && !args.includes("--force")) {
    console.log(`${existing} already exists (use --force to write quietloop.yml anyway; quietloop.yml is used before .claude/gates.json).`);
  } else {
    const d = detectYaml(root);
    if (!d) {
      console.error("No package.json scripts found. Write quietloop.yml by hand; see docs/config.md.");
      process.exit(2);
    }
    writeFileSync(file, d.text);
    console.log(`Wrote quietloop.yml: quick = [${d.quick.join(" | ")}]; full = ${d.full.map((s) => `[${s.join(" | ")}]`).join(" \u2192 ")}`);
    console.log("Check it with: quietloop validate");
  }
  if (args.includes("--agents")) {
    const done = writeAgentRules(root);
    console.log(done.length ? `Agent rules: ${done.join(", ")}.` : "Agent rules already up to date in AGENTS.md.");
  }
  ignoreState(root);
}

export {
  CODE_INPUTS,
  BUILD_INPUTS,
  JS_FILES,
  detectConfig,
  init,
  detectYaml
};
