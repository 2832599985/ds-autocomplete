// Unit & regression tests for VS Code extension P1/P2 bug fixes and IDEA parity improvements
// Run: node test/parity-fixes-test.js

"use strict";

const assert = require("assert");
const { EventEmitter } = require("events");
const http = require("http");
const https = require("https");
const Module = require("module");
const path = require("path");
const fs = require("fs");

const ROOT = path.resolve(__dirname, "..");
const PKG_PATH = path.join(ROOT, "package.json");
const UI_EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

const defaultSettings = {
  enabled: true,
  apiKey: "test-parity-key",
  model: "deepseek-v4.1-flash",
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

let _docSeq = 0;
class FakeDocument {
  constructor(text, lang = "typescript", opts = {}) {
    this.languageId = lang;
    this.eol = opts.crlf || text.includes("\r\n") ? "\r\n" : "\n";
    const id = ++_docSeq;
    const scheme = opts.scheme || "file";
    const base = opts.name || `Parity${id}.${lang}`;
    const fsPath = opts.fsPath !== undefined
      ? opts.fsPath
      : (scheme === "file" ? `/workspace/p${id}/${base}` : `/${base}`);
    const uriStr = opts.uriStr || (scheme === "file" ? `file://${fsPath}` : `${scheme}:${base}`);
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
}

class FakeEditor {
  constructor(document, selection = null, opts = {}) {
    this.document = document;
    this.selection = selection || new Selection(new Position(0, 0), new Position(0, 0));
    this.readOnly = !!opts.readOnly;
    this.failEdit = !!opts.failEdit;
    this._decorations = new Map();
    this.editCalls = 0;
  }
  setDecorations(decoType, items) {
    this._decorations.set(decoType, items);
  }
  revealRange() {}
  async edit(callback) {
    this.editCalls++;
    if (this.failEdit) return false;
    const ops = [];
    const eb = {
      replace: (range, text) => ops.push({ type: "replace", range, text }),
      insert: (pos, text) => ops.push({ type: "insert", pos, text }),
      delete: (range) => ops.push({ type: "delete", range }),
    };
    callback(eb);
    let text = this.document.text;
    let cursorOffset = null;
    const mapped = ops
      .map((op) => {
        if (op.type === "replace") {
          const s = this.document.offsetAt(op.range.start);
          const e = this.document.offsetAt(op.range.end);
          return { s: Math.min(s, e), e: Math.max(s, e), t: op.text };
        }
        if (op.type === "insert") {
          const s = this.document.offsetAt(op.pos);
          cursorOffset = s + op.text.length;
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
    if (cursorOffset !== null) {
      const p = this.document.positionAt(cursorOffset);
      this.selection = new Selection(p, p);
    }
    return true;
  }
}

let capturedInlineProvider = null;
let registeredInlineSelectors = [];
const commandHandlers = {};
let configListeners = [];
let docChangeListeners = [];
let selectionListeners = [];
let executedCommands = [];
let statusBarText = "";
let statusBarTooltip = "";
let infoMessages = [];
let warningMessages = [];
let queuedInfoResponse = undefined;
let showQuickPickHandler = null;
let inputBoxHandler = null;
let appliedEdits = [];
let onDidRequestHook = null;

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
  ProgressLocation: { Notification: 15 },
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
    applyEdit: async (edit) => { appliedEdits.push(edit); return true; },
    getConfiguration: () => ({
      get: (k) => settings[k],
      update: async (k, v) => { settings[k] = v; },
    }),
    onDidChangeTextDocument: (fn) => { docChangeListeners.push(fn); return { dispose() {} }; },
    onDidChangeConfiguration: (fn) => { configListeners.push(fn); return { dispose() {} }; },
    get textDocuments() { return []; },
    fs: {
      isWritableFileSystem: (scheme) => !["output", "git", "debug", "vscode-scm"].includes(String(scheme)),
    },
  },
  languages: {
    registerInlineCompletionItemProvider: (sel, provider) => {
      capturedInlineProvider = provider;
      registeredInlineSelectors.push(sel);
      return { dispose() { sel._disposed = true; } };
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
    showInputBox: async (opts) => (inputBoxHandler ? inputBoxHandler(opts) : undefined),
    withProgress: async (_opts, task) => task({ report() {} }, makeCancelToken()),
    showQuickPick: async (items, opts) => (showQuickPickHandler ? showQuickPickHandler(items, opts) : null),
    showInformationMessage: async (msg, ...items) => {
      infoMessages.push({ msg, items });
      const r = typeof queuedInfoResponse === "function" ? queuedInfoResponse(msg, items) : queuedInfoResponse;
      queuedInfoResponse = undefined;
      return r;
    },
    showWarningMessage: async (msg, ...items) => {
      warningMessages.push({ msg, items });
      return undefined;
    },
    activeTextEditor: null,
    visibleTextEditors: [],
    onDidChangeTextEditorSelection: (fn) => { selectionListeners.push(fn); return { dispose() {} }; },
    onDidChangeActiveTextEditor: () => ({ dispose() {} }),
    onDidChangeTextEditorVisibleRanges: () => ({ dispose() {} }),
    createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
  },
  commands: {
    registerCommand: (id, fn) => {
      commandHandlers[id] = fn;
      return { dispose() {} };
    },
    executeCommand: async (cmd, ...args) => {
      executedCommands.push({ cmd, args });
    },
  },
  env: { openExternal: async () => true },
  Uri: { parse: (s) => ({ toString: () => s }) },
};

// Spy on http.request timeout options cleanly while forwarding to real Node http
let recordedHttpRequestOpts = [];
const origHttpRequest = http.request;
http.request = function (url, opts, cb) {
  if (typeof opts === "object" && opts !== null) {
    recordedHttpRequestOpts.push({ url: String(url), timeout: opts.timeout });
  }
  if (onDidRequestHook) onDidRequestHook(url, opts);
  return origHttpRequest.apply(this, arguments);
};

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === "vscode") return mockVscode;
  return origRequire.apply(this, arguments);
};

const ext = origRequire.call(module, path.join(ROOT, "extension.js"));
const stateMod = origRequire.call(module, path.join(ROOT, "src", "state.js"));
const configMod = origRequire.call(module, path.join(ROOT, "src", "config.js"));
const cacheMod = origRequire.call(module, path.join(ROOT, "src", "cache.js"));
const transportMod = origRequire.call(module, path.join(ROOT, "src", "transport.js"));
const contextMod = origRequire.call(module, path.join(ROOT, "src", "contextEngine.js"));
const constantsMod = origRequire.call(module, path.join(ROOT, "src", "constants.js"));
const lexerMod = origRequire.call(module, path.join(ROOT, "src", "lexer.js"));
const scopePlannerMod = origRequire.call(module, path.join(ROOT, "src", "scopePlanner.js"));
const postProcessMod = origRequire.call(module, path.join(ROOT, "src", "postProcess.js"));
const completionProviderMod = origRequire.call(module, path.join(ROOT, "src", "completionProvider.js"));
const uiMod = origRequire.call(module, path.join(ROOT, "src", "ui.js"));
const { state } = stateMod;

let server = null;
let serverRequests = [];
let handlerQueue = [];
let routeHandler = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function enqueueHandlers(...fns) {
  handlerQueue.push(...fns);
}

function makeFimSSE(chunks, opts = {}) {
  return async (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    if (res.socket) res.socket.setNoDelay(true);
    let closed = false;
    res.on("close", () => { closed = true; });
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
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    if (res.socket) res.socket.setNoDelay(true);
    let closed = false;
    res.on("close", () => { closed = true; });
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
        const rec = { method: req.method, url: req.url, headers: req.headers, jsonBody };
        serverRequests.push(rec);
        const fn = routeHandler ? null : handlerQueue.shift();
        try {
          if (routeHandler) await routeHandler(req, res, rec);
          else if (fn) await fn(req, res, rec);
          else {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { message: "No mock handler" } }));
          }
        } catch (err) {
          if (!res.writableEnded) res.end(String(err.message));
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

function makeFakeSecrets(initial = "") {
  const storeMap = new Map();
  if (initial) storeMap.set(configMod.SECRET_API_KEY_NAME, initial);
  const listeners = [];
  return {
    _store: storeMap,
    deleteCalls: 0,
    async get(k) { return storeMap.get(k); },
    async store(k, v) {
      storeMap.set(k, v);
      for (const fn of listeners) fn({ key: k });
    },
    async delete(k) {
      this.deleteCalls++;
      storeMap.delete(k);
      for (const fn of listeners) fn({ key: k });
    },
    onDidChange(fn) {
      listeners.push(fn);
      return { dispose() {} };
    },
  };
}

function resetHarness(overrides = {}, ctxOpts = {}) {
  try { ext.deactivate(); } catch {}
  state.stats = stateMod.createDefaultStats();
  resetSettings(overrides);
  serverRequests = [];
  handlerQueue = [];
  routeHandler = null;
  recordedHttpRequestOpts = [];
  onDidRequestHook = null;
  configListeners = [];
  docChangeListeners = [];
  selectionListeners = [];
  registeredInlineSelectors = [];
  capturedInlineProvider = null;
  executedCommands = [];
  infoMessages = [];
  warningMessages = [];
  queuedInfoResponse = undefined;
  showQuickPickHandler = null;
  inputBoxHandler = null;
  appliedEdits = [];
  mockVscode.window.activeTextEditor = null;
  const ctx = {
    subscriptions: [],
    globalState: { get: () => undefined, update: async () => {} },
    ...(ctxOpts.secrets ? { secrets: ctxOpts.secrets } : {}),
  };
  ext.activate(ctx);
  return ctx;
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

test("PF-01", "inlineEditCommand & runCommentGeneration preserve ThinkingLevel (12k/14k/16k) and chatMaxTokens without 8000 clamp", async () => {
  const expectedByTier = [
    ["fast", 8000],
    ["low", 12000],
    ["medium", 14000],
    ["high", 16000],
    ["max", 16000],
  ];
  for (const [tier, expectedTokens] of expectedByTier) {
    resetHarness({ chatThinking: tier, chatMaxTokens: 0 });
    const doc = new FakeDocument("const a = 1;\n", "javascript");
    const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 12)));
    mockVscode.window.activeTextEditor = ed;
    enqueueHandlers(makeChatSSE(["const a = 2;"]));
    await commandHandlers["dsAutocomplete.inlineEdit"]("change to 2");
    assert.strictEqual(serverRequests[0].jsonBody.max_tokens, expectedTokens, `inlineEdit ${tier} max_tokens`);

    resetHarness({ chatThinking: tier, chatMaxTokens: 0 });
    const docC = new FakeDocument("const b = 1;\n", "javascript");
    mockVscode.window.activeTextEditor = new FakeEditor(docC);
    enqueueHandlers(makeChatSSE(["// value b\nconst b = 1;"]));
    await commandHandlers["dsAutocomplete.generateFileComments"]();
    assert.strictEqual(serverRequests[0].jsonBody.max_tokens, expectedTokens, `generateComments ${tier} max_tokens`);
  }

  resetHarness({ chatThinking: "fast", chatMaxTokens: 24000 });
  const docEdit = new FakeDocument("const c = 1;\n", "javascript");
  mockVscode.window.activeTextEditor = new FakeEditor(docEdit, new Selection(new Position(0, 0), new Position(0, 12)));
  enqueueHandlers(makeChatSSE(["const c = 3;"]));
  await commandHandlers["dsAutocomplete.inlineEdit"]("set 3");
  assert.strictEqual(serverRequests[0].jsonBody.max_tokens, 24000);

  resetHarness({ chatThinking: "fast", chatMaxTokens: 28000 });
  const docGen = new FakeDocument("const d = 1;\n", "javascript");
  mockVscode.window.activeTextEditor = new FakeEditor(docGen);
  enqueueHandlers(makeChatSSE(["// value d\nconst d = 1;"]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(serverRequests[0].jsonBody.max_tokens, 28000);
});

test("PF-02", "requestChat applies thinkCfg.minTimeoutMs when thinking is enabled even if requestTimeoutMs < 10000", async () => {
  for (const [tier, minTimeout] of [["low", 20000], ["medium", 25000], ["high", 35000], ["max", 45000]]) {
    resetHarness({ chatThinking: tier, requestTimeoutMs: 4000 });
    enqueueHandlers(makeChatSSE(["ok"]));
    await transportMod.requestChat("sys", "user", makeCancelToken());
    assert.strictEqual(recordedHttpRequestOpts[0].timeout, minTimeout, `${tier} should enforce minTimeoutMs=${minTimeout}`);
  }
  resetHarness({ chatThinking: "fast", requestTimeoutMs: 4000 });
  enqueueHandlers(makeChatSSE(["ok"]));
  await transportMod.requestChat("sys", "user", makeCancelToken());
  assert.strictEqual(recordedHttpRequestOpts[0].timeout, 4000);
});

test("PF-03", "watchAcceptance & trackEdit ignore output:/git: schemes, empty contentChanges, and activeTransformEditors", async () => {
  resetHarness({ debug: true });
  enqueueHandlers(makeFimSSE(["compute(a, b);"]));
  const codeDoc = new FakeDocument("const x = ", "typescript");
  await capturedInlineProvider.provideInlineCompletionItems(
    codeDoc,
    new Position(0, 10),
    { triggerKind: 0 },
    makeCancelToken()
  );
  assert(state.lastSuggestion, "baseline suggestion should be active");

  const outDoc = new FakeDocument("[debug] log line\n", "plaintext", { scheme: "output", name: "extension-output" });
  const gitDoc = new FakeDocument("diff --git a/x b/x\n", "diff", { scheme: "git", name: "scm-diff" });
  const emptyChangeDoc = new FakeDocument("const other = 1;\n", "typescript");

  for (const fn of docChangeListeners) {
    fn({ document: outDoc, contentChanges: [{ text: "log", range: new Range(new Position(0, 0), new Position(0, 3)) }] });
    fn({ document: gitDoc, contentChanges: [{ text: "diff", range: new Range(new Position(0, 0), new Position(0, 4)) }] });
    fn({ document: emptyChangeDoc, contentChanges: [] });
  }

  assert(state.lastSuggestion && state.lastSuggestion.uri === codeDoc.uri.toString(), "output/git/empty events must NOT wipe lastSuggestion");
  assert.strictEqual(state.recentEdits.length, 0, "output/git/empty events must NOT pollute recentEdits");

  // activeTransformEditors skips trackEdit, while untitled/vscode-userdata are allowed
  state.activeTransformEditors.add(codeDoc.uri.toString());
  contextMod.trackEdit(codeDoc, [{ range: new Range(new Position(0, 0), new Position(0, 10)) }]);
  assert.strictEqual(state.recentEdits.length, 0, "activeTransformEditors doc must be skipped by trackEdit");
  state.activeTransformEditors.delete(codeDoc.uri.toString());

  const untitledDoc = new FakeDocument("const u = 1;\n", "typescript", { scheme: "untitled", name: "Untitled-1" });
  const userdataDoc = new FakeDocument("const s = 2;\n", "typescript", { scheme: "vscode-userdata", name: "settings.json" });
  contextMod.trackEdit(untitledDoc, [{ range: new Range(new Position(0, 0), new Position(0, 12)) }]);
  contextMod.trackEdit(userdataDoc, [{ range: new Range(new Position(0, 0), new Position(0, 12)) }]);
  assert.strictEqual(state.recentEdits.length, 2);
});

test("PF-04", "applyPartialAccept checks editor.edit() return, URI match, clears ghostAnchor, and avoids inflating stats.shown", async () => {
  resetHarness();
  enqueueHandlers(makeFimSSE(["alpha beta gamma"]));
  const doc = new FakeDocument("const v = ", "typescript");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 10), new Position(0, 10)));
  mockVscode.window.activeTextEditor = ed;

  await capturedInlineProvider.provideInlineCompletionItems(doc, new Position(0, 10), { triggerKind: 0 }, makeCancelToken());
  assert.strictEqual(state.stats.shown, 1);

  // 1. Failed editor.edit() must NOT corrupt lastSuggestion or stats
  ed.failEdit = true;
  await commandHandlers["dsAutocomplete.acceptWord"]();
  assert.strictEqual(state.lastSuggestion.text, "alpha beta gamma");
  assert.strictEqual(state.pendingRemainder, null);
  ed.failEdit = false;

  // 2. Active URI mismatch must NOT edit wrong document
  const otherDoc = new FakeDocument("other = ", "typescript");
  const otherEd = new FakeEditor(otherDoc, new Selection(new Position(0, 8), new Position(0, 8)));
  mockVscode.window.activeTextEditor = otherEd;
  await commandHandlers["dsAutocomplete.acceptWord"]();
  assert.strictEqual(otherEd.editCalls, 0);
  assert(executedCommands.some((c) => c.cmd === "editor.action.inlineSuggest.commit"));

  // 3. Multi-step partial accept: stats.shown stays 1, final accept clears ghostAnchor & counts accepted=1
  mockVscode.window.activeTextEditor = ed;
  await commandHandlers["dsAutocomplete.acceptWord"]();
  assert.strictEqual(doc.text, "const v = alpha ");
  const rem1 = await capturedInlineProvider.provideInlineCompletionItems(doc, ed.selection.active, { triggerKind: 0 }, makeCancelToken());
  assert.strictEqual(rem1[0].insertText, "beta gamma");
  assert.strictEqual(state.stats.shown, 1, "pendingRemainder from partial accept must NOT inflate stats.shown");

  await commandHandlers["dsAutocomplete.acceptWord"]();
  const rem2 = await capturedInlineProvider.provideInlineCompletionItems(doc, ed.selection.active, { triggerKind: 0 }, makeCancelToken());
  assert.strictEqual(rem2[0].insertText, "gamma");
  assert.strictEqual(state.stats.shown, 1);

  await commandHandlers["dsAutocomplete.acceptWord"]();
  assert.strictEqual(doc.text, "const v = alpha beta gamma");
  assert.strictEqual(state.lastSuggestion, null);
  assert.strictEqual(state.ghostAnchor, null);
  assert.strictEqual(state.pendingRemainder, null);
  assert.strictEqual(state.stats.shown, 1);
  assert.strictEqual(state.stats.accepted, 1);
});

