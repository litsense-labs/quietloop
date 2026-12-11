# Commands

Exit codes, unless a command says otherwise: `0` success, `1` a check failed or the answer is "no" (findings, mismatch, not verified), `2` a usage or config problem, `130` cancelled with Ctrl+C.

## Running checks

### `quietloop [<workflow>|<job>...]` and `quietloop run <workflow|job>...`

Runs the named workflows or jobs (default `quick`). A job that already passed on exactly the same inputs is skipped. Output is a line per job and, for failures, only the lines that matter; full logs stay in `.claude/state/logs/`.

| Option | Meaning |
|---|---|
| `--changed` | Only what the changed files touch: adapters with `changed`, and `run`/`shell` jobs with a `changed` command. Other jobs run in full; a job whose inputs didn't change is skipped. |
| `--force` | Ignore the cache. |
| `--json` | One JSON object: `result`, per-job outcome, tests, failure lines, `run.id` and `run.state`, policy state. |
| `--max-lines N` | Failure lines to show (1 to 1000, default 40). |

Use `run` when a job or workflow name is also a command name (for example a job called `status`).

### `quietloop why <job>`

What the job's cache key is made of (inputs, command, tool version, Node.js version, env files, env var hashes, key commands) and whether the next run will skip it.

### `quietloop log <job> [--grep <text>] [--lines a-b] [--tail n] [--max n] [--context n] [--json]`

A bounded slice of a job's full log, so you can read the lines you need instead of the whole file. Default 60 lines, at most 400; `--grep` is a case-insensitive text match with `--context` lines around each hit. Output starts with how many lines were returned, how many matched and how many were left out. Logs are local and already redacted; only job logs of this repository can be read.

### `quietloop status [<run-id>|last] [--brief] [--json]`

One run from the journal: its state (`RUNNING`, `SUCCEEDED`, `FAILED`, `CANCELLED`, `BLOCKED`, `INTERRUPTED`), and each job's state, attempts, time, test counts and failure lines (`--brief` leaves out the lines). Exit 1 when the run doesn't exist.

### `quietloop runs [--json]`

The last 20 runs in this repository, newest first.

## Config and policy

### `quietloop init [--yaml] [--force] [--agents]`

Writes a starting config from `package.json` scripts (or `pyproject.toml` for `.claude/gates.json`) and adds `.claude/state/` to `.gitignore`. `--yaml` writes `quietloop.yml` with adapters for TypeScript, Vitest and Jest when the scripts use them plainly; otherwise `.claude/gates.json`. Existing files are kept unless `--force`. `--agents` adds the rules block to `AGENTS.md`.

### `quietloop validate [--json]`

Loads and validates the config without running anything; prints `VALID` with the policy fingerprint and pin state, or `INVALID` with every problem. Exit 1 when invalid or when the policy differs from the pin.

### `quietloop workflows [--json]`

Lists workflows (steps, description, fingerprint) and jobs (what they run, mandatory or optional, timeout, retries, needs, cwd).

### `quietloop detect [--json]`

What quietloop sees: the config file and whether it is valid, the package manager, `package.json` scripts, installed tools (TypeScript, Vitest, Jest, Playwright, ESLint) and which adapters can run.

### `quietloop policy [show|pin|unpin]`

Shows the check-policy fingerprint and pin state, or pins/unpins it. Pinning and unpinning need a person at an interactive terminal: they are refused in CI, under an AI agent and through MCP. See [evidence.md](evidence.md).

## Evidence and review

### `quietloop guard [--base <ref>] [--json]`

Lists changes that can make checks pass without fixing anything (deleted or skipped tests, removed or weakened assertions, changed expected values, new suppressions, weakened settings, edits to the check config). Exit 1 when there are findings.

Without `--base`, it compares with the first of these that exists, and names it in the output:

1. where the work left `origin`'s default branch;
2. where it left `origin/main` or `origin/master`, whichever is nearer;
3. where it left the local `main` or `master`;
4. the last commit, shown as `uncommitted changes only`. This is also what you get on `main` itself with no remote.

With `--base`, it compares with where the work left that branch or commit. The guard settings come from the same place: see [config.md](config.md).

### `quietloop receipt [--workflow <name>] [--base <ref>] [--out <file>] [--json | --in-toto]`

Evidence of what ran on exactly this code: markdown by default, the v3 JSON with `--json`, an in-toto statement with `--in-toto`. The tamper guard compares as in `quietloop guard`. Exit 1 when not verified, 2 when `--base` names an unknown branch or commit. See [evidence.md](evidence.md).

### `quietloop verify-receipt <receipt.json>`

