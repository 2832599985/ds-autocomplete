"use strict";

const vscode = require("vscode");
const {
  C_FAMILY_LANGS,
  BRACE_LANGS,
  HASH_COMMENT_LANGS,
  SLASH_LINE_EXTRA_LANGS,
  SLASH_BLOCK_EXTRA_LANGS,
  DASH_COMMENT_LANGS,
  REGEX_PREFIX_TOKENS,
  RE_JAVADOC_INLINE_CODE,
  RE_JAVADOC_LINK,
  RE_JAVADOC_HTML_TAG,
  indentWidth,
  safeLineAt,
} = require("./constants");

// ══════════════════════════════════════════════════════════════════════
// Lexical scanners — multi-language bracket/quote/comment state machine,
// code lexeme tokenizer, code-preservation guard, and Javadoc tag cleaner.
// ══════════════════════════════════════════════════════════════════════

function canStartJsRegex(tokens, lineHasNonWsBefore) {
  if (tokens.length === 0 || !lineHasNonWsBefore) return true;
  const prev = tokens[tokens.length - 1];
  const prev2 = tokens.length >= 2 ? tokens[tokens.length - 2] : "";
  if ((prev === "+" && prev2 === "+") || (prev === "-" && prev2 === "-")) return false;
  return REGEX_PREFIX_TOKENS.has(prev);
}

function scanJsRegexLiteral(text, start) {
  const n = text.length;
  let i = start + 1;
  let inClass = false;
  let hasBody = false;
  while (i < n) {
    const ch = text[i];
    if (ch === "\n" || ch === "\r") return -1;
    if (ch === "\\") {
      if (i + 1 >= n || text[i + 1] === "\n" || text[i + 1] === "\r") return -1;
      hasBody = true;
      i += 2;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      hasBody = true;
      i++;
      continue;
    }
    if (ch === "]" && inClass) {
      inClass = false;
      hasBody = true;
      i++;
      continue;
    }
    if (ch === "/" && !inClass) {
      if (!hasBody) return -1;
      i++;
      while (i < n && /[a-zA-Z]/.test(text[i])) i++;
      return i;
    }
    hasBody = true;
    i++;
  }
  return -1;
}

function cloneBracketState(s) {
  return {
    inBlockComment: !!(s && s.inBlockComment),
    blockCloseDelim: (s && s.blockCloseDelim) || "",
    inLineComment: !!(s && s.inLineComment),
    inTextBlock: !!(s && s.inTextBlock),
    inTripleSingle: !!(s && s.inTripleSingle),
    textBlockEscaped: !!(s && s.textBlockEscaped),
    inQuote: (s && s.inQuote) || "",
    quoteMultiLine: !!(s && s.quoteMultiLine),
    quoteEscape: !!(s && s.quoteEscape),
    rawCloseDelim: (s && s.rawCloseDelim) || "",
    inCsharpVerbatim: !!(s && s.inCsharpVerbatim),
    inTemplate: !!(s && s.inTemplate),
    templateExprBraceStack:
      s && Array.isArray(s.templateExprBraceStack) ? s.templateExprBraceStack.slice() : [],
    inRegex: !!(s && s.inRegex),
    regexInClass: !!(s && s.regexInClass),
    regexHasBody: !!(s && s.regexHasBody),
    escapeNext: !!(s && s.escapeNext),
    lineHasNonWsBefore: !!(s && s.lineHasNonWsBefore),
    lastTokens: s && Array.isArray(s.lastTokens) ? s.lastTokens.slice(-2) : [],
  };
}

