// Transport Resilience, Circuit Breaker, Negative Cache & Diagnostics Test Suite
// Run: node test/transport-resilience-diag-test.js

"use strict";

const assert = require("assert");
const http = require("http");
const Module = require("module");
const path = require("path");
const fs = require("fs");

const ROOT = path.resolve(__dirname, "..");
const UI_EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

const defaultSettings = {
  enabled: true,
  apiKey: "test-resilience-key",
  model: "deepseek-v4.1-flash",
  apiBase: "http://127.0.0.1:0/beta/completions",
  maxTokens: 96,
  temperature: 0,
  debounceMs: 15,
  requestTimeoutMs: 3000,
  multiLine: true,
  commentToCode: false,
  multiLineMode: "auto",
  replacePartialWord: false,
  triggerOnExplicit: true,
  skipInString: false,
  disabledLanguages: [],
  debug: false,
  maxPrefixChars: 8000,
  maxSuffixChars: 2500,
  stopTokens: [],
  enabledLanguages: ["*"],
  chatThinking: "fast",
  chatMaxTokens: 0,
  chainedTab: false,
  wholeFileMaxChars: 12000,
  selectionHint: true,
};

let settings = { ...defaultSettings };
let serverBaseUrl = "";

function resetSettings(overrides = {}) {
  settings = {
    ...defaultSettings,
    apiBase: serverBaseUrl + "/beta/completions",
    ...overrides,
  };
}

class Position {
  constructor(line, character) {
    this.line = line;
    this.character = character;
  }
}

class Range {
  constructor(start, end) {
    this.start = start;
    this.end = end;
    this.isEmpty = start.line === end.line && start.character === end.character;
  }
}

class Selection extends Range {
  constructor(anchor, active) {
    super(anchor, active);
    this.anchor = anchor;
    this.active = active;
  }
}

let configListeners = [];
const commandHandlers = {};
let statusBarText = "";
let statusBarTooltip = "";
let infoMessages = [];
let warningMessages = [];
let showQuickPickHandler = null;
let outputLines = [];
let outputShowArgs = [];

function makeCancelToken() {
  return {
    isCancellationRequested: false,
    _listeners: [],
    onCancellationRequested(fn) {
      if (this.isCancellationRequested) {
        fn();
        return { dispose() {} };
      }
      this._listeners.push(fn);
      return { dispose() {} };
    },
    cancel() {
      if (this.isCancellationRequested) return;
      this.isCancellationRequested = true;
      for (const fn of this._listeners.splice(0)) fn();
    },
  };
}

const mockVscode = {
  Position,
  Range,
  Selection,
  QuickPickItemKind: { Separator: -1, Default: 0 },
  InlineCompletionTriggerKind: { Automatic: 0, Explicit: 1 },
  InlineCompletionItem: class {
    constructor(text, range, command) {
      this.insertText = text;
      this.range = range;
      this.command = command;
    }
  },
  StatusBarAlignment: { Right: 2 },
  ProgressLocation: { Notification: 15 },
  workspace: {
    applyEdit: async () => true,
    getConfiguration: () => ({
      get: (k) => settings[k],
      update: async (k, v) => { settings[k] = v; },
    }),
    onDidChangeTextDocument: () => ({ dispose() {} }),
    onDidChangeConfiguration: (fn) => { configListeners.push(fn); return { dispose() {} }; },
    get textDocuments() { return []; },
    fs: { isWritableFileSystem: () => true },
  },
  languages: {
    registerInlineCompletionItemProvider: () => ({ dispose() {} }),
    registerCodeActionsProvider: () => ({ dispose() {} }),
    registerHoverProvider: () => ({ dispose() {} }),
  },
  window: {
    createStatusBarItem: () => ({
      show() {},
      dispose() {},
      set text(v) { statusBarText = v; },
      get text() { return statusBarText; },
      set command(_) {},
      set tooltip(v) { statusBarTooltip = v; },
      get tooltip() { return statusBarTooltip; },
    }),
    createTextEditorDecorationType: () => ({ dispose() {} }),
    showQuickPick: async (items, opts) => (showQuickPickHandler ? showQuickPickHandler(items, opts) : null),
    showInputBox: async () => undefined,
    showInformationMessage: async (msg, ...items) => {
      infoMessages.push({ msg, items });
      return undefined;
    },
    showWarningMessage: async (msg, ...items) => {
      warningMessages.push({ msg, items });
      return undefined;
    },
    withProgress: async (_opts, task) => task({ report() {} }, makeCancelToken()),
    activeTextEditor: null,
    visibleTextEditors: [],
    onDidChangeTextEditorSelection: () => ({ dispose() {} }),
    onDidChangeActiveTextEditor: () => ({ dispose() {} }),
    onDidChangeTextEditorVisibleRanges: () => ({ dispose() {} }),
    createOutputChannel: () => ({
      appendLine(line) { outputLines.push(String(line)); },
      show(preserveFocus) { outputShowArgs.push(preserveFocus); },
      dispose() {},
    }),
  },
  commands: {
    registerCommand: (id, fn) => {
      commandHandlers[id] = fn;
      return { dispose() {} };
    },
    executeCommand: async () => {},
  },
  env: { openExternal: async () => true },
  Uri: { parse: (s) => ({ toString: () => s }) },
};

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === "vscode") return mockVscode;
  return origRequire.apply(this, arguments);
};

