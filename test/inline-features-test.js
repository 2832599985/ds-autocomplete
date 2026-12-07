// Inline Features Deterministic & javac Verification Suite for ds-autocomplete
// Run: node test/inline-features-test.js
//
// Exercises the REAL extension.js commands, selection hint decorations, hover
// links, CodeActionProvider, and code-preservation guard against a REAL local
// http.createServer mock (real TCP + SSE). Only `vscode` is mocked.
//
// Suites:
//   1. package.json Schema & Contributions
//   2. Selection Hint Decoration, Hover Links & CodeActionProvider
//   3. Feature 1 — Selection Inline Edit
//   4. Feature 2 — Context Menu Comment Generation & Code-Preservation Guard
//   5. Batch JDK 21 javac Compilation Verification
//   6. Viewport-Centered Hint, Hover & Clean Javadoc Tag Stripping
//   7. Plain-Text UI, 5 Thinking Tiers & Switchers

const assert = require("assert");
const http = require("http");
const Module = require("module");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const PKG_PATH = path.join(ROOT, "package.json");
const JAVAC = process.env.JAVAC || process.env.JAVAC_EXE || (process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, "bin", process.platform === "win32" ? "javac.exe" : "javac") : "javac");

// ── Settings (package.json defaults) ────────────────────────────────────────
const defaultSettings = {
  apiKey: "test-inline-key",
  model: "deepseek-v4-flash",
  apiBase: "http://127.0.0.1:0/beta/completions",
  maxTokens: 200,
  temperature: 0,
  debounceMs: 20,
  requestTimeoutMs: 5000,
  multiLine: true,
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
  commentToCode: false,
  chatThinking: "fast",
  chatMaxTokens: 0,
  chainedTab: false,
  wholeFileMaxChars: 24000,
  selectionHint: true,
};
let settings = { ...defaultSettings };
let serverBaseUrl = "";
function resetSettings(overrides = {}) {
  settings = { ...defaultSettings, apiBase: serverBaseUrl + "/beta/completions", ...overrides };
}

// ── VSCode Primitives & LF/CRLF-accurate FakeDocument / FakeEditor ──────────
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
    this.isEmpty = this.start.line === this.end.line && this.start.character === this.end.character;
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
  constructor(text, lang = "java", opts = {}) {
    this.languageId = lang;
    this.eol = opts.crlf || text.includes("\r\n") ? "\r\n" : "\n";
    const id = ++_docSeq;
    const extMap = { java: "java", python: "py", typescript: "ts", javascript: "js", go: "go", markdown: "md", sql: "sql", lua: "lua", html: "html", rust: "rs", csharp: "cs" };
    const ext = extMap[lang] || "txt";
    const base = opts.name || `Test${id}.${ext}`;
    const scheme = opts.scheme || "file";
    const fsPath = scheme === "file" ? `/workspace/c${id}/${base}` : `/${base}`;
    const uriStr = `${scheme}://${fsPath}`;
    this.uri = { scheme, fsPath, toString: () => uriStr };
    this.version = 0;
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
    this.decorationLog = [];
    this.editCalls = 0;
    this.rejectNextEdit = false;
  }
  setDecorations(decoType, items) {
    this._decorations.set(decoType, items);
    this.decorationLog.push({ decoType, items, ts: Date.now() });
  }
  revealRange() {}
  async edit(callback) {
    this.editCalls++;
    if (this.rejectNextEdit) {
      this.rejectNextEdit = false;
      return false;
    }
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

// ── Captured extension-host state & programmable UI mocks ───────────────────
let capturedInlineProvider = null;
let capturedCodeActionRegs = [];
let capturedHoverRegs = [];
const commandHandlers = {};
let selectionListeners = [];
let activeEditorListeners = [];
let visibleRangesListeners = [];
let configListeners = [];
let docChangeListeners = [];

let createdDecorations = [];
let statusBarText = "";
let statusBarTooltip = "";
let statusBarInstances = [];
let infoMessages = [];
let warningMessages = [];
let queuedInfoResponse = undefined;
let queuedWarningResponse = undefined;
let writableSchemes = { file: true, untitled: true };

// QuickPick / InputBox / Progress controls
let quickPickHandler = null;
let quickPickCreatedCount = 0;
let lastQuickPick = null;
let showQuickPickHandler = null;
let showQuickPickCalls = [];
let inputBoxHandler = null;
let inputBoxCalls = [];
let progressCalls = [];
let nextProgressHook = null;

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

function createFakeQuickPick() {
  quickPickCreatedCount++;
  const changeValueCbs = [];
  const acceptCbs = [];
  const hideCbs = [];
  const qp = {
    title: "",
    placeholder: "",
    ignoreFocusOut: false,
    items: [],
    selectedItems: [],
    activeItems: [],
    value: "",
    shown: false,
    hidden: false,
    disposed: false,
    onDidChangeValue: (fn) => { changeValueCbs.push(fn); return { dispose() {} }; },
    onDidAccept: (fn) => { acceptCbs.push(fn); return { dispose() {} }; },
    onDidHide: (fn) => { hideCbs.push(fn); return { dispose() {} }; },
    show: () => {
      qp.shown = true;
      if (quickPickHandler) {
        queueMicrotask(() => quickPickHandler(qp, { changeValueCbs, acceptCbs, hideCbs }));
      }
    },
    hide: () => { qp.hidden = true; },
    dispose: () => { qp.disposed = true; },
    _type: (val) => {
      qp.value = val;
      for (const fn of changeValueCbs) fn(val);
    },
    _accept: () => {
      for (const fn of acceptCbs) fn();
    },
    _cancel: () => {
      for (const fn of hideCbs) fn();
    },
  };
  lastQuickPick = qp;
  return qp;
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
    fs: {
      isWritableFileSystem: (scheme) => (scheme in writableSchemes ? writableSchemes[scheme] : true),
    },
  },
  languages: {
    registerInlineCompletionItemProvider: (sel, provider) => {
      capturedInlineProvider = provider;
      return { dispose() {} };
    },
    registerCodeActionsProvider: (sel, provider, metadata) => {
      capturedCodeActionRegs.push({ sel, provider, metadata });
      return { dispose() {} };
    },
    registerHoverProvider: (sel, provider) => {
      capturedHoverRegs.push({ sel, provider });
      return { dispose() {} };
    },
  },
  window: {
    createStatusBarItem: () => {
      const sb = {
        disposed: false,
        show() {},
        dispose() { this.disposed = true; },
        set text(v) { statusBarText = v; },
        get text() { return statusBarText; },
        set command(v) {},
        set tooltip(v) { statusBarTooltip = v; },
        get tooltip() { return statusBarTooltip; },
      };
      statusBarInstances.push(sb);
      return sb;
    },
    createTextEditorDecorationType: (options) => {
      const dec = {
        id: createdDecorations.length + 1,
        options,
        disposed: false,
        dispose() { this.disposed = true; },
      };
      createdDecorations.push(dec);
      return dec;
    },
    createQuickPick: createFakeQuickPick,
    showInputBox: async (opts) => {
      inputBoxCalls.push(opts);
      return inputBoxHandler ? inputBoxHandler(opts) : undefined;
    },
    withProgress: async (opts, task) => {
      const token = makeCancelToken();
      progressCalls.push({ opts, token });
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
      const res = typeof queuedInfoResponse === "function" ? queuedInfoResponse(msg, items) : queuedInfoResponse;
      queuedInfoResponse = undefined;
      return res;
    },
    showWarningMessage: async (msg, ...items) => {
      warningMessages.push({ msg, items });
      const res = typeof queuedWarningResponse === "function" ? queuedWarningResponse(msg, items) : queuedWarningResponse;
      queuedWarningResponse = undefined;
      return res;
    },
    activeTextEditor: null,
    visibleTextEditors: [],
    onDidChangeTextEditorSelection: (fn) => { selectionListeners.push(fn); return { dispose() {} }; },
    onDidChangeActiveTextEditor: (fn) => { activeEditorListeners.push(fn); return { dispose() {} }; },
    onDidChangeTextEditorVisibleRanges: (fn) => { visibleRangesListeners.push(fn); return { dispose() {} }; },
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
const ext = origRequire.call(module, path.join(ROOT, "extension.js"));

// ── Real HTTP Mock Server ───────────────────────────────────────────────────
let server = null;
let serverRequests = [];
let handlerQueue = [];

function resetServer() {
  serverRequests = [];
  handlerQueue = [];
}
function enqueueHandlers(...fns) {
  handlerQueue.push(...fns);
}
function sseChatPayload(text) {
  return JSON.stringify({ choices: [{ delta: { content: text } }] });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeChatSSE(chunks, opts = {}) {
  return async (req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
    if (res.socket) res.socket.setNoDelay(true);
    let closed = false;
    res.on("close", () => { closed = true; });
    res.on("error", () => { closed = true; });
    for (const c of chunks) {
      if (closed || res.destroyed || res.writableEnded) return;
      if (opts.beforeChunk) await opts.beforeChunk(c, req, res);
      if (closed || res.destroyed || res.writableEnded) return;
      res.write(`data: ${sseChatPayload(c)}\n\n`);
      if (opts.chunkDelayMs) await sleep(opts.chunkDelayMs);
    }
    if (!closed && !res.writableEnded && !res.destroyed) {
      res.write("data: [DONE]\n\n");
      res.end();
    }
  };
}

function makeErrorHandler(statusCode, message) {
  return async (_req, res) => {
    res.writeHead(statusCode, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message } }));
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
        serverRequests.push({ method: req.method, url: req.url, headers: req.headers, rawBody, jsonBody });
        const fn = handlerQueue.shift();
        if (!fn) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "No mock handler configured" } }));
          return;
        }
        try {
          await fn(req, res);
        } catch (err) {
          if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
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

// ── Test harness helpers ────────────────────────────────────────────────────
function activateExtension() {
  capturedInlineProvider = null;
  capturedCodeActionRegs = [];
  capturedHoverRegs = [];
  selectionListeners = [];
  activeEditorListeners = [];
  visibleRangesListeners = [];
  configListeners = [];
  docChangeListeners = [];
  createdDecorations = [];
  statusBarInstances = [];
  ext.activate({ subscriptions: [], globalState: { get: () => undefined, update: async () => {} } });
}

function resetUiState() {
  resetSettings();
  resetServer();
  infoMessages = [];
  warningMessages = [];
  queuedInfoResponse = undefined;
  queuedWarningResponse = undefined;
  writableSchemes = { file: true, untitled: true };
  quickPickHandler = null;
  quickPickCreatedCount = 0;
  lastQuickPick = null;
  showQuickPickHandler = null;
  showQuickPickCalls = [];
  inputBoxHandler = null;
  inputBoxCalls = [];
  progressCalls = [];
  nextProgressHook = null;
  mockVscode.window.createQuickPick = createFakeQuickPick;
  mockVscode.window.activeTextEditor = null;
  mockVscode.window.visibleTextEditors = [];
}

function setActiveEditor(editor, visible = null) {
  mockVscode.window.activeTextEditor = editor;
  mockVscode.window.visibleTextEditors = visible || (editor ? [editor] : []);
}

function fireSelectionChange(editor) {
  for (const fn of selectionListeners) fn({ textEditor: editor, selections: [editor.selection] });
}

function fireActiveEditorChange(editor) {
  setActiveEditor(editor, mockVscode.window.visibleTextEditors.length ? mockVscode.window.visibleTextEditors : (editor ? [editor] : []));
  for (const fn of activeEditorListeners) fn(editor);
}

function fireVisibleRangesChange(editor) {
  for (const fn of visibleRangesListeners) {
    fn({ textEditor: editor, visibleRanges: editor.visibleRanges || [] });
  }
}

function fireConfigChange(...keys) {
  const e = { affectsConfiguration: (k) => keys.includes(k) };
  for (const fn of configListeners) fn(e);
}

function getSelectionHintDeco() {
  return createdDecorations.find((d) => !d.disposed && d.options && d.options.after);
}

function getFlashDeco() {
  return createdDecorations.find((d) => !d.disposed && d.options && d.options.backgroundColor);
}

const cases = [];
function test(suite, id, name, fn) {
  cases.push({ suite, id, name, fn });
}

// ════════════════════════════════════════════════════════════════════════════
// SUITE 1: package.json Schema & Contributions (14 cases)
// ════════════════════════════════════════════════════════════════════════════
const S1 = "1. package.json Schema & Contributions";
let pkgJson = null;
function loadPkg() {
  if (!pkgJson) pkgJson = JSON.parse(fs.readFileSync(PKG_PATH, "utf8"));
  return pkgJson;
}

test(S1, "S1-01", "package.json parses cleanly with main=./extension.js and onStartupFinished", () => {
  const pkg = loadPkg();
  assert.strictEqual(pkg.main, "./extension.js");
  assert(Array.isArray(pkg.activationEvents) && pkg.activationEvents.includes("onStartupFinished"));
});

test(S1, "S1-02", "dsAutocomplete.selectionHint setting has type=boolean and default=true", () => {
  const prop = loadPkg().contributes.configuration.properties["dsAutocomplete.selectionHint"];
  assert(prop, "missing dsAutocomplete.selectionHint");
  assert.strictEqual(prop.type, "boolean");
  assert.strictEqual(prop.default, true);
  assert(typeof prop.description === "string" && prop.description.trim().length > 0);
});

for (const [idx, cmdId] of [
  ["S1-03", "dsAutocomplete.inlineEdit"],
  ["S1-04", "dsAutocomplete.inlineEditOptimize"],
  ["S1-05", "dsAutocomplete.inlineEditFixBugs"],
  ["S1-06", "dsAutocomplete.generateComments"],
  ["S1-07", "dsAutocomplete.generateFileComments"],
]) {
  test(S1, idx, `contributes.commands includes ${cmdId}`, () => {
    const cmds = loadPkg().contributes.commands;
    const found = cmds.find((c) => c.command === cmdId);
    assert(found, `missing command ${cmdId}`);
    assert(typeof found.title === "string" && found.title.trim().length > 0);
  });
}

test(S1, "S1-08", "contributes.commands has no duplicate command IDs", () => {
  const cmds = loadPkg().contributes.commands.map((c) => c.command);
  assert.strictEqual(new Set(cmds).size, cmds.length);
});

test(S1, "S1-09", "inlineEdit keybinding uses ctrl+alt+k (win/linux) and cmd+alt+k (mac)", () => {
  const kb = loadPkg().contributes.keybindings.find((k) => k.command === "dsAutocomplete.inlineEdit");
  assert(kb, "missing keybinding for dsAutocomplete.inlineEdit");
  assert.strictEqual(kb.key, "ctrl+alt+k");
  assert.strictEqual(kb.mac, "cmd+alt+k");
});

test(S1, "S1-10", "inlineEdit keybinding when-clause requires editorTextFocus && editorHasSelection && !editorReadonly", () => {
  const kb = loadPkg().contributes.keybindings.find((k) => k.command === "dsAutocomplete.inlineEdit");
  assert(kb);
  assert.strictEqual(kb.when, "editorTextFocus && editorHasSelection && !editorReadonly");
});

test(S1, "S1-11", "menus['editor/context'] enables inlineEdit on non-empty non-readonly selection", () => {
  const menu = loadPkg().contributes.menus["editor/context"];
  const item = menu.find((m) => m.command === "dsAutocomplete.inlineEdit");
  assert(item, "missing editor/context item for inlineEdit");
  assert.strictEqual(item.when, "editorHasSelection && !editorReadonly");
});

test(S1, "S1-12", "menus['editor/context'] enables generateComments on non-empty non-readonly selection", () => {
  const menu = loadPkg().contributes.menus["editor/context"];
  const item = menu.find((m) => m.command === "dsAutocomplete.generateComments");
  assert(item, "missing editor/context item for generateComments");
  assert.strictEqual(item.when, "editorHasSelection && !editorReadonly");
});

test(S1, "S1-13", "menus['editor/context'] enables generateFileComments only when !editorHasSelection && !editorReadonly", () => {
  const menu = loadPkg().contributes.menus["editor/context"];
  const item = menu.find((m) => m.command === "dsAutocomplete.generateFileComments");
  assert(item, "missing editor/context item for generateFileComments");
  assert.strictEqual(item.when, "!editorHasSelection && !editorReadonly");
});

test(S1, "S1-14", "every keybinding and context menu command exists in contributes.commands", () => {
  const pkg = loadPkg();
  const cmdSet = new Set(pkg.contributes.commands.map((c) => c.command));
  for (const kb of pkg.contributes.keybindings) {
    assert(cmdSet.has(kb.command), `keybinding references unknown command ${kb.command}`);
  }
  for (const m of pkg.contributes.menus["editor/context"]) {
    assert(cmdSet.has(m.command), `menu references unknown command ${m.command}`);
  }
});

test(S1, "S1-15", "menus['editor/context'] groups all items contiguously in dedicated 1_dsAutocomplete group", () => {
  const menu = loadPkg().contributes.menus["editor/context"];
  assert(menu.length >= 3);
  for (const item of menu) {
    assert(
      typeof item.group === "string" && item.group.startsWith("1_dsAutocomplete@"),
      `expected dedicated group 1_dsAutocomplete@*, got ${item.command}: ${item.group}`
    );
    assert(!item.group.startsWith("1_modification"), `must not share built-in 1_modification group: ${item.command}`);
  }
  const inlineItem = menu.find((m) => m.command === "dsAutocomplete.inlineEdit");
  const commentItem = menu.find((m) => m.command === "dsAutocomplete.generateComments");
  const fileCommentItem = menu.find((m) => m.command === "dsAutocomplete.generateFileComments");
  assert.strictEqual(inlineItem.group, "1_dsAutocomplete@1");
  assert.strictEqual(commentItem.group, "1_dsAutocomplete@2");
  assert.strictEqual(fileCommentItem.group, "1_dsAutocomplete@1");
});

// ════════════════════════════════════════════════════════════════════════════
// SUITE 2: Selection Hint Decoration, Hover Links & CodeActionProvider (20 cases)
// ════════════════════════════════════════════════════════════════════════════
const S2 = "2. Selection Hint, Hover Links & CodeActions";

test(S2, "S2-01", "non-empty selection does NOT show hint before 150ms debounce", async () => {
  resetUiState();
  const doc = new FakeDocument("int a = 1;\nint b = 2;", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 9)));
  setActiveEditor(ed);
  fireSelectionChange(ed);
  await sleep(45);
  assert.strictEqual(ed.decorationLog.length, 0, "hint should not render before 150ms debounce");
});