function scanCodeBrackets(src, languageId, initialState = null) {
  const text = String(src || "").replace(/\r\n?/g, "\n");
  const lang = String(languageId || "").toLowerCase();
  const isPython = lang === "python";
  const isRust = lang === "rust";
  const isGo = lang === "go";
  const isJava = lang === "java";
  const isJson = lang === "json";
  const isCpp = lang === "cpp" || lang === "c";
  const isCsharp = lang === "csharp";
  const isPhp = lang === "php";
  const isJsTs =
    lang === "javascript" ||
    lang === "typescript" ||
    lang === "javascriptreact" ||
    lang === "typescriptreact";
  const isTripleEscaped =
    isJava || isPython || lang === "groovy" || lang === "swift" || lang === "dart";
  const isTripleRaw = lang === "kotlin" || lang === "scala" || isCsharp;
  const isHashLang = HASH_COMMENT_LANGS.has(lang);
  const isSlashLine = C_FAMILY_LANGS.has(lang) || SLASH_LINE_EXTRA_LANGS.has(lang) || !lang;
  const isSlashBlock = C_FAMILY_LANGS.has(lang) || SLASH_BLOCK_EXTRA_LANGS.has(lang) || !lang;
  const isDashLang = DASH_COMMENT_LANGS.has(lang);

  const state = cloneBracketState(initialState);
  const initTemplateDepth = state.templateExprBraceStack.length;
  const pushToken = (tok) => {
    state.lastTokens.push(tok);
    if (state.lastTokens.length > 2) state.lastTokens.shift();
  };

  const lines = text.split("\n");
  const lineIndents = lines.map((l) => l.match(/^[ \t]*/)[0]);
  const lineMetrics = [];
  const openBraceStack = [];
  const unmatchedCloses = [];

  let openBraces = 0;
  let closeBraces = 0;
  let parenDelta = 0;
  let bracketDelta = 0;
  let braceDepth = 0;
  let minBraceDepth = 0;

  let line = 0;
  let lineStartIdx = 0;
  let lineBraceDelta = 0;
  let lineMinDepth = 0;
  let lastCodeChar = "";

  const flushLine = () => {
    lineMetrics.push({
      braceDelta: lineBraceDelta,
      minDepth: lineMinDepth,
      endsWithCodeOpenBrace: lastCodeChar === "{",
      indent: lineIndents[line] || "",
    });
    lineBraceDelta = 0;
    lineMinDepth = 0;
    lastCodeChar = "";
    state.lineHasNonWsBefore = false;
    line++;
  };

  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i];

    if (state.inLineComment) {
      if (c === "\n") {
        state.inLineComment = false;
        flushLine();
        lineStartIdx = i + 1;
      }
      i++;
      continue;
    }

    if (state.inBlockComment) {
      if (c === "\n") {
        flushLine();
        lineStartIdx = i + 1;
        i++;
        continue;
      }
      const closeDelim = state.blockCloseDelim || "*/";
      if (text.startsWith(closeDelim, i)) {
        state.inBlockComment = false;
        state.blockCloseDelim = "";
        i += closeDelim.length;
        continue;
      }
      i++;
      continue;
    }

    if (state.inTextBlock || state.inTripleSingle) {
      const delim = state.inTextBlock ? '"""' : "'''";
      if (c === "\n") {
        state.escapeNext = false;
        flushLine();
        lineStartIdx = i + 1;
        i++;
        continue;
      }
      if (state.escapeNext) {
        state.escapeNext = false;
        i++;
        continue;
      }
      if (state.textBlockEscaped && c === "\\") {
        state.escapeNext = true;
        i++;
        continue;
      }
      if (text.startsWith(delim, i)) {
        state.inTextBlock = false;
        state.inTripleSingle = false;
        state.textBlockEscaped = false;
        lastCodeChar = '"';
        state.lineHasNonWsBefore = true;
        pushToken(delim);
        i += 3;
        continue;
      }
      i++;
      continue;
    }

    if (state.rawCloseDelim) {
      if (c === "\n") {
        flushLine();
        lineStartIdx = i + 1;
        i++;
        continue;
      }
      if (text.startsWith(state.rawCloseDelim, i)) {
        const dlen = state.rawCloseDelim.length;
        state.rawCloseDelim = "";
        lastCodeChar = '"';
        state.lineHasNonWsBefore = true;
        pushToken('""');
        i += dlen;
        continue;
      }
      i++;
      continue;
    }

    if (state.inCsharpVerbatim) {
      if (c === "\n") {
        flushLine();
        lineStartIdx = i + 1;
        i++;
        continue;
      }
      if (c === '"') {
        if (text[i + 1] === '"') {
          i += 2;
          continue;
        }
        state.inCsharpVerbatim = false;
        lastCodeChar = '"';
        state.lineHasNonWsBefore = true;
        pushToken('""');
        i++;
        continue;
      }
      i++;
      continue;
    }

    if (state.inTemplate) {
      if (c === "\n") {
        state.escapeNext = false;
        flushLine();
        lineStartIdx = i + 1;
        i++;
        continue;
      }
      if (state.escapeNext) {
        state.escapeNext = false;
        i++;
        continue;
      }
      if (c === "\\") {
        state.escapeNext = true;
        i++;
        continue;
      }
      if (c === "$" && text[i + 1] === "{") {
        state.inTemplate = false;
        state.templateExprBraceStack.push(0);
        lastCodeChar = "${";
        state.lineHasNonWsBefore = true;
        pushToken("${");
        i += 2;
        continue;
      }
      if (c === "`") {
        state.inTemplate = false;
        lastCodeChar = "`";
        state.lineHasNonWsBefore = true;
        pushToken("`");
        i++;
        continue;
      }
      i++;
      continue;
    }

    if (state.inQuote) {
      if (c === "\n") {
        const escapedNl = state.escapeNext;
        state.escapeNext = false;
        if (!state.quoteMultiLine && !escapedNl) {
          state.inQuote = "";
          state.quoteEscape = false;
        }
        flushLine();
        lineStartIdx = i + 1;
        i++;
        continue;
      }
      if (state.escapeNext) {
        state.escapeNext = false;
        i++;
        continue;
      }
      if (state.quoteEscape && c === "\\") {
        state.escapeNext = true;
        i++;
        continue;
      }
      if (c === state.inQuote) {
        const q = state.inQuote;
        state.inQuote = "";
        state.quoteMultiLine = false;
        state.quoteEscape = false;
        lastCodeChar = q;
        state.lineHasNonWsBefore = true;
        pushToken(q + q);
        i++;
        continue;
      }
      i++;
      continue;
    }

    if (state.inRegex) {
      if (c === "\n") {
        state.inRegex = false;
        state.regexInClass = false;
        state.regexHasBody = false;
        state.escapeNext = false;
        flushLine();
        lineStartIdx = i + 1;
        i++;
        continue;
      }
      if (state.escapeNext) {
        state.escapeNext = false;
        state.regexHasBody = true;
        i++;
        continue;
      }
      if (c === "\\") {
        state.escapeNext = true;
        state.regexHasBody = true;
        i++;
        continue;
      }
      if (c === "[") {
        state.regexInClass = true;
        state.regexHasBody = true;
        i++;
        continue;
      }
      if (c === "]" && state.regexInClass) {
        state.regexInClass = false;
        state.regexHasBody = true;
        i++;
        continue;
      }
      if (c === "/" && !state.regexInClass) {
        state.inRegex = false;
        state.regexHasBody = false;
        i++;
        while (i < n && /[a-zA-Z]/.test(text[i])) i++;
        lastCodeChar = "/";
        state.lineHasNonWsBefore = true;
        pushToken("/re/");
        continue;
      }
      state.regexHasBody = true;
      i++;
      continue;
    }

    // Code context
    if (c === "\n") {
      flushLine();
      lineStartIdx = i + 1;
      i++;
      continue;
    }
    if (c === " " || c === "\t") {
      i++;
      continue;
    }

    if (isSlashLine && c === "/" && text[i + 1] === "/") {
      state.inLineComment = true;
      i += 2;
      continue;
    }
    if (isSlashBlock && c === "/" && text[i + 1] === "*") {
      state.inBlockComment = true;
      state.blockCloseDelim = "*/";
      i += 2;
      continue;
    }
    if (isHashLang && c === "#") {
      state.inLineComment = true;
      i++;
      continue;
    }
    if (isDashLang && c === "-" && text[i + 1] === "-") {
      if (lang === "lua" && text.startsWith("--[[", i)) {
        state.inBlockComment = true;
        state.blockCloseDelim = "]]";
        i += 4;
      } else {
        state.inLineComment = true;
        i += 2;
      }
      continue;
    }

    if (
      isJsTs &&
      c === "/" &&
      text[i + 1] !== "/" &&
      text[i + 1] !== "*" &&
      text[i - 1] !== "<" &&
      state.lastTokens[state.lastTokens.length - 1] !== "<" &&
      canStartJsRegex(state.lastTokens, state.lineHasNonWsBefore)
    ) {
      const regexEnd = scanJsRegexLiteral(text, i);
      if (regexEnd > i) {
        lastCodeChar = "/";
        state.lineHasNonWsBefore = true;
        pushToken(text.slice(i, regexEnd));
        i = regexEnd;
        continue;
      }
      if (text.indexOf("\n", i + 1) < 0) {
        state.inRegex = true;
        state.regexInClass = false;
        state.regexHasBody = false;
        i++;
        continue;
      }
    }

    if (
      isPython &&
      (c === "r" || c === "R") &&
      (text.startsWith('"""', i + 1) || text.startsWith("'''", i + 1)) &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(text[i - 1]))
    ) {
      if (text.startsWith('"""', i + 1)) state.inTextBlock = true;
      else state.inTripleSingle = true;
      state.textBlockEscaped = false;
      lastCodeChar = text[i + 1];
      state.lineHasNonWsBefore = true;
      i += 4;
      continue;
    }

    if ((isTripleEscaped || isTripleRaw) && text.startsWith('"""', i)) {
      state.inTextBlock = true;
      state.textBlockEscaped = isTripleEscaped;
      lastCodeChar = '"';
      state.lineHasNonWsBefore = true;
      i += 3;
      continue;
    }
    if ((isPython || lang === "dart") && text.startsWith("'''", i)) {
      state.inTripleSingle = true;
      state.textBlockEscaped = true;
      lastCodeChar = "'";
      state.lineHasNonWsBefore = true;
      i += 3;
      continue;
    }

    if (
      isRust &&
      (c === "r" || ((c === "b" || c === "c") && text[i + 1] === "r")) &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(text[i - 1]))
    ) {
      let j = c === "r" ? i + 1 : i + 2;
      let hashes = 0;
      while (j < n && text[j] === "#") { hashes++; j++; }
      if (text[j] === '"') {
        state.rawCloseDelim = '"' + "#".repeat(hashes);
        lastCodeChar = '"';
        state.lineHasNonWsBefore = true;
        i = j + 1;
        continue;
      }
    }

    if (isCpp && c === "R" && text[i + 1] === '"' && (i === 0 || !/[A-Za-z0-9_$]/.test(text[i - 1]))) {
      const m = text.slice(i, i + 32).match(/^R"([^()\s\\]{0,16})\(/);
      if (m) {
        state.rawCloseDelim = ")" + m[1] + '"';
        lastCodeChar = '"';
        state.lineHasNonWsBefore = true;
        i += m[0].length;
        continue;
      }
    }

    if (
      isCsharp &&
      ((c === "@" && text[i + 1] === '"') ||
        ((c === "$" || c === "@") &&
          (text[i + 1] === "@" || text[i + 1] === "$") &&
          text[i + 2] === '"'))
    ) {
      state.inCsharpVerbatim = true;
      lastCodeChar = '"';
      state.lineHasNonWsBefore = true;
      i += c === "@" && text[i + 1] === '"' ? 2 : 3;
      continue;
    }

    if (isJsTs && c === "`") {
      state.inTemplate = true;
      lastCodeChar = "`";
      state.lineHasNonWsBefore = true;
      i++;
      continue;
    }

    if (isGo && c === "`") {
      state.inQuote = "`";
      state.quoteMultiLine = true;
      state.quoteEscape = false;
      lastCodeChar = "`";
      state.lineHasNonWsBefore = true;
      i++;
      continue;
    }

    if (c === '"') {
      state.inQuote = '"';
      state.quoteMultiLine = isPhp;
      state.quoteEscape = true;
      lastCodeChar = '"';
      state.lineHasNonWsBefore = true;
      i++;
      continue;
    }

    if (c === "'" && !isJson) {
      if (isCpp && i > 0 && /\d/.test(text[i - 1]) && i + 1 < n && /[\da-fA-FxXbB]/.test(text[i + 1])) {
        i++;
        continue;
      }
      if (isRust) {
        const isCharLiteral =
          text[i + 1] === "\\" ||
          (i + 2 < n && text[i + 2] === "'" && text[i + 1] !== "'" && text[i + 1] !== "\n");
        if (!isCharLiteral) {
          let j = i + 1;
          while (j < n && /[A-Za-z0-9_$]/.test(text[j])) j++;
          const tok = text.slice(i, j);
          lastCodeChar = tok.slice(-1);
          state.lineHasNonWsBefore = true;
          pushToken(tok);
          i = j;
          continue;
        }
      }
      state.inQuote = "'";
      state.quoteMultiLine = isPhp;
      state.quoteEscape = true;
      lastCodeChar = "'";
      state.lineHasNonWsBefore = true;
      i++;
      continue;
    }

    if (/[A-Za-z_$\d]/.test(c)) {
      const start = i;
      i++;
      while (i < n && /[A-Za-z_$\d]/.test(text[i])) i++;
      lastCodeChar = text[i - 1];
      state.lineHasNonWsBefore = true;
      pushToken(text.slice(start, i));
      continue;
    }

    if (c === "{") {
      if (isJsTs && state.templateExprBraceStack.length > 0) {
        state.templateExprBraceStack[state.templateExprBraceStack.length - 1]++;
      }
      openBraces++;
      braceDepth++;
      lineBraceDelta++;
      openBraceStack.push({ line, col: i - lineStartIdx, indent: lineIndents[line] || "" });
      lastCodeChar = "{";
      state.lineHasNonWsBefore = true;
      pushToken("{");
      i++;
      continue;
    }

    if (c === "}") {
      if (isJsTs && state.templateExprBraceStack.length > 0) {
        const topIdx = state.templateExprBraceStack.length - 1;
        if (state.templateExprBraceStack[topIdx] === 0) {
          state.templateExprBraceStack.pop();
          state.inTemplate = true;
          lastCodeChar = "}";
          state.lineHasNonWsBefore = true;
          pushToken("}");
          i++;
          continue;
        }
        state.templateExprBraceStack[topIdx]--;
      }
      closeBraces++;
      braceDepth--;
      lineBraceDelta--;
      if (braceDepth < minBraceDepth) minBraceDepth = braceDepth;
      if (lineBraceDelta < lineMinDepth) lineMinDepth = lineBraceDelta;
      if (openBraceStack.length > 0) {
        openBraceStack.pop();
      } else {
        unmatchedCloses.push({
          line,
          col: i - lineStartIdx,
          indent: lineIndents[line] || "",
          text: lines[line] || "",
        });
      }
      lastCodeChar = "}";
      state.lineHasNonWsBefore = true;
      pushToken("}");
      i++;
      continue;
    }

    if (c === "(") parenDelta++;
    else if (c === ")") parenDelta--;
    else if (c === "[") bracketDelta++;
    else if (c === "]") bracketDelta--;

    lastCodeChar = c;
    state.lineHasNonWsBefore = true;
    pushToken(c);
    i++;
  }

  flushLine();

  const unterminatedString = !!(
    state.inQuote ||
    state.inTextBlock ||
    state.inTripleSingle ||
    state.rawCloseDelim ||
    state.inCsharpVerbatim ||
    state.inTemplate ||
    state.templateExprBraceStack.length > initTemplateDepth ||
    state.inRegex
  );

  return {
    openBraces,
    closeBraces,
    braceDelta: openBraces - closeBraces,
    parenDelta,
    bracketDelta,
    minBraceDepth,
    unterminatedString,
    lineMetrics,
    openBraceStack,
    unmatchedCloses,
    endState: cloneBracketState(state),
  };
}

