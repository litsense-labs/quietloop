// quietloop 0.11.1: built from src/ by scripts/build.mjs. Do not edit; edit src/ and run npm run build.
import { createRequire as __qlCreateRequire } from "node:module";
const require = __qlCreateRequire(import.meta.url);
import {
  VERDICT,
  buildReceipt,
  inToto,
  toMarkdown
} from "./chunk-MAKQBTD7.js";
import {
  check,
  parseArgs
} from "./chunk-4VIHGMUT.js";
import {
  blocks,
  guardSettings
} from "./chunk-SO7PLK6F.js";

// src/ci.ts
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
var mergeBase = (root, ref) => {
  const r = spawnSync("git", ["merge-base", ref, "HEAD"], { cwd: root, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
};
function defaultBase(env = process.env) {
  if (env.GITHUB_BASE_REF) return `origin/${env.GITHUB_BASE_REF}`;
  if (env.GITHUB_EVENT_NAME === "push" && env.GITHUB_EVENT_PATH) {
    try {
      const before = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")).before;
      if (typeof before === "string" && before && !/^0+$/.test(before)) return before;
    } catch {
    }
  }
  return null;
}
var esc = (s) => String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
var escProp = (s) => esc(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
function annotations(receipt, failedChecks, block) {
  const lines = failedChecks.map((name) => `::error title=${escProp(`quietloop: ${name} failed`)}::${esc(`${name} failed on this code. Its errors are in the job log.`)}`);
  for (const f of receipt.tamper) {
    const where = `file=${escProp(f.file)}${f.line ? `,line=${f.line}` : ""}`;
    lines.push(`::${block ? "error" : "warning"} ${where},title=${escProp(`quietloop ${f.id}`)}::${esc(`${f.detail}. Check that this change doesn't just hide a problem.`)}`);
  }
  return lines;
}
async function ciCommand(root, args, env = process.env) {
  let base;
  let out;
  let workflow;
  const rest = [];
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
  let opts;
  if (workflow) rest.unshift(workflow);
  try {
    opts = parseArgs(rest.length ? rest : ["full"]);
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  if (opts.changed) {
    console.error("quietloop ci runs whole checks; --changed is for local work.");
    return 2;
  }
  opts.guardBase = base ?? "HEAD";
  let checksOk;
  let failedChecks = [];
  try {
    const { ok, json } = await check(root, opts);
    checksOk = ok;
    failedChecks = json.gates.filter((g) => g.outcome === "fail").map((g) => g.name);
  } catch (e) {
    console.error(e.message);
    return 2;
  }
  if (!base) console.log("No earlier commit to compare with (a new branch?): the tamper guard looked only at uncommitted changes.");
  const r = buildReceipt(root, { base: base ?? "HEAD", workflow: opts.targets.length === 1 ? opts.targets[0] : void 0 });
  const dir = path.resolve(root, out ?? (env.RUNNER_TEMP ? path.join(env.RUNNER_TEMP, "quietloop") : path.join(".claude", "state")));
  mkdirSync(dir, { recursive: true });
  const file = (ext) => path.join(dir, `quietloop-receipt.${ext}`);
  const md = toMarkdown(r);
  writeFileSync(file("json"), JSON.stringify(r, null, 2) + "\n");
  writeFileSync(file("intoto.json"), JSON.stringify(inToto(r), null, 2) + "\n");
  writeFileSync(file("md"), md);
  const block = blocks(guardSettings(root, base && mergeBase(root, base) || "HEAD"));
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, md + "\n");
  if (env.GITHUB_ACTIONS === "true") for (const line of annotations(r, failedChecks, block)) console.log(line);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `verdict=${r.verdict}
receipt=${file("json")}
receipt-dir=${dir}
`);
  console.log(`RECEIPT: ${VERDICT[r.verdict]} (tree ${r.code.tree.slice(0, 12)}), written to ${dir}`);
  return !checksOk || block && r.tamper.length > 0 ? 1 : 0;
}

export {
  defaultBase,
  annotations,
  ciCommand
};
