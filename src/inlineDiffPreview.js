"use strict";

const vscode = require("vscode");
const {
  C_FAMILY_LANGS,
  HASH_COMMENT_LANGS,
  SLASH_LINE_EXTRA_LANGS,
  SLASH_BLOCK_EXTRA_LANGS,
  DASH_COMMENT_LANGS,
  normalizeLanguageId,
  safeLineAt,
} = require("./constants");
const { state } = require("./state");
const { config, getLanguageSelectors } = require("./config");
const { updateStatusBarModel, showStatus } = require("./ui");

// ══════════════════════════════════════════════════════════════════════
// Line Diff Engine, Per-Hunk Reconstruction, Comment Style Detection,
// and Interactive VS Code In-Editor Diff Preview
// ══════════════════════════════════════════════════════════════════════

const PREVIEW_SCHEME = "ds-autocomplete-preview";
const MAX_LCS_CELLS = 400000;
const RE_CJK_CHAR = /[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF]/g;
const RE_ENGLISH_WORD = /[A-Za-z]{2,}/g;
const RE_REGEX_PREFIX_TOKENS = new Set([
  "=", "(", "[", "{", ",", ":", ";", "!", "&", "|", "?", "+", "-", "*", "%", "~", "^", "<", ">",
  "return", "case", "throw", "typeof", "yield", "await", "delete", "void", "in", "instanceof", "new",
  "else", "do", "export", "default", "of",
]);

function normalizeLineEndings(text) {
  return String(text || "").replace(/\r\n?/g, "\n");
}

function splitLinesPreserve(normText) {
  if (!normText) return [];
  return normText.split("\n");
}

/**
 * Computes line-level diff hunks between originalText and proposedText using LCS
 * (falling back to a single hunk when origLines.length * newLines.length > 400000).
 */
function computeLineDiffHunks(originalText, proposedText) {
  const origNorm = normalizeLineEndings(originalText);
  const newNorm = normalizeLineEndings(proposedText);
  if (origNorm === newNorm) {
    return { totalAdded: 0, totalRemoved: 0, hunks: [] };
  }

  const origLines = splitLinesPreserve(origNorm);
  const newLines = splitLinesPreserve(newNorm);
  const n = origLines.length;
  const m = newLines.length;

  let prefix = 0;
  while (prefix < n && prefix < m && origLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    origLines[n - 1 - suffix] === newLines[m - 1 - suffix]
  ) {
    suffix++;
  }

  const aLen = n - prefix - suffix;
  const bLen = m - prefix - suffix;
  if (aLen === 0 && bLen === 0) {
    return { totalAdded: 0, totalRemoved: 0, hunks: [] };
  }

  if (aLen === 0 || bLen === 0 || n * m > MAX_LCS_CELLS) {
    const hunkOrig = origLines.slice(prefix, n - suffix);
    const hunkNew = newLines.slice(prefix, m - suffix);
    const hunk = {
      id: 0,
      origStartLine: prefix,
      origEndLine: prefix + hunkOrig.length,
      newStartLine: prefix,
      newEndLine: prefix + hunkNew.length,
      origLines: hunkOrig,
      newLines: hunkNew,
      addedCount: hunkNew.length,
      removedCount: hunkOrig.length,
    };
    return {
      totalAdded: hunk.addedCount,
      totalRemoved: hunk.removedCount,
      hunks: [hunk],
    };
  }

  const cols = bLen + 1;
  const dp = new Int32Array((aLen + 1) * cols);
  for (let i = aLen - 1; i >= 0; i--) {
    const rowOff = i * cols;
    const nextRowOff = (i + 1) * cols;
    const aLine = origLines[prefix + i];
    for (let j = bLen - 1; j >= 0; j--) {
      if (aLine === newLines[prefix + j]) {
        dp[rowOff + j] = dp[nextRowOff + j + 1] + 1;
      } else {
        const delScore = dp[nextRowOff + j];
        const insScore = dp[rowOff + j + 1];
        dp[rowOff + j] = delScore >= insScore ? delScore : insScore;
      }
    }
  }

  const hunks = [];
  let i = 0;
  let j = 0;
  let pendingOrigStart = -1;
  let pendingNewStart = -1;
  let pendingOrig = [];
  let pendingNew = [];

  const flushHunk = () => {
    if (pendingOrigStart < 0) return;
    hunks.push({
      id: hunks.length,
      origStartLine: pendingOrigStart,
      origEndLine: pendingOrigStart + pendingOrig.length,
      newStartLine: pendingNewStart,
      newEndLine: pendingNewStart + pendingNew.length,
      origLines: pendingOrig,
      newLines: pendingNew,
      addedCount: pendingNew.length,
      removedCount: pendingOrig.length,
    });
    pendingOrigStart = -1;
    pendingNewStart = -1;
    pendingOrig = [];
    pendingNew = [];
  };

  while (i < aLen || j < bLen) {
    if (i < aLen && j < bLen && origLines[prefix + i] === newLines[prefix + j]) {
      flushHunk();
      i++;
      j++;
    } else if (
      i < aLen &&
      (j === bLen || dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)])
    ) {
      if (pendingOrigStart < 0) {
        pendingOrigStart = prefix + i;
        pendingNewStart = prefix + j;
      }
      pendingOrig.push(origLines[prefix + i]);
      i++;
    } else {
      if (pendingOrigStart < 0) {
        pendingOrigStart = prefix + i;
        pendingNewStart = prefix + j;
      }
      pendingNew.push(newLines[prefix + j]);
      j++;
    }
  }
  flushHunk();

  let totalAdded = 0;
  let totalRemoved = 0;
  for (const h of hunks) {
    totalAdded += h.addedCount;
    totalRemoved += h.removedCount;
  }
  return { totalAdded, totalRemoved, hunks };
}

