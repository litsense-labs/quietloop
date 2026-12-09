// Local usage stats and the savings report. Everything stays on this machine (~/.quietloop or $QUIETLOOP_HOME).
// Recorded per event: time, repo folder name, gate name, outcome, seconds, character counts. Never commands, logs, code or file names.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const DAY = 24 * 60 * 60 * 1000;

export interface Meta {
  firstRun?: string; weekReport?: string; telemetry?: boolean; telemetryNoticeShown?: boolean; installId?: string; lastFlush?: string;
  [k: string]: unknown;
}
/** One line of runs.jsonl. */
export interface StatEvent {
  t: string; kind: string; repo?: string; gate?: string; outcome?: string; secs?: number; logChars?: number; shownChars?: number;
  savedChars?: number; savedSecs?: number; flaky?: boolean; forced?: boolean; mode?: string; [k: string]: unknown;
}
export interface Adoption { quietloop: number; raw: number; targeted: number; transcripts: number }
export const CHARS_PER_TOKEN = 4;

export function home(): string {
  const dir = process.env.QUIETLOOP_HOME || path.join(homedir(), ".quietloop");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function readMeta(): Meta {
  try { return JSON.parse(readFileSync(path.join(home(), "meta.json"), "utf8")); } catch { return {}; }
}
export function writeMeta(meta: Meta): void {
  writeFileSync(path.join(home(), "meta.json"), JSON.stringify(meta, null, 2));
}

export function record(event: Omit<StatEvent, "t">): void {
  try {
    const meta = readMeta();
    if (!meta.firstRun) { meta.firstRun = new Date().toISOString(); writeMeta(meta); }
    appendFileSync(path.join(home(), "runs.jsonl"), JSON.stringify({ t: new Date().toISOString(), ...event }) + "\n");
  } catch { /* stats must never break a check run */ }
}

export function readEvents(sinceMs: number): StatEvent[] {
  const f = path.join(home(), "runs.jsonl");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter((e) => e && Date.parse(e.t) >= sinceMs);
}

// A check command run without quietloop. `(?![\w:-])` keeps npm scripts such as test:e2e or test:journey out (E2E is not a quietloop gate).
const RAW = /\b(npm run (verify|test|lint|build|type-?check|test:integration|test:component)(?![\w:-])|npx (vitest|tsc|eslint)\b|tsc --noEmit|pytest\b|ruff (check|format))/;
const TEST_RUNNER = /\b(vitest|pytest|jest)\b|\bnpm (run )?test(:\w+)? --/;
// A path or test id: what makes a test run a single-file run (a test-writing loop, not a full gate).
const TEST_TARGET = /^(?!-)(\S*[/\\]\S*|\S+\.(test|spec)\.[cm]?[jt]sx?|\S*test_\w*\.py|\S+_test\.py|\S+::\S+)$/;

/** Drop text that is not run: heredoc bodies, quoted strings, redirection targets. */
function runnableText(cmd: string): string {
  return cmd
    .replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\s*(\n|$|\)))/g, "<<_")
    .replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""')
    .replace(/\d*>>?&?\s*[^\s;&|)]+/g, " ");
}

