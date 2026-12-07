"use strict";

const vscode = require("vscode");
const {
  RE_WHITESPACE_WORD,
  RE_PY_BLOCK_LINE,
  RE_INCOMPLETE_TAIL,
  RECENT_EDITS_TTL_MS,
  normalizeLanguageId,
  isCommentLine,
  indentWidth,
  safeLineAt,
  isEditableCodeDocument,
  resolveEffectiveMultiLine,
  splitNextAcceptWord,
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
  isSnoozed,
  isSensitiveOrIgnoredDocument,
  isPeekViewEditor,
} = require("./config");
const {
  startRequest,
  endRequest,
  statBump,
  recordDiagnosticEvent,
  updateRequestInPlace,
  recordSilenceGateOutcome,
  recordAcceptedSuggestion,
  recordRejectionCooldown,
  handleUndoDocumentChange,
  isSuggestionBlacklisted,
  getSilenceGateDebounceMultiplier,
  shouldSuppressBySilenceGate,
} = require("./stats");
const {
  cacheKey,
  cacheGet,
  cacheGetFastHit,
  cacheGetSliding,
  cacheSet,
  invalidateCacheAtPosition,
  negativeCacheSet,
  negativeCacheGet,
  InFlightCompletionCoalescer,
  rememberSuggestion,
  recoverSuggestion,
} = require("./cache");
const { analyzeCursorBraceContext, scanCodeBrackets, stripTrailingLineComment } = require("./lexer");
const {
  shouldSkip,
  trackEdit,
  seedDocumentSnapshot,
  isCommentBlock,
  classifyCommentContext,
  getPrecedingCommentIndent,
  prefetchLspSemanticContext,
  recordViewportVisit,
  refreshClipboardSnapshotIfEnabled,
  refreshGitDiffIfEnabled,
  recordTerminalErrorOutput,
  buildFIM,
} = require("./contextEngine");
const { collectWorkspaceNeighbors } = require("./workspaceNeighbors");
const { planCompletionScope } = require("./scopePlanner");
const {
  cleanCompletion,
  dedupInlineAutoCloseTail,
  detectIndentUnit,
  postProcessCompletion,
  trimPostProcessedToScope,
  makeCompletionItem,
  makeCorrectionAwareItem,
} = require("./postProcess");
const { evaluateFIM, requestCommentToCode, isCircuitOpen } = require("./transport");
const { updateStatusBarModel, showStatus, flashError } = require("./ui");
const {
  NesPhase,
  canRenderInlineDiff,
  isSymbolAlreadyImportedInText,
  resolveDeterministicAutoImport,
  mergeOverlappingImportIntoReplacement,
  renderPendingAutoImportPreview,
  clearPendingAutoImportPreview,
  activateNesSession,
  clearActiveNes,
  scheduleAutoNes,
} = require("./nextEdit");

// ══════════════════════════════════════════════════════════════════════
// Inline Completion Provider — ghost anchor, instant remainder,
// recovery history, partial accept (word/line), chainedTab, acceptance
// ══════════════════════════════════════════════════════════════════════

const INDENT_SUITE_LANGS = new Set(["python", "nim", "coffeescript"]);
const SPECULATIVE_COOLDOWN_MS = 1500;
const STATUS_LOADING_DELAY_MS = 280;
const NUDGE_REGEN_MIN_TEMPERATURE = 0.4;
const NUDGE_CANDIDATE_TTL_MS = 4000;
const NUDGE_REGEN_TTL_MS = 5000;
const LAST_SHOWN_SITE_TTL_MS = 15000;

function recordShownSite(uri, line, linePrefix, text) {
  if (!uri || !text) return;
  state.lastShownSite = { uri, line, linePrefix, text, ts: Date.now() };
  // Preserve pending nudge candidate when typing whitespace briefly shows a suggestion at origPrefix + ws
  if (
    state.nudgeCandidate &&
    (state.nudgeCandidate.uri !== uri ||
      state.nudgeCandidate.line !== line ||
      state.nudgeCandidate.origPrefix === linePrefix)
  ) {
    state.nudgeCandidate = null;
  }
}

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

function resolveEditorForDocument(document) {
  if (!document || !document.uri || !vscode.window) return null;
  const targetUri = document.uri.toString();
  const active = vscode.window.activeTextEditor;
  if (active && active.document && active.document.uri && active.document.uri.toString() === targetUri) {
    return active;
  }
  const vis = Array.isArray(vscode.window.visibleTextEditors) ? vscode.window.visibleTextEditors : [];
  for (const ed of vis) {
    if (ed && ed.document && ed.document.uri && ed.document.uri.toString() === targetUri) {
      return ed;
    }
  }
  return null;
}

function buildAndRecordItem(final, document, position, cfg, sourceLabel) {
  startRequest(final, document, position);
  const itext = final.length > 30 ? final.slice(0, 30) + "…" : final;
  dbg(`state SET (${sourceLabel}) → ${final.length}c @${position.line}:${position.character} [${itext}]`);
  const curLineText = safeLineAt(document, position.line).text;
  const linePrefix = curLineText.slice(0, position.character);
  const suffixHead = curLineText.slice(position.character, position.character + 200);
  const item = makeCorrectionAwareItem(final, document, position);
  if (cfg.get("replacePartialWord")) {
    const wordRange = document.getWordRangeAtPosition(position);
    if (wordRange) item.range = wordRange;
  }
  const importSpec = resolveDeterministicAutoImport(document, final);
  const matchingEditor = resolveEditorForDocument(document);
  if (importSpec && matchingEditor) {
    renderPendingAutoImportPreview(matchingEditor, importSpec);
  } else {
    clearPendingAutoImportPreview();
  }
  // If correction range spans upward across lines, also project onto zero-jitter Decoration NES
  // so standard stable VS Code (which drops multi-line InlineCompletionItem.range) renders & accepts via Tab!
  let projectedToNes = false;
  if (
    item.range &&
    item.range.start &&
    item.range.end &&
    item.range.start.line < item.range.end.line &&
    matchingEditor &&
    canRenderInlineDiff(matchingEditor, cfg)
  ) {
    let oldText = "";
    try { oldText = document.getText(item.range); } catch {}
    if (oldText && oldText !== final) {
      projectedToNes = true;
      activateNesSession(
        {
          phase: NesPhase.READY_TO_APPLY,
          uri: document.uri.toString(),
          targetDoc: document,
          fileName: document.uri.fsPath ? document.uri.fsPath.split(/[\\/]/).pop() : "file",
          range: item.range,
          displayRange: item.range,
          oldText,
          newText: final,
          reason: "局部纠错改写",
          version: typeof document.version === "number" ? document.version : null,
          isDelete: false,
          importSpec,
          createdAt: Date.now(),
        },
        matchingEditor
      );
    }
  }
  if (!projectedToNes && state.activeNes) {
    clearActiveNes({ keepTimer: true, keepStatus: true });
  }
  state.lastSuggestion = {
    text: final,
    uri: document.uri.toString(),
    line: position.line,
    character: position.character,
    linePrefix,
    suffixHead,
    range: item.range,
    importSpec,
  };
  rememberSuggestion(state.lastSuggestion);
  recordShownSite(document.uri.toString(), position.line, linePrefix, final);
  setGhostAnchor(document, final, position);
  return item;
}

function buildAndRecordLookaheadItem(
  splicedText,
  range,
  document,
  position,
  curLineNow,
  afterOnLineNow,
  { bumpShown = true } = {}
) {
  const docUri = document.uri.toString();
  const anchorPos = range && range.start ? range.start : position;
  const alreadyShowingSame =
    state.currentRequest &&
    state.currentRequest.uri === docUri &&
    state.currentRequest.line === anchorPos.line &&
    state.currentRequest.character === anchorPos.character &&
    state.currentRequest.text === splicedText;
  if (bumpShown && !alreadyShowingSame) {
    startRequest(splicedText, document, anchorPos);
  } else {
    updateRequestInPlace(splicedText, document, anchorPos);
  }
  const importSpec = resolveDeterministicAutoImport(document, splicedText);
  const matchingEditor = resolveEditorForDocument(document);
  if (importSpec && matchingEditor) {
    renderPendingAutoImportPreview(matchingEditor, importSpec);
  } else {
    clearPendingAutoImportPreview();
  }
  const anchorLinePrefix = curLineNow.slice(0, anchorPos.character);
  state.lastSuggestion = {
    text: splicedText,
    uri: docUri,
    line: anchorPos.line,
    character: anchorPos.character,
    linePrefix: anchorLinePrefix,
    suffixHead: afterOnLineNow,
    range,
    importSpec,
  };
  rememberSuggestion(state.lastSuggestion);
  recordShownSite(docUri, anchorPos.line, anchorLinePrefix, splicedText);
  setGhostAnchor(document, splicedText, anchorPos);
  return makeCompletionItem(splicedText, range);
}

