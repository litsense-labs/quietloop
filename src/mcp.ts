// `quietloop mcp`: a small MCP server over stdio (newline-delimited JSON-RPC 2.0).
// Any MCP-capable agent can call the checks as tools. Each tool runs the quietloop CLI in a child process with a
// fixed argument list (no shell), in the directory the agent started the server in.
//
// What an agent can NOT do through these tools, on purpose: pin or unpin the check policy, import a claimed
// result, edit the config, or skip a mandatory check. Those are a person's decisions, made at a terminal.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { binPath, VERSION } from "./meta.js";

// Names start with a letter or digit, so nothing can pass as a command-line option (e.g. "--force").
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_:.@/-]{0,79}$/;
const REF = /^[A-Za-z0-9_][A-Za-z0-9_./@^~-]{0,119}$/;
const RUN_ID = /^(last|\d{8}T\d{6}-[0-9a-f]{6})$/;
// A receipt file inside the repo: relative, no "..", no leading dash, ends in .json.
const RECEIPT_PATH = /^(?!-)(?!.*(^|[\\/])\.\.([\\/]|$))[A-Za-z0-9_][A-Za-z0-9_ ./\\-]{0,199}\.json$/;

type Json = Record<string, unknown>;
interface Tool { name: string; description: string; inputSchema: { type: "object"; properties: Record<string, Json>; required?: string[]; additionalProperties: false } }

const base = { type: "string", description: "Branch or commit to compare against (default: HEAD, the uncommitted changes)." };
const runId = { type: "string", description: 'A run id from run_workflow or list output, or "last" (default).' };
const changed = { type: "boolean", description: "Only what the changed files touch (related tests, lint on changed files)." };
const none = { type: "object" as const, properties: {}, additionalProperties: false as const };

export const TOOLS: Tool[] = [
  {
    name: "run_checks",
    description: "Run the repo's checks (type-check, lint, tests, build). Checks that already passed on exactly the same inputs are skipped; only failing lines are returned. Use changed=true while working and profile=\"full\" before finishing.",
    inputSchema: {
      type: "object",
      properties: {
        profile: { type: "string", description: "Workflow or job name, e.g. quick or full (default quick)." },
        gates: { type: "array", items: { type: "string" }, maxItems: 50, description: "Run only these jobs instead of a workflow." },
        changed,
      },
      additionalProperties: false,
    },
  },
  {
    name: "run_workflow",
    description: "Run one named workflow from the repo's config and return its result and run id. Mandatory jobs always run; there is no way to skip them from here.",
    inputSchema: { type: "object", properties: { workflow: { type: "string", description: "Workflow name (see list_workflows)." }, changed }, required: ["workflow"], additionalProperties: false },
  },
  {
    name: "detect_project",
    description: "What quietloop sees in this repo: config file, package manager, test and build tools installed, and which adapters can run.",
    inputSchema: none,
  },
  {
    name: "list_workflows",
    description: "The workflows and jobs in the repo's config, with each job's adapter or command, needs, timeout and whether it is mandatory.",
    inputSchema: none,
  },
  {
    name: "validate_workflow",
    description: "Validate the repo's check config (quietloop.yml or .claude/gates.json) and say whether its policy matches the pin a person set.",
    inputSchema: none,
  },
  {
    name: "get_execution_status",
    description: "State of a run (RUNNING, SUCCEEDED, FAILED, CANCELLED, INTERRUPTED...) and of each job in it.",
    inputSchema: { type: "object", properties: { run: runId }, additionalProperties: false },
  },
  {
    name: "get_execution_report",
    description: "A run's full report: each job's state, attempts, time, test counts and failure lines.",
    inputSchema: { type: "object", properties: { run: runId }, additionalProperties: false },
  },
  {
    name: "guard",
    description: "List changes that can make checks pass without fixing anything: deleted or skipped tests, removed assertions, changed expected values, silenced lint/type checks, weakened check settings.",
    inputSchema: { type: "object", properties: { base }, additionalProperties: false },
  },
  {
    name: "receipt",
    description: "Evidence of what ran and passed on exactly this code (observed by quietloop or claimed from elsewhere), with tamper findings, as markdown for a summary or pull request. Not proof that the code is correct.",
    inputSchema: { type: "object", properties: { base, workflow: { type: "string", description: "Workflow the receipt covers (default full, else every job)." } }, additionalProperties: false },
  },
  {
    name: "verify_receipt",
    description: "Check that a receipt JSON file in this repo was made for exactly this code.",
    inputSchema: { type: "object", properties: { file: { type: "string", description: "Repo-relative path of the receipt JSON." } }, required: ["file"], additionalProperties: false },
  },
  {
    name: "review_scope",
    description: "Write .claude/state/review.diff and say whether a review is needed (risky paths changed).",
    inputSchema: { type: "object", properties: { base }, additionalProperties: false },
  },
];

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
  switch (tool.name) {
    case "run_checks": {
      const targets = a.gates !== undefined ? a.gates : a.profile !== undefined ? [a.profile] : [];
      if (!Array.isArray(targets) || targets.length > 50) throw new Error("gates must be a list of at most 50 names");
      targets.forEach((t) => plainName(t, "profile and gates"));
      return [...(targets as string[]), ...(bool(a.changed, "changed") ? ["--changed"] : [])];
    }
    case "run_workflow": return ["run", plainName(a.workflow, "workflow"), ...(bool(a.changed, "changed") ? ["--changed"] : [])];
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

function runCli(args: string[], cwd: string): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    // QUIETLOOP_MCP marks the child as agent-driven: commands that need a person (pinning) refuse.
    const child = spawn(process.execPath, [binPath(), ...args], { cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, QUIETLOOP_MCP: "1" } });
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
        instructions: "Run checks with run_checks (changed=true while working, profile=full before finishing) or run_workflow. Never weaken tests to pass; guard lists such changes. Include receipt output when handing work over; it is evidence of what ran, not proof of correctness.",
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      let args: string[];
      try { args = cliArgs(msg.params?.name, msg.params?.arguments ?? {}); } catch (e) { return reply({ content: [{ type: "text", text: (e as Error).message }], isError: true }); }
      const { code, out } = await runCli(args, cwd);
      // guard/receipt/validate exit 1 to report findings; that is a result, not a tool error.
      const isRun = msg.params?.name === "run_checks" || msg.params?.name === "run_workflow";
      const isError = code === 2 || code === null || (code !== 0 && isRun && !/RESULT:/.test(out));
      return reply({ content: [{ type: "text", text: out.trim() || `(exit ${code})` }], isError });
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
