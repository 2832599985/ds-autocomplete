"use strict";

const { state, createDefaultStats } = require("./state");
const { dbg } = require("./config");

// ══════════════════════════════════════════════════════════════════════
// 补全统计, P50/P95 延迟分布, 事件追踪环形缓冲与诊断报告 — 本地持久化
// ══════════════════════════════════════════════════════════════════════

const LATENCY_SAMPLES_MAX = 64;
const DIAGNOSTIC_EVENTS_MAX = 20;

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

function computePercentileMs(samples, p) {
  if (!Array.isArray(samples) || samples.length === 0) return 0;
  const sorted = samples.slice().sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1));
  return sorted[idx];
}

function pushRingSample(bufKey, value) {
  if (!Array.isArray(state[bufKey])) state[bufKey] = [];
  state[bufKey].push(value);
  while (state[bufKey].length > LATENCY_SAMPLES_MAX) {
    state[bufKey].shift();
  }
}

function recordTtft(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return;
  const rounded = Math.round(ms);
  state.stats.lastTtftMs = rounded;
  state.stats.avgTtftMs = state.stats.avgTtftMs > 0
    ? Math.round(state.stats.avgTtftMs * 0.8 + rounded * 0.2)
    : rounded;
  pushRingSample("ttftSamples", rounded);
  state.stats.p50TtftMs = computePercentileMs(state.ttftSamples, 0.5);
  state.stats.p95TtftMs = computePercentileMs(state.ttftSamples, 0.95);
  saveStats();
}

function recordLatency(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return;
  const rounded = Math.round(ms);
  state.stats.lastLatencyMs = rounded;
  state.stats.avgLatencyMs = state.stats.avgLatencyMs > 0
    ? Math.round(state.stats.avgLatencyMs * 0.8 + rounded * 0.2)
    : rounded;
  pushRingSample("latencySamples", rounded);
  state.stats.p50LatencyMs = computePercentileMs(state.latencySamples, 0.5);
  state.stats.p95LatencyMs = computePercentileMs(state.latencySamples, 0.95);
  saveStats();
}

function recordDiagnosticEvent(ev) {
  if (!ev || typeof ev !== "object") return;
  if (!Array.isArray(state.diagnosticEvents)) state.diagnosticEvents = [];
  const entry = {
    ts: typeof ev.ts === "number" && Number.isFinite(ev.ts) ? ev.ts : Date.now(),
    outcome: String(ev.outcome || "info"),
    reason: String(ev.reason || ""),
    detail: String(ev.detail || "").replace(/[\r\n]+/g, " ").trim().slice(0, 160),
    ttftMs: typeof ev.ttftMs === "number" && Number.isFinite(ev.ttftMs) && ev.ttftMs >= 0
      ? Math.round(ev.ttftMs)
      : null,
    latencyMs: typeof ev.latencyMs === "number" && Number.isFinite(ev.latencyMs) && ev.latencyMs >= 0
      ? Math.round(ev.latencyMs)
      : null,
    fileName: String(ev.fileName || ""),
    line: typeof ev.line === "number" && Number.isFinite(ev.line) && ev.line >= 0
      ? Math.floor(ev.line)
      : null,
  };
  state.diagnosticEvents.push(entry);
  while (state.diagnosticEvents.length > DIAGNOSTIC_EVENTS_MAX) {
    state.diagnosticEvents.shift();
  }
}

function getDiagnosticEvents() {
  return Array.isArray(state.diagnosticEvents) ? state.diagnosticEvents.slice() : [];
}

function resetStats() {
  Object.assign(state.stats, createDefaultStats());
  state.ttftSamples = [];
  state.latencySamples = [];
  state.diagnosticEvents = [];
  saveStats();
}

function formatEventTime(ts) {
  try {
    return new Date(ts).toISOString().slice(11, 23);
  } catch {
    return "--:--:--.---";
  }
}

function deriveCircuitEntriesFromState() {
  const breakers = state.circuitBreakers;
  if (!breakers || typeof breakers.values !== "function") return [];
  const now = typeof state.circuitNowProvider === "function" ? state.circuitNowProvider() : Date.now();
  const list = [];
  for (const entry of breakers.values()) {
    if (!entry) continue;
    let effState = entry.state || "CLOSED";
    let remainingMs = 0;
    if (effState === "OPEN") {
      if (now < entry.openUntil) {
        remainingMs = entry.openUntil - now;
      } else {
        effState = "HALF_OPEN";
      }
    }
    list.push({
      apiBase: entry.apiBase || "",
      state: effState,
      consecutiveFailures: entry.consecutiveFailures || 0,
      remainingMs,
      lastError: entry.lastError || "",
    });
  }
  return list;
}

