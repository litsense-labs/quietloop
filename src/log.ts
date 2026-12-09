// `quietloop log <job>`: a bounded slice of a job's full log, so an agent that needs more than the failure summary
// can ask for exactly the lines it needs instead of reading a whole log file. Logs are local, already redacted when
// written, and read only from this repo's state directory.
//   quietloop log <job> [--grep <text>] [--lines <a-b>] [--tail <n>] [--max <n>] [--context <n>] [--json]
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { stateDir } from "./gate.js";

const JOB = /^[A-Za-z0-9_][A-Za-z0-9_.@:-]{0,79}$/;
export const LOG_DEFAULT_LINES = 60;
export const LOG_MAX_LINES = 400;
const LINE_CHARS = 300;

export interface LogSlice {
  job: string;
  file: string;
  totalLines: number;
  /** 1-based line numbers of the lines returned, in order. */
  returned: number[];
  text: string;
  matches?: number;
  /** Lines that matched or fell in range but were left out by the cap. */
  hidden: number;
  truncated: boolean;
}

export interface LogQuery { grep?: string; from?: number; to?: number; tail?: number; max?: number; context?: number }

/** Reads a slice of the job's log. Throws a plain Error for anything unexpected (bad name, no log). */
export function readLog(root: string, job: string, q: LogQuery = {}): LogSlice {
  if (!JOB.test(job)) throw new Error("job must be a plain job name");
  const dir = path.resolve(stateDir(root), "logs");
  const file = path.resolve(dir, `${job.replace("@", "-").replace(/:/g, "_")}.log`);
  if (path.dirname(file) !== dir) throw new Error("job must be a plain job name");
  if (!existsSync(file)) throw new Error(`No log for ${job}. Run the check first (quietloop run ${job}).`);
  const all = readFileSync(file, "utf8").split(/\r?\n/);
  if (all.at(-1) === "") all.pop();
  const max = Math.min(Math.max(1, Math.floor(q.max ?? LOG_DEFAULT_LINES)), LOG_MAX_LINES);
  const ctx = Math.min(Math.max(0, Math.floor(q.context ?? 0)), 10);
  let wanted: number[];
  let matches: number | undefined;
  if (q.grep !== undefined) {
    if (!q.grep.length || q.grep.length > 200) throw new Error("grep must be 1 to 200 characters");
    const needle = q.grep.toLowerCase();
    const hit = all.flatMap((l, i) => (l.toLowerCase().includes(needle) ? [i] : []));
    matches = hit.length;
    const set = new Set<number>();
    for (const i of hit) for (let k = Math.max(0, i - ctx); k <= Math.min(all.length - 1, i + ctx); k++) set.add(k);
    wanted = [...set].sort((a, b) => a - b);
  } else if (q.tail !== undefined) {
    const n = Math.min(Math.max(1, Math.floor(q.tail)), LOG_MAX_LINES);
    wanted = all.map((_, i) => i).slice(-n);
  } else {
    // No range given: everything from the start, so "N more not shown" tells the truth about the rest of the log.
    const from = Math.max(1, Math.floor(q.from ?? 1));
    const to = Math.min(all.length, Math.floor(q.to ?? all.length));
    wanted = [];
    for (let i = from; i <= to; i++) wanted.push(i - 1);
  }
  const shown = wanted.slice(0, max);
  const text = shown.map((i) => `${i + 1}: ${all[i].length > LINE_CHARS ? `${all[i].slice(0, LINE_CHARS)} …` : all[i]}`).join("\n");
  return { job, file: path.relative(root, file).replace(/\\/g, "/"), totalLines: all.length, returned: shown.map((i) => i + 1), text, ...(matches !== undefined ? { matches } : {}), hidden: wanted.length - shown.length, truncated: wanted.length > shown.length };
}

const num = (v: string | undefined, what: string): number => {
  const n = Number(v);
  if (!v || !Number.isInteger(n) || n < 0) throw new Error(`${what} needs a whole number`);
  return n;
};

export function parseLogArgs(args: string[]): { job: string; q: LogQuery; json: boolean } {
  let job = ""; const q: LogQuery = {}; let json = false;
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
      q.from = Number(m[1]); q.to = Number(m[2]);
    } else if (a.startsWith("--")) throw new Error(`Unknown option ${a}`);
    else if (!job) job = a;
    else throw new Error("Give one job name");
  }
  if (!job) throw new Error("Use: quietloop log <job> [--grep <text>] [--lines a-b] [--tail n] [--max n] [--context n] [--json]");
  return { job, q, json };
}

export function logCommand(root: string, args: string[]): void {
  const { job, q, json } = parseLogArgs(args);
  const s = readLog(root, job, q);
  if (json) { console.log(JSON.stringify(s, null, 2)); return; }
  console.log(`${s.file}: ${s.returned.length} of ${s.totalLines} line(s)${s.matches !== undefined ? `, ${s.matches} match(es)` : ""}${s.truncated ? `, ${s.hidden} more not shown (narrow with --lines, --grep or --max)` : ""}`);
  if (s.text) console.log(s.text);
}