Exit 0 only if the receipt (v1 to v3, plain or in-toto) was made for the current code; prints which checks were claimed rather than observed. Exit 1 on a mismatch or a not-verified receipt, 2 when the file isn't a receipt.

### `quietloop import <job> --junit <report.xml> [--note <text>]`

Records a result that ran somewhere quietloop couldn't watch, as a **claimed** result for the job on the current code. The note is one line of at most 300 characters. Exit 2 for an unknown job, an unreadable or empty report, or a report with a DOCTYPE.

### `quietloop review-scope [--base <ref>]` and `quietloop review-done`

`review-scope` writes `.claude/state/review.diff` and says whether a review is needed (a path in `reviewTriggers` changed), optional, already done or not needed. `review-done` marks the current code as reviewed.

### `quietloop ci [<workflow>] [--base <ref>] [--out <dir>] [--force]`

For CI: runs the workflow (default `full`), then writes `quietloop-receipt.json`, `.intoto.json` and `.md`. On GitHub Actions it also writes the job summary, an annotation per failure or finding, and the step outputs `verdict`, `receipt` and `receipt-dir`. Exit 1 when a check fails or findings block.

## Agents and local stats

| Command | Meaning |
|---|---|
| `quietloop hooks install\|uninstall\|status [--settings <file>]` | The Claude Code auto-check: checks run when the agent finishes a turn that changed code; red sends the failure lines back (at most 3 rounds). |
| `quietloop mcp` | MCP server over stdio (below). |
| `quietloop install-skill` | Copies the Claude Code skill to `~/.claude/skills/quietloop`. |
| `quietloop report [--days N] [--out <file>]` | Local report of time and tokens saved. |
| `quietloop report --efficiency [--days N] [--json] [--out <file>]` | Output reduction, estimated tokens avoided, cache hit rate, time saved, run success rate and MCP reply sizes, compared with the previous period. Estimates (bytes ÷ 4), not provider billing. |
| `quietloop telemetry on\|off\|status` | Anonymous usage counts. |
| `quietloop --version`, `--help` | |

## MCP tools

`quietloop mcp` runs the CLI for each tool call with a fixed argument list and no shell. Every argument is checked: names must be plain names (never options), run ids must look like run ids, receipt paths must be repository-relative `.json` files.

| Tool | Arguments | Runs |
|---|---|---|
| `run_checks` | `profile`, `gates[]`, `changed`, `detail` | `quietloop <profile or gates> [--changed] [--max-lines N]` |
| `run_workflow` | `workflow` (required), `changed`, `detail` | `quietloop run <workflow> [--changed] [--max-lines N]` |
| `get_job_log` | `job` (required), `grep`, `lines`, `tail`, `max`, `context` | `quietloop log <job> ...` |
| `detect_project` | | `quietloop detect` |
| `list_workflows` | | `quietloop workflows` |
| `validate_workflow` | | `quietloop validate` |
| `get_execution_status` | `run` | `quietloop status <run> --brief` |
| `get_execution_report` | `run` | `quietloop status <run>` |
| `guard` | `base` | `quietloop guard` |
| `receipt` | `base`, `workflow` | `quietloop receipt` |
| `verify_receipt` | `file` (required) | `quietloop verify-receipt <file>` |
| `review_scope` | `base` | `quietloop review-scope` |

### Response profiles (`detail`)

`run_checks` and `run_workflow` take `detail`: `compact`, `standard` (default, the same text as before), `detailed` or `full`. The checks and their evidence are identical in every profile; only how much text comes back differs. A failing mandatory job, its name, a guard finding and a policy block are shown in every profile.

| Profile | Green | Red |
|---|---|---|
| `compact` | one line (`PASS quick: 2 ran, 3 cached`) plus structured data | one line, each failed job with up to 6 lines, a pointer to `get_job_log`, guard findings, structured data |
| `standard` | what the command line prints | the same, 40 lines per job |
| `detailed` | as standard | 120 lines per job |
| `full` | as standard | up to 400 lines per job |

The non-default profiles also return a small `structuredContent` object (`result`, `ran`, `cached`, and for failures `run` and `failed[]` with line counts). Everything past the cap is reachable with `get_job_log`, which returns at most 400 lines per call.

There is deliberately no tool to pin or unpin the policy, import a claimed result, edit the config, skip a mandatory job or deploy. Those are a person's decisions.

## quietloop savings

`quietloop savings [--days N] [--json] [--html] [--out <file>]` shows, per process (job) and per project, how many times it ran or was served from the cache, what an agent would have used without quietloop (the full output every time), what it received, and the tokens and time saved. `--html` writes one self-contained page (`quietloop-savings.html`). It reads only the local stats in `~/.quietloop`. Token figures are estimates (bytes ÷ 4) and an upper bound; they are not provider billing.
