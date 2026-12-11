# quietloop

[![npm](https://img.shields.io/npm/v/quietloop)](https://www.npmjs.com/package/quietloop)
[![CI](https://github.com/litsense-labs/quietloop/actions/workflows/ci.yml/badge.svg)](https://github.com/litsense-labs/quietloop/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
![Node.js 22+](https://img.shields.io/badge/node-%3E%3D22-brightgreen)

**Cheap, honest verification for AI coding agents.**

quietloop runs your project's checks (type-check, lint, tests, build) as a small, deterministic workflow. It skips work that has already passed on identical inputs, reports only the lines that matter when something fails, detects changes that weaken your tests, and records a verifiable receipt of exactly what ran on exactly which code. There is no AI inside quietloop: it is plain code, so the same inputs always produce the same result.

It works with any coding agent (Claude Code, Codex, Cursor, Gemini CLI, Copilot) and just as well for people at a terminal or in CI.

```text
GATES full @ tree 31bc7971 (my-app)
  type-check   SKIP (passed on this exact code)
  lint         SKIP (passed on this exact code)
  test         PASS 44s, 412 of 412 test(s) passed
  integration  FAIL 12s (exit 1) full log: .claude/state/logs/integration.log
--- integration: 2 of 2 error lines ---
 FAIL  tests/integration/orders.test.ts > PATCH refuses another account
AssertionError: expected 200 to be 403
(not run: build)
RESULT: FAIL (integration)
```

## Contents

- [Why quietloop](#why-quietloop)
- [Features](#features)
- [Installation](#installation)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Running checks](#running-checks)
- [How caching works](#how-caching-works)
- [Tool adapters](#tool-adapters)
- [Tamper guard](#tamper-guard)
- [Verification receipts](#verification-receipts)
- [Policy pin](#policy-pin)
- [Continuous integration](#continuous-integration)
- [Using with AI agents](#using-with-ai-agents)
- [Command reference](#command-reference)
- [Security model](#security-model)
- [Privacy and telemetry](#privacy-and-telemetry)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [License](#license)

## Why quietloop

AI coding agents verify their work by running the same checks a developer would. That loop has three recurring problems.

| Problem | What happens | What quietloop does |
|---|---|---|
| **Cost** | Agents spend a large share of their token budget running checks, reading long logs that say everything passed, and re-running checks on code that did not change. | Caches each check against its exact inputs and prints only failure lines. A green run costs a few lines of output. |
| **False "done"** | Under pressure to finish, an agent may delete or skip a test, remove an assertion, change an expected value, or silence a lint or type error. | The tamper guard reports these changes on every run, and a pinned check policy blocks runs whose checks were weakened. |
| **Unclear evidence** | A reviewer cannot easily tell what was actually checked on the code in front of them. | A receipt lists every check, its result, its command and an output digest, tied to the exact git tree, with an option to sign it in CI. |

## Features

**Running checks**
- **Workflows of jobs.** Declare jobs in `quietloop.yml` with dependencies, timeouts, retries, working directories and optional jobs, and group them into workflows whose steps run in parallel.
- **Validated before running.** The whole configuration is checked with a strict schema first: unknown keys, cycles, missing jobs and paths outside the repository are all reported at once.
- **No shell by default.** Jobs given as a program and its arguments run directly, so quoting, `$(...)` and `;` in arguments are never interpreted.
- **Tool adapters** for TypeScript, Vitest, Jest, Playwright Test, npm scripts, builds and any tool that writes JUnit XML (pytest, .NET and more). Results come from the tool's own report.
- **Node, Python and .NET projects, and mixed repositories.** `quietloop init` recognises `package.json`, `pyproject.toml` (ruff, mypy, pytest) and .NET solutions and projects (`dotnet test`, `dotnet build`), and prefixes job names when a repository has more than one stack.
- **Changed-files mode** for fast iteration: lint and test only what the changed files touch.
- **Reliable execution.** Per-job timeouts and cancellation stop the whole process tree; a second run in the same repository waits for the first; every run is journaled, and a run whose process died is reported as interrupted.

**Saving tokens and time**
- **Input-aware cache.** Each job is keyed on the files it reads, its command, the tool and runtime versions, declared environment files and variables, the operating system and architecture, the toolchain version (dotnet, python, go, ...) and the project's lockfiles and project files, so a dependency or toolchain change never reuses an old pass.
- **Failures only, and less of them.** Error lines are extracted per tool (TypeScript, ESLint, Vitest, pytest, ruff, mypy, `dotnet`), grouped by file, with repeats counted and stack noise removed. Full logs stay on disk, and `quietloop log` or the MCP tool `get_job_log` returns a bounded slice of one on request.
- **Savings view.** `quietloop savings` shows, per process and per project, what an agent would have used without quietloop, what it received, and the tokens and time saved; `--html` writes one self-contained page. `quietloop report --efficiency` compares periods. Local only; token figures are estimates, not provider billing.
- **Flaky detection.** A job that passes on inputs it just failed on is flagged, so agents don't "fix" code that works.

**Honest evidence**
- **Tamper guard** for deleted or skipped tests (JavaScript, Python, Go, Java and .NET), removed or weakened assertions, changed expected values, new suppressions and weakened settings.
- **Verification receipts** in Markdown, JSON or in-toto format, distinguishing results quietloop observed from results reported to it. `verify-receipt` recomputes the verdict, so an edited receipt is refused.
- **Policy pin** that blocks runs when the definition of "green" changes without a person's approval.
- **GitHub Action** that annotates pull requests, writes the receipt to the job summary and can sign it with an artifact attestation.

**Integration**
- **Any agent:** an `AGENTS.md` rules block, an MCP server (with `compact`, `standard`, `detailed` and `full` reply sizes), and a Claude Code skill with an optional auto-check hook.
- **Zero dependencies to install.** quietloop's two libraries (Zod and YAML) are bundled into the package.

## Installation

Requirements: **Node.js 22 or later** and **git**. quietloop runs on Linux, macOS and Windows.

```bash
npm install -g quietloop
quietloop --version
```

Or run it without installing: `npx quietloop`.

Optional, for Claude Code users:

```bash
quietloop install-skill        # teaches Claude Code how to use quietloop
quietloop hooks install        # runs the checks automatically when Claude finishes a turn
```

## Quick start

```bash
cd your-repo
quietloop init --yaml          # 1. write quietloop.yml from your package.json scripts
quietloop validate             # 2. check the configuration
quietloop workflows            # 3. see the jobs and workflows it defines
quietloop                      # 4. run the quick workflow while you work
quietloop --changed            #    or only what your changes touch
quietloop full                 # 5. run everything before you commit
quietloop receipt              # 6. print the evidence for your pull request
```

`init` also adds `.claude/state/` (cache, logs and run journal) to `.gitignore`. Review the generated `inputs` and `reviewTriggers` so they fit your repository.

## Configuration

quietloop reads `quietloop.yml` (or `quietloop.yaml`) from the repository root.

```yaml
version: 1
project:
  name: my-app
defaults:
  timeout: 15m
  inputs: ["**", "!**/*.md", "!docs/**"]   # docs never affect type-check, lint or tests

jobs:
  type-check:
    adapter: tsc

  lint:
    run: [npm, run, lint]                 # a program and its arguments: no shell
    changed:
      run: [npx, eslint, "{files}"]       # in --changed mode, lint only the changed files
      match: ["**/*.{ts,tsx,js,jsx}"]

  test:
    adapter: vitest
    changed: true                         # vitest related <changed files>
    retries: 1

  build:
    adapter: build
    with: { outputs: [dist/index.html] }  # fails if the build doesn't rewrite this file
    needs: [type-check]
    inputs: ["**"]
    timeout: 30m

  e2e:
    adapter: playwright
    needs: [build]
    optional: true                        # reported, but doesn't fail the workflow

workflows:
  quick: [[type-check, lint, test]]       # one step: three jobs in parallel
  full:
    description: Before a commit
    jobs: [[type-check, lint, test], build, e2e]

env: [.env.local]                         # hashed into every cache key, never stored
reviewTriggers: ["src/api/**", "**/*auth*"]
```

**Jobs** use exactly one of `adapter` (a tool adapter), `run` (a program and its arguments, no shell) or `shell` (a command line, when you need pipes or `&&`). Each job may set `inputs`, `needs`, `cwd`, `timeout` (default 60 minutes), `retries`, `optional` and `changed`.

**Workflows** are lists of steps; a step is a job or a list of jobs that run in parallel. A job's `needs` always run first, even if the workflow does not list them. When `quick` or `full` is not defined, it means every job.

| Document | Contents |
|---|---|
| [docs/config.md](docs/config.md) | Every key, its type and limits, how programs are found, and the run lifecycle |
| [docs/adapters.md](docs/adapters.md) | Each adapter's command, the report it reads and its options |
| [examples/](examples/) | Working configurations for a Node app, a monorepo and a Python service |

<details>
<summary>The original <code>.claude/gates.json</code> format (still supported)</summary>

Repositories set up with quietloop 0.8 or earlier keep working without changes. Gates are shell commands and profiles become workflows; both run on the same engine. When both files exist, `quietloop.yml` is used.

```json
{
  "gates": {
    "type-check": { "cmd": "npm run type-check", "inputs": ["**", "!**/*.md", "!docs/**"] },
    "lint": {
      "cmd": "npm run lint",
      "inputs": ["**", "!**/*.md", "!docs/**"],
      "changed": "npx eslint {files}",
      "changedMatch": ["**/*.{ts,tsx,js,jsx,mjs,cjs}"]
    },
    "test": { "cmd": "npm test", "inputs": ["**", "!**/*.md", "!docs/**"] },
    "build": { "cmd": "npm run build" }
  },
  "env": [".env.local"],
  "profiles": {
    "quick": [["type-check", "lint", "test"]],
    "full": [["type-check", "lint", "test"], "build"]
  },
  "reviewTriggers": ["src/api/**", "**/*auth*"],
  "hook": { "enabled": true, "profile": "quick", "changed": true }
}
```

</details>

## Running checks

```bash
quietloop                      # the quick workflow
quietloop full                 # the full workflow
quietloop run lint test        # named jobs or workflows
quietloop --changed            # changed-files mode
quietloop full --json          # machine-readable result
```

| Option | Effect |
|---|---|
| `--changed` | Jobs with a `changed` setting run only on the changed files; jobs whose inputs did not change are skipped. |
| `--force` | Ignore the cache and run every job. |
| `--json` | Print a single JSON object with each job's outcome, test counts, failure lines and the run id. |
| `--max-lines N` | Show up to N failure lines (default 40). |

**What a run does.** quietloop validates the configuration, waits if another run is active in the same repository, then moves each job through `QUEUED → RUNNING → SUCCEEDED | FAILED | CANCELLED` (or `BLOCKED` when a job it needs failed). After the first mandatory failure no new job starts; running jobs finish. Ctrl+C cancels the run and stops every child process.

**After a run.** `quietloop status` shows the last run job by job (state, attempts, time, test counts, failure lines); `quietloop runs` lists recent runs. Both read the journal in `.claude/state/runs/`.

**Exit codes**

| Code | Meaning |
|---|---|
| `0` | Every mandatory job passed (optional jobs may have failed). |
| `1` | A mandatory job failed or was blocked, or the check policy does not match its pin. |
| `2` | A usage or configuration problem; nothing was run. |
| `130` | Cancelled with Ctrl+C. |

## How caching works

Before running a job, quietloop computes a key from:

- the contents of the job's input files, tracked and untracked, read through a temporary git index (your staging area is never touched);
- the job's command, or its adapter and options;
- the version of the tool it runs and of Node.js;
- the contents of declared `env` files, and the output of `keyCommands`.

If the job already passed with an identical key, it is skipped. Changing a file outside the job's `inputs` does not invalidate it. Use `quietloop why <job>` to see what a key is made of and whether the next run will skip the job, and `--force` for changes the key cannot see (such as a database migration).

## Tool adapters

An adapter builds the command for a tool, runs it without a shell, then reads the tool's own report. This catches failures that an exit code alone would miss.

| Adapter | Runs | Result read from | `--changed` |
|---|---|---|---|
| `tsc` | `tsc --noEmit` | Each `file(line,col): error TSxxxx` | — |
| `vitest` | `vitest run` | JUnit report | `vitest related` |
| `jest` | `jest --ci --json` | Jest JSON report | `--findRelatedTests` |
| `playwright` | `playwright test` | JUnit report | — |
| `npm-script` | `npm run <script>` | Exit code | — |
| `build` | `npm run build` | Exit code, and each declared output must be rewritten | — |
| `junit` | Any program (pytest, Go, Maven, ...) | The JUnit XML file it writes | — |

The following count as failures even when the tool exits with code 0: a report that lists failed tests, a missing report (reports left over from an earlier run are deleted before each run), a run in which no tests executed, and a build that did not write its declared outputs. Tools are run from your project's `node_modules`, never downloaded on demand. See [docs/adapters.md](docs/adapters.md) for options and examples.

## Tamper guard

After every run, quietloop looks at everything you changed since your branch left `main`, committed or not, and reports anything that could make checks pass without fixing the code.

| Finding | Example |
|---|---|
| `test-deleted` | `src/cart.test.ts` was deleted |
| `assert-removed` | A test file lost `expect(...)` or `assert` lines |
| `test-skipped` | `it.skip(`, `describe.only(` or `@pytest.mark.skip` was added |
| `expected-changed` | `expect(total).toBe(300)` became `toBe(250)` |
| `assert-weakened` | `toBe(300)` became `toBeDefined()`; `assertEqual` became `assertTrue`; `toHaveBeenCalledWith(x)` became `toHaveBeenCalled()` |
| `suppression-added` | `// eslint-disable-next-line`, `// @ts-ignore`, `# noqa` or `# type: ignore` was added |
| `config-weakened` | `"strict": false`, a lint rule set to `"off"`, `continue-on-error: true`, `\|\| true` |
| `test-script-changed`, `gates-config-changed` | The commands or configuration that define "green" were edited |

A finding is a prompt to look, not proof of wrongdoing: tests are sometimes deleted for good reasons. By default findings are warnings. To make them fail the run, set `guard: { block: true }`. To accept an intended change, add it to `guard: { allow: ["test-deleted:legacy/**"] }` (a finding id, optionally followed by a path glob).

**A change can't loosen the guard that checks it.** Guard settings edited in a change can only make it stricter. An `allow` entry, or turning the guard off, counts once it is merged into the branch the change is compared with, or when a person pins the policy.

**What it compares with:** where your work left `origin`'s default branch (or `origin/main` or `origin/master`), else your local `main` or `master`. With neither, or when you work directly on `main` without a remote, it can see only uncommitted changes, and says `uncommitted changes only`. Use `--base <ref>` to choose another branch or commit.

With the Claude Code auto-check installed, findings that are new in the agent's turn, even if it already committed them, stop the agent once and ask it to undo the change or explain it to you.

## Verification receipts

```text
### quietloop verification receipt: VERIFIED

Code: tree `246fdd8034a1` on commit `26de3d4e92` · quietloop 0.9.1 · node v22.16.0 · checked on a local machine
Workflow: full (`7a01c3d9e2f4`) · config quietloop.yml · policy pinned and matching

| Check | On this exact code | Evidence | When (UTC) | Time |
|---|---|---|---|---|
| type-check | pass | observed | 2026-12-07 13:10 | 26s |
| test | pass, 412/412 tests | observed | 2026-12-07 13:10 | 10s |
| build | pass | observed | 2026-12-07 13:11 | 35s |

Tamper guard vs origin/main (26de3d4e): no deleted or skipped tests, removed or weakened assertions, silenced checks or weakened settings.
```

`quietloop receipt` lists each job of the `full` workflow (or `--workflow <name>`) and whether it passed on **exactly** the current code, uncommitted changes included. A job that passed before the code changed shows as "not run".

**Evidence.** Each result is either *observed* (quietloop ran the process itself and recorded its exit code, output digest, test counts and duration) or *claimed* (reported with `quietloop import <job> --junit <report.xml>`, for example from an E2E run on a device lab).

**Verdicts**

| Verdict | Meaning |
|---|---|
| `verified` | Every mandatory job passed, observed by quietloop, with no tamper findings. |
| `verified-with-claims` | Every mandatory job passed, but at least one only by claim. |
| `verified-with-findings` | Every mandatory job passed, but the tamper guard found something to review. |
| `not-verified` | A mandatory job failed or did not run on this code, or the check policy does not match its pin. |

**Formats.** `--json` writes the full receipt (format version 3): code tree and commit, configuration, workflow and policy fingerprints, environment, and per check the command, tool version, exit code and SHA-256 output digest. `--in-toto` wraps it in an [in-toto Statement v1](https://github.com/in-toto/attestation/blob/main/spec/v1/statement.md) whose subject is the git tree. `quietloop verify-receipt <file>` exits 0 only when a receipt (from any quietloop version) was made for the code it is run on.

**What a receipt is not.** A receipt is evidence of what ran, not proof that the code is correct, and a JSON file can be edited by hand. For evidence that someone else can trust, produce the receipt in CI and sign it there (see [Continuous integration](#continuous-integration)). Details: [docs/evidence.md](docs/evidence.md).

## Policy pin

The **check policy** is the part of the configuration that defines "green": the jobs, their commands and options, inputs, dependencies, timeouts, retries, which jobs are optional, the workflows and the guard settings. Its fingerprint ignores formatting and comments.

```bash
quietloop policy               # show the fingerprint and whether it matches a pin
quietloop policy pin           # approve the current checks
quietloop policy unpin
```

Once a policy is pinned, a run whose policy differs is **blocked** before anything executes (`RESULT: FAIL (policy)`), `quietloop validate` exits 1, and receipts are `not-verified`, until a person reviews the change and pins again. This prevents an agent from quietly making a test job optional, removing it from a workflow or replacing its command.

- **Locally**, pins are stored in `~/.quietloop/pins.json`, outside the repository. `pin` and `unpin` refuse to run in CI, under a detected AI agent, through MCP, or without an interactive terminal.
- **In CI**, provide the expected fingerprint through `QUIETLOOP_POLICY_SHA256` or the GitHub Action's `policy` input, sourced from a protected repository variable that a pull request cannot change. This is the stronger guarantee. Where there is also a local pin, both must match.

## Continuous integration

### GitHub Action

```yaml
name: quietloop
on:
  pull_request:
  push:
    branches: [main]

jobs:
  quietloop:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write       # only for attest: true
      attestations: write   # only for attest: true
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0    # the tamper guard compares with the target branch
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - uses: litsense-labs/quietloop@v0.9.1
        with:
          attest: true
          policy: ${{ vars.QUIETLOOP_POLICY }}   # optional
```

The action runs the `full` workflow, checks the pull request for tampering against its target branch (on a push, against the previous commit), and then:

- writes the receipt to the job summary;
- annotates each tamper finding on the changed line, as a warning, or as an error when the guard blocks;
- uploads `quietloop-receipt.json`, `.intoto.json` and `.md` as an artifact (check logs are never uploaded);
- with `attest: true`, signs the receipt with a [GitHub artifact attestation](https://docs.github.com/actions/security-for-github-actions/using-artifact-attestations), which anyone can verify with `gh attestation verify quietloop-receipt.json -R owner/repo`.

| Input | Default | Description |
|---|---|---|
| `profile` | `full` | Workflow (or job names) to run. |
| `base` | target branch | Branch or commit the tamper guard compares with. |
| `working-directory` | `.` | Folder inside the repository to run in. |
| `artifact-name` | `quietloop-receipt` | Name of the uploaded artifact; make it unique in a matrix. |
| `policy` | — | Expected check-policy fingerprint. Keep it in a protected repository variable. |
| `attest` | `false` | Sign the receipt. Needs the `id-token` and `attestations` write permissions. |

| Output | Description |
|---|---|
| `verdict` | `verified`, `verified-with-claims`, `verified-with-findings` or `not-verified` |
| `receipt` | Path to `quietloop-receipt.json` |

The job fails when a check fails, when the configuration does not match the pinned policy, or when there are findings and the guard blocks. To require it before merging, add the job as a required status check in your branch protection rules, and do not add path filters to that workflow (a skipped required workflow leaves the check pending). Artifact attestations are available for public repositories; private repositories may require GitHub Enterprise Cloud.

### Other CI systems

Run `npx quietloop ci` (default workflow `full`, `--base <ref>` for the guard, `--out <dir>` for the receipt files) and keep the files it writes. It exits 1 when a check fails.

## Using with AI agents

| Agent | Setup |
|---|---|
| Any agent | `quietloop init --agents` adds a short, marked rules block to `AGENTS.md` (and to `CLAUDE.md` when it does not import `AGENTS.md`). Re-running updates only that block. |
| MCP clients | Register `quietloop mcp` as a stdio server, for example in `.mcp.json`: `{ "mcpServers": { "quietloop": { "command": "quietloop", "args": ["mcp"] } } }` |
| Claude Code | `quietloop install-skill`, and optionally `quietloop hooks install`, which runs the checks when Claude finishes a turn that changed code and sends failures back to it (at most three rounds). |

**MCP tools:** `run_checks`, `run_workflow` (both take `detail`: `compact`, `standard`, `detailed`, `full`), `get_job_log`, `detect_project`, `list_workflows`, `validate_workflow`, `get_execution_status`, `get_execution_report`, `guard`, `receipt`, `verify_receipt` and `review_scope`. Each call runs the quietloop CLI with a fixed argument list and no shell, and every argument is validated. By design, no tool can pin the policy, import a claimed result, edit the configuration, skip a mandatory job or deploy.

## Command reference

| Command | Description |
|---|---|
| `quietloop [<workflow>\|<job>...]` | Run workflows or jobs (default `quick`) |
| `quietloop run <workflow\|job>...` | The same, with an explicit verb |
| `quietloop why <job>` | Explain a job's cache key and whether it will be skipped |
| `quietloop status [<run-id>]` · `quietloop runs` | Inspect one run · list recent runs |
| `quietloop init [--yaml] [--agents] [--force]` | Create a configuration from `package.json`, `pyproject.toml` or a .NET solution |
| `quietloop validate` · `quietloop workflows` · `quietloop detect` | Validate the configuration · list workflows and jobs · show what quietloop finds in the repository |
| `quietloop policy [show\|pin\|unpin]` | Show or pin the check policy |
| `quietloop guard [--base <ref>] [--json]` | List possible test or check tampering |
| `quietloop receipt [--workflow <name>] [--base <ref>] [--out <file>] [--json\|--in-toto]` | Evidence of what ran on this exact code |
| `quietloop verify-receipt <file>` | Check that a receipt was made for the current code |
| `quietloop import <job> --junit <file> [--note <text>]` | Record a result run elsewhere, as a claim |
| `quietloop review-scope [--base <ref>]` · `quietloop review-done` | Prepare a review diff and say whether a review is needed · mark the code as reviewed |
| `quietloop ci [<workflow>] [--base <ref>] [--out <dir>]` | Run in CI and write the receipt files |
| `quietloop hooks install\|uninstall\|status` | Manage the Claude Code auto-check |
| `quietloop mcp` · `quietloop install-skill` | Start the MCP server · install the Claude Code skill |
| `quietloop report [--days N] [--efficiency] [--json]` · `quietloop telemetry on\|off\|status` | Local savings report (`--efficiency`: output reduction, estimated tokens avoided, cache hit rate, compared with the previous period) · anonymous usage statistics |
| `quietloop savings [--days N] [--json] [--html] [--out <file>]` | What was saved per process and project, and what would have been used without quietloop |
| `quietloop log <job> [--grep <text>] [--lines a-b] [--tail n]` | A bounded slice of a job's full log |

Full options and exit codes for every command: [docs/commands.md](docs/commands.md).

## Security model

- **Configuration is code.** quietloop runs only the jobs in your repository's configuration. Review changes to it like any other script; the tamper guard flags them, and a pinned policy blocks them.
- **No shell unless asked.** `run:` jobs and all adapters start programs directly. Program paths must stay inside the repository. On Windows, `.cmd` and `.bat` files are refused, because they can only run through `cmd.exe`. Changed file names are passed as separate arguments (or safely quoted in `shell:` jobs).
- **Bounded execution.** Every job has a timeout, and timeouts and cancellations stop the entire process tree.
- **Secret redaction.** Values of secret-looking environment variables and common token formats (GitHub, GitLab, npm, AWS, OpenAI and Anthropic keys, JWTs, private keys, passwords in URLs) are replaced with `[REDACTED]` in every log quietloop writes or shows.
- **Strict report parsing.** JUnit reports with `DOCTYPE` or `ENTITY` declarations are refused, along with oversized or deeply nested files.
- **Agents cannot approve themselves.** Pinning or unpinning the policy is refused under detected AI agents, through MCP, in CI and without an interactive terminal. The MCP server offers no tool to pin, import claims or edit the configuration. Claimed results are always labelled as claims in receipts.

Report vulnerabilities privately: see [SECURITY.md](SECURITY.md).

## Privacy and telemetry

Your code, logs and check output never leave your machine. Local statistics for `quietloop report` are kept in `~/.quietloop/`.

quietloop collects **anonymous usage statistics** to measure its benefit. Collection is on by default, a notice is shown on first use, and it is always off inside the GitHub Action.

- **Collected:** a random installation ID generated locally; quietloop version, operating system, Node.js major version, the agent in use (if detected) and whether it ran in CI; per run, the outcome, the number of checks passed, failed and skipped, duration, time saved and output size.
- **Never collected:** source code, logs, error text, commands, job names, file or repository names, paths or git identity.
- **Delivery and retention:** events are batched and sent by a short-lived background process, so a run is never delayed. Data is kept for at most 400 days. IP addresses are not stored; only a salted hash is kept for rate limiting.
- **Opting out:** `quietloop telemetry off`, or set `DO_NOT_TRACK=1` or `QUIETLOOP_TELEMETRY=0`. Opting out also deletes any queued events.

## Troubleshooting

| Symptom | What to do |
|---|---|
| A job is skipped but you expected it to run | `quietloop why <job>` shows the key and its inputs. Add missing files to `inputs` or `env`, or use `--force` for one run. |
| `INVALID` from `quietloop validate` | Every problem is listed with its path in the file, such as `jobs.test.timeout`. See [docs/config.md](docs/config.md). |
| `POLICY: BLOCKED` | The check configuration changed since it was pinned. Review the change, then run `quietloop policy pin` yourself at a terminal. |
| `<tool> is not installed` | Install your project's dependencies (`npm ci`). Adapters never download tools. |
| A `.cmd` or `.bat` program is refused on Windows | Use an adapter such as `npm-script`, a `.exe`, or a `shell:` job. |
| `QUEUED: waiting for another quietloop run` | Another run is active in this repository; quietloop waits for it to finish (up to 30 minutes). |
| A test passes but is marked `FLAKY` | It failed earlier on the same code. Don't change code for it; investigate the test. |

## Development

The source is TypeScript in `src/`. It is bundled with esbuild into `dist/`, which is committed so the GitHub Action can run without installing anything.

```bash
npm ci
npm run typecheck
npm test            # builds dist/, then runs every test, including adapter tests against real Vitest, Jest and Playwright
```

Commit the rebuilt `dist/` together with your source change; CI fails when they differ. Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md) and the [CHANGELOG](CHANGELOG.md).

## License

[MIT](LICENSE)

---

Built and maintained by [Litsense](https://litsense.in).
