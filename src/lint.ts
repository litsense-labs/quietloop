// Advisory checks on a config that is valid but probably wastes cache hits. Never an error: `validate` prints them as
// HINT lines and keeps its exit code.
import { matcher } from "./gate.js";
import type { Job, Project } from "./types.js";

// Paths no build, test or lint run reads. A job that ignores them still re-runs when one of them is edited.
const PROSE_SAMPLES = ["docs/notes.txt", "README.md", "packages/app/CHANGELOG.md"];
// Jobs that legitimately read prose.
const READS_PROSE = /markdown|remark|vale|mdl\b|spell|prettier|link-?check|textlint|docs?:/i;

function commandText(j: Job): string {
  const e = j.exec;
  return e.kind === "shell" ? e.command : e.kind === "argv" ? e.argv.join(" ") : `${e.adapter} ${JSON.stringify(e.with ?? {})}`;
}

const readsProse = (j: Job): boolean => PROSE_SAMPLES.some((s) => matcher(j.inputs)(s));

/**
 * Inconsistent `inputs`: when one job's cache key ignores docs and markdown, the author thinks they are irrelevant, so
 * every other job that still hashes them (and does not read prose itself) re-runs on a docs-only edit for nothing.
 */
export function configHints(p: Project): string[] {
  const jobs = Object.values(p.jobs);
  const ignoring = jobs.filter((j) => !readsProse(j));
  if (!ignoring.length) return [];
  const wasteful = jobs.filter((j) => readsProse(j) && !READS_PROSE.test(commandText(j)));
  if (!wasteful.length) return [];
  return [
    `inputs differ: ${ignoring.map((j) => j.name).join(", ")} ignore docs and markdown, but ${wasteful.map((j) => j.name).join(", ")} still re-run${wasteful.length === 1 ? "s" : ""} when they change. ` +
    `If they do not read prose, add "!**/*.md" and "!docs/**" to ${wasteful.length === 1 ? "its" : "their"} inputs.`,
  ];
}
