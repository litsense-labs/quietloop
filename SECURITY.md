# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately, not in a public issue: use GitHub's **Report a vulnerability** button on this repository (Security tab), or email antony.devassy@litsense.in. Include the version (`quietloop --version`), your operating system and steps to reproduce.

You should get a first reply within 5 working days. Fixes are released as a patch version and noted in the changelog.

## Design notes that matter for security

- quietloop runs only the jobs in your repository's `quietloop.yml` (or `.claude/gates.json`). Treat that file like any other script in the repository: review changes to it. The tamper guard reports edits to it as `gates-config-changed`, and a pinned check policy (`quietloop policy pin`, or `QUIETLOOP_POLICY_SHA256` in CI) blocks runs until a person approves a change.
- The whole config is validated before anything runs. `run:` jobs and all adapters start programs without a shell; only `shell:` jobs (and `.claude/gates.json` commands) use one. A program path must stay inside the repository; Windows `.cmd`/`.bat` files are refused because they can only run through `cmd.exe`. Changed file names are passed as separate arguments, or quoted for the shell in `shell:` commands.
- Every job has a timeout (default 60 minutes) and is stopped with its whole process tree when it runs out or the run is cancelled.
- Secret-looking environment values and common token shapes are redacted from every log quietloop writes or shows.
- JUnit reports are read with a strict parser that refuses DOCTYPE and ENTITY declarations.
- Your code, logs and check output never leave your machine. Anonymous usage counts can be turned off with `quietloop telemetry off` or `DO_NOT_TRACK=1`.
- The MCP server (`quietloop mcp`) runs the CLI with a fixed argument list and no shell. Tool arguments must be plain names; anything that looks like a command-line option is refused.
- A receipt is evidence of what ran, not proof that the code is correct, and not authority. Results recorded with `quietloop import` are marked as claimed, never as observed. It can be edited by hand; `quietloop verify-receipt` only proves it was made for the current code. For a hard gate, run the checks in CI. Only a receipt made in CI and signed there (the GitHub Action with `attest: true`, checked with `gh attestation verify`) can be trusted by someone who does not control the machine that made it.
- The GitHub Action uploads only the receipt files (commands, exit codes, output digests), never check logs. It pins the actions it uses by commit.
