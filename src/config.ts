// Loads the repo's check config into a Project: quietloop.yml (version 1) if present, else .claude/gates.json.
// Both are validated strictly: unknown keys, bad names, paths that leave the repo, unknown jobs, cycles and
// invalid adapter options are errors, never silently ignored.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { parseDocument } from "yaml";
import { adapterProblems, getAdapter } from "./adapters/registry.js";
import type { ChangedSpec, Exec, GuardConfig, HookConfig, Job, Project, Workflow } from "./types.js";

export const YAML_FILES = ["quietloop.yml", "quietloop.yaml"];
export const LEGACY_FILE = ".claude/gates.json";
export const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000;
const MAX_CONFIG_BYTES = 1024 * 1024;

export class ConfigError extends Error {}

export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,79}$/;
const Name = z.string().regex(NAME_RE, "use letters, digits and _ . : @ / - (at most 80), starting with a letter or digit");
const Glob = z.string().min(1).max(500);
const Globs = z.array(Glob).max(200);
const RepoPath = z.string().min(1).max(500).refine((f) => !path.isAbsolute(f) && !/^[A-Za-z]:/.test(f) && !f.split(/[\\/]/).includes(".."), "must be a path inside the repo");
const Command = z.string().min(1).max(4000).refine((s) => !s.includes("\0"), "must not contain NUL");
const Arg = z.string().max(4000).refine((s) => !s.includes("\0"), "must not contain NUL");
const Argv = z.array(Arg).min(1).max(500).refine((a) => a[0].length > 0, "the program name is empty");
const withFiles = (s: string) => s.includes("{files}");

/** "90s", "10m", "1h", "500ms", or a number of seconds → milliseconds (1 s to 24 h). */
export function parseDuration(v: string | number): number {
  if (typeof v === "number") return v * 1000;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(v);
  if (!m) return NaN;
  return Math.round(Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2] as "ms" | "s" | "m" | "h"]);
}
const Duration = z.union([z.number().int(), z.string()]).transform((v, ctx) => {
  const ms = parseDuration(v);
  if (!Number.isFinite(ms) || ms < 1000 || ms > 86_400_000) {
    ctx.addIssue({ code: "custom", message: 'a duration from 1s to 24h, such as "90s", "10m" or "1h"' });
    return z.NEVER;
  }
  return ms;
});

const Step = z.union([Name, z.array(Name).min(1).max(50)]);
const GuardSchema = z.object({
  enabled: z.boolean().optional(),
  allow: z.array(z.string().min(1).max(500)).max(500).optional(),
  tests: Globs.optional(),
  block: z.boolean().optional(),
}).strict();
const HookSchema = z.object({ enabled: z.boolean().optional(), profile: Name.optional(), changed: z.boolean().optional() }).strict();

// Environment variable names for the cache key (a changed value re-runs the checks; the value itself is never stored or shown).
const EnvVars = z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, "an environment variable name")).max(30);

// .claude/gates.json, as written by quietloop 0.1–0.8.
const LegacyGate = z.union([
  Command,
  z.object({
    cmd: Command,
    inputs: Globs.optional(),
    env: z.array(RepoPath).max(50).optional(),
    changed: Command.refine(withFiles, "needs a {files} placeholder").optional(),
    changedMatch: Globs.optional(),
  }).strict(),
]);
const LegacySchema = z.object({
  $schema: z.string().optional(),
  gates: z.record(Name, LegacyGate),
  profiles: z.record(Name, z.array(Step).min(1).max(100)).optional(),
  env: z.array(RepoPath).max(50).optional(),
  envVars: EnvVars.optional(),
  keyCommands: z.array(Command).max(20).optional(),
  reviewTriggers: Globs.optional(),
  guard: GuardSchema.optional(),
  hook: HookSchema.optional(),
}).strict();

