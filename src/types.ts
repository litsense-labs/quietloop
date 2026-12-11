// Shared types. The config files (quietloop.yml, .claude/gates.json) are both compiled into a Project.

/** What a job runs. `shell` is a command line for the shell (written by a person in the config, never by an agent);
 * `argv` runs a program directly with no shell; `adapter` lets a tool adapter build the argv and read its results. */
export type Exec =
  | { kind: "shell"; command: string }
  | { kind: "argv"; argv: string[] }
  | { kind: "adapter"; adapter: string; with: Record<string, unknown> };

/** How a job runs in --changed mode. Shell commands get the files through a {files} placeholder, argv through a
 * "{files}" element, adapters through their own options. `match` picks which changed files count (default: inputs). */
export type ChangedSpec =
  | { kind: "shell"; command: string; match?: string[] }
  | { kind: "argv"; argv: string[]; match?: string[] }
  | { kind: "adapter"; match?: string[] };

export interface Job {
  name: string;
  exec: Exec;
  /** Globs that decide the cache key; undefined means every file. */
  inputs?: string[];
  /** Extra files hashed into the key, even if gitignored. */
  env: string[];
  needs: string[];
  /** Working directory relative to the repo root. */
  cwd?: string;
  timeoutMs: number;
  retries: number;
  /** An optional job is run and reported, but its failure does not fail the workflow or the receipt. */
  optional: boolean;
  changed?: ChangedSpec;
}

export interface Workflow {
  name: string;
  /** Steps run in order; the jobs of one step run in parallel. `needs` adds edges across steps. */
  steps: string[][];
  /** Most jobs running at once; null = all ready jobs. */
  concurrency: number | null;
  description?: string;
}

export interface GuardConfig {
  enabled?: boolean;
  allow?: string[];
  tests?: string[];
  block?: boolean;
}

export interface HookConfig {
  enabled?: boolean;
  profile?: string;
  changed?: boolean;
}

export interface Project {
  source: "quietloop.yml" | "gates.json";
  /** Repo-relative path of the config file. */
  file: string;
  /** SHA-256 of the config file's bytes. */
  sha256: string;
  name: string;
  jobs: Record<string, Job>;
  workflows: Record<string, Workflow>;
  env: string[];
  /** Commands whose output goes into every cache key (tool versions). A string runs in the shell, an array without one. */
  keyCommands: Array<string | string[]>;
  /** Names of environment variables whose values are part of every cache key (hashed, never printed). */
  envVars: string[];
  reviewTriggers: string[];
  guard: GuardConfig;
  hook: HookConfig;
}

export interface OutputDigest { sha256: string; bytes: number }

/** Evidence that a job passed on given inputs, kept for receipts. */
export interface Proof {
  key: string;
  at: string;
  secs: number;
  flaky?: boolean;
  cmd: string;
  exit?: number | null;
  output?: OutputDigest;
  tests?: TestCounts;
  tool?: string | null;
}

/** A result reported to quietloop from elsewhere (`quietloop import`), not observed by it. */
export interface Claim {
  key: string;
  at: string;
  result: "pass" | "fail";
  source: string;
  sha256: string;
  tests: TestCounts;
  note?: string;
}

export interface TestCounts { total: number; passed: number; failed: number; skipped: number }

export interface SessionState { turnTree?: string; turnHead?: string; guardKeys?: string[]; guardAcked?: string[]; rounds?: number; at?: string }

export interface State {
  passed: Record<string, string>;
  failed: Record<string, string>;
  last: Record<string, { secs: number; logChars: number }>;
  proof?: Record<string, Proof>;
  claims?: Record<string, Claim>;
  reviewed?: string | null;
  pendingReview?: string;
  sessions?: Record<string, SessionState>;
}

export interface TamperFinding { id: string; file: string; line: number | null; detail: string; key?: string }
