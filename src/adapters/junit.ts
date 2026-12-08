// A small JUnit XML reader for test reports (Vitest, Playwright, pytest, Jest with jest-junit, Maven, Go...).
// It reads <testsuite>/<testcase> with <failure>, <error> and <skipped>, and nothing else. No DTDs or external
// entities are processed: only the five XML entities and numeric character references are decoded.
import type { TestCounts } from "../types.js";
import type { Failure } from "./types.js";

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_DEPTH = 64;
const MAX_ELEMENTS = 2_000_000;

interface Node { name: string; attrs: Record<string, string>; children: Node[]; text: string }

export class JUnitError extends Error {}

function decode(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_, e: string) => {
    if (e === "lt") return "<";
    if (e === "gt") return ">";
    if (e === "amp") return "&";
    if (e === "quot") return '"';
    if (e === "apos") return "'";
    const code = e.startsWith("#x") ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}

function parseAttrs(s: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of s.matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/g)) attrs[m[1]] = decode(m[3] ?? m[4] ?? "");
  return attrs;
}

export function parseXml(xml: string): Node {
  if (xml.length > MAX_BYTES) throw new JUnitError("report is larger than 64 MB");
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new JUnitError("report has a DOCTYPE or ENTITY declaration; refusing it");
  const root: Node = { name: "#root", attrs: {}, children: [], text: "" };
  const stack: Node[] = [root];
  let i = 0;
  let count = 0;
  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    const top = stack[stack.length - 1];
    if (lt < 0) { top.text += decode(xml.slice(i)); break; }
    if (lt > i) top.text += decode(xml.slice(i, lt));
    if (xml.startsWith("<!--", lt)) { const e = xml.indexOf("-->", lt); i = e < 0 ? xml.length : e + 3; continue; }
    if (xml.startsWith("<![CDATA[", lt)) { const e = xml.indexOf("]]>", lt); top.text += xml.slice(lt + 9, e < 0 ? xml.length : e); i = e < 0 ? xml.length : e + 3; continue; }
    if (xml.startsWith("<?", lt)) { const e = xml.indexOf("?>", lt); i = e < 0 ? xml.length : e + 2; continue; }
    const gt = findTagEnd(xml, lt);
    if (gt < 0) throw new JUnitError("unterminated tag");
    const body = xml.slice(lt + 1, gt);
    i = gt + 1;
    if (body.startsWith("/")) {
      const name = body.slice(1).trim();
      if (top.name !== name) throw new JUnitError(`mismatched </${name}>`);
      stack.pop();
      continue;
    }
    const selfClosing = body.endsWith("/");
    const inner = selfClosing ? body.slice(0, -1) : body;
    const m = /^([A-Za-z_:][\w:.-]*)([\s\S]*)$/.exec(inner.trim());
    if (!m) throw new JUnitError(`bad tag <${body.slice(0, 40)}>`);
    if (++count > MAX_ELEMENTS) throw new JUnitError("report has too many elements");
    const node: Node = { name: m[1], attrs: parseAttrs(m[2]), children: [], text: "" };
    top.children.push(node);
    if (!selfClosing) {
      if (stack.length > MAX_DEPTH) throw new JUnitError("report is nested too deeply");
      stack.push(node);
    }
  }
  if (stack.length !== 1) throw new JUnitError(`unclosed <${stack[stack.length - 1].name}>`);
  return root;
}

/** End of a tag, skipping ">" inside quoted attribute values. */
function findTagEnd(xml: string, from: number): number {
  let quote = "";
  for (let i = from + 1; i < xml.length; i++) {
    const c = xml[i];
    if (quote) { if (c === quote) quote = ""; }
    else if (c === '"' || c === "'") quote = c;
    else if (c === ">") return i;
  }
  return -1;
}

export interface JUnitResult { tests: TestCounts; failures: Failure[] }

const firstLine = (s: string) => s.trim().split(/\r?\n/).find((l) => l.trim())?.trim().slice(0, 300) ?? "";

/** Counts and failures from a JUnit report. File paths are made relative to `root` when they are inside it. */
export function readJUnit(xml: string, root?: string): JUnitResult {
  const doc = parseXml(xml);
  const tests: TestCounts = { total: 0, passed: 0, failed: 0, skipped: 0 };
  const failures: Failure[] = [];
  const walk = (n: Node, suiteFile?: string) => {
    if (n.name === "testcase") {
      tests.total++;
      const bad = n.children.find((c) => c.name === "failure" || c.name === "error");
      if (bad) {
        tests.failed++;
        let file = n.attrs.file || suiteFile || (n.attrs.classname && /[\\/.]/.test(n.attrs.classname) && /\.\w+$/.test(n.attrs.classname) ? n.attrs.classname : undefined);
        if (file && root) file = relative(file, root);
        const message = firstLine(bad.attrs.message || bad.text || bad.attrs.type || bad.name);
        const line = Number(n.attrs.line) || lineFrom(bad.text, file);
        failures.push({ file, line: line || undefined, title: n.attrs.name || "(unnamed test)", message });
      } else if (n.children.some((c) => c.name === "skipped")) tests.skipped++;
      else tests.passed++;
      return;
    }
    const file = n.name === "testsuite" && n.attrs.file ? n.attrs.file : suiteFile;
    for (const c of n.children) walk(c, file);
  };
  walk(doc);
  return { tests, failures };
}

function relative(file: string, root: string): string {
  const f = file.replace(/\\/g, "/");
  const r = root.replace(/\\/g, "/").replace(/\/$/, "");
  return f.toLowerCase().startsWith(r.toLowerCase() + "/") ? f.slice(r.length + 1) : f;
}

/** "file.ts:12:5" in a stack trace → 12. */
function lineFrom(text: string, file?: string): number {
  if (!file) return 0;
  const base = file.split("/").pop()!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`${base}:(\\d+)`).exec(text);
  return m ? Number(m[1]) : 0;
}
