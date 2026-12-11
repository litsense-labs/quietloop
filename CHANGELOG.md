# Changelog

## 0.11.1

**Security: an agent could get around the tamper guard.** Please upgrade.

- **A change can't loosen the guard that checks it.** Guard settings are now read from the code the change started from as well, and the stricter ones apply. Before, turning the guard off or adding an `allow` entry in the same change hid the findings from runs, receipts and `quietloop ci`. A pinned policy still approves the settings it was pinned with.
- **Committing a change doesn't hide it.** `guard`, `receipt` and check runs compare with the branch the work started from instead of the last commit, and the Claude Code auto-check compares with where the turn started. The output names what it compared with.
- **`QUIETLOOP_POLICY_SHA256` can't override a local pin.** Where there are both, both must match.
- **The auto-check can't be silenced during the turn** by `hook: { enabled: false }` or by deleting the config.
- **More hiding places closed:** tests marked as binary in `.gitattributes`, tests renamed so they no longer run, test files with a space in their name, and the git settings `diff.noprefix` and `diff.mnemonicPrefix`.
- **`receipt --base` refuses an unknown branch or commit** (exit 2). Before, a typo compared with the last commit and could say `VERIFIED`.

What you may notice:

- Receipts on branches say `VERIFIED, WITH FINDINGS TO REVIEW` more often, because committed test changes now show.
- With `block: true` and no pin, removing a test on purpose needs its `allow` entry merged first.
- After pulling someone else's test deletion during a turn, the auto-check may stop once and ask for an explanation.

Also in this version:

- **Smaller `review.diff`.** `review-scope` now writes the diff with one line of context (`-U1`) and leaves out prose and generated files (`*.md`, `docs/**`, lockfiles, snapshots, minified files, source maps). They still appear in the file list, marked `~`, so nothing is hidden. On one real repo the diff went from 39 KB to 25 KB.
- **`validate` hints at inconsistent `inputs`.** When some jobs ignore docs and markdown and others still hash them, `validate` prints a `HINT:` line (and `hints` in `--json`) naming the jobs that re-run on a docs-only edit. It never changes the exit code. Jobs that read prose (markdownlint, vale, prettier, spell checkers) are not flagged.

## 0.11.0

Fixes found by running 0.10.0 against real project shapes, plus one small view for the savings. See `docs/validation-0.11.md`.

- **Cache key hardening.** The key now includes the OS and architecture, the version of the job's toolchain (an allowlisted `--version` probe: dotnet, python, pytest, ruff, mypy, go, cargo, java, mvn, gradle, node, npm, …) and the project's lockfiles and project files, so a dependency or toolchain change can no longer reuse a stale pass. **The first run after upgrading runs every job once.**
- **`init` supports Python and .NET**, and repos with more than one stack (job names are prefixed to stay unique).
- **`verify-receipt` recomputes the verdict** from the receipt's own checks and refuses an edited one (`RECEIPT INCONSISTENT`). Receipts are still unsigned files; see `docs/evidence.md`.
- **`quietloop savings [--days N] [--json] [--html]`**: a simple view of what was saved per process (job) and per project: what an agent would have used without quietloop, what it received, tokens and time saved. `--html` writes one self-contained page. Local only, estimates (bytes ÷ 4), an upper bound.
- **Tamper Guard** now flags skipped .NET tests (`[Fact(Skip=...)]`, `[Ignore]`, `[Skip]`); a 23-case corpus guards against false positives and negatives.
- **`dotnet build` / `dotnet test` failures are recognised** in the compact failure output.

## 0.10.0

Less context for the agent, measured. The checks, receipts, policy pin and tamper guard are unchanged.

