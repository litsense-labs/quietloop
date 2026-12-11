# quietloop.yml reference

`quietloop.yml` (or `quietloop.yaml`) at the repository root describes your checks as **jobs** and groups them into **workflows**. quietloop validates the whole file before it runs anything: an unknown key, a wrong type, a cycle or a path outside the repository stops the run with every problem listed (`quietloop validate` shows them without running).

`.claude/gates.json` (the format of quietloop 0.1 to 0.8) still works and is compiled into the same jobs and workflows. When both exist, `quietloop.yml` is used. `quietloop init --yaml` writes a starting file from your `package.json`.

```yaml
version: 1
project:
  name: my-app
defaults:
  timeout: 20m
  inputs: ["**", "!**/*.md", "!docs/**"]
jobs:
  type-check:
    adapter: tsc
  lint:
    run: [npm, run, lint]
    changed:
      run: [npx, eslint, "{files}"]
      match: ["**/*.{ts,tsx,js,jsx}"]
  test:
    adapter: vitest
    changed: true
    retries: 1
  build:
    adapter: build
    with: { outputs: [.next/BUILD_ID] }
    needs: [type-check]
    timeout: 30m
  e2e:
    adapter: playwright
    needs: [build]
    optional: true
workflows:
  quick: [[type-check, lint, test]]
  full:
    description: Before a commit
    jobs: [[type-check, lint, test], build, e2e]
    concurrency: 3
env: [.env.local]
keyCommands:
  - [node, --version]
reviewTriggers: ["src/api/**", "**/*auth*"]
guard:
  block: false
  allow: ["test-deleted:legacy/**"]
hook:
  profile: quick
  changed: true
```

## Top level

| Key | Required | Meaning |
|---|---|---|
| `version` | yes | Always `1`. |
| `project.name` | no | Shown in output; defaults to the folder name. |
| `defaults` | no | `timeout`, `inputs` and `retries` for every job that doesn't set its own. |
| `jobs` | yes | The checks, by name (see below). |
| `workflows` | no | Named groups of jobs. Without them, `quick` and `full` mean every job. |
| `env` | no | Files hashed into every cache key, even if gitignored (their contents are never stored or sent). |
| `envVars` | no | Names of environment variables whose values join every cache key, so a changed value re-runs the checks (for example `NODE_ENV`, `CI`, `API_URL`). Only a hash of each value is used; values are never printed or stored. Without it, environment variables are not part of the key. |
| `keyCommands` | no | Commands whose output joins every cache key (for example a tool version). A string runs in the shell; a list runs without one. |
| `reviewTriggers` | no | Globs that make `quietloop review-scope` say a review is needed. |
| `guard` | no | Tamper guard: `enabled`, `block` (findings fail the run), `allow` (finding ids, optionally `id:glob`), `tests` (globs of test files). Edits to these settings can only make the guard stricter until they are merged, or until a person pins the policy. |
| `hook` | no | Claude Code auto-check: `enabled`, `profile` (workflow), `changed`. Turning it off takes effect from the next turn after it is committed. |

Names (jobs, workflows) use letters, digits and `_ . : @ / -`, start with a letter or digit, and are at most 80 characters. A name can't start with `-`, so it can never be read as an option.

## Jobs

Each job gives **exactly one** of `adapter`, `run` or `shell`.

| Key | Meaning |
|---|---|
| `adapter` + `with` | A tool adapter builds the command and reads the tool's own report afterwards. See [adapters.md](adapters.md). |
| `run` | A program and its arguments as a list, run **without a shell**: `[npm, run, lint]`. Spaces, quotes, `$(...)` and `;` are plain text. |
| `shell` | A command line for the shell. Use it only when you need shell features (pipes, `&&`). |
| `inputs` | Globs the job depends on (`!` excludes). Omit to depend on every file. |
| `env` | Extra files hashed into this job's key. |
| `needs` | Jobs that must succeed first, even when a workflow doesn't list them. If one fails, this job is BLOCKED. |
| `cwd` | Working directory, relative to the repository root. It must exist and stay inside the repository. |
| `timeout` | `90s`, `10m`, `1h`, `500ms` or a number of seconds; 1s to 24h. Default 60m. On timeout the whole process tree is stopped. |
| `retries` | 0 to 5 extra attempts after a failure (not after a timeout). A pass after a retry is marked FLAKY. |
| `optional` | `true`: the job runs and is reported, but its failure doesn't fail the workflow or the receipt. Jobs that need it are still blocked. |
| `changed` | How the job runs in `--changed` mode. Adapters: `true`, or `{ match: [...] }` to pick which changed files count. `run`/`shell` jobs: `{ run: [..., "{files}"] }` or `{ shell: "... {files}" }`, plus an optional `match`. Without `changed`, the job runs in full. |

### How a program is found (`run` and adapters)

- `node`, `npm` and `npx` run with the same Node.js as quietloop.
- A name without a slash is looked up on `PATH`. A path with a slash is resolved from the job's `cwd` and must stay inside the repository (an absolute path is used as written).
- On Windows, `.cmd` and `.bat` files are refused: they can only run through `cmd.exe`, which would interpret the arguments. Use an adapter, a `.exe`, or a `shell:` job.
- In `--changed` mode, file names are passed as separate arguments (prefixed `./`), never through a shell.

## Workflows

A workflow is a list of **steps**; a step is a job name or a list of job names that run in parallel. Steps run in order, and a job's `needs` add more ordering. The long form adds `description` and `concurrency` (most jobs at once).

```yaml
workflows:
  quick: [[type-check, lint, test]]            # one parallel step
  full: [[type-check, lint, test], build]      # then build
  nightly:
    description: Slow checks
    jobs: [e2e]
    concurrency: 1
```

Run one with `quietloop <workflow>` or `quietloop run <workflow>`. You can also name jobs directly: `quietloop run lint test`.

## What happens in a run

1. The config is loaded and validated; if a policy pin is set and the config differs, the run is **BLOCKED** (see [evidence.md](evidence.md)).
2. If another quietloop run is active in the same repository, this one waits (**QUEUED**).
3. Jobs move through `CREATED → VALIDATED → QUEUED → RUNNING → SUCCEEDED | FAILED | CANCELLED`, or `BLOCKED` when a job they need failed. A job that already passed on exactly the same inputs is skipped.
4. After the first mandatory failure nothing new starts; running jobs finish. Ctrl+C cancels the run (exit 130).
5. Every run is journaled in `.claude/state/runs/`; a run whose process died is marked **INTERRUPTED** the next time quietloop runs. `quietloop status` and `quietloop runs` read the journal.

## Secrets

Values of environment variables whose names look secret (`TOKEN`, `SECRET`, `PASSWORD`, `API_KEY`, ...; 8 characters or longer) and common token shapes (GitHub, GitLab, npm, AWS, OpenAI/Anthropic keys, JWTs, private keys, passwords in URLs) are replaced with `[REDACTED]` in every log quietloop writes or shows, including while the log is being written.
