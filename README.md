# quietloop

**Cheap, honest verification for AI coding agents.**

AI coding agents (Claude Code, Codex, Cursor and others) have three verification problems:

- **Cost.** Much of their token budget goes on routine checks: running type-check, lint, tests and build, reading long logs when everything passed, and re-running checks on code that has not changed.
- **"Done" that isn't.** Agents sometimes make checks pass by deleting or skipping tests, removing assertions, changing expected values or silencing lint and type errors.
- **Review.** Reviewers can't easily tell what was actually checked on the code in front of them.

quietloop moves the loop into plain code, with no AI inside. It runs your checks, skips any check that already passed on exactly the same inputs, and prints only the lines that matter when something fails. It flags changes that weaken checks, and it produces a receipt of what passed on exactly this code.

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

- **Input-aware cache.** Each check is keyed on the files it depends on, its command, the runtime version and any declared environment files. Unchanged inputs mean an instant skip.
- **Failures only.** Error lines are extracted per tool (tsc, ESLint, Vitest, pytest, ruff, mypy, Next.js build), grouped by file, with stack noise removed. Full logs stay on disk.
- **Parallel steps.** Independent checks run together; the run stops after the first failing step.
- **Changed-files mode.** While iterating, lint and test only what changed.
- **Flaky detection.** A check that passes on inputs it just failed on is flagged, so agents do not "fix" working code.
- **Tamper guard.** Flags deleted or skipped tests, removed or weakened assertions, changed expected values, new lint/type suppressions and weakened check settings.
- **Verification receipt.** A short report of what passed on exactly this code, for a pull request, with each command, its exit code and an output digest. Also available as an in-toto statement, and comes with a command that proves the receipt matches the code.
- **GitHub Action.** Runs the checks on every pull request, marks tamper findings on the changed lines, puts the receipt in the job summary and can sign it with a GitHub artifact attestation.
- **Any agent.** Rules for `AGENTS.md` (Codex, Cursor, Gemini CLI, Copilot and others) and a built-in MCP server.
- **Agent auto-check.** An optional Claude Code hook runs the checks when the agent finishes a turn and sends failures back to it, with a hard limit of three rounds.
- **Review scoping.** Prepares a single diff file and says whether a review is needed, based on the paths you mark as sensitive.
- **No dependencies.** Node.js built-ins only.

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
quietloop init                 # writes .claude/gates.json from your package.json or pyproject.toml
quietloop                      # runs the quick profile
quietloop full                 # runs everything; use before a commit
```

## Commands

| Command | Description |
|---|---|
| `quietloop init` | Create `.claude/gates.json` from `package.json` scripts or `pyproject.toml`, and gitignore `.claude/state/` |
| `quietloop` | Run the `quick` profile |
| `quietloop full` | Run the `full` profile |
| `quietloop <gate>...` | Run only the named gates |
| `quietloop --changed` | Run gates in changed-files mode |
| `--json` · `--max-lines N` · `--force` | JSON output · error-line limit · ignore the cache |
| `quietloop why <gate>` | Show what the gate's cache key is made of and whether it will be skipped |
| `quietloop hooks install` | Install the Claude Code auto-check hooks (`uninstall` and `status` also available) |
| `quietloop review-scope [--base <branch>]` | Write `.claude/state/review.diff` and report whether a review is needed |
| `quietloop review-done` | Mark the current code as reviewed |
| `quietloop guard [--base <branch>] [--json]` | List possible test or check tampering; exit code 1 if any |
| `quietloop receipt [--base <branch>] [--out file] [--json \| --in-toto]` | Proof of what passed on exactly this code |
| `quietloop verify-receipt <receipt.json>` | Exit 0 only if the receipt (plain or in-toto) was made for the current code |
| `quietloop ci [profile] [--base <branch>] [--out dir]` | For CI: run the checks (default `full`) and write the receipt files; on GitHub Actions also the job summary and annotations |
| `quietloop init --agents` | Add the quietloop rules to `AGENTS.md` (and `CLAUDE.md` if present) |
| `quietloop mcp` | Start the MCP server (stdio) |
| `quietloop report [--days N] [--out file]` | Local report of time and tokens saved |
| `quietloop telemetry on\|off\|status` | Manage anonymous usage statistics |

The exit code is `0` when all gates pass and non-zero otherwise.

## Configuration

`.claude/gates.json`:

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

Code: tree `246fdd8034a1` on commit `26de3d4e92` · quietloop 0.8.0 · node v22.16.0 · checked on a local machine

| Check | On this exact code | Passed at (UTC) | Time |
|---|---|---|---|
| type-check | pass | 2026-12-07 13:10 | 26s |
| test | pass | 2026-12-07 13:10 | 10s |
| build | pass | 2026-12-07 13:11 | 35s |

Tamper guard vs main: no deleted or skipped tests, removed or weakened assertions, silenced checks or weakened settings.
```

