// Interactive Inline Diff Preview & Comment Style Detection Suite for ds-autocomplete
// Run: node test/inline-diff-ux-test.js

"use strict";

const assert = require("assert");
const http = require("http");
const Module = require("module");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const UI_EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

const defaultSettings = {
  apiKey: "test-diff-ux-key",
  model: "deepseek-v4.1-flash",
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
  maxSuffixChars: 2500,
  stopTokens: [],
  enabledLanguages: ["*"],
  commentToCode: false,
  chatThinking: "fast",
  chatMaxTokens: 0,
  chainedTab: false,
  wholeFileMaxChars: 12000,
  selectionHint: true,
  inlineEditPreview: true,
};
let settings = { ...defaultSettings };
let serverBaseUrl = "";

function resetSettings(overrides = {}) {
  settings = { ...defaultSettings, apiBase: serverBaseUrl + "/beta/completions", ...overrides };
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
  constructor(id) { this.id = id; }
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

class CodeLens {
  constructor(range, command) {
    this.range = range;
    this.command = command;
    this.isResolved = !!command;
  }
}

class EventEmitter {
  constructor() {
    this._listeners = [];
    this.event = (fn) => {
      this._listeners.push(fn);
      return {
        dispose: () => {
          const idx = this._listeners.indexOf(fn);
          if (idx >= 0) this._listeners.splice(idx, 1);
        },
      };
    };
  }
  fire(data) {
    for (const fn of [...this._listeners]) fn(data);
  }
  dispose() {
    this._listeners = [];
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
    const extMap = { java: "java", python: "py", typescript: "ts", javascript: "js", go: "go", rust: "rs", sql: "sql", lua: "lua", html: "html" };
    const ext = extMap[lang] || "txt";
    const base = opts.name || `DiffUx${id}.${ext}`;
    const scheme = opts.scheme || "file";
    const fsPath = scheme === "file" ? `/workspace/ux${id}/${base}` : `/${base}`;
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
}

class FakeEditor {
  constructor(document, selection = null) {
    this.document = document;
    this.selection = selection || new Selection(new Position(0, 0), new Position(0, 0));
    this.visibleRanges = [new Range(new Position(0, 0), new Position(Math.max(0, document._lines.length - 1), 0))];
    this.readOnly = false;
    this._decorations = new Map();
    this.editCalls = 0;
  }
  setDecorations(decoType, items) {
    this._decorations.set(decoType, items);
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

const commandHandlers = {};
let capturedInlineProvider = null;
let codeLensRegs = [];
let contentProviders = new Map();
let docChangeListeners = [];
let configListeners = [];
let activeEditorListeners = [];
let visibleEditorsListeners = [];
let createdDecorations = [];
let executedCommands = [];
let contextKeys = {};
let statusBarText = "";
let warningMessages = [];
let infoMessages = [];
let showQuickPickHandler = null;
let showQuickPickCalls = [];
let codeLensFireCount = 0;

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
  CodeLens,
  EventEmitter,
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
    registerTextDocumentContentProvider: (scheme, provider) => {
      contentProviders.set(scheme, provider);
      return { dispose() { contentProviders.delete(scheme); } };
    },
    fs: { isWritableFileSystem: () => true },
  },
  languages: {
    registerInlineCompletionItemProvider: (_sel, provider) => {
      capturedInlineProvider = provider;
      return { dispose() {} };
    },
    registerCodeActionsProvider: () => ({ dispose() {} }),
    registerHoverProvider: () => ({ dispose() {} }),
    registerCodeLensProvider: (sel, provider) => {
      if (provider && typeof provider.onDidChangeCodeLenses === "function") {
        provider.onDidChangeCodeLenses(() => { codeLensFireCount++; });
      }
      codeLensRegs.push({ sel, provider });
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
      set tooltip(_) {},
    }),
    createTextEditorDecorationType: (options) => {
      const dec = { id: createdDecorations.length + 1, options, disposed: false, dispose() { this.disposed = true; } };
      createdDecorations.push(dec);
      return dec;
    },
    withProgress: async (_opts, task) => task({ report() {} }, makeCancelToken()),
    showQuickPick: async (items, opts) => {
      showQuickPickCalls.push({ items, opts });
      return showQuickPickHandler ? showQuickPickHandler(items, opts) : null;
    },
    showInformationMessage: async (msg, ...items) => { infoMessages.push({ msg, items }); },
    showWarningMessage: async (msg, ...items) => { warningMessages.push({ msg, items }); },
    activeTextEditor: null,
    visibleTextEditors: [],
    onDidChangeTextEditorSelection: () => ({ dispose() {} }),
    onDidChangeActiveTextEditor: (fn) => { activeEditorListeners.push(fn); return { dispose() {} }; },
    onDidChangeVisibleTextEditors: (fn) => { visibleEditorsListeners.push(fn); return { dispose() {} }; },
    onDidChangeTextEditorVisibleRanges: () => ({ dispose() {} }),
    createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
  },
  commands: {
    registerCommand: (id, fn) => { commandHandlers[id] = fn; return { dispose() {} }; },
    executeCommand: async (cmd, ...args) => {
      executedCommands.push({ cmd, args });
      if (cmd === "setContext" && args.length >= 2) {
        contextKeys[args[0]] = args[1];
      }
    },
  },
  env: { openExternal: async () => true },
  Uri: {
    parse: (s) => {
      const qIdx = s.indexOf("?");
      const schemeIdx = s.indexOf(":");
      return {
        scheme: schemeIdx >= 0 ? s.slice(0, schemeIdx) : "",
        query: qIdx >= 0 ? s.slice(qIdx + 1) : "",
        toString: () => s,
      };
    },
  },
};

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === "vscode") return mockVscode;
  return origRequire.apply(this, arguments);
};