const ext = origRequire.call(module, path.join(ROOT, "extension.js"));
const stateMod = origRequire.call(module, path.join(ROOT, "src", "state.js"));
const statsMod = origRequire.call(module, path.join(ROOT, "src", "stats.js"));
const cacheMod = origRequire.call(module, path.join(ROOT, "src", "cache.js"));
const transportMod = origRequire.call(module, path.join(ROOT, "src", "transport.js"));
const uiMod = origRequire.call(module, path.join(ROOT, "src", "ui.js"));
const { state } = stateMod;

// ── Real HTTP Server ────────────────────────────────────────────────────────
let server = null;
let serverRequests = [];
let handlerQueue = [];
let routeHandler = null;

function resetServer() {
  serverRequests = [];
  handlerQueue = [];
  routeHandler = null;
}

function enqueueHandlers(...fns) {
  handlerQueue.push(...fns);
}

function makeStatusHandler(statusCode, body, headers = {}) {
  return async (_req, res) => {
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    res.writeHead(statusCode, { "Content-Type": "application/json", ...headers });
    res.end(raw);
  };
}

function makeSSEHandler(chunks, opts = {}) {
  return async (req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
    });
    if (opts.onStart) opts.onStart(req, res);
    for (const c of chunks) {
      if (res.destroyed || res.writableEnded) return;
      res.write(`data: ${JSON.stringify({ choices: [{ text: c, delta: { content: c } }] })}\n\n`);
    }
    if (opts.holdPromise) {
      await opts.holdPromise;
    }
    if (!res.destroyed && !res.writableEnded) {
      res.write("data: [DONE]\n\n");
      res.end();
    }
  };
}

function startServer() {
  return new Promise((resolve, reject) => {
    server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        serverRequests.push({ method: req.method, url: req.url, headers: req.headers, rawBody });
        const fn = routeHandler || handlerQueue.shift();
        if (!fn) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "No handler queued" } }));
          return;
        }
        try {
          await fn(req, res);
        } catch (e) {
          if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
          if (!res.writableEnded) res.end(String(e.message));
        }
      });
    });
    server.listen(0, "127.0.0.1", () => {
      serverBaseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
    server.on("error", reject);
  });
}

function closeServer() {
  return new Promise((resolve) => {
    if (!server) return resolve();
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    server.close(() => resolve());
  });
}

function createMockContext() {
  const store = new Map();
  return {
    subscriptions: [],
    globalState: {
      get: (k) => store.get(k),
      update: async (k, v) => { store.set(k, v); },
    },
  };
}

function resetAll(overrides = {}) {
  try { ext.deactivate(); } catch {}
  transportMod.setCircuitNowProvider(null);
  cacheMod.setNegativeCacheNowProvider(null);
  state.stats = stateMod.createDefaultStats();
  resetSettings(overrides);
  resetServer();
  configListeners = [];
  statusBarText = "";
  statusBarTooltip = "";
  infoMessages = [];
  warningMessages = [];
  showQuickPickHandler = null;
  outputLines = [];
  outputShowArgs = [];
  ext.activate(createMockContext());
}

function fireConfigChange(...keys) {
  const set = new Set(keys);
  const ev = { affectsConfiguration: (k) => set.has(k) };
  for (const fn of configListeners) fn(ev);
}

const cases = [];
function test(id, name, fn) {
  cases.push({ id, name, fn });
}

// ── 1. Circuit Breaker & Smart Backoff ──────────────────────────────────────

