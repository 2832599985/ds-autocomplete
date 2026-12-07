// V2 Architecture & Reliability Deterministic Verification Suite for ds-autocomplete
// Run: node test/v2-architecture-test.js
//
// Suites (81 deterministic cases):
//   1. Modular Architecture & Engineering Gates (10 cases)
//   2. Dual-Channel Request Isolation (12 cases)
//   3. HTTP Keep-Alive Socket Pooling & TTFT Telemetry (9 cases)
//   4. Prefix-Sliding LRU Cache & enabled Toggle (12 cases)
//   5. Syntax-Aware Adaptive Debounce (9 cases)
//   6. KV-Cache Prompt Ordering, Multi-Language Intelligence & Cross-Tab Context (13 cases)
//   7. SecretStorage API Key & /v1/models Remote Discovery (10 cases)
//   8. Wave 2 Live Bug Fix Regression Suite (6 cases)

"use strict";

const assert = require("assert");
const http = require("http");
const https = require("https");
const Module = require("module");
const path = require("path");
const fs = require("fs");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const PKG_PATH = path.join(ROOT, "package.json");
const UI_EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

// ── Default settings ────────────────────────────────────────────────────────
const defaultSettings = {
  enabled: true,
  apiKey: "test-v2-key",
  model: "deepseek-v4-flash",
  apiBase: "http://127.0.0.1:0/beta/completions",
  maxTokens: 200,
  temperature: 0,
  debounceMs: 15,
  requestTimeoutMs: 5000,
  multiLine: true,
  commentToCode: false,
  multiLineMode: "always",
  replacePartialWord: false,
  triggerOnExplicit: true,
  skipInString: false,
  disabledLanguages: [],
  debug: false,
  maxPrefixChars: 8000,
  maxSuffixChars: 4000,
  stopTokens: [],
  enabledLanguages: ["*"],
  chatThinking: "fast",
  chatMaxTokens: 0,
  chainedTab: false,
  wholeFileMaxChars: 24000,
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

// ── VS Code API Primitives & LF/CRLF-accurate FakeDocument / FakeEditor ─────
function cmpPos(a, b) {
  if (a.line !== b.line) return a.line - b.line;
  return a.character - b.character;
}

class Position {
  constructor(line, character) {
    this.line = line;
    this.character = character;
  }
}

class Range {
  constructor(start, end) {
    if (cmpPos(start, end) <= 0) {
      this.start = start;
      this.end = end;
    } else {
      this.start = end;
      this.end = start;
    }
    this.isEmpty =
      this.start.line === this.end.line && this.start.character === this.end.character;
  }
}

class Selection extends Range {
  constructor(anchor, active) {
    super(anchor, active);
    this.anchor = anchor;
    this.active = active;
  }
}

class ThemeColor {
  constructor(id) {
    this.id = id;
  }
}

class MarkdownString {
  constructor(value = "") {
    this.value = value;
    this.isTrusted = false;
  }
}

class Hover {
  constructor(contents, range) {
    this.contents = Array.isArray(contents) ? contents : [contents];
    this.range = range;
  }
}

class CodeAction {
  constructor(title, kind) {
    this.title = title;
    this.kind = kind;
  }
}

const CodeActionKind = {
  QuickFix: { value: "quickfix" },
  Refactor: { value: "refactor" },
  RefactorRewrite: { value: "refactor.rewrite" },
};

const EXT_MAP = {
  java: "java",
  python: "py",
  typescript: "ts",
  typescriptreact: "tsx",
  javascript: "js",
  javascriptreact: "jsx",
  go: "go",
  rust: "rs",
  cpp: "cpp",
  c: "c",
  csharp: "cs",
};

let _docSeq = 0;
class FakeDocument {
  constructor(text, lang = "typescript", opts = {}) {
    this.languageId = lang;
    this.eol = opts.crlf || text.includes("\r\n") ? "\r\n" : "\n";
    const id = ++_docSeq;
    const ext = EXT_MAP[lang] || "txt";
    const base = opts.name || `Doc${id}.${ext}`;
    const scheme = opts.scheme || "file";
    const fsPath = opts.fsPath !== undefined
      ? opts.fsPath
      : (scheme === "file" ? `/workspace/v2c${id}/${base}` : `/${base}`);
    const uriStr = opts.uriStr || `${scheme}://${fsPath || base}`;
    this.uri = { scheme, fsPath, toString: () => uriStr };
    this.version = opts.version || 0;
    this.isReadonly = !!opts.isReadonly;
    this._setText(text);
  }
  _setText(text) {
    this.text = text;
    this._lines = [];
    this._lineStarts = [];
    let pos = 0;
    while (pos <= text.length) {
      const nl = text.indexOf("\n", pos);
      if (nl === -1) {
        const raw = text.slice(pos);
        this._lines.push(raw.endsWith("\r") ? raw.slice(0, -1) : raw);
        this._lineStarts.push(pos);
        break;
      }
      const hasCr = nl > pos && text[nl - 1] === "\r";
      this._lines.push(text.slice(pos, hasCr ? nl - 1 : nl));
      this._lineStarts.push(pos);
      pos = nl + 1;
    }
  }
  getText(range) {
    if (!range) return this.text;
    const s = this.offsetAt(range.start);
    const e = this.offsetAt(range.end);
    return this.text.slice(Math.min(s, e), Math.max(s, e));
  }
  offsetAt(pos) {
    const line = Math.max(0, Math.min(pos.line, this._lines.length - 1));
    const ch = Math.max(0, Math.min(pos.character, this._lines[line].length));
    return this._lineStarts[line] + ch;
  }
  positionAt(offset) {
    const off = Math.max(0, Math.min(offset, this.text.length));
    let lo = 0;
    let hi = this._lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this._lineStarts[mid] <= off) lo = mid;
      else hi = mid - 1;
    }
    return new Position(lo, Math.min(off - this._lineStarts[lo], this._lines[lo].length));
  }
  lineAt(line) {
    return { text: this._lines[line] !== undefined ? this._lines[line] : "" };
  }
  getWordRangeAtPosition(pos) {
    const line = this.lineAt(pos.line).text;
    let s = pos.character;
    let e = pos.character;
    while (s > 0 && /\w/.test(line[s - 1])) s--;
    while (e < line.length && /\w/.test(line[e])) e++;
    if (s === e) return undefined;
    return new Range(new Position(pos.line, s), new Position(pos.line, e));
  }
}

class FakeEditor {
  constructor(document, selection = null, opts = {}) {
    this.document = document;
    this.selection = selection || new Selection(new Position(0, 0), new Position(0, 0));
    this.visibleRanges = opts.visibleRanges;
    this.readOnly = !!opts.readOnly;
    this._decorations = new Map();
    this.editCalls = 0;
  }
  setDecorations(decoType, items) {
    this._decorations.set(decoType, items);
  }
  revealRange() {}
  async edit(callback) {
    this.editCalls++;
    const ops = [];
    const eb = {
      replace: (range, text) => ops.push({ type: "replace", range, text }),
      insert: (pos, text) => ops.push({ type: "insert", pos, text }),
      delete: (range) => ops.push({ type: "delete", range }),
    };
    callback(eb);
    let text = this.document.text;
    const mapped = ops
      .map((op) => {
        if (op.type === "replace") {
          const s = this.document.offsetAt(op.range.start);
          const e = this.document.offsetAt(op.range.end);
          return { s: Math.min(s, e), e: Math.max(s, e), t: op.text };
        }
        if (op.type === "insert") {
          const s = this.document.offsetAt(op.pos);
          return { s, e: s, t: op.text };
        }
        const s = this.document.offsetAt(op.range.start);
        const e = this.document.offsetAt(op.range.end);
        return { s: Math.min(s, e), e: Math.max(s, e), t: "" };
      })
      .sort((a, b) => b.s - a.s);
    for (const m of mapped) {
      text = text.slice(0, m.s) + m.t + text.slice(m.e);
    }
    this.document.version++;
    this.document._setText(text);
    return true;
  }
}

function mkDoc(src, lang = "typescript", opts = {}) {
  const normalized = opts.crlf ? src.replace(/\r?\n/g, "\r\n") : src;
  const idx = normalized.indexOf("§");
  if (idx < 0) throw new Error("mkDoc missing § marker");
  const clean = normalized.slice(0, idx) + normalized.slice(idx + 1);
  const doc = new FakeDocument(clean, lang, opts);
  return { doc, pos: doc.positionAt(idx) };
}

// ── Extension-host & UI mock state ──────────────────────────────────────────
let capturedInlineProvider = null;
const commandHandlers = {};
let configListeners = [];
let docChangeListeners = [];
let statusBarText = "";
let statusBarTooltip = "";
let infoMessages = [];
let warningMessages = [];
let showQuickPickHandler = null;
let showQuickPickCalls = [];
let inputBoxHandler = null;
let inputBoxCalls = [];
let progressTokens = [];
let nextProgressHook = null;
let openDocsList = [];

function makeCancelToken() {
  return {
    isCancellationRequested: false,
    _listeners: [],
    onCancellationRequested(fn) {
      this._listeners.push(fn);
      return { dispose() {} };
    },
    cancel() {
      if (this.isCancellationRequested) return;
      this.isCancellationRequested = true;
      for (const fn of this._listeners) fn();
    },
  };
}

const mockVscode = {
  Position,
  Range,
  Selection,
  ThemeColor,
  MarkdownString,
  Hover,
  CodeAction,
  CodeActionKind,
  QuickPickItemKind: { Separator: -1, Default: 0 },
  EndOfLine: { LF: 1, CRLF: 2 },
  ProgressLocation: { Notification: 15, Window: 10, SourceControl: 1 },
  InlineCompletionTriggerKind: { Automatic: 0, Explicit: 1 },
  InlineCompletionItem: class {
    constructor(text, range, command) {
      this.insertText = text;
      this.range = range;
      this.command = command;
    }
  },
  StatusBarAlignment: { Right: 2 },
  WorkspaceEdit: class {
    constructor() { this.deleted = null; }
    delete(uri, range) { this.deleted = [uri, range]; }
  },
  workspace: {
    applyEdit: async () => true,
    getConfiguration: () => ({
      get: (k) => settings[k],
      update: async (k, v) => { settings[k] = v; },
    }),
    onDidChangeTextDocument: (fn) => { docChangeListeners.push(fn); return { dispose() {} }; },
    onDidChangeConfiguration: (fn) => { configListeners.push(fn); return { dispose() {} }; },
    get textDocuments() { return openDocsList; },
    fs: { isWritableFileSystem: () => true },
  },
  languages: {
    registerInlineCompletionItemProvider: (_sel, provider) => {
      capturedInlineProvider = provider;
      return { dispose() {} };
    },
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
    createTextEditorDecorationType: (options) => ({ options, dispose() {} }),
    showInputBox: async (opts) => {
      inputBoxCalls.push(opts);
      return inputBoxHandler ? inputBoxHandler(opts) : undefined;
    },
    withProgress: async (_opts, task) => {
      const token = makeCancelToken();
      progressTokens.push(token);
      if (nextProgressHook) {
        const hook = nextProgressHook;
        nextProgressHook = null;
        hook(token);
      }
      return task({ report() {} }, token);
    },
    showQuickPick: async (items, opts) => {
      showQuickPickCalls.push({ items, opts });
      return showQuickPickHandler ? showQuickPickHandler(items, opts) : null;
    },
    showInformationMessage: async (msg, ...items) => {
      infoMessages.push({ msg, items });
      return undefined;
    },
    showWarningMessage: async (msg, ...items) => {
      warningMessages.push({ msg, items });
      return undefined;
    },
    activeTextEditor: null,
    visibleTextEditors: [],
    onDidChangeTextEditorSelection: () => ({ dispose() {} }),
    onDidChangeActiveTextEditor: () => ({ dispose() {} }),
    onDidChangeTextEditorVisibleRanges: () => ({ dispose() {} }),
    createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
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

// Load extension and modular internals after hooking vscode
const ext = origRequire.call(module, path.join(ROOT, "extension.js"));
const constantsMod = origRequire.call(module, path.join(ROOT, "src", "constants.js"));
const stateMod = origRequire.call(module, path.join(ROOT, "src", "state.js"));
const configMod = origRequire.call(module, path.join(ROOT, "src", "config.js"));
const statsMod = origRequire.call(module, path.join(ROOT, "src", "stats.js"));
const cacheMod = origRequire.call(module, path.join(ROOT, "src", "cache.js"));
const transportMod = origRequire.call(module, path.join(ROOT, "src", "transport.js"));
const contextMod = origRequire.call(module, path.join(ROOT, "src", "contextEngine.js"));
const postProcessMod = origRequire.call(module, path.join(ROOT, "src", "postProcess.js"));
const providerMod = origRequire.call(module, path.join(ROOT, "src", "completionProvider.js"));
const uiMod = origRequire.call(module, path.join(ROOT, "src", "ui.js"));
const { state } = stateMod;

// ── Real HTTP Server (127.0.0.1:0) with route/queue + connection tracking ───
let server = null;
let serverRequests = [];
let serverConnections = 0;
let routeHandler = null;
let handlerQueue = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function resetServer() {
  serverRequests = [];
  handlerQueue = [];
  routeHandler = null;
}

function enqueueHandlers(...fns) {
  handlerQueue.push(...fns);
}

function makeFimSSE(chunks, opts = {}) {
  return async (_req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
    });
    if (res.socket) res.socket.setNoDelay(true);
    let closed = false;
    res.on("close", () => { closed = true; });
    res.on("error", () => { closed = true; });
    if (opts.initialDelayMs) await sleep(opts.initialDelayMs);
    for (const c of chunks) {
      if (closed || res.destroyed || res.writableEnded) return;
      res.write(`data: ${JSON.stringify({ choices: [{ text: c }] })}\n\n`);
      if (opts.chunkDelayMs) await sleep(opts.chunkDelayMs);
    }
    if (!closed && !res.writableEnded && !res.destroyed) {
      res.write("data: [DONE]\n\n");
      res.end();
    }
  };
}

