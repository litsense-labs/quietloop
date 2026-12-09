// quietloop 0.10.0: built from src/ by scripts/build.mjs. Do not edit; edit src/ and run npm run build.
import { createRequire as __qlCreateRequire } from "node:module";
const require = __qlCreateRequire(import.meta.url);

// src/render.ts
var DETAILS = ["compact", "standard", "detailed", "full"];
var MAX_LINES = { compact: 6, standard: null, detailed: 120, full: 400 };
var failedJobs = (j) => j.gates.filter((g) => g.outcome === "fail");
function renderCompact(j) {
  const mode = j.mode === "changed" ? " --changed" : "";
  const ran = j.gates.filter((g) => g.outcome === "pass" || g.outcome === "flaky" || g.outcome === "fail").length;
  const skipped = j.gates.filter((g) => g.outcome === "skip").length;
  const head = `${j.result === "pass" ? "PASS" : "FAIL"} ${j.profile}${mode}: ${ran} ran, ${skipped} cached${j.result === "fail" ? ` (run ${j.run.id ?? "-"})` : ""}`;
  const out = [head];
  if (j.policy.state === "mismatch") out.push("POLICY: BLOCKED. The check config is not the pinned one; a person must review it and run: quietloop policy pin");
  for (const g of failedJobs(j)) {
    const t = g.tests ? `${g.tests.failed} of ${g.tests.total} test(s) failed` : `${g.errorsTotal ?? g.errors?.length ?? 0} error line(s)`;
    out.push(`- ${g.name}${g.optional ? " (optional)" : ""}: ${t}`);
    for (const l of g.errors ?? []) out.push(`  ${l}`);
    if (g.errorsHidden) out.push(`  \u2026 ${g.errorsHidden} more line(s): get_job_log job=${g.name}`);
  }
  const flaky = j.gates.filter((g) => g.outcome === "flaky").map((g) => g.name);
  if (flaky.length) out.push(`FLAKY (passed on retry or on code it failed before; do not change code for it): ${flaky.join(", ")}`);
  if (j.notRun.length) out.push(`not run: ${j.notRun.join(", ")}`);
  if (j.tamper.length) {
    out.push(`GUARD: ${j.tamper.length} possible tampering finding(s):`);
    for (const f of j.tamper.slice(0, 5)) out.push(`  ${f.id}: ${f.file}${f.line ? `:${f.line}` : ""}`);
    if (j.tamper.length > 5) out.push(`  \u2026 ${j.tamper.length - 5} more: guard`);
  }
  return out.join("\n");
}
function structured(j) {
  const count = (o) => j.gates.filter((g) => g.outcome === o).length;
  const failed = failedJobs(j);
  return {
    result: j.result,
    ran: count("pass") + count("flaky") + failed.length,
    cached: count("skip"),
    ...failed.length ? { run: j.run.id, failed: failed.map((g) => ({ job: g.name, optional: g.optional === true, lines: g.errorsTotal ?? g.errors?.length ?? 0, hidden: g.errorsHidden ?? 0 })) } : {},
    ...j.notRun.length ? { notRun: j.notRun } : {},
    ...j.tamper.length ? { guardFindings: j.tamper.length } : {},
    ...j.policy.state === "mismatch" ? { policy: "mismatch" } : {}
  };
}

export {
  DETAILS,
  MAX_LINES,
  renderCompact,
  structured
};
