// Verification receipt: what was checked on exactly this code, for a reviewer or CI.
//   quietloop receipt [--base <ref>] [--out <file>] [--json]
//   quietloop verify-receipt <receipt.json>   exit 0 only if the receipt is for this exact code
// A receipt is evidence, not authority: it can be edited by hand. `verify-receipt` re-hashes the code so a
// receipt for other code is caught; CI can still re-run the checks itself.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { snapshot, loadState, loadConfig, spec, keyParts, keyOf } from "./gate.mjs";
import { guard } from "./guard.mjs";

const VERSION = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")).version;

function git(root, args) {
  try { return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; }
}

/** The receipt as data. Pure apart from reading git, the config and quietloop's saved state. */
export function buildReceipt(root, { base: ref } = {}) {
  const config = loadConfig(root);
  const snap = snapshot(root);
  const state = loadState(root);
  const gateNames = [...new Set((config.profiles?.full ?? Object.keys(config.gates)).flat())].filter((n) => spec(config, n));
  const checks = gateNames.map((name) => {
    const key = keyOf(keyParts(root, config, name, snap, spec(config, name).cmd));
    const proof = state.proof?.[name];
    if (state.passed?.[name] === key) {
      const known = proof?.key === key;
      return { name, result: "pass", at: known ? proof.at : null, secs: known ? proof.secs : null, flaky: known ? Boolean(proof.flaky) : false };
    }
    if (state.failed?.[name] === key) return { name, result: "fail" };
    return { name, result: "not-run" };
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
    receipt: 1,
    tool: `quietloop ${VERSION}`,
    createdAt: new Date().toISOString(),
    code: { tree: snap.tree, commit: head || null, uncommitted: dirty, base: ref ?? "HEAD" },
    runtime: `node ${process.version}`,
    checks,
    tamper,
    reviewed,
    verdict: allPass && !tamper.length ? "verified" : allPass ? "verified-with-findings" : "not-verified",
    reasons,
  };
}

const VERDICT = { verified: "VERIFIED", "verified-with-findings": "VERIFIED, WITH FINDINGS TO REVIEW", "not-verified": "NOT VERIFIED" };

export function toMarkdown(r) {
  const L = [];
  L.push(`### quietloop verification receipt: ${VERDICT[r.verdict]}`);
  L.push("");
  L.push(`Code: tree \`${r.code.tree.slice(0, 12)}\`${r.code.commit ? ` on commit \`${r.code.commit.slice(0, 10)}\`` : ""}${r.code.uncommitted ? " plus uncommitted changes" : ""} · ${r.tool} · ${r.runtime}`);
  L.push("");
  L.push("| Check | On this exact code | Passed at (UTC) | Time |");
  L.push("|---|---|---|---|");
  for (const c of r.checks) {
    const res = c.result === "pass" ? `pass${c.flaky ? " (flaky: failed before on this code)" : ""}` : c.result === "fail" ? "**FAIL**" : "not run";
    L.push(`| ${c.name} | ${res} | ${c.at ? c.at.replace("T", " ").slice(0, 16) : ""} | ${c.secs != null ? `${c.secs}s` : ""} |`);
  }
  L.push("");
  if (r.tamper.length) {
    L.push(`**Tamper guard vs ${r.code.base}: ${r.tamper.length} finding(s).** Each may be fine; check it doesn't just hide a problem.`);
    for (const f of r.tamper.slice(0, 25)) L.push(`- \`${f.id}\` ${f.file}${f.line ? `:${f.line}` : ""}: ${f.detail.replace(/\|/g, "\\|")}`);
    if (r.tamper.length > 25) L.push(`- ... ${r.tamper.length - 25} more`);
  } else {
    L.push(`Tamper guard vs ${r.code.base}: no deleted or skipped tests, removed assertions, silenced checks or weakened settings.`);
  }
  L.push("");
  if (r.reviewed) L.push("Review: marked done for this exact code.");
  if (r.reasons.length) L.push(`Not verified because: ${r.reasons.join("; ")}.`);
  L.push("");
  L.push(`Check the receipt belongs to this code: \`quietloop verify-receipt receipt.json\` (tree ${r.code.tree.slice(0, 12)}).`);
  return L.join("\n") + "\n";
}

export function receiptCommand(root, args) {
  const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  const r = buildReceipt(root, { base: opt("--base") });
  const text = args.includes("--json") ? JSON.stringify(r, null, 2) + "\n" : toMarkdown(r);
  const out = opt("--out");
  if (out) {
    writeFileSync(path.resolve(out), text);
    console.log(`Wrote ${out}: ${VERDICT[r.verdict]}`);
  } else process.stdout.write(text);
  if (r.verdict === "not-verified") process.exitCode = 1;
}

export function verifyReceiptCommand(root, args) {
  const file = args[0];
  if (!file) { console.error("Use: quietloop verify-receipt <receipt.json>"); process.exit(2); }
  let r;
  try { r = JSON.parse(readFileSync(file, "utf8")); } catch { console.error(`${file} is not a JSON receipt (make one with: quietloop receipt --json --out ${file})`); process.exit(2); }
  const tree = snapshot(root).tree;
  if (r?.code?.tree !== tree) {
    console.log(`RECEIPT MISMATCH: the receipt is for tree ${String(r?.code?.tree).slice(0, 12)}, this code is ${tree.slice(0, 12)}.`);
    process.exit(1);
  }
  console.log(`RECEIPT MATCHES this code (tree ${tree.slice(0, 12)}): ${VERDICT[r.verdict] ?? r.verdict}.`);
  if (r.verdict === "not-verified") process.exitCode = 1;
}
