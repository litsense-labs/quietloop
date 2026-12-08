# Changelog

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
