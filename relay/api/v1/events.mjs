// quietloop telemetry relay: accepts anonymous usage batches from the CLI and forwards them,
// signed, to the private store. It holds no data, and the store's address and secret live
// only in environment variables (QUIETLOOP_UPSTREAM_URL, QUIETLOOP_RELAY_SECRET).
const MAX_BYTES = 256 * 1024;
const UPSTREAM_TIMEOUT_MS = 8000;
const IP_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-fA-F:]{2,39})$/;

const reply = (status, error) =>
  new Response(JSON.stringify(error ? { error } : { ok: true }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });

function clientIp(request) {
  const raw = request.headers.get("x-real-ip") ?? request.headers.get("x-forwarded-for")?.split(",")[0] ?? "";
  const ip = raw.trim();
  return IP_RE.test(ip) ? ip : "unknown";
}

/** Cheap shape check before forwarding; the store validates every field strictly. */
function looksValid(b) {
  return b && typeof b === "object" && !Array.isArray(b) && b.v === 1 && typeof b.installId === "string" && b.installId.length <= 64
    && Array.isArray(b.events) && b.events.length >= 1 && b.events.length <= 200;
}

export async function POST(request) {
  const upstream = process.env.QUIETLOOP_UPSTREAM_URL;
  const secret = process.env.QUIETLOOP_RELAY_SECRET;
  if (!upstream || !secret) return reply(503, "unavailable");
  if (!(request.headers.get("content-type") ?? "").includes("application/json")) return reply(415, "send_json");
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BYTES) return reply(413, "too_large");
  const text = await request.text();
  if (text.length > MAX_BYTES) return reply(413, "too_large");
  let body;
  try { body = JSON.parse(text); } catch { return reply(400, "bad_json"); }
  if (!looksValid(body)) return reply(422, "invalid_input");

  let res;
  try {
    res = await fetch(upstream, {
      method: "POST",
      headers: { "content-type": "application/json", "x-quietloop-relay": secret, "x-quietloop-client-ip": clientIp(request) },
      body: text,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch {
    return reply(503, "unavailable"); // the client keeps the batch and retries later
  }
  if (res.status >= 200 && res.status < 300) return reply(200);
  if (res.status === 422 || res.status === 400) return reply(422, "invalid_input");
  if (res.status === 429) return reply(429, "rate_limited");
  return reply(503, "unavailable"); // never pass upstream details through
}

export function GET() {
  return reply(405, "method_not_allowed");
}