test("PF-05", "empty-paren trigger guards + requestCommentToCode cancel check + sendSseStream pre-supersede cancel check", async () => {
  // 1. Empty-paren guards: disabled / readonly / disabledLanguages
  resetHarness({ enabled: false, triggerOnExplicit: true });
  const docA = new FakeDocument("fn()", "typescript");
  for (const fn of selectionListeners) fn({ textEditor: new FakeEditor(docA, new Selection(new Position(0, 3), new Position(0, 3))) });
  await sleep(230);
  assert.strictEqual(executedCommands.length, 0, "enabled=false must suppress empty-paren trigger");

  resetHarness({ enabled: true, triggerOnExplicit: true });
  const roDoc = new FakeDocument("fn()", "typescript", { isReadonly: true });
  for (const fn of selectionListeners) fn({ textEditor: new FakeEditor(roDoc, new Selection(new Position(0, 3), new Position(0, 3))) });
  await sleep(230);
  assert.strictEqual(executedCommands.length, 0, "readonly doc must suppress empty-paren trigger");

  resetHarness({ enabled: true, triggerOnExplicit: true, disabledLanguages: ["typescript"] });
  const disDoc = new FakeDocument("fn()", "typescript");
  for (const fn of selectionListeners) fn({ textEditor: new FakeEditor(disDoc, new Selection(new Position(0, 3), new Position(0, 3))) });
  await sleep(230);
  assert.strictEqual(executedCommands.length, 0, "disabled language must suppress empty-paren trigger");

  resetHarness({ enabled: true, triggerOnExplicit: true });
  const okDoc = new FakeDocument("fn()", "typescript");
  for (const fn of selectionListeners) fn({ textEditor: new FakeEditor(okDoc, new Selection(new Position(0, 3), new Position(0, 3))) });
  await sleep(230);
  assert(executedCommands.some((c) => c.cmd === "editor.action.inlineSuggest.trigger"), "editable enabled doc must trigger");

  // 2. Cancelled token after requestCommentToCode catch must NOT fall back to FIM
  resetHarness({ commentToCode: true });
  const tok = makeCancelToken();
  routeHandler = async (_req, res) => {
    tok.cancel();
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "err after cancel" } }));
  };
  const c2cDoc = new FakeDocument("// write helper\n", "typescript");
  const c2cRes = await capturedInlineProvider.provideInlineCompletionItems(c2cDoc, new Position(1, 0), { triggerKind: 0 }, tok);
  assert.deepStrictEqual(c2cRes, []);
  assert.strictEqual(serverRequests.length, 1, "must NOT fall back to FIM after cancellation");

  // 3. sendSseStream with already-cancelled token must NOT supersede active request
  resetHarness();
  let destroyed = false;
  const activeReq = { _superseded: false, destroy() { destroyed = true; } };
  state.activeRequests.autocomplete = activeReq;
  const preCancelled = makeCancelToken();
  preCancelled.cancel();
  const r = await transportMod.requestFIM("const x = ", "", preCancelled, "typescript");
  assert.strictEqual(r, null);
  assert.strictEqual(destroyed, false);
  assert.strictEqual(state.activeRequests.autocomplete, activeReq);
});

test("PF-06", "nextEdit readonly guard, keybinding !editorReadonly, and stale snapshot/modal version protection", async () => {
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, "utf8"));
  const neKey = pkg.contributes.keybindings.find((k) => k.command === "dsAutocomplete.nextEdit");
  assert(neKey && neKey.when.includes("!editorReadonly"), "nextEdit keybinding must require !editorReadonly");

  // Readonly editor guard
  resetHarness();
  const roDoc = new FakeDocument("const x = 1;\n", "typescript", { isReadonly: true });
  mockVscode.window.activeTextEditor = new FakeEditor(roDoc, new Selection(new Position(0, 0), new Position(0, 0)));
  await commandHandlers["dsAutocomplete.nextEdit"]();
  assert.strictEqual(serverRequests.length, 0);

  // Stale document version while requestChat is in flight
  resetHarness();
  const doc = new FakeDocument("const x = 1;\n", "typescript");
  mockVscode.window.activeTextEditor = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 0)));
  routeHandler = async (_req, res) => {
    doc.version++;
    doc._setText("const y = 99;\n");
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify({ old: "const x = 1;", new: "const x = 2;", reason: "stale" }) } }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  };
  await commandHandlers["dsAutocomplete.nextEdit"]();
  assert.strictEqual(state.pendingNextEdit, null, "stale snapshot prediction must be rejected");

  // Stale snapshot during delete confirmation modal
  resetHarness();
  const delDoc = new FakeDocument("keep = 1\ndead_call()\n", "python");
  mockVscode.window.activeTextEditor = new FakeEditor(delDoc, new Selection(new Position(0, 0), new Position(0, 0)));
  enqueueHandlers(makeChatSSE([JSON.stringify({ old: "dead_call()", new: "", reason: "unused" })]));
  queuedInfoResponse = () => {
    delDoc.version++;
    delDoc._setText("keep = 1\nimportant_call()\n");
    return "删除";
  };
  await commandHandlers["dsAutocomplete.nextEdit"]();
  assert.strictEqual(appliedEdits.length, 0, "stale delete confirmation must abort WorkspaceEdit.delete");
});

