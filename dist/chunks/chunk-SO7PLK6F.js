// quietloop 0.11.1: built from src/ by scripts/build.mjs. Do not edit; edit src/ and run npm run build.
import { createRequire as __qlCreateRequire } from "node:module";
const require = __qlCreateRequire(import.meta.url);
import {
  pinStatus
} from "./chunk-N4OI6MOP.js";
import {
  detectAgent
} from "./chunk-L36AL3MD.js";
import {
  guardConfigAt,
  loadProject,
  rawGuardConfig
} from "./chunk-ACR3BGUZ.js";

// src/guard-base.ts
import { spawnSync } from "node:child_process";
function approved(root, env) {
  try {
    const pin = pinStatus(root, loadProject(root), env);
    if (pin.state !== "match") return false;
    return pin.source === "local" || !(env.QUIETLOOP_MCP || detectAgent(env) !== "none");
  } catch {
    return false;
  }
}
function guardSettings(root, commit, env = process.env) {
  const working = rawGuardConfig(root).guard ?? {};
  return approved(root, env) ? [working] : [guardConfigAt(root, commit)?.guard ?? {}, working];
}
var blocks = (settings) => settings.some((g) => g.block);
function git(root, args) {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}
function nearest(root, refs) {
  let best = null;
  for (const full of refs) {
    const commit = git(root, ["merge-base", full, "HEAD"]);
    if (!commit) continue;
    const ahead = Number(git(root, ["rev-list", "--count", `${commit}..HEAD`]));
    const ref = full.replace(/^refs\/(remotes|heads)\//, "");
    if (!best || ahead < best.ahead) best = { ref, commit, label: `${ref} (${commit.slice(0, 8)})`, ahead };
  }
  return best && { ref: best.ref, commit: best.commit, label: best.label };
}
function namedBase(root, ref) {
  const commit = ref === "HEAD" ? ref : git(root, ["merge-base", ref, "HEAD"]);
  return commit ? { ref, commit, label: ref } : null;
}
function findBase(root) {
  const remoteHead = git(root, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"]);
  const remote = remoteHead && nearest(root, [remoteHead]) || nearest(root, ["refs/remotes/origin/main", "refs/remotes/origin/master"]);
  if (remote) return remote;
  const local = nearest(root, ["refs/heads/main", "refs/heads/master"]);
  if (local && local.commit !== git(root, ["rev-parse", "HEAD"])) return local;
  return { ref: "HEAD", commit: "HEAD", label: "HEAD (uncommitted changes only)" };
}

export {
  guardSettings,
  blocks,
  namedBase,
  findBase
};
