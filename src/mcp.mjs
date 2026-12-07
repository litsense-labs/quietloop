// `quietloop mcp`: a tiny MCP server over stdio (newline-delimited JSON-RPC 2.0), no dependencies.
// Any MCP-capable agent can call the checks as tools. Each tool runs the quietloop CLI in a child
// process with a fixed argument list (no shell), in the directory the agent started the server in.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../bin/quietloop.mjs", import.meta.url));
const VERSION = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")).version;
// Names start with a letter or digit, so nothing can pass as a command-line option (e.g. "--force").
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_:.@/-]{0,79}$/;
const REF = /^[A-Za-z0-9_][A-Za-z0-9_./@^~-]{0,119}$/;

const base = { type: "string", description: "Branch or commit to compare against (default: HEAD, the uncommitted changes)." };
export const TOOLS = [
  {
    name: "run_checks",
    description: "Run the repo's checks (type-check, lint, tests, build). Checks that already passed on exactly the same inputs are skipped; only failing lines are returned. Use changed=true while working and profile=\"full\" before finishing.",
    inputSchema: {
      type: "object",
      properties: {
        profile: { type: "string", description: "Profile or gate name, e.g. quick or full (default quick)." },
        gates: { type: "array", items: { type: "string" }, description: "Run only these gates instead of a profile." },
        changed: { type: "boolean", description: "Only what the changed files touch (related tests, lint on changed files)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "guard",
    description: "List changes that can make checks pass without fixing anything: deleted or skipped tests, removed assertions, changed expected values, silenced lint/type checks, weakened check settings.",
    inputSchema: { type: "object", properties: { base }, additionalProperties: false },
  },
  {
    name: "receipt",
    description: "Proof of what passed on exactly this code, with tamper findings, as markdown for a summary or pull request.",
    inputSchema: { type: "object", properties: { base }, additionalProperties: false },
  },
  {
    name: "review_scope",
    description: "Write .claude/state/review.diff and say whether a review is needed (risky paths changed).",
    inputSchema: { type: "object", properties: { base }, additionalProperties: false },
  },
];

/** Tool arguments → CLI arguments. Throws on anything unexpected. */
export function cliArgs(name, input = {}) {
  const extra = Object.keys(input).filter((k) => !TOOLS.find((t) => t.name === name)?.inputSchema.properties[k]);
  if (extra.length) throw new Error(`Unknown argument(s): ${extra.join(", ")}`);
  const withBase = (cmd) => {
    if (input.base === undefined) return cmd;
    if (typeof input.base !== "string" || !REF.test(input.base)) throw new Error("base must be a branch or commit name");
    return [...cmd, "--base", input.base];
  };
  if (name === "run_checks") {
    const targets = input.gates ?? (input.profile !== undefined ? [input.profile] : []);
    if (!Array.isArray(targets) || targets.some((t) => typeof t !== "string" || !NAME.test(t))) throw new Error("profile and gates must be plain names");
    if (input.changed !== undefined && typeof input.changed !== "boolean") throw new Error("changed must be true or false");
    return [...targets, ...(input.changed ? ["--changed"] : [])];
  }
  if (name === "guard") return withBase(["guard"]);
  if (name === "receipt") return withBase(["receipt"]);
  if (name === "review_scope") return withBase(["review-scope"]);
  throw new Error(`Unknown tool: ${name}`);
}

function runCli(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, stdio: ["ignore", "pipe", "pipe"], env: process.env });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
    child.on("error", (e) => resolve({ code: 2, out: e.message }));
  });
}

/** One JSON-RPC message → the reply object (or null for notifications). */
export async function handle(msg, cwd = process.cwd()) {
  const reply = (result) => ({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code, message) => ({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } });
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return fail(-32600, "Invalid request");
  const isNotification = msg.id === undefined;
  switch (msg.method) {
    case "initialize":
      return reply({
        protocolVersion: typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "quietloop", version: VERSION },
        instructions: "Run checks with run_checks (changed=true while working, profile=full before finishing). Never weaken tests to pass; guard lists such changes. Include receipt output when handing work over.",
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS });
    case "tools/call": {
      let args;
      try { args = cliArgs(msg.params?.name, msg.params?.arguments ?? {}); } catch (e) { return reply({ content: [{ type: "text", text: e.message }], isError: true }); }
      const { code, out } = await runCli(args, cwd);
      // guard/receipt exit 1 to report findings; that is a result, not a tool error.
      const isError = code === 2 || (code !== 0 && msg.params.name === "run_checks" && !/RESULT:/.test(out));
      return reply({ content: [{ type: "text", text: out.trim() || `(exit ${code})` }], isError });
    }
    default:
      return isNotification ? null : fail(-32601, `Method not found: ${msg.method}`);
  }
}

export function serve() {
  const rl = createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n"); return; }
    const res = await handle(msg);
    if (res) process.stdout.write(JSON.stringify(res) + "\n");
  });
}