test("PF-07", "multiLineMode ('never' / 'always' / 'auto') controls single-line, Java full stream, and auto smart early-stop", async () => {
  // 1. "never" forces single-line even when multiLine=true
  resetHarness({ multiLine: true, multiLineMode: "never", commentToCode: true });
  const pyComment = new FakeDocument("# write fn\n", "python");
  assert.strictEqual(contextMod.isCommentBlock(pyComment, new Position(1, 0)), false, "never mode disables multi-line commentToCode");
  enqueueHandlers(makeFimSSE(["a + b\nnext_line = 2"]));
  const docNever = new FakeDocument("x = ", "python");
  const itemsNever = await capturedInlineProvider.provideInlineCompletionItems(docNever, new Position(0, 4), { triggerKind: 0 }, makeCancelToken());
  assert.deepStrictEqual(serverRequests[0].jsonBody.stop, ["\n"]);
  assert.strictEqual(itemsNever[0].insertText, "a + b");

  // 2. "always" preserves Java Builder sibling methods across \n\n
  resetHarness({ multiLine: true, multiLineMode: "always" });
  const javaBuilderSrc = "class C {\n    static class B {\n        String a;\n        §\n    }\n}\n";
  const builderDoc = new FakeDocument(javaBuilderSrc.replace("§", ""), "java");
  const builderPos = builderDoc.positionAt(javaBuilderSrc.indexOf("§"));
  enqueueHandlers(makeFimSSE([
    "B a(String a) {\n",
    "            this.a = a;\n",
    "            return this;\n",
    "        }\n\n",
    "        B b() { return this; }",
  ], { chunkDelayMs: 2 }));
  const itemsAlways = await capturedInlineProvider.provideInlineCompletionItems(builderDoc, builderPos, { triggerKind: 0 }, makeCancelToken());
  assert(itemsAlways[0].insertText.includes("B b()"), "always mode keeps Java Builder sibling methods");

  // 3. "auto" stops Java Builder cleanly at balanced \n\n
  resetHarness({ multiLine: true, multiLineMode: "auto" });
  const builderDocAuto = new FakeDocument(javaBuilderSrc.replace("§", ""), "java");
  enqueueHandlers(makeFimSSE([
    "B a(String a) {\n",
    "            this.a = a;\n",
    "            return this;\n",
    "        }\n\n",
    "        B b() { return this; }",
  ], { chunkDelayMs: 2 }));
  const itemsAutoBlock = await capturedInlineProvider.provideInlineCompletionItems(builderDocAuto, builderPos, { triggerKind: 0 }, makeCancelToken());
  assert(!itemsAutoBlock[0].insertText.includes("B b()"), `auto mode should stop at balanced \\n\\n, got: ${itemsAutoBlock[0].insertText}`);

  // 4. "auto" inline continuation stops at statement-end ';' without cutting mid-for or mid-fluent-chain
  resetHarness({ multiLine: true, multiLineMode: "auto" });
  const javaInlineDoc = new FakeDocument("class T {\n    void f(int a, int b) {\n        int sum = \n    }\n}\n", "java");
  enqueueHandlers(makeFimSSE([
    "add(", "a,", " b", ");", "\n", "        int extra = 99;"
  ], { chunkDelayMs: 2 }));
  const itemsAutoInline = await capturedInlineProvider.provideInlineCompletionItems(
    javaInlineDoc,
    new Position(2, 18),
    { triggerKind: 0 },
    makeCancelToken()
  );
  assert.strictEqual(itemsAutoInline[0].insertText, "add(a, b);");

  // 5. "auto" does NOT cut mid-for-header at ';' and does NOT cut mid-fluent-chain before ';'
  resetHarness({ multiLine: true, multiLineMode: "auto" });
  const forDoc = new FakeDocument("class T {\n    void f(int n) {\n        for (int i = 0; \n    }\n}\n", "java");
  enqueueHandlers(makeFimSSE([
    "i < n;", " i++)", " {\n", "            sum += i;\n", "        }"
  ], { chunkDelayMs: 2 }));
  const forItems = await capturedInlineProvider.provideInlineCompletionItems(forDoc, new Position(2, 24), { triggerKind: 0 }, makeCancelToken());
  assert(forItems[0].insertText.includes("sum += i;"), `auto must not cut inside for-header: ${forItems[0].insertText}`);

  const fluentDoc = new FakeDocument("class T {\n    List<String> f(List<String> xs) {\n        return xs.stream()\n    }\n}\n", "java");
  enqueueHandlers(makeFimSSE([
    "\n                .filter(s -> s != null)", "\n                .map(String::trim)", "\n                .toList();"
  ], { chunkDelayMs: 2 }));
  const fluentItems = await capturedInlineProvider.provideInlineCompletionItems(fluentDoc, new Position(2, 26), { triggerKind: 0 }, makeCancelToken());
  assert(fluentItems[0].insertText.includes(".toList();"), `auto must keep full fluent chain: ${fluentItems[0].insertText}`);
});

test("PF-08", "cache partitioning + config invalidation, remoteModels in switchModel, setApiKey clear, missing-key prompt, dynamic enabledLanguages, Kotlin imports & defaultModel", async () => {
  // 1. Cache partitioned by multiLineMode & apiBase + cleared on apiBase/temperature/maxTokens change
  resetHarness({ multiLine: true, multiLineMode: "always" });
  enqueueHandlers(makeFimSSE(["1;\nconst y = 2;"]), makeFimSSE(["1;"]), makeFimSSE(["99;"]));
  const cDoc = new FakeDocument("const x = ", "typescript");
  const rAlways = await capturedInlineProvider.provideInlineCompletionItems(cDoc, new Position(0, 10), { triggerKind: 0 }, makeCancelToken());
  assert.strictEqual(rAlways[0].insertText, "1;\nconst y = 2;");

  state.lastSuggestion = null;
  state.recentSuggestions = [];
  settings.multiLineMode = "never";
  const rNever = await capturedInlineProvider.provideInlineCompletionItems(cDoc, new Position(0, 10), { triggerKind: 0 }, makeCancelToken());
  assert.strictEqual(rNever[0].insertText, "1;", "switching multiLineMode must not hit stale always cache");
  assert.strictEqual(serverRequests.length, 2);

  // Sliding lookup also partitions by multiLineTag & apiBase when provided
  assert.strictEqual(
    cacheMod.cacheGetSliding({
      model: settings.model,
      uri: cDoc.uri.toString(),
      line: 0,
      linePrefix: "const x = 1",
      suffixHead: "",
      multiLineTag: "auto",
      apiBase: settings.apiBase,
    }),
    null,
    "sliding cache must miss when multiLineTag differs"
  );

  // apiBase partition + clearing on temperature / maxTokens / apiBase
  state.lastSuggestion = null;
  state.recentSuggestions = [];
  settings.apiBase = serverBaseUrl + "/v1/completions";
  const rOtherBase = await capturedInlineProvider.provideInlineCompletionItems(cDoc, new Position(0, 10), { triggerKind: 0 }, makeCancelToken());
  assert.strictEqual(rOtherBase[0].insertText, "99;", "different apiBase must miss cache");

  assert(state.cache.size > 0);
  fireConfigChange("dsAutocomplete.temperature");
  assert.strictEqual(state.cache.size, 0, "temperature change must clear cache");

  cacheMod.cacheSet("k_tmp", "val", { uri: "file:///t.ts", line: 0, linePrefix: "a", suffixHead: "", model: "m" });
  fireConfigChange("dsAutocomplete.maxTokens");
  assert.strictEqual(state.cache.size, 0, "maxTokens change must clear cache");

  // 2. fetchModels persists state.remoteModels for switchModel Control Center & apiBase change clears it
  resetHarness({ model: "deepseek-v4.1-flash" });
  routeHandler = async (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      data: [{ id: "gateway/ds-ultra", display_name: "DS Ultra", owned_by: "gw" }],
    }));
  };
  showQuickPickHandler = (items) => items.find((i) => i.value === "gateway/ds-ultra");
  await commandHandlers["dsAutocomplete.fetchModels"]();
  assert.strictEqual(settings.model, "gateway/ds-ultra");
  assert(state.remoteModels.some((m) => m.value === "gateway/ds-ultra"));

  let sawRemoteInControlCenter = false;
  showQuickPickHandler = (items) => {
    sawRemoteInControlCenter = items.some((i) => i.kind === "model" && i.value === "gateway/ds-ultra");
    return null;
  };
  await commandHandlers["dsAutocomplete.switchModel"]();
  assert(sawRemoteInControlCenter, "switchModel Control Center must include fetched remoteModels");

  settings.apiBase = serverBaseUrl + "/other";
  fireConfigChange("dsAutocomplete.apiBase");
  assert.strictEqual(state.remoteModels.length, 0, "apiBase change must clear stale remoteModels");

  // 3. setApiKey Esc cancels, empty submit clears SecretStorage cleanly
  const secrets = makeFakeSecrets("sec-initial");
  resetHarness({ apiKey: "" }, { secrets });
  await sleep(10);
  inputBoxHandler = () => undefined;
  await commandHandlers["dsAutocomplete.setApiKey"]();
  assert.strictEqual(configMod.getApiKey(), "sec-initial", "Esc must leave SecretStorage untouched");

  inputBoxHandler = () => "   ";
  await commandHandlers["dsAutocomplete.setApiKey"]();
  assert.strictEqual(configMod.getApiKey(), "", "empty submit must clear SecretStorage");
  assert.strictEqual(secrets.deleteCalls, 1);

  // 4. inlineEdit missing-key prompt points to SecretStorage / setApiKey and mentions apiKey
  const editDoc = new FakeDocument("const z = 1;\n", "javascript");
  mockVscode.window.activeTextEditor = new FakeEditor(editDoc, new Selection(new Position(0, 0), new Position(0, 12)));
  await commandHandlers["dsAutocomplete.inlineEdit"]("fix");
  assert(warningMessages.some((w) => w.msg.includes("SecretStorage") && w.msg.includes("apiKey") && w.items[0] === "设置 API Key"));

  // 5. Dynamic enabledLanguages updates selectors & language filter without reload
  resetHarness({ enabledLanguages: ["python"] });
  registeredInlineSelectors = [];
  settings.enabledLanguages = ["typescript"];
  fireConfigChange("dsAutocomplete.enabledLanguages");
  assert(registeredInlineSelectors.some((s) => s.language === "typescript"));
  const pyDoc = new FakeDocument("x = ", "python");
  const blockedPy = await capturedInlineProvider.provideInlineCompletionItems(pyDoc, new Position(0, 4), { triggerKind: 0 }, makeCancelToken());
  assert.deepStrictEqual(blockedPy, []);

  // 6. Kotlin import extraction avoids Python '#' rules and handles @file:/package/import as/wildcard
  const ktSrc = [
    "@file:JvmName(\"Utils\")",
    "package com.demo",
    "// comment between imports",
    "/* block",
    "   comment */",
    "import kotlin.collections.List as KList",
    "import kotlinx.coroutines.*",
    "class Service {",
    "    fun run() {}",
    "}",
  ].join("\n");
  const ktImports = contextMod.extractImportsFast(ktSrc, "kotlin");
  assert(ktImports.includes("import kotlin.collections.List as KList"));
  assert(ktImports.includes("import kotlinx.coroutines.*"));
  assert(!ktImports.includes("class Service"));

  // 7. package.json defaultModel & zero emojis
  const pkgRaw = fs.readFileSync(PKG_PATH, "utf8");
  const pkg = JSON.parse(pkgRaw);
  assert.strictEqual(pkg.contributes.configuration.properties["dsAutocomplete.model"].default, "deepseek-v4.1-flash");
  assert(!UI_EMOJI_RE.test(pkgRaw));
});

