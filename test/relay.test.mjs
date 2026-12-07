// The telemetry relay: forwards valid batches signed, refuses everything else, never leaks the store's details.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const seen = [];
let status = 200;
const store = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => { seen.push({ headers: req.headers, body }); res.writeHead(status, { "content-type": "application/json" }); res.end('{"internal":"upstream-detail"}'); });
});
await new Promise((r) => store.listen(0, "127.0.0.1", r));
after(() => store.close());

process.env.QUIETLOOP_UPSTREAM_URL = `http://127.0.0.1:${store.address().port}/private/ingest`;
process.env.QUIETLOOP_RELAY_SECRET = "s".repeat(64);
const { POST, GET } = await import("../relay/api/v1/events.mjs");

const good = { v: 1, installId: "00000000-0000-4000-8000-000000000000", version: "1.0.0", os: "linux", node: 22, agent: "none", ci: false, events: [{ id: "abcdefgh" }] };
const call = (body, headers = {}) => POST(new Request("https://relay.example/v1/events", {
  method: "POST",
  headers: { "content-type": "application/json", "x-real-ip": "203.0.113.9", ...headers },
  body: typeof body === "string" ? body : JSON.stringify(body),
}));

test("forwards a valid batch with the secret and the sender IP, and hides the store's reply", async () => {
  seen.length = 0; status = 200;
  const res = await call(good);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers["x-quietloop-relay"], "s".repeat(64));
  assert.equal(seen[0].headers["x-quietloop-client-ip"], "203.0.113.9");
  assert.deepEqual(JSON.parse(seen[0].body), good);
});

test("refuses bad input without calling the store", async () => {
  seen.length = 0;
  assert.equal((await call(good, { "content-type": "text/plain" })).status, 415);
  assert.equal((await call("{nope")).status, 400);
  assert.equal((await call({ ...good, v: 2 })).status, 422);
  assert.equal((await call({ ...good, events: [] })).status, 422);
  assert.equal((await call([good])).status, 422);
  assert.equal((await call({ ...good, pad: "x".repeat(300 * 1024) })).status, 413);
  assert.equal(seen.length, 0);
  assert.equal(GET().status, 405);
});

test("store errors become neutral codes; nothing from the store leaks", async () => {
  for (const [upstream, expected] of [[404, 503], [500, 503], [429, 429], [422, 422], [401, 503]]) {
    status = upstream;
    const res = await call(good);
    assert.equal(res.status, expected, `store ${upstream}`);
    const text = await res.text();
    assert.ok(!text.includes("upstream-detail") && !text.includes("127.0.0.1") && !text.includes("private"), text);
  }
});

test("store down or relay not configured: 503, never a crash", async () => {
  const saved = process.env.QUIETLOOP_UPSTREAM_URL;
  process.env.QUIETLOOP_UPSTREAM_URL = "http://127.0.0.1:9/x";
  assert.equal((await call(good)).status, 503);
  delete process.env.QUIETLOOP_UPSTREAM_URL;
  assert.equal((await call(good)).status, 503);
  process.env.QUIETLOOP_UPSTREAM_URL = saved;
});
