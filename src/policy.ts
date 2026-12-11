// Check policy: the parts of the config that decide what "green" means (jobs, commands, inputs, required or
// optional, workflows, guard settings), as a fingerprint. A person can pin it outside the repo; a run whose
// policy differs from the pin is BLOCKED until a person reviews the change and pins again.
//
// What this protects, honestly: locally, the pin lives in ~/.quietloop and pinning refuses to run without an
// interactive terminal, in CI, or under a known AI agent. That stops an agent quietly editing the config and
// carrying on; it does not stop a determined process on the same machine. In CI, pass the expected fingerprint
// (QUIETLOOP_POLICY_SHA256 or the Action's `policy` input) from a place the code change can't edit.
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { canonical, sha256 } from "./config.js";
import { home } from "./stats.js";
import { detectAgent } from "./telemetry.js";
import type { Project } from "./types.js";
import path from "node:path";

/** What decides "green", without the config file's formatting or comments. */
export function policyOf(p: Project): unknown {
  return {
    jobs: Object.fromEntries(Object.entries(p.jobs).map(([n, j]) => [n, {
      exec: j.exec, inputs: j.inputs ?? null, env: j.env, needs: j.needs, cwd: j.cwd ?? null,
      timeoutMs: j.timeoutMs, retries: j.retries, optional: j.optional, changed: j.changed ?? null,
    }])),
    workflows: p.workflows,
    env: p.env,
    keyCommands: p.keyCommands,
    // Only when set, so a config without it keeps the fingerprint (and pin) it had before.
    ...(p.envVars.length ? { envVars: p.envVars } : {}),
    guard: p.guard,
  };
}

export const policyFingerprint = (p: Project): string => sha256(canonical(policyOf(p)));

/** The jobs a workflow runs (with what they need), and their definitions, as a fingerprint. */
export function workflowFingerprint(p: Project, names: string[]): string {
  const jobs = new Set<string>();
  const add = (n: string) => { if (jobs.has(n) || !p.jobs[n]) return; jobs.add(n); p.jobs[n].needs.forEach(add); };
  const steps: string[][] = [];
  for (const n of names) {
    if (p.workflows[n]) { steps.push(...p.workflows[n].steps); p.workflows[n].steps.flat().forEach(add); } else { steps.push([n]); add(n); }
  }
  const pol = policyOf(p) as { jobs: Record<string, unknown> };
  return sha256(canonical({ steps, jobs: Object.fromEntries([...jobs].sort().map((n) => [n, pol.jobs[n]])) }));
}

const pinsFile = () => path.join(home(), "pins.json");
/**
 * One spelling per folder, so a pin can't be missed (which would let a changed policy through): the native
 * realpath expands Windows 8.3 short names and fixes the case of each part; Windows paths are also compared
 * case-insensitively, with one kind of slash.
 */
export function canonicalRoot(root: string): string {
  const real = realpathSync.native(root);
  return process.platform === "win32" ? real.replace(/\//g, "\\").toLowerCase() : real;
}
const repoId = (root: string) => sha256(canonicalRoot(root)).slice(0, 32);

interface Pin { fingerprint: string; at: string; file: string; root: string }
function readPins(): Record<string, Pin> {
  try { return JSON.parse(readFileSync(pinsFile(), "utf8")); } catch { return {}; }
}

export function readPin(root: string): Pin | null {
  return readPins()[repoId(root)] ?? null;
}

export interface PinStatus { fingerprint: string; expected: string | null; source: "env" | "local" | null; state: "none" | "match" | "mismatch" }

/** Every pin there is (a person's local one, the one from the environment) has to match: neither overrides the other. */
export function pinStatus(root: string, p: Project, env: NodeJS.ProcessEnv = process.env): PinStatus {
  const fingerprint = policyFingerprint(p);
  const pins: Array<{ source: "local" | "env"; expected: string }> = [];
  const local = readPin(root);
  if (local) pins.push({ source: "local", expected: local.fingerprint });
  const fromEnv = env.QUIETLOOP_POLICY_SHA256?.trim();
  if (fromEnv) pins.push({ source: "env", expected: fromEnv });
  if (!pins.length) return { fingerprint, expected: null, source: null, state: "none" };
  const wrong = pins.find((pin) => pin.expected !== fingerprint);
  return { fingerprint, ...(wrong ?? pins[0]), state: wrong ? "mismatch" : "match" };
}

/** Why pinning is refused here, or null when a person at a terminal may pin. */
export function pinRefusal(env: NodeJS.ProcessEnv = process.env, tty = Boolean(process.stdin.isTTY && process.stdout.isTTY)): string | null {
  if (env.CI && env.CI !== "false" && env.CI !== "0") return "not in CI: give the expected fingerprint with QUIETLOOP_POLICY_SHA256 instead";
  if (env.QUIETLOOP_MCP || detectAgent(env) !== "none") return "run it yourself in a terminal, not through an AI agent: a pin is a person's approval of the check config";
  if (!tty) return "needs an interactive terminal: a pin is a person's approval of the check config";
  return null;
}

export function writePin(root: string, p: Project): Pin {
  const pins = readPins();
  const pin: Pin = { fingerprint: policyFingerprint(p), at: new Date().toISOString(), file: p.file, root: realpathSync.native(root) };
  pins[repoId(root)] = pin;
  writeFileSync(pinsFile(), JSON.stringify(pins, null, 2) + "\n");
  return pin;
}

export function removePin(root: string): boolean {
  const pins = readPins();
  const id = repoId(root);
  if (!pins[id]) return false;
  delete pins[id];
  writeFileSync(pinsFile(), JSON.stringify(pins, null, 2) + "\n");
  return true;
}

export const pinsPath = (): string => pinsFile();
