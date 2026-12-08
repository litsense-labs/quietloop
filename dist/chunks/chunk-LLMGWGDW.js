// quietloop 0.9.0: built from src/ by scripts/build.mjs. Do not edit; edit src/ and run npm run build.
import { createRequire as __qlCreateRequire } from "node:module";
const require = __qlCreateRequire(import.meta.url);
import {
  VERSION,
  binPath
} from "./chunk-UI3MV2WT.js";

// src/mcp.ts
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
var NAME = /^[A-Za-z0-9_][A-Za-z0-9_:.@/-]{0,79}$/;
var REF = /^[A-Za-z0-9_][A-Za-z0-9_./@^~-]{0,119}$/;
var RUN_ID = /^(last|\d{8}T\d{6}-[0-9a-f]{6})$/;
var RECEIPT_PATH = /^(?!-)(?!.*(^|[\\/])\.\.([\\/]|$))[A-Za-z0-9_][A-Za-z0-9_ ./\\-]{0,199}\.json$/;
var base = { type: "string", description: "Branch or commit to compare against (default: HEAD, the uncommitted changes)." };
var runId = { type: "string", description: 'A run id from run_workflow or list output, or "last" (default).' };
var changed = { type: "boolean", description: "Only what the changed files touch (related tests, lint on changed files)." };
var none = { type: "object", properties: {}, additionalProperties: false };
var TOOLS = [
  {
    name: "run_checks",
    description: `Run the repo's checks (type-check, lint, tests, build). Checks that already passed on exactly the same inputs are skipped; only failing lines are returned. Use changed=true while working and profile="full" before finishing.`,
    inputSchema: {
      type: "object",
      properties: {
        profile: { type: "string", description: "Workflow or job name, e.g. quick or full (default quick)." },
        gates: { type: "array", items: { type: "string" }, maxItems: 50, description: "Run only these jobs instead of a workflow." },
        changed
      },
      additionalProperties: false
    }
  },
  {
    name: "run_workflow",
    description: "Run one named workflow from the repo's config and return its result and run id. Mandatory jobs always run; there is no way to skip them from here.",
    inputSchema: { type: "object", properties: { workflow: { type: "string", description: "Workflow name (see list_workflows)." }, changed }, required: ["workflow"], additionalProperties: false }
  },
  {
    name: "detect_project",
    description: "What quietloop sees in this repo: config file, package manager, test and build tools installed, and which adapters can run.",
    inputSchema: none
  },
  {
    name: "list_workflows",
    description: "The workflows and jobs in the repo's config, with each job's adapter or command, needs, timeout and whether it is mandatory.",
    inputSchema: none
  },
  {
    name: "validate_workflow",
    description: "Validate the repo's check config (quietloop.yml or .claude/gates.json) and say whether its policy matches the pin a person set.",
    inputSchema: none
  },
  {
    name: "get_execution_status",
    description: "State of a run (RUNNING, SUCCEEDED, FAILED, CANCELLED, INTERRUPTED...) and of each job in it.",
    inputSchema: { type: "object", properties: { run: runId }, additionalProperties: false }
  },
  {
    name: "get_execution_report",
    description: "A run's full report: each job's state, attempts, time, test counts and failure lines.",
    inputSchema: { type: "object", properties: { run: runId }, additionalProperties: false }
  },
  {
    name: "guard",
    description: "List changes that can make checks pass without fixing anything: deleted or skipped tests, removed assertions, changed expected values, silenced lint/type checks, weakened check settings.",
    inputSchema: { type: "object", properties: { base }, additionalProperties: false }
  },
  {
    name: "receipt",
    description: "Evidence of what ran and passed on exactly this code (observed by quietloop or claimed from elsewhere), with tamper findings, as markdown for a summary or pull request. Not proof that the code is correct.",
    inputSchema: { type: "object", properties: { base, workflow: { type: "string", description: "Workflow the receipt covers (default full, else every job)." } }, additionalProperties: false }
  },
  {
    name: "verify_receipt",
    description: "Check that a receipt JSON file in this repo was made for exactly this code.",
    inputSchema: { type: "object", properties: { file: { type: "string", description: "Repo-relative path of the receipt JSON." } }, required: ["file"], additionalProperties: false }
  },
  {
    name: "review_scope",
    description: "Write .claude/state/review.diff and say whether a review is needed (risky paths changed).",
    inputSchema: { type: "object", properties: { base }, additionalProperties: false }
  }
];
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
  switch (tool.name) {
    case "run_checks": {
      const targets = a.gates !== void 0 ? a.gates : a.profile !== void 0 ? [a.profile] : [];
      if (!Array.isArray(targets) || targets.length > 50) throw new Error("gates must be a list of at most 50 names");
      targets.forEach((t) => plainName(t, "profile and gates"));
      return [...targets, ...bool(a.changed, "changed") ? ["--changed"] : []];
    }
    case "run_workflow":
      return ["run", plainName(a.workflow, "workflow"), ...bool(a.changed, "changed") ? ["--changed"] : []];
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
function runCli(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [binPath(), ...args], { cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, QUIETLOOP_MCP: "1" } });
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
        instructions: "Run checks with run_checks (changed=true while working, profile=full before finishing) or run_workflow. Never weaken tests to pass; guard lists such changes. Include receipt output when handing work over; it is evidence of what ran, not proof of correctness."
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      let args;
      try {
        args = cliArgs(msg.params?.name, msg.params?.arguments ?? {});
      } catch (e) {
        return reply({ content: [{ type: "text", text: e.message }], isError: true });
      }
      const { code, out } = await runCli(args, cwd);
      const isRun = msg.params?.name === "run_checks" || msg.params?.name === "run_workflow";
      const isError = code === 2 || code === null || code !== 0 && isRun && !/RESULT:/.test(out);
      return reply({ content: [{ type: "text", text: out.trim() || `(exit ${code})` }], isError });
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
  cliArgs,
  handle,
  serve
};
