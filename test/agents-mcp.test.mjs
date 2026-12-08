// Any agent: rules in AGENTS.md / CLAUDE.md, and the stdio MCP server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withRules, writeAgentRules, AGENT_RULES } from "../dist/agents.js";
import { cliArgs, handle, TOOLS } from "../dist/mcp.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "quietloop.mjs");
const tmp = () => mkdtempSync(path.join(tmpdir(), "ql-agents-"));

test("rules block: added once, replaced in place, nothing else touched", () => {
  const added = withRules("# My repo\n\nOwn rules.\n");
  assert.ok(added.startsWith("# My repo\n\nOwn rules.\n\n<!-- quietloop:start -->"));
  assert.equal(withRules(added), null, "running again changes nothing");
  const old = added.replace(AGENT_RULES, "<!-- quietloop:start -->\nold text\n<!-- quietloop:end -->") + "\nAfter.\n";
  const replaced = withRules(old);
  assert.ok(replaced.includes(AGENT_RULES) && !replaced.includes("old text") && replaced.endsWith("\nAfter.\n"));
});

test("init --agents: AGENTS.md created; CLAUDE.md gets the block unless it imports AGENTS.md", () => {
  const dir = tmp();
  try {
    writeFileSync(path.join(dir, "CLAUDE.md"), "# Claude\n");
    assert.deepEqual(writeAgentRules(dir), ["created AGENTS.md", "updated CLAUDE.md"]);
    assert.deepEqual(writeAgentRules(dir), []);
    const dir2 = tmp();
    writeFileSync(path.join(dir2, "CLAUDE.md"), "@AGENTS.md\n");
    assert.deepEqual(writeAgentRules(dir2), ["created AGENTS.md"]);
    assert.equal(readFileSync(path.join(dir2, "CLAUDE.md"), "utf8"), "@AGENTS.md\n");
    rmSync(dir2, { recursive: true, force: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("init --agents through the CLI, in a repo with a config", () => {
  const dir = tmp();
  try {
    spawnSync("git", ["init", "-q"], { cwd: dir });
    mkdirSync(path.join(dir, ".claude"));
    writeFileSync(path.join(dir, ".claude", "gates.json"), "{}");
    const r = spawnSync(process.execPath, [BIN, "init", "--agents"], { cwd: dir, encoding: "utf8", env: { ...process.env, DO_NOT_TRACK: "1" } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /created AGENTS\.md/);
    assert.ok(existsSync(path.join(dir, "AGENTS.md")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("MCP tool arguments: only plain names, never options or unknown fields", () => {
  assert.deepEqual(cliArgs("run_checks", {}), []);
  assert.deepEqual(cliArgs("run_checks", { profile: "full" }), ["full"]);
  assert.deepEqual(cliArgs("run_checks", { gates: ["lint", "test"], changed: true }), ["lint", "test", "--changed"]);
  assert.deepEqual(cliArgs("receipt", { base: "origin/main" }), ["receipt", "--base", "origin/main"]);
  for (const bad of [{ profile: "--force" }, { gates: ["lint", "-x"] }, { profile: "a b" }, { changed: "yes" }, { nope: 1 }]) {
    assert.throws(() => cliArgs("run_checks", bad), undefined, JSON.stringify(bad));
  }
  assert.throws(() => cliArgs("guard", { base: "--output=/tmp/x" }));
  assert.throws(() => cliArgs("rm_rf", {}));
});

test("MCP protocol: initialize, tools/list, errors", async () => {
  const init = await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  assert.equal(init.result.serverInfo.name, "quietloop");
  assert.deepEqual(init.result.capabilities, { tools: {} });
  assert.deepEqual((await handle({ jsonrpc: "2.0", id: 2, method: "tools/list" })).result.tools.map((t) => t.name), TOOLS.map((t) => t.name));
  assert.equal(await handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  assert.equal((await handle({ jsonrpc: "2.0", id: 3, method: "nope" })).error.code, -32601);
  assert.equal((await handle({ id: 4, method: "ping" })).error.code, -32600);
  const bad = await handle({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "run_checks", arguments: { profile: "--force" } } });
  assert.equal(bad.result.isError, true);
});

test("MCP over stdio: a tool call runs the CLI in the server's directory", async () => {
  const dir = tmp();
  try {
    spawnSync("git", ["init", "-q"], { cwd: dir });
    spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: dir });
    const child = spawn(process.execPath, [BIN, "mcp"], { cwd: dir, env: { ...process.env, DO_NOT_TRACK: "1" } });
    const replies = [];
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) { replies.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
    });
    child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"guard","arguments":{}}}\n');
    child.stdin.write("not json\n");
    for (let t = 0; t < 100 && replies.length < 2; t++) await new Promise((r) => setTimeout(r, 100));
    const exited = new Promise((r) => child.on("exit", r));
    child.stdin.end(); // the server stops when stdin closes
    await exited; // Windows keeps the folder locked until the process is gone
    const call = replies.find((r) => r.id === 1);
    assert.match(call.result.content[0].text, /no test or check tampering found/);
    assert.equal(replies.find((r) => r.id === null).error.code, -32700);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
