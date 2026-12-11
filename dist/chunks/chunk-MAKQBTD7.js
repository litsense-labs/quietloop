// quietloop 0.11.1: built from src/ by scripts/build.mjs. Do not edit; edit src/ and run npm run build.
import { createRequire as __qlCreateRequire } from "node:module";
const require = __qlCreateRequire(import.meta.url);
import {
  guard,
  jobKey,
  loadState,
  saveState,
  snapshot
} from "./chunk-4VIHGMUT.js";
import {
  findBase,
  guardSettings,
  namedBase
} from "./chunk-SO7PLK6F.js";
import {
  pinStatus,
  workflowFingerprint
} from "./chunk-N4OI6MOP.js";
import {
  VERSION
} from "./chunk-CZTQ3RNX.js";
import {
  loadProject,
  sha256
} from "./chunk-ACR3BGUZ.js";
import {
  readJUnit
} from "./chunk-U6V6DTTE.js";

// src/receipt.ts
import { execFileSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
var STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
var PREDICATE_TYPE = "https://github.com/litsense-labs/quietloop/receipt/v3";
var PREDICATE_TYPES = /* @__PURE__ */ new Set(["https://github.com/litsense-labs/quietloop/receipt/v2", PREDICATE_TYPE]);
var NOTE = "Evidence of what ran on this exact code, recorded by quietloop. Not proof that the code is correct; checks only cover what they test.";
function git(root, args) {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}
function environment(env = process.env) {
  let ci = null;
  if (env.GITHUB_ACTIONS === "true") {
    ci = {
      provider: "github-actions",
      repository: env.GITHUB_REPOSITORY ?? null,
      runId: env.GITHUB_RUN_ID ?? null,
      runAttempt: env.GITHUB_RUN_ATTEMPT ?? null,
      sha: env.GITHUB_SHA ?? null,
      workflow: env.GITHUB_WORKFLOW ?? null,
      serverUrl: env.GITHUB_SERVER_URL ?? null
    };
  } else if (env.CI && env.CI !== "false" && env.CI !== "0") ci = { provider: "ci" };
  return { quietloop: VERSION, node: process.version, os: `${process.platform}-${process.arch}`, ci };
}
function receiptJobs(p, workflow) {
  const name = workflow ?? (p.workflows.full ? "full" : "all");
  if (workflow && !p.workflows[workflow] && !p.jobs[workflow]) throw new Error(`Unknown workflow: ${workflow}. Workflows: ${Object.keys(p.workflows).join(", ") || "(none)"}`);
  const listed = p.workflows[name] ? p.workflows[name].steps.flat() : p.jobs[name] ? [name] : Object.keys(p.jobs);
  const all = /* @__PURE__ */ new Set();
  const add = (n) => {
    if (all.has(n)) return;
    all.add(n);
    p.jobs[n].needs.forEach(add);
  };
  listed.forEach(add);
  return { name, jobs: [...listed, ...[...all].filter((n) => !listed.includes(n))] };
}
function verdictOf(checks, pin, tamperCount) {
  const required = checks.filter((c) => c.mandatory);
  const allPass = required.length > 0 && required.every((c) => c.result === "pass");
  const claimed = required.filter((c) => c.result === "pass" && c.evidence === "claimed");
  return !allPass || pin === "mismatch" ? "not-verified" : tamperCount ? "verified-with-findings" : claimed.length ? "verified-with-claims" : "verified";
}
function buildReceipt(root, { base: ref, workflow } = {}) {
  const project = loadProject(root);
  const snap = snapshot(root);
  const state = loadState(root);
  const wf = receiptJobs(project, workflow);
  const checks = wf.jobs.map((name) => {
    const job = project.jobs[name];
    const { key, command, tool } = jobKey(root, project, job, snap);
    const mandatory = !job.optional;
    const base2 = { name, command, tool, mandatory };
    const proof = state.proof?.[name];
    if (state.passed?.[name] === key) {
      const known = proof?.key === key;
      return {
        ...base2,
        result: "pass",
        evidence: "observed",
        at: known ? proof.at : null,
        secs: known ? proof.secs : null,
        flaky: known ? Boolean(proof.flaky) : false,
        exit: known && proof.exit !== void 0 ? proof.exit : null,
        output: known && proof.output ? proof.output : null,
        tests: known && proof.tests ? proof.tests : null
      };
    }
    if (state.failed?.[name] === key) return { ...base2, result: "fail", evidence: "observed" };
    const claim = state.claims?.[name];
    if (claim && claim.key === key) {
      return { ...base2, result: claim.result, evidence: "claimed", at: claim.at, tests: claim.tests, claim: { source: claim.source, sha256: claim.sha256, note: claim.note } };
    }
    return { ...base2, result: "not-run", evidence: null };
  });
  const found = ref ? namedBase(root, ref) : findBase(root);
  if (!found) throw new Error(`Unknown base: ${ref}`);
  const { commit: base, label } = found;
  const tamper = guard(root, guardSettings(root, base), base).map(({ id, file, line, detail }) => ({ id, file, line, detail }));
  const pin = pinStatus(root, project);
  const reviewed = Boolean(state.reviewed && state.reviewed.startsWith(snap.tree));
  const head = git(root, ["rev-parse", "HEAD"]);
  const dirty = git(root, ["status", "--porcelain"]).length > 0;
  const required = checks.filter((c) => c.mandatory);
  const claimed = required.filter((c) => c.result === "pass" && c.evidence === "claimed");
  const reasons = [
    ...pin.state === "mismatch" ? [`the check config is not the pinned one (pinned ${pin.expected.slice(0, 12)}, now ${pin.fingerprint.slice(0, 12)})`] : [],
    ...required.filter((c) => c.result !== "pass").map((c) => `${c.name} ${c.result === "fail" ? "failed" : "not run on this code"}`),
    ...claimed.map((c) => `${c.name} passed by claim (${c.claim.source}), not run by quietloop`),
    ...checks.filter((c) => !c.mandatory && c.result === "fail").map((c) => `optional ${c.name} failed`),
    ...tamper.length ? [`${tamper.length} tamper finding(s) to review`] : []
  ];
  const verdict = verdictOf(checks, pin.state, tamper.length);
  return {
    receipt: 3,
    tool: `quietloop ${VERSION}`,
    createdAt: (/* @__PURE__ */ new Date()).toISOString(),
    note: NOTE,
    code: { tree: snap.tree, commit: head || null, uncommitted: dirty, base: label },
    config: { file: project.file, sha256: project.sha256 },
    policy: { fingerprint: pin.fingerprint, pin: pin.state, expected: pin.expected },
    workflow: { name: wf.name, fingerprint: workflowFingerprint(project, wf.name === "all" ? wf.jobs : [wf.name]) },
    runtime: `node ${process.version}`,
    environment: environment(),
    checks,
    tamper,
    reviewed,
    verdict,
    reasons
  };
}
function inToto(r) {
  const subject = [{ name: "git-tree", digest: { gitTree: r.code.tree } }];
  if (r.code.commit && !r.code.uncommitted) subject.push({ name: "git-commit", digest: { gitCommit: r.code.commit } });
  return { _type: STATEMENT_TYPE, subject, predicateType: PREDICATE_TYPE, predicate: r };
}
var VERDICT = {
  verified: "VERIFIED",
  "verified-with-claims": "VERIFIED, PARTLY ON CLAIMED RESULTS",
  "verified-with-findings": "VERIFIED, WITH FINDINGS TO REVIEW",
  "not-verified": "NOT VERIFIED"
};
function where(e) {
  if (!e?.ci) return "a local machine";
  if (e.ci.provider !== "github-actions") return "a CI machine";
  const run = e.ci.runId ? ` run ${e.ci.runId}` : "";
  return `GitHub Actions${run}${e.ci.repository ? ` (${e.ci.repository})` : ""}`;
}
function toMarkdown(r) {
  const L = [];
  L.push(`### quietloop verification receipt: ${VERDICT[r.verdict]}`);
  L.push("");
  L.push(`Code: tree \`${r.code.tree.slice(0, 12)}\`${r.code.commit ? ` on commit \`${r.code.commit.slice(0, 10)}\`` : ""}${r.code.uncommitted ? " plus uncommitted changes" : ""} \xB7 ${r.tool} \xB7 ${r.runtime} \xB7 checked on ${where(r.environment)}`);
  if (r.workflow) L.push(`Workflow: ${r.workflow.name} (\`${r.workflow.fingerprint.slice(0, 12)}\`) \xB7 config ${r.config?.file ?? "?"}${r.policy?.pin === "match" ? " \xB7 policy pinned and matching" : r.policy?.pin === "mismatch" ? " \xB7 **policy differs from the pin**" : ""}`);
  L.push("");
  L.push("| Check | On this exact code | Evidence | When (UTC) | Time |");
  L.push("|---|---|---|---|---|");
  for (const c of r.checks) {
    const res = c.result === "pass" ? `pass${c.flaky ? " (flaky: failed before on this code)" : ""}` : c.result === "fail" ? "**FAIL**" : "not run";
    const tests = c.tests ? `, ${c.tests.passed}/${c.tests.total} tests` : "";
    const ev = c.evidence === "claimed" ? `claimed (${c.claim?.source ?? "?"})` : c.evidence ?? "";
    L.push(`| ${c.name}${c.mandatory ? "" : " (optional)"} | ${res}${tests} | ${ev} | ${c.at ? c.at.replace("T", " ").slice(0, 16) : ""} | ${c.secs != null ? `${c.secs}s` : ""} |`);
  }
  L.push("");
  const run = r.checks.filter((c) => c.command);
  if (run.length) {
    L.push("<details><summary>Commands and output digests</summary>");
    L.push("");
    for (const c of run) {
      const ev = c.output ? ` \xB7 exit ${c.exit ?? "?"} \xB7 output sha256 \`${c.output.sha256.slice(0, 16)}\` (${c.output.bytes} bytes)` : "";
      L.push(`- ${c.name}: \`${c.command.replace(/`/g, "'")}\`${c.tool ? ` \xB7 ${c.tool}` : ""}${ev}`);
    }
    L.push("");
    L.push("</details>");
    L.push("");
  }
  if (r.tamper.length) {
    L.push(`**Tamper guard vs ${r.code.base}: ${r.tamper.length} finding(s).** Each may be fine; check it doesn't just hide a problem.`);
    for (const f of r.tamper.slice(0, 25)) L.push(`- \`${f.id}\` ${f.file}${f.line ? `:${f.line}` : ""}: ${f.detail.replace(/\|/g, "\\|")}`);
    if (r.tamper.length > 25) L.push(`- ... ${r.tamper.length - 25} more`);
  } else {
    L.push(`Tamper guard vs ${r.code.base}: no deleted or skipped tests, removed or weakened assertions, silenced checks or weakened settings.`);
  }
  L.push("");
  if (r.reviewed) L.push("Review: marked done for this exact code.");
  if (r.reasons.length) L.push(`${r.verdict === "not-verified" ? "Not verified because" : "To review"}: ${r.reasons.join("; ")}.`);
  L.push("");
  L.push(`Check the receipt belongs to this code: \`quietloop verify-receipt quietloop-receipt.json\` (tree ${r.code.tree.slice(0, 12)}). ${r.note ?? ""}`.trim());
  return L.join("\n") + "\n";
}
var optOf = (args) => (n) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : void 0;
};
function receiptCommand(root, args) {
  const opt = optOf(args);
  let r;
  try {
    r = buildReceipt(root, { base: opt("--base"), workflow: opt("--workflow") });
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
  const text = args.includes("--in-toto") ? JSON.stringify(inToto(r), null, 2) + "\n" : args.includes("--json") ? JSON.stringify(r, null, 2) + "\n" : toMarkdown(r);
  const out = opt("--out");
  if (out) {
    writeFileSync(path.resolve(out), text);
    console.log(`Wrote ${out}: ${VERDICT[r.verdict]}`);
  } else process.stdout.write(text);
  if (r.verdict === "not-verified") process.exitCode = 1;
}
function readReceipt(data) {
  const d = data;
  if (d?._type === STATEMENT_TYPE) {
    if (!d.predicateType || !PREDICATE_TYPES.has(d.predicateType)) return { error: `not a quietloop receipt (predicateType ${d.predicateType})` };
    const tree = d.subject?.find((s) => s?.digest?.gitTree)?.digest?.gitTree;
    if (!tree || tree !== d.predicate?.code?.tree) return { error: "the statement's git-tree subject does not match its receipt" };
    return { receipt: d.predicate, tree };
  }
  if (!d?.code?.tree) return { error: "no code tree in it" };
  return { receipt: d, tree: d.code.tree };
}
function verifyReceiptCommand(root, args) {
  const file = args[0];
  if (!file) {
    console.error("Use: quietloop verify-receipt <receipt.json>");
    process.exit(2);
  }
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    console.error(`${file} is not a JSON receipt (make one with: quietloop receipt --json --out ${file})`);
    process.exit(2);
  }
  const { receipt: r, tree: claimed, error } = readReceipt(data);
  if (error || !r) {
    console.error(`${file}: ${error}`);
    process.exit(2);
  }
  const tree = snapshot(root).tree;
  if (claimed !== tree) {
    console.log(`RECEIPT MISMATCH: the receipt is for tree ${String(claimed).slice(0, 12)}, this code is ${tree.slice(0, 12)}.`);
    process.exit(1);
  }
  const recomputed = Array.isArray(r.checks) ? verdictOf(r.checks, r.policy?.pin ?? "none", Array.isArray(r.tamper) ? r.tamper.length : 0) : null;
  if ((recomputed !== null || Number(r.receipt) >= 2) && recomputed !== r.verdict) {
    console.log(`RECEIPT INCONSISTENT: it says ${String(r.verdict)}, but its own checks, pin state and findings give ${String(recomputed)}. It was edited or is damaged.`);
    process.exit(1);
  }
  const claimedChecks = (r.checks ?? []).filter((c) => c.evidence === "claimed").map((c) => c.name);
  console.log(`RECEIPT MATCHES this code (tree ${tree.slice(0, 12)}): ${VERDICT[r.verdict] ?? r.verdict}.${claimedChecks.length ? ` Claimed, not observed: ${claimedChecks.join(", ")}.` : ""}`);
  if (r.verdict === "not-verified") process.exitCode = 1;
}
function importCommand(root, args) {
  const opt = optOf(args);
  const name = args[0];
  const file = opt("--junit");
  const note = opt("--note");
  if (!name || name.startsWith("--") || !file) {
    console.error("Use: quietloop import <job> --junit <report.xml> [--note <text>]");
    process.exit(2);
  }
  if (note !== void 0 && (note.length > 300 || /[\0\r\n]/.test(note))) {
    console.error("--note must be one line of at most 300 characters");
    process.exit(2);
  }
  const project = loadProject(root);
  if (!Object.hasOwn(project.jobs, name)) {
    console.error(`Unknown job: ${name}. Jobs: ${Object.keys(project.jobs).join(", ")}`);
    process.exit(2);
  }
  let xml;
  try {
    if (statSync(file).size > 64 * 1024 * 1024) throw new Error("larger than 64 MB");
    xml = readFileSync(file, "utf8");
  } catch (e) {
    console.error(`Can't read ${file}: ${e.message}`);
    process.exit(2);
  }
  let parsed;
  try {
    parsed = readJUnit(xml, root);
  } catch (e) {
    console.error(`${file} is not a JUnit report: ${e.message}`);
    process.exit(2);
  }
  if (parsed.tests.total === 0) {
    console.error(`${file} has no test cases; nothing to import.`);
    process.exit(2);
  }
  const result = parsed.tests.failed === 0 ? "pass" : "fail";
  const snap = snapshot(root);
  const state = loadState(root);
  (state.claims ??= {})[name] = {
    key: jobKey(root, project, project.jobs[name], snap).key,
    at: (/* @__PURE__ */ new Date()).toISOString(),
    result,
    source: `junit:${path.basename(file)}`,
    sha256: sha256(xml),
    tests: parsed.tests,
    ...note ? { note } : {}
  };
  saveState(root, state);
  console.log(`IMPORTED ${name}: ${result} (${parsed.tests.passed}/${parsed.tests.total} passed) as a CLAIMED result for tree ${snap.tree.slice(0, 12)}. Receipts mark it as claimed, not observed.`);
}

export {
  STATEMENT_TYPE,
  PREDICATE_TYPE,
  environment,
  verdictOf,
  buildReceipt,
  inToto,
  VERDICT,
  toMarkdown,
  receiptCommand,
  readReceipt,
  verifyReceiptCommand,
  importCommand
};
