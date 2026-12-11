// quietloop 0.11.1: built from src/ by scripts/build.mjs. Do not edit; edit src/ and run npm run build.
import { createRequire as __qlCreateRequire } from "node:module";
const require = __qlCreateRequire(import.meta.url);

// src/meta.ts
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
var VERSION = true ? "0.11.1" : "0.0.0-dev";
var root = null;
function packageRoot() {
  if (root) return root;
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (; ; ) {
    const pkg = path.join(dir, "package.json");
    if (existsSync(pkg)) {
      try {
        if (JSON.parse(readFileSync(pkg, "utf8")).name === "quietloop") return root = dir;
      } catch {
      }
    }
    const up = path.dirname(dir);
    if (up === dir) throw new Error("quietloop: can't find its own package.json");
    dir = up;
  }
}
var binPath = () => path.join(packageRoot(), "bin", "quietloop.mjs");

export {
  VERSION,
  packageRoot,
  binPath
};