test("TR-01", "normalizeApiBase and parseRetryAfterMs handle valid/invalid inputs cleanly", () => {
  assert.strictEqual(
    transportMod.normalizeApiBase(""),
    transportMod.DEFAULT_FIM_URL
  );
  assert.strictEqual(
    transportMod.normalizeApiBase("HTTP://LOCALHOST:8080/v1/"),
    "http://localhost:8080/v1"
  );
  assert.strictEqual(
    transportMod.normalizeApiBase("https://proxy.example.com/gw/v1/?api-version=2026"),
    "https://proxy.example.com/gw/v1?api-version=2026"
  );

  assert.strictEqual(transportMod.parseRetryAfterMs("0"), 0);
  assert.strictEqual(transportMod.parseRetryAfterMs("2"), 2000);
  assert.strictEqual(transportMod.parseRetryAfterMs(" 0.5 "), 500);
  assert.strictEqual(transportMod.parseRetryAfterMs(["3"]), 3000);
  assert.strictEqual(transportMod.parseRetryAfterMs("Wed, 21 Oct 2015 07:28:00 GMT"), null);
  assert.strictEqual(transportMod.parseRetryAfterMs("-5"), null);
  assert.strictEqual(transportMod.parseRetryAfterMs(undefined), null);
});

test("TR-02", "evaluateFIM single failure retries once cleanly BEFORE tripping or counting against breaker", async () => {
  resetAll();
  enqueueHandlers(
    makeStatusHandler(500, { error: { message: "transient 500" } }, { "Retry-After": "0" }),
    makeSSEHandler(["return 42;"])
  );

  const out = await transportMod.evaluateFIM("int f() {\n  ", "\n}", makeCancelToken(), "java");
  assert.strictEqual(out, "return 42;");
  assert.strictEqual(serverRequests.length, 2);
  assert.strictEqual(state.stats.retries, 1);

  const st = transportMod.getCircuitStatus(settings.apiBase);
  assert.strictEqual(st.state, "CLOSED");
  assert.strictEqual(st.consecutiveFailures, 0);
  assert.strictEqual(transportMod.isCircuitOpen(settings.apiBase), false);
});

test("TR-03", "evaluateFIM respects Retry-After clamped [200ms, 3000ms] and jittered 600-900ms default", () => {
  assert.strictEqual(transportMod.computeRetryDelayMs({ retryAfterMs: 0 }), 200);
  assert.strictEqual(transportMod.computeRetryDelayMs({ retryAfterMs: 150 }), 200);
  assert.strictEqual(transportMod.computeRetryDelayMs({ retryAfterMs: 1200 }), 1200);
  assert.strictEqual(transportMod.computeRetryDelayMs({ retryAfterMs: 9000 }), 3000);
  for (let i = 0; i < 30; i++) {
    const d = transportMod.computeRetryDelayMs(new Error("boom"));
    assert(d >= 600 && d <= 900, `jitter delay out of [600,900]: ${d}`);
  }
});

test("TR-04", "circuit opens after 3 consecutive transient failures, fast-fails autocomplete, and tracks skips", async () => {
  resetAll();
  let now = 1_000_000;
  transportMod.setCircuitNowProvider(() => now);

  enqueueHandlers(
    makeStatusHandler(500, { error: { message: "fail 1" } }),
    makeStatusHandler(502, { error: { message: "fail 2" } }),
    makeStatusHandler(503, { error: { message: "fail 3" } }),
    makeSSEHandler(["should-not-run"])
  );

  await assert.rejects(() => transportMod.requestFIM("p", "s", makeCancelToken(), "java"), /fail 1/);
  assert.strictEqual(transportMod.getCircuitStatus(settings.apiBase).consecutiveFailures, 1);
  assert.strictEqual(transportMod.isCircuitOpen(settings.apiBase), false);

  await assert.rejects(() => transportMod.requestFIM("p", "s", makeCancelToken(), "java"), /fail 2/);
  assert.strictEqual(transportMod.getCircuitStatus(settings.apiBase).consecutiveFailures, 2);
  assert.strictEqual(transportMod.isCircuitOpen(settings.apiBase), false);

  await assert.rejects(() => transportMod.requestFIM("p", "s", makeCancelToken(), "java"), /fail 3/);
  const opened = transportMod.getCircuitStatus(settings.apiBase);
  assert.strictEqual(opened.state, "OPEN");
  assert.strictEqual(opened.consecutiveFailures, 3);
  assert.strictEqual(opened.cooldownMs, 3000);
  assert.strictEqual(opened.remainingMs, 3000);
  assert.strictEqual(transportMod.isCircuitOpen(settings.apiBase), true);

  // Autocomplete fast-fails immediately with 0 HTTP requests
  const reqBefore = serverRequests.length;
  const skippedEval = await transportMod.evaluateFIM("p", "s", makeCancelToken(), "java");
  const skippedDirect = await transportMod.requestFIM("p", "s", makeCancelToken(), "java");
  const skippedChatAuto = await transportMod.requestChat("sys", "usr", makeCancelToken(), { channel: "autocomplete" });
  assert.strictEqual(skippedEval, null);
  assert.strictEqual(skippedDirect, null);
  assert.strictEqual(skippedChatAuto, null);
  assert.strictEqual(serverRequests.length, reqBefore, "OPEN circuit must issue 0 autocomplete requests");
  assert.strictEqual(state.stats.circuitOpenSkips, 3);
  assert(statsMod.getDiagnosticEvents().some((e) => e.outcome === "skipped" && e.reason === "circuit_open"));
});

