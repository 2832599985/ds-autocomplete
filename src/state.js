"use strict";

// ══════════════════════════════════════════════════════════════════════
// Shared mutable runtime state for ds-autocomplete.
// Zero local dependencies — all modules share this single state object.
// ══════════════════════════════════════════════════════════════════════

function createDefaultStats() {
  return {
    shown: 0,
    accepted: 0,
    partialAccepted: 0,
    rejected: 0,
    undoneAfterAccept: 0,
    ignored: 0,
    cacheHits: 0,
    coalesceHits: 0,
    negativeCacheHits: 0,
    circuitOpenSkips: 0,
    requests: 0,
    retries: 0,
    errors: 0,
    tokensUsed: 0,
    lastTtftMs: 0,
    avgTtftMs: 0,
    p50TtftMs: 0,
    p95TtftMs: 0,
    lastLatencyMs: 0,
    avgLatencyMs: 0,
    p50LatencyMs: 0,
    p95LatencyMs: 0,
    nesShown: 0,
    nesAccepted: 0,
    suppressedByGate: 0,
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

  // Completion LRU cache, fast line-indexed cache, negative cache, circuit breakers, SecretStorage API key cache, and discovered models
  cache: new Map(), // key -> { text, time, ... }
  cacheFastIndex: new Map(), // lineBucketKey -> Map(entryKey -> entry)
  negativeCache: new Map(), // key -> { uri, reason, createdAt, ttlMs }
  circuitBreakers: new Map(), // normalizedApiBase -> breaker state
  ttftSamples: [], // ring buffer of up to 64 TTFT samples (ms)
  latencySamples: [], // ring buffer of up to 64 total-latency samples (ms)
  diagnosticEvents: [], // ring buffer of up to 20 DiagnosticEvent records
  coalescerSlot: null, // active interactive in-flight coalescer slot
  speculativeCoalescerSlot: null, // active speculative next-line in-flight coalescer slot
  speculativePrefetchTimer: null,
  secretApiKey: "",
  remoteModels: [],
  remoteModelsApiBase: "",
  dynamicEnabledLangs: null,

  // Snooze, rejection/undo cooldown blacklist & adaptive silence gate
  snoozeUntil: 0,
  snoozeTimer: null,
  rejectionBlacklist: [], // [{ uri, line, linePrefix, text, ts, reason }]
  lastAcceptedRecord: null, // { uri, line, linePrefix, text, ts }
  silenceGate: {
    consecutiveRejects: 0,
    lastRejectAt: 0,
    recentOutcomes: [],
  },

  // Context engine caches, structured diff trajectory, viewports, LSP & ignore caches
  importCache: { uri: "", version: -1, imports: "" },
  outlineCache: { uri: "", version: -1, text: "" },
  neighborSummaryCache: new Map(), // uri -> { version, languageId, text }
  workspaceFileIndexCache: { rootKey: "", ts: 0, files: [] },
  workspaceNeighborCache: new Map(), // uri -> { mtimeMs, size, languageId, text }
  recentEdits: [], // { uri, filename, line, text, oldText, isDelete, source, ts }
  docLineSnapshots: new Map(), // uri -> string[]
  recentViewports: [], // [{ uri, filename, languageId, startLine, endLine, text, ts }]
  viewportTimer: null,
  lspHoverCache: new Map(), // key -> { text, ts }
  ignoreRulesCache: new Map(), // rootFsPath -> { loadedAt, rules }
  envContext: {
    lastClipboard: { text: "", ts: 0 },
    lastTerminalError: { text: "", ts: 0 },
    gitDiffCache: { summary: "", ts: 0 },
  },

  // Warm-up, speculative prefetch, and suggestion lifecycle
  lastWarmUpAt: 0,
  lastSpeculativeAt: 0,
  lastPendingSuggestion: null,
  recentSuggestions: [], // [{ text, uri, line, character, ts }]
  lastSuggestion: null, // { text, uri, line, character }
  lastShownSite: null, // { uri, line, linePrefix, text, ts }
  nudgeCandidate: null, // { uri, line, origPrefix, insertedWs, previousText, ts }
  nudgeRegen: null, // { uri, line, linePrefix, previousText, ts }
  pendingRemainder: null, // { text, uri }
  pendingNextEdit: null, // { uri, range, insertText }
  ghostAnchor: null, // { uri, text, startLine, startCharacter, endLine, endCharacter }
  partialAcceptInFlight: false,
  requestUuid: 0,
  currentRequest: null, // { id, text, uri, line, character, shownAt, status }
  cursorTriggerTimer: null,
  chainedTabTimer: null,
  activeRequests: { autocomplete: null, command: null, nes: null },
  activeTransformEditors: new Set(),
  agents: { http: null, https: null },
  lastKeystrokeAt: 0,
  postLookupTimer: null,
  lastSuggestActive: null,

  // Phase 2/3 Auto NES, Tab-to-Jump, Cross-file Portal & Tab-to-Import state
  activeNes: null, // { phase, uri, fileName, range, oldText, newText, reason, version, isDelete, importSpec, createdAt }
  nesTimer: null,
  lastCaretDiagProbe: null,
  nesDecorations: {
    del: null,
    add: null,
    jump: null,
    portal: null,
    importPreview: null,
  },
  pendingAutoImport: null, // { uri, line, insertText, previewText }
  importPreviewDecoration: null,

  // Inline transform & selection hint decorations/state
  selectionHintDecoration: null,
  appliedFlashDecoration: null,
  selectionHintTimer: null,
  appliedFlashTimer: null,
  hoverProviderActive: false,
  activeHintTarget: null,
  inlinePreviewActive: false,
  activePreviewUris: new Set(),

  // Hooks populated by inlineTransform.js / inlineDiffPreview.js / nextEdit.js so ui.js does not require them (acyclic DAG)
  refreshSelectionHintIfActive: null,
  clearActiveNesHook: null,
  clearInlinePreviewHook: null,
};

function disposeSingleSlot(slot) {
  if (!slot) return;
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

function clearCoalescerState() {
  if (state.speculativePrefetchTimer) {
    clearTimeout(state.speculativePrefetchTimer);
    state.speculativePrefetchTimer = null;
  }
  const slot = state.coalescerSlot;
  state.coalescerSlot = null;
  disposeSingleSlot(slot);
  const specSlot = state.speculativeCoalescerSlot;
  state.speculativeCoalescerSlot = null;
  disposeSingleSlot(specSlot);
}

function clearCaches() {
  state.cache.clear();
  state.cacheFastIndex.clear();
  if (state.negativeCache) state.negativeCache.clear();
  clearCoalescerState();
  state.importCache = { uri: "", version: -1, imports: "" };
  state.outlineCache = { uri: "", version: -1, text: "" };
  state.neighborSummaryCache.clear();
  state.workspaceFileIndexCache = { rootKey: "", ts: 0, files: [] };
  state.workspaceNeighborCache.clear();
  state.recentEdits = [];
  state.recentSuggestions = [];
  state.docLineSnapshots.clear();
  state.recentViewports = [];
  state.lspHoverCache.clear();
  state.ignoreRulesCache.clear();
  state.rejectionBlacklist = [];
  state.nudgeCandidate = null;
  state.nudgeRegen = null;
}

function resetTransientState() {
  clearCaches();
  if (state.snoozeTimer) {
    clearTimeout(state.snoozeTimer);
    state.snoozeTimer = null;
  }
  if (state.viewportTimer) {
    clearTimeout(state.viewportTimer);
    state.viewportTimer = null;
  }
  if (state.postLookupTimer) {
    clearTimeout(state.postLookupTimer);
    state.postLookupTimer = null;
  }
  if (state.nesTimer) {
    clearTimeout(state.nesTimer);
    state.nesTimer = null;
  }
  state.snoozeUntil = 0;
  state.lastAcceptedRecord = null;
  state.silenceGate = {
    consecutiveRejects: 0,
    lastRejectAt: 0,
    recentOutcomes: [],
  };
  state.envContext = {
    lastClipboard: { text: "", ts: 0 },
    lastTerminalError: { text: "", ts: 0 },
    gitDiffCache: { summary: "", ts: 0 },
  };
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
  state.lastShownSite = null;
  state.nudgeCandidate = null;
  state.nudgeRegen = null;
  state.pendingRemainder = null;
  state.pendingNextEdit = null;
  state.ghostAnchor = null;
  state.partialAcceptInFlight = false;
  state.currentRequest = null;
  state.activeRequests.autocomplete = null;
  state.activeRequests.command = null;
  state.activeRequests.nes = null;
  if (state.circuitBreakers) state.circuitBreakers.clear();
  state.ttftSamples = [];
  state.latencySamples = [];
  state.diagnosticEvents = [];
  state.activeTransformEditors.clear();
  state.lastSuggestActive = null;
  state.activeNes = null;
  state.lastCaretDiagProbe = null;
  state.pendingAutoImport = null;
  if (state.nesDecorations) {
    for (const k of Object.keys(state.nesDecorations)) {
      const d = state.nesDecorations[k];
      if (d && typeof d.dispose === "function") {
        try { d.dispose(); } catch {}
      }
      state.nesDecorations[k] = null;
    }
  }
  if (state.importPreviewDecoration) {
    try { state.importPreviewDecoration.dispose(); } catch {}
    state.importPreviewDecoration = null;
  }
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
  state.inlinePreviewActive = false;
  if (state.activePreviewUris) state.activePreviewUris.clear();
  state.refreshSelectionHintIfActive = null;
  state.clearActiveNesHook = null;
  state.clearInlinePreviewHook = null;
}

module.exports = {
  state,
  createDefaultStats,
  clearCaches,
  resetTransientState,
};