function makeChatSSE(chunks, opts = {}) {
  return async (_req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
    });
    if (res.socket) res.socket.setNoDelay(true);
    let closed = false;
    res.on("close", () => { closed = true; });
    res.on("error", () => { closed = true; });
    if (opts.initialDelayMs) await sleep(opts.initialDelayMs);
    for (const c of chunks) {
      if (closed || res.destroyed || res.writableEnded) return;
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`);
      if (opts.chunkDelayMs) await sleep(opts.chunkDelayMs);
    }
    if (!closed && !res.writableEnded && !res.destroyed) {
      res.write("data: [DONE]\n\n");
      res.end();
    }
  };
}

function startServer() {
  return new Promise((resolve, reject) => {
    server = http.createServer((req, res) => {
      const bodyChunks = [];
      req.on("data", (c) => bodyChunks.push(c));
      req.on("end", async () => {
        const rawBody = Buffer.concat(bodyChunks).toString("utf8");
        let jsonBody = null;
        try { jsonBody = JSON.parse(rawBody); } catch {}
        const rec = {
          method: req.method,
          url: req.url,
          headers: req.headers,
          rawBody,
          jsonBody,
        };
        serverRequests.push(rec);
        const fn = routeHandler ? null : handlerQueue.shift();
        try {
          if (routeHandler) {
            await routeHandler(req, res, rec);
          } else if (fn) {
            await fn(req, res, rec);
          } else {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { message: "No mock handler configured" } }));
          }
        } catch (err) {
          if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
          if (!res.writableEnded) res.end(String(err.message));
        }
      });
    });
    server.keepAliveTimeout = 10000;
    server.on("connection", () => { serverConnections++; });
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

function makeFakeSecrets(initial = "") {
  const storeMap = new Map();
  if (initial) storeMap.set(configMod.SECRET_API_KEY_NAME, initial);
  const changeListeners = [];
  return {
    _store: storeMap,
    async get(k) { return storeMap.get(k); },
    async store(k, v) {
      storeMap.set(k, v);
      for (const fn of changeListeners) fn({ key: k });
    },
    async delete(k) {
      storeMap.delete(k);
      for (const fn of changeListeners) fn({ key: k });
    },
    onDidChange(fn) {
      changeListeners.push(fn);
      return { dispose() {} };
    },
    _emitChange(key) {
      for (const fn of changeListeners) fn({ key });
    },
  };
}

function createMockContext(opts = {}) {
  const globalStore = new Map();
  return {
    subscriptions: [],
    globalState: {
      get: (k) => globalStore.get(k),
      update: async (k, v) => { globalStore.set(k, v); },
    },
    ...(opts.secrets ? { secrets: opts.secrets } : {}),
  };
}

function resetHarness(overrides = {}, ctxOpts = {}) {
  try { ext.deactivate(); } catch {}
  state.stats = stateMod.createDefaultStats();
  resetSettings(overrides);
  resetServer();
  configListeners = [];
  docChangeListeners = [];
  capturedInlineProvider = null;
  infoMessages = [];
  warningMessages = [];
  showQuickPickHandler = null;
  showQuickPickCalls = [];
  inputBoxHandler = null;
  inputBoxCalls = [];
  progressTokens = [];
  nextProgressHook = null;
  openDocsList = [];
  mockVscode.window.activeTextEditor = null;
  mockVscode.window.visibleTextEditors = [];
  const ctx = createMockContext(ctxOpts);
  ext.activate(ctx);
  return ctx;
}

function fireConfigChange(...keys) {
  const set = new Set(keys);
  const ev = { affectsConfiguration: (k) => set.has(k) };
  for (const fn of configListeners) fn(ev);
}

// ── Test Registry ───────────────────────────────────────────────────────────
const cases = [];
function test(suite, id, name, fn) {
  cases.push({ suite, id, name, fn });
}

// ============================================================================
// Suite 1: Modular Architecture & Engineering Gates (10 cases)
// ============================================================================
const S1 = "1. Modular Architecture & Engineering Gates";

test(S1, "S1-01", "package.json v1.12.0 matches EXTENSION_VERSION and main ./extension.js", () => {
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, "utf8"));
  assert.strictEqual(pkg.version, "1.12.0");
  assert.strictEqual(constantsMod.EXTENSION_VERSION, "1.12.0");
  assert.strictEqual(pkg.main, "./extension.js");
});

test(S1, "S1-02", "package.json contributes dsAutocomplete.enabled boolean default true, 5 thinking tiers, and v1.12.0 context defaults", () => {
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, "utf8"));
  const props = pkg.contributes.configuration.properties;
  assert(props["dsAutocomplete.enabled"], "missing dsAutocomplete.enabled");
  assert.strictEqual(props["dsAutocomplete.enabled"].type, "boolean");
  assert.strictEqual(props["dsAutocomplete.enabled"].default, true);
  assert.deepStrictEqual(props["dsAutocomplete.chatThinking"].enum, ["fast", "low", "medium", "high", "max"]);
  assert.strictEqual(props["dsAutocomplete.multiLineMode"].default, "auto");
  assert.strictEqual(props["dsAutocomplete.maxPrefixChars"].default, 8000);
  assert.strictEqual(props["dsAutocomplete.maxSuffixChars"].default, 2500);
  assert.strictEqual(props["dsAutocomplete.wholeFileMaxChars"].default, 12000);
});

test(S1, "S1-03", "package.json defines toggleEnabled, fetchModels, and setApiKey plain-text commands", () => {
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, "utf8"));
  const cmds = pkg.contributes.commands;
  const byId = new Map(cmds.map((c) => [c.command, c]));
  for (const id of ["dsAutocomplete.toggleEnabled", "dsAutocomplete.fetchModels", "dsAutocomplete.setApiKey"]) {
    assert(byId.has(id), `missing command ${id}`);
    assert(!UI_EMOJI_RE.test(byId.get(id).title), `emoji in command title ${id}`);
  }
});

test(S1, "S1-04", "package.json defines check, test, test:live, and package npm scripts", () => {
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, "utf8"));
  assert.strictEqual(pkg.scripts.check, "node scripts/check-project.js");
  assert.strictEqual(pkg.scripts.test, "node scripts/run-all-tests.js");
  assert.strictEqual(pkg.scripts["test:live"], "node test/brace-live-benchmark.js");
  assert(pkg.scripts.package && pkg.scripts.package.includes("vsce package"));
});

test(S1, "S1-05", ".vscodeignore excludes scripts/ & test/ while keeping src/ and extension.js", () => {
  const lines = fs.readFileSync(path.join(ROOT, ".vscodeignore"), "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  assert(lines.includes("scripts/") || lines.includes("scripts"), ".vscodeignore must exclude scripts/");
  assert(lines.includes("test/") || lines.includes("test"), ".vscodeignore must exclude test/");
  assert(!lines.some((l) => /^src(?:\/|\*\*?)?$/.test(l) || l === "extension.js"), ".vscodeignore must include src/ & extension.js");
});

test(S1, "S1-06", "15 src/*.js modules + compact extension.js preserving __internal probe bindings", () => {
  const srcFiles = fs.readdirSync(path.join(ROOT, "src")).filter((f) => f.endsWith(".js")).sort();
  assert.strictEqual(srcFiles.length, 15, `expected 15 src modules, got ${srcFiles.length}`);
  const extRaw = fs.readFileSync(path.join(ROOT, "extension.js"), "utf8");
  const extLines = extRaw.split(/\r?\n/).length;
  assert(extLines <= 100, `extension.js too large: ${extLines} lines`);
  assert.strictEqual(typeof ext.activate, "function");
  assert.strictEqual(typeof ext.deactivate, "function");
  for (const ident of ["stripDocCommentTags", "cleanDocCommentBlock", "verifyCodePreserved", "pickVisibleHintLine", "scanCodeLexemes"]) {
    assert(extRaw.includes(ident), `extension.js missing top-level binding ${ident}`);
  }
});

test(S1, "S1-07", "zero circular dependencies across extension.js + all 15 src/*.js modules", () => {
  const srcFiles = fs.readdirSync(path.join(ROOT, "src")).filter((f) => f.endsWith(".js")).sort();
  const moduleFiles = ["extension.js", ...srcFiles.map((f) => `src/${f}`)];
  const graph = new Map();
  for (const rel of moduleFiles) {
    const raw = fs.readFileSync(path.join(ROOT, rel), "utf8");
    const deps = [];
    const re = /\brequire\s*\(\s*["'](\.[^"']+)["']\s*\)/g;
    let m;
    while ((m = re.exec(raw)) !== null) {
      let resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]));
      if (!resolved.endsWith(".js")) resolved += ".js";
      assert(moduleFiles.includes(resolved), `${rel} requires unknown local module ${resolved}`);
      deps.push(resolved);
    }
    graph.set(rel, [...new Set(deps)]);
  }
  const color = new Map();
  const stack = [];
  const dfs = (u) => {
    color.set(u, 1);
    stack.push(u);
    for (const v of graph.get(u) || []) {
      if (color.get(v) === 1) {
        assert.fail(`Circular dependency: ${stack.slice(stack.indexOf(v)).concat(v).join(" -> ")}`);
      }
      if (!color.get(v)) dfs(v);
    }
    stack.pop();
    color.set(u, 2);
  };
  for (const f of moduleFiles) if (!color.get(f)) dfs(f);
});

test(S1, "S1-08", "all 16 runtime files enforce strict CRLF (bareLF === 0) and pass node --check", () => {
  const srcFiles = fs.readdirSync(path.join(ROOT, "src")).filter((f) => f.endsWith(".js")).sort();
  const moduleFiles = ["extension.js", ...srcFiles.map((f) => `src/${f}`)];
  for (const rel of moduleFiles) {
    const abs = path.join(ROOT, rel);
    const raw = fs.readFileSync(abs, "utf8");
    const bareLf = (raw.replace(/\r\n/g, "").match(/\n/g) || []).length;
    assert.strictEqual(bareLf, 0, `${rel} has bareLF=${bareLf}`);
    const syn = spawnSync(process.execPath, ["--check", abs], { encoding: "utf8" });
    assert.strictEqual(syn.status, 0, `node --check failed on ${rel}: ${syn.stderr}`);
  }
});

test(S1, "S1-09", "package.json and runtime files contain zero UI emoji characters", () => {
  const pkgRaw = fs.readFileSync(PKG_PATH, "utf8");
  assert(!UI_EMOJI_RE.test(pkgRaw), "package.json contains emoji");
  const srcFiles = fs.readdirSync(path.join(ROOT, "src")).filter((f) => f.endsWith(".js")).sort();
  for (const rel of ["extension.js", ...srcFiles.map((f) => `src/${f}`)]) {
    const raw = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert(!UI_EMOJI_RE.test(raw), `${rel} contains emoji`);
  }
});

test(S1, "S1-10", "scripts/check-project.js runs cleanly and exits 0", () => {
  const res = spawnSync(process.execPath, [path.join(ROOT, "scripts", "check-project.js")], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.strictEqual(res.status, 0, `check-project.js failed:\n${res.stdout}\n${res.stderr}`);
  assert(res.stdout.includes("CHECK RESULT: PASS"));
});

// ============================================================================
// Suite 2: Dual-Channel Request Isolation (12 cases)
// ============================================================================
const S2 = "2. Dual-Channel Request Isolation";

test(S2, "S2-01", "active inlineEdit locks Doc A in activeTransformEditors and blocks FIM on same doc", async () => {
  resetHarness();
  const docA = new FakeDocument("function add(a, b) {\n  return a - b;\n}\n", "javascript");
  const edA = new FakeEditor(docA, new Selection(new Position(1, 2), new Position(1, 15)));
  mockVscode.window.activeTextEditor = edA;

  let gateResolve;
  const gate = new Promise((r) => { gateResolve = r; });
  let cmdStartedResolve;
  const cmdStarted = new Promise((r) => { cmdStartedResolve = r; });

  routeHandler = async (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "return a + " } }] })}\n\n`);
    cmdStartedResolve();
    await gate;
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "b;" } }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  };

  const cmdPromise = commandHandlers["dsAutocomplete.inlineEdit"]("fix operator");
  await cmdStarted;

  assert(state.activeTransformEditors.has(docA.uri.toString()), "Doc A must be locked during inlineEdit");
  const reqCountBefore = serverRequests.length;
  const items = await capturedInlineProvider.provideInlineCompletionItems(
    docA,
    new Position(1, 15),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.deepStrictEqual(items, []);
  assert.strictEqual(serverRequests.length, reqCountBefore, "same-doc FIM must issue 0 HTTP requests while locked");

  gateResolve();
  await cmdPromise;
  assert(!state.activeTransformEditors.has(docA.uri.toString()), "Doc A must unlock after inlineEdit finishes");
  assert(docA.text.includes("return a + b;"));
});

