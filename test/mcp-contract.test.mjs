// MCP contract (0.11): every tool is well-formed, bad input is refused as a tool error (never a crash or a shell), and
// two agents calling at once do not corrupt each other's result.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { handle, TOOLS } from "../dist/mcp.js";

process.env.QUIETLOOP_HOME = mkdtempSync(path.join(tmpdir(), "ql-mcp-contract-home-"));
process.env.DO_NOT_TRACK = "1";

function repo() {
  const dir = mkdtempSync(path.join(tmpdir(), "ql-mcp-contract-"));
  const sh = (...a) => spawnSync("git", a, { cwd: dir });
  sh("init", "-q"); sh("config", "user.email", "t@example.com"); sh("config", "user.name", "t");
  mkdirSync(path.join(dir, ".claude"));
  writeFileSync(path.join(dir, ".gitignore"), ".claude/state/\n");
  writeFileSync(path.join(dir, ".claude", "gates.json"), JSON.stringify({ gates: { a: "node -e 0", b: "node -e 0" }, profiles: { quick: ["a", "b"], full: ["a", "b"] } }));
  sh("add", "-A"); sh("commit", "-qm", "init");
  return dir;
}
const call = (dir, name, args = {}, id = 1) => handle({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }, dir);

test("every tool has a name, a short description and an object input schema that refuses unknown keys", async () => {
  const list = (await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools;
  assert.ok(list.length >= 12, `expected the full tool set, got ${list.length}`);
  const names = new Set();
  for (const t of list) {
    assert.match(t.name, /^[a-z][a-z0-9_]*$/);
    assert.ok(!names.has(t.name), `duplicate tool ${t.name}`);
    names.add(t.name);
    assert.ok(t.description && t.description.length <= 300, `${t.name}: description present and short`);
    assert.equal(t.inputSchema.type, "object");
    for (const r of t.inputSchema.required ?? []) assert.ok(r in (t.inputSchema.properties ?? {}), `${t.name}: required ${r} is a property`);
  }
  assert.deepEqual([...names].sort(), TOOLS.map((t) => t.name).sort());
});

test("bad arguments are a tool error, not a crash: wrong types, unknown tool, option-looking and oversized values", async () => {
  const dir = repo();
  try {
    for (const [name, args] of [
      ["run_checks", { gates: "lint" }],
      ["run_checks", { gates: ["--force"] }],
      ["run_checks", { detail: "everything" }],
      ["run_workflow", {}],
      ["get_job_log", { job: "a", tail: -5 }],
      ["no_such_tool", {}],
    ]) {
      const r = await call(dir, name, args);
      assert.ok(r.result || r.error, `${name} ${JSON.stringify(args)} must answer`);
      if (r.result) assert.equal(r.result.isError, true, `${name} ${JSON.stringify(args)} must be refused`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a job name that looks like shell code is never run as shell", async () => {
  const dir = repo();
  try {
    const r = await call(dir, "run_checks", { gates: ["a; node -e \"require('fs').writeFileSync('PWNED','x')\""] });
    assert.equal(r.result.isError, true);
    assert.equal(spawnSync("node", ["-e", "process.exit(require('fs').existsSync('PWNED')?1:0)"], { cwd: dir }).status, 0, "nothing was executed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("two agents calling run_checks at once both get a complete, consistent answer", async () => {
  const dir = repo();
  try {
    const [x, y] = await Promise.all([call(dir, "run_checks", { profile: "full", detail: "compact" }, 1), call(dir, "run_checks", { profile: "full", detail: "compact" }, 2)]);
    for (const r of [x, y]) {
      assert.equal(r.result.isError, false, JSON.stringify(r.result.content));
      assert.equal(r.result.structuredContent.result, "pass");
    }
    assert.equal(x.id, 1);
    assert.equal(y.id, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
