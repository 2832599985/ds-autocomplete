// Deterministic unit & integration suite for Cursor Tab Feature Parity (Phase 0 ~ Phase 4)
// Run: node test/cursor-parity-test.js

"use strict";

const assert = require("assert");
const http = require("http");
const Module = require("module");
const os = require("os");
const path = require("path");
const fs = require("fs");

const ROOT = path.resolve(__dirname, "..");
const PKG_PATH = path.join(ROOT, "package.json");

const defaultSettings = {
  enabled: true,
  apiKey: "test-cursor-parity-key",
  model: "deepseek-chat",
  apiBase: "http://127.0.0.1:0/beta/completions",
  maxTokens: 200,
  temperature: 0,
  debounceMs: 12,
  requestTimeoutMs: 5000,
  multiLine: true,
  commentToCode: true,
  suggestInComments: "prose",
  filterWhitespaceOnly: true,
  preferIdeLookupOnTab: true,
  cursorPrediction: true,
  autoImport: true,
  tabInPeek: true,
  adaptiveSilenceGate: true,
  suggestLookaheadLive: false,
  nesInlineDiff: true,
  nesModel: "",
  nesApiBase: "",
  nesApiKey: "",
  nesPromptFormat: "json",
  contextIncludeClipboard: false,
  contextIncludeTerminalErrors: false,
  contextIncludeGitDiff: false,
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
  cacheEnabled: true,
  negativeCacheEnabled: true,
};

let settings = { ...defaultSettings };
let serverBaseUrl = "";
let nesServerBaseUrl = "";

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

let _docSeq = 0;
class FakeDocument {
  constructor(text, lang = "typescript", opts = {}) {
    this.languageId = lang;
    this.eol = opts.crlf || text.includes("\r\n") ? "\r\n" : "\n";
    const id = ++_docSeq;
    const scheme = opts.scheme || "file";
    const base = opts.name || `CursorParity${id}.${lang}`;
    const fsPath =
      opts.fsPath !== undefined
        ? opts.fsPath
        : scheme === "file"
          ? `/workspace/cp${id}/${base}`
          : `/${base}`;
    const uriStr =
      opts.uriStr || (scheme === "file" ? `file://${fsPath}` : `${scheme}:${base}`);
    this.uri = { scheme, fsPath, path: fsPath, toString: () => uriStr };
    this.version = opts.version || 1;
    this.isReadonly = !!opts.isReadonly;
    this.isDirty = !!opts.isDirty;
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
    this.lineCount = this._lines.length;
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
    this.selections = opts.selections || [this.selection];
    this.viewColumn = opts.viewColumn !== undefined ? opts.viewColumn : 1;
    this.visibleRanges = opts.visibleRanges || [
      new Range(new Position(0, 0), new Position(Math.max(0, document.lineCount - 1), 0)),
    ];
    this.options = opts.options || { tabSize: 2, insertSpaces: true };
    this._decorations = new Map();
    this.revealedRanges = [];
    this.editCalls = 0;
  }
  setDecorations(decoType, items) {
    this._decorations.set(decoType, items);
  }
  revealRange(range, revealType) {
    this.revealedRanges.push({ range, revealType });
  }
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
    let cursorOffset = null;
    const mapped = ops
      .map((op) => {
        if (op.type === "replace") {
          const s = this.document.offsetAt(op.range.start);
          const e = this.document.offsetAt(op.range.end);
          return { s: Math.min(s, e), e: Math.max(s, e), t: op.text, isInsert: false };
        }
        if (op.type === "insert") {
          const s = this.document.offsetAt(op.pos);
          return { s, e: s, t: op.text, isInsert: true };
        }
        const s = this.document.offsetAt(op.range.start);
        const e = this.document.offsetAt(op.range.end);
        return { s: Math.min(s, e), e: Math.max(s, e), t: "", isInsert: false };
      })
      .sort((a, b) => (b.s !== a.s ? b.s - a.s : b.e - a.e));
    // Enforce real VS Code TextEditorEdit invariant: overlapping ranges throw!
    for (let i = 0; i + 1 < mapped.length; i++) {
      const hi = mapped[i];
      const lo = mapped[i + 1];
      if (lo.e > hi.s || (lo.s === hi.s && (!lo.isInsert || !hi.isInsert))) {
        throw new Error("Overlapping ranges are not allowed!");
      }
    }
    for (const m of mapped) {
      text = text.slice(0, m.s) + m.t + text.slice(m.e);
      if (m.isInsert && cursorOffset === null) {
        cursorOffset = m.s + m.t.length;
      }
    }
    this.document.version++;
    this.document._setText(text);
    if (cursorOffset !== null) {
      const p = this.document.positionAt(cursorOffset);
      this.selection = new Selection(p, p);
      this.selections = [this.selection];
    }
    return true;
  }
}

let capturedInlineProvider = null;
const commandHandlers = {};
let docChangeListeners = [];
let diagChangeListeners = [];
let selectionChangeListeners = [];
let openDocuments = [];
let notebookDocuments = [];
let workspaceFolders = [];
let diagnosticsByUri = new Map();
let hoverProviderResult = null;
let hoverDelayMs = 0;
let clipboardText = "";
let contextKeys = {};
let executedCommands = [];
let statusBarText = "";
let statusBarTooltip = null;
let showQuickPickHandler = null;
let openedDocumentsLog = [];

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
  TextDocumentChangeReason: { Undo: 1, Redo: 2 },
  TextEditorRevealType: { Default: 0, InCenter: 1, InCenterIfOutsideViewport: 2, AtTop: 3 },
  OverviewRulerLane: { Left: 1, Center: 2, Right: 4, Full: 7 },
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
    constructor() { this.ops = []; }
    delete(uri, range) { this.ops.push({ type: "delete", uri, range }); }
  },
  workspace: {
    get workspaceFolders() { return workspaceFolders; },
    get textDocuments() { return openDocuments; },
    get notebookDocuments() { return notebookDocuments; },
    getWorkspaceFolder: (uri) => {
      if (!uri || !workspaceFolders.length) return null;
      const p = String(uri.fsPath || uri.path || "").replace(/\\/g, "/");
      for (const wf of workspaceFolders) {
        const root = String(wf.uri.fsPath || "").replace(/\\/g, "/");
        if (p.startsWith(root)) return wf;
      }
      return workspaceFolders[0];
    },
    openTextDocument: async (uriOrPath) => {
      const targetStr = typeof uriOrPath === "string" ? uriOrPath : uriOrPath.toString();
      const found = openDocuments.find(
        (d) => d.uri.toString() === targetStr || d.uri.fsPath === (uriOrPath && uriOrPath.fsPath)
      );
      if (found) return found;
      const created = new FakeDocument("// opened target\nexport const target = 1;\n", "typescript", {
        uriStr: targetStr,
      });
      openDocuments.push(created);
      return created;
    },
    applyEdit: async () => true,
    getConfiguration: () => ({
      get: (k) => settings[k],
      update: async (k, v) => { settings[k] = v; },
    }),
    onDidChangeTextDocument: (fn) => { docChangeListeners.push(fn); return { dispose() {} }; },
    onDidChangeConfiguration: () => ({ dispose() {} }),
    fs: {
      isWritableFileSystem: (scheme) => !["output", "git", "debug", "vscode-scm"].includes(String(scheme)),
    },
  },
  languages: {
    registerInlineCompletionItemProvider: (_sel, provider) => {
      capturedInlineProvider = provider;
      return { dispose() {} };
    },
    registerCodeActionsProvider: () => ({ dispose() {} }),
    registerHoverProvider: () => ({ dispose() {} }),
    getDiagnostics: (uri) => {
      if (!uri) return [];
      return diagnosticsByUri.get(uri.toString()) || [];
    },
    onDidChangeDiagnostics: (fn) => {
      diagChangeListeners.push(fn);
      return { dispose() {} };
    },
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
    showInputBox: async () => undefined,
    withProgress: async (_opts, task) => task({ report() {} }, makeCancelToken()),
    showQuickPick: async (items, opts) => (showQuickPickHandler ? showQuickPickHandler(items, opts) : null),
    showInformationMessage: async () => undefined,
    showWarningMessage: async () => undefined,
    showTextDocument: async (doc) => {
      openedDocumentsLog.push(doc.uri.toString());
      const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 0)));
      mockVscode.window.activeTextEditor = ed;
      mockVscode.window.visibleTextEditors = [ed];
      return ed;
    },
    activeTextEditor: null,
    visibleTextEditors: [],
    onDidChangeTextEditorSelection: (fn) => {
      selectionChangeListeners.push(fn);
      return { dispose() {} };
    },
    onDidChangeActiveTextEditor: () => ({ dispose() {} }),
    onDidChangeTextEditorVisibleRanges: () => ({ dispose() {} }),
    onDidEndTerminalShellExecution: () => ({ dispose() {} }),
    createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
  },
  commands: {
    registerCommand: (id, fn) => {
      commandHandlers[id] = fn;
      return { dispose() {} };
    },
    executeCommand: async (cmd, ...args) => {
      executedCommands.push({ cmd, args });
      if (cmd === "setContext") {
        contextKeys[args[0]] = args[1];
        return undefined;
      }
      if (cmd === "vscode.executeHoverProvider") {
        if (hoverDelayMs > 0) await new Promise((r) => setTimeout(r, hoverDelayMs));
        return hoverProviderResult;
      }
      return undefined;
    },
  },
  env: {
    openExternal: async () => true,
    clipboard: {
      readText: async () => clipboardText,
    },
  },
  extensions: {
    getExtension: () => null,
  },
  Uri: {
    parse: (s) => ({ scheme: s.split(":")[0] || "file", fsPath: s.replace(/^file:\/\//, ""), path: s.replace(/^file:\/\//, ""), toString: () => s }),
    file: (p) => ({ scheme: "file", fsPath: p, path: p, toString: () => `file://${p.replace(/\\/g, "/")}` }),
  },
};

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === "vscode") return mockVscode;
  return origRequire.apply(this, arguments);
};

const ext = origRequire.call(module, path.join(ROOT, "extension.js"));
const stateMod = origRequire.call(module, path.join(ROOT, "src", "state.js"));
const configMod = origRequire.call(module, path.join(ROOT, "src", "config.js"));
const statsMod = origRequire.call(module, path.join(ROOT, "src", "stats.js"));
const cacheMod = origRequire.call(module, path.join(ROOT, "src", "cache.js"));
const constantsMod = origRequire.call(module, path.join(ROOT, "src", "constants.js"));
const postProcessMod = origRequire.call(module, path.join(ROOT, "src", "postProcess.js"));
const contextMod = origRequire.call(module, path.join(ROOT, "src", "contextEngine.js"));
const nextEditMod = origRequire.call(module, path.join(ROOT, "src", "nextEdit.js"));
const uiMod = origRequire.call(module, path.join(ROOT, "src", "ui.js"));
const { state } = stateMod;

let mainServer = null;
let nesServer = null;
let mainRequests = [];
let nesRequests = [];
let mainQueue = [];
let nesQueue = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeFimSSE(chunks, delayMs = 0) {
  return async (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    for (const c of chunks) {
      if (res.writableEnded || res.destroyed) return;
      res.write(`data: ${JSON.stringify({ choices: [{ text: c }] })}\n\n`);
      if (delayMs > 0) await sleep(delayMs);
    }
    if (!res.writableEnded) {
      res.write("data: [DONE]\n\n");
      res.end();
    }
  };
}