/** Classify one shell command: "quietloop", "raw", "targeted" (one test file or test id), or null. */
export function classifyCommand(cmd: string): "quietloop" | "raw" | "targeted" | null {
  const segs = runnableText(cmd)
    .split(/&&|\|\||[;|\n(]|\$\(/)
    .map((s) => s.trim().replace(/^((\w+=\S*|export|timeout\s+\d+\w?|command|exec|time)\s+)+/, ""));
  if (segs.some((s) => /^(npx\s+(-y\s+)?)?quietloop(\.cmd)?(\s|$)/.test(s) || /^node\s+\S*gate\.mjs(\s|$)/.test(s))) return "quietloop";
  let targeted = false;
  for (const s of segs) {
    if (!RAW.test(s)) continue;
    if (TEST_RUNNER.test(s) && s.split(/\s+/).some((t) => TEST_TARGET.test(t))) { targeted = true; continue; }
    return "raw";
  }
  return targeted ? "targeted" : null;
}

/** Count how agent sessions ran checks: through quietloop, raw, or as single-file test runs. Reads only Bash/PowerShell command strings from Claude Code transcripts; each tool call is counted once. */
export function adoption(sinceMs: number, projectsDir: string = path.join(homedir(), ".claude", "projects")): Adoption {
  const out: Adoption = { quietloop: 0, raw: 0, targeted: 0, transcripts: 0 };
  if (!existsSync(projectsDir)) return out;
  const seen = new Set<string>();
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = path.join(dir, name);
      let st; try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) { walk(p); continue; }
      if (!name.endsWith(".jsonl") || st.mtimeMs < sinceMs) continue;
      out.transcripts++;
      for (const line of readFileSync(p, "utf8").split("\n")) {
        if (!line.includes('"tool_use"')) continue;
        let entry: { timestamp?: string; message?: { content?: unknown } };
        try { entry = JSON.parse(line); } catch { continue; }
        if (entry.timestamp && Date.parse(entry.timestamp) < sinceMs) continue;
        const content = entry.message?.content;
        if (!Array.isArray(content)) continue;
        for (const c of content as Array<{ type?: string; name?: string; id?: string; input?: { command?: unknown } }>) {
          if (c?.type !== "tool_use" || (c.name !== "Bash" && c.name !== "PowerShell")) continue;
          if (c.id) { if (seen.has(c.id)) continue; seen.add(c.id); }
          const kind = classifyCommand(String(c.input?.command ?? ""));
          if (kind) out[kind]++;
        }
      }
    }
  };
  walk(projectsDir);
  return out;
}

const pct = (a: number, b: number): number => (b ? Math.round((100 * a) / b) : 0);
const fmtSecs = (s: number): string => (s >= 3600 ? `${(s / 3600).toFixed(1)} h` : s >= 60 ? `${Math.round(s / 60)} min` : `${s} s`);
const fmtTok = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : `${n}`);