test("TR-05", "401/403 auth errors and user cancellations/supersedes NEVER count against circuit breaker", async () => {
  resetAll();
  enqueueHandlers(
    makeStatusHandler(401, { error: { message: "bad key" } }),
    makeStatusHandler(403, { error: { message: "forbidden" } }),
    makeStatusHandler(404, { error: { message: "missing" } }),
    makeStatusHandler(401, { error: { message: "bad key 2" } })
  );

  for (let i = 0; i < 4; i++) {
    await assert.rejects(() => transportMod.requestFIM("p", "s", makeCancelToken(), "java"));
  }
  assert.strictEqual(transportMod.getCircuitStatus(settings.apiBase).consecutiveFailures, 0);
  assert.strictEqual(transportMod.isCircuitOpen(settings.apiBase), false);

  // User cancel mid-stream and pre-cancelled token
  const preCancelled = makeCancelToken();
  preCancelled.cancel();
  assert.strictEqual(await transportMod.evaluateFIM("p", "s", preCancelled, "java"), null);

  let releaseHold;
  const holdPromise = new Promise((r) => { releaseHold = r; });
  let startedResolve;
  const started = new Promise((r) => { startedResolve = r; });
  enqueueHandlers(makeSSEHandler(["partial"], { holdPromise, onStart: () => startedResolve() }));
  const liveTok = makeCancelToken();
  const p = transportMod.evaluateFIM("p", "s", liveTok, "java");
  await started;
  liveTok.cancel();
  releaseHold();
  assert.strictEqual(await p, null);
  assert.strictEqual(transportMod.getCircuitStatus(settings.apiBase).consecutiveFailures, 0);
  assert.strictEqual(transportMod.isCircuitOpen(settings.apiBase), false);
});

test("TR-06", "429 with numeric Retry-After opens circuit immediately clamped <= 15000ms", async () => {
  resetAll();
  let now = 50_000;
  transportMod.setCircuitNowProvider(() => now);

  enqueueHandlers(
    makeStatusHandler(429, { error: { message: "slow down" } }, { "Retry-After": "45" })
  );
  await assert.rejects(() => transportMod.requestFIM("p", "s", makeCancelToken(), "java"), /slow down/);
  const st = transportMod.getCircuitStatus(settings.apiBase);
  assert.strictEqual(st.state, "OPEN");
  assert.strictEqual(st.cooldownMs, 15000);
  assert.strictEqual(st.remainingMs, 15000);

  // Separate endpoint with Retry-After: 5 uses exact 5000ms
  settings.apiBase = serverBaseUrl + "/custom/v1";
  enqueueHandlers(
    makeStatusHandler(429, { error: { message: "slow 5s" } }, { "Retry-After": "5" })
  );
  await assert.rejects(() => transportMod.requestFIM("p", "s", makeCancelToken(), "java"), /slow 5s/);
  const st2 = transportMod.getCircuitStatus(settings.apiBase);
  assert.strictEqual(st2.state, "OPEN");
  assert.strictEqual(st2.cooldownMs, 5000);
  assert.strictEqual(transportMod.getCircuitSummary().openCount, 2);
});