test(S2, "S2-02", "non-empty selection displays inline hint after ~150ms debounce", async () => {
  resetUiState();
  const doc = new FakeDocument("int a = 1;\nint b = 2;", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 9)));
  setActiveEditor(ed);
  fireSelectionChange(ed);
  await sleep(190);
  const deco = getSelectionHintDeco();
  assert(deco, "selection hint DecorationType was not created");
  const applied = ed._decorations.get(deco);
  assert(applied && applied.length === 1, "expected 1 decoration item after debounce");
  assert(applied[0].renderOptions.after.contentText.includes("Ctrl+Alt+K"));
  assert(applied[0].renderOptions.after.contentText.includes("生成注释"));
});

test(S2, "S2-03", "selection hint DecorationType uses ThemeColor('editorCodeLens.foreground') and italic after style", async () => {
  resetUiState();
  const doc = new FakeDocument("let x = 1;", "javascript");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 5)));
  setActiveEditor(ed);
  fireSelectionChange(ed);
  await sleep(180);
  const deco = getSelectionHintDeco();
  assert(deco);
  assert.strictEqual(deco.options.isWholeLine, false);
  assert(deco.options.after.color instanceof ThemeColor);
  assert.strictEqual(deco.options.after.color.id, "editorCodeLens.foreground");
  assert.strictEqual(deco.options.after.fontStyle, "italic");
});

test(S2, "S2-04", "single hover source: decoration omits duplicate hoverMessage while HoverProvider returns trusted MarkdownString with all 4 command links", async () => {
  resetUiState();
  const doc = new FakeDocument("def f():\n    return 1", "python");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(1, 12)));
  setActiveEditor(ed);
  fireSelectionChange(ed);
  await sleep(180);
  const deco = getSelectionHintDeco();
  const item = ed._decorations.get(deco)[0];
  assert.strictEqual(item.hoverMessage, undefined, "decoration must omit hoverMessage when HoverProvider is active");
  assert(capturedHoverRegs.length >= 1, "expected HoverProvider registration");
  const hover = capturedHoverRegs[0].provider.provideHover(doc, item.range.start);
  assert(hover instanceof Hover);
  const md = hover.contents[0];
  assert(md instanceof MarkdownString);
  assert.strictEqual(md.isTrusted, true);
  for (const cmd of [
    "command:dsAutocomplete.inlineEdit",
    "command:dsAutocomplete.inlineEditOptimize",
    "command:dsAutocomplete.inlineEditFixBugs",
    "command:dsAutocomplete.generateComments",
  ]) {
    assert(md.value.includes(cmd), `missing hover link for ${cmd}`);
  }
});

test(S2, "S2-05", "selection hint range anchors at end-of-line of active selection line", async () => {
  resetUiState();
  const doc = new FakeDocument("line zero\nline one longer\nline two", "javascript");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 2), new Position(1, 5)));
  setActiveEditor(ed);
  fireSelectionChange(ed);
  await sleep(180);
  const deco = getSelectionHintDeco();
  const r = ed._decorations.get(deco)[0].range;
  assert.strictEqual(r.start.line, 1);
  assert.strictEqual(r.start.character, "line one longer".length);
  assert.strictEqual(r.end.line, 1);
  assert.strictEqual(r.end.character, "line one longer".length);
});

test(S2, "S2-06", "triple-click selection (end.character===0) clamps hint onto last selected line", async () => {
  resetUiState();
  const doc = new FakeDocument("first\nsecond line\nthird", "javascript");
  const ed = new FakeEditor(doc, new Selection(new Position(1, 0), new Position(2, 0)));
  setActiveEditor(ed);
  fireSelectionChange(ed);
  await sleep(180);
  const deco = getSelectionHintDeco();
  const r = ed._decorations.get(deco)[0].range;
  assert.strictEqual(r.start.line, 1, "hint should clamp to line 1 instead of empty end line 2");
  assert.strictEqual(r.start.character, "second line".length);
});

test(S2, "S2-07", "reverse selection (anchor after active, without start/end fields) displays hint properly", async () => {
  resetUiState();
  const doc = new FakeDocument("const alpha = 1;\nconst beta = 2;", "javascript");
  const rawSel = { anchor: new Position(1, 10), active: new Position(0, 6), isEmpty: false };
  const ed = new FakeEditor(doc, rawSel);
  setActiveEditor(ed);
  fireSelectionChange(ed);
  await sleep(180);
  const deco = getSelectionHintDeco();
  const items = ed._decorations.get(deco);
  assert(items && items.length === 1);
  assert.strictEqual(items[0].range.start.line, 0);
});

test(S2, "S2-08", "rapid selection updates debounce so only the final selection applies", async () => {
  resetUiState();
  const doc = new FakeDocument("aaa\nbbb\nccc", "javascript");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 3)));
  setActiveEditor(ed);
  fireSelectionChange(ed);
  await sleep(70);
  ed.selection = new Selection(new Position(2, 0), new Position(2, 3));
  fireSelectionChange(ed);
  await sleep(180);
  const deco = getSelectionHintDeco();
  assert.strictEqual(ed.decorationLog.length, 1);
  assert.strictEqual(ed._decorations.get(deco)[0].range.start.line, 2);
});

test(S2, "S2-09", "clearing selection immediately clears hint decoration and cancels pending timer", async () => {
  resetUiState();
  const doc = new FakeDocument("int x = 10;", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 10)));
  setActiveEditor(ed);
  fireSelectionChange(ed);
  await sleep(180);
  const deco = getSelectionHintDeco();
  assert.strictEqual(ed._decorations.get(deco).length, 1);

  ed.selection = new Selection(new Position(0, 3), new Position(0, 3));
  fireSelectionChange(ed);
  assert.strictEqual(ed._decorations.get(deco).length, 0, "hint must clear immediately on empty selection");

  // Pending timer cancellation check
  ed.selection = new Selection(new Position(0, 0), new Position(0, 5));
  fireSelectionChange(ed);
  await sleep(40);
  ed.selection = new Selection(new Position(0, 0), new Position(0, 0));
  fireSelectionChange(ed);
  await sleep(170);
  assert.strictEqual(ed._decorations.get(deco).length, 0);
});

test(S2, "S2-10", "switching activeTextEditor immediately clears hint on previous editor", async () => {
  resetUiState();
  const doc1 = new FakeDocument("int a = 1;", "java");
  const doc2 = new FakeDocument("int b = 2;", "java");
  const ed1 = new FakeEditor(doc1, new Selection(new Position(0, 0), new Position(0, 9)));
  const ed2 = new FakeEditor(doc2, new Selection(new Position(0, 0), new Position(0, 0)));
  setActiveEditor(ed1, [ed1, ed2]);
  fireSelectionChange(ed1);
  await sleep(180);
  const deco = getSelectionHintDeco();
  assert.strictEqual(ed1._decorations.get(deco).length, 1);

  fireActiveEditorChange(ed2);
  assert.strictEqual(ed1._decorations.get(deco).length, 0, "previous editor hint must clear immediately");
  await sleep(180);
  assert.strictEqual(ed2._decorations.get(deco) ? ed2._decorations.get(deco).length : 0, 0);
});

test(S2, "S2-11", "readonly document (document.isReadonly or editor.readOnly) suppresses and clears hint", async () => {
  resetUiState();
  const doc = new FakeDocument("int a = 1;", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 9)));
  setActiveEditor(ed);
  fireSelectionChange(ed);
  await sleep(180);
  const deco = getSelectionHintDeco();
  assert.strictEqual(ed._decorations.get(deco).length, 1);

  doc.isReadonly = true;
  fireSelectionChange(ed);
  assert.strictEqual(ed._decorations.get(deco).length, 0);

  doc.isReadonly = false;
  ed.readOnly = true;
  fireSelectionChange(ed);
  await sleep(180);
  assert.strictEqual(ed._decorations.get(deco).length, 0);
});

test(S2, "S2-12", "non-writable URI scheme (git / output / isWritableFileSystem=false) suppresses hint", async () => {
  resetUiState();
  const gitDoc = new FakeDocument("const x = 1;", "javascript", { scheme: "git" });
  const ed1 = new FakeEditor(gitDoc, new Selection(new Position(0, 0), new Position(0, 10)));
  setActiveEditor(ed1);
  fireSelectionChange(ed1);
  await sleep(180);
  const deco = getSelectionHintDeco();
  assert.strictEqual(ed1._decorations.get(deco) ? ed1._decorations.get(deco).length : 0, 0);

  writableSchemes["memfs"] = false;
  const memDoc = new FakeDocument("const y = 2;", "javascript", { scheme: "memfs" });
  const ed2 = new FakeEditor(memDoc, new Selection(new Position(0, 0), new Position(0, 10)));
  setActiveEditor(ed2);
  fireSelectionChange(ed2);
  await sleep(180);
  assert.strictEqual(ed2._decorations.get(deco) ? ed2._decorations.get(deco).length : 0, 0);
});

test(S2, "S2-13", "disabledLanguage suppresses hint and clears immediately on configuration change", async () => {
  resetUiState();
  const doc = new FakeDocument("const x = 1;", "javascript");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 10)));
  setActiveEditor(ed);
  fireSelectionChange(ed);
  await sleep(180);
  const deco = getSelectionHintDeco();
  assert.strictEqual(ed._decorations.get(deco).length, 1);

  settings.disabledLanguages = ["javascript"];
  fireConfigChange("dsAutocomplete.disabledLanguages");
  assert.strictEqual(ed._decorations.get(deco).length, 0);
});

test(S2, "S2-14", "setting selectionHint=false immediately clears hint and suppresses future hints", async () => {
  resetUiState();
  const doc = new FakeDocument("int x = 1;", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 9)));
  setActiveEditor(ed);
  fireSelectionChange(ed);
  await sleep(180);
  const deco = getSelectionHintDeco();
  assert.strictEqual(ed._decorations.get(deco).length, 1);

  settings.selectionHint = false;
  fireConfigChange("dsAutocomplete.selectionHint");
  assert.strictEqual(ed._decorations.get(deco).length, 0);

  fireSelectionChange(ed);
  await sleep(180);
  assert.strictEqual(ed._decorations.get(deco).length, 0);
});

test(S2, "S2-15", "re-enabling selectionHint=true restores hint for active selection after debounce", async () => {
  resetUiState();
  settings.selectionHint = false;
  const doc = new FakeDocument("int x = 1;", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 9)));
  setActiveEditor(ed);
  settings.selectionHint = true;
  fireConfigChange("dsAutocomplete.selectionHint");
  await sleep(180);
  const deco = getSelectionHintDeco();
  assert(deco && ed._decorations.get(deco).length === 1);
});

test(S2, "S2-16", "registerCodeActionsProvider registers with RefactorRewrite and QuickFix metadata", () => {
  assert(capturedCodeActionRegs.length >= 1, "no CodeActionsProvider registered");
  const reg = capturedCodeActionRegs[0];
  assert(reg.metadata && Array.isArray(reg.metadata.providedCodeActionKinds));
  assert(reg.metadata.providedCodeActionKinds.includes(CodeActionKind.RefactorRewrite));
  assert(reg.metadata.providedCodeActionKinds.includes(CodeActionKind.QuickFix));
});

test(S2, "S2-17", "provideCodeActions returns 4 CodeActions for non-empty selection", () => {
  resetUiState();
  const doc = new FakeDocument("int x = 1 + 2;", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 14)));
  setActiveEditor(ed);
  const provider = capturedCodeActionRegs[0].provider;
  const actions = provider.provideCodeActions(doc, new Range(new Position(0, 0), new Position(0, 14)));
  assert.strictEqual(actions.length, 4);
  for (const a of actions) assert(a instanceof CodeAction);
  const cmds = actions.map((a) => a.command && a.command.command);
  assert.deepStrictEqual(cmds, [
    "dsAutocomplete.inlineEdit",
    "dsAutocomplete.inlineEditOptimize",
    "dsAutocomplete.inlineEditFixBugs",
    "dsAutocomplete.generateComments",
  ]);
  assert.strictEqual(actions[2].kind, CodeActionKind.QuickFix);
  assert.strictEqual(actions[0].kind, CodeActionKind.RefactorRewrite);
});

test(S2, "S2-18", "provideCodeActions returns [] for empty selection or null range", () => {
  resetUiState();
  const doc = new FakeDocument("int x = 1;", "java");
  const provider = capturedCodeActionRegs[0].provider;
  assert.deepStrictEqual(provider.provideCodeActions(doc, new Range(new Position(0, 3), new Position(0, 3))), []);
  assert.deepStrictEqual(provider.provideCodeActions(doc, null), []);
});

test(S2, "S2-19", "provideCodeActions returns [] when readonly or language is disabled", () => {
  resetUiState();
  const doc = new FakeDocument("int x = 1;", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 9)), { readOnly: true });
  setActiveEditor(ed);
  const provider = capturedCodeActionRegs[0].provider;
  assert.deepStrictEqual(provider.provideCodeActions(doc, new Range(new Position(0, 0), new Position(0, 9))), []);

  ed.readOnly = false;
  settings.disabledLanguages = ["java"];
  assert.deepStrictEqual(provider.provideCodeActions(doc, new Range(new Position(0, 0), new Position(0, 9))), []);
});

test(S2, "S2-20", "deactivate() disposes selection/flash decorations and cancels pending timers cleanly", async () => {
  resetUiState();
  const doc = new FakeDocument("int x = 1;", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 9)));
  setActiveEditor(ed);
  // Trigger hint once so decoration is created, then trigger another pending hint and deactivate before 150ms
  fireSelectionChange(ed);
  await sleep(180);
  const deco = getSelectionHintDeco();
  assert(deco && !deco.disposed);
  const logsBefore = ed.decorationLog.length;

  ed.selection = new Selection(new Position(0, 0), new Position(0, 5));
  fireSelectionChange(ed);
  await sleep(20);
  ext.deactivate();
  assert.strictEqual(deco.disposed, true, "selectionHintDecoration must be disposed by deactivate()");
  await sleep(200);
  assert.strictEqual(ed.decorationLog.length, logsBefore, "cancelled hint timer must not fire after deactivate()");

  // Re-activate clean host for remaining suites
  activateExtension();
});

// ════════════════════════════════════════════════════════════════════════════
// SUITE 3: Feature 1 — Selection Inline Edit (28 cases)
// ════════════════════════════════════════════════════════════════════════════
const S3 = "3. Selection Inline Edit";

test(S3, "S3-01", "custom prompt via createQuickPick (onDidChangeValue + onDidAccept) transforms code", async () => {
  resetUiState();
  const doc = new FakeDocument("const sum = a + b;\n", "javascript");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 18)));
  setActiveEditor(ed);
  quickPickHandler = (qp) => {
    assert(qp.items.length === 4, "expected 4 preset QuickPick items");
    qp._type("改为箭头函数");
    assert(qp.items[0]._custom === "改为箭头函数");
    qp._accept();
  };
  enqueueHandlers(makeChatSSE(["const sum = (a, b) => a + b;"]));
  await commandHandlers["dsAutocomplete.inlineEdit"]();
  assert.strictEqual(quickPickCreatedCount, 1);
  assert.strictEqual(serverRequests.length, 1);
  assert.strictEqual(serverRequests[0].url, "/v1/chat/completions");
  assert(serverRequests[0].jsonBody.messages[1].content.includes("改为箭头函数"));
  assert.strictEqual(doc.text, "const sum = (a, b) => a + b;\n");
});

test(S3, "S3-02", "selecting preset item directly from QuickPick uses preset label", async () => {
  resetUiState();
  const doc = new FakeDocument("let x = 1 + 1;\n", "javascript");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 14)));
  setActiveEditor(ed);
  quickPickHandler = (qp) => {
    qp.selectedItems = [qp.items[2]]; // "重构并简化逻辑"
    qp._accept();
  };
  enqueueHandlers(makeChatSSE(["const x = 2;"]));
  await commandHandlers["dsAutocomplete.inlineEdit"]();
  assert(serverRequests[0].jsonBody.messages[1].content.includes("重构并简化逻辑"));
  assert.strictEqual(doc.text, "const x = 2;\n");
});

test(S3, "S3-03", "accepting QuickPick with qp.value set and no _custom selected uses qp.value", async () => {
  resetUiState();
  const doc = new FakeDocument("let a = 1;", "javascript");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 10)));
  setActiveEditor(ed);
  quickPickHandler = (qp) => {
    qp.value = "  转换为 const  ";
    qp.selectedItems = [];
    qp.activeItems = [];
    qp._accept();
  };
  enqueueHandlers(makeChatSSE(["const a = 1;"]));
  await commandHandlers["dsAutocomplete.inlineEdit"]();
  assert(serverRequests[0].jsonBody.messages[1].content.includes("转换为 const"));
  assert.strictEqual(doc.text, "const a = 1;");
});

test(S3, "S3-04", "falls back to showInputBox when createQuickPick is unavailable", async () => {
  resetUiState();
  mockVscode.window.createQuickPick = undefined;
  const doc = new FakeDocument("var x = 1;", "javascript");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 10)));
  setActiveEditor(ed);
  inputBoxHandler = async () => "使用 let";
  enqueueHandlers(makeChatSSE(["let x = 1;"]));
  await commandHandlers["dsAutocomplete.inlineEdit"]();
  assert.strictEqual(inputBoxCalls.length, 1);
  assert.strictEqual(doc.text, "let x = 1;");
});

test(S3, "S3-05", "pressing Escape (QuickPick onDidHide) aborts cleanly with zero API calls", async () => {
  resetUiState();
  const doc = new FakeDocument("int x = 1;", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 10)));
  setActiveEditor(ed);
  quickPickHandler = (qp) => qp._cancel();
  await commandHandlers["dsAutocomplete.inlineEdit"]();
  assert.strictEqual(serverRequests.length, 0);
  assert.strictEqual(ed.editCalls, 0);
  assert.strictEqual(doc.text, "int x = 1;");
  assert.strictEqual(lastQuickPick.disposed, true);
});

test(S3, "S3-06", "showInputBox returning undefined or whitespace aborts without API call", async () => {
  resetUiState();
  mockVscode.window.createQuickPick = undefined;
  const doc = new FakeDocument("int x = 1;", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 10)));
  setActiveEditor(ed);
  inputBoxHandler = async () => "   ";
  await commandHandlers["dsAutocomplete.inlineEdit"]();
  assert.strictEqual(serverRequests.length, 0);
  assert.strictEqual(ed.editCalls, 0);
});

