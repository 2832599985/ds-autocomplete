"use strict";

const vscode = require("vscode");
const {
  EXTENSION_VERSION,
  _availableModels,
  _thinkingLevels,
  resolveThinkingConfig,
  resolveEffectiveMultiLine,
} = require("./constants");
const { state } = require("./state");
const {
  config,
  outputChannel,
  dbg,
  getApiKey,
  setSecretApiKey,
  isSnoozed,
  getSnoozeRemainingMs,
  setSnooze,
} = require("./config");
const { formatDiagnosticsReport } = require("./stats");
const { negativeCacheSize } = require("./cache");
const { getCircuitStatus, getCircuitSummary, resetCircuitBreaker } = require("./transport");

const MULTI_LINE_MODES = [
  {
    value: "auto",
    shortLabel: "Smart",
    label: "Smart (智能精简)",
    description: "按光标位置自适应补 1-2 句或单个逻辑块（默认）",
  },
  {
    value: "never",
    shortLabel: "Line",
    label: "Line (单句极简)",
    description: "仅补全当前单行，极速低干扰",
  },
  {
    value: "always",
    shortLabel: "Block",
    label: "Block (完整多行)",
    description: "允许连续生成完整多行代码块",
  },
];

function getMultiLineModeEntry(cfg = config()) {
  const { multiLineMode } = resolveEffectiveMultiLine(cfg);
  return MULTI_LINE_MODES.find((m) => m.value === multiLineMode) || MULTI_LINE_MODES[0];
}

// ══════════════════════════════════════════════════════════════════════
// 状态栏 & 模型/思考强度/统计 UI 命令
// ══════════════════════════════════════════════════════════════════════

function initStatusBar() {
  state.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
  state.statusBar.command = "dsAutocomplete.switchModel";
  state.statusBar.tooltip = "Click to switch model or thinking level";
  updateStatusBarModel();
  state.statusBar.show();
}

function makeClickableTooltip(summaryText, linksMarkdown) {
  if (typeof vscode.MarkdownString !== "function") {
    return summaryText;
  }
  const combined = linksMarkdown ? `${summaryText}\n\n---\n\n${linksMarkdown}` : summaryText;
  const md = new vscode.MarkdownString(combined);
  md.isTrusted = true;
  // String-compatible helpers for callers inspecting tooltip text directly
  md.includes = (sub) => String(md.value || "").includes(sub);
  md.toString = () => String(md.value || "");
  return md;
}

function updateStatusBarModel() {
  if (!state.statusBar) return;
  const cfg = config();
  const enabled = cfg.get("enabled") !== false;
  const snoozeRemMs = getSnoozeRemainingMs();
  const snoozed = snoozeRemMs > 0;
  const model = cfg.get("model");
  const entry = _availableModels.find(
    (m) => m.value === model || String(model || "").endsWith("/" + m.value)
  );
  const label = entry ? entry.label.replace("DeepSeek ", "") : model;
  const thinkCfg = resolveThinkingConfig(cfg.get("chatThinking"));
  const modeEntry = getMultiLineModeEntry(cfg);

  const editor = vscode.window.activeTextEditor;
  const lang = (editor && editor.document) ? editor.document.languageId : "";
  const disabled = (cfg.get("disabledLanguages") || []).includes(lang);
  const s = state.stats;
  const p50Part = s && (s.p50TtftMs > 0 || s.p95TtftMs > 0)
    ? ` · P50 ${s.p50TtftMs}ms / P95 ${s.p95TtftMs}ms`
    : "";
  const ttftTip = s && s.avgTtftMs > 0
    ? ` · 首字 ${s.lastTtftMs}ms (均值 ${s.avgTtftMs}ms)${p50Part}`
    : "";
  const circuit = getCircuitStatus(config().get("apiBase"));
  const circuitTip = circuit.state === "OPEN"
    ? ` · 熔断冷却 ${Math.max(1, Math.ceil(circuit.remainingMs / 1000))}s`
    : (circuit.state === "HALF_OPEN" ? " · 熔断探测中" : " · 链路: CLOSED");
  const modeTip = ` · 长度: ${modeEntry.shortLabel}`;

  const langToggleLink = lang
    ? ` · [${disabled ? "启用" : "禁用"} ${lang}](command:dsAutocomplete.toggleCurrentLanguage)`
    : "";
  const snoozeLink = snoozed
    ? "[取消静音](command:dsAutocomplete.snooze?0)"
    : "[静音 15m](command:dsAutocomplete.snooze?15)";
  const quickLinks =
    `[${enabled ? "暂停" : "恢复"}](command:dsAutocomplete.toggleEnabled) · ` +
    `${snoozeLink}${langToggleLink} · ` +
    `[预测下一处编辑](command:dsAutocomplete.nextEdit) · ` +
    `[控制面板](command:dsAutocomplete.switchModel) · ` +
    `[统计](command:dsAutocomplete.showStats) · ` +
    `[诊断](command:dsAutocomplete.showDiagnostics)`;

  if (!enabled) {
    state.statusBar.text = `$(circle-slash) DS 已暂停 · ${thinkCfg.shortLabel}`;
    state.statusBar.tooltip = makeClickableTooltip(
      `DeepSeek: ${label} · 已暂停自动补全 · 思考: ${thinkCfg.label}${modeTip}${lang ? ` (${lang})` : ""}${ttftTip}${circuitTip}`,
      quickLinks
    );
    return;
  }

  if (snoozed) {
    const mins = Math.max(1, Math.ceil(snoozeRemMs / 60000));
    state.statusBar.text = `$(bell-slash) DS 静音 ${mins}m · ${thinkCfg.shortLabel}`;
    state.statusBar.tooltip = makeClickableTooltip(
      `DeepSeek: ${label} · 限时静音剩余约 ${mins} 分钟 · 思考: ${thinkCfg.label}${modeTip}${lang ? ` (${lang})` : ""}${ttftTip}${circuitTip}`,
      quickLinks
    );
    return;
  }

  const langIcon = disabled ? "$(circle-slash)" : "$(symbol-text)";
  state.statusBar.text = `${langIcon} DS ${label} · ${thinkCfg.shortLabel}`;
  const baseSummary = disabled
    ? `DeepSeek: ${label} · 思考: ${thinkCfg.label}${modeTip} (disabled for ${lang} — check dsAutocomplete.disabledLanguages)${ttftTip}${circuitTip}`
    : `DeepSeek: ${label} · 思考: ${thinkCfg.label}${modeTip}${lang ? ` (${lang})` : ""}${ttftTip}${circuitTip}`;
  state.statusBar.tooltip = makeClickableTooltip(baseSummary, quickLinks);
}

