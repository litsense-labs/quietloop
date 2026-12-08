# quietloop

**Cheap, honest verification for AI coding agents.**

AI coding agents (Claude Code, Codex, Cursor and others) have three verification problems:

- **Cost.** Much of their token budget goes on routine checks: running type-check, lint, tests and build, reading long logs when everything passed, and re-running checks on code that has not changed.
- **"Done" that isn't.** Agents sometimes make checks pass by deleting or skipping tests, removing assertions, changing expected values or silencing lint and type errors.
- **Review.** Reviewers can't easily tell what was actually checked on the code in front of them.

quietloop moves the loop into plain code, with no AI inside. It runs your checks as a small workflow of jobs, skips any job that already passed on exactly the same inputs, and prints only the lines that matter when something fails. It reads test results from the tools' own reports, flags changes that weaken checks, and produces a receipt of what ran on exactly this code.

```text
GATES full @ tree 31bc7971 (my-app)
  type-check   SKIP (passed on this exact code)
  lint         SKIP (passed on this exact code)
  test         PASS 44s
  integration  FAIL 12s (exit 1) full log: .claude/state/logs/integration.log
--- integration: 2 of 2 error lines ---
 FAIL  tests/integration/orders.test.ts > PATCH refuses another account
AssertionError: expected 200 to be 403
(not run: build)
RESULT: FAIL (integration)
```

## Features

- **Workflows of jobs.** `quietloop.yml` declares jobs (with `needs`, timeouts, retries, optional jobs, working folders) and workflows that run them in parallel steps. Every run is validated first and journaled, so `quietloop status` can show what happened, even after a crash.
- **Tool adapters.** TypeScript, Vitest, Jest, Playwright and any JUnit-writing tool: results come from the tool's report, so "exit 0 but 3 tests failed", "no tests ran" and "build wrote nothing" are failures. Jobs run without a shell unless you ask for one.
- **Input-aware cache.** Each check is keyed on the files it depends on, its command, the runtime version and any declared environment files. Unchanged inputs mean an instant skip.
- **Failures only.** Error lines are extracted per tool (tsc, ESLint, Vitest, pytest, ruff, mypy, Next.js build), grouped by file, with stack noise removed. Full logs stay on disk.
- **Parallel steps.** Independent checks run together; the run stops after the first failing step.
- **Changed-files mode.** While iterating, lint and test only what changed.
- **Flaky detection.** A check that passes on inputs it just failed on is flagged, so agents do not "fix" working code.
- **Tamper guard.** Flags deleted or skipped tests, removed or weakened assertions, changed expected values, new lint/type suppressions and weakened check settings.
- **Verification receipt.** A short report of what ran on exactly this code, for a pull request, with each command, its exit code and an output digest, marked as observed by quietloop or claimed from elsewhere (`quietloop import`). Also available as an in-toto statement, with a command that checks the receipt matches the code.
- **Policy pin.** A person can pin the check config; if anything (an agent included) then weakens a job or drops it from the workflow, runs are blocked until a person approves the change.
- **GitHub Action.** Runs the checks on every pull request, marks tamper findings on the changed lines, puts the receipt in the job summary and can sign it with a GitHub artifact attestation.
- **Any agent.** Rules for `AGENTS.md` (Codex, Cursor, Gemini CLI, Copilot and others) and a built-in MCP server.
- **Agent auto-check.** An optional Claude Code hook runs the checks when the agent finishes a turn and sends failures back to it, with a hard limit of three rounds.
- **Review scoping.** Prepares a single diff file and says whether a review is needed, based on the paths you mark as sensitive.
- **Nothing to install but quietloop.** Its two libraries (Zod and YAML) are bundled.

## Requirements

- Node.js 22 or later
- git

## Installation

```bash
npm install -g quietloop
quietloop install-skill        # optional: installs the Claude Code skill
```

## Quick start

```bash
cd your-repo
quietloop init --yaml          # writes quietloop.yml from your package.json
quietloop validate             # checks it
quietloop                      # runs the quick workflow
quietloop full                 # runs everything; use before a commit
quietloop status               # what the last run did
```

## Commands

