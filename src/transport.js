"use strict";

const http = require("http");
const https = require("https");
const { StringDecoder } = require("string_decoder");
const {
  DEFAULT_FIM_URL,
  BRACE_LANGS,
  RE_DSML_TAIL,
  RE_EARLY_BOUNDARY,
  RE_DOUBLENEWLINE_END,
  RE_ANNOTATION_LINE,
  RE_PY_BLOCK_LINE,
  RE_INCOMPLETE_TAIL,
  RE_EARLY_COLON_CASE,
  isCommentLine,
  findBlockCommentStart,
  resolveThinkingConfig,
  resolveEffectiveMultiLine,
} = require("./constants");
const { state } = require("./state");
const { config, getApiKey } = require("./config");
const { statBump, recordTtft, recordLatency, recordDiagnosticEvent } = require("./stats");
const { scanCodeBrackets, analyzeCursorBraceContext } = require("./lexer");
const {
  CompletionGranularity,
  shouldEarlyStopScopeStream,
  trimCompletionToScope,
} = require("./scopePlanner");

// ══════════════════════════════════════════════════════════════════════
// DeepSeek HTTP/SSE Transport — FIM 流式 + 早停 + Chat API + 429/5xx 重试
// ══════════════════════════════════════════════════════════════════════

const WARMUP_COOLDOWN_MS = 30000;
const WARMUP_TIMEOUT_MS = 1500;
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_COOLDOWN_STEPS_MS = [3000, 6000, 12000, 20000];
const RETRY_AFTER_OPEN_MAX_MS = 15000;
const RETRY_DELAY_MIN_MS = 200;
const RETRY_DELAY_MAX_MS = 3000;
const JITTER_RETRY_MIN_MS = 600;
const JITTER_RETRY_MAX_MS = 900;
const activeChannelReqs = { autocomplete: new Set(), command: new Set(), nes: new Set() };

function normalizeChannel(channel) {
  if (channel === "command") return "command";
  if (channel === "nes") return "nes";
  return "autocomplete";
}

function getCircuitNow() {
  return typeof state.circuitNowProvider === "function" ? state.circuitNowProvider() : Date.now();
}

function setCircuitNowProvider(fn) {
  state.circuitNowProvider = typeof fn === "function" ? fn : null;
}

function normalizeApiBase(apiBase) {
  const raw = String(apiBase || "").trim() || DEFAULT_FIM_URL;
  try {
    const u = new URL(raw);
    const pathname = u.pathname.replace(/\/+$/, "");
    return `${u.protocol}//${u.host}${pathname}${u.search}`;
  } catch {
    return raw.replace(/\/+$/, "");
  }
}

function parseRetryAfterMs(headerVal) {
  const raw = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 ? Math.round(raw * 1000) : null;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const sec = Number(trimmed);
  return Number.isFinite(sec) && sec >= 0 ? Math.round(sec * 1000) : null;
}

function formatCircuitStatus(entry, normBase, now) {
  if (!entry) {
    return {
      apiBase: normBase,
      state: "CLOSED",
      consecutiveFailures: 0,
      failureCount: 0,
      backoffStep: 0,
      openUntil: 0,
      cooldownMs: 0,
      remainingMs: 0,
      remainingCooldownMs: 0,
      lastError: "",
      lastFailureAt: 0,
      probeInFlight: false,
    };
  }
  let effState = entry.state || "CLOSED";
  let remainingMs = 0;
  if (effState === "OPEN") {
    if (now < entry.openUntil) {
      remainingMs = entry.openUntil - now;
    } else {
      effState = "HALF_OPEN";
      remainingMs = 0;
    }
  }
  return {
    apiBase: entry.apiBase || normBase,
    state: effState,
    consecutiveFailures: entry.consecutiveFailures || 0,
    failureCount: entry.consecutiveFailures || 0,
    backoffStep: entry.backoffStep || 0,
    openUntil: entry.openUntil || 0,
    cooldownMs: entry.cooldownMs || 0,
    remainingMs,
    remainingCooldownMs: remainingMs,
    lastError: entry.lastError || "",
    lastFailureAt: entry.lastFailureAt || 0,
    probeInFlight: Boolean(entry.probeInFlight),
  };
}

function getOrCreateBreaker(normBase) {
  if (!state.circuitBreakers) state.circuitBreakers = new Map();
  let entry = state.circuitBreakers.get(normBase);
  if (!entry) {
    entry = {
      apiBase: normBase,
      state: "CLOSED",
      consecutiveFailures: 0,
      backoffStep: 0,
      openUntil: 0,
      cooldownMs: 0,
      lastError: "",
      lastFailureAt: 0,
      probeInFlight: false,
    };
    state.circuitBreakers.set(normBase, entry);
  }
  return entry;
}

function isCircuitOpen(apiBase) {
  if (!state.circuitBreakers) return false;
  const normBase = normalizeApiBase(apiBase);
  const entry = state.circuitBreakers.get(normBase);
  if (!entry || entry.state !== "OPEN") return false;
  return getCircuitNow() < entry.openUntil;
}

function getCircuitStatus(apiBase) {
  const normBase = normalizeApiBase(apiBase);
  const entry = state.circuitBreakers ? state.circuitBreakers.get(normBase) : null;
  return formatCircuitStatus(entry, normBase, getCircuitNow());
}

function getCircuitSummary() {
  const now = getCircuitNow();
  const endpoints = [];
  let openCount = 0;
  let halfOpenCount = 0;
  if (state.circuitBreakers && typeof state.circuitBreakers.entries === "function") {
    for (const [normBase, entry] of state.circuitBreakers.entries()) {
      const st = formatCircuitStatus(entry, normBase, now);
      if (st.state === "OPEN") openCount++;
      else if (st.state === "HALF_OPEN") halfOpenCount++;
      endpoints.push(st);
    }
  }
  return {
    openCount,
    halfOpenCount,
    totalTracked: endpoints.length,
    endpoints,
  };
}

function circuitStateSummary() {
  return getCircuitSummary();
}

function resetCircuitBreaker(apiBase) {
  if (!state.circuitBreakers) return;
  if (apiBase !== undefined && apiBase !== null && String(apiBase).trim() !== "") {
    state.circuitBreakers.delete(normalizeApiBase(apiBase));
  } else {
    state.circuitBreakers.clear();
  }
}

function isTransientCircuitError(err) {
  if (!err) return false;
  const sc = err.statusCode;
  if (sc === 401 || sc === 403) return false;
  if (sc === 429) return true;
  if (typeof sc === "number" && sc >= 500 && sc < 600) return true;
  return isRetryableNetworkError(err);
}

