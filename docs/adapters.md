# Adapters

An adapter turns a job's options into a command (always run without a shell) and, after the run, reads the tool's **own report**. So a result comes from the tool, not from guessing at its log, and these cases fail even when the tool exits 0:

- the report lists failed tests;
- no report was written for this run (a report left from an earlier run is deleted first and never read);
- no tests ran at all (except in `--changed` mode, where "nothing related" is normal);
- a build didn't write the outputs it declares.

Tools are run from your `node_modules` (found by walking up from the job's folder to the repository root), never downloaded with `npx`. If a tool isn't installed, the job fails and says so. The installed tool's version is part of the cache key, so upgrading it re-runs the job.

| Adapter | Runs | Reads | `--changed` | Options (`with:`) |
|---|---|---|---|---|
| `npm-script` | `npm run <script>` | exit code | no | `script` (required), `args` |
| `build` | `npm run <script>` | exit code, then each declared output must have been rewritten by this run | no | `script` (default `build`), `args`, `outputs` |
| `tsc` | `tsc --noEmit` | each `file(line,col): error TSxxxx` | no | `project`, `args` |
| `vitest` | `vitest run` | JUnit report | `vitest related --run --passWithNoTests <files>` | `config`, `project`, `args` |
| `jest` | `jest --ci --json` | Jest's JSON report | `jest --findRelatedTests <files>` | `config`, `args` |
| `playwright` | `playwright test` | JUnit report | no | `config`, `project`, `grep`, `args` |
| `junit` | any program (`run`) | the JUnit XML it writes to `report` | no | `run` (required), `report` (required), `allowEmpty` |

Paths in options (`config`, `project`, `outputs`, `report`) are relative to the job's `cwd` and must stay inside the repository. `args` are extra arguments, passed as they are, without a shell.

## Examples

```yaml
jobs:
  types:
    adapter: tsc
    with: { project: tsconfig.json }
  unit:
    adapter: vitest
    changed: true
  api-tests:
    adapter: jest
    cwd: packages/api
  e2e:
    adapter: playwright
    with: { project: chromium }
    timeout: 20m
  python:
    adapter: junit
    with:
      run: [uv, run, pytest, -q, --junitxml=.claude/state/pytest.xml]
      report: .claude/state/pytest.xml
  go:
    adapter: junit
    with:
      run: [gotestsum, --junitfile, .claude/state/go.xml, ./...]
      report: .claude/state/go.xml
```

## JUnit reports

The JUnit reader is strict: it refuses reports with a `DOCTYPE` or `ENTITY` declaration (so XML entity attacks can't work), reports over 64 MB, and nesting deeper than 64 levels. It counts `testcase` elements: a `failure` or `error` child is a failed test, `skipped` is skipped, anything else passed. A failure's file and line come from the test case, its suite, or the first matching line of the stack trace.

## Adding an adapter

An adapter is one object in `src/adapters/registry.ts`: a Zod schema for its options, `check` (is the tool installed), `version`, `describe` (for the cache key and receipts), `plan` (the argv) and `parse` (the results). The engine doesn't change. Every adapter needs tests against the real tool, including a run where the tool exits 0 but the results are bad.
