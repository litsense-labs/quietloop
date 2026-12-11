// Claude Code hooks: the auto-check when the agent says it is done.
//   UserPromptSubmit → `quietloop hook turn-start`: remembers the code state when you send a message.
//   Stop             → `quietloop hook stop`: if the code changed during the turn, runs the checks
//                      (`--changed` by default). Red → Claude is told the failing lines and keeps working,
//                      at most 3 rounds; then it stops and tells you. Unchanged code → no-op.
//                      Tamper guard: findings that are new this turn (a deleted test, a skipped test,
//                      a silenced check...) block once; the agent must explain them, then may finish.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { check, hasState, loadState, saveState, snapshot, repoRoot } from "./gate.js";
import { configExists, guardConfigAt, loadProject, rawGuardConfig } from "./config.js";
import { guard, formatFinding } from "./guard.js";
import { guardSettings } from "./guard-base.js";
import { binPath as packageBin } from "./meta.js";
import type { SessionState, State } from "./types.js";

interface HookInput { cwd?: string; session_id?: string }
export type HookOutput = { decision: "block"; reason: string } | { systemMessage: string } | null;
interface HookEntry { type?: string; command?: string; timeout?: number }
interface HookGroup { matcher?: string; hooks?: HookEntry[] }
type Settings = { hooks?: Record<string, HookGroup[]> } & Record<string, unknown>;

export const MAX_ROUNDS = 3;
const MARK = "quietloop.mjs\" hook";

function readStdin(): HookInput {
  try { return JSON.parse(readFileSync(0, "utf8") || "{}"); } catch { return {}; }
}

