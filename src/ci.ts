// `quietloop ci`: run the checks in CI, then write a receipt for exactly this code.
//   quietloop ci [profile=full] [--base <ref>] [--out <dir>] [--force]
// Writes quietloop-receipt.json, quietloop-receipt.intoto.json and quietloop-receipt.md to --out
// (default: $RUNNER_TEMP/quietloop on GitHub Actions, else .claude/state). On GitHub Actions it also writes
// the job summary, an annotation per failed check or tamper finding, and the step outputs verdict / receipt.
// Exit 1 when a check fails, or when there are tamper findings and the repo sets "guard": { "block": true };
// exit 2 for a usage problem, such as a base that is not in the clone.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { check, parseArgs, type CheckOptions } from "./gate.js";
import { blocks, guardSettings } from "./guard-base.js";
import { buildReceipt, inToto, toMarkdown, VERDICT, type Receipt } from "./receipt.js";

const mergeBase = (root: string, ref: string): string | null => {
  const r = spawnSync("git", ["merge-base", ref, "HEAD"], { cwd: root, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
};

/** The ref to compare with when --base is not given: the pull request's target branch, or the commit before a push. */
export function defaultBase(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.GITHUB_BASE_REF) return `origin/${env.GITHUB_BASE_REF}`;
  if (env.GITHUB_EVENT_NAME === "push" && env.GITHUB_EVENT_PATH) {
    try {
      const before = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")).before;
      if (typeof before === "string" && before && !/^0+$/.test(before)) return before;
    } catch { /* no event file: nothing to compare with */ }
  }
  return null;
}

// GitHub workflow commands: https://docs.github.com/actions/reference/workflow-commands-for-github-actions
const esc = (s: unknown): string => String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escProp = (s: unknown): string => esc(s).replace(/:/g, "%3A").replace(/,/g, "%2C");

/** One annotation per failed check and per tamper finding; findings are errors only when the repo blocks on them. */
export function annotations(receipt: Pick<Receipt, "tamper">, failedChecks: string[], block: boolean): string[] {
  const lines = failedChecks.map((name: string) => `::error title=${escProp(`quietloop: ${name} failed`)}::${esc(`${name} failed on this code. Its errors are in the job log.`)}`);
  for (const f of receipt.tamper) {
    const where = `file=${escProp(f.file)}${f.line ? `,line=${f.line}` : ""}`;
    lines.push(`::${block ? "error" : "warning"} ${where},title=${escProp(`quietloop ${f.id}`)}::${esc(`${f.detail}. Check that this change doesn't just hide a problem.`)}`);
  }
  return lines;
}

export async function ciCommand(root: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let base: string | null | undefined;
  let out: string | undefined;
  let workflow: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--base") base = args[++i];
    else if (args[i] === "--out") out = args[++i];
    else if (args[i] === "--workflow") workflow = args[++i];
    else rest.push(args[i]);
  }
  if (!base) base = defaultBase(env);
  else if (/^0+$/.test(base)) base = null;
  if (base && !mergeBase(root, base)) {
    console.error(`Can't compare with ${base}: it is not in this clone. On GitHub Actions use actions/checkout with fetch-depth: 0.`);
    return 2;
  }
  let opts: CheckOptions;
  if (workflow) rest.unshift(workflow);
  try { opts = parseArgs(rest.length ? rest : ["full"]); } catch (e) { console.error((e as Error).message); return 2; }
  if (opts.changed) { console.error("quietloop ci runs whole checks; --changed is for local work."); return 2; }

  opts.guardBase = base ?? "HEAD"; // the run and the receipt judge the same change

  let checksOk: boolean;
  let failedChecks: string[] = [];
  try {
    const { ok, json } = await check(root, opts);
    checksOk = ok;
    failedChecks = json.gates.filter((g) => g.outcome === "fail").map((g) => g.name);
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }
  if (!base) console.log("No earlier commit to compare with (a new branch?): the tamper guard looked only at uncommitted changes.");

  // The receipt is built before any file is written, so its tree is the code that was checked.
  const r = buildReceipt(root, { base: base ?? "HEAD", workflow: opts.targets.length === 1 ? opts.targets[0] : undefined });
  const dir = path.resolve(root, out ?? (env.RUNNER_TEMP ? path.join(env.RUNNER_TEMP, "quietloop") : path.join(".claude", "state")));
  mkdirSync(dir, { recursive: true });
  const file = (ext: string): string => path.join(dir, `quietloop-receipt.${ext}`);
  const md = toMarkdown(r);
  writeFileSync(file("json"), JSON.stringify(r, null, 2) + "\n");
  writeFileSync(file("intoto.json"), JSON.stringify(inToto(r), null, 2) + "\n");
  writeFileSync(file("md"), md);

  const block = blocks(guardSettings(root, (base && mergeBase(root, base)) || "HEAD"));
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, md + "\n");
  if (env.GITHUB_ACTIONS === "true") for (const line of annotations(r, failedChecks, block)) console.log(line);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `verdict=${r.verdict}\nreceipt=${file("json")}\nreceipt-dir=${dir}\n`);
  console.log(`RECEIPT: ${VERDICT[r.verdict]} (tree ${r.code.tree.slice(0, 12)}), written to ${dir}`);
  return !checksOk || (block && r.tamper.length > 0) ? 1 : 0;
}
