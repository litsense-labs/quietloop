// quietloop 0.11.1: built from src/ by scripts/build.mjs. Do not edit; edit src/ and run npm run build.
import { createRequire as __qlCreateRequire } from "node:module";
const require = __qlCreateRequire(import.meta.url);
import {
  savings,
  savingsHtml,
  savingsText
} from "./chunks/chunk-Q6QU4Z7O.js";
import {
  defaultSettingsPath,
  hooksInstalled,
  installHooks,
  stop,
  turnStart,
  uninstallHooks
} from "./chunks/chunk-PT5ZTNXN.js";
import {
  init
} from "./chunks/chunk-F3BGWJOZ.js";
import {
  logCommand
} from "./chunks/chunk-EXXGLEMJ.js";
import {
  serve
} from "./chunks/chunk-4ZBTQIAF.js";
import "./chunks/chunk-HYAQ2BFR.js";
import "./chunks/chunk-YNPJPIK6.js";
import {
  ciCommand
} from "./chunks/chunk-RW3DNZJ7.js";
import {
  importCommand,
  receiptCommand,
  verifyReceiptCommand
} from "./chunks/chunk-MAKQBTD7.js";
import {
  detectCommand,
  policyCommand,
  runsCommand,
  statusCommand,
  validateCommand,
  workflowsCommand
} from "./chunks/chunk-FWPJNUXM.js";
import "./chunks/chunk-5BL3TTVO.js";
import {
  guardCommand,
  repoRoot,
  reviewDone,
  reviewScope,
  runGates,
  why
} from "./chunks/chunk-4VIHGMUT.js";
import "./chunks/chunk-SO7PLK6F.js";
import "./chunks/chunk-N4OI6MOP.js";
import {
  flush,
  setTelemetry,
  telemetryStatus
} from "./chunks/chunk-L36AL3MD.js";
import "./chunks/chunk-IBIYSEEP.js";
import {
  VERSION,
  packageRoot
} from "./chunks/chunk-CZTQ3RNX.js";
import {
  buildEfficiencyReport,
  buildReport,
  efficiencyReport
} from "./chunks/chunk-TPHIYMZ7.js";
import "./chunks/chunk-ACR3BGUZ.js";
import "./chunks/chunk-YZDPU7NN.js";
import "./chunks/chunk-U6V6DTTE.js";
import "./chunks/chunk-G5XGN6KY.js";
import "./chunks/chunk-E3CWBKMM.js";
import "./chunks/chunk-LXU4AH3T.js";

