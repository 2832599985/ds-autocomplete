"use strict";

const vscode = require("vscode");
const {
  RE_WHITESPACE_WORD,
  RE_PY_BLOCK_LINE,
  RE_INCOMPLETE_TAIL,
  normalizeLanguageId,
  isCommentLine,
  indentWidth,
  safeLineAt,
  isEditableCodeDocument,
  resolveEffectiveMultiLine,
} = require("./constants");
const { state } = require("./state");
const {
  config,
  outputChannel,
  dbg,
  getApiKey,
  isEditorReadonly,
  getLanguageSelectors,
  isLanguageAllowedByDynamicSetting,
} = require("./config");
const { startRequest, endRequest, statBump, recordDiagnosticEvent } = require("./stats");
const {
  cacheKey,
  cacheGet,
  cacheGetFastHit,
  cacheGetSliding,
  cacheSet,
  negativeCacheSet,
  negativeCacheGet,
  InFlightCompletionCoalescer,
  rememberSuggestion,
  recoverSuggestion,
} = require("./cache");
const { analyzeCursorBraceContext, scanCodeBrackets, stripTrailingLineComment } = require("./lexer");
const { shouldSkip, trackEdit, isCommentBlock, getPrecedingCommentIndent, buildFIM } = require("./contextEngine");
const { planCompletionScope } = require("./scopePlanner");
const {
  cleanCompletion,
  detectIndentUnit,
  postProcessCompletion,
  trimPostProcessedToScope,
  makeCompletionItem,
  makeCorrectionAwareItem,
} = require("./postProcess");
const { evaluateFIM, requestCommentToCode, isCircuitOpen } = require("./transport");
const { updateStatusBarModel, showStatus, flashError } = require("./ui");

// ══════════════════════════════════════════════════════════════════════
// Inline Completion Provider — ghost anchor, instant remainder,
// recovery history, partial accept (word/line), chainedTab, acceptance
// ══════════════════════════════════════════════════════════════════════

const INDENT_SUITE_LANGS = new Set(["python", "nim", "coffeescript"]);
const SPECULATIVE_COOLDOWN_MS = 1500;
const STATUS_LOADING_DELAY_MS = 280;

function getDiagFileName(document) {
  if (!document) return "";
  if (document.fileName) return String(document.fileName).split(/[\\/]/).pop() || "";
  const uriStr = document.uri && typeof document.uri.toString === "function" ? document.uri.toString() : "";
  return uriStr ? (uriStr.split("/").pop() || "") : "";
}

function normalizeLF(s) {
  const str = String(s || "");
  return str.includes("\r") ? str.replace(/\r\n/g, "\n").replace(/\r/g, "\n") : str;
}

function isCommentOnlyLine(line, normLang) {
  if (isCommentLine(line, normLang)) return true;
  const t = String(line || "").trim();
  return t.length > 0 && t.startsWith("/*") && t.endsWith("*/");
}

function cleanAfterNewlineTail(afterCaret, afterCaretOnLine) {
  if (!afterCaretOnLine) return afterCaret;
  const nl = afterCaret.indexOf("\n");
  return nl >= 0 ? "\n" + afterCaret.slice(nl + 1) : "";
}

/**
 * Pure planner computing virtual post-Enter continuation state after accepting a non-trivial
 * inline completion via Tab, enabling 0ms fast-cache hits or in-flight coalescer adoption.
 */
function planSpeculativePrefetch(
  docText,
  caretOffset,
  insertedText,
  languageId,
  indentSize = 4,
  useTabs = false
) {
  if (typeof docText !== "string" || docText.length === 0) return null;
  if (typeof caretOffset !== "number" || caretOffset < 0 || caretOffset > docText.length) return null;

  const insertedNorm = normalizeLF(insertedText);
  if (!insertedNorm.trim()) return null;

  const normLang = normalizeLanguageId(languageId);
  const trimmedInsertedCode = stripTrailingLineComment(insertedNorm, normLang).trimEnd();
  const opensBlockTail =
    trimmedInsertedCode.endsWith("{") ||
    (INDENT_SUITE_LANGS.has(normLang) && RE_PY_BLOCK_LINE.test(trimmedInsertedCode));
  const minMeaningful = opensBlockTail ? 3 : 6;
  const meaningfulCount = (insertedNorm.match(/[\p{L}\p{N}_$]/gu) || []).length;
  if (meaningfulCount < minMeaningful) return null;

  const beforeCaret = normalizeLF(docText.slice(0, caretOffset));
  const afterCaret = normalizeLF(docText.slice(caretOffset));
  if (!beforeCaret.trim()) return null;

  const beforeLines = beforeCaret.split("\n");
  const curLineIdx = beforeLines.length - 1;
  const curLineBeforeCaret = beforeLines[curLineIdx];
  const nlAfter = afterCaret.indexOf("\n");
  const afterCaretOnLine = nlAfter >= 0 ? afterCaret.slice(0, nlAfter) : afterCaret;

  const isMultilineInsert = insertedNorm.includes("\n");
  const lastInsNl = insertedNorm.lastIndexOf("\n");
  const insTailLine = lastInsNl >= 0 ? insertedNorm.slice(lastInsNl + 1) : insertedNorm;
  const alreadyOnNewLine =
    isMultilineInsert && curLineBeforeCaret.trim() === "" && insTailLine.trim() === "";

  const insScan = scanCodeBrackets(insertedNorm, normLang);
  if (insScan.unterminatedString || insScan.endState.inBlockComment || insScan.endState.inTextBlock) {
    return null;
  }
  if (insScan.parenDelta > 0 || insScan.bracketDelta > 0) return null;

  const beforeScan = scanCodeBrackets(beforeCaret, normLang);
  if (
    beforeScan.unterminatedString ||
    beforeScan.endState.inBlockComment ||
    beforeScan.endState.inTextBlock ||
    Boolean(beforeScan.endState.inQuote) ||
    beforeScan.endState.inTemplate
  ) {
    return null;
  }
  if (beforeScan.parenDelta !== 0 || beforeScan.bracketDelta !== 0) return null;

  let completedStatementLine = curLineBeforeCaret;
  if (alreadyOnNewLine) {
    const insLines = insertedNorm.split("\n").slice(0, -1);
    let found = null;
    for (let i = insLines.length - 1; i >= 0; i--) {
      if (insLines[i].trim()) { found = insLines[i]; break; }
    }
    if (found === null) {
      for (let i = beforeLines.length - 2; i >= 0; i--) {
        if (beforeLines[i].trim()) { found = beforeLines[i]; break; }
      }
    }
    if (found === null) return null;
    completedStatementLine = found;
  }

  if (isCommentOnlyLine(completedStatementLine, normLang)) return null;
  const codeTail = stripTrailingLineComment(completedStatementLine, normLang).trimEnd();
  if (!codeTail.trim()) return null;

  const insertedHasExecutableCode = insertedNorm
    .split("\n")
    .some((l) => !isCommentOnlyLine(l, normLang) && stripTrailingLineComment(l, normLang).trim().length > 0);
  if (!insertedHasExecutableCode) return null;

  if (codeTail.endsWith("}")) return null;

  if (isMultilineInsert) {
    if (alreadyOnNewLine) {
      const nonBlankInsLines = insertedNorm.split("\n").filter((l) => l.trim().length > 0).length;
      if (nonBlankInsLines >= 2 && insScan.braceDelta > 0) return null;
    } else if (insScan.braceDelta > 0) {
      return null;
    }
  }

  const opensBlock =
    codeTail.endsWith("{") || (INDENT_SUITE_LANGS.has(normLang) && RE_PY_BLOCK_LINE.test(codeTail));
  if (!opensBlock && !codeTail.endsWith(";") && RE_INCOMPLETE_TAIL.test(codeTail)) {
    const looksLikeGenericClose =
      codeTail.endsWith(">") &&
      !codeTail.endsWith("->") &&
      !codeTail.endsWith("=>") &&
      codeTail.length >= 2 &&
      !/\s/.test(codeTail[codeTail.length - 2]) &&
      codeTail.includes("<");
    if (!looksLikeGenericClose) return null;
  }

  const afterTrim = afterCaretOnLine.trim();
  const isAutoClosedBracePair = !alreadyOnNewLine && codeTail.endsWith("{") && afterTrim === "}";
  if (afterTrim.length > 0 && !isAutoClosedBracePair) return null;

  if (alreadyOnNewLine) {
    const cleanAfter = cleanAfterNewlineTail(afterCaret, afterCaretOnLine);
    const virtualDocumentText = beforeCaret + cleanAfter;
    const virtualPrefixText = beforeCaret.slice(-4000);
    const virtualSuffixText = cleanAfter.slice(0, 1500);
    const virtualSuffixHead = virtualSuffixText.slice(0, 200);
    return {
      virtualLine: curLineIdx,
      virtualLinePrefix: curLineBeforeCaret,
      virtualSuffixHead,
      line: curLineIdx,
      linePrefix: curLineBeforeCaret,
      suffixHead: virtualSuffixHead,
      virtualPrefixText,
      virtualSuffixText,
      virtualDocumentText,
      virtualCaretOffset: beforeCaret.length,
      alreadyOnNewLine: true,
    };
  }

  const baseIndent = (completedStatementLine.match(/^[ \t]*/) || [""])[0];
  const safeIndent = Math.max(1, Math.min(8, Math.round(indentSize || 4)));
  const indentUnit = useTabs ? "\t" : " ".repeat(safeIndent);
  const nextIndent = opensBlock ? baseIndent + indentUnit : baseIndent;
  const syntheticBefore = beforeCaret + "\n" + nextIndent;
  let syntheticAfter;
  if (isAutoClosedBracePair) {
    const restNl = afterCaret.indexOf("\n");
    const restAfterLine = restNl >= 0 ? "\n" + afterCaret.slice(restNl + 1) : "";
    syntheticAfter = "\n" + baseIndent + "}" + restAfterLine;
  } else {
    syntheticAfter = cleanAfterNewlineTail(afterCaret, afterCaretOnLine);
  }

  const virtualDocumentText = syntheticBefore + syntheticAfter;
  const virtualPrefixText = syntheticBefore.slice(-4000);
  const virtualSuffixText = syntheticAfter.slice(0, 1500);
  const virtualSuffixHead = virtualSuffixText.slice(0, 200);
  return {
    virtualLine: curLineIdx + 1,
    virtualLinePrefix: nextIndent,
    virtualSuffixHead,
    line: curLineIdx + 1,
    linePrefix: nextIndent,
    suffixHead: virtualSuffixHead,
    virtualPrefixText,
    virtualSuffixText,
    virtualDocumentText,
    virtualCaretOffset: syntheticBefore.length,
    alreadyOnNewLine: false,
  };
}