| Command | Description |
|---|---|
| `quietloop init [--yaml]` | Create `quietloop.yml` (`--yaml`) or `.claude/gates.json` from `package.json` scripts or `pyproject.toml`, and gitignore `.claude/state/` |
| `quietloop` | Run the `quick` workflow |
| `quietloop full` | Run the `full` workflow |
| `quietloop run <workflow\|job>...` | Run the named workflows or jobs |
| `quietloop --changed` | Run in changed-files mode |
| `--json` · `--max-lines N` · `--force` | JSON output · error-line limit · ignore the cache |
| `quietloop why <job>` | Show what the job's cache key is made of and whether it will be skipped |
| `quietloop status [<run-id>]` · `quietloop runs` | One run's state, jobs, attempts and failure lines · recent runs |
| `quietloop validate` · `quietloop workflows` · `quietloop detect` | Validate the config · list workflows and jobs · show what quietloop finds in the repo |
| `quietloop policy [show\|pin\|unpin]` | The check-policy fingerprint; pinning needs a person at a terminal |
| `quietloop hooks install` | Install the Claude Code auto-check hooks (`uninstall` and `status` also available) |
| `quietloop review-scope [--base <branch>]` | Write `.claude/state/review.diff` and report whether a review is needed |
| `quietloop review-done` | Mark the current code as reviewed |
| `quietloop guard [--base <branch>] [--json]` | List possible test or check tampering; exit code 1 if any |
| `quietloop receipt [--workflow <name>] [--base <branch>] [--out file] [--json \| --in-toto]` | Evidence of what ran on exactly this code |
| `quietloop import <job> --junit <file> [--note <text>]` | Record a result run elsewhere; receipts mark it as claimed |
| `quietloop verify-receipt <receipt.json>` | Exit 0 only if the receipt (plain or in-toto) was made for the current code |
| `quietloop ci [workflow] [--base <branch>] [--out dir]` | For CI: run the checks (default `full`) and write the receipt files; on GitHub Actions also the job summary and annotations |
| `quietloop init --agents` | Add the quietloop rules to `AGENTS.md` (and `CLAUDE.md` if present) |
| `quietloop mcp` | Start the MCP server (stdio) |
| `quietloop report [--days N] [--out file]` | Local report of time and tokens saved |
| `quietloop telemetry on\|off\|status` | Manage anonymous usage statistics |

The exit code is `0` when all mandatory jobs pass and non-zero otherwise. Every command, with its options and exit codes, is in [docs/commands.md](docs/commands.md).

## Configuration

`quietloop.yml` at the repository root:

```yaml
version: 1
jobs:
  type-check: { adapter: tsc }
  lint:
    run: [npm, run, lint]                 # a program and its arguments: no shell
    changed: { run: [npx, eslint, "{files}"], match: ["**/*.{ts,tsx}"] }
  test: { adapter: vitest, changed: true, retries: 1 }
  build: { adapter: build, with: { outputs: [dist/index.html] }, needs: [type-check], timeout: 30m }
  e2e: { adapter: playwright, needs: [build], optional: true }
workflows:
  quick: [[type-check, lint, test]]
  full: [[type-check, lint, test], build, e2e]
reviewTriggers: ["src/api/**", "**/*auth*"]
```

The full reference is in [docs/config.md](docs/config.md), the adapters in [docs/adapters.md](docs/adapters.md), and working files in [examples/](examples/). The whole file is validated before anything runs.

