"use strict";

const crypto = require("crypto");
const { safeLineAt, isAutoCloseCompatibleSuffix } = require("./constants");
const { state } = require("./state");
const { statBump, isSuggestionBlacklisted } = require("./stats");

// ══════════════════════════════════════════════════════════════════════
// 补全缓存 — 相同上下文 5 分钟内秒回，key = 模型+prefix尾+suffix头
// 快速行索引缓存 (30s TTL) + 飞行中同位置请求合并器 + 建议历史恢复缓冲
// ══════════════════════════════════════════════════════════════════════

const CACHE_MAX = 120;
const CACHE_TTL = 5 * 60 * 1000;
const FAST_CACHE_TTL = 30 * 1000;
const MAX_COALESCE_TYPED_CHARS = 24;
const DEFAULT_COALESCE_GRACE_MS = 350;
const NEGATIVE_CACHE_MAX = 64;
const NEGATIVE_EMPTY_TTL_MS = 8000;
const NEGATIVE_REJECT_TTL_MS = 12000;

function hashStr(s) {
  return crypto
    .createHash("sha256")
    .update(String(s || ""), "utf8")
    .digest("hex")
    .slice(0, 24);
}

function makeFastBucketKey(model, uri, line) {
  return String(model || "") + "|" + String(uri || "") + "|" + String(line);
}

function removeEntryFromFastIndex(key, entry) {
  if (!entry || entry.uri === undefined || typeof entry.line !== "number") return;
  const bKey = makeFastBucketKey(entry.model, entry.uri, entry.line);
  const bucket = state.cacheFastIndex.get(bKey);
  if (!bucket) return;
  bucket.delete(key);
  if (bucket.size === 0) state.cacheFastIndex.delete(bKey);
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
    removeEntryFromFastIndex(key, hit);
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
  if (state.cache.size === 0 && state.cacheFastIndex.size > 0) {
    state.cacheFastIndex.clear();
  }
  const existing = state.cache.get(key);
  if (existing) {
    removeEntryFromFastIndex(key, existing);
    state.cache.delete(key);
  }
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
  state.cache.set(key, entry);
  if (entry.uri !== undefined && typeof entry.line === "number") {
    const bKey = makeFastBucketKey(entry.model, entry.uri, entry.line);
    let bucket = state.cacheFastIndex.get(bKey);
    if (!bucket) {
      bucket = new Map();
      state.cacheFastIndex.set(bKey, bucket);
    } else {
      bucket.delete(key);
      // Refresh bucket recency in LRU order
      state.cacheFastIndex.delete(bKey);
      state.cacheFastIndex.set(bKey, bucket);
    }
    bucket.set(key, entry);
    if (state.cacheFastIndex.size > CACHE_MAX) {
      const oldestBucketKey = state.cacheFastIndex.keys().next().value;
      if (oldestBucketKey !== undefined) state.cacheFastIndex.delete(oldestBucketKey);
    }
  }
  if (state.cache.size > CACHE_MAX) {
    const oldest = state.cache.keys().next().value;
    const oldestEntry = state.cache.get(oldest);
    state.cache.delete(oldest);
    removeEntryFromFastIndex(oldest, oldestEntry);
  }
}

function trimAddedAutoCloser(text, addedCloser) {
  if (!addedCloser || !text) return text;
  if (!text.includes("\n") && text.endsWith(addedCloser)) {
    const trimmed = text.slice(0, -addedCloser.length);
    return trimmed;
  }
  return text;
}

function matchFastEntry(entry, linePrefix, suffixHead, model, uri, line) {
  if (typeof entry.linePrefix !== "string") return null;
  if (entry.model !== model || entry.uri !== uri || entry.line !== line) {
    return null;
  }
  const sufCompat = isAutoCloseCompatibleSuffix(entry.suffixHead, suffixHead);
  if (!sufCompat.ok) return null;

  if (entry.linePrefix === linePrefix) {
    const outExact = trimAddedAutoCloser(entry.text, sufCompat.addedCloser);
    if (outExact && outExact.trim().length > 0) {
      return { text: outExact, isExactLine: true };
    }
    return null;
  }
  if (linePrefix.length <= entry.linePrefix.length || !linePrefix.startsWith(entry.linePrefix)) {
    return null;
  }
  const typedExtra = linePrefix.slice(entry.linePrefix.length);
  if (typedExtra.length < 1 || typedExtra.length > 40) return null;
  if (!entry.text.startsWith(typedExtra)) return null;
  const remainder = trimAddedAutoCloser(entry.text.slice(typedExtra.length), sufCompat.addedCloser);
  if (!remainder || remainder.trim().length === 0) return null;
  return { text: remainder, isExactLine: false };
}

