// Run journal: one JSONL file per run in <state>/runs/, written as the run goes, so a crash leaves a trace.
// A journal with no "run-end" whose process is gone is marked INTERRUPTED the next time quietloop runs.
// Also the per-repo run lock: a second run in the same repo waits (QUEUED) instead of corrupting shared state.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { JobState, RunState } from "./engine.js";

const KEEP_RUNS = 50;

export interface RunHeader { id: string; workflow: string; mode: string; tree: string; pid: number; config: string; policy?: string; startedAt: string }
export interface JobSummary { state: JobState; attempts: number; reason?: string; secs?: number; optional?: boolean; tests?: unknown; failures?: string[]; log?: string; cached?: boolean }
export interface RunRecord { header: RunHeader; state: RunState | "RUNNING"; endedAt?: string; jobs: Record<string, JobSummary>; note?: string }

export const runsDir = (stateDir: string) => path.join(stateDir, "runs");

function alive(pid: number): boolean {
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

export class Journal {
  readonly id: string;
  readonly file: string;
  constructor(stateDir: string, header: Omit<RunHeader, "id" | "pid" | "startedAt">) {
    const dir = runsDir(stateDir);
    mkdirSync(dir, { recursive: true });
    const now = new Date();
    this.id = `${now.toISOString().replace(/[-:]/g, "").replace(/\..*/, "")}-${randomBytes(3).toString("hex")}`;
    this.file = path.join(dir, `${this.id}.jsonl`);
    this.write({ type: "run-start", ...header, id: this.id, pid: process.pid, startedAt: now.toISOString() });
    prune(dir);
  }
  write(event: Record<string, unknown>): void {
    try { appendFileSync(this.file, JSON.stringify({ t: new Date().toISOString(), ...event }) + "\n"); } catch { /* the journal must never break a run */ }
  }
}

function prune(dir: string): void {
  const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
  for (const f of files.slice(0, Math.max(0, files.length - KEEP_RUNS))) rmSync(path.join(dir, f), { force: true });
}

/** Rebuilds a run from its journal. */
export function readRun(file: string): RunRecord | null {
  let header: RunHeader | null = null;
  let state: RunRecord["state"] = "RUNNING";
  let endedAt: string | undefined;
  let note: string | undefined;
  const jobs: Record<string, JobSummary> = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let e: Record<string, unknown>;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === "run-start") header = e as unknown as RunHeader;
    else if (e.type === "job") {
      const j = (jobs[e.job as string] ??= { state: "CREATED", attempts: 0 });
      j.state = e.state as JobState;
      if (e.attempt) j.attempts = e.attempt as number;
      if (e.reason) j.reason = e.reason as string;
    } else if (e.type === "job-result") {
      const j = (jobs[e.job as string] ??= { state: "CREATED", attempts: 0 });
      Object.assign(j, { secs: e.secs, tests: e.tests, failures: e.failures, log: e.log, cached: e.cached, optional: e.optional });
    } else if (e.type === "run-end") {
      state = e.state as RunState;
      endedAt = e.t as string;
      if (e.note) note = e.note as string;
    }
  }
  return header ? { header, state, endedAt, jobs, note } : null;
}

/** Runs newest first. */
export function listRuns(stateDir: string): RunRecord[] {
  const dir = runsDir(stateDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort().reverse()
    .map((f) => readRun(path.join(dir, f))).filter((r): r is RunRecord => r !== null);
}

export function findRun(stateDir: string, id: string): RunRecord | null {
  if (id === "last") return listRuns(stateDir)[0] ?? null;
  if (!/^[0-9TZ]+-[0-9a-f]{6}$/.test(id)) return null;
  const file = path.join(runsDir(stateDir), `${id}.jsonl`);
  return existsSync(file) ? readRun(file) : null;
}

/** Marks runs whose process died mid-run as INTERRUPTED (their unfinished jobs too). Returns their ids. */
export function markInterrupted(stateDir: string): string[] {
  const dir = runsDir(stateDir);
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".jsonl"))) {
    const file = path.join(dir, f);
    const r = readRun(file);
    if (!r || r.state !== "RUNNING" || alive(r.header.pid)) continue;
    const t = new Date().toISOString();
    for (const [name, j] of Object.entries(r.jobs)) {
      if (!["SUCCEEDED", "FAILED", "BLOCKED", "CANCELLED"].includes(j.state)) appendFileSync(file, JSON.stringify({ t, type: "job", job: name, state: "INTERRUPTED", reason: "quietloop stopped before the job finished" }) + "\n");
    }
    appendFileSync(file, JSON.stringify({ t, type: "run-end", state: "INTERRUPTED", note: "the quietloop process ended without finishing this run" }) + "\n");
    out.push(r.header.id);
  }
  return out;
}

/** Waits for the repo's run lock (another run holding it → this run is QUEUED). Returns a release function. */
export async function acquireLock(stateDir: string, onWait: (pid: number) => void, timeoutMs = 30 * 60 * 1000): Promise<() => void> {
  mkdirSync(stateDir, { recursive: true });
  const file = path.join(stateDir, "run.lock");
  const deadline = Date.now() + timeoutMs;
  let told = false;
  for (;;) {
    try {
      writeFileSync(file, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: "wx" });
      let released = false;
      return () => { if (!released) { released = true; rmSync(file, { force: true }); } };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    let pid = 0;
    try { pid = JSON.parse(readFileSync(file, "utf8")).pid; } catch { /* half-written: treat as held briefly */ }
    if (pid && !alive(pid)) { rmSync(file, { force: true }); continue; }
    if (pid === process.pid) throw new Error("this process already holds the run lock");
    if (!told) { onWait(pid); told = true; }
    if (Date.now() > deadline) throw new Error(`another quietloop run (pid ${pid}) has held the lock for over ${Math.round(timeoutMs / 60000)} minutes`);
    await new Promise((r) => setTimeout(r, 500));
  }
}
