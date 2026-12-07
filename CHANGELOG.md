# Changelog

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