/**
 * Line-indexed fast cache lookup with 30s TTL supporting both exact line-prefix
 * hits and 1..40 char prefix-sliding remainders without scanning full cache.
 */
function cacheGetFastHit(modelOrQuery, uriArg, lineArg, linePrefixArg, suffixHeadArg) {
  if (state.cache.size === 0) {
    if (state.cacheFastIndex.size > 0) state.cacheFastIndex.clear();
    return null;
  }
  let model = modelOrQuery;
  let uri = uriArg;
  let line = lineArg;
  let linePrefix = linePrefixArg;
  let suffixHead = suffixHeadArg;
  if (modelOrQuery && typeof modelOrQuery === "object") {
    ({ model, uri, line, linePrefix, suffixHead } = modelOrQuery);
  }
  if (typeof linePrefix !== "string" || typeof line !== "number") return null;

  const now = Date.now();
  const bKey = makeFastBucketKey(model, uri, line);
  const bucket = state.cacheFastIndex.get(bKey);
  if (bucket && bucket.size > 0) {
    const entries = Array.from(bucket.entries());
    for (let i = entries.length - 1; i >= 0; i--) {
      const [key, entry] = entries[i];
      if (!entry || state.cache.get(key) !== entry) {
        bucket.delete(key);
        continue;
      }
      if (now - entry.time > FAST_CACHE_TTL) {
        bucket.delete(key);
        if (now - entry.time > CACHE_TTL) state.cache.delete(key);
        continue;
      }
      const matched = matchFastEntry(entry, linePrefix, suffixHead, model, uri, line);
      if (!matched) continue;
      bucket.delete(key);
      bucket.set(key, entry);
      state.cache.delete(key);
      state.cache.set(key, entry);
      statBump("cacheHits");
      return matched;
    }
    if (bucket.size === 0) state.cacheFastIndex.delete(bKey);
    return null;
  }

  // Fallback only when cache was populated externally bypassing cacheSet
  if (state.cacheFastIndex.size === 0 && state.cache.size > 0) {
    const entries = Array.from(state.cache.entries());
    for (let i = entries.length - 1; i >= 0; i--) {
      const [key, entry] = entries[i];
      if (!entry || now - entry.time > FAST_CACHE_TTL) continue;
      const matched = matchFastEntry(entry, linePrefix, suffixHead, model, uri, line);
      if (!matched) continue;
      state.cache.delete(key);
      state.cache.set(key, entry);
      statBump("cacheHits");
      return matched;
    }
  }
  return null;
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
      removeEntryFromFastIndex(key, entry);
      continue;
    }
    if (typeof entry.linePrefix !== "string") continue;
    if (entry.model !== model || entry.uri !== uri || entry.line !== line) {
      continue;
    }
    const sufCompat = isAutoCloseCompatibleSuffix(entry.suffixHead, suffixHead);
    if (!sufCompat.ok) continue;
    if (multiLineTag !== undefined && entry.multiLineTag !== multiLineTag) continue;
    if (apiBase !== undefined && entry.apiBase !== apiBase) continue;
    if (linePrefix.length <= entry.linePrefix.length || !linePrefix.startsWith(entry.linePrefix)) {
      continue;
    }
    const typedExtra = linePrefix.slice(entry.linePrefix.length);
    if (typedExtra.length < 1 || typedExtra.length > 40) continue;
    if (!entry.text.startsWith(typedExtra)) continue;
    const remainder = trimAddedAutoCloser(entry.text.slice(typedExtra.length), sufCompat.addedCloser);
    if (!remainder || remainder.trim().length === 0) continue;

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
  if (!sug || !sug.text) return;
  // Dedup: same text at same position & prefix → just update timestamp
  const history = state.recentSuggestions;
  const last = history[history.length - 1];
  if (
    last &&
    last.text === sug.text &&
    last.uri === sug.uri &&
    last.line === sug.line &&
    last.character === sug.character &&
    last.linePrefix === sug.linePrefix
  ) {
    last.ts = Date.now();
    if (sug.suffixHead !== undefined) last.suffixHead = sug.suffixHead;
    return;
  }
  history.push({
    text: sug.text,
    uri: sug.uri,
    line: sug.line,
    character: sug.character,
    linePrefix: typeof sug.linePrefix === "string" ? sug.linePrefix : undefined,
    suffixHead: typeof sug.suffixHead === "string" ? sug.suffixHead : undefined,
    version: typeof sug.version === "number" ? sug.version : undefined,
    ts: Date.now(),
  });
  const cutoff = Date.now() - HISTORY_TTL;
  state.recentSuggestions = history.filter((s) => s.ts > cutoff);
  if (state.recentSuggestions.length > RECENT_MAX) state.recentSuggestions.shift();
}