test("TR-07", "HALF_OPEN permits 1 probe, escalates cooldown 3s->6s->12s->20s on failure, and resets CLOSED on success", async () => {
  resetAll();
  let now = 200_000;
  transportMod.setCircuitNowProvider(() => now);

  // Trip #1 (3 failures -> 3000ms)
  enqueueHandlers(
    makeStatusHandler(500, { error: { message: "e1" } }),
    makeStatusHandler(500, { error: { message: "e2" } }),
    makeStatusHandler(500, { error: { message: "e3" } })
  );
  for (let i = 0; i < 3; i++) {
    await assert.rejects(() => transportMod.requestFIM("p", "s", makeCancelToken(), "java"));
  }
  assert.strictEqual(transportMod.getCircuitStatus(settings.apiBase).cooldownMs, 3000);

  // Advance past 3000ms -> HALF_OPEN
  now += 3000;
  assert.strictEqual(transportMod.isCircuitOpen(settings.apiBase), false);
  assert.strictEqual(transportMod.getCircuitStatus(settings.apiBase).state, "HALF_OPEN");

  // While 1 HALF_OPEN probe is in flight, a 2nd concurrent autocomplete request fast-fails
  let releaseProbe;
  const probeHold = new Promise((r) => { releaseProbe = r; });
  let probeStartedResolve;
  const probeStarted = new Promise((r) => { probeStartedResolve = r; });
  enqueueHandlers(
    async (_req, res) => {
      probeStartedResolve();
      await probeHold;
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "probe failed 1" } }));
    }
  );
  const probe1 = transportMod.evaluateFIM("p", "s", makeCancelToken(), "java");
  await probeStarted;
  const blockedDuringProbe = await transportMod.evaluateFIM("p", "s", makeCancelToken(), "java");
  assert.strictEqual(blockedDuringProbe, null);
  releaseProbe();
  await assert.rejects(() => probe1, /probe failed 1/);

  // Re-opened at step 2 -> 6000ms
  assert.strictEqual(transportMod.getCircuitStatus(settings.apiBase).cooldownMs, 6000);

  // Step 3 -> 12000ms, Step 4 -> 20000ms, Step 5 -> max 20000ms
  now += 6000;
  enqueueHandlers(makeStatusHandler(502, { error: { message: "probe failed 2" } }));
  await assert.rejects(() => transportMod.evaluateFIM("p", "s", makeCancelToken(), "java"));
  assert.strictEqual(transportMod.getCircuitStatus(settings.apiBase).cooldownMs, 12000);

  now += 12000;
  enqueueHandlers(makeStatusHandler(503, { error: { message: "probe failed 3" } }));
  await assert.rejects(() => transportMod.evaluateFIM("p", "s", makeCancelToken(), "java"));
  assert.strictEqual(transportMod.getCircuitStatus(settings.apiBase).cooldownMs, 20000);

  now += 20000;
  enqueueHandlers(makeStatusHandler(500, { error: { message: "probe failed 4" } }));
  await assert.rejects(() => transportMod.evaluateFIM("p", "s", makeCancelToken(), "java"));
  assert.strictEqual(transportMod.getCircuitStatus(settings.apiBase).cooldownMs, 20000);

  // Advance 20000ms and succeed -> CLOSED and backoffStep reset
  now += 20000;
  enqueueHandlers(makeSSEHandler(["recovered();"]));
  const ok = await transportMod.evaluateFIM("p", "s", makeCancelToken(), "java");
  assert.strictEqual(ok, "recovered();");
  const finalSt = transportMod.getCircuitStatus(settings.apiBase);
  assert.strictEqual(finalSt.state, "CLOSED");
  assert.strictEqual(finalSt.consecutiveFailures, 0);
  assert.strictEqual(finalSt.backoffStep, 0);
});

test("TR-08", "command channel bypasses OPEN circuit as probe and recovers circuit immediately on success", async () => {
  resetAll();
  let now = 500_000;
  transportMod.setCircuitNowProvider(() => now);

  enqueueHandlers(
    makeStatusHandler(500, { error: { message: "down1" } }),
    makeStatusHandler(500, { error: { message: "down2" } }),
    makeStatusHandler(500, { error: { message: "down3" } }),
    makeSSEHandler(["command recovered code"])
  );
  for (let i = 0; i < 3; i++) {
    await assert.rejects(() => transportMod.requestFIM("p", "s", makeCancelToken(), "java"));
  }
  assert.strictEqual(transportMod.isCircuitOpen(settings.apiBase), true);

  // Command channel still probes and recovers circuit immediately
  const cmdOut = await transportMod.requestChat("sys", "usr", makeCancelToken(), { channel: "command" });
  assert.strictEqual(cmdOut, "command recovered code");
  assert.strictEqual(transportMod.isCircuitOpen(settings.apiBase), false);
  assert.strictEqual(transportMod.getCircuitStatus(settings.apiBase).state, "CLOSED");
});