function isInsideStringOrCommentState(st) {
  return !!(
    st &&
    (st.inBlockComment ||
      st.inLineComment ||
      st.inTextBlock ||
      st.inTripleSingle ||
      st.inQuote ||
      st.rawCloseDelim ||
      st.inCsharpVerbatim ||
      st.inTemplate ||
      st.inRegex)
  );
}

function analyzeCursorBraceContext(document, position) {
  const langId = String((document && document.languageId) || "").toLowerCase();
  if (!BRACE_LANGS.has(langId)) {
    return {
      isBraceLang: false,
      inCodeContext: false,
      prefixEndState: null,
      docPreDelta: 0,
      docSufDelta: 0,
      docNetBefore: 0,
      immediateSuffixTrim: "",
      immediateSuffixStartsClose: false,
      sufLeadingCloses: [],
      innerUnclosedIndent: "",
      localImmediateCloseMatchesPrefix: false,
      suffixHasOuterCloseOnly: false,
      unclosedInnerBraces: 0,
      scanPrefix: null,
      scanSuffix: null,
    };
  }
  const fullText = document.getText();
  const endPos = document.positionAt(fullText.length);
  const prefixFull = document.getText(new vscode.Range(new vscode.Position(0, 0), position));
  const suffixFull = document.getText(new vscode.Range(position, endPos));
  const scanPrefix = scanCodeBrackets(prefixFull, langId);
  const st = scanPrefix.endState;
  const inCodeContext = !isInsideStringOrCommentState(st);
  const scanSuffix = scanCodeBrackets(suffixFull, langId, st);
  const docPreDelta = scanPrefix.braceDelta;
  const docSufDelta = scanSuffix.braceDelta;
  const docNetBefore = docPreDelta + docSufDelta;

  const curLineText = safeLineAt(document, position.line).text;
  const curLineIndent = curLineText.match(/^[ \t]*/)[0];
  const afterOnLineCur = curLineText.slice(position.character);

  const sufLines = suffixFull.replace(/\r\n?/g, "\n").split("\n");
  const firstSufIdx = sufLines.findIndex((l) => l.trim().length > 0);
  const immediateSuffixTrim = firstSufIdx >= 0 ? sufLines[firstSufIdx].trim() : "";
  const immediateSuffixStartsClose = /^\}/.test(immediateSuffixTrim);
  const firstSufLineIndent =
    firstSufIdx >= 0
      ? firstSufIdx === 0
        ? curLineIndent
        : sufLines[firstSufIdx].match(/^[ \t]*/)[0]
      : "";

  const sufLeadingCloses = [];
  if (firstSufIdx >= 0) {
    for (let idx = firstSufIdx; idx < sufLines.length; idx++) {
      const t = sufLines[idx].trim();
      if (!t) continue;
      if (!/^\}/.test(t)) break;
      sufLeadingCloses.push(t);
      if (sufLeadingCloses.length >= 6) break;
    }
  }

  const innerUnclosedIndent =
    scanPrefix.openBraceStack.length > 0
      ? scanPrefix.openBraceStack[scanPrefix.openBraceStack.length - 1].indent
      : "";

  const localImmediateCloseMatchesPrefix =
    (scanPrefix.openBraceStack.length > 0 && afterOnLineCur.trimStart().startsWith("}")) ||
    (scanPrefix.openBraceStack.length > 0 &&
      immediateSuffixStartsClose &&
      indentWidth(firstSufLineIndent, 4) >= indentWidth(innerUnclosedIndent, 4));

  const firstUnmatchedCloseIndent =
    scanSuffix.unmatchedCloses.length > 0
      ? scanSuffix.unmatchedCloses[0].line === 0
        ? curLineIndent
        : scanSuffix.unmatchedCloses[0].indent
      : "";

  const suffixHasOuterCloseOnly =
    docNetBefore > 0 &&
    scanPrefix.openBraceStack.length >= 2 &&
    scanSuffix.unmatchedCloses.length > 0 &&
    indentWidth(firstUnmatchedCloseIndent, 4) < indentWidth(innerUnclosedIndent, 4);

  const unclosedInnerBraces = localImmediateCloseMatchesPrefix
    ? 0
    : Math.max(0, Math.min(scanPrefix.openBraceStack.length, docNetBefore));

  return {
    isBraceLang: true,
    inCodeContext,
    prefixEndState: st,
    docPreDelta,
    docSufDelta,
    docNetBefore,
    immediateSuffixTrim,
    immediateSuffixStartsClose,
    sufLeadingCloses,
    innerUnclosedIndent,
    localImmediateCloseMatchesPrefix,
    suffixHasOuterCloseOnly,
    unclosedInnerBraces,
    scanPrefix,
    scanSuffix,
  };
}

