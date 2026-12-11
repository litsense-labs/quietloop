// `quietloop mcp`: a small MCP server over stdio (newline-delimited JSON-RPC 2.0).
// Any MCP-capable agent can call the checks as tools. Each tool runs the quietloop CLI in a child process with a
// fixed argument list (no shell), in the directory the agent started the server in.
//
// What an agent can NOT do through these tools, on purpose: pin or unpin the check policy, import a claimed
// result, edit the config, or skip a mandatory check. Those are a person's decisions, made at a terminal.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { binPath, VERSION } from "./meta.js";
import { DETAILS, MAX_LINES, renderCompact, structured, type Detail } from "./render.js";
import { record } from "./stats.js";
import type { CheckJson } from "./gate.js";

// Names start with a letter or digit, so nothing can pass as a command-line option (e.g. "--force").
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_:.@/-]{0,79}$/;
const REF = /^[A-Za-z0-9_][A-Za-z0-9_./@^~-]{0,119}$/;
const RUN_ID = /^(last|\d{8}T\d{6}-[0-9a-f]{6})$/;
// A receipt file inside the repo: relative, no "..", no leading dash, ends in .json.
const RECEIPT_PATH = /^(?!-)(?!.*(^|[\\/])\.\.([\\/]|$))[A-Za-z0-9_][A-Za-z0-9_ ./\\-]{0,199}\.json$/;

type Json = Record<string, unknown>;
interface Tool { name: string; description: string; inputSchema: { type: "object"; properties: Record<string, Json>; required?: string[]; additionalProperties: false } }

const base = { type: "string", description: "Ref to compare with (default: the main branch)." };
const runId = { type: "string", description: '"last" (default) or a run id.' };
const changed = { type: "boolean", description: "Only what changed files touch." };
const detail = { type: "string", enum: [...DETAILS], description: "Reply size; default standard." };
const none = { type: "object" as const, properties: {}, additionalProperties: false as const };

export const TOOLS: Tool[] = [
  {
    name: "run_checks",
    description: "Run checks; jobs already green on identical inputs are skipped, only failures shown. changed=true while working, profile=full before finishing.",
    inputSchema: {
      type: "object",
      properties: {
        profile: { type: "string", description: "Workflow or job (default quick)." },
        gates: { type: "array", items: { type: "string" }, maxItems: 50, description: "Only these jobs." },
        changed,
        detail,
      },
      additionalProperties: false,
    },
  },
  {
    name: "run_workflow",
    description: "Run a named workflow. Mandatory jobs cannot be skipped.",
    inputSchema: { type: "object", properties: { workflow: { type: "string" }, changed, detail }, required: ["workflow"], additionalProperties: false },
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
        context: { type: "integer", description: "Lines around each match." },
      },
      required: ["job"],
      additionalProperties: false,
    },
  },
  {
    name: "detect_project",
    description: "Config, package manager, tools and adapters found.",
    inputSchema: none,
  },
  {
    name: "list_workflows",
    description: "Workflows and jobs in the config.",
    inputSchema: none,
  },
  {
    name: "validate_workflow",
    description: "Validate the config and its policy pin.",
    inputSchema: none,
  },
  {
    name: "get_execution_status",
    description: "State of a run and its jobs.",
    inputSchema: { type: "object", properties: { run: runId }, additionalProperties: false },
  },
  {
    name: "get_execution_report",
    description: "A run's jobs with attempts, time, tests, failure lines.",
    inputSchema: { type: "object", properties: { run: runId }, additionalProperties: false },
  },
  {
    name: "guard",
    description: "Changes that could make checks pass without fixing anything (deleted/skipped tests, weakened assertions).",
    inputSchema: { type: "object", properties: { base }, additionalProperties: false },
  },
  {
    name: "receipt",
    description: "Markdown evidence of what ran on exactly this code, with tamper findings. Not proof of correctness.",
    inputSchema: { type: "object", properties: { base, workflow: { type: "string" } }, additionalProperties: false },
  },
  {
    name: "verify_receipt",
    description: "Check a receipt file is for exactly this code.",
    inputSchema: { type: "object", properties: { file: { type: "string", description: "Repo-relative path." } }, required: ["file"], additionalProperties: false },
  },
  {
    name: "review_scope",
    description: "Write .claude/state/review.diff; say if review is needed.",
    inputSchema: { type: "object", properties: { base: { ...base, description: "Ref to compare with (default HEAD)." } }, additionalProperties: false },
  },
];