test(S2, "S2-02", "slow inlineEdit (command) survives concurrent FIM (autocomplete) on Doc B and applies full result", async () => {
  resetHarness();
  const docA = new FakeDocument("function mul(a, b) {\n  return a + b;\n}\n", "javascript");
  const docB = new FakeDocument("function greet(name) {\n  return ", "javascript");
  const edA = new FakeEditor(docA, new Selection(new Position(1, 2), new Position(1, 15)));
  mockVscode.window.activeTextEditor = edA;

  let gateResolve;
  const gate = new Promise((r) => { gateResolve = r; });
  let cmdStartedResolve;
  const cmdStarted = new Promise((r) => { cmdStartedResolve = r; });
  let cmdDestroyedEarly = false;

  routeHandler = async (_req, res, rec) => {
    if (rec.url === "/v1/chat/completions") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.on("close", () => { if (!res.writableEnded) cmdDestroyedEarly = true; });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "return a * " } }] })}\n\n`);
      cmdStartedResolve();
      await gate;
      if (!res.destroyed && !res.writableEnded) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "b;" } }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      }
      return;
    }
    if (rec.url === "/beta/completions") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ text: '"Hi " + name;' }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    }
  };

  const cmdPromise = commandHandlers["dsAutocomplete.inlineEdit"]("multiply instead of add");
  await cmdStarted;

  const cmdReqRef = state.activeRequests.command;
  assert(cmdReqRef && !cmdReqRef._superseded);

  const fimItems = await capturedInlineProvider.provideInlineCompletionItems(
    docB,
    new Position(1, 9),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(fimItems.length, 1);
  assert(fimItems[0].insertText.includes('"Hi " + name;'));
  assert.strictEqual(cmdDestroyedEarly, false, "command socket must NOT be aborted by autocomplete FIM");
  assert.strictEqual(state.activeRequests.command, cmdReqRef);
  assert(!cmdReqRef._superseded);

  gateResolve();
  await cmdPromise;
  assert(docA.text.includes("return a * b;"), `expected full inlineEdit result, got:\n${docA.text}`);
});

test(S2, "S2-03", "slow generateFileComments (command) locks Doc A, survives concurrent Doc B FIM, applies full comments", async () => {
  resetHarness();
  const docA = new FakeDocument("function sq(n) {\n  return n * n;\n}\n", "javascript");
  const docB = new FakeDocument("const pi = ", "javascript");
  const edA = new FakeEditor(docA, new Selection(new Position(0, 0), new Position(0, 0)));
  mockVscode.window.activeTextEditor = edA;

  let gateResolve;
  const gate = new Promise((r) => { gateResolve = r; });
  let cmdStartedResolve;
  const cmdStarted = new Promise((r) => { cmdStartedResolve = r; });

  routeHandler = async (_req, res, rec) => {
    if (rec.url === "/v1/chat/completions") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "/** 计算平方 */\n" } }] })}\n\n`);
      cmdStartedResolve();
      await gate;
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "function sq(n) {\n  return n * n;\n}" } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ text: "3.14;" }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  };

  const cmdPromise = commandHandlers["dsAutocomplete.generateFileComments"]();
  await cmdStarted;

  assert(state.activeTransformEditors.has(docA.uri.toString()));
  const blockedSame = await capturedInlineProvider.provideInlineCompletionItems(
    docA,
    new Position(1, 2),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.deepStrictEqual(blockedSame, []);

  const itemsB = await capturedInlineProvider.provideInlineCompletionItems(
    docB,
    new Position(0, 11),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(itemsB.length, 1);
  assert.strictEqual(itemsB[0].insertText, "3.14;");

  gateResolve();
  await cmdPromise;
  assert(!state.activeTransformEditors.has(docA.uri.toString()));
  assert(docA.text.includes("计算平方") && docA.text.includes("return n * n;"));
});

test(S2, "S2-04", "generateComments cleans activeTransformEditors in finally even on HTTP 500 error", async () => {
  resetHarness();
  const docA = new FakeDocument("int add(int x, int y) {\n  return x + y;\n}\n", "java");
  const edA = new FakeEditor(docA, new Selection(new Position(0, 0), new Position(2, 1)));
  mockVscode.window.activeTextEditor = edA;

  enqueueHandlers(async (_req, res) => {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "upstream boom" } }));
  });

  await commandHandlers["dsAutocomplete.generateComments"]();
  assert.strictEqual(state.activeTransformEditors.size, 0);
  assert.strictEqual(state.activeRequests.command, null);
});

test(S2, "S2-05", "nextEditCommand (command channel) survives concurrent background FIM on another document", async () => {
  resetHarness();
  const docA = new FakeDocument("const count = 1;\nconsole.log(cnt);\n", "javascript");
  const docB = new FakeDocument("const flag = ", "javascript");
  const edA = new FakeEditor(docA, new Selection(new Position(0, 15), new Position(0, 15)));
  mockVscode.window.activeTextEditor = edA;

  let gateResolve;
  const gate = new Promise((r) => { gateResolve = r; });
  let neStartedResolve;
  const neStarted = new Promise((r) => { neStartedResolve = r; });

  routeHandler = async (_req, res, rec) => {
    if (rec.url === "/v1/chat/completions") {
      assert.deepStrictEqual(rec.jsonBody.response_format, { type: "json_object" });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const payload = JSON.stringify({ old: "console.log(cnt);", new: "console.log(count);", reason: "fix typo" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: payload.slice(0, 20) } }] })}\n\n`);
      neStartedResolve();
      await gate;
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: payload.slice(20) } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ text: "true;" }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  };

  const nePromise = commandHandlers["dsAutocomplete.nextEdit"]();
  await neStarted;
  const cmdReq = state.activeRequests.command;
  assert(cmdReq && !cmdReq._superseded);

  const fimItems = await capturedInlineProvider.provideInlineCompletionItems(
    docB,
    new Position(0, 13),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(fimItems.length, 1);
  assert.strictEqual(fimItems[0].insertText, "true;");
  assert.strictEqual(state.activeRequests.command, cmdReq);
  assert(!cmdReq._superseded);

  gateResolve();
  await nePromise;
  assert(state.pendingNextEdit && state.pendingNextEdit.insertText === "console.log(count);");
});

test(S2, "S2-06", "rapid inlineEdit supersedes previous inlineEdit (command supersedes command) and releases lock cleanly", async () => {
  resetHarness();
  const docA = new FakeDocument("const x = 1;\n", "javascript");
  const edA = new FakeEditor(docA, new Selection(new Position(0, 0), new Position(0, 12)));
  mockVscode.window.activeTextEditor = edA;

  let gate1Resolve;
  const gate1 = new Promise((r) => { gate1Resolve = r; });
  let req1StartedResolve;
  const req1Started = new Promise((r) => { req1StartedResolve = r; });
  let callIdx = 0;

  routeHandler = async (_req, res) => {
    const idx = ++callIdx;
    if (idx === 1) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "const old = 0;" } }] })}\n\n`);
      req1StartedResolve();
      await gate1;
      if (!res.destroyed && !res.writableEnded) res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "const x = 42;" } }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  };

  const p1 = commandHandlers["dsAutocomplete.inlineEdit"]("first");
  await req1Started;
  const firstReq = state.activeRequests.command;
  assert(firstReq);

  const p2 = commandHandlers["dsAutocomplete.inlineEdit"]("second");
  await p2;
  gate1Resolve();
  await p1;

  assert.strictEqual(firstReq._superseded, true, "first command request must be superseded");
  assert.strictEqual(docA.text, "const x = 42;\n");
  assert.strictEqual(state.activeTransformEditors.size, 0, "reentrant transform lock must release completely");
});

test(S2, "S2-07", "rapid FIM supersedes previous FIM (autocomplete supersedes autocomplete) without touching command", async () => {
  resetHarness();
  const cmdSentinel = { _superseded: false, destroy() { throw new Error("command must not be touched"); } };
  state.activeRequests.command = cmdSentinel;

  let req1StartedResolve;
  const req1Started = new Promise((r) => { req1StartedResolve = r; });
  let gate1Resolve;
  const gate1 = new Promise((r) => { gate1Resolve = r; });
  let idx = 0;

  routeHandler = async (_req, res) => {
    const cur = ++idx;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (cur === 1) {
      res.write(`data: ${JSON.stringify({ choices: [{ text: "stale" }] })}\n\n`);
      req1StartedResolve();
      await gate1;
      if (!res.destroyed && !res.writableEnded) res.end();
      return;
    }
    res.write(`data: ${JSON.stringify({ choices: [{ text: "fresh;" }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  };

  const p1 = transportMod.requestFIM("const a = ", "", makeCancelToken(), "javascript");
  await req1Started;
  const firstAuto = state.activeRequests.autocomplete;
  assert(firstAuto);

  const p2 = transportMod.requestFIM("const b = ", "", makeCancelToken(), "javascript");
  const r2 = await p2;
  gate1Resolve();
  const r1 = await p1;

  assert.strictEqual(firstAuto._superseded, true);
  assert.strictEqual(r1, null);
  assert.strictEqual(r2, "fresh;");
  assert.strictEqual(state.activeRequests.command, cmdSentinel);
  state.activeRequests.command = null;
});

test(S2, "S2-08", "commentToCode routes through autocomplete channel and coexists with active command request", async () => {
  resetHarness({ commentToCode: true });
  const docA = new FakeDocument("let a = 1;\n", "javascript");
  const edA = new FakeEditor(docA, new Selection(new Position(0, 0), new Position(0, 10)));
  mockVscode.window.activeTextEditor = edA;

  let cmdGateResolve;
  const cmdGate = new Promise((r) => { cmdGateResolve = r; });
  let cmdStartedResolve;
  const cmdStarted = new Promise((r) => { cmdStartedResolve = r; });

  routeHandler = async (_req, res, rec) => {
    const userPrompt = rec.jsonBody.messages[1].content;
    if (userPrompt.includes("<SELECTED_CODE>")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "const a = 2;" } }] })}\n\n`);
      cmdStartedResolve();
      await cmdGate;
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "function double(n) { return n * 2; }" } }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  };

  const cmdP = commandHandlers["dsAutocomplete.inlineEdit"]("const");
  await cmdStarted;

  const { doc: docC, pos: posC } = mkDoc("// double n\n§", "javascript");
  const items = await capturedInlineProvider.provideInlineCompletionItems(
    docC,
    posC,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(items.length, 1);
  assert(items[0].insertText.includes("return n * 2;"));
  assert(state.activeRequests.command && !state.activeRequests.command._superseded);

  cmdGateResolve();
  await cmdP;
  assert.strictEqual(docA.text, "const a = 2;\n");
});

test(S2, "S2-09", "commentToCode cancels cleanly when typing moves on (cancelToken or superseded)", async () => {
  resetHarness({ commentToCode: true });
  let gateResolve;
  const gate = new Promise((r) => { gateResolve = r; });
  let startedResolve;
  const started = new Promise((r) => { startedResolve = r; });

  routeHandler = async (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "function sum() {" } }] })}\n\n`);
    startedResolve();
    await gate;
    if (!res.destroyed && !res.writableEnded) res.end();
  };

  const { doc, pos } = mkDoc("// sum array\n§", "javascript");
  const tok = makeCancelToken();
  const p = capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    tok
  );
  await started;
  tok.cancel();
  const res = await p;
  gateResolve();
  assert.deepStrictEqual(res, []);
  assert(!statusBarText.includes("$(error)"), "cancelled commentToCode must not flash error");
});

test(S2, "S2-10", "cancelling withProgress token aborts command stream cleanly and releases activeTransformEditors", async () => {
  resetHarness();
  const doc = new FakeDocument("const val = 10;\n", "javascript");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 15)));
  mockVscode.window.activeTextEditor = ed;

  let gateResolve;
  const gate = new Promise((r) => { gateResolve = r; });
  let startedResolve;
  const started = new Promise((r) => { startedResolve = r; });

  routeHandler = async (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "const val = 20;" } }] })}\n\n`);
    startedResolve();
    await gate;
    if (!res.destroyed && !res.writableEnded) res.end();
  };

  const cmdP = commandHandlers["dsAutocomplete.inlineEdit"]("change to 20");
  await started;
  const token = progressTokens[progressTokens.length - 1];
  assert(token, "withProgress cancellation token must exist");
  token.cancel();
  await cmdP;
  gateResolve();

  assert.strictEqual(state.activeTransformEditors.size, 0);
  assert.strictEqual(doc.text, "const val = 10;\n");
});

test(S2, "S2-11", "supersedeChannel targets only the requested channel", () => {
  resetHarness();
  let autoDestroyed = false;
  let cmdDestroyed = false;
  const autoReq = { _superseded: false, destroy() { autoDestroyed = true; } };
  const cmdReq = { _superseded: false, destroy() { cmdDestroyed = true; } };
  state.activeRequests.autocomplete = autoReq;
  state.activeRequests.command = cmdReq;

  transportMod.supersedeChannel("autocomplete");
  assert.strictEqual(autoDestroyed, true);
  assert.strictEqual(autoReq._superseded, true);
  assert.strictEqual(state.activeRequests.autocomplete, null);
  assert.strictEqual(cmdDestroyed, false);
  assert.strictEqual(state.activeRequests.command, cmdReq);

  transportMod.supersedeChannel("command");
  assert.strictEqual(cmdDestroyed, true);
  assert.strictEqual(cmdReq._superseded, true);
  assert.strictEqual(state.activeRequests.command, null);
});

