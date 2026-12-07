"use strict";

const vscode = require("vscode");
const { EXTENSION_VERSION } = require("./src/constants");
const { state, resetTransientState } = require("./src/state");
const { config, outputChannel, dbg, initSecretKey, getApiKey, getLanguageSelectors } = require("./src/config");
const { loadStats, flushStats } = require("./src/stats");
const { stripDocCommentTags, cleanDocCommentBlock, verifyCodePreserved, scanCodeLexemes } = require("./src/lexer");
const { supersedeActiveRequest, warmUpConnection } = require("./src/transport");
const { initStatusBar, showStatus, registerUiCommands } = require("./src/ui");
const { registerCompletionFeature } = require("./src/completionProvider");
const { clearAllInlinePreviews } = require("./src/inlineDiffPreview");
const { pickVisibleHintLine, registerInlineTransformFeatures } = require("./src/inlineTransform");
const { registerNextEditCommand, clearActiveNes } = require("./src/nextEdit");

// ══════════════════════════════════════════════════════════════════════
// dsAutocomplete v1.12.0 — DeepSeek 代码自动补全
// 扩展激活入口 — VSCode 启动时调用，初始化所有模块并注册功能
// ══════════════════════════════════════════════════════════════════════

function triggerWarmUp(context) {
  try {
    if (state.context !== context) return;
    const cfg = config();
    if (!cfg || cfg.get("enabled") === false) return;
    const key = String(getApiKey() || "").trim();
    const base = String(cfg.get("apiBase") || "").trim();
    if (!key || /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?:[:/]|$)/i.test(base)) return;
    Promise.resolve(warmUpConnection(cfg, key)).catch(() => {});
  } catch {}
}

function activate(context) {
  state.context = context;
  loadStats();
  const secretInitPromise = initSecretKey(context);
  initStatusBar();
  outputChannel(); // eager: channel must exist in the Output dropdown immediately
  // debug 开关必须在启动时读取一次, 否则初始为 true 时 onDidChangeConfiguration 不会触发
  state.debugEnabled = !!config().get("debug");
  dbg(`v${EXTENSION_VERSION} activated, debug=${state.debugEnabled}`);

  const rawLangs = config().get("enabledLanguages");
  const langs = Array.isArray(rawLangs) ? [...new Set(rawLangs)] : ["*"];
  const selectors = getLanguageSelectors();
  registerCompletionFeature(context, selectors);
  registerInlineTransformFeatures(context, selectors);
  registerNextEditCommand(context);
  registerUiCommands(context, secretInitPromise);

  if (secretInitPromise && typeof secretInitPromise.then === "function") {
    secretInitPromise.then(() => triggerWarmUp(context), () => {});
  } else {
    triggerWarmUp(context);
  }
  try {
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        try {
          if (!e || typeof e.affectsConfiguration !== "function") return;
          const baseChanged = e.affectsConfiguration("dsAutocomplete.apiBase");
          if (!baseChanged && !e.affectsConfiguration("dsAutocomplete.enabled")) return;
          if (baseChanged) state.lastWarmUpAt = 0;
          triggerWarmUp(context);
        } catch {}
      })
    );
  } catch {}

  console.log(`[DS Autocomplete] v${EXTENSION_VERSION} activated — ${langs.join(", ")}`);
  showStatus("DS ready", "$(check)", 3000);
}

function deactivate() {
  // 在途 HTTP 请求、定时器、装饰器、输出面板、状态一并释放, 不留泄漏/延迟回调
  supersedeActiveRequest();
  clearActiveNes(true);
  clearAllInlinePreviews();
  if (state.statusTimer) { clearTimeout(state.statusTimer); state.statusTimer = null; }
  if (state.cursorTriggerTimer) { clearTimeout(state.cursorTriggerTimer); state.cursorTriggerTimer = null; }
  if (state.chainedTabTimer) { clearTimeout(state.chainedTabTimer); state.chainedTabTimer = null; }
  if (state.selectionHintTimer) { clearTimeout(state.selectionHintTimer); state.selectionHintTimer = null; }
  if (state.appliedFlashTimer) { clearTimeout(state.appliedFlashTimer); state.appliedFlashTimer = null; }
  flushStats();
  if (state.selectionHintDecoration) { try { state.selectionHintDecoration.dispose(); } catch {} state.selectionHintDecoration = null; }
  if (state.appliedFlashDecoration) { try { state.appliedFlashDecoration.dispose(); } catch {} state.appliedFlashDecoration = null; }
  if (state.statusBar) { state.statusBar.dispose(); state.statusBar = null; }
  if (state.output) { try { state.output.dispose(); } catch {} state.output = null; }
  resetTransientState();
  state.context = null;
}

module.exports = { activate, deactivate };
