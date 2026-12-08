// Anonymous usage counts, on by default with a one-time notice; off with `quietloop telemetry off` or DO_NOT_TRACK=1.
// Sent: an install id (random, made on this machine), version, OS, Node major, which agent ran it, CI yes/no,
// and per run: outcome, number of checks passed/failed/skipped, seconds, character counts.
// Never sent: code, logs, commands, gate names, file or repo names, paths, IP-derived data (the server keeps only a salted hash for rate limiting).
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import path from "node:path";
import { home, readMeta, writeMeta } from "./stats.js";
import { binPath, VERSION } from "./meta.js";

export interface TrackEvent { kind: string; result?: string; pass?: number; fail?: number; skip?: number; secsRun?: number; secsSaved?: number; rawChars?: number; shownChars?: number }

export const DEFAULT_URL = "https://quietloop-telemetry.vercel.app/v1/events";
const MAX_OUTBOX = 2000;
const BATCH = 200;
const FLUSH_EVERY_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 10_000; // runs in a detached background process, so a slow (cold) server never delays a check run

const NOTICE = [
  "quietloop shares anonymous usage counts (runs, checks passed/skipped, time and size saved, version, OS, agent) to show",
  "how much it saves. Never code, logs, commands, or file/repo names. Turn it off: quietloop telemetry off (or DO_NOT_TRACK=1).",
].join("\n");

const offValues = new Set(["0", "false", "off", "no"]);

/** "off" because of an env var, the user's choice, or on. */
export function telemetryStatus(): { on: boolean; why: string } {
  if (process.env.DO_NOT_TRACK && !offValues.has(String(process.env.DO_NOT_TRACK).toLowerCase())) return { on: false, why: "DO_NOT_TRACK is set" };
  if (offValues.has(String(process.env.QUIETLOOP_TELEMETRY ?? "").toLowerCase())) return { on: false, why: "QUIETLOOP_TELEMETRY is off" };
  if (readMeta().telemetry === false) return { on: false, why: "turned off with `quietloop telemetry off`" };
  return { on: true, why: "default" };
}

export function setTelemetry(on: boolean): void {
  const meta = readMeta();
  meta.telemetry = on;
  meta.telemetryNoticeShown = true;
  writeMeta(meta);
  if (!on) {
    const outbox = path.join(home(), "outbox.jsonl");
    if (existsSync(outbox)) writeFileSync(outbox, ""); // nothing queued is sent after opting out
  }
}

export function detectAgent(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return "claude-code";
  if (env.CURSOR_TRACE_ID || env.CURSOR_AGENT) return "cursor";
  if (Object.keys(env).some((k) => k.startsWith("CODEX_"))) return "codex";
  if (env.AGENT || env.AI_AGENT) return "other";
  return "none";
}

function installId(): string {
  const meta = readMeta();
  if (!meta.installId) { meta.installId = randomUUID(); writeMeta(meta); }
  return meta.installId;
}

const bound = (n: unknown, max: number): number => Math.max(0, Math.min(max, Math.round(Number(n) || 0)));

/** Queue one event (never throws). The first queued event prints the notice once. */
export function track(e: TrackEvent): void {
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
      t: new Date().toISOString(),
      kind: e.kind,
      result: e.result,
      pass: bound(e.pass, 100), fail: bound(e.fail, 100), skip: bound(e.skip, 100),
      secsRun: bound(e.secsRun, 604800), secsSaved: bound(e.secsSaved, 604800),
      rawChars: bound(e.rawChars, 1e9), shownChars: bound(e.shownChars, 1e7),
    };
    const file = path.join(home(), "outbox.jsonl");
    appendFileSync(file, JSON.stringify(ev) + "\n");
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    if (lines.length > MAX_OUTBOX) writeFileSync(file, lines.slice(-MAX_OUTBOX).join("\n") + "\n");
  } catch { /* never break a run */ }
}

/**
 * Called at the end of a run: if something is queued and the last send was over 10 minutes ago,
 * start a detached `quietloop telemetry flush` and return at once. Never throws, never waits.
 */
export function flushInBackground(): boolean {
  try {
    if (!telemetryStatus().on) return false;
    const meta = readMeta();
    if (meta.lastFlush && Date.now() - Date.parse(meta.lastFlush) < FLUSH_EVERY_MS) return false;
    const file = path.join(home(), "outbox.jsonl");
    if (!existsSync(file) || !readFileSync(file, "utf8").trim()) return false;
    meta.lastFlush = new Date().toISOString();
    writeMeta(meta);
    const bin = binPath();
    const child = spawn(process.execPath, [bin, "telemetry", "flush"], { detached: true, stdio: "ignore", windowsHide: true, env: process.env });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch { return false; }
}

/** Send queued events, at most every 10 minutes unless forced, with a short timeout. Never throws. */
export async function flush({ force = false }: { force?: boolean } = {}): Promise<{ sent: number; skipped?: string; error?: string }> {
  try {
    if (!telemetryStatus().on) return { sent: 0, skipped: "off" };
    const meta = readMeta();
    if (!force && meta.lastFlush && Date.now() - Date.parse(meta.lastFlush) < FLUSH_EVERY_MS) return { sent: 0, skipped: "recent" };
    const file = path.join(home(), "outbox.jsonl");
    if (!existsSync(file)) return { sent: 0, skipped: "empty" };
    let lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    if (!lines.length) return { sent: 0, skipped: "empty" };
    meta.lastFlush = new Date().toISOString();
    writeMeta(meta);
    const os = ["win32", "darwin", "linux"].includes(process.platform) ? process.platform : "other";
    let sent = 0;
    while (lines.length) {
      const chunk = lines.slice(0, BATCH);
      const events = chunk.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      const body = {
        v: 1, installId: installId(), version: VERSION, os,
        node: bound(process.versions.node.split(".")[0], 99), agent: detectAgent(), ci: Boolean(process.env.CI), events,
      };
      let status = 0;
      try {
        const res = await fetch(process.env.QUIETLOOP_TELEMETRY_URL || DEFAULT_URL, {
          method: "POST",
          headers: { "content-type": "application/json", "user-agent": `quietloop/${VERSION}` },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        status = res.status;
      } catch { break; } // offline or slow: keep the events for next time
      // Delivered, or refused as malformed (drop it so a bad batch never blocks the queue). Keep on 404/429/5xx.
      if ((status >= 200 && status < 300) || status === 400 || status === 413 || status === 415 || status === 422) {
        if (status < 300) sent += events.length;
        lines = lines.slice(chunk.length);
        writeFileSync(file, lines.length ? lines.join("\n") + "\n" : "");
      } else break;
    }
    return { sent };
  } catch { return { sent: 0, skipped: "error" }; }
}