test("TR-09", "circuit isolation per endpoint and reset on supersedeActiveRequest / resetTransientState / apiBase change", async () => {
  resetAll();
  let now = 800_000;
  transportMod.setCircuitNowProvider(() => now);
  const baseA = serverBaseUrl + "/epA/completions";
  const baseB = serverBaseUrl + "/epB/completions";

  settings.apiBase = baseA;
  enqueueHandlers(
    makeStatusHandler(500, { error: { message: "a1" } }),
    makeStatusHandler(500, { error: { message: "a2" } }),
    makeStatusHandler(500, { error: { message: "a3" } }),
    makeSSEHandler(["b_ok;"])
  );
  for (let i = 0; i < 3; i++) {
    await assert.rejects(() => transportMod.requestFIM("p", "s", makeCancelToken(), "java"));
  }
  assert.strictEqual(transportMod.isCircuitOpen(baseA), true);
  assert.strictEqual(transportMod.isCircuitOpen(baseB), false);

  // Endpoint B works unimpeded
  settings.apiBase = baseB;
  assert.strictEqual(await transportMod.requestFIM("p", "s", makeCancelToken(), "java"), "b_ok;");

  // apiBase config change resets breaker
  fireConfigChange("dsAutocomplete.apiBase");
  assert.strictEqual(transportMod.isCircuitOpen(baseA), false);

  // Re-trip and verify supersedeActiveRequest() resets
  settings.apiBase = baseA;
  enqueueHandlers(
    makeStatusHandler(500, { error: { message: "a1" } }),
    makeStatusHandler(500, { error: { message: "a2" } }),
    makeStatusHandler(500, { error: { message: "a3" } })
  );
  for (let i = 0; i < 3; i++) {
    await assert.rejects(() => transportMod.requestFIM("p", "s", makeCancelToken(), "java"));
  }
  assert.strictEqual(transportMod.isCircuitOpen(baseA), true);
  transportMod.supersedeActiveRequest();
  assert.strictEqual(transportMod.isCircuitOpen(baseA), false);
});

// ── 2. Negative Completion Cache ────────────────────────────────────────────

test("TR-10", "negativeCache enforces exact key match, TTL (8s/12s), LRU max 64, and URI clearing", () => {
  resetAll();
  assert.strictEqual(cacheMod.NEGATIVE_CACHE_MAX, 64);
  assert.strictEqual(cacheMod.NEGATIVE_EMPTY_TTL_MS, 8000);
  assert.strictEqual(cacheMod.NEGATIVE_REJECT_TTL_MS, 12000);

  let now = 10_000;
  cacheMod.setNegativeCacheNowProvider(() => now);

  const q1 = { model: "m1", uri: "file:///A.java", line: 5, linePrefix: "    return ", suffixHead: "\n}" };
  cacheMod.negativeCacheSet(q1, "empty");
  assert.strictEqual(cacheMod.negativeCacheSize(), 1);
  assert.strictEqual(cacheMod.negativeCacheGet(q1), "empty");
  assert.strictEqual(state.stats.negativeCacheHits, 1);

  // Typing 1 char changes linePrefix -> immediate miss (never blocks forward typing)
  assert.strictEqual(cacheMod.negativeCacheGet({ ...q1, linePrefix: "    return x" }), null);
  assert.strictEqual(cacheMod.negativeCacheGet({ ...q1, suffixHead: "\n}\n" }), null);
  assert.strictEqual(cacheMod.negativeCacheGet({ ...q1, line: 6 }), null);
  assert.strictEqual(cacheMod.negativeCacheGet({ ...q1, model: "m2" }), null);

  // 8s empty TTL expiry
  now += 8000;
  assert.strictEqual(cacheMod.negativeCacheGet(q1), "empty");
  now += 1;
  assert.strictEqual(cacheMod.negativeCacheGet(q1), null);
  assert.strictEqual(cacheMod.negativeCacheSize(), 0);

  // 12s rejected TTL
  const qRej = { model: "m1", uri: "file:///B.java", line: 2, linePrefix: "int x = ", suffixHead: ";" };
  cacheMod.negativeCacheSet(qRej, "rejected");
  now += 10_000;
  assert.strictEqual(cacheMod.negativeCacheGet(qRej), "rejected");
  now += 2_001;
  assert.strictEqual(cacheMod.negativeCacheGet(qRej), null);

  // LRU max 64 eviction
  for (let i = 0; i < 64; i++) {
    cacheMod.negativeCacheSet({ model: "m1", uri: `file:///f${i}.java`, line: i, linePrefix: `p${i}`, suffixHead: "" }, "postprocess_drop");
  }
  assert.strictEqual(cacheMod.negativeCacheSize(), 64);
  // Touch item 0 so item 1 becomes LRU
  assert.strictEqual(
    cacheMod.negativeCacheGet({ model: "m1", uri: "file:///f0.java", line: 0, linePrefix: "p0", suffixHead: "" }),
    "postprocess_drop"
  );
  cacheMod.negativeCacheSet({ model: "m1", uri: "file:///f64.java", line: 64, linePrefix: "p64", suffixHead: "" }, "empty");
  assert.strictEqual(cacheMod.negativeCacheSize(), 64);
  assert.strictEqual(
    cacheMod.negativeCacheGet({ model: "m1", uri: "file:///f0.java", line: 0, linePrefix: "p0", suffixHead: "" }),
    "postprocess_drop"
  );
  assert.strictEqual(
    cacheMod.negativeCacheGet({ model: "m1", uri: "file:///f1.java", line: 1, linePrefix: "p1", suffixHead: "" }),
    null
  );

  // URI clear & full clear
  cacheMod.negativeCacheClear("file:///f0.java");
  assert.strictEqual(
    cacheMod.negativeCacheGet({ model: "m1", uri: "file:///f0.java", line: 0, linePrefix: "p0", suffixHead: "" }),
    null
  );
  assert.strictEqual(cacheMod.negativeCacheSize(), 63);
  stateMod.clearCaches();
  assert.strictEqual(cacheMod.negativeCacheSize(), 0);
});