function recoverSuggestion(uri, pos, document = null) {
  const history = state.recentSuggestions;
  const curLineText = document ? safeLineAt(document, pos.line).text : null;
  const curLinePrefix = curLineText !== null ? curLineText.slice(0, pos.character) : "";
  for (let i = history.length - 1; i >= 0; i--) {
    const s = history[i];
    if (Date.now() - s.ts > HISTORY_TTL) continue;
    if (s.uri !== uri || s.line !== pos.line || s.character > pos.character) continue;
    if (curLineText !== null && typeof s.linePrefix === "string") {
      // Prevent dirty prefix cross-talk when earlier tokens on the same line were edited
      if (curLineText.slice(0, s.character) !== s.linePrefix) continue;
    }
    if (isSuggestionBlacklisted(uri, pos.line, curLinePrefix, s.text)) {
      continue;
    }
    return {
      text: s.text,
      uri: s.uri,
      line: s.line,
      character: s.character,
      linePrefix: s.linePrefix,
      suffixHead: s.suffixHead,
    };
  }
  return null;
}

let _nextCoalescerId = 0;

function unpackCoalesceArgs(modelOrOpts, uri, line, linePrefix, suffixHead, cancelFn, extraOpts) {
  if (modelOrOpts && typeof modelOrOpts === "object") {
    return {
      model: String(modelOrOpts.model || ""),
      uri: String(modelOrOpts.uri || ""),
      line: Number(modelOrOpts.line),
      linePrefix: typeof modelOrOpts.linePrefix === "string" ? modelOrOpts.linePrefix : "",
      suffixHead: String(modelOrOpts.suffixHead || ""),
      cancelFn: typeof modelOrOpts.cancelFn === "function" ? modelOrOpts.cancelFn : () => {},
      speculative: Boolean(modelOrOpts.speculative),
    };
  }
  return {
    model: String(modelOrOpts || ""),
    uri: String(uri || ""),
    line: Number(line),
    linePrefix: typeof linePrefix === "string" ? linePrefix : "",
    suffixHead: String(suffixHead || ""),
    cancelFn: typeof cancelFn === "function" ? cancelFn : () => {},
    speculative: Boolean(extraOpts && extraOpts.speculative),
  };
}

function isSlotCompatible(slot, q) {
  if (!slot || slot.completed) return false;
  if (
    slot.model !== q.model ||
    slot.uri !== q.uri ||
    slot.line !== q.line
  ) {
    return false;
  }
  if (!isAutoCloseCompatibleSuffix(slot.suffixHead, q.suffixHead).ok) {
    return false;
  }
  if (!q.linePrefix.startsWith(slot.linePrefix)) return false;
  const typedLen = q.linePrefix.length - slot.linePrefix.length;
  return typedLen >= 0 && typedLen <= MAX_COALESCE_TYPED_CHARS;
}

function terminateCoalescerSlot(slot) {
  if (!slot) return;
  slot.graceToken++;
  if (slot.graceTimer) {
    clearTimeout(slot.graceTimer);
    slot.graceTimer = null;
  }
  if (state.coalescerSlot && state.coalescerSlot.id === slot.id) {
    state.coalescerSlot = null;
  }
  if (state.speculativeCoalescerSlot && state.speculativeCoalescerSlot.id === slot.id) {
    state.speculativeCoalescerSlot = null;
  }
  if (slot.completed) return;
  slot.completed = true;
  if (typeof slot._resolve === "function") {
    slot._resolve(null);
  }
  try {
    slot.cancelFn();
  } catch {}
}

