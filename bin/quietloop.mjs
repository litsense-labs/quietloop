#!/usr/bin/env node
// Entry point. The CLI is built from src/ into dist/ (npm run build); this file stays at bin/quietloop.mjs
// because hook installs and the GitHub Action call it by this path.
import "../dist/cli.js";
