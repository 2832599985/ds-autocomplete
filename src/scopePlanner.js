"use strict";

// ══════════════════════════════════════════════════════════════════════
// Completion scope planner: classifies cursor context into an appropriate
// completion granularity, drives scope-aware SSE stream early stopping,
// and enforces post-processing truncation boundaries.
// Layering: depends ONLY on ./constants and ./lexer.
// ══════════════════════════════════════════════════════════════════════

const {
  C_FAMILY_LANGS,
  BRACE_LANGS,
  HASH_COMMENT_LANGS,
  SLASH_LINE_EXTRA_LANGS,
  SLASH_BLOCK_EXTRA_LANGS,
  DASH_COMMENT_LANGS,
  RE_ANNOTATION_LINE,
  RE_PY_BLOCK_LINE,
  RE_INCOMPLETE_TAIL,
  normalizeLanguageId,
  isCommentLine,
  findBlockCommentStart,
  indentWidth,
} = require("./constants");
const {
  scanCodeBrackets,
  analyzeCursorBraceContext,
  stripTrailingLineComment,
} = require("./lexer");

const CompletionGranularity = Object.freeze({
  INLINE_STATEMENT: "INLINE_STATEMENT",
  SINGLE_LINE: "SINGLE_LINE",
  SHORT_STATEMENT: "SHORT_STATEMENT",
  SINGLE_BLOCK: "SINGLE_BLOCK",
  FULL_BLOCK: "FULL_BLOCK",
});

// Languages whose completed statements reliably end with ';' (unlike JS/TS/Rust/Python)
const SCOPE_SEMICOLON_LANGS = new Set(["java", "c", "cpp", "csharp", "php", "dart"]);
const INDENT_SUITE_LANGS = new Set(["python", "nim", "coffeescript"]);