function describeTransportError(err) {
  if (!err) return "unknown error";
  if (err.message && String(err.message).trim()) return String(err.message).trim();
  if (err.code) return String(err.code);
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    const inner = err.errors[0];
    if (inner && (inner.message || inner.code)) return String(inner.message || inner.code);
  }
  if (typeof err.statusCode === "number" && err.statusCode > 0) return `HTTP ${err.statusCode}`;
  return "network error";
}

function beforeTransportRequest(apiBase, channel) {
  const normBase = normalizeApiBase(apiBase);
  const ch = channel === "command" ? "command" : "autocomplete";
  const entry = state.circuitBreakers ? state.circuitBreakers.get(normBase) : null;
  if (!entry) {
    return { allowed: true, isHalfOpenProbe: false, normBase };
  }
  const now = getCircuitNow();
  if (entry.state === "OPEN") {
    if (now < entry.openUntil) {
      if (ch === "command") {
        return { allowed: true, isHalfOpenProbe: false, normBase };
      }
      statBump("circuitOpenSkips");
      recordDiagnosticEvent({
        ts: now,
        outcome: "skipped",
        reason: "circuit_open",
        detail: `${normBase} remaining=${entry.openUntil - now}ms`,
      });
      return { allowed: false, isHalfOpenProbe: false, normBase };
    }
    entry.state = "HALF_OPEN";
    if (ch === "autocomplete") {
      entry.probeInFlight = true;
      return { allowed: true, isHalfOpenProbe: true, normBase };
    }
    return { allowed: true, isHalfOpenProbe: false, normBase };
  }
  if (entry.state === "HALF_OPEN") {
    if (ch === "autocomplete") {
      if (entry.probeInFlight) {
        statBump("circuitOpenSkips");
        recordDiagnosticEvent({
          ts: now,
          outcome: "skipped",
          reason: "circuit_half_open_busy",
          detail: normBase,
        });
        return { allowed: false, isHalfOpenProbe: false, normBase };
      }
      entry.probeInFlight = true;
      return { allowed: true, isHalfOpenProbe: true, normBase };
    }
    return { allowed: true, isHalfOpenProbe: false, normBase };
  }
  return { allowed: true, isHalfOpenProbe: false, normBase };
}

function recordCircuitOutcome(normBase, isHalfOpenProbe, { succeeded = false, cancelled = false, error = null }) {
  const entry = state.circuitBreakers ? state.circuitBreakers.get(normBase) : null;
  if (cancelled) {
    if (entry && isHalfOpenProbe) entry.probeInFlight = false;
    return;
  }
  if (succeeded) {
    if (entry) {
      entry.state = "CLOSED";
      entry.consecutiveFailures = 0;
      entry.backoffStep = 0;
      entry.openUntil = 0;
      entry.cooldownMs = 0;
      entry.lastError = "";
      entry.probeInFlight = false;
    }
    return;
  }
  if (entry && isHalfOpenProbe) {
    entry.probeInFlight = false;
  }
  if (!isTransientCircuitError(error)) {
    return;
  }
  const b = getOrCreateBreaker(normBase);
  const now = getCircuitNow();
  b.probeInFlight = false;
  b.consecutiveFailures += 1;
  b.lastFailureAt = now;
  b.lastError = describeTransportError(error).slice(0, 120);

  const has429RetryAfter =
    error &&
    error.statusCode === 429 &&
    typeof error.retryAfterMs === "number" &&
    Number.isFinite(error.retryAfterMs) &&
    error.retryAfterMs > 0;
  const fromHalfOpen = b.state === "HALF_OPEN" || isHalfOpenProbe;
  const wasOpen = b.state === "OPEN";
  const shouldOpen =
    fromHalfOpen ||
    wasOpen ||
    has429RetryAfter ||
    b.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD;

  if (shouldOpen) {
    const stepIdx = Math.min(b.backoffStep, CIRCUIT_COOLDOWN_STEPS_MS.length - 1);
    const stepCooldown = CIRCUIT_COOLDOWN_STEPS_MS[stepIdx];
    const cooldownMs =
      has429RetryAfter && !fromHalfOpen && !wasOpen
        ? Math.min(RETRY_AFTER_OPEN_MAX_MS, Math.round(error.retryAfterMs))
        : stepCooldown;
    b.state = "OPEN";
    b.cooldownMs = cooldownMs;
    b.openUntil = now + cooldownMs;
    b.backoffStep = Math.min(b.backoffStep + 1, CIRCUIT_COOLDOWN_STEPS_MS.length - 1);
    recordDiagnosticEvent({
      ts: now,
      outcome: "circuit_open",
      reason: error && error.statusCode === 429 ? "http_429" : "transient_failure",
      detail: `${normBase} cooldown=${cooldownMs}ms err=${b.lastError}`,
    });
  }
}

// 顺替指定通道在途请求: 标记 _superseded 后 destroy, 其 finish 会 resolve(null) 而不是 reject "socket hang up"
function supersedeChannel(channel) {
  const ch = normalizeChannel(channel);
  const prev = state.activeRequests && state.activeRequests[ch];
  if (state.activeRequests) state.activeRequests[ch] = null;
  const toCancel = new Set(activeChannelReqs[ch]);
  activeChannelReqs[ch].clear();
  if (prev) toCancel.add(prev);
  for (const r of toCancel) {
    r._superseded = true;
    try { r.destroy(); } catch {}
  }
}

// 停用或全局重置: 同时清空三通道在途请求并销毁连接池，防止句柄泄漏
function supersedeActiveRequest() {
  supersedeChannel("autocomplete");
  supersedeChannel("command");
  supersedeChannel("nes");
  resetCircuitBreaker();
  if (state.agents) {
    for (const key of ["http", "https"]) {
      const a = state.agents[key];
      if (a && typeof a.destroy === "function") {
        try { a.destroy(); } catch {}
      }
      state.agents[key] = null;
    }
  }
}

function makeAbortError() {
  const err = new Error("aborted");
  err.code = "ECONNRESET";
  return err;
}

function makeTimeoutError() {
  const err = new Error("timeout");
  err.code = "ETIMEDOUT";
  return err;
}

