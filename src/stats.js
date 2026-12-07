"use strict";

const { safeLineAt } = require("./constants");
const { state } = require("./state");
const { dbg } = require("./config");

const REJECTION_COOLDOWN_MS = 12000;
const REJECTION_MAX_ENTRIES = 24;
const UNDO_AFTER_ACCEPT_WINDOW_MS = 3000;
const BACKOFF_DECAY_MS = 25000;
const OUTCOME_WINDOW_MAX = 20;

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
  recordSilenceGateOutcome(status);
  state.currentRequest = null;
}

/**
 * Updates currentRequest text/position in-place for shrink-on-type or history recovery
 * without inflating stats.shown.
 */
function updateRequestInPlace(suggestionText, document, position) {
  const uri = document && document.uri && typeof document.uri.toString === "function"
    ? document.uri.toString()
    : "";
  if (state.currentRequest && state.currentRequest.uri === uri) {
    state.currentRequest.text = suggestionText;
    state.currentRequest.line = position.line;
    state.currentRequest.character = position.character;
    return;
  }
  state.currentRequest = {
    id: state.requestUuid || 1,
    text: suggestionText,
    uri,
    line: position.line,
    character: position.character,
    shownAt: Date.now(),
    status: "shown",
  };
}

function recordSilenceGateOutcome(outcome, now = Date.now()) {
  if (!state.silenceGate) {
    state.silenceGate = { consecutiveRejects: 0, lastRejectAt: 0, recentOutcomes: [] };
  }
  const gate = state.silenceGate;
  if (outcome === true || outcome === "accepted" || outcome === "partialAccepted") {
    gate.consecutiveRejects = 0;
    gate.recentOutcomes.push(1);
  } else if (outcome === false || outcome === "rejected" || outcome === "undoneAfterAccept") {
    if (gate.lastRejectAt && now - gate.lastRejectAt > BACKOFF_DECAY_MS) {
      gate.consecutiveRejects = 0;
    }
    gate.consecutiveRejects++;
    gate.lastRejectAt = now;
    gate.recentOutcomes.push(0);
  }
  while (gate.recentOutcomes.length > OUTCOME_WINDOW_MAX) {
    gate.recentOutcomes.shift();
  }
}

function recordAcceptedSuggestion(uri, line, linePrefix, text, now = Date.now()) {
  state.lastAcceptedRecord = {
    uri: String(uri || ""),
    line: Number(line) || 0,
    linePrefix: String(linePrefix || ""),
    text: String(text || ""),
    ts: now,
  };
  recordSilenceGateOutcome("accepted", now);
}

function recordRejectionCooldown(uri, line, linePrefix, suggestionText, reason = "escape", now = Date.now(), opts = null) {
  if (!uri) return;
  if (!Array.isArray(state.rejectionBlacklist)) state.rejectionBlacklist = [];
  const normPrefix = String(linePrefix || "");
  const normText = String(suggestionText || "").trim();
  state.rejectionBlacklist = state.rejectionBlacklist.filter((e) => now - e.ts < REJECTION_COOLDOWN_MS);
  state.rejectionBlacklist.push({
    uri: String(uri),
    line: Number(line) || 0,
    linePrefix: normPrefix,
    text: normText,
    reason,
    ts: now,
  });
  while (state.rejectionBlacklist.length > REJECTION_MAX_ENTRIES) {
    state.rejectionBlacklist.shift();
  }
  const skipGateOutcome = Boolean(opts && opts.skipGateOutcome);
  if (reason === "undo") {
    statBump("undoneAfterAccept");
    if (!skipGateOutcome) recordSilenceGateOutcome("undoneAfterAccept", now);
  } else if (reason === "escape" && !skipGateOutcome) {
    recordSilenceGateOutcome("rejected", now);
  }
}

/**
 * Checks whether an Undo event immediately reverted a recently accepted suggestion,
 * or otherwise blacklists the undone site so ghost text never bounces back at 0ms.
 */
function handleUndoDocumentChange(document, contentChanges, now = Date.now()) {
  if (!document || !document.uri) return false;
  const uri = document.uri.toString();
  const lastAcc = state.lastAcceptedRecord;
  if (lastAcc && lastAcc.uri === uri && now - lastAcc.ts <= UNDO_AFTER_ACCEPT_WINDOW_MS) {
    state.lastAcceptedRecord = null;
    recordRejectionCooldown(uri, lastAcc.line, lastAcc.linePrefix, lastAcc.text, "undo", now);
    return true;
  }
  const firstChange = Array.isArray(contentChanges) && contentChanges[0];
  const line = firstChange && firstChange.range && firstChange.range.start
    ? firstChange.range.start.line
    : 0;
  const curLineText = safeLineAt(document, line).text;
  recordRejectionCooldown(uri, line, curLineText, "", "undo_edit", now);
  return false;
}