// quietloop.yml version 1.
const ChangedObj = z.object({
  shell: Command.refine(withFiles, "needs a {files} placeholder").optional(),
  run: Argv.refine((a) => a.includes("{files}"), 'needs a "{files}" element').optional(),
  match: Globs.optional(),
}).strict().refine((c) => !(c.shell && c.run), "use shell or run, not both");
const JobYml = z.object({
  description: z.string().max(500).optional(),
  adapter: Name.optional(),
  with: z.record(z.string(), z.unknown()).optional(),
  run: Argv.optional(),
  shell: Command.optional(),
  inputs: Globs.optional(),
  env: z.array(RepoPath).max(50).optional(),
  needs: z.array(Name).max(50).optional(),
  cwd: RepoPath.optional(),
  timeout: Duration.optional(),
  retries: z.number().int().min(0).max(5).optional(),
  optional: z.boolean().optional(),
  changed: z.union([z.boolean(), ChangedObj]).optional(),
}).strict().superRefine((j, ctx) => {
  const kinds = [j.adapter && "adapter", j.run && "run", j.shell && "shell"].filter(Boolean);
  if (kinds.length !== 1) ctx.addIssue({ code: "custom", message: "give exactly one of adapter, run or shell" });
  if (j.with && !j.adapter) ctx.addIssue({ code: "custom", path: ["with"], message: "with is only for adapter jobs" });
  if (typeof j.changed === "object" && j.adapter && (j.changed.shell || j.changed.run)) {
    ctx.addIssue({ code: "custom", path: ["changed"], message: "adapter jobs build their own --changed command; only match is allowed" });
  }
  if (typeof j.changed === "object" && !j.adapter && !j.changed.shell && !j.changed.run) {
    ctx.addIssue({ code: "custom", path: ["changed"], message: "give the command for --changed mode: shell or run" });
  }
  if (j.changed === true && !j.adapter) ctx.addIssue({ code: "custom", path: ["changed"], message: "changed: true is only for adapter jobs; give shell or run" });
});
const WorkflowYml = z.union([
  z.array(Step).min(1).max(100),
  z.object({
    description: z.string().max(500).optional(),
    jobs: z.array(Step).min(1).max(100),
    concurrency: z.number().int().min(1).max(64).optional(),
  }).strict(),
]);
const YmlSchema = z.object({
  version: z.literal(1, "version must be 1"),
  project: z.object({ name: z.string().min(1).max(100).optional() }).strict().optional(),
  defaults: z.object({
    timeout: Duration.optional(),
    inputs: Globs.optional(),
    retries: z.number().int().min(0).max(5).optional(),
  }).strict().optional(),
  jobs: z.record(Name, JobYml),
  workflows: z.record(Name, WorkflowYml).optional(),
  env: z.array(RepoPath).max(50).optional(),
  envVars: EnvVars.optional(),
  keyCommands: z.array(z.union([Command, Argv])).max(20).optional(),
  reviewTriggers: Globs.optional(),
  guard: GuardSchema.optional(),
  hook: HookSchema.optional(),
}).strict();

export type YmlConfig = z.input<typeof YmlSchema>;

function issues(file: string, err: z.ZodError): ConfigError {
  const lines = err.issues.slice(0, 20).map((i) => `  ${i.path.length ? i.path.join(".") : "(top)"}: ${i.message}`);
  if (err.issues.length > 20) lines.push(`  ... ${err.issues.length - 20} more`);
  return new ConfigError(`${file} is not valid:\n${lines.join("\n")}`);
}

const steps = (items: Array<string | string[]>): string[][] => items.map((i) => (Array.isArray(i) ? i : [i]));

function compileLegacy(data: z.output<typeof LegacySchema>, file: string, sha256: string, root: string): Project {
  const jobs: Record<string, Job> = {};
  for (const [name, g] of Object.entries(data.gates)) {
    const s = typeof g === "string" ? { cmd: g } : g;
    const changed: ChangedSpec | undefined = "changed" in s && s.changed ? { kind: "shell", command: s.changed, match: s.changedMatch } : undefined;
    jobs[name] = {
      name, exec: { kind: "shell", command: s.cmd }, inputs: "inputs" in s ? s.inputs : undefined,
      env: ("env" in s && s.env) || [], needs: [], timeoutMs: DEFAULT_TIMEOUT_MS, retries: 0, optional: false, changed,
    };
  }
  const workflows: Record<string, Workflow> = {};
  for (const [name, items] of Object.entries(data.profiles ?? {})) workflows[name] = { name, steps: steps(items), concurrency: null };
  return {
    source: "gates.json", file, sha256, name: path.basename(root), jobs, workflows,
    env: data.env ?? [], envVars: data.envVars ?? [], keyCommands: data.keyCommands ?? [], reviewTriggers: data.reviewTriggers ?? [],
    guard: (data.guard ?? {}) as GuardConfig, hook: (data.hook ?? {}) as HookConfig,
  };
}

