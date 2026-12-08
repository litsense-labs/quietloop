// The workflow engine: runs a graph of jobs in dependency order, deterministically.
// States: CREATED → VALIDATED → QUEUED → RUNNING → SUCCEEDED | FAILED | CANCELLED, or BLOCKED when a job it needs
// did not succeed (or the run stopped after a failure). INTERRUPTED is set later, from the run journal, for a run
// whose process died (see journal.ts). The engine knows nothing about checks: each job brings its own run().

export type JobState = "CREATED" | "VALIDATED" | "BLOCKED" | "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED" | "INTERRUPTED";
export type RunState = JobState;
export const TERMINAL: ReadonlySet<JobState> = new Set(["BLOCKED", "SUCCEEDED", "FAILED", "CANCELLED", "INTERRUPTED"]);

export interface JobOutcome { status: "succeeded" | "failed" | "cancelled"; detail?: string }

export interface EngineJob {
  name: string;
  /** Jobs that must succeed first. */
  deps: string[];
  /** Extra attempts after a failure (not after a timeout or cancel). */
  retries: number;
  /** A failed optional job does not fail the run or stop other jobs; jobs that need it are still blocked. */
  optional: boolean;
  run(attempt: number, signal: AbortSignal): Promise<JobOutcome & { retryable?: boolean }>;
}

export interface JobRecord { name: string; state: JobState; attempts: number; reason?: string; optional: boolean }

export type EngineEvent =
  | { type: "job"; job: string; state: JobState; attempt?: number; reason?: string }
  | { type: "run"; state: RunState };

export interface EngineOptions {
  /** Most jobs running at once; null = no limit. */
  concurrency: number | null;
  /** After a required job fails, start nothing new (running jobs finish). */
  failFast: boolean;
  signal?: AbortSignal;
  onEvent?: (e: EngineEvent) => void;
}

export class GraphError extends Error {}

/** Checks the graph: every dependency is a job in it, and there is no cycle. */
export function validateGraph(jobs: EngineJob[]): void {
  const names = new Set(jobs.map((j) => j.name));
  if (names.size !== jobs.length) throw new GraphError("a job appears twice");
  for (const j of jobs) for (const d of j.deps) if (!names.has(d)) throw new GraphError(`${j.name} needs ${d}, which is not in this run`);
  const byName = new Map(jobs.map((j) => [j.name, j]));
  const mark = new Map<string, 1 | 2>();
  const visit = (n: string, path: string[]) => {
    if (mark.get(n) === 2) return;
    if (mark.get(n) === 1) throw new GraphError(`cycle: ${[...path.slice(path.indexOf(n)), n].join(" -> ")}`);
    mark.set(n, 1);
    for (const d of byName.get(n)!.deps) visit(d, [...path, n]);
    mark.set(n, 2);
  };
  for (const j of jobs) visit(j.name, []);
}

export async function runGraph(jobs: EngineJob[], opts: EngineOptions): Promise<{ state: RunState; jobs: Map<string, JobRecord> }> {
  const emit = opts.onEvent ?? (() => {});
  const rec = new Map<string, JobRecord>(jobs.map((j) => [j.name, { name: j.name, state: "CREATED", attempts: 0, optional: j.optional }]));
  const set = (name: string, state: JobState, extra: { reason?: string; attempt?: number } = {}) => {
    const r = rec.get(name)!;
    r.state = state;
    if (extra.reason) r.reason = extra.reason;
    emit({ type: "job", job: name, state, ...extra });
  };
  emit({ type: "run", state: "CREATED" });
  for (const j of jobs) emit({ type: "job", job: j.name, state: "CREATED" });
  validateGraph(jobs);
  for (const j of jobs) set(j.name, "VALIDATED");
  emit({ type: "run", state: "VALIDATED" });
  emit({ type: "run", state: "RUNNING" });

  const byName = new Map(jobs.map((j) => [j.name, j]));
  const running = new Map<string, Promise<void>>();
  let stopReason: string | null = null;
  const limit = opts.concurrency ?? Infinity;

  const runOne = async (j: EngineJob) => {
    let attempt = 0;
    for (;;) {
      attempt++;
      rec.get(j.name)!.attempts = attempt;
      set(j.name, "RUNNING", { attempt });
      let out: JobOutcome & { retryable?: boolean };
      try {
        out = await j.run(attempt, opts.signal ?? new AbortController().signal);
      } catch (e) {
        out = { status: "failed", detail: `quietloop error: ${(e as Error).message}`, retryable: false };
      }
      if (out.status === "succeeded") { set(j.name, "SUCCEEDED", { reason: out.detail }); return; }
      if (out.status === "cancelled" || opts.signal?.aborted) { set(j.name, "CANCELLED", { reason: out.detail ?? "cancelled" }); return; }
      if (attempt <= j.retries && out.retryable !== false) continue;
      set(j.name, "FAILED", { reason: out.detail });
      if (!j.optional && opts.failFast && !stopReason) stopReason = `stopped after ${j.name} failed`;
      return;
    }
  };

  for (;;) {
    // Settle what can no longer run.
    let changed = true;
    while (changed) {
      changed = false;
      for (const j of jobs) {
        const r = rec.get(j.name)!;
        if (r.state !== "VALIDATED" && r.state !== "QUEUED") continue;
        if (opts.signal?.aborted) { set(j.name, "CANCELLED", { reason: "cancelled before it started" }); changed = true; continue; }
        const bad = j.deps.find((d) => ["FAILED", "BLOCKED", "CANCELLED", "INTERRUPTED"].includes(rec.get(d)!.state));
        if (bad) { set(j.name, "BLOCKED", { reason: `needs ${bad} (${rec.get(bad)!.state.toLowerCase()})` }); changed = true; continue; }
        if (stopReason && !running.has(j.name)) { set(j.name, "BLOCKED", { reason: stopReason }); changed = true; continue; }
        if (r.state === "VALIDATED" && j.deps.every((d) => rec.get(d)!.state === "SUCCEEDED")) { set(j.name, "QUEUED"); changed = true; }
      }
    }
    // Start queued jobs in the order given, up to the limit.
    for (const j of jobs) {
      if (running.size >= limit) break;
      if (rec.get(j.name)!.state !== "QUEUED" || running.has(j.name)) continue;
      const p = runOne(byName.get(j.name)!).finally(() => running.delete(j.name));
      running.set(j.name, p);
    }
    if (!running.size) break;
    await Promise.race(running.values());
  }

  const all = [...rec.values()];
  const state: RunState = opts.signal?.aborted ? "CANCELLED"
    : all.some((r) => !r.optional && r.state !== "SUCCEEDED") ? "FAILED" : "SUCCEEDED";
  emit({ type: "run", state });
  return { state, jobs: rec };
}
