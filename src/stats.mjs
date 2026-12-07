// Local usage stats and the savings report. Everything stays on this machine (~/.quietloop or $QUIETLOOP_HOME).
// Recorded per event: time, repo folder name, gate name, outcome, seconds, character counts. Never commands, logs, code or file names.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const DAY = 24 * 60 * 60 * 1000;
export const CHARS_PER_TOKEN = 4;

export function home() {
  const dir = process.env.QUIETLOOP_HOME || path.join(homedir(), ".quietloop");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function readMeta() {
  try { return JSON.parse(readFileSync(path.join(home(), "meta.json"), "utf8")); } catch { return {}; }
}
export function writeMeta(meta) {
  writeFileSync(path.join(home(), "meta.json"), JSON.stringify(meta, null, 2));
}

export function record(event) {
  try {
    const meta = readMeta();
    if (!meta.firstRun) { meta.firstRun = new Date().toISOString(); writeMeta(meta); }
    appendFileSync(path.join(home(), "runs.jsonl"), JSON.stringify({ t: new Date().toISOString(), ...event }) + "\n");
  } catch { /* stats must never break a check run */ }
}

export function readEvents(sinceMs) {
  const f = path.join(home(), "runs.jsonl");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter((e) => e && Date.parse(e.t) >= sinceMs);
}

/** Count how agent sessions ran checks: through quietloop, or raw. Reads only Bash command strings from Claude Code transcripts. */
export function adoption(sinceMs, projectsDir = path.join(homedir(), ".claude", "projects")) {
  const out = { quietloop: 0, raw: 0, transcripts: 0 };
  if (!existsSync(projectsDir)) return out;
  const RAW = /\b(npm run (verify|test|lint|build|type-?check|test:integration|test:component)\b|npx (vitest|tsc|eslint)\b|tsc --noEmit|pytest\b|ruff (check|format))/;
  const QL = /\bquietloop\b|gate\.mjs/;
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = path.join(dir, name);
      let st; try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) { walk(p); continue; }
      if (!name.endsWith(".jsonl") || st.mtimeMs < sinceMs) continue;
      out.transcripts++;
      for (const line of readFileSync(p, "utf8").split("\n")) {
        if (!line.includes('"name":"Bash"') && !line.includes('"name":"PowerShell"')) continue;
        const ts = line.match(/"timestamp":"([^"]+)"/);
        if (ts && Date.parse(ts[1]) < sinceMs) continue;
        for (const m of line.matchAll(/"command":"((?:[^"\\]|\\.)*)"/g)) {
          const cmd = m[1];
          if (QL.test(cmd)) out.quietloop++;
          else if (RAW.test(cmd)) out.raw++;
        }
      }
    }
  };
  walk(projectsDir);
  return out;
}

const pct = (a, b) => (b ? Math.round((100 * a) / b) : 0);
const fmtSecs = (s) => (s >= 3600 ? `${(s / 3600).toFixed(1)} h` : s >= 60 ? `${Math.round(s / 60)} min` : `${s} s`);
const fmtTok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : `${n}`);

export function buildReport(days = 7, opts = {}) {
  const now = Date.now();
  const since = now - days * DAY;
  const events = readEvents(since);
  const gates = events.filter((e) => e.kind === "gate");
  const reviews = events.filter((e) => e.kind === "review");
  const runs = events.filter((e) => e.kind === "run");

  const byRepo = {};
  let rawChars = 0, shownChars = 0, savedSecs = 0, spentSecs = 0;
  for (const g of gates) {
    const r = (byRepo[g.repo] ??= { pass: 0, fail: 0, skip: 0, rawChars: 0, shownChars: 0, savedSecs: 0 });
    r[g.outcome]++;
    const full = g.outcome === "skip" ? (g.savedChars ?? 0) : (g.logChars ?? 0);
    r.rawChars += full; rawChars += full;
    r.shownChars += g.shownChars ?? 0; shownChars += g.shownChars ?? 0;
    if (g.outcome === "skip") { r.savedSecs += g.savedSecs ?? 0; savedSecs += g.savedSecs ?? 0; }
    else spentSecs += g.secs ?? 0;
  }
  for (const r of runs) shownChars += r.shownChars ?? 0;
  const count = (o) => gates.filter((g) => g.outcome === o).length;
  const rawTok = Math.round(rawChars / CHARS_PER_TOKEN);
  const shownTok = Math.round(shownChars / CHARS_PER_TOKEN);
  const savedTokPct = pct(rawTok - shownTok, rawTok);
  const forced = runs.filter((r) => r.forced).length;
  const rc = (o) => reviews.filter((r) => r.outcome === o).length;
  const adopt = opts.adoption ?? adoption(since);
  const adoptPct = pct(adopt.quietloop, adopt.quietloop + adopt.raw);
  const repos = Object.keys(byRepo);

  const checks = [
    [savedTokPct >= 70, `Token saving at least 70% (actual ${savedTokPct}%)`],
    [repos.length >= 3, `Used in at least 3 repos (actual ${repos.length})`],
    [runs.length >= 20, `At least 20 check runs, enough data (actual ${runs.length})`],
    [adoptPct >= 80, `Agents used quietloop for at least 80% of check commands (actual ${adoptPct}%)`],
    [forced <= Math.max(2, runs.length * 0.1), `Few --force re-runs, a sign the cache was trusted (actual ${forced})`],
  ];
  const passed = checks.filter(([ok]) => ok).length;

  const L = [];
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
  L.push(`| Agent adoption | ${adopt.quietloop} check commands through quietloop, ${adopt.raw} raw (${adoptPct}%) |`);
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
  L.push(`How it is measured: tokens ≈ characters ÷ ${CHARS_PER_TOKEN}. "Without quietloop" counts the full log of each gate that ran, plus the last full log of each gate the cache skipped. "With quietloop" counts the lines it printed. Adoption counts Bash commands in Claude Code transcripts from this period.`);
  return L.join("\n") + "\n";
}

/** Once quietloop has been in use for 7 days, write the 1-week report a single time and say where it is. */
export function maybeWeeklyReport() {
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
