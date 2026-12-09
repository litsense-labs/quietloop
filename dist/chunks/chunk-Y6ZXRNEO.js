// quietloop 0.11.0: built from src/ by scripts/build.mjs. Do not edit; edit src/ and run npm run build.
import { createRequire as __qlCreateRequire } from "node:module";
const require = __qlCreateRequire(import.meta.url);
import {
  stateDir
} from "./chunk-2CZ5VVC6.js";

// src/log.ts
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
var JOB = /^[A-Za-z0-9_][A-Za-z0-9_.@:-]{0,79}$/;
var LOG_DEFAULT_LINES = 60;
var LOG_MAX_LINES = 400;
var LINE_CHARS = 300;
function readLog(root, job, q = {}) {
  if (!JOB.test(job)) throw new Error("job must be a plain job name");
  const dir = path.resolve(stateDir(root), "logs");
  const file = path.resolve(dir, `${job.replace("@", "-").replace(/:/g, "_")}.log`);
  if (path.dirname(file) !== dir) throw new Error("job must be a plain job name");
  if (!existsSync(file)) throw new Error(`No log for ${job}. Run the check first (quietloop run ${job}).`);
  const all = readFileSync(file, "utf8").split(/\r?\n/);
  if (all.at(-1) === "") all.pop();
  const max = Math.min(Math.max(1, Math.floor(q.max ?? LOG_DEFAULT_LINES)), LOG_MAX_LINES);
  const ctx = Math.min(Math.max(0, Math.floor(q.context ?? 0)), 10);
  let wanted;
  let matches;
  if (q.grep !== void 0) {
    if (!q.grep.length || q.grep.length > 200) throw new Error("grep must be 1 to 200 characters");
    const needle = q.grep.toLowerCase();
    const hit = all.flatMap((l, i) => l.toLowerCase().includes(needle) ? [i] : []);
    matches = hit.length;
    const set = /* @__PURE__ */ new Set();
    for (const i of hit) for (let k = Math.max(0, i - ctx); k <= Math.min(all.length - 1, i + ctx); k++) set.add(k);
    wanted = [...set].sort((a, b) => a - b);
  } else if (q.tail !== void 0) {
    const n = Math.min(Math.max(1, Math.floor(q.tail)), LOG_MAX_LINES);
    wanted = all.map((_, i) => i).slice(-n);
  } else {
    const from = Math.max(1, Math.floor(q.from ?? 1));
    const to = Math.min(all.length, Math.floor(q.to ?? all.length));
    wanted = [];
    for (let i = from; i <= to; i++) wanted.push(i - 1);
  }
  const shown = wanted.slice(0, max);
  const text = shown.map((i) => `${i + 1}: ${all[i].length > LINE_CHARS ? `${all[i].slice(0, LINE_CHARS)} \u2026` : all[i]}`).join("\n");
  return { job, file: path.relative(root, file).replace(/\\/g, "/"), totalLines: all.length, returned: shown.map((i) => i + 1), text, ...matches !== void 0 ? { matches } : {}, hidden: wanted.length - shown.length, truncated: wanted.length > shown.length };
}
var num = (v, what) => {
  const n = Number(v);
  if (!v || !Number.isInteger(n) || n < 0) throw new Error(`${what} needs a whole number`);
  return n;
};
function parseLogArgs(args) {
  let job = "";
  const q = {};
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") json = true;
    else if (a === "--grep") q.grep = args[++i] ?? "";
    else if (a === "--tail") q.tail = num(args[++i], "--tail");
    else if (a === "--max") q.max = num(args[++i], "--max");
    else if (a === "--context") q.context = num(args[++i], "--context");
    else if (a === "--lines") {
      const m = /^(\d+)-(\d+)$/.exec(args[++i] ?? "");
      if (!m || Number(m[1]) < 1 || Number(m[2]) < Number(m[1])) throw new Error("--lines needs a range like 40-80");
      q.from = Number(m[1]);
      q.to = Number(m[2]);
    } else if (a.startsWith("--")) throw new Error(`Unknown option ${a}`);
    else if (!job) job = a;
    else throw new Error("Give one job name");
  }
  if (!job) throw new Error("Use: quietloop log <job> [--grep <text>] [--lines a-b] [--tail n] [--max n] [--context n] [--json]");
  return { job, q, json };
}
function logCommand(root, args) {
  const { job, q, json } = parseLogArgs(args);
  const s = readLog(root, job, q);
  if (json) {
    console.log(JSON.stringify(s, null, 2));
    return;
  }
  console.log(`${s.file}: ${s.returned.length} of ${s.totalLines} line(s)${s.matches !== void 0 ? `, ${s.matches} match(es)` : ""}${s.truncated ? `, ${s.hidden} more not shown (narrow with --lines, --grep or --max)` : ""}`);
  if (s.text) console.log(s.text);
}

export {
  LOG_DEFAULT_LINES,
  LOG_MAX_LINES,
  readLog,
  parseLogArgs,
  logCommand
};
