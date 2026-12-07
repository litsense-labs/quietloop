// Claude Code hooks: the auto-check when the agent says it is done.
//   UserPromptSubmit → `quietloop hook turn-start`: remembers the code state when you send a message.
//   Stop             → `quietloop hook stop`: if the code changed during the turn, runs the checks
//                      (`--changed` by default). Red → Claude is told the failing lines and keeps working,
//                      at most 3 rounds; then it stops and tells you. Unchanged code → no-op.
//                      Tamper guard: findings that are new this turn (a deleted test, a skipped test,
//                      a silenced check...) block once; the agent must explain them, then may finish.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check, configExists, loadState, saveState, snapshot, repoRoot } from "./gate.mjs";
import { guard, formatFinding } from "./guard.mjs";

export const MAX_ROUNDS = 3;
const MARK = "quietloop.mjs\" hook";

function readStdin() {
  try { return JSON.parse(readFileSync(0, "utf8") || "{}"); } catch { return {}; }
}

function readConfig(root) {
  try { return JSON.parse(readFileSync(path.join(root, ".claude", "gates.json"), "utf8")); } catch { return {}; }
}

function guardKeys(root) {
  try { return guard(root, readConfig(root)).map((f) => f.key); } catch { return []; }
}

function rootFor(cwd) {
  try { return repoRoot(cwd || process.cwd()); } catch { return null; }
}

function session(state, id) {
  state.sessions ??= {};
  // Keep the file small: forget sessions untouched for 7 days.
  const cutoff = Date.now() - 7 * 864e5;
  for (const [k, v] of Object.entries(state.sessions)) if (Date.parse(v.at ?? 0) < cutoff) delete state.sessions[k];
  return (state.sessions[id || "default"] ??= {});
}

export function turnStart(input = readStdin()) {
  const root = rootFor(input.cwd);
  if (!root || !configExists(root)) return;
  const state = loadState(root);
  const s = session(state, input.session_id);
  s.turnTree = snapshot(root).tree;
  s.guardKeys = guardKeys(root); // findings that existed before this turn are not the agent's doing
  s.rounds = 0;
  s.at = new Date().toISOString();
  saveState(root, state);
}

/** Returns the JSON to print for Claude Code (or null to let it stop). */
export async function stop(input = readStdin()) {
  const root = rootFor(input.cwd);
  if (!root || !configExists(root)) return null;
  const config = readConfig(root);
  if (config.hook?.enabled === false) return null;
  let state = loadState(root);
  let s = session(state, input.session_id);
  const tree = snapshot(root).tree;
  if (s.turnTree && s.turnTree === tree) return null; // nothing changed this turn: nothing to check

  const lines = [];
  const targets = config.hook?.profile ? [config.hook.profile] : ["quick"];
  const changed = config.hook?.changed ?? true;
  const { ok } = await check(root, { targets, changed, force: false, json: false, maxLines: 40 }, (l) => lines.push(l));

  state = loadState(root); // check() saved its own state
  s = session(state, input.session_id);
  s.at = new Date().toISOString();

  // Tamper findings new this turn block once; after the agent has explained them, they don't block again.
  let fresh = [];
  try {
    const seen = new Set([...(s.guardKeys ?? []), ...(s.guardAcked ?? [])]);
    fresh = guard(root, config).filter((f) => !seen.has(f.key));
  } catch { fresh = []; }
  if (fresh.length) {
    s.guardAcked = [...(s.guardAcked ?? []), ...fresh.map((f) => f.key)].slice(-500);
    saveState(root, state);
    const list = fresh.slice(0, 15).map(formatFinding).join("\n");
    const checks = ok ? "Checks are green, but" : "Checks are also red, and";
    const reason = [
      `quietloop tamper guard: ${checks} this turn changed tests or check settings in ways that can make checks pass without fixing anything:`,
      list,
      "",
      "If a change only hides a problem, undo it and fix the real cause. If it is intended (for example a test for removed code), keep it and tell the user plainly in your final message what you changed and why. These findings will not block again.",
      ...(ok ? [] : ["", ...lines]),
    ].join("\n");
    return { decision: "block", reason };
  }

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

const binPath = () => fileURLToPath(new URL("../bin/quietloop.mjs", import.meta.url)).replace(/\\/g, "/");
export const defaultSettingsPath = () => path.join(homedir(), ".claude", "settings.json");

function readSettings(file) {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, "utf8");
  try { return JSON.parse(text); } catch { throw new Error(`${file} is not valid JSON; not changing it.`); }
}

function withoutOurs(list) {
  return (list ?? [])
    .map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !String(h.command ?? "").includes(MARK)) }))
    .filter((g) => g.hooks.length);
}

/** Adds (or refreshes) the two hooks in a Claude Code settings file, keeping everything else. */
export function installHooks(file = defaultSettingsPath()) {
  const settings = readSettings(file);
  const cmd = (sub) => `node "${binPath()}" hook ${sub}`;
  settings.hooks ??= {};
  settings.hooks.UserPromptSubmit = [...withoutOurs(settings.hooks.UserPromptSubmit), { hooks: [{ type: "command", command: cmd("turn-start"), timeout: 30 }] }];
  settings.hooks.Stop = [...withoutOurs(settings.hooks.Stop), { hooks: [{ type: "command", command: cmd("stop"), timeout: 900 }] }];
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
  return file;
}

export function uninstallHooks(file = defaultSettingsPath()) {
  if (!existsSync(file)) return file;
  const settings = readSettings(file);
  for (const ev of ["UserPromptSubmit", "Stop"]) {
    if (!settings.hooks?.[ev]) continue;
    const rest = withoutOurs(settings.hooks[ev]);
    if (rest.length) settings.hooks[ev] = rest; else delete settings.hooks[ev];
  }
  if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
  writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
  return file;
}

export function hooksInstalled(file = defaultSettingsPath()) {
  try { return JSON.stringify(readSettings(file).hooks ?? {}).includes("hook stop"); } catch { return false; }
}
