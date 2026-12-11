// quietloop 0.11.1: built from src/ by scripts/build.mjs. Do not edit; edit src/ and run npm run build.
import { createRequire as __qlCreateRequire } from "node:module";
const require = __qlCreateRequire(import.meta.url);

// src/exec.ts
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
var ExecError = class extends Error {
};
var isWin = process.platform === "win32";
function npmCli(which = "npm", env = process.env) {
  const file = `${which}-cli.js`;
  const fromEnv = env.npm_execpath && path.basename(env.npm_execpath) === "npm-cli.js" ? path.join(path.dirname(env.npm_execpath), file) : null;
  const nodeDir = path.dirname(process.execPath);
  const candidates = [fromEnv, path.join(nodeDir, "node_modules", "npm", "bin", file), path.join(nodeDir, "..", "lib", "node_modules", "npm", "bin", file)];
  return candidates.find((c) => Boolean(c && existsSync(c))) ?? null;
}
function resolveProgram(argv, root, cwd, env = process.env) {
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
      try {
        if (!statSync(candidate).isFile()) continue;
      } catch {
        continue;
      }
      if (isWin && /\.(cmd|bat)$/i.test(candidate)) throw batchRefused(prog);
      return [candidate, ...rest];
    }
  }
  throw new ExecError(`${prog} not found on PATH`);
}
var batchRefused = (prog) => new ExecError(
  `${prog} is a Windows batch file; it can't be run without cmd.exe, which would interpret its arguments. Use an adapter (npm-script, vitest, ...) or a shell: command.`
);
var SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIAL|AUTH)/i;
var SECRET_PATTERNS = [
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{40,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  // user:password@ in any URL (https://, mongodb+srv://, postgres://...)
  /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^:\s/@]+:[^@\s/]+@/gi
];
function secretValues(env = process.env) {
  return Object.entries(env).filter(([k, v]) => SECRET_NAME.test(k) && typeof v === "string" && v.length >= 8 && !/^(true|false|null|undefined)$/i.test(v)).map(([, v]) => v).sort((a, b) => b.length - a.length);
}
function redact(text, values = secretValues()) {
  let out = text;
  for (const v of values) if (out.includes(v)) out = out.split(v).join("[REDACTED]");
  for (const re of SECRET_PATTERNS) out = out.replace(re, (m) => /^[a-z][a-z0-9+.-]*:\/\//i.test(m) ? `${m.split("://")[0]}://[REDACTED]@` : "[REDACTED]");
  return out;
}
function killTree(child) {
  if (child.pid === void 0 || child.exitCode !== null) return;
  if (isWin) {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
    }
  }
  const pid = child.pid;
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
    }
  }, 3e3).unref();
}
function runProcess(spec) {
  const startedAt = Date.now();
  const chunks = [];
  const out = createWriteStream(spec.logPath);
  const env = { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1", ...spec.env };
  const secrets = secretValues(env);
  let pending = "";
  return new Promise((resolve) => {
    let timedOut = false;
    let cancelled = false;
    let spawnError;
    let child;
    const opts = { cwd: spec.cwd, env, windowsHide: true, detached: !isWin, stdio: ["ignore", "pipe", "pipe"] };
    try {
      if (spec.shell !== void 0) child = spawn(spec.shell, { ...opts, shell: true });
      else if (spec.argv?.length) child = spawn(spec.argv[0], spec.argv.slice(1), { ...opts, shell: false });
      else throw new ExecError("nothing to run");
    } catch (e) {
      out.end();
      const log = `quietloop: could not start the job: ${e.message}
`;
      writeFileSync(spec.logPath, log);
      resolve({ ok: false, code: null, timedOut, cancelled, secs: 0, startedAt, log, output: digest(Buffer.from(log)), logPath: spec.logPath, spawnError: e.message });
      return;
    }
    const onData = (d) => {
      chunks.push(d);
      pending += d.toString("utf8");
      const cut = pending.lastIndexOf("\n");
      if (cut >= 0) {
        out.write(redact(pending.slice(0, cut + 1), secrets));
        pending = pending.slice(cut + 1);
      }
      if (pending.length > 65536) {
        out.write(redact(pending, secrets));
        pending = "";
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, spec.timeoutMs);
    timer.unref();
    const onAbort = () => {
      cancelled = true;
      killTree(child);
    };
    if (spec.signal?.aborted) onAbort();
    else spec.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (e) => {
      spawnError = e.message;
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      spec.signal?.removeEventListener("abort", onAbort);
      out.end(() => {
        const buf = Buffer.concat(chunks);
        let log = buf.toString("utf8");
        if (spawnError && !log) log = `quietloop: could not start the job: ${spawnError}
`;
        if (timedOut) log += `
quietloop: stopped after the job's timeout (${Math.round(spec.timeoutMs / 1e3)}s)
`;
        if (cancelled) log += "\nquietloop: cancelled\n";
        const clean = redact(log, secrets);
        try {
          writeFileSync(spec.logPath, clean);
        } catch {
        }
        resolve({
          ok: code === 0 && !timedOut && !cancelled && !spawnError,
          code,
          timedOut,
          cancelled,
          secs: Math.round((Date.now() - startedAt) / 1e3),
          startedAt,
          log: clean,
          // The digest is of the raw output, before redaction: it identifies what the process printed.
          output: digest(buf),
          logPath: spec.logPath,
          spawnError
        });
      });
    });
  });
}
var digest = (buf) => ({ sha256: createHash("sha256").update(buf).digest("hex"), bytes: buf.length });

export {
  ExecError,
  npmCli,
  resolveProgram,
  secretValues,
  redact,
  killTree,
  runProcess
};