function showStatus(text, icon, ms) {
  if (!state.statusBar) return;
  state.statusBar.text = `${icon || "$(sync~spin)"} ${text}`;
  state.statusBar.show();
  if (state.statusTimer) {
    clearTimeout(state.statusTimer);
    state.statusTimer = null;
  }
  if (ms) {
    state.statusTimer = setTimeout(() => {
      state.statusTimer = null;
      updateStatusBarModel();
    }, ms);
  }
}

function flashError(text) {
  showStatus(text, "$(error)", 5000);
}

async function applyThinkingLevel(level) {
  await config().update("chatThinking", level.value, true);
  updateStatusBarModel();
  if (typeof state.refreshSelectionHintIfActive === "function") {
    state.refreshSelectionHintIfActive(60);
  }
  vscode.window.showInformationMessage(`DS 思考强度 → ${level.label}`);
}

function showMissingApiKeyWarning(promptText = "DS Autocomplete: 未配置 API key。请先通过 SecretStorage (setApiKey) 设置 DeepSeek API 密钥（或配置 dsAutocomplete.apiKey）。") {
  Promise.resolve(
    vscode.window.showWarningMessage(
      promptText,
      "设置 API Key",
      "获取 Key",
      "打开设置"
    )
  )
    .then((choice) => {
      if (choice === "设置 API Key") {
        setApiKeyAction();
      } else if (choice === "获取 Key") {
        vscode.env.openExternal(vscode.Uri.parse("https://platform.deepseek.com/api_keys"));
      } else if (choice === "打开设置") {
        vscode.commands.executeCommand("workbench.action.openSettings", "dsAutocomplete.apiKey");
      }
    })
    .catch(() => {});
}

async function withProgressHelper(title, task) {
  if (typeof vscode.window.withProgress === "function") {
    return vscode.window.withProgress(
      {
        location: (vscode.ProgressLocation && vscode.ProgressLocation.Notification) || 15,
        title,
        cancellable: false,
      },
      () => task()
    );
  }
  return task();
}

async function applyMultiLineMode(modeValue) {
  const entry = MULTI_LINE_MODES.find((m) => m.value === modeValue) || MULTI_LINE_MODES[0];
  const cfg = config();
  const inspected = typeof cfg.inspect === "function" ? cfg.inspect("multiLineMode") : null;
  const target = inspected && inspected.workspaceValue !== undefined ? false : true;
  await cfg.update("multiLineMode", entry.value, target);
  if (entry.value !== "never" && cfg.get("multiLine") === false) {
    const mlInspected = typeof cfg.inspect === "function" ? cfg.inspect("multiLine") : null;
    const mlTarget = mlInspected && mlInspected.workspaceValue !== undefined ? false : true;
    await cfg.update("multiLine", true, mlTarget);
  }
  state.lastSuggestion = null;
  state.pendingRemainder = null;
  state.recentSuggestions = [];
  if (typeof state.clearActiveNesHook === "function") state.clearActiveNesHook();
  updateStatusBarModel();
  vscode.window.showInformationMessage(`DS 补全长度策略 → ${entry.label}`);
}

