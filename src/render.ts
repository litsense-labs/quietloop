// Response profiles for agents (MCP). The checks and their evidence are identical in every profile; only how much text
// comes back differs. A failing mandatory check, a guard finding and a policy block are shown in every profile.
//   compact   one line when green; failed jobs with a few lines each when red
//   standard  what the command line prints (the default, unchanged)
//   detailed  standard with 120 failure lines per job
//   full      standard with up to 400 failure lines per job
import type { CheckJson, GateResult } from "./gate.js";

export const DETAILS = ["compact", "standard", "detailed", "full"] as const;
export type Detail = (typeof DETAILS)[number];

/** `--max-lines` to ask the CLI for, per profile (compact keeps a few lines per failed job). */
export const MAX_LINES: Record<Detail, number | null> = { compact: 6, standard: null, detailed: 120, full: 400 };

const failedJobs = (j: CheckJson): GateResult[] => j.gates.filter((g) => g.outcome === "fail");

/** The compact text: enough for an agent to act, and to ask for more with get_job_log. */
export function renderCompact(j: CheckJson): string {
  const mode = j.mode === "changed" ? " --changed" : "";
  const ran = j.gates.filter((g) => g.outcome === "pass" || g.outcome === "flaky" || g.outcome === "fail").length;
  const skipped = j.gates.filter((g) => g.outcome === "skip").length;
  const head = `${j.result === "pass" ? "PASS" : "FAIL"} ${j.profile}${mode}: ${ran} ran, ${skipped} cached${j.result === "fail" ? ` (run ${j.run.id ?? "-"})` : ""}`;
  const out: string[] = [head];
  if (j.policy.state === "mismatch") out.push("POLICY: BLOCKED. The check config is not the pinned one; a person must review it and run: quietloop policy pin");
  for (const g of failedJobs(j)) {
    const t = g.tests ? `${g.tests.failed} of ${g.tests.total} test(s) failed` : `${g.errorsTotal ?? g.errors?.length ?? 0} error line(s)`;
    out.push(`- ${g.name}${g.optional ? " (optional)" : ""}: ${t}`);
    for (const l of g.errors ?? []) out.push(`  ${l}`);
    if (g.errorsHidden) out.push(`  … ${g.errorsHidden} more line(s): get_job_log job=${g.name}`);
  }
  const flaky = j.gates.filter((g) => g.outcome === "flaky").map((g) => g.name);
  if (flaky.length) out.push(`FLAKY (passed on retry or on code it failed before; do not change code for it): ${flaky.join(", ")}`);
  if (j.notRun.length) out.push(`not run: ${j.notRun.join(", ")}`);
  if (j.tamper.length) {
    out.push(`GUARD: ${j.tamper.length} possible tampering finding(s):`);
    for (const f of j.tamper.slice(0, 5)) out.push(`  ${f.id}: ${f.file}${f.line ? `:${f.line}` : ""}`);
    if (j.tamper.length > 5) out.push(`  … ${j.tamper.length - 5} more: guard`);
  }
  return out.join("\n");
}

/** A small machine-readable result for the non-default profiles. Failure lines are in the text, not repeated here. */
export function structured(j: CheckJson): Record<string, unknown> {
  const count = (o: GateResult["outcome"]) => j.gates.filter((g) => g.outcome === o).length;
  const failed = failedJobs(j);
  return {
    result: j.result,
    ran: count("pass") + count("flaky") + failed.length,
    cached: count("skip"),
    ...(failed.length ? { run: j.run.id, failed: failed.map((g) => ({ job: g.name, optional: g.optional === true, lines: g.errorsTotal ?? g.errors?.length ?? 0, hidden: g.errorsHidden ?? 0 })) } : {}),
    ...(j.notRun.length ? { notRun: j.notRun } : {}),
    ...(j.tamper.length ? { guardFindings: j.tamper.length } : {}),
    ...(j.policy.state === "mismatch" ? { policy: "mismatch" } : {}),
  };
}