/** What tools/list sends. additionalProperties is dropped to save tokens; unknown arguments are still refused by cliArgs. */
const WIRE_TOOLS = TOOLS.map(({ inputSchema: { additionalProperties: _drop, ...schema }, ...t }) => ({ ...t, inputSchema: schema }));

const GREP_MAX = 200;
const LINES = /^\d{1,7}-\d{1,7}$/;
const int = (v: unknown, what: string, min: number, max: number): string => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new Error(`${what} must be a whole number from ${min} to ${max}`);
  return String(v);
};
/** The response profile asked for (default standard). Throws on anything else. */
export function detailOf(input: unknown): Detail {
  const v = (input as Json | undefined)?.detail;
  if (v === undefined) return "standard";
  if (typeof v !== "string" || !(DETAILS as readonly string[]).includes(v)) throw new Error(`detail must be one of: ${DETAILS.join(", ")}`);
  return v as Detail;
}

const plainName = (v: unknown, what: string): string => {
  if (typeof v !== "string" || !NAME.test(v)) throw new Error(`${what} must be a plain name`);
  return v;
};
const bool = (v: unknown, what: string): boolean => {
  if (v !== undefined && typeof v !== "boolean") throw new Error(`${what} must be true or false`);
  return v === true;
};

/** Tool arguments → CLI arguments. Throws on anything unexpected. */
export function cliArgs(name: unknown, input: unknown = {}): string[] {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`Unknown tool: ${String(name)}`);
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("arguments must be an object");
  const a = input as Json;
  const extra = Object.keys(a).filter((k) => !Object.hasOwn(tool.inputSchema.properties, k));
  if (extra.length) throw new Error(`Unknown argument(s): ${extra.join(", ")}`);
  for (const r of tool.inputSchema.required ?? []) if (a[r] === undefined) throw new Error(`${r} is required`);
  const withBase = (cmd: string[]) => {
    if (a.base === undefined) return cmd;
    if (typeof a.base !== "string" || !REF.test(a.base)) throw new Error("base must be a branch or commit name");
    return [...cmd, "--base", a.base];
  };
  const run = () => {
    if (a.run === undefined) return "last";
    if (typeof a.run !== "string" || !RUN_ID.test(a.run)) throw new Error('run must be a run id or "last"');
    return a.run;
  };
  const lines = (): string[] => {
    const n = MAX_LINES[detailOf(a)];
    return n === null ? [] : ["--max-lines", String(n)];
  };
  switch (tool.name) {
    case "run_checks": {
      const targets = a.gates !== undefined ? a.gates : a.profile !== undefined ? [a.profile] : [];
      if (!Array.isArray(targets) || targets.length > 50) throw new Error("gates must be a list of at most 50 names");
      targets.forEach((t) => plainName(t, "profile and gates"));
      return [...(targets as string[]), ...(bool(a.changed, "changed") ? ["--changed"] : []), ...lines()];
    }
    case "run_workflow": return ["run", plainName(a.workflow, "workflow"), ...(bool(a.changed, "changed") ? ["--changed"] : []), ...lines()];
    case "get_job_log": {
      const cmd = ["log", plainName(a.job, "job")];
      if (a.grep !== undefined) {
        if (typeof a.grep !== "string" || !a.grep.length || a.grep.length > GREP_MAX || /[\u0000-\u001f]/.test(a.grep)) throw new Error(`grep must be 1 to ${GREP_MAX} printable characters`);
        cmd.push("--grep", a.grep);
      }
      if (a.lines !== undefined) {
        if (typeof a.lines !== "string" || !LINES.test(a.lines)) throw new Error("lines must be a range like 40-80");
        cmd.push("--lines", a.lines);
      }
      if (a.tail !== undefined) cmd.push("--tail", int(a.tail, "tail", 1, 400));
      if (a.max !== undefined) cmd.push("--max", int(a.max, "max", 1, 400));
      if (a.context !== undefined) cmd.push("--context", int(a.context, "context", 0, 10));
      return cmd;
    }
    case "detect_project": return ["detect"];
    case "list_workflows": return ["workflows"];
    case "validate_workflow": return ["validate"];
    case "get_execution_status": return ["status", run(), "--brief"];
    case "get_execution_report": return ["status", run()];
    case "guard": return withBase(["guard"]);
    case "receipt": {
      const cmd = withBase(["receipt"]);
      return a.workflow === undefined ? cmd : [...cmd, "--workflow", plainName(a.workflow, "workflow")];
    }
    case "verify_receipt": {
      if (typeof a.file !== "string" || !RECEIPT_PATH.test(a.file) || /^[A-Za-z]:|^[\\/]/.test(a.file)) throw new Error("file must be a repo-relative path to a .json receipt");
      return ["verify-receipt", a.file];
    }
    case "review_scope": return withBase(["review-scope"]);
  }
  throw new Error(`Unknown tool: ${tool.name}`);
}