/**
 * Reconstructs replacement text applying ONLY selected hunks while preserving unselected
 * original lines and the original text's line endings (\r\n vs \n).
 */
function applySelectedHunks(originalText, proposedText, selectedHunkIds) {
  const origRaw = String(originalText || "");
  const selected = selectedHunkIds instanceof Set
    ? selectedHunkIds
    : new Set(Array.isArray(selectedHunkIds) ? selectedHunkIds : (selectedHunkIds || []));

  if (selected.size === 0) {
    return origRaw;
  }

  const diff = computeLineDiffHunks(origRaw, proposedText);
  if (diff.hunks.length === 0) {
    return origRaw;
  }

  const eol = origRaw.includes("\r\n") ? "\r\n" : "\n";
  const origLines = splitLinesPreserve(normalizeLineEndings(origRaw));
  const out = [];
  let cursor = 0;

  for (const hunk of diff.hunks) {
    for (let k = cursor; k < hunk.origStartLine; k++) {
      out.push(origLines[k]);
    }
    const chosen = selected.has(hunk.id) ? hunk.newLines : hunk.origLines;
    for (const line of chosen) {
      out.push(line);
    }
    cursor = hunk.origEndLine;
  }
  for (let k = cursor; k < origLines.length; k++) {
    out.push(origLines[k]);
  }
  return out.join(eol);
}

/**
 * Formats a readable unified diff string with configurable context lines.
 */
function formatUnifiedDiffPreview(originalText, proposedText, contextLines = 2) {
  const ctx = Math.max(0, Number.isFinite(contextLines) ? Math.floor(contextLines) : 2);
  const origNorm = normalizeLineEndings(originalText);
  const newNorm = normalizeLineEndings(proposedText);
  const diff = computeLineDiffHunks(origNorm, newNorm);
  if (diff.hunks.length === 0) return "";

  const origLines = splitLinesPreserve(origNorm);
  const groups = [];
  let curGroup = [diff.hunks[0]];

  for (let k = 1; k < diff.hunks.length; k++) {
    const prev = curGroup[curGroup.length - 1];
    const next = diff.hunks[k];
    if (next.origStartLine - ctx <= prev.origEndLine + ctx) {
      curGroup.push(next);
    } else {
      groups.push(curGroup);
      curGroup = [next];
    }
  }
  groups.push(curGroup);

  const output = ["--- original", "+++ proposed"];
  let runningDelta = 0;

  for (const group of groups) {
    const first = group[0];
    const last = group[group.length - 1];
    const ctxStartOrig = Math.max(0, first.origStartLine - ctx);
    const ctxEndOrig = Math.min(origLines.length, last.origEndLine + ctx);
    const ctxStartNew = Math.max(0, ctxStartOrig + runningDelta);

    const body = [];
    let cursor = ctxStartOrig;
    for (const hunk of group) {
      while (cursor < hunk.origStartLine) {
        body.push(" " + origLines[cursor]);
        cursor++;
      }
      for (const l of hunk.origLines) {
        body.push("-" + l);
      }
      for (const l of hunk.newLines) {
        body.push("+" + l);
      }
      cursor = hunk.origEndLine;
      runningDelta += hunk.addedCount - hunk.removedCount;
    }
    while (cursor < ctxEndOrig) {
      body.push(" " + origLines[cursor]);
      cursor++;
    }

    let origCount = 0;
    let newCount = 0;
    for (const row of body) {
      if (row[0] === " ") {
        origCount++;
        newCount++;
      } else if (row[0] === "-") {
        origCount++;
      } else if (row[0] === "+") {
        newCount++;
      }
    }

    const origHeaderStart = origCount === 0 ? ctxStartOrig : ctxStartOrig + 1;
    const newHeaderStart = newCount === 0 ? ctxStartNew : ctxStartNew + 1;
    output.push(`@@ -${origHeaderStart},${origCount} +${newHeaderStart},${newCount} @@`);
    output.push(...body);
  }

  return output.join("\n");
}

// ── Automatic File Comment Convention Detection ─────────────────────────

function canStartRegexToken(tokens, lineHasNonWsBefore) {
  if (!lineHasNonWsBefore || tokens.length === 0) return true;
  const prev = tokens[tokens.length - 1];
  const prev2 = tokens.length >= 2 ? tokens[tokens.length - 2] : "";
  if ((prev === "+" && prev2 === "+") || (prev === "-" && prev2 === "-")) return false;
  return RE_REGEX_PREFIX_TOKENS.has(prev);
}

function scanRegexLiteralEnd(text, startIdx) {
  const n = text.length;
  let i = startIdx + 1;
  let inClass = false;
  let hasBody = false;
  while (i < n) {
    const ch = text[i];
    if (ch === "\n") return -1;
    if (ch === "\\") {
      if (i + 1 >= n || text[i + 1] === "\n") return -1;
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
      while (i < n && /[A-Za-z]/.test(text[i])) i++;
      return i;
    }
    hasBody = true;
    i++;
  }
  return -1;
}

/**
 * Extracts comment text across languages while skipping string and regex literals,
 * then analyzes CJK chars vs Latin English words (>= 2 letters).
 */