function makeChatSSE(chunks, delayMs = 0) {
  return async (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    for (const c of chunks) {
      if (res.writableEnded || res.destroyed) return;
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`);
      if (delayMs > 0) await sleep(delayMs);
    }
    if (!res.writableEnded) {
      res.write("data: [DONE]\n\n");
      res.end();
    }
  };
}

function createTestServer(reqLog, queue) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let jsonBody = null;
        try { jsonBody = JSON.parse(raw); } catch {}
        reqLog.push({ url: req.url, headers: req.headers, jsonBody });
        const fn = queue.shift();
        if (fn) {
          await fn(req, res, jsonBody);
        } else {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write("data: [DONE]\n\n");
          res.end();
        }
      });
    });
    srv.listen(0, "127.0.0.1", () => resolve(srv));
    srv.on("error", reject);
  });
}

function resetHarness(overrides = {}) {
  try { ext.deactivate(); } catch {}
  mainRequests.length = 0;
  nesRequests.length = 0;
  mainQueue.length = 0;
  nesQueue.length = 0;
  docChangeListeners = [];
  diagChangeListeners = [];
  selectionChangeListeners = [];
  openDocuments = [];
  notebookDocuments = [];
  workspaceFolders = [];
  diagnosticsByUri = new Map();
  hoverProviderResult = null;
  hoverDelayMs = 0;
  clipboardText = "";
  contextKeys = {};
  executedCommands = [];
  openedDocumentsLog = [];
  showQuickPickHandler = null;
  mockVscode.window.activeTextEditor = null;
  mockVscode.window.visibleTextEditors = [];
  state.stats = stateMod.createDefaultStats();
  resetSettings(overrides);
  const globalStore = new Map();
  ext.activate({
    subscriptions: [],
    globalState: {
      get: (k) => globalStore.get(k),
      update: async (k, v) => { globalStore.set(k, v); },
    },
    secrets: {
      get: async () => "",
      store: async () => {},
      delete: async () => {},
      onDidChange: () => ({ dispose() {} }),
    },
  });
}

const cases = [];
function addCase(id, name, fn) {
  cases.push({ id, name, fn });
}

// ── Phase 0: Core Correctness, Privacy, Keybindings & Deduplication ──────────

addCase("CP-01", "package.json removes intrusive configurationDefaults, guards !inSnippetMode, and registers Phase 0-4 settings & commands", async () => {
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, "utf8"));
  assert.strictEqual(pkg.contributes.configurationDefaults, undefined, "configurationDefaults must be removed");
  const props = pkg.contributes.configuration.properties;
  for (const key of [
    "dsAutocomplete.preferIdeLookupOnTab",
    "dsAutocomplete.suggestInComments",
    "dsAutocomplete.filterWhitespaceOnly",
    "dsAutocomplete.cursorPrediction",
    "dsAutocomplete.autoImport",
    "dsAutocomplete.tabInPeek",
    "dsAutocomplete.adaptiveSilenceGate",
    "dsAutocomplete.suggestLookaheadLive",
    "dsAutocomplete.nesInlineDiff",
    "dsAutocomplete.nesModel",
    "dsAutocomplete.nesApiBase",
    "dsAutocomplete.nesApiKey",
    "dsAutocomplete.nesPromptFormat",
    "dsAutocomplete.contextIncludeClipboard",
    "dsAutocomplete.contextIncludeTerminalErrors",
    "dsAutocomplete.contextIncludeGitDiff",
  ]) {
    assert(props[key], `missing setting ${key}`);
  }
  const kbs = pkg.contributes.keybindings;
  const acceptLineKb = kbs.find((k) => k.command === "dsAutocomplete.acceptLine");
  assert(acceptLineKb && !acceptLineKb.key.includes("down"), "acceptLine must not hijack ctrl+down");
  assert(acceptLineKb.when.includes("!inSnippetMode"), "acceptLine must yield to snippet mode");
  const nesTabKb = kbs.find((k) => k.command === "dsAutocomplete.acceptNes");
  assert(nesTabKb && nesTabKb.key === "tab" && nesTabKb.when.includes("dsAutocomplete.nesActive") && nesTabKb.when.includes("!suggestWidgetVisible"));
});

addCase("CP-02", "Esc (escapeInline) and Ctrl+Z (Undo) blacklist identical suggestion for 12s & track undoneAfterAccept within 3s", async () => {
  resetHarness();
  const doc = new FakeDocument("function add(a, b) {\n  return \n}\n", "javascript");
  const pos = new Position(1, 9);
  const ed = new FakeEditor(doc, new Selection(pos, pos));
  mockVscode.window.activeTextEditor = ed;

  mainQueue.push(makeFimSSE(["a + b;"]));
  const res1 = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(res1.length, 1);
  assert.strictEqual(res1[0].insertText, "a + b;");

  // User presses Esc -> escapeInline blacklists (uri, line, linePrefix, "a + b;")
  await commandHandlers["dsAutocomplete.escapeInline"]();
  assert(statsMod.isSuggestionBlacklisted(doc.uri.toString(), 1, "  return ", "a + b;"));

  // Immediate automatic re-trigger at exact same anchor returns [] without bouncing back
  const resAfterEsc = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(resAfterEsc.length, 0, "Esc-rejected suggestion must not bounce back in 0ms");

  // Explicit trigger (Alt+\) overrides cooldown blacklist, bypasses stale cache, and boosts repeat temperature
  mainQueue.push(makeFimSSE(["a * b;"]));
  const resExplicit = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Explicit },
    makeCancelToken()
  );
  assert.strictEqual(resExplicit.length, 1, "Explicit trigger must bypass rejection blacklist");
  assert.strictEqual(resExplicit[0].insertText, "a * b;");
  assert(
    mainRequests[mainRequests.length - 1].jsonBody.temperature >= 0.4,
    `Explicit trigger at shown site must boost temperature >= 0.4, got ${mainRequests[mainRequests.length - 1].jsonBody.temperature}`
  );

  // Simulate accepted suggestion followed immediately by Ctrl+Z Undo (< 3s)
  const doc2 = new FakeDocument("const x = ", "javascript");
  const pos2 = new Position(0, 10);
  statsMod.recordAcceptedSuggestion(doc2.uri.toString(), 0, "const x = ", "computeValue();");
  for (const fn of docChangeListeners) {
    fn({
      document: doc2,
      reason: mockVscode.TextDocumentChangeReason.Undo,
      contentChanges: [{ range: new Range(pos2, new Position(0, 25)), text: "" }],
    });
  }
  assert.strictEqual(state.stats.undoneAfterAccept, 1, "Undo within 3s of accept must increment undoneAfterAccept");
  assert(
    statsMod.isSuggestionBlacklisted(doc2.uri.toString(), 0, "const x = ", "computeValue();"),
    "Undone suggestion must be blacklisted against 0ms re-pop"
  );
});

addCase("CP-03", "recoverSuggestion rejects mutated linePrefix cross-talk & typing shrink does not inflate stats.shown", async () => {
  resetHarness();
  const doc = new FakeDocument("const total = ", "typescript");
  const pos0 = new Position(0, 14);
  mainQueue.push(makeFimSSE(["price * qty;"]));
  const r0 = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos0,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(r0.length, 1);
  assert.strictEqual(state.stats.shown, 1);

  // Type 'p', 'r', 'i' along the suggestion -> shrink-on-type must NOT inflate stats.shown!
  for (const typed of ["p", "pr", "pri"]) {
    doc._setText(`const total = ${typed}`);
    const p = new Position(0, 14 + typed.length);
    const rk = await capturedInlineProvider.provideInlineCompletionItems(
      doc,
      p,
      { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
      makeCancelToken()
    );
    assert.strictEqual(rk.length, 1);
  }
  assert.strictEqual(state.stats.shown, 1, "stats.shown must remain 1 across shrink-on-type keystrokes");

  // Now mutate prefix to a completely different identifier of equal length ("let   other = ") and clear lastSuggestion
  state.lastSuggestion = null;
  doc._setText("let   other = ");
  const crossTalk = cacheMod.recoverSuggestion(doc.uri.toString(), new Position(0, 14), doc);
  assert.strictEqual(crossTalk, null, "recoverSuggestion must reject dirty prefix cross-talk");
});

addCase("CP-04", "Auto-close delimiter tolerance hits fastCache across IDE-inserted `)` / `\"` / `` ` `` and deduplicates 1b tail", async () => {
  resetHarness();
  const doc = new FakeDocument("console.log", "javascript");
  const pos0 = new Position(0, 11);
  mainQueue.push(makeFimSSE(['("hello");']));
  const r1 = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos0,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(r1.length, 1);
  assert.strictEqual(r1[0].insertText, '("hello");');

  // User types `(` and IDE auto-inserts `)` so line becomes `console.log()` with cursor at col 12 (`suffixHead = ")"`)
  state.lastSuggestion = null;
  doc._setText("console.log()");
  const posAfterAutoParen = new Position(0, 12);
  const reqCountBefore = mainRequests.length;
  const r2 = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    posAfterAutoParen,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(mainRequests.length, reqCountBefore, "must hit fastCache despite IDE auto-inserted `)` in suffixHead");
  assert.strictEqual(r2.length, 1);
  // Note: suffix already has `)`, so if model output ended with `);` vs `)`, check backtick/quote 1b dedup explicitly:
  assert.strictEqual(
    postProcessMod.dedupInlineAutoCloseTail("world`", "const s = `hello ", "`", "typescript"),
    "world",
    "1b backtick tail dedup must strip duplicate closing backtick"
  );
  assert.strictEqual(
    postProcessMod.dedupInlineAutoCloseTail("arg)", "fn(", ")", "typescript"),
    "arg",
    "1b paren tail dedup must strip duplicate closing paren"
  );
});

addCase("CP-05", "Dual-slot InFlightCompletionCoalescer preserves speculative next-line slot when interactive slot registers", async () => {
  cacheMod.InFlightCompletionCoalescer.clear();
  let specCancelled = false;
  let interCancelled = false;
  const specSlot = cacheMod.InFlightCompletionCoalescer.register(
    "m1",
    "file:///a.ts",
    11,
    "  ",
    "",
    () => { specCancelled = true; },
    { speculative: true }
  );
  const interSlot = cacheMod.InFlightCompletionCoalescer.register(
    "m1",
    "file:///a.ts",
    10,
    "  const a = 1;",
    "",
    () => { interCancelled = true; },
    { speculative: false }
  );
  assert.strictEqual(specCancelled, false, "interactive chainedTab slot on line 10 must NOT cancel speculative prefetch on line 11");
  assert.strictEqual(interCancelled, false);

  // Adopting line 11 finds the speculative slot!
  const adoptedSpec = cacheMod.InFlightCompletionCoalescer.tryAdopt("m1", "file:///a.ts", 11, "  ret", "");
  assert(adoptedSpec && adoptedSpec.slot === specSlot, "line 11 must adopt speculative slot");
  specSlot.complete("return a;");
  interSlot.complete(null);
});

addCase("CP-06", "suggestInComments decouples inline comment prose/off from blank-line commentToCode", async () => {
  // 1) suggestInComments = "off": typing inside `// ...` returns [] immediately
  resetHarness({ suggestInComments: "off", commentToCode: true });
  const docInCmt = new FakeDocument("// calculate user discount", "typescript");
  const rOff = await capturedInlineProvider.provideInlineCompletionItems(
    docInCmt,
    new Position(0, 26),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(rOff.length, 0, "suggestInComments=off must suppress inline trigger inside comment line");

  // 2) suggestInComments = "prose": typing inside `// ...` uses single-line FIM (NOT chat commentToCode!)
  resetHarness({ suggestInComments: "prose", commentToCode: true });
  mainQueue.push(makeFimSSE([" based on tier\nfunction bad() {}"]));
  const rProse = await capturedInlineProvider.provideInlineCompletionItems(
    docInCmt,
    new Position(0, 26),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(rProse.length, 1);
  assert(mainRequests[0].url.includes("/beta/completions"), "prose comment completion must use FIM endpoint, not chat");
  assert(!rProse[0].insertText.includes("\n"), "prose comment completion must be clamped to single line");

  // 3) Blank line AFTER comment still triggers `commentToCode` chat generation!
  const docAfterCmt = new FakeDocument("// return a + b\n", "typescript");
  mainQueue.push(makeChatSSE(["export function sum(a: number, b: number) {\n  return a + b;\n}"]));
  const rCode = await capturedInlineProvider.provideInlineCompletionItems(
    docAfterCmt,
    new Position(1, 0),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(rCode.length, 1);
  assert(mainRequests[mainRequests.length - 1].url.includes("/chat/completions"), "after_comment must still trigger commentToCode chat");
});

addCase("CP-07", "Privacy barrier blocks .env, secrets, lockfiles, minified files (>2000c), and .gitignore / .dsignore / .cursorignore across FIM & context", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ds-ignore-test-"));
  try {
    fs.writeFileSync(path.join(tmpRoot, ".gitignore"), "generated/**\n*.secret.ts\n", "utf8");
    fs.writeFileSync(path.join(tmpRoot, ".cursorignore"), "internal-only/\n", "utf8");
    resetHarness();
    workspaceFolders = [{ uri: { fsPath: tmpRoot, toString: () => `file://${tmpRoot.replace(/\\/g, "/")}` } }];

    const envDoc = new FakeDocument("DEEPSEEK_API_KEY=sk-12345", "plaintext", {
      fsPath: path.join(tmpRoot, ".env.local"),
    });
    const ignoredDoc = new FakeDocument("export const k = 'top-secret';\n", "typescript", {
      fsPath: path.join(tmpRoot, "src", "auth.secret.ts"),
    });
    const cursorIgnoredDoc = new FakeDocument("export const p = 1;\n", "typescript", {
      fsPath: path.join(tmpRoot, "internal-only", "plan.ts"),
    });
    const minifiedDoc = new FakeDocument("var a=1;".repeat(300), "javascript", {
      fsPath: path.join(tmpRoot, "app.js"),
    });
    const cleanDoc = new FakeDocument("export function run() {\n  return \n}\n", "typescript", {
      fsPath: path.join(tmpRoot, "src", "main.ts"),
    });

    assert.strictEqual(configMod.isSensitiveOrIgnoredDocument(envDoc), true, ".env.local must be blocked");
    assert.strictEqual(configMod.isSensitiveOrIgnoredDocument(ignoredDoc), true, ".gitignore *.secret.ts must be blocked");
    assert.strictEqual(configMod.isSensitiveOrIgnoredDocument(cursorIgnoredDoc), true, ".cursorignore directory must be blocked");
    assert.strictEqual(contextMod.shouldSkip(minifiedDoc, new Position(0, 10)), true, ">2000 char minified line must be skipped");
    assert.strictEqual(configMod.isSensitiveOrIgnoredDocument(cleanDoc), false, "normal source file must be allowed");

    // Verify neighbor tabs & trackEdit never leak ignored/sensitive files into cleanDoc's FIM prompt
    openDocuments = [envDoc, ignoredDoc, cursorIgnoredDoc, cleanDoc];
    contextMod.trackEdit({
      document: ignoredDoc,
      contentChanges: [{ range: new Range(new Position(0, 0), new Position(0, 0)), text: "// leaked_secret_token" }],
    });
    const fim = contextMod.buildFIM(cleanDoc, new Position(1, 9));
    assert(!fim.prompt.includes("top-secret") && !fim.prompt.includes("leaked_secret_token") && !fim.prompt.includes("auth.secret.ts"));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

addCase("CP-08", "Multi-cursor, Git conflict markers, Notebook cells, Remote URIs, and Peek View partial accept work cleanly", async () => {
  resetHarness();
  // 1) Multi-cursor skips inline ghost text cleanly
  const docMc = new FakeDocument("const a = \nconst b = \n", "typescript");
  const s1 = new Selection(new Position(0, 10), new Position(0, 10));
  const s2 = new Selection(new Position(1, 10), new Position(1, 10));
  mockVscode.window.activeTextEditor = new FakeEditor(docMc, s1, { selections: [s1, s2] });
  const rMc = await capturedInlineProvider.provideInlineCompletionItems(
    docMc,
    new Position(0, 10),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(rMc.length, 0, "multi-cursor must skip ghost text");

  // 2) Git conflict marker skips completion inside conflict block
  const conflictDoc = new FakeDocument(
    "<<<<<<< HEAD\nconst x = \n=======\nconst x = 2;\n>>>>>>> feat\n",
    "typescript"
  );
  mockVscode.window.activeTextEditor = new FakeEditor(conflictDoc, new Selection(new Position(1, 10), new Position(1, 10)));
  assert.strictEqual(contextMod.shouldSkip(conflictDoc, new Position(1, 10)), true, "inside git conflict must skip");

  // 3) vscode-notebook-cell and vscode-remote schemes are editable & selector-registered
  const nbCell1 = new FakeDocument("import numpy as np\ndata = np.array([1, 2, 3])", "python", {
    scheme: "vscode-notebook-cell",
    uriStr: "vscode-notebook-cell:/nb.ipynb#c1",
  });
  const nbCell2 = new FakeDocument("mean_val = ", "python", {
    scheme: "vscode-notebook-cell",
    uriStr: "vscode-notebook-cell:/nb.ipynb#c2",
  });
  notebookDocuments = [{ cells: [{ kind: 2, document: nbCell1 }, { kind: 2, document: nbCell2 }] }];
  assert.strictEqual(constantsMod.isEditableCodeDocument(nbCell2), true);
  const nbFim = contextMod.buildFIM(nbCell2, new Position(0, 11));
  assert(nbFim.prompt.includes("Notebook Cell [1]") && nbFim.prompt.includes("np.array"), "preceding notebook cell must be concatenated");

  const remoteDoc = new FakeDocument("export const r = ", "typescript", {
    scheme: "vscode-remote",
    uriStr: "vscode-remote://ssh-remote+box/app/index.ts",
  });
  assert.strictEqual(constantsMod.isEditableCodeDocument(remoteDoc), true);

  // 4) Peek View editor (`viewColumn === undefined`) supports partial acceptWord when `tabInPeek: true`
  const peekDoc = new FakeDocument("const total = ", "typescript");
  const peekPos = new Position(0, 14);
  const peekEd = new FakeEditor(peekDoc, new Selection(peekPos, peekPos), { viewColumn: null });
  peekEd.viewColumn = undefined;
  mockVscode.window.activeTextEditor = peekEd;
  state.lastSuggestion = {
    text: "computeTotal(items);",
    uri: peekDoc.uri.toString(),
    line: 0,
    character: 14,
  };
  await commandHandlers["dsAutocomplete.acceptWord"]();
  assert.strictEqual(peekDoc.getText(), "const total = compute", "acceptWord must work inside Peek View when tabInPeek=true");
});

addCase("CP-09", "Snooze timer & Toggle Current Language & trusted clickable MarkdownString tooltip", async () => {
  resetHarness();
  const doc = new FakeDocument("const x = ", "python");
  mockVscode.window.activeTextEditor = new FakeEditor(doc, new Selection(new Position(0, 10), new Position(0, 10)));
  uiMod.updateStatusBarModel();
  assert(statusBarTooltip instanceof MarkdownString && statusBarTooltip.isTrusted === true, "statusBar tooltip must be trusted MarkdownString");
  assert(statusBarTooltip.includes("command:dsAutocomplete.snooze"), "tooltip must include clickable snooze command link");
  assert(statusBarTooltip.includes("command:dsAutocomplete.toggleCurrentLanguage"), "tooltip must include clickable language toggle link");

  configMod.setSnooze(15 * 60 * 1000);
  assert.strictEqual(configMod.isSnoozed(), true);
  const rSnoozed = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    new Position(0, 10),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(rSnoozed.length, 0, "automatic completion must pause while snoozed");
  configMod.setSnooze(0);
  assert.strictEqual(configMod.isSnoozed(), false);

  // One-click toggle current language (`python`)
  await commandHandlers["dsAutocomplete.toggleCurrentLanguage"]();
  assert(settings.disabledLanguages.includes("python"), "first toggle disables active language");
  await commandHandlers["dsAutocomplete.toggleCurrentLanguage"]();
  assert(!settings.disabledLanguages.includes("python"), "second toggle re-enables active language");
});

addCase("CP-10", "splitNextAcceptWord splits camelCase, PascalCase, and punctuation while keeping snake_case and CJK intact", async () => {
  assert.deepStrictEqual(constantsMod.splitNextAcceptWord("computeTotal(a, b)"), { unit: "compute", remainder: "Total(a, b)" });
  assert.deepStrictEqual(constantsMod.splitNextAcceptWord("Total(a, b)"), { unit: "Total", remainder: "(a, b)" });
  assert.deepStrictEqual(constantsMod.splitNextAcceptWord("(a, b)"), { unit: "(", remainder: "a, b)" });
  assert.deepStrictEqual(constantsMod.splitNextAcceptWord("HTTPClient.get()"), { unit: "HTTP", remainder: "Client.get()" });
  assert.deepStrictEqual(constantsMod.splitNextAcceptWord("result_value + 1"), { unit: "result_value ", remainder: "+ 1" });
  assert.deepStrictEqual(constantsMod.splitNextAcceptWord("计算总和(items)"), { unit: "计算总和", remainder: "(items)" });
});

// ── Phase 1: Rich Edit Trajectory, Diagnostics, LSP Hover & Viewports ────────

addCase("CP-11", "Structured unified diff trajectory (including deletions & AI transforms), diagnostics, LSP Hover, and viewports inject into FIM", async () => {
  resetHarness();
  const doc = new FakeDocument(
    "export function greet(userId: string) {\n  const name = fetchUser(userId);\n  return name;\n}\n",
    "typescript",
    { fsPath: "/workspace/src/greet.ts" }
  );
  contextMod.seedDocumentSnapshot(doc);

  // Rename `userId` -> `accountId` on line 0 and delete line 1
  doc._setText("export function greet(accountId: string) {\n  return name;\n}\n");
  contextMod.trackEdit({
    document: doc,
    contentChanges: [
      { range: new Range(new Position(0, 22), new Position(0, 28)), text: "accountId" },
      { range: new Range(new Position(1, 0), new Position(2, 0)), text: "" },
    ],
  });
  // Also record an AI inline transform diff
  contextMod.recordTransformDiff(doc, 1, "  return name;", "  return formatAccount(accountId);", "ai-transform");

  const diffHist = contextMod.formatCrossFileDiffHistories(doc);
  assert(diffHist.includes("- ") && diffHist.includes("+ "), `expected unified -/+ diff hunk, got:\n${diffHist}`);
  assert(diffHist.includes("userId") && diffHist.includes("accountId"), "diff must preserve old -> new identifier rename");

  // Diagnostics within ±30 lines
  diagnosticsByUri.set(doc.uri.toString(), [
    {
      severity: 0,
      message: "Cannot find name 'formatAccount'.",
      range: new Range(new Position(1, 9), new Position(1, 22)),
    },
  ]);

  // Bounded LSP Hover semantic type prefetch
  const probeDoc = new FakeDocument("function run(order: Order) {\n  order.\n}\n", "typescript");
  diagnosticsByUri.set(probeDoc.uri.toString(), [
    { severity: 0, message: "Property expected.", range: new Range(new Position(1, 8), new Position(1, 8)) },
  ]);
  hoverProviderResult = [new Hover([new MarkdownString("```ts\n(parameter) order: OrderDTO { totalCents: number }\n```")])];
  await contextMod.prefetchLspSemanticContext(probeDoc, new Position(1, 8));

  // Recently viewed viewport from another file
  const vpDoc = new FakeDocument(
    "export interface OrderDTO {\n  id: string;\n  totalCents: number;\n}\n",
    "typescript",
    { fsPath: "/workspace/src/types.ts" }
  );
  contextMod.recordViewportVisit(new FakeEditor(vpDoc));

  const fim = contextMod.buildFIM(probeDoc, new Position(1, 8));
  assert(fim.prompt.includes("OrderDTO") && fim.prompt.includes("相关类型:"), "LSP Hover type must be injected");
  assert(fim.prompt.includes("诊断:") && fim.prompt.includes("Property expected"), "Diagnostics must be injected");
  assert(fim.prompt.includes("最近浏览") && fim.prompt.includes("types.ts"), "Recent viewport must be injected");

  // Slow LSP Hover (> 38ms) times out gracefully without blocking FIM
  hoverDelayMs = 120;
  const slowDoc = new FakeDocument("client.\n", "typescript");
  const t0 = Date.now();
  const slowRes = await contextMod.prefetchLspSemanticContext(slowDoc, new Position(0, 7), 20);
  assert.strictEqual(slowRes, "");
  assert(Date.now() - t0 < 95, "bounded LSP Hover timeout must never stall typing");
});

// ── Phase 2: Auto-NES, 4-State Tab-to-Jump, Cross-File Portal & Zeta ─────────

addCase("CP-12", "4-state Tab-to-Jump: distant edit enters READY_TO_JUMP -> Tab scrolls & enters READY_TO_APPLY -> Tab applies edit & chains next jump; Esc blacklists", async () => {
  resetHarness();
  const lines = [];
  for (let i = 0; i < 30; i++) {
    lines.push(i === 2 ? "function calc(accountId) {" : i === 22 ? "  return logUser(userId);" : `  const v${i} = ${i};`);
  }
  const doc = new FakeDocument(lines.join("\n"), "javascript", { fsPath: "/workspace/calc.js" });
  const ed = new FakeEditor(doc, new Selection(new Position(2, 24), new Position(2, 24)), {
    visibleRanges: [new Range(new Position(0, 0), new Position(10, 0))],
  });
  mockVscode.window.activeTextEditor = ed;
  openDocuments = [doc];

  // Trigger Auto-NES returning a distant edit on line 23 (0-based line 22)
  contextMod.recordTransformDiff(doc, 2, "function calc(userId) {", "function calc(accountId) {");
  mainQueue.push(
    makeChatSSE([
      JSON.stringify({
        file: "calc.js",
        old: "  return logUser(userId);",
        new: "  return logUser(accountId);",
        reason: "propagate renamed parameter accountId",
      }),
    ])
  );

  await nextEditMod.runAutoNes(ed, "edit_pause");
  assert(state.activeNes, "activeNes must be activated");
  assert.strictEqual(state.activeNes.phase, nextEditMod.NES_STATES.READY_TO_JUMP, "distant edit (>5 lines) must start in READY_TO_JUMP");
  assert.strictEqual(contextKeys["dsAutocomplete.nesActive"], true);

  // 1st Tab: jumps cursor to line 22 (0-based), reveals in center, transitions to READY_TO_APPLY without mutating text yet!
  await commandHandlers["dsAutocomplete.acceptNes"]();
  assert.strictEqual(ed.selection.active.line, 22, "1st Tab must jump cursor to target edit line");
  assert(ed.revealedRanges.length >= 1, "1st Tab must reveal target range");
  assert.strictEqual(state.activeNes.phase, nextEditMod.NES_STATES.READY_TO_APPLY, "after jump, state must transition to READY_TO_APPLY");
  assert(doc.lineAt(22).text.includes("userId"), "1st Tab jump must not mutate code before developer sees target");

  // 2nd Tab: applies the edit atomically and clears NES!
  await commandHandlers["dsAutocomplete.acceptNes"]();
  assert.strictEqual(doc.lineAt(22).text, "  return logUser(accountId);");
  assert.strictEqual(state.stats.nesAccepted, 1);
  assert.strictEqual(contextKeys["dsAutocomplete.nesActive"], false);

  // Test Esc (`dismissNes`) preserves cursor and blacklists rejected NES
  mainQueue.push(
    makeChatSSE([
      JSON.stringify({
        file: "calc.js",
        old: "function calc(accountId) {",
        new: "function calc(id) {",
        reason: "shorten param",
      }),
    ])
  );
  ed.selection = new Selection(new Position(2, 10), new Position(2, 10));
  await nextEditMod.runAutoNes(ed, "edit_pause");
  assert.strictEqual(state.activeNes.phase, nextEditMod.NES_STATES.READY_TO_APPLY, "nearby edit (<=5 lines) starts directly in READY_TO_APPLY");
  await commandHandlers["dsAutocomplete.dismissNes"]();
  assert.strictEqual(state.activeNes, null);
  assert.strictEqual(ed.selection.active.line, 2);
});

addCase("CP-13", "Cross-File Portal (READY_TO_CROSS_FILE -> Tab opens target file -> Tab applies), Zeta protocol parsing, and single-line selection Tab adoption", async () => {
  resetHarness({ nesPromptFormat: "zeta" });
  const docA = new FakeDocument("export interface User {\n  accountId: string;\n}\n", "typescript", {
    fsPath: "/workspace/User.ts",
    name: "User.ts",
  });
  const docB = new FakeDocument("import { User } from './User';\nexport const getId = (u: User) => u.userId;\n", "typescript", {
    fsPath: "/workspace/consumer.ts",
    name: "consumer.ts",
  });
  openDocuments = [docA, docB];
  const edA = new FakeEditor(docA, new Selection(new Position(1, 11), new Position(1, 11)));
  mockVscode.window.activeTextEditor = edA;

  // Test Zeta `<|editable_region_start|>` parser directly first
  const parsedZeta = nextEditMod.parseNesPredictionPayload(
    "```zeta\n<|editable_region_start|>\nexport interface User {\n  accountId: string;\n  role: string;\n}\n<|editable_region_end|>\n```",
    "export interface User {\n  accountId: string;\n}"
  );
  assert(parsedZeta && parsedZeta.new.includes("role: string;"), "Zeta parser must extract updated editable region diff");

  // Now test Cross-File Portal via JSON response targeting `consumer.ts`
  resetHarness({ nesPromptFormat: "json" });
  openDocuments = [docA, docB];
  mockVscode.window.activeTextEditor = edA;
  contextMod.recordTransformDiff(docA, 1, "  userId: string;", "  accountId: string;");
  mainQueue.push(
    makeChatSSE([
      JSON.stringify({
        file: "consumer.ts",
        old: "export const getId = (u: User) => u.userId;",
        new: "export const getId = (u: User) => u.accountId;",
        reason: "sync renamed property in consumer.ts",
      }),
    ]),
    makeChatSSE(['{"file":"","old":"","new":"","reason":""}'])
  );

  await nextEditMod.runAutoNes(edA, "edit_pause");
  assert(state.activeNes && state.activeNes.phase === nextEditMod.NES_STATES.READY_TO_CROSS_FILE);

  // 1st Tab: Cross-File Portal jumps to `consumer.ts` and enters READY_TO_APPLY!
  await commandHandlers["dsAutocomplete.acceptNes"]();
  assert.strictEqual(mockVscode.window.activeTextEditor.document.uri.toString(), docB.uri.toString());
  assert.strictEqual(state.activeNes.phase, nextEditMod.NES_STATES.READY_TO_APPLY);

  // Select a single-line identifier on line 1 (`u.userId`) and press 2nd Tab -> single-line selection adopts NES!
  mockVscode.window.activeTextEditor.selection = new Selection(new Position(1, 34), new Position(1, 42));
  await commandHandlers["dsAutocomplete.acceptNes"]();
  assert.strictEqual(docB.lineAt(1).text, "export const getId = (u: User) => u.accountId;");
});

// ── Phase 3: Tab-to-Import, Native IntelliSense Lookahead & Silence Gate ─────

addCase("CP-14", "Deterministic Tab-to-Import resolves JS/TS (new + merge), Java, and Python imports from open workspace files in single atomic edit", async () => {
  resetHarness({ autoImport: true });
  const helperDoc = new FakeDocument(
    "export function formatCurrency(cents: number): string {\n  return `$${cents / 100}`;\n}\nexport function parseCents(s: string) { return 0; }\n",
    "typescript",
    { fsPath: "/workspace/src/money.ts", name: "money.ts" }
  );
  const appDoc = new FakeDocument(
    "import { parseCents } from './money';\n\nexport function checkout(total: number) {\n  return \n}\n",
    "typescript",
    { fsPath: "/workspace/src/checkout.ts", name: "checkout.ts" }
  );
  openDocuments = [helperDoc, appDoc];
  const ed = new FakeEditor(appDoc, new Selection(new Position(3, 9), new Position(3, 9)));
  mockVscode.window.activeTextEditor = ed;

  // Verify deterministic import resolution merges `formatCurrency` into existing `import { parseCents } from './money';`!
  const spec = nextEditMod.resolveDeterministicAutoImport(appDoc, "formatCurrency(total);");
  assert(spec, "must deterministically resolve formatCurrency from open neighbor money.ts");
  assert.strictEqual(spec.symbol, "formatCurrency");
  assert(spec.replaceRange, "must merge into existing named import line");
  assert(spec.insertText.includes("parseCents, formatCurrency"), `expected merged import, got: ${spec.insertText}`);

  // Apply inside single atomic `editor.edit` transaction (editCalls === 1 -> single Ctrl+Z Undo!)
  await ed.edit((eb) => {
    eb.insert(new Position(3, 9), "formatCurrency(total);");
    eb.replace(spec.replaceRange, spec.insertText);
  });
  assert.strictEqual(ed.editCalls, 1, "completion + auto-import must execute in 1 atomic Undo transaction");
  assert(appDoc.lineAt(0).text.includes("import { parseCents, formatCurrency } from './money';"));

  // Verify Java & Python deterministic import resolution as well
  const javaHelper = new FakeDocument("package com.acme.util;\npublic class MoneyFormatter {}\n", "java", {
    fsPath: "/workspace/MoneyFormatter.java",
  });
  const javaApp = new FakeDocument("package com.acme.app;\n\npublic class OrderService {\n}\n", "java", {
    fsPath: "/workspace/OrderService.java",
  });
  openDocuments = [javaHelper, javaApp];
  const javaSpec = nextEditMod.resolveDeterministicAutoImport(javaApp, "new MoneyFormatter()");
  assert(javaSpec && javaSpec.insertText.includes("import com.acme.util.MoneyFormatter;"));
});

addCase("CP-15", "selectedCompletionInfo 0ms cached lookahead & suggestLookaheadLive splice full statement ahead of IDE popup", async () => {
  resetHarness({ suggestLookaheadLive: false });
  const doc = new FakeDocument("function demo(user) {\n  user.ge\n}\n", "typescript");
  const pos = new Position(1, 9);
  const model = settings.model;
  const apiBase = settings.apiBase;

  // Pre-seed fastCache for virtualPrefix `  user.getProfile` -> `(true);`
  cacheMod.cacheSet("k-lookahead", "(true);", {
    uri: doc.uri.toString(),
    line: 1,
    linePrefix: "  user.getProfile",
    suffixHead: "",
    model,
    multiLineTag: "always",
    apiBase,
  });

  const selRange = new Range(new Position(1, 7), new Position(1, 9));
  const resCached = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    {
      triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic,
      selectedCompletionInfo: { text: "getProfile", range: selRange },
    },
    makeCancelToken()
  );
  assert(resCached && resCached.length === 1, "0ms cached lookahead must return spliced completion item");
  assert.strictEqual(resCached[0].insertText, "getProfile(true);");

  // Enable suggestLookaheadLive -> live FIM lookahead when cache misses!
  resetHarness({ suggestLookaheadLive: true });
  mainQueue.push(makeFimSSE(["(user.id);"]));
  const resLive = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    {
      triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic,
      selectedCompletionInfo: { text: "getAccount", range: selRange },
    },
    makeCancelToken()
  );
  assert(resLive && resLive.length === 1);
  assert.strictEqual(resLive[0].insertText, "getAccount(user.id);");
});

addCase("CP-16", "Adaptive Silence Gate scales debounce 1.5x/2.0x on consecutive rejections and suppresses whitespace-only & low-confidence noise", async () => {
  resetHarness({ adaptiveSilenceGate: true, filterWhitespaceOnly: true });
  assert.strictEqual(statsMod.getSilenceGateDebounceMultiplier(), 1.0);

  statsMod.recordSilenceGateOutcome(false);
  statsMod.recordSilenceGateOutcome(false);
  assert.strictEqual(statsMod.getSilenceGateDebounceMultiplier(), 1.5);

  statsMod.recordSilenceGateOutcome(false);
  assert.strictEqual(statsMod.getSilenceGateDebounceMultiplier(), 2.0);

  // Whitespace-only suggestion is always suppressed
  const doc = new FakeDocument("const a = 1;\n", "typescript");
  assert.strictEqual(
    statsMod.shouldSuppressBySilenceGate({
      suggestionText: "   \n  ",
      document: doc,
      position: new Position(1, 0),
      isExplicit: false,
    }),
    true
  );

  // Single acceptance immediately resets multiplier to 1.0x
  statsMod.recordSilenceGateOutcome(true);
  assert.strictEqual(statsMod.getSilenceGateDebounceMultiplier(), 1.0);
});

// ── Phase 4: Privacy-Gated Env Context & Dual-Track Independent NES Routing ──

addCase("CP-17", "Phase 4 optional clipboard/terminal/git context scrubs secrets & Dual-Track NES routes to independent nesModel/nesApiBase without aborting FIM", async () => {
  // 1) Default off -> zero clipboard/terminal/git tokens leaked
  resetHarness({
    contextIncludeClipboard: false,
    contextIncludeTerminalErrors: false,
    contextIncludeGitDiff: false,
  });
  clipboardText = "const token = 'sk-abcdefghijklmnopqrstuvwxyz123456';\nconst helper = 42;";
  contextMod.recordTerminalErrorOutput("TypeError: undefined is not a function with ghp_1234567890abcdefghijklmnopqrstuv");
  contextMod.updateGitDiffSummary("modified: order.ts");
  const doc = new FakeDocument("export function f() {\n  return \n}\n", "typescript");
  const fimOff = contextMod.buildFIM(doc, new Position(1, 9));
  assert(!fimOff.prompt.includes("剪贴板参考") && !fimOff.prompt.includes("近期终端报错") && !fimOff.prompt.includes("Git变更摘要"));

  // 2) Explicitly opted-in -> injected with secrets scrubbed to [REDACTED_SECRET]!
  resetHarness({
    contextIncludeClipboard: true,
    contextIncludeTerminalErrors: true,
    contextIncludeGitDiff: true,
  });
  clipboardText = "const apiKey = 'sk-abcdefghijklmnopqrstuvwxyz123456';\nconst helperPort = 8080;";
  await contextMod.refreshClipboardSnapshotIfEnabled();
  contextMod.recordTerminalErrorOutput("Error: auth failed for AKIAIOSFODNN7EXAMPLE on line 12");
  contextMod.updateGitDiffSummary("modified: src/order.ts");
  const fimOn = contextMod.buildFIM(doc, new Position(1, 9));
  assert(fimOn.prompt.includes("剪贴板参考:") && fimOn.prompt.includes("helperPort = 8080"));
  assert(fimOn.prompt.includes("近期终端报错:") && fimOn.prompt.includes("Git变更摘要:"));
  assert(!fimOn.prompt.includes("sk-abcdefghijklmnopqrstuvwxyz123456"), "OpenAI/DeepSeek secret key must be scrubbed");
  assert(!fimOn.prompt.includes("AKIAIOSFODNN7EXAMPLE"), "AWS key must be scrubbed");
  assert(fimOn.prompt.includes("[REDACTED_SECRET]"));

  // 3) Dual-Track NES routes to independent `nesServerBaseUrl` + `nesModel` + `nesApiKey` on isolated `nes` channel!
  resetHarness({
    nesModel: "zeta-next-edit-7b",
    nesApiBase: nesServerBaseUrl + "/v1",
    nesApiKey: "independent-nes-key",
  });
  const ed = new FakeEditor(doc, new Selection(new Position(1, 9), new Position(1, 9)));
  mockVscode.window.activeTextEditor = ed;
  openDocuments = [doc];
  contextMod.recordTransformDiff(doc, 0, "export function oldF() {", "export function f() {");

  nesQueue.push(
    makeChatSSE([
      JSON.stringify({
        file: doc.uri.fsPath.split("/").pop(),
        old: "  return ",
        new: "  return 42;",
        reason: "complete return",
      }),
    ])
  );

  await nextEditMod.runAutoNes(ed, "edit_pause");
  assert.strictEqual(nesRequests.length, 1, "Auto-NES must route to independent nesApiBase");
  assert.strictEqual(nesRequests[0].jsonBody.model, "zeta-next-edit-7b", "Auto-NES must use independent nesModel");
  assert.strictEqual(nesRequests[0].headers.authorization, "Bearer independent-nes-key", "Auto-NES must use independent nesApiKey");
  assert.strictEqual(mainRequests.length, 0, "Primary FIM endpoint must remain untouched by independent NES endpoint");
});

addCase("CP-18", "Real watchAcceptance FIM Tab-to-Import (<200c from top import), local declaration skip, and overlapping Zeta NES + auto-import atomic splice", async () => {
  resetHarness({ autoImport: true });
  const helperDoc = new FakeDocument(
    "export function formatCurrency(cents: number): string {\n  return `$${cents / 100}`;\n}\nexport function parseCents(s: string) { return 0; }\n",
    "typescript",
    { fsPath: "/workspace/src/money.ts", name: "money.ts" }
  );
  const appDoc = new FakeDocument(
    "import { parseCents } from './money';\n\nexport function checkout(total: number) {\n  return \n}\n",
    "typescript",
    { fsPath: "/workspace/src/checkout.ts", name: "checkout.ts" }
  );
  openDocuments = [helperDoc, appDoc];
  const pos = new Position(3, 9);
  const ed = new FakeEditor(appDoc, new Selection(pos, pos));
  mockVscode.window.activeTextEditor = ed;
  mockVscode.window.visibleTextEditors = [ed];

  // 1) Local declaration with same name as neighbor export MUST NOT trigger false auto-import
  assert.strictEqual(
    nextEditMod.resolveDeterministicAutoImport(appDoc, "const formatCurrency = (n: number) => String(n);"),
    null,
    "locally declared symbol in newCode must never auto-import colliding neighbor export"
  );

  // 2) Real FIM completion -> simulate VS Code Tab insertion + watchAcceptance (<120 chars from line 0 import!)
  mainQueue.push(makeFimSSE(["formatCurrency(total);"]));
  const items = await capturedInlineProvider.provideInlineCompletionItems(
    appDoc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].insertText, "formatCurrency(total);");

  // VS Code inserts completion into document first, then fires onDidChangeTextDocument
  appDoc._setText(
    "import { parseCents } from './money';\n\nexport function checkout(total: number) {\n  return formatCurrency(total);\n}\n"
  );
  appDoc.version++;
  for (const fn of docChangeListeners) {
    fn({
      document: appDoc,
      contentChanges: [{ range: new Range(pos, pos), text: "formatCurrency(total);" }],
    });
  }
  await sleep(20);
  assert(
    appDoc.lineAt(0).text.includes("import { parseCents, formatCurrency } from './money';"),
    `watchAcceptance must merge auto-import even within 200 chars of top import, got: ${appDoc.lineAt(0).text}`
  );

  // 3) Attack 2: Zeta top-of-file NES edit (lines 0..4) overlapping line 0 import must splice cleanly without throwing Overlapping ranges!
  resetHarness({ autoImport: true, nesPromptFormat: "zeta" });
  const appTopDoc = new FakeDocument(
    "import { parseCents } from './money';\nexport function checkout(total: string) {\n  return parseCents(total);\n}\n",
    "typescript",
    { fsPath: "/workspace/src/checkout2.ts", name: "checkout2.ts" }
  );
  openDocuments = [helperDoc, appTopDoc];
  const edTop = new FakeEditor(appTopDoc, new Selection(new Position(2, 2), new Position(2, 2)));
  mockVscode.window.activeTextEditor = edTop;
  mockVscode.window.visibleTextEditors = [edTop];
  contextMod.recordTransformDiff(appTopDoc, 1, "total: number", "total: string");

  mainQueue.push(
    makeChatSSE([
      "<|editable_region_start|>\nimport { parseCents } from './money';\nexport function checkout(total: string) {\n  return formatCurrency(parseCents(total));\n}\n\n<|editable_region_end|>",
    ]),
    makeChatSSE(['{"old":"","new":""}'])
  );
  await nextEditMod.runAutoNes(edTop, "edit_pause");
  assert(state.activeNes && state.activeNes.importSpec, "Zeta NES introducing formatCurrency must attach importSpec");
  const accepted = await commandHandlers["dsAutocomplete.acceptNes"]();
  assert.strictEqual(accepted, true, "Overlapping Zeta NES + auto-import must succeed without throwing");
  assert(appTopDoc.getText().includes("parseCents, formatCurrency"), `expected merged import in:\n${appTopDoc.getText()}`);
  assert(appTopDoc.getText().includes("formatCurrency(parseCents(total))"));
});

addCase("CP-19", "Active NES immediately clears on user typing or Snooze, and multi-line selection Tab delegates to indentLines", async () => {
  resetHarness();
  const doc = new FakeDocument("function demo(a) {\n  return a;\n}\n", "javascript", { fsPath: "/workspace/demo.js" });
  const ed = new FakeEditor(doc, new Selection(new Position(1, 2), new Position(1, 2)));
  mockVscode.window.activeTextEditor = ed;
  mockVscode.window.visibleTextEditors = [ed];
  openDocuments = [doc];
  contextMod.recordTransformDiff(doc, 0, "function demo(x) {", "function demo(a) {");

  // 1) User continues typing while NES is active -> NES clears immediately & releases Tab context key!
  mainQueue.push(makeChatSSE([JSON.stringify({ file: "demo.js", old: "  return a;", new: "  return a + 1;", reason: "inc" })]));
  await nextEditMod.runAutoNes(ed, "edit_pause");
  assert.strictEqual(contextKeys["dsAutocomplete.nesActive"], true);
  doc._setText("function demo(a) {\n  const b = 2;\n  return a;\n}\n");
  doc.version++;
  for (const fn of docChangeListeners) {
    fn({
      document: doc,
      contentChanges: [{ range: new Range(new Position(1, 0), new Position(1, 0)), text: "  const b = 2;\n" }],
    });
  }
  assert.strictEqual(state.activeNes, null, "Direct user typing must immediately dismiss activeNes");
  assert.strictEqual(contextKeys["dsAutocomplete.nesActive"], false, "dsAutocomplete.nesActive must reset to false on typing");

  // 2) Multi-line selection Tab clears NES and delegates to editor.action.indentLines
  mainQueue.push(makeChatSSE([JSON.stringify({ file: "demo.js", old: "  return a;", new: "  return a + b;", reason: "sum" })]));
  await nextEditMod.runAutoNes(ed, "edit_pause");
  assert(state.activeNes);
  ed.selection = new Selection(new Position(1, 0), new Position(2, 10));
  executedCommands = [];
  await commandHandlers["dsAutocomplete.acceptNes"]();
  assert.strictEqual(state.activeNes, null);
  assert(
    executedCommands.some((c) => c.cmd === "editor.action.indentLines"),
    "Multi-line selection Tab must delegate to editor.action.indentLines instead of swallowing Tab"
  );

  // 3) Snooze clears active NES immediately
  ed.selection = new Selection(new Position(1, 2), new Position(1, 2));
  mainQueue.push(makeChatSSE([JSON.stringify({ file: "demo.js", old: "  return a;", new: "  return a + b;", reason: "sum" })]));
  await nextEditMod.runAutoNes(ed, "edit_pause");
  assert(state.activeNes);
  await commandHandlers["dsAutocomplete.snooze"](5);
  assert.strictEqual(state.activeNes, null, "Snoozing must clear active NES session & decorations");
  await commandHandlers["dsAutocomplete.snooze"](0);
});

addCase("CP-20", "escapeInline increments Silence Gate consecutiveRejects exactly once per Esc press (no double-count)", async () => {
  resetHarness({ adaptiveSilenceGate: true });
  const doc = new FakeDocument("function f(x) {\n  return \n}\n", "javascript");
  const pos = new Position(1, 9);
  const ed = new FakeEditor(doc, new Selection(pos, pos));
  mockVscode.window.activeTextEditor = ed;

  mainQueue.push(makeFimSSE(["x * 2;"]));
  const r1 = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(r1.length, 1);

  // 1st Esc press -> consecutiveRejects === 1, debounce multiplier MUST remain 1.0x!
  await commandHandlers["dsAutocomplete.escapeInline"]();
  assert.strictEqual(state.silenceGate.consecutiveRejects, 1, "Single Esc press must count as 1 reject, not 2");
  assert.strictEqual(statsMod.getSilenceGateDebounceMultiplier(), 1.0, "1st Esc must not trigger >=2 backoff");

  // 2nd Esc press on a different line -> consecutiveRejects === 2 -> 1.5x backoff!
  const doc2 = new FakeDocument("function g(y) {\n  return \n}\n", "javascript");
  mockVscode.window.activeTextEditor = new FakeEditor(doc2, new Selection(pos, pos));
  mainQueue.push(makeFimSSE(["y + 1;"]));
  await capturedInlineProvider.provideInlineCompletionItems(
    doc2,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  await commandHandlers["dsAutocomplete.escapeInline"]();
  assert.strictEqual(state.silenceGate.consecutiveRejects, 2);
  assert.strictEqual(statsMod.getSilenceGateDebounceMultiplier(), 1.5);
});

addCase("CP-21", "Monorepo nested .gitignore rules, source-code filename false-positive immunity, and Markdown Setext heading conflict immunity", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ds-monorepo-ignore-"));
  try {
    const pkgDir = path.join(tmpRoot, "packages", "billing");
    fs.mkdirSync(path.join(pkgDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(pkgDir, "local-cache"), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, ".gitignore"), "*.log\n", "utf8");
    fs.writeFileSync(path.join(pkgDir, ".gitignore"), "local-cache/\n*.gen.ts\n!important.gen.ts\n", "utf8");

    resetHarness();
    workspaceFolders = [{ uri: { fsPath: tmpRoot, toString: () => `file://${tmpRoot.replace(/\\/g, "/")}` } }];

    const nestedIgnored1 = new FakeDocument("export const x = 1;", "typescript", {
      fsPath: path.join(pkgDir, "local-cache", "dump.ts"),
    });
    const nestedIgnored2 = new FakeDocument("export const x = 1;", "typescript", {
      fsPath: path.join(pkgDir, "src", "schema.gen.ts"),
    });
    const nestedUnignored = new FakeDocument("export const x = 1;", "typescript", {
      fsPath: path.join(pkgDir, "src", "important.gen.ts"),
    });
    assert.strictEqual(configMod.isSensitiveOrIgnoredDocument(nestedIgnored1), true, "nested package .gitignore dir rule must block");
    assert.strictEqual(configMod.isSensitiveOrIgnoredDocument(nestedIgnored2), true, "nested package .gitignore glob must block");
    assert.strictEqual(configMod.isSensitiveOrIgnoredDocument(nestedUnignored), false, "nested package !negation rule must unignore");

    // Source files with words like secret_manager.py or api-key.service.ts must NOT be falsely blocked,
    // while explicit *.secret.ts and secrets.json ARE blocked
    assert.strictEqual(constantsMod.matchesBuiltinSensitiveOrNoise("/app/src/secret_manager.py"), false);
    assert.strictEqual(constantsMod.matchesBuiltinSensitiveOrNoise("/app/src/api-key.service.ts"), false);
    assert.strictEqual(constantsMod.matchesBuiltinSensitiveOrNoise("/app/src/user_credentials.go"), false);
    assert.strictEqual(constantsMod.matchesBuiltinSensitiveOrNoise("/app/src/auth.secret.ts"), true);
    assert.strictEqual(constantsMod.matchesBuiltinSensitiveOrNoise("/app/config/api_key.json"), true);

    // Markdown file with two Setext `=======` headings (no <<<<<<< or >>>>>>>) must NOT trigger false Git conflict skip
    const mdDoc = new FakeDocument("Title One\n=======\n\nHello \n\nTitle Two\n=======\n", "markdown");
    assert.strictEqual(contextMod.shouldSkip(mdDoc, new Position(3, 6)), false, "Markdown Setext ======= headings are not Git conflicts");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

addCase("CP-22", "Caret click/move onto Error/Warning diagnostic line (or +-1 adjacent line) auto-triggers caret_diagnostic NES without typing", async () => {
  resetHarness({ cursorPrediction: true, triggerOnExplicit: false });
  const srcLines = [];
  for (let i = 0; i < 16; i++) {
    if (i === 1) srcLines.push("function processOrder(accountId: string) {");
    else if (i === 10) srcLines.push("  return fetchAccount(userId);");
    else srcLines.push(`  const step${i} = ${i};`);
  }
  const doc = new FakeDocument(srcLines.join("\n"), "typescript", { fsPath: "/workspace/src/order.ts" });
  const ed = new FakeEditor(doc, new Selection(new Position(1, 22), new Position(1, 22)));
  mockVscode.window.activeTextEditor = ed;
  mockVscode.window.visibleTextEditors = [ed];
  openDocuments = [doc];

  diagnosticsByUri.set(doc.uri.toString(), [
    {
      severity: 0,
      message: "Cannot find name 'userId'. Did you mean 'accountId'?",
      range: new Range(new Position(10, 22), new Position(10, 28)),
    },
  ]);

  // 1) Without recentEdits, moving caret onto line 10 must NOT trigger caret_diagnostic
  ed.selection = new Selection(new Position(10, 24), new Position(10, 24));
  ed.selections = [ed.selection];
  for (const fn of selectionChangeListeners) fn({ textEditor: ed, selections: ed.selections });
  assert.strictEqual(state.nesTimer, null, "caret_diagnostic must not fire when recentEdits is empty");

  // 2) Record a fresh recentEdit (renamed userId -> accountId on line 1)
  contextMod.recordTransformDiff(
    doc,
    new Range(new Position(1, 0), new Position(1, 42)),
    "function processOrder(userId: string) {",
    "function processOrder(accountId: string) {"
  );

  // Moving caret to line 5 (far from line 10 diagnostic) must NOT trigger caret_diagnostic
  ed.selection = new Selection(new Position(5, 4), new Position(5, 4));
  ed.selections = [ed.selection];
  for (const fn of selectionChangeListeners) fn({ textEditor: ed, selections: ed.selections });
  assert.strictEqual(state.nesTimer, null, "caret_diagnostic must not fire far from diagnostic lines");

  // Non-empty selection on line 10 must NOT trigger caret_diagnostic
  ed.selection = new Selection(new Position(10, 22), new Position(10, 28));
  ed.selections = [ed.selection];
  for (const fn of selectionChangeListeners) fn({ textEditor: ed, selections: ed.selections });
  assert.strictEqual(state.nesTimer, null, "caret_diagnostic must not fire when selection is non-empty");

  // 3) Empty-selection click/move onto adjacent line 9 (10 - 1) schedules caret_diagnostic (420ms) and activates NES!
  mainQueue.push(
    makeChatSSE([
      JSON.stringify({
        file: "order.ts",
        old: "  return fetchAccount(userId);",
        new: "  return fetchAccount(accountId);",
        reason: "修复未定义变量 userId",
      }),
    ])
  );
  ed.selection = new Selection(new Position(9, 4), new Position(9, 4));
  ed.selections = [ed.selection];
  for (const fn of selectionChangeListeners) fn({ textEditor: ed, selections: ed.selections });
  assert(state.nesTimer !== null, "moving caret within +-1 line of Error/Warning diagnostic must schedule Auto-NES");

  await sleep(480);
  assert(state.activeNes, "caret_diagnostic Auto-NES must activate NES diff session without typing");
  assert.strictEqual(state.activeNes.phase, nextEditMod.NES_STATES.READY_TO_APPLY);
  assert(
    JSON.stringify(mainRequests[mainRequests.length - 1].jsonBody).includes("caret_diagnostic"),
    "Auto-NES prompt must carry triggerSource=caret_diagnostic"
  );

  // While activeNes is already showing, moving caret to line 10 must NOT schedule a duplicate timer
  ed.selection = new Selection(new Position(10, 10), new Position(10, 10));
  ed.selections = [ed.selection];
  for (const fn of selectionChangeListeners) fn({ textEditor: ed, selections: ed.selections });
  assert.strictEqual(state.nesTimer, null, "must not re-trigger caret_diagnostic when activeNes is already active");
});

addCase("CP-23", "applyPartialAccept updates ghostAnchor & triggers inlineSuggest.trigger, and moving caret away clears pendingRemainder + autoImport preview", async () => {
  resetHarness({ autoImport: true });
  const helperDoc = new FakeDocument(
    "export function formatCurrency(cents: number): string {\n  return `$${cents / 100}`;\n}\n",
    "typescript",
    { fsPath: "/workspace/src/money.ts", name: "money.ts" }
  );
  const appDoc = new FakeDocument(
    "export function renderTotal(total: number) {\n  const label = \n  return label;\n}\n",
    "typescript",
    { fsPath: "/workspace/src/view.ts", name: "view.ts" }
  );
  openDocuments = [helperDoc, appDoc];
  const startPos = new Position(1, 16);
  const ed = new FakeEditor(appDoc, new Selection(startPos, startPos));
  mockVscode.window.activeTextEditor = ed;
  mockVscode.window.visibleTextEditors = [ed];

  mainQueue.push(makeFimSSE(["formatCurrency(total);"]));
  const items = await capturedInlineProvider.provideInlineCompletionItems(
    appDoc,
    startPos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(items.length, 1);
  assert(state.pendingAutoImport, "auto-import preview must be active before partial accept");

  executedCommands = [];
  await commandHandlers["dsAutocomplete.acceptWord"]();
  // "formatCurrency(total);" -> unit="format", remainder="Currency(total);"
  assert.strictEqual(appDoc.lineAt(1).text, "  const label = format");
  assert(state.pendingRemainder && state.pendingRemainder.text === "Currency(total);");
  assert(
    state.ghostAnchor &&
      state.ghostAnchor.startLine === 1 &&
      state.ghostAnchor.startCharacter === 22 &&
      state.ghostAnchor.text === "Currency(total);",
    "applyPartialAccept must synchronize ghostAnchor to new caret & remainder"
  );
  assert(
    executedCommands.some((c) => c.cmd === "editor.action.inlineSuggest.trigger"),
    "applyPartialAccept with remainder must invoke editor.action.inlineSuggest.trigger"
  );

  // Move caret away to line 2 BEFORE pendingRemainder is consumed -> must clear pendingRemainder & autoImport preview!
  ed.selection = new Selection(new Position(2, 2), new Position(2, 2));
  ed.selections = [ed.selection];
  for (const fn of selectionChangeListeners) fn({ textEditor: ed, selections: ed.selections });
  assert.strictEqual(state.pendingRemainder, null, "moving caret away must clear pendingRemainder so it never leaks to other lines");
  assert.strictEqual(state.pendingAutoImport, null, "moving caret away must clear pendingAutoImport preview");
  assert.strictEqual(state.lastSuggestion, null);
  assert.strictEqual(state.ghostAnchor, null);

  // Subsequent trigger on line 2 must NOT serve leaked "Currency(total);"
  mainQueue.push(makeFimSSE(["// clean"]));
  const line2Items = await capturedInlineProvider.provideInlineCompletionItems(
    appDoc,
    new Position(2, 15),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert(
    line2Items.length === 0 || !String(line2Items[0].insertText).includes("Currency(total)"),
    "leaked pendingRemainder must never appear on another line"
  );
});

addCase("CP-24", "applyPartialAccept final chunk with overlapping line-0 replaceRange and importSpec merges atomically without Overlapping ranges error", async () => {
  resetHarness({ autoImport: true });
  const helperDoc = new FakeDocument(
    "export function formatCurrency(cents: number): string { return ''; }\nexport function parseCents(s: string) { return 0; }\n",
    "typescript",
    { fsPath: "/workspace/src/money.ts", name: "money.ts" }
  );

  // Case A: Line-0 named-import merge (`importSpec.replaceRange` on line 0 overlaps multi-line `replaceRange` starting on line 0)
  const topDoc = new FakeDocument(
    "import { parseCents } from './money';\nexport const out = parseCents('100');\n",
    "typescript",
    { fsPath: "/workspace/src/top.ts", name: "top.ts" }
  );
  openDocuments = [helperDoc, topDoc];
  const ed = new FakeEditor(topDoc, new Selection(new Position(1, 37), new Position(1, 37)));
  mockVscode.window.activeTextEditor = ed;
  mockVscode.window.visibleTextEditors = [ed];

  const newCode = "import { parseCents } from './money';\nexport const out = formatCurrency(parseCents('100'));";
  const importSpec = nextEditMod.resolveDeterministicAutoImport(topDoc, newCode);
  assert(importSpec && importSpec.replaceRange, "must resolve line-0 merge replaceRange importSpec");

  state.lastSuggestion = {
    text: newCode,
    uri: topDoc.uri.toString(),
    line: 1,
    character: 37,
    range: new Range(new Position(0, 0), new Position(1, 37)),
    importSpec,
  };
  // Single acceptLine (or custom full-chunk partial accept): first line then second line
  await commandHandlers["dsAutocomplete.acceptLine"]();
  //Wait: acceptLine on 2-line `newCode` without trailing \n: line 1 has no \n, so 2nd acceptLine consumes remainder=""!
  // Let's also explicitly test single-shot `!remainder && importSpec` with overlapping replaceRange on line 0!
  const topDocSingle = new FakeDocument(
    "export const out = oldFn(100);\n",
    "typescript",
    { fsPath: "/workspace/src/topSingle.ts", name: "topSingle.ts" }
  );
  openDocuments = [helperDoc, topDocSingle];
  const edSingle = new FakeEditor(topDocSingle, new Selection(new Position(0, 30), new Position(0, 30)));
  mockVscode.window.activeTextEditor = edSingle;
  mockVscode.window.visibleTextEditors = [edSingle];

  const singleLineNew = "export const out = formatCurrency(100);";
  const singleImpSpec = nextEditMod.resolveDeterministicAutoImport(topDocSingle, singleLineNew);
  assert(singleImpSpec && singleImpSpec.insertPos && singleImpSpec.insertPos.line === 0);
  state.lastSuggestion = {
    text: singleLineNew,
    uri: topDocSingle.uri.toString(),
    line: 0,
    character: 30,
    range: new Range(new Position(0, 0), new Position(0, 30)),
    importSpec: singleImpSpec,
  };
  // acceptLine consumes entire single-line suggestion (`remainder === ""`) while `replaceRange` [0:0..0:30] touches `insertPos` (0:0)!
  await commandHandlers["dsAutocomplete.acceptLine"]();
  assert.strictEqual(edSingle.editCalls, 1, "overlapping partial-accept final chunk + import must execute in 1 atomic edit");
  assert(
    topDocSingle.getText().includes('import { formatCurrency } from "./money";') &&
      topDocSingle.getText().includes("export const out = formatCurrency(100);"),
    `expected merged import + replacement without overlapping range error, got:\n${topDocSingle.getText()}`
  );

  // Case B: Partial overlap on line 0 (`replaceRange` replaces tail of line 0 `[0:48..0:57]` while `importSpec.replaceRange` covers entire line 0 `[0:0..0:57]`)
  const partialOverlapDoc = new FakeDocument(
    "import { parseCents } from './money'; const v = oldFn(1);\n",
    "typescript",
    { fsPath: "/workspace/src/partialOverlap.ts", name: "partialOverlap.ts" }
  );
  openDocuments = [helperDoc, partialOverlapDoc];
  const edPartial = new FakeEditor(partialOverlapDoc, new Selection(new Position(0, 57), new Position(0, 57)));
  mockVscode.window.activeTextEditor = edPartial;
  mockVscode.window.visibleTextEditors = [edPartial];
  const partialImpSpec = nextEditMod.resolveDeterministicAutoImport(partialOverlapDoc, "formatCurrency(1);");
  assert(partialImpSpec && partialImpSpec.replaceRange, "must resolve line-0 merge replaceRange");
  state.lastSuggestion = {
    text: "formatCurrency(1);",
    uri: partialOverlapDoc.uri.toString(),
    line: 0,
    character: 57,
    range: new Range(new Position(0, 48), new Position(0, 57)),
    importSpec: partialImpSpec,
  };
  await commandHandlers["dsAutocomplete.acceptLine"]();
  assert.strictEqual(edPartial.editCalls, 1);
  assert(
    partialOverlapDoc.getText().includes("parseCents, formatCurrency") &&
      partialOverlapDoc.getText().includes("const v = formatCurrency(1);"),
    `expected merged line-0 named import + tail replacement without overlapping range throw, got:\n${partialOverlapDoc.getText()}`
  );

  // Case C: Direct overlap between `replaceRange` [0:0..0:57] and `importSpec.replaceRange` [0:0..0:37]
  const directOverlapDoc = new FakeDocument(
    "import { parseCents } from './money'; const v = oldFn(1);\n",
    "typescript",
    { fsPath: "/workspace/src/directOverlap.ts", name: "directOverlap.ts" }
  );
  openDocuments = [helperDoc, directOverlapDoc];
  const edDirect = new FakeEditor(directOverlapDoc, new Selection(new Position(0, 57), new Position(0, 57)));
  mockVscode.window.activeTextEditor = edDirect;
  mockVscode.window.visibleTextEditors = [edDirect];
  const directImpSpec = nextEditMod.resolveDeterministicAutoImport(directOverlapDoc, "formatCurrency(1);");
  assert(directImpSpec && directImpSpec.replaceRange);
  state.lastSuggestion = {
    text: "import { parseCents } from './money'; const v = formatCurrency(1);",
    uri: directOverlapDoc.uri.toString(),
    line: 0,
    character: 57,
    range: new Range(new Position(0, 0), new Position(0, 57)),
    importSpec: directImpSpec,
  };
  await commandHandlers["dsAutocomplete.acceptLine"]();
  assert.strictEqual(edDirect.editCalls, 1);
  assert(
    directOverlapDoc.getText().includes("import { parseCents, formatCurrency } from './money'; const v = formatCurrency(1);"),
    `expected direct overlapping replaceRange + importSpec.replaceRange merged cleanly, got:\n${directOverlapDoc.getText()}`
  );
});

addCase("CP-25", "selectedCompletionInfo 0ms cached & debounced live lookahead record lastSuggestion + ghostAnchor + importSpec for Ctrl+Right & Tab", async () => {
  // 1) 0ms cached lookahead -> supports Ctrl+Right (`acceptWord`) partial accept with `range` replacement!
  resetHarness({ suggestLookaheadLive: false, autoImport: true });
  const helperDoc = new FakeDocument(
    "export function formatCurrency(cents: number): string { return ''; }\n",
    "typescript",
    { fsPath: "/workspace/src/money.ts", name: "money.ts" }
  );
  const appDoc = new FakeDocument(
    "export function bill(total: number) {\n  return for\n}\n",
    "typescript",
    { fsPath: "/workspace/src/bill.ts", name: "bill.ts" }
  );
  openDocuments = [helperDoc, appDoc];
  const pos = new Position(1, 12);
  const selRange = new Range(new Position(1, 9), new Position(1, 12));
  const ed = new FakeEditor(appDoc, new Selection(pos, pos));
  mockVscode.window.activeTextEditor = ed;
  mockVscode.window.visibleTextEditors = [ed];

  cacheMod.cacheSet("k-la-import", "(total);", {
    uri: appDoc.uri.toString(),
    line: 1,
    linePrefix: "  return formatCurrency",
    suffixHead: "",
    model: settings.model,
    multiLineTag: "always",
    apiBase: settings.apiBase,
  });

  const cachedItems = await capturedInlineProvider.provideInlineCompletionItems(
    appDoc,
    pos,
    {
      triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic,
      selectedCompletionInfo: { text: "formatCurrency", range: selRange },
    },
    makeCancelToken()
  );
  assert.strictEqual(cachedItems.length, 1);
  assert.strictEqual(cachedItems[0].insertText, "formatCurrency(total);");
  assert(
    state.lastSuggestion &&
      state.lastSuggestion.text === "formatCurrency(total);" &&
      state.lastSuggestion.line === 1 &&
      state.lastSuggestion.character === 9 &&
      state.lastSuggestion.range === selRange &&
      state.lastSuggestion.importSpec &&
      state.lastSuggestion.importSpec.symbol === "formatCurrency",
    "0ms cached lookahead must synchronize state.lastSuggestion (anchored at range.start with range & importSpec)"
  );
  assert(
    state.ghostAnchor &&
      state.ghostAnchor.startLine === 1 &&
      state.ghostAnchor.startCharacter === 9 &&
      state.ghostAnchor.text === "formatCurrency(total);",
    "0ms cached lookahead must synchronize ghostAnchor at range.start"
  );

  // Press Ctrl+Right (`acceptWord`) on Suggest Widget lookahead -> replaces "for" [1:9..1:12] with "format" and keeps "Currency(total);"
  await commandHandlers["dsAutocomplete.acceptWord"]();
  assert.strictEqual(appDoc.lineAt(1).text, "  return format");
  assert.strictEqual(ed.selection.active.character, 15);
  assert(state.pendingRemainder && state.pendingRemainder.text === "Currency(total);");

  // 2) Debounced live lookahead -> supports Tab full accept (stats + auto-import)!
  resetHarness({ suggestLookaheadLive: true, autoImport: true });
  const appDoc2 = new FakeDocument(
    "export function bill2(amount: number) {\n  return for\n}\n",
    "typescript",
    { fsPath: "/workspace/src/bill2.ts", name: "bill2.ts" }
  );
  openDocuments = [helperDoc, appDoc2];
  const ed2 = new FakeEditor(appDoc2, new Selection(pos, pos));
  mockVscode.window.activeTextEditor = ed2;
  mockVscode.window.visibleTextEditors = [ed2];

  mainQueue.push(makeFimSSE(["(amount);"]));
  const liveItems = await capturedInlineProvider.provideInlineCompletionItems(
    appDoc2,
    pos,
    {
      triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic,
      selectedCompletionInfo: { text: "formatCurrency", range: selRange },
    },
    makeCancelToken()
  );
  assert.strictEqual(liveItems.length, 1);
  assert.strictEqual(liveItems[0].insertText, "formatCurrency(amount);");
  assert(
    state.lastSuggestion &&
      state.lastSuggestion.text === "formatCurrency(amount);" &&
      state.lastSuggestion.character === 9 &&
      state.lastSuggestion.importSpec &&
      state.lastSuggestion.importSpec.symbol === "formatCurrency",
    "debounced live lookahead must synchronize state.lastSuggestion & importSpec"
  );
  assert(state.ghostAnchor && state.ghostAnchor.startCharacter === 9);

  // Simulate VS Code Tab accepting the ranged lookahead item via minimal suffix insertion at range.end (1:12)
  appDoc2._setText("export function bill2(amount: number) {\n  return formatCurrency(amount);\n}\n");
  appDoc2.version++;
  for (const fn of docChangeListeners) {
    fn({
      document: appDoc2,
      contentChanges: [{ range: new Range(pos, pos), text: "matCurrency(amount);" }],
    });
  }
  await sleep(20);
  assert.strictEqual(state.stats.accepted, 1, "Tab acceptance of live lookahead suggestion must increment stats.accepted");
  assert.strictEqual(state.lastSuggestion, null);
  assert(
    appDoc2.lineAt(0).text.includes('import { formatCurrency } from "./money";'),
    `Tab acceptance of live lookahead must trigger Tab-to-Import, got line 0: ${appDoc2.lineAt(0).text}`
  );
});

addCase("CP-26", "selectedCompletionInfo lookahead handles mid-word Ctrl+Right, instant-remainder post-lookup Ctrl+Right, and fuzzy ranged Tab accept", async () => {
  resetHarness({ suggestLookaheadLive: false, autoImport: true });
  const helperDoc = new FakeDocument(
    "export function formatCurrency(cents: number): string { return ''; }\n",
    "typescript",
    { fsPath: "/workspace/src/money.ts", name: "money.ts" }
  );

  // 1) Already-typed prefix ("formatCur") exceeds first camelCase word ("format"): Ctrl+Right must advance to "formatCurrency", NEVER delete "Cur"!
  const midWordDoc = new FakeDocument(
    "export function bill(total: number) {\n  return formatCur\n}\n",
    "typescript",
    { fsPath: "/workspace/src/billMid.ts", name: "billMid.ts" }
  );
  openDocuments = [helperDoc, midWordDoc];
  const midPos = new Position(1, 18);
  const midRange = new Range(new Position(1, 9), midPos);
  const midEd = new FakeEditor(midWordDoc, new Selection(midPos, midPos));
  mockVscode.window.activeTextEditor = midEd;
  mockVscode.window.visibleTextEditors = [midEd];

  cacheMod.cacheSet("k-la-mid", "(total);", {
    uri: midWordDoc.uri.toString(),
    line: 1,
    linePrefix: "  return formatCurrency",
    suffixHead: "",
    model: settings.model,
    multiLineTag: "always",
    apiBase: settings.apiBase,
  });

  const midItems = await capturedInlineProvider.provideInlineCompletionItems(
    midWordDoc,
    midPos,
    {
      triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic,
      selectedCompletionInfo: { text: "formatCurrency", range: midRange },
    },
    makeCancelToken()
  );
  assert.strictEqual(midItems.length, 1);
  await commandHandlers["dsAutocomplete.acceptWord"]();
  assert.strictEqual(
    midWordDoc.lineAt(1).text,
    "  return formatCurrency",
    "Ctrl+Right on mid-word lookahead must advance beyond typed prefix instead of deleting characters"
  );
  assert.strictEqual(midEd.selection.active.character, 23);
  assert(state.pendingRemainder && state.pendingRemainder.text === "(total);");

  // 2) After lookahead ("for" -> "formatCurrency(total);"), user confirms Suggest Widget item ("formatCurrency"),
  //    instant-remainder shrinks to "(total);" at col 23, and user presses Ctrl+Right -> must NOT corrupt [1:9..1:12]!
  resetHarness({ suggestLookaheadLive: false, autoImport: true });
  const postLookupDoc = new FakeDocument(
    "export function bill(total: number) {\n  return for\n}\n",
    "typescript",
    { fsPath: "/workspace/src/billPost.ts", name: "billPost.ts" }
  );
  openDocuments = [helperDoc, postLookupDoc];
  const p0 = new Position(1, 12);
  const r0 = new Range(new Position(1, 9), p0);
  const postEd = new FakeEditor(postLookupDoc, new Selection(p0, p0));
  mockVscode.window.activeTextEditor = postEd;
  mockVscode.window.visibleTextEditors = [postEd];

  cacheMod.cacheSet("k-la-post", "(total);", {
    uri: postLookupDoc.uri.toString(),
    line: 1,
    linePrefix: "  return formatCurrency",
    suffixHead: "",
    model: settings.model,
    multiLineTag: "always",
    apiBase: settings.apiBase,
  });
  await capturedInlineProvider.provideInlineCompletionItems(
    postLookupDoc,
    p0,
    {
      triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic,
      selectedCompletionInfo: { text: "formatCurrency", range: r0 },
    },
    makeCancelToken()
  );
  // Suggest Widget confirms "formatCurrency" -> cursor moves to 1:23 and instant-remainder serves "(total);"
  postLookupDoc._setText("export function bill(total: number) {\n  return formatCurrency\n}\n");
  const pAfterLookup = new Position(1, 23);
  postEd.selection = new Selection(pAfterLookup, pAfterLookup);
  postEd.selections = [postEd.selection];
  const remItems = await capturedInlineProvider.provideInlineCompletionItems(
    postLookupDoc,
    pAfterLookup,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(remItems.length, 1);
  assert.strictEqual(remItems[0].insertText, "(total);");
  assert.strictEqual(state.lastSuggestion.range, null, "instant-remainder must clear stale lookahead range");
  await commandHandlers["dsAutocomplete.acceptWord"]();
  assert.strictEqual(
    postLookupDoc.lineAt(1).text,
    "  return formatCurrency(",
    "Ctrl+Right after instant-remainder shrink must insert at caret instead of overwriting old range"
  );
  await commandHandlers["dsAutocomplete.acceptWord"]();
  assert.strictEqual(postLookupDoc.lineAt(1).text, "  return formatCurrency(total");

  // 3) Non-end-aligned fuzzy ranged Tab accept ([1:9..1:11] "fC", minimal edit replaces [1:10..1:11] "C" -> "ormatCurrency(total);")
  resetHarness({ suggestLookaheadLive: false, autoImport: true });
  const fuzzyDoc = new FakeDocument(
    "export function bill(total: number) {\n  return fC\n}\n",
    "typescript",
    { fsPath: "/workspace/src/billFuzzy.ts", name: "billFuzzy.ts" }
  );
  openDocuments = [helperDoc, fuzzyDoc];
  const fuzzyRange = new Range(new Position(1, 9), new Position(1, 11));
  const fuzzyEd = new FakeEditor(fuzzyDoc, new Selection(new Position(1, 11), new Position(1, 11)));
  mockVscode.window.activeTextEditor = fuzzyEd;
  mockVscode.window.visibleTextEditors = [fuzzyEd];
  const fuzzyImport = nextEditMod.resolveDeterministicAutoImport(fuzzyDoc, "formatCurrency(total);");
  state.currentRequest = { id: 1, text: "formatCurrency(total);", uri: fuzzyDoc.uri.toString(), line: 1, character: 9, shownAt: Date.now() };
  state.lastSuggestion = {
    text: "formatCurrency(total);",
    uri: fuzzyDoc.uri.toString(),
    line: 1,
    character: 9,
    linePrefix: "  return ",
    range: fuzzyRange,
    importSpec: fuzzyImport,
  };
  fuzzyDoc._setText("export function bill(total: number) {\n  return formatCurrency(total);\n}\n");
  fuzzyDoc.version++;
  for (const fn of docChangeListeners) {
    fn({
      document: fuzzyDoc,
      contentChanges: [
        {
          range: new Range(new Position(1, 10), new Position(1, 11)),
          text: "ormatCurrency(total);",
        },
      ],
    });
  }
  await sleep(20);
  assert.strictEqual(state.stats.accepted, 1, "fuzzy ranged Tab edit inside [range.start..range.end] must count as accepted");
  assert(fuzzyDoc.lineAt(0).text.includes('import { formatCurrency } from "./money";'));
});

addCase("CP-27", "applyPartialAccept top-of-file (0,0) unranged import ordering, multi-step acceptWord speculative prefetch, and caret_diagnostic Peek/dedup guards", async () => {
  // 1) Unranged completion at Position(0, 0) + importSpec.insertPos at Position(0, 0) merges import BEFORE code
  resetHarness({ autoImport: true, chainedTab: false });
  const helperDoc = new FakeDocument(
    "export function formatCurrency(cents: number): string { return ''; }\n",
    "typescript",
    { fsPath: "/workspace/src/money.ts", name: "money.ts" }
  );
  const emptyTopDoc = new FakeDocument("export const z = 1;\n", "typescript", {
    fsPath: "/workspace/src/entry.ts",
    name: "entry.ts",
  });
  openDocuments = [helperDoc, emptyTopDoc];
  const pos00 = new Position(0, 0);
  const ed00 = new FakeEditor(emptyTopDoc, new Selection(pos00, pos00));
  mockVscode.window.activeTextEditor = ed00;
  mockVscode.window.visibleTextEditors = [ed00];

  const topImp00 = nextEditMod.resolveDeterministicAutoImport(emptyTopDoc, "const label = formatCurrency(100);\n");
  assert(topImp00 && topImp00.insertPos && topImp00.insertPos.line === 0 && topImp00.insertPos.character === 0);
  state.lastSuggestion = {
    text: "const label = formatCurrency(100);\n",
    uri: emptyTopDoc.uri.toString(),
    line: 0,
    character: 0,
    range: null,
    importSpec: topImp00,
  };

  await commandHandlers["dsAutocomplete.acceptLine"]();
  assert.strictEqual(ed00.editCalls, 1, "unranged (0,0) partial accept + (0,0) importPos must merge into 1 edit");
  const lines00 = emptyTopDoc.getText().split("\n");
  assert(
    lines00[0].startsWith('import { formatCurrency } from "./money";'),
    `import must precede code on line 0, got:\n${emptyTopDoc.getText()}`
  );
  assert.strictEqual(lines00[1], "const label = formatCurrency(100);");
  assert.strictEqual(ed00.selection.active.line, 2);
  assert.strictEqual(ed00.selection.active.character, 0);

  // 2) Multi-step word-by-word acceptWord ending on ");" still triggers next-line speculative prefetch!
  resetHarness({ autoImport: true, chainedTab: false });
  const multiStepDoc = new FakeDocument(
    "export function render(total: number) {\n  const label = \n}\n",
    "typescript",
    { fsPath: "/workspace/src/multiStep.ts", name: "multiStep.ts" }
  );
  openDocuments = [helperDoc, multiStepDoc];
  const msPos = new Position(1, 16);
  const msEd = new FakeEditor(multiStepDoc, new Selection(msPos, msPos));
  mockVscode.window.activeTextEditor = msEd;
  mockVscode.window.visibleTextEditors = [msEd];

  mainQueue.push(makeFimSSE(["formatCurrency(total);"]));
  await capturedInlineProvider.provideInlineCompletionItems(
    multiStepDoc,
    msPos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  const reqBeforeWords = mainRequests.length;
  mainQueue.push(makeFimSSE(["return label;"]));
  while (state.lastSuggestion) {
    await commandHandlers["dsAutocomplete.acceptWord"]();
  }
  await sleep(40);
  assert(
    multiStepDoc.lineAt(0).text.includes('import { formatCurrency } from "./money";'),
    "final acceptWord chunk must still apply Tab-to-Import"
  );
  assert(
    mainRequests.length > reqBeforeWords,
    "final acceptWord chunk (even short punctuation ');') must trigger next-line speculative prefetch"
  );

  // 3) caret_diagnostic suppresses Peek View when tabInPeek=false and deduplicates horizontal nudges on same unchanged line
  resetHarness({ cursorPrediction: true, tabInPeek: false });
  const diagDoc = new FakeDocument("function demo(accountId: string) {\n  return userId;\n}\n", "typescript", {
    fsPath: "/workspace/src/diag.ts",
    name: "diag.ts",
  });
  openDocuments = [diagDoc];
  diagnosticsByUri.set(diagDoc.uri.toString(), [
    { severity: 0, message: "Cannot find name 'userId'", range: new Range(new Position(1, 9), new Position(1, 15)) },
  ]);
  contextMod.recordTransformDiff(
    diagDoc,
    new Range(new Position(0, 0), new Position(0, 31)),
    "function demo(userId: string) {",
    "function demo(accountId: string) {"
  );
  const hostDoc = new FakeDocument("export const main = 1;\n", "typescript", {
    fsPath: "/workspace/src/host.ts",
    name: "host.ts",
  });
  const hostEd = new FakeEditor(hostDoc, new Selection(new Position(0, 0), new Position(0, 0)), { viewColumn: 1 });
  const peekEd = new FakeEditor(diagDoc, new Selection(new Position(1, 10), new Position(1, 10)), { viewColumn: null });
  peekEd.viewColumn = undefined;
  mockVscode.window.activeTextEditor = hostEd;
  mockVscode.window.visibleTextEditors = [hostEd, peekEd];
  for (const fn of selectionChangeListeners) fn({ textEditor: peekEd, selections: peekEd.selections });
  assert.strictEqual(state.nesTimer, null, "tabInPeek=false must suppress caret_diagnostic in Peek View editor");

  const normalEd = new FakeEditor(diagDoc, new Selection(new Position(1, 10), new Position(1, 10)), { viewColumn: 1 });
  mockVscode.window.activeTextEditor = normalEd;
  mockVscode.window.visibleTextEditors = [normalEd];
  for (const fn of selectionChangeListeners) fn({ textEditor: normalEd, selections: normalEd.selections });
  assert(state.nesTimer !== null, "normal editor must schedule caret_diagnostic");
  clearTimeout(state.nesTimer);
  state.nesTimer = null;

  // Nudging caret horizontally on same line 1 with unchanged doc version & diagnostics must NOT re-arm duplicate timer
  normalEd.selection = new Selection(new Position(1, 12), new Position(1, 12));
  normalEd.selections = [normalEd.selection];
  for (const fn of selectionChangeListeners) fn({ textEditor: normalEd, selections: normalEd.selections });
  assert.strictEqual(state.nesTimer, null, "horizontal caret nudge on unchanged line must not spam duplicate Auto-NES");
});

addCase("CP-28", "cacheEnabled=false bypasses static/sliding/history/negative/prefetch caches while keeping instant-remainder and clearing cache on toggle", async () => {
  resetHarness({ cacheEnabled: false, temperature: 0 });
  const doc = new FakeDocument("export function f() {\n  return \n}\n", "typescript");
  const pos = new Position(1, 9);

  mainQueue.push(makeFimSSE(["computeA();"]));
  const r1 = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(r1.length, 1);
  assert.strictEqual(r1[0].insertText, "computeA();");
  assert.strictEqual(mainRequests.length, 1);
  assert.strictEqual(state.cache.size, 0, "cacheEnabled=false must not write local cache entries");

  // Active typing along current ghost text still uses instant-remainder without hitting API
  doc._setText("export function f() {\n  return c\n}\n");
  doc.version++;
  const rTyped = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    new Position(1, 10),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(rTyped.length, 1);
  assert.strictEqual(rTyped[0].insertText, "omputeA();", "instant-remainder must keep shrinking while typing");
  assert.strictEqual(mainRequests.length, 1);

  // Revert text directly without cache; next trigger hits API again and never uses history/static/negative cache
  doc._setText("export function f() {\n  return \n}\n");
  doc.version++;
  state.lastSuggestion = null;
  mainQueue.push(makeFimSSE(["computeB();"]));
  const r2 = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(r2.length, 1);
  assert.strictEqual(r2[0].insertText, "computeB();");
  assert.strictEqual(mainRequests.length, 2, "cacheEnabled=false must go straight to API");
  assert.strictEqual(state.stats.cacheHits, 0);

  // Empty API response when cacheEnabled=false must not populate negative cache
  state.lastSuggestion = null;
  mainQueue.push(makeFimSSE(["   "]));
  const rEmpty = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(rEmpty.length, 0);
  assert.strictEqual(cacheMod.negativeCacheSize(), 0, "cacheEnabled=false must not populate negative cache");

  // Toggle cacheEnabled ON, populate cache, then toggle OFF via Control Center QuickPick and verify cache cleared
  resetHarness({ cacheEnabled: true });
  const doc2 = new FakeDocument("const val = ", "typescript");
  const pos2 = new Position(0, 12);
  mainQueue.push(makeFimSSE(["42;"]));
  await capturedInlineProvider.provideInlineCompletionItems(
    doc2,
    pos2,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert(state.cache.size > 0, "cacheEnabled=true must populate cache");

  showQuickPickHandler = (items) => items.find((it) => it.value === "__toggleCacheEnabled");
  await commandHandlers["dsAutocomplete.switchModel"]();
  assert.strictEqual(settings.cacheEnabled, false);
  assert.strictEqual(state.cache.size, 0, "toggling cacheEnabled off must clear cache");
  assert.strictEqual(state.cacheFastIndex.size, 0, "toggling cacheEnabled off must clear fast index");
});

addCase("CP-29", "Cursor-style Backspace cache invalidation, Space->Backspace Nudge temperature boost & repeat nudge, non-whitespace guard", async () => {
  // 1) Pure Backspace invalidates exact & sliding-ancestor cache at (uri, line, linePrefix) while keeping unrelated lines
  resetHarness({ cacheEnabled: true, temperature: 0 });
  const doc = new FakeDocument("const keep = \nfunction calc() {\n  return foo\n}\n", "typescript");
  const keepPos = new Position(0, 13);
  mainQueue.push(makeFimSSE(["100;"]));
  await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    keepPos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );

  // Populate sliding ancestor at col 9 (`  return `) + exact entry at col 12 (`  return foo`)
  cacheMod.cacheSet(
    cacheMod.cacheKey("function calc() {\n  return ", "\n}\n", settings.model, "always", settings.apiBase),
    "fooOld();",
    {
      uri: doc.uri.toString(),
      line: 2,
      linePrefix: "  return ",
      suffixHead: "\n}\n",
      model: settings.model,
      multiLineTag: "always",
      apiBase: settings.apiBase,
    }
  );
  cacheMod.cacheSet(
    cacheMod.cacheKey("function calc() {\n  return fo", "\n}\n", settings.model, "always", settings.apiBase),
    "oExact();",
    {
      uri: doc.uri.toString(),
      line: 2,
      linePrefix: "  return fo",
      suffixHead: "\n}\n",
      model: settings.model,
      multiLineTag: "always",
      apiBase: settings.apiBase,
    }
  );
  // Capture line 0 suffixHead before editing line 2
  const keepSuffixHead = doc.getText().slice(doc.offsetAt(keepPos), doc.offsetAt(keepPos) + 200);
  // Simulate Backspace deleting 'o' -> postPrefix is '  return fo'
  doc._setText("const keep = \nfunction calc() {\n  return fo\n}\n");
  doc.version++;
  for (const fn of docChangeListeners) {
    fn({
      document: doc,
      contentChanges: [{ range: new Range(new Position(2, 11), new Position(2, 12)), rangeLength: 1, text: "" }],
    });
  }
  // Line 0 cache remains, while line 2 sliding ancestor & exact entry for '  return fo' were invalidated
  assert(
    cacheMod.cacheGetFastHit(settings.model, doc.uri.toString(), 0, "const keep = ", keepSuffixHead) !== null,
    "unrelated line cache must remain intact"
  );
  assert.strictEqual(
    cacheMod.cacheGetFastHit(settings.model, doc.uri.toString(), 2, "  return fo", "\n}\n"),
    null,
    "backspaced line cache & sliding ancestor must be invalidated"
  );
  // Non-nudge Backspace -> fresh API request runs with user's configured temperature (0), NOT 0.4
  mainQueue.push(makeFimSSE(["oBar();"]));
  const resAfterNormalBs = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    new Position(2, 11),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(resAfterNormalBs.length, 1);
  assert.strictEqual(resAfterNormalBs[0].insertText, "oBar();");
  assert.strictEqual(mainRequests[mainRequests.length - 1].jsonBody.temperature, 0, "plain backspace without Space must keep temperature=0");

  // 2) Space -> Backspace Nudge after a shown suggestion triggers fresh API call with temperature >= 0.4
  doc._setText("const keep = \nfunction calc() {\n  return fo \n}\n");
  doc.version++;
  for (const fn of docChangeListeners) {
    fn({
      document: doc,
      contentChanges: [{ range: new Range(new Position(2, 11), new Position(2, 11)), rangeLength: 0, text: " " }],
    });
  }
  doc._setText("const keep = \nfunction calc() {\n  return fo\n}\n");
  doc.version++;
  for (const fn of docChangeListeners) {
    fn({
      document: doc,
      contentChanges: [{ range: new Range(new Position(2, 11), new Position(2, 12)), rangeLength: 1, text: "" }],
    });
  }
  mainQueue.push(makeFimSSE(["oBaz();"]));
  const resNudge1 = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    new Position(2, 11),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(resNudge1.length, 1);
  assert.strictEqual(resNudge1[0].insertText, "oBaz();");
  assert(
    mainRequests[mainRequests.length - 1].jsonBody.temperature >= 0.4,
    `Space->Backspace Nudge must boost temperature >= 0.4, got ${mainRequests[mainRequests.length - 1].jsonBody.temperature}`
  );

  // 3) Repeat Space -> Backspace Nudge works back-to-back too!
  doc._setText("const keep = \nfunction calc() {\n  return fo \n}\n");
  doc.version++;
  for (const fn of docChangeListeners) {
    fn({
      document: doc,
      contentChanges: [{ range: new Range(new Position(2, 11), new Position(2, 11)), rangeLength: 0, text: " " }],
    });
  }
  doc._setText("const keep = \nfunction calc() {\n  return fo\n}\n");
  doc.version++;
  for (const fn of docChangeListeners) {
    fn({
      document: doc,
      contentChanges: [{ range: new Range(new Position(2, 11), new Position(2, 12)), rangeLength: 1, text: "" }],
    });
  }
  mainQueue.push(makeFimSSE(["oQux();"]));
  const resNudge2 = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    new Position(2, 11),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(resNudge2.length, 1);
  assert.strictEqual(resNudge2[0].insertText, "oQux();");
  assert(
    mainRequests[mainRequests.length - 1].jsonBody.temperature >= 0.4,
    "repeat Space->Backspace Nudge must also boost temperature >= 0.4"
  );

  // 4) Non-whitespace char insert + Backspace does NOT arm nudge
  doc._setText("const keep = \nfunction calc() {\n  return fox\n}\n");
  doc.version++;
  for (const fn of docChangeListeners) {
    fn({
      document: doc,
      contentChanges: [{ range: new Range(new Position(2, 11), new Position(2, 11)), rangeLength: 0, text: "x" }],
    });
  }
  doc._setText("const keep = \nfunction calc() {\n  return fo\n}\n");
  doc.version++;
  for (const fn of docChangeListeners) {
    fn({
      document: doc,
      contentChanges: [{ range: new Range(new Position(2, 11), new Position(2, 12)), rangeLength: 1, text: "" }],
    });
  }
  mainQueue.push(makeFimSSE(["oPlain();"]));
  const resNonWs = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    new Position(2, 11),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(resNonWs[0].insertText, "oPlain();");
  assert.strictEqual(
    mainRequests[mainRequests.length - 1].jsonBody.temperature,
    0,
    "non-whitespace insert + Backspace must NOT boost temperature"
  );
});

async function main() {
  let exitCode = 0;
  try {
    mainServer = await createTestServer(mainRequests, mainQueue);
    nesServer = await createTestServer(nesRequests, nesQueue);
    serverBaseUrl = `http://127.0.0.1:${mainServer.address().port}`;
    nesServerBaseUrl = `http://127.0.0.1:${nesServer.address().port}`;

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
    for (const s of [mainServer, nesServer]) {
      if (s) {
        if (typeof s.closeAllConnections === "function") s.closeAllConnections();
        await new Promise((r) => s.close(() => r()));
      }
    }
  }
  process.exit(exitCode);
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(2);
});