test("PF-09", "scopePlanner auto/smart/never/always modes, early stream stop, and lexical scope trimming", () => {
  const { CompletionGranularity, planCompletionScope, shouldEarlyStopScopeStream, trimCompletionToScope } = scopePlannerMod;

  const stmtDoc = new FakeDocument("function run(a, b) {\n  const total = \n}\n", "javascript");
  const stmtPos = new Position(1, 16);

  const neverPlan = planCompletionScope({ document: stmtDoc, position: stmtPos, mode: "never", userMaxTokens: 200 });
  assert.strictEqual(neverPlan.granularity, CompletionGranularity.SINGLE_LINE);
  assert.strictEqual(neverPlan.multiLine, false);
  assert(neverPlan.maxTokens <= 48, `never maxTokens=${neverPlan.maxTokens}`);

  const alwaysPlan = planCompletionScope({ document: stmtDoc, position: stmtPos, mode: "always", userMaxTokens: 200 });
  assert.strictEqual(alwaysPlan.granularity, CompletionGranularity.FULL_BLOCK);
  assert.strictEqual(alwaysPlan.multiLine, true);
  assert(alwaysPlan.maxTokens >= 120, `always maxTokens=${alwaysPlan.maxTokens}`);

  const autoPlan = planCompletionScope({ document: stmtDoc, position: stmtPos, mode: "auto", userMaxTokens: 200 });
  const smartPlan = planCompletionScope({ document: stmtDoc, position: stmtPos, mode: "smart", userMaxTokens: 200 });
  assert.strictEqual(autoPlan.granularity, CompletionGranularity.INLINE_STATEMENT);
  assert.strictEqual(smartPlan.granularity, autoPlan.granularity);
  assert.strictEqual(autoPlan.multiLine, true);
  assert.strictEqual(autoPlan.maxStatements, 1);
  assert.strictEqual(autoPlan.stopOnBalancedStatement, true);
  assert.strictEqual(smartPlan.maxTokens, autoPlan.maxTokens);

  // Scoped method body line under auto should allow multi-line block WITHOUT unconstrained FULL_BLOCK
  const javaDoc = new FakeDocument("class Demo {\n  public int add(int a, int b) {\n    \n  }\n}\n", "java");
  const javaPlan = planCompletionScope({ document: javaDoc, position: new Position(2, 4), mode: "auto", userMaxTokens: 200 });
  assert.strictEqual(javaPlan.multiLine, true);
  assert.notStrictEqual(javaPlan.granularity, CompletionGranularity.FULL_BLOCK);

  // shouldEarlyStopScopeStream: immediate ';' stop on mandatory-semicolon lang ('java'), balanced cut on multi-line 'javascript', skip incomplete / for-header
  const stmtCtx = lexerMod.analyzeCursorBraceContext(stmtDoc, stmtPos);
  const javaInlinePlan = planCompletionScope({
    document: new FakeDocument("class Run {\n  void f() {\n    int total = \n  }\n}\n", "java"),
    position: new Position(2, 16),
    mode: "auto",
    userMaxTokens: 200,
  });
  assert.strictEqual(shouldEarlyStopScopeStream("computeSum(a,", "java", stmtCtx, javaInlinePlan), null);
  assert.strictEqual(shouldEarlyStopScopeStream("computeSum(a, b);", "java", stmtCtx, javaInlinePlan), "computeSum(a, b);");
  assert.strictEqual(shouldEarlyStopScopeStream("computeSum(a, b);\nconst extra = 2;", "javascript", stmtCtx, autoPlan), "computeSum(a, b);");

  const forDoc = new FakeDocument("for (", "javascript");
  const forPos = new Position(0, 5);
  const forPlan = planCompletionScope({ document: forDoc, position: forPos, mode: "auto", userMaxTokens: 200 });
  const forCtx = lexerMod.analyzeCursorBraceContext(forDoc, forPos);
  assert.strictEqual(shouldEarlyStopScopeStream("let i = 0;", "javascript", forCtx, forPlan), null);

  // trimCompletionToScope clips trailing statements for INLINE_STATEMENT / SINGLE_LINE, preserves FULL_BLOCK
  const noisy = "a + b;\nconst extra = 2;\n";
  assert.strictEqual(trimCompletionToScope(noisy, autoPlan, "javascript", "const r = ", "", stmtCtx), "a + b;");
  assert.strictEqual(trimCompletionToScope("x + 1\nextraLine()", neverPlan, "javascript", "const r = ", "", stmtCtx), "x + 1");
  assert.strictEqual(trimCompletionToScope(noisy, alwaysPlan, "javascript", "const r = ", "", stmtCtx), noisy);
});

test("PF-10", "SHA-256 cacheKey collision immunity, cacheGetFastHit (exact/sliding/TTL), and InFlightCompletionCoalescer 350ms grace", async () => {
  resetHarness({ debounceMs: 15, multiLineMode: "auto" });

  // 1. SHA-256 cacheKey avoids middle-section collisions and separates mode/apiBase
  const head = "a".repeat(1200);
  const tail = "z".repeat(1200);
  const kA = cacheMod.cacheKey(head + "MIDDLE_X" + tail, "suf", "deepseek-v4.1-flash", "ml:auto", "https://api.deepseek.com");
  const kB = cacheMod.cacheKey(head + "MIDDLE_Y" + tail, "suf", "deepseek-v4.1-flash", "ml:auto", "https://api.deepseek.com");
  const kMode = cacheMod.cacheKey(head + "MIDDLE_X" + tail, "suf", "deepseek-v4.1-flash", "ml:never", "https://api.deepseek.com");
  const kBase = cacheMod.cacheKey(head + "MIDDLE_X" + tail, "suf", "deepseek-v4.1-flash", "ml:auto", "https://custom.api/v1");
  assert.notStrictEqual(kA, kB);
  assert.notStrictEqual(kA, kMode);
  assert.notStrictEqual(kA, kBase);

  // 2. cacheGetFastHit exact, sliding (1..40 chars), and 30s TTL expiry
  state.cache.clear();
  state.cacheFastIndex.clear();
  const uri = "file:///fast-hit.js";
  cacheMod.cacheSet(kA, "total + tax;", {
    uri,
    line: 3,
    linePrefix: "const sum = ",
    suffixHead: "return sum;",
    model: "deepseek-v4.1-flash",
    multiLineTag: "ml:auto",
    apiBase: serverBaseUrl + "/beta/completions",
  });
  const exactHit = cacheMod.cacheGetFastHit("deepseek-v4.1-flash", uri, 3, "const sum = ", "return sum;");
  assert.deepStrictEqual(exactHit, { text: "total + tax;", isExactLine: true });

  const slidingHit = cacheMod.cacheGetFastHit("deepseek-v4.1-flash", uri, 3, "const sum = tot", "return sum;");
  assert.deepStrictEqual(slidingHit, { text: "al + tax;", isExactLine: false });

  // Expire fast cache TTL
  const rawEntry = state.cache.get(kA);
  rawEntry.time = Date.now() - cacheMod.FAST_CACHE_TTL - 100;
  const expiredHit = cacheMod.cacheGetFastHit("deepseek-v4.1-flash", uri, 3, "const sum = ", "return sum;");
  assert.strictEqual(expiredHit, null);

  // 3. InFlightCompletionCoalescer: adopt + extraTyped + 350ms grace keepalive & expiry cleanup
  const coalescer = cacheMod.InFlightCompletionCoalescer;
  coalescer.clear();
  let canceled1 = 0;
  const slot1 = coalescer.register("deepseek-v4.1-flash", uri, 5, "const x = ", "", () => { canceled1++; });
  const adopted1 = coalescer.tryAdopt("deepseek-v4.1-flash", uri, 5, "const x = ma", "");
  assert(adopted1, "expected compatible adopt");
  assert.strictEqual(adopted1.extraTyped, "ma");
  adopted1.cancelAdopt();

  // Detach with 350ms grace: remains alive before 350ms, and re-adoption cancels pending teardown
  coalescer.detachWithGrace(slot1, 350);
  await sleep(70);
  assert.strictEqual(canceled1, 0, "slot should stay alive inside 350ms grace");
  const adopted2 = coalescer.tryAdopt("deepseek-v4.1-flash", uri, 5, "const x = max", "");
  assert(adopted2 && adopted2.extraTyped === "max", "expected re-adoption during grace");
  slot1.complete("max(a, b);");
  assert.strictEqual(await adopted2.promise, "max(a, b);");

  // Grace timeout cleanup when nobody adopts within 350ms
  let canceled2 = 0;
  const slot2 = coalescer.register("deepseek-v4.1-flash", uri, 6, "const y = ", "", () => { canceled2++; });
  coalescer.detachWithGrace(slot2, 350);
  await sleep(80);
  assert.strictEqual(canceled2, 0);
  await sleep(340);
  assert.strictEqual(canceled2, 1, "grace timer should cancel un-adopted orphan after ~350ms");
  assert.strictEqual(state.coalescerSlot, null);

  // End-to-end provider fast hit uses cached result with 0 extra HTTP requests
  resetHarness({ debounceMs: 15, multiLineMode: "auto" });
  serverRequests = [];
  enqueueHandlers(makeFimSSE(["compute(a, b);"]));
  const doc = new FakeDocument("function demo(a, b) {\n  const out = \n  return out;\n}\n", "javascript", uri);
  const items1 = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    new Position(1, 16),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(items1.length, 1);
  assert.strictEqual(serverRequests.length, 1);

  // User types "comp" on the same line -> cacheGetFastHit serves sliding remainder with 0 HTTP calls
  doc._setText("function demo(a, b) {\n  const out = comp\n  return out;\n}\n");
  const items2 = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    new Position(1, 20),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(items2.length, 1);
  assert.strictEqual(items2[0].insertText, "ute(a, b);");
  assert.strictEqual(serverRequests.length, 1, "fast hit must avoid extra HTTP request");
});

test("PF-11", "healMissingStatementSemicolon & Step 1d single leading-space dedup in postProcessCompletion", () => {
  const { healMissingStatementSemicolon, postProcessCompletion } = postProcessMod;

  // Statement assignment / return / keyword healing
  assert.strictEqual(healMissingStatementSemicolon("a + b", "const res = ", "", "javascript"), "a + b;");
  assert.strictEqual(healMissingStatementSemicolon("foo()", "int x = ", "", "java"), "foo();");
  assert.strictEqual(
    healMissingStatementSemicolon("OrderDto.create(id)", "return ", "", "java", {
      scopePlan: { granularity: "FULL_BLOCK" },
      suffix: "\n}",
    }),
    "OrderDto.create(id);"
  );
  assert.strictEqual(
    healMissingStatementSemicolon("a + b", "return ", "", "javascript", {
      scopePlan: { granularity: "FULL_BLOCK" },
      suffix: "\n}",
    }),
    "a + b"
  );

  // Guard rails: Python, for-header, incomplete tail, chained suffix line
  assert.strictEqual(healMissingStatementSemicolon("a + b", "res = ", "", "python"), "a + b");
  assert.strictEqual(
    healMissingStatementSemicolon("0", "for (let i = ", "", "javascript", { prefixText: "for (let i = " }),
    "0"
  );
  assert.strictEqual(healMissingStatementSemicolon("a +", "const res = ", "", "javascript"), "a +");
  assert.strictEqual(
    healMissingStatementSemicolon("fetch(url)", "const p = ", "", "javascript", { suffix: "\n  .then(r => r)" }),
    "fetch(url)"
  );

  // Step 1d: dedup redundant single leading space when line before cursor ends with single space
  const docSpace = new FakeDocument("function f() {\n  const val = \n}\n", "javascript");
  const posSpace = new Position(1, 14);
  const bCtxSpace = lexerMod.analyzeCursorBraceContext(docSpace, posSpace);
  assert.strictEqual(postProcessCompletion(" compute();", docSpace, posSpace, bCtxSpace, { multiLine: false }), "compute();");
  // Also verifies Step 1d + semicolon healing cooperate when ';' was omitted
  assert.strictEqual(postProcessCompletion(" compute()", docSpace, posSpace, bCtxSpace, { multiLine: false }), "compute();");

  // Must NOT strip multi-space indentation on blank indent-only line
  const docIndent = new FakeDocument("function f() {\n  \n}\n", "javascript");
  const posIndent = new Position(1, 2);
  const bCtxIndent = lexerMod.analyzeCursorBraceContext(docIndent, posIndent);
  const notStripped = postProcessCompletion("  const z = 1;", docIndent, posIndent, bCtxIndent, { multiLine: true });
  assert.strictEqual(notStripped, "const z = 1;");

  // Must NOT strip double leading spaces (Step 1d guards !cleaned.startsWith("  "), leaving Step 3 newline handling intact)
  assert.strictEqual(postProcessCompletion("  compute();", docSpace, posSpace, bCtxSpace, { multiLine: false }), "\n  compute();");
  // Must NOT strip single leading space inside comment lines
  const docCmt = new FakeDocument("// header \n", "javascript");
  const posCmt = new Position(0, 10);
  const bCtxCmt = lexerMod.analyzeCursorBraceContext(docCmt, posCmt);
  assert.strictEqual(postProcessCompletion(" details", docCmt, posCmt, bCtxCmt, { multiLine: false }), " details");
});

