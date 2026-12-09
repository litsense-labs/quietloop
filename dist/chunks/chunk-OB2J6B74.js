// quietloop 0.10.0: built from src/ by scripts/build.mjs. Do not edit; edit src/ and run npm run build.
import { createRequire as __qlCreateRequire } from "node:module";
const require = __qlCreateRequire(import.meta.url);

// src/journal.ts
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
var KEEP_RUNS = 50;
var runsDir = (stateDir) => path.join(stateDir, "runs");
function alive(pid) {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}
var Journal = class {
  id;
  file;
  constructor(stateDir, header) {
    const dir = runsDir(stateDir);
    mkdirSync(dir, { recursive: true });
    const now = /* @__PURE__ */ new Date();
    this.id = `${now.toISOString().replace(/[-:]/g, "").replace(/\..*/, "")}-${randomBytes(3).toString("hex")}`;
    this.file = path.join(dir, `${this.id}.jsonl`);
    this.write({ type: "run-start", ...header, id: this.id, pid: process.pid, startedAt: now.toISOString() });
    prune(dir);
  }
  write(event) {
    try {
      appendFileSync(this.file, JSON.stringify({ t: (/* @__PURE__ */ new Date()).toISOString(), ...event }) + "\n");
    } catch {
    }
  }
};
function prune(dir) {
  const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
  for (const f of files.slice(0, Math.max(0, files.length - KEEP_RUNS))) rmSync(path.join(dir, f), { force: true });
}
function readRun(file) {
  let header = null;
  let state = "RUNNING";
  let endedAt;
  let note;
  const jobs = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type === "run-start") header = e;
    else if (e.type === "job") {
      const j = jobs[e.job] ??= { state: "CREATED", attempts: 0 };
      j.state = e.state;
      if (e.attempt) j.attempts = e.attempt;
      if (e.reason) j.reason = e.reason;
    } else if (e.type === "job-result") {
      const j = jobs[e.job] ??= { state: "CREATED", attempts: 0 };
      Object.assign(j, { secs: e.secs, tests: e.tests, failures: e.failures, log: e.log, cached: e.cached, optional: e.optional });
    } else if (e.type === "run-end") {
      state = e.state;
      endedAt = e.t;
      if (e.note) note = e.note;
    }
  }
  return header ? { header, state, endedAt, jobs, note } : null;
}
function listRuns(stateDir) {
  const dir = runsDir(stateDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort().reverse().map((f) => readRun(path.join(dir, f))).filter((r) => r !== null);
}
function findRun(stateDir, id) {
  if (id === "last") return listRuns(stateDir)[0] ?? null;
  if (!/^[0-9TZ]+-[0-9a-f]{6}$/.test(id)) return null;
  const file = path.join(runsDir(stateDir), `${id}.jsonl`);
  return existsSync(file) ? readRun(file) : null;
}
function markInterrupted(stateDir) {
  const dir = runsDir(stateDir);
  if (!existsSync(dir)) return [];
  const out = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".jsonl"))) {
    const file = path.join(dir, f);
    const r = readRun(file);
    if (!r || r.state !== "RUNNING" || alive(r.header.pid)) continue;
    const t = (/* @__PURE__ */ new Date()).toISOString();
    for (const [name, j] of Object.entries(r.jobs)) {
      if (!["SUCCEEDED", "FAILED", "BLOCKED", "CANCELLED"].includes(j.state)) appendFileSync(file, JSON.stringify({ t, type: "job", job: name, state: "INTERRUPTED", reason: "quietloop stopped before the job finished" }) + "\n");
    }
    appendFileSync(file, JSON.stringify({ t, type: "run-end", state: "INTERRUPTED", note: "the quietloop process ended without finishing this run" }) + "\n");
    out.push(r.header.id);
  }
  return out;
}
async function acquireLock(stateDir, onWait, timeoutMs = 30 * 60 * 1e3) {
  mkdirSync(stateDir, { recursive: true });
  const file = path.join(stateDir, "run.lock");
  const deadline = Date.now() + timeoutMs;
  let told = false;
  for (; ; ) {
    try {
      writeFileSync(file, JSON.stringify({ pid: process.pid, at: (/* @__PURE__ */ new Date()).toISOString() }), { flag: "wx" });
      let released = false;
      return () => {
        if (!released) {
          released = true;
          rmSync(file, { force: true });
        }
      };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    let pid = 0;
    try {
      pid = JSON.parse(readFileSync(file, "utf8")).pid;
    } catch {
    }
    if (pid && !alive(pid)) {
      rmSync(file, { force: true });
      continue;
    }
    if (pid === process.pid) throw new Error("this process already holds the run lock");
    if (!told) {
      onWait(pid);
      told = true;
    }
    if (Date.now() > deadline) throw new Error(`another quietloop run (pid ${pid}) has held the lock for over ${Math.round(timeoutMs / 6e4)} minutes`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

export {
  runsDir,
  Journal,
  readRun,
  listRuns,
  findRun,
  markInterrupted,
  acquireLock
};
