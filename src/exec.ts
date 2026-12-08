// Runs one process for a job: a shell command line from the config, or an argv with no shell at all.
// Applies the job's timeout, stops on cancel (Ctrl-C), kills the whole process tree (test runners start
// workers), redacts secrets from the log and the lines shown, and records an output digest for receipts.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { OutputDigest } from "./types.js";

export interface ProcessSpec {
  /** A command line for the shell (config-written only), or */
  shell?: string;
  /** a program and its arguments, run without a shell. argv[0] must already be resolved (resolveProgram). */
  argv?: string[];
  cwd: string;
  env?: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
  logPath: string;
}

export interface ProcessResult {
  ok: boolean;
  code: number | null;
  timedOut: boolean;
  cancelled: boolean;
  secs: number;
  startedAt: number;
  log: string;
  output: OutputDigest;
  logPath: string;
  spawnError?: string;
}

export class ExecError extends Error {}

const isWin = process.platform === "win32";

/** npm's and npx's own JavaScript entry points next to this Node, so they run without a shell on every OS. */
export function npmCli(which: "npm" | "npx" = "npm", env: NodeJS.ProcessEnv = process.env): string | null {
  const file = `${which}-cli.js`;
  const fromEnv = env.npm_execpath && path.basename(env.npm_execpath) === "npm-cli.js" ? path.join(path.dirname(env.npm_execpath), file) : null;
  const nodeDir = path.dirname(process.execPath);
  const candidates = [fromEnv, path.join(nodeDir, "node_modules", "npm", "bin", file), path.join(nodeDir, "..", "lib", "node_modules", "npm", "bin", file)];
  return candidates.find((c): c is string => Boolean(c && existsSync(c))) ?? null;
}

/**
 * Turns argv[0] into a program that can be started without a shell, or throws ExecError.
 * - node → this Node; npm/npx → their JavaScript files run by this Node (works on Windows without cmd.exe).
 * - A path (has a slash) must exist; a relative one must stay inside the repo.
 * - A bare name is looked up on PATH (with PATHEXT on Windows). Windows .cmd/.bat files are refused: Node can only
 *   start them through cmd.exe, which would interpret the arguments.
 */
export function resolveProgram(argv: string[], root: string, cwd: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const [prog, ...rest] = argv;
  if (!prog || prog.includes("\0")) throw new ExecError("empty program name");
  if (prog === "node") return [process.execPath, ...rest];
  if (prog === "npm" || prog === "npx") {
    const cli = npmCli(prog, env);
    if (!cli) throw new ExecError(`can't find ${prog}'s JavaScript entry point next to ${process.execPath}`);
    return [process.execPath, cli, ...rest];
  }
  if (/[\\/]/.test(prog)) {
    const abs = path.resolve(cwd, prog);
    if (!path.isAbsolute(prog) && path.relative(root, abs).startsWith("..")) throw new ExecError(`${prog} is outside the repo`);
    if (!existsSync(abs) || !statSync(abs).isFile()) throw new ExecError(`${prog} not found`);
    if (isWin && /\.(cmd|bat)$/i.test(abs)) throw batchRefused(prog);
    return [abs, ...rest];
  }
  const dirs = (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  const exts = isWin ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  for (const dir of dirs) {
    for (const ext of isWin && path.extname(prog) ? ["", ...exts] : exts) {
      const candidate = path.join(dir, prog + ext);
      if (!existsSync(candidate)) continue;
      try { if (!statSync(candidate).isFile()) continue; } catch { continue; }
      if (isWin && /\.(cmd|bat)$/i.test(candidate)) throw batchRefused(prog);
      return [candidate, ...rest];
    }
  }
  throw new ExecError(`${prog} not found on PATH`);
}

const batchRefused = (prog: string) => new ExecError(
  `${prog} is a Windows batch file; it can't be run without cmd.exe, which would interpret its arguments. Use an adapter (npm-script, vitest, ...) or a shell: command.`,
);

// Secret-looking values are cut from everything quietloop writes or shows.
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIAL|AUTH)/i;
const SECRET_PATTERNS = [
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, /\bgithub_pat_[A-Za-z0-9_]{40,}\b/g, /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g, /\bAKIA[0-9A-Z]{16}\b/g, /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g, /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  // user:password@ in any URL (https://, mongodb+srv://, postgres://...)
  /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^:\s/@]+:[^@\s/]+@/gi,
];