/**
 * Dual-slot in-flight coalescer (`interactiveSlot` + `speculativeSlot`) so chainedTab
 * on line N never prematurely kills a speculative next-line prefetch on line N+1.
 */
class InFlightCompletionCoalescer {
  register(model, uri, line, linePrefix, suffixHead, cancelFn, extraOpts) {
    const q = unpackCoalesceArgs(model, uri, line, linePrefix, suffixHead, cancelFn, extraOpts);
    const slotField = q.speculative ? "speculativeCoalescerSlot" : "coalescerSlot";
    if (state[slotField]) {
      terminateCoalescerSlot(state[slotField]);
    }
    let resolveFn = null;
    const promise = new Promise((resolve) => {
      resolveFn = resolve;
    });
    const slot = {
      id: ++_nextCoalescerId,
      speculative: q.speculative,
      model: q.model,
      uri: q.uri,
      line: q.line,
      linePrefix: q.linePrefix,
      suffixHead: q.suffixHead,
      cancelFn: q.cancelFn,
      waiters: 0,
      callerCancelled: false,
      completed: false,
      graceTimer: null,
      graceToken: 0,
      promise,
      _resolve: resolveFn,
      complete(result) {
        if (slot.completed) return false;
        slot.completed = true;
        slot.graceToken++;
        if (slot.graceTimer) {
          clearTimeout(slot.graceTimer);
          slot.graceTimer = null;
        }
        if (state.coalescerSlot && state.coalescerSlot.id === slot.id) {
          state.coalescerSlot = null;
        }
        if (state.speculativeCoalescerSlot && state.speculativeCoalescerSlot.id === slot.id) {
          state.speculativeCoalescerSlot = null;
        }
        slot._resolve(result === undefined ? null : result);
        return true;
      },
      markCallerCancelled(graceMs = DEFAULT_COALESCE_GRACE_MS) {
        coalescerInstance.detachWithGrace(slot, graceMs);
      },
      dispose() {
        terminateCoalescerSlot(slot);
      },
    };
    state[slotField] = slot;
    return slot;
  }

  hasCompatibleInFlight(model, uri, line, linePrefix, suffixHead) {
    const q = unpackCoalesceArgs(model, uri, line, linePrefix, suffixHead);
    return (
      isSlotCompatible(state.coalescerSlot, q) ||
      isSlotCompatible(state.speculativeCoalescerSlot, q)
    );
  }

  tryAdopt(model, uri, line, linePrefix, suffixHead) {
    const q = unpackCoalesceArgs(model, uri, line, linePrefix, suffixHead);
    let slot = null;
    if (isSlotCompatible(state.coalescerSlot, q)) {
      slot = state.coalescerSlot;
    } else if (isSlotCompatible(state.speculativeCoalescerSlot, q)) {
      slot = state.speculativeCoalescerSlot;
    }
    if (!slot) return null;

    slot.graceToken++;
    if (slot.graceTimer) {
      clearTimeout(slot.graceTimer);
      slot.graceTimer = null;
    }
    slot.waiters++;
    const extraTyped = q.linePrefix.slice(slot.linePrefix.length);
    const sufCompat = isAutoCloseCompatibleSuffix(slot.suffixHead, q.suffixHead);
    const graceMs = DEFAULT_COALESCE_GRACE_MS;
    let detached = false;
    const cancelAdopt = () => {
      if (detached) return;
      detached = true;
      if (slot.waiters > 0) slot.waiters--;
      if (!slot.completed && slot.callerCancelled && slot.waiters === 0) {
        this.detachWithGrace(slot, graceMs);
      }
    };
    return {
      slot,
      promise: slot.promise.then((val) =>
        typeof val === "string" ? trimAddedAutoCloser(val, sufCompat.addedCloser) : val
      ),
      cancelAdopt,
      extraTyped,
    };
  }

