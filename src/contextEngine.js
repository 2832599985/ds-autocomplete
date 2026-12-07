"use strict";

const path = require("path");
const vscode = require("vscode");
const {
  C_FAMILY_LANGS,
  BRACE_LANGS,
  RE_FUNC_START,
  RE_SINGLE_QUOTE,
  RE_DOUBLE_QUOTE,
  RE_BACKTICK,
  RE_ANNOTATION_LINE,
  RECENT_EDITS_MAX,
  RECENT_EDITS_TTL_MS,
  RECENT_EDITS_BUDGET,
  normalizeLanguageId,
  commentPrefix,
  isCommentLine,
  findBlockCommentStart,
  indentWidth,
  safeLineAt,
  isEditableCodeDocument,
  resolveEffectiveMultiLine,
} = require("./constants");
const { state } = require("./state");
const { config } = require("./config");
const {
  JAVA_TYPE_RE,
  scanJavaLineBraces,
  isInsideJavaTextBlock,
  parseJavaDeclHeader,
  parseJavaFieldDecl,
  findJavaTopLevelParen,
  findMatchingParen,
} = require("./javaLang");
const { canStartJsRegex, scanJsRegexLiteral, scanCodeBrackets } = require("./lexer");

// ══════════════════════════════════════════════════════════════════════
// 上下文引擎 — 过滤、imports 缓存、作用域链、符号大纲、邻接文件、最近编辑、FIM 构造
// ══════════════════════════════════════════════════════════════════════

const JS_TS_LANGS = new Set(["javascript", "typescript", "javascriptreact", "typescriptreact"]);
const C_LIKE_LANGS = new Set(["c", "cpp", "csharp"]);
const MULTI_OUTLINE_LANGS = new Set([
  "javascript",
  "typescript",
  "javascriptreact",
  "typescriptreact",
  "go",
  "rust",
  "c",
  "cpp",
  "csharp",
  "kotlin",
]);