test(S2, "S2-12", "deactivate() aborts BOTH autocomplete and command channels, clears activeTransformEditors, and destroys agents", async () => {
  resetHarness();
  const docA = new FakeDocument("const a = 1;\n", "javascript");
  const edA = new FakeEditor(docA, new Selection(new Position(0, 0), new Position(0, 12)));
  mockVscode.window.activeTextEditor = edA;

  let gateResolve;
  const gate = new Promise((r) => { gateResolve = r; });
  let bothStartedResolve;
  let seen = 0;
  const bothStarted = new Promise((r) => { bothStartedResolve = r; });

  routeHandler = async (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ text: "x", delta: { content: "x" } }] })}\n\n`);
    seen++;
    if (seen >= 2) bothStartedResolve();
    await gate;
    if (!res.destroyed && !res.writableEnded) res.end();
  };

  const cmdP = commandHandlers["dsAutocomplete.inlineEdit"]("update");
  const autoP = transportMod.requestFIM("const b = ", "", makeCancelToken(), "javascript");
  await bothStarted;

  assert(state.activeRequests.command && state.activeRequests.autocomplete);
  assert(state.activeTransformEditors.has(docA.uri.toString()));
  assert(state.agents.http, "HTTP keep-alive agent should be initialized");

  ext.deactivate();
  gateResolve();
  const [, autoRes] = await Promise.all([cmdP, autoP]);

  assert.strictEqual(autoRes, null);
  assert.strictEqual(state.activeRequests.autocomplete, null);
  assert.strictEqual(state.activeRequests.command, null);
  assert.strictEqual(state.activeTransformEditors.size, 0);
  assert.strictEqual(state.agents.http, null);
  assert.strictEqual(state.agents.https, null);
});

// ============================================================================
// Suite 3: HTTP Keep-Alive Socket Pooling & TTFT Telemetry (9 cases)
// ============================================================================
const S3 = "3. HTTP Keep-Alive Socket Pooling & TTFT Telemetry";

test(S3, "S3-01", "sequential requests reuse the SAME Keep-Alive TCP connection (connections === 1 across 4 requests)", async () => {
  resetHarness();
  await sleep(25); // allow prior destroyed sockets from deactivate to finish closing
  const connBefore = serverConnections;

  routeHandler = async (req, res) => {
    assert(
      String(req.headers.connection || "").toLowerCase().includes("keep-alive"),
      `expected keep-alive Connection header, got ${req.headers.connection}`
    );
    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "deepseek-v4-flash" }] }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ text: "ok;", delta: { content: "ok;" } }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  };

  // Use Java for requestFIM so early-resolve (which intentionally calls req.destroy()) does not run
  const r1 = await transportMod.requestFIM("int x = ", "", makeCancelToken(), "java");
  const r2 = await transportMod.fetchRemoteModels(serverBaseUrl + "/beta/completions", "test-v2-key");
  const r3 = await transportMod.requestChat("sys", "user", makeCancelToken());
  const r4 = await transportMod.requestFIM("int y = ", "", makeCancelToken(), "java");

  assert.strictEqual(r1, "ok;");
  assert.strictEqual(r2.length, 1);
  assert.strictEqual(r3, "ok;");
  assert.strictEqual(r4, "ok;");
  assert.strictEqual(
    serverConnections - connBefore,
    1,
    `expected 1 shared TCP connection across 4 sequential requests, got ${serverConnections - connBefore}`
  );
});

test(S3, "S3-02", "getKeepAliveAgent lazily creates and caches HTTP Agent with keepAlive & maxSockets=8", () => {
  resetHarness();
  assert.strictEqual(state.agents.http, null);
  const a1 = transportMod.getKeepAliveAgent(http, true);
  const a2 = transportMod.getKeepAliveAgent(http, true);
  assert(a1 instanceof http.Agent);
  assert.strictEqual(a1, a2);
  assert.strictEqual(a1.keepAlive, true);
  assert.strictEqual(a1.maxSockets, 8);
});

test(S3, "S3-03", "getKeepAliveAgent lazily caches HTTPS Agent and returns undefined when Agent is missing", () => {
  resetHarness();
  const b1 = transportMod.getKeepAliveAgent(https, false);
  const b2 = transportMod.getKeepAliveAgent(https, false);
  assert(b1 instanceof https.Agent);
  assert.strictEqual(b1, b2);
  assert.strictEqual(b1.keepAlive, true);
  const mockNoAgent = { request: () => {} };
  assert.strictEqual(transportMod.getKeepAliveAgent(mockNoAgent, false), undefined);
});

test(S3, "S3-04", "deactivate() calls destroy() on both http and https keep-alive agents and resets to null", () => {
  resetHarness();
  let httpDestroyed = 0;
  let httpsDestroyed = 0;
  state.agents.http = { destroy() { httpDestroyed++; } };
  state.agents.https = { destroy() { httpsDestroyed++; } };

  ext.deactivate();
  assert.strictEqual(httpDestroyed, 1);
  assert.strictEqual(httpsDestroyed, 1);
  assert.strictEqual(state.agents.http, null);
  assert.strictEqual(state.agents.https, null);
});

test(S3, "S3-05", "requestFIM records lastTtftMs and initial avgTtftMs when SSE chunk arrives after 50ms delay", async () => {
  resetHarness();
  enqueueHandlers(makeFimSSE(["42;"], { initialDelayMs: 50 }));
  const res = await transportMod.requestFIM("const n = ", "", makeCancelToken(), "java");
  assert.strictEqual(res, "42;");
  assert(state.stats.lastTtftMs >= 30 && state.stats.lastTtftMs < 2000, `unexpected TTFT=${state.stats.lastTtftMs}`);
  assert.strictEqual(state.stats.avgTtftMs, state.stats.lastTtftMs);
});

test(S3, "S3-06", "subsequent request computes EMA avgTtftMs = round(prevAvg * 0.8 + last * 0.2)", async () => {
  resetHarness();
  statsMod.recordTtft(100);
  assert.strictEqual(state.stats.lastTtftMs, 100);
  assert.strictEqual(state.stats.avgTtftMs, 100);

  enqueueHandlers(makeChatSSE(["done"], { initialDelayMs: 50 }));
  await transportMod.requestChat("sys", "usr", makeCancelToken());
  const secondLast = state.stats.lastTtftMs;
  assert(secondLast >= 30);
  assert.strictEqual(state.stats.avgTtftMs, Math.round(100 * 0.8 + secondLast * 0.2));
});

test(S3, "S3-07", "recordTtft ignores negative, NaN, Infinity, and non-number inputs", () => {
  resetHarness();
  statsMod.recordTtft(60);
  for (const bad of [-1, -100, NaN, Infinity, -Infinity, "40", null, undefined]) {
    statsMod.recordTtft(bad);
  }
  assert.strictEqual(state.stats.lastTtftMs, 60);
  assert.strictEqual(state.stats.avgTtftMs, 60);
});

test(S3, "S3-08", "status bar tooltip shows TTFT telemetry after completion and omits it when avgTtftMs === 0", async () => {
  resetHarness();
  assert(!statusBarTooltip.includes("首字"), "tooltip must omit TTFT when avgTtftMs === 0");
  enqueueHandlers(makeFimSSE(["100;"], { initialDelayMs: 45 }));
  const { doc, pos } = mkDoc("int count = §", "java");
  await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  const expectedTip = `首字 ${state.stats.lastTtftMs}ms (均值 ${state.stats.avgTtftMs}ms)`;
  assert(statusBarTooltip.includes(expectedTip), `expected "${expectedTip}" in tooltip: ${statusBarTooltip}`);
});

test(S3, "S3-09", "showStats displays v1.12.0 and TTFT telemetry without emojis", async () => {
  resetHarness();
  statsMod.recordTtft(48);
  statsMod.recordTtft(58);
  await commandHandlers["dsAutocomplete.showStats"]();
  assert(infoMessages.length >= 1);
  const msg = infoMessages[infoMessages.length - 1].msg;
  assert(msg.includes("v1.12.0"), `expected v1.12.0 in showStats: ${msg}`);
  assert(msg.includes(`首字延迟 ${state.stats.lastTtftMs}ms (均值 ${state.stats.avgTtftMs}ms)`), `missing TTFT in showStats: ${msg}`);
  assert(!UI_EMOJI_RE.test(msg), `emoji in showStats: ${msg}`);
});

// ============================================================================
// Suite 4: Prefix-Sliding LRU Cache & enabled Toggle (12 cases)
// ============================================================================
const S4 = "4. Prefix-Sliding LRU Cache & enabled Toggle";

test(S4, "S4-01", "exact cache hit via provideInlineCompletionItems serves cached result with 0 extra HTTP requests", async () => {
  resetHarness();
  enqueueHandlers(makeFimSSE(["computeTotal(items);"]));
  const { doc, pos } = mkDoc("const total = §", "typescript");
  const items1 = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(items1[0].insertText, "computeTotal(items);");
  assert.strictEqual(serverRequests.length, 1);

  state.lastSuggestion = null;
  state.recentSuggestions = [];
  const hitsBefore = state.stats.cacheHits;
  const items2 = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(items2[0].insertText, "computeTotal(items);");
  assert.strictEqual(serverRequests.length, 1);
  assert.strictEqual(state.stats.cacheHits, hitsBefore + 1);
});

test(S4, "S4-02", "prefix-sliding cache hits when user types 1 matching char after clearing lastSuggestion/recentSuggestions", async () => {
  resetHarness();
  enqueueHandlers(makeFimSSE(["calculateDiscountRate(order, tier);"]));
  const doc1 = new FakeDocument("const rate = ", "typescript", { uriStr: "file:///workspace/slide1.ts" });
  const items1 = await capturedInlineProvider.provideInlineCompletionItems(
    doc1,
    new Position(0, 13),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(items1[0].insertText, "calculateDiscountRate(order, tier);");
  assert.strictEqual(serverRequests.length, 1);

  // Clear instant-remainder & history recovery so cacheGetSliding is actually exercised
  state.lastSuggestion = null;
  state.recentSuggestions = [];
  const hitsBefore = state.stats.cacheHits;

  const doc2 = new FakeDocument("const rate = c", "typescript", { uriStr: "file:///workspace/slide1.ts" });
  const items2 = await capturedInlineProvider.provideInlineCompletionItems(
    doc2,
    new Position(0, 14),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(items2.length, 1);
  assert.strictEqual(items2[0].insertText, "alculateDiscountRate(order, tier);");
  assert.strictEqual(serverRequests.length, 1, "sliding hit must perform 0 extra HTTP requests");
  assert.strictEqual(state.stats.cacheHits, hitsBefore + 1);
});

test(S4, "S4-03", "prefix-sliding cache hits for 15 chars and exact 40-char boundary via provideInlineCompletionItems", async () => {
  resetHarness();
  const fullCompletion = "abcdefghijklmnopqrstuvwxyz0123456789ABCD_tail();"; // 40-char prefix + "_tail();"
  enqueueHandlers(makeFimSSE([fullCompletion]));
  const doc0 = new FakeDocument("const fn = ", "typescript", { uriStr: "file:///workspace/slide40.ts" });
  await capturedInlineProvider.provideInlineCompletionItems(
    doc0,
    new Position(0, 11),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(serverRequests.length, 1);

  state.lastSuggestion = null;
  state.recentSuggestions = [];
  const typed15 = fullCompletion.slice(0, 15);
  const doc15 = new FakeDocument("const fn = " + typed15, "typescript", { uriStr: "file:///workspace/slide40.ts" });
  const items15 = await capturedInlineProvider.provideInlineCompletionItems(
    doc15,
    new Position(0, 11 + 15),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(items15[0].insertText, fullCompletion.slice(15));
  assert.strictEqual(serverRequests.length, 1);

  state.lastSuggestion = null;
  state.recentSuggestions = [];
  const typed40 = fullCompletion.slice(0, 40);
  const doc40 = new FakeDocument("const fn = " + typed40, "typescript", { uriStr: "file:///workspace/slide40.ts" });
  const items40 = await capturedInlineProvider.provideInlineCompletionItems(
    doc40,
    new Position(0, 11 + 40),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(items40[0].insertText, "_tail();");
  assert.strictEqual(serverRequests.length, 1);
});

test(S4, "S4-04", "prefix-sliding cache misses when >40 chars are typed (triggers fresh HTTP request)", async () => {
  resetHarness();
  const fullCompletion = "abcdefghijklmnopqrstuvwxyz0123456789ABCDE_rest();"; // 41 + rest
  enqueueHandlers(makeFimSSE([fullCompletion]), makeFimSSE(["_rest();"]));
  const doc0 = new FakeDocument("const fn = ", "typescript", { uriStr: "file:///workspace/slide41.ts" });
  await capturedInlineProvider.provideInlineCompletionItems(
    doc0,
    new Position(0, 11),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  state.lastSuggestion = null;
  state.recentSuggestions = [];

  const typed41 = fullCompletion.slice(0, 41);
  const doc41 = new FakeDocument("const fn = " + typed41, "typescript", { uriStr: "file:///workspace/slide41.ts" });
  const items41 = await capturedInlineProvider.provideInlineCompletionItems(
    doc41,
    new Position(0, 11 + 41),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(items41[0].insertText, "_rest();");
  assert.strictEqual(serverRequests.length, 2, ">40 typed chars must miss sliding cache");
});

test(S4, "S4-05", "cacheGetSliding misses when typed character does not match cached suggestion", () => {
  resetHarness();
  cacheMod.cacheSet("k1", "computeSum(a, b);", {
    uri: "file:///a.ts",
    line: 2,
    linePrefix: "const s = ",
    suffixHead: "\n}",
    model: "deepseek-v4-flash",
  });
  const hit = cacheMod.cacheGetSliding({
    uri: "file:///a.ts",
    line: 2,
    linePrefix: "const s = x",
    suffixHead: "\n}",
    model: "deepseek-v4-flash",
  });
  assert.strictEqual(hit, null);
});

test(S4, "S4-06", "cacheGetSliding misses when suffixHead changed", () => {
  resetHarness();
  cacheMod.cacheSet("k1", "computeSum(a, b);", {
    uri: "file:///a.ts",
    line: 2,
    linePrefix: "const s = ",
    suffixHead: "\nreturn s;\n}",
    model: "deepseek-v4-flash",
  });
  const hit = cacheMod.cacheGetSliding({
    uri: "file:///a.ts",
    line: 2,
    linePrefix: "const s = comp",
    suffixHead: "\nreturn 0;\n}",
    model: "deepseek-v4-flash",
  });
  assert.strictEqual(hit, null);
});

test(S4, "S4-07", "cacheGetSliding enforces exact line, uri, and model match", () => {
  resetHarness();
  cacheMod.cacheSet("k1", "computeSum(a, b);", {
    uri: "file:///a.ts",
    line: 2,
    linePrefix: "const s = ",
    suffixHead: "",
    model: "deepseek-v4-flash",
  });
  assert.strictEqual(cacheMod.cacheGetSliding({ uri: "file:///a.ts", line: 3, linePrefix: "const s = c", suffixHead: "", model: "deepseek-v4-flash" }), null);
  assert.strictEqual(cacheMod.cacheGetSliding({ uri: "file:///b.ts", line: 2, linePrefix: "const s = c", suffixHead: "", model: "deepseek-v4-flash" }), null);
  assert.strictEqual(cacheMod.cacheGetSliding({ uri: "file:///a.ts", line: 2, linePrefix: "const s = c", suffixHead: "", model: "deepseek-v4-pro" }), null);
});

test(S4, "S4-08", "cacheGetSliding never serves whitespace-only remainder", () => {
  resetHarness();
  cacheMod.cacheSet("k1", "done   ", {
    uri: "file:///a.ts",
    line: 0,
    linePrefix: "const x = ",
    suffixHead: "",
    model: "deepseek-v4-flash",
  });
  const hit = cacheMod.cacheGetSliding({
    uri: "file:///a.ts",
    line: 0,
    linePrefix: "const x = done",
    suffixHead: "",
    model: "deepseek-v4-flash",
  });
  assert.strictEqual(hit, null);
});

test(S4, "S4-09", "cacheGetSliding deletes expired TTL entries and returns null", () => {
  resetHarness();
  cacheMod.cacheSet("k-exp", "alphaBetaGamma();", {
    uri: "file:///exp.ts",
    line: 0,
    linePrefix: "return ",
    suffixHead: "",
    model: "deepseek-v4-flash",
  });
  state.cache.get("k-exp").time = Date.now() - cacheMod.CACHE_TTL - 100;
  const hit = cacheMod.cacheGetSliding({
    uri: "file:///exp.ts",
    line: 0,
    linePrefix: "return alpha",
    suffixHead: "",
    model: "deepseek-v4-flash",
  });
  assert.strictEqual(hit, null);
  assert.strictEqual(state.cache.has("k-exp"), false);
});

test(S4, "S4-10", "cacheGetSliding refreshes LRU order of matched entry", () => {
  resetHarness();
  cacheMod.cacheSet("k-old", "olderCompletion();", {
    uri: "file:///lru.ts",
    line: 1,
    linePrefix: "let v = ",
    suffixHead: "",
    model: "deepseek-v4-flash",
  });
  cacheMod.cacheSet("k-new", "newerCompletion();", {
    uri: "file:///lru.ts",
    line: 2,
    linePrefix: "let w = ",
    suffixHead: "",
    model: "deepseek-v4-flash",
  });
  const rem = cacheMod.cacheGetSliding({
    uri: "file:///lru.ts",
    line: 1,
    linePrefix: "let v = older",
    suffixHead: "",
    model: "deepseek-v4-flash",
  });
  assert.strictEqual(rem, "Completion();");
  assert.deepStrictEqual(Array.from(state.cache.keys()), ["k-new", "k-old"]);
});

test(S4, "S4-11", "toggleEnabled disables completions: status bar shows DS 已暂停 and provider returns [] with 0 HTTP calls", async () => {
  resetHarness();
  assert.strictEqual(settings.enabled, true);
  await commandHandlers["dsAutocomplete.toggleEnabled"]();
  assert.strictEqual(settings.enabled, false);
  assert.strictEqual(statusBarText, "$(circle-slash) DS 已暂停 · Fast");
  assert(statusBarTooltip.includes("已暂停自动补全"));
  assert(infoMessages.some((m) => m.msg === "DS 代码自动补全已暂停"));

  state.pendingRemainder = { text: "unused", uri: "file:///paused.ts" };
  const { doc, pos } = mkDoc("const x = §", "typescript");
  const items = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.deepStrictEqual(items, []);
  assert.strictEqual(serverRequests.length, 0);
});

test(S4, "S4-12", "toggleEnabled restores completions and config change event syncs status bar", async () => {
  resetHarness({ enabled: false });
  fireConfigChange("dsAutocomplete.enabled");
  assert.strictEqual(statusBarText, "$(circle-slash) DS 已暂停 · Fast");

  await commandHandlers["dsAutocomplete.toggleEnabled"]();
  assert.strictEqual(settings.enabled, true);
  assert.strictEqual(statusBarText, "$(symbol-text) DS V4 Flash · Fast");
  assert(infoMessages.some((m) => m.msg === "DS 代码自动补全已恢复"));

  enqueueHandlers(makeFimSSE(["777;"]));
  const { doc, pos } = mkDoc("const x = §", "typescript");
  const items = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].insertText, "777;");
});

// ============================================================================
// Suite 5: Syntax-Aware Adaptive Debounce (9 cases)
// ============================================================================
const S5 = "5. Syntax-Aware Adaptive Debounce";

test(S5, "S5-01", "debounceMs=200 fast-triggers (<140ms) right after '{'", () => {
  resetHarness({ debounceMs: 200 });
  state.lastKeystrokeAt = 0;
  const { doc, pos } = mkDoc("if (ready) {§", "typescript");
  const d = providerMod.computeAdaptiveDebounce(doc, pos);
  assert(d < 140 && d >= 70, `expected fast trigger < 140ms after '{', got ${d}`);
});

test(S5, "S5-02", "debounceMs=200 fast-triggers (<140ms) right after '.'", () => {
  resetHarness({ debounceMs: 200 });
  state.lastKeystrokeAt = 0;
  const { doc, pos } = mkDoc("service.§", "typescript");
  const d = providerMod.computeAdaptiveDebounce(doc, pos);
  assert(d < 140 && d >= 70, `expected fast trigger < 140ms after '.', got ${d}`);
});

test(S5, "S5-03", "debounceMs=200 fast-triggers (<140ms) right after '('", () => {
  resetHarness({ debounceMs: 200 });
  state.lastKeystrokeAt = 0;
  const { doc, pos } = mkDoc("calculate(§", "typescript");
  const d = providerMod.computeAdaptiveDebounce(doc, pos);
  assert(d < 140 && d >= 70, `expected fast trigger < 140ms after '(', got ${d}`);
});

test(S5, "S5-04", "debounceMs=200 fast-triggers (<140ms) right after ';'", () => {
  resetHarness({ debounceMs: 200 });
  state.lastKeystrokeAt = 0;
  const { doc, pos } = mkDoc("const a = 1;§", "typescript");
  const d = providerMod.computeAdaptiveDebounce(doc, pos);
  assert(d < 140 && d >= 70, `expected fast trigger < 140ms after ';', got ${d}`);
});

test(S5, "S5-05", "debounceMs=200 fast-triggers (<140ms) on blank indented line under '{', ':', or '->'", () => {
  resetHarness({ debounceMs: 200 });
  for (const [src, lang] of [
    ["function f() {\n\n  §", "typescript"],
    ["def run(x):\n    §", "python"],
    ["match val {\n  Some(x) =>\n  _ ->\n    §", "rust"],
  ]) {
    state.lastKeystrokeAt = 0;
    const { doc, pos } = mkDoc(src, lang);
    const d = providerMod.computeAdaptiveDebounce(doc, pos);
    assert(d < 140 && d >= 70, `expected fast trigger for ${lang} blank line, got ${d}`);
  }
});

test(S5, "S5-06", "debounceMs=200 keeps base 200ms on neutral mid-identifier line", () => {
  resetHarness({ debounceMs: 200 });
  state.lastKeystrokeAt = 0;
  const { doc, pos } = mkDoc("const result = total§", "typescript");
  const d = providerMod.computeAdaptiveDebounce(doc, pos);
  assert.strictEqual(d, 200);
});

test(S5, "S5-07", "burst typing (<40ms apart) backs off to >=240ms and <=310ms, capped at 300ms", async () => {
  resetHarness({ debounceMs: 200 });
  state.lastKeystrokeAt = 0;
  const { doc, pos } = mkDoc("const x = val§", "typescript");
  const first = providerMod.computeAdaptiveDebounce(doc, pos);
  assert.strictEqual(first, 200);
  // Same-tick / immediate burst (<40ms)
  const burstSameTick = providerMod.computeAdaptiveDebounce(doc, pos);
  assert(burstSameTick >= 240 && burstSameTick <= 310, `expected >=240 && <=310, got ${burstSameTick}`);

  await sleep(15);
  const burst15ms = providerMod.computeAdaptiveDebounce(doc, pos);
  assert(burst15ms >= 240 && burst15ms <= 310, `expected >=240 && <=310, got ${burst15ms}`);

  settings.debounceMs = 260;
  await sleep(10);
  const capped = providerMod.computeAdaptiveDebounce(doc, pos);
  assert.strictEqual(capped, 300);
});

test(S5, "S5-08", "fast test override debounceMs=15 (<150) preserves 15ms verbatim", () => {
  resetHarness({ debounceMs: 15 });
  const { doc, pos } = mkDoc("if (ok) {§", "typescript");
  assert.strictEqual(providerMod.computeAdaptiveDebounce(doc, pos), 15);
  assert.strictEqual(providerMod.computeAdaptiveDebounce(doc, pos), 15);
});

test(S5, "S5-09", "E2E adaptive debounce timing via provideInlineCompletionItems (fast dot vs burst back-off)", async () => {
  resetHarness({ debounceMs: 200 });
  state.lastKeystrokeAt = 0;
  enqueueHandlers(makeFimSSE(["id;"]), makeFimSSE(["42;"]));

  const { doc: dFast, pos: pFast } = mkDoc("user.§", "typescript");
  const t0 = Date.now();
  const resFast = await capturedInlineProvider.provideInlineCompletionItems(
    dFast,
    pFast,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  const dtFast = Date.now() - t0;
  assert.strictEqual(resFast[0].insertText, "id;");
  assert(dtFast < 200, `expected fast trigger E2E < 200ms, got ${dtFast}ms`);

  // Trigger burst: call 1 immediately superseded by call 2 within 10ms
  state.lastKeystrokeAt = 0;
  state.lastSuggestion = null;
  state.recentSuggestions = [];
  const { doc: dB1, pos: pB1 } = mkDoc("const n = a§", "typescript");
  const { doc: dB2, pos: pB2 } = mkDoc("const n = ab§", "typescript");
  const pSuperseded = capturedInlineProvider.provideInlineCompletionItems(
    dB1,
    pB1,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  await sleep(10);
  const t1 = Date.now();
  const pBurst = capturedInlineProvider.provideInlineCompletionItems(
    dB2,
    pB2,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  const [supRes, burstRes] = await Promise.all([pSuperseded, pBurst]);
  const dtBurst = Date.now() - t1;
  assert.deepStrictEqual(supRes, []);
  assert.strictEqual(burstRes[0].insertText, "42;");
  assert(dtBurst >= 220, `expected burst back-off E2E >= 220ms, got ${dtBurst}ms`);
});

// ============================================================================
// Suite 6: KV-Cache Prompt Ordering, Multi-Language Intelligence & Cross-Tab (13 cases)
// ============================================================================
const S6 = "6. KV-Cache Prompt Ordering, Multi-Language & Cross-Tab";

test(S6, "S6-01", "buildFIM places static metadata (filename, imports, 符号, 相关文件) BEFORE dynamic metadata (作用域, 最近编辑)", () => {
  resetHarness({ wholeFileMaxChars: 0, maxPrefixChars: 4000 });
  const neighborDoc = new FakeDocument("export interface CacheEntry { key: string; }\nexport function warmCache(): void {}\n", "typescript", { name: "CacheTypes.ts" });
  mockVscode.window.visibleTextEditors = [{ document: neighborDoc }];

  const filler = Array.from({ length: 40 }, (_, i) => `  const step${i} = ${i};`).join("\n");
  const mainSrc =
    "import { CacheEntry } from './CacheTypes';\n\n" +
    "export class Engine {\n" +
    "  run(input: string): string {\n" +
    filler + "\n" +
    "    return §\n" +
    "  }\n" +
    "}\n";
  const { doc, pos } = mkDoc(mainSrc, "typescript", { name: "Engine.ts" });
  const otherDoc = new FakeDocument("export const FLAG = true;\n", "typescript", { name: "Flags.ts" });
  contextMod.trackEdit(otherDoc, [{ range: { start: new Position(0, 0) } }]);

  const { prompt } = contextMod.buildFIM(doc, pos);
  const iFile = prompt.indexOf("// Engine.ts\n");
  const iImp = prompt.indexOf("import { CacheEntry } from './CacheTypes';");
  const iSym = prompt.indexOf("// 符号:");
  const iRel = prompt.indexOf("// 相关文件:");
  const iScope = prompt.indexOf("// 作用域:");
  const iEdit = prompt.indexOf("// 最近编辑:");
  const iCode = prompt.indexOf("const step39 = 39;");

  assert(iFile === 0, `filename must be line 1, iFile=${iFile}`);
  assert(iImp > iFile, "imports must follow filename");
  assert(iSym > iImp, "符号 must follow imports");
  assert(iRel > iSym, "相关文件 must follow 符号");
  assert(iScope > iRel, "作用域 must follow static metadata");
  assert(iEdit > iScope, "最近编辑 must follow 作用域");
  assert(iCode > iEdit, "rawPrefix must follow dynamic metadata");
});

test(S6, "S6-02", "whole-file buildFIM keeps static header before dynamic header without duplicating imports", () => {
  resetHarness({ wholeFileMaxChars: 24000 });
  const neighbor = new FakeDocument("export function ping(): string { return 'pong'; }\n", "typescript", { name: "Ping.ts" });
  mockVscode.window.visibleTextEditors = [{ document: neighbor }];
  const { doc, pos } = mkDoc(
    "import { ping } from './Ping';\n\nclass App {\n  start() {\n    return §\n  }\n}\n",
    "typescript",
    { name: "App.ts" }
  );
  const { prompt } = contextMod.buildFIM(doc, pos);
  const impCount = (prompt.match(/import \{ ping \} from '\.\/Ping';/g) || []).length;
  assert.strictEqual(impCount, 1, "whole-file mode must not duplicate imports");
  assert(prompt.startsWith("// App.ts\n"));
  assert(prompt.indexOf("// 符号:") < prompt.indexOf("// 相关文件:"));
  assert(prompt.indexOf("// 相关文件:") < prompt.indexOf("// 作用域:"));
});

test(S6, "S6-03", "Python backward compatibility: T13 scope/outline/imports and T15 recent edits", () => {
  resetHarness();
  const { doc, pos } = mkDoc(
    "import os\n\nclass Student:\n    def __init__(self, name):\n        self.name = name\n\n    def add_score(self, s):\n        §\n\ndef helper(x):\n    return x\n",
    "python",
    { name: "student.py" }
  );
  const otherPy = new FakeDocument("import db\nconn = db.connect(host)\n", "python", { name: "db_init.py" });
  contextMod.trackEdit(otherPy, [{ range: { start: new Position(1, 0) } }]);
  const { prompt } = contextMod.buildFIM(doc, pos);
  assert(prompt.includes("# 作用域: class Student: > def add_score(self, s):"));
  assert(prompt.includes("# 符号:") && prompt.includes("class Student") && prompt.includes("def helper(x)"));
  assert(prompt.includes("import os"));
  assert(prompt.includes("# 最近编辑:") && prompt.includes("db.connect(host)"));
});

test(S6, "S6-04", "Java backward compatibility: S1-01 line 1 filename, imports, outline, scope, Javadoc comment block", () => {
  resetHarness({ commentToCode: true });
  const { doc, pos } = mkDoc(
    "package com.demo;\n\nimport java.util.List;\n\npublic class OrderService {\n    /**\n     * Calculate total\n     */\n    §\n    public int size(List<String> items) {\n        return items.size();\n    }\n}\n",
    "java",
    { name: "OrderService.java" }
  );
  const { prompt } = contextMod.buildFIM(doc, pos);
  assert(prompt.startsWith("// OrderService.java\n"));
  assert(prompt.includes("// 符号:") && prompt.includes("class OrderService"));
  assert(prompt.includes("// 作用域: public class OrderService"));
  assert.strictEqual(contextMod.isCommentBlock(doc, pos), true);
});

test(S6, "S6-05", "TypeScript / TSX: multiline import, class, interface, type, arrow fn, scope, prefixBoundary, JSDoc", () => {
  resetHarness({ commentToCode: true });
  const src =
    "import {\n  Request,\n  Response,\n} from 'express';\n\n" +
    "export interface User {\n  id: string;\n}\n\n" +
    "export type UserMap = Record<string, User>;\n\n" +
    "export const formatUser = (u: User): string => {\n  return u.id;\n};\n\n" +
    "export class UserController {\n" +
    "  /**\n   * Fetch user by ID\n   */\n" +
    "  async getUser(id: string) {\n" +
    "    §\n" +
    "  }\n" +
    "}\n";
  const { doc, pos } = mkDoc(src, "typescriptreact", { name: "UserController.tsx" });
  const imps = contextMod.extractImportsFast(doc.getText(), "typescriptreact");
  assert(imps.includes("Request,") && imps.includes("from 'express';"));
  const outline = contextMod.getCachedOutline(doc);
  assert(outline.includes("interface User"), `missing interface in ${outline}`);
  assert(outline.includes("type UserMap"), `missing type in ${outline}`);
  assert(outline.includes("const formatUser = (u: User) =>"), `missing arrow fn in ${outline}`);
  assert(outline.includes("class UserController"), `missing class in ${outline}`);
  assert(outline.includes("async getUser(id: string)"), `missing method in ${outline}`);

  const scope = contextMod.findScopeChain(doc, pos);
  assert.strictEqual(scope.length, 2);
  assert(scope[0].includes("class UserController") && scope[1].includes("getUser"));

  const bnd = contextMod.findPrefixBoundary(doc.getText(), doc.offsetAt(pos), 120, "typescriptreact");
  const snapped = doc.getText().slice(bnd, doc.offsetAt(pos));
  assert(snapped.includes("Fetch user by ID") && snapped.includes("async getUser"), `boundary snap missed JSDoc: ${snapped}`);

  const jsdocLinePos = doc.positionAt(doc.getText().indexOf("  async getUser"));
  assert.strictEqual(contextMod.isCommentBlock(doc, jsdocLinePos), true);
});

test(S6, "S6-06", "JavaScript / JSX: require imports, async function, arrow component, scope chain", () => {
  resetHarness();
  const src =
    "const fs = require('fs');\n" +
    "const {\n  readFile,\n} = require('fs/promises');\n\n" +
    "async function loadCfg(p) {\n  return fs.existsSync(p);\n}\n\n" +
    "const Panel = ({ title }) => {\n" +
    "  return §\n" +
    "};\n";
  const { doc, pos } = mkDoc(src, "javascriptreact", { name: "Panel.jsx" });
  const imps = contextMod.extractImportsFast(doc.getText(), "javascriptreact");
  assert(imps.includes("require('fs')") && imps.includes("require('fs/promises')"));
  const outline = contextMod.getCachedOutline(doc);
  assert(outline.includes("async function loadCfg(p)"), outline);
  assert(outline.includes("const Panel = ({ title }) =>"), outline);
  const scope = contextMod.findScopeChain(doc, pos);
  assert(scope.some((s) => s.includes("const Panel")), `expected Panel scope, got ${JSON.stringify(scope)}`);
});

test(S6, "S6-07", "Go: grouped import (...), type struct/interface, receiver method, scope chain & prefix boundary", () => {
  resetHarness();
  const src =
    'package service\n\nimport (\n\t"context"\n\t"fmt"\n)\n\n' +
    "type Runner interface {\n\tRun(ctx context.Context) error\n}\n\n" +
    "type Svc struct {\n\tname string\n}\n\n" +
    "func (s *Svc) Run(ctx context.Context) error {\n" +
    "\tif ctx == nil {\n" +
    "\t\treturn fmt.Errorf(\"nil\")\n" +
    "\t}\n" +
    "\t§\n" +
    "}\n";
  const { doc, pos } = mkDoc(src, "go", { name: "svc.go" });
  const imps = contextMod.extractImportsFast(doc.getText(), "go");
  assert(imps.includes('"context"') && imps.includes('"fmt"'));
  const outline = contextMod.getCachedOutline(doc);
  assert(outline.includes("type Runner interface"), outline);
  assert(outline.includes("type Svc struct"), outline);
  assert(outline.includes("func (s *Svc) Run(ctx context.Context)"), outline);
  const scope = contextMod.findScopeChain(doc, pos);
  assert.deepStrictEqual(scope, ["func (s *Svc) Run(ctx context.Context) error"]);

  const bnd = contextMod.findPrefixBoundary(doc.getText(), doc.offsetAt(pos), 150, "go");
  assert(doc.getText().slice(bnd, doc.offsetAt(pos)).startsWith("func (s *Svc) Run"));
});

test(S6, "S6-08", "Rust: use statements, trait/impl/pub async fn, /// doc comment + #[inline] and prefix boundary", () => {
  resetHarness({ commentToCode: true });
  const src =
    "use std::collections::HashMap;\n" +
    "use crate::core::{\n    Config,\n    Error,\n};\n\n" +
    "pub trait Store {\n    fn get(&self, key: &str) -> Option<String>;\n}\n\n" +
    "pub struct MemStore {\n    data: HashMap<String, String>,\n}\n\n" +
    "impl MemStore {\n" +
    "    /// Insert key-value pair\n" +
    "    #[inline]\n" +
    "    pub async fn put(&mut self, k: String) {\n" +
    "        §\n" +
    "    }\n" +
    "}\n";
  const { doc, pos } = mkDoc(src, "rust", { name: "store.rs" });
  const imps = contextMod.extractImportsFast(doc.getText(), "rust");
  assert(imps.includes("use std::collections::HashMap;") && imps.includes("Config,"));
  const outline = contextMod.getCachedOutline(doc);
  assert(outline.includes("trait Store"), outline);
  assert(outline.includes("struct MemStore"), outline);
  assert(outline.includes("impl MemStore"), outline);
  assert(outline.includes("async fn put(&mut self, k: String)"), outline);

  const scope = contextMod.findScopeChain(doc, pos);
  assert.strictEqual(scope.length, 2);
  assert(scope[0].includes("impl MemStore") && scope[1].includes("pub async fn put"));

  const docCmtTarget = new FakeDocument("/// Build item\n#[inline]\n    \n", "rust");
  assert.strictEqual(contextMod.isCommentBlock(docCmtTarget, new Position(2, 4)), true);

  const bnd = contextMod.findPrefixBoundary(doc.getText(), doc.offsetAt(pos), 100, "rust");
  const snapped = doc.getText().slice(bnd, doc.offsetAt(pos));
  assert(snapped.includes("/// Insert key-value pair") && snapped.includes("pub async fn put"), snapped);
});

test(S6, "S6-09", "C++: #include, using namespace, namespace, class, method outline, scope & prefix boundary", () => {
  resetHarness();
  const src =
    '#include <vector>\n#include "engine.h"\nusing namespace std;\n\n' +
    "namespace core {\n" +
    "    class Engine {\n" +
    "    public:\n" +
    "        int run(int count) {\n" +
    "            §\n" +
    "        }\n" +
    "    };\n" +
    "}\n";
  const { doc, pos } = mkDoc(src, "cpp", { name: "engine.cpp" });
  const imps = contextMod.extractImportsFast(doc.getText(), "cpp");
  assert(imps.includes("#include <vector>") && imps.includes('#include "engine.h"') && imps.includes("using namespace std;"));
  const outline = contextMod.getCachedOutline(doc);
  assert(outline.includes("namespace core"), outline);
  assert(outline.includes("class Engine"), outline);
  assert(outline.includes("int run(int count)"), outline);
  const scope = contextMod.findScopeChain(doc, pos);
  assert(scope.includes("namespace core") && scope.includes("class Engine") && scope.includes("int run(int count)"), JSON.stringify(scope));
  const bnd = contextMod.findPrefixBoundary(doc.getText(), doc.offsetAt(pos), 80, "cpp");
  assert(doc.getText().slice(bnd, doc.offsetAt(pos)).trimStart().startsWith("int run(int count)"));
});

test(S6, "S6-10", "C#: using directives, namespace, class, method outline & scope chain", () => {
  resetHarness();
  const src =
    "using System;\nusing System.Threading.Tasks;\n\n" +
    "namespace App.Services {\n" +
    "    public class Worker {\n" +
    "        public async Task<int> RunAsync(string job) {\n" +
    "            §\n" +
    "        }\n" +
    "    }\n" +
    "}\n";
  const { doc, pos } = mkDoc(src, "csharp", { name: "Worker.cs" });
  const imps = contextMod.extractImportsFast(doc.getText(), "csharp");
  assert(imps.includes("using System;") && imps.includes("using System.Threading.Tasks;"));
  const outline = contextMod.getCachedOutline(doc);
  assert(outline.includes("namespace App.Services"), outline);
  assert(outline.includes("class Worker"), outline);
  assert(outline.includes("Task<int> RunAsync(string job)"), outline);
  const scope = contextMod.findScopeChain(doc, pos);
  assert.strictEqual(scope.length, 3);
  assert(scope[0].includes("namespace App.Services") && scope[1].includes("class Worker"));
});

test(S6, "S6-11", "cross-tab neighbor context injects 2 visible TS/Java/Go editors into 相关文件:", () => {
  resetHarness();
  const ts1 = new FakeDocument("export class AuthService { login(u: string) {} }\n", "typescript", { name: "AuthService.ts" });
  const ts2 = new FakeDocument("export function hashToken(t: string): string { return t; }\n", "typescriptreact", { name: "HashUtil.tsx" });
  mockVscode.window.visibleTextEditors = [{ document: ts1 }, { document: ts2 }];

  const { doc, pos } = mkDoc("export function run() {\n  §\n}\n", "typescript", { name: "Main.ts" });
  const { prompt } = contextMod.buildFIM(doc, pos);
  assert(prompt.includes("// 相关文件: AuthService.ts:") && prompt.includes("class AuthService"), prompt);
  assert(prompt.includes("// 相关文件: HashUtil.tsx:") && prompt.includes("function hashToken(t: string)"), prompt);

  // Also test Go cross-tab
  const go1 = new FakeDocument("package net\nfunc Dial(addr string) error { return nil }\n", "go", { name: "dial.go" });
  mockVscode.window.visibleTextEditors = [{ document: go1 }];
  const { doc: goDoc, pos: goPos } = mkDoc("package main\nfunc main() {\n\t§\n}\n", "go", { name: "main.go" });
  assert(contextMod.extractNeighborOutline(goDoc).includes("// 相关文件: dial.go: func Dial(addr string)"));
});

test(S6, "S6-12", "cross-tab neighbor context caps at <=3 docs, <=500 chars, and ignores git/output/incompatible docs", () => {
  resetHarness();
  const gitDoc = new FakeDocument("export function secretGit() {}\n", "typescript", { name: "Git.ts", scheme: "git" });
  const outDoc = new FakeDocument("export function secretOut() {}\n", "typescript", { name: "Out.ts", scheme: "output" });
  const pyDoc = new FakeDocument("def py_only():\n    pass\n", "python", { name: "Helper.py" });

  const longFns = Array.from({ length: 12 }, (_, i) => `export function veryLongHelperFunctionName_${i}(argAlpha: string, argBeta: number) {}`).join("\n");
  const n1 = new FakeDocument(longFns, "typescript", { name: "N1.ts" });
  const n2 = new FakeDocument(longFns, "typescript", { name: "N2.ts" });
  const n3 = new FakeDocument(longFns, "typescript", { name: "N3.ts" });
  const n4 = new FakeDocument("export function fourthShouldBeSkipped() {}\n", "typescript", { name: "N4.ts" });

  mockVscode.window.visibleTextEditors = [{ document: gitDoc }, { document: outDoc }, { document: pyDoc }, { document: n1 }, { document: n2 }];
  openDocsList = [n3, n4];

  const main = new FakeDocument("const a = 1;\n", "typescript", { name: "App.ts" });
  const res = contextMod.extractNeighborOutline(main);
  assert(!res.includes("secretGit") && !res.includes("secretOut") && !res.includes("py_only"));
  assert(!res.includes("fourthShouldBeSkipped"));
  const lines = res.trim().split("\n").filter(Boolean);
  assert(lines.length <= 3, `expected <= 3 neighbor lines, got ${lines.length}`);
  assert(res.length <= 500, `expected <= 500 chars, got ${res.length}: ${res}`);
});

test(S6, "S6-13", "extractNeighborOutline never overwrites active document state.outlineCache", () => {
  resetHarness();
  const active = new FakeDocument("export class PrimaryController { index() {} }\n", "typescript", { name: "Primary.ts" });
  const neighbor = new FakeDocument("export class SidePanel { render() {} }\n", "typescript", { name: "SidePanel.ts" });
  mockVscode.window.visibleTextEditors = [{ document: neighbor }];

  const outline = contextMod.getCachedOutline(active);
  assert.strictEqual(state.outlineCache.uri, active.uri.toString());
  assert(outline.includes("PrimaryController"));

  const rel = contextMod.extractNeighborOutline(active);
  assert(rel.includes("SidePanel"));
  assert.strictEqual(state.outlineCache.uri, active.uri.toString());
  assert.strictEqual(state.outlineCache.text, outline);
});

// ============================================================================
// Suite 7: SecretStorage API Key & /v1/models Remote Discovery (10 cases)
// ============================================================================
const S7 = "7. SecretStorage API Key & /v1/models Remote Discovery";

test(S7, "S7-01", "initSecretKey reads SecretStorage asynchronously and takes precedence over settings.apiKey", async () => {
  const secrets = makeFakeSecrets("sec-priority-key");
  resetHarness({ apiKey: "plain-settings-key" }, { secrets });
  await sleep(10);
  assert.strictEqual(state.secretApiKey, "sec-priority-key");
  assert.strictEqual(configMod.getApiKey(), "sec-priority-key");

  await secrets.delete(configMod.SECRET_API_KEY_NAME);
  await sleep(10);
  assert.strictEqual(state.secretApiKey, "");
  assert.strictEqual(configMod.getApiKey(), "plain-settings-key");
});

test(S7, "S7-02", "secrets.onDidChange updates cached secretApiKey for matching key and ignores other keys", async () => {
  const secrets = makeFakeSecrets("initial-secret");
  resetHarness({ apiKey: "" }, { secrets });
  await sleep(10);
  assert.strictEqual(configMod.getApiKey(), "initial-secret");

  await secrets.store("other.unrelated.key", "noise");
  await sleep(10);
  assert.strictEqual(configMod.getApiKey(), "initial-secret");

  await secrets.store(configMod.SECRET_API_KEY_NAME, "rotated-secret-999");
  await sleep(10);
  assert.strictEqual(configMod.getApiKey(), "rotated-secret-999");
});

test(S7, "S7-03", "startup missing API key warning is suppressed when SecretStorage holds key and shown when empty", async () => {
  const secrets = makeFakeSecrets("sec-key-present");
  resetHarness({ apiKey: "" }, { secrets });
  await sleep(10);
  assert.strictEqual(warningMessages.length, 0, "must NOT warn when SecretStorage holds API key");

  const emptySecrets = makeFakeSecrets("");
  resetHarness({ apiKey: "" }, { secrets: emptySecrets });
  await sleep(10);
  assert(warningMessages.some((w) => w.msg.includes("未配置 API key")), "must warn when both SecretStorage and settings are empty");
});

test(S7, "S7-04", "setApiKey writes to SecretStorage (never echoing secret) and falls back to config update when secrets absent", async () => {
  const secrets = makeFakeSecrets("");
  resetHarness({ apiKey: "" }, { secrets });
  await sleep(10);

  const secretVal = "sk-super-secret-xyz-123";
  inputBoxHandler = (opts) => {
    assert.strictEqual(opts.password, true);
    return `  ${secretVal}  `;
  };
  await commandHandlers["dsAutocomplete.setApiKey"]();
  assert.strictEqual(secrets._store.get(configMod.SECRET_API_KEY_NAME), secretVal);
  assert.strictEqual(settings.apiKey, "", "SecretStorage path must not write plaintext settings.apiKey");
  assert.strictEqual(configMod.getApiKey(), secretVal);
  assert(infoMessages.every((m) => !m.msg.includes(secretVal)), "info message must NEVER echo raw secret");

  // Fallback without secrets
  resetHarness({ apiKey: "" }, {});
  inputBoxHandler = () => "sk-fallback-456";
  await commandHandlers["dsAutocomplete.setApiKey"]();
  assert.strictEqual(settings.apiKey, "sk-fallback-456");
  assert.strictEqual(configMod.getApiKey(), "sk-fallback-456");
});

test(S7, "S7-05", "live requestFIM sends SecretStorage API key in Authorization header", async () => {
  const secrets = makeFakeSecrets("sec-bearer-token-77");
  resetHarness({ apiKey: "" }, { secrets });
  await sleep(10);
  enqueueHandlers(makeFimSSE(["ok;"]));
  const { doc, pos } = mkDoc("const a = §", "typescript");
  await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(serverRequests[0].headers.authorization, "Bearer sec-bearer-token-77");
});

test(S7, "S7-06", "resolveModelsUrl handles all supported apiBase patterns and preserves query strings", () => {
  assert.strictEqual(transportMod.resolveModelsUrl("http://127.0.0.1:8080"), "http://127.0.0.1:8080/v1/models");
  assert.strictEqual(transportMod.resolveModelsUrl("https://api.deepseek.com/beta/completions"), "https://api.deepseek.com/v1/models");
  assert.strictEqual(transportMod.resolveModelsUrl("https://api.deepseek.com/v1/chat/completions"), "https://api.deepseek.com/v1/models");
  assert.strictEqual(transportMod.resolveModelsUrl("https://proxy.io/gw/v1"), "https://proxy.io/gw/v1/models");
  assert.strictEqual(transportMod.resolveModelsUrl("https://proxy.io/gw/v1/models"), "https://proxy.io/gw/v1/models");
  assert.strictEqual(
    transportMod.resolveModelsUrl("https://proxy.io/api/v1/chat/completions?api-version=2025-01"),
    "https://proxy.io/api/v1/models?api-version=2025-01"
  );
});

test(S7, "S7-07", "fetchRemoteModels requests /v1/models with Bearer key, deduplicates, and sorts by id", async () => {
  resetHarness();
  routeHandler = async (req, res, rec) => {
    assert.strictEqual(rec.method, "GET");
    assert.strictEqual(rec.url, "/v1/models");
    assert.strictEqual(rec.headers.authorization, "Bearer test-api-key");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      data: [
        { id: "vendor-ai/deepseek-v4.1-flash", display_name: "DeepSeek V4.1 Flash", owned_by: "vendor-ai" },
        { id: "alpha-coder", owned_by: "local" },
        { id: "vendor-ai/deepseek-v4.1-flash", display_name: "Duplicate" },
      ],
    }));
  };
  const models = await transportMod.fetchRemoteModels(serverBaseUrl + "/beta/completions", "test-api-key");
  assert.deepStrictEqual(models.map((m) => m.id), ["alpha-coder", "vendor-ai/deepseek-v4.1-flash"]);
  assert.strictEqual(models[0].display_name, "alpha-coder");
  assert.strictEqual(models[1].display_name, "DeepSeek V4.1 Flash");
});

test(S7, "S7-08", "fetchRemoteModels handles HTTP 500, malformed JSON, and unreachable port without throwing", async () => {
  resetHarness();
  routeHandler = async (_req, res) => {
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "gateway down" } }));
  };
  assert.deepStrictEqual(await transportMod.fetchRemoteModels(serverBaseUrl, "k"), []);

  routeHandler = async (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("{not-valid-json");
  };
  assert.deepStrictEqual(await transportMod.fetchRemoteModels(serverBaseUrl, "k"), []);

  // Unreachable port (closed ephemeral server)
  const dead = http.createServer();
  await new Promise((r) => dead.listen(0, "127.0.0.1", r));
  const deadUrl = `http://127.0.0.1:${dead.address().port}`;
  await new Promise((r) => dead.close(r));
  assert.deepStrictEqual(await transportMod.fetchRemoteModels(deadUrl, "k", 500), []);
});