function scanCodeLexemes(src, languageId, opts = {}) {
  const text = String(src || "").replace(/\r\n?/g, "\n");
  const lang = String(languageId || "").toLowerCase();
  const isPython = lang === "python";
  const isRust = lang === "rust";
  const isGo = lang === "go";
  const isJava = lang === "java";
  const isJsTs =
    lang === "javascript" ||
    lang === "typescript" ||
    lang === "javascriptreact" ||
    lang === "typescriptreact";
  const isSingleLineStringLang = isJava || isJsTs || isPython || isGo || isRust || lang === "c" || lang === "cpp" || lang === "csharp" || lang === "kotlin";
  const isHashLang = HASH_COMMENT_LANGS.has(lang);
  const isSlashLine = C_FAMILY_LANGS.has(lang) || SLASH_LINE_EXTRA_LANGS.has(lang) || !lang;
  const isSlashBlock = C_FAMILY_LANGS.has(lang) || SLASH_BLOCK_EXTRA_LANGS.has(lang) || !lang;
  const isDashLang = DASH_COMMENT_LANGS.has(lang);
  const isHtmlLang = lang === "html" || lang === "xml" || lang === "svg" || lang === "vue" || lang === "svelte";
  const stopOnLineComment = !!opts.stopOnLineComment;

  const tokens = [];
  const n = text.length;
  let i = 0;
  let parenDepth = 0;
  let lineHasNonWsBefore = false;

  while (i < n) {
    const c = text[i];
    if (c === "\n") {
      lineHasNonWsBefore = false;
      i++;
      continue;
    }
    if (c === " " || c === "\t") {
      i++;
      continue;
    }

    if (isSlashLine && c === "/" && text[i + 1] === "/") {
      if (stopOnLineComment) return { tokens, lineCommentIndex: i };
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (isSlashBlock && c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) i++;
      if (i < n) i += 2;
      continue;
    }
    if (isHashLang && c === "#") {
      if (stopOnLineComment) return { tokens, lineCommentIndex: i };
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (isDashLang && c === "-" && text[i + 1] === "-") {
      if (lang === "lua" && text.startsWith("--[[", i)) {
        i += 4;
        const endIdx = text.indexOf("]]", i);
        i = endIdx >= 0 ? endIdx + 2 : n;
        continue;
      }
      if (stopOnLineComment) return { tokens, lineCommentIndex: i };
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (isHtmlLang && c === "<" && text.startsWith("<!--", i)) {
      const endIdx = text.indexOf("-->", i + 4);
      i = endIdx >= 0 ? endIdx + 3 : n;
      continue;
    }

    if (isJsTs && c === "/" && text[i + 1] !== "/" && text[i + 1] !== "*" && canStartJsRegex(tokens, lineHasNonWsBefore)) {
      const regexEnd = scanJsRegexLiteral(text, i);
      if (regexEnd > i) {
        tokens.push(text.slice(i, regexEnd));
        lineHasNonWsBefore = true;
        i = regexEnd;
        continue;
      }
    }

    if (isPython && parenDepth === 0 && !lineHasNonWsBefore) {
      let qStart = i;
      if ((c === "r" || c === "R" || c === "u" || c === "U") &&
          (text.startsWith('"""', i + 1) || text.startsWith("'''", i + 1))) {
        qStart = i + 1;
      }
      const delim = text.startsWith('"""', qStart) ? '"""' : (text.startsWith("'''", qStart) ? "'''" : "");
      if (delim) {
        let j = qStart + 3;
        while (j < n) {
          if (text[j] === "\\") { j += 2; continue; }
          if (text.startsWith(delim, j)) { j += 3; break; }
          j++;
        }
        let k = j;
        while (k < n && (text[k] === " " || text[k] === "\t")) k++;
        if (k >= n || text[k] === "\n" || text[k] === "#") {
          while (k < n && text[k] !== "\n") k++;
          i = k;
          continue;
        }
      }
    }

    if ((isPython || isJava) && (text.startsWith('"""', i) || (isPython && text.startsWith("'''", i)))) {
      const delim = text.slice(i, i + 3);
      const start = i;
      i += 3;
      while (i < n) {
        if (text[i] === "\\") { i += 2; continue; }
        if (text.startsWith(delim, i)) { i += 3; break; }
        i++;
      }
      tokens.push(text.slice(start, i));
      lineHasNonWsBefore = true;
      continue;
    }

    if (c === '"' || (c === "`" && (isJsTs || isGo)) || (c === "'" && (!isRust || text[i + 1] === "\\" || text[i + 2] === "'"))) {
      const quote = c;
      const start = i;
      i++;
      const allowEscape = !(isGo && quote === "`");
      while (i < n) {
        if (allowEscape && text[i] === "\\") { i += 2; continue; }
        if (text[i] === "\n" && quote !== "`" && isSingleLineStringLang) break;
        if (text[i] === quote) { i++; break; }
        i++;
      }
      tokens.push(text.slice(start, i));
      lineHasNonWsBefore = true;
      continue;
    }

    if (/[A-Za-z_$\d]/.test(c)) {
      const start = i;
      i++;
      while (i < n && /[A-Za-z_$\d]/.test(text[i])) i++;
      tokens.push(text.slice(start, i));
      lineHasNonWsBefore = true;
      continue;
    }

    if (c === "(" || c === "[" || c === "{") parenDepth++;
    else if (c === ")" || c === "]" || c === "}") parenDepth = Math.max(0, parenDepth - 1);
    tokens.push(c);
    lineHasNonWsBefore = true;
    i++;
  }
  return { tokens, lineCommentIndex: -1 };
}

function stripTrailingLineComment(line, languageId) {
  const { lineCommentIndex } = scanCodeLexemes(line, languageId, { stopOnLineComment: true });
  return lineCommentIndex >= 0 ? line.slice(0, lineCommentIndex).trimEnd() : line;
}

function tokenizeWithoutComments(src, languageId) {
  return scanCodeLexemes(src, languageId).tokens;
}

function hasOmissionPlaceholder(originalText, candidateText) {
  const origLines = new Set(
    String(originalText || "")
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
  );
  const candLines = String(candidateText || "").replace(/\r\n?/g, "\n").split("\n");
  const rePlaceholder = /^(?:(?:\/\/|#|--|\/\*+|\*)\s*(?:\.\.\.|…)|(?:\.\.\.|…)\s*$|(?:\/\/|#|--|\/\*|\*).*?(?:其余代码|其余部分|此处省略|代码略|代码同上|existing code|rest of (?:the )?(?:file|code)|unchanged code|omitted))/i;
  const reBlockEllipsis = /^\/\*\s*(?:\.\.\.|…)\s*\*\/$/;
  for (const raw of candLines) {
    const t = raw.trim();
    if (!t || origLines.has(t)) continue;
    if (rePlaceholder.test(t) || reBlockEllipsis.test(t)) return true;
  }
  return false;
}

function verifyCodePreserved(originalText, candidateText, languageId) {
  const orig = String(originalText || "").replace(/\r\n?/g, "\n");
  const cand = String(candidateText || "").replace(/\r\n?/g, "\n");
  if (!cand.trim()) return { ok: false, reason: "empty" };
  if (hasOmissionPlaceholder(orig, cand)) return { ok: false, reason: "placeholder" };

  const origTokens = tokenizeWithoutComments(orig, languageId);
  const candTokens = tokenizeWithoutComments(cand, languageId);

  if (origTokens.length === 0) {
    return candTokens.length === 0 ? { ok: true } : { ok: false, reason: "code_added" };
  }
  if (candTokens.length === origTokens.length && origTokens.every((t, i) => t === candTokens[i])) {
    return { ok: true };
  }
  return { ok: false, reason: "code_modified" };
}

function cleanDocCommentBlock(block) {
  const eol = block.includes("\r\n") ? "\r\n" : "\n";
  const normBlock = block.replace(/\r\n?/g, "\n");
  const rawInner = normBlock.slice(3, -2);
  const origLines = rawInner.split("\n");

  const stripTags = (s) =>
    s
      .replace(RE_JAVADOC_INLINE_CODE, (_m, ws, body) =>
        ws.includes("\n") ? body.replace(/^[ \t]*\*[ \t]?/, "") : body
      )
      .replace(RE_JAVADOC_LINK, (_m, target, label) => {
        const cleanTarget = target.replace(/\r?\n[ \t]*\*[ \t]?/g, "").trim();
        const cleanLabel = (label || "")
          .replace(/\r?\n[ \t]*\*[ \t]?/g, " ")
          .replace(/^[ \t]*\*[ \t]?/, "")
          .trim();
        return cleanLabel || cleanTarget;
      })
      .replace(RE_JAVADOC_HTML_TAG, "");

  if (origLines.length === 1) {
    const cleaned = stripTags(rawInner);
    if (cleaned === rawInner) return block;
    const trimmed = cleaned.trim();
    return trimmed ? `/** ${trimmed} */` : "";
  }

  const text = stripTags(rawInner);
  if (text === rawInner) return block;

  const cleanedLines = text.split("\n");
  const headLine = cleanedLines[0].replace(/[ \t]+$/, "");
  const rawTail = cleanedLines[cleanedLines.length - 1];
  const tailIsOnlyClose = /^[ \t]*(?:\*[ \t]*)?$/.test(rawTail);
  const closeIndent = (rawTail.match(/^([ \t]*)/) || [""])[0];
  const tailContent = tailIsOnlyClose ? "" : rawTail.replace(/[ \t]+$/, "");

  const origMiddle = origLines.slice(1, -1);
  const middleLines = cleanedLines.slice(1, -1);
  const sameLineCount = cleanedLines.length === origLines.length;
  const keptMiddle = [];

  for (let k = 0; k < middleLines.length; k++) {
    const line = middleLines[k].replace(/[ \t]+$/, "");
    const isNowBlank = /^\s*\*?\s*$/.test(line);
    if (isNowBlank) {
      const wasOrigBlank = sameLineCount && /^\s*\*?\s*$/.test(origMiddle[k]);
      if (!wasOrigBlank) continue;
      if (keptMiddle.length > 0 && /^\s*\*?\s*$/.test(keptMiddle[keptMiddle.length - 1])) continue;
      keptMiddle.push(line);
    } else {
      keptMiddle.push(line);
    }
  }

  while (keptMiddle.length > 0 && /^\s*\*?\s*$/.test(keptMiddle[0])) keptMiddle.shift();
  while (keptMiddle.length > 0 && /^\s*\*?\s*$/.test(keptMiddle[keptMiddle.length - 1])) keptMiddle.pop();

  const headTrim = headLine.trim();
  if (keptMiddle.length === 0) {
    if (!headTrim && tailIsOnlyClose) return "";
    if (headTrim && tailIsOnlyClose) return `/** ${headTrim} */`;
    if (!headTrim && !tailIsOnlyClose) {
      const single = tailContent.replace(/^\s*\*?\s*/, "").trim();
      return single ? `/** ${single} */` : "";
    }
  }

  const first = headTrim ? `/** ${headTrim}` : "/**";
  const last = tailIsOnlyClose ? `${closeIndent}*/` : `${tailContent} */`;
  return [first, ...keptMiddle, last].join(eol);
}

function stripDocCommentTags(code, languageId) {
  const src = String(code || "");
  if (!src) return src;
  const lang = String(languageId || "").toLowerCase();
  if (lang && !C_FAMILY_LANGS.has(lang)) return src;

  const isJava = lang === "java";
  const isJsTs =
    lang === "javascript" ||
    lang === "typescript" ||
    lang === "javascriptreact" ||
    lang === "typescriptreact";
  const isGo = lang === "go";
  const isRust = lang === "rust";
  const isCsharp = lang === "csharp";
  const isCpp = lang === "cpp" || lang === "c";
  const isPhp = lang === "php";
  const isTripleRaw = lang === "kotlin" || lang === "scala";
  const isTripleEscaped = isJava || lang === "groovy";

  const n = src.length;
  let i = 0;
  let lastEmit = 0;
  let out = "";
  const tokens = [];
  let lineHasNonWsBefore = false;
  const templateBraceStack = [];

  const scanTemplateString = () => {
    while (i < n) {
      const ch = src[i];
      if (ch === "\\") { i += 2; continue; }
      if (ch === "$" && src[i + 1] === "{") {
        i += 2;
        templateBraceStack.push(0);
        tokens.push("${");
        lineHasNonWsBefore = true;
        return;
      }
      if (ch === "`") {
        i++;
        tokens.push("`");
        lineHasNonWsBefore = true;
        return;
      }
      if (ch === "\n") lineHasNonWsBefore = false;
      i++;
    }
  };

  while (i < n) {
    const c = src[i];
    if (c === "\n") {
      lineHasNonWsBefore = false;
      i++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      i++;
      continue;
    }

    if (c === "/" && src[i + 1] === "/") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }

    if (isPhp && c === "#") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }

    if (c === "/" && src[i + 1] === "*") {
      const start = i;
      const isDoc = src[i + 2] === "*" && src[i + 3] !== "/";
      const closeIdx = src.indexOf("*/", i + 2);
      if (closeIdx < 0) {
        i = n;
        break;
      }
      const end = closeIdx + 2;
      if (isDoc) {
        const block = src.slice(start, end);
        const cleaned = cleanDocCommentBlock(block);
        if (cleaned !== block) {
          if (cleaned === "") {
            let b = start - 1;
            while (b >= 0 && (src[b] === " " || src[b] === "\t")) b--;
            const onlyWsBefore = b < 0 || src[b] === "\n" || src[b] === "\r";
            const leadingWsStart = Math.max(lastEmit, b + 1);
            let f = end;
            while (f < n && (src[f] === " " || src[f] === "\t")) f++;
            const onlyWsAfter = f >= n || src[f] === "\r" || src[f] === "\n";

            if (onlyWsBefore && onlyWsAfter) {
              if (f < n && src[f] === "\r" && src[f + 1] === "\n") f += 2;
              else if (f < n && (src[f] === "\r" || src[f] === "\n")) f += 1;
              out += src.slice(lastEmit, leadingWsStart);
              lastEmit = f;
              i = f;
              lineHasNonWsBefore = false;
              continue;
            }
            if (!onlyWsBefore && onlyWsAfter) {
              out += src.slice(lastEmit, leadingWsStart);
              lastEmit = f;
              i = f;
              continue;
            }
            out += src.slice(lastEmit, start);
            lastEmit = f;
            i = f;
            continue;
          }
          out += src.slice(lastEmit, start) + cleaned;
          lastEmit = end;
        }
      }
      if (src.slice(start, end).includes("\n")) lineHasNonWsBefore = false;
      i = end;
      continue;
    }

    if (isJsTs && c === "/" && src[i + 1] !== "/" && src[i + 1] !== "*" && src[i - 1] !== "<" && canStartJsRegex(tokens, lineHasNonWsBefore)) {
      const regexEnd = scanJsRegexLiteral(src, i);
      if (regexEnd > i) {
        tokens.push(src.slice(i, regexEnd));
        lineHasNonWsBefore = true;
        i = regexEnd;
        continue;
      }
    }

    if ((isTripleEscaped || isTripleRaw) && src.startsWith('"""', i)) {
      const start = i;
      i += 3;
      while (i < n) {
        if (isTripleEscaped && src[i] === "\\") { i += 2; continue; }
        if (src.startsWith('"""', i)) { i += 3; break; }
        i++;
      }
      tokens.push(src.slice(start, i));
      lineHasNonWsBefore = true;
      continue;
    }

    if (isRust && (c === "r" || ((c === "b" || c === "c") && src[i + 1] === "r")) && (i === 0 || !/[A-Za-z0-9_$]/.test(src[i - 1]))) {
      let j = c === "r" ? i + 1 : i + 2;
      let hashes = 0;
      while (j < n && src[j] === "#") { hashes++; j++; }
      if (src[j] === '"') {
        const start = i;
        i = j + 1;
        const closing = '"' + "#".repeat(hashes);
        const endIdx = src.indexOf(closing, i);
        i = endIdx >= 0 ? endIdx + closing.length : n;
        tokens.push(src.slice(start, i));
        lineHasNonWsBefore = true;
        continue;
      }
    }

    if (isCpp && c === "R" && src[i + 1] === '"' && (i === 0 || !/[A-Za-z0-9_$]/.test(src[i - 1]))) {
      const m = src.slice(i, i + 32).match(/^R"([^()\s\\]{0,16})\(/);
      if (m) {
        const start = i;
        const closing = ")" + m[1] + '"';
        const endIdx = src.indexOf(closing, i + m[0].length);
        i = endIdx >= 0 ? endIdx + closing.length : n;
        tokens.push(src.slice(start, i));
        lineHasNonWsBefore = true;
        continue;
      }
    }

    if (isCsharp && ((c === "@" && src[i + 1] === '"') || ((c === "$" || c === "@") && (src[i + 1] === "@" || src[i + 1] === "$") && src[i + 2] === '"'))) {
      const start = i;
      i += (c === "@" && src[i + 1] === '"') ? 2 : 3;
      while (i < n) {
        if (src[i] === '"') {
          if (src[i + 1] === '"') { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      tokens.push(src.slice(start, i));
      lineHasNonWsBefore = true;
      continue;
    }

    if (isJsTs && c === "`") {
      i++;
      scanTemplateString();
      continue;
    }

    if (isGo && c === "`") {
      const start = i;
      i++;
      while (i < n && src[i] !== "`") i++;
      if (i < n) i++;
      tokens.push(src.slice(start, i));
      lineHasNonWsBefore = true;
      continue;
    }

    if (c === '"' || (c === "'" && (!isRust || src[i + 1] === "\\" || src[i + 2] === "'"))) {
      const quote = c;
      const start = i;
      i++;
      while (i < n) {
        if (src[i] === "\\") { i += 2; continue; }
        if (src[i] === "\n" && !isPhp) break;
        if (src[i] === quote) { i++; break; }
        i++;
      }
      tokens.push(src.slice(start, i));
      lineHasNonWsBefore = true;
      continue;
    }

    if (/[A-Za-z_$\d]/.test(c)) {
      const start = i;
      i++;
      while (i < n && /[A-Za-z_$\d]/.test(src[i])) i++;
      tokens.push(src.slice(start, i));
      lineHasNonWsBefore = true;
      continue;
    }

    if (isJsTs && templateBraceStack.length > 0) {
      if (c === "{") {
        templateBraceStack[templateBraceStack.length - 1]++;
      } else if (c === "}") {
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop();
          i++;
          scanTemplateString();
          continue;
        }
        templateBraceStack[templateBraceStack.length - 1]--;
      }
    }

    tokens.push(c);
    lineHasNonWsBefore = true;
    i++;
  }

  if (lastEmit === 0) return src;
  return out + src.slice(lastEmit);
}

module.exports = {
  canStartJsRegex,
  scanJsRegexLiteral,
  isInsideStringOrCommentState,
  scanCodeBrackets,
  analyzeCursorBraceContext,
  scanCodeLexemes,
  stripTrailingLineComment,
  tokenizeWithoutComments,
  hasOmissionPlaceholder,
  verifyCodePreserved,
  cleanDocCommentBlock,
  stripDocCommentTags,
};
