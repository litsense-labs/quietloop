import type { z } from "zod";
import type { TestCounts } from "../types.js";

export interface AdapterContext {
  root: string;
  /** Absolute working directory of the job. */
  cwd: string;
  job: string;
  /** A folder for this job's report files (emptied before each run). */
  reportDir: string;
  /** Changed files (repo-relative) in --changed mode. */
  files?: string[];
}

export interface Plan {
  /** Program and arguments, program already resolved; run without a shell. */
  argv: string[];
  env?: Record<string, string>;
}

export interface Failure { file?: string; line?: number; title: string; message?: string }

/** What the adapter read from the tool's own report, after the run. */
export interface Parsed {
  tests?: TestCounts;
  failures: Failure[];
  /** Problems that make the job fail even with exit code 0 (no tests ran, report says failed, build output missing). */
  problems: string[];
}

export interface Adapter<O = Record<string, unknown>> {
  name: string;
  summary: string;
  options: z.ZodType<O>;
  /** Supports --changed (runs only what the changed files touch). */
  changed: boolean;
  /** Default changed-file filter for --changed. */
  defaultMatch?: string[];
  /** Problems with the project for this job (missing script, tool not installed). Empty when it can run. */
  check(root: string, cwd: string, o: O): string[];
  /** Tool version: part of the cache key, so upgrading the tool re-runs the job. */
  version(root: string, cwd: string, o: O): string | null;
  /** Machine-independent description for the cache key and receipts, e.g. "vitest run". No side effects. */
  describe(o: O, changed: boolean): string;
  /** The argv to run. Called only right before running: it may clear old report files. */
  plan(ctx: AdapterContext, o: O): Plan;
  /** Reads results after the run. `startedAt` lets it ignore files older than the run. */
  parse(ctx: AdapterContext, o: O, run: { code: number | null; log: string; startedAt: number }): Parsed;
}
