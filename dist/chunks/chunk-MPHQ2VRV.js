// quietloop 0.11.0: built from src/ by scripts/build.mjs. Do not edit; edit src/ and run npm run build.
import { createRequire as __qlCreateRequire } from "node:module";
const require = __qlCreateRequire(import.meta.url);
import {
  readEvents
} from "./chunk-IES4S7ZU.js";

// src/savings.ts
var DAY = 24 * 60 * 60 * 1e3;
var est = (bytes) => Math.ceil(Math.max(0, bytes) / 4);
var SAVINGS_METHOD = "estimate: tokens = ceil(bytes / 4); not a model tokenizer, not provider billing";
function blank(name) {
  return { process: name, ran: 0, cached: 0, failed: 0, wouldHaveUsedTokens: 0, usedTokens: 0, savedTokens: 0, savedPct: 0, secsRun: 0, secsSaved: 0 };
}
function finish(a, rawBytes, shownBytes) {
  a.wouldHaveUsedTokens = est(rawBytes);
  a.usedTokens = est(shownBytes);
  a.savedTokens = Math.max(0, a.wouldHaveUsedTokens - a.usedTokens);
  a.savedPct = a.wouldHaveUsedTokens ? Math.round(100 * a.savedTokens / a.wouldHaveUsedTokens) : 0;
  a.secsRun = Math.round(a.secsRun);
  a.secsSaved = Math.round(a.secsSaved);
  return a;
}
function savings(days = 7, now = Date.now()) {
  const from = now - days * DAY;
  const gates = readEvents(from).filter((e) => e.kind === "gate" && Date.parse(e.t) <= now);
  const group = (key) => {
    const acc = /* @__PURE__ */ new Map();
    for (const g of gates) {
      const k = key(g);
      const a = acc.get(k) ?? { s: blank(k), raw: 0, shown: 0 };
      acc.set(k, a);
      if (g.outcome === "skip") {
        a.s.cached++;
        a.raw += g.savedChars ?? 0;
        a.s.secsSaved += g.savedSecs ?? 0;
      } else if (g.outcome === "pass" || g.outcome === "fail") {
        a.s.ran++;
        a.raw += g.logChars ?? 0;
        a.s.secsRun += g.secs ?? 0;
      }
      if (g.outcome === "fail") a.s.failed++;
      a.shown += g.shownChars ?? 0;
    }
    return [...acc.values()].map((a) => finish(a.s, a.raw, a.shown)).sort((x, y) => y.savedTokens - x.savedTokens || x.process.localeCompare(y.process));
  };
  const processes = group((g) => String(g.gate ?? "(unknown)"));
  const repos = group((g) => String(g.repo ?? "(unknown)"));
  const total = blank("all");
  let raw = 0, shown = 0;
  for (const g of gates) {
    if (g.outcome === "skip") {
      total.cached++;
      raw += g.savedChars ?? 0;
      total.secsSaved += g.savedSecs ?? 0;
    } else if (g.outcome === "pass" || g.outcome === "fail") {
      total.ran++;
      raw += g.logChars ?? 0;
      total.secsRun += g.secs ?? 0;
    }
    if (g.outcome === "fail") total.failed++;
    shown += g.shownChars ?? 0;
  }
  finish(total, raw, shown);
  return {
    method: SAVINGS_METHOD,
    days,
    from: new Date(from).toISOString().slice(0, 10),
    to: new Date(now).toISOString().slice(0, 10),
    total,
    processes,
    projects: repos.length > 1 ? repos : []
  };
}
var tok = (n) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n);
var secs = (s) => s >= 3600 ? `${(s / 3600).toFixed(1)} h` : s >= 60 ? `${Math.round(s / 60)} min` : `${s} s`;
function textTable(rows, first) {
  const head = [first, "ran", "cached", "would have used", "used", "saved", "time saved"];
  const body = rows.map((r) => [r.process, String(r.ran), String(r.cached), `~${tok(r.wouldHaveUsedTokens)}`, `~${tok(r.usedTokens)}`, `~${tok(r.savedTokens)} (${r.savedPct}%)`, secs(r.secsSaved)]);
  const w = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)));
  const line = (cells) => cells.map((c, i) => i === 0 ? c.padEnd(w[i]) : c.padStart(w[i])).join("  ");
  return [line(head), w.map((n) => "-".repeat(n)).join("  "), ...body.map(line)];
}
function savingsText(s) {
  const L = [];
  L.push(`quietloop savings, last ${s.days} day(s) (${s.from} to ${s.to})`, "");
  if (!s.processes.length) {
    L.push("No checks were recorded in this period. Run your checks with quietloop and look again.", "");
    return L.join("\n");
  }
  const t = s.total;
  L.push(`Without quietloop an agent would have read about ${tok(t.wouldHaveUsedTokens)} tokens of check output. It received about ${tok(t.usedTokens)}.`);
  L.push(`Saved: about ${tok(t.savedTokens)} tokens (${t.savedPct}%), and ${secs(t.secsSaved)} of check time that the cache did not repeat.`, "");
  L.push(...textTable(s.processes, "process"), "");
  if (s.projects.length) L.push(...textTable(s.projects, "project"), "");
  L.push(`"would have used" = the full output of the check every time it was needed. "used" = what quietloop returned. This is an upper bound: it assumes the agent would have read every full output each time. ${s.method}.`, "");
  return L.join("\n");
}
var esc = (v) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
function savingsHtml(s) {
  const t = s.total;
  const max = Math.max(1, ...s.processes.map((p) => p.wouldHaveUsedTokens));
  const rows = (list) => list.map((p) => `<tr><td>${esc(p.process)}</td><td class="n">${p.ran}</td><td class="n">${p.cached}</td>
<td class="bar"><div class="b1" style="width:${Math.round(100 * p.wouldHaveUsedTokens / max)}%"></div><div class="b2" style="width:${Math.round(100 * p.usedTokens / max)}%"></div></td>
<td class="n">~${tok(p.wouldHaveUsedTokens)}</td><td class="n">~${tok(p.usedTokens)}</td><td class="n"><b>~${tok(p.savedTokens)}</b> (${p.savedPct}%)</td><td class="n">${secs(p.secsSaved)}</td></tr>`).join("\n");
  const head = (first) => `<tr><th>${first}</th><th>ran</th><th>cached</th><th>would have used / used</th><th>would have used</th><th>used</th><th>saved</th><th>time saved</th></tr>`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>quietloop savings</title>
<style>
body{font:15px/1.5 system-ui,sans-serif;margin:2rem auto;max-width:60rem;padding:0 1rem;color:#14231b}
h1{font-size:1.4rem}.cards{display:flex;gap:1rem;flex-wrap:wrap;margin:1rem 0}
.card{border:1px solid #cfe0d6;border-top:3px solid #1f8a5b;border-radius:6px;padding:.7rem 1rem;min-width:11rem}
.card b{display:block;font-size:1.5rem}table{border-collapse:collapse;width:100%;margin:1rem 0}
th,td{padding:.35rem .5rem;border-bottom:1px solid #e3ece6;text-align:left}th{font-weight:600}.n{text-align:right;white-space:nowrap}
.bar{width:14rem}.b1{background:#c9d8cf;height:.45rem;border-radius:3px}.b2{background:#1f8a5b;height:.45rem;border-radius:3px;margin-top:2px}
.note{color:#4a5d52;font-size:.85rem}
</style></head><body>
<h1>quietloop savings, last ${s.days} day(s)</h1>
<p class="note">${esc(s.from)} to ${esc(s.to)}. Stays on this machine.</p>
<div class="cards">
<div class="card">Would have used<b>~${tok(t.wouldHaveUsedTokens)}</b>tokens without quietloop</div>
<div class="card">Actually used<b>~${tok(t.usedTokens)}</b>tokens</div>
<div class="card">Saved<b>~${tok(t.savedTokens)} (${t.savedPct}%)</b>tokens</div>
<div class="card">Time not repeated<b>${secs(t.secsSaved)}</b>cached checks</div>
</div>
${s.processes.length ? `<h2>By process</h2><table>${head("process")}
${rows(s.processes)}</table>` : "<p>No checks were recorded in this period.</p>"}
${s.projects.length ? `<h2>By project</h2><table>${head("project")}
${rows(s.projects)}</table>` : ""}
<p class="note">Grey bar = would have used, green bar = used. "Would have used" is the full output of the check every time it was needed; "used" is what quietloop returned. It is an upper bound: it assumes the agent would have read every full output each time. ${esc(s.method)}.</p>
</body></html>
`;
}

export {
  SAVINGS_METHOD,
  savings,
  savingsText,
  savingsHtml
};
