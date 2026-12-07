"use strict";

const path = require("path");
const vscode = require("vscode");
const {
  C_FAMILY_LANGS,
  DASH_COMMENT_LANGS,
  RE_FIM_END,
  RE_FIM_BEGIN,
  RE_FIM_HOLE,
  RE_EOS,
  RE_EOF,
  RE_DSML_TAIL,
  RE_CURSOR_TAG,
  resolveThinkingConfig,
  commentPrefix,
  safeLineAt,
  comparePos,
} = require("./constants");
const { state } = require("./state");
const { config, getApiKey, isEditorReadonly, getLanguageSelectors } = require("./config");
const { stripTrailingLineComment, stripDocCommentTags, verifyCodePreserved } = require("./lexer");
const { recordTransformDiff } = require("./contextEngine");
const { requestChat } = require("./transport");
const { stripTransformLeakage } = require("./postProcess");
const { updateStatusBarModel, showStatus, flashError, showMissingApiKeyWarning } = require("./ui");
const {
  computeLineDiffHunks,
  applySelectedHunks,
  formatUnifiedDiffPreview,
  detectFileCommentConvention,
  isInlinePreviewSupported,
  showInlineDiffPreview,
  clearInlinePreview,
  clearAllInlinePreviews,
  registerInlineDiffPreviewFeatures,
} = require("./inlineDiffPreview");

// ══════════════════════════════════════════════════════════════════════
// 选中代码行尾提示 + AI 行内编辑 (Cursor Cmd+K 同款) + 右键生成注释
// ══════════════════════════════════════════════════════════════════════

function getSelectionBounds(selection) {
  if (!selection) return null;
  if (selection.isEmpty === true) return null;
  let start = selection.start;
  let end = selection.end;
  if (!start || !end) {
    if (selection.anchor && selection.active) {
      if (comparePos(selection.anchor, selection.active) <= 0) {
        start = selection.anchor;
        end = selection.active;
      } else {
        start = selection.active;
        end = selection.anchor;
      }
    } else {
      return null;
    }
  }
  if (comparePos(start, end) === 0) return null;
  return { start, end };
}

function normalizeTrimmedSelection(document, selection) {
  const bounds = getSelectionBounds(selection);
  if (!bounds) return null;
  let { start, end } = bounds;
  if (end.character === 0 && end.line > start.line) {
    const prevLine = end.line - 1;
    end = new vscode.Position(prevLine, safeLineAt(document, prevLine).text.length);
  }
  return { start, end };
}

function resolveTransformBudget(cfg, sizeFloor) {
  const thinkCfg = resolveThinkingConfig(cfg.get("chatThinking"));
  const rawChatMax = Number(cfg.get("chatMaxTokens"));
  const configuredChatBudget =
    Number.isFinite(rawChatMax) && rawChatMax > 0
      ? rawChatMax
      : thinkCfg.defaultMaxTokens;
  return {
    thinkCfg,
    maxTokens: Math.min(32000, Math.max(configuredChatBudget, sizeFloor)),
  };
}

function getSelectionHintDecoration() {
  if (state.selectionHintDecoration) return state.selectionHintDecoration;
  if (typeof vscode.window.createTextEditorDecorationType !== "function") return null;
  const color = typeof vscode.ThemeColor === "function"
    ? new vscode.ThemeColor("editorCodeLens.foreground")
    : "#88888888";
  state.selectionHintDecoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: false,
    after: {
      color,
      fontStyle: "italic",
      margin: "0 0 0 12px",
    },
  });
  return state.selectionHintDecoration;
}

function getAppliedFlashDecoration() {
  if (state.appliedFlashDecoration) return state.appliedFlashDecoration;
  if (typeof vscode.window.createTextEditorDecorationType !== "function") return null;
  state.appliedFlashDecoration = vscode.window.createTextEditorDecorationType({
    backgroundColor: "rgba(46, 160, 67, 0.16)",
    isWholeLine: true,
  });
  return state.appliedFlashDecoration;
}

function clearSelectionHint(editor) {
  if (state.selectionHintTimer) {
    clearTimeout(state.selectionHintTimer);
    state.selectionHintTimer = null;
  }
  if (state.activeHintTarget &&
      (!editor || !editor.document || !editor.document.uri ||
       editor.document.uri.toString() === state.activeHintTarget.docUri)) {
    state.activeHintTarget = null;
  }
  if (!state.selectionHintDecoration) return;
  const targets = editor
    ? [editor]
    : (Array.isArray(vscode.window.visibleTextEditors)
        ? vscode.window.visibleTextEditors
        : (vscode.window.activeTextEditor ? [vscode.window.activeTextEditor] : []));
  for (const ed of targets) {
    if (ed && typeof ed.setDecorations === "function") {
      try { ed.setDecorations(state.selectionHintDecoration, []); } catch {}
    }
  }
}

function buildSelectionActionMarkdown() {
  if (typeof vscode.MarkdownString !== "function") return null;
  const thinkCfg = resolveThinkingConfig(config().get("chatThinking"));
  const md = new vscode.MarkdownString(
    "[输入要求修改](command:dsAutocomplete.inlineEdit) · " +
    "[优化代码](command:dsAutocomplete.inlineEditOptimize) · " +
    "[找Bug并修复](command:dsAutocomplete.inlineEditFixBugs) · " +
    "[生成注释](command:dsAutocomplete.generateComments) · " +
    "[思考: " + thinkCfg.shortLabel + "](command:dsAutocomplete.switchThinking)"
  );
  md.isTrusted = true;
  return md;
}

function pickVisibleHintLine(editor, curNorm) {
  const selStart = curNorm.start.line;
  const selEnd = curNorm.end.line;
  const activeLine = editor && editor.selection && editor.selection.active
    ? editor.selection.active.line
    : selStart;
  const clampedActive = Math.max(selStart, Math.min(selEnd, activeLine));

  const rawVis = editor && Array.isArray(editor.visibleRanges) && editor.visibleRanges.length > 0
    ? editor.visibleRanges
    : null;
  const visRanges = rawVis
    ? rawVis.filter((vr) => vr && vr.start && vr.end && typeof vr.start.line === "number" && typeof vr.end.line === "number")
    : null;
  if (!visRanges || visRanges.length === 0) return clampedActive;

  let bestVr = null;
  let bestOverlap = 0;
  for (const vr of visRanges) {
    const overlapLines = Math.min(selEnd, vr.end.line) - Math.max(selStart, vr.start.line) + 1;
    if (overlapLines > bestOverlap) {
      bestOverlap = overlapLines;
      bestVr = vr;
    }
  }
  if (!bestVr) {
    let bestDist = Infinity;
    for (const vr of visRanges) {
      const dist = selEnd < vr.start.line
        ? vr.start.line - selEnd
        : (selStart > vr.end.line ? selStart - vr.end.line : 0);
      if (dist < bestDist) {
        bestDist = dist;
        bestVr = vr;
      }
    }
  }

  const pad = (bestVr.end.line - bestVr.start.line >= 4) ? 1 : 0;
  const innerStart = bestVr.start.line + pad;
  const innerEnd = bestVr.end.line - pad;
  const ovStart = Math.max(selStart, innerStart);
  const ovEnd = Math.min(selEnd, innerEnd);

  if (ovStart > ovEnd) {
    return selEnd < bestVr.start.line ? selEnd : selStart;
  }

  if (selEnd - selStart <= 4 && clampedActive >= ovStart && clampedActive <= ovEnd) {
    return clampedActive;
  }

  const center = Math.floor((ovStart + ovEnd) / 2);
  const offsets = [0, -1, 1, -2, 2, -3, 3, -4, 4];
  let firstNonEmpty = null;
  for (const d of offsets) {
    const cand = Math.max(ovStart, Math.min(ovEnd, center + d));
    const txt = safeLineAt(editor.document, cand).text;
    if (txt.trim().length > 0) {
      if (txt.length <= 100) return cand;
      if (firstNonEmpty === null) firstNonEmpty = cand;
    }
  }
  return firstNonEmpty !== null ? firstNonEmpty : center;
}

