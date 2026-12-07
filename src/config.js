"use strict";

const fs = require("fs");
const path = require("path");
const vscode = require("vscode");
const {
  DEFAULT_MODEL,
  DEFAULT_FIM_URL,
  EDITABLE_URI_SCHEMES,
  getDocumentUriScheme,
  matchesBuiltinSensitiveOrNoise,
  compileIgnorePattern,
  evaluateIgnoreRules,
} = require("./constants");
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
    if (
      scheme === "output" ||
      scheme === "git" ||
      scheme === "debug" ||
      scheme === "vscode-scm" ||
      scheme === "vscode-merge" ||
      scheme === "vscode-diff"
    ) {
      return true;
    }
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
    return Array.from(EDITABLE_URI_SCHEMES).map((scheme) => ({ scheme }));
  }
  return langs.map((l) => ({ language: l }));
}

/** Checks runtime dynamic enabledLanguages filter (populated when setting changes at runtime). */
function isLanguageAllowedByDynamicSetting(languageId) {
  if (!Array.isArray(state.dynamicEnabledLangs)) return true;
  if (state.dynamicEnabledLangs.includes("*")) return true;
  return state.dynamicEnabledLangs.includes(languageId);
}

// ══════════════════════════════════════════════════════════════════════
// Snooze (限时静音) & Dual-Track NES 配置解析 & 全链路隐私/忽略文件过滤
// ══════════════════════════════════════════════════════════════════════

function isSnoozed(now = Date.now()) {
  if (!state.snoozeUntil || state.snoozeUntil <= 0) return false;
  if (now >= state.snoozeUntil) {
    state.snoozeUntil = 0;
    if (state.snoozeTimer) {
      clearTimeout(state.snoozeTimer);
      state.snoozeTimer = null;
    }
    return false;
  }
  return true;
}

function getSnoozeRemainingMs(now = Date.now()) {
  return isSnoozed(now) ? Math.max(0, state.snoozeUntil - now) : 0;
}

function setSnooze(durationMs, onExpire) {
  if (state.snoozeTimer) {
    clearTimeout(state.snoozeTimer);
    state.snoozeTimer = null;
  }
  const ms = typeof durationMs === "number" && Number.isFinite(durationMs) ? Math.round(durationMs) : 0;
  if (ms <= 0) {
    state.snoozeUntil = 0;
    return 0;
  }
  state.snoozeUntil = Date.now() + ms;
  const timer = setTimeout(() => {
    state.snoozeTimer = null;
    state.snoozeUntil = 0;
    if (typeof onExpire === "function") {
      try { onExpire(); } catch {}
    }
  }, ms);
  if (timer && typeof timer.unref === "function") timer.unref();
  state.snoozeTimer = timer;
  return state.snoozeUntil;
}