test(S3, "S3-07", "inlineEditOptimize preset command skips QuickPick and sends optimization prompt", async () => {
  resetUiState();
  const doc = new FakeDocument("for (int i = 0; i < n; i++) sum += i;", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 37)));
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["sum += n * (n - 1) / 2;"]));
  await commandHandlers["dsAutocomplete.inlineEditOptimize"]();
  assert.strictEqual(quickPickCreatedCount, 0);
  assert.strictEqual(serverRequests.length, 1);
  assert(serverRequests[0].jsonBody.messages[1].content.includes("优化这段代码"));
  assert.strictEqual(doc.text, "sum += n * (n - 1) / 2;");
});

test(S3, "S3-08", "inlineEditFixBugs preset command skips QuickPick and sends bug-fix prompt", async () => {
  resetUiState();
  const doc = new FakeDocument("if (a == b) return true;", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 24)));
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["if (java.util.Objects.equals(a, b)) return true; // fix NPE & String =="]));
  await commandHandlers["dsAutocomplete.inlineEditFixBugs"]();
  assert.strictEqual(quickPickCreatedCount, 0);
  assert.strictEqual(serverRequests.length, 1);
  assert(serverRequests[0].jsonBody.messages[1].content.includes("Bug"));
  assert(doc.text.includes("Objects.equals"));
});

test(S3, "S3-09", "empty selection shows friendly info message and makes zero API calls", async () => {
  resetUiState();
  const doc = new FakeDocument("int x = 1;", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 4), new Position(0, 4)));
  setActiveEditor(ed);
  await commandHandlers["dsAutocomplete.inlineEdit"]();
  assert.strictEqual(serverRequests.length, 0);
  assert.strictEqual(infoMessages.length, 1);
  assert(infoMessages[0].msg.includes("请先选中"));
});

test(S3, "S3-10", "whitespace-only selection shows friendly info message and makes zero API calls", async () => {
  resetUiState();
  const doc = new FakeDocument("    int x = 1;", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 4)));
  setActiveEditor(ed);
  await commandHandlers["dsAutocomplete.inlineEdit"]();
  assert.strictEqual(serverRequests.length, 0);
  assert.strictEqual(infoMessages.length, 1);
  assert(infoMessages[0].msg.includes("请先选中"));
});

test(S3, "S3-11", "no active editor or readonly editor aborts with info message and zero API calls", async () => {
  resetUiState();
  await commandHandlers["dsAutocomplete.inlineEdit"]();
  assert.strictEqual(infoMessages.length, 1);
  assert.strictEqual(serverRequests.length, 0);

  const doc = new FakeDocument("int x = 1;", "java", { isReadonly: true });
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 9)));
  setActiveEditor(ed);
  await commandHandlers["dsAutocomplete.inlineEdit"]();
  assert.strictEqual(infoMessages.length, 2);
  assert(infoMessages[1].msg.includes("只读"));
  assert.strictEqual(serverRequests.length, 0);
});

test(S3, "S3-12", "missing apiKey warns user and makes zero API calls", async () => {
  resetUiState();
  settings.apiKey = "";
  const doc = new FakeDocument("int x = 1;", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 10)));
  setActiveEditor(ed);
  await commandHandlers["dsAutocomplete.inlineEditOptimize"]();
  assert.strictEqual(serverRequests.length, 0);
  assert.strictEqual(warningMessages.length, 1);
  assert(warningMessages[0].msg.includes("apiKey"));
});

test(S3, "S3-13", "sub-line expression selection replaces exact sub-range without expanding to whole line", async () => {
  resetUiState();
  const src = "    const res = compute(a + b) + offset;\n";
  const startCol = src.indexOf("a + b");
  const endCol = startCol + "a + b".length;
  const doc = new FakeDocument(src, "javascript");
  const ed = new FakeEditor(doc, new Selection(new Position(0, startCol), new Position(0, endCol)));
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["sumPair(a, b)"]));
  await commandHandlers["dsAutocomplete.inlineEdit"]("extract helper");
  const prompt = serverRequests[0].jsonBody.messages[1].content;
  assert(prompt.includes("行内片段替换"));
  assert(prompt.includes("<SELECTED_CODE>\na + b\n</SELECTED_CODE>"));
  assert.strictEqual(doc.text, "    const res = compute(sumPair(a, b)) + offset;\n");
});

test(S3, "S3-14", "sub-line selection with trailing comment preserves trailing code and comment untouched", async () => {
  resetUiState();
  const src = "    let total = oldCalc(x); // preserve me\n";
  const startCol = src.indexOf("let total");
  const endCol = src.indexOf(" // preserve me");
  const doc = new FakeDocument(src, "javascript");
  const ed = new FakeEditor(doc, new Selection(new Position(0, startCol), new Position(0, endCol)));
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["const total = newCalc(x);"]));
  await commandHandlers["dsAutocomplete.inlineEdit"]("use const");
  assert.strictEqual(doc.text, "    const total = newCalc(x); // preserve me\n");
});

test(S3, "S3-15", "single full-line selection (only whitespace outside range) expands cleanly to full line", async () => {
  resetUiState();
  const doc = new FakeDocument("class A {\n    int x = a + b;\n}", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(1, 4), new Position(1, 18)));
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["final int x = Math.addExact(a, b);"]));
  await commandHandlers["dsAutocomplete.inlineEdit"]("safe add");
  assert(serverRequests[0].jsonBody.messages[1].content.includes("代码块替换"));
  assert.strictEqual(doc.text, "class A {\n    final int x = Math.addExact(a, b);\n}");
});

test(S3, "S3-16", "multi-line partial selection expands cleanly to full start and end lines", async () => {
  resetUiState();
  const doc = new FakeDocument("class A {\n    int a = 1;\n    int b = 2;\n    return;\n}", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(1, 8), new Position(2, 9)));
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["int a = 10;\nint b = 20;"]));
  await commandHandlers["dsAutocomplete.inlineEdit"]("multiply by 10");
  assert.strictEqual(doc.text, "class A {\n    int a = 10;\n    int b = 20;\n    return;\n}");
});

test(S3, "S3-17", "triple-click selection (end.character===0) trims trailing newline and does not touch next line", async () => {
  resetUiState();
  const doc = new FakeDocument("    int a = 1;\n    int b = 2;\n    int keep = 3;", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(2, 0)));
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["int a = 100;\nint b = 200;"]));
  await commandHandlers["dsAutocomplete.inlineEdit"]("update a and b");
  const reqText = serverRequests[0].jsonBody.messages[1].content;
  assert(!reqText.includes("int keep = 3;\n</SELECTED_CODE>"));
  assert.strictEqual(doc.text, "    int a = 100;\n    int b = 200;\n    int keep = 3;");
});

test(S3, "S3-18", "2-space block indent is preserved when model strips outer indentation", async () => {
  resetUiState();
  const doc = new FakeDocument("function f() {\n  const a = 1;\n  return a;\n}\n", "javascript");
  const ed = new FakeEditor(doc, new Selection(new Position(1, 2), new Position(2, 11)));
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["const a = 2;\nif (a > 0) {\n  return a;\n}"]));
  await commandHandlers["dsAutocomplete.inlineEdit"]("add check");
  assert.strictEqual(
    doc.text,
    "function f() {\n  const a = 2;\n  if (a > 0) {\n    return a;\n  }\n}\n"
  );
});

test(S3, "S3-19", "4-space block indent is preserved (both plain and leading-comment-before-matched-line)", async () => {
  resetUiState();
  const doc = new FakeDocument("class C {\n    int f() {\n        return 1;\n    }\n}\n", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(1, 0), new Position(3, 5)));
  setActiveEditor(ed);
  // Model returns unindented leading comment + already-indented matched header
  enqueueHandlers(makeChatSSE(["// returns two\n    int f() {\n        return 2;\n    }"]));
  await commandHandlers["dsAutocomplete.inlineEdit"]("return 2");
  assert.strictEqual(
    doc.text,
    "class C {\n    // returns two\n    int f() {\n        return 2;\n    }\n}\n"
  );
});

test(S3, "S3-20", "1-tab block indent is preserved when model strips leading tabs", async () => {
  resetUiState();
  const doc = new FakeDocument("func f() int {\n\tx := 1\n\treturn x\n}\n", "go");
  const ed = new FakeEditor(doc, new Selection(new Position(1, 0), new Position(2, 9)));
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["x := 42\nreturn x"]));
  await commandHandlers["dsAutocomplete.inlineEdit"]("set 42");
  assert.strictEqual(doc.text, "func f() int {\n\tx := 42\n\treturn x\n}\n");
});

test(S3, "S3-21", "double-indented model output (8 spaces vs original 4 spaces) is dedoubled", async () => {
  resetUiState();
  const doc = new FakeDocument("class C {\n    void g() {\n        step();\n    }\n}\n", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(1, 0), new Position(3, 5)));
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["        void g() {\n            step2();\n        }"]));
  await commandHandlers["dsAutocomplete.inlineEdit"]("rename step2");
  assert.strictEqual(doc.text, "class C {\n    void g() {\n        step2();\n    }\n}\n");
});

test(S3, "S3-22", "CRLF document preserves \\r\\n line endings and outer indent", async () => {
  resetUiState();
  const src = "class C {\r\n    int f() {\r\n        return 1;\r\n    }\r\n}\r\n";
  const doc = new FakeDocument(src, "java", { crlf: true });
  const ed = new FakeEditor(doc, new Selection(new Position(1, 0), new Position(3, 5)));
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["int f() {\n    return 9;\n}"]));
  await commandHandlers["dsAutocomplete.inlineEdit"]("return 9");
  assert(!/(?<!\r)\n/.test(doc.text), "found bare LF in CRLF document");
  assert.strictEqual(doc.text, "class C {\r\n    int f() {\r\n        return 9;\r\n    }\r\n}\r\n");
});

test(S3, "S3-23", "multi-method selection with \\n\\n\\n is NOT truncated and request payload has no stop", async () => {
  resetUiState();
  const src = "class M {\n    int a() {\n        return 1;\n    }\n\n\n    int b() {\n        return 2;\n    }\n}\n";
  const doc = new FakeDocument(src, "java");
  const ed = new FakeEditor(doc, new Selection(new Position(1, 0), new Position(8, 5)));
  setActiveEditor(ed);
  const out = "int a() {\n    return 10;\n}\n\n\nint b() {\n    return 20;\n}";
  enqueueHandlers(makeChatSSE(["int a() {\n    return 10;\n}", "\n\n\n", "int b() {\n    return 20;\n}"]));
  await commandHandlers["dsAutocomplete.inlineEditOptimize"]();
  assert.strictEqual(serverRequests.length, 1);
  assert.strictEqual(serverRequests[0].jsonBody.stop, undefined, "inlineEdit must disable stop: ['\\n\\n\\n']");
  assert(doc.text.includes("return 10;"), "first method missing");
  assert(doc.text.includes("return 20;"), "second method truncated at \\n\\n\\n");
});

test(S3, "S3-24", "markdown fence unwrapping and <SELECTED_CODE> tag stripping (outer tags + nested tags inside fence)", async () => {
  resetUiState();
  const doc = new FakeDocument("int x = 1;\n", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 10)));
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["<SELECTED_CODE>\n```java\nint x = 2;\n```\n</SELECTED_CODE>"]));
  await commandHandlers["dsAutocomplete.inlineEdit"]("set 2");
  assert.strictEqual(doc.text, "int x = 2;\n");

  // Also when LLM wraps <SELECTED_CODE> inside a markdown fence
  enqueueHandlers(makeChatSSE(["```java\n<SELECTED_CODE>\nint x = 3;\n</SELECTED_CODE>\n```"]));
  await commandHandlers["dsAutocomplete.inlineEdit"]("set 3");
  assert.strictEqual(doc.text, "int x = 3;\n");
  assert(!doc.text.includes("```"));
  assert(!doc.text.includes("SELECTED_CODE"));
});

test(S3, "S3-25", "DSML tail, <cursor>, and FIM/EOS/EOF tags are stripped cleanly", async () => {
  resetUiState();
  const doc = new FakeDocument("int x = 1;\n", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 10)));
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE([
    "<｜fim▁begin｜>int <cursor>x = 42;</cursor><｜fim▁end｜><｜end▁of▁sentence｜><|endoftext|><｜DSML｜function_calls>junk",
  ]));
  await commandHandlers["dsAutocomplete.inlineEdit"]("set 42");
  assert.strictEqual(doc.text, "int x = 42;\n");
});

test(S3, "S3-26", "progress cancellation aborts in-flight HTTP stream cleanly without editing document", async () => {
  resetUiState();
  const doc = new FakeDocument("int x = 1;\n", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 10)));
  setActiveEditor(ed);
  nextProgressHook = (token) => setTimeout(() => token.cancel(), 30);
  enqueueHandlers(makeChatSSE(["int x = 99;", " // never"], { chunkDelayMs: 120 }));
  await commandHandlers["dsAutocomplete.inlineEditOptimize"]();
  assert.strictEqual(progressCalls.length, 1);
  assert.strictEqual(progressCalls[0].opts.cancellable, true);
  assert.strictEqual(ed.editCalls, 0);
  assert.strictEqual(doc.text, "int x = 1;\n");
});

test(S3, "S3-27", "concurrent document modification aborts replacement safely without overwriting new edits", async () => {
  resetUiState();
  const doc = new FakeDocument("int x = 1;\n", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 10)));
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["int x = 999;"], {
    beforeChunk: async () => {
      // Simulate user editing the selected line while API is streaming
      doc._setText("int x = 777; // user typed\n");
      doc.version++;
    },
  }));
  await commandHandlers["dsAutocomplete.inlineEditOptimize"]();
  assert.strictEqual(ed.editCalls, 0, "edit must be aborted when selection changed concurrently");
  assert.strictEqual(doc.text, "int x = 777; // user typed\n");
  assert.strictEqual(warningMessages.length, 1);
  assert(warningMessages[0].msg.includes("已发生修改"));
});

test(S3, "S3-28", "HTTP 500 error & empty response handle cleanly; applied flash decoration triggers on success", async () => {
  resetUiState();
  const doc = new FakeDocument("int x = 1;\n", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 10)));
  setActiveEditor(ed);
  enqueueHandlers(makeErrorHandler(500, "Internal Server Error"));
  await commandHandlers["dsAutocomplete.inlineEditOptimize"]();
  assert.strictEqual(ed.editCalls, 0);
  assert.strictEqual(doc.text, "int x = 1;\n");
  assert(statusBarText.includes("修改失败"));

  // Empty response
  enqueueHandlers(makeChatSSE(["   \n  "]));
  await commandHandlers["dsAutocomplete.inlineEditOptimize"]();
  assert.strictEqual(ed.editCalls, 0);

  // Success flashes applied range
  enqueueHandlers(makeChatSSE(["int x = 2;"]));
  await commandHandlers["dsAutocomplete.inlineEditOptimize"]();
  assert.strictEqual(doc.text, "int x = 2;\n");
  const flash = getFlashDeco();
  assert(flash && ed._decorations.get(flash).length === 1);
});

// ════════════════════════════════════════════════════════════════════════════
// SUITE 4: Feature 2 — Context Menu Comment Generation & Guard (30 cases)
// ════════════════════════════════════════════════════════════════════════════
const S4 = "4. Comment Generation & Code-Preservation Guard";

test(S4, "S4-01", "generateComments on selection expands to full lines and includes prefix/suffix context", async () => {
  resetUiState();
  const src = "class C {\n    int add(int a, int b) {\n        return a + b;\n    }\n    int other() { return 0; }\n}\n";
  const doc = new FakeDocument(src, "java");
  const ed = new FakeEditor(doc, new Selection(new Position(1, 8), new Position(3, 2)));
  setActiveEditor(ed);
  const commented = "    /** 两数相加 */\n    int add(int a, int b) {\n        // 返回和\n        return a + b;\n    }";
  enqueueHandlers(makeChatSSE([commented]));
  await commandHandlers["dsAutocomplete.generateComments"]();
  assert.strictEqual(serverRequests.length, 1);
  const msg = serverRequests[0].jsonBody.messages[1].content;
  assert(msg.includes("范围: 选中代码块"));
  assert(msg.includes("上文代码"));
  assert(msg.includes("下文代码"));
  assert(doc.text.includes("/** 两数相加 */"));
  assert(doc.text.includes("int other() { return 0; }"));
});

test(S4, "S4-02", "generateComments with triple-click selection (end.character===0) does not touch next line", async () => {
  resetUiState();
  const src = "int a = 1;\nint b = 2;\n";
  const doc = new FakeDocument(src, "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(1, 0)));
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["// 变量 a\nint a = 1;"]));
  await commandHandlers["dsAutocomplete.generateComments"]();
  assert.strictEqual(doc.text, "// 变量 a\nint a = 1;\nint b = 2;\n");
});

test(S4, "S4-03", "generateComments with empty selection delegates to whole-file comment generation", async () => {
  resetUiState();
  const src = "def add(a, b):\n    return a + b\n";
  const doc = new FakeDocument(src, "python");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 0)));
  setActiveEditor(ed);
  const out = 'def add(a, b):\n    """相加"""\n    # 返回结果\n    return a + b\n';
  enqueueHandlers(makeChatSSE([out]));
  await commandHandlers["dsAutocomplete.generateComments"]();
  assert.strictEqual(serverRequests.length, 1);
  assert(serverRequests[0].jsonBody.messages[1].content.includes("范围: 整个文件"));
  assert(doc.text.includes('"""相加"""'));
});

