// Verification receipt: what was checked on exactly this code, for a reviewer or CI.
//   quietloop receipt [--workflow <name>] [--base <ref>] [--out <file>] [--json | --in-toto]
//   quietloop verify-receipt <file>   exit 0 only if the receipt (plain or in-toto) is for this exact code
//   quietloop import <job> --junit <file> [--note <text>]   record a result run elsewhere (a claim)
// A receipt is evidence of what ran, not proof that the code is correct, and not authority: it can be edited by
// hand. `verify-receipt` re-hashes the code so a receipt for other code is caught. Only a receipt made in CI and
// signed there (the GitHub Action's `attest: true`) can be checked by someone who does not trust the machine.
//
// Each check says how quietloop knows its result:
//   observed  quietloop ran the process itself, on these exact inputs, and recorded its exit code and output digest
//   claimed   someone reported the result (`quietloop import`), e.g. E2E run on another machine; quietloop only read the report
import { execFileSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { snapshot, loadState, saveState, jobKey } from "./gate.js";
import { guard } from "./guard.js";
import { findBase, guardSettings, namedBase } from "./guard-base.js";
import { loadProject, sha256 } from "./config.js";
import { pinStatus, workflowFingerprint } from "./policy.js";
import { readJUnit } from "./adapters/junit.js";
import { VERSION } from "./meta.js";
import type { OutputDigest, Project, TestCounts } from "./types.js";

export const STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
export const PREDICATE_TYPE = "https://github.com/litsense-labs/quietloop/receipt/v3";
const PREDICATE_TYPES = new Set(["https://github.com/litsense-labs/quietloop/receipt/v2", PREDICATE_TYPE]);
const NOTE = "Evidence of what ran on this exact code, recorded by quietloop. Not proof that the code is correct; checks only cover what they test.";

function git(root: string, args: string[]): string {
  try { return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; }
}

export interface CiInfo { provider: string; repository?: string | null; runId?: string | null; runAttempt?: string | null; sha?: string | null; workflow?: string | null; serverUrl?: string | null }
export interface Environment { quietloop: string; node: string; os: string; ci: CiInfo | null }

/** Where the checks ran. CI details come from environment variables, which a local run could fake; a CI attestation can't be faked. */
export function environment(env: NodeJS.ProcessEnv = process.env): Environment {
  let ci: CiInfo | null = null;
  if (env.GITHUB_ACTIONS === "true") {
    ci = {
      provider: "github-actions",
      repository: env.GITHUB_REPOSITORY ?? null,
      runId: env.GITHUB_RUN_ID ?? null,
      runAttempt: env.GITHUB_RUN_ATTEMPT ?? null,
      sha: env.GITHUB_SHA ?? null,
      workflow: env.GITHUB_WORKFLOW ?? null,
      serverUrl: env.GITHUB_SERVER_URL ?? null,
    };
  } else if (env.CI && env.CI !== "false" && env.CI !== "0") ci = { provider: "ci" };
  return { quietloop: VERSION, node: process.version, os: `${process.platform}-${process.arch}`, ci };
}

export interface ReceiptCheck {
  name: string;
  command: string;
  tool: string | null;
  mandatory: boolean;
  result: "pass" | "fail" | "not-run";
  evidence: "observed" | "claimed" | null;
  at?: string | null;
  secs?: number | null;
  flaky?: boolean;
  exit?: number | null;
  output?: OutputDigest | null;
  tests?: TestCounts | null;
  claim?: { source: string; sha256: string; note?: string };
}

export type Verdict = "verified" | "verified-with-claims" | "verified-with-findings" | "not-verified";

export interface Receipt {
  receipt: number;
  tool: string;
  createdAt: string;
  note?: string;
  code: { tree: string; commit: string | null; uncommitted: boolean; base: string };
  config?: { file: string; sha256: string };
  policy?: { fingerprint: string; pin: "none" | "match" | "mismatch"; expected: string | null };
  workflow?: { name: string; fingerprint: string };
  runtime: string;
  environment: Environment;
  checks: ReceiptCheck[];
  tamper: Array<{ id: string; file: string; line: number | null; detail: string }>;
  reviewed: boolean;
  verdict: Verdict;
  reasons: string[];
}

/** The workflow a receipt covers: --workflow, else "full", else every job. */
function receiptJobs(p: Project, workflow?: string): { name: string; jobs: string[] } {
  const name = workflow ?? (p.workflows.full ? "full" : "all");
  if (workflow && !p.workflows[workflow] && !p.jobs[workflow]) throw new Error(`Unknown workflow: ${workflow}. Workflows: ${Object.keys(p.workflows).join(", ") || "(none)"}`);
  const listed = p.workflows[name] ? p.workflows[name].steps.flat() : p.jobs[name] ? [name] : Object.keys(p.jobs);
  const all = new Set<string>();
  const add = (n: string) => { if (all.has(n)) return; all.add(n); p.jobs[n].needs.forEach(add); };
  listed.forEach(add);
  return { name, jobs: [...listed, ...[...all].filter((n) => !listed.includes(n))] };
}

/** The verdict follows from the checks, the pin state and the findings alone, so a reader can recompute it from a receipt. */
export function verdictOf(checks: ReceiptCheck[], pin: "none" | "match" | "mismatch", tamperCount: number): Verdict {
  const required = checks.filter((c) => c.mandatory);
  const allPass = required.length > 0 && required.every((c) => c.result === "pass");
  const claimed = required.filter((c) => c.result === "pass" && c.evidence === "claimed");
  return !allPass || pin === "mismatch" ? "not-verified"
    : tamperCount ? "verified-with-findings" : claimed.length ? "verified-with-claims" : "verified";
}

/** The receipt as data. Pure apart from reading git, the config, quietloop's saved state and the environment. */
export function buildReceipt(root: string, { base: ref, workflow }: { base?: string; workflow?: string } = {}): Receipt {
  const project = loadProject(root);
  const snap = snapshot(root);
  const state = loadState(root);
  const wf = receiptJobs(project, workflow);
  const checks: ReceiptCheck[] = wf.jobs.map((name) => {
    const job = project.jobs[name];
    const { key, command, tool } = jobKey(root, project, job, snap);
    const mandatory = !job.optional;
    const base = { name, command, tool, mandatory };
    const proof = state.proof?.[name];
    if (state.passed?.[name] === key) {
      // Evidence written before 0.8 has no exit code or output digest: those show as null, never as made-up values.
      const known = proof?.key === key;
      return {
        ...base, result: "pass", evidence: "observed",
        at: known ? proof!.at : null,
        secs: known ? proof!.secs : null,
        flaky: known ? Boolean(proof!.flaky) : false,
        exit: known && proof!.exit !== undefined ? proof!.exit : null,
        output: known && proof!.output ? proof!.output : null,
        tests: known && proof!.tests ? proof!.tests : null,
      };
    }
    if (state.failed?.[name] === key) return { ...base, result: "fail", evidence: "observed" };
    const claim = state.claims?.[name];
    if (claim && claim.key === key) {
      return { ...base, result: claim.result, evidence: "claimed", at: claim.at, tests: claim.tests, claim: { source: claim.source, sha256: claim.sha256, note: claim.note } };
    }
    return { ...base, result: "not-run", evidence: null };
  });
  const found = ref ? namedBase(root, ref) : findBase(root);
  if (!found) throw new Error(`Unknown base: ${ref}`); // must not pass for a clean comparison
  const { commit: base, label } = found;
  const tamper = guard(root, guardSettings(root, base), base).map(({ id, file, line, detail }) => ({ id, file, line, detail }));
  const pin = pinStatus(root, project);
  const reviewed = Boolean(state.reviewed && state.reviewed.startsWith(snap.tree));
  const head = git(root, ["rev-parse", "HEAD"]);
  const dirty = git(root, ["status", "--porcelain"]).length > 0;
  const required = checks.filter((c) => c.mandatory);
  const claimed = required.filter((c) => c.result === "pass" && c.evidence === "claimed");
  const reasons = [
    ...(pin.state === "mismatch" ? [`the check config is not the pinned one (pinned ${pin.expected!.slice(0, 12)}, now ${pin.fingerprint.slice(0, 12)})`] : []),
    ...required.filter((c) => c.result !== "pass").map((c) => `${c.name} ${c.result === "fail" ? "failed" : "not run on this code"}`),
    ...claimed.map((c) => `${c.name} passed by claim (${c.claim!.source}), not run by quietloop`),
    ...checks.filter((c) => !c.mandatory && c.result === "fail").map((c) => `optional ${c.name} failed`),
    ...(tamper.length ? [`${tamper.length} tamper finding(s) to review`] : []),
  ];
  const verdict = verdictOf(checks, pin.state, tamper.length);
  return {
    receipt: 3,
    tool: `quietloop ${VERSION}`,
    createdAt: new Date().toISOString(),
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
    reasons,
  };
}

/** The receipt as an in-toto Statement v1: the git tree (and the commit, when nothing is uncommitted) is the subject. */
export function inToto(r: Receipt) {
  const subject: Array<{ name: string; digest: Record<string, string> }> = [{ name: "git-tree", digest: { gitTree: r.code.tree } }];
  if (r.code.commit && !r.code.uncommitted) subject.push({ name: "git-commit", digest: { gitCommit: r.code.commit } });
  return { _type: STATEMENT_TYPE, subject, predicateType: PREDICATE_TYPE, predicate: r };
}

export const VERDICT: Record<string, string> = {
  verified: "VERIFIED",
  "verified-with-claims": "VERIFIED, PARTLY ON CLAIMED RESULTS",
  "verified-with-findings": "VERIFIED, WITH FINDINGS TO REVIEW",
  "not-verified": "NOT VERIFIED",
};

function where(e: Environment | undefined): string {
  if (!e?.ci) return "a local machine";
  if (e.ci.provider !== "github-actions") return "a CI machine";
  const run = e.ci.runId ? ` run ${e.ci.runId}` : "";
  return `GitHub Actions${run}${e.ci.repository ? ` (${e.ci.repository})` : ""}`;
}

export function toMarkdown(r: Receipt): string {
  const L: string[] = [];
  L.push(`### quietloop verification receipt: ${VERDICT[r.verdict]}`);
  L.push("");
  L.push(`Code: tree \`${r.code.tree.slice(0, 12)}\`${r.code.commit ? ` on commit \`${r.code.commit.slice(0, 10)}\`` : ""}${r.code.uncommitted ? " plus uncommitted changes" : ""} · ${r.tool} · ${r.runtime} · checked on ${where(r.environment)}`);
  if (r.workflow) L.push(`Workflow: ${r.workflow.name} (\`${r.workflow.fingerprint.slice(0, 12)}\`) · config ${r.config?.file ?? "?"}${r.policy?.pin === "match" ? " · policy pinned and matching" : r.policy?.pin === "mismatch" ? " · **policy differs from the pin**" : ""}`);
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
      const ev = c.output ? ` · exit ${c.exit ?? "?"} · output sha256 \`${c.output.sha256.slice(0, 16)}\` (${c.output.bytes} bytes)` : "";
      L.push(`- ${c.name}: \`${c.command.replace(/`/g, "'")}\`${c.tool ? ` · ${c.tool}` : ""}${ev}`);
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