const TYPE_CONTAINER_DECL = new RegExp(
  "^(?:" +
    "(?:(?:export(?:\\s+default)?|declare|pub(?:\\s*\\([^)]*\\))?|public|protected|private|internal|static|final|abstract|sealed|non-sealed|strictfp|open|data|inner|value|annotation|expect|actual|partial|readonly|ref|unsafe|new|file|case|implicit|opaque|extern(?:\\s+\"[^\"]*\")?|template\\s*<[^>]*>|typedef)\\s+)*" +
    "(?:@interface|(?:class|interface|enum(?:\\s+(?:class|struct))?|record(?:\\s+(?:class|struct))?|struct|trait|union|namespace|module|protocol|extension|actor|contract|library|mixin)\\s+[A-Za-z_$`][\\w$`]*|export\\s+default\\s+class\\b)" +
    "|type\\s+[A-Za-z_]\\w*(?:\\[[^\\]]*\\])?\\s+(?:struct|interface)\\b" +
    "|(?:pub(?:\\s*\\([^)]*\\))?\\s+)?(?:unsafe\\s+)?(?:impl(?:\\s*<|\\s+[A-Za-z_:])|mod\\s+[A-Za-z_]\\w*)" +
    ")"
);
const KOTLIN_OBJECT_CONTAINER_DECL = /^(?:(?:(?:public|private|protected|internal|open|final|abstract|sealed|data|inner|value|expect|actual)\s+)*(?:companion\s+)?object(?:\s+[A-Za-z_`][\w`]*|\s*:|\s*$)|(?:(?:val|var)\s+[A-Za-z_`][\w`]*(?:\s*:[^=]+)?\s*=\s*|return\s+)object(?:\s*:.*|\s*$))/;
const SWITCH_HEADER = /^(?:switch\b(?:\s*\(|\s*$|\s+(?!:).+)|(?:(?:val|var|let|const|return)\b[^=]*=\s*|return\s+)?(?:when|match)\b(?!\s*[!=<>]=)(?:\s*\(|\s*$|\s+\S.*)|select\s*$)/;
const DOUBLE_BLANK_LINE_END = /\n[ \t]*\n[ \t]*$/;
const NON_EXEC_CONTINUATION_END = /(?:,|\(|\[|\{|->|=>|:)$/;
const CONT_CLAUSE_START = /^(?:else|elif|except|catch|finally|while)\b/;
const BLOCK_COMMENT_SINGLE_LINE = /^\/\*.*\*\/\s*$/;
const RE_FOR_KEYWORD = /\bfor\b/g;
const RE_FOR_KW_STRIP = /\bfor\s*\(/g;
const RE_DIRECTIVE_LINE = /^(?:package|import|from|using\s+(?:namespace\b|[A-Za-z_])|global\s+using\b|(?:pub(?:\s*\([^)]*\))?\s+)?use\s+|extern\s+crate\b)|^#\s*(?:include|define|undef|pragma|if|ifdef|ifndef|elif|else|endif|region|endregion|nullable)\b/;
const RE_RUST_ATTR_LINE = /^\s*#!?\s*\[[^\]]*\]\s*$/;
const RE_CSHARP_ATTR_LINE = /^\s*\[[^\]\n]+\]\s*$/;
const RE_PY_MEMBER_HEAD = /^\s*(?:(?:async\s+)?def|class)\s+[A-Za-z_]\w*/;
const RE_LEADING_AT_ANN = /^@[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*/;

const ENTRY_POINT_MAIN_LANGS = new Set([
  "java",
  "kotlin",
  "csharp",
  "go",
  "rust",
  "c",
  "cpp",
  "python",
]);
const SUPPRESS_MAIN_HINT =
  "Note: this file already defines a main() entry point; do NOT generate another main() method here — suggest a field, constructor, or helper method appropriate for this class instead.";
const RE_MAIN_SUBSTR_WORD = /\b(?:main|Main)\b|__main__/;
const RE_EXPLICIT_MAIN_INTENT =
  /\bmain\b|\bvoid\s+m\w*|\bfun\s+m\w*|\bfunc\s+m\w*|\bfn\s+m\w*|\bMain\b|__name__/;
const RE_PSVM_INTENT = /\bpsvm\b/i;
const RE_MAIN_COMMENT_INTENT = /\bmain\b|主方法|入口/i;

const RE_JAVA_STATIC_MAIN =
  /^(?:(?:public|protected|private|final|strictfp|synchronized)\s+)*static\s+(?:(?:public|protected|private|final|strictfp|synchronized)\s+)*void\s+main\s*\(/;
const RE_JAVA_INSTANCE_MAIN =
  /^(?:(?:public|protected|private|final|strictfp|synchronized)\s+)*void\s+main\s*\(\s*(?:(?:final\s+)?String(?:\s*(?:\[\s*\]|\.\.\.)\s*[A-Za-z_$][\w$]*|\s+[A-Za-z_$][\w$]*\s*\[\s*\]))?\s*\)/;
const RE_KOTLIN_MAIN =
  /^(?:(?:public|private|internal)\s+)?(?:suspend\s+)?fun\s+main\s*\(/;
const RE_CSHARP_MAIN =
  /^(?:(?:public|private|internal|protected|async)\s+)*static\s+(?:(?:public|protected|private|internal|async)\s+)*(?:void|int|Task(?:\s*<\s*int\s*>)?)\s+Main\s*\(/;
const RE_GO_MAIN = /^func\s+main\s*\(\s*\)/;
const RE_RUST_MAIN = /^(?:pub(?:\s*\([^)]*\))?\s+)?(?:async\s+)?fn\s+main\s*\(\s*\)/;
const RE_C_MAIN = /^(?:int|void)\s+main\s*\(/;
const RE_PYTHON_MAIN = /^if\s+(?:\(\s*)?__name__\s*==\s*['"]__main__['"](?:\s*\))?\s*:/;

function leadingWhitespace(line) {
  const m = String(line || "").match(/^[ \t]*/);
  return m ? m[0] : "";
}

function normalizeTextLF(text) {
  const s = String(text || "");
  return s.includes("\r") ? s.replace(/\r\n/g, "\n").replace(/\r/g, "\n") : s;
}

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

function buildSnapshot(opts = {}) {
  const lang = normalizeLanguageId(
    opts.languageId || (opts.document && opts.document.languageId) || (opts.fileName ? opts.fileName.split(".").pop() : "")
  );

  if (opts.document && typeof opts.document.getText === "function" && typeof opts.document.lineAt === "function") {
    const doc = opts.document;
    const rawPos = opts.position || {
      line: typeof opts.cursorLine === "number" ? opts.cursorLine : 0,
      character: typeof opts.cursorChar === "number" ? opts.cursorChar : 0,
    };
    const normalizedText = normalizeTextLF(doc.getText());
    const lines = normalizedText.split("\n");
    const line = clamp(rawPos.line || 0, 0, Math.max(0, lines.length - 1));
    const lineText = lines[line] || "";
    const character = clamp(rawPos.character || 0, 0, lineText.length);
    let caretOffset = 0;
    for (let i = 0; i < line; i++) caretOffset += lines[i].length + 1;
    caretOffset += character;
    return {
      document: doc,
      normalizedText,
      lines,
      lineCount: lines.length,
      languageId: doc.languageId || lang,
      normLang: lang,
      line,
      character,
      caretOffset,
      lineAt: (idx) => (idx >= 0 && idx < lines.length ? lines[idx] : ""),
      offsetAt: (p) => {
        const ln = clamp((p && p.line) || 0, 0, Math.max(0, lines.length - 1));
        const ch = clamp((p && p.character) || 0, 0, (lines[ln] || "").length);
        let off = 0;
        for (let i = 0; i < ln; i++) off += lines[i].length + 1;
        return off + ch;
      },
      position: { line, character },
    };
  }

  let docText = typeof opts.documentText === "string" ? opts.documentText : "";
  if (!docText && typeof opts.beforeOnLine === "string") {
    docText = opts.beforeOnLine + (typeof opts.afterOnLine === "string" ? opts.afterOnLine : "");
  }
  const normalizedText = normalizeTextLF(docText);
  const lines = normalizedText.split("\n");
  const line = clamp(typeof opts.cursorLine === "number" ? opts.cursorLine : 0, 0, Math.max(0, lines.length - 1));
  const curLineText = lines[line] || "";
  const character = clamp(
    typeof opts.cursorChar === "number" ? opts.cursorChar : curLineText.length,
    0,
    curLineText.length
  );
  let caretOffset = 0;
  for (let i = 0; i < line; i++) caretOffset += lines[i].length + 1;
  caretOffset += character;

  const offsetAt = (p) => {
    const ln = clamp((p && p.line) || 0, 0, Math.max(0, lines.length - 1));
    const ch = clamp((p && p.character) || 0, 0, (lines[ln] || "").length);
    let off = 0;
    for (let i = 0; i < ln; i++) off += lines[i].length + 1;
    return off + ch;
  };

  const mockDoc = {
    languageId: lang,
    lineCount: lines.length,
    getText: (range) => {
      if (!range || !range.start || !range.end) return normalizedText;
      const startOff = offsetAt(range.start);
      const endOff = offsetAt(range.end);
      return normalizedText.slice(Math.max(0, startOff), Math.max(startOff, endOff));
    },
    lineAt: (idx) => ({ text: idx >= 0 && idx < lines.length ? lines[idx] : "" }),
    offsetAt,
    positionAt: (offset) => {
      const clamped = clamp(offset || 0, 0, normalizedText.length);
      let off = 0;
      for (let ln = 0; ln < lines.length; ln++) {
        const lineLen = lines[ln].length;
        if (clamped <= off + lineLen || ln === lines.length - 1) {
          return { line: ln, character: clamp(clamped - off, 0, lineLen) };
        }
        off += lineLen + 1;
      }
      return { line: 0, character: 0 };
    },
  };

  return {
    document: mockDoc,
    normalizedText,
    lines,
    lineCount: lines.length,
    languageId: lang,
    normLang: lang,
    line,
    character,
    caretOffset,
    lineAt: (idx) => (idx >= 0 && idx < lines.length ? lines[idx] : ""),
    offsetAt: mockDoc.offsetAt,
    position: { line, character },
  };
}

function stripCommentsAndStringsForForCheck(text, normLang) {
  let out = "";
  const n = text.length;
  let i = 0;
  let inBlock = false;
  let inQuote = null;
  const isSlashLang =
    C_FAMILY_LANGS.has(normLang) || SLASH_LINE_EXTRA_LANGS.has(normLang) || !normLang;

  while (i < n) {
    const c = text[i];
    if (inBlock) {
      if (c === "*" && i + 1 < n && text[i + 1] === "/") {
        inBlock = false;
        i += 2;
        out += " ";
      } else {
        if (c === "\n") out += "\n";
        i++;
      }
      continue;
    }
    if (inQuote) {
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === inQuote || (c === "\n" && inQuote !== "`")) {
        inQuote = null;
        out += " ";
      }
      i++;
      continue;
    }
    if (isSlashLang && c === "/" && i + 1 < n && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (isSlashLang && c === "/" && i + 1 < n && text[i + 1] === "*") {
      inBlock = true;
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      inQuote = c;
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** Counts open paren depth inside an active `for (...)` header directly before the caret. */
function computeForHeaderParenDepthBeforeCaret(prefix, normLang) {
  if (!C_FAMILY_LANGS.has(normLang) && !BRACE_LANGS.has(normLang)) return 0;
  const tailStart = Math.max(0, prefix.length - 1200);
  const tail = prefix.slice(tailStart);
  const scan = scanCodeBrackets(tail, normLang);
  if (scan.parenDelta <= 0) return 0;

  const codeOnly = stripCommentsAndStringsForForCheck(tail, normLang);
  let depth = 0;
  let lastBoundary = 0;
  for (let idx = 0; idx < codeOnly.length; idx++) {
    const ch = codeOnly[idx];
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if ((ch === "{" || ch === "}" || ch === ";") && depth === 0) {
      lastBoundary = idx + 1;
    }
  }
  const stmt = codeOnly.slice(lastBoundary);
  RE_FOR_KW_STRIP.lastIndex = 0;
  let lastMatch = null;
  let m;
  while ((m = RE_FOR_KW_STRIP.exec(stmt)) !== null) {
    lastMatch = m;
  }
  if (!lastMatch) return 0;
  const openIdx = stmt.indexOf("(", lastMatch.index);
  if (openIdx < 0) return 0;
  if (stmt.slice(lastMatch.index + 3, openIdx).trim() !== "") return 0;
  let forParen = 0;
  for (let idx = openIdx; idx < stmt.length; idx++) {
    if (stmt[idx] === "(") forParen++;
    else if (stmt[idx] === ")") forParen--;
  }
  return Math.max(0, forParen);
}

function isRustCharLiteral(s, quoteIdx) {
  const next1 = s[quoteIdx + 1];
  if (next1 === undefined) return false;
  const next2 = s[quoteIdx + 2];
  return next1 === "\\" || (next2 === "'" && next1 !== "'" && next1 !== "\n");
}

function stripLeadingDecoratorsForHeader(s, normLang) {
  let cur = String(s || "").trimStart();
  while (cur.length > 0) {
    if (cur.startsWith("@")) {
      const m = cur.match(RE_LEADING_AT_ANN);
      if (!m || m[0] === "@interface") break;
      let i = m[0].length;
      while (i < cur.length && /\s/.test(cur[i])) i++;
      if (i < cur.length && cur[i] === "(") {
        let depth = 0;
        let q = null;
        while (i < cur.length) {
          const ch = cur[i];
          if (q) {
            if (ch === "\\") {
              i += 2;
              continue;
            }
            if (ch === q) q = null;
          } else {
            if (ch === '"' || ch === "'") q = ch;
            else if (ch === "(") depth++;
            else if (ch === ")") {
              depth--;
              i++;
              if (depth === 0) break;
              continue;
            }
          }
          i++;
        }
        if (depth !== 0) break;
      }
      cur = cur.slice(Math.min(i, cur.length)).trimStart();
      continue;
    }
    if ((normLang === "rust" && cur.startsWith("#[")) || (normLang === "csharp" && cur.startsWith("["))) {
      const close = cur.indexOf("]");
      if (close < 0) break;
      cur = cur.slice(close + 1).trimStart();
      continue;
    }
    break;
  }
  return cur;
}

function collectOpenBraceHeader(snap, innerOpen, normLang) {
  const openLine = clamp(innerOpen.line || 0, 0, Math.max(0, snap.lineCount - 1));
  const openLineText = snap.lineAt(openLine);
  const openCol = clamp(innerOpen.col || 0, 0, openLineText.length);
  const openOffset = snap.offsetAt({ line: openLine, character: openCol });
  const minLine = Math.max(0, openLine - 7);
  const minOffset = snap.offsetAt({ line: minLine, character: 0 });
  const full = snap.normalizedText.slice(0, clamp(openOffset, 0, snap.normalizedText.length));

  const isRust = normLang === "rust";
  const isCpp = normLang === "c" || normLang === "cpp";
  const isCsharp = normLang === "csharp";
  const isGo = normLang === "go";
  const isJsTs =
    normLang === "javascript" ||
    normLang === "typescript" ||
    normLang === "javascriptreact" ||
    normLang === "typescriptreact";
  const isTripleRaw = normLang === "kotlin" || normLang === "scala" || isCsharp;
  const isTripleEscaped =
    normLang === "java" || normLang === "groovy" || normLang === "swift" || normLang === "dart";
  const isSlashLine =
    C_FAMILY_LANGS.has(normLang) || SLASH_LINE_EXTRA_LANGS.has(normLang) || !normLang;
  const isSlashBlock =
    C_FAMILY_LANGS.has(normLang) || SLASH_BLOCK_EXTRA_LANGS.has(normLang) || !normLang;
  const isHashLang = HASH_COMMENT_LANGS.has(normLang);

  let buf = "";
  let inBlockComment = false;
  let inLineComment = false;
  let inTextBlock = false;
  let rawCloseDelim = "";
  let inCsharpVerbatim = false;
  let inTemplate = false;
  const templateBraceStack = [];
  let inQuote = null;
  let escapeNext = false;
  let parenDepth = 0;

  function emitChar(ch, idx) {
    if (idx >= minOffset) buf += ch;
  }

  const n = full.length;
  let i = 0;
  while (i < n) {
    const c = full[i];
    if (inLineComment) {
      if (c === "\n") {
        inLineComment = false;
        emitChar(" ", i);
      }
      i++;
      continue;
    }
    if (inBlockComment) {
      if (c === "*" && i + 1 < n && full[i + 1] === "/") {
        inBlockComment = false;
        emitChar(" ", i);
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (inTextBlock) {
      if (escapeNext) {
        escapeNext = false;
        i++;
        continue;
      }
      if (isTripleEscaped && c === "\\") {
        escapeNext = true;
        i++;
        continue;
      }
      if (full.startsWith('"""', i)) {
        inTextBlock = false;
        if (i >= minOffset) buf += '""';
        i += 3;
        continue;
      }
      i++;
      continue;
    }
    if (rawCloseDelim) {
      if (full.startsWith(rawCloseDelim, i)) {
        const dLen = rawCloseDelim.length;
        rawCloseDelim = "";
        if (i >= minOffset) buf += '""';
        i += dLen;
        continue;
      }
      i++;
      continue;
    }
    if (inCsharpVerbatim) {
      if (c === '"') {
        if (i + 1 < n && full[i + 1] === '"') {
          i += 2;
          continue;
        }
        inCsharpVerbatim = false;
        if (i >= minOffset) buf += '""';
      }
      i++;
      continue;
    }
    if (inTemplate) {
      if (escapeNext) {
        escapeNext = false;
        i++;
        continue;
      }
      if (c === "\\") {
        escapeNext = true;
        i++;
        continue;
      }
      if (c === "$" && i + 1 < n && full[i + 1] === "{") {
        inTemplate = false;
        templateBraceStack.push(0);
        emitChar(" ", i);
        i += 2;
        continue;
      }
      if (c === "`") {
        inTemplate = false;
        if (i >= minOffset) buf += '""';
      }
      i++;
      continue;
    }
    if (inQuote) {
      if (c === "\n" && !(isGo && inQuote === "`")) {
        if (!escapeNext) inQuote = null;
        escapeNext = false;
        emitChar(" ", i);
        i++;
        continue;
      }
      if (escapeNext) {
        escapeNext = false;
        i++;
        continue;
      }
      if (!(isGo && inQuote === "`") && c === "\\") {
        escapeNext = true;
        i++;
        continue;
      }
      if (c === inQuote) {
        inQuote = null;
        if (i >= minOffset) buf += '""';
      }
      i++;
      continue;
    }

    if (isSlashLine && c === "/" && i + 1 < n && full[i + 1] === "/") {
      inLineComment = true;
      i += 2;
      continue;
    }
    if (isSlashBlock && c === "/" && i + 1 < n && full[i + 1] === "*") {
      inBlockComment = true;
      i += 2;
      continue;
    }
    if (isHashLang && c === "#") {
      inLineComment = true;
      i++;
      continue;
    }
    if ((isTripleEscaped || isTripleRaw) && full.startsWith('"""', i)) {
      inTextBlock = true;
      i += 3;
      continue;
    }
    if (
      isRust &&
      (c === "r" || ((c === "b" || c === "c") && i + 1 < n && full[i + 1] === "r")) &&
      (i === 0 || !/[A-Za-z0-9_]/.test(full[i - 1]))
    ) {
      let j = c === "r" ? i + 1 : i + 2;
      let hashes = 0;
      while (j < n && full[j] === "#") {
        hashes++;
        j++;
      }
      if (j < n && full[j] === '"') {
        rawCloseDelim = '"' + "#".repeat(hashes);
        i = j + 1;
        continue;
      }
    }
    if (
      isCpp &&
      c === "R" &&
      i + 1 < n &&
      full[i + 1] === '"' &&
      (i === 0 || !/[A-Za-z0-9_]/.test(full[i - 1]))
    ) {
      const m = full.slice(i, Math.min(n, i + 32)).match(/^R"([^()\s\\]{0,16})\(/);
      if (m) {
        rawCloseDelim = ")" + m[1] + '"';
        i += m[0].length;
        continue;
      }
    }
    if (
      isCsharp &&
      ((c === "@" && i + 1 < n && full[i + 1] === '"') ||
        ((c === "$" || c === "@") &&
          i + 2 < n &&
          (full[i + 1] === "@" || full[i + 1] === "$") &&
          full[i + 2] === '"'))
    ) {
      inCsharpVerbatim = true;
      i += c === "@" && full[i + 1] === '"' ? 2 : 3;
      continue;
    }
    if (isJsTs && c === "`") {
      inTemplate = true;
      i++;
      continue;
    }
    if (c === '"' || (isGo && c === "`") || (c === "'" && !(isRust && !isRustCharLiteral(full, i)))) {
      inQuote = c;
      i++;
      continue;
    }

    if (c === "(") parenDepth++;
    else if (c === ")" && parenDepth > 0) parenDepth--;

    if (isJsTs && templateBraceStack.length > 0) {
      const top = templateBraceStack.length - 1;
      if (c === "{") {
        templateBraceStack[top]++;
      } else if (c === "}") {
        if (templateBraceStack[top] === 0) {
          templateBraceStack.pop();
          inTemplate = true;
          i++;
          continue;
        }
        templateBraceStack[top]--;
      }
    }

    if ((c === ";" || c === "{" || c === "}") && parenDepth === 0) {
      if (i >= minOffset) buf = "";
      i++;
      continue;
    }

    emitChar(c === "\n" || c === "\r" || c === "\t" ? " " : c, i);
    i++;
  }

  const collapsed = buf.replace(/\s+/g, " ").trim();
  return stripLeadingDecoratorsForHeader(collapsed, normLang);
}

function hasTopLevelEqualsOutsideAngles(header) {
  let angle = 0;
  let paren = 0;
  for (let i = 0; i < header.length; i++) {
    const c = header[i];
    if (c === "<") angle++;
    else if (c === ">" && angle > 0) angle--;
    else if (c === "(") paren++;
    else if (c === ")" && paren > 0) paren--;
    else if (c === "=" && angle === 0 && paren === 0) return true;
  }
  return false;
}

function hasExecutableLinesBetween(snap, startLineInclusive, endLineExclusive, normLang) {
  if (startLineInclusive >= endLineExclusive) return false;
  let inBlockComment = false;
  for (let ln = startLineInclusive; ln < endLineExclusive; ln++) {
    const raw = snap.lineAt(ln);
    const trim = raw.trim();
    if (!trim) continue;
    if (inBlockComment) {
      const closeIdx = trim.indexOf("*/");
      if (closeIdx < 0) continue;
      inBlockComment = false;
      if (!trim.slice(closeIdx + 2).trim()) continue;
    }
    if (trim.startsWith("/*")) {
      const closeIdx = trim.indexOf("*/", 2);
      if (closeIdx < 0) {
        inBlockComment = true;
        continue;
      }
      if (!trim.slice(closeIdx + 2).trim()) continue;
    }
    if (isCommentLine(raw, normLang)) continue;
    if (RE_ANNOTATION_LINE.test(raw)) continue;
    return true;
  }
  return false;
}

function analyzePythonLinesBeforeCaret(snap, caretLine) {
  const count = clamp(caretLine, 0, snap.lineCount);
  const result = [];
  let tripleDelim = "";
  for (let ln = 0; ln < count; ln++) {
    const raw = snap.lineAt(ln);
    const wasInTriple = Boolean(tripleDelim);
    let sb = "";
    let quote = "";
    let startedStandaloneTriple = false;
    let endedStandaloneTriple = false;
    let i = 0;
    while (i < raw.length) {
      const c = raw[i];
      if (tripleDelim) {
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (raw.startsWith(tripleDelim, i)) {
          tripleDelim = "";
          endedStandaloneTriple = true;
          i += 3;
          continue;
        }
        i++;
        continue;
      }
      if (quote) {
        sb += c;
        if (c === "\\") {
          if (i + 1 < raw.length) sb += raw[i + 1];
          i += 2;
          continue;
        }
        if (c === quote) quote = "";
        i++;
        continue;
      }
      if (c === "#") break;
      if (
        (c === "r" || c === "R" || c === "u" || c === "U" || c === "f" || c === "F") &&
        i + 3 < raw.length &&
        (raw.startsWith('"""', i + 1) || raw.startsWith("'''", i + 1)) &&
        !sb.trim()
      ) {
        tripleDelim = raw.slice(i + 1, i + 4);
        startedStandaloneTriple = true;
        i += 4;
        continue;
      }
      if ((c === '"' || c === "'") && raw.startsWith(c + c + c, i)) {
        tripleDelim = c + c + c;
        if (!sb.trim()) {
          startedStandaloneTriple = true;
        } else {
          sb += c + c;
        }
        i += 3;
        continue;
      }
      if (c === '"' || c === "'") {
        quote = c;
        sb += c;
        i++;
        continue;
      }
      sb += c;
      i++;
    }
    const codeTrim = sb.trim();
    const docOrCommentOnly =
      !codeTrim &&
      (wasInTriple ||
        startedStandaloneTriple ||
        endedStandaloneTriple ||
        !raw.trim() ||
        raw.trim().startsWith("#"));
    result.push({ codeTrim, isDocOrCommentOnly: docOrCommentOnly, endInTriple: Boolean(tripleDelim) });
  }
  return result;
}

function analyzeEnclosingScope(snap, normLang, braceCtx) {
  if (braceCtx && braceCtx.isBraceLang) {
    const prefixText = snap.normalizedText.slice(0, snap.caretOffset);
    const prefixScan = scanCodeBrackets(prefixText, normLang);
    const stack = prefixScan.openBraceStack || [];
    if (stack.length === 0) {
      return {
        isMemberOrTopLevel: true,
        enclosingBlockIsSwitch: false,
        hasExecutableCodeAboveInBlock: false,
      };
    }
    const innerOpen = stack[stack.length - 1];
    const header = collectOpenBraceHeader(snap, innerOpen, normLang);
    const isSwitch = SWITCH_HEADER.test(header);
    const isCpp = normLang === "c" || normLang === "cpp";
    const hasTopLevelAssignInCpp = isCpp && hasTopLevelEqualsOutsideAngles(header);
    const isTypeContainer =
      !isSwitch &&
      !hasTopLevelAssignInCpp &&
      (TYPE_CONTAINER_DECL.test(header) ||
        ((normLang === "kotlin" || normLang === "scala") && KOTLIN_OBJECT_CONTAINER_DECL.test(header)));
    const hasCodeAbove = isTypeContainer
      ? false
      : hasExecutableLinesBetween(snap, innerOpen.line + 1, snap.line, normLang);
    return {
      isMemberOrTopLevel: isTypeContainer,
      enclosingBlockIsSwitch: isSwitch,
      hasExecutableCodeAboveInBlock: hasCodeAbove,
    };
  }

  if (!INDENT_SUITE_LANGS.has(normLang)) {
    return {
      isMemberOrTopLevel: false,
      enclosingBlockIsSwitch: false,
      hasExecutableCodeAboveInBlock: true,
    };
  }

  const curLine = snap.lineAt(snap.line);
  const curIndentCols = indentWidth(leadingWhitespace(curLine), 4);
  const pyLines = analyzePythonLinesBeforeCaret(snap, snap.line);
  const caretStateTriple = pyLines.length > 0 ? pyLines[pyLines.length - 1].endInTriple : false;
  if (caretStateTriple) {
    return {
      isMemberOrTopLevel: false,
      enclosingBlockIsSwitch: false,
      hasExecutableCodeAboveInBlock: true,
    };
  }

  let ln = snap.line - 1;
  let sawCodeAtSameOrDeeper = false;
  while (ln >= 0) {
    const info = pyLines[ln];
    const tLine = snap.lineAt(ln);
    const trim = info.codeTrim;
    ln--;
    if (!trim || info.isDocOrCommentOnly) continue;
    const cols = indentWidth(leadingWhitespace(tLine), 4);
    if (cols < curIndentCols) {
      let headerTrim = trim;
      if (headerTrim.startsWith(")") || headerTrim.startsWith("]")) {
        let k = ln;
        while (k >= 0) {
          const prevInfo = pyLines[k];
          const prevCols = indentWidth(leadingWhitespace(snap.lineAt(k)), 4);
          if (!prevInfo.isDocOrCommentOnly && prevInfo.codeTrim && prevCols <= cols) {
            headerTrim = prevInfo.codeTrim;
            if (/^(?:class|def|async\s+def|match|if|elif|else|for|while|try|except|finally|with)\b/.test(headerTrim)) {
              break;
            }
          }
          if (k < ln - 10) break;
          k--;
        }
      }
      const isClassHeader = /^class\b/.test(headerTrim);
      const isSwitch = normLang === "python" && /^match\b/.test(headerTrim);
      return {
        isMemberOrTopLevel: isClassHeader,
        enclosingBlockIsSwitch: isSwitch,
        hasExecutableCodeAboveInBlock: sawCodeAtSameOrDeeper,
      };
    }
    if (!RE_ANNOTATION_LINE.test(tLine)) {
      sawCodeAtSameOrDeeper = true;
    }
  }
  return {
    isMemberOrTopLevel: true,
    enclosingBlockIsSwitch: false,
    hasExecutableCodeAboveInBlock: sawCodeAtSameOrDeeper,
  };
}

function isAttrOrAnnotation(line, normLang) {
  if (RE_ANNOTATION_LINE.test(line)) return true;
  if (normLang === "rust" && RE_RUST_ATTR_LINE.test(line)) return true;
  if (normLang === "csharp" && RE_CSHARP_ATTR_LINE.test(line)) return true;
  return false;
}

function findTopLevelParenIndex(s) {
  let angle = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "<") angle++;
    else if (s[i] === ">" && angle > 0) angle--;
    else if (s[i] === "(" && angle === 0) return i;
  }
  return -1;
}

function hasDotOutsideAngles(s) {
  let angle = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "<") angle++;
    else if (s[i] === ">" && angle > 0) angle--;
    else if (s[i] === "." && angle === 0) return true;
  }
  return false;
}

function hasWhitespaceOutsideAngles(s) {
  let angle = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "<") angle++;
    else if (s[i] === ">" && angle > 0) angle--;
    else if (/\s/.test(s[i]) && angle === 0) return true;
  }
  return false;
}

function isMemberHeaderOrAnnotation(beforeOnLine, beforeTrim, normLang, scopeInfo, bCtx) {
  if (!scopeInfo.isMemberOrTopLevel) return false;
  if (bCtx && bCtx.isBraceLang && !bCtx.inCodeContext) return false;
  if (!beforeTrim) return false;
  if (isAttrOrAnnotation(beforeOnLine, normLang)) return true;
  if (beforeTrim.endsWith(";") || beforeTrim.endsWith("{") || beforeTrim.endsWith("}") || beforeTrim.includes("=")) {
    return false;
  }
  if (isCommentLine(beforeOnLine, normLang)) return false;
  if (
    beforeTrim.startsWith("/*") ||
    beforeTrim.startsWith("*") ||
    beforeTrim.startsWith('"""') ||
    beforeTrim.startsWith("'''") ||
    beforeTrim.startsWith("<!--")
  ) {
    return false;
  }
  if (RE_DIRECTIVE_LINE.test(beforeTrim)) return false;

  const cleaned = stripLeadingDecoratorsForHeader(beforeTrim, normLang);
  if (!cleaned) return false;

  if (INDENT_SUITE_LANGS.has(normLang)) {
    return /^(?:(?:async\s+)?def|class)\b/.test(cleaned);
  }
  if (normLang === "go") {
    return /^(?:func\b|type\s+[A-Za-z_]\w*(?:\[[^\]]*\])?\s+(?:struct|interface)\b)/.test(cleaned);
  }
  if (normLang === "rust") {
    return /^(?:pub(?:\s*\([^)]*\))?\s+)?(?:default\s+|const\s+|async\s+|unsafe\s+|extern(?:\s+"[^"]*")?\s+)*(?:fn|struct|enum|trait|impl|mod)\b/.test(
      cleaned
    );
  }
  if (normLang === "kotlin") {
    return /^(?:(?:public|private|protected|internal|open|final|abstract|sealed|data|inner|value|enum|annotation|expect|actual|override|suspend|inline|noinline|crossinline|tailrec|operator|infix|external)\s+)*(?:fun|class|interface|object|companion\s+object)\b/.test(
      cleaned
    );
  }
  if (
    normLang === "javascript" ||
    normLang === "typescript" ||
    normLang === "javascriptreact" ||
    normLang === "typescriptreact"
  ) {
    if (
      /^(?:export(?:\s+default)?\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|class|interface|enum|namespace|module)\b/.test(
        cleaned
      )
    ) {
      return true;
    }
    const parenIdx = findTopLevelParenIndex(cleaned);
    if (parenIdx <= 0) return false;
    const beforeParen = cleaned.slice(0, parenIdx).trim();
    if (beforeParen.includes(".")) return false;
    return /^(?:(?:public|private|protected|static|readonly|override|abstract|declare|async|get|set)\s+)+\*?[A-Za-z_$#][\w$]*\s*(?:<[^>]*>)?$/.test(
      beforeParen
    );
  }

  if (
    /^(?:(?:public|protected|private|internal|static|final|abstract|sealed|non-sealed|strictfp|partial|readonly|ref|unsafe|new|file|case|implicit|open|opaque|template\s*<[^>]*>)\s+)*(?:@interface|(?:class|interface|enum|record|struct|union|namespace|trait|protocol|extension|actor)\b)/.test(
      cleaned
    )
  ) {
    return true;
  }
  if (
    /^(?:(?:public|protected|private|internal|static|final|abstract|synchronized|override|virtual|async|inline|constexpr)\s+)*void\b/.test(
      cleaned
    )
  ) {
    return true;
  }

  const parenIdx = findTopLevelParenIndex(cleaned);
  if (parenIdx <= 0) return false;
  const beforeParen = cleaned.slice(0, parenIdx).trim();
  if (!beforeParen || beforeParen.endsWith("!")) return false;
  if (
    /^(?:if|else|for|while|do|switch|catch|synchronized|lock|using|fixed|return|throw|new|await|yield|assert|sizeof|typeof|decltype|print|println)\b/.test(
      beforeParen
    )
  ) {
    return false;
  }
  if (hasDotOutsideAngles(beforeParen)) return false;
  if (hasWhitespaceOutsideAngles(beforeParen)) return true;
  return /^[A-Z][A-Za-z0-9_$]*(?:<[^>]*>)?$/.test(beforeParen);
}

function hasDirectCommentAboveLine(snap, caretLine, normLang) {
  if (caretLine <= 0) return false;
  let idx = caretLine - 1;
  while (idx > 0 && RE_ANNOTATION_LINE.test(snap.lineAt(idx))) {
    idx--;
  }
  const line = snap.lineAt(idx);
  if (!line.trim()) return false;
  if (isCommentLine(line, normLang)) return true;
  return findBlockCommentStart((k) => snap.lineAt(k), idx) >= 0;
}

function isStandalonePythonTripleDocstring(codePart) {
  const t = String(codePart || "").trim();
  return (
    t === '""' ||
    t === '""""""' ||
    t === "''''''" ||
    (t.startsWith('"""') && t.endsWith('"""')) ||
    (t.startsWith("'''") && t.endsWith("'''"))
  );
}

function stripCommentsOnLineWithState(line, normLang, prevState) {
  const isHash = HASH_COMMENT_LANGS.has(normLang);
  const isDash = DASH_COMMENT_LANGS.has(normLang);
  const isSlashLine =
    C_FAMILY_LANGS.has(normLang) || SLASH_LINE_EXTRA_LANGS.has(normLang) || !normLang;
  const isSlashBlock =
    C_FAMILY_LANGS.has(normLang) || SLASH_BLOCK_EXTRA_LANGS.has(normLang) || !normLang;

  let inBlock = Boolean(prevState && prevState.inBlockComment);
  let blockClose = (prevState && prevState.blockCloseDelim) || "*/";
  if (
    prevState &&
    (prevState.inTextBlock ||
      prevState.inTripleSingle ||
      prevState.rawCloseDelim ||
      prevState.inCsharpVerbatim ||
      prevState.inTemplate)
  ) {
    return line;
  }

  let out = "";
  const n = line.length;
  let i = 0;
  let quote = prevState ? prevState.inQuote : null;
  let escape = Boolean(prevState && prevState.escapeNext);

  while (i < n) {
    const c = line[i];
    if (inBlock) {
      if (line.startsWith(blockClose, i)) {
        const closeLen = blockClose.length;
        inBlock = false;
        blockClose = "*/";
        out += " ";
        i += closeLen;
      } else {
        i++;
      }
      continue;
    }
    if (quote) {
      out += c;
      if (escape) {
        escape = false;
        i++;
        continue;
      }
      if (c === "\\") {
        escape = true;
        i++;
        continue;
      }
      if (c === quote) quote = null;
      i++;
      continue;
    }
    if (isSlashLine && c === "/" && i + 1 < n && line[i + 1] === "/") break;
    if (isSlashBlock && c === "/" && i + 1 < n && line[i + 1] === "*") {
      inBlock = true;
      blockClose = "*/";
      i += 2;
      continue;
    }
    if (isHash && c === "#") break;
    if (isDash && c === "-" && i + 1 < n && line[i + 1] === "-") {
      if (normLang === "lua" && line.startsWith("--[[", i)) {
        inBlock = true;
        blockClose = "]]";
        i += 4;
        continue;
      }
      break;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    out += c;
    i++;
  }
  return out;
}

function isCommentOnlyLine(line, normLang) {
  const trim = String(line || "").trim();
  if (!trim) return true;
  if (isCommentLine(line, normLang)) return true;
  return (
    BLOCK_COMMENT_SINGLE_LINE.test(trim) ||
    trim.startsWith("/*") ||
    trim.startsWith("*") ||
    trim.endsWith("*/")
  );
}

function hasExecutableCodeInAccumulated(normAcc, normLang, initState) {
  const lines = normAcc.split("\n");
  let state = initState || null;
  const isPython = INDENT_SUITE_LANGS.has(normLang);
  for (const line of lines) {
    const prevState = state;
    const scan = scanCodeBrackets(line, normLang, state);
    state = scan.endState;
    const codePart = stripCommentsOnLineWithState(line, normLang, prevState).trim();
    const insideMulti =
      (prevState && prevState.inBlockComment && !codePart) ||
      (state.inBlockComment && !codePart) ||
      (isPython &&
        ((prevState && (prevState.inTextBlock || prevState.inTripleSingle)) ||
          state.inTextBlock ||
          state.inTripleSingle ||
          isStandalonePythonTripleDocstring(codePart)));
    const commentOnly =
      !codePart ||
      insideMulti ||
      BLOCK_COMMENT_SINGLE_LINE.test(codePart) ||
      isAttrOrAnnotation(line, normLang);
    if (!commentOnly) return true;
  }
  return false;
}

function collectAccumulatedCodeForHeaderCheck(lines, endIdx, normLang, braceCtx) {
  const parts = [];
  let state = braceCtx ? braceCtx.prefixEndState : null;
  const limit = Math.min(endIdx, lines.length - 1);
  for (let k = 0; k <= limit; k++) {
    const prev = state;
    state = scanCodeBrackets(lines[k], normLang, state).endState;
    const codePart = stripCommentsOnLineWithState(lines[k], normLang, prev).trim();
    if (codePart) parts.push(codePart);
  }
  return parts.join(" ");
}

function nextNonEmptyIndex(lines, startIdx) {
  for (let j = startIdx; j < lines.length; j++) {
    if (lines[j].trim()) return j;
  }
  return -1;
}

function nextNonEmptyTrim(lines, startIdx) {
  const idx = nextNonEmptyIndex(lines, startIdx);
  return idx >= 0 ? lines[idx].trim() : null;
}

function isContinuationStart(trimmedLine, normLang) {
  if (!trimmedLine) return false;
  if (
    trimmedLine.startsWith("//") ||
    trimmedLine.startsWith("/*") ||
    trimmedLine.startsWith("*/") ||
    trimmedLine.startsWith("--")
  ) {
    return false;
  }
  if (trimmedLine.startsWith(".") || trimmedLine.startsWith("?.") || trimmedLine.startsWith("::")) {
    return true;
  }
  const first = trimmedLine[0];
  if (first === ")" || first === "]" || first === "}" || first === "," || first === ";" || first === "?" || first === ":") {
    return true;
  }
  if (trimmedLine.startsWith("&&") || trimmedLine.startsWith("||")) return true;
  if (!SCOPE_SEMICOLON_LANGS.has(normLang)) {
    if (first === "+" && !trimmedLine.startsWith("++")) return true;
    if (first === "-" && !trimmedLine.startsWith("--") && !trimmedLine.startsWith("->")) return true;
    if (
      first === "*" &&
      !((normLang === "go" || normLang === "rust") && trimmedLine.length > 1 && /[A-Za-z_]/.test(trimmedLine[1]))
    ) {
      return true;
    }
    if (first === "/") return true;
  }
  if (CONT_CLAUSE_START.test(trimmedLine)) return true;
  return false;
}

function isInsideForHeader(codePart, initialForParenDepth = 0) {
  if (!codePart || !codePart.includes(";")) return false;
  if (initialForParenDepth > 0) {
    let depth = initialForParenDepth;
    let q = "";
    let i = 0;
    while (i < codePart.length) {
      const c = codePart[i];
      if (q) {
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === q) q = "";
        i++;
        continue;
      }
      if (c === '"' || c === "'") q = c;
      else if (c === "(") depth++;
      else if (c === ")") {
        depth--;
        if (depth <= 0) break;
      }
      i++;
    }
    if (depth > 0) return true;
  }

  RE_FOR_KEYWORD.lastIndex = 0;
  let lastFor = -1;
  let m;
  while ((m = RE_FOR_KEYWORD.exec(codePart)) !== null) {
    lastFor = m.index;
  }
  if (lastFor < 0) return false;
  const openIdx = codePart.indexOf("(", lastFor);
  if (openIdx < 0) return false;
  if (codePart.slice(lastFor + 3, openIdx).trim() !== "") return false;
  const tail = codePart.slice(openIdx);
  let depth = 0;
  let q = "";
  let i = 0;
  while (i < tail.length) {
    const c = tail[i];
    if (q) {
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === q) q = "";
      i++;
      continue;
    }
    if (c === '"' || c === "'") q = c;
    else if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return false;
    }
    i++;
  }
  return depth > 0;
}

function findInlineClosedCut(text, normLang, braceCtx) {
  const lines = text.split("\n");
  let state = braceCtx ? braceCtx.prefixEndState : null;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let sawNonEmpty = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const scan = scanCodeBrackets(line, normLang, state);
    state = scan.endState;
    paren += scan.parenDelta;
    bracket += scan.bracketDelta;
    brace += scan.braceDelta;

    const code = stripTrailingLineComment(line, normLang).trim();
    if (code && !isCommentOnlyLine(line, normLang)) {
      sawNonEmpty = true;
    }
    const balanced =
      paren <= 0 &&
      bracket <= 0 &&
      brace <= 0 &&
      !scan.unterminatedString &&
      !state.inBlockComment &&
      !state.inTextBlock;
    if (sawNonEmpty && balanced && i < lines.length - 1) {
      const nextTrim = nextNonEmptyTrim(lines, i + 1);
      if (nextTrim === null || !isContinuationStart(nextTrim, normLang)) {
        return i;
      }
    }
  }
  return -1;
}

function getForHeaderDepth(braceCtx, plan) {
  if (braceCtx && typeof braceCtx.forHeaderParenDepthBeforeCaret === "number") {
    return braceCtx.forHeaderParenDepthBeforeCaret;
  }
  if (plan && typeof plan.forHeaderParenDepthBeforeCaret === "number") {
    return plan.forHeaderParenDepthBeforeCaret;
  }
  return 0;
}

function findScopeCutLineIndex(text, normLang, braceCtx, plan, forStreaming, cursorIndentCols = 0) {
  const lines = text.split("\n");
  const isSemicolonLang = SCOPE_SEMICOLON_LANGS.has(normLang);
  const isPython = INDENT_SUITE_LANGS.has(normLang);
  const initialForDepth = getForHeaderDepth(braceCtx, plan);

  let state = braceCtx ? braceCtx.prefixEndState : null;
  let runningParen = 0;
  let runningBracket = 0;
  let runningBrace = 0;
  let sawBraceOpen = false;
  let sawNonEmptyCode = false;
  let nonEmptyCount = 0;
  let completedStatements = 0;
  let baseIndentCols = -1;
  let lastCodeLineIncomplete = false;
  let lastCompleteCodeLineIdx = -1;
  let sawPyMemberHeader = false;
  let pyMemberIndentCols = -1;
  let pyBodyIndentCols = -1;
  let sawPyMemberBody = false;
  let accCode = "";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim()) nonEmptyCount++;

    const prevState = state;
    const lineScan = scanCodeBrackets(line, normLang, state);
    state = lineScan.endState;
    runningParen += lineScan.parenDelta;
    runningBracket += lineScan.bracketDelta;
    runningBrace += lineScan.braceDelta;
    if (lineScan.openBraces > 0) sawBraceOpen = true;

    const codePart = stripCommentsOnLineWithState(line, normLang, prevState).trim();
    const insideMultiLineCommentOrDoc =
      (prevState && prevState.inBlockComment && !codePart) ||
      (state.inBlockComment && !codePart) ||
      (isPython &&
        ((prevState && (prevState.inTextBlock || prevState.inTripleSingle)) ||
          state.inTextBlock ||
          state.inTripleSingle ||
          isStandalonePythonTripleDocstring(codePart)));
    const commentOnly =
      !codePart ||
      insideMultiLineCommentOrDoc ||
      BLOCK_COMMENT_SINGLE_LINE.test(codePart) ||
      isAttrOrAnnotation(line, normLang);

    if (!commentOnly) {
      sawNonEmptyCode = true;
      if (accCode) accCode += "\n";
      accCode += codePart;
      const curIndentCols = indentWidth(leadingWhitespace(line), 4);
      if (baseIndentCols < 0) baseIndentCols = curIndentCols;

      if (isPython && plan.singleMemberBlock) {
        if (!sawPyMemberHeader && RE_PY_MEMBER_HEAD.test(codePart)) {
          sawPyMemberHeader = true;
          pyMemberIndentCols =
            i === 0 && curIndentCols === 0 && cursorIndentCols > 0 ? cursorIndentCols : curIndentCols;
        } else if (sawPyMemberHeader && curIndentCols > pyMemberIndentCols) {
          sawPyMemberBody = true;
          if (pyBodyIndentCols < 0 || curIndentCols < pyBodyIndentCols) {
            pyBodyIndentCols = curIndentCols;
          }
        }
      }
    }

    const balanced =
      runningParen <= 0 &&
      runningBracket <= 0 &&
      runningBrace <= 0 &&
      !lineScan.unterminatedString &&
      !state.inBlockComment &&
      !state.inTextBlock &&
      !state.inTripleSingle;

    const innerBracesStillUnclosed =
      plan.granularity !== CompletionGranularity.INLINE_STATEMENT &&
      braceCtx &&
      runningBrace + (braceCtx.unclosedInnerBraces || 0) > 0;

    const nextIdx = nextNonEmptyIndex(lines, i + 1);
    const nextTrim = nextIdx >= 0 ? lines[nextIdx].trim() : null;

    const nextKnownNonContinuation =
      nextTrim !== null ? !isContinuationStart(nextTrim, normLang) : !forStreaming;

    // 1. Single class member / method completion boundary
    const closeBraceDeltaSatisfiesClose = lineScan.closeBraces > 0 && lineScan.braceDelta <= 0;
    if (
      plan.singleMemberBlock &&
      balanced &&
      !innerBracesStillUnclosed &&
      sawBraceOpen &&
      runningBrace === 0 &&
      (codePart.endsWith("}") || closeBraceDeltaSatisfiesClose)
    ) {
      if (nextTrim !== null && !CONT_CLAUSE_START.test(nextTrim) && !isContinuationStart(nextTrim, normLang)) {
        return i;
      }
      if (!forStreaming && i < lines.length - 1) {
        if (nextTrim !== null && !CONT_CLAUSE_START.test(nextTrim) && !isContinuationStart(nextTrim, normLang)) {
          return i;
        }
      }
    }

    if (
      isPython &&
      plan.singleMemberBlock &&
      balanced &&
      sawNonEmptyCode &&
      nextIdx >= 0 &&
      nextTrim !== null &&
      !isContinuationStart(nextTrim, normLang)
    ) {
      const nextCols = indentWidth(leadingWhitespace(lines[nextIdx]), 4);
      const nextStartsMemberOrDecorator =
        RE_PY_MEMBER_HEAD.test(nextTrim) || RE_ANNOTATION_LINE.test(lines[nextIdx]);
      if (!sawPyMemberHeader && nextStartsMemberOrDecorator && nextCols <= Math.max(0, baseIndentCols)) {
        return !commentOnly ? i : lastCompleteCodeLineIdx >= 0 ? lastCompleteCodeLineIdx : i;
      }
      if (sawPyMemberHeader) {
        const headerHasInlineSuite = /:\s*\S/.test(codePart) && !codePart.endsWith(":");
        const outdentedToSibling =
          nextCols <= pyMemberIndentCols ||
          (sawPyMemberBody &&
            nextStartsMemberOrDecorator &&
            pyBodyIndentCols > 0 &&
            nextCols < pyBodyIndentCols);
        if (outdentedToSibling && (sawPyMemberBody || headerHasInlineSuite) && !CONT_CLAUSE_START.test(nextTrim)) {
          return !commentOnly ? i : lastCompleteCodeLineIdx >= 0 ? lastCompleteCodeLineIdx : i;
        }
      }
    }

    if (!balanced || innerBracesStillUnclosed || commentOnly) {
      if (
        commentOnly &&
        !lastCodeLineIncomplete &&
        lastCompleteCodeLineIdx >= 0 &&
        plan.maxNonEmptyLines > 0 &&
        balanced &&
        !innerBracesStillUnclosed &&
        sawNonEmptyCode &&
        nonEmptyCount >= plan.maxNonEmptyLines &&
        nextTrim !== null &&
        !isContinuationStart(nextTrim, normLang)
      ) {
        return lastCompleteCodeLineIdx;
      }
      continue;
    }

    const inFor = isInsideForHeader(accCode, initialForDepth);
    const incompleteTail =
      RE_INCOMPLETE_TAIL.test(codePart) || NON_EXEC_CONTINUATION_END.test(codePart) || inFor;
    lastCodeLineIncomplete = incompleteTail;

    let stmtCompletedOnLine = false;
    if (!incompleteTail) {
      if (isSemicolonLang) {
        stmtCompletedOnLine =
          (codePart.endsWith(";") || (sawBraceOpen && codePart.endsWith("}"))) &&
          nextKnownNonContinuation;
      } else if (isPython) {
        const curIndentCols = indentWidth(leadingWhitespace(line), 4);
        const base = baseIndentCols >= 0 ? baseIndentCols : curIndentCols;
        const nextIndentCols =
          nextIdx >= 0 ? indentWidth(leadingWhitespace(lines[nextIdx]), 4) : -1;
        const stillInIndentedSuite = nextIdx >= 0 && nextIndentCols > base;
        stmtCompletedOnLine = !stillInIndentedSuite && curIndentCols <= base && nextKnownNonContinuation;
      } else {
        stmtCompletedOnLine = sawNonEmptyCode && nextKnownNonContinuation;
      }
    }

    if (!incompleteTail) {
      lastCompleteCodeLineIdx = i;
    }

    if (stmtCompletedOnLine) {
      completedStatements++;
      if (plan.maxStatements > 0 && completedStatements >= plan.maxStatements) {
        if (nextTrim !== null && !isContinuationStart(nextTrim, normLang)) {
          return i;
        }
        if (!forStreaming && i < lines.length - 1) {
          return i;
        }
      }
    }

    if (
      plan.maxNonEmptyLines > 0 &&
      nonEmptyCount >= plan.maxNonEmptyLines &&
      stmtCompletedOnLine &&
      nextTrim !== null &&
      !isContinuationStart(nextTrim, normLang)
    ) {
      return i;
    }
  }

  return -1;
}

function hasPossibleMainToken(text) {
  return (
    typeof text === "string" &&
    (text.includes("main") || text.includes("Main") || text.includes("__main__"))
  );
}

function matchesEntryPointDeclLine(declHead, lang) {
  switch (lang) {
    case "java":
      return RE_JAVA_STATIC_MAIN.test(declHead) || RE_JAVA_INSTANCE_MAIN.test(declHead);
    case "kotlin":
      return RE_KOTLIN_MAIN.test(declHead);
    case "csharp":
      return RE_CSHARP_MAIN.test(declHead);
    case "go":
      return RE_GO_MAIN.test(declHead);
    case "rust":
      return RE_RUST_MAIN.test(declHead);
    case "c":
    case "cpp":
      return RE_C_MAIN.test(declHead);
    case "python":
      return RE_PYTHON_MAIN.test(declHead);
    default:
      return false;
  }
}

function isCppDigitSeparator(s, quoteIdx) {
  const prev = s[quoteIdx - 1];
  const next = s[quoteIdx + 1];
  if (!prev || !next) return false;
  if (s[quoteIdx + 2] === "'") return false;
  return /[0-9a-fA-F]/.test(prev) && /[0-9a-fA-F]/.test(next);
}

function matchesEntryPointMainSegment(seg, lang) {
  const cleaned = stripLeadingDecoratorsForHeader(seg, lang);
  if (!cleaned) return false;
  return matchesEntryPointDeclLine(cleaned, lang);
}

function lineContainsEntryPointMainDecl(codeOnly, lang, initialQuote = null) {
  const trimmed = String(codeOnly || "").trim();
  if (!trimmed || !hasPossibleMainToken(trimmed) || !RE_MAIN_SUBSTR_WORD.test(trimmed)) {
    return false;
  }
  let quote = initialQuote || "";
  if (!quote && matchesEntryPointMainSegment(trimmed, lang)) {
    return true;
  }
  if (
    !quote &&
    (lang === "python" ||
      (!trimmed.includes("{") && !trimmed.includes("}") && !trimmed.includes(";")))
  ) {
    return false;
  }

  const isRust = lang === "rust";
  const isCpp = lang === "c" || lang === "cpp";
  const isGo = lang === "go";
  let escape = false;
  let segStart = 0;

  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed[i];
    if (quote) {
      if (escape) {
        escape = false;
        continue;
      }
      if (!(isGo && quote === "`") && c === "\\") {
        escape = true;
        continue;
      }
      if (c === quote) {
        quote = "";
      }
      continue;
    }
    if (
      c === '"' ||
      (isGo && c === "`") ||
      (c === "'" && !(isRust && !isRustCharLiteral(trimmed, i)) && !(isCpp && isCppDigitSeparator(trimmed, i)))
    ) {
      quote = c;
      continue;
    }
    if (c === "{" || c === "}" || c === ";") {
      if (i > segStart) {
        const seg = trimmed.slice(segStart, i).trim();
        if (seg && matchesEntryPointMainSegment(seg, lang)) return true;
      }
      segStart = i + 1;
    }
  }
  if (!quote && segStart < trimmed.length) {
    const tail = trimmed.slice(segStart).trim();
    if (tail && matchesEntryPointMainSegment(tail, lang)) return true;
  }
  return false;
}

/** Checks whether source or completion text declares a language entry-point main method. */
function containsEntryPointMainDecl(text, normLang, opts = null) {
  const lang = normalizeLanguageId(normLang);
  if (!text || !ENTRY_POINT_MAIN_LANGS.has(lang)) return false;

  const normText = normalizeTextLF(text);
  if (!hasPossibleMainToken(normText) || !RE_MAIN_SUBSTR_WORD.test(normText)) {
    return false;
  }

  const skipLine = opts && typeof opts.skipLine === "number" ? opts.skipLine : -1;
  const isPython = lang === "python";
  const isRust = lang === "rust";
  const isCpp = lang === "c" || lang === "cpp";
  const isCsharp = lang === "csharp";
  const isGo = lang === "go";
  const isTripleRaw = lang === "kotlin" || lang === "csharp";
  const isTripleEscaped = lang === "java" || lang === "python";
  const isSlashLine = !isPython;
  const isSlashBlock = !isPython;
  const isHashLang = isPython;

  let inBlockComment = false;
  let inLineComment = false;
  let inTextBlock = false;
  let inTripleSingle = false;
  let rawCloseDelim = "";
  let inCsharpVerbatim = false;
  let inQuote = null;
  let escapeNext = false;
  let lineIdx = 0;
  let lineStartInQuote = null;
  let lineBuf = "";

  const flushAndCheckLine = () => {
    const matched =
      lineIdx !== skipLine && lineBuf.length > 0
        ? lineContainsEntryPointMainDecl(lineBuf, lang, lineStartInQuote)
        : false;
    lineBuf = "";
    lineIdx++;
    lineStartInQuote = inQuote;
    return matched;
  };

  const n = normText.length;
  let i = 0;
  while (i < n) {
    const c = normText[i];
    if (c === "\n") {
      inLineComment = false;
      const escapedNl = escapeNext;
      escapeNext = false;
      if (!(isGo && inQuote === "`") && !escapedNl) {
        inQuote = null;
      }
      if (flushAndCheckLine()) return true;
      i++;
      continue;
    }

    if (inLineComment) {
      i++;
      continue;
    }
    if (inBlockComment) {
      if (c === "*" && i + 1 < n && normText[i + 1] === "/") {
        inBlockComment = false;
        lineBuf += " ";
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (inTextBlock || inTripleSingle) {
      const delim = inTextBlock ? '"""' : "'''";
      if (escapeNext) {
        escapeNext = false;
        i++;
        continue;
      }
      if (isTripleEscaped && c === "\\") {
        escapeNext = true;
        i++;
        continue;
      }
      if (normText.startsWith(delim, i)) {
        inTextBlock = false;
        inTripleSingle = false;
        lineBuf += " ";
        i += 3;
        continue;
      }
      i++;
      continue;
    }
    if (rawCloseDelim) {
      if (normText.startsWith(rawCloseDelim, i)) {
        const dLen = rawCloseDelim.length;
        rawCloseDelim = "";
        lineBuf += " ";
        i += dLen;
        continue;
      }
      i++;
      continue;
    }
    if (inCsharpVerbatim) {
      if (c === '"') {
        if (i + 1 < n && normText[i + 1] === '"') {
          i += 2;
          continue;
        }
        inCsharpVerbatim = false;
        lineBuf += " ";
      }
      i++;
      continue;
    }
    if (inQuote !== null) {
      if (!(isGo && inQuote === "`")) {
        lineBuf += c;
      }
      if (escapeNext) {
        escapeNext = false;
        i++;
        continue;
      }
      if (!(isGo && inQuote === "`") && c === "\\") {
        escapeNext = true;
        i++;
        continue;
      }
      if (c === inQuote) {
        inQuote = null;
        if (isGo && c === "`") {
          lineBuf += " ";
        }
      }
      i++;
      continue;
    }

    if (isSlashLine && c === "/" && i + 1 < n && normText[i + 1] === "/") {
      inLineComment = true;
      i += 2;
      continue;
    }
    if (isSlashBlock && c === "/" && i + 1 < n && normText[i + 1] === "*") {
      inBlockComment = true;
      i += 2;
      continue;
    }
    if (isHashLang && c === "#") {
      inLineComment = true;
      i++;
      continue;
    }
    if ((isTripleEscaped || isTripleRaw) && normText.startsWith('"""', i)) {
      inTextBlock = true;
      i += 3;
      continue;
    }
    if (isPython && normText.startsWith("'''", i)) {
      inTripleSingle = true;
      i += 3;
      continue;
    }
    if (
      isRust &&
      (c === "r" || ((c === "b" || c === "c") && i + 1 < n && normText[i + 1] === "r")) &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(normText[i - 1]))
    ) {
      let j = c === "r" ? i + 1 : i + 2;
      let hashes = 0;
      while (j < n && normText[j] === "#") {
        hashes++;
        j++;
      }
      if (j < n && normText[j] === '"') {
        rawCloseDelim = '"' + "#".repeat(hashes);
        i = j + 1;
        continue;
      }
    }
    if (
      isCpp &&
      c === "R" &&
      i + 1 < n &&
      normText[i + 1] === '"' &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(normText[i - 1]))
    ) {
      const m = normText.slice(i, Math.min(n, i + 32)).match(/^R"([^()\s\\]{0,16})\(/);
      if (m) {
        rawCloseDelim = ")" + m[1] + '"';
        i += m[0].length;
        continue;
      }
    }
    if (
      isCsharp &&
      ((c === "@" && i + 1 < n && normText[i + 1] === '"') ||
        ((c === "$" || c === "@") &&
          i + 2 < n &&
          (normText[i + 1] === "@" || normText[i + 1] === "$") &&
          normText[i + 2] === '"'))
    ) {
      inCsharpVerbatim = true;
      i += c === "@" && normText[i + 1] === '"' ? 2 : 3;
      continue;
    }
    if (
      c === '"' ||
      (isGo && c === "`") ||
      (c === "'" && !(isRust && !isRustCharLiteral(normText, i)) && !(isCpp && isCppDigitSeparator(normText, i)))
    ) {
      inQuote = c;
      if (!(isGo && c === "`")) {
        lineBuf += c;
      }
      i++;
      continue;
    }

    lineBuf += c;
    i++;
  }

  return flushAndCheckLine();
}

function hasDirectMainCommentAbove(snap, caretLine, normLang) {
  if (!snap || caretLine <= 0) return false;
  let idx = caretLine - 1;
  let blanks = 0;
  while (idx >= 0 && !snap.lineAt(idx).trim() && blanks < 3) {
    idx--;
    blanks++;
  }
  while (idx >= 0 && isAttrOrAnnotation(snap.lineAt(idx), normLang)) {
    idx--;
  }
  if (idx < 0 || !snap.lineAt(idx).trim()) return false;

  if (isCommentLine(snap.lineAt(idx), normLang)) {
    let steps = 0;
    while (idx >= 0 && steps < 10 && isCommentLine(snap.lineAt(idx), normLang)) {
      if (RE_MAIN_COMMENT_INTENT.test(snap.lineAt(idx))) return true;
      idx--;
      steps++;
    }
    return false;
  }

  const blockStart = findBlockCommentStart((k) => snap.lineAt(k), idx);
  if (blockStart >= 0) {
    for (let k = blockStart; k <= idx; k++) {
      if (RE_MAIN_COMMENT_INTENT.test(snap.lineAt(k))) return true;
    }
  }
  return false;
}

/** Determines whether duplicate main() generation should be suppressed at the current cursor. */
function detectSuppressDuplicateMain(snap, beforeOnLine, normLang, scopeInfo) {
  if (!snap || !scopeInfo || !scopeInfo.isMemberOrTopLevel) return false;
  const lang = normalizeLanguageId(normLang || snap.normLang || "");
  if (!ENTRY_POINT_MAIN_LANGS.has(lang)) return false;

  const text = snap.normalizedText || "";
  if (!hasPossibleMainToken(text) || !RE_MAIN_SUBSTR_WORD.test(text)) {
    return false;
  }

  const before = String(beforeOnLine || "");
  if (RE_EXPLICIT_MAIN_INTENT.test(before) || RE_PSVM_INTENT.test(before)) {
    return false;
  }
  if (isCommentLine(before, lang) && RE_MAIN_COMMENT_INTENT.test(before)) {
    return false;
  }
  if (hasDirectMainCommentAbove(snap, snap.line, lang)) {
    return false;
  }

  return containsEntryPointMainDecl(text, lang, { skipLine: snap.line });
}

/**
 * Classifies cursor context into a concise completion granularity scope plan.
 */
function planCompletionScope(opts = {}) {
  const snap = buildSnapshot(opts);
  const normLang = snap.normLang;
  const userMax =
    typeof opts.userMaxTokens === "number"
      ? opts.userMaxTokens
      : typeof opts.maxTokens === "number"
        ? opts.maxTokens
        : 96;
  const safeUserMax = clamp(Math.round(userMax || 96), 16, 4096);

  const rawMode = String(opts.mode !== undefined ? opts.mode : opts.multiLineMode || "smart")
    .trim()
    .toLowerCase();
  const multiLineExplicitFalse = opts.multiLine === false || rawMode === "never";

  const curLine = snap.lineAt(snap.line);
  const charIdx = clamp(snap.character, 0, curLine.length);
  const beforeOnLine = curLine.slice(0, charIdx);
  const afterOnLine = curLine.slice(charIdx);
  const beforeTrim = beforeOnLine.trim();
  const afterTrim = afterOnLine.trim();
  const isComment = Boolean(opts.isComment);
  const hasCandidateMainToken =
    ENTRY_POINT_MAIN_LANGS.has(normLang) &&
    hasPossibleMainToken(snap.normalizedText) &&
    RE_MAIN_SUBSTR_WORD.test(snap.normalizedText);

  const finalizePlan = (plan, knownScopeInfo = null, knownBraceCtx = null) => {
    let suppressDuplicateMain = false;
    if (hasCandidateMainToken) {
      const resolvedBCtx =
        knownBraceCtx || opts.braceCtx || analyzeCursorBraceContext(snap.document, snap.position);
      if (!(resolvedBCtx && resolvedBCtx.isBraceLang && !resolvedBCtx.inCodeContext && !isComment)) {
        const resolvedScope = knownScopeInfo || analyzeEnclosingScope(snap, normLang, resolvedBCtx);
        suppressDuplicateMain = detectSuppressDuplicateMain(snap, beforeOnLine, normLang, resolvedScope);
      }
    }
    let promptScopeHint = plan.promptScopeHint || "";
    if (suppressDuplicateMain) {
      promptScopeHint = promptScopeHint
        ? `${promptScopeHint} ${SUPPRESS_MAIN_HINT}`
        : SUPPRESS_MAIN_HINT;
    }
    return {
      ...plan,
      promptScopeHint,
      suppressDuplicateMain,
    };
  };

  if (multiLineExplicitFalse) {
    return finalizePlan({
      granularity: CompletionGranularity.SINGLE_LINE,
      maxTokens: Math.max(16, Math.min(safeUserMax, 48)),
      multiLine: false,
      maxStatements: 1,
      maxNonEmptyLines: 1,
      stopOnBalancedStatement: true,
      stopOnBalancedDoubleNewline: true,
      singleMemberBlock: false,
      promptScopeHint: "Complete ONLY the current single line without emitting any newline.",
      normLang,
      forHeaderParenDepthBeforeCaret: 0,
      insideForHeaderBeforeCaret: false,
      wholeFileMode: Boolean(opts.wholeFileMode),
    });
  }

  const prefixText = snap.normalizedText.slice(0, snap.caretOffset);
  const forHeaderParenDepthBeforeCaret = computeForHeaderParenDepthBeforeCaret(prefixText, normLang);
  const insideForHeaderBeforeCaret = forHeaderParenDepthBeforeCaret > 0;

  if (opts.isDirectCall || rawMode === "always" || rawMode === "block") {
    const maxTok =
      normLang === "java" && safeUserMax <= 128
        ? Math.max(safeUserMax, 180)
        : Math.max(safeUserMax, 120);
    return finalizePlan({
      granularity: CompletionGranularity.FULL_BLOCK,
      maxTokens: maxTok,
      multiLine: true,
      maxStatements: 0,
      maxNonEmptyLines: 0,
      stopOnBalancedStatement: false,
      stopOnBalancedDoubleNewline: false,
      singleMemberBlock: false,
      promptScopeHint: "",
      normLang,
      forHeaderParenDepthBeforeCaret,
      insideForHeaderBeforeCaret,
      wholeFileMode: Boolean(opts.wholeFileMode),
    });
  }

  const bCtx = opts.braceCtx || analyzeCursorBraceContext(snap.document, snap.position);

  if (rawMode === "line") {
    const isParenOrDotContinuation =
      beforeTrim.endsWith("(") ||
      beforeTrim.endsWith("[") ||
      beforeTrim.endsWith(".") ||
      beforeTrim.endsWith("?.") ||
      afterTrim.startsWith(")") ||
      afterTrim.startsWith("]");
    const isUnfinishedInline =
      beforeTrim.length > 0 &&
      !RE_ANNOTATION_LINE.test(beforeOnLine) &&
      !beforeTrim.endsWith("{") &&
      !RE_PY_BLOCK_LINE.test(beforeOnLine);
    const stmtTerminatorNote =
      SCOPE_SEMICOLON_LANGS.has(normLang) && !afterTrim ? " including its terminating ';'" : "";
    return finalizePlan(
      {
        granularity: isUnfinishedInline
          ? CompletionGranularity.INLINE_STATEMENT
          : CompletionGranularity.SINGLE_LINE,
        maxTokens: Math.max(24, Math.min(safeUserMax, 56)),
        multiLine: isParenOrDotContinuation,
        maxStatements: 1,
        maxNonEmptyLines: isParenOrDotContinuation ? 2 : 1,
        stopOnBalancedStatement: true,
        stopOnBalancedDoubleNewline: true,
        singleMemberBlock: false,
        promptScopeHint: `Output ONLY 1 concise statement at <CURSOR>${stmtTerminatorNote} and stop immediately.`,
        normLang,
        forHeaderParenDepthBeforeCaret,
        insideForHeaderBeforeCaret,
        wholeFileMode: Boolean(opts.wholeFileMode),
      },
      null,
      bCtx
    );
  }

  // SMART / AUTO mode: classify inline statements, populated blocks, empty blocks, comments, and members
  const scopeInfo = analyzeEnclosingScope(snap, normLang, bCtx);

  if (bCtx && bCtx.isBraceLang && !bCtx.inCodeContext && !isComment) {
    return finalizePlan(
      {
        granularity: CompletionGranularity.SHORT_STATEMENT,
        maxTokens: Math.max(32, Math.min(safeUserMax, 64)),
        multiLine: true,
        maxStatements: 0,
        maxNonEmptyLines: 3,
        stopOnBalancedStatement: false,
        stopOnBalancedDoubleNewline: true,
        singleMemberBlock: false,
        promptScopeHint: "Complete ONLY 1-3 concise lines inside the current literal/block at <CURSOR>.",
        normLang,
        forHeaderParenDepthBeforeCaret,
        insideForHeaderBeforeCaret,
        wholeFileMode: Boolean(opts.wholeFileMode),
      },
      scopeInfo,
      bCtx
    );
  }

  if (isComment) {
    return finalizePlan(
      {
        granularity: CompletionGranularity.SINGLE_BLOCK,
        maxTokens: Math.min(Math.max(safeUserMax, 112), 160),
        multiLine: true,
        maxStatements: 0,
        maxNonEmptyLines: 0,
        stopOnBalancedStatement: false,
        stopOnBalancedDoubleNewline: true,
        singleMemberBlock: scopeInfo.isMemberOrTopLevel && !scopeInfo.enclosingBlockIsSwitch,
        promptScopeHint: scopeInfo.isMemberOrTopLevel
          ? "Implement ONLY the single method or member requested at <CURSOR>; never emit extra sibling methods."
          : "Implement ONLY the concise block requested by the comment right above <CURSOR> and stop.",
        normLang,
        forHeaderParenDepthBeforeCaret,
        insideForHeaderBeforeCaret,
        wholeFileMode: Boolean(opts.wholeFileMode),
      },
      scopeInfo,
      bCtx
    );
  }

  if (isMemberHeaderOrAnnotation(beforeOnLine, beforeTrim, normLang, scopeInfo, bCtx)) {
    return finalizePlan(
      {
        granularity: CompletionGranularity.SINGLE_BLOCK,
        maxTokens: Math.min(Math.max(safeUserMax, 112), 144),
        multiLine: true,
        maxStatements: 0,
        maxNonEmptyLines: 0,
        stopOnBalancedStatement: false,
        stopOnBalancedDoubleNewline: true,
        singleMemberBlock: true,
        promptScopeHint:
          "Complete ONLY this single annotated or declared member/method at <CURSOR> and stop immediately; do NOT generate additional methods.",
        normLang,
        forHeaderParenDepthBeforeCaret,
        insideForHeaderBeforeCaret,
        wholeFileMode: Boolean(opts.wholeFileMode),
      },
      scopeInfo,
      bCtx
    );
  }

  const opensBlockOnCurLine =
    beforeTrim.endsWith("{") ||
    RE_PY_BLOCK_LINE.test(beforeOnLine) ||
    beforeTrim.endsWith("->") ||
    beforeTrim.endsWith("=>");

  if (opensBlockOnCurLine) {
    if (beforeTrim.endsWith("{") && afterTrim.startsWith("}")) {
      return finalizePlan(
        {
          granularity: CompletionGranularity.INLINE_STATEMENT,
          maxTokens: Math.max(32, Math.min(safeUserMax, 64)),
          multiLine: true,
          maxStatements: 1,
          maxNonEmptyLines: 3,
          stopOnBalancedStatement: true,
          stopOnBalancedDoubleNewline: true,
          singleMemberBlock: false,
          promptScopeHint: "Complete ONLY the initializer/body inside the braces on this line and stop.",
          normLang,
          forHeaderParenDepthBeforeCaret,
          insideForHeaderBeforeCaret,
          wholeFileMode: Boolean(opts.wholeFileMode),
        },
        scopeInfo,
        bCtx
      );
    }
    return finalizePlan(
      {
        granularity: CompletionGranularity.SINGLE_BLOCK,
        maxTokens: Math.min(Math.max(safeUserMax, 96), 128),
        multiLine: true,
        maxStatements: 0,
        maxNonEmptyLines: 0,
        stopOnBalancedStatement: false,
        stopOnBalancedDoubleNewline: true,
        singleMemberBlock: scopeInfo.isMemberOrTopLevel && !scopeInfo.enclosingBlockIsSwitch,
        promptScopeHint: "Complete ONLY the body of the opened block at <CURSOR> concisely and stop.",
        normLang,
        forHeaderParenDepthBeforeCaret,
        insideForHeaderBeforeCaret,
        wholeFileMode: Boolean(opts.wholeFileMode),
      },
      scopeInfo,
      bCtx
    );
  }

  const hasDirectCommentAbove = hasDirectCommentAboveLine(snap, snap.line, normLang);

  if (beforeTrim) {
    if (hasDirectCommentAbove && !afterTrim) {
      return finalizePlan(
        {
          granularity: CompletionGranularity.SHORT_STATEMENT,
          maxTokens: Math.min(Math.max(safeUserMax, 80), 104),
          multiLine: true,
          maxStatements: 2,
          maxNonEmptyLines: 4,
          stopOnBalancedStatement: false,
          stopOnBalancedDoubleNewline: true,
          singleMemberBlock: false,
          promptScopeHint:
            "Complete ONLY the current statement (and at most 1 immediate follow-up statement required by the comment right above), then stop.",
          normLang,
          forHeaderParenDepthBeforeCaret,
          insideForHeaderBeforeCaret,
          wholeFileMode: Boolean(opts.wholeFileMode),
        },
        scopeInfo,
        bCtx
      );
    }
    const stmtTerminatorNote =
      SCOPE_SEMICOLON_LANGS.has(normLang) && !afterTrim
        ? ", including its terminating ';' (since none follows on this line)"
        : "";
    return finalizePlan(
      {
        granularity: CompletionGranularity.INLINE_STATEMENT,
        maxTokens: Math.max(32, Math.min(safeUserMax, 64)),
        multiLine: true,
        maxStatements: 1,
        maxNonEmptyLines: 4,
        stopOnBalancedStatement: true,
        stopOnBalancedDoubleNewline: true,
        singleMemberBlock: false,
        promptScopeHint: `Complete ONLY the current unfinished expression or statement at <CURSOR> (1 statement${stmtTerminatorNote}), then stop immediately; do NOT add extra statements.`,
        normLang,
        forHeaderParenDepthBeforeCaret,
        insideForHeaderBeforeCaret,
        wholeFileMode: Boolean(opts.wholeFileMode),
      },
      scopeInfo,
      bCtx
    );
  }

  // Blank / indented line
  if (scopeInfo.isMemberOrTopLevel) {
    return finalizePlan(
      {
        granularity: CompletionGranularity.SINGLE_BLOCK,
        maxTokens: Math.min(Math.max(safeUserMax, 112), 144),
        multiLine: true,
        maxStatements: 0,
        maxNonEmptyLines: 0,
        stopOnBalancedStatement: false,
        stopOnBalancedDoubleNewline: true,
        singleMemberBlock: true,
        promptScopeHint: "Complete ONLY ONE class member or method at <CURSOR> and stop; never output multiple methods.",
        normLang,
        forHeaderParenDepthBeforeCaret,
        insideForHeaderBeforeCaret,
        wholeFileMode: Boolean(opts.wholeFileMode),
      },
      scopeInfo,
      bCtx
    );
  }

  if (!scopeInfo.hasExecutableCodeAboveInBlock) {
    return finalizePlan(
      {
        granularity: CompletionGranularity.SINGLE_BLOCK,
        maxTokens: Math.min(Math.max(safeUserMax, 96), 128),
        multiLine: true,
        maxStatements: 0,
        maxNonEmptyLines: 0,
        stopOnBalancedStatement: false,
        stopOnBalancedDoubleNewline: true,
        singleMemberBlock: false,
        promptScopeHint: "Complete ONLY the concise body of this block at <CURSOR> and stop.",
        normLang,
        forHeaderParenDepthBeforeCaret,
        insideForHeaderBeforeCaret,
        wholeFileMode: Boolean(opts.wholeFileMode),
      },
      scopeInfo,
      bCtx
    );
  }

  return finalizePlan(
    {
      granularity: CompletionGranularity.SHORT_STATEMENT,
      maxTokens: Math.max(32, Math.min(safeUserMax, 64)),
      multiLine: true,
      maxStatements: 2,
      maxNonEmptyLines: 4,
      stopOnBalancedStatement: false,
      stopOnBalancedDoubleNewline: true,
      singleMemberBlock: false,
      promptScopeHint: "Output ONLY the next 1-2 concise statements (at most 4 lines) needed at <CURSOR>; do NOT generate a long multi-step block.",
      normLang,
      forHeaderParenDepthBeforeCaret,
      insideForHeaderBeforeCaret,
      wholeFileMode: Boolean(opts.wholeFileMode),
    },
    scopeInfo,
    bCtx
  );
}

/**
 * Checks whether the SSE stream buffer has completed its planned scope and
 * returns the clean truncated text to stop on, or null to continue streaming.
 */
function shouldEarlyStopScopeStream(accumulatedOrOpts, languageId, braceCtx, scopePlan) {
  let accumulated = accumulatedOrOpts;
  let lang = languageId;
  let bCtx = braceCtx;
  let plan = scopePlan;

  if (accumulatedOrOpts && typeof accumulatedOrOpts === "object") {
    accumulated = accumulatedOrOpts.accumulated || "";
    lang = accumulatedOrOpts.languageId || accumulatedOrOpts.normLang || "";
    bCtx = accumulatedOrOpts.braceCtx || null;
    plan = accumulatedOrOpts.scopePlan || accumulatedOrOpts.plan || null;
  }

  if (!accumulated || !plan) return null;
  if (!plan.multiLine) {
    const nl = accumulated.indexOf("\n");
    if (nl >= 0) return accumulated.slice(0, nl);
  }
  if (plan.granularity === CompletionGranularity.FULL_BLOCK) return null;
  if (!accumulated.trim()) return null;

  const normLang = normalizeLanguageId(lang || plan.normLang || "");
  const normAcc = normalizeTextLF(accumulated);
  const scan = scanCodeBrackets(normAcc, normLang, bCtx ? bCtx.prefixEndState : null);
  if (scan.parenDelta > 0 || scan.bracketDelta > 0 || scan.braceDelta > 0 || scan.openBraceStack.length > 0) {
    return null;
  }
  if (scan.unterminatedString || scan.endState.inBlockComment || scan.endState.inTextBlock) {
    return null;
  }
  if (
    plan.granularity !== CompletionGranularity.INLINE_STATEMENT &&
    bCtx &&
    scan.braceDelta + (bCtx.unclosedInnerBraces || 0) > 0
  ) {
    return null;
  }

  if (
    plan.stopOnBalancedDoubleNewline &&
    DOUBLE_BLANK_LINE_END.test(normAcc) &&
    hasExecutableCodeInAccumulated(normAcc, normLang, bCtx ? bCtx.prefixEndState : null)
  ) {
    return normAcc.replace(DOUBLE_BLANK_LINE_END, "").trimEnd();
  }

  const cutLine = findScopeCutLineIndex(normAcc, normLang, bCtx, plan, true, 0);
  if (cutLine >= 0) {
    const lines = normAcc.split("\n");
    return lines.slice(0, cutLine + 1).join("\n").trimEnd();
  }

  // Single-statement semicolon fast-stop for inline C-family statement completion
  if (
    plan.stopOnBalancedStatement &&
    plan.maxStatements === 1 &&
    SCOPE_SEMICOLON_LANGS.has(normLang)
  ) {
    const lines = normAcc.split("\n");
    const lastIdx = lines.length - 1;
    const trimmedCode = stripTrailingLineComment(lines[lastIdx], normLang).trimEnd();
    if (trimmedCode.endsWith(";")) {
      const accCode = collectAccumulatedCodeForHeaderCheck(lines, lastIdx, normLang, bCtx);
      if (!isInsideForHeader(accCode, getForHeaderDepth(bCtx, plan))) {
        return normAcc.trimEnd();
      }
    }
  }

  return null;
}

/**
 * Deterministic lexical truncation enforcing scope plan boundaries after streaming.
 */
function trimCompletionToScope(textOrOpts, scopePlanArg, languageIdArg, beforeOnLineArg, afterOnLineArg, braceCtxArg) {
  let text = textOrOpts;
  let plan = scopePlanArg;
  let lang = languageIdArg;
  let beforeOnLine = beforeOnLineArg;
  let afterOnLine = afterOnLineArg;
  let bCtx = braceCtxArg;
  let doc = null;
  let pos = null;

  if (textOrOpts && typeof textOrOpts === "object") {
    text = textOrOpts.text || "";
    plan = textOrOpts.scopePlan || textOrOpts.plan || null;
    lang = textOrOpts.languageId || textOrOpts.normLang || "";
    beforeOnLine = textOrOpts.beforeOnLine;
    afterOnLine = textOrOpts.afterOnLine;
    bCtx = textOrOpts.braceCtx || null;
    doc = textOrOpts.document || null;
    pos = textOrOpts.position || null;
  }

  if (!text || !plan || plan.granularity === CompletionGranularity.FULL_BLOCK) return text || "";
  if (!plan.multiLine) {
    const nl = text.indexOf("\n");
    return (nl >= 0 ? text.slice(0, nl) : text).trimEnd();
  }

  const normLang = normalizeLanguageId(lang || (doc && doc.languageId) || plan.normLang || "");
  const normText = normalizeTextLF(text);

  let curLine = "";
  let charIdx = 0;
  if (doc && pos && typeof doc.lineAt === "function") {
    try {
      curLine = doc.lineAt(pos.line).text || "";
      charIdx = clamp(pos.character || 0, 0, curLine.length);
    } catch {}
  } else {
    const before = typeof beforeOnLine === "string" ? beforeOnLine : "";
    const after = typeof afterOnLine === "string" ? afterOnLine : "";
    curLine = before + after;
    charIdx = before.length;
  }
  const afterTrim = (typeof afterOnLine === "string" ? afterOnLine : curLine.slice(charIdx)).trim();

  if (
    plan.granularity === CompletionGranularity.INLINE_STATEMENT &&
    afterTrim &&
    normText.includes("\n") &&
    (afterTrim[0] === ")" || afterTrim[0] === "]" || afterTrim[0] === "}" || afterTrim[0] === ";")
  ) {
    const inlineCut = findInlineClosedCut(normText, normLang, bCtx);
    if (inlineCut >= 0) {
      const clipped = normText.split("\n").slice(0, inlineCut + 1).join("\n").trimEnd();
      if (clipped) return clipped;
    }
  }

  const cursorIndentCols = !curLine.trim()
    ? indentWidth(curLine.slice(0, charIdx), 4)
    : 0;
  const cutLine = findScopeCutLineIndex(normText, normLang, bCtx, plan, false, cursorIndentCols);
  if (cutLine >= 0) {
    const clipped = normText.split("\n").slice(0, cutLine + 1).join("\n").trimEnd();
    if (clipped) return clipped;
  }

  return normText;
}

module.exports = {
  CompletionGranularity,
  SCOPE_SEMICOLON_LANGS,
  computeForHeaderParenDepthBeforeCaret,
  containsEntryPointMainDecl,
  detectSuppressDuplicateMain,
  planCompletionScope,
  shouldEarlyStopScopeStream,
  trimCompletionToScope,
};
