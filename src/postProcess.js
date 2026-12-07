"use strict";

const vscode = require("vscode");
const {
  C_FAMILY_LANGS,
  SLASH_BLOCK_EXTRA_LANGS,
  SEMICOLON_STMT_LANGS,
  IMPORT_AT_TOP_BRACE_LANGS,
  RE_FIM_END,
  RE_FIM_BEGIN,
  RE_FIM_HOLE,
  RE_EOS,
  RE_EOF,
  RE_DSML_TAIL,
  RE_CURSOR_TAG,
  RE_THINK_CLOSED,
  RE_THINK_UNCLOSED,
  RE_THINKING_CLOSED,
  RE_THINKING_UNCLOSED,
  RE_GATEWAY_TOKENS,
  RE_MARKDOWN_FENCE,
  RE_MULTIBLANK,
  RE_ANNOTATION_LINE,
  RE_RUST_ATTR_LINE,
  RE_CSHARP_ATTR_LINE,
  RE_PY_BLOCK_LINE,
  RE_CODE_STATEMENT_START,
  RE_INCOMPLETE_TAIL,
  RECENT_EDITS_TTL_MS,
  normalizeLanguageId,
  isCommentLine,
  indentWidth,
  safeLineAt,
  resolveEffectiveMultiLine,
} = require("./constants");
const { state } = require("./state");
const { config, dbg } = require("./config");
const { scanCodeBrackets, analyzeCursorBraceContext, isInsideStringOrCommentState } = require("./lexer");
const {
  computeForHeaderParenDepthBeforeCaret,
  containsEntryPointMainDecl,
  trimCompletionToScope,
} = require("./scopePlanner");

// ══════════════════════════════════════════════════════════════════════
// 后处理 — 清洗、改正模式(NES/Zeta)、去重、缩进对齐、括号配平
// ══════════════════════════════════════════════════════════════════════

const RE_LEADING_LEAK_TAG =
  /^[ \t\n]*(?:<(?:think|thinking)>|<\|(?:fim_prefix|fim_suffix|fim_middle|file_sep|im_end|EOT)\|>)/i;
