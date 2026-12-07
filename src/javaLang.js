"use strict";

const vscode = require("vscode");

// ══════════════════════════════════════════════════════════════════════
// Java 词法/声明解析辅助 — scope chain / outline / prefix boundary 共用
// ══════════════════════════════════════════════════════════════════════

const JAVA_TYPE_RE = /^(?:(?:public|protected|private|static|final|abstract|sealed|non-sealed|strictfp)\s+)*(class|interface|enum|record|@interface)\s+([A-Za-z_$][\w$]*)/;
const JAVA_COMPACT_CTOR_RE = /^(?:(?:public|protected|private|strictfp)\s+)*([A-Z][\w$]*)\s*\{$/;
const JAVA_CTRL_PREFIX_RE = /^(?:if|else|for|while|do|switch|case|default\s*:|default\s*->|try|catch|finally|synchronized\s*$|return|throw|new|assert|yield|break|continue|package|import)\b/;
const JAVA_MODIFIER_RE = /^(?:public|protected|private|static|final|abstract|synchronized|native|strictfp|default)\b\s*/;

// 扫描单行 Java 源码的括号增量, 跳过字符串/字符字面量/注释中的虚假括号
function scanJavaLineBraces(line, braceState) {
  let inBlock = braceState ? !!braceState.inBlockComment : false;
  let inTb = braceState ? !!braceState.inTextBlock : false;
  let openBraces = 0;
  let closeBraces = 0;
  let code = "";
  const n = line.length;
  for (let i = 0; i < n; i++) {
    const c = line[i];
    if (inBlock) {
      if (c === "*" && line[i + 1] === "/") { inBlock = false; i++; }
      continue;
    }
    if (inTb) {
      if (c === "\\") { i++; continue; }
      if (c === '"' && line.startsWith('"""', i)) { inTb = false; i += 2; }
      continue;
    }
    if (c === "/" && line[i + 1] === "/") break;
    if (c === "/" && line[i + 1] === "*") { inBlock = true; i++; continue; }
    if (c === '"' && line.startsWith('"""', i)) { inTb = true; i += 2; continue; }
    if (c === '"') {
      i++;
      while (i < n && line[i] !== '"') { if (line[i] === "\\") i++; i++; }
      continue;
    }
    if (c === "'") {
      i++;
      while (i < n && line[i] !== "'") { if (line[i] === "\\") i++; i++; }
      continue;
    }
    if (c === "{") openBraces++;
    else if (c === "}") closeBraces++;
    code += c;
  }
  if (braceState) {
    braceState.inBlockComment = inBlock;
    braceState.inTextBlock = inTb;
  }
  return { code, openBraces, closeBraces, braceDelta: openBraces - closeBraces };
}

function isInsideJavaTextBlock(document, position) {
  if (document.languageId !== "java") return false;
  const before = document.getText(new vscode.Range(new vscode.Position(0, 0), position));
  const braceState = { inBlockComment: false, inTextBlock: false };
  for (const rawLine of before.split("\n")) {
    scanJavaLineBraces(rawLine.replace(/\r$/, ""), braceState);
  }
  return braceState.inTextBlock;
}

function stripLeadingJavaAnnotations(s) {
  let cur = s.trimStart();
  while (cur.startsWith("@")) {
    const m = cur.match(/^@[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*/);
    if (!m || m[0] === "@interface") break;
    let i = m[0].length;
    while (i < cur.length && /\s/.test(cur[i])) i++;
    if (cur[i] === "(") {
      let depth = 0;
      let quote = null;
      while (i < cur.length) {
        const ch = cur[i];
        if (quote) {
          if (ch === "\\") { i += 2; continue; }
          if (ch === quote) quote = null;
        } else {
          if (ch === '"' || ch === "'") quote = ch;
          else if (ch === "(") depth++;
          else if (ch === ")") { depth--; i++; if (depth === 0) break; continue; }
        }
        i++;
      }
      if (depth !== 0) break;
    }
    cur = cur.slice(i).trimStart();
  }
  return cur;
}

function findJavaTopLevelParen(s) {
  let angle = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "<") angle++;
    else if (c === ">" && angle > 0) angle--;
    else if (c === "(" && angle === 0) return i;
  }
  return -1;
}

function findMatchingParen(s, openIdx) {
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === "\\") { i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function hasTopLevelComma(s) {
  let angle = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "<") angle++;
    else if (s[i] === ">" && angle > 0) angle--;
    else if (s[i] === "," && angle === 0) return true;
  }
  return false;
}

function splitJavaReturnAndName(sigTail) {
  let angle = 0;
  let lastSpace = -1;
  for (let i = 0; i < sigTail.length; i++) {
    const c = sigTail[i];
    if (c === "<") angle++;
    else if (c === ">" && angle > 0) angle--;
    else if (/\s/.test(c) && angle === 0) lastSpace = i;
  }
  if (lastSpace < 0) return { ret: "", name: sigTail };
  return { ret: sigTail.slice(0, lastSpace).trim(), name: sigTail.slice(lastSpace + 1).trim() };
}

