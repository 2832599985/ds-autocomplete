// Unit & regression tests for VS Code extension P1/P2 bug fixes and IDEA parity improvements
// Run: node test/parity-fixes-test.js

"use strict";

const assert = require("assert");
const http = require("http");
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
