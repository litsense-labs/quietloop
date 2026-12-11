# Evidence: receipts, claims and the policy pin

## What a receipt is, and isn't

`quietloop receipt` reports which checks ran and passed on **exactly** the current code (the git tree, uncommitted changes included). It is **evidence of what ran**. It is not proof that the code is correct (checks only cover what they test), and a receipt file is not authority: anyone can edit JSON. `quietloop verify-receipt` re-hashes the code, so a receipt for other code is caught, but only a receipt made in CI and signed there (the GitHub Action with `attest: true`, checked with `gh attestation verify`) can be trusted by someone who doesn't control the machine that made it.

## Observed and claimed results

Each check in a receipt says how quietloop knows its result:

| Evidence | Meaning |
|---|---|
| `observed` | quietloop ran the process itself, on these exact inputs, and recorded its exit code, a SHA-256 digest of its output, test counts and time. |
| `claimed` | Someone reported the result with `quietloop import`, for example an E2E run on a device lab. quietloop only read the report. |

```bash
quietloop import e2e --junit results/e2e.xml --note "device lab run 4411"
```

`import` reads the JUnit report (strictly; see [adapters.md](adapters.md)), stores the counts, the report's SHA-256 and the note, and ties the claim to the job's cache key for the current code. Change the code and the claim no longer applies. The MCP server has no import tool: a claim is a person's statement.

## Verdicts

| Verdict | When |
|---|---|
| `verified` | Every mandatory job passed, observed by quietloop; no tamper findings. |
| `verified-with-claims` | As above, but at least one mandatory job passed only by claim. |
| `verified-with-findings` | Every mandatory job passed, but the tamper guard found something to review. |
| `not-verified` | A mandatory job failed or didn't run on this code, or the check policy isn't the pinned one. |

Optional jobs are listed; their failure is mentioned under "To review" but doesn't change the verdict. `quietloop receipt` exits 1 when not verified.

A receipt covers the `full` workflow by default (or every job when there is no `full`); pick another with `--workflow <name>`.

## Receipt format (v3)

`quietloop receipt --json` writes `"receipt": 3` with:

- `code`: tree, commit, whether there were uncommitted changes, the base the guard compared with;
- `config`: file and SHA-256; `policy`: fingerprint and pin state; `workflow`: name and fingerprint (the workflow's steps plus the definitions of the jobs it runs);
- `environment`: quietloop, Node.js, OS, and the CI run if any (environment variables, so a local run could fake them; a signed attestation can't);
- `checks[]`: name, command, tool version, `mandatory`, `result` (`pass`, `fail`, `not-run`), `evidence`, time, exit code, output digest, test counts, and for claims the source, report digest and note;
- `tamper[]`, `reviewed`, `verdict`, `reasons[]`.

`--in-toto` wraps it in an in-toto Statement v1 with predicate type `https://github.com/litsense-labs/quietloop/receipt/v3`; the subject is the git tree, plus the commit when nothing was uncommitted. `verify-receipt` reads v1, v2 and v3, plain or in-toto.

## The policy pin

The **check policy** is the part of the config that decides what "green" means: jobs, their commands or adapters and options, inputs, needs, timeouts, retries, which jobs are optional, workflows, key commands and guard settings. Its fingerprint ignores formatting and comments.

```bash
quietloop policy            # show the fingerprint and pin state
quietloop policy pin        # a person approves the current checks
quietloop policy unpin
```

Once pinned, a run whose policy differs is **BLOCKED** before anything runs (`RESULT: FAIL (policy)`), `quietloop validate` exits 1, and receipts are `not-verified`, until a person reviews the change and pins again. This stops an agent from quietly making a test job optional, dropping it from the workflow or swapping its command, and carrying on.

Where the pin is kept, and what it can and can't stop:

- **Locally**, pins live in `~/.quietloop/pins.json`, outside the repository. `policy pin` and `unpin` refuse to run in CI, under a detected AI agent (Claude Code, Cursor, Codex, the MCP server) and without an interactive terminal. That stops an agent from re-pinning through quietloop; it doesn't stop a determined process on the same machine that edits the file directly.
- **In CI**, set `QUIETLOOP_POLICY_SHA256` (or the GitHub Action's `policy` input) from somewhere the code change can't edit, such as a protected repository variable. That is the version to rely on.

Where there is both a local pin and the variable, both must match, so setting the variable can't get around a pin.

A matching pin also approves the guard settings in the working copy (see [config.md](config.md)), because a person has looked at them. The variable alone doesn't count as that approval while an AI agent is running, since the agent could have set it.

## Editing a receipt (0.11)

A receipt file is plain JSON and is not signed, so anyone can edit it. `quietloop verify-receipt` therefore does not trust the stored `verdict`: it recomputes the verdict from the receipt's own checks, pin state and findings, and refuses a receipt where they disagree (`RECEIPT INCONSISTENT`, exit 1). This catches careless or lazy edits (a changed verdict, a failing check made optional). It does **not** stop someone who edits every field consistently, or who hand-writes a receipt for a tree they never checked. For that, produce the receipt in CI and keep it as the CI run's attestation (`quietloop receipt --in-toto`, signed by your CI), not as a file anyone can change.