test("PF-12", "Adaptive debounce gives 0.45x speedup after '=' operator and enforces 70ms floor", () => {
  resetHarness({ debounceMs: 200 });
  state.lastKeystrokeAt = 0;

  const eqDoc = new FakeDocument("const result =", "javascript");
  const eqDelay = completionProviderMod.computeAdaptiveDebounce(eqDoc, new Position(0, 14));
  assert.strictEqual(eqDelay, 90, `expected round(200*0.45)=90, got ${eqDelay}`);

  // Floor at 70ms when base * 0.45 < 70 (150 * 0.45 = 67.5 -> 68 -> clamped 70)
  settings.debounceMs = 150;
  state.lastKeystrokeAt = 0;
  const floorDelay = completionProviderMod.computeAdaptiveDebounce(eqDoc, new Position(0, 14));
  assert.strictEqual(floorDelay, 70, `expected 70ms floor, got ${floorDelay}`);

  // Normal identifier tail keeps full base debounceMs
  settings.debounceMs = 200;
  state.lastKeystrokeAt = 0;
  const identDoc = new FakeDocument("const result", "javascript");
  const normalDelay = completionProviderMod.computeAdaptiveDebounce(identDoc, new Position(0, 12));
  assert.strictEqual(normalDelay, 200);
});

test("PF-13", "Delayed 280ms loading status avoids spinner flicker on fast hits and shows/clears spinner on slow requests", async () => {
  const origCreateStatusBar = mockVscode.window.createStatusBarItem;
  const recordedTexts = [];
  mockVscode.window.createStatusBarItem = () => {
    const item = origCreateStatusBar();
    return {
      show: () => item.show(),
      dispose: () => item.dispose(),
      set command(v) { item.command = v; },
      set tooltip(v) { item.tooltip = v; },
      get tooltip() { return item.tooltip; },
      set text(v) {
        recordedTexts.push(v);
        item.text = v;
      },
      get text() { return item.text; },
    };
  };

  try {
    // 1. Fast SSE response (< 280ms) must NEVER flash "$(sync~spin)" or "DS…"
    resetHarness({ debounceMs: 15, multiLineMode: "auto", model: "deepseek-v4.1-flash", chatThinking: "fast" });
    recordedTexts.length = 0;
    enqueueHandlers(makeFimSSE([" 42;"]));
    const fastDoc = new FakeDocument("function a() {\n  const fastVal =\n}\n", "javascript", "file:///fast-ui.js");
    const itemsFast = await capturedInlineProvider.provideInlineCompletionItems(
      fastDoc,
      new Position(1, 17),
      { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
      makeCancelToken()
    );
    assert.strictEqual(itemsFast.length, 1);
    await sleep(320); // wait past 280ms to verify timer was cancelled cleanly
    assert(
      !recordedTexts.some((t) => String(t).includes("$(sync~spin)") || String(t) === "DS…"),
      `unexpected spinner flicker on fast response: ${JSON.stringify(recordedTexts)}`
    );

    // 2. Slow SSE response (>= 280ms) MUST show spinner after 280ms and restore status text after finish
    recordedTexts.length = 0;
    enqueueHandlers(async (req, res) => {
      await sleep(340);
      await makeFimSSE([" 99;"])(req, res);
    });
    const slowDoc = new FakeDocument("function b() {\n  const slowVal =\n}\n", "javascript", "file:///slow-ui.js");
    const itemsSlow = await capturedInlineProvider.provideInlineCompletionItems(
      slowDoc,
      new Position(1, 17),
      { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
      makeCancelToken()
    );
    assert.strictEqual(itemsSlow.length, 1);
    assert(
      recordedTexts.some((t) => String(t).includes("$(sync~spin)")),
      `expected delayed $(sync~spin) after 280ms, saw: ${JSON.stringify(recordedTexts)}`
    );
    assert.strictEqual(statusBarText, "$(symbol-text) DS V4.1 Flash · Fast");
  } finally {
    mockVscode.window.createStatusBarItem = origCreateStatusBar;
  }
});

test("PF-14", "planSpeculativePrefetch rules & E2E post-Tab speculative prefetch (cooldown, silent, fast-hit warmed)", async () => {
  const { planSpeculativePrefetch } = completionProviderMod;

  // 1. Completed ';' statement schedules virtual next line keeping base indentation
  const text1 = "function demo(a, b) {\n  const x = computeSum(a, b);\n}\n";
  const off1 = text1.indexOf("\n}\n");
  const p1 = planSpeculativePrefetch(text1, off1, "computeSum(a, b);", "javascript", 2, false);
  assert(p1 && !p1.alreadyOnNewLine);
  assert.strictEqual(p1.line, 2);
  assert.strictEqual(p1.linePrefix, "  ");

  // 2. Opening '{' with auto-closed '}' expands next-line indentation cleanly
  const text2 = "function demo(ok) {\n  if (ok) {}\n}\n";
  const off2 = text2.indexOf("}\n}\n");
  const p2 = planSpeculativePrefetch(text2, off2, "if (ok) {", "javascript", 2, false);
  assert(p2 && !p2.alreadyOnNewLine);
  assert.strictEqual(p2.linePrefix, "    ");
  assert(p2.virtualDocumentText.includes("  if (ok) {\n    \n  }"), p2.virtualDocumentText);

  // 3. Python ':' block header expands next-line indentation
  const pyText = "def solve(x):\n";
  const p3 = planSpeculativePrefetch(pyText, pyText.indexOf("\n"), "def solve(x):", "python", 4, false);
  assert(p3 && p3.linePrefix === "    ");

  // 4. Guards: comment-only, trivial punctuation, multiline unbalanced '{', trailing code on line
  assert.strictEqual(planSpeculativePrefetch("const a = 1;\n// todo", 20, "// todo", "javascript"), null);
  assert.strictEqual(planSpeculativePrefetch("const a = 1;", 12, ";", "javascript"), null);
  assert.strictEqual(
    planSpeculativePrefetch("if (ok) {\n  work();", 19, "if (ok) {\n  work();", "javascript"),
    null
  );
  assert.strictEqual(planSpeculativePrefetch("const x = computeSum(a, b); extra()", 27, "computeSum(a, b);", "javascript"), null);

  // 5. E2E post-Tab acceptance triggers quiet speculative prefetch + 1500ms cooldown
  resetHarness({ debounceMs: 15, multiLineMode: "auto", chainedTab: false });
  state.lastSpeculativeAt = 0;
  serverRequests = [];

  const docCode = "function calc(a, b) {\n  const x = computeSum(a, b);\n  const z = 1;\n  return x + z;\n}\n";
  const doc = new FakeDocument(docCode, "javascript", "file:///spec.js");
  const caretPos = new Position(1, 29);
  const ed = new FakeEditor(doc, new Selection(caretPos, caretPos));
  mockVscode.window.activeTextEditor = ed;
  state.lastSuggestion = {
    text: "computeSum(a, b);",
    uri: doc.uri.toString(),
    line: 1,
    character: 12,
  };
  const expPlan = planSpeculativePrefetch(docCode, doc.offsetAt(caretPos), "computeSum(a, b);", "javascript", 4, false);
  assert(expPlan, "expected valid speculative plan for E2E doc");

  enqueueHandlers(makeFimSSE(["const y = x * 2;"]));
  const statusBefore = statusBarText;
  const infoBefore = infoMessages.length;
  const warnBefore = warningMessages.length;
  await commandHandlers["dsAutocomplete.onAccept"]();
  await sleep(90);

  assert.strictEqual(serverRequests.length, 1, "speculative prefetch should fire 1 background FIM request");
  assert.strictEqual(statusBarText, statusBefore, "speculative prefetch must not flash status spinner");
  assert.strictEqual(infoMessages.length, infoBefore);
  assert.strictEqual(warningMessages.length, warnBefore);

  const prefetched = cacheMod.cacheGetFastHit(
    settings.model,
    doc.uri.toString(),
    expPlan.line,
    expPlan.linePrefix,
    expPlan.suffixHead
  );
  assert(prefetched && prefetched.text.includes("const y = x * 2;"), `expected cached speculative prefetch, got ${JSON.stringify(prefetched)}`);

  // Immediate second accept within 1500ms cooldown must NOT issue another request
  state.lastSuggestion = { text: "anotherCall();", uri: doc.uri.toString(), line: 1, character: 12 };
  await commandHandlers["dsAutocomplete.onAccept"]();
  await sleep(40);
  assert.strictEqual(serverRequests.length, 1, "1500ms cooldown must block back-to-back speculative prefetch");
});

test("PF-15", "inlineTransform streams onProgress (TTFT + chars) and skips WorkspaceEdit/editor.edit on no-op output", async () => {
  const origWithProgress = mockVscode.window.withProgress;
  const reports = [];
  mockVscode.window.withProgress = async (_opts, task) =>
    task({ report: (p) => reports.push(p) }, makeCancelToken());

  try {
    // 1. inlineEditCommand reports TTFT + character progress over multi-chunk SSE
    resetHarness({ chatThinking: "fast" });
    reports.length = 0;
    const doc1 = new FakeDocument("const a = 1;\n", "javascript", "file:///edit-prog.js");
    const ed1 = new FakeEditor(doc1, new Selection(new Position(0, 0), new Position(0, 12)));
    mockVscode.window.activeTextEditor = ed1;
    enqueueHandlers(makeChatSSE(["const a = ", "20 ", "+ 30;"], { chunkDelayMs: 135 }));
    await commandHandlers["dsAutocomplete.inlineEdit"]("set to 50");
    assert.strictEqual(ed1.editCalls, 1);
    assert(reports.length >= 1, "expected >=1 progress.report call in inlineEdit");
    assert(reports.some((r) => r && typeof r.message === "string" && r.message.includes("字符") && !UI_EMOJI_RE.test(r.message)));

    // 2. generateComments reports progress over multi-chunk SSE
    reports.length = 0;
    const doc2 = new FakeDocument("function add(a, b) {\n  return a + b;\n}\n", "javascript", "file:///comment-prog.js");
    const ed2 = new FakeEditor(doc2);
    mockVscode.window.activeTextEditor = ed2;
    enqueueHandlers(makeChatSSE(["// sum ", "numbers\nfunction add(a, b) {\n  return a + b;\n}"], { chunkDelayMs: 135 }));
    await commandHandlers["dsAutocomplete.generateComments"]();
    assert.strictEqual(ed2.editCalls, 1);
    assert(reports.length >= 1, "expected >=1 progress.report call in generateComments");

    // 3. No-op skip when cleaned transform output === original text (inlineEdit & generateComments)
    const noopCode = "const unchanged = 42;";
    const doc3 = new FakeDocument(noopCode + "\n", "javascript", "file:///noop-edit.js");
    const ed3 = new FakeEditor(doc3, new Selection(new Position(0, 0), new Position(0, noopCode.length)));
    mockVscode.window.activeTextEditor = ed3;
    enqueueHandlers(makeChatSSE(["```js\n" + noopCode + "\n```"]));
    await commandHandlers["dsAutocomplete.inlineEdit"]("noop");
    assert.strictEqual(ed3.editCalls, 0, "no-op inlineEdit output must skip editor.edit");
    assert(statusBarText.includes("无需修改"), `unexpected status on no-op edit: ${statusBarText}`);

    const noopFile = "function same() {\n  return 1;\n}\n";
    const doc4 = new FakeDocument(noopFile, "javascript", "file:///noop-comment.js");
    const ed4 = new FakeEditor(doc4);
    mockVscode.window.activeTextEditor = ed4;
    enqueueHandlers(makeChatSSE([noopFile]));
    await commandHandlers["dsAutocomplete.generateComments"]();
    assert.strictEqual(ed4.editCalls, 0, "no-op comment output must skip editor.edit");

    // 4. Safe fallback if progress object lacks report()
    mockVscode.window.withProgress = async (_opts, task) => task({}, makeCancelToken());
    const doc5 = new FakeDocument("const k = 1;\n", "javascript", "file:///noprogress.js");
    const ed5 = new FakeEditor(doc5, new Selection(new Position(0, 0), new Position(0, 12)));
    mockVscode.window.activeTextEditor = ed5;
    enqueueHandlers(makeChatSSE(["const k = 2;"]));
    await commandHandlers["dsAutocomplete.inlineEdit"]("change to 2");
    assert.strictEqual(ed5.editCalls, 1);
  } finally {
    mockVscode.window.withProgress = origWithProgress;
  }
});

test("PF-16", "UI Control Center multiLineMode toggle (global/workspace scope, 0 emojis) & connection warm-up on activate/config change", async () => {
  // 1. UI Control Center multiLineMode switch via switchModel QuickPick
  const origGetConfig = mockVscode.workspace.getConfiguration;
  const updateCalls = [];
  let workspaceMultiLineMode = undefined;
  mockVscode.workspace.getConfiguration = () => ({
    get: (k) => settings[k],
    inspect: (k) => (k === "multiLineMode" ? { workspaceValue: workspaceMultiLineMode } : {}),
    update: async (k, v, target) => {
      updateCalls.push({ k, v, target });
      settings[k] = v;
      if (k === "multiLineMode" && target === false) workspaceMultiLineMode = v;
    },
  });

  try {
    resetHarness({ multiLine: false, multiLineMode: "auto" });
    let stage = 0;
    showQuickPickHandler = (items) => {
      stage++;
      for (const it of items) {
        assert(!UI_EMOJI_RE.test(it.label || ""), `emoji in QuickPick label: ${it.label}`);
        assert(!UI_EMOJI_RE.test(it.description || ""), `emoji in QuickPick desc: ${it.description}`);
      }
      if (stage === 1) return items.find((i) => i.value === "__switchMultiLineMode");
      return items.find((i) => i.value === "always");
    };
    await commandHandlers["dsAutocomplete.switchModel"]();
    assert.strictEqual(settings.multiLineMode, "always");
    assert.strictEqual(settings.multiLine, true, "enabling always should un-disable multiLine");
    assert(updateCalls.some((c) => c.k === "multiLineMode" && c.v === "always" && c.target === true));
    assert(statusBarTooltip.includes("Block"), `expected Block in statusBarTooltip: ${statusBarTooltip}`);

    // When workspaceValue is already set, applyMultiLineMode updates workspace target (false)
    updateCalls.length = 0;
    workspaceMultiLineMode = "always";
    await uiMod.applyMultiLineMode("never");
    assert.strictEqual(settings.multiLineMode, "never");
    assert(updateCalls.some((c) => c.k === "multiLineMode" && c.v === "never" && c.target === false));
    assert(statusBarTooltip.includes("Line"), `expected Line in statusBarTooltip: ${statusBarTooltip}`);
  } finally {
    mockVscode.workspace.getConfiguration = origGetConfig;
  }

  // 2. Extension lifecycle warmUpConnection on activate (HTTPS remote) & apiBase config change + direct HTTP warmUpConnection
  const origHttpsRequest = https.request;
  const httpsCalls = [];
  https.request = (url, opts, cb) => {
    httpsCalls.push({ url: String(url), method: opts && opts.method, headers: opts && opts.headers });
    const req = new EventEmitter();
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.resume = () => {};
      if (typeof cb === "function") cb(res);
    };
    req.destroy = () => {};
    return req;
  };

  try {
    state.lastWarmUpAt = 0;
    resetHarness({ enabled: true, apiKey: "sk-warm-lifecycle", apiBase: "https://api.deepseek.com/beta/completions" });
    await sleep(20);
    assert.strictEqual(httpsCalls.length, 1, "activate should warm up remote https endpoint");
    assert.strictEqual(httpsCalls[0].method, "HEAD");
    assert.strictEqual(httpsCalls[0].url, "https://api.deepseek.com/v1/models");
    assert.strictEqual(httpsCalls[0].headers.Authorization, "Bearer sk-warm-lifecycle");

    // Changing apiBase resets cooldown and warms up the new host
    settings.apiBase = "https://gw.example.org/v1/chat/completions";
    fireConfigChange("dsAutocomplete.apiBase");
    await sleep(20);
    assert.strictEqual(httpsCalls.length, 2, "apiBase change should re-trigger warmup");
    assert.strictEqual(httpsCalls[1].url, "https://gw.example.org/v1/models");
  } finally {
    https.request = origHttpsRequest;
  }

  // Direct transport.warmUpConnection against ephemeral mock HTTP server
  state.lastWarmUpAt = 0;
  serverRequests = [];
  enqueueHandlers((_req, res) => {
    res.writeHead(200);
    res.end();
  });
  const ok = await transportMod.warmUpConnection(serverBaseUrl + "/beta/completions", "test-parity-key");
  assert.strictEqual(ok, true);
  assert.strictEqual(serverRequests.length, 1);
  assert.strictEqual(serverRequests[0].method, "HEAD");
  assert.strictEqual(serverRequests[0].url, "/v1/models");
});

test("PF-17", "Cache stores post-processed semicolon/space text so cacheGetSliding and cacheGetFastHit match insertText", async () => {
  resetHarness({ debounceMs: 0, multiLine: false, commentToCode: false, model: "deepseek-v4.1-flash" });
  const uri = "file:///pf17.js";
  // Raw SSE omits ';' and adds a redundant leading space; postProcess strips space and heals ';'
  enqueueHandlers(makeFimSSE([' userName + "!"']));
  const doc = new FakeDocument("function greet(userName) {\n  const out = \n}\n", "javascript", { uriStr: uri });
  const pos = new Position(1, 14);
  const items1 = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(items1.length, 1);
  assert.strictEqual(items1[0].insertText, 'userName + "!";');

  state.lastSuggestion = null;
  state.recentSuggestions = [];
  const prefixTyped = doc.lineAt(1).text.slice(0, 14) + "use";
  const suffixHead = doc.getText().slice(doc.offsetAt(pos), doc.offsetAt(pos) + 200);
  const directRem = cacheMod.cacheGetSliding({
    model: settings.model,
    uri,
    line: 1,
    linePrefix: prefixTyped,
    suffixHead,
  });
  assert.strictEqual(directRem, 'rName + "!";', "cacheGetSliding must reflect post-processed healed text");

  const fastRem = cacheMod.cacheGetFastHit(settings.model, uri, 1, prefixTyped, suffixHead);
  assert.strictEqual(fastRem && fastRem.text, 'rName + "!";', "cacheGetFastHit must reflect post-processed healed text");
});

test("PF-18", "Concurrent command stream survives 4 rapid incompatible autocomplete FIM bursts", async () => {
  resetHarness({ debounceMs: 5, chatThinking: "fast", multiLineMode: "auto" });
  const docA = new FakeDocument("function sum(a, b) {\n  return a + b;\n}\n", "javascript", { uriStr: "file:///cmdA.js" });
  mockVscode.window.activeTextEditor = new FakeEditor(docA, new Selection(new Position(0, 0), new Position(3, 0)));

  let cmdAborted = false;
  enqueueHandlers(
    (_req, res) => {
      res.on("close", () => {
        if (!res.writableFinished) cmdAborted = true;
      });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"content":"```javascript\\n// sum helper\\n"}}]}\n\n');
      setTimeout(() => {
        res.write('data: {"choices":[{"delta":{"content":"function sum(a, b) {\\n  return a + b;\\n}\\n```"}}]}\n\n');
        res.write("data: [DONE]\n\n");
        res.end();
      }, 120);
    },
    (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      setTimeout(() => {
        if (!res.writableEnded) {
          res.write('data: {"choices":[{"delta":{"content":"0;"}}]}\n\n');
          res.write("data: [DONE]\n\n");
          res.end();
        }
      }, 200);
    },
    (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      setTimeout(() => {
        if (!res.writableEnded) {
          res.write('data: {"choices":[{"delta":{"content":"1;"}}]}\n\n');
          res.write("data: [DONE]\n\n");
          res.end();
        }
      }, 200);
    },
    (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      setTimeout(() => {
        if (!res.writableEnded) {
          res.write('data: {"choices":[{"delta":{"content":"2;"}}]}\n\n');
          res.write("data: [DONE]\n\n");
          res.end();
        }
      }, 200);
    },
    makeFimSSE(["name;"])
  );

  const cmdPromise = commandHandlers["dsAutocomplete.generateComments"]();
  await sleep(25);
  assert(state.activeRequests.command, "command channel should be active");

  const autoPromises = [];
  for (let i = 0; i < 4; i++) {
    const docI = new FakeDocument(`export function g${i}(name: string) {\n  return \`Hi #${i}: \${\`;\n}\n`, "typescript", { uriStr: "file:///edB.ts" });
    const posI = new Position(1, docI.lineAt(1).text.indexOf("${") + 2);
    autoPromises.push(
      capturedInlineProvider.provideInlineCompletionItems(
        docI,
        posI,
        { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
        makeCancelToken()
      )
    );
    await sleep(18);
  }

  const [autoResults] = await Promise.all([Promise.all(autoPromises), cmdPromise]);
  assert.strictEqual(cmdAborted, false, "command stream must not be aborted by rapid autocomplete bursts");
  assert(docA.getText().includes("// sum helper"), "command output should be applied to EditorA");
  const last = autoResults[autoResults.length - 1];
  assert(last && last.length === 1 && last[0].insertText.includes("name"), `expected final autocomplete output, got ${JSON.stringify(last)}`);
});

