// quietloop 0.11.1: built from src/ by scripts/build.mjs. Do not edit; edit src/ and run npm run build.
import { createRequire as __qlCreateRequire } from "node:module";
const require = __qlCreateRequire(import.meta.url);
import {
  matcher
} from "./chunk-4VIHGMUT.js";

// src/lint.ts
var PROSE_SAMPLES = ["docs/notes.txt", "README.md", "packages/app/CHANGELOG.md"];
var READS_PROSE = /markdown|remark|vale|mdl\b|spell|prettier|link-?check|textlint|docs?:/i;
function commandText(j) {
  const e = j.exec;
  return e.kind === "shell" ? e.command : e.kind === "argv" ? e.argv.join(" ") : `${e.adapter} ${JSON.stringify(e.with ?? {})}`;
}
var readsProse = (j) => PROSE_SAMPLES.some((s) => matcher(j.inputs)(s));
function configHints(p) {
  const jobs = Object.values(p.jobs);
  const ignoring = jobs.filter((j) => !readsProse(j));
  if (!ignoring.length) return [];
  const wasteful = jobs.filter((j) => readsProse(j) && !READS_PROSE.test(commandText(j)));
  if (!wasteful.length) return [];
  return [
    `inputs differ: ${ignoring.map((j) => j.name).join(", ")} ignore docs and markdown, but ${wasteful.map((j) => j.name).join(", ")} still re-run${wasteful.length === 1 ? "s" : ""} when they change. If they do not read prose, add "!**/*.md" and "!docs/**" to ${wasteful.length === 1 ? "its" : "their"} inputs.`
  ];
}

export {
  configHints
};