function formatDiagnosticsReport(opts = {}) {
  const s = state.stats || {};
  const model = String(opts.model || "");
  const thinkingLabel = String(opts.thinkingLabel || "Fast");
  const apiBase = String(opts.apiBase || "");
  const ttftCount = Array.isArray(state.ttftSamples) ? state.ttftSamples.length : 0;
  const latCount = Array.isArray(state.latencySamples) ? state.latencySamples.length : 0;
  const negSize = typeof opts.negativeCacheSize === "number"
    ? opts.negativeCacheSize
    : (state.negativeCache ? state.negativeCache.size : 0);

  const acceptRate = s.shown > 0 ? Math.round((s.accepted / s.shown) * 100) : 0;
  const cacheTotal = s.cacheHits || 0;
  const cacheDenom = (s.requests || 0) + cacheTotal;
  const cacheRate = cacheDenom > 0 ? Math.round((cacheTotal / cacheDenom) * 100) : 0;

  let endpoints = [];
  if (opts.circuitSummary && Array.isArray(opts.circuitSummary.endpoints)) {
    endpoints = opts.circuitSummary.endpoints;
  } else if (opts.circuitStatus) {
    endpoints = [opts.circuitStatus];
  } else {
    endpoints = deriveCircuitEntriesFromState();
  }

  const events = Array.isArray(opts.events) ? opts.events : getDiagnosticEvents();

  const lines = [
    "=== DS Autocomplete 实时诊断报告 ===",
    `模型: ${model || "(未配置)"} | 思考: ${thinkingLabel} | 接口: ${apiBase || "(默认)"}`,
    `首字延迟 (TTFT, 样本 ${ttftCount}/${LATENCY_SAMPLES_MAX}): 最近 ${s.lastTtftMs || 0}ms | 均值 ${s.avgTtftMs || 0}ms | P50 ${s.p50TtftMs || 0}ms | P95 ${s.p95TtftMs || 0}ms`,
    `请求总耗时 (样本 ${latCount}/${LATENCY_SAMPLES_MAX}): 最近 ${s.lastLatencyMs || 0}ms | 均值 ${s.avgLatencyMs || 0}ms | P50 ${s.p50LatencyMs || 0}ms | P95 ${s.p95LatencyMs || 0}ms`,
    `补全与接受: 展示 ${s.shown || 0} | 接受 ${s.accepted || 0} (${acceptRate}%) | 拒绝 ${s.rejected || 0}`,
    `缓存与跳过: 缓存命中 ${cacheTotal} (${cacheRate}%) | 请求合并命中 ${s.coalesceHits || 0} | 负缓存跳过 ${s.negativeCacheHits || 0} (当前 ${negSize} 条) | 熔断跳过 ${s.circuitOpenSkips || 0}`,
    `网络与报错: API 请求 ${s.requests || 0} | 重试 ${s.retries || 0} | 错误 ${s.errors || 0} | 约 ${s.tokensUsed || 0} tokens`,
    "--- 熔断器状态 ---",
  ];

  if (endpoints.length === 0) {
    lines.push(`- ${apiBase || "(默认端点)"}: CLOSED (连续失败 0 次)`);
  } else {
    for (const ep of endpoints) {
      const rem = typeof ep.remainingMs === "number"
        ? ep.remainingMs
        : (typeof ep.remainingCooldownMs === "number" ? ep.remainingCooldownMs : 0);
      const remPart = rem > 0 ? `, 剩余冷却 ${rem}ms` : "";
      const errPart = ep.lastError ? `, 最近错误: ${ep.lastError}` : "";
      lines.push(`- ${ep.apiBase || "(默认端点)"}: ${ep.state} (连续失败 ${ep.consecutiveFailures || 0} 次${remPart}${errPart})`);
    }
  }

  lines.push(`--- 最近事件追踪 (最多 ${DIAGNOSTIC_EVENTS_MAX} 条) ---`);
  if (events.length === 0) {
    lines.push("(暂无事件记录)");
  } else {
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      const idx = events.length - i;
      const loc = ev.fileName
        ? (typeof ev.line === "number" ? `${ev.fileName}:${ev.line + 1}` : ev.fileName)
        : (typeof ev.line === "number" ? `line ${ev.line + 1}` : "");
      const timingParts = [];
      if (typeof ev.ttftMs === "number") timingParts.push(`ttft=${ev.ttftMs}ms`);
      if (typeof ev.latencyMs === "number") timingParts.push(`lat=${ev.latencyMs}ms`);
      const timing = timingParts.join(", ");
      const tag = ev.reason ? `${ev.outcome}/${ev.reason}` : ev.outcome;
      lines.push(
        `${idx}. [${formatEventTime(ev.ts)}] ${tag}` +
        `${loc ? ` @ ${loc}` : ""}` +
        `${timing ? ` (${timing})` : ""}` +
        `${ev.detail ? ` - ${ev.detail}` : ""}`
      );
    }
  }

  return lines.join("\n");
}

// Each suggestion gets a UUID; tracked through show->accept/reject/ignore.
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
      `stats panel -> Shown:${state.stats.shown} Accepted:${state.stats.accepted} ` +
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
  LATENCY_SAMPLES_MAX,
  DIAGNOSTIC_EVENTS_MAX,
  loadStats,
  saveStats,
  flushStats,
  statBump,
  computePercentileMs,
  recordTtft,
  recordLatency,
  recordDiagnosticEvent,
  getDiagnosticEvents,
  formatDiagnosticsReport,
  resetStats,
  startRequest,
  endRequest,
};