function scheduleSelectionHint(editor, delayMs = 150) {
  if (state.selectionHintTimer) {
    clearTimeout(state.selectionHintTimer);
    state.selectionHintTimer = null;
  }
  const cfg = config();
  if (cfg.get("selectionHint") === false) { clearSelectionHint(editor); return; }
  if (!editor || !editor.document || isEditorReadonly(editor)) { clearSelectionHint(editor); return; }
  const disabled = cfg.get("disabledLanguages") || [];
  if (disabled.includes(editor.document.languageId)) { clearSelectionHint(editor); return; }
  const norm = normalizeTrimmedSelection(editor.document, editor.selection);
  if (!norm) { clearSelectionHint(editor); return; }
  if (typeof vscode.window.createTextEditorDecorationType !== "function" ||
      typeof editor.setDecorations !== "function") {
    return;
  }
  const waitMs = (typeof delayMs === "number" && Number.isFinite(delayMs) && delayMs >= 0) ? delayMs : 150;
  const docUri = editor.document.uri ? editor.document.uri.toString() : "";
  const docVersion = editor.document.version;
  state.selectionHintTimer = setTimeout(() => {
    state.selectionHintTimer = null;
    const curEditor = vscode.window.activeTextEditor || editor;
    if (!curEditor || !curEditor.document) { clearSelectionHint(editor); return; }
    if (docUri && curEditor.document.uri && curEditor.document.uri.toString() !== docUri) {
      clearSelectionHint(editor);
      return;
    }
    if (curEditor.document.version !== docVersion) return;
    const curCfg = config();
    if (curCfg.get("selectionHint") === false || isEditorReadonly(curEditor)) {
      clearSelectionHint(curEditor);
      return;
    }
    const curDisabled = curCfg.get("disabledLanguages") || [];
    if (curDisabled.includes(curEditor.document.languageId)) {
      clearSelectionHint(curEditor);
      return;
    }
    const curNorm = normalizeTrimmedSelection(curEditor.document, curEditor.selection);
    if (!curNorm) { clearSelectionHint(curEditor); return; }
    const deco = getSelectionHintDecoration();
    if (!deco || typeof curEditor.setDecorations !== "function") return;

    const hintLine = pickVisibleHintLine(curEditor, curNorm);
    const lineLen = safeLineAt(curEditor.document, hintLine).text.length;
    const eolPos = new vscode.Position(hintLine, lineLen);
    const decOpt = {
      range: new vscode.Range(eolPos, eolPos),
      renderOptions: {
        after: {
          contentText: "  AI 修改 (Ctrl+Alt+K) · 右键生成注释",
        },
      },
    };
    if (!state.hoverProviderActive) {
      const md = buildSelectionActionMarkdown();
      if (md) decOpt.hoverMessage = md;
    }
    try {
      curEditor.setDecorations(deco, [decOpt]);
      state.activeHintTarget = {
        docUri: curEditor.document.uri ? curEditor.document.uri.toString() : "",
        line: hintLine,
        character: lineLen,
      };
    } catch {}
  }, waitMs);
}

function refreshSelectionHintIfActive(delayMs = 60) {
  const active = vscode.window.activeTextEditor;
  if (active && config().get("selectionHint") !== false && active.selection && !active.selection.isEmpty) {
    scheduleSelectionHint(active, delayMs);
  }
}

function flashAppliedRange(editor, range) {
  if (state.appliedFlashTimer) {
    clearTimeout(state.appliedFlashTimer);
    state.appliedFlashTimer = null;
  }
  const deco = getAppliedFlashDecoration();
  if (!deco || !editor || typeof editor.setDecorations !== "function") return;
  try {
    editor.setDecorations(deco, [range]);
    state.appliedFlashTimer = setTimeout(() => {
      state.appliedFlashTimer = null;
      try { editor.setDecorations(deco, []); } catch {}
    }, 900);
  } catch {}
}

const activeTransformCounts = new Map();

function acquireActiveTransformEditor(docUri) {
  if (!docUri || !state.activeTransformEditors) return () => {};
  const prev = state.activeTransformEditors.has(docUri) ? (activeTransformCounts.get(docUri) || 1) : 0;
  activeTransformCounts.set(docUri, prev + 1);
  state.activeTransformEditors.add(docUri);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (!state.activeTransformEditors.has(docUri)) {
      activeTransformCounts.delete(docUri);
      return;
    }
    const next = (activeTransformCounts.get(docUri) || 1) - 1;
    if (next <= 0) {
      activeTransformCounts.delete(docUri);
      state.activeTransformEditors.delete(docUri);
    } else {
      activeTransformCounts.set(docUri, next);
    }
  };
}

async function withProgressHelper(title, task) {
  if (typeof vscode.window.withProgress === "function") {
    const location = (vscode.ProgressLocation && vscode.ProgressLocation.Notification) || 15;
    return vscode.window.withProgress(
      { location, title, cancellable: true },
      (progress, token) => task(token, progress)
    );
  }
  return task(null, null);
}

/**
 * Throttles streamed progress reporting (>=120ms) for inline edit and comment generation
 * without causing UI notification flicker, safely ignoring absent/mocked progress objects.
 */
function createTransformProgressReporter(progress) {
  if (!progress || typeof progress.report !== "function") return undefined;
  let lastReportAt = 0;
  let hasReported = false;
  return ({ ttftMs, chars } = {}) => {
    const now = Date.now();
    const charCount = typeof chars === "number" && Number.isFinite(chars) ? chars : 0;
    if (hasReported && now - lastReportAt < 120) return;
    hasReported = true;
    lastReportAt = now;
    const msg = typeof ttftMs === "number" && Number.isFinite(ttftMs)
      ? `首字 ${Math.round(ttftMs)}ms · 已生成 ${charCount} 字符...`
      : `已生成 ${charCount} 字符...`;
    try {
      progress.report({ message: msg });
    } catch {}
  };
}

