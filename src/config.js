"use strict";

const vscode = require("vscode");
const { getDocumentUriScheme } = require("./constants");
const { state } = require("./state");

const SECRET_API_KEY_NAME = "dsAutocomplete.apiKey";

function config() {
  return vscode.workspace.getConfiguration("dsAutocomplete");
}

// ══════════════════════════════════════════════════════════════════════
// 调试日志 — 输出到 "DS Autocomplete" 面板
// 只有设置开 debug 才输出；自带 2 秒去重防止刷屏
// ══════════════════════════════════════════════════════════════════════

function outputChannel() {
  if (!state.output) state.output = vscode.window.createOutputChannel("DS Autocomplete");
  return state.output;
}

function dbg(msg) {
  if (!state.debugEnabled) return;
  const now = Date.now();
  if (msg === state.lastDbgMsg && now - state.lastDbgTime < 2000) return;
  state.lastDbgMsg = msg;
  state.lastDbgTime = now;
  const t = new Date().toISOString().slice(11, 23);
  outputChannel().appendLine(`[${t}] ${msg}`);
}

// ══════════════════════════════════════════════════════════════════════
// SecretStorage API Key 层 — 同步读取缓存值，自动回退 settings.apiKey
// ══════════════════════════════════════════════════════════════════════

function initSecretKey(context) {
  state.secretApiKey = "";
  const secrets = context && context.secrets;
  if (!secrets || typeof secrets.get !== "function") return null;

  if (typeof secrets.onDidChange === "function" && Array.isArray(context.subscriptions)) {
    context.subscriptions.push(
      secrets.onDidChange((e) => {
        if (e && e.key && e.key !== SECRET_API_KEY_NAME) return;
        Promise.resolve(secrets.get(SECRET_API_KEY_NAME))
          .then((val) => {
            if (state.context === context) state.secretApiKey = val ? String(val) : "";
          })
          .catch(() => {});
      })
    );
  }

  return Promise.resolve(secrets.get(SECRET_API_KEY_NAME))
    .then((val) => {
      if (state.context === context) state.secretApiKey = val ? String(val) : "";
      return state.secretApiKey;
    })
    .catch(() => "");
}

function getApiKey() {
  return state.secretApiKey || config().get("apiKey") || "";
}

async function setSecretApiKey(value) {
  const str = value === undefined || value === null ? "" : String(value);
  state.secretApiKey = str;
  const secrets = state.context && state.context.secrets;
  if (secrets && typeof secrets.store === "function") {
    if (!str && typeof secrets.delete === "function") {
      await secrets.delete(SECRET_API_KEY_NAME);
    } else {
      await secrets.store(SECRET_API_KEY_NAME, str);
    }
    return;
  }
  await config().update("apiKey", str, true);
}

/** Returns true if the active editor or its document is read-only / non-writable. */
function isEditorReadonly(editor) {
  if (!editor || !editor.document) return true;
  const doc = editor.document;
  if (doc.isReadonly === true || editor.readOnly === true) return true;
  const scheme = getDocumentUriScheme(doc);
  if (scheme) {
    if (scheme === "output" || scheme === "git" || scheme === "debug" || scheme === "vscode-scm") return true;
    try {
      if (vscode.workspace && vscode.workspace.fs && typeof vscode.workspace.fs.isWritableFileSystem === "function") {
        if (vscode.workspace.fs.isWritableFileSystem(scheme) === false) return true;
      }
    } catch {}
  }
  return false;
}

/** Builds VS Code DocumentSelector array from dsAutocomplete.enabledLanguages. */
function getLanguageSelectors(cfg = config()) {
  const rawLangs = cfg.get("enabledLanguages");
  const langs = Array.isArray(rawLangs) ? [...new Set(rawLangs.filter((l) => typeof l === "string" && l.trim()))] : ["*"];
  if (langs.length === 0 || langs.includes("*")) {
    return [{ scheme: "file" }, { scheme: "untitled" }, { scheme: "vscode-userdata" }];
  }
  return langs.map((l) => ({ language: l }));
}

/** Checks runtime dynamic enabledLanguages filter (populated when setting changes at runtime). */
function isLanguageAllowedByDynamicSetting(languageId) {
  if (!Array.isArray(state.dynamicEnabledLangs)) return true;
  if (state.dynamicEnabledLangs.includes("*")) return true;
  return state.dynamicEnabledLangs.includes(languageId);
}

module.exports = {
  SECRET_API_KEY_NAME,
  config,
  outputChannel,
  dbg,
  initSecretKey,
  getApiKey,
  setSecretApiKey,
  isEditorReadonly,
  getLanguageSelectors,
  isLanguageAllowedByDynamicSetting,
};
