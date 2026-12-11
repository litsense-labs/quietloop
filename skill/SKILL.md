---
name: quietloop
description: How to run checks (type-check, lint, unit, integration, build), avoid test tampering, write a verification receipt and prepare a code review with the least tokens, in any repo that has `quietloop.yml` or `.claude/gates.json`. Use whenever you would run npm run verify / test / lint / build / test:integration, spawn a verify-runner, or review a diff before commit. Also explains the quietloop auto-check message that can appear when you finish a turn.
---

# Quietloop: code runs the steps, the AI reads only failures

Each repo has `quietloop.yml` (or the older `.claude/gates.json`): the check jobs, the files each depends on, `quick`/`full` workflows (jobs in `[ ]` run in parallel) and `reviewTriggers`. `quietloop workflows` lists them; `quietloop status` shows what the last run did, job by job.
The runner is the `quietloop` command. A gate is skipped when it already passed on exactly the same inputs. It stops at the first red step and prints at most 40 error lines, grouped by file (repeats counted, similar lines collapsed, the first stack frame of your own code kept), and says how many more are hidden. Full logs stay in `.claude/state/logs/` (gitignored).

## Rules

1. **Run checks with the runner, from the repo root, in the main thread:**
   - `quietloop --changed` **while working** (default): type-check, plus lint and tests only for the changed files. Takes seconds.
   - `quietloop full` **before any commit**: everything, including integration and build. Use a Bash timeout of 600000.
   - `quietloop` (`quick`): type-check, lint and all unit tests, when you want the whole quick set.
   - One gate: `quietloop lint`. Machine-readable output: `--json`. More error lines: `--max-lines 80`.
   Don't run the raw npm commands, and don't spawn a subagent (verify-runner) for gates.
2. **Read only the summary.** If it says lines are hidden, ask for exactly what you need: `quietloop log <gate> --grep <text> [--context 2]`, `--lines 40-80` or `--tail 30` (at most 400 lines). Never open a whole log file. Through MCP use `detail: "compact"` for the shortest reply and the `get_job_log` tool for the same slices.
3. **After a fix, re-run the same command.** Gates whose inputs didn't change are skipped for free. If a skip looks wrong, run `quietloop why <gate>`. Use `--force` only for a change the key can't see (for example a database change).
4. **FLAKY** on a PASS line means that check failed earlier on the same code. Don't change code for it; mention it to the user.
5. **Auto-check:** when you finish a turn that changed code, quietloop may stop you with "quietloop auto-check (round N of 3): checks are red". Fix the cause and finish again. Don't weaken or delete tests to make them pass. If a failure is unrelated to your change, say so plainly.
6. **Review:** run `quietloop review-scope` (add `--base master` or `--base main` to review a whole branch).
   - `REVIEW: NEEDED` → spawn the repo's reviewer agent if it has one, otherwise a general reviewer. Tell it to read `.claude/state/review.diff` plus only the files marked `!`, and not to explore.
   - `REVIEW: optional` → review the small diff yourself, with no subagent.
   - `already done` or `nothing changed` → skip.
   After the findings are handled and the code is unchanged, run `review-done`.
7. Repo rules still win. If a repo's CLAUDE.md demands a gate (for example `full` green before every commit), the runner is how you meet it, not a reason to skip it. Report exactly which gates ran, which were cached, and which were not run.
8. If the output contains `quietloop: your 1-week savings report is ready`, tell the user straight away, with the file path and its summary table. `quietloop report` prints the current numbers on request.
9. E2E (Playwright) is not in the runner. Run it as the repo's instructions say.
10. **Tamper guard.** `GUARD:` / `TAMPER` lines list changes that can make checks pass without fixing anything (deleted or skipped tests, removed assertions, exact assertions swapped for weak ones such as `toBeDefined()`, changed expected values, new lint/type suppressions, weakened settings). Never make checks green that way. If such a change is genuinely right (for example a test for code you removed), keep it and tell the user plainly what and why. Committing doesn't clear a finding, and loosening the guard's settings has no effect in the same change. The auto-check stops you once for findings that are new in your turn.
11. **Receipt.** When you hand work over (final summary, commit message body or pull request), run `quietloop receipt` and include its output. Don't claim a check passed if the receipt says "not run" or "FAIL". In CI, `quietloop ci` (or the quietloop GitHub Action) runs the checks and writes the receipt; don't edit receipt files by hand.

If a repo has neither, run `quietloop init --yaml`, then `quietloop validate`, and check its inputs and reviewTriggers. Never edit the check config to make checks pass, and never try to pin or unpin the check policy (`quietloop policy`): that is the user's decision. If a run says `POLICY: BLOCKED`, tell the user the check config changed and needs their approval. If the command is missing, tell the user it needs to be installed (see the quietloop README).
