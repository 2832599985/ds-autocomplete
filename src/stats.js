"use strict";

const { state } = require("./state");
const { dbg } = require("./config");

// ══════════════════════════════════════════════════════════════════════
// 补全统计 & 请求生命周期 — 本地持久化，不上传
// shown/accepted/rejected/cacheHits/requests/retries/tokensUsed/TTFT
// ══════════════════════════════════════════════════════════════════════

function loadStats() {
  const saved = state.context?.globalState?.get("dsAutocomplete.stats");
  if (saved && typeof saved === "object") Object.assign(state.stats, saved);
}

function saveStats() {
  if (state.statsSaveTimer) clearTimeout(state.statsSaveTimer);
  state.statsSaveTimer = setTimeout(() => {
    state.statsSaveTimer = null;
    state.context?.globalState?.update("dsAutocomplete.stats", state.stats);
  }, 2000);
}

function flushStats() {
  if (state.statsSaveTimer) {
    clearTimeout(state.statsSaveTimer);
    state.statsSaveTimer = null;
    try {
      state.context?.globalState?.update("dsAutocomplete.stats", state.stats);
    } catch {}
  }
}

function statBump(key, n = 1) {
  state.stats[key] = (state.stats[key] || 0) + n;
  saveStats();
}

function recordTtft(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return;
  const rounded = Math.round(ms);
  state.stats.lastTtftMs = rounded;
  state.stats.avgTtftMs = state.stats.avgTtftMs > 0
    ? Math.round(state.stats.avgTtftMs * 0.8 + rounded * 0.2)
    : rounded;
  saveStats();
}

// Each suggestion gets a UUID; tracked through show→accept/reject/ignore.
function startRequest(suggestionText, document, position) {
  state.requestUuid++;
  state.currentRequest = {
    id: state.requestUuid,
    text: suggestionText,
    uri: document.uri.toString(),
    line: position.line,
    character: position.character,
    shownAt: Date.now(),
    status: "shown",
  };
  statBump("shown");
  if (state.currentRequest.id % 50 === 0) {
    dbg(
      `stats panel → Shown:${state.stats.shown} Accepted:${state.stats.accepted} ` +
      `Rejected:${state.stats.rejected} Cache:${state.stats.cacheHits}`
    );
  }
}

function endRequest(status) {
  if (!state.currentRequest) return;
  state.currentRequest.status = status;
  state.currentRequest.durationMs = Date.now() - state.currentRequest.shownAt;
  statBump(status);
  state.currentRequest = null;
}

module.exports = {
  loadStats,
  saveStats,
  flushStats,
  statBump,
  recordTtft,
  startRequest,
  endRequest,
};