test(S7, "S7-09", "dsAutocomplete.fetchModels updates settings.model via QuickPick and handles cancel/empty cleanly", async () => {
  resetHarness({ model: "deepseek-v4-flash" });
  routeHandler = async (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      data: [
        { id: "vendor-ai/deepseek-v4.1-flash", display_name: "DeepSeek V4.1 Flash", owned_by: "vendor-ai" },
        { id: "deepseek-v4-flash", display_name: "DeepSeek V4 Flash" },
      ],
    }));
  };

  showQuickPickHandler = (items) => {
    assert.strictEqual(items.length, 2);
    for (const it of items) assert(!UI_EMOJI_RE.test(it.label) && !UI_EMOJI_RE.test(it.description));
    const cur = items.find((i) => i.value === "deepseek-v4-flash");
    assert(cur.description.startsWith("当前 · "));
    return items.find((i) => i.value === "vendor-ai/deepseek-v4.1-flash");
  };
  await commandHandlers["dsAutocomplete.fetchModels"]();
  assert.strictEqual(settings.model, "vendor-ai/deepseek-v4.1-flash");
  assert.strictEqual(statusBarText, "$(symbol-text) DS V4.1 Flash · Fast");

  // Cancel keeps model unchanged
  showQuickPickHandler = () => null;
  await commandHandlers["dsAutocomplete.fetchModels"]();
  assert.strictEqual(settings.model, "vendor-ai/deepseek-v4.1-flash");

  // Empty model list warns cleanly
  routeHandler = async (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [] }));
  };
  await commandHandlers["dsAutocomplete.fetchModels"]();
  assert(warningMessages.some((w) => w.msg.includes("未从网关拉取到可用模型")));
});

