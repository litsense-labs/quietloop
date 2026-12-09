# 0.11 validation report

Scope: validate 0.10.0 against real project shapes. The only addition is the small `quietloop savings` view; everything else is a fix or a test. Each item says whether it was **verified** (run, with output seen) or **assumed** (not yet run).

## Verified defects in 0.10.0 (replayed against the installed 0.10.0)

| # | Defect | Fix | Test |
|---|---|---|---|
| 1 | A lockfile or project-file change did not invalidate a job whose `inputs` were narrow, so a stale pass was reused. | Implicit manifests (lockfiles, `package.json`, `*.csproj`, `pyproject.toml`, …) join the key. | `test/cache-matrix.test.mjs` |
| 2 | The key held no OS/architecture, so a state folder shared between Windows and Linux could reuse a result. | `platform-arch` joins the key. | `test/cache-matrix.test.mjs` |
| 3 | A change of toolchain (dotnet, python, go, …) did not invalidate. | Allowlisted `--version` probe joins the key (`unavailable` if it cannot run). Only fixed, allowlisted programs are executed; nothing from the config is run to compute the key. | `test/cache-matrix.test.mjs` |
| 4 | `init` knew only Node. | Node, Python (ruff/mypy/pytest via junit) and .NET, prefixed names when stacks are mixed. | `test/init-stacks.test.mjs` |
| 5 | `dotnet build/test` failures were not recognised, so the tail of the log was returned. | CS/VB/FS/MSB/NU/CA codes, `Failed <test>`, `Assert.* Failure`, `Expected:`/`Actual:`. | `test/dotnet-output.test.mjs` |
| 6 | `verify-receipt` printed the stored verdict, so an edited receipt (`not-verified` changed to `verified`) was accepted. | The verdict is recomputed from the receipt's checks, pin and findings; a disagreement is `RECEIPT INCONSISTENT`. An unsigned file can still be fully rewritten: documented in `docs/evidence.md`. | `test/evidence.test.mjs` |

Upgrade effect: the key changed, so the first run after upgrading is a full run once (documented in the changelog).

## Verified on real tools (this Windows machine)

- .NET: a real `dotnet new webapi` + xunit project: init, validate, first run, cached run, source change, failing test, failing build.
- Python: venv with pytest, ruff, mypy: init and validate produce a valid config.
- Node: init on a repo with `typecheck`/`test`/`build` scripts.
- Evidence tests: edited verdict, failing check made optional, missing mandatory job, wrong tree, and an agent/MCP/CI attempt to pin a changed config (all refused).
- Added: Tamper Guard corpus (13 must-flag, 10 must-not-flag; found .NET skips were missed, fixed), MCP contract tests (tool schemas, bad input, shell-looking names, concurrent calls), `savings` tests.
- Own suite: 210 tests, 209 pass, 1 skipped on Windows (a POSIX-only case).

## Not yet done (assumed or open)

- Next.js application and a real monorepo: only `init` and config validation were exercised; a real install and build was not run.
- macOS: the CI matrix skips macOS on the private lab repo on purpose (cost) and adds it on the public repo. The 0.11 tests have passed on Linux and Windows × Node 22/24/26 (lab CI, 2026-12-09, `04177d1`); macOS will first run when the change reaches the public repo.
- Claude Code and Codex live sessions: the MCP protocol is covered by tests, but a real agent session was not recorded.
- Provider-billed token savings: not measured. All numbers in the repository are estimates (bytes ÷ 4) and are labelled so.
- External adopters (10–15 developers): cannot be done from here.
- Multi-key cache (A→B→A): the single-key behaviour is tested and documented; a multi-key cache is deferred until evidence shows it is needed.

## Known limits of the cache key (documented, not fixed)

External state is not hashed: a database, a running service, network content, the clock, or an undeclared environment variable can change a result without changing the key. Use `envVars` for variables, and `quietloop run --fresh` for checks that depend on outside state. A state folder shared between machines is not a supported setup.