function scheduleSpeculativePrefetch(document, caretOffset, insertedText) {
  try {
    if (!document || !isEditableCodeDocument(document) || isSensitiveOrIgnoredDocument(document)) return false;
    if (typeof document.getText !== "function" || typeof document.offsetAt !== "function") return false;
    const cfg = config();
    if (!cfg || cfg.get("enabled") === false || cfg.get("cacheEnabled") === false || isSnoozed()) return false;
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
        if (!liveCfg || liveCfg.get("enabled") === false || liveCfg.get("cacheEnabled") === false) return;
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
        const extraNeighbors = await collectWorkspaceNeighbors(virtualDoc, virtualPos, null);
        if (state.activeTransformEditors && state.activeTransformEditors.has(docUri)) return;
        const { prompt, suffix } = buildFIM(virtualDoc, virtualPos, { extraNeighbors });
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
          () => slotToken.cancel(),
          { speculative: true }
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
          if (config().get("cacheEnabled") !== false) {
            cacheSet(cKey, finalSpec, {
              uri: docUri,
              line: plan.line,
              linePrefix: plan.linePrefix,
              suffixHead: plan.suffixHead,
              model,
              multiLineTag,
              apiBase,
            });
          }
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
    return true;
  } catch {}
  return false;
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
  if (!text || !startPosition) { state.ghostAnchor = null; return; }
  const docUri =
    typeof document === "string"
      ? document
      : document && document.uri && typeof document.uri.toString === "function"
        ? document.uri.toString()
        : "";
  if (!docUri) { state.ghostAnchor = null; return; }
  const lines = text.split("\n");
  state.ghostAnchor = {
    uri: docUri,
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

async function applyAutoImportSpecIfNeeded(document, importSpec, acceptedText = "", changeStartLine = -1) {
  if (!document || !importSpec) return;
  clearPendingAutoImportPreview();
  const full = document.getText();
  if (importSpec.symbol && isSymbolAlreadyImportedInText(full, importSpec.symbol)) {
    return;
  }
  const insertedNewlines =
    changeStartLine >= 0 &&
    typeof importSpec.line === "number" &&
    changeStartLine <= importSpec.line
      ? (String(acceptedText || "").match(/\n/g) || []).length
      : 0;
  let replaceRange = importSpec.replaceRange || null;
  let insertPos = importSpec.insertPos || null;
  if (insertedNewlines > 0) {
    if (replaceRange && replaceRange.start && replaceRange.end) {
      replaceRange = new vscode.Range(
        new vscode.Position(replaceRange.start.line + insertedNewlines, replaceRange.start.character),
        new vscode.Position(replaceRange.end.line + insertedNewlines, replaceRange.end.character)
      );
    } else if (insertPos) {
      insertPos = new vscode.Position(insertPos.line + insertedNewlines, insertPos.character);
    }
  }
  const targetEd = resolveEditorForDocument(document);
  state.partialAcceptInFlight = true;
  try {
    if (targetEd && typeof targetEd.edit === "function") {
      await targetEd.edit(
        (eb) => {
          if (replaceRange) eb.replace(replaceRange, importSpec.insertText);
          else if (insertPos) eb.insert(insertPos, importSpec.insertText);
        },
        { undoStopBefore: false, undoStopAfter: false }
      );
    } else if (vscode.workspace && typeof vscode.workspace.applyEdit === "function") {
      const wsEdit = new vscode.WorkspaceEdit();
      if (replaceRange && typeof wsEdit.replace === "function") {
        wsEdit.replace(document.uri, replaceRange, importSpec.insertText);
      } else if (insertPos && typeof wsEdit.insert === "function") {
        wsEdit.insert(document.uri, insertPos, importSpec.insertText);
      }
      await vscode.workspace.applyEdit(wsEdit);
    }
  } catch {} finally {
    state.partialAcceptInFlight = false;
  }
}

function isUndoChangeEvent(e) {
  if (!e || e.reason === undefined) return false;
  const undoConst = vscode.TextDocumentChangeReason && vscode.TextDocumentChangeReason.Undo;
  return e.reason === (undoConst !== undefined ? undoConst : 1);
}

function watchAcceptance(context) {
  // P3: 编辑追踪、Undo 检测、原生联想确认后 35ms 自动续写、自动 NES 触发
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((e) => {
      try {
        if (!e || !e.document || !e.contentChanges || e.contentChanges.length === 0) return;
        if (!isEditableCodeDocument(e.document)) return;
        const uri = e.document.uri.toString();

        // Undo (Ctrl+Z) guard: record cooldown blacklist so undone ghost text never bounces back at 0ms
        if (isUndoChangeEvent(e)) {
          handleUndoDocumentChange(e.document, e.contentChanges);
          state.lastSuggestion = null;
          state.ghostAnchor = null;
          state.pendingNextEdit = null;
          state.pendingRemainder = null;
          if (state.nudgeCandidate && state.nudgeCandidate.uri === uri) state.nudgeCandidate = null;
          if (state.nudgeRegen && state.nudgeRegen.uri === uri) state.nudgeRegen = null;
          clearPendingAutoImportPreview();
          clearActiveNes();
          return;
        }

        // Any direct user edit immediately dismisses stale NES / Portal decorations so Tab is never hijacked
        if (!state.partialAcceptInFlight && state.activeNes && (!state.activeTransformEditors || !state.activeTransformEditors.has(uri))) {
          clearActiveNes({ keepTimer: true });
        }

        if (!state.partialAcceptInFlight && (!state.activeTransformEditors || !state.activeTransformEditors.has(uri))) {
          if (e.contentChanges.length === 1) {
            const ch = e.contentChanges[0];
            if (ch && ch.range && ch.range.start && (!ch.range.end || ch.range.start.line === ch.range.end.line)) {
              const isZeroLenReplace =
                ch.rangeLength === 0 ||
                (ch.rangeLength === undefined &&
                  (!ch.range.end || ch.range.start.character === ch.range.end.character));
              const isPureDelete =
                ch.text === "" &&
                ((typeof ch.rangeLength === "number" && ch.rangeLength > 0) ||
                  (ch.range.end && ch.range.end.character > ch.range.start.character));
              if (
                isZeroLenReplace &&
                typeof ch.text === "string" &&
                ch.text.length >= 1 &&
                ch.text.length <= 4 &&
                /^[ \t]+$/.test(ch.text)
              ) {
                const ln = ch.range.start.line;
                const origPrefix = safeLineAt(e.document, ln).text.slice(0, ch.range.start.character);
                if (
                  state.lastShownSite &&
                  state.lastShownSite.uri === uri &&
                  state.lastShownSite.line === ln &&
                  state.lastShownSite.linePrefix === origPrefix &&
                  Date.now() - state.lastShownSite.ts <= LAST_SHOWN_SITE_TTL_MS
                ) {
                  state.nudgeCandidate = {
                    uri,
                    line: ln,
                    origPrefix,
                    insertedWs: ch.text,
                    previousText: state.lastShownSite.text,
                    ts: Date.now(),
                  };
                }
              } else if (isPureDelete) {
                const ln = ch.range.start.line;
                const postPrefix = safeLineAt(e.document, ln).text.slice(0, ch.range.start.character);
                invalidateCacheAtPosition(uri, ln, postPrefix);
                if (state.lastSuggestion && state.lastSuggestion.uri === uri && state.lastSuggestion.line === ln) {
                  state.lastSuggestion = null;
                  clearPendingAutoImportPreview();
                }
                if (
                  state.nudgeCandidate &&
                  state.nudgeCandidate.uri === uri &&
                  state.nudgeCandidate.line === ln &&
                  state.nudgeCandidate.origPrefix === postPrefix &&
                  Date.now() - state.nudgeCandidate.ts <= NUDGE_CANDIDATE_TTL_MS
                ) {
                  state.nudgeRegen = {
                    uri,
                    line: ln,
                    linePrefix: postPrefix,
                    previousText: state.nudgeCandidate.previousText,
                    ts: Date.now(),
                  };
                  state.nudgeCandidate = null;
                }
              } else {
                if (state.nudgeCandidate && state.nudgeCandidate.uri === uri) state.nudgeCandidate = null;
                if (state.nudgeRegen && state.nudgeRegen.uri === uri) state.nudgeRegen = null;
              }
            } else {
              if (state.nudgeCandidate && state.nudgeCandidate.uri === uri) state.nudgeCandidate = null;
              if (state.nudgeRegen && state.nudgeRegen.uri === uri) state.nudgeRegen = null;
            }
          } else {
            if (state.nudgeCandidate && state.nudgeCandidate.uri === uri) state.nudgeCandidate = null;
            if (state.nudgeRegen && state.nudgeRegen.uri === uri) state.nudgeRegen = null;
          }
        }

        if (!state.activeTransformEditors || !state.activeTransformEditors.has(uri)) {
          state.lastDocChange = { uri, ts: Date.now() };
        }
        trackEdit(e.document, e.contentChanges);

        // Post-IntelliSense lookup confirmation -> 35ms seamless continuation (ported from IDEA DsPostLookupInlineEvent)
        if (
          !state.partialAcceptInFlight &&
          state.lastSuggestActive &&
          state.lastSuggestActive.uri === uri &&
          Date.now() - state.lastSuggestActive.ts <= 2500 &&
          config().get("preferIdeLookupOnTab") !== false
        ) {
          const sa = state.lastSuggestActive;
          for (const ch of e.contentChanges) {
            if (ch && ch.text && (ch.text === sa.text || (sa.text.length >= 2 && sa.text.endsWith(ch.text) && ch.text.length >= 2))) {
              state.lastSuggestActive = null;
              const endCol = (ch.range && ch.range.start ? ch.range.start.character : 0) + ch.text.length;
              const curLine = safeLineAt(e.document, sa.line).text;
              const before = curLine.slice(0, endCol).trimEnd();
              const after = curLine.slice(endCol).trim();
              if (!(after === "" && (before.endsWith(";") || before.endsWith("}")))) {
                if (state.postLookupTimer) clearTimeout(state.postLookupTimer);
                state.postLookupTimer = setTimeout(() => {
                  state.postLookupTimer = null;
                  if (config().get("enabled") === false || isSnoozed()) return;
                  vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
                }, 35);
              }
              break;
            }
          }
        }

        // Low-frequency Auto-NES scheduling on deletion, paste, or structural edit pause
        if (!state.partialAcceptInFlight && (!state.activeTransformEditors || !state.activeTransformEditors.has(uri))) {
          const matchingEd = resolveEditorForDocument(e.document);
          if (matchingEd) {
            const isStructuralChange = e.contentChanges.some(
              (c) =>
                (c && typeof c.rangeLength === "number" && c.rangeLength >= 2 && (!c.text || c.text.length !== c.rangeLength)) ||
                (c && typeof c.text === "string" && (c.text.includes("\n") || c.text.length >= 8))
            );
            if (isStructuralChange) {
              scheduleAutoNes(matchingEd, "edit_pause", 360);
            }
          }
        }
      } catch {}
    })
  );
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((e) => {
      // 部分接受的 edit 由我们自己发起, 不是用户打字——放行, 不做分歧判断
      if (state.partialAcceptInFlight) return;
      if (!e || !e.document || !e.contentChanges || e.contentChanges.length === 0) return;
      if (!isEditableCodeDocument(e.document)) return;
      if (isUndoChangeEvent(e)) return;
      const cur = state.lastSuggestion
        ? `${state.lastSuggestion.text.length}c@${state.lastSuggestion.line}:${state.lastSuggestion.character}`
        : "null";
      const chg = e.contentChanges.length ? e.contentChanges.map((c) => c.text.length + "c").join(",") : "zero";
      dbg(`watchAcceptance ENTRY state=${cur} changes=[${chg}]`);
      if (!state.lastSuggestion) return;
      if (e.document.uri.toString() !== state.lastSuggestion.uri) {
        dbg("state CLEAR ≡ uri-mismatch (watchAcceptance)");
        state.lastSuggestion = null;
        clearPendingAutoImportPreview();
        return;
      }
      for (const change of e.contentChanges) {
        if (!change.text || !state.lastSuggestion) continue;
        const normChange = change.text.replace(/\r\n/g, "\n");
        const normSug = state.lastSuggestion.text.replace(/\r\n/g, "\n");
        let isFullTabAccept = normChange === normSug;
        if (
          !isFullTabAccept &&
          state.lastSuggestion.range &&
          state.lastSuggestion.range.start &&
          state.lastSuggestion.range.end &&
          change.range &&
          change.range.start &&
          change.range.start.line === state.lastSuggestion.range.start.line &&
          change.range.start.character >= state.lastSuggestion.range.start.character &&
          (!change.range.end ||
            (change.range.end.line === state.lastSuggestion.range.end.line &&
              change.range.end.character <= state.lastSuggestion.range.end.character)) &&
          normSug.length > normChange.length &&
          normSug.endsWith(normChange) &&
          typeof e.document.offsetAt === "function" &&
          typeof e.document.positionAt === "function" &&
          typeof e.document.getText === "function"
        ) {
          try {
            const rStartOff = e.document.offsetAt(state.lastSuggestion.range.start);
            const rEndPos = e.document.positionAt(rStartOff + state.lastSuggestion.text.length);
            const inDoc = e.document
              .getText(new vscode.Range(state.lastSuggestion.range.start, rEndPos))
              .replace(/\r\n/g, "\n");
            isFullTabAccept = inDoc === normSug;
          } catch {}
        }
        // Tab 全接受: VSCode 把幽灵文全部插入 (或基于 range 最小差异插入后缀)
        if (isFullTabAccept) {
          const acceptedSug = state.lastSuggestion;
          endRequest("accepted");
          recordAcceptedSuggestion(
            acceptedSug.uri,
            acceptedSug.line,
            acceptedSug.linePrefix || "",
            acceptedSug.text
          );
          dbg("state CLEAR ≡ Tab full-accept (watchAcceptance)");
          state.lastSuggestion = null;
          state.ghostAnchor = null;
          if (acceptedSug.importSpec) {
            const chStartLine = change.range && change.range.start ? change.range.start.line : -1;
            applyAutoImportSpecIfNeeded(e.document, acceptedSug.importSpec, change.text, chStartLine);
          } else {
            clearPendingAutoImportPreview();
          }
          if (change.range && change.range.start && typeof e.document.offsetAt === "function" && typeof e.document.getText === "function") {
            try {
              const startOff = e.document.offsetAt(change.range.start);
              const caretAfter = Math.min(e.document.getText().length, startOff + change.text.length);
              scheduleSpeculativePrefetch(e.document, caretAfter, acceptedSug.text);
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
  const gateMult =
    !cfg || typeof cfg.get !== "function" || cfg.get("adaptiveSilenceGate") !== false
      ? getSilenceGateDebounceMultiplier(now)
      : 1;
  const applyMult = (ms) => (gateMult > 1 ? Math.min(1200, Math.round(ms * gateMult)) : ms);

  if (gap >= 0 && gap < 55) return applyMult(Math.min(base + 70, 300));

  const beforeOnLine = safeLineAt(document, position.line).text.slice(0, position.character);
  if (/^.*[{(:;.,>=]\s*$/.test(beforeOnLine)) {
    return applyMult(Math.max(70, Math.round(base * 0.45)));
  }
  if (beforeOnLine.trim() === "" && position.line > 0) {
    for (let line = position.line - 1; line >= 0; line--) {
      const prevTrim = safeLineAt(document, line).text.trim();
      if (!prevTrim) continue;
      if (prevTrim.endsWith("{") || prevTrim.endsWith(":") || prevTrim.endsWith("->")) {
        return applyMult(Math.max(70, Math.round(base * 0.45)));
      }
      break;
    }
  }
  return applyMult(base);
}

class DeepSeekCompletionProvider {
  constructor() {
    this._debounceTimer = null;
    this._pendingResolve = null;
  }

  async provideInlineCompletionItems(document, position, context, token) {
    const cfg = config();
    if (cfg.get("enabled") === false || isSnoozed()) {
      return [];
    }
    if (!isEditableCodeDocument(document) || document.isReadonly === true) {
      return [];
    }
    if (isSensitiveOrIgnoredDocument(document)) {
      return [];
    }
    const docUri = document.uri && typeof document.uri.toString === "function" ? document.uri.toString() : "";
    if (
      docUri &&
      ((state.activeTransformEditors && state.activeTransformEditors.has(docUri)) ||
        (state.activePreviewUris && state.activePreviewUris.has(docUri)))
    ) {
      return [];
    }

    const matchingEditor = resolveEditorForDocument(document);
    if (matchingEditor) {
      if (isEditorReadonly(matchingEditor)) return [];
      if (cfg.get("tabInPeek") === false && isPeekViewEditor(matchingEditor, document)) return [];
      if (Array.isArray(matchingEditor.selections) && matchingEditor.selections.length > 1) return [];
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

    const isExplicit = context.triggerKind === vscode.InlineCompletionTriggerKind.Explicit;
    const kind = isExplicit ? "Explicit" : "Auto";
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
        if (!state.currentRequest || state.currentRequest.text !== ne.insertText) {
          startRequest(ne.insertText, document, ne.range.end);
        }
        state.lastSuggestion = {
          text: ne.insertText,
          uri: ne.uri,
          line: ne.range.end.line,
          character: ne.range.end.character,
          range: ne.range,
          importSpec: ne.importSpec || null,
          isNextEdit: true,
        };
        setGhostAnchor(document, ne.insertText, ne.range.start);
        return [makeCompletionItem(ne.insertText, ne.range)];
      }
    }

    if (isExplicit && !cfg.get("triggerOnExplicit")) {
      return [];
    }

    const curLineNow = safeLineAt(document, position.line).text;
    const beforeOnLineNow = curLineNow.slice(0, position.character);
    const afterOnLineNow = curLineNow.slice(position.character);
    const cacheEnabled = cfg.get("cacheEnabled") !== false;
    const hasActiveNudge = Boolean(
      state.nudgeRegen &&
        state.nudgeRegen.uri === docUri &&
        state.nudgeRegen.line === position.line &&
        state.nudgeRegen.linePrefix === beforeOnLineNow &&
        Date.now() - state.nudgeRegen.ts <= NUDGE_REGEN_TTL_MS
    );
    const isRepeatExplicit = Boolean(
      isExplicit &&
        state.lastShownSite &&
        state.lastShownSite.uri === docUri &&
        state.lastShownSite.line === position.line &&
        state.lastShownSite.linePrefix === beforeOnLineNow &&
        Date.now() - state.lastShownSite.ts <= LAST_SHOWN_SITE_TTL_MS
    );

    // Rejection / Undo cooldown check at exact (uri, line, linePrefix) before serving remainders/cache
    if (!isExplicit && !hasActiveNudge && isSuggestionBlacklisted(docUri, position.line, beforeOnLineNow)) {
      dbg("rejection/undo cooldown blacklist → []");
      return [];
    }

    // Pending remainder from partial accept — serve immediately with 1b tail auto-close dedup
    if (state.pendingRemainder && state.pendingRemainder.uri === document.uri.toString()) {
      const rem = state.pendingRemainder;
      state.pendingRemainder = null;
      const dedupedRem = dedupInlineAutoCloseTail(rem.text, beforeOnLineNow, afterOnLineNow, document.languageId);
      if (dedupedRem) {
        if (rem.fromPartialAccept) {
          updateRequestInPlace(dedupedRem, document, position);
        } else {
          startRequest(dedupedRem, document, position);
        }
        if (state.lastSuggestion && state.lastSuggestion.uri === docUri) {
          state.lastSuggestion.text = dedupedRem;
          state.lastSuggestion.line = position.line;
          state.lastSuggestion.character = position.character;
          state.lastSuggestion.range = null;
        }
        setGhostAnchor(document, dedupedRem, position);
        return [makeCompletionItem(dedupedRem)];
      }
      return [];
    }

    // Native IntelliSense / Suggest Widget coordination, 0ms local/cached lookahead & debounced live lookahead
    if (context.selectedCompletionInfo) {
      const { text, range } = context.selectedCompletionInfo;
      state.lastSuggestActive = {
        uri: docUri,
        line: position.line,
        text,
        range,
        ts: Date.now(),
      };
      const typed = document.getText(range);
      if (text.startsWith(typed)) {
        const remainder = text.slice(typed.length);
        if (remainder) {
          const rangeStartCol = range && range.start ? range.start.character : position.character;
          const virtualPrefix = curLineNow.slice(0, rangeStartCol) + text;

          // 1) 0ms active suggestion / history recovery lookahead from range.start
          const localSug =
            state.lastSuggestion &&
            state.lastSuggestion.uri === docUri &&
            !state.lastSuggestion.isNextEdit &&
            state.lastSuggestion.line === position.line &&
            state.lastSuggestion.character >= rangeStartCol &&
            state.lastSuggestion.character <= position.character
              ? state.lastSuggestion
              : recoverSuggestion(docUri, position, document);
          if (
            localSug &&
            localSug.line === position.line &&
            localSug.character >= rangeStartCol &&
            localSug.character <= position.character
          ) {
            const fullFromRangeStart =
              curLineNow.slice(rangeStartCol, localSug.character) + localSug.text;
            if (fullFromRangeStart.startsWith(text)) {
              const extraAfterText = fullFromRangeStart.slice(text.length);
              if (!extraAfterText) {
                return [];
              }
              const dedupLocal = dedupInlineAutoCloseTail(
                extraAfterText,
                virtualPrefix,
                afterOnLineNow,
                document.languageId
              );
              return dedupLocal
                ? [
                    buildAndRecordLookaheadItem(
                      text + dedupLocal,
                      range,
                      document,
                      position,
                      curLineNow,
                      afterOnLineNow,
                      { bumpShown: false }
                    ),
                  ]
                : [];
            }
          }

          // 2) 0ms fastCache / slidingCache lookahead for virtualPrefix
          const modelNow = cfg.get("model");
          const apiBaseNow = String(cfg.get("apiBase") || "");
          const fastLookahead = cacheEnabled
            ? cacheGetFastHit(modelNow, docUri, position.line, virtualPrefix, afterOnLineNow)
            : null;
          const slidingText =
            cacheEnabled && !fastLookahead
              ? cacheGetSliding({
                  model: modelNow,
                  uri: docUri,
                  line: position.line,
                  linePrefix: virtualPrefix,
                  suffixHead: afterOnLineNow,
                })
              : null;
          const cachedLookaheadText = (fastLookahead && fastLookahead.text) || slidingText || "";
          if (cachedLookaheadText) {
            const dedupCached = dedupInlineAutoCloseTail(
              cachedLookaheadText,
              virtualPrefix,
              afterOnLineNow,
              document.languageId
            );
            return dedupCached
              ? [
                  buildAndRecordLookaheadItem(
                    text + dedupCached,
                    range,
                    document,
                    position,
                    curLineNow,
                    afterOnLineNow,
                    { bumpShown: true }
                  ),
                ]
              : [];
          }

          // 3) Debounced live FIM lookahead (enabled by default unless suggestLookaheadLive === false)
          if (cfg.get("suggestLookaheadLive") !== false) {
            if (this._debounceTimer) clearTimeout(this._debounceTimer);
            if (this._pendingResolve) {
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
                try {
                  const fullNow = document.getText();
                  const rStartOff = range && range.start ? document.offsetAt(range.start) : document.offsetAt(position);
                  const rEndOff = range && range.end ? document.offsetAt(range.end) : document.offsetAt(position);
                  const virtualFull = fullNow.slice(0, rStartOff) + text + fullNow.slice(rEndOff);
                  const vDoc = createVirtualDocument(document, virtualFull);
                  const vPos = vDoc.positionAt(rStartOff + text.length);
                  if (shouldSkip(vDoc, vPos)) {
                    safeResolve([]);
                    return;
                  }
                  const vBrace = analyzeCursorBraceContext(vDoc, vPos);
                  const { prompt: vPrompt, suffix: vSuffix } = buildFIM(vDoc, vPos, {
                    maxPrefixChars: 1200,
                    maxSuffixChars: 300,
                    wholeFileMaxChars: 0,
                  });
                  const liveRaw = await evaluateFIM(vPrompt, vSuffix, token, document.languageId, vBrace, {
                    supersedePrevious: false,
                    scopePlan: { multiLine: false, maxTokens: 48, stop: ["\n"] },
                  });
                  if (!token.isCancellationRequested && liveRaw) {
                    const liveClean = dedupInlineAutoCloseTail(
                      cleanCompletion(liveRaw, false),
                      virtualPrefix,
                      afterOnLineNow,
                      document.languageId
                    );
                    if (liveClean) {
                      if (cacheEnabled) {
                        const cKeyLa = cacheKey(vPrompt, vSuffix, modelNow, "never", apiBaseNow);
                        cacheSet(cKeyLa, liveClean, {
                          uri: docUri,
                          line: position.line,
                          linePrefix: virtualPrefix,
                          suffixHead: afterOnLineNow,
                          model: modelNow,
                          multiLineTag: "never",
                          apiBase: apiBaseNow,
                        });
                      }
                      safeResolve([
                        buildAndRecordLookaheadItem(
                          text + liveClean,
                          range,
                          document,
                          position,
                          curLineNow,
                          afterOnLineNow,
                          { bumpShown: true }
                        ),
                      ]);
                      return;
                    }
                  }
                } catch {}
                safeResolve([]);
              }, debounceDelay);
            });
          }
          dbg(`selectedCompletionInfo lookahead disabled -> []`);
          return [];
        }
        // Only record acceptance if `text` actually belonged to our active inline suggestion
        if (
          state.currentRequest &&
          ((state.lastSuggestion && state.lastSuggestion.text === text) ||
            (state.ghostAnchor && state.ghostAnchor.text === text))
        ) {
          endRequest("accepted");
        }
        dbg("selectedCompletionInfo fully typed");
        return [];
      }
      dbg("selectedCompletionInfo mismatch, falling through");
    }

    // Explicit trigger or active nudge must invalidate active ghost state so fresh completion can replace it
    if (isExplicit || hasActiveNudge) {
      state.lastSuggestion = null;
    }

    // Instant remainder: user is typing along with the current suggestion (with 1b tail dedup & zero shown inflation)
    if (state.lastSuggestion && state.lastSuggestion.uri === document.uri.toString() && !state.lastSuggestion.isNextEdit) {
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
          const rawRemainder = state.lastSuggestion.text.slice(typed.length);
          const remainder = dedupInlineAutoCloseTail(rawRemainder, beforeOnLineNow, afterOnLineNow, document.languageId);
          if (remainder) {
            dbg(`instant-remainder typed=${JSON.stringify(typed)} rem=${remainder.length}c`);
            if (!state.lastSuggestion.originalText) {
              state.lastSuggestion.originalText = state.lastSuggestion.text;
            }
            state.lastSuggestion.text = remainder;
            state.lastSuggestion.line = position.line;
            state.lastSuggestion.character = position.character;
            state.lastSuggestion.linePrefix = beforeOnLineNow;
            state.lastSuggestion.suffixHead = afterOnLineNow;
            state.lastSuggestion.range = null;
            rememberSuggestion(state.lastSuggestion);
            const itext = remainder.length > 30 ? remainder.slice(0, 30) + "…" : remainder;
            dbg(`instant-remainder SHRANK state→${remainder.length}c @${position.line}:${position.character} [${itext}]`);
            if (this._debounceTimer) clearTimeout(this._debounceTimer);
            if (this._pendingResolve) {
              this._pendingResolve([]);
              this._pendingResolve = null;
            }
            updateRequestInPlace(remainder, document, position);
            setGhostAnchor(document, remainder, position);
            return [makeCompletionItem(remainder)];
          }
          endRequest("accepted");
          recordAcceptedSuggestion(docUri, position.line, beforeOnLineNow, typed);
          dbg("state CLEAR ≡ perfect-match (whole suggestion consumed)");
          state.lastSuggestion = null;
          clearPendingAutoImportPreview();
          return [];
        }
      }
      dbg(`state CLEAR ≡ stale typedLen=${typedLen}`);
      state.lastSuggestion = null;
      clearPendingAutoImportPreview();
    }

    // Recovery from suggestion history (validated against linePrefix & rejection blacklist)
    if (!state.lastSuggestion && cacheEnabled && !isExplicit && !hasActiveNudge) {
      const rec = recoverSuggestion(docUri, position, document);
      if (rec) {
        const recAnchorOff = document.offsetAt(new vscode.Position(rec.line, rec.character));
        const recCursorOff = document.offsetAt(position);
        const recLen = recCursorOff - recAnchorOff;
        if (recLen >= 0 && recLen <= rec.text.length) {
          const recTyped = document.getText(new vscode.Range(document.positionAt(recAnchorOff), position));
          if (rec.text.startsWith(recTyped)) {
            const rawRecRem = rec.text.slice(recTyped.length);
            const recRem = dedupInlineAutoCloseTail(rawRecRem, beforeOnLineNow, afterOnLineNow, document.languageId);
            if (recRem && !isSuggestionBlacklisted(docUri, position.line, beforeOnLineNow, recRem)) {
              dbg(`history RECOVER typed=${JSON.stringify(recTyped)} rem=${recRem.length}c`);
              state.lastSuggestion = {
                text: recRem,
                uri: rec.uri,
                line: position.line,
                character: position.character,
                linePrefix: beforeOnLineNow,
                suffixHead: afterOnLineNow,
              };
              rememberSuggestion(state.lastSuggestion);
              updateRequestInPlace(recRem, document, position);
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

    // Decouple typing inside a comment line (`suggestInComments`) from blank line below comment (`commentToCode`)
    const commentCtx = classifyCommentContext(document, position, cfg);
    let forceSingleLineCommentProse = false;
    let isCommentPre = false;
    if (commentCtx === "in_comment") {
      const rawSic = cfg.get("suggestInComments");
      const sic =
        rawSic === undefined
          ? cfg.get("commentToCode") === true
            ? "code"
            : "prose"
          : String(rawSic || "prose").trim().toLowerCase();
      if (sic === "off" && !isExplicit) {
        dbg("suggestInComments=off → []");
        return [];
      }
      if (sic === "code") {
        isCommentPre = isCommentBlock(document, position);
      } else {
        forceSingleLineCommentProse = true;
        isCommentPre = false;
      }
    } else if (commentCtx === "after_comment") {
      isCommentPre = true;
    }

    const model = cfg.get("model");
    const apiBase = String(cfg.get("apiBase") || "");
    const resolvedMl = resolveEffectiveMultiLine(cfg);
    const effMultiLine = forceSingleLineCommentProse ? false : resolvedMl.multiLine;
    const multiLineMode = forceSingleLineCommentProse ? "never" : resolvedMl.multiLineMode;
    const multiLineTag = effMultiLine ? multiLineMode : "never";
    const coalesceModel = `${model}|${apiBase}|${multiLineTag}`;
    const curLinePre = curLineNow;
    const linePrefixPre = beforeOnLineNow;
    const curOffsetPre = document.offsetAt(position);
    const maxSufCfg = cfg.get("maxSuffixChars");
    const sufSliceLen =
      typeof maxSufCfg === "number" && Number.isFinite(maxSufCfg) && maxSufCfg >= 0
        ? Math.min(200, maxSufCfg)
        : 200;
    const suffixHeadPre = document.getText().slice(curOffsetPre, curOffsetPre + sufSliceLen);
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
    const effectiveMultiLine = forceSingleLineCommentProse
      ? false
      : (scopePlanPre ? Boolean(scopePlanPre.multiLine) : effMultiLine);

    // Fast-cache hit BEFORE debounce / coalescer / HTTP
    if (
      cacheEnabled &&
      !isExplicit &&
      !hasActiveNudge &&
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
        if (
          finalFast &&
          (isExplicit || !isSuggestionBlacklisted(docUri, position.line, linePrefixPre, finalFast)) &&
          !shouldSuppressBySilenceGate({ suggestionText: finalFast, document, position, isExplicit, cfg })
        ) {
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
      !isExplicit &&
      !hasActiveNudge &&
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
            if (
              finalAd &&
              (isExplicit || !isSuggestionBlacklisted(docUri, position.line, linePrefixPre, finalAd)) &&
              !shouldSuppressBySilenceGate({ suggestionText: finalAd, document, position, isExplicit, cfg })
            ) {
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

    if (cacheEnabled && isAutoTrigger && !isCommentPre && negCacheEnabled && !hasActiveNudge) {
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
            recordShownSite(document.uri.toString(), position.line, beforeOnLine, final);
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

        // Prefetch LSP Hover semantic type info (<=38ms bounded), unopened workspace neighbors, and optional clipboard/git context in parallel before buildFIM
        const [, , , extraNeighbors] = await Promise.all([
          prefetchLspSemanticContext(document, position),
          refreshClipboardSnapshotIfEnabled(cfg),
          refreshGitDiffIfEnabled(cfg),
          collectWorkspaceNeighbors(document, position, token),
        ]);
        if (token && token.isCancellationRequested) { safeResolve([]); return; }

        const { prompt, suffix } = buildFIM(document, position, { extraNeighbors });
        const docTextPre = document.getText();
        const cKey = cacheKey(prompt, suffix, model, multiLineTag, apiBase);
        const curLine = safeLineAt(document, position.line).text;
        const linePrefix = curLine.slice(0, position.character);
        const suffixHead = suffix.slice(0, 200);
        const isNudgeRegen = Boolean(
          state.nudgeRegen &&
            state.nudgeRegen.uri === docUri &&
            state.nudgeRegen.line === position.line &&
            state.nudgeRegen.linePrefix === linePrefix &&
            Date.now() - state.nudgeRegen.ts <= NUDGE_REGEN_TTL_MS
        );
        if (isNudgeRegen) state.nudgeRegen = null;
        const bypassLocalCache = !cacheEnabled || isExplicit || isNudgeRegen;

        // Cache hit (fast, exact, or prefix-sliding) → instant
        const fastAfterDeb =
          !bypassLocalCache &&
          hasCompatibleFastPartition(model, docUri, position.line, linePrefix, suffixHead, multiLineTag, apiBase)
            ? cacheGetFastHit(model, docUri, position.line, linePrefix, suffixHead)
            : null;
        const cached = bypassLocalCache
          ? null
          : (fastAfterDeb && fastAfterDeb.text) ||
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
          if (
            final &&
            (isExplicit || !isSuggestionBlacklisted(docUri, position.line, linePrefix, final)) &&
            !shouldSuppressBySilenceGate({ suggestionText: final, document, position, isExplicit, cfg })
          ) {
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
        const adoptedPost =
          !isExplicit && !isNudgeRegen
            ? InFlightCompletionCoalescer.tryAdopt(
                coalesceModel,
                docUri,
                position.line,
                linePrefix,
                suffixHead
              )
            : null;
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
              if (
                finalAd &&
                (isExplicit || !isSuggestionBlacklisted(docUri, position.line, linePrefix, finalAd)) &&
                !shouldSuppressBySilenceGate({ suggestionText: finalAd, document, position, isExplicit, cfg })
              ) {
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

        if (isExplicit || isNudgeRegen) {
          InFlightCompletionCoalescer.clear();
        }
        const rawTemp = cfg.get("temperature");
        const baseTemp = typeof rawTemp === "number" && Number.isFinite(rawTemp) ? rawTemp : 0;
        const effectiveTemperature =
          isNudgeRegen || isRepeatExplicit ? Math.max(baseTemp, NUDGE_REGEN_MIN_TEMPERATURE) : baseTemp;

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
            temperature: effectiveTemperature,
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
            if (cacheEnabled) {
              cacheSet(cKey, finalPre, {
                uri: docUri,
                line: position.line,
                linePrefix,
                suffixHead,
                model,
                multiLineTag,
                apiBase,
              });
            }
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
              if (cacheEnabled && isAutoTrigger && negCacheEnabled && !isNudgeRegen) {
                negativeCacheSet({ model, uri: docUri, line: position.line, linePrefix, suffixHead }, "empty");
              }
              recordDiagnosticEvent({
                outcome: "skipped",
                reason: "empty_response",
                fileName: diagFile,
                line: position.line,
              });
            } else if (postFiltered) {
              if (cacheEnabled && isAutoTrigger && negCacheEnabled && !isNudgeRegen) {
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

          const effectiveExplicit = isExplicit || isNudgeRegen;
          if (
            (!effectiveExplicit && isSuggestionBlacklisted(docUri, position.line, linePrefix, finalPre)) ||
            shouldSuppressBySilenceGate({ suggestionText: finalPre, document, position, isExplicit: effectiveExplicit, cfg })
          ) {
            recordDiagnosticEvent({
              outcome: "skipped",
              reason: "silence_gate",
              fileName: diagFile,
              line: position.line,
            });
            stopLoading({ refreshTooltip: true });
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
  if (!state.lastSuggestion) {
    await vscode.commands.executeCommand("editor.action.inlineSuggest.commit");
    return;
  }

  // 快照共享状态到局部变量 (兼容 Peek View: 从 activeTextEditor 或 visibleTextEditors 定位目标编辑器)
  const full = state.lastSuggestion.text;
  const originalText = state.lastSuggestion.originalText || full;
  const uri = state.lastSuggestion.uri;
  const replaceRange = state.lastSuggestion.range || null;
  const importSpec = state.lastSuggestion.importSpec || null;

  let editor = vscode.window.activeTextEditor;
  const activeUri =
    editor && editor.document && editor.document.uri && typeof editor.document.uri.toString === "function"
      ? editor.document.uri.toString()
      : "";
  if (activeUri && activeUri !== uri) {
    const vis = Array.isArray(vscode.window.visibleTextEditors) ? vscode.window.visibleTextEditors : [];
    const matched = vis.find(
      (ed) => ed && ed.document && ed.document.uri && ed.document.uri.toString() === uri
    );
    if (!matched) {
      await vscode.commands.executeCommand("editor.action.inlineSuggest.commit");
      return;
    }
    editor = matched;
  }
  if (!editor) {
    await vscode.commands.executeCommand("editor.action.inlineSuggest.commit");
    return;
  }

  const doc = editor.document;
  let existingPrefixInRange = "";
  if (replaceRange && doc && typeof doc.getText === "function") {
    try {
      const curRangeText = doc.getText(replaceRange);
      if (curRangeText && full.startsWith(curRangeText) && full.length > curRangeText.length) {
        existingPrefixInRange = curRangeText;
      }
    } catch {}
  }

  let unit;
  let remainder;
  if (existingPrefixInRange) {
    const sub = splitFn(full.slice(existingPrefixInRange.length));
    if (!sub || !sub.unit) return;
    unit = existingPrefixInRange + sub.unit;
    remainder = sub.remainder;
  } else {
    ({ unit, remainder } = splitFn(full));
    if (!unit) return;
  }

  let effectiveImportSpec = !remainder ? importSpec : null;
  if (effectiveImportSpec && doc && typeof doc.getText === "function") {
    const curFullText = doc.getText();
    if (effectiveImportSpec.symbol && isSymbolAlreadyImportedInText(curFullText, effectiveImportSpec.symbol)) {
      effectiveImportSpec = null;
    } else if (
      effectiveImportSpec.replaceRange &&
      !/^\s*(?:import|from)\b/.test(doc.getText(effectiveImportSpec.replaceRange))
    ) {
      effectiveImportSpec = resolveDeterministicAutoImport(
        doc,
        originalText,
        effectiveImportSpec.symbol || ""
      );
    }
  }
  let effectiveReplaceRange = replaceRange;
  let effectiveUnit = unit;
  let applySeparateImport = Boolean(effectiveImportSpec);
  let preEditReplaceStartOff = -1;
  let precedingImportDelta = 0;

  if (doc && typeof doc.offsetAt === "function" && typeof doc.getText === "function") {
    if (
      !effectiveReplaceRange &&
      applySeparateImport &&
      (effectiveImportSpec.replaceRange || effectiveImportSpec.insertPos) &&
      editor.selection &&
      editor.selection.active
    ) {
      const caretOff = doc.offsetAt(editor.selection.active);
      const impS = effectiveImportSpec.replaceRange
        ? doc.offsetAt(effectiveImportSpec.replaceRange.start)
        : doc.offsetAt(effectiveImportSpec.insertPos);
      const impE = effectiveImportSpec.replaceRange
        ? doc.offsetAt(effectiveImportSpec.replaceRange.end)
        : impS;
      if (impS >= 0 && caretOff >= impS && caretOff <= impE) {
        effectiveReplaceRange = new vscode.Range(editor.selection.active, editor.selection.active);
      }
    }

    if (effectiveReplaceRange && effectiveReplaceRange.start && effectiveReplaceRange.end) {
      const editStartOff = doc.offsetAt(effectiveReplaceRange.start);
      const editEndOff = doc.offsetAt(effectiveReplaceRange.end);
      preEditReplaceStartOff = editStartOff;

      if (applySeparateImport) {
        const impStartOff = effectiveImportSpec.replaceRange
          ? doc.offsetAt(effectiveImportSpec.replaceRange.start)
          : effectiveImportSpec.insertPos
            ? doc.offsetAt(effectiveImportSpec.insertPos)
            : -1;
        const impEndOff = effectiveImportSpec.replaceRange
          ? doc.offsetAt(effectiveImportSpec.replaceRange.end)
          : impStartOff;
        const overlapsOrTouches =
          impStartOff >= 0 && impEndOff >= editStartOff && impStartOff <= editEndOff;
        if (overlapsOrTouches) {
          applySeparateImport = false;
          const isCrlf =
            doc.eol === "\r\n" ||
            (vscode.EndOfLine && doc.eol === vscode.EndOfLine.CRLF) ||
            doc.getText().includes("\r\n");
          const unionStart = Math.min(editStartOff, impStartOff);
          const unionEnd = Math.max(editEndOff, impEndOff);
          let baseRep = effectiveUnit;
          if (
            (unionStart < editStartOff || unionEnd > editEndOff) &&
            typeof doc.positionAt === "function"
          ) {
            const fullBefore = doc.getText();
            const relS = editStartOff - unionStart;
            const relE = editEndOff - unionStart;
            const spanSlice = fullBefore.slice(unionStart, unionEnd);
            baseRep = spanSlice.slice(0, relS) + effectiveUnit + spanSlice.slice(relE);
            effectiveReplaceRange = new vscode.Range(
              doc.positionAt(unionStart),
              doc.positionAt(unionEnd)
            );
            preEditReplaceStartOff = unionStart;
          }
          effectiveUnit = mergeOverlappingImportIntoReplacement(
            doc,
            effectiveReplaceRange,
            baseRep,
            effectiveImportSpec,
            isCrlf
          );
        } else if (impStartOff >= 0 && impEndOff <= editStartOff) {
          precedingImportDelta =
            String(effectiveImportSpec.insertText || "").length - (impEndOff - impStartOff);
        }
      }
    } else if (applySeparateImport && editor.selection && editor.selection.active) {
      const caretOff = doc.offsetAt(editor.selection.active);
      preEditReplaceStartOff = caretOff;
      const impStartOff = effectiveImportSpec.replaceRange
        ? doc.offsetAt(effectiveImportSpec.replaceRange.start)
        : effectiveImportSpec.insertPos
          ? doc.offsetAt(effectiveImportSpec.insertPos)
          : -1;
      const impEndOff = effectiveImportSpec.replaceRange
        ? doc.offsetAt(effectiveImportSpec.replaceRange.end)
        : impStartOff;
      if (impStartOff >= 0 && impEndOff <= caretOff) {
        precedingImportDelta =
          String(effectiveImportSpec.insertText || "").length - (impEndOff - impStartOff);
      }
    }
  }

  state.partialAcceptInFlight = true;
  let applied = false;
  let usedReplace = false;
  try {
    applied = await editor.edit((eb) => {
      if (effectiveReplaceRange && typeof eb.replace === "function") {
        usedReplace = true;
        eb.replace(effectiveReplaceRange, effectiveUnit);
      } else {
        eb.insert(editor.selection.active, effectiveUnit);
      }
      if (applySeparateImport && effectiveImportSpec) {
        if (effectiveImportSpec.replaceRange && typeof eb.replace === "function") {
          eb.replace(effectiveImportSpec.replaceRange, effectiveImportSpec.insertText);
        } else if (effectiveImportSpec.insertPos && typeof eb.insert === "function") {
          eb.insert(effectiveImportSpec.insertPos, effectiveImportSpec.insertText);
        }
      }
    });
    if (
      applied &&
      (usedReplace || (applySeparateImport && precedingImportDelta !== 0)) &&
      preEditReplaceStartOff >= 0 &&
      doc &&
      typeof doc.positionAt === "function" &&
      typeof vscode.Selection === "function"
    ) {
      const targetOff = Math.max(
        0,
        preEditReplaceStartOff + (applySeparateImport ? precedingImportDelta : 0) + effectiveUnit.length
      );
      const nextPos = doc.positionAt(targetOff);
      editor.selection = new vscode.Selection(nextPos, nextPos);
      if (Array.isArray(editor.selections)) {
        editor.selections = [editor.selection];
      }
    }
  } finally {
    state.partialAcceptInFlight = false;
  }
  if (!applied) return;

  if (remainder) {
    statBump("partialAccepted");
    recordSilenceGateOutcome("partialAccepted");
    const newLineText = safeLineAt(editor.document, editor.selection.active.line).text;
    state.lastSuggestion = {
      text: remainder,
      originalText,
      uri,
      line: editor.selection.active.line,
      character: editor.selection.active.character,
      linePrefix: newLineText.slice(0, editor.selection.active.character),
      suffixHead: newLineText.slice(editor.selection.active.character, editor.selection.active.character + 200),
      range: null,
      importSpec,
    };
    state.pendingRemainder = {
      text: remainder,
      uri,
      line: editor.selection.active.line,
      character: editor.selection.active.character,
      fromPartialAccept: true,
    };
    if (state.currentRequest) {
      state.currentRequest.text = remainder;
      state.currentRequest.line = editor.selection.active.line;
      state.currentRequest.character = editor.selection.active.character;
    }
    setGhostAnchor(editor.document || uri, remainder, editor.selection.active);
    await vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
  } else {
    endRequest("accepted");
    const linePrefix = safeLineAt(editor.document, editor.selection.active.line).text.slice(
      0,
      editor.selection.active.character
    );
    const fullAcceptedText = originalText || unit;
    recordAcceptedSuggestion(uri, editor.selection.active.line, linePrefix, fullAcceptedText);
    dbg("state CLEAR ≡ partial-accept consumed all");
    state.lastSuggestion = null;
    state.ghostAnchor = null;
    state.pendingRemainder = null;
    clearPendingAutoImportPreview();

    if (editor.document && typeof editor.document.offsetAt === "function") {
      try {
        const caretOff = editor.document.offsetAt(editor.selection.active);
        const tailStmt = fullAcceptedText.includes("\n")
          ? (fullAcceptedText.split("\n").pop() || unit)
          : fullAcceptedText;
        scheduleSpeculativePrefetch(
          editor.document,
          caretOff,
          tailStmt.length >= unit.length ? tailStmt : unit
        );
      } catch {}
    }
    if (config().get("chainedTab")) {
      if (state.chainedTabTimer) clearTimeout(state.chainedTabTimer);
      state.chainedTabTimer = setTimeout(() => {
        state.chainedTabTimer = null;
        if (state.partialAcceptInFlight) return;
        vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
      }, 50);
    }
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
      clearActiveNes({ keepStatus: true });
      dbg("ghost accepted (Tab via command callback — Tabby pattern)");

      const activeEd = vscode.window && vscode.window.activeTextEditor;
      let verifiedCaretOff = -1;
      let isInsertedInBuffer = false;
      if (
        acceptedSug &&
        acceptedSug.text &&
        !acceptedSug.isNextEdit &&
        activeEd &&
        activeEd.document &&
        activeEd.document.uri &&
        activeEd.document.uri.toString() === acceptedSug.uri &&
        activeEd.selection &&
        activeEd.selection.active &&
        typeof activeEd.document.offsetAt === "function" &&
        typeof activeEd.document.getText === "function"
      ) {
        try {
          verifiedCaretOff = activeEd.document.offsetAt(activeEd.selection.active);
          const beforeText = normalizeLF(activeEd.document.getText().slice(0, verifiedCaretOff));
          isInsertedInBuffer = beforeText.endsWith(normalizeLF(acceptedSug.text));
        } catch {}
      }

      if (acceptedSug && isInsertedInBuffer) {
        recordAcceptedSuggestion(
          acceptedSug.uri,
          acceptedSug.line,
          acceptedSug.linePrefix || "",
          acceptedSug.text
        );
        if (acceptedSug.importSpec && activeEd && activeEd.document) {
          await applyAutoImportSpecIfNeeded(
            activeEd.document,
            acceptedSug.importSpec,
            acceptedSug.text,
            acceptedSug.line
          );
        } else {
          clearPendingAutoImportPreview();
        }
        try {
          scheduleSpeculativePrefetch(activeEd.document, verifiedCaretOff, acceptedSug.text);
          scheduleAutoNes(activeEd, "post_accept", 260);
        } catch {}
      } else {
        clearPendingAutoImportPreview();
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

  // Explicit Esc rejection proxy: records rejection cooldown & hides inline ghost text
  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.escapeInline", async () => {
      const sug = state.lastSuggestion;
      const hadActiveReq = Boolean(state.currentRequest);
      if (sug) {
        const ed = vscode.window && vscode.window.activeTextEditor;
        const linePrefix =
          ed && ed.document && ed.document.uri && ed.document.uri.toString() === sug.uri
            ? safeLineAt(ed.document, sug.line).text.slice(0, sug.character)
            : (sug.linePrefix || "");
        recordRejectionCooldown(sug.uri, sug.line, linePrefix, sug.text, "escape", Date.now(), {
          skipGateOutcome: hadActiveReq,
        });
      }
      endRequest("rejected");
      state.lastSuggestion = null;
      state.ghostAnchor = null;
      state.pendingNextEdit = null;
      state.pendingRemainder = null;
      clearPendingAutoImportPreview();
      clearActiveNes();
      await vscode.commands.executeCommand("editor.action.inlineSuggest.hide");
    })
  );

  // Word-by-word accept (Ctrl/Cmd+Right — camelCase, punctuation, snake_case & UTF-8 aware)
  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.acceptWord", () =>
      applyPartialAccept((full) => splitNextAcceptWord(full))
    )
  );

  // Line-by-line accept (Ctrl/Cmd+Alt+Right)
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
        const acceptedSug = state.lastSuggestion;
        endRequest("accepted");
        dbg("ghost accepted (cursor at ghost end + text match)");
        state.lastSuggestion = null;
        if (acceptedSug && acceptedSug.uri === editor.document.uri.toString()) {
          recordAcceptedSuggestion(
            acceptedSug.uri,
            acceptedSug.line,
            acceptedSug.linePrefix || "",
            acceptedSug.text
          );
          if (acceptedSug.importSpec) {
            applyAutoImportSpecIfNeeded(editor.document, acceptedSug.importSpec, acceptedSug.text, acceptedSug.line);
          } else {
            clearPendingAutoImportPreview();
          }
          if (typeof editor.document.offsetAt === "function" && typeof editor.document.getText === "function") {
            try {
              scheduleSpeculativePrefetch(editor.document, editor.document.offsetAt(pos), acceptedSug.text);
            } catch {}
          }
        }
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
          state.pendingRemainder = null;
          clearPendingAutoImportPreview();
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
      } else if (
        state.pendingRemainder &&
        state.pendingRemainder.uri === editor.document.uri.toString() &&
        typeof state.pendingRemainder.line === "number" &&
        (pos.line !== state.pendingRemainder.line || pos.character !== state.pendingRemainder.character)
      ) {
        state.pendingRemainder = null;
        clearPendingAutoImportPreview();
      }

      const cfg = config();
      if (cfg.get("enabled") === false || isSnoozed()) return;
      if (isEditorReadonly(editor)) return;
      if (!editor.selection.isEmpty) return;
      if (Array.isArray(editor.selections) && editor.selections.length > 1) return;
      const doc = editor.document;
      if (!isEditableCodeDocument(doc) || isSensitiveOrIgnoredDocument(doc)) return;
      const docUri = doc.uri.toString();
      if (
        (state.activeTransformEditors && state.activeTransformEditors.has(docUri)) ||
        (state.activePreviewUris && state.activePreviewUris.has(docUri))
      ) {
        return;
      }
      const disabled = cfg.get("disabledLanguages") || [];
      if (disabled.includes(doc.languageId) || !isLanguageAllowedByDynamicSetting(doc.languageId)) return;
      if (cfg.get("tabInPeek") === false && isPeekViewEditor(editor, doc)) return;

      // Caret click/move onto a line (or ±1 adjacent line) with live Error/Warning diagnostics -> debounced Auto-NES
      if (
        cfg.get("cursorPrediction") !== false &&
        !state.activeNes &&
        !state.lastSuggestion &&
        vscode.languages &&
        typeof vscode.languages.getDiagnostics === "function"
      ) {
        const now = Date.now();
        let latestEditTs = 0;
        if (Array.isArray(state.recentEdits)) {
          for (const ed of state.recentEdits) {
            if (ed && now - ed.ts < RECENT_EDITS_TTL_MS && !isSensitiveOrIgnoredDocument(ed.uri)) {
              if (ed.ts > latestEditTs) latestEditTs = ed.ts;
            }
          }
        }
        if (latestEditTs > 0) {
          let diags = [];
          try {
            diags = vscode.languages.getDiagnostics(doc.uri) || [];
          } catch {}
          const nearDiagnostic =
            Array.isArray(diags) &&
            diags.some((d) => {
              if (!d || !d.message) return false;
              const sev = typeof d.severity === "number" ? d.severity : 0;
              if (sev > 1) return false;
              const sLine =
                d.range && d.range.start && typeof d.range.start.line === "number"
                  ? d.range.start.line
                  : -999;
              const eLine =
                d.range && d.range.end && typeof d.range.end.line === "number"
                  ? d.range.end.line
                  : sLine;
              return pos.line >= sLine - 1 && pos.line <= eLine + 1;
            });
          if (nearDiagnostic) {
            const probeKey = `${docUri}|${pos.line}|${doc.version || 0}|${latestEditTs}|${diags.length}`;
            const alreadyProbedSameLine =
              state.lastCaretDiagProbe &&
              state.lastCaretDiagProbe.key === probeKey &&
              now - state.lastCaretDiagProbe.ts < 3500;
            if (!alreadyProbedSameLine) {
              state.lastCaretDiagProbe = { key: probeKey, ts: now };
              scheduleAutoNes(editor, "caret_diagnostic", 420);
            }
          }
        }
      }

      // Empty-enclosure auto-trigger: (), [], {}, "", ''
      if (!cfg.get("triggerOnExplicit")) return;
      if (classifyCommentContext(doc, pos, cfg) === "in_comment") return;

      const line = safeLineAt(doc, pos.line).text;
      const before = line.slice(0, pos.character);
      const after = line.slice(pos.character);
      const pairs = [["(", ")"], ["[", "]"], ["{", "}"], ['"', '"'], ["'", "'"]];
      let insideEmptyPair = false;
      for (const [openCh, closeCh] of pairs) {
        if (openCh === '"' || openCh === "'") {
          if (!cfg.get("skipInString") && before.endsWith(openCh) && after.startsWith(closeCh)) {
            insideEmptyPair = true;
            break;
          }
          continue;
        }
        const openIdx = before.lastIndexOf(openCh);
        if (openIdx === -1) continue;
        const closeIdx = after.indexOf(closeCh);
        if (closeIdx === -1) continue;
        const between = before.slice(openIdx + 1) + after.slice(0, closeIdx);
        if (between.trim().length === 0) {
          insideEmptyPair = true;
          break;
        }
      }
      if (insideEmptyPair) {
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
          if (liveCfg.get("enabled") === false || isSnoozed() || !liveCfg.get("triggerOnExplicit")) return;
          vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
        }, 200);
      }
    })
  );

  // Viewport tracking & document line snapshot seeding
  if (vscode.window && typeof vscode.window.onDidChangeActiveTextEditor === "function") {
    context.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor((ed) => {
        if (!ed || !ed.document) return;
        seedDocumentSnapshot(ed.document);
        recordViewportVisit(ed);
      })
    );
  }
  if (vscode.window && typeof vscode.window.onDidChangeTextEditorVisibleRanges === "function") {
    context.subscriptions.push(
      vscode.window.onDidChangeTextEditorVisibleRanges((e) => {
        if (!e || !e.textEditor) return;
        if (state.viewportTimer) clearTimeout(state.viewportTimer);
        state.viewportTimer = setTimeout(() => {
          state.viewportTimer = null;
          recordViewportVisit(e.textEditor);
        }, 400);
      })
    );
  }
  if (vscode.window && vscode.window.activeTextEditor && vscode.window.activeTextEditor.document) {
    seedDocumentSnapshot(vscode.window.activeTextEditor.document);
  }

  // Real-time compiler/LSP diagnostics listener -> Auto-NES repair trigger
  if (vscode.languages && typeof vscode.languages.onDidChangeDiagnostics === "function") {
    context.subscriptions.push(
      vscode.languages.onDidChangeDiagnostics((e) => {
        try {
          const activeEd = vscode.window && vscode.window.activeTextEditor;
          if (!activeEd || !activeEd.document || !e || !Array.isArray(e.uris)) return;
          const activeUri = activeEd.document.uri.toString();
          const touchedActive = e.uris.some((u) => u && typeof u.toString === "function" && u.toString() === activeUri);
          if (!touchedActive) return;
          state.lastCaretDiagProbe = null;
          if (typeof vscode.languages.getDiagnostics !== "function") return;
          const diags = vscode.languages.getDiagnostics(activeEd.document.uri) || [];
          const hasError = diags.some((d) => d && (d.severity === 0 || d.severity === undefined));
          if (hasError) {
            scheduleAutoNes(activeEd, "diagnostic_error", 420);
          }
        } catch {}
      })
    );
  }

  // Optional terminal failure listener (Phase 4 privacy-gated contextIncludeTerminalErrors)
  if (vscode.window && typeof vscode.window.onDidEndTerminalShellExecution === "function") {
    context.subscriptions.push(
      vscode.window.onDidEndTerminalShellExecution(async (e) => {
        try {
          if (!e || !e.exitCode || e.exitCode === 0) return;
          if (config().get("contextIncludeTerminalErrors") !== true) return;
          const exec = e.execution;
          if (!exec || typeof exec.read !== "function") return;
          let buf = "";
          for await (const chunk of exec.read()) {
            buf += String(chunk || "");
            if (buf.length > 2000) buf = buf.slice(-1600);
          }
          if (buf.trim()) recordTerminalErrorOutput(buf);
        } catch {}
      })
    );
  }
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
