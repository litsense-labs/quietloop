// What the tamper guard judges a change by. Both come from the code the change started from, so a change can't
// loosen or switch off the guard that checks it.
import { spawnSync } from "node:child_process";
import { guardConfigAt, loadProject, rawGuardConfig } from "./config.js";
import { pinStatus } from "./policy.js";
import { detectAgent } from "./telemetry.js";
import type { GuardConfig } from "./types.js";

/** A person approved the working copy's config: it matches their pin, or one set where no AI agent is running. */
function approved(root: string, env: NodeJS.ProcessEnv): boolean {
  try {
    const pin = pinStatus(root, loadProject(root), env);
    if (pin.state !== "match") return false;
    return pin.source === "local" || !(env.QUIETLOOP_MCP || detectAgent(env) !== "none");
  } catch { return false; }
}

/**
 * The guard settings that apply to a change made since `commit`: that commit's and the working copy's, of which
 * guard() uses the stricter. Only the working copy's when a person approved it.
 */
export function guardSettings(root: string, commit: string, env: NodeJS.ProcessEnv = process.env): GuardConfig[] {
  const working = rawGuardConfig(root).guard ?? {};
  return approved(root, env) ? [working] : [guardConfigAt(root, commit)?.guard ?? {}, working];
}

/** Findings fail the run when any of the settings says so. */
export const blocks = (settings: GuardConfig[]): boolean => settings.some((g) => g.block);

/** The commit a change is compared with: the branch it comes from, the commit, and how to name it in output. */
export interface GuardBase { ref: string; commit: string; label: string }

function git(root: string, args: string[]): string | null {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** Where HEAD left the branch; of several, the one fewest commits ago. */
function nearest(root: string, refs: string[]): GuardBase | null {
  let best: (GuardBase & { ahead: number }) | null = null;
  for (const full of refs) {
    const commit = git(root, ["merge-base", full, "HEAD"]);
    if (!commit) continue;
    const ahead = Number(git(root, ["rev-list", "--count", `${commit}..HEAD`]));
    const ref = full.replace(/^refs\/(remotes|heads)\//, "");
    if (!best || ahead < best.ahead) best = { ref, commit, label: `${ref} (${commit.slice(0, 8)})`, ahead };
  }
  return best && { ref: best.ref, commit: best.commit, label: best.label };
}

/** The base someone asked for by name; null when it isn't in this clone. */
export function namedBase(root: string, ref: string): GuardBase | null {
  const commit = ref === "HEAD" ? ref : git(root, ["merge-base", ref, "HEAD"]);
  return commit ? { ref, commit, label: ref } : null;
}

/**
 * What to compare with when no base is given: where the work left the remote's main branch, else the local one, else
 * HEAD. The branch's own upstream is not used: pushing would hide the change.
 */
export function findBase(root: string): GuardBase {
  const remoteHead = git(root, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"]);
  const remote = (remoteHead && nearest(root, [remoteHead])) || nearest(root, ["refs/remotes/origin/main", "refs/remotes/origin/master"]);
  if (remote) return remote;
  const local = nearest(root, ["refs/heads/main", "refs/heads/master"]);
  if (local && local.commit !== git(root, ["rev-parse", "HEAD"])) return local;
  return { ref: "HEAD", commit: "HEAD", label: "HEAD (uncommitted changes only)" };
}