  detachWithGrace(slotArg, graceMs = DEFAULT_COALESCE_GRACE_MS) {
    const slot = slotArg || state.coalescerSlot;
    if (!slot || slot.completed) return;
    slot.callerCancelled = true;
    if (slot.waiters > 0) return;

    const ms = typeof graceMs === "number" && graceMs >= 0 ? graceMs : DEFAULT_COALESCE_GRACE_MS;
    if (ms <= 0) {
      terminateCoalescerSlot(slot);
      return;
    }

    slot.graceToken++;
    const token = slot.graceToken;
    if (slot.graceTimer) {
      clearTimeout(slot.graceTimer);
      slot.graceTimer = null;
    }
    const timer = setTimeout(() => {
      if (
        !slot.completed &&
        slot.callerCancelled &&
        slot.waiters === 0 &&
        slot.graceToken === token
      ) {
        terminateCoalescerSlot(slot);
      }
    }, ms);
    if (typeof timer.unref === "function") timer.unref();
    if (!slot.completed) {
      slot.graceTimer = timer;
    } else {
      clearTimeout(timer);
    }
  }

  clear() {
    if (state.coalescerSlot) {
      terminateCoalescerSlot(state.coalescerSlot);
    }
    if (state.speculativeCoalescerSlot) {
      terminateCoalescerSlot(state.speculativeCoalescerSlot);
    }
  }
}

const coalescerInstance = new InFlightCompletionCoalescer();
InFlightCompletionCoalescer.register = (...a) => coalescerInstance.register(...a);
InFlightCompletionCoalescer.hasCompatibleInFlight = (...a) => coalescerInstance.hasCompatibleInFlight(...a);
InFlightCompletionCoalescer.tryAdopt = (...a) => coalescerInstance.tryAdopt(...a);
InFlightCompletionCoalescer.detachWithGrace = (...a) => coalescerInstance.detachWithGrace(...a);
InFlightCompletionCoalescer.clear = () => coalescerInstance.clear();

let negativeNowProvider = () => Date.now();

function setNegativeCacheNowProvider(fn) {
  negativeNowProvider = typeof fn === "function" ? fn : () => Date.now();
}

function normalizeNegativeQuery(query) {
  if (!query || typeof query !== "object") return null;
  const lineNum = Number(query.line);
  if (!Number.isFinite(lineNum)) return null;
  return {
    model: String(query.model || ""),
    uri: String(query.uri || ""),
    line: lineNum,
    linePrefix: typeof query.linePrefix === "string" ? query.linePrefix : "",
    suffixHead: String(query.suffixHead || ""),
  };
}

function makeNegativeKey(q) {
  return JSON.stringify([q.model, q.uri, q.line, q.linePrefix, q.suffixHead]);
}

function pruneExpiredNegativeEntries(now) {
  if (!state.negativeCache || state.negativeCache.size === 0) return;
  for (const [k, entry] of state.negativeCache.entries()) {
    if (!entry || now - entry.createdAt > entry.ttlMs) {
      state.negativeCache.delete(k);
    }
  }
}

function negativeCacheSet(query, reason = "empty", ttlMs) {
  const q = normalizeNegativeQuery(query);
  if (!q) return false;
  if (!state.negativeCache) state.negativeCache = new Map();
  const key = makeNegativeKey(q);
  const normReason = String(reason || "empty");
  let effectiveTtl;
  if (ttlMs !== undefined && ttlMs !== null) {
    if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0) {
      state.negativeCache.delete(key);
      return false;
    }
    effectiveTtl = ttlMs;
  } else {
    effectiveTtl = normReason === "rejected" ? NEGATIVE_REJECT_TTL_MS : NEGATIVE_EMPTY_TTL_MS;
  }

  const now = negativeNowProvider();
  state.negativeCache.delete(key);
  state.negativeCache.set(key, {
    uri: q.uri,
    line: q.line,
    linePrefix: q.linePrefix,
    reason: normReason,
    createdAt: now,
    ttlMs: effectiveTtl,
  });

  if (state.negativeCache.size > NEGATIVE_CACHE_MAX) {
    pruneExpiredNegativeEntries(now);
    while (state.negativeCache.size > NEGATIVE_CACHE_MAX) {
      const oldestKey = state.negativeCache.keys().next().value;
      if (oldestKey === undefined) break;
      state.negativeCache.delete(oldestKey);
    }
  }
  return true;
}