function parseJavaDeclHeader(headerText) {
  const raw = String(headerText || "").trim();
  if (!raw) return null;
  const cleaned = stripLeadingJavaAnnotations(raw);
  if (!cleaned) return null;
  const { braceDelta } = scanJavaLineBraces(cleaned);
  const opensBlock = braceDelta > 0;

  // 1. Type declaration (class / interface / enum / record / @interface)
  const tm = cleaned.match(JAVA_TYPE_RE);
  if (tm) {
    if (!cleaned.includes("{")) return null;
    const scope = raw.replace(/\s*\{[\s\S]*$/, "").trim();
    return { kind: "type", opensBlock, endsSemi: false, scope, outline: `${tm[1]} ${tm[2]}` };
  }

  // 2. Record compact constructor: `public OrderDto {` / `Point {`
  const cm = cleaned.match(JAVA_COMPACT_CTOR_RE);
  if (cm && !JAVA_CTRL_PREFIX_RE.test(cm[1])) {
    const scope = raw.replace(/\s*\{[\s\S]*$/, "").trim();
    return { kind: "ctor", opensBlock: true, endsSemi: false, scope, outline: cm[1] };
  }

  // 3. Method or constructor declaration ending in `{...}` or `;`
  const parenIdx = findJavaTopLevelParen(cleaned);
  if (parenIdx <= 0) return null;
  const beforeParen = cleaned.slice(0, parenIdx).trim();
  if (!beforeParen || JAVA_CTRL_PREFIX_RE.test(beforeParen) || /[=;]/.test(beforeParen) || beforeParen.includes("->")) {
    return null;
  }
  const closeIdx = findMatchingParen(cleaned, parenIdx);
  if (closeIdx < 0) return null;
  const afterParen = cleaned.slice(closeIdx + 1).trim();
  const endsSemi = afterParen === ";";
  if (!endsSemi && !/^(?:throws\s+[\w$.<>,\s[\]?&]+)?\{/.test(afterParen)) {
    return null;
  }

  // Strip modifiers and optional generic <...> params from beforeParen
  let rest = beforeParen;
  while (true) {
    const mm = rest.match(JAVA_MODIFIER_RE);
    if (mm) { rest = rest.slice(mm[0].length).trimStart(); continue; }
    if (rest.startsWith("<")) {
      let angle = 0;
      let i = 0;
      for (; i < rest.length; i++) {
        if (rest[i] === "<") angle++;
        else if (rest[i] === ">") { angle--; if (angle === 0) { i++; break; } }
      }
      if (angle !== 0) return null;
      rest = rest.slice(i).trimStart();
      continue;
    }
    break;
  }
  if (!rest || JAVA_CTRL_PREFIX_RE.test(rest)) return null;

  const { ret, name } = splitJavaReturnAndName(rest);
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) return null;
  if (!ret) {
    // Constructor: must open a block (never ';') and start with uppercase class name
    if (endsSemi || !/^[A-Z][\w$]*$/.test(name)) return null;
  } else {
    if (/\b(?:return|throw|new|else|case|yield)\b/.test(ret)) return null;
  }

  const paramsRaw = cleaned.slice(parenIdx + 1, closeIdx).replace(/\s+/g, " ").trim();
  const paramsCompact = paramsRaw.length > 24 ? "..." : paramsRaw;
  const outline = ret ? `${ret} ${name}(${paramsCompact})` : `${name}(${paramsCompact})`;
  const scope = raw.replace(/\s*\{[\s\S]*$/, "").trim();
  return { kind: ret ? "method" : "ctor", opensBlock, endsSemi, scope, outline };
}

function parseJavaFieldDecl(line) {
  let clean = stripLeadingJavaAnnotations(String(line || "").trim());
  if (!clean.endsWith(";")) return null;
  if (JAVA_CTRL_PREFIX_RE.test(clean) || clean.includes("->")) return null;
  clean = clean.slice(0, -1).trim();
  const eqIdx = clean.indexOf("=");
  const lhs = (eqIdx >= 0 ? clean.slice(0, eqIdx) : clean).trim();
  if (!lhs || lhs.includes("(") || hasTopLevelComma(lhs)) return null;
  let rest = lhs;
  while (true) {
    const mm = rest.match(/^(?:public|protected|private|static|final|volatile|transient)\b\s*/);
    if (!mm) break;
    rest = rest.slice(mm[0].length).trimStart();
  }
  const { ret: typePart, name } = splitJavaReturnAndName(rest);
  if (!typePart || !/^[A-Za-z_$][\w$]*$/.test(name)) return null;
  if (/\b(?:return|throw|new|else|case|yield)\b/.test(typePart)) return null;
  return `${typePart} ${name}`;
}

module.exports = {
  JAVA_TYPE_RE,
  JAVA_COMPACT_CTOR_RE,
  JAVA_CTRL_PREFIX_RE,
  JAVA_MODIFIER_RE,
  scanJavaLineBraces,
  isInsideJavaTextBlock,
  stripLeadingJavaAnnotations,
  findJavaTopLevelParen,
  findMatchingParen,
  hasTopLevelComma,
  splitJavaReturnAndName,
  parseJavaDeclHeader,
  parseJavaFieldDecl,
};