function compileYml(data: z.output<typeof YmlSchema>, file: string, sha256: string, root: string): Project {
  const d = data.defaults ?? {};
  const jobs: Record<string, Job> = {};
  for (const [name, j] of Object.entries(data.jobs)) {
    const exec: Exec = j.adapter ? { kind: "adapter", adapter: j.adapter, with: j.with ?? {} }
      : j.run ? { kind: "argv", argv: j.run } : { kind: "shell", command: j.shell! };
    let changed: ChangedSpec | undefined;
    if (j.changed === true) changed = { kind: "adapter" };
    else if (typeof j.changed === "object") {
      changed = j.adapter ? { kind: "adapter", match: j.changed.match }
        : j.changed.shell ? { kind: "shell", command: j.changed.shell, match: j.changed.match }
        : { kind: "argv", argv: j.changed.run!, match: j.changed.match };
    }
    jobs[name] = {
      name, exec, inputs: j.inputs ?? d.inputs, env: j.env ?? [], needs: j.needs ?? [], cwd: j.cwd,
      timeoutMs: j.timeout ?? d.timeout ?? DEFAULT_TIMEOUT_MS, retries: j.retries ?? d.retries ?? 0,
      optional: j.optional ?? false, changed,
    };
  }
  const workflows: Record<string, Workflow> = {};
  for (const [name, w] of Object.entries(data.workflows ?? {})) {
    workflows[name] = Array.isArray(w)
      ? { name, steps: steps(w), concurrency: null }
      : { name, steps: steps(w.jobs), concurrency: w.concurrency ?? null, description: w.description };
  }
  return {
    source: "quietloop.yml", file, sha256, name: data.project?.name ?? path.basename(root), jobs, workflows,
    env: data.env ?? [], envVars: data.envVars ?? [], keyCommands: data.keyCommands ?? [], reviewTriggers: data.reviewTriggers ?? [],
    guard: (data.guard ?? {}) as GuardConfig, hook: (data.hook ?? {}) as HookConfig,
  };
}

/** Cross-checks the schema can't do: references, cycles, adapter options, and that the working directories exist. */
export function crossCheck(p: Project, root: string): string[] {
  const out: string[] = [];
  const known = (n: string) => Object.hasOwn(p.jobs, n);
  for (const [wn, w] of Object.entries(p.workflows)) {
    if (Object.hasOwn(p.jobs, wn)) out.push(`workflows.${wn}: has the same name as a job`);
    const seen = new Set<string>();
    for (const n of w.steps.flat()) {
      if (!known(n)) out.push(`workflows.${wn}: unknown job "${n}"`);
      if (seen.has(n)) out.push(`workflows.${wn}: job "${n}" is listed twice`);
      seen.add(n);
    }
  }
  for (const j of Object.values(p.jobs)) {
    for (const n of j.needs) if (!known(n)) out.push(`jobs.${j.name}.needs: unknown job "${n}"`);
    if (j.needs.includes(j.name)) out.push(`jobs.${j.name}.needs: a job can't need itself`);
    if (j.cwd && !(existsSync(path.join(root, j.cwd)) && statSync(path.join(root, j.cwd)).isDirectory())) out.push(`jobs.${j.name}.cwd: ${j.cwd} is not a directory`);
    if (j.exec.kind === "adapter") {
      if (!getAdapter(j.exec.adapter)) out.push(`jobs.${j.name}.adapter: unknown adapter "${j.exec.adapter}"`);
      else {
        for (const msg of adapterProblems(j.exec.adapter, j.exec.with)) out.push(`jobs.${j.name}.with: ${msg}`);
        if (j.changed && !getAdapter(j.exec.adapter)!.changed) out.push(`jobs.${j.name}.changed: the ${j.exec.adapter} adapter has no --changed mode`);
      }
    }
  }
  const cycle = findCycle(p);
  if (cycle) out.push(`jobs: needs form a cycle: ${cycle.join(" -> ")}`);
  return out;
}

function findCycle(p: Project): string[] | null {
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const visit = (n: string): string[] | null => {
    if (state.get(n) === 2) return null;
    if (state.get(n) === 1) return [...stack.slice(stack.indexOf(n)), n];
    state.set(n, 1);
    stack.push(n);
    for (const d of p.jobs[n]?.needs ?? []) {
      const c = visit(d);
      if (c) return c;
    }
    stack.pop();
    state.set(n, 2);
    return null;
  };
  for (const n of Object.keys(p.jobs)) {
    const c = visit(n);
    if (c) return c;
  }
  return null;
}

