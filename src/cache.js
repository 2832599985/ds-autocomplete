"use strict";

const { state } = require("./state");
const { statBump } = require("./stats");

// ══════════════════════════════════════════════════════════════════════
// 补全缓存 — 相同上下文 5 分钟内秒回，key = 模型+prefix尾+suffix头
// 建议历史 — widget/IME/竞态清掉状态时的恢复缓冲
// ══════════════════════════════════════════════════════════════════════

const CACHE_MAX = 120;
const CACHE_TTL = 5 * 60 * 1000;

function hashStr(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return h.toString(36);
}

function cacheKey(prefix, suffix, model, multiLineTag = "", apiBase = "") {
  // 缓存 key: prefix 末尾 1500 + suffix 开头 400 (按模式与网关隔离)
  const baseKey = hashStr(prefix.slice(-1500)) + "|" + hashStr(suffix.slice(0, 400));
  if (!multiLineTag && !apiBase) {
    return model + "|" + baseKey;
  }
  return model + "|" + String(multiLineTag) + "|" + hashStr(String(apiBase)) + "|" + baseKey;
}

function cacheGet(key) {
  const hit = state.cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.time > CACHE_TTL) {
    state.cache.delete(key);
    return null;
  }
  // LRU 访问更新
  state.cache.delete(key);
  state.cache.set(key, hit);
  statBump("cacheHits");
  return hit.text;
}

function cacheSet(key, text, meta = null) {
  if (!text) return;
  const entry = { text, time: Date.now() };
  if (meta && typeof meta === "object") {
    if (meta.uri !== undefined) entry.uri = meta.uri;
    if (meta.line !== undefined) entry.line = meta.line;
    if (meta.linePrefix !== undefined) entry.linePrefix = meta.linePrefix;
    if (meta.suffixHead !== undefined) entry.suffixHead = meta.suffixHead;
    if (meta.model !== undefined) entry.model = meta.model;
    if (meta.multiLineTag !== undefined) entry.multiLineTag = meta.multiLineTag;
    if (meta.apiBase !== undefined) entry.apiBase = meta.apiBase;
  }
  state.cache.delete(key);
  state.cache.set(key, entry);
  if (state.cache.size > CACHE_MAX) {
    const oldest = state.cache.keys().next().value;
    state.cache.delete(oldest);
  }
}

/**
 * Look up a cached completion whose recorded line prefix is a strict prefix
 * of the current linePrefix (user typed 1..40 matching chars of the suggestion).
 */
function cacheGetSliding(query) {
  if (!query || typeof query.linePrefix !== "string" || state.cache.size === 0) return null;
  const { model, uri, line, linePrefix, suffixHead, multiLineTag, apiBase } = query;
  const now = Date.now();
  const entries = Array.from(state.cache.entries());
  for (let i = entries.length - 1; i >= 0; i--) {
    const [key, entry] = entries[i];
    if (!entry) continue;
    if (now - entry.time > CACHE_TTL) {
      state.cache.delete(key);
      continue;
    }
    if (typeof entry.linePrefix !== "string") continue;
    if (entry.model !== model || entry.uri !== uri || entry.line !== line || entry.suffixHead !== suffixHead) {
      continue;
    }
    if (multiLineTag !== undefined && entry.multiLineTag !== multiLineTag) continue;
    if (apiBase !== undefined && entry.apiBase !== apiBase) continue;
    if (linePrefix.length <= entry.linePrefix.length || !linePrefix.startsWith(entry.linePrefix)) {
      continue;
    }
    const typedExtra = linePrefix.slice(entry.linePrefix.length);
    if (typedExtra.length < 1 || typedExtra.length > 40) continue;
    if (!entry.text.startsWith(typedExtra)) continue;
    const remainder = entry.text.slice(typedExtra.length);
    if (remainder.trim().length === 0) continue;

    state.cache.delete(key);
    state.cache.set(key, entry);
    statBump("cacheHits");
    return remainder;
  }
  return null;
}

const RECENT_MAX = 8;
const HISTORY_TTL = 15000; // 15s — survives widget flicker + IME pause

function rememberSuggestion(sug) {
  // Dedup: same text at same position → just update timestamp
  const history = state.recentSuggestions;
  const last = history[history.length - 1];
  if (last && last.text === sug.text && last.uri === sug.uri && last.line === sug.line) {
    last.ts = Date.now();
    return;
  }
  history.push({
    text: sug.text,
    uri: sug.uri,
    line: sug.line,
    character: sug.character,
    ts: Date.now(),
  });
  const cutoff = Date.now() - HISTORY_TTL;
  state.recentSuggestions = history.filter((s) => s.ts > cutoff);
  if (state.recentSuggestions.length > RECENT_MAX) state.recentSuggestions.shift();
}

function recoverSuggestion(uri, pos) {
  const history = state.recentSuggestions;
  for (let i = history.length - 1; i >= 0; i--) {
    const s = history[i];
    if (Date.now() - s.ts > HISTORY_TTL) continue;
    if (s.uri !== uri || s.line !== pos.line || s.character > pos.character) continue;
    return { text: s.text, uri: s.uri, line: s.line, character: s.character };
  }
  return null;
}

module.exports = {
  CACHE_MAX,
  CACHE_TTL,
  hashStr,
  cacheKey,
  cacheGet,
  cacheGetSliding,
  cacheSet,
  RECENT_MAX,
  HISTORY_TTL,
  rememberSuggestion,
  recoverSuggestion,
};