test("PF-19", "Full-file sibling/entry-point context awareness and anti-duplicate-main guard across scopePlanner, transport, and postProcess", async () => {
  const { containsEntryPointMainDecl, planCompletionScope } = scopePlannerMod;
  const { postProcessCompletion } = postProcessMod;
  const expectedHint =
    "Note: this file already defines a main() entry point; do NOT generate another main() method here — suggest a field, constructor, or helper method appropriate for this class instead.";

  const makeSiblingFile = (mod2BodyLines) => [
    "import java.util.ArrayList;",
    "import java.util.List;",
    "",
    "public class ArrayListDemo2 {",
    "    public static void main(String[] args) {",
    "        List<String> list = new ArrayList<>();",
    '        list.add("a");',
    "    }",
    "}",
    "",
    "class mod2 {",
    ...mod2BodyLines,
    "}",
    "",
  ].join("\n");

  // 1. Blank line, 'public ', 'p', BLOCK, ALWAYS, LINE, NEVER inside sibling class mod2
  const docBlank = new FakeDocument(makeSiblingFile(["    "]), "java");
  const posBlank = new Position(11, 4);
  for (const mode of ["auto", "smart", "block", "always", "line", "never"]) {
    const plan = planCompletionScope({
      document: docBlank,
      position: posBlank,
      mode,
      multiLine: mode !== "never",
      userMaxTokens: 200,
    });
    assert.strictEqual(plan.suppressDuplicateMain, true, `expected suppressDuplicateMain=true in mode=${mode}`);
    assert(
      plan.promptScopeHint.includes(expectedHint),
      `expected anti-duplicate-main hint in mode=${mode}, got ${JSON.stringify(plan.promptScopeHint)}`
    );
    if (mode === "block" || mode === "always") {
      assert.strictEqual(plan.promptScopeHint, expectedHint);
    }
  }

  const docPublic = new FakeDocument(makeSiblingFile(["    public "]), "java");
  const planPublic = planCompletionScope({
    document: docPublic,
    position: new Position(11, 11),
    mode: "auto",
    userMaxTokens: 200,
  });
  assert.strictEqual(planPublic.suppressDuplicateMain, true);

  const docP = new FakeDocument(makeSiblingFile(["    p"]), "java");
  const planP = planCompletionScope({
    document: docP,
    position: new Position(11, 5),
    mode: "auto",
    userMaxTokens: 200,
  });
  assert.strictEqual(planP.suppressDuplicateMain, true);

  // Also works when planCompletionScope is called with plain documentText (without FakeDocument)
  const planPlainText = planCompletionScope({
    documentText: makeSiblingFile(["    "]),
    cursorLine: 11,
    cursorChar: 4,
    languageId: "java",
    mode: "auto",
  });
  assert.strictEqual(planPlainText.suppressDuplicateMain, true);

  // 2. Explicit intent escape hatches: 'void ma', 'psvm', and direct comments (main / 主方法 / 入口)
  const docVoidMa = new FakeDocument(makeSiblingFile(["    void ma"]), "java");
  assert.strictEqual(
    planCompletionScope({ document: docVoidMa, position: new Position(11, 11), mode: "auto" }).suppressDuplicateMain,
    false
  );

  const docPsvm = new FakeDocument(makeSiblingFile(["    psvm"]), "java");
  assert.strictEqual(
    planCompletionScope({ document: docPsvm, position: new Position(11, 8), mode: "auto" }).suppressDuplicateMain,
    false
  );

  for (const commentLine of ["    // 添加 main 方法", "    // 添加主方法", "    // 程序入口"]) {
    const docCommentAbove = new FakeDocument(makeSiblingFile([commentLine, "    "]), "java");
    assert.strictEqual(
      planCompletionScope({ document: docCommentAbove, position: new Position(12, 4), mode: "auto" }).suppressDuplicateMain,
      false,
      `comment escape hatch failed for ${commentLine}`
    );
  }

  const docBlankSkippedComment = new FakeDocument(
    makeSiblingFile(["    // 添加 main 方法", "", "", "", "    "]),
    "java"
  );
  assert.strictEqual(
    planCompletionScope({ document: docBlankSkippedComment, position: new Position(15, 4), mode: "auto" }).suppressDuplicateMain,
    false,
    "up to 3 blank lines between comment and cursor should still allow main"
  );

  const docTooManyBlanks = new FakeDocument(
    makeSiblingFile(["    // 添加 main 方法", "", "", "", "", "    "]),
    "java"
  );
  assert.strictEqual(
    planCompletionScope({ document: docTooManyBlanks, position: new Position(16, 4), mode: "auto" }).suppressDuplicateMain,
    true,
    "4+ blank lines separates comment from cursor"
  );

  // 3. Inside method body (main body), file without main, and block-commented main -> false
  const insideMainSrc = makeSiblingFile(["    "]).replace(
    '        list.add("a");',
    '        list.add("a");\n        '
  );
  const docInsideMain = new FakeDocument(insideMainSrc, "java");
  const insideMainPlan = planCompletionScope({
    document: docInsideMain,
    position: new Position(7, 8),
    mode: "auto",
  });
  assert.strictEqual(insideMainPlan.suppressDuplicateMain, false);

  const noMainSrc = [
    "public class Helper {",
    "    public void run() {",
    '        String domain = "main";',
    "    }",
    "    /* public static void main(String[] args) {} */",
    "}",
    "class mod2 {",
    "    ",
    "}",
    "",
  ].join("\n");
  const docNoMain = new FakeDocument(noMainSrc, "java");
  assert.strictEqual(
    planCompletionScope({ document: docNoMain, position: new Position(7, 4), mode: "auto" }).suppressDuplicateMain,
    false
  );

  // 4. Polyglot containsEntryPointMainDecl coverage & comment/string guards
  assert.strictEqual(containsEntryPointMainDecl("public static void main(String[] args) {}", "java"), true);
  assert.strictEqual(containsEntryPointMainDecl("void main() {}", "java"), true);
  assert.strictEqual(containsEntryPointMainDecl("void main(String... args) {}", "java"), true);
  assert.strictEqual(containsEntryPointMainDecl("void main(int count) {}", "java"), false);
  assert.strictEqual(containsEntryPointMainDecl("/*\npublic static void main(String[] args) {}\n*/", "java"), false);
  assert.strictEqual(containsEntryPointMainDecl("fun main(args: Array<String>) {}", "kotlin"), true);
  assert.strictEqual(containsEntryPointMainDecl("public static async Task<int> Main(string[] args) {}", "csharp"), true);
  assert.strictEqual(containsEntryPointMainDecl("public void Main() {}", "csharp"), false);
  assert.strictEqual(containsEntryPointMainDecl("func main() {}", "go"), true);
  assert.strictEqual(containsEntryPointMainDecl("func (s *Srv) main() {}", "go"), false);
  assert.strictEqual(containsEntryPointMainDecl("pub async fn main() {}", "rust"), true);
  assert.strictEqual(containsEntryPointMainDecl("int main(int argc, char** argv) { return 0; }", "cpp"), true);
  assert.strictEqual(containsEntryPointMainDecl('if __name__ == "__main__":\n    pass', "python"), true);
  assert.strictEqual(containsEntryPointMainDecl('"""\nif __name__ == "__main__":\n"""', "python"), false);

  // 5. postProcessCompletion: suppresses duplicate main variants (including partial 'p' + 'ublic...'), keeps domain methods & comments
  const bCtxBlank = lexerMod.analyzeCursorBraceContext(docBlank, posBlank);
  assert.strictEqual(
    postProcessCompletion("public static void main(String[] args) {\n}", docBlank, posBlank, bCtxBlank, {
      scopePlan: planBlankForPP(),
    }),
    ""
  );
  function planBlankForPP() {
    return planCompletionScope({ document: docBlank, position: posBlank, mode: "block" });
  }
  assert.strictEqual(
    postProcessCompletion("static void main(String[] args) {\n    System.out.println();\n}", docBlank, posBlank, bCtxBlank, {
      scopePlan: planBlankForPP(),
    }),
    ""
  );

  const posP = new Position(11, 5);
  const bCtxP = lexerMod.analyzeCursorBraceContext(docP, posP);
  assert.strictEqual(
    postProcessCompletion("ublic static void main(String[] args) {\n}", docP, posP, bCtxP, {
      scopePlan: planP,
    }),
    ""
  );

  const validMethod = "public void show(List<String> list) {\n    System.out.println(list);\n}";
  assert.strictEqual(
    postProcessCompletion(validMethod, docBlank, posBlank, bCtxBlank, { scopePlan: planBlankForPP() }),
    "public void show(List<String> list) {\n        System.out.println(list);\n    }"
  );

  const commentWithMain = "// helper called from main\npublic void show(List<String> list) {\n    System.out.println(list);\n}";
  assert.strictEqual(
    postProcessCompletion(commentWithMain, docBlank, posBlank, bCtxBlank, { scopePlan: planBlankForPP() }),
    "// helper called from main\n    public void show(List<String> list) {\n        System.out.println(list);\n    }"
  );

  const pureCommentMain = "// main entry notes";
  assert.strictEqual(
    postProcessCompletion(pureCommentMain, docBlank, posBlank, bCtxBlank, { scopePlan: planBlankForPP() }),
    pureCommentMain
  );

  // 6. transport.requestFIM includes full-file context sentence + scopePlan.promptScopeHint in Chat-FIM system prompt
  resetHarness({ apiBase: serverBaseUrl + "/v1/chat/completions", multiLineMode: "auto" });
  enqueueHandlers(makeChatSSE(["public void show(List<String> list) {}"]));
  const autoPlanBlank = planCompletionScope({ document: docBlank, position: posBlank, mode: "auto" });
  const fimOut = await transportMod.requestFIM(
    makeSiblingFile(["    "]).slice(0, docBlank.offsetAt(posBlank)),
    "\n}\n",
    makeCancelToken(),
    "java",
    bCtxBlank,
    { scopePlan: autoPlanBlank }
  );
  assert(fimOut.includes("show"), `expected completion text, got ${JSON.stringify(fimOut)}`);
  const sysPrompt = serverRequests[0].jsonBody.messages[0].content;
  assert(
    sysPrompt.includes("Respect the full file context (existing classes, methods, fields, and imports); avoid duplicating existing entry-point methods or boilerplate that conflicts with surrounding code."),
    `missing full-file context sentence in chatFimSystemPrompt: ${sysPrompt}`
  );
  assert(
    sysPrompt.includes(expectedHint),
    `missing anti-duplicate-main hint in chatFimSystemPrompt: ${sysPrompt}`
  );
});