async function switchMultiLineModeAction() {
  const curEntry = getMultiLineModeEntry();
  const pickItems = MULTI_LINE_MODES.map((m) => ({
    label: m.label,
    description: m.value === curEntry.value ? "当前 · " + m.description : m.description,
    value: m.value,
  }));
  const picked = await vscode.window.showQuickPick(pickItems, {
    placeHolder: `选择补全长度策略 (当前: ${curEntry.label})`,
  });
  if (!picked || !picked.value) return;
  await applyMultiLineMode(picked.value);
}

async function applyModelSelection(modelValue, modelLabel) {
  state.lastSuggestion = null;
  state.pendingRemainder = null;
  state.recentSuggestions = [];
  if (typeof state.clearActiveNesHook === "function") state.clearActiveNesHook();
  await config().update("model", modelValue, true);
  updateStatusBarModel();
  if (typeof state.refreshSelectionHintIfActive === "function") {
    state.refreshSelectionHintIfActive(60);
  }
  vscode.window.showInformationMessage(`DS Autocomplete → ${modelLabel || modelValue}`);
}

async function toggleEnabledAction() {
  const curEnabled = config().get("enabled") !== false;
  const nextEnabled = !curEnabled;
  if (nextEnabled && isSnoozed()) {
    setSnooze(0);
  }
  state.lastSuggestion = null;
  state.pendingRemainder = null;
  if (typeof state.clearActiveNesHook === "function") state.clearActiveNesHook();
  await config().update("enabled", nextEnabled, true);
  updateStatusBarModel();
  vscode.window.showInformationMessage(
    nextEnabled ? "DS 代码自动补全已恢复" : "DS 代码自动补全已暂停"
  );
}

const SNOOZE_OPTIONS = [
  { label: "静音 1 分钟 (1m)", minutes: 1, description: "短暂手写思考，1 分钟后自动恢复" },
  { label: "静音 5 分钟 (5m)", minutes: 5, description: "5 分钟后自动恢复行内补全" },
  { label: "静音 15 分钟 (15m)", minutes: 15, description: "录屏 / 演示常用档位，15 分钟后自动恢复" },
  { label: "静音 30 分钟 (30m)", minutes: 30, description: "结对编程常用档位，30 分钟后自动恢复" },
  { label: "静音 1 小时 (1h)", minutes: 60, description: "深度编码，1 小时后自动恢复" },
  { label: "静音 3 小时 (3h)", minutes: 180, description: "长时段静音，3 小时后自动恢复" },
];

async function snoozeAction(argMinutes) {
  if (typeof argMinutes === "number" || (typeof argMinutes === "string" && argMinutes.trim() !== "")) {
    const mins = Number(argMinutes);
    if (Number.isFinite(mins)) {
      if (mins <= 0) {
        setSnooze(0);
        updateStatusBarModel();
        vscode.window.showInformationMessage("DS 代码自动补全已取消静音并恢复");
        return;
      }
      state.lastSuggestion = null;
      state.pendingRemainder = null;
      if (typeof state.clearActiveNesHook === "function") state.clearActiveNesHook();
      setSnooze(mins * 60 * 1000, () => updateStatusBarModel());
      updateStatusBarModel();
      vscode.window.showInformationMessage(`DS 代码自动补全已静音 ${mins} 分钟`);
      return;
    }
  }

  const pickItems = [];
  if (isSnoozed()) {
    const remMins = Math.max(1, Math.ceil(getSnoozeRemainingMs() / 60000));
    pickItems.push({
      label: "立即取消静音并恢复自动补全",
      description: `当前剩余约 ${remMins} 分钟`,
      minutes: 0,
    });
  }
  pickItems.push(...SNOOZE_OPTIONS);

  const picked = await vscode.window.showQuickPick(pickItems, {
    placeHolder: "选择自动补全限时静音时长 (Snooze — 到期自动恢复)",
  });
  if (!picked || typeof picked.minutes !== "number") return;
  if (picked.minutes <= 0) {
    setSnooze(0);
    updateStatusBarModel();
    vscode.window.showInformationMessage("DS 代码自动补全已取消静音并恢复");
    return;
  }
  state.lastSuggestion = null;
  state.pendingRemainder = null;
  if (typeof state.clearActiveNesHook === "function") state.clearActiveNesHook();
  setSnooze(picked.minutes * 60 * 1000, () => updateStatusBarModel());
  updateStatusBarModel();
  vscode.window.showInformationMessage(`DS 代码自动补全已静音 ${picked.minutes} 分钟（到期自动恢复）`);
}