// ── 3. P50/P95 Percentiles, Diagnostic Ring Buffer, and UI ──────────────────

test("TR-11", "stats.js tracks 64-sample P50/P95 TTFT/latency and 20-event diagnostic ring buffer without circular deps", () => {
  resetAll();
  const statsSrc = fs.readFileSync(path.join(ROOT, "src", "stats.js"), "utf8");
  assert(!/require\s*\(\s*["']\.\/(?:transport|ui)["']\s*\)/.test(statsSrc), "stats.js must not require transport.js or ui.js");

  // Insert 70 samples: 1..6 (dropped) and 7..70 (64 kept)
  for (let i = 1; i <= 70; i++) {
    statsMod.recordTtft(i * 10);
    statsMod.recordLatency(i * 20);
  }
  assert.strictEqual(state.ttftSamples.length, 64);
  assert.strictEqual(state.latencySamples.length, 64);
  assert.strictEqual(state.ttftSamples[0], 70);
  assert.strictEqual(state.ttftSamples[63], 700);
  // Sorted [70..700] length 64 -> P50 idx = ceil(32)-1 = 31 => (7+31)*10 = 380; P95 idx = ceil(60.8)-1 = 60 => (7+60)*10 = 670
  assert.strictEqual(state.stats.p50TtftMs, 380);
  assert.strictEqual(state.stats.p95TtftMs, 670);
  assert.strictEqual(state.stats.p50LatencyMs, 760);
  assert.strictEqual(state.stats.p95LatencyMs, 1340);

  // Diagnostic ring buffer max 20
  for (let i = 1; i <= 25; i++) {
    statsMod.recordDiagnosticEvent({
      ts: 1_700_000_000_000 + i * 1000,
      outcome: i % 2 === 0 ? "shown" : "skipped",
      reason: i % 2 === 0 ? "ok" : "negative_cache",
      detail: `event ${i}\nline2`,
      ttftMs: i * 10,
      latencyMs: i * 25,
      fileName: "Order.java",
      line: i,
    });
  }
  const evs = statsMod.getDiagnosticEvents();
  assert.strictEqual(evs.length, 20);
  assert.strictEqual(evs[0].detail, "event 6 line2");
  assert.strictEqual(evs[19].detail, "event 25 line2");

  const report = statsMod.formatDiagnosticsReport({
    model: "deepseek-v4.1-flash",
    thinkingLabel: "Fast",
    apiBase: "https://api.deepseek.com/beta/completions",
  });
  assert(!UI_EMOJI_RE.test(report), "diagnostics report must have zero emojis");
  assert(report.includes("P50 380ms | P95 670ms"), report);
  assert(report.includes("P50 760ms | P95 1340ms"), report);
  assert(report.includes("Order.java:26"), report);
  assert(report.includes("event 25 line2"), report);
  assert(!report.includes("event 5 line2"), "oldest 5 events must be evicted");

  statsMod.resetStats();
  assert.strictEqual(state.stats.p50TtftMs, 0);
  assert.strictEqual(statsMod.getDiagnosticEvents().length, 0);
});

test("TR-12", "ui.js exposes showDiagnostics command, QuickPick item, status bar tooltip P50/P95 & circuit state, and showStats", async () => {
  resetAll();
  let now = 900_000;
  transportMod.setCircuitNowProvider(() => now);

  statsMod.recordTtft(100);
  statsMod.recordTtft(200);
  statsMod.statBump("coalesceHits", 2);
  statsMod.statBump("negativeCacheHits", 3);
  statsMod.statBump("circuitOpenSkips", 4);
  uiMod.updateStatusBarModel();

  assert(statusBarTooltip.includes("P50 100ms / P95 200ms"), `missing P50/P95 in tooltip: ${statusBarTooltip}`);
  assert(statusBarTooltip.includes("CLOSED"), `missing circuit state in tooltip: ${statusBarTooltip}`);
  assert(!UI_EMOJI_RE.test(statusBarTooltip));

  // Trip circuit -> tooltip reflects OPEN cooldown
  enqueueHandlers(
    makeStatusHandler(500, { error: { message: "fail" } }),
    makeStatusHandler(500, { error: { message: "fail" } }),
    makeStatusHandler(500, { error: { message: "fail" } })
  );
  for (let i = 0; i < 3; i++) {
    await assert.rejects(() => transportMod.requestFIM("p", "s", makeCancelToken(), "java"));
  }
  uiMod.updateStatusBarModel();
  assert(statusBarTooltip.includes("熔断冷却 3s"), `missing OPEN cooldown in tooltip: ${statusBarTooltip}`);

  // showStatsAction includes P50/P95, skips, and circuit state without emojis
  await commandHandlers["dsAutocomplete.showStats"]();
  const statMsg = infoMessages[infoMessages.length - 1].msg;
  assert(statMsg.includes("P50 100ms / P95 200ms"), statMsg);
  assert(statMsg.includes("合并命中 2") && statMsg.includes("负缓存跳过 3") && statMsg.includes("熔断跳过 4"), statMsg);
  assert(statMsg.includes("OPEN"), statMsg);
  assert(!UI_EMOJI_RE.test(statMsg));

  // Direct command dsAutocomplete.showDiagnostics writes to outputChannel & calls show(true)
  assert.strictEqual(typeof commandHandlers["dsAutocomplete.showDiagnostics"], "function");
  commandHandlers["dsAutocomplete.showDiagnostics"]();
  assert(outputLines.some((l) => l.includes("实时诊断报告") && l.includes("OPEN")));
  assert.strictEqual(outputShowArgs[outputShowArgs.length - 1], true);

  // switchModel QuickPick contains "查看实时诊断与跳过原因" and dispatches showDiagnosticsAction
  const linesBefore = outputLines.length;
  showQuickPickHandler = (items) => {
    const diagItem = items.find((i) => i.label === "查看实时诊断与跳过原因");
    assert(diagItem, "switchModel QuickPick missing '查看实时诊断与跳过原因'");
    return diagItem;
  };
  await commandHandlers["dsAutocomplete.switchModel"]();
  assert(outputLines.length > linesBefore, "selecting diagItem should write diagnostics report to output channel");
});

// ── Runner ──────────────────────────────────────────────────────────────────
async function main() {
  let exitCode = 0;
  try {
    await startServer();
    const results = [];
    for (const c of cases) {
      const t0 = Date.now();
      try {
        await c.fn();
        const dt = Date.now() - t0;
        results.push({ ...c, status: "PASS", dt });
        console.log(`  [PASS] ${c.id} ${c.name} (${dt}ms)`);
      } catch (err) {
        const dt = Date.now() - t0;
        results.push({ ...c, status: "FAIL", error: err && err.stack ? err.stack : String(err), dt });
        console.log(`  [FAIL] ${c.id} ${c.name} (${dt}ms)\n         -> ${err && err.stack ? err.stack : err}`);
      }
    }
    const passed = results.filter((r) => r.status === "PASS").length;
    const failed = results.filter((r) => r.status === "FAIL").length;
    console.log(`\nTOTAL: ${passed} PASSED, ${failed} FAILED (out of ${results.length} cases)`);
    if (failed > 0) exitCode = 1;
  } finally {
    try { ext.deactivate(); } catch {}
    await closeServer();
  }
  process.exit(exitCode);
}

main().catch(async (err) => {
  console.error("FATAL:", err);
  await closeServer();
  process.exit(2);
});