/** The config file in use: quietloop.yml/.yaml at the repo root, else .claude/gates.json, else null. */
export function configFile(root: string): string | null {
  for (const f of YAML_FILES) if (existsSync(path.join(root, f))) return f;
  return existsSync(path.join(root, LEGACY_FILE)) ? LEGACY_FILE : null;
}

export function configExists(root: string): boolean {
  return configFile(root) !== null;
}

/** Reads, validates and compiles the config. Throws ConfigError with every problem found. */
export function loadProject(root: string): Project {
  const file = configFile(root);
  if (!file) throw new ConfigError(`No quietloop.yml or ${LEGACY_FILE} here. Run "quietloop init" to create one.`);
  const full = path.join(root, file);
  const bytes = readFileSync(full);
  if (bytes.length > MAX_CONFIG_BYTES) throw new ConfigError(`${file} is larger than 1 MB`);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const text = bytes.toString("utf8");
  let project: Project;
  if (file === LEGACY_FILE) {
    let raw: unknown;
    try { raw = JSON.parse(text); } catch (e) { throw new ConfigError(`${file} is not valid JSON: ${(e as Error).message}`); }
    const r = LegacySchema.safeParse(raw);
    if (!r.success) throw issues(file, r.error);
    project = compileLegacy(r.data, file, sha256, root);
  } else {
    const doc = parseDocument(text, { prettyErrors: true, uniqueKeys: true });
    if (doc.errors.length) throw new ConfigError(`${file} is not valid YAML:\n  ${doc.errors.map((e) => e.message.split("\n")[0]).join("\n  ")}`);
    let raw: unknown;
    try { raw = doc.toJS({ maxAliasCount: 50 }); } catch (e) { throw new ConfigError(`${file}: ${(e as Error).message}`); }
    const r = YmlSchema.safeParse(raw);
    if (!r.success) throw issues(file, r.error);
    project = compileYml(r.data, file, sha256, root);
  }
  const problems = crossCheck(project, root);
  if (problems.length) throw new ConfigError(`${file} is not valid:\n${problems.slice(0, 20).map((p) => `  ${p}`).join("\n")}`);
  return project;
}

/**
 * The guard and hook settings, even when the rest of the config is broken or incomplete: a config error must not
 * switch the tamper guard off or loosen it. Each section is still validated on its own; an invalid section is ignored
 * (the guard then runs with its strict defaults).
 */
export function rawGuardConfig(root: string): { guard?: GuardConfig; hook?: HookConfig } {
  try {
    const p = loadProject(root);
    return { guard: p.guard, hook: p.hook };
  } catch {
    const file = configFile(root);
    if (!file) return {};
    try { return guardSections(file, readFileSync(path.join(root, file))); } catch { return {}; }
  }
}

function guardSections(file: string, bytes: Buffer): { guard?: GuardConfig; hook?: HookConfig } {
  if (bytes.length > MAX_CONFIG_BYTES) return {};
  let raw: unknown;
  try {
    const text = bytes.toString("utf8");
    raw = file === LEGACY_FILE ? JSON.parse(text) : parseDocument(text, { uniqueKeys: true }).toJS({ maxAliasCount: 50 });
  } catch { return {}; }
  if (!raw || typeof raw !== "object") return {};
  const r = raw as { guard?: unknown; hook?: unknown };
  const g = GuardSchema.safeParse(r.guard);
  const h = HookSchema.safeParse(r.hook);
  return { ...(g.success && g.data ? { guard: g.data } : {}), ...(h.success && h.data ? { hook: h.data } : {}) };
}

/** The guard and hook settings as of a commit, read as tolerantly as rawGuardConfig; null when it has no config file. */
export function guardConfigAt(root: string, commit: string): { guard?: GuardConfig; hook?: HookConfig } | null {
  for (const file of [...YAML_FILES, LEGACY_FILE]) {
    const r = spawnSync("git", ["show", `${commit}:./${file}`], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
    if (r.status === 0) return guardSections(file, r.stdout);
  }
  return null;
}

/** A stable JSON form (sorted keys), so equal configs always hash the same. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

export const sha256 = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");