The original format, `.claude/gates.json`, still works and runs on the same engine (gates are shell commands, profiles are workflows):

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
    "test": {
      "cmd": "npm test",
      "inputs": ["**", "!**/*.md", "!docs/**"],
      "changed": "npx vitest related --run --passWithNoTests {files}",
      "changedMatch": ["**/*.{ts,tsx,js,jsx,mjs,cjs}"]
    },
    "build": { "cmd": "npm run build" }
  },
  "env": [".env.local"],
  "profiles": {
    "quick": [["type-check", "lint", "test"]],
    "full": [["type-check", "lint", "test"], "build"]
  },
  "reviewTriggers": ["src/api/**", "**/models/**", "**/*auth*"],
  "hook": { "enabled": true, "profile": "quick", "changed": true }
}
```

| Key | Meaning |
|---|---|
| `gates.<name>.cmd` | Shell command to run. A gate may also be a plain string. |
| `gates.<name>.inputs` | Globs the gate depends on; `!` excludes. Omit to depend on every file. |
| `gates.<name>.keyCommands` | Extra commands whose output joins the cache key (for example a schema version). |
| `gates.<name>.changed` / `changedMatch` | Command and file filter for changed-files mode; `{files}` is replaced with the matching files. |
| `env` | Files hashed into every key, even if gitignored. Their contents are never stored or sent. |
| `profiles` | Ordered steps; an inner array runs in parallel. |
| `reviewTriggers` | Paths that make `review-scope` report a review as needed. |
| `hook` | Auto-check settings for this repository. |

## How caching works

The cache key is computed from a temporary git index, so your staging area is never modified. It covers the gate's input files (tracked and untracked), its command, the Node.js version, declared environment files and `keyCommands` output. A gate is skipped only when it passed on an identical key. Use `quietloop why <gate>` to inspect a key, and `--force` for changes the key cannot see, such as a database migration.

State and logs are stored in `.claude/state/`, which `init` adds to `.gitignore`.

## Tamper guard

After every run, quietloop compares your changes with the last commit and reports anything that can make checks pass without fixing the code:

| Finding | Example |
|---|---|
| `test-deleted` | `src/cart.test.ts` deleted |
| `assert-removed` | a test file lost `expect(...)` or `assert` lines |
| `test-skipped` | `it.skip(`, `describe.only(`, `@pytest.mark.skip` added |
| `expected-changed` | `expect(total).toBe(300)` became `toBe(250)` |
| `assert-weakened` | `expect(total).toBe(300)` became `expect(total).toBeDefined()`, `assertEqual` became `assertTrue`, `toHaveBeenCalledWith(x)` became `toHaveBeenCalled()` |
| `suppression-added` | `// eslint-disable-next-line`, `// @ts-ignore`, `# noqa`, `# type: ignore` added |
| `config-weakened` | `"strict": false`, a lint rule set to `"off"`, `continue-on-error: true`, `\|\| true` |
| `test-script-changed` / `gates-config-changed` | the commands that define "green" were edited |

A finding is a prompt to look, not proof of a problem: a test can be deleted for a good reason. In normal runs findings are warnings. Set `"guard": { "block": true }` to make them fail the run. Allow intended ones with `"guard": { "allow": ["test-deleted:legacy/**"] }` (finding id, optionally with a path glob). Run `quietloop guard --base main` on a branch, or in CI, to check a whole pull request.

With the Claude Code auto-check installed, findings that are new in the agent's turn stop the agent once, with a request to undo the change or explain it to you.

## Verification receipt

```text
### quietloop verification receipt: VERIFIED

Code: tree `246fdd8034a1` on commit `26de3d4e92` · quietloop 0.9.0 · node v22.16.0 · checked on a local machine
Workflow: full (`7a01c3d9e2f4`) · config quietloop.yml · policy pinned and matching

| Check | On this exact code | Evidence | When (UTC) | Time |
|---|---|---|---|---|
| type-check | pass | observed | 2026-12-07 13:10 | 26s |
| test | pass, 412/412 tests | observed | 2026-12-07 13:10 | 10s |
| build | pass | observed | 2026-12-07 13:11 | 35s |

Tamper guard vs main: no deleted or skipped tests, removed or weakened assertions, silenced checks or weakened settings.
```

`quietloop receipt` lists each job of the `full` workflow (or `--workflow <name>`) and whether it passed on exactly the current code, observed by quietloop or claimed through `quietloop import`. A check that passed before the code changed shows as "not run". Paste it into a pull request, or save it with `--json --out receipt.json`; `quietloop verify-receipt receipt.json` exits 0 only when the receipt matches the code it is run on.

The JSON receipt (`"receipt": 3`) records, per check, the command, its exit code and a SHA-256 digest of its output (the output itself stays on disk), plus where it ran: quietloop and Node.js versions, operating system, and the CI run if there was one. `--in-toto` writes the same receipt as an [in-toto Statement v1](https://github.com/in-toto/attestation/blob/main/spec/v1/statement.md) with predicate type `https://github.com/litsense-labs/quietloop/receipt/v3`. Its subject is the git tree, plus the commit when nothing was uncommitted. `verify-receipt` accepts both forms, and receipts from earlier versions. Verdicts, claims and the policy pin are explained in [docs/evidence.md](docs/evidence.md).

A receipt is evidence, not authority: anyone can edit a JSON file, and a run on a developer's machine can't prove itself. For evidence that someone else can check, run quietloop in CI and sign the receipt there (see below).

## GitHub Action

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
      - uses: litsense-labs/quietloop@v0.9.0
        with:
          attest: true
          policy: ${{ vars.QUIETLOOP_POLICY }}   # optional: the pinned check-policy fingerprint
```

The action runs the `full` workflow from your `quietloop.yml` (or `.claude/gates.json`) and checks the pull request for tampering against its target branch (on a push, against the previous commit). It then:

- writes the receipt into the job summary;
- marks each tamper finding as a warning on the changed line, or as an error when `"guard": { "block": true }` is set;
- uploads `quietloop-receipt.json`, `.intoto.json` and `.md` as an artifact. Check logs are never uploaded;
- with `attest: true`, signs the receipt with a [GitHub artifact attestation](https://docs.github.com/actions/security-for-github-actions/using-artifact-attestations). Anyone can then check that the receipt came from your workflow, unchanged: `gh attestation verify quietloop-receipt.json -R owner/repo`. Attestations are available for public repositories; private repositories may need GitHub Enterprise Cloud.

Inputs: `profile` (the workflow, default `full`), `base`, `working-directory`, `artifact-name` (make it unique per matrix job), `policy` (the expected check-policy fingerprint; keep it in a protected repository variable so a pull request can't change it), `attest` (default `false`). Outputs: `verdict` (`verified`, `verified-with-claims`, `verified-with-findings` or `not-verified`) and `receipt` (the receipt's path). The job fails when a check fails, when the check config isn't the pinned policy, or when there are findings and the guard is set to block. Anonymous usage statistics are off inside the action.

To make it a merge requirement, add the job as a required status check in your branch protection rules. Don't put path filters on that workflow: when a pull request skips a required workflow, GitHub leaves the check waiting forever. Add build output and other generated files to `.gitignore`, so the receipt's tree is the code you committed.

Other CI systems can run `npx quietloop ci` and keep the files it writes.

## Using with AI agents

- **Any agent:** `quietloop init --agents` adds a short, marked rules block to `AGENTS.md` (and to `CLAUDE.md` if the repository has one that does not import `AGENTS.md`). Re-running updates the block and touches nothing else.
- **MCP:** register `quietloop mcp` as a stdio MCP server in your agent. Tools: `run_checks`, `run_workflow`, `detect_project`, `list_workflows`, `validate_workflow`, `get_execution_status`, `get_execution_report`, `guard`, `receipt`, `verify_receipt`, `review_scope` (details in [docs/commands.md](docs/commands.md#mcp-tools)). None of them can pin the policy, import a claim, edit the config or skip a mandatory job. Example for a project `.mcp.json`:

  ```json
  { "mcpServers": { "quietloop": { "command": "quietloop", "args": ["mcp"] } } }
  ```

- **Claude Code:** `quietloop install-skill`, and optionally `quietloop hooks install` for the auto-check.

## Privacy and telemetry

Your code, logs and check output never leave your machine. Local run statistics are kept in `~/.quietloop/`.

quietloop collects **anonymous usage statistics** to measure its benefit. Collection is on by default, and a notice is shown on first use.

- **Collected:** a random installation ID created locally, the quietloop version, operating system, Node.js major version, the agent in use (if detected), whether it ran in CI, and per run: outcome, number of checks passed, failed and skipped, duration, time saved and output size.
- **Never collected:** source code, logs, error text, commands, gate names, file or repository names, paths or git identity.
- **Delivery:** batched and sent by a short-lived background process, so it never blocks a run. Data is kept for at most 400 days. IP addresses are not stored; only a salted hash is kept for rate limiting.
- **Opt out:** `quietloop telemetry off`, or set `DO_NOT_TRACK=1` or `QUIETLOOP_TELEMETRY=0`. Opting out also deletes any queued data.

## Development

The source is TypeScript in `src/`; `dist/` is built from it with esbuild and committed (the GitHub Action runs it without installing anything).

```bash
npm ci
npm run typecheck
npm test            # builds dist/, then runs every test, including the adapters against real Vitest, Jest and Playwright
```

Commit `dist/` with the source change: CI fails when it doesn't match.

## Security

Please report vulnerabilities privately; see [SECURITY.md](SECURITY.md). Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)

---

Built and maintained by [Litsense](https://litsense.in).
