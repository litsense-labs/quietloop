// quietloop 0.11.1: built from src/ by scripts/build.mjs. Do not edit; edit src/ and run npm run build.
import { createRequire as __qlCreateRequire } from "node:module";
const require = __qlCreateRequire(import.meta.url);
import {
  DETAILS,
  MAX_LINES,
  renderCompact,
  structured
} from "./chunk-HYAQ2BFR.js";
import {
  VERSION,
  binPath
} from "./chunk-CZTQ3RNX.js";
import {
  record
} from "./chunk-TPHIYMZ7.js";

// src/mcp.ts
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
var NAME = /^[A-Za-z0-9_][A-Za-z0-9_:.@/-]{0,79}$/;
var REF = /^[A-Za-z0-9_][A-Za-z0-9_./@^~-]{0,119}$/;
var RUN_ID = /^(last|\d{8}T\d{6}-[0-9a-f]{6})$/;
var RECEIPT_PATH = /^(?!-)(?!.*(^|[\\/])\.\.([\\/]|$))[A-Za-z0-9_][A-Za-z0-9_ ./\\-]{0,199}\.json$/;
var base = { type: "string", description: "Ref to compare with (default: the main branch)." };
var runId = { type: "string", description: '"last" (default) or a run id.' };
var changed = { type: "boolean", description: "Only what changed files touch." };
var detail = { type: "string", enum: [...DETAILS], description: "Reply size; default standard." };
var none = { type: "object", properties: {}, additionalProperties: false };
var TOOLS = [
  {
    name: "run_checks",
    description: "Run checks; jobs already green on identical inputs are skipped, only failures shown. changed=true while working, profile=full before finishing.",
    inputSchema: {
      type: "object",
      properties: {
        profile: { type: "string", description: "Workflow or job (default quick)." },
        gates: { type: "array", items: { type: "string" }, maxItems: 50, description: "Only these jobs." },
        changed,
        detail
      },
      additionalProperties: false
    }
  },
  {
    name: "run_workflow",
    description: "Run a named workflow. Mandatory jobs cannot be skipped.",
    inputSchema: { type: "object", properties: { workflow: { type: "string" }, changed, detail }, required: ["workflow"], additionalProperties: false }
  },
  {
    name: "get_job_log",
    description: "Bounded slice of a job's full log (60 lines default, 400 max). Use instead of reading the log file.",
    inputSchema: {
      type: "object",
      properties: {
        job: { type: "string" },
        grep: { type: "string", description: "Case-insensitive text." },
        lines: { type: "string", description: "Range, e.g. 40-80." },
        tail: { type: "integer", description: "Last N lines." },
        max: { type: "integer" },
        context: { type: "integer", description: "Lines around each match." }
      },
      required: ["job"],
      additionalProperties: false
    }
  },
  {
    name: "detect_project",
    description: "Config, package manager, tools and adapters found.",
    inputSchema: none
  },
  {
    name: "list_workflows",
    description: "Workflows and jobs in the config.",
    inputSchema: none
  },
  {
    name: "validate_workflow",
    description: "Validate the config and its policy pin.",
    inputSchema: none
  },
  {
    name: "get_execution_status",
    description: "State of a run and its jobs.",
    inputSchema: { type: "object", properties: { run: runId }, additionalProperties: false }
  },
  {
    name: "get_execution_report",
    description: "A run's jobs with attempts, time, tests, failure lines.",
    inputSchema: { type: "object", properties: { run: runId }, additionalProperties: false }
  },
  {
    name: "guard",
    description: "Changes that could make checks pass without fixing anything (deleted/skipped tests, weakened assertions).",
    inputSchema: { type: "object", properties: { base }, additionalProperties: false }
  },
  {
    name: "receipt",
    description: "Markdown evidence of what ran on exactly this code, with tamper findings. Not proof of correctness.",
    inputSchema: { type: "object", properties: { base, workflow: { type: "string" } }, additionalProperties: false }
  },
  {
    name: "verify_receipt",
    description: "Check a receipt file is for exactly this code.",
    inputSchema: { type: "object", properties: { file: { type: "string", description: "Repo-relative path." } }, required: ["file"], additionalProperties: false }
  },
  {
    name: "review_scope",
    description: "Write .claude/state/review.diff; say if review is needed.",
    inputSchema: { type: "object", properties: { base: { ...base, description: "Ref to compare with (default HEAD)." } }, additionalProperties: false }
  }
];
var WIRE_TOOLS = TOOLS.map(({ inputSchema: { additionalProperties: _drop, ...schema }, ...t }) => ({ ...t, inputSchema: schema }));
var GREP_MAX = 200;
var LINES = /^\d{1,7}-\d{1,7}$/;
var int = (v, what, min, max) => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new Error(`${what} must be a whole number from ${min} to ${max}`);
  return String(v);
};
function detailOf(input) {
  const v = input?.detail;
  if (v === void 0) return "standard";
  if (typeof v !== "string" || !DETAILS.includes(v)) throw new Error(`detail must be one of: ${DETAILS.join(", ")}`);
  return v;
}
var plainName = (v, what) => {
  if (typeof v !== "string" || !NAME.test(v)) throw new Error(`${what} must be a plain name`);
  return v;
};
var bool = (v, what) => {
  if (v !== void 0 && typeof v !== "boolean") throw new Error(`${what} must be true or false`);
  return v === true;
};
function cliArgs(name, input = {}) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`Unknown tool: ${String(name)}`);
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("arguments must be an object");
  const a = input;
  const extra = Object.keys(a).filter((k) => !Object.hasOwn(tool.inputSchema.properties, k));
  if (extra.length) throw new Error(`Unknown argument(s): ${extra.join(", ")}`);
  for (const r of tool.inputSchema.required ?? []) if (a[r] === void 0) throw new Error(`${r} is required`);
  const withBase = (cmd) => {
    if (a.base === void 0) return cmd;
    if (typeof a.base !== "string" || !REF.test(a.base)) throw new Error("base must be a branch or commit name");
    return [...cmd, "--base", a.base];
  };
  const run = () => {
    if (a.run === void 0) return "last";
    if (typeof a.run !== "string" || !RUN_ID.test(a.run)) throw new Error('run must be a run id or "last"');
    return a.run;
  };
  const lines = () => {
    const n = MAX_LINES[detailOf(a)];
    return n === null ? [] : ["--max-lines", String(n)];
  };
  switch (tool.name) {
    case "run_checks": {
      const targets = a.gates !== void 0 ? a.gates : a.profile !== void 0 ? [a.profile] : [];
      if (!Array.isArray(targets) || targets.length > 50) throw new Error("gates must be a list of at most 50 names");
      targets.forEach((t) => plainName(t, "profile and gates"));
      return [...targets, ...bool(a.changed, "changed") ? ["--changed"] : [], ...lines()];
    }
    case "run_workflow":
      return ["run", plainName(a.workflow, "workflow"), ...bool(a.changed, "changed") ? ["--changed"] : [], ...lines()];
    case "get_job_log": {
      const cmd = ["log", plainName(a.job, "job")];
      if (a.grep !== void 0) {
        if (typeof a.grep !== "string" || !a.grep.length || a.grep.length > GREP_MAX || /[\u0000-\u001f]/.test(a.grep)) throw new Error(`grep must be 1 to ${GREP_MAX} printable characters`);
        cmd.push("--grep", a.grep);
      }
      if (a.lines !== void 0) {
        if (typeof a.lines !== "string" || !LINES.test(a.lines)) throw new Error("lines must be a range like 40-80");
        cmd.push("--lines", a.lines);
      }
      if (a.tail !== void 0) cmd.push("--tail", int(a.tail, "tail", 1, 400));
      if (a.max !== void 0) cmd.push("--max", int(a.max, "max", 1, 400));
      if (a.context !== void 0) cmd.push("--context", int(a.context, "context", 0, 10));
      return cmd;
    }
    case "detect_project":
      return ["detect"];
    case "list_workflows":
      return ["workflows"];
    case "validate_workflow":
      return ["validate"];
    case "get_execution_status":
      return ["status", run(), "--brief"];
    case "get_execution_report":
      return ["status", run()];
    case "guard":
      return withBase(["guard"]);
    case "receipt": {
      const cmd = withBase(["receipt"]);
      return a.workflow === void 0 ? cmd : [...cmd, "--workflow", plainName(a.workflow, "workflow")];
    }
    case "verify_receipt": {
      if (typeof a.file !== "string" || !RECEIPT_PATH.test(a.file) || /^[A-Za-z]:|^[\\/]/.test(a.file)) throw new Error("file must be a repo-relative path to a .json receipt");
      return ["verify-receipt", a.file];
    }
    case "review_scope":
      return withBase(["review-scope"]);
  }
  throw new Error(`Unknown tool: ${tool.name}`);
}
function runCli(args, cwd, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [binPath(), ...args], { cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, QUIETLOOP_MCP: "1", ...extraEnv } });
    let out = "";
    child.stdout.on("data", (d) => out += d);
    child.stderr.on("data", (d) => out += d);
    child.on("close", (code) => resolve({ code, out }));
    child.on("error", (e) => resolve({ code: 2, out: e.message }));
  });
}
async function handle(msg, cwd = process.cwd()) {
  const reply = (result) => ({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code, message) => ({ jsonrpc: "2.0", id: msg?.id ?? null, error: { code, message } });
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return fail(-32600, "Invalid request");
  const isNotification = msg.id === void 0;
  switch (msg.method) {
    case "initialize":
      return reply({
        protocolVersion: typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "quietloop", version: VERSION },
        instructions: "run_checks (changed=true while working, profile=full before finishing; detail=compact for the shortest reply). On a failure use get_job_log, not the log file. Never weaken tests to pass; guard lists such changes. Attach receipt output when handing over: evidence of what ran, not proof of correctness."
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: WIRE_TOOLS });
    case "tools/call": {
      let args;
      try {
        args = cliArgs(msg.params?.name, msg.params?.arguments ?? {});
      } catch (e) {
        return reply({ content: [{ type: "text", text: e.message }], isError: true });
      }
      const isRun = msg.params?.name === "run_checks" || msg.params?.name === "run_workflow";
      const resultFile = isRun ? path.join(tmpdir(), `quietloop-${randomBytes(8).toString("hex")}.json`) : null;
      const { code, out } = await runCli(args, cwd, resultFile ? { QUIETLOOP_RESULT_FILE: resultFile } : {});
      let json = null;
      if (resultFile) {
        try {
          json = JSON.parse(readFileSync(resultFile, "utf8"));
        } catch {
          json = null;
        }
        rmSync(resultFile, { force: true });
      }
      const isError = code === 2 || code === null || code !== 0 && isRun && !/RESULT:/.test(out) && !json;
      const detail2 = detailOf(msg.params?.arguments);
      const text = json && detail2 === "compact" ? renderCompact(json) : out.trim() || `(exit ${code})`;
      const result = { content: [{ type: "text", text }], isError };
      if (json && detail2 !== "standard") result.structuredContent = structured(json);
      if (json?.efficiency) {
        const returned = Buffer.byteLength(JSON.stringify(result));
        const raw = json.efficiency.rawBytes;
        record({ kind: "mcp", tool: String(msg.params?.name), detail: detail2, rawBytes: raw, returnedBytes: returned, outcome: json.result, jobs: json.efficiency.jobs, secsAvoided: json.efficiency.secsAvoided });
      }
      return reply(result);
    }
    default:
      return isNotification ? null : fail(-32601, `Method not found: ${msg.method}`);
  }
}
function serve() {
  const rl = createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    if (line.length > 1e6) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request too large" } }) + "\n");
      return;
    }
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n");
      return;
    }
    const res = await handle(msg);
    if (res) process.stdout.write(JSON.stringify(res) + "\n");
  });
}

export {
  TOOLS,
  detailOf,
  cliArgs,
  handle,
  serve
};