export function secretValues(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.entries(env)
    .filter(([k, v]) => SECRET_NAME.test(k) && typeof v === "string" && v.length >= 8 && !/^(true|false|null|undefined)$/i.test(v))
    .map(([, v]) => v as string)
    .sort((a, b) => b.length - a.length);
}

export function redact(text: string, values: string[] = secretValues()): string {
  let out = text;
  for (const v of values) if (out.includes(v)) out = out.split(v).join("[REDACTED]");
  for (const re of SECRET_PATTERNS) out = out.replace(re, (m) => (/^[a-z][a-z0-9+.-]*:\/\//i.test(m) ? `${m.split("://")[0]}://[REDACTED]@` : "[REDACTED]"));
  return out;
}

/** Stops a process and everything it started. */
export function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (isWin) {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch { /* gone */ } }
  const pid = child.pid;
  setTimeout(() => { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } }, 3000).unref();
}

export function runProcess(spec: ProcessSpec): Promise<ProcessResult> {
  const startedAt = Date.now();
  const chunks: Buffer[] = [];
  const out = createWriteStream(spec.logPath);
  const env = { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1", ...spec.env };
  // Secrets the job is given (its own env included) never reach the log, not even while it is being written.
  const secrets = secretValues(env);
  let pending = "";
  return new Promise((resolve) => {
    let timedOut = false;
    let cancelled = false;
    let spawnError: string | undefined;
    let child: ChildProcess;
    // A process group on POSIX (detached), so the whole tree can be stopped; Windows uses taskkill /T.
    const opts = { cwd: spec.cwd, env, windowsHide: true, detached: !isWin, stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"] };
    try {
      if (spec.shell !== undefined) child = spawn(spec.shell, { ...opts, shell: true });
      else if (spec.argv?.length) child = spawn(spec.argv[0], spec.argv.slice(1), { ...opts, shell: false });
      else throw new ExecError("nothing to run");
    } catch (e) {
      out.end();
      const log = `quietloop: could not start the job: ${(e as Error).message}\n`;
      writeFileSync(spec.logPath, log);
      resolve({ ok: false, code: null, timedOut, cancelled, secs: 0, startedAt, log, output: digest(Buffer.from(log)), logPath: spec.logPath, spawnError: (e as Error).message });
      return;
    }
    const onData = (d: Buffer) => {
      chunks.push(d);
      pending += d.toString("utf8");
      const cut = pending.lastIndexOf("\n");
      if (cut >= 0) { out.write(redact(pending.slice(0, cut + 1), secrets)); pending = pending.slice(cut + 1); }
      if (pending.length > 65536) { out.write(redact(pending, secrets)); pending = ""; }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, spec.timeoutMs);
    timer.unref();
    const onAbort = () => { cancelled = true; killTree(child); };
    if (spec.signal?.aborted) onAbort();
    else spec.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (e) => { spawnError = e.message; });
    child.on("close", (code) => {
      clearTimeout(timer);
      spec.signal?.removeEventListener("abort", onAbort);
      out.end(() => {
        const buf = Buffer.concat(chunks);
        let log = buf.toString("utf8");
        if (spawnError && !log) log = `quietloop: could not start the job: ${spawnError}\n`;
        if (timedOut) log += `\nquietloop: stopped after the job's timeout (${Math.round(spec.timeoutMs / 1000)}s)\n`;
        if (cancelled) log += "\nquietloop: cancelled\n";
        const clean = redact(log, secrets);
        // The full log stays on this machine, with secret-looking values cut out.
        try { writeFileSync(spec.logPath, clean); } catch { /* the log is a convenience */ }
        resolve({
          ok: code === 0 && !timedOut && !cancelled && !spawnError, code, timedOut, cancelled,
          secs: Math.round((Date.now() - startedAt) / 1000), startedAt, log: clean,
          // The digest is of the raw output, before redaction: it identifies what the process printed.
          output: digest(buf), logPath: spec.logPath, spawnError,
        });
      });
    });
  });
}

const digest = (buf: Buffer): OutputDigest => ({ sha256: createHash("sha256").update(buf).digest("hex"), bytes: buf.length });