export function buildReport(days = 7, opts: { adoption?: Adoption } = {}): string {
  const now = Date.now();
  const since = now - days * DAY;
  const events = readEvents(since);
  const gates = events.filter((e) => e.kind === "gate");
  const reviews = events.filter((e) => e.kind === "review");
  const runs = events.filter((e) => e.kind === "run");

  interface RepoStats { pass: number; fail: number; skip: number; rawChars: number; shownChars: number; savedSecs: number }
  const byRepo: Record<string, RepoStats> = {};
  let rawChars = 0, shownChars = 0, savedSecs = 0, spentSecs = 0;
  for (const g of gates) {
    const r = (byRepo[g.repo ?? "?"] ??= { pass: 0, fail: 0, skip: 0, rawChars: 0, shownChars: 0, savedSecs: 0 });
    if (g.outcome === "pass" || g.outcome === "fail" || g.outcome === "skip") r[g.outcome]++;
    const full = g.outcome === "skip" ? (g.savedChars ?? 0) : (g.logChars ?? 0);
    r.rawChars += full; rawChars += full;
    r.shownChars += g.shownChars ?? 0; shownChars += g.shownChars ?? 0;
    if (g.outcome === "skip") { r.savedSecs += g.savedSecs ?? 0; savedSecs += g.savedSecs ?? 0; }
    else spentSecs += g.secs ?? 0;
  }
  for (const r of runs) shownChars += r.shownChars ?? 0;
  const count = (o: string): number => gates.filter((g) => g.outcome === o).length;
  const rawTok = Math.round(rawChars / CHARS_PER_TOKEN);
  const shownTok = Math.round(shownChars / CHARS_PER_TOKEN);
  const savedTokPct = pct(rawTok - shownTok, rawTok);
  const forced = runs.filter((r) => r.forced).length;
  const rc = (o: string): number => reviews.filter((r) => r.outcome === o).length;
  const adopt = opts.adoption ?? adoption(since);
  const adoptPct = pct(adopt.quietloop, adopt.quietloop + adopt.raw);
  const repos = Object.keys(byRepo);

  const checks: Array<[boolean, string]> = [
    [savedTokPct >= 70, `Token saving at least 70% (actual ${savedTokPct}%)`],
    [repos.length >= 3, `Used in at least 3 repos (actual ${repos.length})`],
    [runs.length >= 20, `At least 20 check runs, enough data (actual ${runs.length})`],
    [adoptPct >= 80, `Agents used quietloop for at least 80% of check commands (actual ${adoptPct}%)`],
    [forced <= Math.max(2, runs.length * 0.1), `Few --force re-runs, a sign the cache was trusted (actual ${forced})`],
  ];
  const passed = checks.filter(([ok]) => ok).length;

  const L: string[] = [];
  L.push(`# quietloop: ${days}-day report`);
  L.push("");
  L.push(`Period: ${new Date(since).toISOString().slice(0, 10)} to ${new Date(now).toISOString().slice(0, 10)}. Generated ${new Date(now).toISOString().slice(0, 16).replace("T", " ")} UTC.`);
  L.push("");
  L.push("## Summary");
  L.push("");
  L.push("| | |");
  L.push("|---|---|");
  L.push(`| Check runs | ${runs.length} (${count("pass")} gates passed, ${count("fail")} failed, ${count("skip")} skipped from cache) |`);
  L.push(`| Tokens an agent would read without quietloop | ~${fmtTok(rawTok)} |`);
  L.push(`| Tokens it read with quietloop | ~${fmtTok(shownTok)} |`);
  L.push(`| **Tokens saved** | **~${fmtTok(rawTok - shownTok)} (${savedTokPct}%)** |`);
  L.push(`| **Check time saved by the cache** | **${fmtSecs(savedSecs)}** (time spent actually running: ${fmtSecs(spentSecs)}) |`);
  L.push(`| Reviews | ${rc("needed")} needed, ${rc("optional")} optional, ${rc("already")} skipped (already reviewed) |`);
  L.push(`| Flaky checks spotted | ${gates.filter((g) => g.flaky).length} (passed on code they had just failed on) |`);
  L.push(`| Runs in changed-files mode | ${runs.filter((r) => r.mode === "changed").length} of ${runs.length} |`);
  L.push(`| Agent adoption | ${adopt.quietloop} check commands through quietloop, ${adopt.raw} raw (${adoptPct}%); ${adopt.targeted ?? 0} single-file test runs not counted |`);
  L.push("");
  L.push("## Per repo");
  L.push("");
  L.push("| Repo | Passed | Failed | Skipped | Tokens saved | Time saved |");
  L.push("|---|---|---|---|---|---|");
  for (const [name, r] of Object.entries(byRepo).sort()) {
    L.push(`| ${name} | ${r.pass} | ${r.fail} | ${r.skip} | ~${fmtTok(Math.round((r.rawChars - r.shownChars) / CHARS_PER_TOKEN))} | ${fmtSecs(r.savedSecs)} |`);
  }
  if (!repos.length) L.push("| (no runs recorded) | | | | | |");
  L.push("");
  L.push(`## Ready to go public? ${passed}/${checks.length} checks met`);
  L.push("");
  for (const [ok, text] of checks) L.push(`- ${ok ? "[x]" : "[ ]"} ${text}`);
  L.push("");
  L.push("Still to do before a public release, whatever the numbers: MIT licence, publish from a clean repository, `npm login`, and your go-ahead.");
  L.push("");
  L.push(`How it is measured: tokens ≈ characters ÷ ${CHARS_PER_TOKEN}. "Without quietloop" counts the full log of each gate that ran, plus the last full log of each gate the cache skipped. "With quietloop" counts the lines it printed. Adoption counts each Bash/PowerShell call in Claude Code transcripts from this period once, by the commands it runs (not text in quotes, heredocs or messages); E2E scripts and single-file test runs (a test-writing loop) are left out of the percentage.`);
  return L.join("\n") + "\n";
}

/** Once quietloop has been in use for 7 days, write the 1-week report a single time and say where it is. */
export function maybeWeeklyReport(): void {
  try {
    const meta = readMeta();
    if (!meta.firstRun || meta.weekReport) return;
    if (Date.now() - Date.parse(meta.firstRun) < 7 * DAY) return;
    const file = path.join(home(), `report-week1-${new Date().toISOString().slice(0, 10)}.md`);
    writeFileSync(file, buildReport(7));
    meta.weekReport = file;
    writeMeta(meta);
    console.error(`quietloop: your 1-week savings report is ready: ${file} (tell the user; it decides whether to go public)`);
  } catch { /* never break a run */ }
}