function analyzeFileCommentConvention(fullText, languageId) {
  const text = normalizeLineEndings(fullText);
  const lang = normalizeLanguageId(languageId);
  const isPython = lang === "python";
  const isRust = lang === "rust";
  const isGo = lang === "go";
  const isJava = lang === "java";
  const isCpp = lang === "cpp" || lang === "c";
  const isCsharp = lang === "csharp";
  const isPhp = lang === "php";
  const isJsTs =
    lang === "javascript" ||
    lang === "typescript" ||
    lang === "javascriptreact" ||
    lang === "typescriptreact";
  const isTripleEscaped = isJava || isPython || lang === "groovy" || lang === "swift" || lang === "dart";
  const isTripleRaw = lang === "kotlin" || lang === "scala" || isCsharp;
  const isHashLang = HASH_COMMENT_LANGS.has(lang);
  const isSlashLine = C_FAMILY_LANGS.has(lang) || SLASH_LINE_EXTRA_LANGS.has(lang) || !lang;
  const isSlashBlock = C_FAMILY_LANGS.has(lang) || SLASH_BLOCK_EXTRA_LANGS.has(lang) || !lang;
  const isDashLang = DASH_COMMENT_LANGS.has(lang);
  const isHtmlLang = lang === "html" || lang === "xml" || lang === "svg" || lang === "vue" || lang === "svelte";
  const isSingleLineStringLang = isJava || isJsTs || isPython || isGo || isRust || isCpp || isCsharp || lang === "kotlin";

  const commentChunks = [];
  const tokens = [];
  const templateBraceStack = [];
  const n = text.length;
  let i = 0;
  let parenDepth = 0;
  let lineHasNonWsBefore = false;

  const pushToken = (tok) => {
    tokens.push(tok);
    if (tokens.length > 2) tokens.shift();
  };

  const scanTemplateString = () => {
    while (i < n) {
      const ch = text[i];
      if (ch === "\\") { i += 2; continue; }
      if (ch === "$" && text[i + 1] === "{") {
        i += 2;
        templateBraceStack.push(0);
        pushToken("${");
        lineHasNonWsBefore = true;
        return;
      }
      if (ch === "`") {
        i++;
        pushToken("`");
        lineHasNonWsBefore = true;
        return;
      }
      if (ch === "\n") lineHasNonWsBefore = false;
      i++;
    }
  };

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
      const start = i + 2;
      i += 2;
      while (i < n && text[i] !== "\n") i++;
      commentChunks.push(text.slice(start, i));
      continue;
    }

    if (isSlashBlock && c === "/" && text[i + 1] === "*") {
      const start = i + 2;
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) i++;
      commentChunks.push(text.slice(start, i));
      if (i < n) i += 2;
      continue;
    }

    if (isHashLang && c === "#") {
      const start = i + 1;
      i++;
      while (i < n && text[i] !== "\n") i++;
      commentChunks.push(text.slice(start, i));
      continue;
    }

    if (isDashLang && c === "-" && text[i + 1] === "-") {
      if (lang === "lua" && text.startsWith("--[[", i)) {
        const start = i + 4;
        i += 4;
        const endIdx = text.indexOf("]]", i);
        const end = endIdx >= 0 ? endIdx : n;
        commentChunks.push(text.slice(start, end));
        i = endIdx >= 0 ? endIdx + 2 : n;
        continue;
      }
      const start = i + 2;
      i += 2;
      while (i < n && text[i] !== "\n") i++;
      commentChunks.push(text.slice(start, i));
      continue;
    }

    if (isHtmlLang && c === "<" && text.startsWith("<!--", i)) {
      const start = i + 4;
      const endIdx = text.indexOf("-->", start);
      const end = endIdx >= 0 ? endIdx : n;
      commentChunks.push(text.slice(start, end));
      i = endIdx >= 0 ? endIdx + 3 : n;
      continue;
    }

    if (isJsTs && c === "/" && text[i + 1] !== "/" && text[i + 1] !== "*" && canStartRegexToken(tokens, lineHasNonWsBefore)) {
      const regexEnd = scanRegexLiteralEnd(text, i);
      if (regexEnd > i) {
        pushToken(text.slice(i, regexEnd));
        lineHasNonWsBefore = true;
        i = regexEnd;
        continue;
      }
    }

    // Python standalone docstrings (statement position at parenDepth === 0)
    if (isPython && parenDepth === 0 && !lineHasNonWsBefore) {
      let qStart = i;
      if ((c === "r" || c === "R" || c === "u" || c === "U") &&
          (text.startsWith('"""', i + 1) || text.startsWith("'''", i + 1))) {
        qStart = i + 1;
      }
      const delim = text.startsWith('"""', qStart) ? '"""' : (text.startsWith("'''", qStart) ? "'''" : "");
      if (delim) {
        const bodyStart = qStart + 3;
        let j = bodyStart;
        while (j < n) {
          if (text[j] === "\\") { j += 2; continue; }
          if (text.startsWith(delim, j)) break;
          j++;
        }
        const bodyEnd = j;
        if (j < n && text.startsWith(delim, j)) j += 3;
        let k = j;
        while (k < n && (text[k] === " " || text[k] === "\t")) k++;
        if (k >= n || text[k] === "\n" || text[k] === "#") {
          commentChunks.push(text.slice(bodyStart, bodyEnd));
          if (text[k] === "#") {
            const hashStart = k + 1;
            while (k < n && text[k] !== "\n") k++;
            commentChunks.push(text.slice(hashStart, k));
          }
          i = k;
          continue;
        }
      }
    }

    // Triple-quoted strings (Java text blocks, Kotlin/Scala/Python string literals)
    if ((isTripleEscaped || isTripleRaw) && (text.startsWith('"""', i) || (isPython && text.startsWith("'''", i)))) {
      const delim = text.slice(i, i + 3);
      i += 3;
      while (i < n) {
        if (isTripleEscaped && text[i] === "\\") { i += 2; continue; }
        if (text.startsWith(delim, i)) { i += 3; break; }
        i++;
      }
      pushToken('""');
      lineHasNonWsBefore = true;
      continue;
    }

    // Rust raw strings r#"..."#
    if (isRust && (c === "r" || ((c === "b" || c === "c") && text[i + 1] === "r")) &&
        (i === 0 || !/[A-Za-z0-9_$]/.test(text[i - 1]))) {
      let j = c === "r" ? i + 1 : i + 2;
      let hashes = 0;
      while (j < n && text[j] === "#") { hashes++; j++; }
      if (text[j] === '"') {
        const closing = '"' + "#".repeat(hashes);
        const endIdx = text.indexOf(closing, j + 1);
        i = endIdx >= 0 ? endIdx + closing.length : n;
        pushToken('""');
        lineHasNonWsBefore = true;
        continue;
      }
    }

    // C++ raw strings R"delim(...)delim"
    if (isCpp && c === "R" && text[i + 1] === '"' && (i === 0 || !/[A-Za-z0-9_$]/.test(text[i - 1]))) {
      const m = text.slice(i, i + 32).match(/^R"([^()\s\\]{0,16})\(/);
      if (m) {
        const closing = ")" + m[1] + '"';
        const endIdx = text.indexOf(closing, i + m[0].length);
        i = endIdx >= 0 ? endIdx + closing.length : n;
        pushToken('""');
        lineHasNonWsBefore = true;
        continue;
      }
    }

    // C# verbatim strings @"..."
    if (isCsharp && ((c === "@" && text[i + 1] === '"') ||
        ((c === "$" || c === "@") && (text[i + 1] === "@" || text[i + 1] === "$") && text[i + 2] === '"'))) {
      i += (c === "@" && text[i + 1] === '"') ? 2 : 3;
      while (i < n) {
        if (text[i] === '"') {
          if (text[i + 1] === '"') { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      pushToken('""');
      lineHasNonWsBefore = true;
      continue;
    }

    // JS/TS template strings
    if (isJsTs && c === "`") {
      i++;
      scanTemplateString();
      continue;
    }

    // Standard single/double/Go-backtick strings
    if (c === '"' || (c === "`" && isGo) || (c === "'" && lang !== "json" && (!isRust || text[i + 1] === "\\" || text[i + 2] === "'"))) {
      const quote = c;
      i++;
      const allowEscape = !(isGo && quote === "`");
      const multiLine = isPhp || (isGo && quote === "`");
      while (i < n) {
        if (allowEscape && text[i] === "\\") { i += 2; continue; }
        if (text[i] === "\n" && !multiLine && isSingleLineStringLang) break;
        if (text[i] === quote) { i++; break; }
        i++;
      }
      pushToken(quote + quote);
      lineHasNonWsBefore = true;
      continue;
    }

    if (/[A-Za-z0-9_$]/.test(c)) {
      const start = i;
      i++;
      while (i < n && /[A-Za-z0-9_$]/.test(text[i])) i++;
      pushToken(text.slice(start, i));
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

    if (c === "(" || c === "[" || c === "{") parenDepth++;
    else if (c === ")" || c === "]" || c === "}") parenDepth = Math.max(0, parenDepth - 1);
    pushToken(c);
    lineHasNonWsBefore = true;
    i++;
  }

  const combinedComments = commentChunks.join("\n");
  const cjkMatches = combinedComments.match(RE_CJK_CHAR);
  const enMatches = combinedComments.match(RE_ENGLISH_WORD);
  const cjkChars = cjkMatches ? cjkMatches.length : 0;
  const englishWords = enMatches ? enMatches.length : 0;
  const totalUnits = cjkChars + englishWords;
  const cjkRatio = totalUnits > 0 ? cjkChars / totalUnits : 0;
  const convention = englishWords >= 12 && cjkRatio < 0.15 ? "en" : "zh";
  return { englishWords, cjkChars, cjkRatio, convention };
}

function detectFileCommentConvention(fullText, languageId) {
  return analyzeFileCommentConvention(fullText, languageId).convention;
}

// ── Interactive VS Code In-Editor Diff Preview ──────────────────────────

const activePreviews = new Map();
let removedLineDeco = null;
let addedAnchorDeco = null;
let summaryLineDeco = null;
let codeLensEmitter = null;
let contentEmitter = null;
let lastPreviewContextActive = false;

function isInlinePreviewSupported(cfg = config()) {
  const enabled = !cfg || typeof cfg.get !== "function" || cfg.get("inlineEditPreview") !== false;
  if (!enabled) return false;
  if (!vscode.languages || typeof vscode.languages.registerCodeLensProvider !== "function") return false;
  if (!vscode.workspace || typeof vscode.workspace.registerTextDocumentContentProvider !== "function") return false;
  return true;
}

function ensurePreviewDecorations() {
  if (typeof vscode.window.createTextEditorDecorationType !== "function") return;
  if (!removedLineDeco) {
    removedLineDeco = vscode.window.createTextEditorDecorationType({
      backgroundColor: "rgba(248, 81, 73, 0.14)",
      isWholeLine: true,
    });
  }
  if (!addedAnchorDeco) {
    addedAnchorDeco = vscode.window.createTextEditorDecorationType({
      backgroundColor: "rgba(46, 160, 67, 0.12)",
      isWholeLine: true,
    });
  }
  if (!summaryLineDeco) {
    const color = typeof vscode.ThemeColor === "function"
      ? new vscode.ThemeColor("editorCodeLens.foreground")
      : "#888888";
    summaryLineDeco = vscode.window.createTextEditorDecorationType({
      isWholeLine: false,
      after: {
        color,
        fontStyle: "italic",
        margin: "0 0 0 12px",
      },
    });
  }
}

function findMatchingEditors(docUri) {
  const list = Array.isArray(vscode.window.visibleTextEditors)
    ? vscode.window.visibleTextEditors
    : (vscode.window.activeTextEditor ? [vscode.window.activeTextEditor] : []);
  return list.filter((ed) => ed && ed.document && ed.document.uri && ed.document.uri.toString() === docUri);
}

function updatePreviewContextKey() {
  const nextActive = activePreviews.size > 0;
  state.inlinePreviewActive = nextActive;
  if (nextActive === lastPreviewContextActive) return;
  lastPreviewContextActive = nextActive;
  if (!vscode.commands || typeof vscode.commands.executeCommand !== "function") return;
  try {
    Promise.resolve(
      vscode.commands.executeCommand("setContext", "dsAutocomplete.inlinePreviewActive", nextActive)
    ).catch(() => {});
  } catch {}
}

function firePreviewEmitters(session) {
  if (codeLensEmitter && typeof codeLensEmitter.fire === "function") {
    try { codeLensEmitter.fire(); } catch {}
  }
  if (contentEmitter && typeof contentEmitter.fire === "function" && session) {
    try {
      contentEmitter.fire(buildPreviewUri(session, "original"));
      contentEmitter.fire(buildPreviewUri(session, "proposed"));
    } catch {}
  }
}

function clearDecorationsForUri(docUri) {
  const editors = docUri
    ? findMatchingEditors(docUri)
    : (Array.isArray(vscode.window.visibleTextEditors)
        ? vscode.window.visibleTextEditors
        : (vscode.window.activeTextEditor ? [vscode.window.activeTextEditor] : []));
  for (const ed of editors) {
    if (!ed || typeof ed.setDecorations !== "function") continue;
    for (const deco of [removedLineDeco, addedAnchorDeco, summaryLineDeco]) {
      if (deco) {
        try { ed.setDecorations(deco, []); } catch {}
      }
    }
  }
}

function applySessionDecorations(session) {
  if (!session) return;
  ensurePreviewDecorations();
  const editors = findMatchingEditors(session.docUri);
  if (editors.length === 0 && session.editor && typeof session.editor.setDecorations === "function") {
    editors.push(session.editor);
  }
  if (editors.length === 0) return;

  const doc = session.document;
  const startLine = session.targetRange.start.line;
  const endLine = session.targetRange.end.line;
  const removedRanges = [];
  const addedRanges = [];

  for (const hunk of session.diff.hunks) {
    if (hunk.removedCount > 0) {
      const sLine = startLine + hunk.origStartLine;
      const eLine = Math.max(sLine, startLine + hunk.origEndLine - 1);
      const eCol = safeLineAt(doc, eLine).text.length;
      removedRanges.push(new vscode.Range(new vscode.Position(sLine, 0), new vscode.Position(eLine, eCol)));
    } else {
      const anchorLine = Math.min(startLine + hunk.origStartLine, endLine);
      const aCol = safeLineAt(doc, anchorLine).text.length;
      addedRanges.push(new vscode.Range(new vscode.Position(anchorLine, 0), new vscode.Position(anchorLine, aCol)));
    }
  }

  const firstHunk = session.diff.hunks[0];
  const summaryLine = firstHunk
    ? Math.min(startLine + firstHunk.origStartLine, endLine)
    : startLine;
  const summaryCol = safeLineAt(doc, summaryLine).text.length;
  const summaryPos = new vscode.Position(summaryLine, summaryCol);
  const summaryOpt = {
    range: new vscode.Range(summaryPos, summaryPos),
    renderOptions: {
      after: {
        contentText: `  (+${session.diff.totalAdded} / -${session.diff.totalRemoved} 行 · 待确认)`,
      },
    },
  };

  for (const ed of editors) {
    if (!ed || typeof ed.setDecorations !== "function") continue;
    try {
      if (removedLineDeco) ed.setDecorations(removedLineDeco, removedRanges);
      if (addedAnchorDeco) ed.setDecorations(addedAnchorDeco, addedRanges);
      if (summaryLineDeco) ed.setDecorations(summaryLineDeco, [summaryOpt]);
    } catch {}
  }
}

function buildPreviewUri(session, side) {
  const safeName = encodeURIComponent(session.fileName || "preview.txt");
  const raw = `${PREVIEW_SCHEME}:/${safeName}?doc=${encodeURIComponent(session.docUri)}&side=${encodeURIComponent(side)}&v=${session.versionAtCreate}&ts=${session.createdAt}`;
  if (vscode.Uri && typeof vscode.Uri.parse === "function") {
    return vscode.Uri.parse(raw);
  }
  return { scheme: PREVIEW_SCHEME, path: `/${safeName}`, query: `doc=${encodeURIComponent(session.docUri)}&side=${side}`, toString: () => raw };
}

function parsePreviewUriParams(uri) {
  const raw = uri && typeof uri.toString === "function" ? uri.toString() : String(uri || "");
  const query = (uri && typeof uri.query === "string" && uri.query)
    ? uri.query
    : (raw.includes("?") ? raw.slice(raw.indexOf("?") + 1) : "");
  const params = new URLSearchParams(query);
  return {
    docUri: params.get("doc") || "",
    side: params.get("side") || "proposed",
  };
}

function clearInlinePreview(docUri) {
  if (!docUri) return false;
  if (state.activePreviewUris) state.activePreviewUris.delete(docUri);
  const existing = activePreviews.get(docUri);
  if (!existing) return false;
  activePreviews.delete(docUri);
  clearDecorationsForUri(docUri);
  firePreviewEmitters(existing);
  updatePreviewContextKey();
  return true;
}

function clearAllInlinePreviews() {
  const prevEntries = Array.from(activePreviews.values());
  activePreviews.clear();
  if (state.activePreviewUris) state.activePreviewUris.clear();
  clearDecorationsForUri(null);
  for (const dec of [removedLineDeco, addedAnchorDeco, summaryLineDeco]) {
    if (dec && typeof dec.dispose === "function") {
      try { dec.dispose(); } catch {}
    }
  }
  removedLineDeco = null;
  addedAnchorDeco = null;
  summaryLineDeco = null;
  for (const s of prevEntries) {
    firePreviewEmitters(s);
  }
  if (prevEntries.length === 0 && codeLensEmitter && typeof codeLensEmitter.fire === "function") {
    try { codeLensEmitter.fire(); } catch {}
  }
  updatePreviewContextKey();
}

function getActiveInlinePreview(docUri) {
  if (docUri) return activePreviews.get(docUri) || null;
  const active = vscode.window.activeTextEditor;
  if (active && active.document && active.document.uri) {
    const found = activePreviews.get(active.document.uri.toString());
    if (found) return found;
  }
  if (activePreviews.size === 1) {
    return activePreviews.values().next().value || null;
  }
  return null;
}

function showInlineDiffPreview(opts) {
  const {
    editor,
    targetRange,
    originalText,
    proposedText,
    successStatus,
    conflictMsg,
    retryFn,
    onAfterApply,
  } = opts || {};

  if (!editor || !editor.document) return false;
  const document = editor.document;
  const docUri = document.uri && typeof document.uri.toString === "function" ? document.uri.toString() : "";
  if (!docUri) return false;

  if (document.getText(targetRange) !== originalText) {
    updateStatusBarModel();
    if (vscode.window && typeof vscode.window.showWarningMessage === "function") {
      vscode.window.showWarningMessage(conflictMsg);
    }
    return false;
  }

  if (proposedText === originalText) {
    clearInlinePreview(docUri);
    showStatus("DS: 代码无需修改（输出与原文一致）", "$(check)", 4000);
    return false;
  }

  const diff = computeLineDiffHunks(originalText, proposedText);
  if (diff.hunks.length === 0) {
    clearInlinePreview(docUri);
    showStatus("DS: 代码无需修改（输出与原文一致）", "$(check)", 4000);
    return false;
  }

  clearInlinePreview(docUri);
  if (typeof state.clearActiveNesHook === "function") {
    try { state.clearActiveNesHook(true); } catch {}
  }

  const fullOriginalDocText = document.getText();
  const startOff = document.offsetAt(targetRange.start);
  const endOff = document.offsetAt(targetRange.end);
  const fullProposedDocText =
    fullOriginalDocText.slice(0, startOff) + proposedText + fullOriginalDocText.slice(endOff);
  const rawUriStr = document.uri ? document.uri.toString() : "untitled";
  const fileName = document.uri && document.uri.fsPath
    ? document.uri.fsPath.split(/[\\/]/).pop()
    : rawUriStr.split("/").pop();

  const session = {
    docUri,
    document,
    editor,
    fileName: fileName || "untitled",
    versionAtCreate: document.version,
    targetRange: new vscode.Range(targetRange.start, targetRange.end),
    originalText,
    proposedText,
    fullOriginalDocText,
    fullProposedDocText,
    diff,
    successStatus: successStatus || "DS: 已完成代码修改 (Ctrl+Z 可撤销)",
    conflictMsg: conflictMsg || "DS: 选中代码在生成期间已发生修改，已取消替换以免覆盖新编辑",
    retryFn: typeof retryFn === "function" ? retryFn : null,
    onAfterApply: typeof onAfterApply === "function" ? onAfterApply : null,
    createdAt: Date.now(),
  };

  activePreviews.set(docUri, session);
  if (state.activePreviewUris) state.activePreviewUris.add(docUri);
  applySessionDecorations(session);
  firePreviewEmitters(session);
  updatePreviewContextKey();
  showStatus(`DS: 预览变更 (+${diff.totalAdded} / -${diff.totalRemoved} 行) · 待确认`, "$(diff)", 8000);
  return true;
}

async function applyPreviewText(session, textToApply, customSuccessStatus) {
  const doc = session.document;
  const editors = findMatchingEditors(session.docUri);
  const editor = editors[0] || session.editor;
  if (!editor || !doc) return false;

  if (doc.getText(session.targetRange) !== session.originalText) {
    clearInlinePreview(session.docUri);
    updateStatusBarModel();
    vscode.window.showWarningMessage(session.conflictMsg);
    return false;
  }

  clearInlinePreview(session.docUri);
  state.lastSuggestion = null;
  state.ghostAnchor = null;
  state.pendingNextEdit = null;
  state.pendingRemainder = null;

  if (textToApply === session.originalText) {
    updateStatusBarModel();
    return false;
  }

  state.partialAcceptInFlight = true;
  let applied = false;
  try {
    applied = await editor.edit((eb) => eb.replace(session.targetRange, textToApply));
  } finally {
    state.partialAcceptInFlight = false;
  }

  if (applied) {
    const lineCount = normalizeLineEndings(textToApply).split("\n").length;
    const flashEndLine = session.targetRange.start.line + lineCount - 1;
    const flashRange = new vscode.Range(
      new vscode.Position(session.targetRange.start.line, 0),
      new vscode.Position(flashEndLine, safeLineAt(doc, flashEndLine).text.length)
    );
    if (session.onAfterApply) {
      try { session.onAfterApply(editor, flashRange, textToApply); } catch {}
    }
    showStatus(customSuccessStatus || session.successStatus, "$(check)", 4000);
    return true;
  }
  updateStatusBarModel();
  return false;
}

async function acceptInlinePreviewCommand(docUriArg) {
  const session = getActiveInlinePreview(typeof docUriArg === "string" ? docUriArg : "");
  if (!session) return false;
  return applyPreviewText(session, session.proposedText, session.successStatus);
}

async function rejectInlinePreviewCommand(docUriArg) {
  const session = getActiveInlinePreview(typeof docUriArg === "string" ? docUriArg : "");
  if (!session) return false;
  clearInlinePreview(session.docUri);
  showStatus("DS: 已拒绝修改", "$(close)", 3000);
  return true;
}

async function retryInlinePreviewCommand(docUriArg) {
  const session = getActiveInlinePreview(typeof docUriArg === "string" ? docUriArg : "");
  if (!session) return false;
  const retryFn = session.retryFn;
  clearInlinePreview(session.docUri);
  if (typeof retryFn === "function") {
    await retryFn();
    return true;
  }
  return false;
}

async function selectHunksInlinePreviewCommand(docUriArg) {
  const session = getActiveInlinePreview(typeof docUriArg === "string" ? docUriArg : "");
  if (!session) return false;
  if (session.diff.hunks.length <= 1) {
    return acceptInlinePreviewCommand(session.docUri);
  }
  if (typeof vscode.window.showQuickPick !== "function") {
    return acceptInlinePreviewCommand(session.docUri);
  }

  const baseLine = session.targetRange.start.line;
  const pickItems = session.diff.hunks.map((h) => {
    const lineNum = baseLine + h.origStartLine + 1;
    const sampleNew = h.newLines.find((l) => l.trim().length > 0) || "";
    const sampleOld = h.origLines.find((l) => l.trim().length > 0) || "";
    const previewSnippet = (sampleNew || sampleOld).trim().slice(0, 72);
    return {
      label: `块 #${h.id + 1} (第 ${lineNum} 行: +${h.addedCount} / -${h.removedCount})`,
      description: previewSnippet || "(空白行变更)",
      picked: true,
      hunkId: h.id,
    };
  });

  const picked = await vscode.window.showQuickPick(pickItems, {
    canPickMany: true,
    placeHolder: `选择要采纳的变更块 (共 ${session.diff.hunks.length} 块，取消选择则保留原代码)`,
    ignoreFocusOut: true,
  });
  if (picked === undefined) {
    return false;
  }
  if (!Array.isArray(picked) || picked.length === 0) {
    clearInlinePreview(session.docUri);
    showStatus("DS: 未选中任何变更块，已取消修改", "$(close)", 3000);
    return false;
  }

  const selectedIds = picked.map((p) => p.hunkId);
  const partialText = applySelectedHunks(session.originalText, session.proposedText, selectedIds);
  return applyPreviewText(
    session,
    partialText,
    `DS: 已采纳 ${picked.length}/${session.diff.hunks.length} 个变更块 (Ctrl+Z 可撤销)`
  );
}

async function openInlinePreviewDiffCommand(docUriArg) {
  const session = getActiveInlinePreview(typeof docUriArg === "string" ? docUriArg : "");
  if (!session) return false;
  if (!vscode.commands || typeof vscode.commands.executeCommand !== "function") return false;
  const leftUri = buildPreviewUri(session, "original");
  const rightUri = buildPreviewUri(session, "proposed");
  const title = `DS Diff: ${session.fileName} (+${session.diff.totalAdded} / -${session.diff.totalRemoved})`;
  await vscode.commands.executeCommand("vscode.diff", leftUri, rightUri, title);
  return true;
}

function makeCodeLens(range, commandObj) {
  if (typeof vscode.CodeLens === "function") {
    return new vscode.CodeLens(range, commandObj);
  }
  return { range, command: commandObj, isResolved: true };
}

function installClearInlinePreviewHook() {
  state.clearInlinePreviewHook = (docUri) =>
    docUri ? clearInlinePreview(docUri) : clearAllInlinePreviews();
}
installClearInlinePreviewHook();

function registerInlineDiffPreviewFeatures(context, selectors) {
  installClearInlinePreviewHook();
  clearAllInlinePreviews();

  if (typeof vscode.EventEmitter === "function") {
    codeLensEmitter = new vscode.EventEmitter();
    contentEmitter = new vscode.EventEmitter();
  } else {
    codeLensEmitter = null;
    contentEmitter = null;
  }

  const disposables = [];

  if (vscode.workspace && typeof vscode.workspace.registerTextDocumentContentProvider === "function") {
    const contentProvider = {
      onDidChange: contentEmitter ? contentEmitter.event : undefined,
      provideTextDocumentContent(uri) {
        const { docUri, side } = parsePreviewUriParams(uri);
        const session = docUri ? activePreviews.get(docUri) : getActiveInlinePreview();
        if (!session) return "";
        return side === "original" ? session.fullOriginalDocText : session.fullProposedDocText;
      },
    };
    const d = vscode.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, contentProvider);
    if (d) disposables.push(d);
  }

  let codeLensDisposables = [];
  const registerCodeLenses = (sels) => {
    for (const d of codeLensDisposables) {
      try { if (d && typeof d.dispose === "function") d.dispose(); } catch {}
    }
    codeLensDisposables = [];
    if (!vscode.languages || typeof vscode.languages.registerCodeLensProvider !== "function") return;
    const provider = {
      onDidChangeCodeLenses: codeLensEmitter ? codeLensEmitter.event : undefined,
      provideCodeLenses(document) {
        if (!document || !document.uri) return [];
        const docUri = document.uri.toString();
        const session = activePreviews.get(docUri);
        if (!session) return [];
        if (document.version !== session.versionAtCreate ||
            document.getText(session.targetRange) !== session.originalText) {
          clearInlinePreview(docUri);
          return [];
        }
        const lensPos = new vscode.Position(session.targetRange.start.line, 0);
        const lensRange = new vscode.Range(lensPos, lensPos);
        const lenses = [
          makeCodeLens(lensRange, {
            title: "接受全部",
            command: "dsAutocomplete.acceptInlinePreview",
            arguments: [docUri],
          }),
        ];
        if (session.diff.hunks.length > 1) {
          lenses.push(
            makeCodeLens(lensRange, {
              title: `按块采纳 (${session.diff.hunks.length} 块)`,
              command: "dsAutocomplete.selectHunksInlinePreview",
              arguments: [docUri],
            })
          );
        }
        lenses.push(
          makeCodeLens(lensRange, {
            title: "查看 Diff",
            command: "dsAutocomplete.openInlinePreviewDiff",
            arguments: [docUri],
          }),
          makeCodeLens(lensRange, {
            title: "重试",
            command: "dsAutocomplete.retryInlinePreview",
            arguments: [docUri],
          }),
          makeCodeLens(lensRange, {
            title: "拒绝",
            command: "dsAutocomplete.rejectInlinePreview",
            arguments: [docUri],
          })
        );
        return lenses;
      },
    };
    const effectiveSels = Array.isArray(sels) && sels.length > 0 ? sels : [{ scheme: "file" }, { scheme: "untitled" }];
    for (const sel of effectiveSels) {
      const d = vscode.languages.registerCodeLensProvider(sel, provider);
      if (d) codeLensDisposables.push(d);
    }
  };
  registerCodeLenses(selectors);

  if (vscode.commands && typeof vscode.commands.registerCommand === "function") {
    const cmds = [
      ["dsAutocomplete.acceptInlinePreview", acceptInlinePreviewCommand],
      ["dsAutocomplete.rejectInlinePreview", rejectInlinePreviewCommand],
      ["dsAutocomplete.retryInlinePreview", retryInlinePreviewCommand],
      ["dsAutocomplete.selectHunksInlinePreview", selectHunksInlinePreviewCommand],
      ["dsAutocomplete.openInlinePreviewDiff", openInlinePreviewDiffCommand],
    ];
    for (const [id, fn] of cmds) {
      const d = vscode.commands.registerCommand(id, fn);
      if (d) disposables.push(d);
    }
  }

  if (vscode.workspace && typeof vscode.workspace.onDidChangeTextDocument === "function") {
    const d = vscode.workspace.onDidChangeTextDocument((e) => {
      if (state.partialAcceptInFlight) return;
      if (!e || !e.document || !e.document.uri) return;
      if (Array.isArray(e.contentChanges) && e.contentChanges.length === 0) return;
      const docUri = e.document.uri.toString();
      if (activePreviews.has(docUri)) {
        clearInlinePreview(docUri);
        updateStatusBarModel();
      }
    });
    if (d) disposables.push(d);
  }

  if (vscode.window && typeof vscode.window.onDidChangeActiveTextEditor === "function") {
    const d = vscode.window.onDidChangeActiveTextEditor((ed) => {
      if (!ed || !ed.document || !ed.document.uri) return;
      const session = activePreviews.get(ed.document.uri.toString());
      if (session) applySessionDecorations(session);
    });
    if (d) disposables.push(d);
  }

  if (vscode.window && typeof vscode.window.onDidChangeVisibleTextEditors === "function") {
    const d = vscode.window.onDidChangeVisibleTextEditors((editors) => {
      if (!Array.isArray(editors)) return;
      for (const ed of editors) {
        if (!ed || !ed.document || !ed.document.uri) continue;
        const session = activePreviews.get(ed.document.uri.toString());
        if (session) applySessionDecorations(session);
      }
    });
    if (d) disposables.push(d);
  }

  if (vscode.workspace && typeof vscode.workspace.onDidChangeConfiguration === "function") {
    const d = vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e || typeof e.affectsConfiguration !== "function") return;
      if (e.affectsConfiguration("dsAutocomplete.enabledLanguages")) {
        registerCodeLenses(getLanguageSelectors());
      }
      if (e.affectsConfiguration("dsAutocomplete.inlineEditPreview") && config().get("inlineEditPreview") === false) {
        clearAllInlinePreviews();
      }
    });
    if (d) disposables.push(d);
  }

  if (context && Array.isArray(context.subscriptions)) {
    for (const d of disposables) {
      context.subscriptions.push(d);
    }
    context.subscriptions.push({
      dispose() {
        for (const d of codeLensDisposables) {
          try { if (d && typeof d.dispose === "function") d.dispose(); } catch {}
        }
        codeLensDisposables = [];
        clearAllInlinePreviews();
        if (codeLensEmitter && typeof codeLensEmitter.dispose === "function") {
          try { codeLensEmitter.dispose(); } catch {}
        }
        if (contentEmitter && typeof contentEmitter.dispose === "function") {
          try { contentEmitter.dispose(); } catch {}
        }
        codeLensEmitter = null;
        contentEmitter = null;
      },
    });
  }
}

module.exports = {
  PREVIEW_SCHEME,
  computeLineDiffHunks,
  applySelectedHunks,
  formatUnifiedDiffPreview,
  analyzeFileCommentConvention,
  detectFileCommentConvention,
  isInlinePreviewSupported,
  showInlineDiffPreview,
  clearInlinePreview,
  clearAllInlinePreviews,
  getActiveInlinePreview,
  acceptInlinePreviewCommand,
  rejectInlinePreviewCommand,
  retryInlinePreviewCommand,
  selectHunksInlinePreviewCommand,
  openInlinePreviewDiffCommand,
  registerInlineDiffPreviewFeatures,
};