const RE_PREAMBLE_CODE_START =
  /^(?:\/\/|\/\*|\*|#|--|```|<|@(?:interface|param|return|throws|Override)\b|(?:async\s+)?(?:def|for|with|class|if|elif|else|while|try|except|finally|match|case|default|switch|return|import|from|export|const|let|var|function|public|private|protected|static|final|abstract|func|fn|pub|package|struct|enum|trait|impl|interface|type|namespace|using)\b)/i;
const RE_SINGLE_IDENT_COLON = /^[A-Za-z_$][A-Za-z0-9_$.-]*\s*:$/;
const RE_FENCE_OPEN_LINE = /^\s*```[A-Za-z0-9_+-]*\s*$/;
const RE_FENCE_CLOSE_LINE = /^\s*```\s*$/;
const RE_TOP_IMPORT_STMT = /^(?:import(?:\s+|(?=[*{"']))|from\s+\S+\s+import\b)/;
const RE_TOP_IMPORT_KEYWORD = /^import(?:\s+|(?=[*{"']))/;
const RE_AT_ANNOTATION_NAME = /^\s*@([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)/;
const RE_TWO_CHAR_BOUNDARY_TOK = /(?:^|[^A-Za-z0-9_$])([A-Za-z_$][A-Za-z0-9_$])$/;

function stripReasoningAndGatewayTokens(raw) {
  let out = String(raw || "").replace(/\r\n?/g, "\n");
  const hadLeadingTag = RE_LEADING_LEAK_TAG.test(out);
  out = out
    .replace(RE_THINK_CLOSED, "")
    .replace(RE_THINKING_CLOSED, "")
    .replace(RE_THINK_UNCLOSED, "")
    .replace(RE_THINKING_UNCLOSED, "")
    .replace(RE_GATEWAY_TOKENS, "");
  if (hadLeadingTag) {
    out = out.replace(/^(?:[ \t]*\n)+/, "");
  }
  return out;
}

function isBriefChatPreambleLine(rawLine) {
  const s = String(rawLine || "").trim();
  if (!s || s.length > 120) return false;
  if (RE_PREAMBLE_CODE_START.test(s)) return false;
  if (/[;{},(\[]$/.test(s)) return false;
  if (/[={}\[\];`]|=>|->/.test(s)) return false;
  if (/^[A-Za-z_$]\w*\s*\(/.test(s)) return false;
  if (RE_SINGLE_IDENT_COLON.test(s)) return false;
  return /[\u4e00-\u9fff]/.test(s) || /\S+\s+\S+/.test(s);
}

/**
 * Strips stray reasoning/gateway tags and, for non-markdown outputs, extracts a
 * single fenced code block when preceded by a single brief chat preamble line.
 */
function stripTransformLeakage(raw, languageId = "") {
  const out = stripReasoningAndGatewayTokens(raw);
  const normLang = normalizeLanguageId(languageId);
  if (normLang === "markdown" || !out.trim()) return out;

  const lines = out.split("\n");
  let pIdx = 0;
  while (pIdx < lines.length && lines[pIdx].trim() === "") pIdx++;
  if (pIdx >= lines.length || !isBriefChatPreambleLine(lines[pIdx])) return out;

  let fIdx = pIdx + 1;
  if (fIdx < lines.length && lines[fIdx].trim() === "") fIdx++;
  let endIdx = lines.length - 1;
  while (endIdx > fIdx && lines[endIdx].trim() === "") endIdx--;

  if (fIdx >= endIdx || !RE_FENCE_OPEN_LINE.test(lines[fIdx]) || !RE_FENCE_CLOSE_LINE.test(lines[endIdx])) {
    return out;
  }

  let st = null;
  for (let k = fIdx + 1; k < endIdx; k++) {
    const insideLitBefore = isInsideStringOrCommentState(st);
    st = scanCodeBrackets(lines[k], normLang, st).endState;
    if (!insideLitBefore && RE_FENCE_CLOSE_LINE.test(lines[k])) {
      return out;
    }
  }
  return lines.slice(fIdx + 1, endIdx).join("\n");
}

function cleanCompletion(text, multiLine) {
  // 先统一换行(CRLF/孤立 CR → LF), 再剥推理/网关/标签/围栏, 最后才折叠空行
  // (顺序反了的话, 标签剥掉后留下的空行不会被折叠)
  let cleaned = stripReasoningAndGatewayTokens(text)
    .replace(RE_DSML_TAIL, "")
    .replace(RE_CURSOR_TAG, "")
    .replace(RE_FIM_END, "")
    .replace(RE_FIM_BEGIN, "")
    .replace(RE_FIM_HOLE, "")
    .replace(RE_EOS, "")
    .replace(RE_EOF, "")
    .replace(RE_MARKDOWN_FENCE, "")
    .replace(RE_MULTIBLANK, "\n\n")
    .trimEnd();
  if (!multiLine) {
    cleaned = cleaned.split("\n")[0].trimEnd();
  }
  return cleaned;
}

// 行相似度: 公共前缀+后缀占比。"total = 0" vs "total = 1" → 8/9 ≈ 0.89
function lineSimilarity(a, b) {
  if (!a.length || !b.length) return 0;
  const minLen = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  return (prefix + suffix) / Math.max(a.length, b.length);
}

// 注释行与块注释不参与和 doc 代码行的对齐，但保留在最终文本里；返回首个非注释行下标
function firstCodeLineIndex(compLines, langId = "") {
  let i = 0;
  let inBlockComment = false;
  while (i < compLines.length - 1) {
    const raw = compLines[i];
    const t = raw.trim();
    if (inBlockComment) {
      const closeIdx = t.indexOf("*/");
      if (closeIdx < 0) {
        i++;
        continue;
      }
      inBlockComment = false;
      if (t.slice(closeIdx + 2).trim() === "") {
        i++;
        continue;
      }
      break;
    }
    if (t === "" || isCommentLine(raw, langId)) {
      i++;
      continue;
    }
    if (t.startsWith("/*")) {
      const closeIdx = t.indexOf("*/", 2);
      if (closeIdx < 0) {
        inBlockComment = true;
        i++;
        continue;
      }
      if (t.slice(closeIdx + 2).trim() === "") {
        i++;
        continue;
      }
      break;
    }
    break;
  }
  return i;
}

// 检测补全的前几行是否构成"对光标前几行的改正"。
// 返回 { startLine } — 被改正区域的起点行; 不构成改正返回 null。
function detectCorrectionRange(compLines, document, position) {
  // 光标行前缀非空 = 正在续写当前行, 不判改正(与 0a 同一前提)
  const curLineText = safeLineAt(document, position.line).text;
  if (curLineText.slice(0, position.character).trim() !== "") return null;

  // 最近编辑过的行集合(Zeta 范式: 改正目标几乎总是刚写/刚改的代码)
  const now = Date.now();
  const uri = document.uri.toString();
  const recentLines = new Set();
  for (const e of state.recentEdits) {
    if (e.uri === uri && now - e.ts < RECENT_EDITS_TTL_MS) recentLines.add(e.line);
  }
  if (recentLines.size === 0) return null;

  const tok = (s) => s.match(/[A-Za-z_$][\w$]*|\d+(?:\.\d+)?|[^\s\w]/g) || [];
  const memberCalls = (s) => (s.match(/\.[A-Za-z_$][\w$]*\s*\(/g) || []).join("|");

  // 从长到短试 k 行: 每行要么与 doc 精确相同, 要么"相似但不同"且是最近编辑行
  const codeStart = firstCodeLineIndex(compLines, normalizeLanguageId(document.languageId));
  const codeLines = compLines.slice(codeStart);
  const maxK = Math.min(codeLines.length - 1, 3, position.line);
  for (let k = maxK; k >= 1; k--) {
    const startLine = position.line - k;
    let similarCount = 0;
    let valid = true;
    for (let i = 0; i < k; i++) {
      const docLine = safeLineAt(document, startLine + i).text.trim();
      const compLine = codeLines[i].trim();
      if (compLine === docLine) continue;                    // 精确重复, 不算改正
      if (!recentLines.has(startLine + i)) { valid = false; break; }
      if (lineSimilarity(compLine, docLine) < 0.85) { valid = false; break; }
      if (tok(compLine).length !== tok(docLine).length) { valid = false; break; }
      // 顺序调用不同方法(如 verify(repo).save(...) vs verify(repo).delete(...))是下一行而非纠错
      if (docLine.endsWith(";") && compLine.endsWith(";")) {
        const dm = memberCalls(docLine);
        const cm = memberCalls(compLine);
        if (dm && cm && dm !== cm) { valid = false; break; }
      }
      similarCount++;
    }
    if (valid && similarCount >= 1) {
      return { startLine };
    }
  }
  return null;
}

function scanLineMetrics(s, langId = "") {
  let paren = 0, bracket = 0, brace = 0;
  let quote = null;
  let inTemplate = false;
  const templateBraces = [];
  let codeOnly = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inTemplate) {
      if (c === "\\") { i++; continue; }
      if (c === "$" && s[i + 1] === "{") {
        inTemplate = false;
        templateBraces.push(0);
        i++;
        continue;
      }
      if (c === "`") {
        inTemplate = false;
      }
      continue;
    }
    if (quote) {
      const allowEscape = !(langId === "go" && quote === "`");
      if (allowEscape && c === "\\") { i++; continue; }
      if (c === quote) quote = null;
      else if (c === "\n" && quote !== "`") quote = null;
      continue;
    }
    if (c === "/" && s[i + 1] === "/") {
      const nl = s.indexOf("\n", i);
      if (nl < 0) break;
      i = nl;
      continue;
    }
    if (c === "/" && s[i + 1] === "*") {
      const endC = s.indexOf("*/", i + 2);
      if (endC < 0) break;
      i = endC + 1;
      continue;
    }
    if (c === '"' && s.startsWith('"""', i)) {
      const endTb = s.indexOf('"""', i + 3);
      if (endTb < 0) break;
      i = endTb + 2;
      continue;
    }
    if (c === "`") {
      if (langId === "go") quote = "`";
      else inTemplate = true;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === "(") paren++;
    else if (c === ")") paren--;
    else if (c === "[") bracket++;
    else if (c === "]") bracket--;
    else if (c === "{") {
      if (templateBraces.length > 0) templateBraces[templateBraces.length - 1]++;
      brace++;
    } else if (c === "}") {
      if (templateBraces.length > 0) {
        if (templateBraces[templateBraces.length - 1] === 0) {
          templateBraces.pop();
          inTemplate = true;
          continue;
        }
        templateBraces[templateBraces.length - 1]--;
      }
      brace--;
    }
    codeOnly += c;
  }
  const badness = Math.abs(paren) + Math.abs(bracket) + Math.abs(brace);
  const doubleSemi = /;\s*;/.test(codeOnly) && !/\bfor\s*\(/.test(codeOnly);
  const doubleComma = /,\s*,/.test(codeOnly);
  const unterminatedQuote = quote || (inTemplate || templateBraces.length > 0 ? "`" : null);
  return { paren, bracket, brace, unterminatedQuote, badness, doubleSemi, doubleComma };
}

/**
 * Lightweight 1b tail overlap dedup against auto-closed brackets/quotes/backticks/semicolons
 * on the rest of the current line. Shared by full postProcessCompletion and shrink-on-type paths.
 */
function dedupInlineAutoCloseTail(text, beforeOnLineCur, afterOnLineCur, langId = "") {
  let cleaned = String(text || "");
  if (!cleaned || !afterOnLineCur || afterOnLineCur.length === 0) return cleaned;
  if (isCommentLine(beforeOnLineCur, langId)) return cleaned;

  const mBase = scanLineMetrics(beforeOnLineCur, langId);
  const maxOverlap = Math.min(cleaned.length, afterOnLineCur.length);
  for (let len = maxOverlap; len >= 1; len--) {
    const tail = cleaned.slice(-len);
    const exactInlineSuffixOverlap =
      len === afterOnLineCur.length && afterOnLineCur.trim().length >= 3 && !cleaned.includes("\n");
    if (!/^[)\]}'"`;,\s]/.test(tail) && !exactInlineSuffixOverlap) continue;
    if (afterOnLineCur.slice(0, len) !== tail) continue;
    const rem = cleaned.slice(0, -len);
    if (!rem.trim()) continue;
    if (
      (tail.startsWith('"') || tail.startsWith("'") || (tail.startsWith("`") && langId !== "go")) &&
      rem.endsWith("\\")
    ) {
      continue;
    }
    const mRem = scanLineMetrics((mBase.unterminatedQuote || "") + rem, langId);
    const mWithout = scanLineMetrics(beforeOnLineCur + cleaned + afterOnLineCur, langId);
    const mWith = scanLineMetrics(beforeOnLineCur + rem + afterOnLineCur, langId);
    if (mWithout.unterminatedQuote === null && mWith.unterminatedQuote !== null) continue;
    const quoteFixed = mWithout.unterminatedQuote !== null && mWith.unterminatedQuote === null;
    if (/[)\]}]/.test(tail) && (mRem.paren > 0 || mRem.bracket > 0 || mRem.brace > 0)) continue;
    if (mWith.badness > mWithout.badness) continue;
    const delimImproved =
      quoteFixed ||
      mWith.badness < mWithout.badness ||
      (mWithout.doubleSemi && !mWith.doubleSemi) ||
      (mWithout.doubleComma && !mWith.doubleComma) ||
      /^\s+$/.test(tail) ||
      exactInlineSuffixOverlap;
    if (delimImproved) {
      cleaned = rem;
      break;
    }
  }
  return cleaned;
}

function detectIndentUnit(document, cursorIndent, completionLines) {
  const docLines = document.getText().replace(/\r\n?/g, "\n").split("\n");
  let tabCount = 0;
  const spaceSizes = [];
  for (let i = 0; i < Math.min(docLines.length, 400); i++) {
    const m = docLines[i].match(/^([ \t]+)\S/);
    if (!m) continue;
    if (m[1].startsWith("\t")) { tabCount++; continue; }
    spaceSizes.push(m[1].length);
  }
  const pickSpaces = (sizes) => {
    const ge2 = sizes.filter((n) => n >= 2);
    if (ge2.length === 0) return null;
    if (ge2.includes(2)) return 2;
    if (ge2.includes(4) || ge2.every((n) => n % 4 === 0)) return 4;
    return Math.min(...ge2);
  };

  // Respect non-empty homogeneous cursorIndent style before global file majority
  if (cursorIndent && /^\t+$/.test(cursorIndent)) {
    return { indentUnit: "\t", unitCols: 4 };
  }
  if (cursorIndent && /^ +$/.test(cursorIndent)) {
    const fromDocSpaces = pickSpaces(spaceSizes);
    if (
      fromDocSpaces &&
      !(fromDocSpaces >= 4 && cursorIndent.length % 2 === 0 && cursorIndent.length % fromDocSpaces !== 0)
    ) {
      return { indentUnit: " ".repeat(fromDocSpaces), unitCols: fromDocSpaces };
    }
    const compSpaceSizes = (completionLines || [])
      .map((l) => (l.match(/^( +)\S/) || [])[1])
      .filter(Boolean)
      .map((s) => s.length);
    const fromCompSpaces = pickSpaces(compSpaceSizes);
    if (fromCompSpaces && cursorIndent.length % fromCompSpaces === 0) {
      return { indentUnit: " ".repeat(fromCompSpaces), unitCols: fromCompSpaces };
    }
    const n = cursorIndent.length;
    const unit = n % 4 === 0 ? 4 : n % 2 === 0 ? 2 : 4;
    return { indentUnit: " ".repeat(unit), unitCols: unit };
  }

  if (tabCount > 0 && tabCount > spaceSizes.length) return { indentUnit: "\t", unitCols: 4 };
  const fromDoc = pickSpaces(spaceSizes);
  if (fromDoc) return { indentUnit: " ".repeat(fromDoc), unitCols: fromDoc };
  // 文档无缩进参考: 光标行缩进
  if (cursorIndent.startsWith("\t")) return { indentUnit: "\t", unitCols: 4 };
  if (/^ +$/.test(cursorIndent)) {
    const n = cursorIndent.length;
    const unit = n % 4 === 0 ? 4 : n % 2 === 0 ? 2 : 4;
    return { indentUnit: " ".repeat(unit), unitCols: unit };
  }
  // 再看补全自身
  const compIndents = (completionLines || [])
    .map((l) => (l.match(/^([ \t]+)\S/) || [])[1])
    .filter(Boolean);
  if (compIndents.some((s) => s.startsWith("\t"))) return { indentUnit: "\t", unitCols: 4 };
  const fromComp = pickSpaces(compIndents.map((s) => s.length));
  if (fromComp) return { indentUnit: " ".repeat(fromComp), unitCols: fromComp };
  return { indentUnit: "    ", unitCols: 4 };
}

// 光标严格位于【空白行】的缩进内部(列 < 缩进长度)时, 补全项需要 range 覆盖光标后剩余的缩进
function indentReplaceRange(document, position) {
  const line = safeLineAt(document, position.line).text;
  if (line.trim() !== "") return undefined;
  if (position.character >= line.length) return undefined;
  return new vscode.Range(position, new vscode.Position(position.line, line.length));
}

function reconcileCompletionBraces(cleaned, document, position, braceCtx) {
  if (!cleaned || !braceCtx || !braceCtx.isBraceLang || !braceCtx.inCodeContext) return cleaned;
  const langId = String(document.languageId || "").toLowerCase();
  const curLine = safeLineAt(document, position.line).text;
  const charIdx = position.character;
  const beforeOnLineCur = curLine.slice(0, charIdx);
  const afterOnLineCur = curLine.slice(charIdx);
  const initState = braceCtx.prefixEndState;

  // A. Strip excess closing '}'
  const allowedNetClose = braceCtx.localImmediateCloseMatchesPrefix
    ? 0
    : Math.max(0, braceCtx.docNetBefore);
  let lines = cleaned.split("\n");
  let compScan = scanCodeBrackets(lines.join("\n"), langId, initState);
  let strippedSingleLineAfterOpenBrace = false;

  const stripExcessCloses = () => {
    while (compScan.braceDelta < -allowedNetClose) {
      let lastIdx = lines.length - 1;
      while (lastIdx >= 0 && lines[lastIdx].trim() === "") lastIdx--;
      if (lastIdx < 0) return false;
      const lastTrim = lines[lastIdx].trim();
      if (
        lastTrim === "}" ||
        (/^\}\s*[;,\)]+$/.test(lastTrim) &&
          braceCtx.sufLeadingCloses.some((sl) => sl.startsWith(lastTrim)))
      ) {
        lines.length = lastIdx;
        while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
        if (lines.length === 0) return false;
        compScan = scanCodeBrackets(lines.join("\n"), langId, initState);
        continue;
      }
      if (
        (afterOnLineCur.trim() === "" || afterOnLineCur.trimStart().startsWith("}")) &&
        braceCtx.immediateSuffixStartsClose &&
        /[ \t]*\}[ \t]*$/.test(lines[lastIdx])
      ) {
        const candidateLine = lines[lastIdx].replace(/[ \t]*\}[ \t]*$/, "");
        const candLines = lines.slice();
        candLines[lastIdx] = candidateLine;
        const nextScan = scanCodeBrackets(candLines.join("\n"), langId, initState);
        if (
          nextScan.closeBraces === compScan.closeBraces - 1 &&
          nextScan.openBraceStack.length <= compScan.openBraceStack.length
        ) {
          if (
            !cleaned.includes("\n") &&
            beforeOnLineCur.trimEnd().endsWith("{") &&
            afterOnLineCur.trim() === ""
          ) {
            strippedSingleLineAfterOpenBrace = true;
          }
          lines = candLines;
          while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
          if (lines.length === 0) return false;
          compScan = nextScan;
          continue;
        }
      }
      break;
    }
    return true;
  };
  if (!stripExcessCloses()) return "";

  cleaned = lines.join("\n").trimEnd();
  if (!cleaned.trim()) return "";

  const { multiLine: effMultiLine } = resolveEffectiveMultiLine(config());

  if (
    strippedSingleLineAfterOpenBrace &&
    effMultiLine &&
    !cleaned.includes("\n") &&
    !/^[ \t]/.test(cleaned)
  ) {
    const lineIndent = curLine.match(/^[ \t]*/)[0];
    const { indentUnit } = detectIndentUnit(document, lineIndent, [cleaned]);
    cleaned = "\n" + lineIndent + indentUnit + cleaned;
    lines = cleaned.split("\n");
    compScan = scanCodeBrackets(cleaned, langId, initState);
  }

  // B. Synthesize missing closing '}' (ONLY when effective multiLine is enabled)
  if (!effMultiLine) return cleaned;

  const buildEffLines = (ls) => {
    const eff = ls.slice();
    if (!cleaned.startsWith("\n") && beforeOnLineCur.length > 0 && eff.length > 0) {
      eff[0] = beforeOnLineCur + eff[0];
    }
    return eff;
  };
  const hasNonEmptyAfter = (ls, idx) => {
    for (let j = idx + 1; j < ls.length; j++) {
      if (ls[j].trim().length > 0) return true;
    }
    return false;
  };
  const nonEmptyCount = (ls) => ls.reduce((acc, l) => acc + (l.trim().length > 0 ? 1 : 0), 0);

  const hasSubstantiveCodeBefore = (ls, idx) =>
    ls.slice(0, idx).some((l) => {
      const t = l.trim();
      return t && !isCommentLine(l) && !t.startsWith("/*") && !t.startsWith("*") && !RE_ANNOTATION_LINE.test(l);
    });

  if (
    compScan.openBraceStack.length > 0 &&
    compScan.parenDelta === 0 &&
    compScan.bracketDelta === 0 &&
    !compScan.unterminatedString
  ) {
    lines = cleaned.split("\n");
    let poppedOpenHeader = false;
    while (nonEmptyCount(lines) >= 2) {
      let lastIdx = lines.length - 1;
      while (lastIdx >= 0 && lines[lastIdx].trim() === "") lastIdx--;
      if (lastIdx < 0) break;
      const lastInStack = compScan.openBraceStack.some((e) => e.line === lastIdx);
      const endsOpen = compScan.lineMetrics[lastIdx] && compScan.lineMetrics[lastIdx].endsWithCodeOpenBrace;
      if (lastInStack && endsOpen && !hasNonEmptyAfter(lines, lastIdx) && hasSubstantiveCodeBefore(lines, lastIdx)) {
        lines.length = lastIdx;
        while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
        if (lines.length === 0) return "";
        cleaned = lines.join("\n").trimEnd();
        compScan = scanCodeBrackets(cleaned, langId, initState);
        poppedOpenHeader = true;
        continue;
      }
      break;
    }
    if (poppedOpenHeader) {
      if (!stripExcessCloses()) return "";
      cleaned = lines.join("\n").trimEnd();
      if (!cleaned.trim()) return "";
    }
  }

  if (
    compScan.braceDelta > 0 &&
    braceCtx.docNetBefore + compScan.braceDelta > Math.max(0, braceCtx.docNetBefore) &&
    compScan.parenDelta === 0 &&
    compScan.bracketDelta === 0 &&
    !compScan.unterminatedString
  ) {
    lines = cleaned.split("\n");
    const effLines = buildEffLines(lines);
    const effIndentOf = (lineIdx) => (effLines[lineIdx] || "").match(/^[ \t]*/)[0];
    const toClose = [];
    for (const entry of compScan.openBraceStack) {
      if (hasNonEmptyAfter(lines, entry.line)) {
        toClose.push(entry);
      }
    }
    if (toClose.length > 0) {
      const closers = [];
      for (let i = toClose.length - 1; i >= 0; i--) {
        closers.push(`${effIndentOf(toClose[i].line)}}`);
      }
      cleaned = cleaned + "\n" + closers.join("\n");
    }
  } else if (
    braceCtx.suffixHasOuterCloseOnly === true &&
    compScan.braceDelta === 0 &&
    compScan.parenDelta === 0 &&
    compScan.bracketDelta === 0 &&
    !compScan.unterminatedString
  ) {
    lines = cleaned.split("\n");
    const effLines = buildEffLines(lines);
    let lastEffIdx = effLines.length - 1;
    while (lastEffIdx >= 0 && effLines[lastEffIdx].trim() === "") lastEffIdx--;
    if (lastEffIdx >= 0) {
      const lastEff = effLines[lastEffIdx];
      const lastIndent = lastEff.match(/^[ \t]*/)[0];
      const lastTrim = lastEff.trim();
      const deeperIndent = indentWidth(lastIndent, 4) > indentWidth(braceCtx.innerUnclosedIndent, 4);
      const isReturnOrThrowSemi =
        /(?:return|throw)\b[^;{}]*;\s*$/.test(cleaned) ||
        (deeperIndent && /^(?:return|throw)\b.*;\s*$/.test(lastTrim));
      const isBareReturn =
        deeperIndent &&
        /^return(?:\s|$)/.test(lastTrim) &&
        (langId === "go" ||
          langId === "rust" ||
          langId === "javascript" ||
          langId === "typescript" ||
          langId === "javascriptreact" ||
          langId === "typescriptreact" ||
          langId === "kotlin" ||
          langId === "scala" ||
          langId === "swift" ||
          langId === "groovy");
      if (isReturnOrThrowSemi || isBareReturn) {
        cleaned = cleaned + "\n" + braceCtx.innerUnclosedIndent + "}";
      }
    }
  }

  return cleaned;
}

const RE_CONTROL_OR_DECL_HEADER = /^\s*(?:if|for|while|switch|catch|synchronized|try|else|do|case|default|class|interface|enum|record|struct|union|namespace|template|@interface|@\w+)\b/;
const RE_CONTINUATION_NEXT_LINE = /^(?:\.|\?\.|::|\?(?!=)|:(?!:)|&&|\|\||\+|-(?!-)|\*|\/|%|==|!=|<=|>=|,|\)|\]|\{|else\b|catch\b|finally\b|while\b|throws\b|extends\b|implements\b|permits\b|where\b)/;
const RE_ENDS_COMPLETE_VALUE = /(?:[A-Za-z0-9_$)"']|\+\+|--)$/;
const RE_TRAILING_EXPECTS_OPERAND = /\b(?:new|return|throw|yield|else|in|instanceof|is|as|extends|implements|throws|case|default|typeof|sizeof|await|delete|const|final|static|var|val|int|long|double|float|boolean|char|byte|short|void)$/;
const RE_STMT_KW_START = /^(?:return|throw|yield|assert)\b/;

function hasTopLevelAssignmentEquals(s) {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let quote = null;
  const n = s.length;
  let i = 0;
  while (i < n) {
    const c = s[i];
    if (quote) {
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === quote || c === "\n") {
        quote = null;
      }
      i++;
      continue;
    }
    if (c === "/" && s[i + 1] === "/") break;
    if (c === "/" && s[i + 1] === "*") {
      const endC = s.indexOf("*/", i + 2);
      if (endC < 0) break;
      i = endC + 2;
      continue;
    }
    if (c === '"' && s.startsWith('"""', i)) {
      const endTb = s.indexOf('"""', i + 3);
      if (endTb < 0) break;
      i = endTb + 3;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      i++;
      continue;
    }
    if (c === "(") paren++;
    else if (c === ")") paren--;
    else if (c === "[") bracket++;
    else if (c === "]") bracket--;
    else if (c === "{") brace++;
    else if (c === "}") brace--;
    else if (c === "=" && paren === 0 && bracket === 0 && brace === 0) {
      const prev = s[i - 1];
      const next = s[i + 1];
      const validPrev = prev !== "!" && prev !== "=" && prev !== "<" && prev !== ">";
      const validNext = next !== "=" && next !== ">";
      if (validPrev && validNext) return true;
    }
    i++;
  }
  return false;
}

/**
 * Safely appends a missing trailing ';' only on completed single statements in
 * semicolon languages, guarding against headers, incomplete expressions, comments,
 * unbalanced delimiters, for-loop headers, and next-line continuations.
 */
function healMissingStatementSemicolon(text, beforeOnLine, afterCaretOnLine, languageId, opts = null) {
  if (!text || typeof text !== "string" || !text.trim() || text.includes("\n")) return text;
  const langId = normalizeLanguageId(languageId);
  if (!SEMICOLON_STMT_LANGS.has(langId)) return text;

  const afterTrim = String(afterCaretOnLine || "").trim();
  if (afterTrim !== "" && !afterTrim.startsWith("//")) return text;

  if (opts) {
    if (opts.braceCtx && (!opts.braceCtx.inCodeContext || opts.braceCtx.insideForHeaderBeforeCaret)) {
      return text;
    }
    if (typeof opts.prefixText === "string" && computeForHeaderParenDepthBeforeCaret(opts.prefixText, langId) > 0) {
      return text;
    }
    const isStrictSemicolonLang =
      langId === "java" || langId === "c" || langId === "cpp" || langId === "csharp";
    if (
      opts.scopePlan &&
      opts.scopePlan.granularity !== "INLINE_STATEMENT" &&
      opts.scopePlan.granularity !== "SINGLE_LINE" &&
      opts.scopePlan.granularity !== "SHORT_STATEMENT" &&
      !(isStrictSemicolonLang && opts.scopePlan.granularity === "FULL_BLOCK")
    ) {
      return text;
    }
  }

  const beforeStr = String(beforeOnLine || "");
  const beforeTrim = beforeStr.trim();
  if (
    !beforeTrim ||
    isCommentLine(beforeStr, langId) ||
    beforeTrim.startsWith("#") ||
    RE_CONTROL_OR_DECL_HEADER.test(beforeTrim)
  ) {
    return text;
  }

  const outTrim = text.trimEnd();
  if (outTrim.includes("//") || outTrim.includes("/*")) return text;
  if (!RE_ENDS_COMPLETE_VALUE.test(outTrim)) return text;
  if (RE_TRAILING_EXPECTS_OPERAND.test(outTrim)) return text;
  if (RE_INCOMPLETE_TAIL.test(outTrim)) return text;

  if (!RE_STMT_KW_START.test(beforeTrim) && !hasTopLevelAssignmentEquals(beforeStr)) {
    return text;
  }

  const combined = beforeStr + outTrim;
  const m = scanLineMetrics(combined, langId);
  const tripleQuoteCount = (combined.match(/"""/g) || []).length;
  if (
    m.paren !== 0 ||
    m.bracket !== 0 ||
    m.brace !== 0 ||
    m.unterminatedQuote !== null ||
    tripleQuoteCount % 2 !== 0
  ) {
    return text;
  }
  const combinedLex = scanCodeBrackets(combined, langId);
  if (combinedLex.unterminatedString) return text;

  if (opts && typeof opts.suffix === "string") {
    const sufNl = opts.suffix.indexOf("\n");
    if (sufNl < 0) return text;
    const nextTrim = opts.suffix
      .slice(sufNl + 1)
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0);
    if (!nextTrim) return text;
    if (RE_CONTINUATION_NEXT_LINE.test(nextTrim)) return text;
  }

  return outTrim + ";";
}

function trimPostProcessedToScope(text, scopePlan, languageId, beforeOnLine = "", opts = null) {
  if (!text || !scopePlan) return text || "";
  return trimCompletionToScope({
    text,
    scopePlan,
    languageId,
    beforeOnLine,
    afterOnLine: opts && typeof opts.afterOnLine === "string" ? opts.afterOnLine : "",
    braceCtx: opts && opts.braceCtx ? opts.braceCtx : null,
    document: opts && opts.document ? opts.document : null,
    position: opts && opts.position ? opts.position : null,
  });
}

/**
 * Preserves the partial word at caret when `replacePartialWord` is enabled and the
 * completion already omitted it (returning only a suffix continuation or `.method()`).
 */
function resolvePartialWordCompletion(beforeOnLine, completionText) {
  const text = String(completionText || "").replace(/\r\n?/g, "\n");
  if (!text || !text.trim()) return text;
  const beforeStr = String(beforeOnLine || "");
  const m = beforeStr.match(/([A-Za-z0-9_$]+)$/);
  if (!m) return text;
  const partial = m[1];
  if (text.startsWith(partial)) return text;
  return partial + text;
}

function extractAnnotationKey(line, langId) {
  if (RE_ANNOTATION_LINE.test(line)) {
    const am = line.match(RE_AT_ANNOTATION_NAME);
    return am ? `at:${am[1]}` : null;
  }
  if (langId === "rust" && RE_RUST_ATTR_LINE.test(line)) {
    const norm = line
      .trim()
      .replace(/\s+/g, " ")
      .replace(/\[\s+/g, "[")
      .replace(/\s+\]/g, "]")
      .replace(/\(\s+/g, "(")
      .replace(/\s+\)/g, ")");
    return `rust:${norm}`;
  }
  if (langId === "csharp" && RE_CSHARP_ATTR_LINE.test(line)) {
    const norm = line
      .trim()
      .replace(/\s+/g, " ")
      .replace(/\[\s+/g, "[")
      .replace(/\s+\]/g, "]")
      .replace(/\(\s+/g, "(")
      .replace(/\s+\)/g, ")");
    return `cs:${norm}`;
  }
  return null;
}

function extractTopNormalizedImports(prefixText, langId) {
  const set = new Set();
  if (!prefixText) return set;
  const lines = prefixText.split("\n");
  const maxLines = Math.min(lines.length, 250);
  const hasSlashBlock = C_FAMILY_LANGS.has(langId) || SLASH_BLOCK_EXTRA_LANGS.has(langId) || !langId;
  const isPython = langId === "python";
  let inBlockComment = false;
  let pyTripleDelim = "";
  let inGoImportBlock = false;
  let inMultiLineJsImport = false;

  for (let i = 0; i < maxLines; i++) {
    let t = lines[i].trim();
    if (inBlockComment) {
      const closePos = t.indexOf("*/");
      if (closePos < 0) continue;
      inBlockComment = false;
      t = t.slice(closePos + 2).trim();
    }
    if (pyTripleDelim) {
      const closePos = t.indexOf(pyTripleDelim);
      if (closePos < 0) continue;
      pyTripleDelim = "";
      t = t.slice(closePos + 3).trim();
    }
    if (!t) continue;
    if (hasSlashBlock && t.startsWith("/*")) {
      const closePos = t.indexOf("*/", 2);
      if (closePos < 0) {
        inBlockComment = true;
        continue;
      }
      t = t.slice(closePos + 2).trim();
      if (!t) continue;
    }
    if (isPython && (t.startsWith('"""') || t.startsWith("'''"))) {
      const delim = t.slice(0, 3);
      const closePos = t.indexOf(delim, 3);
      if (closePos < 0) {
        pyTripleDelim = delim;
      }
      continue;
    }
    if (isCommentLine(t, langId) || t.startsWith("#!")) continue;
    if (inGoImportBlock) {
      if (t === ")") {
        inGoImportBlock = false;
        continue;
      }
      if (/^(?:(?:[A-Za-z_]\w*|\.|_)\s+)?"[^"]+"$/.test(t)) {
        set.add(`import ${t.replace(/\s+/g, " ")}`);
      }
      continue;
    }
    if (inMultiLineJsImport) {
      if (/\bfrom\s+['"][^'"]+['"]/.test(t) || t.includes("}")) {
        inMultiLineJsImport = false;
      }
      continue;
    }
    if (/^(?:package\s|@file:|['"]use\s+[a-z]+['"]\s*;?$|namespace\s|using\s)/.test(t)) {
      continue;
    }
    if (langId === "go" && /^import\s*\(\s*$/.test(t)) {
      inGoImportBlock = true;
      continue;
    }
    if (RE_TOP_IMPORT_STMT.test(t)) {
      set.add(t.replace(/\s+/g, " "));
      if (
        (langId === "javascript" ||
          langId === "typescript" ||
          langId === "javascriptreact" ||
          langId === "typescriptreact") &&
        t.includes("{") &&
        !t.includes("}") &&
        !/\bfrom\s+['"][^'"]+['"]/.test(t)
      ) {
        inMultiLineJsImport = true;
      }
      continue;
    }
    break;
  }
  return set;
}

function postProcessCompletion(cleaned, document, position, braceCtx = null, options = null) {
  if (!cleaned) return cleaned;
  cleaned = String(cleaned).replace(/\r\n?/g, "\n");
  let resolvedBraceCtx = braceCtx;
  let resolvedOptions = options;
  if (
    resolvedBraceCtx &&
    resolvedBraceCtx.isBraceLang === undefined &&
    resolvedBraceCtx.scopePlan !== undefined &&
    !resolvedOptions
  ) {
    resolvedOptions = resolvedBraceCtx;
    resolvedBraceCtx = null;
  }
  const bCtx = resolvedBraceCtx || analyzeCursorBraceContext(document, position);
  const rawLangHint =
    document.languageId ||
    document.fileName ||
    (document.uri && document.uri.fsPath) ||
    "";
  const langId = normalizeLanguageId(rawLangHint);
  const replacePartialWord =
    resolvedOptions && typeof resolvedOptions.replacePartialWord === "boolean"
      ? resolvedOptions.replacePartialWord
      : Boolean(config().get("replacePartialWord"));

  const curLine = safeLineAt(document, position.line).text;
  const charIdx = position.character;
  const beforeOnLineCur = curLine.slice(0, charIdx);
  const prefixToCaret = document
    .getText(new vscode.Range(new vscode.Position(0, 0), position))
    .replace(/\r\n?/g, "\n");

  // 0. 前缀去重 — 模型把光标前已写好的代码又输出一遍时裁掉
  {
    // 0a. 整行重复: 补全的前 k 行 == 光标前 k 行 → 丢这 k 行
    const curPrefix = curLine.slice(0, charIdx).trim();
    if (curPrefix === "" && cleaned.includes("\n")) {
      const compLines = cleaned.split("\n");
      const codeStart = firstCodeLineIndex(compLines, langId);
      const codeLines = compLines.slice(codeStart);
      let drop = 0;
      const maxK = Math.min(codeLines.length - 1, 10);
      for (let k = maxK; k >= 1; k--) {
        const startLine = position.line - k;
        if (startLine < 0) continue;
        let ok = true;
        for (let i = 0; i < k; i++) {
          const compT = codeLines[i].trim();
          const docLine = safeLineAt(document, startLine + i).text;
          if (compT === "" || compT !== docLine.trim()) { ok = false; break; }
        }
        if (ok) { drop = k; break; }
      }
      if (drop > 0) {
        cleaned = compLines.slice(0, codeStart).concat(codeLines.slice(drop)).join("\n");
        if (!cleaned.trim()) return "";
      }
    }
    // 0a-ann. 光标前紧邻 @Annotation / Rust #[...] / C# [...] 行时, 剥掉补全开头重复输出的同名注解/属性
    if (curPrefix === "" && position.line > 0) {
      const prevAnns = new Set();
      let blankSkipped = 0;
      for (let ln = position.line - 1; ln >= 0; ln--) {
        const lt = safeLineAt(document, ln).text;
        if (lt.trim() === "") {
          if (blankSkipped >= 2) break;
          blankSkipped++;
          continue;
        }
        const annKey = extractAnnotationKey(lt, langId);
        if (!annKey) break;
        prevAnns.add(annKey);
      }
      if (prevAnns.size > 0) {
        const compLines = cleaned.split("\n");
        const codeStart = firstCodeLineIndex(compLines, langId);
        let idx = codeStart;
        const keptAnns = [];
        let droppedAnn = false;
        while (idx < compLines.length) {
          const lt = compLines[idx];
          if (lt.trim() === "") { idx++; continue; }
          const annKey = extractAnnotationKey(lt, langId);
          if (!annKey) break;
          if (prevAnns.has(annKey)) {
            droppedAnn = true;
          } else {
            keptAnns.push(lt);
          }
          idx++;
        }
        if (droppedAnn && (idx < compLines.length || keptAnns.length > 0)) {
          cleaned = compLines.slice(0, codeStart).concat(keptAnns, compLines.slice(idx)).join("\n");
          if (!cleaned.trim()) return "";
        }
      }
    }
    // 0a-imp. 重复导入与块内非法顶层 import 防护
    {
      const inBraceBlockImportGuard =
        IMPORT_AT_TOP_BRACE_LANGS.has(langId) &&
        bCtx.isBraceLang &&
        bCtx.inCodeContext &&
        (bCtx.unclosedInnerBraces > 0 ||
          (bCtx.innerUnclosedIndent && bCtx.innerUnclosedIndent.length > 0) ||
          (bCtx.scanPrefix && bCtx.scanPrefix.openBraceStack && bCtx.scanPrefix.openBraceStack.length > 0));
      const pyCaretInCode =
        langId !== "python" ||
        (() => {
          const pyScan = scanCodeBrackets(prefixToCaret, "python");
          return !pyScan.unterminatedString && !isInsideStringOrCommentState(pyScan.endState);
        })();
      const inSafeImportCodeContext =
        (!bCtx.isBraceLang || bCtx.inCodeContext) &&
        !isCommentLine(beforeOnLineCur, langId) &&
        pyCaretInCode;
      const afterOpenBraceOnLine =
        bCtx.isBraceLang && bCtx.inCodeContext && beforeOnLineCur.trimEnd().endsWith("{");

      if (inSafeImportCodeContext && (curPrefix === "" || cleaned.startsWith("\n") || afterOpenBraceOnLine)) {
        const existingImports = extractTopNormalizedImports(prefixToCaret, langId);
        if (existingImports.size > 0 || inBraceBlockImportGuard) {
          const hasLeadingNl = curPrefix !== "" && cleaned.startsWith("\n");
          const leadMatch = hasLeadingNl ? cleaned.match(/^\n+/) : null;
          const leadNl = leadMatch ? leadMatch[0] : "";
          const body = hasLeadingNl ? cleaned.slice(leadNl.length) : cleaned;
          const lines = body.split("\n");
          let idx = 0;
          while (idx < lines.length && lines[idx].trim() === "") idx++;
          let strippedAny = false;
          while (idx < lines.length) {
            const lt = lines[idx].trim();
            if (!lt) {
              if (!strippedAny) break;
              idx++;
              continue;
            }
            const norm = lt.replace(/\s+/g, " ");
            if (!RE_TOP_IMPORT_STMT.test(norm)) break;
            const isDup = existingImports.has(norm);
            const isIllegalMid = inBraceBlockImportGuard && RE_TOP_IMPORT_KEYWORD.test(norm);
            if (!isDup && !isIllegalMid) break;
            strippedAny = true;
            idx++;
            if (
              isIllegalMid &&
              (norm.startsWith("import {") || (langId === "go" && /^import\s*\([^)]*$/.test(norm)))
            ) {
              const closeChar = langId === "go" ? ")" : "}";
              if (!norm.includes(closeChar)) {
                const limit = Math.min(lines.length, idx + 15);
                for (let j = idx; j < limit; j++) {
                  if (lines[j].includes(closeChar)) {
                    idx = j + 1;
                    break;
                  }
                }
              }
            }
          }
          if (strippedAny) {
            const rest = lines.slice(idx).join("\n");
            if (!rest.trim()) return "";
            cleaned = hasLeadingNl ? leadNl + rest : rest;
          }
        }
      }
    }
    // 0b. 行内重叠: 补全开头与光标前文本尾部重叠
    if (!replacePartialWord) {
      const before = prefixToCaret;
      if (bCtx.isBraceLang && bCtx.inCodeContext) {
        const beforeTrim = before.replace(/[ \t]+$/, "");
        if (beforeTrim.endsWith("{")) {
          const beforeBrace = beforeTrim.slice(0, -1).trimEnd();
          const excludedBeforeBrace =
            beforeBrace.endsWith("=>") ||
            beforeBrace.endsWith("->") ||
            ["(", "[", ",", ":"].includes(beforeBrace.slice(-1)) ||
            /(?:^|[^=!<>])=$/.test(beforeBrace) ||
            /\breturn$/.test(beforeBrace);
          if (!excludedBeforeBrace && /^[ \t]*\{(?:\s*\n|\s*$)/.test(cleaned)) {
            cleaned = cleaned.replace(/^[ \t]*\{[ \t]*/, "");
            if (/^\n\S/.test(cleaned)) cleaned = cleaned.slice(1);
            if (!cleaned.trim()) return "";
          }
        }
      }
      if (before.endsWith(".") && !before.endsWith("..") && /^\.[A-Za-z_$]/.test(cleaned)) {
        cleaned = cleaned.slice(1);
        if (!cleaned.trim()) return "";
      }
      let matchedPrefixOverlap = false;
      const maxLen = Math.min(cleaned.length, before.length, 120);
      for (let len = maxLen; len >= 3; len--) {
        const prefixCand = cleaned.slice(0, len);
        if (/\S/.test(prefixCand) && before.endsWith(prefixCand)) {
          cleaned = cleaned.slice(len);
          matchedPrefixOverlap = true;
          break;
        }
      }
      if (!matchedPrefixOverlap && cleaned.length >= 3) {
        const tokMatch = before.match(RE_TWO_CHAR_BOUNDARY_TOK);
        if (tokMatch) {
          const tok = tokMatch[1];
          if (cleaned.startsWith(tok) && /^(?:\.|::|->|\(|\[)/.test(cleaned.slice(2))) {
            cleaned = cleaned.slice(2);
          }
        }
      }
      if (!cleaned.trim()) return "";
    }
  }

  // 1. Dedup — trim prefix that already appears right after cursor
  const endPos = document.positionAt(document.getText().length);
  const suffix = document.getText(new vscode.Range(position, endPos)).replace(/\r\n?/g, "\n");
  if (suffix) {
    for (let len = Math.min(cleaned.length, suffix.length, 40); len >= 2; len--) {
      const candidate = cleaned.slice(0, len);
      if (/\S/.test(candidate) && suffix.startsWith(candidate)) {
        cleaned = cleaned.slice(len);
        break;
      }
    }
    if (!cleaned) return "";
  }

  // 1b. Tail overlap dedup against auto-closed brackets/quotes/backticks/semicolons on rest of line
  const afterOnLineCur = curLine.slice(charIdx);
  if (afterOnLineCur.length > 0) {
    cleaned = dedupInlineAutoCloseTail(cleaned, beforeOnLineCur, afterOnLineCur, langId);
    if (!cleaned) return "";
  }

  // 1c. Multi-line trailing Java text block """ dedup against immediate suffix start
  if (document.languageId === "java" && cleaned.includes("\n") && afterOnLineCur.trim() === "") {
    const sufNl = suffix.indexOf("\n");
    if (sufNl >= 0) {
      const sufRestLines = suffix.slice(sufNl + 1).split("\n");
      const firstSufIdx = sufRestLines.findIndex((l) => l.trim().length > 0);
      const firstSufTrim = firstSufIdx >= 0 ? sufRestLines[firstSufIdx].trim() : "";
      if (/^"""\s*;?$/.test(firstSufTrim)) {
        const compLines = cleaned.split("\n");
        const beforeDoc = document
          .getText(new vscode.Range(new vscode.Position(0, 0), position))
          .replace(/\r\n?/g, "\n");
        let changed = false;
        while (compLines.length > 1) {
          let lastIdx = compLines.length - 1;
          while (lastIdx >= 0 && compLines[lastIdx].trim() === "") lastIdx--;
          if (lastIdx <= 0) break;
          const lastTrim = compLines[lastIdx].trim();
          if (lastTrim === firstSufTrim) {
            const beforeTb = (beforeDoc.match(/"""/g) || []).length;
            const compTb = (compLines.slice(0, lastIdx + 1).join("\n").match(/"""/g) || []).length;
            if (beforeTb % 2 === 1 && compTb % 2 === 1) {
              compLines.length = lastIdx;
              changed = true;
              continue;
            }
          }
          break;
        }
        if (changed) {
          cleaned = compLines.join("\n").trimEnd();
          if (!cleaned.trim()) return "";
        }
      }
    }
  }

  // 1d. Conservative duplicate leading single-space dedup when cursor is preceded by a space
  if (
    beforeOnLineCur.trim().length > 0 &&
    beforeOnLineCur.endsWith(" ") &&
    !cleaned.includes("\n") &&
    cleaned.startsWith(" ") &&
    !cleaned.startsWith("  ") &&
    !isCommentLine(beforeOnLineCur, langId) &&
    !(bCtx.prefixEndState && bCtx.prefixEndState.inBlockComment)
  ) {
    const stripped = cleaned.slice(1);
    const strippedTrim = stripped.trim();
    const isEmptyLineComment =
      strippedTrim === "//" || strippedTrim === "#" || strippedTrim === "--" || strippedTrim === "/*";
    if (strippedTrim.length > 0 && !/\s/.test(stripped[0]) && !isEmptyLineComment) {
      cleaned = stripped;
    }
  }

  // 2. Fix indentation — 光标在缩进行(列 0 / 缩进内部 / 缩进末尾)时对齐到光标行缩进
  const cursorIndent = curLine.match(/^[ \t]*/)[0];
  if (cursorIndent.length > 0 && charIdx <= cursorIndent.length) {
    const lineBlank = curLine.trim() === "";
    const insideIndent = lineBlank && charIdx < cursorIndent.length;
    const { indentUnit, unitCols } = detectIndentUnit(document, cursorIndent, cleaned.split("\n"));
    const cursorCols = indentWidth(cursorIndent, unitCols);
    const beforeOnLine = curLine.slice(0, charIdx);
    const beforeCols = indentWidth(beforeOnLine, unitCols);

    if (!cleaned.includes("\n")) {
      const m = cleaned.match(/^[ \t]+/);
      if ((charIdx > 0 && m) || insideIndent) {
        const modelCols = m ? indentWidth(m[0], unitCols) : 0;
        const extraCols = Math.max(0, modelCols - cursorCols);
        const target = cursorIndent + indentUnit.repeat(Math.round(extraCols / unitCols));
        cleaned = target.slice(charIdx) + cleaned.slice(m ? m[0].length : 0);
      }
    } else {
      let lines = cleaned.split("\n");
      const indentOf = (l) => l.match(/^[ \t]*/)[0];
      let firstNonEmpty = lines.findIndex((l) => l.trim().length > 0);
      if (firstNonEmpty >= 0) {
        if (lineBlank && firstNonEmpty > 0) {
          lines = lines.slice(firstNonEmpty);
          firstNonEmpty = 0;
        }
        const modelFirstCols = indentWidth(indentOf(lines[firstNonEmpty]), unitCols);
        let modelAnchorCols = modelFirstCols;
        let extraFluentUnits = 0;
        if (
          firstNonEmpty === 0 &&
          lines[0].trimStart().startsWith(".") &&
          modelFirstCols > cursorCols
        ) {
          const extraCols = Math.min(8, modelFirstCols - cursorCols);
          extraFluentUnits = Math.max(0, Math.round(extraCols / unitCols));
          modelAnchorCols = modelFirstCols - extraFluentUnits * unitCols;
        } else if (firstNonEmpty === 0 && modelFirstCols === 0 && beforeCols > 0) {
          const refCols = lineBlank ? cursorCols : beforeCols;
          const laterNonEmpty = lines.slice(1).filter((l) => l.trim().length > 0);
          const laterCols = laterNonEmpty.map((l) => indentWidth(indentOf(l), unitCols));
          let hasRelativeZeroLater = laterCols.length === 0;
          let crossedOuterClose = false;
          if (!hasRelativeZeroLater) {
            if (bCtx && bCtx.isBraceLang && bCtx.inCodeContext) {
              const indentScan = scanCodeBrackets(lines.join("\n"), langId, bCtx.prefixEndState);
              let runningDepth = 0;
              for (let li = 0; li < lines.length; li++) {
                const lm = indentScan.lineMetrics[li];
                if (lm) runningDepth += lm.braceDelta;
                if (li > 0 && runningDepth < 0) crossedOuterClose = true;
                if (li === 0 || lines[li].trim().length === 0) continue;
                const cols = indentWidth(indentOf(lines[li]), unitCols);
                if (cols === 0) {
                  const isOuterCloser =
                    runningDepth < 0 &&
                    /^\s*\}(?:\s*(?:else|catch|finally|while)\b|\s*[;,\)\]]*\s*$)/.test(lines[li]);
                  if (!isOuterCloser && !crossedOuterClose) {
                    hasRelativeZeroLater = true;
                    break;
                  }
                }
              }
            } else {
              hasRelativeZeroLater = Math.min(...laterCols) === 0;
            }
          }
          const firstTrimEnd = lines[0].trimEnd();
          const hasLaterClauseOrCloser =
            crossedOuterClose ||
            laterNonEmpty.some((l) => {
              const t = l.trim();
              return (
                /^\s*\}(?:\s*(?:else|catch|finally|while)\b|\s*[;,\)\]]*\s*$)/.test(l) ||
                /^(?:else|elif|except|finally|catch)\b/.test(t)
              );
            });
          const firstLaterTrim = laterNonEmpty.length > 0 ? laterNonEmpty[0].trimStart() : "";
          const isDotContinuation = firstLaterTrim.startsWith(".") || firstLaterTrim.startsWith("?.");
          const firstLast = firstTrimEnd[firstTrimEnd.length - 1] || "";
          const isIndentedContinuationFromZero =
            !hasLaterClauseOrCloser &&
            laterCols.length > 0 &&
            Math.min(...laterCols) > 0 &&
            ((Math.min(...laterCols) < refCols &&
              (isDotContinuation ||
                ":{(.[,".includes(firstLast) ||
                RE_INCOMPLETE_TAIL.test(firstTrimEnd))) ||
              (Math.max(...laterCols) <= refCols &&
                (":{([".includes(firstLast) ||
                  (isDotContinuation && !lines[0].trimStart().startsWith(".")))));
          if (hasRelativeZeroLater || isIndentedContinuationFromZero) {
            modelAnchorCols = 0;
          } else {
            modelAnchorCols = refCols;
          }
        }
        const extraFluentIndent = indentUnit.repeat(extraFluentUnits);

        for (let i = firstNonEmpty; i < lines.length; i++) {
          if (lines[i].trim().length === 0) continue;
          if (i === firstNonEmpty) {
            if (i === 0 && charIdx > 0) lines[0] = cursorIndent.slice(charIdx) + extraFluentIndent + lines[0].trimStart();
            else lines[i] = cursorIndent + extraFluentIndent + lines[i].trimStart();
            continue;
          }
          const relCols = indentWidth(indentOf(lines[i]), unitCols) - modelAnchorCols;
          let newIndent;
          if (relCols >= 0) {
            newIndent = cursorIndent + indentUnit.repeat(Math.max(0, Math.round(relCols / unitCols)));
          } else {
            const totalUnits = Math.max(
              0,
              Math.round(cursorCols / unitCols) - Math.round(Math.abs(relCols) / unitCols)
            );
            newIndent = indentUnit.repeat(totalUnits);
          }
          lines[i] = newIndent + lines[i].trimStart();
        }
        cleaned = lines.join("\n");
      }
    }
  }

  // P2a. 复读循环截断 — 模型陷入重复时同一非空行连续出现3+次
  if (cleaned.includes("\n")) {
    const lines = cleaned.split("\n");
    for (let i = 2; i < lines.length; i++) {
      const t = lines[i].trim();
      if (t.length > 3 && t === lines[i - 1].trim() && t === lines[i - 2].trim()) {
        cleaned = lines.slice(0, i - 1).join("\n").trimEnd();
        break;
      }
    }
    if (!cleaned.trim()) return "";
  }

  // P2b. 括号整体配平 — 词法扫描, 忽略字符串/注释/正则/模板字面量中的虚假括号
  if (cleaned.includes("\n")) {
    const langId = document.languageId || "";
    const initState = bCtx && bCtx.isBraceLang ? bCtx.prefixEndState : null;
    const initTemplateDepth = initState ? initState.templateExprBraceStack.length : 0;
    const isUnbalanced = (s) =>
      s.parenDelta > 0 ||
      s.bracketDelta > 0 ||
      s.braceDelta > 0 ||
      (bCtx &&
        bCtx.isBraceLang &&
        bCtx.inCodeContext &&
        s.endState.templateExprBraceStack.length > initTemplateDepth);
    let compScan = scanCodeBrackets(cleaned, langId, initState);
    if (isUnbalanced(compScan)) {
      const allLines = cleaned.split("\n");
      const lines = allLines.slice();
      while (lines.length > 1 && isUnbalanced(compScan)) {
        lines.pop();
        compScan = scanCodeBrackets(lines.join("\n"), langId, initState);
      }
      if (!isUnbalanced(compScan)) {
        cleaned = lines.join("\n").trimEnd();
      } else {
        let depth = 0;
        let keep = 0;
        let lineState = initState;
        for (let i = 0; i < allLines.length; i++) {
          const ls = scanCodeBrackets(allLines[i], langId, lineState);
          lineState = ls.endState;
          depth += ls.parenDelta + ls.bracketDelta;
          if (
            depth === 0 &&
            allLines[i].trim().length > 0 &&
            !ls.unterminatedString &&
            !lineState.inBlockComment
          ) {
            keep = i + 1;
          }
        }
        cleaned = keep > 0 ? allLines.slice(0, keep).join("\n").trimEnd() : "";
      }
      if (!cleaned.trim()) return "";
    }
  }

  // 3. 行尾补全的换行处理 — 光标在一行代码末尾(后面没东西)
  {
    const beforeOnLine = curLine.slice(0, charIdx);
    const afterOnLine = curLine.slice(charIdx);
    if (beforeOnLine.trim().length > 0 && afterOnLine.trim().length === 0) {
      const isIndentedNextLine = /^(?: {2,}|\t+)[ \t]*\S/.test(cleaned);
      const isInlineComment =
        !cleaned.includes("\n") && /^(?: {2,}|\t+)(?:#|\/\/|\/\*|--)/.test(cleaned);
      if (!resolveEffectiveMultiLine(config()).multiLine) {
        if (isIndentedNextLine && !isInlineComment) return "";
      } else if (!cleaned.startsWith("\n")) {
        const isCFamily = C_FAMILY_LANGS.has(langId);
        const isAnyInlineComment = !cleaned.includes("\n") && /^\s*(?:#|\/\/|\/\*|--)/.test(cleaned);
        if (isIndentedNextLine && !isInlineComment) {
          cleaned = "\n" + cleaned;
        } else if (RE_PY_BLOCK_LINE.test(beforeOnLine) && /^\S/.test(cleaned)) {
          const lineIndent = curLine.match(/^[ \t]*/)[0];
          const { indentUnit } = detectIndentUnit(document, lineIndent, cleaned.split("\n"));
          const bodyIndent = lineIndent + indentUnit;
          cleaned = "\n" + cleaned
            .split("\n")
            .map((l) => (l.trim().length > 0 ? bodyIndent + l : l))
            .join("\n");
        } else if (isCFamily && !isCommentLine(beforeOnLine, langId) && /^\S/.test(cleaned) && !isAnyInlineComment) {
          const trimmedBefore = beforeOnLine.trimEnd();
          const lineIndent = curLine.match(/^[ \t]*/)[0];
          const { indentUnit, unitCols } = detectIndentUnit(document, lineIndent, cleaned.split("\n"));
          const prependLines = (baseIndent) => {
            const baseCols = indentWidth(baseIndent, unitCols);
            const ls = cleaned.split("\n");
            const laterCols = ls
              .slice(1)
              .filter((l) => l.trim().length > 0)
              .map((l) => indentWidth(l.match(/^[ \t]*/)[0], unitCols));
            if (laterCols.length === 0 || Math.min(...laterCols) < baseCols) {
              return "\n" + ls.map((l) => (l.trim().length > 0 ? baseIndent + l : l)).join("\n");
            }
            return "\n" + baseIndent + ls[0] + "\n" + ls.slice(1).join("\n");
          };
          if (
            RE_ANNOTATION_LINE.test(beforeOnLine) ||
            (langId === "rust" && RE_RUST_ATTR_LINE.test(beforeOnLine)) ||
            (langId === "csharp" && RE_CSHARP_ATTR_LINE.test(beforeOnLine))
          ) {
            cleaned = prependLines(lineIndent);
          } else if (
            langId === "java" &&
            trimmedBefore.endsWith('"""') &&
            (beforeOnLine.match(/"""/g) || []).length % 2 === 1
          ) {
            cleaned = prependLines(lineIndent + indentUnit);
          } else if (
            trimmedBefore.endsWith("{") &&
            !(!cleaned.includes("\n") && /\}\s*;?\s*$/.test(cleaned))
          ) {
            cleaned = prependLines(lineIndent + indentUnit);
          } else if (
            trimmedBefore.endsWith(";") &&
            !/\bfor\s*\([^)]*$/.test(trimmedBefore)
          ) {
            cleaned = prependLines(lineIndent);
          }
        } else if (
          isCommentLine(beforeOnLine) &&
          /\S$/.test(beforeOnLine) &&
          cleaned.includes("\n") &&
          RE_CODE_STATEMENT_START.test(cleaned)
        ) {
          cleaned = "\n" + cleaned;
        }
      }
    }
  }

  // 3a. Scope-aware post-process truncation guard
  const scopePlan = resolvedOptions && resolvedOptions.scopePlan ? resolvedOptions.scopePlan : null;
  if (scopePlan) {
    cleaned = trimPostProcessedToScope(cleaned, scopePlan, langId, beforeOnLineCur, {
      afterOnLine: afterOnLineCur,
      braceCtx: bCtx,
      document,
      position,
    });
    if (!cleaned) return "";
  }

  // 3b. Suffix next-line overlap / duplicate suppression
  cleaned = dedupSuffixNextLines(cleaned, curLine, charIdx, cursorIndent, suffix, afterOnLineCur);
  if (!cleaned) return "";

  // 4. Unified brace balance reconciliation (strip excess '}' / synthesize missing '}')
  if (bCtx.isBraceLang && bCtx.inCodeContext) {
    cleaned = reconcileCompletionBraces(cleaned, document, position, bCtx);
    if (!cleaned) return "";
  }

  // 5. Conservative semicolon healing on completed single statements
  cleaned = healMissingStatementSemicolon(cleaned, beforeOnLineCur, afterOnLineCur, langId, {
    braceCtx: bCtx,
    scopePlan,
    suffix,
    prefixText: prefixToCaret,
  });

  // 6. Anti-duplicate-main guard when the file already defines an entry point elsewhere
  if (scopePlan && scopePlan.suppressDuplicateMain) {
    let hitsMainDecl = containsEntryPointMainDecl(beforeOnLineCur + cleaned, langId);
    if (
      !hitsMainDecl &&
      replacePartialWord &&
      (!bCtx.isBraceLang || bCtx.inCodeContext) &&
      !isCommentLine(beforeOnLineCur, langId) &&
      /[A-Za-z0-9_$]+$/.test(beforeOnLineCur)
    ) {
      const lineWithoutPartial = beforeOnLineCur.replace(/[A-Za-z0-9_$]+$/, "");
      hitsMainDecl = containsEntryPointMainDecl(lineWithoutPartial + cleaned, langId);
    }
    if (hitsMainDecl) {
      return "";
    }
  }

  return cleaned;
}

/** Strips trailing spillover lines or suppresses verbatim whole-completion duplicates of immediate suffix lines. */
function dedupSuffixNextLines(cleaned, curLine, charIdx, cursorIndent, suffix, afterOnLineCur) {
  if (!cleaned || afterOnLineCur.trim() !== "") return cleaned;
  const sufNl = suffix.indexOf("\n");
  if (sufNl < 0) return cleaned;

  const sufNonEmpty = [];
  for (const sl of suffix.slice(sufNl + 1).split("\n")) {
    if (sl.trim().length === 0) {
      if (sufNonEmpty.length > 0) break;
      continue;
    }
    sufNonEmpty.push(sl);
    if (sufNonEmpty.length >= 20) break;
  }
  if (sufNonEmpty.length === 0) return cleaned;

  if (cleaned.includes("\n")) {
    const compLines = cleaned.split("\n");
    const compNonEmpty = [];
    for (let li = 0; li < compLines.length; li++) {
      if (compLines[li].trim().length > 0) {
        compNonEmpty.push({ lineIdx: li, text: compLines[li] });
      }
    }
    if (compNonEmpty.length >= 2) {
      const maxK = Math.min(compNonEmpty.length, sufNonEmpty.length);
      for (let k = maxK; k >= 1; k--) {
        if (k === compNonEmpty.length) continue;
        if (
          k === 1 &&
          (sufNonEmpty[0].trim().length < 8 || /^[{}()\[\];,]+$/.test(sufNonEmpty[0].trim()))
        ) {
          continue;
        }
        let matched = true;
        for (let j = 0; j < k; j++) {
          if (compNonEmpty[compNonEmpty.length - k + j].text !== sufNonEmpty[j]) {
            matched = false;
            break;
          }
        }
        if (matched) {
          const cutAt = compNonEmpty[compNonEmpty.length - k].lineIdx;
          cleaned = compLines.slice(0, cutAt).join("\n").trimEnd();
          if (!cleaned.trim()) return "";
          break;
        }
      }
    }
  }

  let effNonEmpty = [];
  if (cleaned.startsWith("\n")) {
    effNonEmpty = cleaned
      .replace(/^\n+/, "")
      .split("\n")
      .filter((l) => l.trim().length > 0);
  } else if (curLine.trim() === "" && charIdx <= cursorIndent.length) {
    const candLines = cleaned.split("\n");
    candLines[0] = curLine.slice(0, charIdx) + candLines[0];
    effNonEmpty = candLines.filter((l) => l.trim().length > 0);
  }

  if (
    effNonEmpty.length > 0 &&
    effNonEmpty.length <= sufNonEmpty.length &&
    effNonEmpty.every((l, idx) => l === sufNonEmpty[idx]) &&
    effNonEmpty.some((l) => {
      const t = l.trim();
      return t.length >= 6 && !/^[{}()\[\];,]+$/.test(t);
    })
  ) {
    return "";
  }

  return cleaned;
}

function makeCompletionItem(text, range) {
  // Tabby pattern: attach a command that fires when the user accepts (Tab)
  return new vscode.InlineCompletionItem(text, range, {
    title: "",
    command: "dsAutocomplete.onAccept",
    arguments: [],
  });
}

// 构造补全项: 构成改正 → range 覆盖旧行(接受=替换); 否则普通插入。
function makeCorrectionAwareItem(final, document, position) {
  const corr = detectCorrectionRange(final.split("\n"), document, position);
  const indentRange = indentReplaceRange(document, position);
  if (corr) {
    dbg(`correction mode: replacing from line ${corr.startLine}`);
    return makeCompletionItem(final, new vscode.Range(
      new vscode.Position(corr.startLine, 0), indentRange ? indentRange.end : position));
  }
  return makeCompletionItem(final, indentRange);
}

module.exports = {
  stripTransformLeakage,
  cleanCompletion,
  lineSimilarity,
  firstCodeLineIndex,
  detectCorrectionRange,
  scanLineMetrics,
  dedupInlineAutoCloseTail,
  detectIndentUnit,
  indentReplaceRange,
  reconcileCompletionBraces,
  healMissingStatementSemicolon,
  trimPostProcessedToScope,
  resolvePartialWordCompletion,
  postProcessCompletion,
  makeCompletionItem,
  makeCorrectionAwareItem,
};