async function toggleCurrentLanguageAction() {
  const editor = vscode.window.activeTextEditor;
  const lang = editor && editor.document && editor.document.languageId
    ? String(editor.document.languageId).trim()
    : "";
  if (!lang) {
    vscode.window.showInformationMessage("DS: 当前无活动代码编辑器，无法切换语言开关");
    return;
  }
  const cfg = config();
  const curList = Array.isArray(cfg.get("disabledLanguages")) ? [...cfg.get("disabledLanguages")] : [];
  const idx = curList.indexOf(lang);
  let disabledNow = false;
  if (idx >= 0) {
    curList.splice(idx, 1);
    disabledNow = false;
  } else {
    curList.push(lang);
    disabledNow = true;
  }
  state.lastSuggestion = null;
  state.pendingRemainder = null;
  if (typeof state.clearActiveNesHook === "function") state.clearActiveNesHook();
  await cfg.update("disabledLanguages", curList, true);
  updateStatusBarModel();
  vscode.window.showInformationMessage(
    disabledNow
      ? `DS: 已对当前语言 (${lang}) 禁用自动补全`
      : `DS: 已对当前语言 (${lang}) 重新启用自动补全`
  );
}

async function cycleSuggestInCommentsAction() {
  const cfg = config();
  const cur = String(cfg.get("suggestInComments") || "prose");
  const items = [
    { label: "Prose (轻量单行续写注释)", value: "prose", description: cur === "prose" ? "当前 · 只补完本行注释，不强吐大段代码" : "只补完本行注释，不强吐大段代码" },
    { label: "Off (写注释期间静默)", value: "off", description: cur === "off" ? "当前 · 在注释行内完全静默不打扰" : "在注释行内完全静默不打扰" },
    { label: "Code (注释行尾直接生成代码)", value: "code", description: cur === "code" ? "当前 · 旧版行为" : "旧版行为" },
  ];
  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: `选择编写注释时的补全策略 (当前: ${cur})`,
  });
  if (!picked || !picked.value) return;
  await cfg.update("suggestInComments", picked.value, true);
  vscode.window.showInformationMessage(`DS 注释行补全策略 → ${picked.label}`);
}

async function setApiKeyAction() {
  if (typeof vscode.window.showInputBox !== "function") return;
  const val = await vscode.window.showInputBox({
    password: true,
    prompt: "输入 DeepSeek API Key (存入 VS Code 安全加密存储；留空直接回车可清空已存 Key，按 Esc 取消)",
    placeHolder: "sk-... (留空回车清空，Esc 取消)",
    ignoreFocusOut: true,
  });
  if (val === undefined) return;
  const trimmed = String(val).trim();
  if (!trimmed) {
    await setSecretApiKey("");
    updateStatusBarModel();
    vscode.window.showInformationMessage("DS Autocomplete: 已清空安全加密存储中的 API Key");
    return;
  }
  await setSecretApiKey(trimmed);
  updateStatusBarModel();
  vscode.window.showInformationMessage("DS Autocomplete: API Key 已保存至 VS Code 安全加密存储");
}

