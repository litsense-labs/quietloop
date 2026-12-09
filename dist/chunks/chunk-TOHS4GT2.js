// quietloop 0.11.0: built from src/ by scripts/build.mjs. Do not edit; edit src/ and run npm run build.
import { createRequire as __qlCreateRequire } from "node:module";
const require = __qlCreateRequire(import.meta.url);

// src/adapters/junit.ts
var MAX_BYTES = 64 * 1024 * 1024;
var MAX_DEPTH = 64;
var MAX_ELEMENTS = 2e6;
var JUnitError = class extends Error {
};
function decode(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_, e) => {
    if (e === "lt") return "<";
    if (e === "gt") return ">";
    if (e === "amp") return "&";
    if (e === "quot") return '"';
    if (e === "apos") return "'";
    const code = e.startsWith("#x") ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code > 0 && code <= 1114111 ? String.fromCodePoint(code) : "";
  });
}
function parseAttrs(s) {
  const attrs = {};
  for (const m of s.matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/g)) attrs[m[1]] = decode(m[3] ?? m[4] ?? "");
  return attrs;
}
function parseXml(xml) {
  if (xml.length > MAX_BYTES) throw new JUnitError("report is larger than 64 MB");
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new JUnitError("report has a DOCTYPE or ENTITY declaration; refusing it");
  const root = { name: "#root", attrs: {}, children: [], text: "" };
  const stack = [root];
  let i = 0;
  let count = 0;
  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    const top = stack[stack.length - 1];
    if (lt < 0) {
      top.text += decode(xml.slice(i));
      break;
    }
    if (lt > i) top.text += decode(xml.slice(i, lt));
    if (xml.startsWith("<!--", lt)) {
      const e = xml.indexOf("-->", lt);
      i = e < 0 ? xml.length : e + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const e = xml.indexOf("]]>", lt);
      top.text += xml.slice(lt + 9, e < 0 ? xml.length : e);
      i = e < 0 ? xml.length : e + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const e = xml.indexOf("?>", lt);
      i = e < 0 ? xml.length : e + 2;
      continue;
    }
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
    const node = { name: m[1], attrs: parseAttrs(m[2]), children: [], text: "" };
    top.children.push(node);
    if (!selfClosing) {
      if (stack.length > MAX_DEPTH) throw new JUnitError("report is nested too deeply");
      stack.push(node);
    }
  }
  if (stack.length !== 1) throw new JUnitError(`unclosed <${stack[stack.length - 1].name}>`);
  return root;
}
function findTagEnd(xml, from) {
  let quote = "";
  for (let i = from + 1; i < xml.length; i++) {
    const c = xml[i];
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ">") return i;
  }
  return -1;
}
var firstLine = (s) => s.trim().split(/\r?\n/).find((l) => l.trim())?.trim().slice(0, 300) ?? "";
function readJUnit(xml, root) {
  const doc = parseXml(xml);
  const tests = { total: 0, passed: 0, failed: 0, skipped: 0 };
  const failures = [];
  const walk = (n, suiteFile) => {
    if (n.name === "testcase") {
      tests.total++;
      const bad = n.children.find((c) => c.name === "failure" || c.name === "error");
      if (bad) {
        tests.failed++;
        let file2 = n.attrs.file || suiteFile || (n.attrs.classname && /[\\/.]/.test(n.attrs.classname) && /\.\w+$/.test(n.attrs.classname) ? n.attrs.classname : void 0);
        if (file2 && root) file2 = relative(file2, root);
        const message = firstLine(bad.attrs.message || bad.text || bad.attrs.type || bad.name);
        const line = Number(n.attrs.line) || lineFrom(bad.text, file2);
        failures.push({ file: file2, line: line || void 0, title: n.attrs.name || "(unnamed test)", message });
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
function relative(file, root) {
  const f = file.replace(/\\/g, "/");
  const r = root.replace(/\\/g, "/").replace(/\/$/, "");
  return f.toLowerCase().startsWith(r.toLowerCase() + "/") ? f.slice(r.length + 1) : f;
}
function lineFrom(text, file) {
  if (!file) return 0;
  const base = file.split("/").pop().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`${base}:(\\d+)`).exec(text);
  return m ? Number(m[1]) : 0;
}

export {
  JUnitError,
  parseXml,
  readJUnit
};