function isTransformCommentLine(trimmed) {
  return (
    trimmed.startsWith("//") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("--") ||
    trimmed.startsWith('"""') ||
    trimmed.startsWith("'''")
  );
}

function cleanTransformOutput(raw, document, editRange, selectedText, isBlockSelection) {
  const docLang = document && document.languageId ? document.languageId : "";
  let out = stripTransformLeakage(raw, docLang)
    .replace(/\r\n?/g, "\n")
    .replace(RE_DSML_TAIL, "")
    .replace(RE_CURSOR_TAG, "")
    .replace(RE_FIM_END, "")
    .replace(RE_FIM_BEGIN, "")
    .replace(RE_FIM_HOLE, "")
    .replace(RE_EOS, "")
    .replace(RE_EOF, "");

  const stripWrapperTags = (s) =>
    s
      .replace(/^\s*<\/?(?:SELECTED_CODE|TARGET_CODE)>\s*\n?/i, "")
      .replace(/\n?\s*<\/(?:SELECTED_CODE|TARGET_CODE)>\s*$/i, "");

  out = stripWrapperTags(out);

  const trimmedForFence = out.trim();
  const singleFence = trimmedForFence.match(/^```[^\n]*\n([\s\S]*?)\n?```$/);
  if (singleFence) {
    out = singleFence[1];
  } else {
    const lines = out.split("\n");
    while (lines.length && /^\s*```[A-Za-z0-9_+-]*\s*$/.test(lines[0])) lines.shift();
    while (lines.length && /^\s*```\s*$/.test(lines[lines.length - 1])) lines.pop();
    if (!document || document.languageId !== "markdown") {
      out = lines.filter((l) => !/^\s*```[A-Za-z0-9_+-]*\s*$/.test(l)).join("\n");
    } else {
      out = lines.join("\n");
    }
  }

  out = stripWrapperTags(out);

  const selNorm = String(selectedText || "").replace(/\r\n?/g, "\n");
  if (!selNorm.startsWith("\n")) out = out.replace(/^\n+/, "");
  if (!selNorm.endsWith("\n")) out = out.replace(/\n+$/, "");

  if (!isBlockSelection && document && editRange && editRange.end) {
    const afterOnLine = safeLineAt(document, editRange.end.line).text.slice(editRange.end.character);
    if (afterOnLine.trim().length > 0 && out.trim()) {
      const outLines = out.split("\n");
      const lastIdx = outLines.length - 1;
      outLines[lastIdx] = stripTrailingLineComment(outLines[lastIdx], document.languageId);
      out = outLines.join("\n").trimEnd();
    }
  }

  if (isBlockSelection && out.trim()) {
    const selLines = selNorm.split("\n");
    const origFirstLine = selLines.find((l) => l.trim().length > 0) || "";
    const origIndent = (origFirstLine.match(/^[ \t]*/) || [""])[0];
    const origFirstTrim = origFirstLine.trim();

    const outLines = out.split("\n");
    const outFirstIdx = outLines.findIndex((l) => l.trim().length > 0);
    if (origIndent && outFirstIdx >= 0) {
      const outIndent = (outLines[outFirstIdx].match(/^[ \t]*/) || [""])[0];
      const nonEmptyIdxs = [];
      for (let k = 0; k < outLines.length; k++) {
        if (outLines[k].trim().length > 0) nonEmptyIdxs.push(k);
      }
      if (outIndent === "") {
        const matchIdx = origFirstTrim
          ? nonEmptyIdxs.find((idx) => idx > outFirstIdx && outLines[idx].trim() === origFirstTrim && outLines[idx].startsWith(origIndent))
          : -1;
        const onlyLeadingCommentsBeforeMatch =
          matchIdx !== undefined &&
          matchIdx > outFirstIdx &&
          nonEmptyIdxs.filter((idx) => idx < matchIdx).every((idx) => isTransformCommentLine(outLines[idx].trim()));

        if (onlyLeadingCommentsBeforeMatch) {
          for (const idx of nonEmptyIdxs) {
            if (idx < matchIdx && !outLines[idx].startsWith(origIndent)) {
              outLines[idx] = origIndent + outLines[idx];
            }
          }
        } else {
          for (const idx of nonEmptyIdxs) {
            outLines[idx] = origIndent + outLines[idx];
          }
        }
        out = outLines.join("\n");
      } else if (
        outIndent.startsWith(origIndent + origIndent) &&
        nonEmptyIdxs.every((idx) => outLines[idx].startsWith(origIndent))
      ) {
        for (const idx of nonEmptyIdxs) {
          outLines[idx] = outLines[idx].slice(origIndent.length);
        }
        out = outLines.join("\n");
      }
    }
  }

  const isCrlf =
    document && (
      document.eol === "\r\n" ||
      (vscode.EndOfLine && document.eol === vscode.EndOfLine.CRLF) ||
      (typeof document.getText === "function" && document.getText().includes("\r\n"))
    );
  if (isCrlf) {
    out = out.replace(/\n/g, "\r\n");
  }
  return out;
}

async function promptInlineEditInstruction() {
  const placeholder = "输入修改要求（例如：优化这段代码 / 找出并修复 bug / 补充边界检查）";
  if (typeof vscode.window.createQuickPick === "function") {
    const presetItems = [
      { label: "优化这段代码", description: "提升可读性与性能，保持行为不变" },
      { label: "找出这段代码里的 Bug 并修复", description: "定位潜在缺陷并直接修复" },
      { label: "重构并简化逻辑", description: "减少冗余与嵌套，保持接口兼容" },
      { label: "补充边界校验与异常处理", description: "防御空值、越界与异常情况" },
    ];
    return new Promise((resolve) => {
      const qp = vscode.window.createQuickPick();
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        try { qp.hide(); } catch {}
        try { qp.dispose(); } catch {}
        resolve(val && String(val).trim() ? String(val).trim() : null);
      };
      qp.title = "DS: AI 修改选中代码";
      qp.placeholder = placeholder;
      qp.ignoreFocusOut = true;
      qp.items = presetItems;
      if (typeof qp.onDidChangeValue === "function") {
        qp.onDidChangeValue((val) => {
          if (val && val.trim()) {
            const customItem = { label: "执行要求: " + val, _custom: val, alwaysShow: true };
            qp.items = [customItem, ...presetItems];
            qp.activeItems = [customItem];
          } else {
            qp.items = presetItems;
          }
        });
      }
      if (typeof qp.onDidAccept === "function") {
        qp.onDidAccept(() => {
          const picked = (qp.selectedItems && qp.selectedItems[0]) || (qp.activeItems && qp.activeItems[0]);
          if (picked && picked._custom !== undefined) done(picked._custom);
          else if (qp.value && qp.value.trim()) done(qp.value);
          else if (picked) done(picked.label);
          else done(null);
        });
      }
      if (typeof qp.onDidHide === "function") {
        qp.onDidHide(() => done(null));
      }
      qp.show();
    });
  }
  if (typeof vscode.window.showInputBox === "function") {
    const val = await vscode.window.showInputBox({
      prompt: "DS: AI 修改选中代码",
      placeHolder: placeholder,
      ignoreFocusOut: true,
    });
    return val && val.trim() ? val.trim() : null;
  }
  return null;
}

async function applyTransformEdit(editor, targetRange, originalText, finalCode, successStatus, conflictMsg) {
  const document = editor.document;
  if (document.getText(targetRange) !== originalText) {
    updateStatusBarModel();
    vscode.window.showWarningMessage(conflictMsg);
    return false;
  }

  state.lastSuggestion = null;
  state.ghostAnchor = null;
  state.pendingNextEdit = null;
  state.pendingRemainder = null;

  if (finalCode === originalText) {
    clearSelectionHint(editor);
    showStatus("DS: 代码无需修改（输出与原文一致）", "$(check)", 4000);
    return false;
  }

  state.partialAcceptInFlight = true;
  let applied = false;
  try {
    applied = await editor.edit((eb) => eb.replace(targetRange, finalCode));
  } finally {
    state.partialAcceptInFlight = false;
  }

  if (applied) {
    try {
      recordTransformDiff(document, targetRange, originalText, finalCode);
    } catch {}
    const lineCount = finalCode.replace(/\r\n?/g, "\n").split("\n").length;
    const flashEndLine = targetRange.start.line + lineCount - 1;
    const flashRange = new vscode.Range(
      new vscode.Position(targetRange.start.line, 0),
      new vscode.Position(flashEndLine, safeLineAt(document, flashEndLine).text.length)
    );
    flashAppliedRange(editor, flashRange);
    clearSelectionHint(editor);
    showStatus(successStatus, "$(check)", 4000);
    return true;
  }
  updateStatusBarModel();
  return false;
}

async function executeInlineEdit(editor, editRange, selectedText, instruction, isBlockSelection, hasTrailingCodeOnLine) {
  const document = editor.document;
  const cfg = config();
  if (!getApiKey()) {
    flashError("DS: 未配置 API key");
    showMissingApiKeyWarning();
    return;
  }

  const fullText = document.getText();
  const startOff = document.offsetAt(editRange.start);
  const endOff = document.offsetAt(editRange.end);
  const prefixCtx = fullText.slice(Math.max(0, startOff - 6000), startOff).replace(/\r\n?/g, "\n");
  const suffixCtx = fullText.slice(endOff, endOff + 3000).replace(/\r\n?/g, "\n");
  const selectedNorm = selectedText.replace(/\r\n?/g, "\n");
  const fileName = document.uri && document.uri.fsPath
    ? path.basename(document.uri.fsPath)
    : (document.uri ? document.uri.toString().split("/").pop() : "untitled");
  const lang = document.languageId || "";

  const systemMsg =
    "You are an in-place code editor (NOT a chat assistant). " +
    "Replace ONLY the code inside <SELECTED_CODE>...</SELECTED_CODE> according to the user's instruction.\n" +
    "Rules:\n" +
    "1. Output ONLY the replacement code for <SELECTED_CODE> — NO markdown code fences (```), NO explanations, NO preamble or trailing chatter, NO XML tags.\n" +
    "2. Preserve the original outer/base indentation and surrounding code conventions.\n" +
    "3. Do NOT repeat prefix or suffix code outside <SELECTED_CODE>.\n" +
    (isBlockSelection
      ? "4. If asked to optimize or fix bugs, apply all fixes directly in code and add concise inline comments explaining key fixes.\n"
      : "4. SUB-LINE / EXPRESSION MODE: Output ONLY a valid inline expression/fragment matching the selection boundaries. STRICTLY FORBID adding any `//`, `/*`, or `#` comments (even if asked to explain/comment)" +
        (hasTrailingCodeOnLine ? " — there is code after the selection on the same line, so any line comment would comment out the rest of the line!" : ".") + "\n") +
    "5. If <SELECTED_CODE> does not include the file's import section, do NOT introduce unqualified external types, classes, or symbols (such as Java Set/HashSet/Collectors) that are not already imported in the preceding context — either reuse existing imported types or use fully-qualified names (e.g. java.util.HashSet).";

  const userMsg =
    `语言: ${lang}\n` +
    `文件: ${fileName}\n` +
    `模式: ${isBlockSelection ? "代码块替换（保持原有外层缩进）" : "行内片段替换（只输出替换该片段的表达式/文本）"}\n\n` +
    (prefixCtx ? `上文代码(仅供参考，不要重复输出):\n${prefixCtx}\n\n` : "") +
    `<SELECTED_CODE>\n${selectedNorm}\n</SELECTED_CODE>\n\n` +
    (suffixCtx ? `下文代码(仅供参考，不要重复输出):\n${suffixCtx}\n\n` : "") +
    `修改要求:\n${instruction}\n\n` +
    `只输出替换 <SELECTED_CODE> 的最终代码:`;

  const { thinkCfg, maxTokens } = resolveTransformBudget(cfg, Math.ceil(selectedText.length / 2) + 4000);
  const reqOpts = {
    channel: "command",
    disableStop: true,
    maxTokens,
    timeoutMs: Math.max(cfg.get("requestTimeoutMs") || 12000, thinkCfg.minTimeoutMs, 45000),
  };

  const docUri = document.uri && typeof document.uri.toString === "function" ? document.uri.toString() : "";
  if (docUri) clearInlinePreview(docUri);
  const releaseActiveTransform = acquireActiveTransformEditor(docUri);
  showStatus("DS: AI 修改中…", "$(sync~spin)");
  try {
    const raw = await withProgressHelper("DS: AI 正在修改选中代码…", (token, progress) =>
      requestChat(systemMsg, userMsg, token, {
        ...reqOpts,
        onProgress: createTransformProgressReporter(progress),
        progressThrottleMs: 120,
      })
    );
    if (raw === null) {
      updateStatusBarModel();
      return;
    }
    if (!raw || !raw.trim()) {
      showStatus("DS: 空响应", "$(warning)", 4000);
      return;
    }

    const finalCode = cleanTransformOutput(raw, document, editRange, selectedText, isBlockSelection);
    if (!finalCode || !finalCode.trim()) {
      showStatus("DS: 模型返回为空，未修改", "$(warning)", 4000);
      return;
    }

    const successStatus = "DS: 已完成代码修改 (Ctrl+Z 可撤销)";
    const conflictMsg = "DS: 选中代码在生成期间已发生修改，已取消替换以免覆盖新编辑";

    if (finalCode !== selectedText && isInlinePreviewSupported(cfg)) {
      clearSelectionHint(editor);
      showInlineDiffPreview({
        editor,
        targetRange: editRange,
        originalText: selectedText,
        proposedText: finalCode,
        successStatus,
        conflictMsg,
        retryFn: async () => {
          if (!editor || !editor.document || isEditorReadonly(editor)) return;
          if (editor.document.getText(editRange) !== selectedText) {
            vscode.window.showWarningMessage(
              "DS: 选中代码在预览期间已发生修改，已取消重试以免覆盖新编辑"
            );
            return;
          }
          await executeInlineEdit(
            editor,
            editRange,
            selectedText,
            instruction,
            isBlockSelection,
            hasTrailingCodeOnLine
          );
        },
        onAfterApply: (appliedEditor, flashRange, appliedText) => {
          try {
            recordTransformDiff(
              appliedEditor.document,
              editRange,
              selectedText,
              typeof appliedText === "string" ? appliedText : finalCode
            );
          } catch {}
          flashAppliedRange(appliedEditor, flashRange);
          clearSelectionHint(appliedEditor);
        },
      });
      return;
    }

    await applyTransformEdit(
      editor,
      editRange,
      selectedText,
      finalCode,
      successStatus,
      conflictMsg
    );
  } catch (e) {
    updateStatusBarModel();
    flashError("DS: 修改失败 " + String(e.message).slice(0, 40));
  } finally {
    releaseActiveTransform();
  }
}

async function inlineEditCommand(presetInstruction) {
  const editor = vscode.window.activeTextEditor;
  if (!editor || !editor.document) {
    vscode.window.showInformationMessage("DS: 请先选中需要修改的代码片段");
    return;
  }
  if (isEditorReadonly(editor)) {
    vscode.window.showInformationMessage("DS: 当前文档为只读，无法修改");
    return;
  }
  const document = editor.document;
  const norm = normalizeTrimmedSelection(document, editor.selection);
  if (!norm) {
    vscode.window.showInformationMessage("DS: 请先选中需要修改的代码片段");
    return;
  }

  const { start, end } = norm;
  const startLineBefore = safeLineAt(document, start.line).text.slice(0, start.character);
  const endLineAfter = safeLineAt(document, end.line).text.slice(end.character);
  const isBlockSelection =
    start.line !== end.line ||
    (startLineBefore.trim() === "" && endLineAfter.trim() === "");

  const editRange = isBlockSelection
    ? new vscode.Range(
        new vscode.Position(start.line, 0),
        new vscode.Position(end.line, safeLineAt(document, end.line).text.length)
      )
    : new vscode.Range(start, end);

  const selectedText = document.getText(editRange);
  if (!selectedText || !selectedText.trim()) {
    vscode.window.showInformationMessage("DS: 请先选中需要修改的代码片段");
    return;
  }

  const rawInstruction = (typeof presetInstruction === "string" && presetInstruction.trim())
    ? presetInstruction.trim()
    : await promptInlineEditInstruction();
  if (!rawInstruction) return;
  const instruction = !isBlockSelection
    ? rawInstruction.replace(/[，,]?\s*在关键修复处添加简明行内注释说明/g, "")
    : rawInstruction;

  const hasTrailingCodeOnLine = !isBlockSelection && endLineAfter.trim().length > 0;
  await executeInlineEdit(editor, editRange, selectedText, instruction, isBlockSelection, hasTrailingCodeOnLine);
}

function commentStyleFor(languageId, convention = "zh") {
  const lang = String(languageId || "").toLowerCase();
  if (convention === "en") {
    const plainDocRuleEn =
      "Write concise, idiomatic plain-English documentation comments (1-3 lines for simple types/methods; include @param / @return / @throws ONLY when parameters, non-void return values, or thrown exceptions exist)." +
      "STRICTLY FORBID any HTML tags (<p>, </p>, <br>, <ul>, <li>, <code>) or Javadoc inline tags ({@link}, {@code}, {@literal}) — mention type or method names directly in plain English prose (e.g., \"Fly interface\", \"fly()\", never \"{@link Fly}\" or \"{@code fly()}\")." +
      "Skip declarations that already have clear, adequate documentation instead of stacking duplicate comments; if a brief redundant // comment sits immediately above a declaration, merge it cleanly into a single /** ... */ doc comment.";
    if (lang === "java") {
      return "Java style: Use /** ... */ English Javadoc on classes/interfaces/enums/methods/constructors/key fields, and concise // English inline comments in complex branches." + plainDocRuleEn;
    }
    if (lang === "javascript" || lang === "typescript" || lang === "javascriptreact" || lang === "typescriptreact") {
      return "JS/TS style: Use /** ... */ English JSDoc on functions/classes/methods/exported interfaces, and concise // English inline comments on key logic." + plainDocRuleEn;
    }
    if (lang === "python") {
      return 'Python style: For whole-file comments place a module """...""" docstring at the very top before imports (right after shebang/encoding declaration if present, per PEP 257); use """...""" English docstrings on classes/functions/methods (documenting parameters and return values) and concise # English inline comments in complex branches. Do NOT duplicate existing docstrings.';
    }
    if (lang === "go") {
      return "Go style: Use standard // IdentifierName ... English doc comments above types/functions/methods, and concise // English inline comments on key logic. Do NOT duplicate existing doc comments.";
    }
    if (lang === "rust") {
      return "Rust style: Use /// English doc comments above structs/enums/traits/functions/methods, and concise // English inline comments on key logic. Do NOT duplicate existing doc comments.";
    }
    if (lang === "csharp") {
      return "C# style: Use /// <summary>...</summary> English XML doc comments above types/methods, and concise // English inline comments on key logic. Do NOT duplicate existing doc comments.";
    }
    if (C_FAMILY_LANGS.has(lang)) {
      return "Style: Use /** ... */ or /// English doc comments above types/functions/methods, and concise // English inline comments in complex branches." + plainDocRuleEn;
    }
    if (DASH_COMMENT_LANGS.has(lang)) {
      return "Style: Use -- English comments to explain modules, functions, and key logic without duplicating existing comments.";
    }
    if (lang === "html" || lang === "xml" || lang === "svg" || lang === "vue") {
      return "Style: Use <!-- ... --> English comments to explain main structures and sections without duplicating existing comments.";
    }
    return `Style: Use ${commentPrefix(lang)} English comments to explain main definitions and key logic without duplicating existing comments.`;
  }

  const plainDocRule =
    "使用简洁自然的纯文本中文说明(简单类/方法 1-3 行即可; 仅在确实存在参数、非 void 返回值或抛出异常时才写 @param / @return / @throws)。" +
    "严禁使用任何 HTML 标签(<p>、</p>、<br>、<ul>、<li>、<code>)或 Javadoc 内联标签({@link}、{@code}、{@literal}), 直接在中文叙述中写出类型或方法名(如“Fly 接口”、“fly()”, 不要写“{@link Fly}”、“{@code fly()}”)。" +
    "若类/方法/字段上方已有清晰完整的文档注释，请勿重复叠加冗余注释；若方法/字段/类型上方紧邻已有简短 // 注释(如“// 抽象方法”), 请将其语义合并进单个 /** ... */ 文档注释中, 不要保留冗余的 // + /** ... */ 堆叠注释。";
  if (lang === "java") {
    return "Java 规范: 类/接口/枚举/方法/构造器/关键字段使用 /** ... */ 中文 Javadoc, 复杂分支内使用简明 // 中文行内注释。" + plainDocRule;
  }
  if (lang === "javascript" || lang === "typescript" || lang === "javascriptreact" || lang === "typescriptreact") {
    return "JS/TS 规范: 函数/类/方法/导出接口使用 /** ... */ 中文 JSDoc, 关键逻辑处使用简明 // 中文行内注释。" + plainDocRule;
  }
  if (lang === "python") {
    return 'Python 规范: 全文件注释时将模块 """...""" docstring 放在文件最顶部 import 语句之前(如有 shebang/编码声明则紧跟其后，符合 PEP 257); 类/函数/方法使用 """...""" 中文 docstring(写清参数与返回值), 复杂分支内使用简明 # 中文行内注释；已有清晰 docstring 的定义不要重复添加';
  }
  if (lang === "go") {
    return "Go 规范: 类型/函数/方法上方使用标准 // 标识符名称 ... 中文文档注释, 关键逻辑处使用简明 // 中文行内注释；已有清晰文档注释的定义不要重复添加";
  }
  if (lang === "rust") {
    return "Rust 规范: 结构体/枚举/Trait/函数/方法上方使用 /// 中文文档注释, 关键逻辑处使用简明 // 中文行内注释；已有清晰文档注释的定义不要重复添加";
  }
  if (lang === "csharp") {
    return "C# 规范: 类型/方法上方使用 /// <summary>...</summary> 中文 XML 文档注释, 关键逻辑处使用简明 // 中文行内注释；已有清晰文档注释的定义不要重复添加";
  }
  if (C_FAMILY_LANGS.has(lang)) {
    return "规范: 类型/函数/方法上方使用 /** ... */ 或 /// 中文文档注释, 复杂分支内使用简明 // 中文行内注释。" + plainDocRule;
  }
  if (DASH_COMMENT_LANGS.has(lang)) {
    return "规范: 使用 -- 中文注释说明模块、函数与关键逻辑，已有清晰注释处不要重复添加";
  }
  if (lang === "html" || lang === "xml" || lang === "svg" || lang === "vue") {
    return "规范: 使用 <!-- ... --> 中文注释说明主要结构与模块，已有清晰注释处不要重复添加";
  }
  return `规范: 使用 ${commentPrefix(lang)} 中文注释说明主要定义与关键逻辑，已有清晰注释处不要重复添加`;
}

async function runCommentGeneration(editor, targetRange, isWholeFile) {
  const document = editor.document;
  const targetText = document.getText(targetRange);
  if (!targetText || !targetText.trim()) {
    vscode.window.showInformationMessage(
      isWholeFile ? "DS: 当前文件为空，无需生成注释" : "DS: 请先选中需要生成注释的代码"
    );
    return;
  }

  const cfg = config();
  if (!getApiKey()) {
    flashError("DS: 未配置 API key");
    showMissingApiKeyWarning();
    return;
  }

  const lang = document.languageId || "";
  const fileName = document.uri && document.uri.fsPath
    ? path.basename(document.uri.fsPath)
    : (document.uri ? document.uri.toString().split("/").pop() : "untitled");
  const fullText = document.getText();
  const convention = detectFileCommentConvention(fullText, lang);
  const styleDesc = commentStyleFor(lang, convention);
  const startOff = document.offsetAt(targetRange.start);
  const endOff = document.offsetAt(targetRange.end);
  const prefixCtx = !isWholeFile
    ? fullText.slice(Math.max(0, startOff - 4000), startOff).replace(/\r\n?/g, "\n")
    : "";
  const suffixCtx = !isWholeFile
    ? fullText.slice(endOff, endOff + 2000).replace(/\r\n?/g, "\n")
    : "";
  const targetNorm = targetText.replace(/\r\n?/g, "\n");

  const systemMsg = convention === "en"
    ? "You are an automated code documentation & commenting tool (NOT a chat assistant or refactorer).\n" +
      "Your ONLY job is to add clear, concise English doc comments and inline comments to <TARGET_CODE> matching the existing English codebase style.\n" +
      "STRICT INVARIANTS:\n" +
      "1. ONLY add, enrich, or consolidate comments (skip declarations that already have clear, adequate documentation instead of adding duplicate comments; you may merge a brief redundant `//` comment immediately above a declaration into a single clean doc comment rather than leaving stacked `//` + `/** ... */` clutter). NEVER delete, modify, rename, reorder, simplify, or abbreviate ANY existing executable code, imports, packages, annotations/decorators, signatures, literals, or statements.\n" +
      "2. NEVER output omission placeholders such as `...`, `// ... rest of code`, `// ... existing code`, `/* ... */`, `# ... omitted`. Output the COMPLETE <TARGET_CODE> with comments added.\n" +
      "3. Output ONLY the resulting code — NO markdown code fences (```), NO explanations, NO XML tags.\n" +
      "4. Write concise plain-English `/** ... */` doc comments (1-3 lines for simple types/methods; include @param/@return/@throws ONLY when applicable). STRICTLY FORBID HTML tags (`<p>`, `</p>`, `<br>`, `<ul>`, `<li>`, `<code>`) and Javadoc inline tags (`{@link}`, `{@code}`, `{@literal}`) inside `/** ... */` doc comments — write plain type/method names directly in prose.\n" +
      "5. Preserve the original indentation and code lines faithfully."
    : "You are an automated code documentation & commenting tool (NOT a chat assistant or refactorer).\n" +
      "Your ONLY job is to add clear, concise Chinese doc comments and inline comments to <TARGET_CODE>.\n" +
      "STRICT INVARIANTS:\n" +
      "1. ONLY add, enrich, or consolidate comments (skip declarations that already have clear, adequate doc comments instead of adding duplicate comments; you may merge a brief redundant `//` comment immediately above a declaration into a single clean doc comment rather than leaving stacked `//` + `/** ... */` clutter). NEVER delete, modify, rename, reorder, simplify, or abbreviate ANY existing executable code, imports, packages, annotations/decorators, signatures, literals, or statements.\n" +
      "2. NEVER output omission placeholders such as `...`, `// ... 其余代码`, `// ... existing code`, `/* ... */`, `# ... 省略`. Output the COMPLETE <TARGET_CODE> with comments added.\n" +
      "3. Output ONLY the resulting code — NO markdown code fences (```), NO explanations, NO XML tags.\n" +
      "4. Write concise plain-Chinese `/** ... */` doc comments (1-3 lines for simple types/methods; include @param/@return/@throws ONLY when applicable). STRICTLY FORBID HTML tags (`<p>`, `</p>`, `<br>`, `<ul>`, `<li>`, `<code>`) and Javadoc inline tags (`{@link}`, `{@code}`, `{@literal}`) inside `/** ... */` doc comments — write plain type/method names directly in prose.\n" +
      "5. Preserve the original indentation and code lines faithfully.";

  const userMsg = convention === "en"
    ? `Language: ${lang}\n` +
      `File: ${fileName}\n` +
      `Scope: ${isWholeFile ? "whole file" : "selected code block"}\n` +
      `Comment style: ${styleDesc}\n\n` +
      (prefixCtx ? `Preceding context (reference only, do not repeat):\n${prefixCtx}\n\n` : "") +
      `<TARGET_CODE>\n${targetNorm}\n</TARGET_CODE>\n\n` +
      (suffixCtx ? `Following context (reference only, do not repeat):\n${suffixCtx}\n\n` : "") +
      `Add idiomatic English doc comments and concise inline comments to <TARGET_CODE> without duplicating existing doc comments, outputting all original code and executable statements intact:`
    : `语言: ${lang}\n` +
      `文件: ${fileName}\n` +
      `范围: ${isWholeFile ? "整个文件" : "选中代码块"}\n` +
      `注释风格: ${styleDesc}\n\n` +
      (prefixCtx ? `上文代码(仅供参考，不要重复输出):\n${prefixCtx}\n\n` : "") +
      `<TARGET_CODE>\n${targetNorm}\n</TARGET_CODE>\n\n` +
      (suffixCtx ? `下文代码(仅供参考，不要重复输出):\n${suffixCtx}\n\n` : "") +
      `请为 <TARGET_CODE> 添加符合语言规范的中文文档注释与关键逻辑行内注释（已有清晰文档注释处请勿重复堆叠），完整输出所有原有代码并保留全部可执行语句:`;

  const { thinkCfg, maxTokens } = resolveTransformBudget(cfg, Math.ceil(targetText.length * 0.8) + 4000);
  const reqOpts = {
    channel: "command",
    disableStop: true,
    maxTokens,
    timeoutMs: Math.max(cfg.get("requestTimeoutMs") || 12000, thinkCfg.minTimeoutMs, 60000),
  };

  const docUri = document.uri && typeof document.uri.toString === "function" ? document.uri.toString() : "";
  if (docUri) clearInlinePreview(docUri);
  const releaseActiveTransform = acquireActiveTransformEditor(docUri);
  showStatus("DS: AI 生成注释中…", "$(sync~spin)");
  try {
    const raw = await withProgressHelper(
      isWholeFile ? "DS: 正在为当前文件生成注释…" : "DS: 正在为选中代码生成注释…",
      (token, progress) =>
        requestChat(systemMsg, userMsg, token, {
          ...reqOpts,
          onProgress: createTransformProgressReporter(progress),
          progressThrottleMs: 120,
        })
    );
    if (raw === null) {
      updateStatusBarModel();
      return;
    }
    if (!raw || !raw.trim()) {
      showStatus("DS: 空响应", "$(warning)", 4000);
      return;
    }

    let finalCode = cleanTransformOutput(raw, document, targetRange, targetText, true);
    if (C_FAMILY_LANGS.has(lang.toLowerCase())) {
      finalCode = stripDocCommentTags(finalCode, lang);
    }
    const check = verifyCodePreserved(targetText, finalCode, lang);
    if (!check.ok) {
      showStatus("DS: 已取消替换（疑似删改原代码）", "$(warning)", 5000);
      vscode.window.showWarningMessage(
        "DS: 为保护代码安全已取消替换（模型输出疑似删改或截断了原有代码）"
      );
      return;
    }

    const successStatus = "DS: 已生成注释 (Ctrl+Z 可撤销)";
    const conflictMsg = "DS: 文档在生成注释期间已修改，已取消替换以免覆盖新编辑";

    if (finalCode !== targetText && isInlinePreviewSupported(cfg)) {
      clearSelectionHint(editor);
      showInlineDiffPreview({
        editor,
        targetRange,
        originalText: targetText,
        proposedText: finalCode,
        successStatus,
        conflictMsg,
        retryFn: async () => {
          if (!editor || !editor.document || isEditorReadonly(editor)) return;
          const curDoc = editor.document;
          const nextRange = isWholeFile
            ? new vscode.Range(new vscode.Position(0, 0), curDoc.positionAt(curDoc.getText().length))
            : targetRange;
          if (!isWholeFile && curDoc.getText(targetRange) !== targetText) {
            vscode.window.showWarningMessage(
              "DS: 文档在预览期间已修改，已取消重试以免覆盖新编辑"
            );
            return;
          }
          await runCommentGeneration(editor, nextRange, isWholeFile);
        },
        onAfterApply: (appliedEditor, flashRange, appliedText) => {
          try {
            recordTransformDiff(
              appliedEditor.document,
              targetRange,
              targetText,
              typeof appliedText === "string" ? appliedText : finalCode
            );
          } catch {}
          flashAppliedRange(appliedEditor, flashRange);
          clearSelectionHint(appliedEditor);
        },
      });
      return;
    }

    await applyTransformEdit(
      editor,
      targetRange,
      targetText,
      finalCode,
      successStatus,
      conflictMsg
    );
  } catch (e) {
    updateStatusBarModel();
    flashError("DS: 生成注释失败 " + String(e.message).slice(0, 40));
  } finally {
    releaseActiveTransform();
  }
}

async function generateCommentsCommand() {
  const editor = vscode.window.activeTextEditor;
  if (!editor || !editor.document) {
    vscode.window.showInformationMessage("DS: 请先打开需要生成注释的代码文件");
    return;
  }
  if (isEditorReadonly(editor)) {
    vscode.window.showInformationMessage("DS: 当前文档为只读，无法生成注释");
    return;
  }
  const document = editor.document;
  const norm = normalizeTrimmedSelection(document, editor.selection);
  if (!norm) {
    await generateFileCommentsCommand();
    return;
  }
  const targetRange = new vscode.Range(
    new vscode.Position(norm.start.line, 0),
    new vscode.Position(norm.end.line, safeLineAt(document, norm.end.line).text.length)
  );
  await runCommentGeneration(editor, targetRange, false);
}

async function generateFileCommentsCommand() {
  const editor = vscode.window.activeTextEditor;
  if (!editor || !editor.document) {
    vscode.window.showInformationMessage("DS: 请先打开需要生成注释的代码文件");
    return;
  }
  if (isEditorReadonly(editor)) {
    vscode.window.showInformationMessage("DS: 当前文档为只读，无法生成注释");
    return;
  }
  const document = editor.document;
  const full = document.getText();
  if (!full || !full.trim()) {
    vscode.window.showInformationMessage("DS: 当前文件为空，无需生成注释");
    return;
  }
  if (full.length > 30000) {
    const choice = await vscode.window.showWarningMessage(
      `DS: 当前文件较大（${full.length} 字符），生成全文件注释耗时较长且消耗较多 token，是否继续？`,
      "继续生成",
      "取消"
    );
    if (choice !== "继续生成") return;
  }
  const targetRange = new vscode.Range(new vscode.Position(0, 0), document.positionAt(full.length));
  await runCommentGeneration(editor, targetRange, true);
}

function registerInlineTransformFeatures(context, selectors) {
  state.refreshSelectionHintIfActive = refreshSelectionHintIfActive;

  let codeActionProvider = null;
  let actionMeta = null;
  if (typeof vscode.languages.registerCodeActionsProvider === "function") {
    codeActionProvider = {
      provideCodeActions(document, range) {
        const rangeEmpty =
          !range ||
          range.isEmpty === true ||
          (range.start && range.end && comparePos(range.start, range.end) === 0);
        if (rangeEmpty) return [];
        const editor = vscode.window.activeTextEditor;
        if (editor && editor.document && isEditorReadonly(editor) &&
            editor.document.uri && document.uri &&
            editor.document.uri.toString() === document.uri.toString()) {
          return [];
        }
        const disabled = config().get("disabledLanguages") || [];
        if (disabled.includes(document.languageId)) return [];

        const refactorKind = vscode.CodeActionKind && (vscode.CodeActionKind.RefactorRewrite || vscode.CodeActionKind.Refactor);
        const quickFixKind = vscode.CodeActionKind && vscode.CodeActionKind.QuickFix;
        const defs = [
          { title: "DS: AI 修改选中代码…", command: "dsAutocomplete.inlineEdit", kind: refactorKind },
          { title: "DS: 优化选中代码", command: "dsAutocomplete.inlineEditOptimize", kind: refactorKind },
          { title: "DS: 找出并修复选中代码 Bug", command: "dsAutocomplete.inlineEditFixBugs", kind: quickFixKind },
          { title: "DS: 为选中代码生成注释", command: "dsAutocomplete.generateComments", kind: refactorKind },
        ];
        return defs.map((d) => {
          if (typeof vscode.CodeAction === "function") {
            const action = new vscode.CodeAction(d.title, d.kind);
            action.command = { command: d.command, title: d.title };
            return action;
          }
          return {
            title: d.title,
            kind: d.kind,
            command: { command: d.command, title: d.title },
          };
        });
      },
    };
    actionMeta = vscode.CodeActionKind
      ? { providedCodeActionKinds: [vscode.CodeActionKind.RefactorRewrite || vscode.CodeActionKind.Refactor, vscode.CodeActionKind.QuickFix].filter(Boolean) }
      : undefined;
  }

  let hoverProvider = null;
  if (typeof vscode.languages.registerHoverProvider === "function" &&
      typeof vscode.Hover === "function") {
    state.hoverProviderActive = true;
    hoverProvider = {
      provideHover(document, position) {
        const activeEditor = vscode.window.activeTextEditor;
        if (!activeEditor || activeEditor.document !== document) return null;
        const curCfg = config();
        if (curCfg.get("selectionHint") === false || isEditorReadonly(activeEditor)) return null;
        const disabled = curCfg.get("disabledLanguages") || [];
        if (disabled.includes(document.languageId)) return null;
        if (!position) return null;
        const norm = normalizeTrimmedSelection(document, activeEditor.selection);
        if (!norm) return null;
        const inSelection =
          comparePos(norm.start, position) <= 0 &&
          comparePos(position, norm.end) <= 0;
        const docUri = document.uri ? document.uri.toString() : "";
        const atHintPill =
          state.activeHintTarget !== null &&
          state.activeHintTarget.docUri === docUri &&
          position.line === state.activeHintTarget.line &&
          state.activeHintTarget.line >= norm.start.line &&
          state.activeHintTarget.line <= norm.end.line &&
          position.character >= state.activeHintTarget.character;
        if (!inSelection && !atHintPill) return null;
        const md = buildSelectionActionMarkdown();
        return md ? new vscode.Hover(md) : null;
      },
    };
  } else {
    state.hoverProviderActive = false;
  }

  let langProviderDisposables = [];
  const registerLanguageProviders = (sels) => {
    for (const d of langProviderDisposables) {
      try { if (d && typeof d.dispose === "function") d.dispose(); } catch {}
    }
    langProviderDisposables = [];
    for (const sel of sels) {
      if (codeActionProvider) {
        const d = actionMeta
          ? vscode.languages.registerCodeActionsProvider(sel, codeActionProvider, actionMeta)
          : vscode.languages.registerCodeActionsProvider(sel, codeActionProvider);
        if (d) langProviderDisposables.push(d);
      }
      if (hoverProvider) {
        const d = vscode.languages.registerHoverProvider(sel, hoverProvider);
        if (d) langProviderDisposables.push(d);
      }
    }
  };
  registerLanguageProviders(Array.isArray(selectors) && selectors.length > 0 ? selectors : getLanguageSelectors());
  context.subscriptions.push({
    dispose() {
      for (const d of langProviderDisposables) {
        try { if (d && typeof d.dispose === "function") d.dispose(); } catch {}
      }
      langProviderDisposables = [];
    },
  });

  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.inlineEdit", (preset) => inlineEditCommand(preset))
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.inlineEditOptimize", () =>
      inlineEditCommand("优化这段代码，提升可读性与性能，保持原有外部行为和签名不变")
    )
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.inlineEditFixBugs", () =>
      inlineEditCommand("找出这段代码中的所有潜在 Bug 并直接修复，在关键修复处添加简明行内注释说明")
    )
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.generateComments", generateCommentsCommand)
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.generateFileComments", generateFileCommentsCommand)
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("dsAutocomplete.enabledLanguages")) {
        registerLanguageProviders(getLanguageSelectors());
      }
      if (e.affectsConfiguration("dsAutocomplete.selectionHint") ||
          e.affectsConfiguration("dsAutocomplete.disabledLanguages")) {
        const active = vscode.window.activeTextEditor;
        if (config().get("selectionHint") === false || !active) {
          clearSelectionHint();
        } else {
          scheduleSelectionHint(active);
        }
      }
    })
  );

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((ed) => {
      clearSelectionHint();
      if (ed) scheduleSelectionHint(ed);
    })
  );

  if (typeof vscode.window.onDidChangeTextEditorVisibleRanges === "function") {
    context.subscriptions.push(
      vscode.window.onDidChangeTextEditorVisibleRanges((e) => {
        if (e && e.textEditor && e.textEditor === vscode.window.activeTextEditor &&
            e.textEditor.selection && !e.textEditor.selection.isEmpty) {
          scheduleSelectionHint(e.textEditor, 60);
        }
      })
    );
  }

  context.subscriptions.push(
    vscode.window.onDidChangeTextEditorSelection((e) => {
      if (state.partialAcceptInFlight) return;
      const editor = e && e.textEditor;
      if (!editor || !editor.document || !editor.selection) return;
      scheduleSelectionHint(editor);
    })
  );

  registerInlineDiffPreviewFeatures(context, selectors);
}

module.exports = {
  getSelectionBounds,
  normalizeTrimmedSelection,
  isEditorReadonly,
  clearSelectionHint,
  buildSelectionActionMarkdown,
  pickVisibleHintLine,
  scheduleSelectionHint,
  refreshSelectionHintIfActive,
  flashAppliedRange,
  cleanTransformOutput,
  promptInlineEditInstruction,
  applyTransformEdit,
  inlineEditCommand,
  commentStyleFor,
  detectFileCommentConvention,
  computeLineDiffHunks,
  applySelectedHunks,
  formatUnifiedDiffPreview,
  isInlinePreviewSupported,
  clearInlinePreview,
  clearAllInlinePreviews,
  registerInlineDiffPreviewFeatures,
  runCommentGeneration,
  generateCommentsCommand,
  generateFileCommentsCommand,
  registerInlineTransformFeatures,
};
