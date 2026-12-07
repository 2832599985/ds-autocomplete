"use strict";

// ══════════════════════════════════════════════════════════════════════
// Shared mutable runtime state for ds-autocomplete.
// Zero local dependencies — all modules share this single state object.
// ══════════════════════════════════════════════════════════════════════

function createDefaultStats() {
  return {
    shown: 0,
    accepted: 0,
    rejected: 0,
    cacheHits: 0,
    requests: 0,
    retries: 0,
    tokensUsed: 0,
    lastTtftMs: 0,
    avgTtftMs: 0,
  };
}

const state = {
  // Output channel & debug log dedup
  output: null,
  lastDbgMsg: "",
  lastDbgTime: 0,
  debugEnabled: false,

  // Status bar
  statusBar: null,
  statusTimer: null,

  // Extension context & stats
  context: null,
  stats: createDefaultStats(),
  statsSaveTimer: null,

  // Completion LRU cache, fast line-indexed cache, SecretStorage API key cache, and discovered models
  cache: new Map(), // key -> { text, time, ... }
  cacheFastIndex: new Map(), // lineBucketKey -> Map(entryKey -> entry)
  coalescerSlot: null, // active in-flight coalescer slot
  speculativePrefetchTimer: null,
  secretApiKey: "",
  remoteModels: [],
  remoteModelsApiBase: "",
  dynamicEnabledLangs: null,

  // Context engine caches & recent edit ring buffer
  importCache: { uri: "", version: -1, imports: "" },
  outlineCache: { uri: "", version: -1, text: "" },
  neighborSummaryCache: new Map(), // uri -> { version, languageId, text }
  workspaceFileIndexCache: { rootKey: "", ts: 0, files: [] },
  workspaceNeighborCache: new Map(), // uri -> { mtimeMs, size, languageId, text }
  recentEdits: [], // { uri, filename, line, text, ts }

  // Warm-up, speculative prefetch, and suggestion lifecycle
  lastWarmUpAt: 0,
  lastSpeculativeAt: 0,
  lastPendingSuggestion: null,
  recentSuggestions: [], // [{ text, uri, line, character, ts }]
  lastSuggestion: null, // { text, uri, line, character }
  pendingRemainder: null, // { text, uri }
  pendingNextEdit: null, // { uri, range, insertText }
  ghostAnchor: null, // { uri, text, startLine, startCharacter, endLine, endCharacter }
  partialAcceptInFlight: false,
  requestUuid: 0,
  currentRequest: null, // { id, text, uri, line, character, shownAt, status }
  cursorTriggerTimer: null,
  chainedTabTimer: null,
  activeRequests: { autocomplete: null, command: null },
  activeTransformEditors: new Set(),
  agents: { http: null, https: null },
  lastKeystrokeAt: 0,

  // Inline transform & selection hint decorations/state
  selectionHintDecoration: null,
  appliedFlashDecoration: null,
  selectionHintTimer: null,
  appliedFlashTimer: null,
  hoverProviderActive: false,
  activeHintTarget: null,

  // Hook populated by inlineTransform.js so ui.js does not require it
  refreshSelectionHintIfActive: null,
};

function clearCoalescerState() {
  if (state.speculativePrefetchTimer) {
    clearTimeout(state.speculativePrefetchTimer);
    state.speculativePrefetchTimer = null;
  }
  const slot = state.coalescerSlot;
  state.coalescerSlot = null;
  if (slot) {
    if (typeof slot.dispose === "function") {
      try { slot.dispose(); } catch {}
    } else {
      if (slot.graceTimer) {
        clearTimeout(slot.graceTimer);
        slot.graceTimer = null;
      }
      if (typeof slot.cancelFn === "function") {
        try { slot.cancelFn(); } catch {}
      }
    }
  }
}

function clearCaches() {
  state.cache.clear();
  state.cacheFastIndex.clear();
  clearCoalescerState();
  state.importCache = { uri: "", version: -1, imports: "" };
  state.outlineCache = { uri: "", version: -1, text: "" };
  state.neighborSummaryCache.clear();
  state.workspaceFileIndexCache = { rootKey: "", ts: 0, files: [] };
  state.workspaceNeighborCache.clear();
  state.recentEdits = [];
  state.recentSuggestions = [];
}

function resetTransientState() {
  clearCaches();
  state.lastWarmUpAt = 0;
  state.lastSpeculativeAt = 0;
  state.lastPendingSuggestion = null;
  state.lastDbgMsg = "";
  state.lastDbgTime = 0;
  state.debugEnabled = false;
  state.secretApiKey = "";
  state.remoteModels = [];
  state.remoteModelsApiBase = "";
  state.dynamicEnabledLangs = null;
  state.lastSuggestion = null;
  state.pendingRemainder = null;
  state.pendingNextEdit = null;
  state.ghostAnchor = null;
  state.partialAcceptInFlight = false;
  state.currentRequest = null;
  state.activeRequests.autocomplete = null;
  state.activeRequests.command = null;
  state.activeTransformEditors.clear();
  if (state.agents) {
    if (state.agents.http && typeof state.agents.http.destroy === "function") {
      try { state.agents.http.destroy(); } catch {}
    }
    if (state.agents.https && typeof state.agents.https.destroy === "function") {
      try { state.agents.https.destroy(); } catch {}
    }
    state.agents.http = null;
    state.agents.https = null;
  }
  state.lastKeystrokeAt = 0;
  state.hoverProviderActive = false;
  state.activeHintTarget = null;
  state.refreshSelectionHintIfActive = null;
}

module.exports = {
  state,
  createDefaultStats,
  clearCaches,
  resetTransientState,
};
