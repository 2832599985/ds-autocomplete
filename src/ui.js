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
const { config, outputChannel, dbg, getApiKey, setSecretApiKey } = require("./config");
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

function updateStatusBarModel() {
  if (!state.statusBar) return;
  const enabled = config().get("enabled") !== false;
  const model = config().get("model");
  const entry = _availableModels.find(
    (m) => m.value === model || String(model || "").endsWith("/" + m.value)
  );
  const label = entry ? entry.label.replace("DeepSeek ", "") : model;
  const thinkCfg = resolveThinkingConfig(config().get("chatThinking"));
  const modeEntry = getMultiLineModeEntry();

  const editor = vscode.window.activeTextEditor;
  const lang = (editor && editor.document) ? editor.document.languageId : "";
  const disabled = (config().get("disabledLanguages") || []).includes(lang);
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

  if (!enabled) {
    state.statusBar.text = `$(circle-slash) DS 已暂停 · ${thinkCfg.shortLabel}`;
    state.statusBar.tooltip =
      `DeepSeek: ${label} · 已暂停自动补全 · 思考: ${thinkCfg.label}${modeTip}${lang ? ` (${lang})` : ""}${ttftTip}${circuitTip}`;
    return;
  }

  const langIcon = disabled ? "$(circle-slash)" : "$(symbol-text)";
  state.statusBar.text = `${langIcon} DS ${label} · ${thinkCfg.shortLabel}`;
  state.statusBar.tooltip = disabled
    ? `DeepSeek: ${label} · 思考: ${thinkCfg.label}${modeTip} (disabled for ${lang} — check dsAutocomplete.disabledLanguages)${ttftTip}${circuitTip}`
    : `DeepSeek: ${label} · 思考: ${thinkCfg.label}${modeTip}${lang ? ` (${lang})` : ""}${ttftTip}${circuitTip}`;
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
  await config().update("enabled", nextEnabled, true);
  updateStatusBarModel();
  vscode.window.showInformationMessage(
    nextEnabled ? "DS 代码自动补全已恢复" : "DS 代码自动补全已暂停"
  );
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
  vscode.window.showInformationMessage(
    `DS Autocomplete v${EXTENSION_VERSION} · ${cfg.get("model")}\n` +
      `补全 ${s.shown} 次 · 接受 ${s.accepted} (${rate}%) · 缓存命中 ${s.cacheHits} (${cacheRate}%)\n` +
      `API 请求 ${s.requests} 次 · 重试 ${s.retries} 次 · 约 ${s.tokensUsed} tokens${ttftPart}\n` +
      `合并命中 ${s.coalesceHits || 0} · 负缓存跳过 ${s.negativeCacheHits || 0} · 熔断跳过 ${s.circuitOpenSkips || 0} · 链路状态 ${circuitStateText}`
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
        e.affectsConfiguration("dsAutocomplete.maxTokens")
      ) {
        if (state.cache && typeof state.cache.clear === "function") {
          state.cache.clear();
        }
        if (state.cacheFastIndex && typeof state.cacheFastIndex.clear === "function") {
          state.cacheFastIndex.clear();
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
      if (e.affectsConfiguration("dsAutocomplete.apiBase")) {
        state.remoteModels = [];
        state.remoteModelsApiBase = "";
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

      const isEnabled = config().get("enabled") !== false;
      const curModeEntry = getMultiLineModeEntry();
      const actionItems = [
        {
          label: isEnabled ? "暂停代码自动补全" : "恢复代码自动补全",
          description: isEnabled ? "临时关闭行内幽灵文（保留 AI 修改与生成注释）" : "重新开启行内幽灵文补全",
          value: "__toggleEnabled",
          kind: "action",
        },
        {
          label: `$(settings-gear) 补全长度策略: ${curModeEntry.label}`,
          description: `当前: ${curModeEntry.shortLabel} · 选择 Smart (auto) / Line (never) / Block (always)`,
          value: "__switchMultiLineMode",
          kind: "action",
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
      } else if (picked.kind === "action") {
        if (picked.value === "__toggleEnabled") {
          await toggleEnabledAction();
        } else if (picked.value === "__switchMultiLineMode") {
          await switchMultiLineModeAction();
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
  showStatsAction,
  showDiagnosticsAction,
  registerUiCommands,
};