function createVirtualDocument(sourceDoc, virtualText) {
  const norm = normalizeLF(virtualText);
  const lines = norm.split("\n");
  const starts = new Array(lines.length);
  let acc = 0;
  for (let i = 0; i < lines.length; i++) {
    starts[i] = acc;
    acc += lines[i].length + 1;
  }
  const offsetAt = (pos) => {
    const ln = Math.max(0, Math.min((pos && pos.line) || 0, lines.length - 1));
    const ch = Math.max(0, Math.min((pos && pos.character) || 0, lines[ln].length));
    return starts[ln] + ch;
  };
  const positionAt = (off) => {
    const clamped = Math.max(0, Math.min(off || 0, norm.length));
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= clamped) lo = mid;
      else hi = mid - 1;
    }
    return new vscode.Position(lo, Math.min(clamped - starts[lo], lines[lo].length));
  };
  return {
    uri: sourceDoc.uri,
    languageId: sourceDoc.languageId,
    version: sourceDoc.version,
    lineCount: lines.length,
    getText: (range) => {
      if (!range) return norm;
      const s = offsetAt(range.start);
      const e = offsetAt(range.end);
      return norm.slice(Math.min(s, e), Math.max(s, e));
    },
    lineAt: (ln) => ({ text: ln >= 0 && ln < lines.length ? lines[ln] : "" }),
    offsetAt,
    positionAt,
  };
}

function createInternalCancelToken() {
  const tok = {
    isCancellationRequested: false,
    _listeners: [],
    onCancellationRequested(fn) {
      if (tok.isCancellationRequested) {
        try { fn(); } catch {}
        return { dispose() {} };
      }
      tok._listeners.push(fn);
      return { dispose() {} };
    },
    cancel() {
      if (tok.isCancellationRequested) return;
      tok.isCancellationRequested = true;
      const ls = tok._listeners.splice(0, tok._listeners.length);
      for (const fn of ls) {
        try { fn(); } catch {}
      }
    },
  };
  return tok;
}

function startDelayedLoadingStatus(delayMs = STATUS_LOADING_DELAY_MS) {
  let active = true;
  let shown = false;
  const timer = setTimeout(() => {
    if (!active) return;
    shown = true;
    showStatus("DS…", "$(sync~spin)");
  }, delayMs);
  if (timer && typeof timer.unref === "function") timer.unref();
  return ({ refreshTooltip = false } = {}) => {
    if (!active) return;
    active = false;
    clearTimeout(timer);
    if (shown || refreshTooltip) {
      updateStatusBarModel();
    }
  };
}

function hasCompatibleFastPartition(model, uri, line, linePrefix, suffixHead, multiLineTag, apiBase) {
  if (!state.cacheFastIndex || state.cacheFastIndex.size === 0) return true;
  const bKey = String(model || "") + "|" + String(uri || "") + "|" + String(line);
  const bucket = state.cacheFastIndex.get(bKey);
  if (!bucket || bucket.size === 0) return true;
  const entries = Array.from(bucket.values());
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (!e || typeof e.linePrefix !== "string" || e.suffixHead !== suffixHead) continue;
    const isMatch =
      e.linePrefix === linePrefix ||
      (linePrefix.length > e.linePrefix.length &&
        linePrefix.startsWith(e.linePrefix) &&
        linePrefix.length - e.linePrefix.length <= 40 &&
        e.text.startsWith(linePrefix.slice(e.linePrefix.length)) &&
        e.text.slice(linePrefix.slice(e.linePrefix.length).length).trim().length > 0);
    if (!isMatch) continue;
    const modeOk = e.multiLineTag === undefined || e.multiLineTag === multiLineTag;
    const baseOk = e.apiBase === undefined || e.apiBase === apiBase;
    return modeOk && baseOk;
  }
  return true;
}

function formatCompletionText(rawText, document, position, braceCtx, scopePlan, effMultiLine, multiLineMode) {
  const cleaned = cleanCompletion(rawText, effMultiLine);
  let final = postProcessCompletion(cleaned, document, position, braceCtx, { scopePlan });
  if (!final) return "";
  if (scopePlan && multiLineMode === "auto") {
    const curLine = safeLineAt(document, position.line).text;
    final = trimPostProcessedToScope(
      final,
      scopePlan,
      document.languageId,
      curLine.slice(0, position.character),
      {
        afterOnLine: curLine.slice(position.character),
        braceCtx,
        document,
        position,
      }
    );
  }
  return final || "";
}