function runCli(args: string[], cwd: string, extraEnv: Record<string, string> = {}): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    // QUIETLOOP_MCP marks the child as agent-driven: commands that need a person (pinning) refuse.
    const child = spawn(process.execPath, [binPath(), ...args], { cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, QUIETLOOP_MCP: "1", ...extraEnv } });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
    child.on("error", (e) => resolve({ code: 2, out: e.message }));
  });
}

interface RpcMessage { jsonrpc?: unknown; id?: string | number | null; method?: unknown; params?: { protocolVersion?: unknown; name?: unknown; arguments?: unknown } }

/** One JSON-RPC message → the reply object (or null for notifications). */
export async function handle(msg: RpcMessage, cwd: string = process.cwd()): Promise<Json | null> {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: msg?.id ?? null, error: { code, message } });
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return fail(-32600, "Invalid request");
  const isNotification = msg.id === undefined;
  switch (msg.method) {
    case "initialize":
      return reply({
        protocolVersion: typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "quietloop", version: VERSION },
        instructions: "run_checks (changed=true while working, profile=full before finishing; detail=compact for the shortest reply). On a failure use get_job_log, not the log file. Never weaken tests to pass; guard lists such changes. Attach receipt output when handing over: evidence of what ran, not proof of correctness.",
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: WIRE_TOOLS });
    case "tools/call": {
      let args: string[];
      try { args = cliArgs(msg.params?.name, msg.params?.arguments ?? {}); } catch (e) { return reply({ content: [{ type: "text", text: (e as Error).message }], isError: true }); }
      const isRun = msg.params?.name === "run_checks" || msg.params?.name === "run_workflow";
      const resultFile = isRun ? path.join(tmpdir(), `quietloop-${randomBytes(8).toString("hex")}.json`) : null;
      const { code, out } = await runCli(args, cwd, resultFile ? { QUIETLOOP_RESULT_FILE: resultFile } : {});
      let json: CheckJson | null = null;
      if (resultFile) {
        try { json = JSON.parse(readFileSync(resultFile, "utf8")) as CheckJson; } catch { json = null; }
        rmSync(resultFile, { force: true });
      }
      // guard/receipt/validate exit 1 to report findings; that is a result, not a tool error.
      const isError = code === 2 || code === null || (code !== 0 && isRun && !/RESULT:/.test(out) && !json);
      const detail = detailOf(msg.params?.arguments);
      const text = json && detail === "compact" ? renderCompact(json) : out.trim() || `(exit ${code})`;
      const result: Json = { content: [{ type: "text", text }], isError };
      if (json && detail !== "standard") result.structuredContent = structured(json);
      if (json?.efficiency) {
        // The size of what this agent actually receives (not the CLI's own estimate), so reports can compare it with the raw output.
        const returned = Buffer.byteLength(JSON.stringify(result));
        const raw = json.efficiency.rawBytes;
        record({ kind: "mcp", tool: String(msg.params?.name), detail, rawBytes: raw, returnedBytes: returned, outcome: json.result, jobs: json.efficiency.jobs, secsAvoided: json.efficiency.secsAvoided });
      }
      return reply(result);
    }
    default:
      return isNotification ? null : fail(-32601, `Method not found: ${msg.method}`);
  }
}

export function serve(): void {
  const rl = createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    if (line.length > 1_000_000) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request too large" } }) + "\n"); return; }
    let msg: RpcMessage;
    try { msg = JSON.parse(line); } catch { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n"); return; }
    const res = await handle(msg);
    if (res) process.stdout.write(JSON.stringify(res) + "\n");
  });
}
