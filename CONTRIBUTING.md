# Contributing

Thanks for helping make quietloop better.

## Ground rules

- **No runtime dependencies.** quietloop uses Node.js built-ins only. This keeps installs fast and the supply chain small.
- **No AI inside.** quietloop is deterministic code. The agent decides; quietloop measures.
- **Nothing private leaves the machine.** Never add code that uploads source, logs, commands, file names or paths.
- **Never hide a failure.** A check may be skipped only when it passed on identical inputs, and every skip must be explainable with `quietloop why`.

## Development

```bash
git clone https://github.com/litsense-labs/quietloop.git
cd quietloop
npm test            # node --test, no install step needed
node bin/quietloop.mjs --help
```

Tests create temporary git repositories in your OS temp folder and clean them up.

## Pull requests

- One change per pull request, with a test that fails without it.
- Run `npm test` on your machine; CI runs the suite on Linux, Windows and macOS.
- Update `README.md` and `CHANGELOG.md` when behaviour changes.
- For new tamper-guard patterns, add both a case that must be found and a similar case that must **not** be found. False positives cost users trust.

## Releasing (maintainers)

1. Bump `version` in `package.json` and add a `## <version>` section to `CHANGELOG.md`.
2. `npm publish --access public`.
3. Push the tag: `git tag v<version> && git push origin v<version>`. The Release workflow creates the GitHub release from the changelog section.
