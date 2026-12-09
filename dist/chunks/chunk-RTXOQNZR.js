// quietloop 0.10.0: built from src/ by scripts/build.mjs. Do not edit; edit src/ and run npm run build.
import { createRequire as __qlCreateRequire } from "node:module";
const require = __qlCreateRequire(import.meta.url);

// src/engine.ts
var TERMINAL = /* @__PURE__ */ new Set(["BLOCKED", "SUCCEEDED", "FAILED", "CANCELLED", "INTERRUPTED"]);
var GraphError = class extends Error {
};
function validateGraph(jobs) {
  const names = new Set(jobs.map((j) => j.name));
  if (names.size !== jobs.length) throw new GraphError("a job appears twice");
  for (const j of jobs) for (const d of j.deps) if (!names.has(d)) throw new GraphError(`${j.name} needs ${d}, which is not in this run`);
  const byName = new Map(jobs.map((j) => [j.name, j]));
  const mark = /* @__PURE__ */ new Map();
  const visit = (n, path) => {
    if (mark.get(n) === 2) return;
    if (mark.get(n) === 1) throw new GraphError(`cycle: ${[...path.slice(path.indexOf(n)), n].join(" -> ")}`);
    mark.set(n, 1);
    for (const d of byName.get(n).deps) visit(d, [...path, n]);
    mark.set(n, 2);
  };
  for (const j of jobs) visit(j.name, []);
}
async function runGraph(jobs, opts) {
  const emit = opts.onEvent ?? (() => {
  });
  const rec = new Map(jobs.map((j) => [j.name, { name: j.name, state: "CREATED", attempts: 0, optional: j.optional }]));
  const set = (name, state2, extra = {}) => {
    const r = rec.get(name);
    r.state = state2;
    if (extra.reason) r.reason = extra.reason;
    emit({ type: "job", job: name, state: state2, ...extra });
  };
  emit({ type: "run", state: "CREATED" });
  for (const j of jobs) emit({ type: "job", job: j.name, state: "CREATED" });
  validateGraph(jobs);
  for (const j of jobs) set(j.name, "VALIDATED");
  emit({ type: "run", state: "VALIDATED" });
  emit({ type: "run", state: "RUNNING" });
  const byName = new Map(jobs.map((j) => [j.name, j]));
  const running = /* @__PURE__ */ new Map();
  let stopReason = null;
  const limit = opts.concurrency ?? Infinity;
  const runOne = async (j) => {
    let attempt = 0;
    for (; ; ) {
      attempt++;
      rec.get(j.name).attempts = attempt;
      set(j.name, "RUNNING", { attempt });
      let out;
      try {
        out = await j.run(attempt, opts.signal ?? new AbortController().signal);
      } catch (e) {
        out = { status: "failed", detail: `quietloop error: ${e.message}`, retryable: false };
      }
      if (out.status === "succeeded") {
        set(j.name, "SUCCEEDED", { reason: out.detail });
        return;
      }
      if (out.status === "cancelled" || opts.signal?.aborted) {
        set(j.name, "CANCELLED", { reason: out.detail ?? "cancelled" });
        return;
      }
      if (attempt <= j.retries && out.retryable !== false) continue;
      set(j.name, "FAILED", { reason: out.detail });
      if (!j.optional && opts.failFast && !stopReason) stopReason = `stopped after ${j.name} failed`;
      return;
    }
  };
  for (; ; ) {
    let changed = true;
    while (changed) {
      changed = false;
      for (const j of jobs) {
        const r = rec.get(j.name);
        if (r.state !== "VALIDATED" && r.state !== "QUEUED") continue;
        if (opts.signal?.aborted) {
          set(j.name, "CANCELLED", { reason: "cancelled before it started" });
          changed = true;
          continue;
        }
        const bad = j.deps.find((d) => ["FAILED", "BLOCKED", "CANCELLED", "INTERRUPTED"].includes(rec.get(d).state));
        if (bad) {
          set(j.name, "BLOCKED", { reason: `needs ${bad} (${rec.get(bad).state.toLowerCase()})` });
          changed = true;
          continue;
        }
        if (stopReason && !running.has(j.name)) {
          set(j.name, "BLOCKED", { reason: stopReason });
          changed = true;
          continue;
        }
        if (r.state === "VALIDATED" && j.deps.every((d) => rec.get(d).state === "SUCCEEDED")) {
          set(j.name, "QUEUED");
          changed = true;
        }
      }
    }
    for (const j of jobs) {
      if (running.size >= limit) break;
      if (rec.get(j.name).state !== "QUEUED" || running.has(j.name)) continue;
      const p = runOne(byName.get(j.name)).finally(() => running.delete(j.name));
      running.set(j.name, p);
    }
    if (!running.size) break;
    await Promise.race(running.values());
  }
  const all = [...rec.values()];
  const state = opts.signal?.aborted ? "CANCELLED" : all.some((r) => !r.optional && r.state !== "SUCCEEDED") ? "FAILED" : "SUCCEEDED";
  emit({ type: "run", state });
  return { state, jobs: rec };
}

export {
  TERMINAL,
  GraphError,
  validateGraph,
  runGraph
};