function negativeCacheGet(query) {
  if (!state.negativeCache || state.negativeCache.size === 0) return null;
  const q = normalizeNegativeQuery(query);
  if (!q) return null;
  const key = makeNegativeKey(q);
  const entry = state.negativeCache.get(key);
  if (!entry) return null;
  const now = negativeNowProvider();
  if (now - entry.createdAt > entry.ttlMs) {
    state.negativeCache.delete(key);
    return null;
  }
  state.negativeCache.delete(key);
  state.negativeCache.set(key, entry);
  statBump("negativeCacheHits");
  return entry.reason;
}

function negativeCacheClear(uri) {
  if (!state.negativeCache) return;
  if (uri === undefined || uri === null || uri === "") {
    state.negativeCache.clear();
    return;
  }
  const targetUri = String(uri);
  for (const [k, entry] of state.negativeCache.entries()) {
    if (entry && entry.uri === targetUri) {
      state.negativeCache.delete(k);
    }
  }
}

function negativeCacheSize() {
  if (!state.negativeCache || state.negativeCache.size === 0) return 0;
  pruneExpiredNegativeEntries(negativeNowProvider());
  return state.negativeCache.size;
}

/**
 * Invalidate local completion cache, sliding ancestors, recent history, and negative cache
 * for a given `(uri, line, linePrefix)` so backspaced/diverged suggestions never resurrect.
 */
function invalidateCacheAtPosition(uri, line, linePrefix) {
  const targetUri = String(uri || "");
  const targetPrefix = typeof linePrefix === "string" ? linePrefix : "";
  if (!targetUri || typeof line !== "number" || !Number.isFinite(line)) return 0;

  let removed = 0;
  if (state.cache && state.cache.size > 0) {
    for (const [k, entry] of Array.from(state.cache.entries())) {
      if (!entry || entry.uri !== targetUri || entry.line !== line || typeof entry.linePrefix !== "string") {
        continue;
      }
      const isExactOrLonger = entry.linePrefix === targetPrefix || entry.linePrefix.startsWith(targetPrefix);
      const isSlidingAncestor =
        !isExactOrLonger &&
        targetPrefix.startsWith(entry.linePrefix) &&
        typeof entry.text === "string" &&
        entry.text.startsWith(targetPrefix.slice(entry.linePrefix.length));
      if (isExactOrLonger || isSlidingAncestor) {
        removeEntryFromFastIndex(k, entry);
        state.cache.delete(k);
        removed++;
      }
    }
  }

  if (Array.isArray(state.recentSuggestions) && state.recentSuggestions.length > 0) {
    state.recentSuggestions = state.recentSuggestions.filter(
      (s) => !s || s.uri !== targetUri || s.line !== line
    );
  }

  if (state.negativeCache && state.negativeCache.size > 0) {
    for (const [k, entry] of Array.from(state.negativeCache.entries())) {
      if (
        entry &&
        entry.uri === targetUri &&
        entry.line === line &&
        typeof entry.linePrefix === "string" &&
        (entry.linePrefix === targetPrefix || entry.linePrefix.startsWith(targetPrefix))
      ) {
        state.negativeCache.delete(k);
      }
    }
  }

  return removed;
}

module.exports = {
  CACHE_MAX,
  CACHE_TTL,
  FAST_CACHE_TTL,
  MAX_COALESCE_TYPED_CHARS,
  DEFAULT_COALESCE_GRACE_MS,
  NEGATIVE_CACHE_MAX,
  NEGATIVE_EMPTY_TTL_MS,
  NEGATIVE_REJECT_TTL_MS,
  hashStr,
  cacheKey,
  cacheGet,
  cacheGetFastHit,
  cacheGetSliding,
  cacheSet,
  invalidateCacheAtPosition,
  setNegativeCacheNowProvider,
  negativeCacheSet,
  negativeCacheGet,
  negativeCacheClear,
  negativeCacheSize,
  InFlightCompletionCoalescer,
  inFlightCoalescer: coalescerInstance,
  RECENT_MAX,
  HISTORY_TTL,
  rememberSuggestion,
  recoverSuggestion,
};
