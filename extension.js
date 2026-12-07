"use strict";

const { EXTENSION_VERSION } = require("./src/constants");
const { state, resetTransientState } = require("./src/state");
const { config, outputChannel, dbg, initSecretKey } = require("./src/config");
const { loadStats, flushStats } = require("./src/stats");
const {
  stripDocCommentTags,
  cleanDocCommentBlock,
  verifyCodePreserved,
  scanCodeLexemes,
} = require("./src/lexer");
const { supersedeActiveRequest } = require("./src/transport");
const { initStatusBar, showStatus, registerUiCommands } = require("./src/ui");
const { registerCompletionFeature } = require("./src/completionProvider");
const { pickVisibleHintLine, registerInlineTransformFeatures } = require("./src/inlineTransform");
const { registerNextEditCommand } = require("./src/nextEdit");

// ══════════════════════════════════════════════════════════════════════
// dsAutocomplete — DeepSeek 代码自动补全
// 扩展激活入口 — VSCode 启动时调用，初始化所有模块并注册功能
// ══════════════════════════════════════════════════════════════════════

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
  const selectors = langs.includes("*")
    ? [{ scheme: "file" }, { scheme: "untitled" }]
    : langs.map((l) => ({ language: l }));

  registerCompletionFeature(context, selectors);
  registerInlineTransformFeatures(context, selectors);
  registerNextEditCommand(context);
  registerUiCommands(context, secretInitPromise);

  console.log(`[DS Autocomplete] v${EXTENSION_VERSION} activated — ${langs.join(", ")}`);
  showStatus("DS ready", "$(check)", 3000);
}

function deactivate() {
  // 在途 HTTP 请求、定时器、装饰器、输出面板、状态一并释放, 不留泄漏/延迟回调
  supersedeActiveRequest();
  if (state.statusTimer) { clearTimeout(state.statusTimer); state.statusTimer = null; }
  if (state.cursorTriggerTimer) { clearTimeout(state.cursorTriggerTimer); state.cursorTriggerTimer = null; }
  if (state.chainedTabTimer) { clearTimeout(state.chainedTabTimer); state.chainedTabTimer = null; }
  if (state.selectionHintTimer) { clearTimeout(state.selectionHintTimer); state.selectionHintTimer = null; }
  if (state.appliedFlashTimer) { clearTimeout(state.appliedFlashTimer); state.appliedFlashTimer = null; }
  flushStats();
  if (state.selectionHintDecoration) {
    try { state.selectionHintDecoration.dispose(); } catch {}
    state.selectionHintDecoration = null;
  }
  if (state.appliedFlashDecoration) {
    try { state.appliedFlashDecoration.dispose(); } catch {}
    state.appliedFlashDecoration = null;
  }
  if (state.statusBar) {
    state.statusBar.dispose();
    state.statusBar = null;
  }
  if (state.output) {
    try { state.output.dispose(); } catch {}
    state.output = null;
  }
  resetTransientState();
  state.context = null;
}

module.exports = { activate, deactivate };