const optOf = (args: string[]) => (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };

export function receiptCommand(root: string, args: string[]): void {
  const opt = optOf(args);
  let r: Receipt;
  try { r = buildReceipt(root, { base: opt("--base"), workflow: opt("--workflow") }); } catch (e) { console.error((e as Error).message); process.exit(2); }
  const text = args.includes("--in-toto") ? JSON.stringify(inToto(r), null, 2) + "\n"
    : args.includes("--json") ? JSON.stringify(r, null, 2) + "\n"
    : toMarkdown(r);
  const out = opt("--out");
  if (out) {
    writeFileSync(path.resolve(out), text);
    console.log(`Wrote ${out}: ${VERDICT[r.verdict]}`);
  } else process.stdout.write(text);
  if (r.verdict === "not-verified") process.exitCode = 1;
}

/** A receipt from a file: plain (v1–v3) or an in-toto Statement. Returns { receipt, tree } or { error }. */
export function readReceipt(data: unknown): { receipt?: Receipt; tree?: string; error?: string } {
  const d = data as Record<string, unknown> & { _type?: string; predicateType?: string; subject?: Array<{ digest?: { gitTree?: string } }>; predicate?: Receipt; code?: { tree?: string } };
  if (d?._type === STATEMENT_TYPE) {
    if (!d.predicateType || !PREDICATE_TYPES.has(d.predicateType)) return { error: `not a quietloop receipt (predicateType ${d.predicateType})` };
    const tree = d.subject?.find((s) => s?.digest?.gitTree)?.digest?.gitTree;
    if (!tree || tree !== d.predicate?.code?.tree) return { error: "the statement's git-tree subject does not match its receipt" };
    return { receipt: d.predicate, tree };
  }
  if (!d?.code?.tree) return { error: "no code tree in it" };
  return { receipt: d as unknown as Receipt, tree: d.code.tree };
}

