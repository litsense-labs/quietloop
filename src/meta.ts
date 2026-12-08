// Version and install location. The version is put in at build time; the package root is found by walking up
// from this file, because the bundler may place this code in dist/chunks/.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

declare const __QUIETLOOP_VERSION__: string;
export const VERSION: string = typeof __QUIETLOOP_VERSION__ === "string" ? __QUIETLOOP_VERSION__ : "0.0.0-dev";

let root: string | null = null;
export function packageRoot(): string {
  if (root) return root;
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const pkg = path.join(dir, "package.json");
    if (existsSync(pkg)) {
      try { if (JSON.parse(readFileSync(pkg, "utf8")).name === "quietloop") return (root = dir); } catch { /* keep looking */ }
    }
    const up = path.dirname(dir);
    if (up === dir) throw new Error("quietloop: can't find its own package.json");
    dir = up;
  }
}

/** The CLI entry point: hook installs and child processes call it by this path. */
export const binPath = (): string => path.join(packageRoot(), "bin", "quietloop.mjs");