function buildAndRecordItem(final, document, position, cfg, sourceLabel) {
  startRequest(final, document, position);
  const itext = final.length > 30 ? final.slice(0, 30) + "…" : final;
  dbg(`state SET (${sourceLabel}) → ${final.length}c @${position.line}:${position.character} [${itext}]`);
  state.lastSuggestion = {
    text: final,
    uri: document.uri.toString(),
    line: position.line,
    character: position.character,
  };
  rememberSuggestion(state.lastSuggestion);
  setGhostAnchor(document, final, position);
  const item = makeCorrectionAwareItem(final, document, position);
  if (cfg.get("replacePartialWord")) {
    const wordRange = document.getWordRangeAtPosition(position);
    if (wordRange) item.range = wordRange;
  }
  return item;
}

function scheduleSpeculativePrefetch(document, caretOffset, insertedText) {
  try {
    if (!document || !isEditableCodeDocument(document)) return;
    if (typeof document.getText !== "function" || typeof document.offsetAt !== "function") return;
    const cfg = config();
    if (!cfg || cfg.get("enabled") === false) return;
    const apiKey = String(getApiKey() || "").trim();
    if (!apiKey) return;

    const docUri = document.uri.toString();
    if (state.activeTransformEditors && state.activeTransformEditors.has(docUri)) return;
    const disabled = cfg.get("disabledLanguages") || [];
    if (disabled.includes(document.languageId) || !isLanguageAllowedByDynamicSetting(document.languageId)) {
      return;
    }

    const activeEd = vscode.window && vscode.window.activeTextEditor;
    if (activeEd && activeEd.document && activeEd.document.uri &&
        activeEd.document.uri.toString() === docUri) {
      if (isEditorReadonly(activeEd)) return;
      if (activeEd.selection && !activeEd.selection.isEmpty) return;
    }

    const now = Date.now();
    if (state.lastSpeculativeAt && now - state.lastSpeculativeAt < SPECULATIVE_COOLDOWN_MS) return;

    const edOpts = activeEd && activeEd.options ? activeEd.options : null;
    const indentSize = edOpts && typeof edOpts.tabSize === "number" ? edOpts.tabSize : 4;
    const useTabs = edOpts ? edOpts.insertSpaces === false : false;
    const docText = document.getText();
    const plan = planSpeculativePrefetch(
      docText,
      caretOffset,
      insertedText,
      document.languageId,
      indentSize,
      useTabs
    );
    if (!plan) return;

    const model = cfg.get("model");
    const apiBase = String(cfg.get("apiBase") || "");
    const { multiLine: effMultiLine, multiLineMode } = resolveEffectiveMultiLine(cfg);
    const multiLineTag = effMultiLine ? multiLineMode : "never";
    const coalesceModel = `${model}|${apiBase}|${multiLineTag}`;

    if (
      hasCompatibleFastPartition(model, docUri, plan.line, plan.linePrefix, plan.suffixHead, multiLineTag, apiBase) &&
      cacheGetFastHit(model, docUri, plan.line, plan.linePrefix, plan.suffixHead)
    ) {
      return;
    }
    if (InFlightCompletionCoalescer.hasCompatibleInFlight(coalesceModel, docUri, plan.line, plan.linePrefix, plan.suffixHead)) {
      return;
    }

    state.lastSpeculativeAt = now;
    if (state.speculativePrefetchTimer) {
      clearTimeout(state.speculativePrefetchTimer);
      state.speculativePrefetchTimer = null;
    }

    const timer = setTimeout(async () => {
      state.speculativePrefetchTimer = null;
      let slot = null;
      try {
        const liveCfg = config();
        if (!liveCfg || liveCfg.get("enabled") === false) return;
        if (!String(getApiKey() || "").trim()) return;
        if (state.activeTransformEditors && state.activeTransformEditors.has(docUri)) return;

        const virtualDoc = createVirtualDocument(document, plan.virtualDocumentText);
        const virtualPos = virtualDoc.positionAt(plan.virtualCaretOffset);
        if (shouldSkip(virtualDoc, virtualPos) || isCommentBlock(virtualDoc, virtualPos)) return;

        const braceCtx = analyzeCursorBraceContext(virtualDoc, virtualPos);
        const scopePlan = planCompletionScope({
          document: virtualDoc,
          position: virtualPos,
          braceCtx,
          isComment: false,
          mode: multiLineMode,
          multiLine: effMultiLine,
          userMaxTokens: liveCfg.get("maxTokens"),
        });
        const { prompt, suffix } = buildFIM(virtualDoc, virtualPos);
        const cKey = cacheKey(prompt, suffix, model, multiLineTag, apiBase);
        if (cacheGet(cKey)) return;
        if (InFlightCompletionCoalescer.hasCompatibleInFlight(coalesceModel, docUri, plan.line, plan.linePrefix, plan.suffixHead)) {
          return;
        }

        const slotToken = createInternalCancelToken();
        slot = InFlightCompletionCoalescer.register(
          coalesceModel,
          docUri,
          plan.line,
          plan.linePrefix,
          plan.suffixHead,
          () => slotToken.cancel()
        );
        const result = await evaluateFIM(prompt, suffix, slotToken, document.languageId, braceCtx, {
          supersedePrevious: false,
          scopePlan,
        });
        const finalSpec =
          result && !slotToken.isCancellationRequested
            ? formatCompletionText(
                result,
                virtualDoc,
                virtualPos,
                braceCtx,
                scopePlan,
                effMultiLine,
                multiLineMode
              )
            : "";
        if (finalSpec && !slotToken.isCancellationRequested) {
          cacheSet(cKey, finalSpec, {
            uri: docUri,
            line: plan.line,
            linePrefix: plan.linePrefix,
            suffixHead: plan.suffixHead,
            model,
            multiLineTag,
            apiBase,
          });
          statBump("tokensUsed", Math.ceil(finalSpec.length / 4));
          slot.complete(finalSpec);
        } else {
          slot.complete(null);
        }
      } catch {
        if (slot) slot.complete(null);
      }
    }, 0);
    if (timer && typeof timer.unref === "function") timer.unref();
    state.speculativePrefetchTimer = timer;
  } catch {}
}

/** Re-indents comment-to-code output on a blank line when cursor sits left of preceding comment indent. */
function alignCommentBlockToPrecedingIndent(final, document, position, curLineText, beforeOnLine) {
  if (beforeOnLine.trim().length !== 0 || curLineText.trim() !== "") return final;
  const commentIndent = getPrecedingCommentIndent(document, position);
  if (!commentIndent || position.character >= commentIndent.length) return final;

  const stripped = final.replace(/^\n+/, "");
  let fLines = stripped.split("\n");
  const firstNonEmpty = fLines.findIndex((l) => l.trim().length > 0);
  if (firstNonEmpty < 0) return final;
  if (firstNonEmpty > 0) fLines = fLines.slice(firstNonEmpty);

  const { indentUnit, unitCols } = detectIndentUnit(document, commentIndent, fLines);
  const indentOf = (l) => l.match(/^[ \t]*/)[0];
  const commentCols = indentWidth(commentIndent, unitCols);
  const beforeCols = indentWidth(beforeOnLine, unitCols);
  const modelFirstCols = indentWidth(indentOf(fLines[0]), unitCols);
  const effFirstCols = beforeCols + modelFirstCols;

  if (effFirstCols < commentCols) {
    const line0Prefix = commentIndent.startsWith(beforeOnLine)
      ? commentIndent.slice(beforeOnLine.length)
      : commentIndent;
    const laterCols = fLines
      .slice(1)
      .filter((l) => l.trim().length > 0)
      .map((l) => indentWidth(indentOf(l), unitCols));
    const shiftAll =
      laterCols.length > 0 &&
      (Math.min(...laterCols) < commentCols || Math.max(...laterCols) < commentCols + unitCols);

    fLines[0] = line0Prefix + fLines[0].trimStart();
    if (shiftAll) {
      for (let i = 1; i < fLines.length; i++) {
        if (fLines[i].trim().length === 0) continue;
        const relCols = indentWidth(indentOf(fLines[i]), unitCols) - modelFirstCols;
        const extraUnits = Math.max(0, Math.round(relCols / unitCols));
        fLines[i] = commentIndent + indentUnit.repeat(extraUnits) + fLines[i].trimStart();
      }
    }
  }

  return fLines.join("\n");
}

