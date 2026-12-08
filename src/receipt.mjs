// Verification receipt: what was checked on exactly this code, for a reviewer or CI.
//   quietloop receipt [--base <ref>] [--out <file>] [--json | --in-toto]
//   quietloop verify-receipt <file>   exit 0 only if the receipt (plain or in-toto) is for this exact code
// A receipt is evidence, not authority: it can be edited by hand. `verify-receipt` re-hashes the code so a
// receipt for other code is caught. Only a receipt made in CI and signed there (the GitHub Action's
// `attest: true`) can be checked by someone who does not trust the machine that made it.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { snapshot, loadState, loadConfig, spec, keyParts, keyOf } from "./gate.mjs";
import { guard } from "./guard.mjs";

const VERSION = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")).version;
export const STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
export const PREDICATE_TYPE = "https://github.com/litsense-labs/quietloop/receipt/v2";

function git(root, args) {
  try { return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; }
}

/** Where the checks ran. CI details come from environment variables, which a local run could fake; a CI attestation can't be faked. */
export function environment(env = process.env) {
  let ci = null;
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

/** The receipt as data. Pure apart from reading git, the config, quietloop's saved state and the environment. */
export function buildReceipt(root, { base: ref } = {}) {
  const config = loadConfig(root);
  const snap = snapshot(root);
  const state = loadState(root);
  const gateNames = [...new Set((config.profiles?.full ?? Object.keys(config.gates)).flat())].filter((n) => spec(config, n));
  const checks = gateNames.map((name) => {
    const command = spec(config, name).cmd;
    const key = keyOf(keyParts(root, config, name, snap, command));
    const proof = state.proof?.[name];
    if (state.passed?.[name] === key) {
      // Proof written before 0.8 has no exit code or output digest: those show as null, never as made-up values.
      const known = proof?.key === key;
      return {
        name, command, result: "pass",
        at: known ? proof.at : null,
        secs: known ? proof.secs : null,
        flaky: known ? Boolean(proof.flaky) : false,
        exit: known && proof.exit !== undefined ? proof.exit : null,
        output: known && proof.output ? proof.output : null,
      };
    }
    if (state.failed?.[name] === key) return { name, command, result: "fail" };
    return { name, command, result: "not-run" };
  });
  let base = "HEAD";
  if (ref) base = git(root, ["merge-base", ref, "HEAD"]) || "HEAD";
  const tamper = guard(root, config, base).map(({ id, file, line, detail }) => ({ id, file, line, detail }));
  const reviewed = Boolean(state.reviewed && state.reviewed.startsWith(snap.tree));
  const head = git(root, ["rev-parse", "HEAD"]);
  const dirty = git(root, ["status", "--porcelain"]).length > 0;
  const allPass = checks.length > 0 && checks.every((c) => c.result === "pass");
  const reasons = [
    ...checks.filter((c) => c.result !== "pass").map((c) => `${c.name} ${c.result === "fail" ? "failed" : "not run on this code"}`),
    ...(tamper.length ? [`${tamper.length} tamper finding(s) to review`] : []),
  ];
  return {
    receipt: 2,
    tool: `quietloop ${VERSION}`,
    createdAt: new Date().toISOString(),
    code: { tree: snap.tree, commit: head || null, uncommitted: dirty, base: ref ?? "HEAD" },
    runtime: `node ${process.version}`,
    environment: environment(),
    checks,
    tamper,
    reviewed,
    verdict: allPass && !tamper.length ? "verified" : allPass ? "verified-with-findings" : "not-verified",
    reasons,
  };
}

/** The receipt as an in-toto Statement v1: the git tree (and the commit, when nothing is uncommitted) is the subject. */
export function inToto(r) {
  const subject = [{ name: "git-tree", digest: { gitTree: r.code.tree } }];
  if (r.code.commit && !r.code.uncommitted) subject.push({ name: "git-commit", digest: { gitCommit: r.code.commit } });
  return { _type: STATEMENT_TYPE, subject, predicateType: PREDICATE_TYPE, predicate: r };
}

export const VERDICT = { verified: "VERIFIED", "verified-with-findings": "VERIFIED, WITH FINDINGS TO REVIEW", "not-verified": "NOT VERIFIED" };

function where(e) {
  if (!e?.ci) return "a local machine";
  if (e.ci.provider !== "github-actions") return "a CI machine";
  const run = e.ci.runId ? ` run ${e.ci.runId}` : "";
  return `GitHub Actions${run}${e.ci.repository ? ` (${e.ci.repository})` : ""}`;
}

export function toMarkdown(r) {
  const L = [];
  L.push(`### quietloop verification receipt: ${VERDICT[r.verdict]}`);
  L.push("");
  L.push(`Code: tree \`${r.code.tree.slice(0, 12)}\`${r.code.commit ? ` on commit \`${r.code.commit.slice(0, 10)}\`` : ""}${r.code.uncommitted ? " plus uncommitted changes" : ""} · ${r.tool} · ${r.runtime} · checked on ${where(r.environment)}`);
  L.push("");
  L.push("| Check | On this exact code | Passed at (UTC) | Time |");
  L.push("|---|---|---|---|");
  for (const c of r.checks) {
    const res = c.result === "pass" ? `pass${c.flaky ? " (flaky: failed before on this code)" : ""}` : c.result === "fail" ? "**FAIL**" : "not run";
    L.push(`| ${c.name} | ${res} | ${c.at ? c.at.replace("T", " ").slice(0, 16) : ""} | ${c.secs != null ? `${c.secs}s` : ""} |`);
  }
  L.push("");
  const run = r.checks.filter((c) => c.command);
  if (run.length) {
    L.push("<details><summary>Commands and output digests</summary>");
    L.push("");
    for (const c of run) {
      const ev = c.output ? ` · exit ${c.exit ?? "?"} · output sha256 \`${c.output.sha256.slice(0, 16)}\` (${c.output.bytes} bytes)` : "";
      L.push(`- ${c.name}: \`${c.command.replace(/`/g, "'")}\`${ev}`);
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
  L.push(`Check the receipt belongs to this code: \`quietloop verify-receipt quietloop-receipt.json\` (tree ${r.code.tree.slice(0, 12)}).`);
  return L.join("\n") + "\n";
}

