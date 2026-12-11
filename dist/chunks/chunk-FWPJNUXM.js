// quietloop 0.11.1: built from src/ by scripts/build.mjs. Do not edit; edit src/ and run npm run build.
import { createRequire as __qlCreateRequire } from "node:module";
const require = __qlCreateRequire(import.meta.url);
import {
  configHints
} from "./chunk-5BL3TTVO.js";
import {
  stateDir
} from "./chunk-4VIHGMUT.js";
import {
  pinRefusal,
  pinStatus,
  pinsPath,
  readPin,
  removePin,
  workflowFingerprint,
  writePin
} from "./chunk-N4OI6MOP.js";
import {
  findRun,
  listRuns
} from "./chunk-IBIYSEEP.js";
import {
  ConfigError,
  configFile,
  loadProject
} from "./chunk-ACR3BGUZ.js";
import {
  ADAPTERS,
  findPackage
} from "./chunk-YZDPU7NN.js";

// src/commands.ts
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
var fail = (msg, code = 2) => {
  console.error(msg);
  process.exit(code);
};
function load(root) {
  try {
    return loadProject(root);
  } catch (e) {
    return fail(e.message);
  }
}
var fmtMs = (ms) => ms % 36e5 === 0 ? `${ms / 36e5}h` : ms % 6e4 === 0 ? `${ms / 6e4}m` : `${Math.round(ms / 1e3)}s`;
function describeExec(job) {
  const e = job.exec;
  if (e.kind === "adapter") {
    const o = Object.entries(e.with ?? {}).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(" ");
    return `adapter ${e.adapter}${o ? ` (${o})` : ""}`;
  }
  if (e.kind === "argv") return `run ${JSON.stringify(e.argv)}`;
  return `shell ${JSON.stringify(e.command)}`;
}
function workflowsCommand(root, args) {
  const p = load(root);
  if (args.includes("--json")) {
    const jobs = Object.fromEntries(Object.entries(p.jobs).map(([n, j]) => [n, {
      run: describeExec(j),
      needs: j.needs,
      cwd: j.cwd ?? null,
      timeout: fmtMs(j.timeoutMs),
      retries: j.retries,
      mandatory: !j.optional,
      changed: Boolean(j.changed)
    }]));
    const workflows = Object.fromEntries(Object.entries(p.workflows).map(([n, w]) => [n, { description: w.description ?? null, steps: w.steps, concurrency: w.concurrency ?? null, fingerprint: workflowFingerprint(p, [n]) }]));
    console.log(JSON.stringify({ config: p.file, jobs, workflows }, null, 2));
    return;
  }
  console.log(`Config: ${p.file}${p.name ? ` (${p.name})` : ""}`);
  console.log("");
  console.log("Workflows (a step's jobs, in [ ], run in parallel; steps run in order):");
  const wfs = Object.entries(p.workflows);
  if (!wfs.length) console.log("  (none: name jobs on the command line)");
  for (const [n, w] of wfs) {
    console.log(`  ${n}: ${w.steps.map((s) => s.length > 1 ? `[${s.join(" | ")}]` : s[0]).join(" \u2192 ")}${w.description ? `  # ${w.description}` : ""}`);
  }
  console.log("");
  console.log("Jobs:");
  for (const [n, j] of Object.entries(p.jobs)) {
    const extra = [
      j.optional ? "optional" : "mandatory",
      `timeout ${fmtMs(j.timeoutMs)}`,
      ...j.retries ? [`retries ${j.retries}`] : [],
      ...j.needs.length ? [`needs ${j.needs.join(", ")}`] : [],
      ...j.cwd ? [`cwd ${j.cwd}`] : [],
      ...j.changed ? ["--changed aware"] : []
    ];
    console.log(`  ${n}: ${describeExec(j)} \xB7 ${extra.join(" \xB7 ")}`);
  }
}
function validateCommand(root, args) {
  const json = args.includes("--json");
  const file = configFile(root);
  let p;
  try {
    p = loadProject(root);
  } catch (e) {
    const msg = e.message;
    if (json) console.log(JSON.stringify({ valid: false, config: file, errors: msg.split("\n").map((l) => l.trim()).filter(Boolean) }, null, 2));
    else console.log(`INVALID: ${msg}`);
    process.exit(e instanceof ConfigError ? 1 : 2);
  }
  const pin = pinStatus(root, p);
  const hints = configHints(p);
  if (json) {
    console.log(JSON.stringify({ valid: true, hints, config: p.file, sha256: p.sha256, jobs: Object.keys(p.jobs).length, workflows: Object.keys(p.workflows), policy: { fingerprint: pin.fingerprint, pin: pin.state, source: pin.source, expected: pin.expected } }, null, 2));
  } else {
    console.log(`VALID: ${p.file} \xB7 ${Object.keys(p.jobs).length} jobs \xB7 workflows: ${Object.keys(p.workflows).join(", ") || "(none)"}`);
    for (const h of hints) console.log(`HINT: ${h}`);
    console.log(`Policy fingerprint: ${pin.fingerprint}`);
    console.log(pin.state === "none" ? "Pin: none (quietloop policy pin, run by a person, makes any later change to the checks block until re-approved)" : pin.state === "match" ? `Pin: matches (${pin.source === "env" ? "QUIETLOOP_POLICY_SHA256" : "local pin"})` : `Pin: MISMATCH: pinned ${pin.expected.slice(0, 12)}, config is ${pin.fingerprint.slice(0, 12)}. Runs are BLOCKED until a person reviews the change and pins again.`);
  }
  if (pin.state === "mismatch") process.exitCode = 1;
}
function printRun(r, brief) {
  const h = r.header;
  const took = r.endedAt ? ` in ${Math.round((Date.parse(r.endedAt) - Date.parse(h.startedAt)) / 1e3)}s` : "";
  console.log(`RUN ${h.id}: ${r.state}${took} \xB7 workflow ${h.workflow} \xB7 ${h.mode} \xB7 tree ${h.tree.slice(0, 12)} \xB7 started ${h.startedAt.replace("T", " ").slice(0, 19)} UTC`);
  if (r.note) console.log(`  ${r.note}`);
  for (const [name, j] of Object.entries(r.jobs)) {
    const bits = [
      j.cached ? "cached" : null,
      j.attempts > 1 ? `${j.attempts} attempts` : null,
      j.secs != null ? `${j.secs}s` : null,
      j.tests && typeof j.tests === "object" ? `${j.tests.passed}/${j.tests.total} tests` : null,
      j.optional ? "optional" : null,
      j.reason && !j.cached ? j.reason : null
    ].filter(Boolean);
    console.log(`  ${name}: ${j.state}${bits.length ? ` (${bits.join(", ")})` : ""}`);
    if (!brief && j.failures?.length) for (const l of j.failures) console.log(`    ${l}`);
    if (!brief && j.log && j.state === "FAILED") console.log(`    full log: ${j.log}`);
  }
}
function statusCommand(root, args) {
  const id = args.find((a) => !a.startsWith("--")) ?? "last";
  const r = findRun(stateDir(root), id);
  if (!r) fail(id === "last" ? "No runs recorded in this repo yet." : `No run ${id} (see: quietloop runs)`, 1);
  if (args.includes("--json")) {
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  printRun(r, args.includes("--brief"));
}
function runsCommand(root, args) {
  const runs = listRuns(stateDir(root)).slice(0, 20);
  if (args.includes("--json")) {
    console.log(JSON.stringify(runs.map((r) => ({ id: r.header.id, state: r.state, workflow: r.header.workflow, mode: r.header.mode, tree: r.header.tree, startedAt: r.header.startedAt, endedAt: r.endedAt ?? null })), null, 2));
    return;
  }
  if (!runs.length) {
    console.log("No runs recorded in this repo yet.");
    return;
  }
  for (const r of runs) console.log(`${r.header.id}  ${r.state.padEnd(11)}  ${r.header.workflow}${r.header.mode !== "full" ? ` (${r.header.mode})` : ""}  tree ${r.header.tree.slice(0, 12)}`);
}
function detect(root) {
  const file = configFile(root);
  let configValid = null;
  let configError;
  if (file) {
    try {
      loadProject(root);
      configValid = true;
    } catch (e) {
      configValid = false;
      configError = e.message.split("\n")[0];
    }
  }
  const has = (f) => existsSync(path.join(root, f));
  const packageManager = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : has("bun.lockb") || has("bun.lock") ? "bun" : has("package-lock.json") ? "npm" : has("package.json") ? "npm" : null;
  let scripts = [];
  if (has("package.json")) {
    try {
      scripts = Object.keys(JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).scripts ?? {});
    } catch {
    }
  }
  const tools = {};
  for (const t of ["typescript", "vitest", "jest", "@playwright/test", "eslint"]) {
    const pkg = findPackage(root, root, t);
    if (pkg) tools[t] = pkg.version;
  }
  const adapters = Object.keys(ADAPTERS).filter((n) => {
    if (n === "npm-script" || n === "build") return scripts.length > 0;
    if (n === "tsc") return Boolean(tools.typescript);
    if (n === "vitest") return Boolean(tools.vitest);
    if (n === "jest") return Boolean(tools.jest);
    if (n === "playwright") return Boolean(tools["@playwright/test"]);
    return true;
  });
  return { root, config: file, configValid, ...configError ? { configError } : {}, packageManager, scripts, tools, adapters, python: has("pyproject.toml") };
}
function detectCommand(root, args) {
  const d = detect(root);
  if (args.includes("--json")) {
    console.log(JSON.stringify(d, null, 2));
    return;
  }
  console.log(`Repo: ${d.root}`);
  console.log(`Config: ${d.config ? `${d.config} (${d.configValid ? "valid" : `INVALID: ${d.configError}`})` : "none (quietloop init --yaml writes one)"}`);
  console.log(`Package manager: ${d.packageManager ?? "none"}${d.python ? " \xB7 Python project (pyproject.toml)" : ""}`);
  if (d.scripts.length) console.log(`Scripts: ${d.scripts.join(", ")}`);
  console.log(`Tools installed: ${Object.entries(d.tools).map(([k, v]) => `${k} ${v}`).join(", ") || "(none found in node_modules)"}`);
  console.log(`Adapters that can run here: ${d.adapters.join(", ")}`);
}
function policyCommand(root, args) {
  const sub = args[0] ?? "show";
  const p = load(root);
  if (sub === "show") {
    const s = pinStatus(root, p);
    const pin = readPin(root);
    console.log(`Policy fingerprint: ${s.fingerprint}`);
    console.log(`Config: ${p.file}`);
    if (s.source === "env") console.log(`Expected (QUIETLOOP_POLICY_SHA256): ${s.expected} \u2192 ${s.state.toUpperCase()}`);
    else if (pin) console.log(`Pinned ${pin.at.replace("T", " ").slice(0, 16)} UTC in ${pinsPath()}: ${s.state === "match" ? "MATCHES" : "MISMATCH, runs are BLOCKED"}`);
    else console.log("Not pinned.");
    if (s.state === "mismatch") process.exitCode = 1;
    return;
  }
  if (sub === "pin" || sub === "unpin") {
    const refusal = pinRefusal();
    if (refusal) fail(`quietloop policy ${sub} refused: ${refusal}`);
    if (sub === "pin") {
      const before = readPin(root);
      const pin = writePin(root, p);
      console.log(`${before ? "Re-pinned" : "Pinned"} the check policy ${pin.fingerprint.slice(0, 12)} for ${pin.root}.`);
      console.log("From now on a run whose jobs, commands, inputs or workflows differ is BLOCKED until you review the change and pin again.");
      console.log(`For CI, set QUIETLOOP_POLICY_SHA256=${pin.fingerprint} where the code change can't edit it (a protected variable).`);
    } else {
      console.log(removePin(root) ? "Pin removed: runs are no longer checked against a pinned policy." : "There was no pin for this repo.");
    }
    return;
  }
  fail("Use: quietloop policy show | pin | unpin");
}

export {
  describeExec,
  workflowsCommand,
  validateCommand,
  statusCommand,
  runsCommand,
  detect,
  detectCommand,
  policyCommand
};
