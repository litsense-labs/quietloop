// quietloop 0.10.0: built from src/ by scripts/build.mjs. Do not edit; edit src/ and run npm run build.
import { createRequire as __qlCreateRequire } from "node:module";
const require = __qlCreateRequire(import.meta.url);
import {
  detectAgent
} from "./chunk-CYBJ74DG.js";
import {
  home
} from "./chunk-WHT3WBHU.js";
import {
  canonical,
  sha256
} from "./chunk-MY4WAFOK.js";

// src/policy.ts
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
function policyOf(p) {
  return {
    jobs: Object.fromEntries(Object.entries(p.jobs).map(([n, j]) => [n, {
      exec: j.exec,
      inputs: j.inputs ?? null,
      env: j.env,
      needs: j.needs,
      cwd: j.cwd ?? null,
      timeoutMs: j.timeoutMs,
      retries: j.retries,
      optional: j.optional,
      changed: j.changed ?? null
    }])),
    workflows: p.workflows,
    env: p.env,
    keyCommands: p.keyCommands,
    // Only when set, so a config without it keeps the fingerprint (and pin) it had before.
    ...p.envVars.length ? { envVars: p.envVars } : {},
    guard: p.guard
  };
}
var policyFingerprint = (p) => sha256(canonical(policyOf(p)));
function workflowFingerprint(p, names) {
  const jobs = /* @__PURE__ */ new Set();
  const add = (n) => {
    if (jobs.has(n) || !p.jobs[n]) return;
    jobs.add(n);
    p.jobs[n].needs.forEach(add);
  };
  const steps = [];
  for (const n of names) {
    if (p.workflows[n]) {
      steps.push(...p.workflows[n].steps);
      p.workflows[n].steps.flat().forEach(add);
    } else {
      steps.push([n]);
      add(n);
    }
  }
  const pol = policyOf(p);
  return sha256(canonical({ steps, jobs: Object.fromEntries([...jobs].sort().map((n) => [n, pol.jobs[n]])) }));
}
var pinsFile = () => path.join(home(), "pins.json");
function canonicalRoot(root) {
  const real = realpathSync.native(root);
  return process.platform === "win32" ? real.replace(/\//g, "\\").toLowerCase() : real;
}
var repoId = (root) => sha256(canonicalRoot(root)).slice(0, 32);
function readPins() {
  try {
    return JSON.parse(readFileSync(pinsFile(), "utf8"));
  } catch {
    return {};
  }
}
function readPin(root) {
  return readPins()[repoId(root)] ?? null;
}
function pinStatus(root, p, env = process.env) {
  const fingerprint = policyFingerprint(p);
  const fromEnv = env.QUIETLOOP_POLICY_SHA256?.trim();
  if (fromEnv) return { fingerprint, expected: fromEnv, source: "env", state: fromEnv === fingerprint ? "match" : "mismatch" };
  const pin = readPin(root);
  if (!pin) return { fingerprint, expected: null, source: null, state: "none" };
  return { fingerprint, expected: pin.fingerprint, source: "local", state: pin.fingerprint === fingerprint ? "match" : "mismatch" };
}
function pinRefusal(env = process.env, tty = Boolean(process.stdin.isTTY && process.stdout.isTTY)) {
  if (env.CI && env.CI !== "false" && env.CI !== "0") return "not in CI: give the expected fingerprint with QUIETLOOP_POLICY_SHA256 instead";
  if (env.QUIETLOOP_MCP || detectAgent(env) !== "none") return "run it yourself in a terminal, not through an AI agent: a pin is a person's approval of the check config";
  if (!tty) return "needs an interactive terminal: a pin is a person's approval of the check config";
  return null;
}
function writePin(root, p) {
  const pins = readPins();
  const pin = { fingerprint: policyFingerprint(p), at: (/* @__PURE__ */ new Date()).toISOString(), file: p.file, root: realpathSync.native(root) };
  pins[repoId(root)] = pin;
  writeFileSync(pinsFile(), JSON.stringify(pins, null, 2) + "\n");
  return pin;
}
function removePin(root) {
  const pins = readPins();
  const id = repoId(root);
  if (!pins[id]) return false;
  delete pins[id];
  writeFileSync(pinsFile(), JSON.stringify(pins, null, 2) + "\n");
  return true;
}
var pinsPath = () => pinsFile();

export {
  policyOf,
  policyFingerprint,
  workflowFingerprint,
  canonicalRoot,
  readPin,
  pinStatus,
  pinRefusal,
  writePin,
  removePin,
  pinsPath
};