test(S7, "S7-10", "switchModel keeps 2 Separators, 5 thinking, 4 models, plus 5 action items dispatching all 5 controls", async () => {
  const secrets = makeFakeSecrets("");
  resetHarness({ model: "deepseek-v4-flash", chatThinking: "fast", enabled: true }, { secrets });
  await sleep(10);

  routeHandler = async (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "deepseek-v4-pro", display_name: "DeepSeek V4 Pro" }] }));
  };

  // Verify exact structure + dispatch __toggleEnabled
  showQuickPickHandler = (items) => {
    const seps = items.filter((i) => i.kind === mockVscode.QuickPickItemKind.Separator);
    const thinks = items.filter((i) => i.kind === "thinking");
    const models = items.filter((i) => i.kind === "model");
    const actions = items.filter((i) => i.kind === "action");
    assert.strictEqual(seps.length, 2);
    assert.strictEqual(thinks.length, 5);
    assert.strictEqual(models.length, 4);
    assert.deepStrictEqual(actions.map((a) => a.value), ["__toggleEnabled", "__switchMultiLineMode", "__fetchModels", "__setApiKey", "__showStats"]);
    for (const it of items) {
      assert(!UI_EMOJI_RE.test(it.label || "") && !UI_EMOJI_RE.test(it.description || ""));
    }
    return actions.find((a) => a.value === "__toggleEnabled");
  };
  await commandHandlers["dsAutocomplete.switchModel"]();
  assert.strictEqual(settings.enabled, false);
  assert.strictEqual(statusBarText, "$(circle-slash) DS 已暂停 · Fast");

  // Dispatch __switchMultiLineMode
  let mlStage = 0;
  showQuickPickHandler = (items) => {
    mlStage++;
    if (mlStage === 1) return items.find((i) => i.value === "__switchMultiLineMode");
    return items.find((i) => i.value === "never");
  };
  await commandHandlers["dsAutocomplete.switchModel"]();
  assert.strictEqual(settings.multiLineMode, "never");

  // Dispatch __fetchModels
  let qpStage = 0;
  showQuickPickHandler = (items) => {
    qpStage++;
    if (qpStage === 1) return items.find((i) => i.value === "__fetchModels");
    return items.find((i) => i.value === "deepseek-v4-pro");
  };
  await commandHandlers["dsAutocomplete.switchModel"]();
  assert.strictEqual(settings.model, "deepseek-v4-pro");

  // Dispatch __setApiKey
  inputBoxHandler = () => "sk-via-switchmodel-1";
  showQuickPickHandler = (items) => items.find((i) => i.value === "__setApiKey");
  await commandHandlers["dsAutocomplete.switchModel"]();
  assert.strictEqual(configMod.getApiKey(), "sk-via-switchmodel-1");

  // Dispatch __showStats
  const infoBefore = infoMessages.length;
  showQuickPickHandler = (items) => items.find((i) => i.value === "__showStats");
  await commandHandlers["dsAutocomplete.switchModel"]();
  assert.strictEqual(infoMessages.length, infoBefore + 1);
  assert(infoMessages[infoMessages.length - 1].msg.includes("v1.12.0"));
});