export function verifyReceiptCommand(root: string, args: string[]): void {
  const file = args[0];
  if (!file) { console.error("Use: quietloop verify-receipt <receipt.json>"); process.exit(2); }
  let data: unknown;
  try { data = JSON.parse(readFileSync(file, "utf8")); } catch { console.error(`${file} is not a JSON receipt (make one with: quietloop receipt --json --out ${file})`); process.exit(2); }
  const { receipt: r, tree: claimed, error } = readReceipt(data);
  if (error || !r) { console.error(`${file}: ${error}`); process.exit(2); }
  const tree = snapshot(root).tree;
  if (claimed !== tree) {
    console.log(`RECEIPT MISMATCH: the receipt is for tree ${String(claimed).slice(0, 12)}, this code is ${tree.slice(0, 12)}.`);
    process.exit(1);
  }
  // A receipt is not signed, so its stored verdict is only a claim: recompute it from the receipt's own checks.
  const recomputed = Array.isArray(r.checks) ? verdictOf(r.checks, r.policy?.pin ?? "none", Array.isArray(r.tamper) ? r.tamper.length : 0) : null;
  // Receipts from 0.7 and earlier (version 1) carry no checks to recompute from; later versions must.
  if ((recomputed !== null || Number(r.receipt) >= 2) && recomputed !== r.verdict) {
    console.log(`RECEIPT INCONSISTENT: it says ${String(r.verdict)}, but its own checks, pin state and findings give ${String(recomputed)}. It was edited or is damaged.`);
    process.exit(1);
  }
  const claimedChecks = (r.checks ?? []).filter((c) => c.evidence === "claimed").map((c) => c.name);
  console.log(`RECEIPT MATCHES this code (tree ${tree.slice(0, 12)}): ${VERDICT[r.verdict] ?? r.verdict}.${claimedChecks.length ? ` Claimed, not observed: ${claimedChecks.join(", ")}.` : ""}`);
  if (r.verdict === "not-verified") process.exitCode = 1;
}