// ---------------------------------------------------------------------------------------------------------------
// `quietloop report --efficiency`: how much output and how many checks the agent was spared, with the previous period
// for comparison. Built only from the local events above. Every token figure is an ESTIMATE: bytes ÷ 4, not a model
// tokenizer and not provider billing (no provider usage data is read).
// ---------------------------------------------------------------------------------------------------------------

export interface EfficiencyPeriod {
  from: string; to: string; days: number;
  runs: number; runsPassed: number; runsFailed: number; successRatePct: number;
  jobs: { executed: number; skipped: number; passed: number; failed: number };
  cacheHitRatePct: number;
  rawBytes: number; returnedBytes: number; reductionPct: number;
  estRawTokens: number; estReturnedTokens: number; estTokensAvoided: number;
  secsRun: number; secsAvoided: number;
  mcp: { calls: number; returnedBytes: number; avgReturnedBytes: number; byDetail: Record<string, { calls: number; avgReturnedBytes: number }> };
}
export interface EfficiencyReport {
  method: string;
  current: EfficiencyPeriod;
  previous: EfficiencyPeriod;
  /** Change in estimated tokens avoided versus the previous period, in percent (null when there is no previous data). */
  tokensAvoidedChangePct: number | null;
}

const EST_METHOD = "estimate: ceil(bytes / 4); not a model tokenizer, not provider billing";

function period(from: number, to: number): EfficiencyPeriod {
  const events = readEvents(from).filter((e) => Date.parse(e.t) < to);
  const gates = events.filter((e) => e.kind === "gate");
  const runs = events.filter((e) => e.kind === "run");
  const mcp = events.filter((e) => e.kind === "mcp");
  let raw = 0, returned = 0, secsRun = 0, secsAvoided = 0;
  const jobs = { executed: 0, skipped: 0, passed: 0, failed: 0 };
  for (const g of gates) {
    if (g.outcome === "skip") { jobs.skipped++; raw += g.savedChars ?? 0; secsAvoided += g.savedSecs ?? 0; }
    else if (g.outcome === "pass" || g.outcome === "fail") { jobs.executed++; raw += g.logChars ?? 0; secsRun += g.secs ?? 0; }
    if (g.outcome === "pass") jobs.passed++;
    if (g.outcome === "fail") jobs.failed++;
    returned += g.shownChars ?? 0;
  }
  for (const r of runs) returned += r.shownChars ?? 0;
  const passed = runs.filter((r) => r.result === "pass").length;
  const byDetail: Record<string, { calls: number; total: number }> = {};
  let mcpBytes = 0;
  for (const m of mcp) {
    const d = String(m.detail ?? "standard");
    const b = Number(m.returnedBytes ?? 0);
    (byDetail[d] ??= { calls: 0, total: 0 }).calls++;
    byDetail[d].total += b;
    mcpBytes += b;
  }
  const est = (b: number) => Math.ceil(Math.max(0, b) / 4);
  return {
    from: new Date(from).toISOString().slice(0, 10), to: new Date(to).toISOString().slice(0, 10), days: Math.round((to - from) / DAY),
    runs: runs.length, runsPassed: passed, runsFailed: runs.length - passed, successRatePct: pct(passed, runs.length),
    jobs, cacheHitRatePct: pct(jobs.skipped, jobs.skipped + jobs.executed),
    rawBytes: raw, returnedBytes: returned, reductionPct: raw ? Math.max(0, pct(raw - returned, raw)) : 0,
    estRawTokens: est(raw), estReturnedTokens: est(returned), estTokensAvoided: Math.max(0, est(raw) - est(returned)),
    secsRun: Math.round(secsRun), secsAvoided: Math.round(secsAvoided),
    mcp: {
      calls: mcp.length, returnedBytes: mcpBytes, avgReturnedBytes: mcp.length ? Math.round(mcpBytes / mcp.length) : 0,
      byDetail: Object.fromEntries(Object.entries(byDetail).map(([k, v]) => [k, { calls: v.calls, avgReturnedBytes: Math.round(v.total / v.calls) }])),
    },
  };
}