- **Smaller failure output.** Repeated messages are shown once with a count (`(×5)`), generic lines that differ only by numbers are collapsed (two shown, the rest counted), and the first stack frame of your own code is kept under an assertion. Lines that name a location or a failing test are never collapsed. When the cap hides lines, the output says how many and how to get them.
- **`quietloop log <job>`** and the MCP tool **`get_job_log`**: a bounded slice of a job's full log (60 lines by default, 400 at most) by `--grep` with context, line range or tail, instead of reading the log file. Full logs are still kept in full.
- **MCP response profiles.** `run_checks` and `run_workflow` take `detail`: `compact` (one line when green), `standard` (default, unchanged), `detailed`, `full`. The non-default profiles also return a small `structuredContent` result. In the repository's own measurement a noisy failure was 706 bytes in `compact` against 2,113 in `standard`, and the tool list shrank from 4,169 to about 3,350 bytes even with the new tool.
- **Per-run efficiency record** in `--json` (`efficiency`): raw output bytes, bytes returned, reduction, estimated tokens (bytes ÷ 4) and tokens avoided, jobs executed / skipped / passed / failed, time run and avoided. Estimates only; not provider billing.
- **`quietloop report --efficiency [--days N] [--json]`**: reduction, estimated tokens avoided, cache hit rate, time saved, run success rate and the size of MCP replies, compared with the previous period. Local only; no dashboard.
- **`envVars` in the config**: names of environment variables whose (hashed) values join the cache key, so `NODE_ENV=production` after a green run no longer skips the checks when you listed it. Off unless listed; configs without it keep their cache keys and policy pins.
- Agent rules (`AGENTS.md` block, skill, MCP instructions) now point to `quietloop log` / `get_job_log` instead of opening whole log files.
- An audit of what already existed and what was measured is in `docs/efficiency-audit.md`.

## 0.9.1

- Documentation: the README is rewritten as a complete guide (configuration, adapters, receipts and verdicts, the policy pin, the GitHub Action inputs and outputs, the security model and troubleshooting). No code changes.

## 0.9.0

quietloop becomes a small workflow engine for checks. Existing `.claude/gates.json` files keep working and run on the same engine.