export function receiptCommand(root, args) {
  const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  const r = buildReceipt(root, { base: opt("--base") });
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

/** A receipt from a file: plain (v1 or v2) or an in-toto Statement. Returns { receipt, tree } or { error }. */
export function readReceipt(data) {
  if (data?._type === STATEMENT_TYPE) {
    if (data.predicateType !== PREDICATE_TYPE) return { error: `not a quietloop receipt (predicateType ${data.predicateType})` };
    const tree = data.subject?.find((s) => s?.digest?.gitTree)?.digest.gitTree;
    if (!tree || tree !== data.predicate?.code?.tree) return { error: "the statement's git-tree subject does not match its receipt" };
    return { receipt: data.predicate, tree };
  }
  if (!data?.code?.tree) return { error: "no code tree in it" };
  return { receipt: data, tree: data.code.tree };
}

export function verifyReceiptCommand(root, args) {
  const file = args[0];
  if (!file) { console.error("Use: quietloop verify-receipt <receipt.json>"); process.exit(2); }
  let data;
  try { data = JSON.parse(readFileSync(file, "utf8")); } catch { console.error(`${file} is not a JSON receipt (make one with: quietloop receipt --json --out ${file})`); process.exit(2); }
  const { receipt: r, tree: claimed, error } = readReceipt(data);
  if (error) { console.error(`${file}: ${error}`); process.exit(2); }
  const tree = snapshot(root).tree;
  if (claimed !== tree) {
    console.log(`RECEIPT MISMATCH: the receipt is for tree ${String(claimed).slice(0, 12)}, this code is ${tree.slice(0, 12)}.`);
    process.exit(1);
  }
  console.log(`RECEIPT MATCHES this code (tree ${tree.slice(0, 12)}): ${VERDICT[r.verdict] ?? r.verdict}.`);
  if (r.verdict === "not-verified") process.exitCode = 1;
}