function setGhostAnchor(document, text, startPosition) {
  if (!text) { state.ghostAnchor = null; return; }
  const lines = text.split("\n");
  state.ghostAnchor = {
    uri: document.uri.toString(),
    text,
    startLine: startPosition.line,
    startCharacter: startPosition.character,
    endLine: startPosition.line + lines.length - 1,
    endCharacter: lines.length === 1
      ? startPosition.character + text.length
      : lines[lines.length - 1].length,
  };
}

function checkGhostAccepted(document, newPosition) {
  if (!state.ghostAnchor) return false;
  if (state.ghostAnchor.uri !== document.uri.toString()) return false;
  if (newPosition.line !== state.ghostAnchor.endLine ||
      newPosition.character !== state.ghostAnchor.endCharacter) return false;
  try {
    const range = new vscode.Range(
      new vscode.Position(state.ghostAnchor.startLine, state.ghostAnchor.startCharacter),
      new vscode.Position(state.ghostAnchor.endLine, state.ghostAnchor.endCharacter)
    );
    if (document.getText(range).replace(/\r\n/g, "\n") === state.ghostAnchor.text.replace(/\r\n/g, "\n")) {
      state.ghostAnchor = null;
      return true;
    }
  } catch {}
  return false;
}

function watchAcceptance(context) {
  // P3: 编辑追踪独立注册——即使 watchAcceptance 提前 return 也不漏记
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((e) => {
      try {
        if (!e || !e.document || !e.contentChanges || e.contentChanges.length === 0) return;
        if (!isEditableCodeDocument(e.document)) return;
        const uri = e.document.uri.toString();
        if (!state.activeTransformEditors || !state.activeTransformEditors.has(uri)) {
          state.lastDocChange = { uri, ts: Date.now() };
        }
        trackEdit(e.document, e.contentChanges);
      } catch {}
    })
  );
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((e) => {
      // 部分接受的 edit 由我们自己发起, 不是用户打字——放行, 不做分歧判断
      if (state.partialAcceptInFlight) return;
      if (!e || !e.document || !e.contentChanges || e.contentChanges.length === 0) return;
      if (!isEditableCodeDocument(e.document)) return;
      const cur = state.lastSuggestion
        ? `${state.lastSuggestion.text.length}c@${state.lastSuggestion.line}:${state.lastSuggestion.character}`
        : "null";
      const chg = e.contentChanges.length ? e.contentChanges.map((c) => c.text.length + "c").join(",") : "zero";
      dbg(`watchAcceptance ENTRY state=${cur} changes=[${chg}]`);
      if (!state.lastSuggestion) return;
      if (e.document.uri.toString() !== state.lastSuggestion.uri) {
        dbg("state CLEAR ≡ uri-mismatch (watchAcceptance)");
        state.lastSuggestion = null;
        return;
      }
      for (const change of e.contentChanges) {
        if (!change.text || !state.lastSuggestion) continue;
        // Tab 全接受: VSCode 把幽灵文全部插入
        if (change.text.replace(/\r\n/g, "\n") === state.lastSuggestion.text.replace(/\r\n/g, "\n")) {
          endRequest("accepted");
          dbg("state CLEAR ≡ Tab full-accept (watchAcceptance)");
          state.lastSuggestion = null;
          if (change.range && change.range.start && typeof e.document.offsetAt === "function" && typeof e.document.getText === "function") {
            try {
              const startOff = e.document.offsetAt(change.range.start);
              const caretAfter = Math.min(e.document.getText().length, startOff + change.text.length);
              scheduleSpeculativePrefetch(e.document, caretAfter, change.text);
            } catch {}
          }
          return;
        }
      }
    })
  );
}

/**
 * Computes syntax-aware adaptive debounce latency. Preserves sub-150ms values
 * verbatim so existing fast unit tests keep exact timing.
 */