test("PF-20", "Milestone 3 regression: replacePartialWord duplicate-main guard, multi-segment/quote-escape entry-point detection, multi-class Java outline, showStatus timer nulling, and !samePrefixAtCaret coalescing", async () => {
  const { containsEntryPointMainDecl, planCompletionScope } = scopePlannerMod;
  const { postProcessCompletion } = postProcessMod;

  const makeSiblingFile = (mod2BodyLines) => [
    "import java.util.List;",
    "",
    "public class EntryHost {",
    "    public static void main(String[] args) {",
    "        System.out.println(args.length);",
    "    }",
    "}",
    "",
    "class Worker {",
    ...mod2BodyLines,
    "}",
    "",
  ].join("\n");

  // 1. postProcessCompletion: suppressDuplicateMain + replacePartialWord (partial prefixes, split prefix, block comment safety, non-main preserved)
  resetHarness({ replacePartialWord: false });
  for (const [lineText, completionText] of [
    ["    p", "public static void main(String[] args) {\n}"],
    ["    p", "ublic static void main(String[] args) {\n}"],
    ["    pub", "public static void main(String[] args) {\n}"],
    ["    public static void m", "main(String[] args) {}"],
  ]) {
    const doc = new FakeDocument(makeSiblingFile([lineText]), "java");
    const pos = new Position(9, lineText.length);
    const bCtx = lexerMod.analyzeCursorBraceContext(doc, pos);
    const plan = planCompletionScope({ document: doc, position: pos, mode: "block" });
    const forcedPlan = { ...plan, suppressDuplicateMain: true };
    assert.strictEqual(
      postProcessCompletion(completionText, doc, pos, bCtx, {
        scopePlan: forcedPlan,
        replacePartialWord: true,
      }),
      "",
      `expected duplicate main suppression for prefix=${JSON.stringify(lineText)} completion=${JSON.stringify(completionText)}`
    );
  }

  // Non-main partial completion with replacePartialWord: true must be preserved
  {
    const docNonMain = new FakeDocument(makeSiblingFile(["    pub"]), "java");
    const posNonMain = new Position(9, 7);
    const bCtxNonMain = lexerMod.analyzeCursorBraceContext(docNonMain, posNonMain);
    const planNonMain = planCompletionScope({ document: docNonMain, position: posNonMain, mode: "block" });
    assert.strictEqual(planNonMain.suppressDuplicateMain, true);
    const outNonMain = postProcessCompletion(
      "public void printSummary() {\n    System.out.println();\n}",
      docNonMain,
      posNonMain,
      bCtxNonMain,
      { scopePlan: planNonMain, replacePartialWord: true }
    );
    assert(outNonMain.includes("printSummary()"), `non-main partial completion should be preserved, got ${JSON.stringify(outNonMain)}`);
  }

  // Block comment opening '    /* p' must NOT trigger duplicate-main suppression
  {
    const docBlk = new FakeDocument(makeSiblingFile(["    /* p"]), "java");
    const posBlk = new Position(9, 8);
    const bCtxBlk = lexerMod.analyzeCursorBraceContext(docBlk, posBlk);
    const planBlk = {
      ...planCompletionScope({ document: docBlk, position: posBlk, mode: "block" }),
      suppressDuplicateMain: true,
    };
    const outBlk = postProcessCompletion(
      "ublic static void main(String[] args) {}",
      docBlk,
      posBlk,
      bCtxBlk,
      { scopePlan: planBlk, replacePartialWord: true }
    );
    assert(outBlk.includes("main(String[] args)"), `block comment completion must not be suppressed, got ${JSON.stringify(outBlk)}`);
  }

  // 2. containsEntryPointMainDecl: same-line multi-segment, modifier/syntax parity, and multiline escaped quote continuation
  assert.strictEqual(
    containsEntryPointMainDecl("class A { int x = 1; public static void main(String[] args) {} }", "java"),
    true
  );
  assert.strictEqual(
    containsEntryPointMainDecl("void helper() {} public static void main(String[] args) {}", "java"),
    true
  );
  assert.strictEqual(
    containsEntryPointMainDecl("package main; func main() {}", "go"),
    true
  );
  assert.strictEqual(
    containsEntryPointMainDecl("public final void main() {}", "java"),
    true
  );
  assert.strictEqual(
    containsEntryPointMainDecl("protected static void Main(string[] args) {}", "csharp"),
    true
  );
  assert.strictEqual(
    containsEntryPointMainDecl('if (__name__ == "__main__"): pass', "python"),
    true
  );
  assert.strictEqual(
    containsEntryPointMainDecl('class A { String s = "public static void main(String[] args) {}"; }', "java"),
    false
  );
  // Multiline escaped quote line-continuation: col-0 closing quote must close string before '//' comment
  assert.strictEqual(
    containsEntryPointMainDecl('const char* s = "hello \\\n"; // " ; int main() {}', "cpp"),
    false
  );
  assert.strictEqual(
    containsEntryPointMainDecl('const char* s = "hello \\\n"; int main() {}', "cpp"),
    true
  );

  // 3. extractJavaOutline / buildFIM multi-class large-file scenario (>30 methods in class 1, main in class 2)
  resetHarness({ multiLine: true, multiLineMode: "auto", wholeFileMaxChars: 500, maxPrefixChars: 2000, maxSuffixChars: 200 });
  const helperMethods = Array.from({ length: 35 }, (_, idx) =>
    `    public int helperMethod${idx + 1}(int v) {\n        return v + ${idx + 1};\n    }`
  ).join("\n");
  const largeJavaSrc = [
    "package com.acme;",
    "import java.util.List;",
    "",
    "public class BigHelper {",
    helperMethods,
    "}",
    "",
    "class App {",
    "    public static void main(String[] args) {",
    '        System.out.println("ok");',
    "    }",
    "}",
    "",
  ].join("\n");
  assert(largeJavaSrc.length > 500, "test fixture must exceed wholeFileMaxChars");
  const largeDoc = new FakeDocument(largeJavaSrc, "java");
  const midLine = largeJavaSrc.split("\n").findIndex((l) => l.includes("return v + 20;"));
  const fimRes = contextMod.buildFIM(largeDoc, new Position(midLine, 8), {
    wholeFileMaxChars: 500,
    maxPrefixChars: 2000,
    maxSuffixChars: 200,
  });
  const outlineLine = fimRes.prompt.split("\n").find((l) => l.startsWith("// 符号:")) || "";
  assert(outlineLine.includes("App"), `expected secondary class App in outline header, got ${JSON.stringify(outlineLine)}`);
  assert(outlineLine.includes("main("), `expected main() in outline header, got ${JSON.stringify(outlineLine)}`);

  // 4. ui.js showStatus timer nulling + !samePrefixAtCaret post-processing/type-ahead coalescing + activeEditor guard
  resetHarness({ debounceMs: 5, multiLineMode: "auto" });
  uiMod.showStatus("working", "$(sync~spin)", 40);
  assert(state.statusTimer !== null && state.statusTimer !== undefined, "showStatus(ms) should set statusTimer");
  uiMod.showStatus("idle", "$(check)");
  assert.strictEqual(state.statusTimer, null, "showStatus without ms must clear and null state.statusTimer");

  uiMod.showStatus("transient", "$(sync~spin)", 30);
  await sleep(60);
  assert.strictEqual(state.statusTimer, null, "showStatus timeout callback must null state.statusTimer");

  // !samePrefixAtCaret must post-process against docTextPre before cacheSet & slot.complete
  resetHarness({ debounceMs: 5, multiLineMode: "auto" });
  const coalesceUri = "file:///pf20-coalesce.js";
  const coalesceDoc = new FakeDocument(
    "function demo(a, b) {\n  const out = \n  return out;\n}\n",
    "javascript",
    { uriStr: coalesceUri }
  );
  enqueueHandlers(async (req, res) => {
    await sleep(45);
    await makeFimSSE([" compute(a, b);\n  const extra = 99;"])(req, res);
  });
  const req1Promise = capturedInlineProvider.provideInlineCompletionItems(
    coalesceDoc,
    new Position(1, 14),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  await sleep(20);
  // User types ahead while request 1 is in flight -> samePrefixAtCaret becomes false
  coalesceDoc._setText("function demo(a, b) {\n  const out = comp\n  return out;\n}\n");
  const req2Promise = capturedInlineProvider.provideInlineCompletionItems(
    coalesceDoc,
    new Position(1, 18),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  const [res1, res2] = await Promise.all([req1Promise, req2Promise]);
  assert.strictEqual(serverRequests.length, 1, "type-ahead should coalesce onto single in-flight HTTP request");
  assert(Array.isArray(res1));
  assert.strictEqual(res2.length, 1, "coalesced type-ahead caller should receive post-processed completion");
  assert.strictEqual(res2[0].insertText, "ute(a, b);");
  const cachedAfter = cacheMod.cacheGetFastHit(
    settings.model,
    coalesceUri,
    1,
    "  const out = ",
    "\n  return out;\n}\n"
  );
  assert.strictEqual(cachedAfter && cachedAfter.text, "compute(a, b);");

  // Empty-paren trigger bails when activeTextEditor is a different editor
  resetHarness({ enabled: true, triggerOnExplicit: true });
  const edParen = new FakeEditor(new FakeDocument("fn()", "typescript"), new Selection(new Position(0, 3), new Position(0, 3)));
  const edOther = new FakeEditor(new FakeDocument("other()", "typescript"), new Selection(new Position(0, 0), new Position(0, 0)));
  mockVscode.window.activeTextEditor = edOther;
  for (const fn of selectionListeners) fn({ textEditor: edParen });
  await sleep(230);
  assert.strictEqual(executedCommands.length, 0, "mismatched activeTextEditor must suppress empty-paren trigger");
});

test("PF-21", "Gate 2 Challenger regressions: forward type-ahead coalescing/cache isolation, Allman/lifetime/digit-sep/multiline-closing entry-point parity, and 10+ helper classes before App.main", async () => {
  const { containsEntryPointMainDecl } = scopePlannerMod;

  // 1. Forward type-ahead coalescing / cache isolation
  resetHarness({ debounceMs: 5, multiLineMode: "auto" });
  const coalUri = "file:///pf21-coalesce.java";
  const coalDoc = new FakeDocument(
    "class App {\n  int helper() {\n    \n  }\n}",
    "java",
    { uriStr: coalUri }
  );
  enqueueHandlers(async (req, res) => {
    await sleep(50);
    await makeFimSSE(["return 42"])(req, res);
  });
  const req1Promise = capturedInlineProvider.provideInlineCompletionItems(
    coalDoc,
    new Position(2, 4),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  await sleep(20);
  // User types "ret" while evaluateFIM is in flight
  coalDoc._setText("class App {\n  int helper() {\n    ret\n  }\n}");
  const req2Promise = capturedInlineProvider.provideInlineCompletionItems(
    coalDoc,
    new Position(2, 7),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  const [res1, res2] = await Promise.all([req1Promise, req2Promise]);
  assert.strictEqual(serverRequests.length, 1, "coalescing must keep total HTTP requests at 1");
  assert(Array.isArray(res1));
  assert.strictEqual(res2.length, 1, "coalesced req2 must receive remainder");
  assert.strictEqual(res2[0].insertText, "urn 42");

  const sufHead = "\n  }\n}";
  const exactPreCache = cacheMod.cacheGetFastHit(settings.model, coalUri, 2, "    ", sufHead);
  assert(exactPreCache && exactPreCache.isExactLine, "cache must retain exact-line entry under original prefix '    '");
  assert.strictEqual(exactPreCache.text, "return 42", "cache under '    ' must store 'return 42', not 'urn 42'");

  const slidingPostCache = cacheMod.cacheGetFastHit(settings.model, coalUri, 2, "    ret", sufHead);
  assert.strictEqual(slidingPostCache && slidingPostCache.text, "urn 42");
  assert.strictEqual(slidingPostCache && slidingPostCache.isExactLine, false);

  // 2. containsEntryPointMainDecl boundary parity (Allman brace, Rust lifetime, C++ digit sep, multiline closing lines)
  assert.strictEqual(
    containsEntryPointMainDecl("} public static void main(String[] args)", "java"),
    true
  );
  assert.strictEqual(
    containsEntryPointMainDecl("fn foo<'a>() {} fn main() {}", "rust"),
    true
  );
  assert.strictEqual(
    containsEntryPointMainDecl("int x = 1'000; int main() {}", "cpp"),
    true
  );
  assert.strictEqual(
    containsEntryPointMainDecl('const char* s = R"(\nhello\n)"; int main() {}', "cpp"),
    true
  );
  assert.strictEqual(
    containsEntryPointMainDecl('class A {\n  String s = """\nhello\n"""; public static void main(String[] args) {}\n}', "java"),
    true
  );
  assert.strictEqual(
    containsEntryPointMainDecl('class A { String s = """hello "world"""; public static void main(String[] args) {} }', "java"),
    true
  );
  assert.strictEqual(
    containsEntryPointMainDecl('let s = r#"\nhello\n"#; fn main() {}', "rust"),
    true
  );
  assert.strictEqual(
    containsEntryPointMainDecl('let s = r#" " // "#; fn main() {}', "rust"),
    true
  );
  assert.strictEqual(
    containsEntryPointMainDecl('string s = @"\nhello\n"; static void Main() {}', "csharp"),
    true
  );

  // 3. 10+ helper classes before App.main after a 30-method First class
  resetHarness({ multiLine: true, multiLineMode: "auto", wholeFileMaxChars: 500, maxPrefixChars: 4000, maxSuffixChars: 200 });
  const firstMethods = Array.from({ length: 30 }, (_, idx) =>
    `    public int firstMethod${idx + 1}(int x) {\n        return x + ${idx + 1};\n    }`
  ).join("\n");
  const helperClasses = Array.from({ length: 10 }, (_, idx) =>
    `class Helper${idx} {\n    void h${idx}() {}\n}`
  ).join("\n\n");
  const multiClassSrc = [
    "package com.acme;",
    "import java.util.List;",
    "",
    "public class First {",
    firstMethods,
    "}",
    "",
    helperClasses,
    "",
    "class App {",
    "    public static void main(String[] args) {",
    '        System.out.println("app");',
    "    }",
    "}",
    "",
  ].join("\n");
  assert(multiClassSrc.length > 500);
  const multiClassDoc = new FakeDocument(multiClassSrc, "java");
  const cursorLine = multiClassSrc.split("\n").findIndex((l) => l.includes("return x + 15;"));
  const fimPayload = contextMod.buildFIM(multiClassDoc, new Position(cursorLine, 8), {
    wholeFileMaxChars: 500,
    maxPrefixChars: 4000,
    maxSuffixChars: 200,
  });
  const outlineHeader = fimPayload.prompt.split("\n").find((l) => l.startsWith("// 符号:")) || "";
  assert(outlineHeader.includes("App"), `expected class App in outline header, got ${JSON.stringify(outlineHeader)}`);
  assert(outlineHeader.includes("void main("), `expected void main( in outline header, got ${JSON.stringify(outlineHeader)}`);
});

async function main() {
  let exitCode = 0;
  try {
    await startServer();
    let passed = 0;
    let failed = 0;
    for (const c of cases) {
      const t0 = Date.now();
      try {
        await c.fn();
        passed++;
        console.log(`  [PASS] ${c.id} ${c.name} (${Date.now() - t0}ms)`);
      } catch (err) {
        failed++;
        console.log(`  [FAIL] ${c.id} ${c.name} (${Date.now() - t0}ms)\n         -> ${err && err.stack ? err.stack : err}`);
      }
    }
    console.log(`\nTOTAL: ${passed} PASSED, ${failed} FAILED (out of ${cases.length} cases)`);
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
