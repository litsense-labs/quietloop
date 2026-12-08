# Examples

Working `quietloop.yml` files. Copy one to your repository root, adjust names and paths, then run `quietloop validate` and `quietloop workflows`. The test suite validates every file here.

| Example | Shows |
|---|---|
| [node-app](node-app/quietloop.yml) | A TypeScript app: tsc, ESLint in changed-files mode, Vitest, a build with a declared output, optional Playwright E2E. |
| [monorepo](monorepo/quietloop.yml) | Jobs per package with `cwd`, `needs` across packages, a concurrency limit. |
| [python](python/quietloop.yml) | ruff without a shell, pytest through the `junit` adapter, mypy, retries for a slow integration suite. |