async function fetchModelsAction() {
  let transport;
  try {
    transport = require("./transport");
  } catch {
    transport = null;
  }
  if (!transport || typeof transport.fetchRemoteModels !== "function") {
    vscode.window.showWarningMessage("DS Autocomplete: 当前未加载远端模型发现模块，请稍后重试。");
    return;
  }

  const apiBase = config().get("apiBase");
  const apiKey = getApiKey();
  const models = await withProgressHelper("DS: 正在从网关拉取可用模型...", () =>
    transport.fetchRemoteModels(apiBase, apiKey)
  );
  if (!Array.isArray(models) || models.length === 0) {
    vscode.window.showWarningMessage(
      "DS Autocomplete: 未从网关拉取到可用模型，请检查 apiBase 或 API Key 配置。"
    );
    return;
  }

  const curModel = String(config().get("model") || "");
  const pickItems = models
    .map((m) => {
      const id = typeof m === "string"
        ? m.trim()
        : String((m && (m.id || m.value || m.name)) || "").trim();
      if (!id) return null;
      const rawTitle = (m && typeof m === "object" && (m.display_name || m.label)) || id;
      const cleanLabel = String(rawTitle).replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "").trim() || id;
      const isCur = id === curModel || curModel.endsWith("/" + id);
      const descParts = [];
      if (cleanLabel !== id) descParts.push(id);
      if (m && typeof m === "object" && m.owned_by) descParts.push(String(m.owned_by));
      if (m && typeof m === "object" && m.description && m.description !== id) {
        descParts.push(String(m.description).replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "").trim());
      }
      const baseDesc = descParts.filter(Boolean).join(" · ") || "网关可用模型";
      return {
        label: cleanLabel,
        description: isCur ? "当前 · " + baseDesc : baseDesc,
        rawDescription: baseDesc,
        value: id,
        kind: "model",
      };
    })
    .filter(Boolean);

  if (pickItems.length === 0) {
    vscode.window.showWarningMessage("DS Autocomplete: 网关返回的模型列表为空。");
    return;
  }

  state.remoteModels = pickItems.map((it) => ({
    label: it.label,
    description: it.rawDescription,
    value: it.value,
  }));
  state.remoteModelsApiBase = String(apiBase || "");

  const picked = await vscode.window.showQuickPick(pickItems, {
    placeHolder: `选择模型 (${pickItems.length} 个可用, 当前: ${curModel || "未配置"})`,
  });
  if (!picked || !picked.value) return;
  await applyModelSelection(picked.value, picked.label);
}

function showStatsAction() {
  const s = state.stats;
  const cfg = config();
  const rate = s.shown > 0 ? Math.round((s.accepted / s.shown) * 100) : 0;
  const cacheRate = s.requests > 0 ? Math.round((s.cacheHits / (s.requests + s.cacheHits)) * 100) : 0;
  const p50Suffix = (s.p50TtftMs > 0 || s.p95TtftMs > 0)
    ? ` · P50 ${s.p50TtftMs}ms / P95 ${s.p95TtftMs}ms`
    : "";
  const ttftPart = s.avgTtftMs > 0
    ? ` · 首字延迟 ${s.lastTtftMs}ms (均值 ${s.avgTtftMs}ms)${p50Suffix}`
    : "";
  const circuit = getCircuitStatus(cfg.get("apiBase"));
  const circuitStateText = circuit.state === "OPEN"
    ? `OPEN (剩余 ${Math.max(1, Math.ceil(circuit.remainingMs / 1000))}s)`
    : circuit.state;
  const extraParts = [];
  if (s.partialAccepted > 0) extraParts.push(`局部采纳 ${s.partialAccepted}`);
  if (s.rejected > 0) extraParts.push(`拒绝 ${s.rejected}`);
  if (s.nesAccepted > 0 || s.nesShown > 0) extraParts.push(`预测跳转 ${s.nesAccepted || 0}/${s.nesShown || 0}`);
  const extraLine = extraParts.length > 0 ? `\n${extraParts.join(" · ")}` : "";
  vscode.window.showInformationMessage(
    `DS Autocomplete v${EXTENSION_VERSION} · ${cfg.get("model")}\n` +
      `补全 ${s.shown} 次 · 接受 ${s.accepted} (${rate}%) · 缓存命中 ${s.cacheHits} (${cacheRate}%)\n` +
      `API 请求 ${s.requests} 次 · 重试 ${s.retries} 次 · 约 ${s.tokensUsed} tokens${ttftPart}\n` +
      `合并命中 ${s.coalesceHits || 0} · 负缓存跳过 ${s.negativeCacheHits || 0} · 熔断跳过 ${s.circuitOpenSkips || 0} · 链路状态 ${circuitStateText}${extraLine}`
  );
}

function showDiagnosticsAction() {
  const cfg = config();
  const apiBase = String(cfg.get("apiBase") || "");
  const thinkCfg = resolveThinkingConfig(cfg.get("chatThinking"));
  const report = formatDiagnosticsReport({
    model: String(cfg.get("model") || ""),
    thinkingLabel: thinkCfg.label,
    apiBase,
    circuitStatus: getCircuitStatus(apiBase),
    circuitSummary: getCircuitSummary(),
    negativeCacheSize: negativeCacheSize(),
  });
  const ch = outputChannel();
  ch.appendLine(report);
  ch.show(true);
  return report;
}