const RE_CONTROL_FLOW_HEAD = /^(?:if|else(?:\s+if)?|for(?:\s+await)?|foreach|while|do|switch|match|select|try|catch|finally|with|using\s*\(|lock\s*\(|fixed\s*\(|checked|unchecked|synchronized\s*\(|defer|loop|return|throw|yield|case|default|new|await|delete|sizeof|typeof|nameof|decltype)\b/;
const RE_RUST_ATTR_LINE = /^\s*#!?\s*\[[^\]]*\]\s*$/;
const RE_CSHARP_ATTR_LINE = /^\s*\[[^\]\n]+\]\s*$/;
const RE_PY_OUTLINE_HEAD = /^\s*((?:async\s+)?def|class)\s+([A-Za-z_]\w*)/;

const NEIGHBOR_CACHE_MAX = 24;
const NEIGHBOR_OUTLINE_MAX_DOCS = 3;
const NEIGHBOR_OUTLINE_BUDGET = 500;
const NEIGHBOR_SCAN_CAP = 12;

function getDocFilename(document) {
  if (document && document.uri && document.uri.fsPath) {
    return path.basename(document.uri.fsPath);
  }
  const uriStr =
    document && document.uri && typeof document.uri.toString === "function"
      ? document.uri.toString()
      : "";
  const tail = uriStr.split("/").pop() || "untitled";
  return tail.split("?")[0];
}

function compactParams(raw, maxLen = 28) {
  const clean = String(raw || "").replace(/\s+/g, " ").trim();
  return clean.length > maxLen ? "..." : clean;
}

function shouldSkip(document, position) {
  // 场景1: 空文件光标在开头
  const before = document.getText(new vscode.Range(new vscode.Position(0, 0), position)).trim();
  if (!before) return true;

  // 场景2: 光标在字符串内（默认关闭）
  // 开着会杀掉 print("hello 这类最需要的补全
  if (config().get("skipInString")) {
    const linePrefix = safeLineAt(document, position.line).text.slice(0, position.character);
    const singles = (linePrefix.match(RE_SINGLE_QUOTE) || []).length;
    const doubles = (linePrefix.match(RE_DOUBLE_QUOTE) || []).length;
    const backticks = (linePrefix.match(RE_BACKTICK) || []).length;
    if (singles % 2 === 1 || doubles % 2 === 1 || backticks % 2 === 1) return true;
  }

  return false;
}

// ── Imports 提取 ────────────────────────────────────────────────────────

/** 剥除当前行前导或跨行的 /* ... *\/ 块注释，更新块注释状态。 */
function consumeLeadingBlockComments(line, blockState) {
  let cur = line;
  while (cur.length > 0) {
    if (blockState.inBlockComment) {
      const endIdx = cur.indexOf("*/");
      if (endIdx < 0) { cur = ""; break; }
      blockState.inBlockComment = false;
      cur = cur.slice(endIdx + 2).trim();
      continue;
    }
    if (cur.startsWith("/*")) {
      const endIdx = cur.indexOf("*/", 2);
      if (endIdx < 0) { blockState.inBlockComment = true; cur = ""; break; }
      cur = cur.slice(endIdx + 2).trim();
      continue;
    }
    break;
  }
  return cur;
}

/** 剥除字符串字面量外的行尾 // 注释与行内 /* ... *\/ 注释。 */
function stripInlineCommentsOutsideStrings(line) {
  let quote = "";
  let out = String(line || "");
  for (let i = 0; i < out.length; i++) {
    const c = out[i];
    if (quote) {
      if (c === "\\") { i++; continue; }
      if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") { quote = c; continue; }
    if (c === "/" && out[i + 1] === "/") return out.slice(0, i).trimEnd();
    if (c === "/" && out[i + 1] === "*") {
      const close = out.indexOf("*/", i + 2);
      if (close < 0) return out.slice(0, i).trimEnd();
      out = out.slice(0, i) + " " + out.slice(close + 2);
      i--;
    }
  }
  return out;
}

function extractJavaImports(lines) {
  const imports = [];
  const maxLines = Math.min(lines.length, 300);
  const blockState = { inBlockComment: false };

  for (let i = 0; i < maxLines; i++) {
    const line = consumeLeadingBlockComments(lines[i].replace(/\r$/, "").trim(), blockState);
    if (!line || line.startsWith("//")) continue;
    if (/^package\s+[\w.]+\s*;/.test(line)) continue;
    const im = line.match(/^import\s+(?:static\s+)?[\w.*]+\s*;/);
    if (im) {
      imports.push(im[0]);
      continue;
    }
    break;
  }
  return imports.length > 0 ? imports.join("\n") + "\n\n" : "";
}

function extractKotlinImports(lines) {
  const imports = [];
  const maxLines = Math.min(lines.length, 300);
  const blockState = { inBlockComment: false };

  for (let i = 0; i < maxLines; i++) {
    const line = consumeLeadingBlockComments(lines[i].replace(/\r$/, "").trim(), blockState);
    if (!line || line.startsWith("//") || /^@file:\s*/.test(line)) continue;
    if (/^package\s+[\w.`]+\s*;?/.test(line)) continue;
    const im = line.match(/^import\s+[\w.`*]+(?:\s+as\s+[A-Za-z_`][\w`]*|\s*\.\*)?\s*;?/);
    if (im) {
      imports.push(im[0]);
      continue;
    }
    break;
  }
  return imports.length > 0 ? imports.join("\n") + "\n\n" : "";
}

function extractJsTsImports(lines) {
  const imports = [];
  const maxLines = Math.min(lines.length, 150);
  const blockState = { inBlockComment: false };
  let totalChars = 0;

  for (let i = 0; i < maxLines && imports.length < 40 && totalChars < 2000; i++) {
    const raw = lines[i].replace(/\r$/, "");
    let line = raw.trim();
    if (i === 0 && line.startsWith("#!")) continue;
    line = consumeLeadingBlockComments(line, blockState);
    if (!line || line.startsWith("//")) continue;
    if (/^['"]use\s+[a-z]+['"]\s*;?$/.test(line)) continue;

    const code = stripInlineCommentsOutsideStrings(line).trim();
    if (!code) continue;

    if (/^import(?:\s+type\b|\s*[\{*'"A-Za-z_$])/.test(code) && !/^import\s*\(/.test(code) && !/^import\.meta/.test(code)) {
      if (/\bfrom\s+['"][^'"]+['"]/.test(code) || /^import\s+['"][^'"]+['"]/.test(code) || /^import\s+[A-Za-z_$][\w$]*\s*=\s*require\s*\(/.test(code)) {
        imports.push(line);
        totalChars += line.length + 1;
        continue;
      }
      // 多行 import { ... } from "...";
      const block = [raw];
      let closed = false;
      for (let j = i + 1; j < Math.min(lines.length, i + 30); j++) {
        const nextRaw = lines[j].replace(/\r$/, "");
        const nextCode = stripInlineCommentsOutsideStrings(nextRaw.trim()).trim();
        if (/^(?:export|function|class|interface|type|const|let|var)\b/.test(nextCode)) break;
        block.push(nextRaw);
        if (/\bfrom\s+['"][^'"]+['"]/.test(nextCode)) {
          closed = true;
          i = j;
          break;
        }
      }
      if (!closed) break;
      const joined = block.join("\n");
      imports.push(joined);
      totalChars += joined.length + 1;
      continue;
    }

    if (/^(?:const|let|var)\s+[\w${},\s:*]+\s*=\s*require\s*\([^)]*\)/.test(code)) {
      imports.push(line);
      totalChars += line.length + 1;
      continue;
    }

    if (/^(?:const|let|var)\s+\{/.test(code) && !code.includes("}")) {
      const block = [raw];
      let isReq = false;
      for (let j = i + 1; j < Math.min(lines.length, i + 20); j++) {
        const nextRaw = lines[j].replace(/\r$/, "");
        const nextCode = stripInlineCommentsOutsideStrings(nextRaw.trim()).trim();
        block.push(nextRaw);
        if (nextCode.includes("}")) {
          if (/\}\s*=\s*require\s*\([^)]*\)/.test(nextCode)) {
            isReq = true;
            i = j;
          }
          break;
        }
      }
      if (!isReq) break;
      const joined = block.join("\n");
      imports.push(joined);
      totalChars += joined.length + 1;
      continue;
    }

    break;
  }
  return imports.length > 0 ? imports.join("\n") + "\n\n" : "";
}

function extractGoImports(lines) {
  const imports = [];
  const maxLines = Math.min(lines.length, 150);
  const blockState = { inBlockComment: false };
  let totalChars = 0;

  for (let i = 0; i < maxLines && imports.length < 40 && totalChars < 2000; i++) {
    const raw = lines[i].replace(/\r$/, "");
    const line = consumeLeadingBlockComments(raw.trim(), blockState);
    if (!line || line.startsWith("//")) continue;
    const code = stripInlineCommentsOutsideStrings(line).trim();
    if (!code) continue;

    if (/^package\s+[A-Za-z_]\w*\b/.test(code)) continue;

    if (/^import\s+(?:(?:[A-Za-z_]\w*|\.|_)\s+)?"[^"]+"/.test(code) || /^import\s*\([^)]*\)\s*;?$/.test(code)) {
      imports.push(line);
      totalChars += line.length + 1;
      continue;
    }

    if (/^import\s*\(\s*$/.test(code)) {
      const block = [raw];
      let closed = false;
      for (let j = i + 1; j < Math.min(lines.length, i + 60); j++) {
        const nextRaw = lines[j].replace(/\r$/, "");
        const nextCode = stripInlineCommentsOutsideStrings(nextRaw.trim()).trim();
        if (/^(?:func|type|var|const|package)\b/.test(nextCode)) break;
        block.push(nextRaw);
        if (nextCode === ")" || nextCode.endsWith(")")) {
          closed = true;
          i = j;
          break;
        }
      }
      if (!closed) break;
      const joined = block.join("\n");
      imports.push(joined);
      totalChars += joined.length + 1;
      continue;
    }

    break;
  }
  return imports.length > 0 ? imports.join("\n") + "\n\n" : "";
}

function extractRustImports(lines) {
  const imports = [];
  const maxLines = Math.min(lines.length, 150);
  const blockState = { inBlockComment: false };
  let totalChars = 0;

  for (let i = 0; i < maxLines && imports.length < 40 && totalChars < 2000; i++) {
    const raw = lines[i].replace(/\r$/, "");
    const line = consumeLeadingBlockComments(raw.trim(), blockState);
    if (!line || line.startsWith("//")) continue;
    if (RE_RUST_ATTR_LINE.test(line)) continue;
    const code = stripInlineCommentsOutsideStrings(line).trim();
    if (!code) continue;

    if (/^(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+[A-Za-z_]\w*\s*;$/.test(code)) continue;

    if (/^(?:(?:pub(?:\s*\([^)]*\))?\s+)?use\s+|extern\s+crate\s+)/.test(code)) {
      if (code.endsWith(";")) {
        imports.push(line);
        totalChars += line.length + 1;
        continue;
      }
      const block = [raw];
      let closed = false;
      for (let j = i + 1; j < Math.min(lines.length, i + 25); j++) {
        const nextRaw = lines[j].replace(/\r$/, "");
        const nextCode = stripInlineCommentsOutsideStrings(nextRaw.trim()).trim();
        if (/^(?:pub\s+)?(?:fn|struct|enum|trait|impl|type|const|static|macro_rules!)\b/.test(nextCode)) break;
        block.push(nextRaw);
        if (nextCode.endsWith(";")) {
          closed = true;
          i = j;
          break;
        }
      }
      if (!closed) break;
      const joined = block.join("\n");
      imports.push(joined);
      totalChars += joined.length + 1;
      continue;
    }

    break;
  }
  return imports.length > 0 ? imports.join("\n") + "\n\n" : "";
}

function extractCLikeImports(lines, languageId) {
  const imports = [];
  const maxLines = Math.min(lines.length, 150);
  const blockState = { inBlockComment: false };
  const isCsharp = languageId === "csharp";
  let totalChars = 0;

  for (let i = 0; i < maxLines && imports.length < 40 && totalChars < 2000; i++) {
    const line = consumeLeadingBlockComments(lines[i].replace(/\r$/, "").trim(), blockState);
    if (!line || line.startsWith("//")) continue;
    const code = stripInlineCommentsOutsideStrings(line).trim();
    if (!code) continue;

    if (isCsharp) {
      if (/^#\s*(?:region|endregion|nullable|pragma|if|elif|else|endif|define|undef)\b/.test(code)) continue;
      if (/^(?:global\s+)?using\s+(?:static\s+)?(?:[A-Za-z_]\w*\s*=\s*)?[A-Za-z_][\w.]*\s*;/.test(code)) {
        imports.push(line);
        totalChars += line.length + 1;
        continue;
      }
      if (imports.length === 0 && /^namespace\s+[A-Za-z_][\w.]*\s*(?:\{|;|$)/.test(code)) continue;
      break;
    }

    if (/^#\s*include\s*(?:<[^>]+>|"[^"]+")/.test(code)) {
      imports.push(line);
      totalChars += line.length + 1;
      continue;
    }
    if (languageId === "cpp" && /^using\s+(?:namespace\s+)?[A-Za-z_][\w:]*\s*;/.test(code)) {
      imports.push(line);
      totalChars += line.length + 1;
      continue;
    }
    if (/^#\s*(?:pragma|ifndef|ifdef|if|elif|else|endif)\b/.test(code)) continue;
    if (imports.length === 0 && /^#\s*define\b/.test(code)) continue;
    break;
  }
  return imports.length > 0 ? imports.join("\n") + "\n\n" : "";
}

function extractPythonImports(lines, languageId) {
  const imports = [];
  const maxLines = Math.min(lines.length, 60);

  for (let i = 0; i < maxLines; i++) {
    const raw = lines[i].replace(/\r$/, "");
    const line = raw.trim();
    if (line.startsWith("import ") || line.startsWith("from ")) {
      if (languageId === "python" && line.endsWith("(")) {
        const block = [raw];
        let closed = false;
        for (let j = i + 1; j < Math.min(lines.length, i + 25); j++) {
          const nextRaw = lines[j].replace(/\r$/, "");
          block.push(nextRaw);
          if (nextRaw.includes(")")) {
            closed = true;
            i = j;
            break;
          }
        }
        imports.push(closed ? block.join("\n") : line);
        continue;
      }
      imports.push(line);
    } else if (imports.length > 0 && line.length === 0) {
      continue;
    } else if (imports.length > 0 && !line.startsWith("#")) {
      break;
    }
  }
  return imports.length > 0 ? imports.join("\n") + "\n\n" : "";
}

function extractImportsFast(text, languageId) {
  const lines = String(text || "").split("\n");
  if (languageId === "java") return extractJavaImports(lines);
  if (languageId === "kotlin") return extractKotlinImports(lines);
  if (JS_TS_LANGS.has(languageId)) return extractJsTsImports(lines);
  if (languageId === "go") return extractGoImports(lines);
  if (languageId === "rust") return extractRustImports(lines);
  if (C_LIKE_LANGS.has(languageId)) return extractCLikeImports(lines, languageId);
  return extractPythonImports(lines, languageId);
}

function getCachedImports(document) {
  const uri = document.uri.toString();
  if (state.importCache.uri === uri && state.importCache.version === document.version) {
    return state.importCache.imports;
  }
  state.importCache.uri = uri;
  state.importCache.version = document.version;
  state.importCache.imports = extractImportsFast(document.getText(), document.languageId);
  return state.importCache.imports;
}

// ── 多语言词法行扫描 & 声明头解析（scope / outline / prefixBoundary 共用） ──

/**
 * 扫描单行 C 系/花括号语言源码，剥除注释与多行原始/模板字符串内部，
 * 统计真实花括号增量并保留单行字面量外的代码文本。
 */
function scanCodeLine(line, scanState, languageId) {
  const lang = String(languageId || "").toLowerCase();
  const isJsTs = JS_TS_LANGS.has(lang);
  const isGo = lang === "go";
  const isRust = lang === "rust";
  const isKotlin = lang === "kotlin";
  const isCpp = lang === "c" || lang === "cpp";
  const isCsharp = lang === "csharp";

  const wasInBlock =
    scanState.blockDepth > 0 ||
    scanState.inBacktick ||
    !!scanState.rawCloseDelim ||
    scanState.inCsharpVerbatim;

  let openBraces = 0;
  let closeBraces = 0;
  let code = "";
  let lineHasNonWsBefore = false;
  const n = line.length;

  const pushTok = (tok) => {
    scanState.lastTokens.push(tok);
    if (scanState.lastTokens.length > 2) scanState.lastTokens.shift();
  };

  let i = 0;
  while (i < n) {
    const c = line[i];

    if (scanState.blockDepth > 0) {
      if ((isRust || isKotlin) && c === "/" && line[i + 1] === "*") {
        scanState.blockDepth++;
        i += 2;
        continue;
      }
      if (c === "*" && line[i + 1] === "/") {
        scanState.blockDepth--;
        if (scanState.blockDepth === 0) code += " ";
        i += 2;
        continue;
      }
      i++;
      continue;
    }

    if (scanState.rawCloseDelim) {
      if (line.startsWith(scanState.rawCloseDelim, i)) {
        i += scanState.rawCloseDelim.length;
        scanState.rawCloseDelim = "";
        lineHasNonWsBefore = true;
        pushTok('""');
        continue;
      }
      i++;
      continue;
    }

    if (scanState.inCsharpVerbatim) {
      if (c === '"') {
        if (line[i + 1] === '"') { i += 2; continue; }
        scanState.inCsharpVerbatim = false;
        lineHasNonWsBefore = true;
        pushTok('""');
      }
      i++;
      continue;
    }

    if (scanState.inBacktick) {
      if (isJsTs) {
        if (c === "\\") { i += 2; continue; }
        if (c === "$" && line[i + 1] === "{") {
          scanState.inBacktick = false;
          scanState.templateBraceStack.push(0);
          lineHasNonWsBefore = true;
          pushTok("${");
          i += 2;
          continue;
        }
      }
      if (c === "`") {
        scanState.inBacktick = false;
        lineHasNonWsBefore = true;
        pushTok("`");
      }
      i++;
      continue;
    }

    if (c === " " || c === "\t") {
      code += c;
      i++;
      continue;
    }

    if (c === "/" && line[i + 1] === "/") break;
    if (c === "/" && line[i + 1] === "*") {
      scanState.blockDepth = 1;
      i += 2;
      continue;
    }

    if (
      isJsTs &&
      c === "/" &&
      line[i + 1] !== "/" &&
      line[i + 1] !== "*" &&
      line[i - 1] !== "<" &&
      scanState.lastTokens[scanState.lastTokens.length - 1] !== "<" &&
      canStartJsRegex(scanState.lastTokens, lineHasNonWsBefore)
    ) {
      const regexEnd = scanJsRegexLiteral(line, i);
      if (regexEnd > i) {
        code += " /re/";
        lineHasNonWsBefore = true;
        pushTok(line.slice(i, regexEnd));
        i = regexEnd;
        continue;
      }
    }

    if (
      isRust &&
      (c === "r" || ((c === "b" || c === "c") && line[i + 1] === "r")) &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]))
    ) {
      let j = c === "r" ? i + 1 : i + 2;
      let hashes = 0;
      while (j < n && line[j] === "#") { hashes++; j++; }
      if (line[j] === '"') {
        scanState.rawCloseDelim = '"' + "#".repeat(hashes);
        code += ' ""';
        lineHasNonWsBefore = true;
        i = j + 1;
        continue;
      }
    }

    if (isCpp && c === "R" && line[i + 1] === '"' && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]))) {
      const m = line.slice(i, i + 32).match(/^R"([^()\s\\]{0,16})\(/);
      if (m) {
        scanState.rawCloseDelim = ")" + m[1] + '"';
        code += ' ""';
        lineHasNonWsBefore = true;
        i += m[0].length;
        continue;
      }
    }

    if (
      isCsharp &&
      ((c === "@" && line[i + 1] === '"') ||
        ((c === "$" || c === "@") && (line[i + 1] === "@" || line[i + 1] === "$") && line[i + 2] === '"'))
    ) {
      scanState.inCsharpVerbatim = true;
      code += ' ""';
      lineHasNonWsBefore = true;
      i += c === "@" && line[i + 1] === '"' ? 2 : 3;
      continue;
    }

    if ((isJsTs || isGo) && c === "`") {
      const start = i;
      if (isGo) {
        const end = line.indexOf("`", i + 1);
        if (end >= 0) {
          code += line.slice(start, end + 1);
          lineHasNonWsBefore = true;
          pushTok("`");
          i = end + 1;
          continue;
        }
      }
      scanState.inBacktick = true;
      lineHasNonWsBefore = true;
      i++;
      continue;
    }

    if (c === '"' || c === "'") {
      if (c === "'" && isCpp && i > 0 && /\d/.test(line[i - 1]) && i + 1 < n && /[\da-fA-FxXbB]/.test(line[i + 1])) {
        code += c;
        i++;
        continue;
      }
      if (c === "'" && isRust) {
        const isChar = line[i + 1] === "\\" || (i + 2 < n && line[i + 2] === "'" && line[i + 1] !== "'");
        if (!isChar) {
          let j = i + 1;
          while (j < n && /[A-Za-z0-9_$]/.test(line[j])) j++;
          const tok = line.slice(i, j);
          code += tok;
          lineHasNonWsBefore = true;
          pushTok(tok);
          i = j;
          continue;
        }
      }
      const start = i;
      const q = c;
      i++;
      while (i < n && line[i] !== q) {
        if (line[i] === "\\") i++;
        i++;
      }
      if (i < n && line[i] === q) i++;
      code += line.slice(start, i);
      lineHasNonWsBefore = true;
      pushTok(q + q);
      continue;
    }

    if (/[A-Za-z_$\d]/.test(c)) {
      const start = i;
      i++;
      while (i < n && /[A-Za-z_$\d]/.test(line[i])) i++;
      const tok = line.slice(start, i);
      code += tok;
      lineHasNonWsBefore = true;
      pushTok(tok);
      continue;
    }

    if (c === "{") {
      if (isJsTs && scanState.templateBraceStack.length > 0) {
        scanState.templateBraceStack[scanState.templateBraceStack.length - 1]++;
        i++;
        continue;
      }
      openBraces++;
      code += c;
      lineHasNonWsBefore = true;
      pushTok("{");
      i++;
      continue;
    }

    if (c === "}") {
      if (isJsTs && scanState.templateBraceStack.length > 0) {
        const topIdx = scanState.templateBraceStack.length - 1;
        if (scanState.templateBraceStack[topIdx] === 0) {
          scanState.templateBraceStack.pop();
          scanState.inBacktick = true;
          i++;
          continue;
        }
        scanState.templateBraceStack[topIdx]--;
        i++;
        continue;
      }
      closeBraces++;
      code += c;
      lineHasNonWsBefore = true;
      pushTok("}");
      i++;
      continue;
    }

    code += c;
    lineHasNonWsBefore = true;
    pushTok(c);
    i++;
  }

  return { code, openBraces, closeBraces, wasInBlock };
}

function createCodeScanState() {
  return {
    inBlockComment: false,
    blockDepth: 0,
    inBacktick: false,
    rawCloseDelim: "",
    inCsharpVerbatim: false,
    templateBraceStack: [],
    lastTokens: [],
  };
}

function stripLeadingDecorators(s, languageId) {
  let cur = String(s || "").trimStart();
  while (cur) {
    if (cur.startsWith("@")) {
      const m = cur.match(/^@[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*/);
      if (!m || m[0] === "@interface") break;
      let i = m[0].length;
      while (i < cur.length && /\s/.test(cur[i])) i++;
      if (cur[i] === "(") {
        const close = findMatchingParen(cur, i);
        if (close < 0) break;
        i = close + 1;
      }
      cur = cur.slice(i).trimStart();
      continue;
    }
    if ((languageId === "rust" && cur.startsWith("#[")) || (languageId === "csharp" && cur.startsWith("["))) {
      const close = cur.indexOf("]");
      if (close < 0) break;
      cur = cur.slice(close + 1).trimStart();
      continue;
    }
    break;
  }
  return cur;
}

/**
 * 解析非 Java 花括号语言的作用域声明头（用于作用域链与前缀边界回退对齐）。
 * 忽略控制流块（if/for/while/switch/try/catch/else/match/select 等）与纯对象字面量。
 */
function parseBraceScopeHeader(headerText, languageId) {
  const lang = String(languageId || "").toLowerCase();
  const scan = scanCodeLine(String(headerText || ""), createCodeScanState(), lang);
  if (scan.openBraces <= scan.closeBraces) return null;

  const lastBrace = scan.code.lastIndexOf("{");
  if (lastBrace < 0) return null;
  const rawHead = stripLeadingDecorators(scan.code.slice(0, lastBrace).replace(/^(?:\s*\})+/, ""), lang);
  const head = rawHead.replace(/\s+/g, " ").trim();
  if (!head) return null;

  if (RE_CONTROL_FLOW_HEAD.test(head) || /^(?:unsafe|async(?:\s+move)?)$/.test(head)) return null;

  const compactScope = (s) => (s.length > 100 ? s.slice(0, 97) + "..." : s);

  // 1. 类型 / 块容器 (class / interface / struct / trait / impl / namespace / enum / mod)
  if (
    /^(?:(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:class|interface|enum|namespace|module)|type\s+[A-Za-z_]\w*(?:\[[^\]]*\])?\s+(?:struct|interface)|(?:pub(?:\s*\([^)]*\))?\s+)?(?:unsafe\s+)?(?:struct|enum|trait|impl|mod)|(?:template\s*<[^>]*>\s*)?(?:(?:public|private|protected|internal|static|sealed|abstract|partial|readonly|ref|unsafe|new|export)\s+)*(?:class|struct|interface|enum|record|namespace|union))\b/.test(
      head
    )
  ) {
    return { kind: "type", scope: compactScope(head) };
  }

  // 2. 显式函数关键字 (function / func / fn)
  if (
    /^(?:(?:export\s+(?:default\s+)?)?(?:async\s+)?function|func|(?:pub(?:\s*\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?fn)\b/.test(
      head
    )
  ) {
    return { kind: "func", scope: compactScope(head) };
  }

  // 3. JS/TS 箭头函数 (const f = (...) => { / app.get(..., (req, res) => {)
  if (JS_TS_LANGS.has(lang) && head.endsWith("=>")) {
    return { kind: "func", scope: compactScope(head) };
  }

  // 4. 类方法 / C++ / C# 函数或构造函数 (name(...) [const|override|: RetType])
  const parenIdx = findJavaTopLevelParen(head);
  if (parenIdx <= 0) return null;
  const beforeParen = head.slice(0, parenIdx).trim();
  if (
    !beforeParen ||
    RE_CONTROL_FLOW_HEAD.test(beforeParen) ||
    /[=;,+\-*/&|!?]$/.test(beforeParen) ||
    beforeParen.includes("=") ||
    beforeParen.includes("{") ||
    beforeParen.includes("}")
  ) {
    return null;
  }
  const closeIdx = findMatchingParen(head, parenIdx);
  if (closeIdx < 0) return null;
  const afterParen = head.slice(closeIdx + 1).trim();
  if (
    afterParen &&
    !/^(?::\s*[^=]+|->\s*.+|const\b|volatile\b|override\b|final\b|noexcept(?:\([^)]*\))?|throws\b.*|where\b.*)$/.test(
      afterParen
    )
  ) {
    return null;
  }
  if (/^(?:case|return|throw|new|await|typeof|sizeof)\b/.test(beforeParen)) return null;

  return { kind: "func", scope: compactScope(head) };
}

// ── 作用域链 ────────────────────────────────────────────────────────────

function findScopeChain(document, position) {
  // 估计光标处的上下文缩进：
  // 空行时光标列(VSCode auto-indent 已放好)和上方非空行缩进取大者
  const curLine = safeLineAt(document, position.line).text;
  let ctxIndent;
  if (curLine.trim().length === 0) {
    let aboveIndent = 0;
    for (let i = position.line - 1; i >= 0; i--) {
      const t = safeLineAt(document, i).text;
      if (t.trim().length > 0) { aboveIndent = indentWidth(t.match(/^\s*/)[0], 4); break; }
    }
    ctxIndent = Math.max(position.character, indentWidth(curLine.slice(0, position.character), 4), aboveIndent);
  } else {
    ctxIndent = indentWidth(curLine.match(/^\s*/)[0], 4);
  }
  if (ctxIndent === 0) return []; // 模块级，无外层作用域

  const chain = [];
  let bound = ctxIndent;
  const lang = document.languageId;

  if (lang === "java") {
    for (let i = position.line - 1; i >= 0 && chain.length < 4; i--) {
      const raw = safeLineAt(document, i).text;
      const t = raw.trim();
      if (!t || t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") || t.startsWith("@")) continue;
      const w = indentWidth(raw.match(/^\s*/)[0], 4);
      if (w >= bound) continue;

      let decl = null;
      if (t.includes("{") && !t.endsWith(";")) {
        decl = parseJavaDeclHeader(t);
      } else if (!t.endsWith(";") && !t.endsWith("}") && (t.includes("(") || /\b(?:class|interface|enum|record)\b/.test(t))) {
        let joined = t;
        for (let j = i + 1; j < position.line && j <= i + 12; j++) {
          const nt = safeLineAt(document, j).text.trim();
          if (!nt || nt.startsWith("//") || nt.startsWith("/*") || nt.startsWith("*")) continue;
          joined += " " + nt;
          if (nt.includes("{") || nt.includes(";")) break;
        }
        if (joined.includes("{") && !joined.endsWith(";")) {
          decl = parseJavaDeclHeader(joined);
        }
      }
      if (decl && decl.opensBlock && (decl.kind === "type" || decl.kind === "method" || decl.kind === "ctor")) {
        chain.unshift(decl.scope);
        bound = w;
        if (bound === 0) break;
      }
    }
    return chain;
  }

  if (BRACE_LANGS.has(lang)) {
    for (let i = position.line - 1; i >= 0 && chain.length < 4; i--) {
      const raw = safeLineAt(document, i).text;
      const t = raw.trim();
      if (!t || t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") || t.startsWith("@")) continue;
      if (lang === "rust" && RE_RUST_ATTR_LINE.test(t)) continue;
      const w = indentWidth(raw.match(/^\s*/)[0], 4);
      if (w >= bound) continue;

      let parsed = null;
      let nextIdx = i;
      const codeOnly = stripInlineCommentsOutsideStrings(t).trim();
      if (!codeOnly) continue;

      if (codeOnly.includes("{") && !codeOnly.endsWith(";")) {
        if (/^(?:\)|:|->|=>|where\b)/.test(codeOnly)) {
          // 多行签名在 ) ... { 收尾：向上拼回声明起始行
          let joined = codeOnly;
          let startIdx = i;
          for (let k = i - 1; k >= 0 && k >= i - 10; k--) {
            const pt = stripInlineCommentsOutsideStrings(safeLineAt(document, k).text.trim()).trim();
            if (!pt || pt.endsWith(";") || pt.endsWith("}") || pt.endsWith("{")) break;
            joined = pt + " " + joined;
            startIdx = k;
            if (/^(?:export|async|function|func|fn|pub|class|interface|struct|trait|impl|namespace|const|let|var)\b/.test(pt)) break;
          }
          parsed = parseBraceScopeHeader(joined, lang);
          if (parsed) nextIdx = startIdx;
        } else {
          parsed = parseBraceScopeHeader(codeOnly, lang);
        }
      } else if (!codeOnly.endsWith(";") && !codeOnly.endsWith("}") && (codeOnly.includes("(") || /\b(?:class|interface|struct|enum|trait|impl|namespace|record|union|mod|type|fn|func|function)\b/.test(codeOnly) || codeOnly.endsWith("=>"))) {
        // 多行签名从声明行起始、{ 在后续行：向下拼接直到 {
        let joined = codeOnly;
        for (let j = i + 1; j < position.line && j <= i + 12; j++) {
          const nt = stripInlineCommentsOutsideStrings(safeLineAt(document, j).text.trim()).trim();
          if (!nt) continue;
          joined += " " + nt;
          if (nt.includes("{") || nt.includes(";")) break;
        }
        if (joined.includes("{") && !joined.endsWith(";")) {
          parsed = parseBraceScopeHeader(joined, lang);
        }
      }

      if (parsed) {
        chain.unshift(parsed.scope);
        const startRaw = safeLineAt(document, nextIdx).text;
        bound = Math.min(w, indentWidth(startRaw.match(/^\s*/)[0], 4));
        i = nextIdx;
        if (bound === 0) break;
      }
    }
    return chain;
  }

  // Python 等缩进语言：向上找缩进逐级减小的 def/class
  for (let i = position.line - 1; i >= 0 && chain.length < 4; i--) {
    const t = safeLineAt(document, i).text;
    const m = t.match(/^(\s*)(?:async\s+def|def|class)\s+\w+/);
    if (m) {
      const w = indentWidth(m[1], 4);
      if (w < bound) {
        chain.unshift(t.trim());
        bound = w;
        if (bound === 0) break;
      }
    }
  }
  return chain;
}

// ── 符号大纲（支持 Python / Java / JS / TS / Go / Rust / C / C++ / C#） ──

function stripTemplateParamsLeading(s) {
  if (!s.startsWith("<")) return s;
  let angle = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "<") angle++;
    else if (s[i] === ">") {
      angle--;
      if (angle === 0) return s.slice(i + 1).trimStart();
    }
  }
  return s;
}

function splitCLikeReturnAndName(sigTail) {
  let angle = 0;
  let lastSpace = -1;
  for (let i = 0; i < sigTail.length; i++) {
    const c = sigTail[i];
    if (c === "<") angle++;
    else if (c === ">" && angle > 0) angle--;
    else if (/\s/.test(c) && angle === 0) lastSpace = i;
  }
  let ret = lastSpace < 0 ? "" : sigTail.slice(0, lastSpace).trim();
  let name = lastSpace < 0 ? sigTail.trim() : sigTail.slice(lastSpace + 1).trim();
  const ptrMatch = name.match(/^([*&]+)(.+)$/);
  if (ptrMatch) {
    ret = (ret + " " + ptrMatch[1]).trim();
    name = ptrMatch[2].trim();
  }
  return { ret, name };
}

function parseJsTsOutlineDecl(text, topKind) {
  const t = stripLeadingDecorators(text, "typescript");
  if (!t || RE_CONTROL_FLOW_HEAD.test(t)) return null;

  // class / interface / enum / namespace
  const tm = t.match(/^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(class|interface|enum|namespace)\s+([A-Za-z_$][\w$.]*)/);
  if (tm) {
    const kind = tm[1];
    const blockKind = kind === "class" || kind === "interface" || kind === "namespace" ? "class" : "block";
    return { sig: `${kind} ${tm[2]}`, blockKind };
  }

  // type Foo = ...
  const tym = t.match(/^(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)(?:<[^=]*>)?\s*=/);
  if (tym) return { sig: `type ${tym[1]}`, blockKind: "block" };

  // function decl: [export] [default] [async] function [*] [name](...)
  const fm = t.match(/^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(async\s+)?function\s*(\*?)\s*([A-Za-z_$][\w$]*)?\s*(?:<[^>]*>)?\s*\(/);
  if (fm) {
    const openIdx = t.indexOf("(", fm[0].length - 1);
    const closeIdx = findMatchingParen(t, openIdx);
    if (closeIdx < 0) return null;
    const name = fm[3] || (t.includes("default") ? "default" : "");
    if (!name) return null;
    const prefix = (fm[1] ? "async " : "") + "function" + (fm[2] ? "*" : "");
    const params = compactParams(t.slice(openIdx + 1, closeIdx));
    return { sig: `${prefix} ${name}(${params})`, blockKind: "block" };
  }

  // Top-level const/let/var arrow or function expression
  if (!topKind) {
    const cm = t.match(/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:[^=]+)?\s*=\s*(async\s+)?/);
    if (cm) {
      let rhs = t.slice(cm[0].length).trimStart();
      rhs = stripTemplateParamsLeading(rhs);
      if (rhs.startsWith("(")) {
        const closeIdx = findMatchingParen(rhs, 0);
        if (closeIdx >= 0) {
          const after = rhs.slice(closeIdx + 1).trim();
          if (/^(?::[^=]+)?=>/.test(after)) {
            const params = compactParams(rhs.slice(1, closeIdx));
            return { sig: `const ${cm[1]} = (${params}) =>`, blockKind: "block" };
          }
        }
      } else {
        const sm = rhs.match(/^([A-Za-z_$][\w$]*)\s*=>/);
        if (sm) return { sig: `const ${cm[1]} = (${sm[1]}) =>`, blockKind: "block" };
        const fe = rhs.match(/^function\s*(\*?)\s*(?:[A-Za-z_$][\w$]*)?\s*\(/);
        if (fe) {
          const openIdx = rhs.indexOf("(", fe[0].length - 1);
          const closeIdx = findMatchingParen(rhs, openIdx);
          if (closeIdx >= 0) {
            const params = compactParams(rhs.slice(openIdx + 1, closeIdx));
            return { sig: `const ${cm[1]} = (${params}) =>`, blockKind: "block" };
          }
        }
      }
    }
  }

  // Class / interface methods
  if (topKind === "class") {
    const parenIdx = findJavaTopLevelParen(t);
    if (parenIdx > 0) {
      const before = t.slice(0, parenIdx).trim();
      if (!before.includes("=") && !RE_CONTROL_FLOW_HEAD.test(before)) {
        const closeIdx = findMatchingParen(t, parenIdx);
        if (closeIdx > parenIdx) {
          const after = t.slice(closeIdx + 1).trim();
          if (/^(?::\s*[^{;]+)?(?:\{|;|$)/.test(after)) {
            const nameMatch = before.match(/^(?:(?:public|private|protected|static|readonly|override|abstract|declare|async|get|set)\s+)*(\*?\s*[A-Za-z_$#][\w$]*)$/);
            if (nameMatch) {
              const name = nameMatch[1].replace(/\s+/g, "");
              if (!RE_CONTROL_FLOW_HEAD.test(name)) {
                const isAsync = /\basync\b/.test(before) ? "async " : "";
                const params = compactParams(t.slice(parenIdx + 1, closeIdx));
                return { sig: `${isAsync}${name}(${params})`, blockKind: "block" };
              }
            }
          }
        }
      }
    }
    const arrowField = t.match(/^(?:(?:public|private|protected|static|readonly|override)\s+)*([A-Za-z_$#][\w$]*)\s*=\s*(?:async\s+)?\(/);
    if (arrowField) {
      const openIdx = t.indexOf("(", arrowField[0].length - 1);
      const closeIdx = findMatchingParen(t, openIdx);
      if (closeIdx >= 0 && /^(?::[^=]+)?=>/.test(t.slice(closeIdx + 1).trim())) {
        const params = compactParams(t.slice(openIdx + 1, closeIdx));
        return { sig: `${arrowField[1]}(${params})`, blockKind: "block" };
      }
    }
  }

  return null;
}

function parseGoOutlineDecl(text, topKind) {
  const t = text.trim();
  if (!t || RE_CONTROL_FLOW_HEAD.test(t)) return null;

  const tm = t.match(/^type\s+([A-Za-z_]\w*)(?:\[[^\]]*\])?\s+(struct|interface)\b/);
  if (tm) {
    return { sig: `type ${tm[1]} ${tm[2]}`, blockKind: tm[2] === "interface" ? "interface" : "block" };
  }

  if (t.startsWith("func ")) {
    const rest = t.slice(5).trimStart();
    if (rest.startsWith("(")) {
      const recvClose = findMatchingParen(rest, 0);
      if (recvClose < 0) return null;
      const recv = rest.slice(1, recvClose).replace(/\s+/g, " ").trim();
      const tail = rest.slice(recvClose + 1).trimStart();
      const nm = tail.match(/^([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\(/);
      if (!nm) return null;
      const pOpen = tail.indexOf("(", nm[0].length - 1);
      const pClose = findMatchingParen(tail, pOpen);
      if (pClose < 0) return null;
      const params = compactParams(tail.slice(pOpen + 1, pClose));
      return { sig: `func (${recv}) ${nm[1]}(${params})`, blockKind: "block" };
    }
    const nm = rest.match(/^([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\(/);
    if (nm) {
      const pOpen = rest.indexOf("(", nm[0].length - 1);
      const pClose = findMatchingParen(rest, pOpen);
      if (pClose < 0) return null;
      const params = compactParams(rest.slice(pOpen + 1, pClose));
      return { sig: `func ${nm[1]}(${params})`, blockKind: "block" };
    }
  }

  if (topKind === "interface") {
    const im = t.match(/^([A-Za-z_]\w*)\s*\(/);
    if (im) {
      const pOpen = t.indexOf("(", im[0].length - 1);
      const pClose = findMatchingParen(t, pOpen);
      if (pClose >= 0) {
        return { sig: `${im[1]}(${compactParams(t.slice(pOpen + 1, pClose))})`, blockKind: "block" };
      }
    }
  }
  return null;
}

function parseRustOutlineDecl(text) {
  const t = stripLeadingDecorators(text, "rust");
  if (!t || RE_CONTROL_FLOW_HEAD.test(t)) return null;

  const tm = t.match(/^(?:pub(?:\s*\([^)]*\))?\s+)?(struct|enum|trait|mod)\s+([A-Za-z_]\w*)/);
  if (tm) {
    if (tm[1] === "mod" && t.endsWith(";")) return null;
    const blockKind = tm[1] === "trait" || tm[1] === "mod" ? "container" : "block";
    return { sig: `${tm[1]} ${tm[2]}`, blockKind };
  }

  const im = t.match(/^(?:unsafe\s+)?impl(?:\s*<[^>]*>)?\s+([^{]+)/);
  if (im && t.includes("{")) {
    const target = im[1].replace(/\s+where\b[\s\S]*$/, "").replace(/\s+/g, " ").trim();
    if (target) {
      const label = target.length > 44 ? target.slice(0, 41) + "..." : target;
      return { sig: `impl ${label}`, blockKind: "container" };
    }
  }

  const fnm = t.match(/^(?:pub(?:\s*\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(async\s+)?(unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?fn\s+([A-Za-z_]\w*)(?:<[^>]*>)?\s*\(/);
  if (fnm) {
    const openIdx = t.indexOf("(", fnm[0].length - 1);
    const closeIdx = findMatchingParen(t, openIdx);
    if (closeIdx < 0) return null;
    const mods = (fnm[1] ? "async " : "") + (fnm[2] ? "unsafe " : "");
    const params = compactParams(t.slice(openIdx + 1, closeIdx));
    return { sig: `${mods}fn ${fnm[3]}(${params})`, blockKind: "block" };
  }

  return null;
}

function parseCLikeOutlineDecl(text, languageId, topKind) {
  const t = stripLeadingDecorators(text, languageId);
  if (!t || t.startsWith("#") || RE_CONTROL_FLOW_HEAD.test(t)) return null;
  const isCsharp = languageId === "csharp";

  const nsm = t.match(/^namespace\s+([A-Za-z_][\w.:]*)/);
  if (nsm) {
    return { sig: `namespace ${nsm[1]}`, blockKind: "container" };
  }

  const cleanT = t.replace(/^template\s*<[^>]*>\s*/, "").replace(/^typedef\s+/, "");
  const tym = isCsharp
    ? cleanT.match(/^(?:(?:public|private|protected|internal|static|sealed|abstract|partial|readonly|ref|unsafe|new)\s+)*(class|struct|interface|enum|record(?:\s+class|\s+struct)?)\s+([A-Za-z_]\w*)/)
    : cleanT.match(/^(?:(?:export|extern)\s+)?(class|struct|enum(?:\s+(?:class|struct))?|union)\s+([A-Za-z_]\w*)(?:\s*[:{]|$)/);
  if (tym) {
    if (!isCsharp && cleanT.endsWith(";") && !cleanT.includes("{")) return null;
    const kind = tym[1].replace(/\s+/g, " ");
    const blockKind = kind.startsWith("enum") ? "block" : "class";
    return { sig: `${kind} ${tym[2]}`, blockKind };
  }

  const parenIdx = findJavaTopLevelParen(cleanT);
  if (parenIdx <= 0) return null;
  const beforeParen = cleanT.slice(0, parenIdx).trim();
  if (!beforeParen || beforeParen.includes("=") || beforeParen.includes("->") || RE_CONTROL_FLOW_HEAD.test(beforeParen)) {
    return null;
  }
  const closeIdx = findMatchingParen(cleanT, parenIdx);
  if (closeIdx < 0) return null;
  const afterParen = cleanT.slice(closeIdx + 1).trim();
  if (
    !/^(?:(?:const|volatile|override|final|noexcept(?:\([^)]*\))?|where\b[^;{]*|:\s*[^{;]+)\s*)*(?:\{|;|$)/.test(afterParen) &&
    !(isCsharp && /^=>/.test(afterParen))
  ) {
    return null;
  }

  let rest = beforeParen;
  const modRe = isCsharp
    ? /^(?:public|private|protected|internal|static|virtual|override|abstract|sealed|async|extern|unsafe|partial|new|readonly)\b\s*/
    : /^(?:static|inline|virtual|explicit|constexpr|consteval|constinit|friend|extern(?:\s+"[^"]*")?|__inline__|__forceinline)\b\s*/;
  while (true) {
    const mm = rest.match(modRe);
    if (!mm) break;
    rest = rest.slice(mm[0].length).trimStart();
  }
  if (!rest || RE_CONTROL_FLOW_HEAD.test(rest)) return null;

  const { ret, name } = splitCLikeReturnAndName(rest);
  if (!/^[A-Za-z_~][\w:]*(?:::[A-Za-z_~]\w*)?$/.test(name)) return null;
  if (!ret) {
    const isCtor = topKind === "class" || (!isCsharp && name.includes("::"));
    if (!isCtor || afterParen.endsWith(";")) return null;
  } else if (/\b(?:return|throw|new|else|case|delete|sizeof|typedef|using)\b/.test(ret)) {
    return null;
  }

  const params = compactParams(cleanT.slice(parenIdx + 1, closeIdx));
  return { sig: ret ? `${ret} ${name}(${params})` : `${name}(${params})`, blockKind: "block" };
}

function parseKotlinOutlineDecl(text) {
  const t = stripLeadingDecorators(text, "kotlin");
  if (!t || RE_CONTROL_FLOW_HEAD.test(t)) return null;

  const companion = t.match(/^(?:(?:public|private|internal|protected)\s+)?companion\s+object(?:\s+([A-Za-z_`]\w*))?\b/);
  if (companion) {
    return { sig: companion[1] ? `companion object ${companion[1]}` : "companion object", blockKind: "class" };
  }

  const tm = t.match(
    /^(?:(?:public|private|protected|internal|open|final|abstract|sealed|data|inner|value|enum|annotation|expect|actual)\s+)*(class|interface|object)\s+([A-Za-z_`]\w*)/
  );
  if (tm) {
    return { sig: `${tm[1]} ${tm[2]}`, blockKind: "class" };
  }

  const tam = t.match(/^(?:(?:public|private|protected|internal)\s+)?typealias\s+([A-Za-z_`]\w*)/);
  if (tam) {
    return { sig: `typealias ${tam[1]}`, blockKind: "block" };
  }

  const fm = t.match(
    /^(?:(?:public|private|protected|internal|open|final|abstract|override|suspend|inline|noinline|crossinline|tailrec|operator|infix|external|expect|actual)\s+)*fun\s+(?:<[^>]*>\s*)?([A-Za-z_`][\w.`*<>?, ]*?)\s*\(/
  );
  if (fm) {
    const openIdx = t.indexOf("(", fm[0].length - 1);
    const closeIdx = findMatchingParen(t, openIdx);
    if (closeIdx < 0) return null;
    const sus = /(?:^|\s)suspend\s+fun\b/.test(t) ? "suspend " : "";
    const fnName = fm[1].replace(/\s+/g, "");
    const params = compactParams(t.slice(openIdx + 1, closeIdx));
    const after = t.slice(closeIdx + 1).trim();
    const retMatch = after.match(/^:\s*([A-Za-z_`][\w.<>?, *]*?)\s*(?:=|\{|where\b|$)/);
    const retPart = retMatch ? `: ${retMatch[1].trim()}` : "";
    return { sig: `${sus}fun ${fnName}(${params})${retPart}`, blockKind: "block" };
  }
  return null;
}

function parseOutlineDeclByLang(text, languageId, topKind) {
  if (JS_TS_LANGS.has(languageId)) return parseJsTsOutlineDecl(text, topKind);
  if (languageId === "go") return parseGoOutlineDecl(text, topKind);
  if (languageId === "rust") return parseRustOutlineDecl(text);
  if (languageId === "kotlin") return parseKotlinOutlineDecl(text);
  if (C_LIKE_LANGS.has(languageId)) return parseCLikeOutlineDecl(text, languageId, topKind);
  return null;
}

function extractJavaOutline(text) {
  const sigs = [];
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  const scanState = { inBlockComment: false, inTextBlock: false };
  const braceStack = []; // "type" | "block"
  for (let i = 0; i < lines.length && sigs.length < 30; i++) {
    const rawLine = lines[i];
    const wasInCmt = scanState.inBlockComment || scanState.inTextBlock;
    const { code, openBraces, closeBraces } = scanJavaLineBraces(rawLine, scanState);
    const t = code.trim();
    const top = braceStack[braceStack.length - 1];
    let pushedKind = null;

    if (!wasInCmt && t && top !== "block") {
      let joined = t;
      let lastIdx = i;
      if (
        !t.includes("{") &&
        !t.endsWith(";") &&
        !t.startsWith("package ") &&
        !t.startsWith("import ") &&
        !RE_ANNOTATION_LINE.test(t) &&
        (t.includes("(") || JAVA_TYPE_RE.test(t))
      ) {
        const probeState = { inBlockComment: scanState.inBlockComment, inTextBlock: scanState.inTextBlock };
        for (let j = i + 1; j < lines.length && j <= i + 10; j++) {
          const p = scanJavaLineBraces(lines[j], probeState);
          const pt = p.code.trim();
          if (!pt) continue;
          joined += " " + pt;
          lastIdx = j;
          if (p.openBraces > 0 || pt.endsWith(";")) break;
        }
      }
      const decl = parseJavaDeclHeader(joined);
      if (decl) {
        sigs.push(decl.outline);
        if (lastIdx > i) {
          for (let j = i + 1; j <= lastIdx; j++) {
            const p = scanJavaLineBraces(lines[j], scanState);
            for (let k = 0; k < p.openBraces; k++) braceStack.push(decl.kind === "type" ? "type" : "block");
            for (let k = 0; k < p.closeBraces; k++) braceStack.pop();
          }
          i = lastIdx;
          continue;
        }
        pushedKind = decl.kind === "type" ? "type" : "block";
      } else if (top === "type" && t.endsWith(";")) {
        const fieldSig = parseJavaFieldDecl(t);
        if (fieldSig) sigs.push(fieldSig);
      }
    }

    for (let k = 0; k < openBraces; k++) braceStack.push(pushedKind || "block");
    for (let k = 0; k < closeBraces; k++) braceStack.pop();
  }
  return sigs.join(" | ");
}

function hasUnclosedParen(s) {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")") depth = Math.max(0, depth - 1);
  }
  return depth > 0;
}

function extractMultiLangOutline(text, languageId) {
  const sigs = [];
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  const scanState = createCodeScanState();
  const braceStack = []; // "class" | "interface" | "container" | "block"

  for (let i = 0; i < lines.length && sigs.length < 30; i++) {
    const { code, openBraces, closeBraces, wasInBlock } = scanCodeLine(lines[i], scanState, languageId);
    const t = code.trim();
    const top = braceStack[braceStack.length - 1];
    let pushedKind = null;

    if (!wasInBlock && t && top !== "block") {
      let joined = t;
      let lastIdx = i;
      const unclosed = hasUnclosedParen(t);
      const isContainerStart = /\b(?:class|interface|struct|trait|impl|namespace|mod)\b/.test(t);
      const mayWrapHeader =
        !t.includes("{") &&
        !t.endsWith(";") &&
        !t.startsWith("#") &&
        !RE_ANNOTATION_LINE.test(t) &&
        !(languageId === "rust" && RE_RUST_ATTR_LINE.test(t)) &&
        !(languageId === "csharp" && RE_CSHARP_ATTR_LINE.test(t)) &&
        (unclosed || isContainerStart);

      if (mayWrapHeader) {
        const probeState = {
          ...scanState,
          templateBraceStack: scanState.templateBraceStack.slice(),
          lastTokens: scanState.lastTokens.slice(),
        };
        let accJoined = t;
        let committedIdx = i;
        for (let j = i + 1; j < lines.length && j <= i + 10; j++) {
          const p = scanCodeLine(lines[j], probeState, languageId);
          const pt = p.code.trim();
          if (!pt) continue;
          if (p.closeBraces > 0 && p.openBraces === 0) break;
          if (!unclosed && !/^(?:\{|extends\b|implements\b|where\b|for\b|:)/.test(pt)) break;
          accJoined += " " + pt;
          if (p.openBraces > 0 || pt.endsWith(";")) {
            joined = accJoined;
            committedIdx = j;
            break;
          }
        }
        lastIdx = committedIdx;
      }

      const parsed = parseOutlineDeclByLang(joined, languageId, top);
      if (parsed) {
        sigs.push(parsed.sig);
        if (lastIdx > i) {
          for (let j = i + 1; j <= lastIdx; j++) {
            const p = scanCodeLine(lines[j], scanState, languageId);
            for (let k = 0; k < p.openBraces; k++) braceStack.push(parsed.blockKind);
            for (let k = 0; k < p.closeBraces; k++) braceStack.pop();
          }
          i = lastIdx;
          continue;
        }
        pushedKind = parsed.blockKind;
      }
    }

    for (let k = 0; k < openBraces; k++) braceStack.push(pushedKind || "block");
    for (let k = 0; k < closeBraces; k++) braceStack.pop();
  }

  return sigs.join(" | ");
}

/** Strips inline Python # comments outside strings while tracking triple-quoted string state. */
function scanPythonCodeLine(rawLine, scanState) {
  const line = String(rawLine || "");
  let out = "";
  let quote = "";
  let i = 0;
  const wasInTriple = Boolean(scanState.tripleQuote);
  while (i < line.length) {
    const c = line[i];
    if (scanState.tripleQuote) {
      if (c === "\\") { i += 2; continue; }
      if (line.startsWith(scanState.tripleQuote, i)) {
        scanState.tripleQuote = "";
        i += 3;
        continue;
      }
      i++;
      continue;
    }
    if (quote) {
      out += c;
      if (c === "\\") {
        if (i + 1 < line.length) out += line[i + 1];
        i += 2;
        continue;
      }
      if (c === quote) quote = "";
      i++;
      continue;
    }
    if (c === "#") break;
    if ((c === '"' || c === "'") && line.startsWith(c + c + c, i)) {
      scanState.tripleQuote = c + c + c;
      out += c + c;
      i += 3;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      out += c;
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return { code: out, wasInTriple };
}

/** Finds the top-level header-terminating ':' index in comment-stripped Python signature text. */
function findPythonHeaderColon(s) {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let quote = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === "\\") { i++; continue; }
      if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === "(") paren++;
    else if (c === ")") paren = Math.max(0, paren - 1);
    else if (c === "[") bracket++;
    else if (c === "]") bracket = Math.max(0, bracket - 1);
    else if (c === "{") brace++;
    else if (c === "}") brace = Math.max(0, brace - 1);
    else if (c === ":" && paren === 0 && bracket === 0 && brace === 0) {
      return { colonIdx: i, openDepth: 0 };
    }
  }
  return { colonIdx: -1, openDepth: paren + bracket + brace };
}

/** Extracts Python def/async def/class outline signatures including PEP 484 annotations and wrapped params. */
function extractPythonOutline(text) {
  const sigs = [];
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  const scanState = { tripleQuote: "" };

  for (let i = 0; i < lines.length && sigs.length < 30; i++) {
    const { code, wasInTriple } = scanPythonCodeLine(lines[i], scanState);
    const t = code.trim();
    if (wasInTriple || !t || !RE_PY_OUTLINE_HEAD.test(t)) continue;

    let { colonIdx, openDepth } = findPythonHeaderColon(t);
    let joined = t;
    let lastIdx = i;

    if (colonIdx < 0 && openDepth > 0) {
      const probeState = { tripleQuote: scanState.tripleQuote };
      let accJoined = t;
      let nonEmpty = 0;
      for (let j = i + 1; j < lines.length && nonEmpty < 10 && j <= i + 30; j++) {
        const p = scanPythonCodeLine(lines[j], probeState);
        const pt = p.code.trim();
        if (!pt) continue;
        nonEmpty++;
        accJoined += " " + pt;
        const nextRes = findPythonHeaderColon(accJoined);
        if (nextRes.colonIdx >= 0) {
          colonIdx = nextRes.colonIdx;
          joined = accJoined;
          lastIdx = j;
          break;
        }
        if (nextRes.openDepth === 0) break;
      }
    }

    if (colonIdx >= 0) {
      const sig = joined.slice(0, colonIdx).replace(/\s+/g, " ").trim().replace(/:\s*$/, "");
      if (sig) sigs.push(sig);
      if (lastIdx > i) {
        for (let j = i + 1; j <= lastIdx; j++) {
          scanPythonCodeLine(lines[j], scanState);
        }
        i = lastIdx;
      }
    }
  }

  return sigs.join(" | ");
}

function extractOutlineFast(text, languageId) {
  if (languageId === "java") return extractJavaOutline(text);
  if (languageId === "python") return extractPythonOutline(text);
  if (MULTI_OUTLINE_LANGS.has(languageId)) return extractMultiLangOutline(text, languageId);
  const sigs = [];
  for (const line of String(text || "").split("\n")) {
    const m = line.match(/^\s*(?:(?:async\s+)?def\s+\w+\s*\([^)]*\)|class\s+\w+[^:]*):/);
    if (m) sigs.push(m[0].trim().replace(/:\s*$/, ""));
    if (sigs.length >= 30) break; // 防爆 token，30 个签名足够
  }
  return sigs.join(" | ");
}

function getCachedOutline(document) {
  const uri = document.uri.toString();
  if (state.outlineCache.uri === uri && state.outlineCache.version === document.version) {
    return state.outlineCache.text;
  }
  state.outlineCache = {
    uri,
    version: document.version,
    text: extractOutlineFast(document.getText(), document.languageId),
  };
  return state.outlineCache.text;
}

// ── 跨标签页邻接文件签名上下文 ──────────────────────────────────────────

function isCompatibleNeighborLang(langA, langB) {
  const a = normalizeLanguageId(langA);
  const b = normalizeLanguageId(langB);
  if (!a || !b) return false;
  if (a === b) return true;
  if (JS_TS_LANGS.has(a) && JS_TS_LANGS.has(b)) return true;
  if ((a === "c" && b === "cpp") || (a === "cpp" && b === "c")) return true;
  if ((a === "java" && b === "kotlin") || (a === "kotlin" && b === "java")) return true;
  return false;
}

function getDocUriScheme(doc, uriStr) {
  if (doc && doc.uri && doc.uri.scheme) return doc.uri.scheme;
  const m = String(uriStr || "").match(/^([A-Za-z][A-Za-z0-9+.-]*):/);
  return m ? m[1] : "";
}

function getCachedNeighborOutlineText(doc, uri) {
  const cache = state.neighborSummaryCache || (state.neighborSummaryCache = new Map());
  const version = typeof doc.version === "number" ? doc.version : -1;
  const lang = doc.languageId;
  const cached = cache.get(uri);
  if (cached && version >= 0 && cached.version === version && cached.languageId === lang) {
    cache.delete(uri);
    cache.set(uri, cached);
    return cached.text;
  }
  let rawText = "";
  try {
    rawText = doc.getText();
  } catch {
    return "";
  }
  const text = extractOutlineFast(rawText, lang);
  if (cache.has(uri)) cache.delete(uri);
  else if (cache.size >= NEIGHBOR_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(uri, { version, languageId: lang, text });
  return text;
}

function trimOutlineToBudget(outline, maxLen) {
  if (outline.length <= maxLen) return outline;
  const cut = outline.lastIndexOf(" | ", maxLen);
  if (cut > 0) return outline.slice(0, cut);
  const firstSep = outline.indexOf(" | ");
  const first = firstSep >= 0 ? outline.slice(0, firstSep) : outline;
  if (first.length <= maxLen) return first;
  return maxLen >= 24 ? first.slice(0, maxLen - 3) + "..." : "";
}

/**
 * 收集可见编辑器与已打开文档中的同语言邻接文件签名（最多 3 份，总预算 ≤ 500 字符）。
 * 使用独立缓存 neighborOutlineCache，不覆盖当前活动文件的 state.outlineCache。
 */
function normalizeNeighborUriKey(uriStr) {
  const raw = String(uriStr || "");
  if (!raw) return "";
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {}
  const slashNorm = decoded.replace(/\\/g, "/");
  return process.platform === "win32" ? slashNorm.toLowerCase() : slashNorm;
}

function extractNeighborOutline(document, opts = null) {
  if (!document || !document.uri || typeof document.uri.toString !== "function") return "";
  const curUri = document.uri.toString();
  const curKey = normalizeNeighborUriKey(curUri);
  const curLang = document.languageId;
  if (!curLang) return "";

  const extraNeighbors = opts && Array.isArray(opts.extraNeighbors) ? opts.extraNeighbors : null;
  const hasExtras = Boolean(extraNeighbors && extraNeighbors.length > 0);

  const seen = new Set([curKey]);
  const candidateMap = new Map();
  const candidates = [];
  let openCount = 0;

  const pushCandidate = (doc, score) => {
    if (!doc || !doc.uri || typeof doc.uri.toString !== "function") return;
    if (typeof doc.getText !== "function") return;
    const uri = doc.uri.toString();
    const key = normalizeNeighborUriKey(uri);
    if (!key || seen.has(key)) return;
    seen.add(key);
    const scheme = getDocUriScheme(doc, uri);
    if (scheme && scheme !== "file" && scheme !== "untitled") return;
    if (!isCompatibleNeighborLang(curLang, doc.languageId)) return;
    const entry = { doc, uri, key, name: getDocFilename(doc), languageId: doc.languageId, score, isOpen: true };
    candidateMap.set(key, entry);
    candidates.push(entry);
    openCount++;
  };

  const visible = vscode.window && Array.isArray(vscode.window.visibleTextEditors)
    ? vscode.window.visibleTextEditors
    : [];
  for (const ed of visible) {
    if (openCount >= NEIGHBOR_SCAN_CAP) break;
    pushCandidate(ed && ed.document, 45);
  }

  const openDocs = vscode.workspace && Array.isArray(vscode.workspace.textDocuments)
    ? vscode.workspace.textDocuments
    : [];
  for (const doc of openDocs) {
    if (openCount >= NEIGHBOR_SCAN_CAP) break;
    pushCandidate(doc, 40);
  }

  if (hasExtras) {
    for (const extra of extraNeighbors) {
      if (!extra || !extra.uri) continue;
      const uri = typeof extra.uri === "string"
        ? extra.uri
        : (typeof extra.uri.toString === "function" ? extra.uri.toString() : "");
      const key = normalizeNeighborUriKey(uri);
      if (!uri || !key || key === curKey) continue;
      const scheme = getDocUriScheme(null, uri);
      if (scheme && scheme !== "file" && scheme !== "untitled") continue;
      const extraLang = extra.languageId || "";
      if (!isCompatibleNeighborLang(curLang, extraLang)) continue;
      const extraScore = typeof extra.score === "number" && Number.isFinite(extra.score) ? extra.score : 0;

      if (candidateMap.has(key)) {
        const existing = candidateMap.get(key);
        existing.score = Math.max(existing.score, extraScore);
      } else {
        if (typeof extra.text !== "string" || !extra.text) continue;
        const fileName = extra.fileName || getDocFilename({ uri: { toString: () => uri, fsPath: "" } });
        const normLang = normalizeLanguageId(extraLang) || extraLang;
        const entry = {
          doc: null,
          uri,
          key,
          name: fileName,
          languageId: normLang,
          rawText: extra.text,
          score: extraScore,
          isOpen: false,
        };
        candidateMap.set(key, entry);
        candidates.push(entry);
      }
    }
    candidates.sort((a, b) => b.score - a.score);
  }

  const entries = [];
  for (const cand of candidates) {
    const sigs = cand.isOpen
      ? getCachedNeighborOutlineText(cand.doc, cand.uri)
      : extractOutlineFast(cand.rawText, cand.languageId);
    if (!sigs) continue;
    entries.push({ name: cand.name, sigs });
    if (entries.length >= NEIGHBOR_OUTLINE_MAX_DOCS) break;
  }
  if (entries.length === 0) return "";

  const cmt = commentPrefix(curLang);
  const totalFullLen = entries.reduce(
    (sum, e) => sum + `${cmt} 相关文件: ${e.name}: ${e.sigs}\n`.length,
    0
  );
  let out = "";
  let used = 0;
  for (let i = 0; i < entries.length; i++) {
    const prefix = `${cmt} 相关文件: ${entries[i].name}: `;
    const remaining = NEIGHBOR_OUTLINE_BUDGET - used;
    const leftCount = entries.length - i;
    const maxLineChars =
      totalFullLen <= NEIGHBOR_OUTLINE_BUDGET || leftCount <= 1
        ? remaining
        : Math.min(remaining, Math.max(prefix.length + 40, Math.floor(remaining / leftCount)));
    const maxSigsLen = maxLineChars - prefix.length - 1;
    if (maxSigsLen <= 0) break;
    const fitted = trimOutlineToBudget(entries[i].sigs, maxSigsLen);
    if (!fitted) continue;
    const line = `${prefix}${fitted}\n`;
    out += line;
    used += line.length;
  }
  return out;
}

// ── 最近编辑追踪 ────────────────────────────────────────────────────────

function trackEdit(document, contentChanges) {
  if (!document || !contentChanges || contentChanges.length === 0) return;
  if (typeof document.lineAt !== "function") return; // mock 部分事件无完整文档
  if (!isEditableCodeDocument(document)) return;
  const uri = document.uri.toString();
  if (state.activeTransformEditors && state.activeTransformEditors.has(uri)) return;
  const filename = document.uri.fsPath
    ? path.basename(document.uri.fsPath)
    : uri.split("/").pop();
  const edits = state.recentEdits;
  for (const change of contentChanges) {
    const line = change.range?.start?.line;
    if (line === undefined) continue; // 无法定位的编辑不追踪
    // 快照改动后的整行（比 diff 片段可读，模型看得懂上下文）
    const lineText = safeLineAt(document, line).text.trim();
    if (!lineText) continue;
    // 同行的打字爆发只留最新快照（5 次按键 = 1 条记录）
    const last = edits[edits.length - 1];
    if (last && last.uri === uri && last.line === line) {
      last.text = lineText;
      last.ts = Date.now();
    } else {
      edits.push({ uri, filename, line, text: lineText, ts: Date.now() });
      if (edits.length > RECENT_EDITS_MAX) edits.shift();
    }
  }
}

function formatRecentEdits(document, position) {
  const now = Date.now();
  const curUri = document.uri.toString();
  // 排除光标±1行的编辑——那部分内容已经在 prefix 里了，重复注入浪费 token
  // 最近编辑的价值在于 prefix 窗口看不到的地方：其他文件、同文件远处
  const fresh = state.recentEdits.filter((e) =>
    now - e.ts < RECENT_EDITS_TTL_MS &&
    !(e.uri === curUri && Math.abs(e.line - position.line) <= 1)
  );
  if (fresh.length === 0) return "";
  const cmt = commentPrefix(document.languageId);
  const out = [];
  let used = 0;
  for (let i = fresh.length - 1; i >= 0 && out.length < 5; i--) {
    const e = fresh[i];
    const entry = `${cmt}   ${e.filename}:${e.line + 1}: ${e.text}`;
    if (used + entry.length > RECENT_EDITS_BUDGET) break;
    out.unshift(entry);
    used += entry.length;
  }
  return out.length ? `${cmt} 最近编辑:\n${out.join("\n")}\n` : "";
}

// ── 注释识别与 Comment-to-Code 检测 ─────────────────────────────────────
// (`isCommentLine` & `findBlockCommentStart` shared from ./constants, re-exported below)

// 文档字符串开头("""xxx / '''xxx); 仅限 Python (避免与 Java 文本块闭合 """; 冲突)
function isDocstringOpen(s, languageId) {
  if (languageId !== "python") return false;
  const t = String(s || "").trim();
  if (!(t.startsWith('"""') || t.startsWith("'''"))) return false;
  return t.length > 3;
}

/** Walks upward across attached annotations/attributes to locate the preceding comment start line, or -1. */
function findPrecedingCommentLine(document, line) {
  if (line <= 0) return -1;
  const lang = document.languageId;
  let idx = line - 1;
  while (
    idx > 0 &&
    (RE_ANNOTATION_LINE.test(safeLineAt(document, idx).text) ||
      (lang === "rust" && RE_RUST_ATTR_LINE.test(safeLineAt(document, idx).text)))
  ) {
    idx--;
  }
  const prev = safeLineAt(document, idx).text;
  if (isCommentLine(prev, lang) || isDocstringOpen(prev, lang)) return idx;
  return findBlockCommentStart((k) => safeLineAt(document, k).text, idx);
}

/** Returns leading whitespace of the comment preceding an empty line, or "" if none. */
function getPrecedingCommentIndent(document, position) {
  if (!position || position.line <= 0) return "";
  if (safeLineAt(document, position.line).text.trim() !== "") return "";
  const commentLineIdx = findPrecedingCommentLine(document, position.line);
  if (commentLineIdx < 0) return "";
  return (safeLineAt(document, commentLineIdx).text.match(/^[ \t]*/) || [""])[0];
}

function isCommentBlock(document, position) {
  const cfg = config();
  if (!cfg.get("commentToCode")) return false;
  if (!resolveEffectiveMultiLine(cfg).multiLine) return false;
  if (isInsideJavaTextBlock(document, position)) return false;

  const lang = document.languageId;
  const line = safeLineAt(document, position.line).text;
  const trimmed = line.slice(0, position.character).trim();

  // 注释后空行(含仅缩进的行, 以及中间隔了 @Annotation / Rust #[attr] 的情况) → 触发
  if (trimmed.length === 0) {
    return findPrecedingCommentLine(document, position.line) >= 0;
  }

  // 注释行上 → 生成下一行
  return isCommentLine(trimmed, lang);
}

// ── KV-Cache 最优头部构造 & 前缀边界对齐 ──────────────────────────────────

function buildHeaderParts(document, position, opts = null) {
  const filename = getDocFilename(document);
  const cmt = commentPrefix(document.languageId);
  const fileLine = `${cmt} ${filename}\n`;

  // 静态元信息优先于动态信息，最大化 DeepSeek KV-Cache 前缀命中率
  const outline = getCachedOutline(document);
  const neighborOutline = extractNeighborOutline(document, opts);
  const staticMeta =
    (outline ? `${cmt} 符号: ${outline}\n` : "") +
    neighborOutline;

  let dynamicPart = "";
  if (position) {
    const scope = findScopeChain(document, position);
    if (scope.length > 0) dynamicPart += `${cmt} 作用域: ${scope.join(" > ")}\n`;
    dynamicPart += formatRecentEdits(document, position);
  }

  return { fileLine, staticMeta, dynamicPart };
}

function buildContextHeader(document, position, effectiveImports = "", opts = null) {
  const { fileLine, staticMeta, dynamicPart } = buildHeaderParts(document, position, opts);
  return fileLine + effectiveImports + staticMeta + dynamicPart;
}

function isAttachedHeaderLine(trimmed, languageId) {
  if (RE_ANNOTATION_LINE.test(trimmed) || trimmed.startsWith("//")) return true;
  if (languageId === "rust" && RE_RUST_ATTR_LINE.test(trimmed)) return true;
  if (languageId === "csharp" && RE_CSHARP_ATTR_LINE.test(trimmed)) return true;
  return false;
}

function walkLeadingHeaderLines(lines, sigLine, languageId) {
  let winStart = sigLine;
  let inCmt = false;
  while (winStart > 0) {
    const prev = lines[winStart - 1].replace(/\r$/, "").trim();
    if (inCmt) {
      winStart--;
      if (prev.includes("/*")) inCmt = false;
      continue;
    }
    if (isAttachedHeaderLine(prev, languageId)) {
      winStart--;
      continue;
    }
    if (prev.endsWith("*/")) {
      const openSame = prev.lastIndexOf("/*");
      if (openSame >= 0) {
        if (prev.slice(0, openSame).trim() !== "") break;
        winStart--;
        continue;
      }
      winStart--;
      inCmt = true;
      continue;
    }
    break;
  }
  return inCmt ? sigLine : winStart;
}

function findPrefixBoundary(text, offset, maxChars, languageId) {
  const rawStart = Math.max(0, offset - maxChars);
  const before = text.slice(0, offset);
  const lines = before.split("\n");
  const lineStarts = new Array(lines.length);
  let acc = 0;
  for (let i = 0; i < lines.length; i++) {
    lineStarts[i] = acc;
    acc += lines[i].length + 1;
  }
  const snapLineStart = (pos) => {
    if (pos <= 0 || before[pos - 1] === "\n") return pos;
    const nextNl = before.indexOf("\n", pos);
    return (nextNl >= 0 && nextNl + 1 < offset) ? nextNl + 1 : pos;
  };

  if (languageId === "java") {
    let depth = 0;
    let minDepth = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      const rawLine = lines[i].replace(/\r$/, "");
      const t = rawLine.trim();
      if (!t || t.startsWith("//") || t.startsWith("/*") || t.startsWith("*")) continue;
      const { braceDelta } = scanJavaLineBraces(rawLine);
      depth -= braceDelta;
      if (depth < minDepth) {
        minDepth = depth;
        if (t.includes("{") && !t.endsWith(";")) {
          let sigLine = i;
          let joined = t;
          let decl = parseJavaDeclHeader(joined);
          if (!decl) {
            for (let j = i - 1; j >= 0 && j >= i - 12; j--) {
              const pt = lines[j].replace(/\r$/, "").trim();
              if (!pt || pt.startsWith("//") || pt.startsWith("/*") || pt.startsWith("*")) continue;
              joined = pt + " " + joined;
              decl = parseJavaDeclHeader(joined);
              if (decl && decl.opensBlock) { sigLine = j; break; }
              if (pt.includes(";") || pt.includes("{") || pt.includes("}")) break;
            }
          }
          if (decl && decl.opensBlock && (decl.kind === "type" || decl.kind === "method" || decl.kind === "ctor")) {
            const winStart = walkLeadingHeaderLines(lines, sigLine, languageId);
            if (lineStarts[winStart] >= rawStart) return lineStarts[winStart];
            if (lineStarts[sigLine] >= rawStart) return lineStarts[sigLine];
            return snapLineStart(rawStart);
          }
        }
      }
    }
    return snapLineStart(rawStart);
  }

  if (BRACE_LANGS.has(languageId)) {
    const { lineMetrics } = scanCodeBrackets(before, languageId);
    let depth = 0;
    let minDepth = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lineStarts[i] < rawStart) break;
      const delta = lineMetrics[i] ? lineMetrics[i].braceDelta : 0;
      depth -= delta;
      if (depth < minDepth) {
        minDepth = depth;
        const rawLine = lines[i].replace(/\r$/, "");
        const t = stripInlineCommentsOutsideStrings(rawLine.trim()).trim();
        if (t.includes("{") && !t.endsWith(";")) {
          let sigLine = i;
          let joined = t;
          let parsed = parseBraceScopeHeader(joined, languageId);
          if (!parsed || /^(?:\)|:|->|=>|where\b)/.test(t)) {
            let accJoin = t;
            for (let j = i - 1; j >= 0 && j >= i - 12; j--) {
              const pt = stripInlineCommentsOutsideStrings(lines[j].replace(/\r$/, "").trim()).trim();
              if (!pt) continue;
              if (pt.endsWith(";") || pt.endsWith("}") || pt.endsWith("{")) break;
              accJoin = pt + " " + accJoin;
              const p = parseBraceScopeHeader(accJoin, languageId);
              if (p) {
                parsed = p;
                sigLine = j;
                break;
              }
            }
          }
          if (parsed) {
            const winStart = walkLeadingHeaderLines(lines, sigLine, languageId);
            if (lineStarts[winStart] >= rawStart) return lineStarts[winStart];
            if (lineStarts[sigLine] >= rawStart) return lineStarts[sigLine];
            return snapLineStart(rawStart);
          }
        }
      }
    }
    return snapLineStart(rawStart);
  }

  for (let i = lines.length - 1; i >= 0; i--) {
    if (RE_FUNC_START.test(lines[i].replace(/\r$/, "").trim())) {
      const pos = lineStarts[i];
      if (pos >= rawStart) return pos;
      return snapLineStart(rawStart);
    }
  }
  return snapLineStart(rawStart);
}

function resolveContextLimit(cfg, key, fallback, overrideVal) {
  if (typeof overrideVal === "number" && Number.isFinite(overrideVal) && overrideVal >= 0) {
    return overrideVal;
  }
  const raw = cfg && typeof cfg.get === "function" ? cfg.get(key) : undefined;
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : fallback;
}

function buildFIM(document, position, opts = null) {
  const cfg = config();
  const full = document.getText();
  const offset = document.offsetAt(position);

  const { fileLine, staticMeta, dynamicPart } = buildHeaderParts(document, position, opts);
  const imports = getCachedImports(document);

  const cfgMaxPrefix = resolveContextLimit(cfg, "maxPrefixChars", 8000, opts && opts.maxPrefixChars);
  const cfgMaxSuffix = resolveContextLimit(cfg, "maxSuffixChars", 2500, opts && opts.maxSuffixChars);
  const wholeMax = resolveContextLimit(cfg, "wholeFileMaxChars", 12000, opts && opts.wholeFileMaxChars);

  // Single-line: only need current-line context (token efficiency)
  const { multiLine } = resolveEffectiveMultiLine(cfg);
  let maxPrefix = multiLine ? cfgMaxPrefix : Math.min(cfgMaxPrefix, 800);
  let maxSuffix = multiLine ? cfgMaxSuffix : Math.min(cfgMaxSuffix, 200);

  // 全文件模式: 小文件整篇喂给模型, 不截断; 单行模式保持 800/200 小窗口(快优先)
  const wholeFile = multiLine && wholeMax > 0 && full.length <= wholeMax;
  const overhead = fileLine.length + (wholeFile ? 0 : imports.length) + staticMeta.length + dynamicPart.length;
  if (wholeFile) {
    maxPrefix = overhead + offset;        // header + 光标前全量
    maxSuffix = full.length - offset;     // 光标后全量
  }

  const prefixStart = wholeFile ? 0 : findPrefixBoundary(full, offset, Math.max(200, maxPrefix - overhead), document.languageId);
  const rawPrefix = full.slice(prefixStart, offset);
  const effectiveImports = (wholeFile || prefixStart === 0) ? "" : imports;
  // KV-Cache 最优顺序: 文件名 -> imports -> 符号大纲 -> 邻接文件 -> 作用域 -> 最近编辑 -> rawPrefix
  const prefix = (fileLine + effectiveImports + staticMeta + dynamicPart + rawPrefix).slice(-maxPrefix);
  const suffix = full.slice(offset, offset + maxSuffix);

  return { prompt: prefix, suffix: suffix };
}

module.exports = {
  shouldSkip,
  extractImportsFast,
  getCachedImports,
  findScopeChain,
  getCachedOutline,
  isCompatibleNeighborLang,
  extractNeighborOutline,
  trackEdit,
  formatRecentEdits,
  isCommentLine,
  isDocstringOpen,
  findBlockCommentStart,
  findPrecedingCommentLine,
  getPrecedingCommentIndent,
  isCommentBlock,
  buildContextHeader,
  findPrefixBoundary,
  buildFIM,
};
