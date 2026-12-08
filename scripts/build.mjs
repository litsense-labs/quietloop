// Builds src/*.ts into dist/ with esbuild: one module per top-level source file (tests import them),
// shared code and the bundled dependencies (zod, yaml) in dist/chunks. Users install no packages.
// Type checking is separate: npm run typecheck.
import { build } from "esbuild";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
rmSync("dist", { recursive: true, force: true });
const ts = (dir) => readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts") && f !== "types.ts").map((f) => `${dir}/${f}`);
const entryPoints = [...ts("src"), ...ts("src/adapters")];
await build({
  entryPoints,
  outdir: "dist",
  outbase: "src",
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "node",
  target: "node22",
  chunkNames: "chunks/[name]-[hash]",
  define: { __QUIETLOOP_VERSION__: JSON.stringify(pkg.version) },
  // The bundled yaml package is CommonJS and requires Node built-ins: give the ESM output a real require.
  banner: { js: `// quietloop ${pkg.version}: built from src/ by scripts/build.mjs. Do not edit; edit src/ and run npm run build.
import { createRequire as __qlCreateRequire } from "node:module";
const require = __qlCreateRequire(import.meta.url);` },
  legalComments: "eof",
  logLevel: "warning",
});

// Licences of the bundled dependencies travel with the code.
const notices = ["zod", "yaml"].map((name) => {
  const dir = path.join("node_modules", name);
  const meta = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  const file = readdirSync(dir).find((f) => /^licen[cs]e/i.test(f));
  return `${name} ${meta.version} (${meta.license})\n\n${file ? readFileSync(path.join(dir, file), "utf8").trim() : ""}\n`;
});
writeFileSync("dist/THIRD-PARTY-LICENSES.txt", `quietloop bundles these packages:\n\n${notices.join("\n---\n\n")}`);