// ============================================================================
// Suite 8: Wave 2 Live Bug Fix Regression Suite (6 cases)
// ============================================================================
const S8 = "8. Wave 2 Live Bug Fix Regression Suite";

test(S8, "S8-01", "Python PEP 484 return annotations, multiline signatures, and docstring/comment isolation in extractOutlineFast", () => {
  resetHarness();
  const pySrc = [
    "# Mentioned in comment: \"\"\"not a docstring\"\"\"",
    "'''",
    "def fake_in_single_triple(x: int) -> int:",
    "    return x",
    "'''",
    "class LedgerRepo:",
    '    """',
    "    def fake_in_docstring(self) -> None:",
    "        pass",
    '    """',
    "    def get_balance(self, acct: str) -> int:",
    "        return 1000",
    "",
    "    async def fetch_batch(",
    "        self,",
    "        # inline comment inside signature",
    "        keys: list[dict[str, tuple[int, str]]],",
    '        label: str = "a:b # not comment",',
    "        opts: dict = {1: 2},",
    "    ) -> list[dict]:",
    "        return []",
    "",
    "def normalize_metric_name(raw_name: str) -> str: return raw_name.strip()",
  ].join("\n");

  const doc = new FakeDocument(pySrc, "python", { name: "ledger_repo.py" });
  const outline = contextMod.getCachedOutline(doc);
  assert(outline.includes("class LedgerRepo"), outline);
  assert(outline.includes("def get_balance(self, acct: str) -> int"), outline);
  assert(outline.includes("async def fetch_batch(") && outline.includes("-> list[dict]"), outline);
  assert(outline.includes("def normalize_metric_name(raw_name: str) -> str"), outline);
  assert(!outline.includes("fake_in_single_triple"), `leaked fake def in ''' docstring: ${outline}`);
  assert(!outline.includes("fake_in_docstring"), `leaked fake def in \"\"\" docstring: ${outline}`);
  assert(!outline.includes("return raw_name"), `leaked one-liner body past colon: ${outline}`);

  // Cross-tab Python neighbor outline parity (V1-06 / V1-07)
  const schemaDoc = new FakeDocument(
    "def validate_metric_row(row: dict) -> bool:\n    return True\n\ndef normalize_metric_name(raw_name: str) -> str:\n    return ''\n",
    "python",
    { name: "metrics_schema.py" }
  );
  mockVscode.window.visibleTextEditors = [{ document: schemaDoc }];
  const { doc: mainPy, pos } = mkDoc("import metrics_schema\n\ndef run():\n    §\n", "python", { name: "etl_runner.py" });
  const { prompt } = contextMod.buildFIM(mainPy, pos);
  assert(prompt.includes("# 相关文件: metrics_schema.py:"), prompt);
  assert(prompt.includes("validate_metric_row(row: dict) -> bool"), prompt);
  assert(prompt.includes("normalize_metric_name(raw_name: str) -> str"), prompt);
});