// 非 200(或 200 HTML) 响应: 收集错误体(UTF-8 安全), 抽取 error.message, 带 statusCode reject
function collectErrorBody(res, finish) {
  const errDecoder = new StringDecoder("utf8");
  let errData = "";
  res.on("data", (c) => { errData += errDecoder.write(c); });
  res.on("end", () => {
    errData += errDecoder.end();
    let msg = res.statusCode === 200
      ? "HTTP 200 text/html (proxy/portal page?)"
      : `HTTP ${res.statusCode}`;
    try {
      msg = JSON.parse(errData).error?.message || msg;
    } catch {}
    const err = new Error(msg);
    err.statusCode = res.statusCode;
    err.retryAfterMs = parseRetryAfterMs(res && res.headers && res.headers["retry-after"]);
    finish(err, true);
  });
  res.on("aborted", () => finish(makeAbortError(), true));
  res.on("error", (e) => finish(e, true));
}

function isChatFimBase(apiBase) {
  // 空 apiBase = 默认的 DeepSeek 原生 FIM 端点(不是 Chat-FIM)
  const b = String(apiBase || "").trim().split(/[?#]/)[0].replace(/\/+$/, "");
  if (!b) return false;
  return b.endsWith("/chat/completions") || !b.endsWith("/completions");
}

function resolveChatUrl(apiBase) {
  const raw = String(apiBase || "").trim() || DEFAULT_FIM_URL;
  // query string(如 ?api-version=...)原样保留到最终 URL 尾部
  const qIdx = raw.search(/[?#]/);
  const query = qIdx >= 0 ? raw.slice(qIdx) : "";
  const b = (qIdx >= 0 ? raw.slice(0, qIdx) : raw).replace(/\/+$/, "");
  let url;
  if (b.endsWith("/chat/completions")) url = b;
  else if (/(?:\/beta|\/v1)?\/completions$/.test(b)) {
    url = b.replace(/(?:\/beta|\/v1)?\/completions$/, "/v1/chat/completions");
  } else if (b.endsWith("/v1")) url = b + "/chat/completions";
  else url = b + "/v1/chat/completions";
  return url + query;
}

function isHttpUrl(urlStr) {
  return /^http:\/\//i.test(String(urlStr || ""));
}

function requestTransport(urlStr) {
  return isHttpUrl(urlStr) ? http : https;
}

/** Lazily creates a keep-alive Agent when the transport module exposes Agent. */
function getKeepAliveAgent(mod, isHttp) {
  if (!mod || typeof mod.Agent !== "function") return undefined;
  const key = isHttp ? "http" : "https";
  if (!state.agents) state.agents = { http: null, https: null };
  if (!state.agents[key]) {
    state.agents[key] = new mod.Agent({
      keepAlive: true,
      keepAliveMsecs: 30000,
      maxSockets: 8,
    });
  }
  return state.agents[key];
}

/** Resolves any supported apiBase format to its OpenAI-compatible /v1/models endpoint. */
function resolveModelsUrl(apiBase) {
  const raw = String(apiBase || "").trim() || DEFAULT_FIM_URL;
  const qIdx = raw.search(/[?#]/);
  const query = qIdx >= 0 ? raw.slice(qIdx) : "";
  const b = (qIdx >= 0 ? raw.slice(0, qIdx) : raw).replace(/\/+$/, "");
  let url;
  if (b.endsWith("/v1/models")) {
    url = b;
  } else if (/\/chat\/completions$/.test(b)) {
    url = b.replace(/(?:\/v1)?\/chat\/completions$/, "/v1/models");
  } else if (/\/v1(?:\/.*)?$/.test(b)) {
    url = b.replace(/\/v1(?:\/.*)?$/, "/v1/models");
  } else if (/(?:\/beta)?\/completions$/.test(b)) {
    url = b.replace(/(?:\/beta)?\/completions$/, "/v1/models");
  } else {
    url = b + "/v1/models";
  }
  return url + query;
}

/** Fetches available model IDs from /v1/models; never throws, returning [] on any failure. */
function fetchRemoteModels(apiBase, apiKey, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (list) => {
      if (done) return;
      done = true;
      resolve(list);
    };

    try {
      const url = resolveModelsUrl(apiBase);
      const isHttp = isHttpUrl(url);
      const transportMod = isHttp ? http : https;
      const agent = getKeepAliveAgent(transportMod, isHttp);
      const effectiveTimeout =
        typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
          ? timeoutMs
          : 4000;
      const headers = { Accept: "application/json" };
      const key = String(apiKey || "").trim();
      if (key) headers.Authorization = "Bearer " + key;
      const reqOpts = {
        method: "GET",
        headers,
        timeout: effectiveTimeout,
      };
      if (agent !== undefined) reqOpts.agent = agent;

      const req = transportMod.request(url, reqOpts, (res) => {
        if (!res || res.statusCode !== 200) {
          if (res && typeof res.resume === "function") {
            try { res.resume(); } catch {}
          }
          finish([]);
          return;
        }
        const decoder = new StringDecoder("utf8");
        let raw = "";
        let totalBytes = 0;
        const MAX_MODELS_BYTES = 2 * 1024 * 1024;
        res.on("data", (chunk) => {
          if (done) return;
          totalBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
          if (totalBytes > MAX_MODELS_BYTES) {
            try { req.destroy(); } catch {}
            finish([]);
            return;
          }
          raw += decoder.write(chunk);
        });
        res.on("end", () => {
          if (done) return;
          raw += decoder.end();
          try {
            const parsed = JSON.parse(raw);
            const list = Array.isArray(parsed && parsed.data) ? parsed.data : [];
            const mapped = [];
            const seen = new Set();
            for (const item of list) {
              if (!item || typeof item.id !== "string") continue;
              const id = item.id.trim();
              if (!id || seen.has(id)) continue;
              seen.add(id);
              mapped.push({
                id,
                display_name: typeof item.display_name === "string" && item.display_name.trim()
                  ? item.display_name.trim()
                  : id,
                owned_by: typeof item.owned_by === "string" ? item.owned_by.trim() : "",
              });
            }
            mapped.sort((a, b) => a.id.localeCompare(b.id));
            finish(mapped);
          } catch {
            finish([]);
          }
        });
        res.on("aborted", () => finish([]));
        res.on("error", () => finish([]));
      });

      req.on("error", () => finish([]));
      req.on("timeout", () => {
        try { req.destroy(); } catch {}
        finish([]);
      });
      req.end();
    } catch {
      finish([]);
    }
  });
}

function isStreamBracketsUnclosed(accumulated, languageId, multiLine, braceCtx) {
  const s = scanCodeBrackets(
    accumulated,
    languageId,
    braceCtx && braceCtx.prefixEndState ? braceCtx.prefixEndState : null
  );
  if (s.parenDelta > 0 || s.bracketDelta > 0 || s.braceDelta > 0 || s.openBraceStack.length > 0) return true;
  if (
    braceCtx &&
    braceCtx.isBraceLang &&
    braceCtx.inCodeContext &&
    (s.unterminatedString || s.endState.inBlockComment || s.endState.inTextBlock)
  ) {
    return true;
  }
  if (multiLine && braceCtx && s.braceDelta + (braceCtx.unclosedInnerBraces || 0) > 0) return true;
  return false;
}

function tryEarlyStopStream({
  accumulated,
  tokenCount,
  languageId,
  multiLine,
  multiLineMode,
  braceCtx,
  beforeOnLine,
  scopePlan = null,
}) {
  if (!multiLine && accumulated.includes("\n")) {
    return accumulated.split("\n")[0];
  }

  // "auto" mode with an explicit scopePlan delegates directly to scopePlanner
  if (multiLineMode === "auto" && scopePlan) {
    if (scopePlan.granularity === CompletionGranularity.FULL_BLOCK) return null;
    return shouldEarlyStopScopeStream({
      accumulated,
      languageId,
      braceCtx,
      scopePlan,
    });
  }

  // Non-"auto" modes ("always" / "never") preserve original early-stop behavior verbatim
  if (multiLineMode !== "auto") {
    if (languageId !== "java") {
      const minTokens = multiLine ? 8 : 5;
      if (tokenCount >= minTokens && accumulated.trim().length > 0) {
        const unclosed = isStreamBracketsUnclosed(accumulated, languageId, multiLine, braceCtx);
        const trimmed = accumulated.trimEnd();
        const canEarlyColon =
          trimmed.endsWith(":") &&
          (!BRACE_LANGS.has(languageId) || RE_EARLY_COLON_CASE.test(trimmed));
        const canEarlySpace =
          accumulated.endsWith(" ") &&
          !RE_INCOMPLETE_TAIL.test(trimmed);
        if (!unclosed && (RE_EARLY_BOUNDARY.test(trimmed) || canEarlyColon || canEarlySpace)) {
          return trimmed;
        }
      }
    }
    if (languageId !== "java" && multiLine && accumulated.endsWith("\n\n") && accumulated.trim().length > 0) {
      const unclosed = isStreamBracketsUnclosed(accumulated, languageId, multiLine, braceCtx);
      if (!unclosed) {
        return accumulated.replace(RE_DOUBLENEWLINE_END, "\n");
      }
    }
    return null;
  }

  // "auto" smart concise mode: balanced \n\n stop + context-aware statement-end early-stop
  if (accumulated.trim().length === 0) return null;

  if (accumulated.endsWith("\n\n")) {
    const unclosed = isStreamBracketsUnclosed(accumulated, languageId, true, braceCtx);
    if (!unclosed) {
      return accumulated.replace(RE_DOUBLENEWLINE_END, "\n");
    }
  }

  const initState = braceCtx && braceCtx.prefixEndState ? braceCtx.prefixEndState : null;
  const accScan = scanCodeBrackets(accumulated, languageId, initState);
  const unclosed =
    accScan.parenDelta > 0 ||
    accScan.bracketDelta > 0 ||
    accScan.braceDelta > 0 ||
    accScan.openBraceStack.length > 0 ||
    (braceCtx &&
      braceCtx.isBraceLang &&
      braceCtx.inCodeContext &&
      (accScan.unterminatedString || accScan.endState.inBlockComment || accScan.endState.inTextBlock)) ||
    (braceCtx && accScan.braceDelta + (braceCtx.unclosedInnerBraces || 0) > 0);

  const beforeTrim = String(beforeOnLine || "").trim();
  const opensOrFinishedBlock =
    !beforeTrim ||
    beforeTrim.endsWith("{") ||
    beforeTrim.endsWith("}") ||
    beforeTrim.endsWith(";") ||
    RE_PY_BLOCK_LINE.test(beforeOnLine) ||
    beforeTrim.endsWith("->") ||
    beforeTrim.endsWith("=>") ||
    RE_ANNOTATION_LINE.test(beforeOnLine) ||
    isCommentLine(beforeOnLine, languageId);
  const isInlineContinuation = !opensOrFinishedBlock;

  const useCombinedLineScan = !braceCtx || !braceCtx.isBraceLang || braceCtx.inCodeContext;
  const checkScan = useCombinedLineScan
    ? scanCodeBrackets(String(beforeOnLine || "") + accumulated, languageId)
    : accScan;
  const hasOpenBefore = checkScan.parenDelta > 0 || checkScan.bracketDelta > 0;

  const trimmed = accumulated.trimEnd();
  if (!unclosed && !hasOpenBefore) {
    if (isInlineContinuation && accumulated.includes(";\n")) {
      const firstSemi = accumulated.indexOf(";\n");
      const firstStmt = accumulated.slice(0, firstSemi + 1);
      if (firstStmt.trim().length > 0 && !isStreamBracketsUnclosed(firstStmt, languageId, true, braceCtx)) {
        const fsScan = useCombinedLineScan
          ? scanCodeBrackets(String(beforeOnLine || "") + firstStmt, languageId)
          : scanCodeBrackets(firstStmt, languageId, initState);
        if (fsScan.parenDelta <= 0 && fsScan.bracketDelta <= 0 && fsScan.braceDelta <= 0) {
          return firstStmt;
        }
      }
    }
    if (trimmed.endsWith(";") && (isInlineContinuation || tokenCount >= 8)) {
      return trimmed;
    }
    if (isInlineContinuation && accumulated.includes("\n")) {
      const nlIdx = accumulated.indexOf("\n");
      const line0 = accumulated.slice(0, nlIdx);
      const rest = accumulated.slice(nlIdx + 1);
      const line0Trim = line0.trimEnd();
      if (
        line0Trim.length > 0 &&
        !RE_INCOMPLETE_TAIL.test(line0Trim) &&
        !/[.,({\[:]$/.test(line0Trim) &&
        rest.trim().length > 0 &&
        !/^\s*[.)\]}]/.test(rest) &&
        !/^\s*(?:else|elif|except|catch|finally)\b/.test(rest) &&
        !isStreamBracketsUnclosed(line0, languageId, true, braceCtx)
      ) {
        return line0Trim;
      }
    }
  }

  if (languageId !== "java" && tokenCount >= 8) {
    const canEarlyColon =
      trimmed.endsWith(":") &&
      (!BRACE_LANGS.has(languageId) || RE_EARLY_COLON_CASE.test(trimmed));
    const canEarlySpace =
      accumulated.endsWith(" ") &&
      !RE_INCOMPLETE_TAIL.test(trimmed);
    if (!unclosed && (RE_EARLY_BOUNDARY.test(trimmed) || canEarlyColon || canEarlySpace)) {
      return trimmed;
    }
  }
  return null;
}

// Shared SSE POST transport used by both requestFIM and requestChat
function sendSseStream({
  url,
  apiKey,
  body,
  timeoutMs,
  cancelToken,
  channel = "autocomplete",
  supersedePrevious = true,
  onJson,
  getAccumulated,
  transformResult,
}) {
  if (cancelToken && cancelToken.isCancellationRequested) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const ch = normalizeChannel(channel);
    if (supersedePrevious !== false) {
      // 新请求顶替同通道旧请求: 先标记 superseded 再 destroy
      supersedeChannel(ch);
    }

    let done = false;
    let buffer = "";
    let req = null;
    const decoder = new StringDecoder("utf8"); // 多字节 UTF-8(中文/emoji)跨 TCP 分片不乱码

    const finish = (value, isError) => {
      if (done) return;
      done = true;
      activeChannelReqs[ch].delete(req);
      if (state.activeRequests && state.activeRequests[ch] === req) state.activeRequests[ch] = null;
      if (isError && req && req._superseded) { resolve(null); return; }
      if (isError) reject(value);
      else resolve(transformResult ? transformResult(value) : value);
    };

    const handleEvent = (event) => {
      const line = event.split("\n").find((l) => l.startsWith("data:"));
      if (!line) return false;
      const payload = line.slice(5).trim(); // "data: {...}" 与 "data:{...}" 都合规
      if (payload === "[DONE]") {
        finish(getAccumulated(), false);
        return true;
      }
      try {
        const j = JSON.parse(payload);
        if (onJson(j, { req, finish })) return true;
      } catch {}
      return false;
    };

    const isHttp = isHttpUrl(url);
    const transportMod = isHttp ? http : https;
    const agent = getKeepAliveAgent(transportMod, isHttp);
    const reqOpts = {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
        Accept: "text/event-stream",
      },
      timeout: timeoutMs,
    };
    if (agent !== undefined) reqOpts.agent = agent;

    req = transportMod.request(
      url,
      reqOpts,
      (res) => {
        const ctype = String((res.headers && res.headers["content-type"]) || "").toLowerCase();
        // 非 200, 或 200 却是 HTML(代理/认证门户页) → 当错误处理, 不能静默返回空
        if (res.statusCode !== 200 || ctype.includes("text/html")) {
          collectErrorBody(res, finish);
          return;
        }

        res.on("data", (chunk) => {
          if (done) return;
          buffer = (buffer + decoder.write(chunk)).replace(/\r\n/g, "\n");
          let idx;
          while ((idx = buffer.indexOf("\n\n")) >= 0) {
            const event = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            if (handleEvent(event)) return;
          }
        });
        res.on("end", () => {
          if (!done) {
            // 流结束时最后一个事件没有以 \n\n 收尾: 照样解析, 不能丢
            buffer = (buffer + decoder.end()).replace(/\r\n/g, "\n");
            for (const event of buffer.split("\n\n")) {
              if (done) break;
              if (event.trim()) handleEvent(event);
            }
            buffer = "";
          }
          finish(getAccumulated(), false);
        });
        res.on("aborted", () => finish(makeAbortError(), true));
        res.on("error", (e) => finish(e, true));
      }
    );

    req.on("error", (e) => finish(e, true));
    req.on("timeout", () => {
      req.destroy();
      finish(makeTimeoutError(), true);
    });

    activeChannelReqs[ch].add(req);
    if (state.activeRequests && (supersedePrevious !== false || !state.activeRequests[ch])) {
      state.activeRequests[ch] = req;
    }

    if (cancelToken) {
      cancelToken.onCancellationRequested(() => {
        finish(null, false);
        req.destroy();
      });
    }

    req.write(body);
    req.end();
  });
}

function requestFIM(prompt, suffix, cancelToken, languageId = "", braceCtx = null, opts = null) {
  const cfg = config();
  const key = getApiKey();
  if (!key) return Promise.reject(new Error("No API key"));

  const skipCircuit = Boolean(opts && opts._skipCircuit);
  const apiBase = cfg.get("apiBase");
  let guard = null;
  if (!skipCircuit) {
    guard = beforeTransportRequest(apiBase, "autocomplete");
    if (!guard.allowed) return Promise.resolve(null);
  }

  const supersedePrevious = !opts || opts.supersedePrevious !== false;
  const scopePlan = opts && opts.scopePlan ? opts.scopePlan : null;
  const cfgMulti = resolveEffectiveMultiLine(cfg);
  const multiLine = scopePlan ? Boolean(scopePlan.multiLine) : cfgMulti.multiLine;
  const multiLineMode = cfgMulti.multiLineMode;
  const rawMaxTokens = cfg.get("maxTokens");
  const effectiveMaxTokens =
    scopePlan && typeof scopePlan.maxTokens === "number" && scopePlan.maxTokens > 0
      ? scopePlan.maxTokens
      : languageId === "java" && multiLine && (rawMaxTokens || 80) <= 80
        ? Math.max(rawMaxTokens || 80, 180)
        : rawMaxTokens;
  const stops = multiLine ? ["\n\n\n"] : ["\n"];
  const extraStops = cfg.get("stopTokens") || [];
  const promptStr = String(prompt || "");
  const lastNl = promptStr.lastIndexOf("\n");
  const beforeOnLine = lastNl >= 0 ? promptStr.slice(lastNl + 1) : promptStr;

  const isChatFim = isChatFimBase(apiBase);
  const targetUrl = isChatFim ? resolveChatUrl(apiBase) : (String(apiBase || "").trim() || DEFAULT_FIM_URL);

  let chatFimSystemPrompt =
    "You are a code completion engine. Given code with a <CURSOR> marker, output ONLY the exact new code to insert at <CURSOR>. Preserve leading newlines and indentation if the completion starts on a new line. Never repeat lines or code that already appear before or immediately after <CURSOR>, do not wrap in markdown fences, and do not add explanations." +
    " Respect the full file context (existing classes, methods, fields, and imports); avoid duplicating existing entry-point methods or boilerplate that conflicts with surrounding code.";
  if (isChatFim && scopePlan && scopePlan.promptScopeHint) {
    chatFimSystemPrompt += " " + scopePlan.promptScopeHint;
  }
  if (isChatFim && braceCtx && braceCtx.isBraceLang && braceCtx.inCodeContext) {
    if (braceCtx.immediateSuffixStartsClose && braceCtx.docNetBefore <= 0) {
      chatFimSystemPrompt +=
        " Note: closing '}' already exists after <CURSOR>, so do NOT output a duplicate closing '}'.";
    } else if (braceCtx.unclosedInnerBraces > 0) {
      chatFimSystemPrompt +=
        " Note: there are " +
        braceCtx.unclosedInnerBraces +
        " unclosed '{' block(s) before <CURSOR>; close every block you complete or open with matching '}'.";
    }
  }

  const rawTemperature = cfg.get("temperature");
  const effectiveTemperature =
    opts && typeof opts.temperature === "number" && Number.isFinite(opts.temperature)
      ? opts.temperature
      : rawTemperature;

  const body = JSON.stringify(
    isChatFim
      ? {
          model: cfg.get("model"),
          messages: [
            { role: "system", content: chatFimSystemPrompt },
            { role: "user", content: prompt + "<CURSOR>" + suffix },
          ],
          max_tokens: effectiveMaxTokens,
          temperature: effectiveTemperature,
          stream: true,
          stop: [...stops, ...extraStops],
          thinking: { type: "disabled" },
          reasoning_effort: "none",
        }
      : {
          model: cfg.get("model"),
          prompt,
          suffix,
          max_tokens: effectiveMaxTokens,
          temperature: effectiveTemperature,
          stream: true,
          stop: [...stops, ...extraStops],
        }
  );

  statBump("requests");

  const reqStart = Date.now();
  let ttftRecorded = false;
  let accumulated = "";
  let tokenCount = 0;

  const streamPromise = sendSseStream({
    url: targetUrl,
    apiKey: key,
    body,
    timeoutMs: cfg.get("requestTimeoutMs"),
    cancelToken,
    supersedePrevious,
    getAccumulated: () => accumulated,
    transformResult: (val) => {
      if (typeof val !== "string" || !val) return val;
      if (multiLineMode === "auto" && scopePlan) {
        return trimCompletionToScope({
          text: val,
          scopePlan,
          languageId,
          beforeOnLine,
          braceCtx,
        });
      }
      return val;
    },
    onJson: (j, { req, finish }) => {
      const delta = isChatFim
        ? (j.choices?.[0]?.delta?.content ?? "")
        : (j.choices?.[0]?.text ?? "");
      if (delta) {
        if (!ttftRecorded) {
          ttftRecorded = true;
          recordTtft(Date.now() - reqStart);
        }
        accumulated += delta;
        tokenCount++;

        const earlyResult = tryEarlyStopStream({
          accumulated,
          tokenCount,
          languageId,
          multiLine,
          multiLineMode,
          braceCtx,
          beforeOnLine,
          scopePlan,
        });
        if (earlyResult !== null) {
          req.destroy();
          finish(earlyResult, false);
          return true;
        }
      }
      return false;
    },
  });

  return streamPromise.then(
    (res) => {
      const cancelled = Boolean((cancelToken && cancelToken.isCancellationRequested) || res === null);
      if (!cancelled) {
        recordLatency(Date.now() - reqStart);
      }
      if (guard) {
        recordCircuitOutcome(guard.normBase, guard.isHalfOpenProbe, {
          succeeded: !cancelled,
          cancelled,
        });
      }
      return res;
    },
    (err) => {
      const cancelled = Boolean(cancelToken && cancelToken.isCancellationRequested);
      if (guard) {
        recordCircuitOutcome(guard.normBase, guard.isHalfOpenProbe, {
          succeeded: false,
          cancelled,
          error: err,
        });
      }
      throw err;
    }
  );
}

function isRetryableNetworkError(err) {
  if (!err) return false;
  if (
    err.code === "ECONNRESET" ||
    err.code === "ETIMEDOUT" ||
    err.code === "ECONNABORTED" ||
    err.code === "ECONNREFUSED" ||
    err.code === "EPIPE"
  ) {
    return true;
  }
  if (Array.isArray(err.errors) && err.errors.some((inner) => isRetryableNetworkError(inner))) {
    return true;
  }
  const msg = String(err.message || "").toLowerCase();
  return ["econnreset", "etimedout", "econnrefused", "epipe", "timeout", "socket hang up", "aborted"].some((m) =>
    msg.includes(m)
  );
}

function computeRetryDelayMs(err) {
  if (err && typeof err.retryAfterMs === "number" && Number.isFinite(err.retryAfterMs)) {
    return Math.max(RETRY_DELAY_MIN_MS, Math.min(RETRY_DELAY_MAX_MS, Math.round(err.retryAfterMs)));
  }
  return JITTER_RETRY_MIN_MS + Math.floor(Math.random() * (JITTER_RETRY_MAX_MS - JITTER_RETRY_MIN_MS + 1));
}

// 可取消的等待: cancelToken 触发时立即返回, 不干等到超时
function cancellableSleep(ms, cancelToken) {
  return new Promise((resolve) => {
    if (cancelToken && cancelToken.isCancellationRequested) { resolve(); return; }
    const t = setTimeout(resolve, ms);
    if (cancelToken && typeof cancelToken.onCancellationRequested === "function") {
      cancelToken.onCancellationRequested(() => { clearTimeout(t); resolve(); });
    }
  });
}

async function evaluateFIM(prompt, suffix, cancelToken, languageId = "", braceCtx = null, opts = null) {
  const cfg = config();
  const apiBase = cfg.get("apiBase");
  const guard = beforeTransportRequest(apiBase, "autocomplete");
  if (!guard.allowed) {
    return null;
  }
  const maxRetry = guard.isHalfOpenProbe ? 0 : 1;
  const innerOpts = opts ? { ...opts, _skipCircuit: true } : { _skipCircuit: true };
  for (let attempt = 0; attempt <= maxRetry; attempt++) {
    try {
      const res = await requestFIM(prompt, suffix, cancelToken, languageId, braceCtx, innerOpts);
      const cancelled = Boolean((cancelToken && cancelToken.isCancellationRequested) || res === null);
      recordCircuitOutcome(guard.normBase, guard.isHalfOpenProbe, {
        succeeded: !cancelled,
        cancelled,
      });
      return res;
    } catch (err) {
      const retryable =
        err.statusCode === 429 ||
        (err.statusCode >= 500 && err.statusCode < 600) ||
        isRetryableNetworkError(err);
      if (attempt < maxRetry && retryable && !(cancelToken && cancelToken.isCancellationRequested)) {
        statBump("retries");
        const delayMs = computeRetryDelayMs(err);
        await cancellableSleep(delayMs, cancelToken);
        if (cancelToken && cancelToken.isCancellationRequested) {
          recordCircuitOutcome(guard.normBase, guard.isHalfOpenProbe, { cancelled: true });
          return null;
        }
        continue;
      }
      const cancelled = Boolean(cancelToken && cancelToken.isCancellationRequested);
      recordCircuitOutcome(guard.normBase, guard.isHalfOpenProbe, {
        succeeded: false,
        cancelled,
        error: err,
      });
      throw err;
    }
  }
}

function requestCommentToCode(document, position, cancelToken, braceCtx = null) {
  if (!getApiKey()) return Promise.reject(new Error("No API key"));

  const full = document.getText();
  const offset = document.offsetAt(position);

  const lines = full.slice(0, offset).replace(/\r\n?/g, "\n").split("\n");
  let end = lines.length - 1;
  while (end >= 0 && lines[end].trim() === "") end--;

  let annStart = end;
  const annotations = [];
  while (annStart >= 0 && RE_ANNOTATION_LINE.test(lines[annStart])) {
    annotations.unshift(lines[annStart].trim());
    annStart--;
  }

  let commentStart = annStart + 1;
  let commentParts = [];
  if (annStart >= 0 && isCommentLine(lines[annStart])) {
    let cs = annStart;
    while (cs >= 0 && isCommentLine(lines[cs])) cs--;
    cs++;
    commentStart = cs;
    commentParts = lines.slice(cs, annStart + 1);
  } else if (annStart >= 0) {
    const blockStart = findBlockCommentStart((k) => lines[k], annStart);
    if (blockStart >= 0) {
      commentStart = blockStart;
      const rawBlock = lines.slice(blockStart, annStart + 1);
      const cleanedBlock = rawBlock
        .map((l) => l.trim().replace(/^\/\*\*?/, "").replace(/\*\/$/, "").replace(/^\*\s?/, "").trim())
        .filter(Boolean);
      commentParts = cleanedBlock.length > 0 ? cleanedBlock : rawBlock;
    }
  }

  let instruction = commentParts.join("\n").trim();
  if (annotations.length > 0) {
    instruction = instruction ? `${instruction}\n${annotations.join("\n")}` : annotations.join("\n");
  }
  if (!instruction && end >= 0) {
    commentStart = end;
    instruction = lines[end].trim();
  }
  const rawAnnLines = annotations.length > 0 && commentStart <= annStart
    ? lines.slice(annStart + 1, end + 1)
    : [];
  const preceding = lines
    .slice(0, Math.max(0, commentStart))
    .concat(rawAnnLines)
    .join("\n")
    .slice(-6000);
  const suffixBrief = full.slice(offset, offset + 600).replace(/\r\n?/g, "\n");
  const lang = document.languageId || "";
  const bCtx = braceCtx || analyzeCursorBraceContext(document, position);
  let braceHint = "";
  if (bCtx.isBraceLang && bCtx.inCodeContext) {
    if (bCtx.immediateSuffixStartsClose && bCtx.docNetBefore <= 0) {
      braceHint = "注意: 光标后已有匹配的闭合 '}'，不要重复输出外层 '}'。\n\n";
    } else if (bCtx.suffixHasOuterCloseOnly || bCtx.unclosedInnerBraces > 0) {
      braceHint = "注意: 光标前有未闭合的 '{' 块，请用匹配的 '}' 闭合所写代码块。\n\n";
    }
  }

  const systemMsg =
    "你是一个代码生成器。根据注释描述的任务，直接输出在光标处插入的实现代码。" +
    "严禁重复文件中已有的 import、光标前已存在的注解(@Override/@Transactional等)、函数/类定义或光标前后的周边代码；" +
    "不要输出 markdown 代码块标记，不要解释——只要代码。";
  const userMsg =
    `语言: ${lang}\n` +
    `文件上下文(光标前):\n${preceding}\n\n` +
    `任务（根据注释）:\n${instruction}\n\n` +
    braceHint +
    (suffixBrief.trim() ? `光标后的代码(仅供参考, 不要重复):\n${suffixBrief}\n\n` : "") +
    `只输出要插入的新代码（不要重复已有 import/注解/定义/周边代码）:`;
  return requestChat(systemMsg, userMsg, cancelToken);
}

function requestChat(systemMsgArg, userMsgArg, cancelTokenArg, optsArg) {
  let systemMsg = systemMsgArg;
  let userMsg = userMsgArg;
  let cancelToken = cancelTokenArg;
  let opts = optsArg || {};
  if (
    typeof userMsgArg === "object" &&
    userMsgArg !== null &&
    cancelTokenArg === undefined &&
    optsArg === undefined
  ) {
    opts = userMsgArg;
    systemMsg = opts.systemMsg || "";
    userMsg = systemMsgArg;
    cancelToken = opts.cancelToken || null;
  }

  if (cancelToken && cancelToken.isCancellationRequested) return Promise.resolve(null);
  const cfg = config();
  const key = String(opts.apiKeyOverride || getApiKey() || "").trim();
  if (!key) return Promise.reject(new Error("No API key"));

  const effectiveApiBase = String(opts.apiBaseOverride || cfg.get("apiBase") || "").trim() || cfg.get("apiBase");
  const channel = normalizeChannel(opts.channel);
  const guard = beforeTransportRequest(effectiveApiBase, channel);
  if (!guard.allowed) return Promise.resolve(null);

  const thinkCfg = resolveThinkingConfig(opts.thinkingOverride || cfg.get("chatThinking"));
  const chatBudget = cfg.get("chatMaxTokens") || thinkCfg.defaultMaxTokens;
  const maxTokens = (typeof opts.maxTokens === "number" && opts.maxTokens > 0)
    ? opts.maxTokens
    : chatBudget;
  const disableStop = !!opts.disableStop;
  const rawTimeout = cfg.get("requestTimeoutMs");
  const timeoutMs = (typeof opts.timeoutMs === "number" && opts.timeoutMs > 0)
    ? opts.timeoutMs
    : (thinkCfg.thinkingType === "enabled"
        ? Math.max(rawTimeout || 0, thinkCfg.minTimeoutMs)
        : rawTimeout);

  const effectiveModel = String(opts.modelOverride || cfg.get("model") || "").trim() || cfg.get("model");
  const bodyObj = {
    model: effectiveModel,
    messages: [
      ...(systemMsg ? [{ role: "system", content: systemMsg }] : []),
      { role: "user", content: userMsg },
    ],
    stream: true,
    max_tokens: maxTokens,
    temperature: 0,
    thinking: { type: thinkCfg.thinkingType },
    reasoning_effort: thinkCfg.effort,
  };
  if (!disableStop) bodyObj.stop = ["\n\n\n"];
  if (opts.jsonMode) bodyObj.response_format = { type: "json_object" };
  const body = JSON.stringify(bodyObj);

  statBump("requests");

  const reqStart = Date.now();
  let ttftRecorded = false;
  let ttftMs = 0;
  let accumulated = "";
  let lastProgressAt = 0;
  let pendingProgressChunk = "";
  const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null;
  const progressThrottleMs =
    typeof opts.progressThrottleMs === "number" && opts.progressThrottleMs >= 0
      ? opts.progressThrottleMs
      : 50;
  const emitProgress = (force, chunkText) => {
    if (!onProgress) return;
    const now = Date.now();
    if (chunkText) pendingProgressChunk += chunkText;
    if (!force && now - lastProgressAt < progressThrottleMs) return;
    if (!pendingProgressChunk && !force) return;
    const chunkToSend = pendingProgressChunk;
    pendingProgressChunk = "";
    lastProgressAt = now;
    try {
      onProgress({ ttftMs, chars: accumulated.length, chunk: chunkToSend });
    } catch {}
  };
  const chatUrl = resolveChatUrl(effectiveApiBase);

  return sendSseStream({
    url: chatUrl,
    apiKey: key,
    body,
    timeoutMs,
    cancelToken,
    channel,
    supersedePrevious: opts.supersedePrevious !== false,
    getAccumulated: () => accumulated,
    transformResult: (value) => {
      if (pendingProgressChunk) emitProgress(true, "");
      return typeof value === "string" ? value.replace(RE_DSML_TAIL, "") : value;
    },
    onJson: (j, { req, finish }) => {
      const delta = j.choices?.[0]?.delta?.content ?? "";
      if (delta) {
        if (!ttftRecorded) {
          ttftRecorded = true;
          ttftMs = Math.max(0, Date.now() - reqStart);
          recordTtft(ttftMs);
          accumulated += delta;
          emitProgress(true, delta);
        } else {
          accumulated += delta;
          emitProgress(false, delta);
        }
      }
      // Stop at a natural break — 并掐断流, 不让服务端白白继续生成
      if (!disableStop && accumulated.includes("\n\n\n")) {
        req.destroy();
        finish(accumulated.replace(/\n\n\n.*$/s, ""), false);
        return true;
      }
      return false;
    },
  }).then(
    (res) => {
      const cancelled = Boolean((cancelToken && cancelToken.isCancellationRequested) || res === null);
      if (!cancelled) {
        recordLatency(Date.now() - reqStart);
      }
      recordCircuitOutcome(guard.normBase, guard.isHalfOpenProbe, {
        succeeded: !cancelled,
        cancelled,
      });
      return res;
    },
    (err) => {
      const cancelled = Boolean(cancelToken && cancelToken.isCancellationRequested);
      recordCircuitOutcome(guard.normBase, guard.isHalfOpenProbe, {
        succeeded: false,
        cancelled,
        error: err,
      });
      throw err;
    }
  );
}

/**
 * Performs a non-blocking TCP/TLS keep-alive preconnect (HEAD) against the configured
 * API endpoint using the shared agent pool, respecting cooldown and catching errors silently.
 */
function warmUpConnection(cfgOrBase, apiKey) {
  let rawBase = "";
  if (typeof cfgOrBase === "string") {
    rawBase = cfgOrBase;
  } else if (cfgOrBase && typeof cfgOrBase.get === "function") {
    rawBase = cfgOrBase.get("apiBase");
  } else if (cfgOrBase && typeof cfgOrBase.apiBase === "string") {
    rawBase = cfgOrBase.apiBase;
  } else {
    try { rawBase = config().get("apiBase"); } catch {}
  }

  const baseTrim = String(rawBase || "").trim();
  const resolvedKey = apiKey !== undefined ? apiKey : getApiKey();
  const key = String(resolvedKey || "").trim();
  if (!baseTrim && !key) return Promise.resolve(false);

  const candidateUrl = baseTrim ? resolveModelsUrl(baseTrim) : resolveModelsUrl(DEFAULT_FIM_URL);
  let parsedUrl;
  try {
    parsedUrl = new URL(candidateUrl);
  } catch {
    return Promise.resolve(false);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return Promise.resolve(false);
  }

  const now = Date.now();
  if (state.lastWarmUpAt && now - state.lastWarmUpAt < WARMUP_COOLDOWN_MS) {
    return Promise.resolve(false);
  }
  state.lastWarmUpAt = now;

  return new Promise((resolve) => {
    let done = false;
    let req = null;
    const finish = (ok) => {
      if (done) return;
      done = true;
      resolve(Boolean(ok));
    };

    try {
      const url = parsedUrl.toString();
      const isHttp = isHttpUrl(url);
      const transportMod = isHttp ? http : https;
      const agent = getKeepAliveAgent(transportMod, isHttp);
      const headers = { Accept: "application/json" };
      if (key) headers.Authorization = "Bearer " + key;
      const reqOpts = {
        method: "HEAD",
        headers,
        timeout: WARMUP_TIMEOUT_MS,
      };
      if (agent !== undefined) reqOpts.agent = agent;

      req = transportMod.request(url, reqOpts, (res) => {
        if (res && typeof res.resume === "function") {
          try { res.resume(); } catch {}
        }
        finish(true);
      });
      req.on("error", () => finish(false));
      req.on("timeout", () => {
        try { req.destroy(); } catch {}
        finish(false);
      });
      req.end();
    } catch {
      finish(false);
    }
  });
}

module.exports = {
  DEFAULT_FIM_URL,
  CIRCUIT_FAILURE_THRESHOLD,
  CIRCUIT_COOLDOWN_STEPS_MS,
  RETRY_AFTER_OPEN_MAX_MS,
  normalizeApiBase,
  parseRetryAfterMs,
  setCircuitNowProvider,
  isCircuitOpen,
  getCircuitStatus,
  getCircuitSummary,
  circuitStateSummary,
  resetCircuitBreaker,
  supersedeChannel,
  supersedeActiveRequest,
  collectErrorBody,
  makeAbortError,
  makeTimeoutError,
  isChatFimBase,
  resolveChatUrl,
  resolveModelsUrl,
  requestTransport,
  getKeepAliveAgent,
  fetchRemoteModels,
  warmUpConnection,
  isStreamBracketsUnclosed,
  tryEarlyStopStream,
  isRetryableNetworkError,
  computeRetryDelayMs,
  cancellableSleep,
  requestFIM,
  evaluateFIM,
  requestCommentToCode,
  requestChat,
};