- **`quietloop.yml`**: jobs with `run` (a program and its arguments, no shell), `shell` or an `adapter`; `needs`, `cwd`, `timeout`, `retries`, `optional`, per-job `changed` commands; named workflows of parallel steps with a concurrency limit. The whole file is validated before anything runs, with every problem listed. See [docs/config.md](docs/config.md) and [examples/](examples/).
- **Engine**: jobs move through CREATED, VALIDATED, QUEUED, RUNNING and SUCCEEDED / FAILED / CANCELLED, or BLOCKED when a job they need failed. Retries mark a pass after a failure as FLAKY. Timeouts and Ctrl+C stop the whole process tree. A second run in the same repository waits for the first. Every run is journaled; a run whose process died shows as INTERRUPTED.
- **Adapters** for TypeScript, Vitest, Jest, Playwright Test, npm scripts, builds and any tool that writes JUnit XML. Results come from the tool's own report: exit 0 with failed tests, no tests at all, or a build that didn't rewrite its outputs all fail. Tools run from `node_modules`, never downloaded. See [docs/adapters.md](docs/adapters.md).
- **Receipt v3**: each check says whether quietloop **observed** it or it was **claimed** (`quietloop import <job> --junit <file>`), whether it is mandatory, its test counts and tool version; the receipt records the config, workflow and policy fingerprints. New verdict `verified-with-claims`. Optional jobs are listed but do not decide the verdict. `verify-receipt` still reads v1 and v2. See [docs/evidence.md](docs/evidence.md).
- **Policy pin**: `quietloop policy pin` (a person at a terminal only; refused in CI, under AI agents and through MCP) or `QUIETLOOP_POLICY_SHA256` / the Action's `policy` input in CI. A run whose check config differs from the pin is blocked.
- **New commands**: `run`, `status`, `runs`, `validate`, `workflows`, `detect`, `policy`, `import`, `init --yaml`, `receipt --workflow`. Every command is documented in [docs/commands.md](docs/commands.md).
- **MCP**: new tools `run_workflow`, `detect_project`, `list_workflows`, `validate_workflow`, `get_execution_status`, `get_execution_report`, `verify_receipt`. No tool can pin the policy, import a claim or skip a mandatory job.
- **Redaction**: secret-looking environment values (including a job's own env) and token shapes, including passwords in URLs, are cut from logs as they are written.
- **Changed behaviour**: every job, including `.claude/gates.json` gates, now has a timeout, 60 minutes unless set. When `quick` or `full` isn't defined, it means every job instead of an error.
- **Inside**: rewritten in TypeScript with Zod; Zod and YAML are bundled into `dist/`, so installing quietloop still installs nothing else.

## 0.8.2

- **Security: shell injection in `--changed` mode.** Changed file names were put into the gate command inside double quotes, where a POSIX shell still runs `$(…)` and backticks, so a file with a crafted name could run a command when `quietloop --changed` (or the auto-check hook) ran on Linux or macOS. Names are now single-quoted for POSIX shells. On Windows, names that cmd.exe would expand (`%`, `!`) or can't quote (`"`) are refused, as are control characters everywhere; when a name is refused, the full gate runs instead, so nothing goes unchecked. Upgrade if you use `--changed` or the hooks.
- `--changed` now sees non-ASCII file names (git quoted them before, so they never matched).

## 0.8.1

- **Report: honest agent adoption.** Each tool call is counted once (transcripts repeat lines, which doubled both sides). quietloop counts only when it is the command run, not when a path or `git -C` mentions it. Raw checks no longer include E2E scripts (`test:e2e`, `test:journey`) or text in quotes, heredocs and commit messages. Single-file test runs (`vitest run a.test.ts`, `pytest tests/test_x.py::t`) are shown apart and left out of the percentage.

## 0.8.0

- **GitHub Action** (`uses: litsense-labs/quietloop@v0.8.0`): runs your checks on pull requests and pushes, compares the pull request with its target branch for test tampering, writes the receipt to the job summary, marks findings on the changed lines and uploads the receipt files. With `attest: true` the receipt is signed with a GitHub artifact attestation, which anyone can check with `gh attestation verify`. Check logs are never uploaded and anonymous usage counts are off inside the action.
- **`quietloop ci`**: the same for any CI system. It runs the checks, writes `quietloop-receipt.json`, `.intoto.json` and `.md`, and exits 1 when a check fails (or when findings block).
- **Receipt v2**: each check records its command, exit code and a SHA-256 digest of its output, and the receipt records where it ran (quietloop, Node.js, OS, CI run). `quietloop receipt --in-toto` writes an in-toto Statement v1 whose subject is the git tree. `verify-receipt` reads v1, v2 and in-toto receipts.
- **Tamper guard `assert-weakened`**: flags an exact assertion swapped for a weak one, such as `toBe(100)` → `toBeDefined()`, `toHaveBeenCalledWith(x)` → `toHaveBeenCalled()`, `assertEqual` → `assertTrue`, `assert.Equal` → `assert.NotNil`. Works for JavaScript/TypeScript, Python, Go, Java and C#.
- A receipt with findings but all checks green now says "To review" instead of "Not verified because".

## 0.7.0

- **Tamper guard** (`quietloop guard`): finds changes that make checks pass without fixing anything: deleted or skipped tests, removed assertions, changed expected values, silenced lint/type checks, weakened check settings, edits to test scripts and gate config. Shown as warnings after every run; `"guard": { "block": true }` makes them fail the run. In the Claude Code auto-check, findings that are new in the agent's turn block once.
- **Verification receipt** (`quietloop receipt`, `quietloop verify-receipt`): proof of what passed on exactly this code, with tamper findings, for a pull request or CI.
- **Any agent**: `quietloop init --agents` writes the rules into `AGENTS.md` (and `CLAUDE.md` when present); `quietloop mcp` is a dependency-free MCP server with `run_checks`, `guard`, `receipt` and `review_scope`.
- MIT licence, security policy, contributing guide, CI on Linux, Windows and macOS. Node.js 22 or later.

## 0.6.0

- Telemetry through a neutral relay; generic README and skill.

## 0.5.x

- Per-gate inputs and hidden inputs in the cache key, parallel steps, changed-files mode, `--json`, `--max-lines`, flaky flag, errors grouped by file, `quietloop why`, Claude Code auto-check hooks.

## 0.1.0 – 0.4.x

- Cached, failures-only checks; review scoping; local stats and savings report; anonymous usage counts.