function isSuggestionBlacklisted(uri, line, linePrefix, suggestionText = "", now = Date.now()) {
  const list = state.rejectionBlacklist;
  if (!Array.isArray(list) || list.length === 0) return false;
  const normPrefix = String(linePrefix || "");
  const normSug = String(suggestionText || "").trim();
  for (let i = list.length - 1; i >= 0; i--) {
    const entry = list[i];
    if (!entry || now - entry.ts >= REJECTION_COOLDOWN_MS) continue;
    if (entry.uri !== uri || entry.line !== line) continue;
    if (entry.linePrefix === normPrefix) {
      if (!normSug || !entry.text || entry.text === normSug) return true;
    }
    if (normSug && entry.text && entry.text === normSug) {
      return true;
    }
  }
  return false;
}

function getSilenceGateDebounceMultiplier(now = Date.now()) {
  const gate = state.silenceGate;
  if (!gate || gate.consecutiveRejects < 2) return 1;
  if (gate.lastRejectAt && now - gate.lastRejectAt > BACKOFF_DECAY_MS) {
    gate.consecutiveRejects = 0;
    return 1;
  }
  return gate.consecutiveRejects >= 3 ? 2.0 : 1.5;
}

/**
 * Lightweight Online-RL-inspired local confidence scorer (0..1) and whitespace-only filter.
 */
function computeSuggestionConfidenceScore(suggestionText, document, position) {
  const raw = String(suggestionText || "");
  const trimmed = raw.trim();
  if (!trimmed) return 0;

  let score = 0.65;
  const lineText = safeLineAt(document, position.line).text;
  const before = lineText.slice(0, position.character);
  const after = lineText.slice(position.character);

  // Mid-identifier collision penalty
  if (/[A-Za-z0-9_$]$/.test(before) && /^[A-Za-z0-9_$]/.test(after)) {
    score -= 0.30;
  }
  // High-value structural trigger site bonus
  if (/[{(:=.,>]\s*$/.test(before) || before.trim() === "") {
    score += 0.15;
  }
  // Tiny 1-char non-bracket noise penalty
  if (trimmed.length === 1 && !/[)\]}'"`;]/.test(trimmed)) {
    score -= 0.25;
  }

  const gate = state.silenceGate;
  if (gate) {
    if (gate.consecutiveRejects >= 3) score -= 0.28;
    else if (gate.consecutiveRejects === 2) score -= 0.15;
    if (gate.recentOutcomes.length >= 6) {
      const sum = gate.recentOutcomes.reduce((a, b) => a + b, 0);
      const rate = sum / gate.recentOutcomes.length;
      if (rate < 0.18) score -= 0.18;
      else if (rate > 0.5) score += 0.10;
    }
  }
  return Math.max(0, Math.min(1, score));
}

function shouldSuppressBySilenceGate({ suggestionText, document, position, isExplicit = false, cfg = null }) {
  const raw = String(suggestionText || "");
  const filterWs = !cfg || typeof cfg.get !== "function" || cfg.get("filterWhitespaceOnly") !== false;
  if (filterWs && raw.trim().length === 0) {
    statBump("suppressedByGate");
    return true;
  }
  if (isExplicit) return false;
  const gateEnabled = !cfg || typeof cfg.get !== "function" || cfg.get("adaptiveSilenceGate") !== false;
  if (!gateEnabled) return false;
  const score = computeSuggestionConfidenceScore(raw, document, position);
  if (score < 0.25) {
    statBump("suppressedByGate");
    return true;
  }
  return false;
}

module.exports = {
  REJECTION_COOLDOWN_MS,
  loadStats,
  saveStats,
  flushStats,
  statBump,
  recordTtft,
  startRequest,
  endRequest,
  updateRequestInPlace,
  recordSilenceGateOutcome,
  recordAcceptedSuggestion,
  recordRejectionCooldown,
  handleUndoDocumentChange,
  isSuggestionBlacklisted,
  getSilenceGateDebounceMultiplier,
  computeSuggestionConfidenceScore,
  shouldSuppressBySilenceGate,
};
