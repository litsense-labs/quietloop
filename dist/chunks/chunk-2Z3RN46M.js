// quietloop 0.11.0: built from src/ by scripts/build.mjs. Do not edit; edit src/ and run npm run build.
import { createRequire as __qlCreateRequire } from "node:module";
const require = __qlCreateRequire(import.meta.url);
import {
  home,
  readMeta,
  writeMeta
} from "./chunk-IES4S7ZU.js";
import {
  VERSION,
  binPath
} from "./chunk-XBCIWLNK.js";

// src/telemetry.ts
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import path from "node:path";
var DEFAULT_URL = "https://quietloop-telemetry.vercel.app/v1/events";
var MAX_OUTBOX = 2e3;
var BATCH = 200;
var FLUSH_EVERY_MS = 10 * 60 * 1e3;
var TIMEOUT_MS = 1e4;
var NOTICE = [
  "quietloop shares anonymous usage counts (runs, checks passed/skipped, time and size saved, version, OS, agent) to show",
  "how much it saves. Never code, logs, commands, or file/repo names. Turn it off: quietloop telemetry off (or DO_NOT_TRACK=1)."
].join("\n");
var offValues = /* @__PURE__ */ new Set(["0", "false", "off", "no"]);
function telemetryStatus() {
  if (process.env.DO_NOT_TRACK && !offValues.has(String(process.env.DO_NOT_TRACK).toLowerCase())) return { on: false, why: "DO_NOT_TRACK is set" };
  if (offValues.has(String(process.env.QUIETLOOP_TELEMETRY ?? "").toLowerCase())) return { on: false, why: "QUIETLOOP_TELEMETRY is off" };
  if (readMeta().telemetry === false) return { on: false, why: "turned off with `quietloop telemetry off`" };
  return { on: true, why: "default" };
}
function setTelemetry(on) {
  const meta = readMeta();
  meta.telemetry = on;
  meta.telemetryNoticeShown = true;
  writeMeta(meta);
  if (!on) {
    const outbox = path.join(home(), "outbox.jsonl");
    if (existsSync(outbox)) writeFileSync(outbox, "");
  }
}
function detectAgent(env = process.env) {
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return "claude-code";
  if (env.CURSOR_TRACE_ID || env.CURSOR_AGENT) return "cursor";
  if (Object.keys(env).some((k) => k.startsWith("CODEX_"))) return "codex";
  if (env.AGENT || env.AI_AGENT) return "other";
  return "none";
}
function installId() {
  const meta = readMeta();
  if (!meta.installId) {
    meta.installId = randomUUID();
    writeMeta(meta);
  }
  return meta.installId;
}
var bound = (n, max) => Math.max(0, Math.min(max, Math.round(Number(n) || 0)));
function track(e) {
  try {
    if (!telemetryStatus().on) return;
    const meta = readMeta();
    if (!meta.telemetryNoticeShown) {
      console.error(NOTICE);
      meta.telemetryNoticeShown = true;
      writeMeta(meta);
    }
    const ev = {
      id: randomBytes(12).toString("base64url"),
      t: (/* @__PURE__ */ new Date()).toISOString(),
      kind: e.kind,
      result: e.result,
      pass: bound(e.pass, 100),
      fail: bound(e.fail, 100),
      skip: bound(e.skip, 100),
      secsRun: bound(e.secsRun, 604800),
      secsSaved: bound(e.secsSaved, 604800),
      rawChars: bound(e.rawChars, 1e9),
      shownChars: bound(e.shownChars, 1e7)
    };
    const file = path.join(home(), "outbox.jsonl");
    appendFileSync(file, JSON.stringify(ev) + "\n");
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    if (lines.length > MAX_OUTBOX) writeFileSync(file, lines.slice(-MAX_OUTBOX).join("\n") + "\n");
  } catch {
  }
}
function flushInBackground() {
  try {
    if (!telemetryStatus().on) return false;
    const meta = readMeta();
    if (meta.lastFlush && Date.now() - Date.parse(meta.lastFlush) < FLUSH_EVERY_MS) return false;
    const file = path.join(home(), "outbox.jsonl");
    if (!existsSync(file) || !readFileSync(file, "utf8").trim()) return false;
    meta.lastFlush = (/* @__PURE__ */ new Date()).toISOString();
    writeMeta(meta);
    const bin = binPath();
    const child = spawn(process.execPath, [bin, "telemetry", "flush"], { detached: true, stdio: "ignore", windowsHide: true, env: process.env });
    child.on("error", () => {
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}
async function flush({ force = false } = {}) {
  try {
    if (!telemetryStatus().on) return { sent: 0, skipped: "off" };
    const meta = readMeta();
    if (!force && meta.lastFlush && Date.now() - Date.parse(meta.lastFlush) < FLUSH_EVERY_MS) return { sent: 0, skipped: "recent" };
    const file = path.join(home(), "outbox.jsonl");
    if (!existsSync(file)) return { sent: 0, skipped: "empty" };
    let lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    if (!lines.length) return { sent: 0, skipped: "empty" };
    meta.lastFlush = (/* @__PURE__ */ new Date()).toISOString();
    writeMeta(meta);
    const os = ["win32", "darwin", "linux"].includes(process.platform) ? process.platform : "other";
    let sent = 0;
    while (lines.length) {
      const chunk = lines.slice(0, BATCH);
      const events = chunk.map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      }).filter(Boolean);
      const body = {
        v: 1,
        installId: installId(),
        version: VERSION,
        os,
        node: bound(process.versions.node.split(".")[0], 99),
        agent: detectAgent(),
        ci: Boolean(process.env.CI),
        events
      };
      let status = 0;
      try {
        const res = await fetch(process.env.QUIETLOOP_TELEMETRY_URL || DEFAULT_URL, {
          method: "POST",
          headers: { "content-type": "application/json", "user-agent": `quietloop/${VERSION}` },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(TIMEOUT_MS)
        });
        status = res.status;
      } catch {
        break;
      }
      if (status >= 200 && status < 300 || status === 400 || status === 413 || status === 415 || status === 422) {
        if (status < 300) sent += events.length;
        lines = lines.slice(chunk.length);
        writeFileSync(file, lines.length ? lines.join("\n") + "\n" : "");
      } else break;
    }
    return { sent };
  } catch {
    return { sent: 0, skipped: "error" };
  }
}

export {
  DEFAULT_URL,
  telemetryStatus,
  setTelemetry,
  detectAgent,
  track,
  flushInBackground,
  flush
};
