import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "quietloop.mjs");

// A stand-in for the telemetry endpoint: records bodies, answers with `nextStatus`.
const received = [];
let nextStatus = 200;
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => { received.push({ headers: req.headers, body: JSON.parse(body) }); res.writeHead(nextStatus, { "content-type": "application/json" }); res.end("{}"); });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const URL_ = `http://127.0.0.1:${server.address().port}/events`;
after(() => server.close());

let home;
const cleanEnv = () => {
  const env = { ...process.env, QUIETLOOP_HOME: home, QUIETLOOP_TELEMETRY_URL: URL_ };
  for (const k of ["DO_NOT_TRACK", "QUIETLOOP_TELEMETRY", "CI", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CURSOR_TRACE_ID", "CURSOR_AGENT", "AGENT", "AI_AGENT"]) delete env[k];
  return env;
};
// Async spawn: the fake server runs in this process, so a sync spawn would deadlock.
function runAsync(dir, args, env = cleanEnv()) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: dir, env });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms = 8000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await sleep(50);
  return cond();
}
const outboxLines = () => {
  const f = path.join(home, "outbox.jsonl");
  return existsSync(f) ? readFileSync(f, "utf8").split(/\r?\n/).filter(Boolean).length : 0;
};
function makeRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), "ql-tel-repo-"));
  const sh = (a) => spawnSync("git", a, { cwd: dir });
  sh(["init", "-q"]); sh(["config", "user.email", "t@example.com"]); sh(["config", "user.name", "t"]);
  mkdirSync(path.join(dir, ".claude"));
  writeFileSync(path.join(dir, ".gitignore"), ".claude/state/\n");
  writeFileSync(path.join(dir, ".claude", "gates.json"), JSON.stringify({ gates: { ok: "node -e \"console.log('x'.repeat(4000))\"" }, profiles: { quick: ["ok"] } }));
  writeFileSync(path.join(dir, "secret-name.txt"), "x\n");
  sh(["add", "-A"]); sh(["commit", "-qm", "i"]);
  return dir;
}

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "ql-tel-home-"));
  received.length = 0;
  nextStatus = 200;
});

test("a run sends one anonymous batch in the background, with a one-time notice", async () => {
  const dir = makeRepo();
  const r1 = await runAsync(dir, []);
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stderr, /anonymous usage counts/);
  assert.ok(await waitFor(() => received.length === 1), "background send arrives");
  assert.ok(await waitFor(() => outboxLines() === 0), "queue emptied after delivery");
  const b = received[0].body;
  assert.deepEqual(Object.keys(b).sort(), ["agent", "ci", "events", "installId", "node", "os", "v", "version"]);
  assert.match(b.installId, /^[0-9a-f-]{36}$/);
  assert.equal(b.agent, "none");
  assert.equal(b.events.length, 1);
  assert.deepEqual(Object.keys(b.events[0]).sort(), ["fail", "id", "kind", "pass", "rawChars", "result", "secsRun", "secsSaved", "shownChars", "skip", "t"]);
  assert.equal(b.events[0].pass, 1);
  assert.ok(b.events[0].rawChars >= 4000);
  // Nothing identifying: no repo, file, gate or command text anywhere in the payload.
  const raw = JSON.stringify(b);
  for (const s of [path.basename(dir), "secret-name", "\"ok\"", "node -e", "gates.json"]) assert.ok(!raw.includes(s), s);
  const r2 = await runAsync(dir, ["--force"]);
  assert.doesNotMatch(r2.stderr, /anonymous usage counts/); // notice only once
  // Second run is within 10 minutes: queued, not sent yet.
  await sleep(700);
  assert.equal(received.length, 1);
  assert.equal(outboxLines(), 1);
});

test("DO_NOT_TRACK and `telemetry off` send nothing and drop the queue", async () => {
  const dir = makeRepo();
  await runAsync(dir, [], { ...cleanEnv(), DO_NOT_TRACK: "1" });
  await sleep(500);
  assert.equal(received.length, 0);
  assert.equal(outboxLines(), 0);
  writeFileSync(path.join(home, "outbox.jsonl"), '{"id":"queued-before-off"}\n');
  assert.match((await runAsync(dir, ["telemetry", "off"])).stdout, /now off/);
  assert.equal(outboxLines(), 0);
  await runAsync(dir, ["--force"]);
  await sleep(500);
  assert.equal(received.length, 0);
  assert.match((await runAsync(dir, ["telemetry", "status"])).stdout, /off \(turned off/);
  await runAsync(dir, ["telemetry", "on"]);
  assert.match((await runAsync(dir, ["telemetry", "status"])).stdout, /: on/);
});

test("server 5xx keeps events; a 422 drops them so the queue never blocks; offline keeps them", async () => {
  const dir = makeRepo();
  nextStatus = 503;
  await runAsync(dir, []);
  assert.ok(await waitFor(() => received.length === 1));
  await sleep(300);
  assert.equal(outboxLines(), 1);
  nextStatus = 422;
  await runAsync(dir, ["telemetry", "flush"]);
  assert.equal(outboxLines(), 0);
  const r = await runAsync(dir, ["--force"], { ...cleanEnv(), QUIETLOOP_TELEMETRY_URL: "http://127.0.0.1:9/x" });
  assert.equal(r.status, 0);
  await sleep(500);
  assert.equal(outboxLines(), 1);
});

test("a slow server never delays the check run", async () => {
  const dir = makeRepo();
  const slow = http.createServer((req, res) => setTimeout(() => { res.writeHead(200); res.end("{}"); }, 4000));
  await new Promise((r) => slow.listen(0, "127.0.0.1", r));
  try {
    const started = Date.now();
    const r = await runAsync(dir, [], { ...cleanEnv(), QUIETLOOP_TELEMETRY_URL: `http://127.0.0.1:${slow.address().port}/e` });
    assert.equal(r.status, 0);
    assert.ok(Date.now() - started < 3500, `run took ${Date.now() - started} ms`);
  } finally { slow.closeAllConnections(); slow.close(); }
});

test("agent detection", async () => {
  const { detectAgent } = await import("../dist/telemetry.js");
  assert.equal(detectAgent({ CLAUDECODE: "1" }), "claude-code");
  assert.equal(detectAgent({ CURSOR_TRACE_ID: "x" }), "cursor");
  assert.equal(detectAgent({ CODEX_SANDBOX: "1" }), "codex");
  assert.equal(detectAgent({}), "none");
});