/**
 * `quietloop import <job> --junit <file> [--note <text>]`: records a result that ran somewhere quietloop could not
 * watch (another machine, a device lab) for the job on this exact code. It is marked "claimed" everywhere.
 */
export function importCommand(root: string, args: string[]): void {
  const opt = optOf(args);
  const name = args[0];
  const file = opt("--junit");
  const note = opt("--note");
  if (!name || name.startsWith("--") || !file) { console.error("Use: quietloop import <job> --junit <report.xml> [--note <text>]"); process.exit(2); }
  if (note !== undefined && (note.length > 300 || /[\0\r\n]/.test(note))) { console.error("--note must be one line of at most 300 characters"); process.exit(2); }
  const project = loadProject(root);
  if (!Object.hasOwn(project.jobs, name)) { console.error(`Unknown job: ${name}. Jobs: ${Object.keys(project.jobs).join(", ")}`); process.exit(2); }
  let xml: string;
  try {
    if (statSync(file).size > 64 * 1024 * 1024) throw new Error("larger than 64 MB");
    xml = readFileSync(file, "utf8");
  } catch (e) { console.error(`Can't read ${file}: ${(e as Error).message}`); process.exit(2); }
  let parsed: ReturnType<typeof readJUnit>;
  try { parsed = readJUnit(xml, root); } catch (e) { console.error(`${file} is not a JUnit report: ${(e as Error).message}`); process.exit(2); }
  if (parsed.tests.total === 0) { console.error(`${file} has no test cases; nothing to import.`); process.exit(2); }
  const result = parsed.tests.failed === 0 ? "pass" : "fail";
  const snap = snapshot(root);
  const state = loadState(root);
  (state.claims ??= {})[name] = {
    key: jobKey(root, project, project.jobs[name], snap).key, at: new Date().toISOString(), result,
    source: `junit:${path.basename(file)}`, sha256: sha256(xml), tests: parsed.tests, ...(note ? { note } : {}),
  };
  saveState(root, state);
  console.log(`IMPORTED ${name}: ${result} (${parsed.tests.passed}/${parsed.tests.total} passed) as a CLAIMED result for tree ${snap.tree.slice(0, 12)}. Receipts mark it as claimed, not observed.`);
}
