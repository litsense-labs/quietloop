// quietloop 0.11.1: built from src/ by scripts/build.mjs. Do not edit; edit src/ and run npm run build.
import { createRequire as __qlCreateRequire } from "node:module";
const require = __qlCreateRequire(import.meta.url);
import {
  check,
  formatFinding,
  guard,
  hasState,
  loadState,
  repoRoot,
  saveState,
  snapshot
} from "./chunk-4VIHGMUT.js";
import {
  guardSettings
} from "./chunk-SO7PLK6F.js";
import {
  binPath
} from "./chunk-CZTQ3RNX.js";
import {
  configExists,
  guardConfigAt,
  loadProject,
  rawGuardConfig
} from "./chunk-ACR3BGUZ.js";

// src/hook.ts
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
var MAX_ROUNDS = 3;
var MARK = 'quietloop.mjs" hook';
function readStdin() {
  try {
    return JSON.parse(readFileSync(0, "utf8") || "{}");
  } catch {
    return {};
  }
}
function commitOf(root, ref) {
  const r = spawnSync("git", ["rev-parse", "-q", "--verify", `${ref}^{commit}`], { cwd: root, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}
var startOf = (root, s) => s.turnHead && commitOf(root, s.turnHead) || "HEAD";
var findings = (root, start) => {
  try {
    return guard(root, guardSettings(root, start), start);
  } catch {
    return [];
  }
};
function rootFor(cwd) {
  try {
    return repoRoot(cwd || process.cwd());
  } catch {
    return null;
  }
}
function session(state, id) {
  state.sessions ??= {};
  const cutoff = Date.now() - 7 * 864e5;
  for (const [k, v] of Object.entries(state.sessions)) if (Date.parse(v.at ?? "") < cutoff) delete state.sessions[k];
  return state.sessions[id || "default"] ??= {};
}
function turnStart(input = readStdin()) {
  const root = rootFor(input.cwd);
  if (!root) return;
  const here = configExists(root);
  if (!here && !hasState(root)) return;
  const state = loadState(root);
  const s = session(state, input.session_id);
  if (!here) {
    delete s.turnHead;
    saveState(root, state);
    return;
  }
  s.turnTree = snapshot(root).tree;
  s.turnHead = commitOf(root, "HEAD") ?? void 0;
  s.guardKeys = findings(root, startOf(root, s)).map((f) => f.key ?? "");
  s.rounds = 0;
  s.at = (/* @__PURE__ */ new Date()).toISOString();
  saveState(root, state);
}
async function stop(input = readStdin()) {
  const root = rootFor(input.cwd);
  if (!root) return null;
  const gone = !configExists(root);
  if (gone && !hasState(root)) return null;
  let state = loadState(root);
  let s = session(state, input.session_id);
  if (gone && !s.turnHead) return null;
  const start = startOf(root, s);
  const before = guardConfigAt(root, start);
  const hook = rawGuardConfig(root).hook ?? {};
  if (gone && !before) return null;
  if (hook.enabled === false && (!before || before.hook?.enabled === false)) return null;
  const tree = snapshot(root).tree;
  if (s.turnTree && s.turnTree === tree) return null;
  const lines = [];
  const targets = hook.profile ? [hook.profile] : ["quick"];
  const changed = hook.changed ?? true;
  let ok;
  try {
    loadProject(root);
    ({ ok } = await check(root, { targets, changed, force: false, json: false, maxLines: 40, guardBase: start }, (l) => lines.push(l)));
  } catch (e) {
    ok = false;
    lines.push(`quietloop could not run the checks: ${e.message}`);
  }
  state = loadState(root);
  s = session(state, input.session_id);
  s.at = (/* @__PURE__ */ new Date()).toISOString();
  const seen = /* @__PURE__ */ new Set([...s.guardKeys ?? [], ...s.guardAcked ?? []]);
  const fresh = findings(root, start).filter((f) => !seen.has(f.key ?? ""));
  if (fresh.length) {
    s.guardAcked = [...s.guardAcked ?? [], ...fresh.map((f) => f.key ?? "")].slice(-500);
    saveState(root, state);
    const list = fresh.slice(0, 15).map(formatFinding).join("\n");
    const checks = gone ? "The check config was removed, and" : ok ? "Checks are green, but" : "Checks are also red, and";
    const reason = [
      `quietloop tamper guard: ${checks} this turn changed tests or check settings in ways that can make checks pass without fixing anything:`,
      list,
      "",
      "If a change only hides a problem, undo it and fix the real cause. If it is intended (for example a test for removed code), keep it and tell the user plainly in your final message what you changed and why. These findings will not block again.",
      ...ok || gone ? [] : ["", ...lines]
    ].join("\n");
    return { decision: "block", reason };
  }
  if (gone) return null;
  if (ok) {
    s.rounds = 0;
    s.turnTree = tree;
    saveState(root, state);
    return null;
  }
  s.rounds = (s.rounds ?? 0) + 1;
  saveState(root, state);
  const summary = lines.join("\n");
  if (s.rounds > MAX_ROUNDS) {
    return { systemMessage: `quietloop: checks are still red after ${MAX_ROUNDS} fix rounds, so Claude stopped. Please look:
${summary}` };
  }
  return {
    decision: "block",
    reason: `quietloop auto-check (round ${s.rounds} of ${MAX_ROUNDS}): checks are red after your changes. Fix the cause, then finish again. Don't change tests just to make them pass; if a failure is unrelated to your change, say so and why.

${summary}`
  };
}
var binPath2 = () => binPath().replace(/\\/g, "/");
var defaultSettingsPath = () => path.join(homedir(), ".claude", "settings.json");
function readSettings(file) {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, "utf8");
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON; not changing it.`);
  }
}
function withoutOurs(list) {
  return (list ?? []).map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !String(h.command ?? "").includes(MARK)) })).filter((g) => g.hooks.length > 0);
}
function installHooks(file = defaultSettingsPath()) {
  const settings = readSettings(file);
  const cmd = (sub) => `node "${binPath2()}" hook ${sub}`;
  settings.hooks ??= {};
  settings.hooks.UserPromptSubmit = [...withoutOurs(settings.hooks.UserPromptSubmit), { hooks: [{ type: "command", command: cmd("turn-start"), timeout: 30 }] }];
  settings.hooks.Stop = [...withoutOurs(settings.hooks.Stop), { hooks: [{ type: "command", command: cmd("stop"), timeout: 900 }] }];
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
  return file;
}
function uninstallHooks(file = defaultSettingsPath()) {
  if (!existsSync(file)) return file;
  const settings = readSettings(file);
  for (const ev of ["UserPromptSubmit", "Stop"]) {
    const hooks = settings.hooks;
    if (!hooks?.[ev]) continue;
    const rest = withoutOurs(hooks[ev]);
    if (rest.length) hooks[ev] = rest;
    else delete hooks[ev];
  }
  if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
  writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
  return file;
}
function hooksInstalled(file = defaultSettingsPath()) {
  try {
    return JSON.stringify(readSettings(file).hooks ?? {}).includes("hook stop");
  } catch {
    return false;
  }
}

export {
  MAX_ROUNDS,
  turnStart,
  stop,
  defaultSettingsPath,
  installHooks,
  uninstallHooks,
  hooksInstalled
};