test(S4, "S4-04", "generateFileComments on Java requests Javadoc + // and applies valid comments", async () => {
  resetUiState();
  const src = "public class Calc {\n    public int mul(int a, int b) {\n        return a * b;\n    }\n}\n";
  const doc = new FakeDocument(src, "java");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  const out = "/** 计算器类 */\npublic class Calc {\n    /** 乘法 */\n    public int mul(int a, int b) {\n        // 返回乘积\n        return a * b;\n    }\n}\n";
  enqueueHandlers(makeChatSSE([out]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert(serverRequests[0].jsonBody.messages[1].content.includes("Javadoc"));
  assert.strictEqual(ed.editCalls, 1);
  assert(doc.text.includes("/** 计算器类 */"));
});

test(S4, "S4-05", "generateFileComments on Python requests docstring + # and applies valid comments", async () => {
  resetUiState();
  const src = "def clamp(x, lo, hi):\n    if x < lo:\n        return lo\n    return min(x, hi)\n";
  const doc = new FakeDocument(src, "python");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  const out = '"""数值裁剪模块"""\n\ndef clamp(x, lo, hi):\n    """将 x 限制在 [lo, hi]"""\n    # 下界检查\n    if x < lo:\n        return lo\n    return min(x, hi)\n';
  enqueueHandlers(makeChatSSE([out]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert(serverRequests[0].jsonBody.messages[1].content.includes("docstring"));
  assert.strictEqual(ed.editCalls, 1);
  assert(doc.text.includes('"""数值裁剪模块"""'));
});

test(S4, "S4-06", "generateFileComments on TypeScript requests JSDoc + // and applies valid comments", async () => {
  resetUiState();
  const src = "export interface User { id: number; }\nexport function getId(u: User): number { return u.id; }\n";
  const doc = new FakeDocument(src, "typescript");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  const out = "/** 用户结构 */\nexport interface User { id: number; }\n/** 获取 ID */\nexport function getId(u: User): number {\n  // 返回用户主键\n  return u.id;\n}\n";
  enqueueHandlers(makeChatSSE([out]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert(serverRequests[0].jsonBody.messages[1].content.includes("JSDoc"));
  assert.strictEqual(ed.editCalls, 1);
  assert(doc.text.includes("/** 用户结构 */"));
});

test(S4, "S4-07", "generateFileComments on JavaScript requests JSDoc + // and applies valid comments", async () => {
  resetUiState();
  const src = "export function double(n) {\n  return n * 2;\n}\n";
  const doc = new FakeDocument(src, "javascript");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  const out = "/** 返回两倍值 */\nexport function double(n) {\n  // 乘以 2\n  return n * 2;\n}\n";
  enqueueHandlers(makeChatSSE([out]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert(serverRequests[0].jsonBody.messages[1].content.includes("JSDoc"));
  assert.strictEqual(ed.editCalls, 1);
  assert(doc.text.includes("/** 返回两倍值 */"));
});

test(S4, "S4-08", "generateFileComments on Go requests Go // doc comments and applies valid comments", async () => {
  resetUiState();
  const src = "package mathx\n\nfunc Abs(n int) int {\n\tif n < 0 {\n\t\treturn -n\n\t}\n\treturn n\n}\n";
  const doc = new FakeDocument(src, "go");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  const out = "package mathx\n\n// Abs 返回整数绝对值\nfunc Abs(n int) int {\n\t// 负数取反\n\tif n < 0 {\n\t\treturn -n\n\t}\n\treturn n\n}\n";
  enqueueHandlers(makeChatSSE([out]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert(serverRequests[0].jsonBody.messages[1].content.includes("Go 规范"));
  assert.strictEqual(ed.editCalls, 1);
  assert(doc.text.includes("// Abs 返回整数绝对值"));
});

test(S4, "S4-09", "whole-file with \\n\\n\\n blank lines is NOT truncated and request JSON has no stop", async () => {
  resetUiState();
  const src = "class S {\n    void a() {}\n\n\n    void b() {}\n}\n";
  const doc = new FakeDocument(src, "java");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["class S {\n    // a\n    void a() {}\n\n\n    // b\n    void b() {}\n}\n"]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(serverRequests[0].jsonBody.stop, undefined);
  assert(doc.text.includes("// b"));
  assert(doc.text.includes("void b() {}"));
});

test(S4, "S4-10", "CRLF preservation for whole-file and selection comment generation", async () => {
  resetUiState();
  const src = "class K {\r\n    int v() {\r\n        return 1;\r\n    }\r\n}\r\n";
  const doc = new FakeDocument(src, "java", { crlf: true });
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["/** K */\nclass K {\n    /** v */\n    int v() {\n        return 1;\n    }\n}\n"]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed.editCalls, 1);
  assert(!/(?<!\r)\n/.test(doc.text), "comment output broke CRLF line endings");
  assert(doc.text.includes("/** K */\r\n"));
});

test(S4, "S4-11", "empty or whitespace-only file shows info message and makes zero API calls", async () => {
  resetUiState();
  const doc = new FakeDocument("   \n  \n", "java");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(serverRequests.length, 0);
  assert.strictEqual(infoMessages.length, 1);
  assert(infoMessages[0].msg.includes("文件为空"));
});

test(S4, "S4-12", "generateComments with empty selection on empty file shows info message and makes zero API calls", async () => {
  resetUiState();
  const doc = new FakeDocument("", "python");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  await commandHandlers["dsAutocomplete.generateComments"]();
  assert.strictEqual(serverRequests.length, 0);
  assert.strictEqual(infoMessages.length, 1);
  assert(infoMessages[0].msg.includes("文件为空"));
});

test(S4, "S4-13", "readonly editor and missing apiKey block comment generation with zero API calls", async () => {
  resetUiState();
  const roDoc = new FakeDocument("int x = 1;", "java", { isReadonly: true });
  setActiveEditor(new FakeEditor(roDoc));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(serverRequests.length, 0);
  assert.strictEqual(infoMessages.length, 1);

  resetUiState();
  settings.apiKey = "";
  const doc = new FakeDocument("int x = 1;", "java");
  setActiveEditor(new FakeEditor(doc));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(serverRequests.length, 0);
  assert.strictEqual(warningMessages.length, 1);
});

test(S4, "S4-14", ">30000 char large file asks warning confirmation and cancelling aborts without API call", async () => {
  resetUiState();
  const big = "int x = 1;\n".repeat(2728).slice(0, 30001);
  assert.strictEqual(big.length, 30001);
  const doc = new FakeDocument(big, "java");
  setActiveEditor(new FakeEditor(doc));
  queuedWarningResponse = "取消";
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(warningMessages.length, 1);
  assert(warningMessages[0].msg.includes("30001"));
  assert.strictEqual(serverRequests.length, 0);
});

test(S4, "S4-15", ">30000 char large file choosing '继续生成' proceeds with API call and applies comments", async () => {
  resetUiState();
  const big = "int x = 1;\n".repeat(2728).slice(0, 30001);
  const doc = new FakeDocument(big, "java");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  queuedWarningResponse = "继续生成";
  enqueueHandlers(makeChatSSE(["// large file comment\n" + big]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(warningMessages.length, 1);
  assert.strictEqual(serverRequests.length, 1);
  assert.strictEqual(ed.editCalls, 1);
  assert(doc.text.startsWith("// large file comment\n"));
});

test(S4, "S4-16", "exactly 30000 char file proceeds without triggering >30k warning confirmation", async () => {
  resetUiState();
  const border = "int x = 1;\n".repeat(2728).slice(0, 30000);
  assert.strictEqual(border.length, 30000);
  const doc = new FakeDocument(border, "java");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["// border\n" + border]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(warningMessages.length, 0);
  assert.strictEqual(serverRequests.length, 1);
  assert.strictEqual(ed.editCalls, 1);
});

test(S4, "S4-17", "verifyCodePreserved REJECTS fence-only empty output", async () => {
  resetUiState();
  const src = "int x = 1;\n";
  const doc = new FakeDocument(src, "java");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["```java\n```"]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed.editCalls, 0);
  assert.strictEqual(doc.text, src);
  assert.strictEqual(warningMessages.length, 1);
});

test(S4, "S4-18", "verifyCodePreserved REJECTS omission placeholder '// ... rest of code'", async () => {
  resetUiState();
  const src = "int a = 1;\nint b = 2;\n";
  const doc = new FakeDocument(src, "java");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["// init a\nint a = 1;\n// ... rest of code\nint b = 2;\n"]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed.editCalls, 0);
  assert.strictEqual(doc.text, src);
  assert.strictEqual(warningMessages.length, 1);
});

test(S4, "S4-19", "verifyCodePreserved REJECTS omission placeholders '// existing code' and '// ... 其余代码'", async () => {
  resetUiState();
  const src = "const a = 1;\nconst b = 2;\n";
  const doc = new FakeDocument(src, "javascript");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["// existing code\nconst a = 1;\nconst b = 2;\n"]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed.editCalls, 0);
  assert.strictEqual(warningMessages.length, 1);

  warningMessages = [];
  enqueueHandlers(makeChatSSE(["// ... 其余代码\nconst a = 1;\nconst b = 2;\n"]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed.editCalls, 0);
  assert.strictEqual(warningMessages.length, 1);
});

test(S4, "S4-20", "verifyCodePreserved REJECTS Python omission placeholder '# ... 省略'", async () => {
  resetUiState();
  const src = "def f():\n    return 1\n";
  const doc = new FakeDocument(src, "python");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["def f():\n    # ... 省略\n    return 1\n"]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed.editCalls, 0);
  assert.strictEqual(doc.text, src);
  assert.strictEqual(warningMessages.length, 1);
});

test(S4, "S4-21", "verifyCodePreserved REJECTS block omission placeholder '/* ... */'", async () => {
  resetUiState();
  const src = "int x = 1;\n";
  const doc = new FakeDocument(src, "java");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["/* ... */\nint x = 1;\n"]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed.editCalls, 0);
  assert.strictEqual(warningMessages.length, 1);
});

test(S4, "S4-22", "verifyCodePreserved REJECTS deleted code statement", async () => {
  resetUiState();
  const src = "int f() {\n    int a = 1;\n    return a;\n}\n";
  const doc = new FakeDocument(src, "java");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["// fn\nint f() {\n    return a;\n}\n"]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed.editCalls, 0);
  assert.strictEqual(doc.text, src);
  assert.strictEqual(warningMessages.length, 1);
});

test(S4, "S4-23", "verifyCodePreserved REJECTS modified identifier, operator, or literal", async () => {
  resetUiState();
  const src = "int sum(int a, int b) {\n    return a + b;\n}\n";
  const doc = new FakeDocument(src, "java");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["// sum\nint sum(int a, int b) {\n    return a - b;\n}\n"]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed.editCalls, 0);
  assert.strictEqual(doc.text, src);
  assert.strictEqual(warningMessages.length, 1);
});

test(S4, "S4-24", "verifyCodePreserved REJECTS injected extra code statement", async () => {
  resetUiState();
  const src = "function f(x) {\n  return x;\n}\n";
  const doc = new FakeDocument(src, "javascript");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["// f\nfunction f(x) {\n  console.log(x);\n  return x;\n}\n"]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed.editCalls, 0);
  assert.strictEqual(warningMessages.length, 1);
});

test(S4, "S4-25", "verifyCodePreserved REJECTS missing closing brace", async () => {
  resetUiState();
  const src = "class A {\n    void m() {\n        int x = 1;\n    }\n}\n";
  const doc = new FakeDocument(src, "java");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["// class A\nclass A {\n    void m() {\n        int x = 1;\n    }\n"]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed.editCalls, 0);
  assert.strictEqual(warningMessages.length, 1);
});

test(S4, "S4-26", "verifyCodePreserved ALLOWS valid comments on code with // and # inside string literals", async () => {
  resetUiState();
  const jsSrc = 'const api = "https://api.example.com/v1//items#top";\nconst tag = \'#anchor // literal\';\n';
  const jsDoc = new FakeDocument(jsSrc, "javascript");
  const jsEd = new FakeEditor(jsDoc);
  setActiveEditor(jsEd);
  const jsOut = '// 接口地址\nconst api = "https://api.example.com/v1//items#top"; // 保留路径\n// 标签\nconst tag = \'#anchor // literal\';\n';
  enqueueHandlers(makeChatSSE([jsOut]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(jsEd.editCalls, 1);
  assert.strictEqual(warningMessages.length, 0);

  const pySrc = 'url = "https://example.com#section"\nfmt = \'# not comment\'\n';
  const pyDoc = new FakeDocument(pySrc, "python");
  const pyEd = new FakeEditor(pyDoc);
  setActiveEditor(pyEd);
  enqueueHandlers(makeChatSSE(['"""模块说明"""\n# 链接\nurl = "https://example.com#section"  # 含锚点\nfmt = \'# not comment\'\n']));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(pyEd.editCalls, 1);
  assert.strictEqual(warningMessages.length, 0);
});

test(S4, "S4-27", "verifyCodePreserved ALLOWS valid comments on code with // and # inside regexes", async () => {
  resetUiState();
  const src = "const urlRe = /^https?:\\/\\/\\S+$/i;\nconst hashRe = /#[\\w-]+/g;\nconst dynRe = new RegExp(\"//|#\");\n";
  const doc = new FakeDocument(src, "javascript");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  const out = "// 匹配 URL\nconst urlRe = /^https?:\\/\\/\\S+$/i; // 支持 https\n// 匹配标签\nconst hashRe = /#[\\w-]+/g;\nconst dynRe = new RegExp(\"//|#\"); // 动态正则\n";
  enqueueHandlers(makeChatSSE([out]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed.editCalls, 1);
  assert.strictEqual(warningMessages.length, 0);
});

test(S4, "S4-28", "verifyCodePreserved ALLOWS valid multiline block comments across Java, Lua, HTML", async () => {
  resetUiState();
  const jSrc = "class Box {\n    int v;\n}\n";
  const jDoc = new FakeDocument(jSrc, "java");
  const jEd = new FakeEditor(jDoc);
  setActiveEditor(jEd);
  enqueueHandlers(makeChatSSE(["/**\n * 容器类\n * 多行块注释\n */\nclass Box {\n    /* 字段 */\n    int v;\n}\n"]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(jEd.editCalls, 1);

  const luaSrc = "local function f(x)\n  return x\nend\n";
  const luaDoc = new FakeDocument(luaSrc, "lua");
  const luaEd = new FakeEditor(luaDoc);
  setActiveEditor(luaEd);
  enqueueHandlers(makeChatSSE(["--[[\n  Lua 多行块注释\n]]\nlocal function f(x)\n  -- 返回参数\n  return x\nend\n"]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(luaEd.editCalls, 1);

  const htmlSrc = "<div class=\"app\"></div>\n";
  const htmlDoc = new FakeDocument(htmlSrc, "html");
  const htmlEd = new FakeEditor(htmlDoc);
  setActiveEditor(htmlEd);
  enqueueHandlers(makeChatSSE(["<!--\n  应用根节点\n-->\n<div class=\"app\"></div>\n"]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(htmlEd.editCalls, 1);
});

test(S4, "S4-29", "verifyCodePreserved allows existing verbatim lines while adding new comments", async () => {
  resetUiState();
  const src = "// ... existing marker in original\nint x = 1;\n";
  const doc = new FakeDocument(src, "java");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["// ... existing marker in original\n// 新增注释\nint x = 1;\n"]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed.editCalls, 1);
  assert.strictEqual(warningMessages.length, 0);
});

test(S4, "S4-30", "concurrent doc modification, progress cancel, and HTTP 500 error abort comment generation safely", async () => {
  resetUiState();
  // Concurrent modification
  const src = "int x = 1;\n";
  const doc = new FakeDocument(src, "java");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["// x\nint x = 1;\n"], {
    beforeChunk: async () => {
      doc._setText("int x = 2;\n");
      doc.version++;
    },
  }));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed.editCalls, 0);
  assert.strictEqual(doc.text, "int x = 2;\n");
  assert.strictEqual(warningMessages.length, 1);

  // Progress cancel
  resetUiState();
  const doc2 = new FakeDocument("int y = 1;\n", "java");
  const ed2 = new FakeEditor(doc2);
  setActiveEditor(ed2);
  nextProgressHook = (t) => setTimeout(() => t.cancel(), 30);
  enqueueHandlers(makeChatSSE(["// y\n", "int y = 1;\n"], { chunkDelayMs: 120 }));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed2.editCalls, 0);

  // HTTP 500
  resetUiState();
  setActiveEditor(ed2);
  enqueueHandlers(makeErrorHandler(500, "Backend down"));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed2.editCalls, 0);
  assert(statusBarText.includes("生成注释失败"));
});

test(S4, "S4-31", "verifyCodePreserved ALLOWS inline comment after JS regex literal containing quotes (/['\"]/)", async () => {
  resetUiState();
  const src = "const qRe = /['\"]/; \n";
  const doc = new FakeDocument(src, "javascript");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["const qRe = /['\"]/; // 匹配单双引号\n"]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed.editCalls, 1, "valid inline comment after /['\"]/ regex should be allowed");
  assert.strictEqual(warningMessages.length, 0);
});

test(S4, "S4-32", "verifyCodePreserved REJECTS deleted trailing call after JS regex containing escaped \\/\\/ (/https?:\\/\\//.test(s))", async () => {
  resetUiState();
  const src = "const ok = /https?:\\/\\//.test(s);\n";
  const doc = new FakeDocument(src, "javascript");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE(["// 检查链接\nconst ok = /https?:\\/\\//;\n"]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed.editCalls, 0, "deleted .test(s) after /https?:\\/\\// must be rejected");
  assert.strictEqual(warningMessages.length, 1);
});

// ════════════════════════════════════════════════════════════════════════════
// SUITE 5: Batch JDK 21 javac Compilation Verification (12 cases)
// ════════════════════════════════════════════════════════════════════════════
const S5 = "5. Batch JDK 21 javac Compilation Verification";

const JAVAC_SCENARIOS = [
  {
    id: "S5-01",
    file: "JInline01Optimize.java",
    label: "inlineEditOptimize 4-space loop to Java Stream",
    run: async () => {
      const src = [
        "import java.util.List;",
        "public class JInline01Optimize {",
        "    public List<String> upperLong(List<String> items) {",
        "        java.util.List<String> out = new java.util.ArrayList<>();",
        "        for (String s : items) {",
        "            if (s != null && s.length() > 3) out.add(s.toUpperCase());",
        "        }",
        "        return out;",
        "    }",
        "}",
        "",
      ].join("\n");
      const doc = new FakeDocument(src, "java", { name: "JInline01Optimize.java" });
      const ed = new FakeEditor(doc, new Selection(new Position(2, 0), new Position(8, 5)));
      setActiveEditor(ed);
      enqueueHandlers(makeChatSSE([
        "public List<String> upperLong(List<String> items) {\n" +
        "    return items.stream()\n" +
        "        .filter(s -> s != null && s.length() > 3)\n" +
        "        .map(String::toUpperCase)\n" +
        "        .toList();\n" +
        "}",
      ]));
      await commandHandlers["dsAutocomplete.inlineEditOptimize"]();
      return { doc, ed };
    },
  },
  {
    id: "S5-02",
    file: "JInline02FixBugs.java",
    label: "inlineEditFixBugs String == and NPE fix",
    run: async () => {
      const src = [
        "public class JInline02FixBugs {",
        "    public boolean isAdmin(String role) {",
        '        if (role == "admin") return true;',
        "        return false;",
        "    }",
        "}",
        "",
      ].join("\n");
      const doc = new FakeDocument(src, "java", { name: "JInline02FixBugs.java" });
      const ed = new FakeEditor(doc, new Selection(new Position(1, 0), new Position(4, 5)));
      setActiveEditor(ed);
      enqueueHandlers(makeChatSSE([
        'public boolean isAdmin(String role) {\n    // 使用 Objects.equals 防止空指针与引用比较缺陷\n    return "admin".equals(role);\n}',
      ]));
      await commandHandlers["dsAutocomplete.inlineEditFixBugs"]();
      return { doc, ed };
    },
  },
  {
    id: "S5-03",
    file: "JInline03SubLine.java",
    label: "inlineEdit sub-line expression replacement",
    run: async () => {
      const src = [
        "public class JInline03SubLine {",
        "    public boolean same(String a, String b) {",
        "        return a == b;",
        "    }",
        "}",
        "",
      ].join("\n");
      const line2 = "        return a == b;";
      const sCol = line2.indexOf("a == b");
      const doc = new FakeDocument(src, "java", { name: "JInline03SubLine.java" });
      const ed = new FakeEditor(doc, new Selection(new Position(2, sCol), new Position(2, sCol + 6)));
      setActiveEditor(ed);
      enqueueHandlers(makeChatSSE(["java.util.Objects.equals(a, b)"]));
      await commandHandlers["dsAutocomplete.inlineEdit"]("null-safe equals");
      return { doc, ed };
    },
  },
  {
    id: "S5-04",
    file: "JInline04MultiMethod.java",
    label: "inlineEdit multi-method selection containing \\n\\n\\n",
    run: async () => {
      const src = [
        "public class JInline04MultiMethod {",
        "    int min(int a, int b) { return a; }",
        "",
        "",
        "    int max(int a, int b) { return b; }",
        "}",
        "",
      ].join("\n");
      const doc = new FakeDocument(src, "java", { name: "JInline04MultiMethod.java" });
      const ed = new FakeEditor(doc, new Selection(new Position(1, 0), new Position(4, 39)));
      setActiveEditor(ed);
      enqueueHandlers(makeChatSSE([
        "int min(int a, int b) { return Math.min(a, b); }",
        "\n\n\n",
        "int max(int a, int b) { return Math.max(a, b); }",
      ]));
      await commandHandlers["dsAutocomplete.inlineEditFixBugs"]();
      return { doc, ed };
    },
  },
  {
    id: "S5-05",
    file: "JInline05CrlfFence.java",
    label: "inlineEdit CRLF file with markdown fence + unindented response",
    run: async () => {
      const src = "public class JInline05CrlfFence {\r\n    public int square(int n) {\r\n        return n;\r\n    }\r\n}\r\n";
      const doc = new FakeDocument(src, "java", { name: "JInline05CrlfFence.java", crlf: true });
      const ed = new FakeEditor(doc, new Selection(new Position(1, 0), new Position(3, 5)));
      setActiveEditor(ed);
      enqueueHandlers(makeChatSSE(["```java\npublic int square(int n) {\n    return n * n;\n}\n```"]));
      await commandHandlers["dsAutocomplete.inlineEdit"]("square n");
      return { doc, ed };
    },
  },
  {
    id: "S5-06",
    file: "JInline06TabDoubleIndent.java",
    label: "inlineEdit tab-indented method with double-tabbed response + DSML tail",
    run: async () => {
      const src = "public class JInline06TabDoubleIndent {\n\tpublic int inc(int x) {\n\t\treturn x;\n\t}\n}\n";
      const doc = new FakeDocument(src, "java", { name: "JInline06TabDoubleIndent.java" });
      const ed = new FakeEditor(doc, new Selection(new Position(1, 0), new Position(3, 2)));
      setActiveEditor(ed);
      enqueueHandlers(makeChatSSE(["\t\tpublic int inc(int x) {\n\t\t\treturn x + 1;\n\t\t}<｜DSML｜stop>ignored"]));
      await commandHandlers["dsAutocomplete.inlineEdit"]("increment x");
      return { doc, ed };
    },
  },
  {
    id: "S5-07",
    file: "JComment01Selection.java",
    label: "generateComments on triple-click Java method selection",
    run: async () => {
      const src = [
        "public class JComment01Selection {",
        "    public int clamp(int v, int lo, int hi) {",
        "        if (v < lo) return lo;",
        "        return Math.min(v, hi);",
        "    }",
        "    public int id(int v) { return v; }",
        "}",
        "",
      ].join("\n");
      const doc = new FakeDocument(src, "java", { name: "JComment01Selection.java" });
      const ed = new FakeEditor(doc, new Selection(new Position(1, 0), new Position(5, 0)));
      setActiveEditor(ed);
      enqueueHandlers(makeChatSSE([
        "/**\n * 将数值限制在 [lo, hi] 区间内\n */\n" +
        "public int clamp(int v, int lo, int hi) {\n" +
        "    // 下界裁剪\n" +
        "    if (v < lo) return lo;\n" +
        "    return Math.min(v, hi);\n" +
        "}",
      ]));
      await commandHandlers["dsAutocomplete.generateComments"]();
      return { doc, ed };
    },
  },
  {
    id: "S5-08",
    file: "JComment02WholeFile.java",
    label: "generateFileComments on full multi-method Java class with \\n\\n\\n",
    run: async () => {
      const src = [
        "import java.util.List;",
        "import java.util.Objects;",
        "",
        "public class JComment02WholeFile {",
        "    private final String prefix;",
        "",
        "    public JComment02WholeFile(String prefix) {",
        "        this.prefix = Objects.requireNonNull(prefix);",
        "    }",
        "",
        "",
        "    public String tag(String name) {",
        "        return prefix + \":\" + name;",
        "    }",
        "",
        "    public int countNonNull(List<String> list) {",
        "        int n = 0;",
        "        for (String s : list) if (s != null) n++;",
        "        return n;",
        "    }",
        "}",
        "",
      ].join("\n");
      const doc = new FakeDocument(src, "java", { name: "JComment02WholeFile.java" });
      const ed = new FakeEditor(doc);
      setActiveEditor(ed);
      const commented = [
        "import java.util.List;",
        "import java.util.Objects;",
        "",
        "/** 标签工具类 */",
        "public class JComment02WholeFile {",
        "    /** 标签前缀 */",
        "    private final String prefix;",
        "",
        "    /** 构造器 */",
        "    public JComment02WholeFile(String prefix) {",
        "        this.prefix = Objects.requireNonNull(prefix);",
        "    }",
        "",
        "",
        "    /** 拼接前缀与名称 */",
        "    public String tag(String name) {",
        "        return prefix + \":\" + name;",
        "    }",
        "",
        "    /** 统计非空元素个数 */",
        "    public int countNonNull(List<String> list) {",
        "        int n = 0;",
        "        // 遍历计数",
        "        for (String s : list) if (s != null) n++;",
        "        return n;",
        "    }",
        "}",
        "",
      ].join("\n");
      enqueueHandlers(makeChatSSE([commented]));
      await commandHandlers["dsAutocomplete.generateFileComments"]();
      return { doc, ed };
    },
  },
  {
    id: "S5-09",
    file: "JComment03ModernJava.java",
    label: "generateFileComments on Java 21 record, switch arrow, text block & URL string",
    run: async () => {
      const src = [
        "public class JComment03ModernJava {",
        "    public record Endpoint(String host, int port) {}",
        "    public String describe(int code) {",
        "        return switch (code) {",
        '            case 200 -> "OK";',
        '            default -> "ERR";',
        "        };",
        "    }",
        "    public String template(Endpoint ep) {",
        '        String base = "https://example.com//api";',
        '        String json = """',
        '                {"status":"ok"}',
        '                """;',
        '        return base + ":" + ep.port() + json;',
        "    }",
        "}",
        "",
      ].join("\n");
      const doc = new FakeDocument(src, "java", { name: "JComment03ModernJava.java" });
      const ed = new FakeEditor(doc);
      setActiveEditor(ed);
      const commented = [
        "/** Java 21 现代语法示例 */",
        "public class JComment03ModernJava {",
        "    /** 服务端点记录 */",
        "    public record Endpoint(String host, int port) {}",
        "    /** 状态码转描述 */",
        "    public String describe(int code) {",
        "        // 箭头表达式 switch",
        "        return switch (code) {",
        '            case 200 -> "OK";',
        '            default -> "ERR";',
        "        };",
        "    }",
        "    /** 构造响应模板 */",
        "    public String template(Endpoint ep) {",
        '        String base = "https://example.com//api"; // 含双斜杠字符串',
        '        String json = """',
        '                {"status":"ok"}',
        '                """;',
        '        return base + ":" + ep.port() + json;',
        "    }",
        "}",
        "",
      ].join("\n");
      enqueueHandlers(makeChatSSE([commented]));
      await commandHandlers["dsAutocomplete.generateFileComments"]();
      return { doc, ed };
    },
  },
  {
    id: "S5-10",
    file: "JComment04CrlfAnnotated.java",
    label: "generateFileComments on CRLF Java class with annotations",
    run: async () => {
      const src = [
        "import java.util.List;",
        "public class JComment04CrlfAnnotated {",
        "    @Override",
        "    public String toString() {",
        '        return "JComment04";',
        "    }",
        '    @SuppressWarnings("rawtypes")',
        "    public int size(List raw) {",
        "        return raw == null ? 0 : raw.size();",
        "    }",
        "}",
        "",
      ].join("\r\n");
      const doc = new FakeDocument(src, "java", { name: "JComment04CrlfAnnotated.java", crlf: true });
      const ed = new FakeEditor(doc);
      setActiveEditor(ed);
      const commented = [
        "import java.util.List;",
        "/** 带注解的 CRLF 示例类 */",
        "public class JComment04CrlfAnnotated {",
        "    @Override",
        "    public String toString() {",
        '        return "JComment04";',
        "    }",
        "    /** 计算原始列表长度 */",
        '    @SuppressWarnings("rawtypes")',
        "    public int size(List raw) {",
        "        // 空列表保护",
        "        return raw == null ? 0 : raw.size();",
        "    }",
        "}",
        "",
      ].join("\n");
      enqueueHandlers(makeChatSSE([commented]));
      await commandHandlers["dsAutocomplete.generateFileComments"]();
      return { doc, ed };
    },
  },
];

const batch = { ran: false, tmp: null, results: {}, exit: null, output: "", error: null, cleaned: false };

async function runJavacBatch() {
  if (batch.ran) return;
  batch.ran = true;
  batch.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ds-inline-javac-"));
  const files = [];
  try {
    for (const sc of JAVAC_SCENARIOS) {
      resetUiState();
      const res = { file: sc.file, source: "", editCalls: 0, errors: [], err: null };
      try {
        const { doc, ed } = await sc.run();
        res.editCalls = ed.editCalls;
        res.source = doc.text;
        if (ed.editCalls === 0) res.err = "editor.edit was not applied";
      } catch (e) {
        res.err = e.message;
      }
      fs.writeFileSync(path.join(batch.tmp, sc.file), res.source, "utf8");
      files.push(sc.file);
      batch.results[sc.id] = res;
    }
    if (!fs.existsSync(JAVAC)) throw new Error(`javac not found at ${JAVAC}`);
    fs.mkdirSync(path.join(batch.tmp, "out"), { recursive: true });
    const args = ["-J-Duser.language=en", "-J-Duser.country=US", "-proc:none", "-encoding", "UTF-8", "-Xmaxerrs", "1000", "-d", "out", ...files];
    const p = spawnSync(JAVAC, args, { cwd: batch.tmp, encoding: "utf8", timeout: 180000 });
    if (p.error) throw p.error;
    batch.exit = p.status;
    batch.output = (p.stdout || "") + (p.stderr || "");
    for (const line of batch.output.split(/\r?\n/)) {
      const m = line.match(/^(?:.*[\\/])?([\w$]+\.java):(\d+): (?:error|错误)[:：]\s*(.*)$/);
      if (!m) continue;
      const hit = Object.values(batch.results).find((x) => x.file === m[1]);
      if (hit) hit.errors.push(`line ${m[2]}: ${m[3]}`);
    }
  } catch (e) {
    batch.error = e;
  } finally {
    try {
      fs.rmSync(batch.tmp, { recursive: true, force: true });
      batch.cleaned = !fs.existsSync(batch.tmp);
    } catch {}
  }
}

test(S5, "S5-00", `single batch javac -proc:none -encoding UTF-8 over ${JAVAC_SCENARIOS.length} files exits 0`, async () => {
  await runJavacBatch();
  if (batch.error) throw batch.error;
  assert.strictEqual(batch.exit, 0, `javac exit ${batch.exit}:\n${batch.output}`);
});

for (const sc of JAVAC_SCENARIOS) {
  test(S5, sc.id, `javac: ${sc.label} (${sc.file})`, async () => {
    await runJavacBatch();
    if (batch.error) throw batch.error;
    const r = batch.results[sc.id];
    assert(r, "scenario missing");
    assert(!r.err, r.err || "");
    assert.strictEqual(r.editCalls, 1, `${sc.file} was not modified by command`);
    assert.strictEqual(r.errors.length, 0, `${sc.file} compile errors: ${r.errors.join("; ")}`);
  });
}

test(S5, "S5-11", "temp javac directory under os.tmpdir() cleaned up in finally", async () => {
  await runJavacBatch();
  assert(batch.tmp && batch.tmp.startsWith(os.tmpdir()), `tmp not under os.tmpdir(): ${batch.tmp}`);
  assert(batch.cleaned, `tmp dir still exists: ${batch.tmp}`);
});

// ════════════════════════════════════════════════════════════════════════════
// SUITE 6: Viewport-Centered Hint, Hover & Clean Javadoc Tag Stripping (24 cases)
// ════════════════════════════════════════════════════════════════════════════
const S6 = "6. Viewport-Centered Hint, Hover & Clean Javadoc Tag Stripping";

let _internalFns = null;
function getInternalFns() {
  if (_internalFns) return _internalFns;
  const extPath = path.join(ROOT, "extension.js");
  const src = fs.readFileSync(extPath, "utf8");
  const probeMod = new Module("extension-internal-probe", module);
  probeMod.filename = extPath;
  probeMod.paths = Module._nodeModulePaths(ROOT);
  probeMod._compile(
    src + "\n;module.exports.__internal = { stripDocCommentTags, cleanDocCommentBlock, verifyCodePreserved, pickVisibleHintLine, scanCodeLexemes };",
    extPath
  );
  _internalFns = probeMod.exports.__internal;
  return _internalFns;
}

function makeLongJavaDoc(lineCount = 200, overrides = {}) {
  const lines = ["public class ViewportDemo {", "    public void run() {"];
  for (let i = 2; i < lineCount - 2; i++) {
    if (Object.prototype.hasOwnProperty.call(overrides, i)) {
      lines.push(overrides[i]);
    } else {
      lines.push(`        int step${i} = ${i};`);
    }
  }
  lines.push("    }", "}");
  return new FakeDocument(lines.join("\n"), "java", { name: "ViewportDemo.java" });
}

test(S6, "S6-01", "long forward selection (10..180, active=180 off-screen below viewport 40..80) anchors near viewport center (~60)", async () => {
  resetUiState();
  const doc = makeLongJavaDoc(200);
  const ed = new FakeEditor(
    doc,
    new Selection(new Position(10, 0), new Position(180, 12)),
    { visibleRanges: [new Range(new Position(40, 0), new Position(80, 0))] }
  );
  setActiveEditor(ed);
  fireSelectionChange(ed);
  await sleep(190);
  const deco = getSelectionHintDeco();
  const items = ed._decorations.get(deco);
  assert(items && items.length === 1, "expected 1 selection hint decoration");
  const hintLine = items[0].range.start.line;
  assert.notStrictEqual(hintLine, 180, "must NOT anchor at off-screen active cursor line 180");
  assert(Math.abs(hintLine - 60) <= 1, `expected hint near viewport center ~60, got ${hintLine}`);
  assert.strictEqual(items[0].range.start.character, doc.lineAt(hintLine).text.length);
});

test(S6, "S6-02", "long reverse selection (5..180, active=5 off-screen above viewport 100..140) anchors near viewport center (~120)", async () => {
  resetUiState();
  const doc = makeLongJavaDoc(200);
  const ed = new FakeEditor(
    doc,
    new Selection(new Position(180, 12), new Position(5, 0)),
    { visibleRanges: [new Range(new Position(100, 0), new Position(140, 0))] }
  );
  setActiveEditor(ed);
  fireSelectionChange(ed);
  await sleep(190);
  const deco = getSelectionHintDeco();
  const items = ed._decorations.get(deco);
  assert(items && items.length === 1);
  const hintLine = items[0].range.start.line;
  assert.notStrictEqual(hintLine, 5, "must NOT anchor at off-screen active cursor line 5");
  assert(Math.abs(hintLine - 120) <= 1, `expected hint near viewport center ~120, got ${hintLine}`);
});

test(S6, "S6-03", "scroll tracking via onDidChangeTextEditorVisibleRanges moves hint from ~60 to ~120 after ~60ms debounce", async () => {
  resetUiState();
  const doc = makeLongJavaDoc(200);
  const ed = new FakeEditor(
    doc,
    new Selection(new Position(10, 0), new Position(180, 12)),
    { visibleRanges: [new Range(new Position(40, 0), new Position(80, 0))] }
  );
  setActiveEditor(ed);
  fireSelectionChange(ed);
  await sleep(190);
  const deco = getSelectionHintDeco();
  assert.strictEqual(ed._decorations.get(deco)[0].range.start.line, 60);

  // User scrolls viewport to lines 100..140
  ed.visibleRanges = [new Range(new Position(100, 0), new Position(140, 0))];
  fireVisibleRangesChange(ed);
  await sleep(20);
  assert.strictEqual(ed._decorations.get(deco)[0].range.start.line, 60, "should wait for ~60ms scroll debounce");

  await sleep(80);
  const movedLine = ed._decorations.get(deco)[0].range.start.line;
  assert(Math.abs(movedLine - 120) <= 1, `expected hint to move to ~120 after scroll debounce, got ${movedLine}`);
});

test(S6, "S6-04", "onDidChangeTextEditorVisibleRanges ignores non-active editor and empty selection", async () => {
  resetUiState();
  const doc1 = makeLongJavaDoc(200);
  const doc2 = makeLongJavaDoc(200);
  const ed1 = new FakeEditor(
    doc1,
    new Selection(new Position(10, 0), new Position(180, 12)),
    { visibleRanges: [new Range(new Position(40, 0), new Position(80, 0))] }
  );
  const ed2 = new FakeEditor(
    doc2,
    new Selection(new Position(10, 0), new Position(180, 12)),
    { visibleRanges: [new Range(new Position(100, 0), new Position(140, 0))] }
  );
  setActiveEditor(ed1, [ed1, ed2]);
  fireSelectionChange(ed1);
  await sleep(190);
  const deco = getSelectionHintDeco();
  const countBefore = ed1.decorationLog.length;

  fireVisibleRangesChange(ed2);
  await sleep(100);
  assert.strictEqual(ed1.decorationLog.length, countBefore);
  assert.strictEqual(ed2._decorations.get(deco), undefined);

  // Empty selection on active editor does not schedule hint on scroll
  ed1.selection = new Selection(new Position(50, 0), new Position(50, 0));
  fireSelectionChange(ed1);
  assert.strictEqual(ed1._decorations.get(deco).length, 0);
  ed1.visibleRanges = [new Range(new Position(90, 0), new Position(130, 0))];
  fireVisibleRangesChange(ed1);
  await sleep(100);
  assert.strictEqual(ed1._decorations.get(deco).length, 0);
});

test(S6, "S6-05", "entire selection scrolled off-screen ABOVE viewport clamps gracefully to selEnd", async () => {
  resetUiState();
  const doc = makeLongJavaDoc(200);
  const ed = new FakeEditor(
    doc,
    new Selection(new Position(10, 0), new Position(30, 12)),
    { visibleRanges: [new Range(new Position(60, 0), new Position(100, 0))] }
  );
  setActiveEditor(ed);
  fireSelectionChange(ed);
  await sleep(190);
  const deco = getSelectionHintDeco();
  assert.strictEqual(ed._decorations.get(deco)[0].range.start.line, 30);
});

test(S6, "S6-06", "entire selection scrolled off-screen BELOW viewport clamps gracefully to selStart", async () => {
  resetUiState();
  const doc = makeLongJavaDoc(200);
  const ed = new FakeEditor(
    doc,
    new Selection(new Position(120, 0), new Position(150, 12)),
    { visibleRanges: [new Range(new Position(20, 0), new Position(60, 0))] }
  );
  setActiveEditor(ed);
  fireSelectionChange(ed);
  await sleep(190);
  const deco = getSelectionHintDeco();
  assert.strictEqual(ed._decorations.get(deco)[0].range.start.line, 120);
});

test(S6, "S6-07", "blank lines at exact viewport center pick nearby readable non-empty line within +/-4 lines", async () => {
  resetUiState();
  const doc = makeLongJavaDoc(200, {
    59: "   ",
    60: "",
    61: "        int chosenReadable = 61;",
  });
  const ed = new FakeEditor(
    doc,
    new Selection(new Position(10, 0), new Position(180, 12)),
    { visibleRanges: [new Range(new Position(40, 0), new Position(80, 0))] }
  );
  setActiveEditor(ed);
  fireSelectionChange(ed);
  await sleep(190);
  const deco = getSelectionHintDeco();
  assert.strictEqual(ed._decorations.get(deco)[0].range.start.line, 61);
});

test(S6, "S6-08", ">100-char line at exact viewport center prefers nearby <=100-char non-empty line within +/-4 lines", async () => {
  resetUiState();
  const longLine = "        String veryLong = \"" + "x".repeat(105) + "\";";
  assert(longLine.length > 100);
  const doc = makeLongJavaDoc(200, {
    59: "",
    60: longLine,
    61: longLine,
    58: "        int compactLine = 58;",
  });
  const ed = new FakeEditor(
    doc,
    new Selection(new Position(10, 0), new Position(180, 12)),
    { visibleRanges: [new Range(new Position(40, 0), new Position(80, 0))] }
  );
  setActiveEditor(ed);
  fireSelectionChange(ed);
  await sleep(190);
  const deco = getSelectionHintDeco();
  assert.strictEqual(ed._decorations.get(deco)[0].range.start.line, 58);

  // Fallback when center is blank and all nearby non-empty lines exceed 100 chars
  const allLong = {};
  for (let l = 56; l <= 64; l++) allLong[l] = l === 60 ? "" : longLine;
  const doc2 = makeLongJavaDoc(200, allLong);
  const ed2 = new FakeEditor(
    doc2,
    new Selection(new Position(10, 0), new Position(180, 12)),
    { visibleRanges: [new Range(new Position(40, 0), new Position(80, 0))] }
  );
  setActiveEditor(ed2);
  fireSelectionChange(ed2);
  await sleep(190);
  assert.strictEqual(ed2._decorations.get(deco)[0].range.start.line, 59, "should pick nearest non-empty line 59 over blank center 60");
});

test(S6, "S6-09", "short 2-line selection completely inside viewport keeps anchoring at activeLine (forward & reverse)", async () => {
  resetUiState();
  const doc = makeLongJavaDoc(200);
  const vr = [new Range(new Position(40, 0), new Position(80, 0))];

  const edFwd = new FakeEditor(doc, new Selection(new Position(50, 0), new Position(51, 14)), { visibleRanges: vr });
  setActiveEditor(edFwd);
  fireSelectionChange(edFwd);
  await sleep(190);
  const deco = getSelectionHintDeco();
  assert.strictEqual(edFwd._decorations.get(deco)[0].range.start.line, 51);

  const edRev = new FakeEditor(doc, new Selection(new Position(51, 14), new Position(50, 4)), { visibleRanges: vr });
  setActiveEditor(edRev);
  fireSelectionChange(edRev);
  await sleep(190);
  assert.strictEqual(edRev._decorations.get(deco)[0].range.start.line, 50);
});

test(S6, "S6-10", "folded multi-range visibleRanges picks largest-overlap range and centers within visible overlap", async () => {
  resetUiState();
  const doc = makeLongJavaDoc(200);
  const ed = new FakeEditor(
    doc,
    new Selection(new Position(10, 0), new Position(100, 12)),
    {
      visibleRanges: [
        new Range(new Position(5, 0), new Position(12, 0)),   // 3 lines overlap (10..12)
        new Range(new Position(50, 0), new Position(90, 0)),  // 41 lines overlap (50..90)
      ],
    }
  );
  setActiveEditor(ed);
  fireSelectionChange(ed);
  await sleep(190);
  const deco = getSelectionHintDeco();
  assert.strictEqual(ed._decorations.get(deco)[0].range.start.line, 70);
});

test(S6, "S6-11", "HoverProvider inside non-empty selection returns vscode.Hover with trusted MarkdownString & all 4 command links", () => {
  resetUiState();
  assert(capturedHoverRegs.length >= 1, "expected HoverProvider registration");
  const hoverProvider = capturedHoverRegs[0].provider;
  const doc = new FakeDocument("int a = 1;\nint b = 2;\nint c = 3;\n", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 4), new Position(2, 9)));
  setActiveEditor(ed);

  for (const pos of [new Position(0, 4), new Position(1, 5), new Position(2, 9)]) {
    const hover = hoverProvider.provideHover(doc, pos);
    assert(hover instanceof Hover, `expected Hover instance at ${pos.line}:${pos.character}`);
    const md = hover.contents[0];
    assert(md instanceof MarkdownString, "expected MarkdownString in Hover.contents[0]");
    assert.strictEqual(md.isTrusted, true, "Hover MarkdownString must be trusted");
    for (const cmd of [
      "command:dsAutocomplete.inlineEdit",
      "command:dsAutocomplete.inlineEditOptimize",
      "command:dsAutocomplete.inlineEditFixBugs",
      "command:dsAutocomplete.generateComments",
    ]) {
      assert(md.value.includes(cmd), `Hover MarkdownString missing ${cmd}`);
    }
  }
});

test(S6, "S6-12", "HoverProvider returns null/undefined outside selection (before start, after end, and triple-click trailing line)", () => {
  resetUiState();
  const hoverProvider = capturedHoverRegs[0].provider;
  const doc = new FakeDocument("int a = 1;\nint b = 2;\nint c = 3;\nint d = 4;\n", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(1, 4), new Position(2, 6)));
  setActiveEditor(ed);

  assert.strictEqual(hoverProvider.provideHover(doc, new Position(0, 2)), null);
  assert.strictEqual(hoverProvider.provideHover(doc, new Position(1, 3)), null);
  assert.strictEqual(hoverProvider.provideHover(doc, new Position(2, 7)), null);
  assert.strictEqual(hoverProvider.provideHover(doc, new Position(3, 0)), null);

  // Triple-click selection [1,0 -> 3,0] normalizes end onto line 2, so line 3 is outside selection
  ed.selection = new Selection(new Position(1, 0), new Position(3, 0));
  assert(hoverProvider.provideHover(doc, new Position(2, 3)) instanceof Hover);
  assert.strictEqual(hoverProvider.provideHover(doc, new Position(3, 0)), null);
});

test(S6, "S6-13", "HoverProvider returns null/undefined on empty selection, null position, or inactive document", () => {
  resetUiState();
  const hoverProvider = capturedHoverRegs[0].provider;
  const doc = new FakeDocument("    int a = 1;\n", "java");
  const otherDoc = new FakeDocument("    int b = 2;\n", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 4), new Position(0, 4)));
  setActiveEditor(ed);

  assert.strictEqual(hoverProvider.provideHover(doc, new Position(0, 4)), null);

  // Raw unflagged collapsed selection (anchor === active without isEmpty=true)
  ed.selection = { anchor: new Position(0, 6), active: new Position(0, 6), isEmpty: false };
  assert.strictEqual(hoverProvider.provideHover(doc, new Position(0, 6)), null);

  // Null position or inactive document
  ed.selection = new Selection(new Position(0, 4), new Position(0, 13));
  assert.strictEqual(hoverProvider.provideHover(doc, null), null);
  assert.strictEqual(hoverProvider.provideHover(otherDoc, new Position(0, 6)), null);
});

