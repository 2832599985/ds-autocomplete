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

  // Completion LRU cache, SecretStorage API key cache, and discovered models
  cache: new Map(), // key -> { text, time }
  secretApiKey: "",
  remoteModels: [],
  remoteModelsApiBase: "",
  dynamicEnabledLangs: null,

  // Context engine caches & recent edit ring buffer
  importCache: { uri: "", version: -1, imports: "" },
  outlineCache: { uri: "", version: -1, text: "" },
  recentEdits: [], // { uri, filename, line, text, ts }

  // Suggestion lifecycle & partial accept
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

function clearCaches() {
  state.cache.clear();
  state.importCache = { uri: "", version: -1, imports: "" };
  state.outlineCache = { uri: "", version: -1, text: "" };
  state.recentEdits = [];
  state.recentSuggestions = [];
}

function resetTransientState() {
  clearCaches();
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
