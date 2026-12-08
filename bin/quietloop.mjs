#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { repoRoot, runGates, reviewScope, reviewDone, why } from "../src/gate.mjs";
import { init } from "../src/init.mjs";
import { guardCommand } from "../src/guard.mjs";
import { receiptCommand, verifyReceiptCommand } from "../src/receipt.mjs";
import { ciCommand } from "../src/ci.mjs";
import { serve } from "../src/mcp.mjs";
import { buildReport } from "../src/stats.mjs";
import { telemetryStatus, setTelemetry, flush } from "../src/telemetry.mjs";
import { turnStart, stop, installHooks, uninstallHooks, hooksInstalled, defaultSettingsPath } from "../src/hook.mjs";

const pkgDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const HELP = `quietloop: keep the AI agent loop quiet. Cached, failures-only checks for AI coding agents

  quietloop [quick|full|<gate>...] [options]   run checks; skip ones already green on the same inputs
      --changed        only what the changed files touch (e.g. related tests, lint on changed files)
      --json           machine-readable result
      --max-lines N    error lines to show (default 40)
      --force          ignore the cache
  quietloop why <gate>                         what the cache key is made of, and whether it will skip
  quietloop review-scope [--base <ref>]        write .claude/state/review.diff, say if review is needed
  quietloop review-done                        mark the current code as reviewed
  quietloop guard [--base <ref>] [--json]      find test/check tampering (deleted or skipped tests, removed or
                                               weakened assertions, silenced checks, weakened settings); exit 1 if any
  quietloop receipt [--base <ref>] [--out <file>] [--json | --in-toto]
                                               proof of what passed on this exact code, for a PR or CI
  quietloop verify-receipt <receipt.json>      exit 0 only if the receipt (plain or in-toto) is for this exact code
  quietloop ci [profile] [--base <ref>] [--out <dir>]
                                               in CI: run the checks (default: full), write the receipt files;
                                               on GitHub Actions also the job summary and annotations
  quietloop hooks [install|uninstall|status] [--settings <file>]
                                               auto-check when Claude Code finishes (default: ~/.claude/settings.json)
  quietloop init [--force] [--agents]          create .claude/gates.json from package.json / pyproject;
                                               --agents adds the rules for any coding agent to AGENTS.md
  quietloop report [--days N] [--out <file>]   savings report from local stats in ~/.quietloop (default 7 days)
  quietloop telemetry [on|off|status]          anonymous usage counts (on by default; DO_NOT_TRACK=1 also turns it off)
  quietloop install-skill                      install the Claude Code skill into ~/.claude/skills
  quietloop mcp                                MCP server (stdio) with tools run_checks, guard, receipt, review_scope
  quietloop --version | --help`;

const args = process.argv.slice(2);
const cmd = args[0];
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

if (cmd === "--help" || cmd === "-h" || cmd === "help") {
  console.log(HELP);
} else if (cmd === "--version" || cmd === "-v") {
  console.log(JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8")).version);
} else if (cmd === "report") {
  const days = opt("--days") !== undefined ? Number(opt("--days")) : 7;
  if (!Number.isFinite(days) || days <= 0) { console.error("--days must be a positive number"); process.exit(2); }
  const text = buildReport(days);
  const outFile = opt("--out");
  if (outFile) { writeFileSync(outFile, text); console.log(`Wrote ${outFile}`); }
  else console.log(text);
} else if (cmd === "telemetry") {
  const sub = args[1] ?? "status";
  if (sub === "on" || sub === "off") {
    setTelemetry(sub === "on");
    console.log(`quietloop telemetry is now ${sub}.`);
  } else if (sub === "status") {
    const s = telemetryStatus();
    console.log(`quietloop telemetry: ${s.on ? "on" : "off"} (${s.why}). It sends anonymous counts only: never code, logs, commands, or file/repo names.`);
  } else if (sub === "flush") {
    console.log(JSON.stringify(await flush({ force: true })));
  } else {
    console.error("Use: quietloop telemetry on | off | status");
    process.exit(2);
  }
} else if (cmd === "hook") {
  // Called by Claude Code. Never fail the agent because of quietloop itself.
  try {
    if (args[1] === "turn-start") turnStart();
    else if (args[1] === "stop") {
      const res = await stop();
      if (res) process.stdout.write(JSON.stringify(res));
    }
  } catch (e) {
    console.error(`quietloop hook: ${e.message}`);
  }
  process.exit(0);
} else if (cmd === "hooks") {
  const sub = args[1] ?? "status";
  const file = opt("--settings") ?? defaultSettingsPath();
  try {
    if (sub === "install") console.log(`Auto-check installed in ${installHooks(file)}. Claude Code runs quietloop when it finishes a turn that changed code.`);
    else if (sub === "uninstall") console.log(`Auto-check removed from ${uninstallHooks(file)}.`);
    else if (sub === "status") console.log(`Auto-check is ${hooksInstalled(file) ? "installed" : "not installed"} (${file}).`);
    else { console.error("Use: quietloop hooks install | uninstall | status"); process.exit(2); }
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
} else if (cmd === "mcp") {
  serve(); // stdio MCP server for any agent; runs until stdin closes
} else if (cmd === "install-skill") {
  const dest = path.join(homedir(), ".claude", "skills", "quietloop");
  mkdirSync(dest, { recursive: true });
  copyFileSync(path.join(pkgDir, "skill", "SKILL.md"), path.join(dest, "SKILL.md"));
  console.log(`Installed skill to ${dest}`);
} else {
  const root = repoRoot();
  if (cmd === "init") init(root, args.slice(1));
  else if (cmd === "why") why(root, args.slice(1));
  else if (cmd === "review-scope") reviewScope(root, args.slice(1));
  else if (cmd === "review-done") reviewDone(root);
  else if (cmd === "receipt") receiptCommand(root, args.slice(1));
  else if (cmd === "verify-receipt") verifyReceiptCommand(root, args.slice(1));
  else if (cmd === "ci") process.exitCode = await ciCommand(root, args.slice(1));
  else if (cmd === "guard") guardCommand(root, args.slice(1), () => {
    try { return JSON.parse(readFileSync(path.join(root, ".claude", "gates.json"), "utf8")); } catch { return {}; }
  });
  else await runGates(root, args);
}