function registerUiCommands(context, secretInitPromise = null) {
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("dsAutocomplete.debug")) {
        state.debugEnabled = config().get("debug");
        if (state.debugEnabled) {
          dbg("debug logging ENABLED via settings change");
        } else {
          outputChannel().appendLine("[debug] logging DISABLED via settings change");
        }
      }
      const modelOrThinkChanged =
        e.affectsConfiguration("dsAutocomplete.chatThinking") ||
        e.affectsConfiguration("dsAutocomplete.model");
      if (
        modelOrThinkChanged ||
        e.affectsConfiguration("dsAutocomplete.selectionHint") ||
        e.affectsConfiguration("dsAutocomplete.disabledLanguages") ||
        e.affectsConfiguration("dsAutocomplete.enabled") ||
        e.affectsConfiguration("dsAutocomplete.multiLine") ||
        e.affectsConfiguration("dsAutocomplete.multiLineMode")
      ) {
        updateStatusBarModel();
        if (modelOrThinkChanged && typeof state.refreshSelectionHintIfActive === "function") {
          state.refreshSelectionHintIfActive(60);
        }
      }
      if (
        e.affectsConfiguration("dsAutocomplete.apiBase") ||
        e.affectsConfiguration("dsAutocomplete.temperature") ||
        e.affectsConfiguration("dsAutocomplete.maxTokens") ||
        e.affectsConfiguration("dsAutocomplete.cacheEnabled")
      ) {
        if (
          !e.affectsConfiguration("dsAutocomplete.cacheEnabled") ||
          config().get("cacheEnabled") === false
        ) {
          if (state.cache && typeof state.cache.clear === "function") {
            state.cache.clear();
          }
          if (state.cacheFastIndex && typeof state.cacheFastIndex.clear === "function") {
            state.cacheFastIndex.clear();
          }
          if (e.affectsConfiguration("dsAutocomplete.cacheEnabled")) {
            if (state.negativeCache && typeof state.negativeCache.clear === "function") {
              state.negativeCache.clear();
            }
            state.recentSuggestions = [];
          }
        }
      }
      if (
        modelOrThinkChanged ||
        e.affectsConfiguration("dsAutocomplete.apiBase") ||
        e.affectsConfiguration("dsAutocomplete.temperature") ||
        e.affectsConfiguration("dsAutocomplete.maxTokens") ||
        e.affectsConfiguration("dsAutocomplete.multiLine") ||
        e.affectsConfiguration("dsAutocomplete.multiLineMode")
      ) {
        state.lastSuggestion = null;
        state.pendingRemainder = null;
        state.recentSuggestions = [];
      }
      if (
        e.affectsConfiguration("dsAutocomplete.apiBase") ||
        e.affectsConfiguration("dsAutocomplete.nesApiBase")
      ) {
        if (e.affectsConfiguration("dsAutocomplete.apiBase")) {
          state.remoteModels = [];
          state.remoteModelsApiBase = "";
        }
        resetCircuitBreaker();
        updateStatusBarModel();
      }
    })
  );

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(() => {
      updateStatusBarModel();
    })
  );

  // Thinking level switcher
  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.switchThinking", async () => {
      const cur = resolveThinkingConfig(config().get("chatThinking"));
      const items = Object.values(_thinkingLevels).map((lvl) => ({
        label: lvl.label,
        description: lvl.value === cur.value ? "当前 · " + lvl.description : lvl.description,
        value: lvl.value,
        _level: lvl,
      }));
      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: `选择 AI 思考强度 (当前: ${cur.label})`,
      });
      if (picked && picked._level) {
        await applyThinkingLevel(picked._level);
      }
    })
  );

  // Model & thinking switcher
  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.switchModel", async () => {
      const curThink = resolveThinkingConfig(config().get("chatThinking"));
      const curModel = String(config().get("model") || "");
      const sep = vscode.QuickPickItemKind && vscode.QuickPickItemKind.Separator;

      const thinkItems = Object.values(_thinkingLevels).map((lvl) => ({
        label: lvl.label,
        description: lvl.value === curThink.value ? "当前 · " + lvl.description : lvl.description,
        value: lvl.value,
        kind: "thinking",
        _level: lvl,
      }));

      let matchedModel = false;
      const seenModels = new Set();
      const modelItems = _availableModels.map((m) => {
        seenModels.add(m.value);
        const isCur = m.value === curModel || curModel.endsWith("/" + m.value);
        if (isCur) matchedModel = true;
        return {
          label: m.label,
          description: isCur ? "当前 · " + m.description : m.description,
          value: m.value,
          kind: "model",
        };
      });
      const curApiBase = String(config().get("apiBase") || "");
      const remoteList = Array.isArray(state.remoteModels) &&
        (!state.remoteModelsApiBase || state.remoteModelsApiBase === curApiBase)
        ? state.remoteModels
        : [];
      for (const rm of remoteList) {
        if (!rm || !rm.value || seenModels.has(rm.value)) continue;
        seenModels.add(rm.value);
        const isCur = rm.value === curModel || curModel.endsWith("/" + rm.value);
        if (isCur) matchedModel = true;
        modelItems.push({
          label: rm.label || rm.value,
          description: isCur ? "当前 · " + (rm.description || "网关可用模型") : (rm.description || "网关可用模型"),
          value: rm.value,
          kind: "model",
        });
      }
      if (curModel && !matchedModel) {
        modelItems.unshift({
          label: curModel,
          description: "当前自定义模型",
          value: curModel,
          kind: "model",
        });
      }

      const cfgNow = config();
      const isEnabled = cfgNow.get("enabled") !== false;
      const curModeEntry = getMultiLineModeEntry(cfgNow);
      const activeEd = vscode.window.activeTextEditor;
      const curLang = activeEd && activeEd.document ? activeEd.document.languageId : "";
      const curLangDisabled = curLang && (cfgNow.get("disabledLanguages") || []).includes(curLang);
      const snoozedNow = isSnoozed();
      const curSuggestInComments = String(cfgNow.get("suggestInComments") || "prose");
      const filterWsOn = cfgNow.get("filterWhitespaceOnly") !== false;
      const cacheEnabledOn = cfgNow.get("cacheEnabled") !== false;
      const nesPredOn = cfgNow.get("cursorPrediction") !== false;
      const autoImportOn = cfgNow.get("autoImport") !== false;

      const actionItems = [
        {
          label: isEnabled ? "暂停代码自动补全" : "恢复代码自动补全",
          description: isEnabled ? "临时关闭行内幽灵文（保留 AI 修改与生成注释）" : "重新开启行内幽灵文补全",
          value: "__toggleEnabled",
          kind: "action",
        },
        {
          label: snoozedNow
            ? `$(bell) 取消限时静音 (剩余 ${Math.max(1, Math.ceil(getSnoozeRemainingMs() / 60000))} 分钟)`
            : "$(bell-slash) 限时静音自动补全 (Snooze: 1m / 5m / 15m / 30m / 1h / 3h)",
          description: "专注手写或录屏演示，到期自动恢复",
          value: "__snooze",
          kind: "toggle",
        },
        ...(curLang
          ? [
              {
                label: curLangDisabled
                  ? `启用当前语言 (${curLang}) 自动补全`
                  : `禁用当前语言 (${curLang}) 自动补全`,
                description: "一键切换 dsAutocomplete.disabledLanguages",
                value: "__toggleCurrentLanguage",
                kind: "toggle",
              },
            ]
          : []),
        {
          label: `$(settings-gear) 补全长度策略: ${curModeEntry.label}`,
          description: `当前: ${curModeEntry.shortLabel} · 选择 Smart (auto) / Line (never) / Block (always)`,
          value: "__switchMultiLineMode",
          kind: "action",
        },
        {
          label: `写注释时策略 (Suggestions While Commenting): ${curSuggestInComments}`,
          description: "切换 prose (仅续写本行注释) / off (静默) / code (直接吐代码)",
          value: "__cycleSuggestInComments",
          kind: "toggle",
        },
        {
          label: `自动编辑预测 & Tab-to-Jump: ${nesPredOn ? "已开启" : "已关闭"}`,
          description: "改签名/删行/报错后静默预测下一处联动修改与跨处跳转",
          value: "__toggleCursorPrediction",
          kind: "toggle",
        },
        {
          label: `Tab-to-Import 自动导包: ${autoImportOn ? "已开启" : "已关闭"}`,
          description: "采纳未导入符号时在同一撤销事务中原子插入顶部 import",
          value: "__toggleAutoImport",
          kind: "toggle",
        },
        {
          label: `过滤纯空白补全建议: ${filterWsOn ? "已开启" : "已关闭"}`,
          description: "抑制无实际代码内容的空白/缩进抖动建议",
          value: "__toggleFilterWhitespace",
          kind: "toggle",
        },
        {
          label: `本地补全缓存: ${cacheEnabledOn ? "已开启" : "已关闭"}`,
          description: "关闭后禁用本地结果缓存，每次触发直连 API（仍享服务端 Prompt KV-Cache）",
          value: "__toggleCacheEnabled",
          kind: "toggle",
        },
        {
          label: "从当前网关拉取可用模型",
          description: "请求当前 apiBase 的 /v1/models 发现可用模型",
          value: "__fetchModels",
          kind: "action",
        },
        {
          label: "设置 API Key (安全加密存储)",
          description: "写入 VS Code SecretStorage 加密凭据库",
          value: "__setApiKey",
          kind: "action",
        },
        {
          label: "查看延迟与缓存统计",
          description: "查看首字延迟 (TTFT)、缓存命中率与接受率",
          value: "__showStats",
          kind: "action",
        },
        {
          label: "查看实时诊断与跳过原因",
          description: "查看 P50/P95 延迟、熔断器状态、负缓存与最近 20 条追踪事件",
          value: "__showDiagnostics",
          kind: "diagnostics",
        },
      ];

      const items = [];
      if (sep !== undefined) items.push({ label: "思考强度 (AI 修改 / 生成注释 / 注释转代码)", kind: sep });
      items.push(...thinkItems);
      if (sep !== undefined) items.push({ label: "补全模型", kind: sep });
      items.push(...modelItems);
      items.push(...actionItems);

      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: `选择思考强度、模型或控制操作 (当前: ${curThink.shortLabel} · ${curModel || "未配置"})`,
      });
      if (!picked || !picked.value) return;
      if (picked.kind === "thinking") {
        await applyThinkingLevel(picked._level || resolveThinkingConfig(picked.value));
      } else if (picked.kind === "action" || picked.kind === "toggle") {
        if (picked.value === "__toggleEnabled") {
          await toggleEnabledAction();
        } else if (picked.value === "__snooze") {
          await snoozeAction();
        } else if (picked.value === "__toggleCurrentLanguage") {
          await toggleCurrentLanguageAction();
        } else if (picked.value === "__switchMultiLineMode") {
          await switchMultiLineModeAction();
        } else if (picked.value === "__cycleSuggestInComments") {
          await cycleSuggestInCommentsAction();
        } else if (picked.value === "__toggleCursorPrediction") {
          const next = !(config().get("cursorPrediction") !== false);
          await config().update("cursorPrediction", next, true);
          vscode.window.showInformationMessage(`DS 自动编辑预测 & Tab-to-Jump → ${next ? "已开启" : "已关闭"}`);
        } else if (picked.value === "__toggleAutoImport") {
          const next = !(config().get("autoImport") !== false);
          await config().update("autoImport", next, true);
          vscode.window.showInformationMessage(`DS Tab-to-Import 自动导包 → ${next ? "已开启" : "已关闭"}`);
        } else if (picked.value === "__toggleFilterWhitespace") {
          const next = !(config().get("filterWhitespaceOnly") !== false);
          await config().update("filterWhitespaceOnly", next, true);
          vscode.window.showInformationMessage(`DS 过滤纯空白补全建议 → ${next ? "已开启" : "已关闭"}`);
        } else if (picked.value === "__toggleCacheEnabled") {
          const next = !(config().get("cacheEnabled") !== false);
          await config().update("cacheEnabled", next, true);
          if (!next) {
            if (state.cache && typeof state.cache.clear === "function") state.cache.clear();
            if (state.cacheFastIndex && typeof state.cacheFastIndex.clear === "function") state.cacheFastIndex.clear();
            if (state.negativeCache && typeof state.negativeCache.clear === "function") state.negativeCache.clear();
            state.recentSuggestions = [];
          }
          vscode.window.showInformationMessage(`DS 本地补全缓存 -> ${next ? "已开启" : "已关闭"}`);
        } else if (picked.value === "__fetchModels") {
          await fetchModelsAction();
        } else if (picked.value === "__setApiKey") {
          await setApiKeyAction();
        } else if (picked.value === "__showStats") {
          showStatsAction();
        }
      } else if (picked.kind === "diagnostics" || picked.value === "__showDiagnostics") {
        showDiagnosticsAction();
      } else {
        await applyModelSelection(picked.value, picked.label);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.toggleEnabled", toggleEnabledAction)
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.snooze", (mins) => snoozeAction(mins))
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.toggleCurrentLanguage", toggleCurrentLanguageAction)
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.fetchModels", fetchModelsAction)
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.setApiKey", setApiKeyAction)
  );

  // Stats & diagnostics
  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.showStats", showStatsAction)
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.showDiagnostics", showDiagnosticsAction)
  );

  // No API key? Prompt once (after SecretStorage check when available)
  if (secretInitPromise && typeof secretInitPromise.then === "function") {
    secretInitPromise.then(() => {
      if (state.context === context && !getApiKey()) showMissingApiKeyWarning();
    });
  } else if (!getApiKey()) {
    showMissingApiKeyWarning();
  }
}

module.exports = {
  MULTI_LINE_MODES,
  initStatusBar,
  updateStatusBarModel,
  showStatus,
  flashError,
  showMissingApiKeyWarning,
  applyThinkingLevel,
  applyMultiLineMode,
  switchMultiLineModeAction,
  snoozeAction,
  toggleCurrentLanguageAction,
  showStatsAction,
  showDiagnosticsAction,
  registerUiCommands,
};