function computeAdaptiveDebounce(document, position, cfg = config()) {
  const rawBase = cfg && typeof cfg.get === "function" ? cfg.get("debounceMs") : 200;
  const base = typeof rawBase === "number" && Number.isFinite(rawBase) && rawBase >= 0 ? rawBase : 200;
  const now = Date.now();
  const gap = state.lastKeystrokeAt ? now - state.lastKeystrokeAt : 9999;
  state.lastKeystrokeAt = now;

  if (base < 150) return base;
  if (gap >= 0 && gap < 55) return Math.min(base + 70, 300);

  const beforeOnLine = safeLineAt(document, position.line).text.slice(0, position.character);
  if (/^.*[{(:;.,>=]\s*$/.test(beforeOnLine)) {
    return Math.max(70, Math.round(base * 0.45));
  }
  if (beforeOnLine.trim() === "" && position.line > 0) {
    for (let line = position.line - 1; line >= 0; line--) {
      const prevTrim = safeLineAt(document, line).text.trim();
      if (!prevTrim) continue;
      if (prevTrim.endsWith("{") || prevTrim.endsWith(":") || prevTrim.endsWith("->")) {
        return Math.max(70, Math.round(base * 0.45));
      }
      break;
    }
  }
  return base;
}

class DeepSeekCompletionProvider {
  constructor() {
    this._debounceTimer = null;
    this._pendingResolve = null;
  }

  async provideInlineCompletionItems(document, position, context, token) {
    const cfg = config();
    if (cfg.get("enabled") === false) {
      return [];
    }
    if (!isEditableCodeDocument(document)) {
      return [];
    }
    const docUri = document.uri && typeof document.uri.toString === "function" ? document.uri.toString() : "";
    if (docUri && state.activeTransformEditors && state.activeTransformEditors.has(docUri)) {
      return [];
    }

    const editor = vscode.window.activeTextEditor;
    if (editor && editor.selection && !editor.selection.isEmpty &&
        editor.document && editor.document.uri &&
        editor.document.uri.toString() === document.uri.toString()) {
      return [];
    }

    const disabled = cfg.get("disabledLanguages") || [];
    if (disabled.includes(document.languageId) || !isLanguageAllowedByDynamicSetting(document.languageId)) {
      return [];
    }

    const kind = context.triggerKind === vscode.InlineCompletionTriggerKind.Explicit ? "Explicit" : "Auto";
    dbg(`call ${kind} @${position.line}:${position.character} lastSug=${state.lastSuggestion ? state.lastSuggestion.text.length + "c" : "null"}`);

    // 全局编辑预测的预计算结果: 最高优先级直接吐出
    if (state.pendingNextEdit) {
      const ne = state.pendingNextEdit;
      const versionOk = ne.version === undefined || ne.version === null || document.version === ne.version;
      let textOk = true;
      if (ne.oldText !== undefined) {
        try { textOk = document.getText(ne.range) === ne.oldText; } catch { textOk = false; }
      }
      if (!versionOk || !textOk ||
          ne.uri !== document.uri.toString() ||
          position.line !== ne.range.end.line ||
          position.character !== ne.range.end.character) {
        state.pendingNextEdit = null;
      } else {
        dbg(`nextEdit serve range=${ne.range.start.line}-${ne.range.end.line}`);
        outputChannel().appendLine(`[nextEdit] 已供给幽灵文 @line${ne.range.start.line + 1}: ${ne.insertText.slice(0, 40).replace(/\n/g, "⏎")}`);
        startRequest(ne.insertText, document, ne.range.end);
        setGhostAnchor(document, ne.insertText, ne.range.start);
        return [makeCompletionItem(ne.insertText, ne.range)];
      }
    }

    if (context.triggerKind === vscode.InlineCompletionTriggerKind.Explicit && !cfg.get("triggerOnExplicit")) {
      return [];
    }

    // Pending remainder from partial accept — serve immediately
    if (state.pendingRemainder && state.pendingRemainder.uri === document.uri.toString()) {
      const rem = state.pendingRemainder;
      state.pendingRemainder = null;
      if (rem.text) {
        if (rem.fromPartialAccept) {
          if (state.currentRequest) {
            state.currentRequest.text = rem.text;
            state.currentRequest.line = position.line;
            state.currentRequest.character = position.character;
          } else {
            state.currentRequest = {
              id: state.requestUuid,
              text: rem.text,
              uri: document.uri.toString(),
              line: position.line,
              character: position.character,
              shownAt: Date.now(),
              status: "shown",
            };
          }
        } else {
          startRequest(rem.text, document, position);
        }
        setGhostAnchor(document, rem.text, position);
        return [makeCompletionItem(rem.text)];
      }
      return [];
    }

    // VSCode-native ghost-text tracking (Continue's approach)
    if (context.selectedCompletionInfo) {
      const { text, range } = context.selectedCompletionInfo;
      const typed = document.getText(range);
      if (text.startsWith(typed)) {
        const remainder = text.slice(typed.length);
        if (remainder) {
          dbg(`instant-remainder(vscode) typed=${JSON.stringify(typed)} → return null (VSCode shrinks)`);
          return null;
        }
        endRequest("accepted");
        dbg("instant-remainder(vscode) fully consumed");
        return [];
      }
      dbg("instant-remainder(vscode) mismatch, falling through");
    }

    // Instant remainder: user is typing along with the current suggestion
    if (state.lastSuggestion && state.lastSuggestion.uri === document.uri.toString()) {
      const anchorOff = document.offsetAt(
        new vscode.Position(state.lastSuggestion.line, state.lastSuggestion.character)
      );
      const cursorOff = document.offsetAt(position);
      const typedLen = cursorOff - anchorOff;
      if (typedLen >= 0 && typedLen <= state.lastSuggestion.text.length) {
        const typed = document.getText(
          new vscode.Range(document.positionAt(anchorOff), position)
        );
        if (state.lastSuggestion.text.startsWith(typed)) {
          const remainder = state.lastSuggestion.text.slice(typed.length);
          if (remainder) {
            dbg(`instant-remainder typed=${JSON.stringify(typed)} rem=${remainder.length}c`);
            state.lastSuggestion.text = remainder;
            state.lastSuggestion.line = position.line;
            state.lastSuggestion.character = position.character;
            rememberSuggestion(state.lastSuggestion);
            const itext = remainder.length > 30 ? remainder.slice(0, 30) + "…" : remainder;
            dbg(`instant-remainder SHRANK state→${remainder.length}c @${position.line}:${position.character} [${itext}]`);
            if (this._debounceTimer) clearTimeout(this._debounceTimer);
            if (this._pendingResolve) {
              this._pendingResolve([]);
              this._pendingResolve = null;
            }
            startRequest(remainder, document, position);
            setGhostAnchor(document, remainder, position);
            return [makeCompletionItem(remainder)];
          }
          endRequest("accepted");
          dbg("state CLEAR ≡ perfect-match (whole suggestion consumed)");
          state.lastSuggestion = null;
          return [];
        }
      }
      dbg(`state CLEAR ≡ stale typedLen=${typedLen}`);
      state.lastSuggestion = null;
    }

    // Recovery from suggestion history
    if (!state.lastSuggestion) {
      const rec = recoverSuggestion(document.uri.toString(), position);
      if (rec) {
        const recAnchorOff = document.offsetAt(new vscode.Position(rec.line, rec.character));
        const recCursorOff = document.offsetAt(position);
        const recLen = recCursorOff - recAnchorOff;
        if (recLen >= 0 && recLen <= rec.text.length) {
          const recTyped = document.getText(new vscode.Range(document.positionAt(recAnchorOff), position));
          if (rec.text.startsWith(recTyped)) {
            const recRem = rec.text.slice(recTyped.length);
            if (recRem) {
              dbg(`history RECOVER typed=${JSON.stringify(recTyped)} rem=${recRem.length}c`);
              state.lastSuggestion = {
                text: recRem,
                uri: rec.uri,
                line: position.line,
                character: position.character,
              };
              rememberSuggestion(state.lastSuggestion);
              startRequest(recRem, document, position);
              setGhostAnchor(document, recRem, position);
              return [makeCompletionItem(recRem)];
            }
          }
        }
      }
    }

    if (shouldSkip(document, position)) {
      dbg("shouldSkip → []");
      recordDiagnosticEvent({
        outcome: "skipped",
        reason: "should_skip",
        fileName: getDiagFileName(document),
        line: position.line,
      });
      return [];
    }

    const isAutoTrigger = context.triggerKind !== vscode.InlineCompletionTriggerKind.Explicit;
    const negCacheEnabled = cfg.get("negativeCacheEnabled") !== false;
    const diagFile = getDiagFileName(document);

    const model = cfg.get("model");
    const apiBase = String(cfg.get("apiBase") || "");
    const { multiLine: effMultiLine, multiLineMode } = resolveEffectiveMultiLine(cfg);
    const multiLineTag = effMultiLine ? multiLineMode : "never";
    const coalesceModel = `${model}|${apiBase}|${multiLineTag}`;
    const curLinePre = safeLineAt(document, position.line).text;
    const linePrefixPre = curLinePre.slice(0, position.character);
    const curOffsetPre = document.offsetAt(position);
    const maxSufCfg = cfg.get("maxSuffixChars");
    const sufSliceLen =
      typeof maxSufCfg === "number" && Number.isFinite(maxSufCfg) && maxSufCfg >= 0
        ? Math.min(200, maxSufCfg)
        : 200;
    const suffixHeadPre = document.getText().slice(curOffsetPre, curOffsetPre + sufSliceLen);
    const isCommentPre = isCommentBlock(document, position);
    const braceCtxPre = analyzeCursorBraceContext(document, position);
    const scopePlanPre = planCompletionScope({
      document,
      position,
      braceCtx: braceCtxPre,
      isComment: isCommentPre,
      mode: multiLineMode,
      multiLine: effMultiLine,
      userMaxTokens: cfg.get("maxTokens"),
    });
    const effectiveMultiLine = scopePlanPre ? Boolean(scopePlanPre.multiLine) : effMultiLine;

    // Fast-cache hit BEFORE debounce / coalescer / HTTP
    if (
      !isCommentPre &&
      hasCompatibleFastPartition(model, docUri, position.line, linePrefixPre, suffixHeadPre, multiLineTag, apiBase)
    ) {
      const fastHit = cacheGetFastHit(model, docUri, position.line, linePrefixPre, suffixHeadPre);
      if (fastHit && fastHit.text) {
        const finalFast = formatCompletionText(
          fastHit.text,
          document,
          position,
          braceCtxPre,
          scopePlanPre,
          effectiveMultiLine,
          multiLineMode
        );
        if (finalFast) {
          if (this._debounceTimer) { clearTimeout(this._debounceTimer); this._debounceTimer = null; }
          if (this._pendingResolve) { endRequest("ignored"); this._pendingResolve([]); this._pendingResolve = null; }
          recordDiagnosticEvent({
            outcome: "shown",
            reason: fastHit.isExactLine ? "fast_cache" : "sliding_cache",
            fileName: diagFile,
            line: position.line,
          });
          return [buildAndRecordItem(finalFast, document, position, cfg, "fastCache")];
        }
      }
    }

    // Coalesce compatible rapid typing onto an active in-flight stream before debounce
    if (
      !isCommentPre &&
      InFlightCompletionCoalescer.hasCompatibleInFlight(
        coalesceModel,
        docUri,
        position.line,
        linePrefixPre,
        suffixHeadPre
      )
    ) {
      if (this._debounceTimer) { clearTimeout(this._debounceTimer); this._debounceTimer = null; }
      if (this._pendingResolve) { endRequest("ignored"); this._pendingResolve([]); this._pendingResolve = null; }
      const adoptedPre = InFlightCompletionCoalescer.tryAdopt(
        coalesceModel,
        docUri,
        position.line,
        linePrefixPre,
        suffixHeadPre
      );
      if (adoptedPre) {
        const adoptedRaw = await this._awaitAdoptedSlot(adoptedPre, token);
        if (token.isCancellationRequested) return [];
        if (typeof adoptedRaw === "string" && adoptedRaw.startsWith(adoptedPre.extraTyped)) {
          const rem = adoptedRaw.slice(adoptedPre.extraTyped.length);
          if (rem.trim()) {
            const finalAd = formatCompletionText(
              rem,
              document,
              position,
              braceCtxPre,
              scopePlanPre,
              effectiveMultiLine,
              multiLineMode
            );
            if (finalAd) {
              statBump("coalesceHits");
              recordDiagnosticEvent({
                outcome: "shown",
                reason: "coalesce",
                fileName: diagFile,
                line: position.line,
              });
              return [buildAndRecordItem(finalAd, document, position, cfg, "coalesce")];
            }
          }
          return [];
        }
        if (adoptedRaw === null) return [];
      }
    }

    if (isAutoTrigger && !isCommentPre && negCacheEnabled) {
      const negReason = negativeCacheGet({
        model,
        uri: docUri,
        line: position.line,
        linePrefix: linePrefixPre,
        suffixHead: suffixHeadPre,
      });
      if (negReason) {
        dbg(`negativeCache hit (${negReason}) → []`);
        recordDiagnosticEvent({
          outcome: "skipped",
          reason: "negative_cache",
          detail: negReason,
          fileName: diagFile,
          line: position.line,
        });
        return [];
      }
    }

    if (this._debounceTimer) clearTimeout(this._debounceTimer);
    if (this._pendingResolve) {
      endRequest("ignored");
      dbg("debounce supersede → prev resolved []");
      this._pendingResolve([]);
      this._pendingResolve = null;
    }

    return new Promise((resolve) => {
      let settled = false;
      const safeResolve = (items) => {
        if (settled) return;
        settled = true;
        resolve(items);
      };
      this._pendingResolve = safeResolve;
      token.onCancellationRequested(() => {
        if (this._pendingResolve === safeResolve) {
          clearTimeout(this._debounceTimer);
          this._debounceTimer = null;
          this._pendingResolve = null;
          safeResolve([]);
        }
      });
      const debounceDelay = computeAdaptiveDebounce(document, position, cfg);
      this._debounceTimer = setTimeout(async () => {
        this._debounceTimer = null;
        this._pendingResolve = null;
        if (token.isCancellationRequested) {
          safeResolve([]);
          return;
        }

        const braceCtx = braceCtxPre;
        const scopePlan = scopePlanPre;

        // Comment-to-code mode: cursor follows a comment → use chat API
        if (isCommentPre) {
          dbg("comment-to-code mode → using chat API");
          InFlightCompletionCoalescer.clear();
          const stopCommentLoad = startDelayedLoadingStatus(STATUS_LOADING_DELAY_MS);
          try {
            const result = await requestCommentToCode(document, position, token, braceCtx);
            if (token.isCancellationRequested || !result) {
              stopCommentLoad();
              safeResolve([]);
              return;
            }
            stopCommentLoad({ refreshTooltip: true });
            const cleaned = cleanCompletion(result, true);
            let final = postProcessCompletion(cleaned, document, position, braceCtx, { scopePlan });
            if (!final) { safeResolve([]); return; }
            const curLineText = safeLineAt(document, position.line).text;
            const beforeOnLine = curLineText.slice(0, position.character);
            if (beforeOnLine.trim().length > 0 && !final.startsWith("\n")) {
              const curIndent = curLineText.match(/^[ \t]*/)[0];
              const fLines = final.split("\n");
              const hasLaterIndent = fLines.slice(1).some((l) => /^[ \t]+\S/.test(l));
              if (/^[ \t]/.test(fLines[0])) {
                final = "\n" + final;
              } else if (hasLaterIndent || fLines.length === 1) {
                final = "\n" + curIndent + final;
              } else {
                final = "\n" + fLines.map((l) => (l.trim().length > 0 ? curIndent + l : l)).join("\n");
              }
            } else {
              final = alignCommentBlockToPrecedingIndent(final, document, position, curLineText, beforeOnLine);
            }
            startRequest(final, document, position);
            dbg(`state SET (chat) → ${final.length}c`);
            state.lastSuggestion = {
              text: final,
              uri: document.uri.toString(),
              line: position.line,
              character: position.character,
            };
            rememberSuggestion(state.lastSuggestion);
            setGhostAnchor(document, final, position);

            const item = makeCorrectionAwareItem(final, document, position);
            safeResolve([item]);
            return;
          } catch (err) {
            stopCommentLoad();
            if (token && token.isCancellationRequested) { safeResolve([]); return; }
            dbg(`comment-to-code failed: ${err.message}, falling back to FIM`);
          }
        }
        if (token && token.isCancellationRequested) { safeResolve([]); return; }

        const { prompt, suffix } = buildFIM(document, position);
        const docTextPre = document.getText();
        const cKey = cacheKey(prompt, suffix, model, multiLineTag, apiBase);
        const curLine = safeLineAt(document, position.line).text;
        const linePrefix = curLine.slice(0, position.character);
        const suffixHead = suffix.slice(0, 200);

        // Cache hit (fast, exact, or prefix-sliding) → instant
        const fastAfterDeb =
          hasCompatibleFastPartition(model, docUri, position.line, linePrefix, suffixHead, multiLineTag, apiBase)
            ? cacheGetFastHit(model, docUri, position.line, linePrefix, suffixHead)
            : null;
        const cached =
          (fastAfterDeb && fastAfterDeb.text) ||
          cacheGet(cKey) ||
          cacheGetSliding({
            model,
            uri: docUri,
            line: position.line,
            linePrefix,
            suffixHead,
            multiLineTag,
            apiBase,
          });
        if (cached) {
          const final = formatCompletionText(
            cached,
            document,
            position,
            braceCtx,
            scopePlan,
            effectiveMultiLine,
            multiLineMode
          );
          if (final) {
            recordDiagnosticEvent({
              outcome: "shown",
              reason: "cache",
              fileName: diagFile,
              line: position.line,
            });
            safeResolve([buildAndRecordItem(final, document, position, cfg, "cache")]);
            return;
          }
        }

        // Check coalescer again in case a compatible request started during debounce
        const adoptedPost = InFlightCompletionCoalescer.tryAdopt(
          coalesceModel,
          docUri,
          position.line,
          linePrefix,
          suffixHead
        );
        if (adoptedPost) {
          const adoptedRaw = await this._awaitAdoptedSlot(adoptedPost, token);
          if (token.isCancellationRequested) { safeResolve([]); return; }
          if (typeof adoptedRaw === "string" && adoptedRaw.startsWith(adoptedPost.extraTyped)) {
            const rem = adoptedRaw.slice(adoptedPost.extraTyped.length);
            if (rem.trim()) {
              const finalAd = formatCompletionText(
                rem,
                document,
                position,
                braceCtx,
                scopePlan,
                effectiveMultiLine,
                multiLineMode
              );
              if (finalAd) {
                statBump("coalesceHits");
                recordDiagnosticEvent({
                  outcome: "shown",
                  reason: "coalesce",
                  fileName: diagFile,
                  line: position.line,
                });
                safeResolve([buildAndRecordItem(finalAd, document, position, cfg, "coalesce")]);
                return;
              }
            }
            safeResolve([]);
            return;
          }
          if (adoptedRaw === null) { safeResolve([]); return; }
        }

        const slotToken = createInternalCancelToken();
        const slot = InFlightCompletionCoalescer.register(
          coalesceModel,
          docUri,
          position.line,
          linePrefix,
          suffixHead,
          () => slotToken.cancel()
        );
        const stopLoading = startDelayedLoadingStatus(STATUS_LOADING_DELAY_MS);
        let callerCancelled = false;
        const onCancel = () => {
          if (callerCancelled) return;
          callerCancelled = true;
          stopLoading();
          const recentEdit =
            state.lastDocChange &&
            state.lastDocChange.uri === docUri &&
            Date.now() - state.lastDocChange.ts <= 500;
          InFlightCompletionCoalescer.detachWithGrace(slot, recentEdit ? 350 : 0);
          safeResolve([]);
        };
        if (token.isCancellationRequested) {
          onCancel();
          return;
        }
        token.onCancellationRequested(onCancel);

        try {
          const result = await evaluateFIM(prompt, suffix, slotToken, document.languageId, braceCtx, {
            supersedePrevious: false,
            scopePlan,
          });
          const docUnchanged = document.getText() === docTextPre;
          const postDoc = docUnchanged ? document : createVirtualDocument(document, docTextPre);
          const finalPre =
            result && !slotToken.isCancellationRequested
              ? formatCompletionText(
                  result,
                  postDoc,
                  position,
                  braceCtx,
                  scopePlan,
                  effectiveMultiLine,
                  multiLineMode
                )
              : "";
          if (finalPre && !slotToken.isCancellationRequested) {
            cacheSet(cKey, finalPre, {
              uri: docUri,
              line: position.line,
              linePrefix,
              suffixHead,
              model,
              multiLineTag,
              apiBase,
            });
            statBump("tokensUsed", Math.ceil(finalPre.length / 4));
            slot.complete(finalPre);
          } else {
            slot.complete(null);
          }

          if (callerCancelled || token.isCancellationRequested || slotToken.isCancellationRequested) {
            stopLoading({ refreshTooltip: false });
            safeResolve([]);
            return;
          }

          if (!finalPre) {
            const emptyApiResult = typeof result === "string" && !result.trim();
            const postFiltered = typeof result === "string" && result.trim().length > 0;
            if (emptyApiResult) {
              if (isAutoTrigger && negCacheEnabled) {
                negativeCacheSet({ model, uri: docUri, line: position.line, linePrefix, suffixHead }, "empty");
              }
              recordDiagnosticEvent({
                outcome: "skipped",
                reason: "empty_response",
                fileName: diagFile,
                line: position.line,
              });
            } else if (postFiltered) {
              if (isAutoTrigger && negCacheEnabled) {
                negativeCacheSet({ model, uri: docUri, line: position.line, linePrefix, suffixHead }, "postprocess_drop");
              }
              recordDiagnosticEvent({
                outcome: "skipped",
                reason: "postprocess_filtered",
                detail: `raw=${result.length}c`,
                fileName: diagFile,
                line: position.line,
              });
            } else if (result === null && !isCircuitOpen(apiBase)) {
              recordDiagnosticEvent({
                outcome: "skipped",
                reason: "empty_response",
                fileName: diagFile,
                line: position.line,
              });
            }
            stopLoading({ refreshTooltip: false });
            safeResolve([]);
            return;
          }

          recordDiagnosticEvent({
            outcome: "shown",
            reason: "api",
            ttftMs: state.stats.lastTtftMs || null,
            latencyMs: state.stats.lastLatencyMs || null,
            fileName: diagFile,
            line: position.line,
          });
          stopLoading({ refreshTooltip: true });
          safeResolve([buildAndRecordItem(finalPre, document, position, cfg, "API")]);
        } catch (err) {
          slot.complete(null);
          if (callerCancelled || token.isCancellationRequested || slotToken.isCancellationRequested) {
            stopLoading();
            safeResolve([]);
            return;
          }
          stopLoading({ refreshTooltip: false });
          recordDiagnosticEvent({
            outcome: "skipped",
            reason: "error",
            detail: err && err.message ? err.message : "unknown error",
            fileName: diagFile,
            line: position.line,
          });
          if (err.message !== "canceled") {
            console.error("[DS Autocomplete]", err.message, err.stack?.slice(0, 300));
            flashError(`DS: ${String(err.message).slice(0, 40)}`);
          } else {
            updateStatusBarModel();
          }
          safeResolve([]);
        }
      }, debounceDelay);
    });
  }

  _awaitAdoptedSlot(adopted, token) {
    if (!adopted) return Promise.resolve(null);
    if (token && token.isCancellationRequested) {
      adopted.cancelAdopt();
      return Promise.resolve(null);
    }
    const stopLoading = startDelayedLoadingStatus(STATUS_LOADING_DELAY_MS);
    return new Promise((resolve) => {
      let done = false;
      const finish = (val, refreshTooltip) => {
        if (done) return;
        done = true;
        adopted.cancelAdopt();
        stopLoading({ refreshTooltip });
        resolve(val);
      };
      if (token && typeof token.onCancellationRequested === "function") {
        token.onCancellationRequested(() => finish(null, false));
      }
      Promise.resolve(adopted.promise).then(
        (res) => finish(res, Boolean(res)),
        () => finish(null, false)
      );
    });
  }
}

async function applyPartialAccept(splitFn) {
  const editor = vscode.window.activeTextEditor;
  if (!editor || !state.lastSuggestion) {
    await vscode.commands.executeCommand("editor.action.inlineSuggest.commit");
    return;
  }

  // 快照共享状态到局部变量 (edit() 期间 VSCode 会同步派发事件)
  const full = state.lastSuggestion.text;
  const uri = state.lastSuggestion.uri;
  const editorUri =
    editor.document && editor.document.uri && typeof editor.document.uri.toString === "function"
      ? editor.document.uri.toString()
      : "";
  if (editorUri && editorUri !== uri) {
    await vscode.commands.executeCommand("editor.action.inlineSuggest.commit");
    return;
  }
  const { unit, remainder } = splitFn(full);

  state.partialAcceptInFlight = true;
  let applied = false;
  try {
    applied = await editor.edit((eb) => eb.insert(editor.selection.active, unit));
  } finally {
    state.partialAcceptInFlight = false;
  }
  if (!applied) return;

  if (remainder) {
    state.lastSuggestion = {
      text: remainder,
      uri,
      line: editor.selection.active.line,
      character: editor.selection.active.character,
    };
    state.pendingRemainder = { text: remainder, uri, fromPartialAccept: true };
    if (state.currentRequest) {
      state.currentRequest.text = remainder;
      state.currentRequest.line = editor.selection.active.line;
      state.currentRequest.character = editor.selection.active.character;
    }
  } else {
    endRequest("accepted");
    dbg("state CLEAR ≡ partial-accept consumed all");
    state.lastSuggestion = null;
    state.ghostAnchor = null;
    state.pendingRemainder = null;
  }
}

function registerCompletionFeature(context, selectors) {
  state.lastDocChange = null;
  const provider = new DeepSeekCompletionProvider();
  let providerDisposables = [];
  const registerProviders = (sels) => {
    for (const d of providerDisposables) {
      try { if (d && typeof d.dispose === "function") d.dispose(); } catch {}
    }
    providerDisposables = [];
    for (const sel of sels) {
      const d = vscode.languages.registerInlineCompletionItemProvider(sel, provider);
      if (d) providerDisposables.push(d);
    }
  };
  registerProviders(Array.isArray(selectors) && selectors.length > 0 ? selectors : getLanguageSelectors());
  context.subscriptions.push({
    dispose() {
      for (const d of providerDisposables) {
        try { if (d && typeof d.dispose === "function") d.dispose(); } catch {}
      }
      providerDisposables = [];
    },
  });
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e && e.affectsConfiguration && e.affectsConfiguration("dsAutocomplete.enabledLanguages")) {
        const rawLangs = config().get("enabledLanguages");
        state.dynamicEnabledLangs = Array.isArray(rawLangs) ? [...new Set(rawLangs)] : ["*"];
        registerProviders(getLanguageSelectors());
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.onAccept", async () => {
      const acceptedSug = state.lastSuggestion;
      endRequest("accepted");
      state.lastSuggestion = null;
      state.ghostAnchor = null;
      state.pendingNextEdit = null;
      dbg("ghost accepted (Tab via command callback — Tabby pattern)");

      if (acceptedSug && acceptedSug.text) {
        const activeEd = vscode.window && vscode.window.activeTextEditor;
        if (
          activeEd &&
          activeEd.document &&
          activeEd.document.uri &&
          activeEd.document.uri.toString() === acceptedSug.uri &&
          activeEd.selection &&
          activeEd.selection.active &&
          typeof activeEd.document.offsetAt === "function"
        ) {
          try {
            const caretOff = activeEd.document.offsetAt(activeEd.selection.active);
            scheduleSpeculativePrefetch(activeEd.document, caretOff, acceptedSug.text);
          } catch {}
        }
      }

      if (config().get("chainedTab")) {
        if (state.chainedTabTimer) clearTimeout(state.chainedTabTimer);
        state.chainedTabTimer = setTimeout(() => {
          state.chainedTabTimer = null;
          if (state.partialAcceptInFlight) return;
          vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
        }, 50);
      }
    })
  );

  // Word-by-word accept (Ctrl/Cmd+Right)
  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.acceptWord", () =>
      applyPartialAccept((full) => {
        const m = full.match(RE_WHITESPACE_WORD);
        const word = m ? m[0] : full;
        const after = full.slice(word.length);
        const trailingSpace = after.startsWith(" ") ? " " : "";
        return { unit: word + trailingSpace, remainder: after.slice(trailingSpace.length) };
      })
    )
  );

  // Line-by-line accept (Cmd+Down)
  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.acceptLine", () =>
      applyPartialAccept((full) => {
        const nl = full.indexOf("\n");
        return {
          unit: nl === -1 ? full : full.slice(0, nl + 1),
          remainder: nl === -1 ? "" : full.slice(nl + 1),
        };
      })
    )
  );

  watchAcceptance(context);

  // Ghost acceptance detection & empty-paren auto-trigger
  context.subscriptions.push(
    vscode.window.onDidChangeTextEditorSelection((e) => {
      if (state.partialAcceptInFlight) return;
      const editor = e && e.textEditor;
      if (!editor || !editor.document || !editor.selection) return;
      const pos = editor.selection.active;
      if (!pos) return;
      if (checkGhostAccepted(editor.document, pos)) {
        endRequest("accepted");
        dbg("ghost accepted (cursor at ghost end + text match)");
        state.lastSuggestion = null;
        return;
      }
      // Cursor moved elsewhere while ghost was showing → rejection
      if (state.ghostAnchor && state.ghostAnchor.uri === editor.document.uri.toString()) {
        let typingAlong = false;
        try {
          const anchorStart = new vscode.Position(state.ghostAnchor.startLine, state.ghostAnchor.startCharacter);
          const doc0 = editor.document;
          if (doc0.offsetAt(pos) >= doc0.offsetAt(anchorStart)) {
            const typed = doc0.getText(new vscode.Range(anchorStart, pos)).replace(/\r\n/g, "\n");
            typingAlong = state.ghostAnchor.text.replace(/\r\n/g, "\n").startsWith(typed);
          }
        } catch {}
        if (!typingAlong) {
          const rejAnchor = state.ghostAnchor;
          endRequest("rejected");
          dbg("ghost rejected (cursor moved away from ghost end)");
          state.ghostAnchor = null;
          state.lastSuggestion = null;
          const liveCfg = config();
          if (rejAnchor && liveCfg.get("negativeCacheEnabled") !== false) {
            try {
              const doc0 = editor.document;
              const startLineText = safeLineAt(doc0, rejAnchor.startLine).text;
              const rejLinePrefix = startLineText.slice(0, rejAnchor.startCharacter);
              const anchorOff = doc0.offsetAt(new vscode.Position(rejAnchor.startLine, rejAnchor.startCharacter));
              const maxSuf = liveCfg.get("maxSuffixChars");
              const sufLen = typeof maxSuf === "number" && Number.isFinite(maxSuf) && maxSuf >= 0
                ? Math.min(200, maxSuf)
                : 200;
              const rejSuffixHead = doc0.getText().slice(anchorOff, anchorOff + sufLen);
              negativeCacheSet(
                {
                  model: liveCfg.get("model"),
                  uri: rejAnchor.uri,
                  line: rejAnchor.startLine,
                  linePrefix: rejLinePrefix,
                  suffixHead: rejSuffixHead,
                },
                "rejected"
              );
              recordDiagnosticEvent({
                outcome: "rejected",
                reason: "user_moved_cursor",
                fileName: getDiagFileName(doc0),
                line: rejAnchor.startLine,
              });
            } catch {}
          }
        }
      }

      // Empty-paren auto-trigger
      const cfg = config();
      if (cfg.get("enabled") === false) return;
      if (!cfg.get("triggerOnExplicit")) return;
      if (isEditorReadonly(editor)) return;
      const doc = editor.document;
      if (!isEditableCodeDocument(doc)) return;
      const disabled = cfg.get("disabledLanguages") || [];
      if (disabled.includes(doc.languageId) || !isLanguageAllowedByDynamicSetting(doc.languageId)) return;
      const line = safeLineAt(doc, pos.line).text;
      const before = line.slice(0, pos.character);
      const after = line.slice(pos.character);
      const openParen = before.lastIndexOf("(");
      if (openParen === -1) return;
      const closeParen = after.indexOf(")");
      if (closeParen === -1) return;
      const between = before.slice(openParen + 1) + after.slice(0, closeParen);
      if (between.trim().length === 0) {
        if (state.cursorTriggerTimer) {
          clearTimeout(state.cursorTriggerTimer);
          state.cursorTriggerTimer = null;
        }
        state.cursorTriggerTimer = setTimeout(() => {
          state.cursorTriggerTimer = null;
          if (!state.context) return;
          if (vscode.window.activeTextEditor && vscode.window.activeTextEditor !== editor) return;
          if (isEditorReadonly(editor)) return;
          const liveCfg = config();
          if (liveCfg.get("enabled") === false || !liveCfg.get("triggerOnExplicit")) return;
          vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
        }, 200);
      }
    })
  );
}

module.exports = {
  planSpeculativePrefetch,
  setGhostAnchor,
  checkGhostAccepted,
  watchAcceptance,
  computeAdaptiveDebounce,
  DeepSeekCompletionProvider,
  registerCompletionFeature,
};