test(S6, "S6-14", "HoverProvider returns null/undefined on readonly editor, readonly document, or non-writable scheme", () => {
  resetUiState();
  const hoverProvider = capturedHoverRegs[0].provider;
  const doc = new FakeDocument("int a = 1;\n", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 9)), { readOnly: true });
  setActiveEditor(ed);
  assert.strictEqual(hoverProvider.provideHover(doc, new Position(0, 4)), null);

  ed.readOnly = false;
  doc.isReadonly = true;
  assert.strictEqual(hoverProvider.provideHover(doc, new Position(0, 4)), null);

  const gitDoc = new FakeDocument("int a = 1;\n", "java", { scheme: "git" });
  const gitEd = new FakeEditor(gitDoc, new Selection(new Position(0, 0), new Position(0, 9)));
  setActiveEditor(gitEd);
  assert.strictEqual(hoverProvider.provideHover(gitDoc, new Position(0, 4)), null);
});

test(S6, "S6-15", "HoverProvider returns null/undefined on disabledLanguage or when selectionHint === false", () => {
  resetUiState();
  const hoverProvider = capturedHoverRegs[0].provider;
  const doc = new FakeDocument("int a = 1;\n", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 9)));
  setActiveEditor(ed);
  assert(hoverProvider.provideHover(doc, new Position(0, 3)) instanceof Hover);

  settings.disabledLanguages = ["java"];
  assert.strictEqual(hoverProvider.provideHover(doc, new Position(0, 3)), null);

  settings.disabledLanguages = [];
  settings.selectionHint = false;
  assert.strictEqual(hoverProvider.provideHover(doc, new Position(0, 3)), null);
});