function resolveNesConfig(cfg = config()) {
  const mainModel = String((cfg && cfg.get("model")) || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
  const mainBase = String((cfg && cfg.get("apiBase")) || DEFAULT_FIM_URL).trim() || DEFAULT_FIM_URL;
  const mainKey = String(getApiKey() || "").trim();

  const nesModel = String((cfg && cfg.get("nesModel")) || "").trim() || mainModel;
  const nesApiBase = String((cfg && cfg.get("nesApiBase")) || "").trim() || mainBase;
  const nesApiKey = String((cfg && cfg.get("nesApiKey")) || "").trim() || mainKey;
  const rawFmt = String((cfg && cfg.get("nesPromptFormat")) || "json").trim().toLowerCase();
  const promptFormat = rawFmt === "zeta" ? "zeta" : "json";

  return {
    model: nesModel,
    apiBase: nesApiBase,
    apiKey: nesApiKey,
    promptFormat,
  };
}

const IGNORE_CACHE_TTL_MS = 15000;
const IGNORE_FILENAMES = [".gitignore", ".cursorignore", ".dsignore"];

function isPathInsideRoot(rootDir, targetPath) {
  if (!rootDir || !targetPath) return false;
  const normRoot = process.platform === "win32" ? path.resolve(rootDir).toLowerCase() : path.resolve(rootDir);
  const normTarget = process.platform === "win32" ? path.resolve(targetPath).toLowerCase() : path.resolve(targetPath);
  if (normTarget === normRoot) return true;
  const rel = path.relative(normRoot, normTarget);
  return Boolean(rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveWorkspaceRootForPath(fsPath, docUri) {
  try {
    if (docUri && vscode.workspace && typeof vscode.workspace.getWorkspaceFolder === "function") {
      const wf = vscode.workspace.getWorkspaceFolder(docUri);
      if (wf && wf.uri && wf.uri.fsPath) return wf.uri.fsPath;
    }
    if (vscode.workspace && Array.isArray(vscode.workspace.workspaceFolders)) {
      for (const wf of vscode.workspace.workspaceFolders) {
        const root = wf && wf.uri && wf.uri.fsPath;
        if (root && fsPath && isPathInsideRoot(root, fsPath)) return root;
      }
    }
  } catch {}
  if (!fsPath) return "";
  try {
    let dir = path.dirname(fsPath);
    if (!fs.existsSync(dir)) return "";
    let outermostMatch = "";
    for (let depth = 0; depth < 6; depth++) {
      for (const ig of [".dsignore", ".cursorignore", ".gitignore"]) {
        if (fs.existsSync(path.join(dir, ig))) {
          outermostMatch = dir;
          break;
        }
      }
      const parent = path.dirname(dir);
      if (!parent || parent === dir) break;
      dir = parent;
    }
    if (outermostMatch) return outermostMatch;
  } catch {}
  return "";
}

function loadWorkspaceIgnoreRules(rootDir) {
  if (!rootDir) return [];
  const cache = state.ignoreRulesCache || (state.ignoreRulesCache = new Map());
  const cacheKey = process.platform === "win32" ? path.resolve(rootDir).toLowerCase() : path.resolve(rootDir);
  const now = Date.now();
  const hit = cache.get(cacheKey);
  if (hit && now - hit.loadedAt < IGNORE_CACHE_TTL_MS) {
    return hit.rules;
  }
  const rules = [];
  try {
    if (fs.existsSync(rootDir)) {
      for (const fname of IGNORE_FILENAMES) {
        const full = path.join(rootDir, fname);
        if (!fs.existsSync(full)) continue;
        const raw = fs.readFileSync(full, "utf8");
        for (const line of raw.split(/\r?\n/)) {
          const compiled = compileIgnorePattern(line);
          if (compiled) rules.push(compiled);
        }
      }
    }
  } catch {}
  if (cache.size >= 48) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(cacheKey, { loadedAt: now, rules });
  return rules;
}

function evaluateHierarchicalIgnoreRules(rootDir, targetFsPath) {
  if (!rootDir || !targetFsPath || !isPathInsideRoot(rootDir, targetFsPath)) return false;
  const relPosix = path.relative(rootDir, targetFsPath).replace(/\\/g, "/");
  if (!relPosix || relPosix.startsWith("..")) return false;

  const parts = relPosix.split("/").filter(Boolean);
  let ignored = false;
  let curDir = rootDir;
  for (let depth = 0; depth < parts.length; depth++) {
    const dirRules = loadWorkspaceIgnoreRules(curDir);
    if (dirRules.length > 0) {
      const subRel = parts.slice(depth).join("/");
      for (const r of dirRules) {
        if (r && r.regex && r.regex.test(subRel)) {
          ignored = !r.negated;
        }
      }
    }
    if (depth < parts.length - 1) {
      curDir = path.join(curDir, parts[depth]);
    }
  }
  return ignored;
}

/**
 * Unified privacy & noise barrier for active file, neighbor open tabs, recentEdits, and NES.
 */
function isSensitiveOrIgnoredDocument(docOrUri) {
  if (!docOrUri) return false;
  let fsPath = "";
  let uriStr = "";
  let uriObj = null;
  if (typeof docOrUri === "string") {
    uriStr = docOrUri;
    if (/^file:\/\//i.test(uriStr)) {
      try {
        const parsed = vscode.Uri && typeof vscode.Uri.parse === "function" ? vscode.Uri.parse(uriStr) : null;
        if (parsed && parsed.fsPath) fsPath = String(parsed.fsPath);
      } catch {}
    } else if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(uriStr)) {
      fsPath = uriStr;
    }
  } else if (docOrUri.uri) {
    uriObj = docOrUri.uri;
    fsPath = String(docOrUri.uri.fsPath || "");
    uriStr = typeof docOrUri.uri.toString === "function" ? docOrUri.uri.toString() : "";
  } else {
    uriObj = docOrUri;
    fsPath = String(docOrUri.fsPath || "");
    uriStr = typeof docOrUri.toString === "function" ? docOrUri.toString() : "";
  }

  if (matchesBuiltinSensitiveOrNoise(fsPath || uriStr)) return true;
  if (uriStr && uriStr !== fsPath && matchesBuiltinSensitiveOrNoise(uriStr)) return true;

  if (fsPath) {
    const rootDir = resolveWorkspaceRootForPath(fsPath, uriObj);
    if (rootDir && evaluateHierarchicalIgnoreRules(rootDir, fsPath)) {
      return true;
    }
  }
  return false;
}

/** Detects whether a document/editor sits inside an embedded Peek Definition/References widget. */
function isPeekViewEditor(editor, document) {
  const doc = (editor && editor.document) || document;
  const uriStr = doc && doc.uri && typeof doc.uri.toString === "function" ? doc.uri.toString() : "";
  if (/[?#].*(?:peek|reference)/i.test(uriStr)) return true;
  if (editor && editor.viewColumn === undefined) {
    const active = vscode.window && vscode.window.activeTextEditor;
    if (active && active !== editor && active.viewColumn !== undefined) {
      return true;
    }
  }
  return false;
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
  isSnoozed,
  getSnoozeRemainingMs,
  setSnooze,
  resolveNesConfig,
  loadWorkspaceIgnoreRules,
  isSensitiveOrIgnoredDocument,
  isPeekViewEditor,
};
