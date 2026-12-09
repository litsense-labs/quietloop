# Context and token efficiency: audit (2026-12-09, v0.9.1)

Method: read the code (`gate.ts`, `exec.ts`, `mcp.ts`, `stats.ts`, `journal.ts`, `receipt.ts`), then measured real MCP payloads
(`handle()` in `dist/mcp.js`) in a scratch repo with a noisy passing job (4,000 lines) and a noisy failing job (3,300 lines),
with an isolated stats home. The README was not taken as evidence.

## What already exists (do not rebuild)

| Capability | Where | State |
|---|---|---|
| Cache keyed on inputs, command, Node version, env files, key commands, tool | `gate.ts` `keyParts` | Works. Only passes are cached, never failures. |
| Failures-only output, ANSI stripped, stack noise dropped, exact duplicates removed, grouped by file | `extractErrors`, `formatFailures` | Works. |
| Bounded output (`--max-lines`, default 40) with a "first N lines shown" note | `check` | Works, but see gaps. |
| Full log kept locally, path printed | `.claude/state/logs/*.log` | Works. |
| Estimated tokens (chars ÷ 4) saved, local report, telemetry counts | `stats.ts` | Works, but only counts CLI stdout. |
| Structured JSON output | `--json` | CLI only; MCP does not use it. |
| Receipts, policy pin, tamper guard | `receipt.ts`, `policy.ts`, `guard.ts` | Out of scope; must stay intact. |

## Measured baseline (MCP, bytes of the whole JSON-RPC reply; tokens ≈ bytes ÷ 4)

| Call | Bytes | ≈ tokens |
|---|---|---|
| `initialize` | 422 | 105 |
| `tools/list` (paid once per session by every agent) | 4,169 | 1,040 |
| `run_checks`, all green, cached or not | 161 | 40 |
| `run_checks`, one noisy failing job (300 failure lines, 40 shown) | 1,940 | 485 |
| `get_execution_status` / `get_execution_report` (green run) | 241 | 60 |
| `list_workflows` / `detect_project` / `validate_workflow` | 300–390 | 75–97 |

Real week (this machine, 2026-12-02 to 12-09): 144 runs, 98% fewer tokens than raw logs, 2.3 h of check time not spent.
Agents still ran 496 raw check commands against 152 through quietloop (23% adoption), so the largest remaining
waste is bypass, not output size.

## Findings

1. **Successful output is already near the floor** (40 tokens). Little to win there; the win is keeping it that small
   in more situations (e.g. a green run that prints tamper notes or retry notes).
2. **The fixed cost is the tool list**: about 1,040 tokens per session, 26 times a typical green run. Descriptions can be
   cut roughly in half without losing meaning, and `initialize` instructions can point at the tool list.
3. **Failure output has no way to ask for more.** It prints "first 40 lines shown" and a log path. An agent that needs line
   41 reads the whole log file (the expensive path) or guesses. There is no bounded log reader, no per-job diagnostic call.
4. **Duplicates are only removed when byte-identical.** `FAIL a.test.ts > case 1` and `... case 2` both stay; repeated
   assertion messages that differ only by a number or path are not collapsed. No context lines are kept around a failure
   (the assertion line is kept, the "expected / received" lines after it are not unless they match a pattern).
5. **No response profiles in MCP.** One verbosity for everyone; `get_execution_report` has the same payload as `status`
   for a green run and no way to request failure detail.
6. **MCP returns human text only.** No `structuredContent`, so an agent re-parses prose.
7. **Measurement stops at CLI stdout.** It ignores the MCP overhead (tool list, JSON wrapping) and does not record raw
   bytes versus returned bytes per run, or cached-job counts per run in a form `report` can trend. Token numbers are
   labelled "~" but the method is only in a footnote.
8. **Cache correctness** (probed in a scratch repo):
   - Correct: new untracked file, edit inside inputs, deleted file, same-size edit, failing run never cached, fixed code re-runs.
   - **Gap A (possible wrong hit):** environment variables are not in the key. `NODE_ENV=production` after a green run is a
     SKIP. Tests that read env can pass locally and fail elsewhere. Needs an opt-in list of env var names in the key.
   - **Gap B (by design, document it):** files outside a job's `inputs` never invalidate it. An overly narrow `inputs` is the
     user's responsibility; `quietloop why` explains a skip.
   - **Gap C (efficiency, not correctness):** one remembered key per job, so reverting to an earlier passing state re-runs.
   - OS and architecture are not in the key; fine while state is local and gitignored, wrong if someone shares it. Add them.
9. **Reliability**: interrupted runs are detected (INTERRUPTED) and never cached. Tests exist for most paths, but not for
   large-output truncation, MCP payload size, or the cache cases above as an adversarial suite.

## Implementation sequence (each slice ends with the full suite green; no slice weakens a check)

1. **Output reduction** (`gate.ts`): collapse repeated messages that differ only by numbers/paths into one line with a count;
   keep up to 2 context lines after a failure line; always state truncation as "N more lines hidden" with the way to get them;
   new `quietloop log <job> [--grep text] [--lines a-b] [--tail n]` (bounded, redacted, local files only).
2. **MCP profiles and diagnostics** (`mcp.ts`): `profile` = compact | standard | detailed | full on `run_checks`,
   `run_workflow` and `get_execution_report`; compact green = one line; `structuredContent` alongside text;
   new read-only tool `get_job_log` (bounded slice of a job's log); shorter tool descriptions. Default stays `standard`
   (today's behaviour) so existing agents are unchanged.
3. **Measurements** (`gate.ts`, `stats.ts`): per-run efficiency record: raw output bytes, bytes returned, reduction %,
   estimated tokens (documented method: ceil(bytes ÷ 4)), jobs executed/skipped/passed/failed, seconds avoided.
   Included in `--json` and in the run journal. Labelled "estimate" everywhere; no billing claims.
4. **Report** (`stats.ts`, `commands.ts`): `quietloop report --efficiency [--days n] [--json]` with a comparison against the
   previous period. No dashboard.
5. **Cache hardening** (`config.ts`, `gate.ts`): opt-in `envVars: [NAMES]` in the key (values hashed, never printed),
   OS/arch in the key, and a keep-last-3 key history per job.
6. **Tests**: adversarial cache suite, large and truncated output, MCP payload-size budgets as assertions, profile
   consistency, receipt/policy/guard regression, mandatory vs optional.
7. **Agent compatibility and docs**: drive the real stdio server through the exact call sequence Claude Code and Codex
   use (initialize, tools/list, run, read log, fix, rerun, receipt); update skill, AGENTS.md block, README, docs, CHANGELOG;
   version 0.10.0. Instructions never suggest skipping a mandatory check or editing tests to pass.

## Honest limits

- Token numbers are estimates (bytes ÷ 4). They are not provider billing.
- Claude Code and Codex cannot be run interactively from here; compatibility is tested by replaying their MCP call
  sequence against the real server, and by the existing Claude Code hook path. A live Codex session is a manual step.
- Raw-command bypass (23% adoption) is changed by agent instructions and hooks, not by output size; reported, not solved here.