test(S8, "S8-02", "Non-Java stream early-stop does not cut after incomplete '?' / ':' / keyword + space, keeps case/Python colons, updates Chat-FIM prompt", async () => {
  resetHarness({ multiLine: true });

  // 1. Ternary '? ' at 8th SSE chunk must NOT early-cut before ': 2;' (and inside template literal before ': { a: 0 }`;')
  enqueueHandlers(makeFimSSE(
    ["const", " a", " =", " count", " >", " 0", " ?", " ", "1", " :", " ", "2", ";"],
    { chunkDelayMs: 2 }
  ));
  const resTernary = await transportMod.requestFIM("function f(count: number) {\n  ", "\n}", makeCancelToken(), "typescript");
  assert.strictEqual(resTernary, "const a = count > 0 ? 1 : 2;");

  const { doc: tplDoc, pos: tplPos } = mkDoc("function f2(count: number): string {\n  if (count >= 0) {\n    §\n  }\n}\n", "typescript");
  enqueueHandlers(makeFimSSE(
    ["return", " `", "${", "count", " >", " 0", " ?", " ", "{ a: 1 }", " :", " ", "{ a: 0 }", "}`", ";"],
    { chunkDelayMs: 2 }
  ));
  const tplItems = await capturedInlineProvider.provideInlineCompletionItems(
    tplDoc,
    tplPos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(tplItems.length, 1);
  assert.strictEqual(tplItems[0].insertText, "return `${count > 0 ? { a: 1 } : { a: 0 }}`;");

  // 2. TS trailing ':' and ': ' must NOT early-cut mid-ternary
  enqueueHandlers(makeFimSSE(
    ["const", " x", " =", " ok", " ?", " 1", " :", " ", "2;"],
    { chunkDelayMs: 2 }
  ));
  const resColon = await transportMod.requestFIM("function g(ok: boolean) {\n  ", "\n}", makeCancelToken(), "typescript");
  assert.strictEqual(resColon, "const x = ok ? 1 : 2;");

  // 3. Continuation keyword + space ('return ') must NOT early-cut before expression finishes
  enqueueHandlers(makeFimSSE(
    ["if", " (ok)", " {", "\n", "  ", "return", " ", "x + 1", ";\n", "}"],
    { chunkDelayMs: 2 }
  ));
  const resReturn = await transportMod.requestFIM("function h(ok: boolean, x: number) {\n  ", "\n}", makeCancelToken(), "typescript");
  assert.strictEqual(resReturn, "if (ok) {\n  return x + 1;\n}");

  // 4. TS switch 'case' / 'default:' CAN early-resolve once >= 8 tokens (when braces in chunk are balanced)
  enqueueHandlers(makeFimSSE(
    ["if", " (ok)", " {", " }", "\n", "  case", " 1", ":", "\n", "    break;"],
    { chunkDelayMs: 2 }
  ));
  const resSwitchCase = await transportMod.requestFIM("switch (x) {\n  ", "\n}", makeCancelToken(), "typescript");
  assert.strictEqual(resSwitchCase, "if (ok) { }\n  case 1:");

  // 5. Python block ':' CAN still early-resolve
  enqueueHandlers(makeFimSSE(
    ["\n", "    ", "if", " x", " >", " 0", ":\n", "        ", "return", " x"],
    { chunkDelayMs: 2 }
  ));
  const resPyColon = await transportMod.requestFIM("def p(x):", "", makeCancelToken(), "python");
  assert.strictEqual(resPyColon, "\n    if x > 0:");

  // 6. Chat-FIM system prompt carries tightened anti-repetition wording
  resetHarness({ apiBase: serverBaseUrl + "/v1/chat/completions" });
  enqueueHandlers(makeChatSSE(["42;"]));
  await transportMod.requestFIM("const v = ", "\n", makeCancelToken(), "typescript");
  const sysPrompt = serverRequests[0].jsonBody.messages[0].content;
  assert(
    sysPrompt.includes("Never repeat lines or code that already appear before or immediately after <CURSOR>"),
    `unexpected chatFimSystemPrompt: ${sysPrompt}`
  );
});

test(S8, "S8-03", "postProcessCompletion strips leading blank lines on blank indented lines (J407)", () => {
  resetHarness({ multiLine: true });
  const { doc, pos } = mkDoc(
    [
      "public class Builder {",
      "    private String name;",
      "            §",
      "}",
    ].join("\n"),
    "java"
  );
  const raw = [
    "",
    "            public Builder name(String name) {",
    "                this.name = name;",
    "                return this;",
    "            }",
  ].join("\n");
  const out = postProcessMod.postProcessCompletion(raw, doc, pos);
  assert(!out.startsWith("\n"), `must not start with newline on blank indented line, got ${JSON.stringify(out)}`);
  const spliced = doc.getText().slice(0, doc.offsetAt(pos)) + out + doc.getText().slice(doc.offsetAt(pos));
  assert(spliced.includes("            public Builder name(String name) {\n                this.name = name;"), spliced);

  // Also check cursor strictly inside indentation with leading double blank line
  const { doc: docInside, pos: posInside } = mkDoc("def f():\n    §\n", "python");
  const innerPos = new Position(posInside.line, 2);
  const outInside = postProcessMod.postProcessCompletion("\n\n    a = 1\n    return a", docInside, innerPos);
  assert.strictEqual(outInside, "  a = 1\n    return a");
});

test(S8, "S8-04", "postProcessCompletion strips trailing suffix spillover (D02_R3) and suppresses verbatim next-line echo (B10)", () => {
  resetHarness({ multiLine: true });

  // 1. D02_R3 trailing spillover strip
  const { doc: pyDoc, pos: pyPos } = mkDoc(
    [
      "def read_json_safe(path):",
      "    try:",
      "        raw = path.read_text()",
      "        §",
      "    except (OSError, json.JSONDecodeError):",
      "        return {}",
    ].join("\n"),
    "python"
  );
  const spillover = "return json.loads(raw)\n    except (OSError, json.JSONDecodeError):\n        return {}";
  assert.strictEqual(postProcessMod.postProcessCompletion(spillover, pyDoc, pyPos), "return json.loads(raw)");

  // 2. B10 whole-completion verbatim next-line duplicate at ';' EOL -> ""
  const { doc: tsDoc, pos: tsPos } = mkDoc(
    [
      "export function computeTotalCents(subtotalCents: number, taxCents: number): number {",
      "  const subtotal = Math.max(0, subtotalCents);",
      "  const tax = Math.max(0, taxCents);§",
      "  return subtotal + tax;",
      "}",
    ].join("\n"),
    "typescript"
  );
  assert.strictEqual(postProcessMod.postProcessCompletion("\n  return subtotal + tax;", tsDoc, tsPos), "");
  assert.strictEqual(postProcessMod.postProcessCompletion("\n  return subtotal + tax;\n}", tsDoc, tsPos), "");

  // 3. Non-duplicate completion with same trailing return line keeps new statement and strips trailing echo
  assert.strictEqual(
    postProcessMod.postProcessCompletion("\n  const fee = 10;\n  return subtotal + tax;", tsDoc, tsPos),
    "\n  const fee = 10;"
  );

  // 4. Whole-completion duplicate on blank indented line -> ""
  const { doc: blankDoc, pos: blankPos } = mkDoc(
    "def calc(a, b):\n    §\n    return a + b\n",
    "python"
  );
  assert.strictEqual(postProcessMod.postProcessCompletion("    return a + b", blankDoc, blankPos), "");

  // 5. Short k=1 trailing line (<8 chars) or pure '}' must NOT be stripped by spillover dedup
  const { doc: shortDoc, pos: shortPos } = mkDoc("def keep():\n    §\n    pass\n", "python");
  assert.strictEqual(postProcessMod.postProcessCompletion("x = 1\n    pass", shortDoc, shortPos), "x = 1\n    pass");
});

test(S8, "S8-05", "getPrecedingCommentIndent extracts indent across comments/annotations/docstrings", () => {
  resetHarness({ commentToCode: true, multiLine: true });

  const { doc: pyDoc, pos: pyPos } = mkDoc(
    "def f():\n    # group records by key\n§\n",
    "python"
  );
  assert.strictEqual(contextMod.getPrecedingCommentIndent(pyDoc, pyPos), "    ");

  const { doc: javaDoc, pos: javaPos } = mkDoc(
    "class S {\n    /**\n     * Save item.\n     */\n    @Override\n§\n}\n",
    "java"
  );
  assert.strictEqual(contextMod.getPrecedingCommentIndent(javaDoc, javaPos), "    ");

  const { doc: rustDoc, pos: rustPos } = mkDoc(
    "impl S {\n    /// Compute value\n    #[inline]\n§\n}\n",
    "rust"
  );
  assert.strictEqual(contextMod.getPrecedingCommentIndent(rustDoc, rustPos), "    ");

  const { doc: nonBlankDoc, pos: nonBlankPos } = mkDoc("def f():\n    # c\n    x = §\n", "python");
  assert.strictEqual(contextMod.getPrecedingCommentIndent(nonBlankDoc, nonBlankPos), "");
});

test(S8, "S8-06", "Comment-to-code on col-0 blank line below indented comment shifts unindented output (C03)", async () => {
  // Case A: All lines unindented relative to col 0 -> shift every non-empty line by commentIndent
  resetHarness({ commentToCode: true, multiLine: true });
  enqueueHandlers(makeChatSSE([
    "for r in records:\n",
    "    grouped.setdefault(r['class_name'], []).append(r['score'])\n",
    "return grouped",
  ]));
  const { doc: docA, pos: posA } = mkDoc(
    [
      "def group_scores_by_class(records):",
      "    grouped = {}",
      "    # group records by class_name",
      "§",
    ].join("\n"),
    "python"
  );
  const itemsA = await capturedInlineProvider.provideInlineCompletionItems(
    docA,
    posA,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(itemsA.length, 1);
  assert.strictEqual(
    itemsA[0].insertText,
    [
      "    for r in records:",
      "        grouped.setdefault(r['class_name'], []).append(r['score'])",
      "    return grouped",
    ].join("\n")
  );

  // Case B: Accidental leading newline + only line 0 missing indent while later lines already >= commentCols + unitCols
  resetHarness({ commentToCode: true, multiLine: true });
  enqueueHandlers(makeChatSSE([
    "\nfor r in records:\n",
    "        grouped.setdefault(r['class_name'], []).append(r['score'])\n",
    "    return grouped",
  ]));
  const { doc: docB, pos: posB } = mkDoc(
    [
      "def group_scores_by_class(records):",
      "    grouped = {}",
      "    # group records by class_name",
      "§",
    ].join("\n"),
    "python"
  );
  const itemsB = await capturedInlineProvider.provideInlineCompletionItems(
    docB,
    posB,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(itemsB.length, 1);
  assert.strictEqual(
    itemsB[0].insertText,
    [
      "    for r in records:",
      "        grouped.setdefault(r['class_name'], []).append(r['score'])",
      "    return grouped",
    ].join("\n")
  );
});

// ── Main Runner ─────────────────────────────────────────────────────────────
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
        results.push({ ...c, status: "PASS", durationMs: dt });
        console.log(`  [PASS] ${c.id} ${c.name} (${dt}ms)`);
      } catch (err) {
        const dt = Date.now() - t0;
        const msg = err && err.stack ? err.stack : String(err);
        results.push({ ...c, status: "FAIL", error: msg, durationMs: dt });
        console.log(`  [FAIL] ${c.id} ${c.name} (${dt}ms)\n         -> ${msg}`);
      }
    }

    const suites = [...new Set(results.map((r) => r.suite))];
    console.log("\n========================================================================");
    console.log("V2 ARCHITECTURE TEST SUMMARY BY SUITE");
    console.log("========================================================================");
    for (const s of suites) {
      const sr = results.filter((r) => r.suite === s);
      console.log(`  ${s}: ${sr.filter((r) => r.status === "PASS").length} PASSED, ${sr.filter((r) => r.status === "FAIL").length} FAILED (total ${sr.length})`);
    }
    const passed = results.filter((r) => r.status === "PASS");
    const failed = results.filter((r) => r.status === "FAIL");
    console.log("\n------------------------------------------------------------------------");
    console.log(`TOTAL: ${passed.length} PASSED, ${failed.length} FAILED (out of ${results.length} cases)`);
    console.log("------------------------------------------------------------------------");
    if (failed.length) exitCode = 1;
  } finally {
    try { ext.deactivate(); } catch {}
    await closeServer();
  }
  process.exit(exitCode);
}

main().catch(async (err) => {
  console.error("FATAL HARNESS ERROR:", err);
  try { ext.deactivate(); } catch {}
  await closeServer();
  process.exit(2);
});