export function efficiencyReport(days = 7, now = Date.now()): EfficiencyReport {
  const current = period(now - days * DAY, now);
  const previous = period(now - 2 * days * DAY, now - days * DAY);
  return {
    method: EST_METHOD, current, previous,
    tokensAvoidedChangePct: previous.estTokensAvoided ? Math.round((100 * (current.estTokensAvoided - previous.estTokensAvoided)) / previous.estTokensAvoided) : null,
  };
}

export function buildEfficiencyReport(days = 7, now = Date.now()): string {
  const r = efficiencyReport(days, now);
  const c = r.current, p = r.previous;
  const d = (a: number, b: number, unit = "") => (b ? `${a - b >= 0 ? "+" : ""}${a - b}${unit}` : "n/a");
  const L: string[] = [];
  L.push(`# quietloop: efficiency, last ${days} day(s)`, "");
  L.push(`Period ${c.from} to ${c.to}; compared with ${p.from} to ${p.to}. All token figures are estimates (${r.method}).`, "");
  L.push("| | This period | Previous | Change |", "|---|---|---|---|");
  L.push(`| Runs | ${c.runs} (${c.runsPassed} passed, ${c.runsFailed} failed) | ${p.runs} | ${d(c.runs, p.runs)} |`);
  L.push(`| Run success rate | ${c.successRatePct}% | ${p.successRatePct}% | ${p.runs ? d(c.successRatePct, p.successRatePct, " pts") : "n/a"} |`);
  L.push(`| Jobs executed / skipped (cached) | ${c.jobs.executed} / ${c.jobs.skipped} | ${p.jobs.executed} / ${p.jobs.skipped} | |`);
  L.push(`| Cache hit rate | ${c.cacheHitRatePct}% | ${p.cacheHitRatePct}% | ${p.jobs.executed + p.jobs.skipped ? d(c.cacheHitRatePct, p.cacheHitRatePct, " pts") : "n/a"} |`);
  L.push(`| Raw output the agent would have read | ${fmtBytes(c.rawBytes)} (~${fmtTok(c.estRawTokens)} tokens) | ${fmtBytes(p.rawBytes)} | |`);
  L.push(`| Output returned | ${fmtBytes(c.returnedBytes)} (~${fmtTok(c.estReturnedTokens)} tokens) | ${fmtBytes(p.returnedBytes)} | |`);
  L.push(`| **Output reduction** | **${c.reductionPct}%** | ${p.reductionPct}% | ${p.rawBytes ? d(c.reductionPct, p.reductionPct, " pts") : "n/a"} |`);
  L.push(`| **Estimated tokens avoided** | **~${fmtTok(c.estTokensAvoided)}** | ~${fmtTok(p.estTokensAvoided)} | ${r.tokensAvoidedChangePct === null ? "n/a" : `${r.tokensAvoidedChangePct >= 0 ? "+" : ""}${r.tokensAvoidedChangePct}%`} |`);
  L.push(`| Check time run / avoided by cache | ${fmtSecs(c.secsRun)} / ${fmtSecs(c.secsAvoided)} | ${fmtSecs(p.secsRun)} / ${fmtSecs(p.secsAvoided)} | |`);
  L.push("");
  if (c.mcp.calls || p.mcp.calls) {
    L.push("## MCP replies (size of what the agent actually received)", "");
    L.push(`${c.mcp.calls} call(s), ${fmtBytes(c.mcp.returnedBytes)} in total, ${c.mcp.avgReturnedBytes} bytes on average.`);
    for (const [k, v] of Object.entries(c.mcp.byDetail)) L.push(`- ${k}: ${v.calls} call(s), ${v.avgReturnedBytes} bytes on average`);
    L.push("");
  }
  L.push("How it is measured: \"raw\" is the full output of every job that ran plus the last full output of every job the cache skipped. \"Returned\" is what quietloop printed or sent. Estimated tokens = bytes ÷ 4. This is not provider billing and it cannot see what the agent read outside quietloop.");
  return L.join("\n") + "\n";
}

const fmtBytes = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${(n / 1e3).toFixed(1)} kB` : `${n} B`);