test(S6, "S6-16", "stripDocCommentTags + runCommentGeneration strips <p>, </p>, <br>, <br/>, <ul>, <li>, <code> inside /** ... */", async () => {
  resetUiState();
  const src = "public class HtmlDoc {\n    public void act() {}\n}\n";
  const doc = new FakeDocument(src, "java");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  const rawModel = [
    "/**",
    " * <p>执行核心逻辑</p><br><br/>",
    " * <ul>",
    " * <li>步骤一：初始化 <code>ctx</code></li>",
    " * <li>步骤二：提交状态</li>",
    " * </ul>",
    " */",
    "public class HtmlDoc {",
    "    /** <p>触发动作</p><br/> */",
    "    public void act() {}",
    "}",
    "",
  ].join("\n");
  enqueueHandlers(makeChatSSE([rawModel]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed.editCalls, 1);
  for (const tag of ["<p>", "</p>", "<br>", "<br/>", "<ul>", "</ul>", "<li>", "</li>", "<code>", "</code>"]) {
    assert(!doc.text.includes(tag), `expected ${tag} to be stripped from:\n${doc.text}`);
  }
  assert(doc.text.includes("执行核心逻辑"));
  assert(doc.text.includes("步骤一：初始化 ctx"));
  assert(doc.text.includes("/** 触发动作 */"));
});

test(S6, "S6-17", "stripDocCommentTags + runCommentGeneration strips {@link}, {@link #m()}, {@link C#m label}, {@code}, {@literal}", async () => {
  resetUiState();
  const { stripDocCommentTags } = getInternalFns();
  const src = "public class TagDoc {\n    public boolean cmp(int x, int y) {\n        return x < y;\n    }\n}\n";
  const doc = new FakeDocument(src, "java");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  const rawModel = [
    "/**",
    " * 实现 {@link Fly} 接口并调用 {@link #flyHigh()} 与 {@link Order#save 保存订单}。",
    " * 支持 {@linkplain UserRepo#findById(Long) 按ID查询}，示例 {@code fly()}，满足 {@literal x < y}。",
    " */",
    "public class TagDoc {",
    "    /**",
    "     * 判断 {@literal x < y} 是否成立",
    "     * @param x 左值",
    "     * @param y 右值",
    "     * @return 当 {@code x < y} 时返回 true",
    "     */",
    "    public boolean cmp(int x, int y) {",
    "        return x < y;",
    "    }",
    "}",
    "",
  ].join("\n");
  enqueueHandlers(makeChatSSE([rawModel]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed.editCalls, 1);
  assert(!doc.text.includes("{@link"), `unexpected {@link in:\n${doc.text}`);
  assert(!doc.text.includes("{@code"), `unexpected {@code in:\n${doc.text}`);
  assert(!doc.text.includes("{@literal"), `unexpected {@literal in:\n${doc.text}`);
  assert(doc.text.includes("实现 Fly 接口并调用 flyHigh() 与 保存订单。"));
  assert(doc.text.includes("支持 按ID查询，示例 fly()，满足 x < y。"));
  assert(doc.text.includes("判断 x < y 是否成立"));
  assert(doc.text.includes("@return 当 x < y 时返回 true"));
  assert.strictEqual(stripDocCommentTags(rawModel, "java"), doc.text);
});

test(S6, "S6-18", "stripDocCommentTags removes newly-emptied * lines without ugly blank * lines and preserves CRLF", () => {
  const { stripDocCommentTags } = getInternalFns();
  const input = [
    "/**",
    " * <p>",
    " * 飞行器接口定义",
    " * </p>",
    " * <br/>",
    " * <ul>",
    " * <li>默认实现 {@code fly()}</li>",
    " * </ul>",
    " * <p></p>",
    " */",
    "interface Fly {}",
  ].join("\n");
  const out = stripDocCommentTags(input, "java");
  assert.strictEqual(
    out,
    [
      "/**",
      " * 飞行器接口定义",
      " * 默认实现 fly()",
      " */",
      "interface Fly {}",
    ].join("\n")
  );
  assert(!/^\s*\*\s*$/m.test(out), `unexpected blank * line in:\n${out}`);

  // Tag-only doc comment block is dropped cleanly without leaving orphan blank line
  const tagOnly = "    /**\r\n     * <p><br/></p>\r\n     */\r\n    void m() {}\r\n";
  const cleanedCrlf = stripDocCommentTags(tagOnly, "java");
  assert.strictEqual(cleanedCrlf, "    void m() {}\r\n");
});

test(S6, "S6-19", "stripDocCommentTags + runCommentGeneration preserves literal \"<p>{@code keep}</p>\" inside Java strings", async () => {
  resetUiState();
  const literal = '"<p>{@code keep}</p> {@link Fly} /** <p>{@code inner}</p> */"';
  const src = `public class StrKeep {\n    String s = ${literal};\n}\n`;
  const doc = new FakeDocument(src, "java");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  const rawModel = `/** <p>字符串测试 {@code StrKeep}</p> */\npublic class StrKeep {\n    /** <p>保留字面量 {@link Fly}</p> */\n    String s = ${literal};\n}\n`;
  enqueueHandlers(makeChatSSE([rawModel]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed.editCalls, 1);
  assert.strictEqual(warningMessages.length, 0);
  assert(doc.text.includes("/** 字符串测试 StrKeep */"));
  assert(doc.text.includes("/** 保留字面量 Fly */"));
  assert(doc.text.includes(`String s = ${literal};`), "Java string literal must remain byte-for-byte untouched");
});

test(S6, "S6-20", "stripDocCommentTags + runCommentGeneration preserves literal <p>{@code keep}</p> inside Java \"\"\"...\"\"\" text blocks", async () => {
  resetUiState();
  const src = [
    "public class TextBlockKeep {",
    "    String html() {",
    '        return """',
    "                <p>{@code keep}</p>",
    "                /** <p>{@link KeepMe}</p> */",
    '                """;',
    "    }",
    "}",
    "",
  ].join("\n");
  const doc = new FakeDocument(src, "java");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  const rawModel = [
    "/** <p>文本块示例 {@link TextBlockKeep}</p> */",
    "public class TextBlockKeep {",
    "    /**",
    "     * <p>返回 HTML 片段 {@code <p>}</p>",
    "     * <br/>",
    "     * @return 原始多行文本",
    "     */",
    "    String html() {",
    '        return """',
    "                <p>{@code keep}</p>",
    "                /** <p>{@link KeepMe}</p> */",
    '                """;',
    "    }",
    "}",
    "",
  ].join("\n");
  enqueueHandlers(makeChatSSE([rawModel]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed.editCalls, 1);
  assert.strictEqual(warningMessages.length, 0);
  assert(doc.text.includes("/** 文本块示例 TextBlockKeep */"));
  assert(doc.text.includes("     * 返回 HTML 片段"));
  assert(doc.text.includes("                <p>{@code keep}</p>"), "Java text block <p>{@code keep}</p> must be preserved");
  assert(doc.text.includes("                /** <p>{@link KeepMe}</p> */"), "fake /** */ inside Java text block must be preserved");
});

test(S6, "S6-21", "stripDocCommentTags + runCommentGeneration preserves JS template & regex literals while cleaning JSDoc", async () => {
  resetUiState();
  const { stripDocCommentTags } = getInternalFns();
  const src = [
    "export function render(name) {",
    "  const tpl = `<p>{@code keep}</p> /** <p>{@link Keep}</p> */ ${name}`;",
    "  const re = /<p>\\{@code keep\\}<\\/p>/gi;",
    "  return tpl.replace(re, '');",
    "}",
    "",
  ].join("\n");
  const doc = new FakeDocument(src, "javascript");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  const rawModel = [
    "/**",
    " * <p>渲染名称模板 {@code render(name)}，参见 {@link Formatter#format 格式化器}</p>",
    " * <br/>",
    " * @param {string} name 用户名",
    " */",
    "export function render(name) {",
    "  // 构造模板",
    "  const tpl = `<p>{@code keep}</p> /** <p>{@link Keep}</p> */ ${name}`;",
    "  /** <p>正则匹配 {@code <p>}</p> */",
    "  const re = /<p>\\{@code keep\\}<\\/p>/gi;",
    "  return tpl.replace(re, '');",
    "}",
    "",
  ].join("\n");
  enqueueHandlers(makeChatSSE([rawModel]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed.editCalls, 1);
  assert.strictEqual(warningMessages.length, 0);
  assert(doc.text.includes(" * 渲染名称模板 render(name)，参见 格式化器"));
  assert(doc.text.includes("  const tpl = `<p>{@code keep}</p> /** <p>{@link Keep}</p> */ ${name}`;"));
  assert(doc.text.includes("  /** 正则匹配 */"));
  assert(doc.text.includes("  const re = /<p>\\{@code keep\\}<\\/p>/gi;"));

  // Direct check: template ${...} expression cleans inner JSDoc while keeping outer template literal text untouched
  const nestedTpl = "const s = `<p>{@code keep}</p> ${/** <p>{@code expr}</p> */ name} <br/>`;";
  assert.strictEqual(
    stripDocCommentTags(nestedTpl, "javascript"),
    "const s = `<p>{@code keep}</p> ${/** expr */ name} <br/>`;"
  );
});

test(S6, "S6-22", "stripDocCommentTags leaves regular /* ... */ comments, // comments, and Python docstrings untouched", () => {
  const { stripDocCommentTags } = getInternalFns();
  const javaNonDoc = "/* <p>{@code keepBlock}</p> */\n// <p>{@link KeepLine}</p>\nclass A {}\n";
  assert.strictEqual(stripDocCommentTags(javaNonDoc, "java"), javaNonDoc);

  const pySrc = '"""<p>{@code keepPy}</p>"""\ndef f():\n    return 1\n';
  assert.strictEqual(stripDocCommentTags(pySrc, "python"), pySrc);
});

test(S6, "S6-23", "runCommentGeneration on IntfaceDemo1 merges // comments, strips Javadoc tags, and passes verifyCodePreserved", async () => {
  resetUiState();
  const { verifyCodePreserved } = getInternalFns();
  const src = [
    "package com.ly.collections;",
    "",
    "public class IntfaceDemo1 {",
    "    public static void main(String[] args) {",
    "        Duck d = new Duck();",
    "        d.fly();",
    "    }",
    "}",
    "",
    "interface Fly {",
    "    // default方法，必须 default且展开方法，这个不是抽象方法",
    "    public default void fly() {",
    '        System.out.println("我在飞");',
    "    }",
    "    // 抽象方法",
    "    abstract void flyHigh();",
    "    // 抽象方法，如果类不实现就会报错",
    "    public void flyLow();",
    "}",
    "",
    "interface Run {",
    "    default void run() {",
    '        System.out.println("我在跑");',
    "    }",
    "    public void runFast();",
    "    // 抽象方法",
    "    public abstract void runLow();",
    "}",
    "",
    "class Duck implements Fly, Run {",
    "    @Override",
    "    public void fly() {",
    '        System.out.println("鸭子扇动翅膀在飞");',
    "    }",
    "    @Override",
    "    public void flyLow() {",
    '        System.out.println("鸭子低空飞行");',
    "    }",
    "    @Override",
    "    public void runFast() {",
    '        System.out.println("鸭子快速奔跑");',
    "    }",
    "    @Override",
    "    public void flyHigh() {",
    '        System.out.println("鸭子高空飞行");',
    "    }",
    "    @Override",
    "    public void run() {",
    '        System.out.println("鸭子摇摇摆摆在跑");',
    "    }",
    "    @Override",
    "    public void runLow() {",
    '        System.out.println("鸭子慢慢跑");',
    "    }",
    "}",
    "",
  ].join("\n");

  const noisyModelOutput = [
    "package com.ly.collections;",
    "",
    "/**",
    " * <p>接口多实现演示入口类，测试 {@link Duck} 对 {@link Fly} 与 {@link Run} 的实现。</p>",
    " */",
    "public class IntfaceDemo1 {",
    "    /** <p>程序主入口，调用 {@code d.fly()}</p> */",
    "    public static void main(String[] args) {",
    "        Duck d = new Duck();",
    "        d.fly();",
    "    }",
    "}",
    "",
    "/** <p>飞行能力接口</p> */",
    "interface Fly {",
    "    /**",
    "     * <p>默认飞行方法（default 方法提供默认实现，非抽象方法）</p>",
    "     * <br/>",
    "     */",
    "    public default void fly() {",
    '        System.out.println("我在飞");',
    "    }",
    "    /** 抽象高空飞行方法，参见 {@link #flyLow()} */",
    "    abstract void flyHigh();",
    "    /** 抽象低空飞行方法，实现类必须重写 */",
    "    public void flyLow();",
    "}",
    "",
    "/** 奔跑能力接口 */",
    "interface Run {",
    "    /** 默认奔跑方法 */",
    "    default void run() {",
    '        System.out.println("我在跑");',
    "    }",
    "    /** 快速奔跑抽象方法 */",
    "    public void runFast();",
    "    /** 慢速奔跑抽象方法 */",
    "    public abstract void runLow();",
    "}",
    "",
    "/** 鸭子类，同时实现 {@link Fly} 与 {@link Run} 接口 */",
    "class Duck implements Fly, Run {",
    "    @Override",
    "    public void fly() {",
    '        System.out.println("鸭子扇动翅膀在飞");',
    "    }",
    "    @Override",
    "    public void flyLow() {",
    '        System.out.println("鸭子低空飞行");',
    "    }",
    "    @Override",
    "    public void runFast() {",
    '        System.out.println("鸭子快速奔跑");',
    "    }",
    "    @Override",
    "    public void flyHigh() {",
    '        System.out.println("鸭子高空飞行");',
    "    }",
    "    @Override",
    "    public void run() {",
    '        System.out.println("鸭子摇摇摆摆在跑");',
    "    }",
    "    @Override",
    "    public void runLow() {",
    '        System.out.println("鸭子慢慢跑");',
    "    }",
    "}",
    "",
  ].join("\n");

  const doc = new FakeDocument(src, "java", { name: "IntfaceDemo1.java" });
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);
  enqueueHandlers(makeChatSSE([noisyModelOutput]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();

  assert.strictEqual(ed.editCalls, 1);
  assert.strictEqual(warningMessages.length, 0);
  assert.deepStrictEqual(verifyCodePreserved(src, doc.text, "java"), { ok: true });
  for (const forbidden of ["<p>", "</p>", "<br", "{@link", "{@code", "{@literal"]) {
    assert(!doc.text.includes(forbidden), `forbidden tag ${forbidden} remained in:\n${doc.text}`);
  }
  assert(!/^\s*\*\s*$/m.test(doc.text), "no newly-emptied * lines should remain");
});

test(S6, "S6-24", "tag-stripped Java outputs (packaged IntfaceDemo1 + string/text-block literals) compile cleanly in JDK 21 javac", async () => {
  resetUiState();
  const { verifyCodePreserved } = getInternalFns();
  const intfaceSrc = [
    "package com.ly.collections;",
    "public class IntfaceDemo1 {",
    "    public static void main(String[] args) {",
    "        Duck d = new Duck();",
    "        d.fly();",
    "    }",
    "}",
    "interface Fly {",
    "    public default void fly() { System.out.println(\"我在飞\"); }",
    "    abstract void flyHigh();",
    "    public void flyLow();",
    "}",
    "interface Run {",
    "    default void run() { System.out.println(\"我在跑\"); }",
    "    public void runFast();",
    "    public abstract void runLow();",
    "}",
    "class Duck implements Fly, Run {",
    "    @Override public void fly() { System.out.println(\"鸭子扇动翅膀在飞\"); }",
    "    @Override public void flyLow() { System.out.println(\"鸭子低空飞行\"); }",
    "    @Override public void runFast() { System.out.println(\"鸭子快速奔跑\"); }",
    "    @Override public void flyHigh() { System.out.println(\"鸭子高空飞行\"); }",
    "    @Override public void run() { System.out.println(\"鸭子摇摇摆摆在跑\"); }",
    "    @Override public void runLow() { System.out.println(\"鸭子慢慢跑\"); }",
    "}",
    "",
  ].join("\n");

  const intfaceModel = [
    "package com.ly.collections;",
    "/** <p>演示 {@link Duck} 实现 {@link Fly} 与 {@link Run}</p> */",
    "public class IntfaceDemo1 {",
    "    /** <p>入口方法，调用 {@code d.fly()}</p> */",
    "    public static void main(String[] args) {",
    "        Duck d = new Duck();",
    "        d.fly();",
    "    }",
    "}",
    "/** <ul><li>飞行接口 {@link #flyHigh()}</li></ul> */",
    "interface Fly {",
    "    /** <p>默认飞行</p><br/> */",
    "    public default void fly() { System.out.println(\"我在飞\"); }",
    "    /** 高空飞行 {@link Fly#flyLow 低空飞行} */",
    "    abstract void flyHigh();",
    "    /** 低空飞行 */",
    "    public void flyLow();",
    "}",
    "/** 奔跑接口 */",
    "interface Run {",
    "    default void run() { System.out.println(\"我在跑\"); }",
    "    public void runFast();",
    "    public abstract void runLow();",
    "}",
    "/** 鸭子实现类 */",
    "class Duck implements Fly, Run {",
    "    @Override public void fly() { System.out.println(\"鸭子扇动翅膀在飞\"); }",
    "    @Override public void flyLow() { System.out.println(\"鸭子低空飞行\"); }",
    "    @Override public void runFast() { System.out.println(\"鸭子快速奔跑\"); }",
    "    @Override public void flyHigh() { System.out.println(\"鸭子高空飞行\"); }",
    "    @Override public void run() { System.out.println(\"鸭子摇摇摆摆在跑\"); }",
    "    @Override public void runLow() { System.out.println(\"鸭子慢慢跑\"); }",
    "}",
    "",
  ].join("\n");

  const litSrc = [
    "public class JavaTagLiteralsCompile {",
    '    public String inline = "<p>{@code keep}</p>";',
    "    public String block() {",
    '        return """',
    "                <p>{@code keep}</p>",
    "                {@link Order#save 保存订单}",
    '                """;',
    "    }",
    "    public boolean lt(int x, int y) { return x < y; }",
    "}",
    "",
  ].join("\n");

  const litModel = [
    "/**",
    " * <p>保留字符串与文本块字面量，支持 {@literal x < y} 与 {@link Order#save 保存订单}</p>",
    " * <br/>",
    " */",
    "public class JavaTagLiteralsCompile {",
    '    /** <p>字段字面量 {@code inline}</p> */',
    '    public String inline = "<p>{@code keep}</p>";',
    "    /** <p>文本块方法 {@link #lt(int, int)}</p> */",
    "    public String block() {",
    '        return """',
    "                <p>{@code keep}</p>",
    "                {@link Order#save 保存订单}",
    '                """;',
    "    }",
    "    /** 判断 {@literal x < y} */",
    "    public boolean lt(int x, int y) { return x < y; }",
    "}",
    "",
  ].join("\n");

  const doc1 = new FakeDocument(intfaceSrc, "java", { name: "IntfaceDemo1.java" });
  const ed1 = new FakeEditor(doc1);
  setActiveEditor(ed1);
  enqueueHandlers(makeChatSSE([intfaceModel]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed1.editCalls, 1);
  assert.deepStrictEqual(verifyCodePreserved(intfaceSrc, doc1.text, "java"), { ok: true });

  const doc2 = new FakeDocument(litSrc, "java", { name: "JavaTagLiteralsCompile.java" });
  const ed2 = new FakeEditor(doc2);
  setActiveEditor(ed2);
  enqueueHandlers(makeChatSSE([litModel]));
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed2.editCalls, 1);
  assert.deepStrictEqual(verifyCodePreserved(litSrc, doc2.text, "java"), { ok: true });
  assert(doc2.text.includes('"<p>{@code keep}</p>"'));
  assert(doc2.text.includes("                <p>{@code keep}</p>"));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-s6-javac-"));
  try {
    const pkgDir = path.join(tmpDir, "com", "ly", "collections");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "out"), { recursive: true });
    const f1 = path.join(pkgDir, "IntfaceDemo1.java");
    const f2 = path.join(tmpDir, "JavaTagLiteralsCompile.java");
    fs.writeFileSync(f1, doc1.text, "utf8");
    fs.writeFileSync(f2, doc2.text, "utf8");
    const p = spawnSync(
      JAVAC,
      ["-J-Duser.language=en", "-J-Duser.country=US", "-proc:none", "-encoding", "UTF-8", "-d", path.join(tmpDir, "out"), f1, f2],
      { cwd: tmpDir, encoding: "utf8", timeout: 60000 }
    );
    if (p.error) throw p.error;
    assert.strictEqual(p.status, 0, `javac failed (${p.status}):\n${(p.stdout || "") + (p.stderr || "")}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  assert(!fs.existsSync(tmpDir), "temp javac dir must be cleaned up");
});

test(S6, "S6-25", "regression: single hover bar at hint EOL inside multi-line selection, plus EOL pill hover for single-line sub-selection", async () => {
  resetUiState();
  const flySrc = [
    "interface Fly {",
    "    public default void fly() {",
    '        System.out.println("我在飞");',
    "    }",
    "    abstract void flyHigh();",
    "    public void flyLow();",
    "}",
  ].join("\n");
  const doc = new FakeDocument(flySrc, "java");
  const ed = new FakeEditor(
    doc,
    new Selection(new Position(0, 0), new Position(6, 1)),
    { visibleRanges: [new Range(new Position(0, 0), new Position(6, 1))] }
  );
  setActiveEditor(ed);
  fireSelectionChange(ed);
  await sleep(190);

  const deco = getSelectionHintDeco();
  const items = ed._decorations.get(deco);
  assert.strictEqual(items.length, 1);
  const hintPos = items[0].range.start;
  assert.strictEqual(hintPos.line, 3);

  // Collect hovers as VS Code does (decoration hoverMessage + matching HoverProviders)
  const collected = [];
  if (items[0].hoverMessage) collected.push(items[0].hoverMessage);
  for (const reg of capturedHoverRegs) {
    if (reg.sel.scheme && reg.sel.scheme !== doc.uri.scheme) continue;
    if (reg.sel.language && reg.sel.language !== doc.languageId) continue;
    const h = reg.provider.provideHover(doc, hintPos);
    if (h) collected.push(h);
  }
  assert.strictEqual(collected.length, 1, `expected exactly 1 hover bar at hint EOL, got ${collected.length}`);

  // Single-line sub-expression selection: inside selection & EOL hint pill hover; unselected tokens do not; clearing clears EOL hover
  const subSrc = "    int res = compute(a + b) + offset;\n";
  const doc2 = new FakeDocument(subSrc, "java");
  const sCol = subSrc.indexOf("a + b");
  const eCol = sCol + "a + b".length;
  const ed2 = new FakeEditor(
    doc2,
    new Selection(new Position(0, sCol), new Position(0, eCol)),
    { visibleRanges: [new Range(new Position(0, 0), new Position(0, subSrc.length - 1))] }
  );
  setActiveEditor(ed2);
  fireSelectionChange(ed2);
  await sleep(190);

  const hoverProv = capturedHoverRegs[0].provider;
  const eolCol = doc2.lineAt(0).text.length;
  assert(hoverProv.provideHover(doc2, new Position(0, sCol + 1)) instanceof Hover);
  assert.strictEqual(hoverProv.provideHover(doc2, new Position(0, subSrc.indexOf("offset"))), null);
  assert(hoverProv.provideHover(doc2, new Position(0, eolCol)) instanceof Hover);

  ed2.selection = new Selection(new Position(0, 0), new Position(0, 0));
  fireSelectionChange(ed2);
  assert.strictEqual(hoverProv.provideHover(doc2, new Position(0, eolCol)), null);
});

// ════════════════════════════════════════════════════════════════════════════
// SUITE 7: Plain-Text UI, 5 Thinking Tiers & Switchers (8 cases)
// ════════════════════════════════════════════════════════════════════════════
const S7 = "7. Plain-Text UI, 5 Thinking Tiers & Switchers";
const UI_EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

test(S7, "S7-01", "package.json contributes.commands, menus, and configuration contain ZERO emojis", () => {
  const pkg = loadPkg();
  const sections = {
    commands: pkg.contributes.commands,
    menus: pkg.contributes.menus,
    configuration: pkg.contributes.configuration,
  };
  for (const [label, section] of Object.entries(sections)) {
    const serialized = JSON.stringify(section);
    assert(!UI_EMOJI_RE.test(serialized), `unexpected emoji in package.json contributes.${label}`);
  }
  const expectedTitles = {
    "dsAutocomplete.inlineEdit": "DS: AI 修改选中代码…",
    "dsAutocomplete.inlineEditOptimize": "DS: 优化选中代码",
    "dsAutocomplete.inlineEditFixBugs": "DS: 找出并修复选中代码 Bug",
    "dsAutocomplete.generateComments": "DS: 为选中代码生成注释",
    "dsAutocomplete.generateFileComments": "DS: 为当前文件生成注释",
    "dsAutocomplete.switchThinking": "DS: 切换思考强度",
  };
  for (const cmd of pkg.contributes.commands) {
    assert(!UI_EMOJI_RE.test(cmd.title), `command title contains emoji: ${cmd.command} -> ${cmd.title}`);
    if (Object.prototype.hasOwnProperty.call(expectedTitles, cmd.command)) {
      assert.strictEqual(cmd.title, expectedTitles[cmd.command], `unexpected title for ${cmd.command}`);
    }
  }
});

test(S7, "S7-02", "extension.js non-comment code & runtime UI strings (CodeActions, hint, hover, QuickPick) contain ZERO emojis", async () => {
  resetUiState();
  const extPath = path.join(ROOT, "extension.js");
  const extSrc = fs.readFileSync(extPath, "utf8");
  const { scanCodeLexemes } = getInternalFns();
  const tokens = scanCodeLexemes(extSrc, "javascript").tokens;
  const emojiToken = tokens.find((t) => UI_EMOJI_RE.test(t));
  assert.strictEqual(emojiToken, undefined, `unexpected emoji in extension.js non-comment token: ${emojiToken}`);
  const lines = extSrc.split(/\r?\n/);
  lines.forEach((line, idx) => {
    if (UI_EMOJI_RE.test(line)) {
      assert(/^\s*\/\//.test(line), `unexpected emoji on non-comment extension.js line ${idx + 1}: ${line}`);
    }
  });

  // CodeActionProvider titles
  const doc = new FakeDocument("int x = 1 + 2;\n", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 14)));
  setActiveEditor(ed);
  const actions = capturedCodeActionRegs[0].provider.provideCodeActions(
    doc,
    new Range(new Position(0, 0), new Position(0, 14))
  );
  assert.deepStrictEqual(
    actions.map((a) => a.title),
    [
      "DS: AI 修改选中代码…",
      "DS: 优化选中代码",
      "DS: 找出并修复选中代码 Bug",
      "DS: 为选中代码生成注释",
    ]
  );
  for (const a of actions) {
    assert(!UI_EMOJI_RE.test(a.title), `CodeAction title has emoji: ${a.title}`);
    assert(!UI_EMOJI_RE.test(a.command.title), `CodeAction command.title has emoji: ${a.command.title}`);
  }

  // scheduleSelectionHint + buildSelectionActionMarkdown (HoverProvider)
  fireSelectionChange(ed);
  await sleep(190);
  const deco = getSelectionHintDeco();
  const hintText = ed._decorations.get(deco)[0].renderOptions.after.contentText;
  assert.strictEqual(hintText, "  AI 修改 (Ctrl+Alt+K) · 右键生成注释");
  assert(!UI_EMOJI_RE.test(hintText));

  const hover = capturedHoverRegs[0].provider.provideHover(doc, new Position(0, 4));
  const hoverMd = hover.contents[0].value;
  assert(!UI_EMOJI_RE.test(hoverMd), `Hover MarkdownString has emoji: ${hoverMd}`);
  for (const part of [
    "[输入要求修改](command:dsAutocomplete.inlineEdit)",
    "[优化代码](command:dsAutocomplete.inlineEditOptimize)",
    "[找Bug并修复](command:dsAutocomplete.inlineEditFixBugs)",
    "[生成注释](command:dsAutocomplete.generateComments)",
    "[思考: Fast](command:dsAutocomplete.switchThinking)",
  ]) {
    assert(hoverMd.includes(part), `Hover MarkdownString missing ${part}`);
  }

  // promptInlineEditInstruction QuickPick & custom item "执行要求: ..."
  quickPickHandler = (qp) => {
    assert(!UI_EMOJI_RE.test(qp.title || ""));
    assert(!UI_EMOJI_RE.test(qp.placeholder || ""));
    for (const item of qp.items) {
      assert(!UI_EMOJI_RE.test(item.label || ""), `preset QuickPick label has emoji: ${item.label}`);
      assert(!UI_EMOJI_RE.test(item.description || ""), `preset QuickPick desc has emoji: ${item.description}`);
    }
    qp._type("提取公共方法");
    assert.strictEqual(qp.items[0].label, "执行要求: 提取公共方法");
    assert(!UI_EMOJI_RE.test(qp.items[0].label));
    qp._cancel();
  };
  await commandHandlers["dsAutocomplete.inlineEdit"]();
  assert.strictEqual(quickPickCreatedCount, 1);
});

test(S7, "S7-03", "package.json schema defines 5 chatThinking tiers (default 'fast') and editor/context switchThinking menu", () => {
  const pkg = loadPkg();
  const thinkProp = pkg.contributes.configuration.properties["dsAutocomplete.chatThinking"];
  assert(thinkProp, "missing dsAutocomplete.chatThinking");
  assert.deepStrictEqual(thinkProp.enum, ["fast", "low", "medium", "high", "max"]);
  assert.strictEqual(thinkProp.default, "fast");
  assert(Array.isArray(thinkProp.enumDescriptions) && thinkProp.enumDescriptions.length === 5);

  const switchCmd = pkg.contributes.commands.find((c) => c.command === "dsAutocomplete.switchThinking");
  assert(switchCmd, "missing dsAutocomplete.switchThinking command");
  assert.strictEqual(switchCmd.title, "DS: 切换思考强度");

  const ctxMenu = pkg.contributes.menus["editor/context"];
  const switchMenu = ctxMenu.find((m) => m.command === "dsAutocomplete.switchThinking");
  assert(switchMenu, "missing editor/context entry for dsAutocomplete.switchThinking");
  assert.strictEqual(switchMenu.group, "1_dsAutocomplete@3");
  assert.strictEqual(switchMenu.when, "!editorReadonly");
});

test(S7, "S7-04", "5 thinking tiers (fast/low/medium/high/max) send exact thinking, reasoning_effort & max_tokens via commentToCode & inlineEdit", async () => {
  const tiers = [
    { value: "fast", type: "disabled", effort: "none", maxTokens: 8000 },
    { value: "low", type: "enabled", effort: "low", maxTokens: 12000 },
    { value: "medium", type: "enabled", effort: "medium", maxTokens: 14000 },
    { value: "high", type: "enabled", effort: "high", maxTokens: 16000 },
    { value: "max", type: "enabled", effort: "max", maxTokens: 16000 },
  ];

  for (const t of tiers) {
    // commentToCode path (uses thinkCfg.defaultMaxTokens when chatMaxTokens === 0)
    resetUiState();
    settings.commentToCode = true;
    settings.multiLine = true;
    settings.debounceMs = 10;
    settings.chatMaxTokens = 0;
    settings.chatThinking = t.value;
    const cDoc = new FakeDocument(`// compute ${t.value} result\n    `, "java");
    enqueueHandlers(makeChatSSE(["return 42;"]));
    const items = await capturedInlineProvider.provideInlineCompletionItems(
      cDoc,
      new Position(1, 4),
      { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
      makeCancelToken()
    );
    assert(items && items.length === 1, `commentToCode produced no item for tier ${t.value}`);
    assert.strictEqual(serverRequests.length, 1, `expected 1 request for commentToCode ${t.value}`);
    assert.strictEqual(serverRequests[0].url, "/v1/chat/completions");
    assert.deepStrictEqual(serverRequests[0].jsonBody.thinking, { type: t.type });
    assert.strictEqual(serverRequests[0].jsonBody.reasoning_effort, t.effort);
    assert.strictEqual(serverRequests[0].jsonBody.max_tokens, t.maxTokens);
    await commandHandlers["dsAutocomplete.onAccept"]();

    // inlineEdit path
    resetUiState();
    settings.chatThinking = t.value;
    const eDoc = new FakeDocument("int v = 1;\n", "java");
    const eEd = new FakeEditor(eDoc, new Selection(new Position(0, 0), new Position(0, 10)));
    setActiveEditor(eEd);
    enqueueHandlers(makeChatSSE(["int v = 2;"]));
    await commandHandlers["dsAutocomplete.inlineEdit"]("set 2");
    assert.strictEqual(serverRequests.length, 1, `expected 1 request for inlineEdit ${t.value}`);
    assert.strictEqual(serverRequests[0].url, "/v1/chat/completions");
    assert.deepStrictEqual(serverRequests[0].jsonBody.thinking, { type: t.type });
    assert.strictEqual(serverRequests[0].jsonBody.reasoning_effort, t.effort);
    assert.strictEqual(eDoc.text, "int v = 2;\n");
  }
});

test(S7, "S7-05", "backward-compat aliases (undefined/'med'/'none'/'minimal'/'xhigh') map cleanly in commentToCode & inlineEdit", async () => {
  const aliases = [
    { raw: undefined, type: "disabled", effort: "none", maxTokens: 8000 },
    { raw: "med", type: "disabled", effort: "none", maxTokens: 8000 },
    { raw: "none", type: "disabled", effort: "none", maxTokens: 8000 },
    { raw: "minimal", type: "enabled", effort: "low", maxTokens: 12000 },
    { raw: "xhigh", type: "enabled", effort: "high", maxTokens: 16000 },
  ];

  for (const a of aliases) {
    resetUiState();
    settings.commentToCode = true;
    settings.multiLine = true;
    settings.debounceMs = 10;
    settings.chatMaxTokens = 0;
    settings.chatThinking = a.raw;
    const label = a.raw === undefined ? "undef" : a.raw;
    const cDoc = new FakeDocument(`// alias ${label} impl\n    `, "java");
    enqueueHandlers(makeChatSSE(["return 7;"]));
    const items = await capturedInlineProvider.provideInlineCompletionItems(
      cDoc,
      new Position(1, 4),
      { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
      makeCancelToken()
    );
    assert(items && items.length === 1, `commentToCode failed for alias ${label}`);
    assert.strictEqual(serverRequests.length, 1);
    assert.deepStrictEqual(serverRequests[0].jsonBody.thinking, { type: a.type });
    assert.strictEqual(serverRequests[0].jsonBody.reasoning_effort, a.effort);
    assert.strictEqual(serverRequests[0].jsonBody.max_tokens, a.maxTokens);
    await commandHandlers["dsAutocomplete.onAccept"]();

    resetUiState();
    settings.chatThinking = a.raw;
    const eDoc = new FakeDocument("int x = 1;\n", "java");
    const eEd = new FakeEditor(eDoc, new Selection(new Position(0, 0), new Position(0, 10)));
    setActiveEditor(eEd);
    enqueueHandlers(makeChatSSE(["int x = 9;"]));
    await commandHandlers["dsAutocomplete.inlineEdit"]("set 9");
    assert.strictEqual(serverRequests.length, 1);
    assert.deepStrictEqual(serverRequests[0].jsonBody.thinking, { type: a.type });
    assert.strictEqual(serverRequests[0].jsonBody.reasoning_effort, a.effort);
  }
});

test(S7, "S7-06", "Chat-FIM (/v1 inline completion) ALWAYS sends thinking: disabled & reasoning_effort: 'none' even when chatThinking is 'high' or 'max'", async () => {
  for (const tier of ["high", "max"]) {
    resetUiState();
    settings.apiBase = serverBaseUrl + "/v1";
    settings.commentToCode = false;
    settings.debounceMs = 10;
    settings.chatThinking = tier;
    const doc = new FakeDocument(`public class Demo_${tier} {\n    int v_${tier} = `, "java");
    enqueueHandlers(makeChatSSE(["123;\n}"]));
    const items = await capturedInlineProvider.provideInlineCompletionItems(
      doc,
      new Position(1, `    int v_${tier} = `.length),
      { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
      makeCancelToken()
    );
    assert(items && items.length === 1, `Chat-FIM returned no item when chatThinking=${tier}`);
    assert.strictEqual(serverRequests.length, 1);
    assert.strictEqual(serverRequests[0].url, "/v1/chat/completions");
    assert(serverRequests[0].jsonBody.messages[1].content.includes("<CURSOR>"), "expected Chat-FIM <CURSOR> prompt");
    assert.deepStrictEqual(serverRequests[0].jsonBody.thinking, { type: "disabled" });
    assert.strictEqual(serverRequests[0].jsonBody.reasoning_effort, "none");
    await commandHandlers["dsAutocomplete.onAccept"]();
  }
});

test(S7, "S7-07", "switchThinking updates settings.chatThinking, statusBarText, refreshes active selection hint, and updates HoverProvider", async () => {
  resetUiState();
  settings.model = "deepseek-v4.1-flash";
  settings.chatThinking = "fast";
  fireConfigChange("dsAutocomplete.model", "dsAutocomplete.chatThinking");
  assert.strictEqual(statusBarText, "$(symbol-text) DS V4.1 Flash · Fast");

  const doc = new FakeDocument("int sum(int a, int b) {\n    return a + b;\n}\n", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(2, 1)));
  setActiveEditor(ed);
  fireSelectionChange(ed);
  await sleep(190);
  const deco = getSelectionHintDeco();
  assert(deco && ed._decorations.get(deco).length === 1);
  const hoverProvider = capturedHoverRegs[0].provider;
  assert(hoverProvider.provideHover(doc, new Position(1, 6)).contents[0].value.includes("[思考: Fast](command:dsAutocomplete.switchThinking)"));

  const logsBefore = ed.decorationLog.length;
  showQuickPickHandler = (items, opts) => {
    assert.deepStrictEqual(items.map((i) => i.value), ["fast", "low", "medium", "high", "max"]);
    assert(items[0].description.startsWith("当前 · "));
    assert(opts && opts.placeHolder && opts.placeHolder.includes("Fast (极速)"));
    for (const item of items) {
      assert(!UI_EMOJI_RE.test(item.label) && !UI_EMOJI_RE.test(item.description));
    }
    return items.find((i) => i.value === "high");
  };
  await commandHandlers["dsAutocomplete.switchThinking"]();

  assert.strictEqual(settings.chatThinking, "high");
  assert.strictEqual(statusBarText, "$(symbol-text) DS V4.1 Flash · High");
  assert(statusBarTooltip.includes("High (深度)"));
  assert(!UI_EMOJI_RE.test(statusBarText) && !UI_EMOJI_RE.test(statusBarTooltip));
  assert(infoMessages.some((m) => m.msg.includes("High (深度)") && !UI_EMOJI_RE.test(m.msg)));

  await sleep(100);
  assert(ed.decorationLog.length > logsBefore, "active selection hint must refresh after switching thinking level");
  const updatedHover = hoverProvider.provideHover(doc, new Position(1, 6)).contents[0].value;
  assert(updatedHover.includes("[思考: High](command:dsAutocomplete.switchThinking)"), `expected updated hover link, got: ${updatedHover}`);

  // Cancelling switchThinking keeps settings untouched
  showQuickPickHandler = () => null;
  await commandHandlers["dsAutocomplete.switchThinking"]();
  assert.strictEqual(settings.chatThinking, "high");
});

test(S7, "S7-08", "switchModel handles thinking items, model items, and vendor-prefixed models (vendor-ai/deepseek-v4.1-flash) cleanly", async () => {
  resetUiState();
  settings.model = "vendor-ai/deepseek-v4.1-flash";
  settings.chatThinking = "fast";
  fireConfigChange("dsAutocomplete.model", "dsAutocomplete.chatThinking");
  assert.strictEqual(statusBarText, "$(symbol-text) DS V4.1 Flash · Fast");

  const doc = new FakeDocument("int x = 1;\n", "java");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 10)));
  setActiveEditor(ed);
  fireSelectionChange(ed);
  await sleep(190);
  const logsBefore = ed.decorationLog.length;

  // 1) Pick a thinking item inside switchModel
  showQuickPickHandler = (items) => {
    const seps = items.filter((i) => i.kind === mockVscode.QuickPickItemKind.Separator);
    assert.strictEqual(seps.length, 2, "expected 2 QuickPickItemKind.Separator items");
    const thinkItems = items.filter((i) => i.kind === "thinking");
    const modelItems = items.filter((i) => i.kind === "model");
    assert.deepStrictEqual(thinkItems.map((i) => i.value), ["fast", "low", "medium", "high", "max"]);
    assert.strictEqual(modelItems.length, 4, "vendor-prefixed known model should match built-in without duplicate custom entry");
    assert(modelItems[0].description.startsWith("当前 · "), "vendor-prefixed model should be marked current");
    for (const it of items) {
      assert(!UI_EMOJI_RE.test(it.label || "") && !UI_EMOJI_RE.test(it.description || ""));
    }
    return thinkItems.find((i) => i.value === "max");
  };
  await commandHandlers["dsAutocomplete.switchModel"]();
  assert.strictEqual(settings.chatThinking, "max");
  assert.strictEqual(settings.model, "vendor-ai/deepseek-v4.1-flash");
  assert.strictEqual(statusBarText, "$(symbol-text) DS V4.1 Flash · Max");
  await sleep(100);
  assert(ed.decorationLog.length > logsBefore, "selection hint should refresh when switching thinking via switchModel");
  assert(
    capturedHoverRegs[0].provider.provideHover(doc, new Position(0, 3)).contents[0].value.includes("[思考: Max](command:dsAutocomplete.switchThinking)")
  );

  // 2) Pick a model item inside switchModel
  showQuickPickHandler = (items) => items.find((i) => i.kind === "model" && i.value === "deepseek-v4-pro");
  await commandHandlers["dsAutocomplete.switchModel"]();
  assert.strictEqual(settings.model, "deepseek-v4-pro");
  assert.strictEqual(statusBarText, "$(symbol-text) DS V4 Pro · Max");
  assert(infoMessages.some((m) => m.msg === "DS Autocomplete → DeepSeek V4 Pro"));

  // 3) Unlisted vendor-prefixed custom model appears cleanly in switchModel and can switch back
  settings.model = "custom-proxy/my-model";
  fireConfigChange("dsAutocomplete.model");
  assert.strictEqual(statusBarText, "$(symbol-text) DS custom-proxy/my-model · Max");
  showQuickPickHandler = (items) => {
    const modelItems = items.filter((i) => i.kind === "model");
    assert.strictEqual(modelItems.length, 5);
    assert.strictEqual(modelItems[0].value, "custom-proxy/my-model");
    assert.strictEqual(modelItems[0].description, "当前自定义模型");
    return modelItems.find((i) => i.value === "deepseek-v4.1-flash");
  };
  await commandHandlers["dsAutocomplete.switchModel"]();
  assert.strictEqual(settings.model, "deepseek-v4.1-flash");
  assert.strictEqual(statusBarText, "$(symbol-text) DS V4.1 Flash · Max");
});

// ── Main Runner ─────────────────────────────────────────────────────────────
async function main() {
  await startServer();
  resetUiState();
  activateExtension();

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
      const msg = err && err.message ? err.message : String(err);
      results.push({ ...c, status: "FAIL", error: msg, durationMs: dt });
      console.log(`  [FAIL] ${c.id} ${c.name} (${dt}ms)\n         -> ${msg}`);
    }
  }

  const suites = [...new Set(results.map((r) => r.suite))];
  console.log("\n========================================================================");
  console.log("SUMMARY BY SUITE");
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
  if (batch.ran) console.log(`javac batch: exit=${batch.exit} tmp=${batch.tmp} cleaned=${batch.cleaned}`);
  if (failed.length) {
    console.log("\nFAILED CASES DETAIL:");
    for (const f of failed) console.log(`  - [${f.id}] (${f.suite}) ${f.name}\n      Reason: ${f.error.split("\n")[0]}`);
  }

  await closeServer();
  ext.deactivate();
  process.exit(failed.length > 0 ? 1 : 0);
}

main().catch(async (err) => {
  console.error("FATAL HARNESS ERROR:", err);
  await closeServer();
  process.exit(2);
});
