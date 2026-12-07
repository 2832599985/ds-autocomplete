"use strict";

const vscode = require("vscode");
const {
  RE_WHITESPACE_WORD,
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
  isEditorReadonly,
  getLanguageSelectors,
  isLanguageAllowedByDynamicSetting,
} = require("./config");
const { startRequest, endRequest, statBump } = require("./stats");
const { cacheKey, cacheGet, cacheGetSliding, cacheSet, rememberSuggestion, recoverSuggestion } = require("./cache");
const { analyzeCursorBraceContext } = require("./lexer");
const { shouldSkip, trackEdit, isCommentBlock, getPrecedingCommentIndent, buildFIM } = require("./contextEngine");
const {
  cleanCompletion,
  detectIndentUnit,
  postProcessCompletion,
  makeCompletionItem,
  makeCorrectionAwareItem,
} = require("./postProcess");
const { evaluateFIM, requestCommentToCode } = require("./transport");
const { updateStatusBarModel, showStatus, flashError } = require("./ui");

// ══════════════════════════════════════════════════════════════════════
// Inline Completion Provider — ghost anchor, instant remainder,
// recovery history, partial accept (word/line), chainedTab, acceptance
// ══════════════════════════════════════════════════════════════════════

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
  if (/^.*[{(:;.,>]\s*$/.test(beforeOnLine)) {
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
      return [];
    }

    if (this._debounceTimer) clearTimeout(this._debounceTimer);
    if (this._pendingResolve) {
      endRequest("ignored");
      dbg("debounce supersede → prev resolved []");
      this._pendingResolve([]);
      this._pendingResolve = null;
    }

    return new Promise((resolve) => {
      this._pendingResolve = resolve;
      token.onCancellationRequested(() => {
        if (this._pendingResolve === resolve) {
          clearTimeout(this._debounceTimer);
          this._debounceTimer = null;
          this._pendingResolve = null;
          resolve([]);
        }
      });
      const debounceDelay = computeAdaptiveDebounce(document, position, cfg);
      this._debounceTimer = setTimeout(async () => {
        this._debounceTimer = null;
        this._pendingResolve = null;
        if (token.isCancellationRequested) {
          resolve([]);
          return;
        }

        const { prompt, suffix } = buildFIM(document, position);
        const braceCtx = analyzeCursorBraceContext(document, position);

        // Comment-to-code mode: cursor follows a comment → use chat API
        if (isCommentBlock(document, position)) {
          dbg("comment-to-code mode → using chat API");
          try {
            const result = await requestCommentToCode(document, position, token, braceCtx);
            if (token.isCancellationRequested || !result) { resolve([]); return; }
            const cleaned = cleanCompletion(result, true);
            let final = postProcessCompletion(cleaned, document, position, braceCtx);
            if (!final) { resolve([]); return; }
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
            resolve([item]);
            return;
          } catch (err) {
            if (token && token.isCancellationRequested) { resolve([]); return; }
            dbg(`comment-to-code failed: ${err.message}, falling back to FIM`);
          }
        }
        if (token && token.isCancellationRequested) { resolve([]); return; }
        const model = cfg.get("model");
        const apiBase = String(cfg.get("apiBase") || "");
        const { multiLine: effMultiLine, multiLineMode } = resolveEffectiveMultiLine(cfg);
        const multiLineTag = effMultiLine ? multiLineMode : "never";
        const cKey = cacheKey(prompt, suffix, model, multiLineTag, apiBase);
        const curLine = safeLineAt(document, position.line).text;
        const linePrefix = curLine.slice(0, position.character);
        const suffixHead = suffix.slice(0, 200);

        // Cache hit (exact or prefix-sliding) → instant
        const cached = cacheGet(cKey) || cacheGetSliding({
          model,
          uri: docUri,
          line: position.line,
          linePrefix,
          suffixHead,
          multiLineTag,
          apiBase,
        });
        if (cached) {
          const cleaned = cleanCompletion(cached, effMultiLine);
          const final = postProcessCompletion(cleaned, document, position, braceCtx);
          if (final) {
            startRequest(final, document, position);
            const itext = final.length > 30 ? final.slice(0, 30) + "…" : final;
            dbg(`state SET (cache) → ${final.length}c @${position.line}:${position.character} [${itext}]`);
            state.lastSuggestion = {
              text: final,
              uri: document.uri.toString(),
              line: position.line,
              character: position.character,
            };
            rememberSuggestion(state.lastSuggestion);
            setGhostAnchor(document, final, position);
            resolve([makeCorrectionAwareItem(final, document, position)]);
            return;
          }
        }

        showStatus("DS…", "$(sync~spin)");

        try {
          const result = await evaluateFIM(prompt, suffix, token, document.languageId, braceCtx);
          if (token.isCancellationRequested || !result) {
            updateStatusBarModel();
            resolve([]);
            return;
          }

          cacheSet(cKey, result, {
            uri: docUri,
            line: position.line,
            linePrefix,
            suffixHead,
            model,
            multiLineTag,
            apiBase,
          });
          statBump("tokensUsed", Math.ceil(result.length / 4));

          const cleaned = cleanCompletion(result, effMultiLine);
          const final = postProcessCompletion(cleaned, document, position, braceCtx);
          updateStatusBarModel();
          if (!final) {
            resolve([]);
            return;
          }

          startRequest(final, document, position);
          const itext = final.length > 30 ? final.slice(0, 30) + "…" : final;
          dbg(`state SET (API) → ${final.length}c @${position.line}:${position.character} [${itext}]`);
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
          resolve([item]);
        } catch (err) {
          updateStatusBarModel();
          if (err.message !== "canceled") {
            console.error("[DS Autocomplete]", err.message, err.stack?.slice(0, 300));
            flashError(`DS: ${String(err.message).slice(0, 40)}`);
          }
          resolve([]);
        }
      }, debounceDelay);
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
      endRequest("accepted");
      state.lastSuggestion = null;
      state.ghostAnchor = null;
      state.pendingNextEdit = null;
      dbg("ghost accepted (Tab via command callback — Tabby pattern)");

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
          endRequest("rejected");
          dbg("ghost rejected (cursor moved away from ghost end)");
          state.ghostAnchor = null;
          state.lastSuggestion = null;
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
        if (state.cursorTriggerTimer) clearTimeout(state.cursorTriggerTimer);
        state.cursorTriggerTimer = setTimeout(() => {
          state.cursorTriggerTimer = null;
          const liveCfg = config();
          if (liveCfg.get("enabled") === false || !liveCfg.get("triggerOnExplicit")) return;
          vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
        }, 200);
      }
    })
  );
}

module.exports = {
  setGhostAnchor,
  checkGhostAccepted,
  watchAcceptance,
  computeAdaptiveDebounce,
  DeepSeekCompletionProvider,
  registerCompletionFeature,
};