// src/cli.ts
import { writeFileSync, mkdirSync, copyFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
var HELP = `quietloop: keep the AI agent loop quiet. Cached, failures-only checks for AI coding agents

Running checks
  quietloop [quick|full|<workflow>|<job>...] [options]
                                               run checks; skip ones already green on the same inputs
  quietloop run <workflow|job>... [options]    the same, with an explicit verb
      --changed        only what the changed files touch (e.g. related tests, lint on changed files)
      --json           machine-readable result
      --max-lines N    error lines to show (default 40)
      --force          ignore the cache
  quietloop why <job>                          what the cache key is made of, and whether it will skip
  quietloop status [<run-id>|last] [--brief] [--json]
                                               one run: state, jobs, attempts, failure lines
  quietloop log <job> [--grep <text>] [--lines a-b] [--tail n] [--max n] [--context n] [--json]
                                               a bounded slice of a job's full log (default 60 lines, at most 400)
  quietloop runs [--json]                      recent runs, newest first

Config and policy
  quietloop init [--yaml] [--force] [--agents] create the config from package.json / pyproject
                                               (--yaml: quietloop.yml; default .claude/gates.json);
                                               --agents adds the rules for any coding agent to AGENTS.md
  quietloop validate [--json]                  validate the config; exit 1 if invalid or not the pinned policy
  quietloop workflows [--json]                 list workflows and jobs
  quietloop detect [--json]                    config, package manager, tools and adapters found in the repo
  quietloop policy [show|pin|unpin]            the check policy fingerprint; pin/unpin need a person at a terminal

Evidence and review
  quietloop guard [--base <ref>] [--json]      find test/check tampering (deleted or skipped tests, removed or
                                               weakened assertions, silenced checks, weakened settings); exit 1 if any
  quietloop receipt [--workflow <name>] [--base <ref>] [--out <file>] [--json | --in-toto]
                                               evidence of what ran on this exact code, for a PR or CI
  quietloop verify-receipt <receipt.json>      exit 0 only if the receipt (plain or in-toto) is for this exact code
  quietloop import <job> --junit <file> [--note <text>]
                                               record a result run elsewhere; receipts mark it as claimed
  quietloop review-scope [--base <ref>]        write .claude/state/review.diff, say if review is needed
  quietloop review-done                        mark the current code as reviewed
  quietloop ci [workflow] [--base <ref>] [--out <dir>]
                                               in CI: run the checks (default: full), write the receipt files;
                                               on GitHub Actions also the job summary and annotations

Agents and local stats
  quietloop hooks [install|uninstall|status] [--settings <file>]
                                               auto-check when Claude Code finishes (default: ~/.claude/settings.json)
  quietloop mcp                                MCP server (stdio) for any agent
  quietloop install-skill                      install the Claude Code skill into ~/.claude/skills
  quietloop report [--days N] [--out <file>]   savings report from local stats in ~/.quietloop (default 7 days)
  quietloop report --efficiency [--days N] [--json] [--out <file>]
                                               output reduction, estimated tokens avoided, cache hit rate, time saved,
                                               compared with the previous period (estimates, not billing)
  quietloop savings [--days N] [--json] [--html] [--out <file>]
                                               what was saved, per process, and what would have been used without
                                               quietloop (--html writes one self-contained page; estimates)
  quietloop telemetry [on|off|status]          anonymous usage counts (on by default; DO_NOT_TRACK=1 also turns it off)
  quietloop --version | --help`;
var args = process.argv.slice(2);
var cmd = args[0];
var opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : void 0;
};
var errMsg = (e) => e instanceof Error ? e.message : String(e);
if (cmd === "--help" || cmd === "-h" || cmd === "help") {
  console.log(HELP);
} else if (cmd === "--version" || cmd === "-v") {
  console.log(VERSION);
} else if (cmd === "report") {
  const days = opt("--days") !== void 0 ? Number(opt("--days")) : 7;
  if (!Number.isFinite(days) || days <= 0) {
    console.error("--days must be a positive number");
    process.exit(2);
  }
  const eff = args.includes("--efficiency");
  const text = eff ? args.includes("--json") ? JSON.stringify(efficiencyReport(days), null, 2) + "\n" : buildEfficiencyReport(days) : buildReport(days);
  const outFile = opt("--out");
  if (outFile) {
    writeFileSync(outFile, text);
    console.log(`Wrote ${outFile}`);
  } else console.log(text);
} else if (cmd === "savings") {
  const days = opt("--days") !== void 0 ? Number(opt("--days")) : 7;
  if (!Number.isFinite(days) || days <= 0) {
    console.error("--days must be a positive number");
    process.exit(2);
  }
  const s = savings(days);
  const html = args.includes("--html");
  const text = args.includes("--json") ? JSON.stringify(s, null, 2) + "\n" : html ? savingsHtml(s) : savingsText(s);
  const outFile = opt("--out") ?? (html ? "quietloop-savings.html" : void 0);
  if (outFile) {
    writeFileSync(outFile, text);
    console.log(`Wrote ${outFile}`);
  } else console.log(text);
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
  try {
    if (args[1] === "turn-start") turnStart();
    else if (args[1] === "stop") {
      const res = await stop();
      if (res) process.stdout.write(JSON.stringify(res));
    }
  } catch (e) {
    console.error(`quietloop hook: ${errMsg(e)}`);
  }
  process.exit(0);
} else if (cmd === "hooks") {
  const sub = args[1] ?? "status";
  const file = opt("--settings") ?? defaultSettingsPath();
  try {
    if (sub === "install") console.log(`Auto-check installed in ${installHooks(file)}. Claude Code runs quietloop when it finishes a turn that changed code.`);
    else if (sub === "uninstall") console.log(`Auto-check removed from ${uninstallHooks(file)}.`);
    else if (sub === "status") console.log(`Auto-check is ${hooksInstalled(file) ? "installed" : "not installed"} (${file}).`);
    else {
      console.error("Use: quietloop hooks install | uninstall | status");
      process.exit(2);
    }
  } catch (e) {
    console.error(errMsg(e));
    process.exit(2);
  }
} else if (cmd === "mcp") {
  serve();
} else if (cmd === "install-skill") {
  const dest = path.join(homedir(), ".claude", "skills", "quietloop");
  mkdirSync(dest, { recursive: true });
  copyFileSync(path.join(packageRoot(), "skill", "SKILL.md"), path.join(dest, "SKILL.md"));
  console.log(`Installed skill to ${dest}`);
} else {
  const root = repoRoot();
  const rest = args.slice(1);
  try {
    if (cmd === "init") init(root, rest);
    else if (cmd === "why") why(root, rest);
    else if (cmd === "review-scope") reviewScope(root, rest);
    else if (cmd === "review-done") reviewDone(root);
    else if (cmd === "receipt") receiptCommand(root, rest);
    else if (cmd === "verify-receipt") verifyReceiptCommand(root, rest);
    else if (cmd === "import") importCommand(root, rest);
    else if (cmd === "ci") process.exitCode = await ciCommand(root, rest);
    else if (cmd === "guard") guardCommand(root, rest);
    else if (cmd === "workflows") workflowsCommand(root, rest);
    else if (cmd === "validate") validateCommand(root, rest);
    else if (cmd === "status") statusCommand(root, rest);
    else if (cmd === "log") logCommand(root, rest);
    else if (cmd === "runs") runsCommand(root, rest);
    else if (cmd === "detect") detectCommand(root, rest);
    else if (cmd === "policy") policyCommand(root, rest);
    else if (cmd === "run") {
      if (!rest.some((a) => !a.startsWith("--"))) {
        console.error("Use: quietloop run <workflow|job>... [--changed] [--force] [--json]");
        process.exit(2);
      }
      await runGates(root, rest);
    } else await runGates(root, args);
  } catch (e) {
    console.error(errMsg(e));
    process.exit(2);
  }
}