const ext = origRequire.call(module, path.join(ROOT, "extension.js"));
const previewMod = origRequire.call(module, path.join(ROOT, "src", "inlineDiffPreview.js"));
const transformMod = origRequire.call(module, path.join(ROOT, "src", "inlineTransform.js"));
const { state } = origRequire.call(module, path.join(ROOT, "src", "state.js"));
const { formatCrossFileDiffHistories } = origRequire.call(module, path.join(ROOT, "src", "contextEngine.js"));
const nextEditMod = origRequire.call(module, path.join(ROOT, "src", "nextEdit.js"));
const transportMod = origRequire.call(module, path.join(ROOT, "src", "transport.js"));
const fs = require("fs");

let server = null;
let serverRequests = [];
let handlerQueue = [];

function enqueueChatSSE(chunks) {
  handlerQueue.push(async (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
    for (const c of chunks) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`);
    }
    res.write("data: [DONE]\n\n");
    res.end();
  });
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
        serverRequests.push({ method: req.method, url: req.url, jsonBody });
        const fn = handlerQueue.shift();
        if (!fn) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "No mock handler" } }));
          return;
        }
        await fn(req, res);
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

let activationCtx = null;
function resetAll(overrides = {}) {
  previewMod.clearAllInlinePreviews();
  resetSettings(overrides);
  serverRequests = [];
  handlerQueue = [];
  executedCommands = [];
  contextKeys = {};
  warningMessages = [];
  infoMessages = [];
  showQuickPickHandler = null;
  showQuickPickCalls = [];
  codeLensFireCount = 0;
  statusBarText = "";
  mockVscode.window.activeTextEditor = null;
  mockVscode.window.visibleTextEditors = [];
}

function setActiveEditor(ed) {
  mockVscode.window.activeTextEditor = ed;
  mockVscode.window.visibleTextEditors = ed ? [ed] : [];
}

function fireDocChange(doc, text = "edited") {
  doc.version++;
  for (const fn of docChangeListeners) {
    fn({ document: doc, contentChanges: [{ text }] });
  }
}

const cases = [];
function test(suite, id, name, fn) {
  cases.push({ suite, id, name, fn });
}

// ════════════════════════════════════════════════════════════════════════════
// SUITE 1: Pure Line Diff & Per-Hunk Engine
// ════════════════════════════════════════════════════════════════════════════
const S1 = "1. Pure Line Diff & Per-Hunk Engine";

test(S1, "D1-01", "computeLineDiffHunks returns empty hunks on identical text and single hunk on basic edit/insert/delete", () => {
  const { computeLineDiffHunks, applySelectedHunks, formatUnifiedDiffPreview } = previewMod;

  const same = computeLineDiffHunks("a\nb\n", "a\r\nb\r\n");
  assert.strictEqual(same.totalAdded, 0);
  assert.strictEqual(same.totalRemoved, 0);
  assert.strictEqual(same.hunks.length, 0);
  assert.strictEqual(formatUnifiedDiffPreview("a\nb\n", "a\nb\n"), "");

  const mod = computeLineDiffHunks("line1\nold\nline3", "line1\nnew1\nnew2\nline3");
  assert.strictEqual(mod.totalRemoved, 1);
  assert.strictEqual(mod.totalAdded, 2);
  assert.strictEqual(mod.hunks.length, 1);
  assert.deepStrictEqual(mod.hunks[0], {
    id: 0,
    origStartLine: 1,
    origEndLine: 2,
    newStartLine: 1,
    newEndLine: 3,
    origLines: ["old"],
    newLines: ["new1", "new2"],
    addedCount: 2,
    removedCount: 1,
  });

  const ins = computeLineDiffHunks("", "first\nsecond");
  assert.strictEqual(ins.totalAdded, 2);
  assert.strictEqual(ins.totalRemoved, 0);
  assert.strictEqual(applySelectedHunks("", "first\nsecond", [0]), "first\nsecond");
  assert.strictEqual(applySelectedHunks("", "first\nsecond", []), "");

  const del = computeLineDiffHunks("one\ntwo", "");
  assert.strictEqual(del.totalAdded, 0);
  assert.strictEqual(del.totalRemoved, 2);
  assert.strictEqual(applySelectedHunks("one\ntwo", "", [0]), "");
  assert.strictEqual(applySelectedHunks("one\ntwo", "", []), "one\ntwo");
});

test(S1, "D1-02", "computeLineDiffHunks splits separated edits into distinct hunks and applySelectedHunks applies subsets with CRLF preservation", () => {
  const { computeLineDiffHunks, applySelectedHunks } = previewMod;
  const orig = [
    "class Service {",
    "    int a = 1;",
    "    int keep1 = 10;",
    "    int b = 2;",
    "    int keep2 = 20;",
    "    int c = 3;",
    "}",
  ].join("\r\n");
  const prop = [
    "class Service {",
    "    // doc a",
    "    int a = 100;",
    "    int keep1 = 10;",
    "    int b = 200;",
    "    int keep2 = 20;",
    "    // doc c",
    "    int c = 300;",
    "}",
  ].join("\n");

  const diff = computeLineDiffHunks(orig, prop);
  assert.strictEqual(diff.hunks.length, 3);
  assert.strictEqual(diff.hunks[0].id, 0);
  assert.strictEqual(diff.hunks[1].id, 1);
  assert.strictEqual(diff.hunks[2].id, 2);
  assert.strictEqual(diff.totalAdded, 5);
  assert.strictEqual(diff.totalRemoved, 3);

  // All hunks selected === CRLF-normalized proposedText
  const allApplied = applySelectedHunks(orig, prop, [0, 1, 2]);
  assert(!/(?<!\r)\n/.test(allApplied), "CRLF must be preserved");
  assert.strictEqual(allApplied, prop.replace(/\n/g, "\r\n"));

  // No hunks selected === originalText
  assert.strictEqual(applySelectedHunks(orig, prop, []), orig);

  // Partial selection: only hunk 0 and hunk 2 (keep hunk 1 original!)
  const partial = applySelectedHunks(orig, prop, new Set([0, 2]));
  assert(!/(?<!\r)\n/.test(partial), "partial hunk application must preserve CRLF");
  assert(partial.includes("    // doc a\r\n    int a = 100;"));
  assert(partial.includes("    int b = 2;\r\n"));
  assert(!partial.includes("int b = 200;"));
  assert(partial.includes("    // doc c\r\n    int c = 300;"));
});

test(S1, "D1-03", "computeLineDiffHunks falls back to single hunk when origLines * newLines > 400000", () => {
  const { computeLineDiffHunks, applySelectedHunks } = previewMod;
  const origLines = [];
  const newLines = [];
  for (let i = 0; i < 650; i++) {
    origLines.push(`int v${i} = ${i};`);
    newLines.push(i === 10 || i === 640 ? `int v${i} = ${i * 10};` : `int v${i} = ${i};`);
  }
  const orig = origLines.join("\n");
  const prop = newLines.join("\n");
  const t0 = Date.now();
  const diff = computeLineDiffHunks(orig, prop);
  const dt = Date.now() - t0;

  assert(dt < 200, `fallback diff should be fast, took ${dt}ms`);
  assert.strictEqual(diff.hunks.length, 1, "650*650 > 400000 must fall back to a single hunk");
  assert.strictEqual(diff.hunks[0].origStartLine, 10);
  assert.strictEqual(diff.hunks[0].origEndLine, 641);
  assert.strictEqual(applySelectedHunks(orig, prop, [0]), prop);
  assert.strictEqual(applySelectedHunks(orig, prop, []), orig);
});

test(S1, "D1-04", "formatUnifiedDiffPreview produces readable @@ headers and groups adjacent hunks", () => {
  const { formatUnifiedDiffPreview } = previewMod;
  const orig = ["l1", "l2", "oldA", "l4", "l5", "l6", "l7", "l8", "l9", "oldB", "l11"].join("\n");
  const prop = ["l1", "l2", "newA", "l4", "l5", "l6", "l7", "l8", "l9", "newB", "l11"].join("\n");

  const unified = formatUnifiedDiffPreview(orig, prop, 2);
  assert(unified.startsWith("--- original\n+++ proposed\n"));
  const headerMatches = unified.match(/^@@ /gm) || [];
  assert.strictEqual(headerMatches.length, 2, "distant hunks should produce 2 @@ blocks");
  assert(unified.includes("-oldA\n+newA"));
  assert(unified.includes("-oldB\n+newB"));

  const closeOrig = ["a", "old1", "mid", "old2", "z"].join("\n");
  const closeProp = ["a", "new1", "mid", "new2", "z"].join("\n");
  const mergedUnified = formatUnifiedDiffPreview(closeOrig, closeProp, 2);
  assert.strictEqual((mergedUnified.match(/^@@ /gm) || []).length, 1, "close hunks within contextLines merge into 1 block");
});

// ════════════════════════════════════════════════════════════════════════════
// SUITE 2: Automatic File Comment Convention Detection & Prompt Adaptation
// ════════════════════════════════════════════════════════════════════════════
const S2 = "2. Comment Convention Detection & Prompt Adaptation";

test(S2, "D2-01", "detectFileCommentConvention returns 'zh' for uncommented, Chinese, short English (<12), and mixed (>=15% CJK) files", () => {
  const { detectFileCommentConvention } = previewMod;

  assert.strictEqual(detectFileCommentConvention("public class Empty {\n  int run(int x) { return x + 1; }\n}\n", "java"), "zh");
  assert.strictEqual(detectFileCommentConvention("// 计算订单总价并校验优惠券折扣与运费\nint total = 0;\n", "java"), "zh");
  assert.strictEqual(detectFileCommentConvention("// Returns sum of two integers.\nint add(int a, int b) { return a + b; }\n", "java"), "zh");

  // Mixed Chinese + >=12 English words where CJK ratio >= 0.15 must stay "zh"
  const mixedZh = [
    "// 使用 SpringBoot Controller 接收 HttpServletRequest 参数并校验 userId、orderId、tenantId 和 sessionToken 的有效性",
    "// 同时通过 ConcurrentHashMap 缓存计算结果并返回 ResponseEntity 响应对象",
    "class Demo {}",
  ].join("\n");
  assert.strictEqual(detectFileCommentConvention(mixedZh, "java"), "zh");
});

test(S2, "D2-02", "detectFileCommentConvention ignores string literals and detects 'en' when englishWords >= 12 && cjkRatio < 0.15", () => {
  const { detectFileCommentConvention } = previewMod;

  // Many English words ONLY inside string literals -> must stay "zh"
  const stringHeavy = [
    'const msg = "Validate incoming customer request payload and compute total order price before checkout";',
    'const err = "Unexpected authentication failure occurred while verifying remote session token signature";',
    "export function ok() { return msg + err; }",
  ].join("\n");
  assert.strictEqual(detectFileCommentConvention(stringHeavy, "typescript"), "zh");

  // English Javadoc + inline comments across Java
  const enJava = [
    "/**",
    " * Computes the discounted order subtotal and applies regional tax rules",
    " * before returning the final payable amount to the caller.",
    " */",
    "public class BillingCalculator {",
    "    // Ensure negative quantities are rejected early",
    "    public double total(double price) { return price; }",
    "}",
  ].join("\n");
  assert.strictEqual(detectFileCommentConvention(enJava, "java"), "en");

  // Python docstring (statement position) vs assigned multiline string
  const enPy = [
    '"""Compute normalized billing metrics across active tenant accounts and export daily summary reports."""',
    "def summarize(rows):",
    '    """Aggregate positive line items while ignoring cancelled transactions."""',
    "    return len(rows)",
  ].join("\n");
  assert.strictEqual(detectFileCommentConvention(enPy, "python"), "en");

  const pyStringOnly = [
    "def render():",
    '    template = """This is a very long assigned string literal with many English words inside code rather than comments."""',
    "    return template",
  ].join("\n");
  assert.strictEqual(detectFileCommentConvention(pyStringOnly, "python"), "zh");

  // JS regex literal containing slashes must not confuse comment detection
  const enJsRegex = [
    "// Match HTTP or HTTPS URLs and strip trailing whitespace before normalizing hostnames.",
    "// Returns the canonical endpoint string without modifying query parameters.",
    "const re = /https?:\\/\\/[^\\s]+/g;",
  ].join("\n");
  assert.strictEqual(detectFileCommentConvention(enJsRegex, "javascript"), "en");

  // Go, Rust, SQL, HTML English comments & <0.15 vs >=0.15 CJK boundary
  assert.strictEqual(
    detectFileCommentConvention(
      "// Parse incoming JSON payload and validate required signature headers before routing request.\npackage main\n",
      "go"
    ),
    "en"
  );
  assert.strictEqual(
    detectFileCommentConvention(
      "/// Computes weighted score across all active candidate entries in the priority queue.\nfn score() {}\n",
      "rust"
    ),
    "en"
  );
  assert.strictEqual(
    detectFileCommentConvention(
      "-- Aggregate daily and monthly revenue per merchant account while excluding refunded ledger transactions.\nSELECT 1;\n",
      "sql"
    ),
    "en"
  );
  assert.strictEqual(
    detectFileCommentConvention(
      "<!-- Main application navigation container holding user profile menu and workspace search controls -->\n<div></div>\n",
      "html"
    ),
    "en"
  );
  // 12 English words + 2 CJK chars => 2 / 14 = 0.1428 < 0.15 => "en"
  assert.strictEqual(
    detectFileCommentConvention(
      "// One two three four five six seven eight nine ten eleven twelve 备注",
      "java"
    ),
    "en"
  );
  // 12 English words + 3 CJK chars => 3 / 15 = 0.20 >= 0.15 => "zh"
  assert.strictEqual(
    detectFileCommentConvention(
      "// One two three four five six seven eight nine ten eleven twelve 备注名",
      "java"
    ),
    "zh"
  );
});

test(S2, "D2-03", "runCommentGeneration adapts prompts to English when file has English comments and forbids HTML/Javadoc tags", async () => {
  resetAll({ inlineEditPreview: false });
  const src = [
    "/**",
    " * Validates incoming payment payloads and dispatches settlement events",
    " * to downstream ledger workers without blocking caller threads.",
    " */",
    "public class PaymentService {",
    "    public int settle(int amount) {",
    "        return amount * 2;",
    "    }",
    "}",
    "",
  ].join("\n");
  const doc = new FakeDocument(src, "java", { name: "PaymentService.java" });
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);

  const modelOut = src.replace(
    "    public int settle(int amount) {",
    "    /** Doubles the settlement amount. */\n    public int settle(int amount) {"
  );
  enqueueChatSSE([modelOut]);
  await commandHandlers["dsAutocomplete.generateFileComments"]();

  assert.strictEqual(serverRequests.length, 1);
  const sysMsg = serverRequests[0].jsonBody.messages[0].content;
  const userMsg = serverRequests[0].jsonBody.messages[1].content;
  assert(sysMsg.includes("English doc comments"), `expected English system prompt, got: ${sysMsg}`);
  assert(sysMsg.includes("skip declarations that already have clear"), "must forbid duplicate comments");
  assert(sysMsg.includes("{@link}") && sysMsg.includes("<p>"), "must forbid HTML and Javadoc tags");
  assert(userMsg.includes("English Javadoc"), `expected English Javadoc style in userMsg, got: ${userMsg}`);
  assert(doc.text.includes("Doubles the settlement amount."));
});

// ════════════════════════════════════════════════════════════════════════════
// SUITE 3: Interactive VS Code In-Editor Diff Preview UX
// ════════════════════════════════════════════════════════════════════════════
const S3 = "3. Interactive VS Code Diff Preview UX";

test(S3, "D3-01", "isInlinePreviewSupported honors inlineEditPreview toggle and API availability", () => {
  const { isInlinePreviewSupported } = previewMod;
  assert.strictEqual(isInlinePreviewSupported({ get: (k) => (k === "inlineEditPreview" ? true : undefined) }), true);
  assert.strictEqual(isInlinePreviewSupported({ get: () => undefined }), true);
  assert.strictEqual(isInlinePreviewSupported({ get: (k) => (k === "inlineEditPreview" ? false : true) }), false);

  const origRegisterCodeLens = mockVscode.languages.registerCodeLensProvider;
  try {
    mockVscode.languages.registerCodeLensProvider = undefined;
    assert.strictEqual(isInlinePreviewSupported({ get: () => true }), false);
  } finally {
    mockVscode.languages.registerCodeLensProvider = origRegisterCodeLens;
  }
});

test(S3, "D3-02", "inlineEdit shows diff decorations, EOL summary, CodeLens actions, virtual diff docs, and accepts cleanly", async () => {
  resetAll();
  const src = [
    "class MathUtil {",
    "    int a = 1;",
    "    int keep = 5;",
    "    int b = 2;",
    "}",
    "",
  ].join("\n");
  const doc = new FakeDocument(src, "java", { name: "MathUtil.java" });
  const ed = new FakeEditor(doc, new Selection(new Position(1, 0), new Position(3, 14)));
  setActiveEditor(ed);

  const proposed = [
    "    int a = 10;",
    "    int keep = 5;",
    "    int b = 20;",
  ].join("\n");
  enqueueChatSSE([proposed]);

  await commandHandlers["dsAutocomplete.inlineEdit"]("multiply by 10");

  // Document NOT overwritten yet while preview is active
  assert.strictEqual(ed.editCalls, 0);
  assert.strictEqual(doc.text, src);
  assert.strictEqual(contextKeys["dsAutocomplete.inlinePreviewActive"], true);

  // Soft red background decoration + EOL summary (+2 / -2 行 · 待确认)
  const redDeco = createdDecorations.find((d) => !d.disposed && d.options.backgroundColor === "rgba(248, 81, 73, 0.14)");
  const summaryDeco = createdDecorations.find((d) => !d.disposed && d.options.after && d.options.isWholeLine === false);
  assert(redDeco && ed._decorations.get(redDeco).length === 2, "expected 2 red highlight ranges");
  const summaryItems = ed._decorations.get(summaryDeco);
  assert(summaryItems && summaryItems.length === 1);
  assert(summaryItems[0].renderOptions.after.contentText.includes("(+2 / -2 行 · 待确认)"));
  assert(!UI_EMOJI_RE.test(summaryItems[0].renderOptions.after.contentText));
  assert(!UI_EMOJI_RE.test(statusBarText));

  // CodeLens above targetRange.start.line (line 1) includes 按块采纳 (2 块)
  const lensProv = codeLensRegs[codeLensRegs.length - 1].provider;
  const lenses = lensProv.provideCodeLenses(doc);
  assert.strictEqual(lenses.length, 5);
  assert.strictEqual(lenses[0].range.start.line, 1);
  assert.deepStrictEqual(
    lenses.map((l) => l.command.title),
    ["接受全部", "按块采纳 (2 块)", "查看 Diff", "重试", "拒绝"]
  );
  for (const l of lenses) assert(!UI_EMOJI_RE.test(l.command.title));

  // openInlinePreviewDiff launches vscode.diff with virtual scheme ds-autocomplete-preview
  await commandHandlers["dsAutocomplete.openInlinePreviewDiff"]();
  const diffCall = executedCommands.find((c) => c.cmd === "vscode.diff");
  assert(diffCall, "expected vscode.diff command execution");
  const contentProv = contentProviders.get(previewMod.PREVIEW_SCHEME);
  assert(contentProv, "expected TextDocumentContentProvider for ds-autocomplete-preview");
  const leftText = contentProv.provideTextDocumentContent(diffCall.args[0]);
  const rightText = contentProv.provideTextDocumentContent(diffCall.args[1]);
  assert.strictEqual(leftText, src);
  assert(rightText.includes("int a = 10;") && rightText.includes("int b = 20;"));

  // acceptInlinePreview applies changes & clears preview/context
  await commandHandlers["dsAutocomplete.acceptInlinePreview"]();
  assert.strictEqual(ed.editCalls, 1);
  assert(doc.text.includes("int a = 10;") && doc.text.includes("int b = 20;"));
  assert.strictEqual(contextKeys["dsAutocomplete.inlinePreviewActive"], false);
  assert.strictEqual(lensProv.provideCodeLenses(doc).length, 0);
  assert.strictEqual(ed._decorations.get(redDeco).length, 0);
  assert.strictEqual(ed._decorations.get(summaryDeco).length, 0);
});

test(S3, "D3-03", "single-hunk preview omits 按块采纳 CodeLens, reject leaves doc untouched, and selectHunks applies partial hunks", async () => {
  resetAll();
  const src1 = "int x = 1;\n";
  const doc1 = new FakeDocument(src1, "java");
  const ed1 = new FakeEditor(doc1, new Selection(new Position(0, 0), new Position(0, 10)));
  setActiveEditor(ed1);
  enqueueChatSSE(["int x = 99;"]);
  await commandHandlers["dsAutocomplete.inlineEdit"]("set 99");

  const lensProv = codeLensRegs[codeLensRegs.length - 1].provider;
  const singleLenses = lensProv.provideCodeLenses(doc1);
  assert.deepStrictEqual(singleLenses.map((l) => l.command.title), ["接受全部", "查看 Diff", "重试", "拒绝"]);

  await commandHandlers["dsAutocomplete.rejectInlinePreview"]();
  assert.strictEqual(ed1.editCalls, 0);
  assert.strictEqual(doc1.text, src1);
  assert.strictEqual(contextKeys["dsAutocomplete.inlinePreviewActive"], false);

  // Multi-hunk partial accept via QuickPick
  const src2 = "int a = 1;\nint keep = 0;\nint b = 2;\n";
  const doc2 = new FakeDocument(src2, "java");
  const ed2 = new FakeEditor(doc2, new Selection(new Position(0, 0), new Position(2, 10)));
  setActiveEditor(ed2);
  enqueueChatSSE(["int a = 10;\nint keep = 0;\nint b = 20;"]);
  await commandHandlers["dsAutocomplete.inlineEdit"]("scale");

  showQuickPickHandler = (items, opts) => {
    assert.strictEqual(opts.canPickMany, true);
    assert.strictEqual(items.length, 2);
    return [items[0]]; // pick ONLY hunk 0, skip hunk 1
  };
  await commandHandlers["dsAutocomplete.selectHunksInlinePreview"]();
  assert.strictEqual(ed2.editCalls, 1);
  assert.strictEqual(doc2.text, "int a = 10;\nint keep = 0;\nint b = 2;\n");
  assert.strictEqual(contextKeys["dsAutocomplete.inlinePreviewActive"], false);
});

test(S3, "D3-04", "retryInlinePreview re-runs transform with same instruction and onDidChangeTextDocument auto-expires preview", async () => {
  resetAll();
  const src = "let x = 1;\n";
  const doc = new FakeDocument(src, "javascript");
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 10)));
  setActiveEditor(ed);

  enqueueChatSSE(["const x = 1;"]);
  await commandHandlers["dsAutocomplete.inlineEdit"]("use const");
  assert.strictEqual(serverRequests.length, 1);
  assert.strictEqual(contextKeys["dsAutocomplete.inlinePreviewActive"], true);

  enqueueChatSSE(["const x = 42;"]);
  await commandHandlers["dsAutocomplete.retryInlinePreview"]();
  assert.strictEqual(serverRequests.length, 2, "retry must re-issue chat request without re-prompting");
  assert(serverRequests[1].jsonBody.messages[1].content.includes("use const"));
  assert.strictEqual(ed.editCalls, 0);
  const activePreview = previewMod.getActiveInlinePreview(doc.uri.toString());
  assert(activePreview && activePreview.proposedText === "const x = 42;");

  // Concurrent document edit auto-expires preview
  fireDocChange(doc, " ");
  assert.strictEqual(previewMod.getActiveInlinePreview(doc.uri.toString()), null);
  assert.strictEqual(contextKeys["dsAutocomplete.inlinePreviewActive"], false);
});

test(S3, "D3-05", "runCommentGeneration uses interactive preview + retry when supported and immediate apply when inlineEditPreview=false", async () => {
  resetAll({ inlineEditPreview: true });
  const src = "int add(int a, int b) {\n    return a + b;\n}\n";
  const doc = new FakeDocument(src, "java");
  const ed = new FakeEditor(doc);
  setActiveEditor(ed);

  enqueueChatSSE(["/** 相加 */\nint add(int a, int b) {\n    return a + b;\n}\n"]);
  await commandHandlers["dsAutocomplete.generateFileComments"]();
  assert.strictEqual(ed.editCalls, 0, "comment generation should enter diff preview first");
  assert.strictEqual(contextKeys["dsAutocomplete.inlinePreviewActive"], true);

  enqueueChatSSE(["/** 计算两数之和 */\nint add(int a, int b) {\n    // 返回结果\n    return a + b;\n}\n"]);
  await commandHandlers["dsAutocomplete.retryInlinePreview"]();
  await commandHandlers["dsAutocomplete.acceptInlinePreview"]();
  assert.strictEqual(ed.editCalls, 1);
  assert(doc.text.includes("/** 计算两数之和 */"));
  assert(doc.text.includes("// 返回结果"));

  // Disabled inlineEditPreview falls back to direct edit
  resetAll({ inlineEditPreview: false });
  const doc2 = new FakeDocument("int y = 1;\n", "java");
  const ed2 = new FakeEditor(doc2, new Selection(new Position(0, 0), new Position(0, 10)));
  setActiveEditor(ed2);
  enqueueChatSSE(["int y = 2;"]);
  await commandHandlers["dsAutocomplete.inlineEdit"]("set 2");
  assert.strictEqual(ed2.editCalls, 1);
  assert.strictEqual(doc2.text, "int y = 2;\n");
});

test(S3, "D3-06", "pure insertion preview, selectHunks cancel vs empty pick, and clearAllInlinePreviews cleanup", async () => {
  resetAll({ inlineEditPreview: true });
  const src = "void f() {\n    step1();\n    step2();\n}\n";
  const doc = new FakeDocument(src, "java");
  const ed = new FakeEditor(doc, new Selection(new Position(1, 0), new Position(2, 12)));
  setActiveEditor(ed);

  // Pure insertion hunks (2 separate comment additions)
  const proposed = "    // first step\n    step1();\n    // second step\n    step2();";
  enqueueChatSSE([proposed]);
  await commandHandlers["dsAutocomplete.inlineEdit"]("add comments");
  assert.strictEqual(ed.editCalls, 0);

  const greenAnchorDeco = createdDecorations.find((d) => !d.disposed && d.options.backgroundColor === "rgba(46, 160, 67, 0.12)");
  assert(greenAnchorDeco && ed._decorations.get(greenAnchorDeco).length === 2, "pure insertions should highlight 2 anchor lines");

  // Cancelling hunk QuickPick (returns undefined) keeps preview active
  showQuickPickHandler = () => undefined;
  await commandHandlers["dsAutocomplete.selectHunksInlinePreview"]();
  assert.strictEqual(ed.editCalls, 0);
  assert(previewMod.getActiveInlinePreview(doc.uri.toString()) !== null);

  // Picking empty array ([]) rejects preview cleanly without editing
  showQuickPickHandler = () => [];
  await commandHandlers["dsAutocomplete.selectHunksInlinePreview"]();
  assert.strictEqual(ed.editCalls, 0);
  assert.strictEqual(previewMod.getActiveInlinePreview(doc.uri.toString()), null);
  assert.strictEqual(contextKeys["dsAutocomplete.inlinePreviewActive"], false);

  // Re-open preview and verify clearAllInlinePreviews resets everything
  enqueueChatSSE([proposed]);
  await commandHandlers["dsAutocomplete.inlineEdit"]("add comments");
  assert(previewMod.getActiveInlinePreview(doc.uri.toString()) !== null);
  previewMod.clearAllInlinePreviews();
  assert.strictEqual(previewMod.getActiveInlinePreview(doc.uri.toString()), null);
  assert.strictEqual(contextKeys["dsAutocomplete.inlinePreviewActive"], false);
});

test(S3, "D3-07", "partial hunk accept records exact changed hunk diff trajectory without duplicate user edit and feeds Auto-NES", async () => {
  resetAll({ inlineEditPreview: true, cursorPrediction: true });
  state.recentEdits = [];
  nextEditMod.clearActiveNes();

  const origLines = [
    "public class OrderService {",
    "    private final Repo repo;",
    "    public OrderService(Repo repo) { this.repo = repo; }",
    "    public void first() {",
    "        int alpha = 1;",
    "    }",
    "    public void second() {",
    "        int beta = 2;",
    "    }",
    "}",
  ];
  const propLines = [
    "public class OrderService {",
    "    private final Repo repo;",
    "    public OrderService(Repo repo) { this.repo = repo; }",
    "    public void first() {",
    "        int alpha = 100;",
    "    }",
    "    public void second() {",
    "        int beta = 200;",
    "    }",
    "}",
  ];
  const doc = new FakeDocument(origLines.join("\n"), "java", { name: "OrderService.java" });
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(9, 1)));
  // Simulate real VS Code TextEditor.edit firing onDidChangeTextDocument synchronously while partialAcceptInFlight=true
  const baseEdit = ed.edit.bind(ed);
  ed.edit = async (cb) => {
    const prevText = doc.text;
    const ok = await baseEdit(cb);
    for (const fn of docChangeListeners) {
      fn({
        document: doc,
        contentChanges: [
          {
            range: new Range(new Position(0, 0), new Position(9, 1)),
            rangeLength: prevText.length,
            text: doc.text,
          },
        ],
      });
    }
    return ok;
  };
  setActiveEditor(ed);

  enqueueChatSSE([propLines.join("\n")]);
  await commandHandlers["dsAutocomplete.inlineEdit"]("scale constants");
  assert.strictEqual(contextKeys["dsAutocomplete.inlinePreviewActive"], true);

  // Pick ONLY hunk #1 (line 7: int beta = 2 -> int beta = 200), skipping hunk #0 (line 4)
  showQuickPickHandler = (items) => {
    assert.strictEqual(items.length, 2);
    return [items[1]];
  };
  await commandHandlers["dsAutocomplete.selectHunksInlinePreview"]();
  assert.strictEqual(contextKeys["dsAutocomplete.inlinePreviewActive"], false);

  // Only 1 ai_transform entry (no spurious "user" entry), anchored at exact hunk line 7!
  assert.strictEqual(state.recentEdits.length, 1);
  assert.strictEqual(state.recentEdits[0].source, "ai_transform");
  assert.strictEqual(state.recentEdits[0].line, 7);
  assert.strictEqual(state.recentEdits[0].oldText, "int beta = 2;");
  assert.strictEqual(state.recentEdits[0].text, "int beta = 200;");

  const diffHist = formatCrossFileDiffHistories(8, 1200);
  assert(diffHist.includes("OrderService.java:第8行 [AI修改]"));
  assert(diffHist.includes("- int beta = 2;"));
  assert(diffHist.includes("+ int beta = 200;"));
  assert(!diffHist.includes("alpha = 100"));

  // Subsequent Auto-NES prompt receives the exact partial-hunk diff trajectory
  ed.selection = new Selection(new Position(7, 0), new Position(7, 0));
  enqueueChatSSE(['{"file":"","old":"","new":"","reason":""}']);
  await nextEditMod.runAutoNes(ed, "edit_pause");
  const lastReq = serverRequests[serverRequests.length - 1];
  assert(lastReq.jsonBody.messages[1].content.includes("- int beta = 2;"));
  assert(lastReq.jsonBody.messages[1].content.includes("+ int beta = 200;"));
});

test(S3, "D3-08", "preview suppresses ghost completions, enforces bidirectional NES mutual exclusion, Escape widget guards, and nesApiBase breaker reset", async () => {
  resetAll({ inlineEditPreview: true });
  nextEditMod.clearActiveNes();

  const doc = new FakeDocument("int v = 1;\nint w = 2;\n", "java", { name: "Coexist.java" });
  const ed = new FakeEditor(doc, new Selection(new Position(0, 0), new Position(0, 10)));
  setActiveEditor(ed);

  // 1. NES active -> opening Inline Diff Preview clears NES
  nextEditMod.activateNesSession(
    {
      phase: nextEditMod.NesPhase.READY_TO_APPLY,
      uri: doc.uri.toString(),
      targetDoc: doc,
      fileName: "Coexist.java",
      range: new Range(new Position(0, 0), new Position(0, 10)),
      displayRange: new Range(new Position(0, 0), new Position(0, 10)),
      oldText: "int v = 1;",
      newText: "int v = 9;",
      reason: "sync",
      version: doc.version,
      isDelete: false,
      importSpec: null,
      createdAt: Date.now(),
    },
    ed
  );
  assert.strictEqual(contextKeys["dsAutocomplete.nesActive"], true);

  enqueueChatSSE(["int v = 5;"]);
  await commandHandlers["dsAutocomplete.inlineEdit"]("set 5");
  assert.strictEqual(contextKeys["dsAutocomplete.inlinePreviewActive"], true);
  assert.strictEqual(contextKeys["dsAutocomplete.nesActive"], false);
  assert.strictEqual(state.activeNes, null);

  // 2. While Inline Diff Preview is open (selection cleared by user moving caret), ghost-text completion is suppressed
  ed.selection = new Selection(new Position(1, 10), new Position(1, 10));
  const reqBefore = serverRequests.length;
  assert(capturedInlineProvider, "inline completion provider should be registered");
  const ghostItems = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    new Position(1, 10),
    { triggerKind: 0 },
    makeCancelToken()
  );
  assert.deepStrictEqual(ghostItems, []);
  assert.strictEqual(serverRequests.length, reqBefore);

  // 3. Reverse direction: activating NES while Inline Diff Preview is open dismisses Inline Diff Preview
  nextEditMod.activateNesSession(
    {
      phase: nextEditMod.NesPhase.READY_TO_APPLY,
      uri: doc.uri.toString(),
      targetDoc: doc,
      fileName: "Coexist.java",
      range: new Range(new Position(1, 0), new Position(1, 10)),
      displayRange: new Range(new Position(1, 0), new Position(1, 10)),
      oldText: "int w = 2;",
      newText: "int w = 8;",
      reason: "sync2",
      version: doc.version,
      isDelete: false,
      importSpec: null,
      createdAt: Date.now(),
    },
    ed
  );
  assert.strictEqual(contextKeys["dsAutocomplete.nesActive"], true);
  assert.strictEqual(contextKeys["dsAutocomplete.inlinePreviewActive"], false);
  assert.strictEqual(previewMod.getActiveInlinePreview(doc.uri.toString()), null);
  nextEditMod.clearActiveNes();

  // 4. package.json Escape keybinding precedence & widget safety guards
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const kbs = pkg.contributes.keybindings;
  const rejectKb = kbs.find((k) => k.command === "dsAutocomplete.rejectInlinePreview");
  const escapeInlineKb = kbs.find((k) => k.command === "dsAutocomplete.escapeInline");
  assert(rejectKb && rejectKb.when.includes("!suggestWidgetVisible"));
  assert(rejectKb.when.includes("!findWidgetVisible"));
  assert(rejectKb.when.includes("!parameterHintsVisible"));
  assert(rejectKb.when.includes("!inSnippetMode"));
  assert(rejectKb.when.includes("!editorHasMultipleSelections"));
  assert(escapeInlineKb && escapeInlineKb.when.includes("!dsAutocomplete.inlinePreviewActive"));

  // 5. Changing dsAutocomplete.nesApiBase resets tripped circuit breaker
  state.circuitBreakers.set("http://127.0.0.1:9999", {
    apiBase: "http://127.0.0.1:9999",
    state: "OPEN",
    consecutiveFailures: 3,
    backoffStep: 1,
    openUntil: Date.now() + 60000,
    cooldownMs: 6000,
    lastError: "HTTP 503",
    lastFailureAt: Date.now(),
    probeInFlight: false,
  });
  assert.strictEqual(transportMod.isCircuitOpen("http://127.0.0.1:9999"), true);
  for (const fn of configListeners) {
    fn({ affectsConfiguration: (k) => k === "dsAutocomplete.nesApiBase" });
  }
  assert.strictEqual(transportMod.isCircuitOpen("http://127.0.0.1:9999"), false);
});

// ── Runner ───────────────────────────────────────────────────────────────────
async function main() {
  await startServer();
  resetSettings();
  activationCtx = { subscriptions: [], globalState: { get: () => undefined, update: async () => {} } };
  ext.activate(activationCtx);

  let passed = 0;
  let failed = 0;
  for (const c of cases) {
    try {
      await c.fn();
      passed++;
      console.log(`  [PASS] ${c.id} ${c.name}`);
    } catch (err) {
      failed++;
      console.log(`  [FAIL] ${c.id} ${c.name}\n         -> ${err && err.stack ? err.stack : err}`);
    }
  }

  for (const d of activationCtx.subscriptions) {
    if (d && typeof d.dispose === "function") d.dispose();
  }
  await closeServer();
  ext.deactivate();

  console.log(`\nTOTAL: ${passed} PASSED, ${failed} FAILED (out of ${cases.length} cases)`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(async (err) => {
  console.error("FATAL:", err);
  await closeServer();
  process.exit(2);
});