`quietloop receipt` lists each gate of the `full` profile and whether it passed on exactly the current code. A check that passed before the code changed shows as "not run". Paste it into a pull request, or save it with `--json --out receipt.json`; `quietloop verify-receipt receipt.json` exits 0 only when the receipt matches the code it is run on.

The JSON receipt (`"receipt": 2`) records, per check, the command, its exit code and a SHA-256 digest of its output (the output itself stays on disk), plus where it ran: quietloop and Node.js versions, operating system, and the CI run if there was one. `--in-toto` writes the same receipt as an [in-toto Statement v1](https://github.com/in-toto/attestation/blob/main/spec/v1/statement.md) with predicate type `https://github.com/litsense-labs/quietloop/receipt/v2`. Its subject is the git tree, plus the commit when nothing was uncommitted. `verify-receipt` accepts both forms.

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
      - uses: litsense-labs/quietloop@v0.8.2
        with:
          attest: true
```

The action runs the `full` profile from your `.claude/gates.json` and checks the pull request for tampering against its target branch (on a push, against the previous commit). It then:

- writes the receipt into the job summary;
- marks each tamper finding as a warning on the changed line, or as an error when `"guard": { "block": true }` is set;
- uploads `quietloop-receipt.json`, `.intoto.json` and `.md` as an artifact. Check logs are never uploaded;
- with `attest: true`, signs the receipt with a [GitHub artifact attestation](https://docs.github.com/actions/security-for-github-actions/using-artifact-attestations). Anyone can then check that the receipt came from your workflow, unchanged: `gh attestation verify quietloop-receipt.json -R owner/repo`. Attestations are available for public repositories; private repositories may need GitHub Enterprise Cloud.

Inputs: `profile` (default `full`), `base`, `working-directory`, `artifact-name` (make it unique per matrix job), `attest` (default `false`). Outputs: `verdict` (`verified`, `verified-with-findings` or `not-verified`) and `receipt` (the receipt's path). The job fails when a check fails, or when there are findings and the guard is set to block. Anonymous usage statistics are off inside the action.

To make it a merge requirement, add the job as a required status check in your branch protection rules. Don't put path filters on that workflow: when a pull request skips a required workflow, GitHub leaves the check waiting forever. Add build output and other generated files to `.gitignore`, so the receipt's tree is the code you committed.

Other CI systems can run `npx quietloop ci` and keep the files it writes.

## Using with AI agents

- **Any agent:** `quietloop init --agents` adds a short, marked rules block to `AGENTS.md` (and to `CLAUDE.md` if the repository has one that does not import `AGENTS.md`). Re-running updates the block and touches nothing else.
- **MCP:** register `quietloop mcp` as a stdio MCP server in your agent. Tools: `run_checks` (profile, gates, changed), `guard`, `receipt`, `review_scope`. Example for a project `.mcp.json`:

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

```bash
npm test
```

## Security

Please report vulnerabilities privately; see [SECURITY.md](SECURITY.md). Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)

---

Built and maintained by [Litsense](https://litsense.in).