function commitOf(root: string, ref: string): string | null {
  const r = spawnSync("git", ["rev-parse", "-q", "--verify", `${ref}^{commit}`], { cwd: root, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** The commit the turn started from, so that committing during the turn hides nothing. */
const startOf = (root: string, s: SessionState): string => (s.turnHead && commitOf(root, s.turnHead)) || "HEAD";

const findings = (root: string, start: string): ReturnType<typeof guard> => {
  try { return guard(root, guardSettings(root, start), start); } catch { return []; }
};

function rootFor(cwd?: string): string | null {
  try { return repoRoot(cwd || process.cwd()); } catch { return null; }
}

function session(state: State, id?: string): SessionState {
  state.sessions ??= {};
  // Keep the file small: forget sessions untouched for 7 days.
  const cutoff = Date.now() - 7 * 864e5;
  for (const [k, v] of Object.entries(state.sessions)) if (Date.parse(v.at ?? "") < cutoff) delete state.sessions[k];
  return (state.sessions[id || "default"] ??= {});
}

export function turnStart(input: HookInput = readStdin()): void {
  const root = rootFor(input.cwd);
  if (!root) return;
  const here = configExists(root);
  if (!here && !hasState(root)) return; // quietloop isn't used here: create nothing
  const state = loadState(root);
  const s = session(state, input.session_id);
  if (!here) { // a person removed it: the last turn's start no longer applies
    delete s.turnHead;
    saveState(root, state);
    return;
  }
  s.turnTree = snapshot(root).tree;
  s.turnHead = commitOf(root, "HEAD") ?? undefined;
  s.guardKeys = findings(root, startOf(root, s)).map((f) => f.key ?? ""); // findings that existed before this turn are not the agent's doing
  s.rounds = 0;
  s.at = new Date().toISOString();
  saveState(root, state);
}

/** Returns the JSON to print for Claude Code (or null to let it stop). */
export async function stop(input: HookInput = readStdin()): Promise<HookOutput> {
  const root = rootFor(input.cwd);
  if (!root) return null;
  const gone = !configExists(root);
  if (gone && !hasState(root)) return null;
  let state = loadState(root);
  let s = session(state, input.session_id);
  if (gone && !s.turnHead) return null; // quietloop isn't used here
  // Neither switching the hook off nor deleting the config during the turn silences it.
  const start = startOf(root, s);
  const before = guardConfigAt(root, start);
  const hook = rawGuardConfig(root).hook ?? {};
  if (gone && !before) return null;
  if (hook.enabled === false && (!before || before.hook?.enabled === false)) return null;
  const tree = snapshot(root).tree;
  if (s.turnTree && s.turnTree === tree) return null; // nothing changed this turn: nothing to check

  const lines: string[] = [];
  const targets = hook.profile ? [hook.profile] : ["quick"];
  const changed = hook.changed ?? true;
  let ok: boolean;
  try {
    loadProject(root); // a broken config is reported as red, not as a crashed hook
    ({ ok } = await check(root, { targets, changed, force: false, json: false, maxLines: 40, guardBase: start }, (l) => lines.push(l)));
  } catch (e) {
    ok = false;
    lines.push(`quietloop could not run the checks: ${(e as Error).message}`);
  }

  state = loadState(root); // check() saved its own state
  s = session(state, input.session_id);
  s.at = new Date().toISOString();

  // Tamper findings new this turn block once; after the agent has explained them, they don't block again.
  const seen = new Set([...(s.guardKeys ?? []), ...(s.guardAcked ?? [])]);
  const fresh = findings(root, start).filter((f) => !seen.has(f.key ?? ""));
  if (fresh.length) {
    s.guardAcked = [...(s.guardAcked ?? []), ...fresh.map((f) => f.key ?? "")].slice(-500);
    saveState(root, state);
    const list = fresh.slice(0, 15).map(formatFinding).join("\n");
    const checks = gone ? "The check config was removed, and" : ok ? "Checks are green, but" : "Checks are also red, and";
    const reason = [
      `quietloop tamper guard: ${checks} this turn changed tests or check settings in ways that can make checks pass without fixing anything:`,
      list,
      "",
      "If a change only hides a problem, undo it and fix the real cause. If it is intended (for example a test for removed code), keep it and tell the user plainly in your final message what you changed and why. These findings will not block again.",
      ...(ok || gone ? [] : ["", ...lines]),
    ].join("\n");
    return { decision: "block", reason };
  }
  if (gone) return null; // no checks to run

  if (ok) {
    s.rounds = 0;
    s.turnTree = tree; // green: a later stop with the same code is a no-op
    saveState(root, state);
    return null;
  }
  s.rounds = (s.rounds ?? 0) + 1;
  saveState(root, state);
  const summary = lines.join("\n");
  if (s.rounds > MAX_ROUNDS) {
    return { systemMessage: `quietloop: checks are still red after ${MAX_ROUNDS} fix rounds, so Claude stopped. Please look:\n${summary}` };
  }
  return {
    decision: "block",
    reason: `quietloop auto-check (round ${s.rounds} of ${MAX_ROUNDS}): checks are red after your changes. Fix the cause, then finish again. Don't change tests just to make them pass; if a failure is unrelated to your change, say so and why.\n\n${summary}`,
  };
}

const binPath = (): string => packageBin().replace(/\\/g, "/");
export const defaultSettingsPath = (): string => path.join(homedir(), ".claude", "settings.json");

function readSettings(file: string): Settings {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, "utf8");
  try { return JSON.parse(text); } catch { throw new Error(`${file} is not valid JSON; not changing it.`); }
}

function withoutOurs(list: HookGroup[] | undefined): HookGroup[] {
  return (list ?? [])
    .map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !String(h.command ?? "").includes(MARK)) }))
    .filter((g) => g.hooks.length > 0);
}

/** Adds (or refreshes) the two hooks in a Claude Code settings file, keeping everything else. */
export function installHooks(file: string = defaultSettingsPath()): string {
  const settings = readSettings(file);
  const cmd = (sub: string): string => `node "${binPath()}" hook ${sub}`;
  settings.hooks ??= {};
  settings.hooks.UserPromptSubmit = [...withoutOurs(settings.hooks.UserPromptSubmit), { hooks: [{ type: "command", command: cmd("turn-start"), timeout: 30 }] }];
  settings.hooks.Stop = [...withoutOurs(settings.hooks.Stop), { hooks: [{ type: "command", command: cmd("stop"), timeout: 900 }] }];
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
  return file;
}

export function uninstallHooks(file: string = defaultSettingsPath()): string {
  if (!existsSync(file)) return file;
  const settings = readSettings(file);
  for (const ev of ["UserPromptSubmit", "Stop"]) {
    const hooks = settings.hooks;
    if (!hooks?.[ev]) continue;
    const rest = withoutOurs(hooks[ev]);
    if (rest.length) hooks[ev] = rest; else delete hooks[ev];
  }
  if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
  writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
  return file;
}

export function hooksInstalled(file: string = defaultSettingsPath()): boolean {
  try { return JSON.stringify(readSettings(file).hooks ?? {}).includes("hook stop"); } catch { return false; }
}
