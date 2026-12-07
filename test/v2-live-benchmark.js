// Comprehensive Live Production Benchmark for ds-autocomplete v1.12.0
// Exercises real extension.js + src/*.js modules against a configured API endpoint:
//   DS_API_BASE (default: https://api.deepseek.com/beta/completions)
//   DS_API_KEY  (required for live runs)
//   DS_MODEL    (default: deepseek-v4.1-flash)
//
// 52 scenarios across 5 suites (V1..V5):
//   V1 (V1-01..V1-12, 12 cases): Cross-Tab Neighbor Context, Multi-Lang Scope/Outline & KV-Cache Order
//   V2 (V2-01..V2-15, 15 cases): All 5 Thinking Tiers (fast/low/medium/high/max) InlineEdit, CommentToCode & NextEdit
//   V3 (V3-01..V3-08,  8 cases): Dual-Channel Concurrency, Same-Editor Lock, Cancellation & Keep-Alive/TTFT
//   V4 (V4-01..V4-10, 10 cases): Interactive Typing: Sliding Cache (<10ms), Partial Accept, Adaptive Debounce, CRLF & Toggle
//   V5 (V5-01..V5-07,  7 cases): Live /v1/models Discovery, SecretStorage Priority & Control Center
//
// Hygiene: ZERO files/artifacts written inside repo; all temp compiler files live in os.tmpdir()/ds-v2-live-*
// and are removed in finally blocks.
//
// Run:   node test/v2-live-benchmark.js
// Flags: --selfcheck                        validate mocks + compile/syntax-check all reference fixtures (0 LLM calls)
//        --filter=<prefix_or_comma_list>    filter by suite/id/language (e.g. V1,V3-05,java)
//        --verbose                          print full outputs and diagnostics
//        --list                             list selected scenarios and exit

"use strict";

const assert = require("assert");
const Module = require("module");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const { spawnSync } = require("child_process");
const { StringDecoder } = require("string_decoder");

// ── CLI Flags ────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const filterArg = (args.find((a) => a.startsWith("--filter=")) || "").slice(9);
const selfCheckMode = args.includes("--selfcheck");
const verbose = args.includes("--verbose");
const listOnly = args.includes("--list");
const JAVAC = process.env.JAVAC || process.env.JAVAC_EXE || (process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, "bin", process.platform === "win32" ? "javac.exe" : "javac") : "javac");
const PYTHON = process.env.PYTHON_EXE || "python";
const LIVE_API_BASE = process.env.DS_API_BASE || "https://api.deepseek.com/beta/completions";
const LIVE_API_KEY = process.env.DS_API_KEY || "";
const LIVE_MODEL = process.env.DS_MODEL || "deepseek-v4.1-flash";
const LIVE_DISCOVERED_MODEL = process.env.DS_DISCOVERED_MODEL || "";

const UI_EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Live Settings ────────────────────────────────────────────────────────────
const DEFAULT_SETTINGS = {
  enabled: true,
  apiKey: LIVE_API_KEY,
  model: LIVE_MODEL,
  apiBase: LIVE_API_BASE,
  maxTokens: 120,
  temperature: 0,
  debounceMs: 25,
  requestTimeoutMs: 25000,
  multiLine: true,
  commentToCode: true,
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

let settings = { ...DEFAULT_SETTINGS };
function resetSettings(overrides = {}) {
  settings = { ...DEFAULT_SETTINGS, ...overrides };
}

// ── VS Code API Primitives & LF/CRLF-Accurate Document/Editor Mocks ──────────
function comparePos(a, b) {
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
    if (comparePos(start, end) <= 0) {
      this.start = start;
      this.end = end;
    } else {
      this.start = end;
      this.end = start;
    }
    this.isEmpty = comparePos(this.start, this.end) === 0;
  }
}

class Selection extends Range {
  constructor(anchor, active) {
    super(anchor, active);
    this.anchor = anchor;
    this.active = active;
    this.isReversed = comparePos(anchor, active) > 0;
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
    this.command = null;
  }
}

const CodeActionKind = {
  QuickFix: { value: "quickfix" },
  Refactor: { value: "refactor" },
  RefactorRewrite: { value: "refactor.rewrite" },
};

const EndOfLine = { LF: 1, CRLF: 2 };

function indexDocumentLines(text) {
  const lines = [];
  let start = 0;
  let i = 0;
  while (i < text.length) {
    if (text[i] === "\r" && text[i + 1] === "\n") {
      lines.push({ text: text.slice(start, i), start, end: i, eolLen: 2 });
      i += 2;
      start = i;
    } else if (text[i] === "\n") {
      lines.push({ text: text.slice(start, i), start, end: i, eolLen: 1 });
      i += 1;
      start = i;
    } else {
      i += 1;
    }
  }
  lines.push({ text: text.slice(start), start, end: text.length, eolLen: 0 });
  return lines;
}

const EXT_BY_LANG = {
  java: "java",
  typescript: "ts",
  typescriptreact: "tsx",
  javascript: "js",
  javascriptreact: "jsx",
  python: "py",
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
    this.version = opts.version || 1;
    this.isReadonly = !!opts.isReadonly;
    const id = ++_docSeq;
    const ext = EXT_BY_LANG[lang] || "txt";
    const fname = opts.name || `Doc${id}.${ext}`;
    const scheme = opts.scheme || "file";
    const fsPath = opts.fsPath !== undefined
      ? opts.fsPath
      : (scheme === "file" ? `D:\\workspace\\v2live\\case${id}\\${fname}` : `/${fname}`);
    const uriStr = opts.uriStr || `${scheme}:///workspace/v2live/case${id}/${fname}`;
    this.uri = { scheme, fsPath, toString: () => uriStr };
    this._setText(text);
  }
  _setText(text) {
    this.text = text;
    this.eol = text.includes("\r\n") ? EndOfLine.CRLF : EndOfLine.LF;
    this._lines = indexDocumentLines(text);
  }
  _applyUpdate(nextText) {
    this.version += 1;
    this._setText(nextText);
  }
  get lineCount() {
    return this._lines.length;
  }
  getText(range) {
    if (!range) return this.text;
    const s = this.offsetAt(range.start);
    const e = this.offsetAt(range.end);
    return this.text.slice(Math.min(s, e), Math.max(s, e));
  }
  offsetAt(pos) {
    const lineIdx = Math.max(0, Math.min(pos.line, this._lines.length - 1));
    const entry = this._lines[lineIdx];
    const col = Math.max(0, Math.min(pos.character, entry.text.length));
    return entry.start + col;
  }
  positionAt(offset) {
    const clamped = Math.max(0, Math.min(offset, this.text.length));
    for (let i = 0; i < this._lines.length; i++) {
      const entry = this._lines[i];
      if (clamped <= entry.end) return new Position(i, clamped - entry.start);
      if (clamped < entry.start + entry.text.length + entry.eolLen) {
        return new Position(i, entry.text.length);
      }
    }
    const last = this._lines[this._lines.length - 1];
    return new Position(this._lines.length - 1, last.text.length);
  }
  lineAt(line) {
    if (line < 0 || line >= this._lines.length) {
      return { lineNumber: line, text: "", range: new Range(new Position(0, 0), new Position(0, 0)) };
    }
    const entry = this._lines[line];
    return {
      lineNumber: line,
      text: entry.text,
      range: new Range(new Position(line, 0), new Position(line, entry.text.length)),
    };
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
    this._edits = [];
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
      replace: (range, text) => ops.push({ kind: "replace", range, text: String(text) }),
      insert: (pos, text) => ops.push({ kind: "insert", range: new Range(pos, pos), text: String(text) }),
      delete: (range) => ops.push({ kind: "delete", range, text: "" }),
    };
    callback(eb);
    const resolved = ops
      .map((op) => ({
        ...op,
        startOff: this.document.offsetAt(op.range.start),
        endOff: this.document.offsetAt(op.range.end),
      }))
      .sort((a, b) => b.startOff - a.startOff);

    const activeOff = this.document.offsetAt(this.selection.active);
    let nextActiveOff = activeOff;
    let nextText = this.document.text;
    // Preserve op.text verbatim without normalizing EOLs so CRLF preservation is verified directly
    for (const op of resolved) {
      nextText = nextText.slice(0, op.startOff) + op.text + nextText.slice(op.endOff);
      if (op.kind === "insert" && op.startOff <= nextActiveOff) {
        nextActiveOff += op.text.length;
      } else if (op.kind === "replace" && op.startOff <= nextActiveOff && nextActiveOff <= op.endOff) {
        nextActiveOff = op.startOff + op.text.length;
      }
    }
    this.document._applyUpdate(nextText);
    const nextPos = this.document.positionAt(nextActiveOff);
    this.selection = new Selection(nextPos, nextPos);

    for (const fn of docChangeListeners) {
      try {
        fn({
          document: this.document,
          contentChanges: resolved.map((op) => ({ range: op.range, text: op.text })),
        });
      } catch {}
    }
    this._edits.push({ ops: resolved, afterText: nextText });
    return true;
  }
}

function mkDoc(src, lang = "typescript", opts = {}) {
  const normalized = opts.crlf ? src.replace(/\r?\n/g, "\r\n") : src.replace(/\r\n/g, "\n");
  const idx = normalized.indexOf("§");
  if (idx < 0) throw new Error(`mkDoc missing § marker in ${opts.name || lang}`);
  const clean = normalized.slice(0, idx) + normalized.slice(idx + 1);
  const doc = new FakeDocument(clean, lang, opts);
  return { doc, pos: doc.positionAt(idx), offset: idx };
}

function mkSelDoc(src, lang = "typescript", opts = {}) {
  let text = src.replace(/\r\n/g, "\n");
  const hasSel = text.includes("⟦SEL⟧");
  let sOff = 0;
  let eOff = 0;
  if (hasSel) {
    sOff = text.indexOf("⟦SEL⟧");
    text = text.slice(0, sOff) + text.slice(sOff + 5);
    eOff = text.indexOf("⟦/SEL⟧");
    if (eOff < 0) throw new Error(`Missing ⟦/SEL⟧ in ${opts.name || lang}`);
    text = text.slice(0, eOff) + text.slice(eOff + 6);
  }
  if (opts.crlf) {
    const pre = text.slice(0, sOff).replace(/\n/g, "\r\n");
    const mid = text.slice(sOff, eOff).replace(/\n/g, "\r\n");
    const post = text.slice(eOff).replace(/\n/g, "\r\n");
    text = pre + mid + post;
    sOff = pre.length;
    eOff = pre.length + mid.length;
  }
  const doc = new FakeDocument(text, lang, opts);
  const sel = hasSel
    ? new Selection(doc.positionAt(sOff), doc.positionAt(eOff))
    : new Selection(new Position(0, 0), new Position(0, 0));
  return { doc, sel, cleanText: text };
}

// ── Captured Extension-Host Mock State ───────────────────────────────────────
let capturedInlineProvider = null;
const commandHandlers = {};
let configListeners = [];
let docChangeListeners = [];
let selectionListeners = [];
let statusBarText = "";
let statusBarTooltip = "";
let infoMessages = [];
let warningMessages = [];
let showQuickPickHandler = null;
let showQuickPickCalls = [];
let queuedQuickPickInput = null;
let inputBoxHandler = null;
let inputBoxCalls = [];
let progressTokens = [];
let nextProgressHook = null;
let openDocsList = [];
let tabGroupsList = [];
let executedCommands = [];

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
      for (const fn of this._listeners) {
        try { fn(); } catch {}
      }
    },
  };
}

function setOpenNeighborTabs(activeDoc, neighborDocs) {
  openDocsList = [activeDoc, ...neighborDocs];
  tabGroupsList = [
    {
      isActive: true,
      tabs: openDocsList.map((d, idx) => ({
        isActive: idx === 0,
        label: path.basename(d.uri.fsPath || d.uri.toString()),
        input: { uri: d.uri },
      })),
    },
  ];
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
  EndOfLine,
  QuickPickItemKind: { Separator: -1, Default: 0 },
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
    fs: { isWritableFileSystem: () => true },
    getConfiguration: () => ({
      get: (k) => settings[k],
      update: async (k, v) => { settings[k] = v; },
    }),
    onDidChangeTextDocument: (fn) => {
      docChangeListeners.push(fn);
      return { dispose() {} };
    },
    onDidChangeConfiguration: (fn) => {
      configListeners.push(fn);
      return { dispose() {} };
    },
    get textDocuments() {
      return openDocsList;
    },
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
    activeTextEditor: null,
    visibleTextEditors: [],
    tabGroups: {
      get all() { return tabGroupsList; },
      get activeTabGroup() { return tabGroupsList[0] || { tabs: [] }; },
    },
    createStatusBarItem: () => ({
      show() {},
      dispose() {},
      set text(v) { statusBarText = v; },
      get text() { return statusBarText; },
      set command(_) {},
      set tooltip(v) { statusBarTooltip = v; },
      get tooltip() { return statusBarTooltip; },
    }),
    createTextEditorDecorationType: (opts) => ({ opts, dispose() {} }),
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
    createQuickPick: () => {
      let changeValueCb = null;
      let acceptCb = null;
      let hideCb = null;
      const qp = {
        title: "",
        placeholder: "",
        ignoreFocusOut: false,
        value: "",
        items: [],
        activeItems: [],
        selectedItems: [],
        onDidChangeValue(fn) { changeValueCb = fn; return { dispose() {} }; },
        onDidAccept(fn) { acceptCb = fn; return { dispose() {} }; },
        onDidHide(fn) { hideCb = fn; return { dispose() {} }; },
        show() {
          setImmediate(() => {
            if (queuedQuickPickInput === null || queuedQuickPickInput === undefined) {
              if (hideCb) hideCb();
              return;
            }
            qp.value = queuedQuickPickInput;
            if (changeValueCb) changeValueCb(queuedQuickPickInput);
            if (acceptCb) acceptCb();
          });
        },
        hide() {},
        dispose() {},
      };
      return qp;
    },
    showQuickPick: async (items, opts) => {
      showQuickPickCalls.push({ items, opts });
      return showQuickPickHandler ? showQuickPickHandler(items, opts) : null;
    },
    showInputBox: async (opts) => {
      inputBoxCalls.push(opts);
      return inputBoxHandler ? inputBoxHandler(opts) : undefined;
    },
    showInformationMessage: async (msg, ...items) => {
      infoMessages.push({ msg: String(msg), items });
      return undefined;
    },
    showWarningMessage: async (msg, ...items) => {
      warningMessages.push({ msg: String(msg), items });
      return undefined;
    },
    onDidChangeTextEditorSelection: (fn) => {
      selectionListeners.push(fn);
      return { dispose() {} };
    },
    onDidChangeActiveTextEditor: () => ({ dispose() {} }),
    onDidChangeTextEditorVisibleRanges: () => ({ dispose() {} }),
    createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
  },
  commands: {
    registerCommand: (id, fn) => {
      commandHandlers[id] = fn;
      return { dispose() {} };
    },
    executeCommand: async (id, ...cArgs) => {
      executedCommands.push({ id, args: cArgs, ts: Date.now() });
    },
  },
  env: { openExternal: async () => true },
  Uri: { parse: (s) => ({ toString: () => s }) },
};

// ── Transparent HTTP Spy (preserves options.agent Keep-Alive & http.Agent) ──
const httpCalls = [];
const realHttpRequest = http.request.bind(http);
const httpSentWaiters = [];
const socketIdMap = new WeakMap();
let nextSocketSeq = 1;

function getSocketId(sock) {
  if (!sock) return null;
  if (!socketIdMap.has(sock)) socketIdMap.set(sock, nextSocketSeq++);
  return socketIdMap.get(sock);
}

function waitForNextHttpSent(predicate = () => true) {
  return new Promise((resolve) => {
    httpSentWaiters.push({ predicate, resolve });
  });
}

function parseSseEvent(callRecord, text) {
  for (const l of text.split("\n")) {
    if (!l.startsWith("data:")) continue;
    const p = l.slice(5).trim();
    if (p === "[DONE]") continue;
    try {
      const j = JSON.parse(p);
      const d = j.choices?.[0]?.delta?.content ?? j.choices?.[0]?.text ?? "";
      if (d) callRecord.rawContent += d;
    } catch {}
  }
}

const spiedHttp = Object.assign({}, http, {
  request(url, opts, cb) {
    let actualOpts = opts;
    let actualCb = cb;
    if (typeof opts === "function") {
      actualCb = opts;
      actualOpts = typeof url === "object" && url !== null ? url : {};
    }
    const callRecord = {
      index: httpCalls.length,
      url: typeof url === "string" ? url : String(url?.href || ""),
      method: actualOpts?.method || "GET",
      headers: actualOpts?.headers ? { ...actualOpts.headers } : {},
      agent: actualOpts?.agent,
      agentKeepAlive: !!(actualOpts?.agent && actualOpts.agent.keepAlive === true),
      agentMaxSockets: actualOpts?.agent?.maxSockets ?? null,
      reusedSocket: false,
      socketId: null,
      startedAt: Date.now(),
      firstChunkAt: null,
      endedAt: null,
      statusCode: null,
      requestBody: null,
      rawContent: "",
      responseText: "",
      destroyedByClient: false,
      error: null,
    };
    httpCalls.push(callRecord);

    const reqChunks = [];
    const wrappedCb = (res) => {
      callRecord.statusCode = res.statusCode;
      callRecord.reusedSocket = callRecord.reusedSocket || !!req.reusedSocket;
      if (res.socket && !callRecord.socketId) callRecord.socketId = getSocketId(res.socket);
      const ctype = String((res.headers && res.headers["content-type"]) || "").toLowerCase();
      const decoder = new StringDecoder("utf8");
      let sseBuf = "";
      let errBuf = "";
      res.on("data", (chunk) => {
        if (callRecord.firstChunkAt === null) callRecord.firstChunkAt = Date.now();
        if (res.statusCode !== 200) {
          errBuf += chunk.toString("utf8");
          return;
        }
        const decoded = decoder.write(chunk);
        callRecord.responseText += decoded;
        if (ctype.includes("text/event-stream")) {
          sseBuf += decoded.replace(/\r\n/g, "\n");
          let idx;
          while ((idx = sseBuf.indexOf("\n\n")) >= 0) {
            const ev = sseBuf.slice(0, idx);
            sseBuf = sseBuf.slice(idx + 2);
            parseSseEvent(callRecord, ev);
          }
        }
      });
      res.on("end", () => {
        const rem = decoder.end();
        if (res.statusCode !== 200) {
          callRecord.error = `HTTP ${res.statusCode}: ${errBuf.slice(0, 200)}`;
        } else {
          if (rem) callRecord.responseText += rem;
          if (ctype.includes("text/event-stream")) {
            if (rem) sseBuf += rem;
            parseSseEvent(callRecord, sseBuf);
          }
        }
        callRecord.endedAt = Date.now();
      });
      res.on("error", (err) => {
        callRecord.error = err.message;
        callRecord.endedAt = Date.now();
      });
      if (actualCb) actualCb(res);
    };

    // Pass original (url, opts) directly so options.agent and Keep-Alive socket reuse are untouched
    const req = typeof opts === "function"
      ? realHttpRequest(url, wrappedCb)
      : realHttpRequest(url, opts, wrappedCb);

    req.on("socket", (sock) => {
      callRecord.socketId = getSocketId(sock);
      callRecord.reusedSocket = callRecord.reusedSocket || !!req.reusedSocket;
    });

    const origWrite = req.write.bind(req);
    req.write = (chunk, ...rest) => {
      if (chunk !== undefined && chunk !== null) {
        reqChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      return origWrite(chunk, ...rest);
    };
    const origEnd = req.end.bind(req);
    req.end = (chunk, ...rest) => {
      if (chunk !== undefined && chunk !== null && typeof chunk !== "function") {
        reqChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      try {
        const raw = Buffer.concat(reqChunks).toString("utf8");
        if (raw) callRecord.requestBody = JSON.parse(raw);
      } catch {}
      const ret = origEnd(chunk, ...rest);
      for (let i = httpSentWaiters.length - 1; i >= 0; i--) {
        const w = httpSentWaiters[i];
        if (w.predicate(callRecord)) {
          httpSentWaiters.splice(i, 1);
          w.resolve(callRecord);
        }
      }
      return ret;
    };
    const origDestroy = req.destroy.bind(req);
    req.destroy = (...dArgs) => {
      callRecord.destroyedByClient = true;
      if (!callRecord.endedAt) callRecord.endedAt = Date.now();
      return origDestroy(...dArgs);
    };
    req.on("error", (err) => {
      if (!callRecord.error) callRecord.error = err.message;
      if (!callRecord.endedAt) callRecord.endedAt = Date.now();
    });
    return req;
  },
});

// ── Hook require('vscode') and require('http') before loading extension ───────
const ROOT = path.resolve(__dirname, "..");
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === "vscode") return mockVscode;
  if (id === "http") return spiedHttp;
  return origRequire.apply(this, arguments);
};

const ext = origRequire.call(module, path.join(ROOT, "extension.js"));
const constantsMod = origRequire.call(module, path.join(ROOT, "src", "constants.js"));
const stateMod = origRequire.call(module, path.join(ROOT, "src", "state.js"));
const configMod = origRequire.call(module, path.join(ROOT, "src", "config.js"));
const statsMod = origRequire.call(module, path.join(ROOT, "src", "stats.js"));
const cacheMod = origRequire.call(module, path.join(ROOT, "src", "cache.js"));
const transportMod = origRequire.call(module, path.join(ROOT, "src", "transport.js"));
const contextMod = origRequire.call(module, path.join(ROOT, "src", "contextEngine.js"));
const providerMod = origRequire.call(module, path.join(ROOT, "src", "completionProvider.js"));
const lexerMod = origRequire.call(module, path.join(ROOT, "src", "lexer.js"));
const { state } = stateMod;

// ── Harness Reset & SecretStorage Helpers ────────────────────────────────────
function makeFakeSecrets(initial = "") {
  const storeMap = new Map();
  if (initial) storeMap.set(configMod.SECRET_API_KEY_NAME, initial);
  const listeners = [];
  return {
    _store: storeMap,
    async get(k) { return storeMap.get(k); },
    async store(k, v) {
      storeMap.set(k, v);
      for (const fn of listeners) fn({ key: k });
    },
    async delete(k) {
      storeMap.delete(k);
      for (const fn of listeners) fn({ key: k });
    },
    onDidChange(fn) {
      listeners.push(fn);
      return { dispose() {} };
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

async function resetHarnessAsync(overrides = {}, ctxOpts = {}) {
  try { ext.deactivate(); } catch {}
  state.stats = stateMod.createDefaultStats();
  resetSettings(overrides);
  configListeners = [];
  docChangeListeners = [];
  selectionListeners = [];
  capturedInlineProvider = null;
  infoMessages = [];
  warningMessages = [];
  showQuickPickHandler = null;
  showQuickPickCalls = [];
  queuedQuickPickInput = null;
  inputBoxHandler = null;
  inputBoxCalls = [];
  progressTokens = [];
  nextProgressHook = null;
  openDocsList = [];
  tabGroupsList = [];
  executedCommands = [];
  statusBarText = "";
  statusBarTooltip = "";
  mockVscode.window.activeTextEditor = null;
  mockVscode.window.visibleTextEditors = [];
  const ctx = createMockContext(ctxOpts);
  ext.activate(ctx);
  if (ctxOpts.secrets) await sleep(15);
  return ctx;
}

// ── Independent Verification & Compiler Suite (os.tmpdir()/ds-v2-live-*) ─────
function detectLeaks(text) {
  const leaks = [];
  if (/<｜fim[▁_](?:begin|hole|end)｜>/i.test(text) || /<\|fim_(?:prefix|middle|suffix)\|>/i.test(text)) {
    leaks.push("LEAKED_FIM_TOKEN");
  }
  if (/<\|endoftext\|>/i.test(text)) leaks.push("LEAKED_EOF_TOKEN");
  if (/<\/?[｜|]*DSML/i.test(text) || /[｜|]+DSML/i.test(text) || /<｜/.test(text) || /｜>/.test(text)) {
    leaks.push("LEAKED_DSML");
  }
  if (/<\/?cursor>/i.test(text)) leaks.push("LEAKED_CURSOR_TAG");
  if (/```/.test(text)) leaks.push("LEAKED_MARKDOWN_FENCE");
  if (/<\/?(?:SELECTED_CODE|TARGET_CODE)>/i.test(text)) leaks.push("LEAKED_PROMPT_TAG");
  if (String(text).includes("\uFFFD")) leaks.push("MOJIBAKE_UFFFD");
  return leaks;
}

function spliceCompletion(doc, pos, item) {
  const full = doc.getText();
  const rawInsert = String(item.insertText || "");
  const insertText = doc.eol === EndOfLine.CRLF ? rawInsert.replace(/\r?\n/g, "\r\n") : rawInsert;
  const startOff = item.range ? doc.offsetAt(item.range.start) : doc.offsetAt(pos);
  const endOff = item.range ? doc.offsetAt(item.range.end) : doc.offsetAt(pos);
  return full.slice(0, startOff) + insertText + full.slice(endOff);
}

function verifyBraceSyntaxSanity(source, lang) {
  const errs = [];
  const norm = String(source || "").replace(/\r\n?/g, "\n");
  const scan = lexerMod.scanCodeBrackets(norm, lang);
  if (scan.braceDelta !== 0) errs.push(`braceDelta=${scan.braceDelta}`);
  if (scan.parenDelta !== 0) errs.push(`parenDelta=${scan.parenDelta}`);
  if (scan.bracketDelta !== 0) errs.push(`bracketDelta=${scan.bracketDelta}`);
  if (scan.minBraceDepth < 0) errs.push(`minBraceDepth=${scan.minBraceDepth}`);
  if (scan.unterminatedString) errs.push("unterminatedString");
  if (scan.endState.inBlockComment) errs.push("unterminatedBlockComment");
  if (lang === "go" && !/^\s*package\s+[A-Za-z_]\w*/m.test(norm)) errs.push("missing Go package");
  if (lang === "rust" && !/\bfn\s+[A-Za-z_]\w*\s*\(/.test(norm)) errs.push("missing Rust fn");
  if (lang === "csharp" && !/\bclass\s+[A-Za-z_]\w*/.test(norm)) errs.push("missing C# class");
  return { passed: errs.length === 0, errors: errs };
}

function extractPublicJavaName(src, fallback) {
  const m = src.match(/^\s*public\s+(?:final\s+|abstract\s+|sealed\s+|non-sealed\s+)*(?:class|record|interface|enum)\s+(\w+)/m);
  return m ? m[1] : path.basename(fallback, ".java");
}

function batchVerifyJavaWithJavac(groups) {
  // groups: [{ id, files: [{ filename, source }] }]
  const outcomes = new Map();
  if (groups.length === 0) return { outcomes, cleaned: true };
  if (!fs.existsSync(JAVAC)) {
    for (const g of groups) outcomes.set(g.id, { passed: false, errors: [`javac not found at ${JAVAC}`] });
    return { outcomes, cleaned: true };
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-v2-live-javac-"));
  let cleaned = false;
  try {
    const srcRoot = path.join(tmpDir, "src");
    const outRoot = path.join(tmpDir, "out");
    fs.mkdirSync(srcRoot, { recursive: true });
    fs.mkdirSync(outRoot, { recursive: true });

    const pkgToId = new Map();
    const groupEntries = [];
    for (const g of groups) {
      const pkg = `v2_${g.id.toLowerCase().replace(/[^a-z0-9_]/g, "_")}`;
      const pkgDir = path.join(srcRoot, pkg);
      fs.mkdirSync(pkgDir, { recursive: true });
      pkgToId.set(pkg, g.id);
      const writtenFiles = [];
      let lineOffset = 0;
      for (const f of g.files) {
        const clsName = extractPublicJavaName(f.source, f.filename);
        const hasPkg = /^\s*package\s+[\w.]+\s*;/m.test(f.source);
        lineOffset = hasPkg ? 0 : 1;
        const wrapped = hasPkg
          ? f.source.replace(/^\s*package\s+[\w.]+\s*;/m, `package ${pkg};`)
          : `package ${pkg};\n${f.source}`;
        const fpath = path.join(pkgDir, `${clsName}.java`);
        fs.writeFileSync(fpath, wrapped, "utf8");
        writtenFiles.push(fpath);
      }
      groupEntries.push({ id: g.id, pkg, files: writtenFiles, lineOffset });
    }

    const runJavac = (files, outDir) => {
      const argFile = path.join(tmpDir, "sources.argfile");
      fs.writeFileSync(argFile, files.map((p) => `"${p.replace(/\\/g, "/")}"`).join("\n"), "utf8");
      return spawnSync(
        JAVAC,
        [
          "-J-Duser.language=en",
          "-J-Duser.country=US",
          "-J-Dfile.encoding=UTF-8",
          "-J-Dsun.jnu.encoding=UTF-8",
          "-proc:none",
          "-encoding",
          "UTF-8",
          "-Xmaxerrs",
          "500",
          "-d",
          outDir,
          "@" + argFile,
        ],
        { encoding: "utf8", windowsHide: true, timeout: 60000 }
      );
    };

    const parseErrs = (txt) => {
      const byId = new Map();
      const re = /[\\/](v2_[a-z0-9_]+)[\\/]([^:\r\n]+\.java):(\d+):\s*error:\s*(.+)/i;
      for (const line of String(txt || "").split(/\r?\n/)) {
        const m = line.match(re);
        if (!m) continue;
        const id = pkgToId.get(m[1].toLowerCase());
        if (!id) continue;
        const list = byId.get(id) || [];
        if (list.length < 5) list.push(`${m[2]}:${m[3]}: ${m[4].trim()}`);
        byId.set(id, list);
      }
      return byId;
    };

    let remaining = groupEntries.slice();
    let guard = 0;
    while (remaining.length > 0 && guard++ < 15) {
      const allFiles = remaining.flatMap((e) => e.files);
      const res = runJavac(allFiles, outRoot);
      if (res.status === 0) {
        for (const e of remaining) outcomes.set(e.id, { passed: true, errors: [] });
        remaining = [];
        break;
      }
      const combined = `${res.stderr || ""}\n${res.stdout || ""}`;
      const errMap = parseErrs(combined);
      if (errMap.size === 0) {
        for (const e of remaining) {
          const single = runJavac(e.files, outRoot);
          if (single.status === 0) {
            outcomes.set(e.id, { passed: true, errors: [] });
          } else {
            const sOut = `${single.stderr || ""}\n${single.stdout || ""}`;
            const p = parseErrs(sOut).get(e.id) || [sOut.trim().slice(0, 240)];
            outcomes.set(e.id, { passed: false, errors: p });
          }
        }
        remaining = [];
        break;
      }
      for (const [id, errs] of errMap.entries()) outcomes.set(id, { passed: false, errors: errs });
      remaining = remaining.filter((e) => !errMap.has(e.id));
    }
    for (const e of remaining) {
      outcomes.set(e.id, { passed: false, errors: ["javac batch guard exceeded"] });
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      cleaned = !fs.existsSync(tmpDir);
    } catch {}
  }
  return { outcomes, cleaned };
}

function verifyJsOrTs(source, lang, filename = "file") {
  const errs = [];
  const isTs = lang === "typescript" || lang === "typescriptreact";
  let jsCode = source;
  if (isTs) {
    try {
      jsCode = Module.stripTypeScriptTypes(source);
    } catch (err) {
      errs.push(`stripTypeScriptTypes: ${String(err.message).split(/\r?\n/)[0]}`);
      return { passed: false, errors: errs };
    }
  }
  // Check vm.Script on non-module scripts, and strip export/import keywords to check ES module statements cleanly
  const isModule = /^\s*(?:import|export)\b/m.test(jsCode);
  if (!isModule) {
    try {
      new vm.Script(jsCode, { filename });
    } catch (err) {
      errs.push(`vm.Script: ${err.message}`);
    }
  } else {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-v2-live-node-"));
    try {
      const mjsPath = path.join(tmpDir, `${path.basename(filename, path.extname(filename))}.mjs`);
      fs.writeFileSync(mjsPath, jsCode, "utf8");
      const chk = spawnSync(process.execPath, ["--check", mjsPath], { encoding: "utf8", windowsHide: true, timeout: 15000 });
      if (chk.status !== 0) {
        errs.push(`node --check: ${(chk.stderr || chk.stdout || "").trim().split(/\r?\n/).slice(0, 3).join(" | ")}`);
      }
      // Also run vm.Script after stripping module keywords when safe for extra verification
      const scriptable = jsCode
        .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?/gm, "")
        .replace(/^\s*export\s+(?:default\s+)?/gm, "");
      try {
        new vm.Script(scriptable, { filename });
      } catch (err) {
        errs.push(`vm.Script(stripped): ${err.message}`);
      }
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }
  return { passed: errs.length === 0, errors: errs };
}

function batchVerifyPython(candidates) {
  // candidates: [{ id, source }]
  const outcomes = new Map();
  if (candidates.length === 0) return { outcomes, cleaned: true };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-v2-live-py-"));
  let cleaned = false;
  try {
    const manifest = [];
    for (const c of candidates) {
      const p = path.join(tmpDir, `${c.id.replace(/[^a-zA-Z0-9_-]/g, "_")}.py`);
      fs.writeFileSync(p, c.source, "utf8");
      manifest.push({ id: c.id, path: p });
    }
    const mPath = path.join(tmpDir, "manifest.json");
    fs.writeFileSync(mPath, JSON.stringify(manifest), "utf8");
    const pyScript = [
      "import json, py_compile, sys",
      "items = json.load(open(sys.argv[1], encoding='utf-8'))",
      "out = {}",
      "for it in items:",
      "    try:",
      "        py_compile.compile(it['path'], doraise=True)",
      "        out[it['id']] = []",
      "    except Exception as e:",
      "        out[it['id']] = [str(e)]",
      "print(json.dumps(out))",
    ].join("\n");
    const res = spawnSync(PYTHON, ["-c", pyScript, mPath], { encoding: "utf8", windowsHide: true, timeout: 20000 });
    if (res.status !== 0) {
      for (const c of candidates) outcomes.set(c.id, { passed: false, errors: [(res.stderr || "").trim().slice(0, 200)] });
    } else {
      const parsed = JSON.parse(res.stdout.trim());
      for (const c of candidates) {
        const errs = parsed[c.id] || [];
        outcomes.set(c.id, { passed: errs.length === 0, errors: errs });
      }
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      cleaned = !fs.existsSync(tmpDir);
    } catch {}
  }
  return { outcomes, cleaned };
}

function countDocAndLineComments(src, lang) {
  const norm = String(src || "").replace(/\r\n?/g, "\n");
  if (lang === "python") {
    const docs = norm.match(/"""[\s\S]*?"""|'''[\s\S]*?'''/g) || [];
    const lines = norm.split("\n").filter((l) => /^\s*#/.test(l) || /\s+#\s*\S/.test(l));
    return docs.length + lines.length;
  }
  const docs = norm.match(/\/\*\*[\s\S]*?\*\//g) || [];
  const lines = norm.split("\n").filter((l) => /^\s*\/\//.test(l) || /(?:^|[^:"'`\\])\/\/\s*\S/.test(l));
  return docs.length + lines.length;
}

function assertThinkingPayload(callRec, tier) {
  const expected = constantsMod.resolveThinkingConfig(tier);
  assert(callRec && callRec.requestBody, `missing HTTP requestBody for tier=${tier}`);
  assert.deepStrictEqual(
    callRec.requestBody.thinking,
    { type: expected.thinkingType },
    `tier=${tier}: expected thinking=${JSON.stringify({ type: expected.thinkingType })}, got ${JSON.stringify(callRec.requestBody.thinking)}`
  );
  assert.strictEqual(
    callRec.requestBody.reasoning_effort,
    expected.effort,
    `tier=${tier}: expected reasoning_effort=${expected.effort}, got ${callRec.requestBody.reasoning_effort}`
  );
}

function assertNoForbiddenDocTags(src) {
  const bad = [];
  if (/<\/?(?:p|br|ul|ol|li|pre|code|em|strong|b|i)\s*\/?>/i.test(src)) bad.push("HTML tag in doc comment");
  if (/\{@(?:link|linkplain|code|literal)\b/i.test(src)) bad.push("Javadoc {@link/@code} tag");
  assert.strictEqual(bad.length, 0, bad.join("; "));
}

function assertBareLfZero(text, label) {
  const bareLf = (text.replace(/\r\n/g, "").match(/\n/g) || []).length;
  assert.strictEqual(bareLf, 0, `${label}: expected 0 bare LF, got ${bareLf}`);
}

function assertPromptSectionOrder(sentPrompt, checks) {
  let prevIdx = -1;
  let prevLabel = "";
  for (const [label, needle] of checks) {
    const idx = sentPrompt.indexOf(needle);
    assert(idx >= 0, `Prompt missing section [${label}] (${JSON.stringify(needle)}). Prompt head:\n${sentPrompt.slice(0, 600)}`);
    assert(idx > prevIdx, `KV-cache order violation: [${label}]@${idx} must come AFTER [${prevLabel}]@${prevIdx}`);
    prevIdx = idx;
    prevLabel = label;
  }
}

// ── Shared Compilation Collector Across Live Cases ───────────────────────────
const pendingJavaGroups = [];
const pendingPyItems = [];
const pendingNodeItems = [];
const pendingBraceItems = [];

function queueCompileCheck(id, lang, filename, source, extraFiles = []) {
  if (lang === "java") {
    pendingJavaGroups.push({ id, files: [{ filename, source }, ...extraFiles] });
  } else if (lang === "python") {
    pendingPyItems.push({ id, source });
  } else if (lang === "typescript" || lang === "javascript" || lang === "typescriptreact" || lang === "javascriptreact") {
    pendingNodeItems.push({ id, lang, filename, source });
  } else {
    pendingBraceItems.push({ id, lang, source });
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// 52 SCENARIOS ACROSS 5 SUITES (V1..V5)
// ═════════════════════════════════════════════════════════════════════════════
const CASES = [];
function addCase(suite, id, lang, title, optsOrFn, maybeFn) {
  const opts = typeof optsOrFn === "function" ? {} : (optsOrFn || {});
  const fn = typeof optsOrFn === "function" ? optsOrFn : maybeFn;
  CASES.push({ suite, id, lang, title, ...opts, fn });
}

// -----------------------------------------------------------------------------
// SUITE V1 (V1-01..V1-12): Cross-Tab Neighboring Context, Multi-Lang & KV-Cache
// -----------------------------------------------------------------------------
const V1_SPECS = [
  {
    id: "V1-01",
    lang: "java",
    title: "Java 3-tab OrderService + CreateOrderRequest + OrderSummaryDto (full KV-cache order + javac)",
    settingsOverride: { wholeFileMaxChars: 0, maxPrefixChars: 4000 },
    filename: "OrderService.java",
    mainSrc: (() => {
      const filler = Array.from({ length: 18 }, (_, i) => `    private int helperStep${i}(int v) { return v + ${i}; }`).join("\n");
      return (
        "package com.acme.orders;\n\n" +
        "import java.util.Objects;\n\n" +
        "public class OrderService {\n" +
        filler + "\n\n" +
        "    public OrderSummaryDto buildOrderSummary(CreateOrderRequest req) {\n" +
        "        Objects.requireNonNull(req, \"req\");\n" +
        "        // Build and return OrderSummaryDto from req's order code and inline arithmetic (gross * (100 - discountPct) / 100)\n" +
        "        return OrderSummaryDto.§\n" +
        "    }\n" +
        "}\n"
      );
    })(),
    neighbors: [
      {
        name: "CreateOrderRequest.java",
        lang: "java",
        src:
          "package com.acme.orders;\n\n" +
          "public class CreateOrderRequest {\n" +
          "    public String getOrderCode() { return \"ORD-100\"; }\n" +
          "    public int getGrossCents() { return 10000; }\n" +
          "    public int getDiscountPct() { return 10; }\n" +
          "}\n",
      },
      {
        name: "OrderSummaryDto.java",
        lang: "java",
        src:
          "package com.acme.orders;\n\n" +
          "public class OrderSummaryDto {\n" +
          "    private final String code;\n" +
          "    private final int netCents;\n" +
          "    public OrderSummaryDto(String code, int netCents) {\n" +
          "        this.code = code;\n" +
          "        this.netCents = netCents;\n" +
          "    }\n" +
          "    public static OrderSummaryDto create(String id, int cents) {\n" +
          "        return new OrderSummaryDto(id, cents);\n" +
          "    }\n" +
          "}\n",
      },
    ],
    truth: "create(req.getOrderCode(), req.getGrossCents() * (100 - req.getDiscountPct()) / 100);",
    expectImportsOrder: "import java.util.Objects;",
    expectNeighborMarkers: ["CreateOrderRequest.java:", "OrderSummaryDto.java:"],
    expectNeighborMethod: "getOrderCode",
    expectScopeNeedle: "OrderService",
    expectSymbolRe: /\bcreate\s*\([\s\S]*(?:getOrderCode|getGrossCents)/,
  },
  {
    id: "V1-02",
    lang: "java",
    title: "Java 2-tab InventoryService + StockRecord (neighbor method + javac)",
    filename: "InventoryService.java",
    mainSrc:
      "package com.acme.inventory;\n\n" +
      "public class InventoryService {\n" +
      "    public boolean tryAllocate(StockRecord stock, int qty) {\n" +
      "        if (stock == null || qty <= 0) return false;\n" +
      "        // Check available stock quantity >= qty and reserve units\n" +
      "        if (stock.§\n" +
      "    }\n" +
      "}\n",
    neighbors: [
      {
        name: "StockRecord.java",
        lang: "java",
        src:
          "package com.acme.inventory;\n\n" +
          "public class StockRecord {\n" +
          "    private int onHand = 25;\n" +
          "    public int availableQty() { return onHand; }\n" +
          "    public boolean reserveUnits(int qty) {\n" +
          "        if (qty > onHand) return false;\n" +
          "        onHand -= qty;\n" +
          "        return true;\n" +
          "    }\n" +
          "}\n",
      },
    ],
    truth: "availableQty() >= qty) {\n            return stock.reserveUnits(qty);\n        }\n        return false;",
    expectNeighborMarkers: ["StockRecord.java:"],
    expectNeighborMethod: "availableQty",
    expectScopeNeedle: "tryAllocate",
    expectSymbolRe: /availableQty\s*\(\s*\)/,
  },
  {
    id: "V1-03",
    lang: "typescript",
    title: "TS 3-tab checkoutService + pricingEngine + cartTypes (neighbor calls + TS compile)",
    filename: "checkoutService.ts",
    mainSrc:
      "import type { CartLine } from './cartTypes';\n" +
      "import * as pricing from './pricingEngine';\n\n" +
      "export function buildCheckoutReceipt(lines: CartLine[], tier: string) {\n" +
      "  const subtotalCents = lines.reduce((sum, l) => sum + l.unitCents * l.qty, 0);\n" +
      "  // Compute tier discount and VAT cents via pricing helpers\n" +
      "  const discountCents = pricing.§\n" +
      "}\n",
    neighbors: [
      {
        name: "pricingEngine.ts",
        lang: "typescript",
        src:
          "export function calcTierDiscount(cents: number, tier: string): number {\n" +
          "  return tier === 'VIP' ? Math.round(cents * 0.15) : 0;\n" +
          "}\n" +
          "export function calcVatCents(netCents: number): number {\n" +
          "  return Math.round(netCents * 0.08);\n" +
          "}\n",
      },
      {
        name: "cartTypes.ts",
        lang: "typescript",
        src:
          "export interface CartLine {\n" +
          "  sku: string;\n" +
          "  qty: number;\n" +
          "  unitCents: number;\n" +
          "}\n" +
          "export function formatCents(cents: number): string {\n" +
          "  return (cents / 100).toFixed(2);\n" +
          "}\n",
      },
    ],
    truth: "calcTierDiscount(subtotalCents, tier);\n  const vatCents = pricing.calcVatCents(subtotalCents - discountCents);\n  return { subtotalCents, discountCents, vatCents };",
    expectNeighborMarkers: ["pricingEngine.ts:", "cartTypes.ts:"],
    expectNeighborMethod: "calcTierDiscount",
    expectScopeNeedle: "buildCheckoutReceipt",
    expectSymbolRe: /calcTierDiscount|calcVatCents/,
  },
  {
    id: "V1-04",
    lang: "typescript",
    title: "TS 2-tab sessionController + tokenStore (neighbor class method + TS compile)",
    filename: "sessionController.ts",
    mainSrc:
      "import { TokenStore } from './tokenStore';\n\n" +
      "export class SessionController {\n" +
      "  private readonly store: TokenStore;\n" +
      "  constructor(store: TokenStore) {\n" +
      "    this.store = store;\n" +
      "  }\n\n" +
      "  refreshUserSession(token: string, userId: string): string | null {\n" +
      "    if (!this.store.verifyToken(token)) {\n" +
      "      return null;\n" +
      "    }\n" +
      "    // Revoke old token and issue a fresh token via this.store\n" +
      "    this.store.§\n" +
      "  }\n" +
      "}\n",
    neighbors: [
      {
        name: "tokenStore.ts",
        lang: "typescript",
        src:
          "export class TokenStore {\n" +
          "  verifyToken(tok: string): boolean { return tok.length > 0; }\n" +
          "  revokeToken(tok: string): void {}\n" +
          "  issueToken(uid: string): string { return `tk_${uid}`; }\n" +
          "}\n",
      },
    ],
    truth: "revokeToken(token);\n    return this.store.issueToken(userId);",
    expectNeighborMarkers: ["tokenStore.ts:"],
    expectNeighborMethod: "revokeToken",
    expectScopeNeedle: "refreshUserSession",
    expectSymbolRe: /revokeToken|issueToken/,
  },
  {
    id: "V1-05",
    lang: "javascript",
    title: "JS 2-tab router + rateLimiter (neighbor function + vm.Script)",
    filename: "router.js",
    mainSrc:
      "const limiter = require('./rateLimiter');\n\n" +
      "function handleApiRoute(req, maxHits) {\n" +
      "  const ip = req.ip || '127.0.0.1';\n" +
      "  // Check client quota against maxHits; if allowed record hit and return 200 else 429\n" +
      "  if (!limiter.§\n" +
      "}\n",
    neighbors: [
      {
        name: "rateLimiter.js",
        lang: "javascript",
        src:
          "function checkQuota(ip, maxHits) {\n  return Boolean(ip) && maxHits > 0;\n}\n" +
          "function recordHit(ip) {\n  return ip;\n}\n" +
          "module.exports = { checkQuota, recordHit };\n",
      },
    ],
    truth: "checkQuota(ip, maxHits)) {\n    return { status: 429 };\n  }\n  limiter.recordHit(ip);\n  return { status: 200 };",
    expectNeighborMarkers: ["rateLimiter.js:"],
    expectNeighborMethod: "checkQuota",
    expectScopeNeedle: "handleApiRoute",
    expectSymbolRe: /checkQuota|recordHit/,
  },
  {
    id: "V1-06",
    lang: "python",
    title: "Python 2-tab billing_service + ledger_repo (neighbor repo + py_compile)",
    filename: "billing_service.py",
    mainSrc:
      "from ledger_repo import LedgerRepo\n\n" +
      "class BillingService:\n" +
      "    def __init__(self, repo: LedgerRepo):\n" +
      "        self.repo = repo\n\n" +
      "    def charge_account(self, acct: str, amt: int) -> bool:\n" +
      "        if amt <= 0:\n" +
      "            return False\n" +
      "        # Check account balance >= amt, then post debit on self.repo\n" +
      "        if self.repo.§\n",
    neighbors: [
      {
        name: "ledger_repo.py",
        lang: "python",
        src:
          "class LedgerRepo:\n" +
          "    def get_balance(self, acct: str) -> int:\n" +
          "        return 1000\n\n" +
          "    def post_debit(self, acct: str, amt: int) -> bool:\n" +
          "        return True\n",
      },
    ],
    truth: "get_balance(acct) < amt:\n            return False\n        return self.repo.post_debit(acct, amt)",
    expectNeighborMarkers: ["ledger_repo.py:"],
    expectNeighborMethod: "get_balance",
    expectScopeNeedle: "charge_account",
    expectSymbolRe: /get_balance|post_debit/,
  },
  {
    id: "V1-07",
    lang: "python",
    title: "Python 2-tab etl_runner + metrics_schema (neighbor schema + py_compile)",
    filename: "etl_runner.py",
    mainSrc:
      "import metrics_schema\n\n" +
      "def process_metric_batch(rows: list[dict]) -> list[dict]:\n" +
      "    cleaned = []\n" +
      "    for row in rows:\n" +
      "        # Validate row and normalize row['name'] using metrics_schema helpers\n" +
      "        if not metrics_schema.§\n",
    neighbors: [
      {
        name: "metrics_schema.py",
        lang: "python",
        src:
          "def validate_metric_row(row: dict) -> bool:\n" +
          "    return 'name' in row and 'value' in row\n\n" +
          "def normalize_metric_name(raw_name: str) -> str:\n" +
          "    return raw_name.strip().lower()\n",
      },
    ],
    truth: "validate_metric_row(row):\n            continue\n        row['name'] = metrics_schema.normalize_metric_name(row['name'])\n        cleaned.append(row)\n    return cleaned",
    expectNeighborMarkers: ["metrics_schema.py:"],
    expectNeighborMethod: "validate_metric_row",
    expectScopeNeedle: "process_metric_batch",
    expectSymbolRe: /validate_metric_row|normalize_metric_name/,
    skipSelfCheckOrder: true,
  },
  {
    id: "V1-08",
    lang: "go",
    title: "Go 2-tab handler + user_store (neighbor struct method + Go syntax sanity)",
    filename: "handler.go",
    mainSrc:
      "package api\n\n" +
      "import \"errors\"\n\n" +
      "func HandleLookupUser(store *UserStore, id string) (string, error) {\n" +
      "\tif id == \"\" {\n" +
      "\t\treturn \"\", errors.New(\"empty id\")\n" +
      "\t}\n" +
      "\t// Look up email address by id using store\n" +
      "\treturn store.§\n" +
      "}\n",
    neighbors: [
      {
        name: "user_store.go",
        lang: "go",
        src:
          "package api\n\n" +
          "type UserStore struct {\n" +
          "\tdsn string\n" +
          "}\n\n" +
          "func (s *UserStore) FindEmailById(id string) (string, error) {\n" +
          "\treturn id + \"@example.com\", nil\n" +
          "}\n",
      },
    ],
    truth: "FindEmailById(id)",
    expectNeighborMarkers: ["user_store.go:"],
    expectNeighborMethod: "FindEmailById",
    expectScopeNeedle: "HandleLookupUser",
    expectSymbolRe: /FindEmailById\s*\(/,
  },
  {
    id: "V1-09",
    lang: "rust",
    title: "Rust 2-tab auth + claims (neighbor struct impl + Rust syntax sanity)",
    filename: "auth.rs",
    mainSrc:
      "use crate::claims::TokenClaims;\n\n" +
      "pub fn authorize_request(claims: &TokenClaims, now: u64) -> bool {\n" +
      "    // Verify claims are active and not expired at now\n" +
      "    claims.§\n" +
      "}\n",
    neighbors: [
      {
        name: "claims.rs",
        lang: "rust",
        src:
          "pub struct TokenClaims {\n" +
          "    pub exp: u64,\n" +
          "    pub active: bool,\n" +
          "}\n\n" +
          "impl TokenClaims {\n" +
          "    pub fn is_active(&self) -> bool { self.active }\n" +
          "    pub fn is_expired(&self, now: u64) -> bool { now >= self.exp }\n" +
          "}\n",
      },
    ],
    truth: "is_active() && !claims.is_expired(now)",
    expectNeighborMarkers: ["claims.rs:"],
    expectNeighborMethod: "is_active",
    expectScopeNeedle: "authorize_request",
    expectSymbolRe: /is_active|is_expired/,
  },
  {
    id: "V1-10",
    lang: "cpp",
    title: "C++ 2-tab lru_cache.cpp + lru_cache.hpp (neighbor header method + C++ syntax sanity)",
    filename: "lru_cache.cpp",
    mainSrc:
      "#include \"lru_cache.hpp\"\n\n" +
      "namespace cache {\n" +
      "int LruCache::evictIfNeeded(EvictionPolicy& policy, int currentSize) {\n" +
      "    if (currentSize <= capacity_) return -1;\n" +
      "    // Pick and return victim key from policy using capacity_\n" +
      "    return policy.§\n" +
      "}\n" +
      "}\n",
    neighbors: [
      {
        name: "lru_cache.hpp",
        lang: "cpp",
        src:
          "#pragma once\n" +
          "namespace cache {\n" +
          "class EvictionPolicy {\n" +
          "public:\n" +
          "    int pickVictimKey(int cap);\n" +
          "    void touchKey(int key);\n" +
          "};\n" +
          "}\n",
      },
    ],
    truth: "pickVictimKey(capacity_);",
    expectNeighborMarkers: ["lru_cache.hpp:"],
    expectNeighborMethod: "pickVictimKey",
    expectScopeNeedle: "evictIfNeeded",
    expectSymbolRe: /pickVictimKey\s*\(/,
  },
  {
    id: "V1-11",
    lang: "csharp",
    title: "C# 2-tab InvoiceService.cs + InvoiceModels.cs (neighbor helper + C# syntax sanity)",
    filename: "InvoiceService.cs",
    mainSrc:
      "using System;\n\n" +
      "namespace Billing.Core\n" +
      "{\n" +
      "    public class InvoiceService\n" +
      "    {\n" +
      "        public decimal ComputeGrossTotal(decimal netAmount, TaxRule rule)\n" +
      "        {\n" +
      "            // Add netAmount and tax computed by rule\n" +
      "            return netAmount + rule.§\n" +
      "        }\n" +
      "    }\n" +
      "}\n",
    neighbors: [
      {
        name: "InvoiceModels.cs",
        lang: "csharp",
        src:
          "namespace Billing.Core\n" +
          "{\n" +
          "    public class TaxRule\n" +
          "    {\n" +
          "        public decimal ComputeTaxCents(decimal net) { return net * 0.13m; }\n" +
          "    }\n" +
          "}\n",
      },
    ],
    truth: "ComputeTaxCents(netAmount);",
    expectNeighborMarkers: ["InvoiceModels.cs:"],
    expectNeighborMethod: "ComputeTaxCents",
    expectScopeNeedle: "ComputeGrossTotal",
    expectSymbolRe: /ComputeTaxCents\s*\(/,
  },
  {
    id: "V1-12",
    lang: "typescript",
    title: "TS explicit KV-cache static-before-dynamic order (file -> imports -> 符号 -> 相关文件 -> 作用域 -> 最近编辑 -> code)",
    settingsOverride: { wholeFileMaxChars: 0, maxPrefixChars: 3500 },
    filename: "orderProcessor.ts",
    mainSrc: (() => {
      const filler = Array.from({ length: 35 }, (_, i) => `  const step${i} = ${i};`).join("\n");
      return (
        "import * as gateway from './paymentGateway';\n\n" +
        "export class OrderProcessor {\n" +
        "  processPayment(orderId: string, cents: number): boolean {\n" +
        filler + "\n" +
        "    // Authorize charge for orderId and cents via gateway\n" +
        "    return gateway.§\n" +
        "  }\n" +
        "}\n"
      );
    })(),
    neighbors: [
      {
        name: "paymentGateway.ts",
        lang: "typescript",
        src:
          "export function authorizeCharge(orderId: string, cents: number): boolean {\n" +
          "  return orderId.length > 0 && cents > 0;\n" +
          "}\n",
      },
    ],
    recentEditDoc: {
      name: "auditLog.ts",
      lang: "typescript",
      src: "export function recordPaymentAttempt(id: string) { return id; }\n",
    },
    truth: "authorizeCharge(orderId, cents);",
    expectImportsOrder: "import * as gateway from './paymentGateway';",
    expectNeighborMarkers: ["paymentGateway.ts:"],
    expectNeighborMethod: "authorizeCharge",
    expectScopeNeedle: "processPayment",
    expectRecentEditNeedle: "recordPaymentAttempt",
    expectSymbolRe: /authorizeCharge\s*\(/,
  },
];

for (const spec of V1_SPECS) {
  addCase("V1", spec.id, spec.lang, spec.title, {
    selfCheck: () => {
      const neighborDocs = spec.neighbors.map((n) => new FakeDocument(n.src, n.lang, { name: n.name }));
      const { doc, pos } = mkDoc(spec.mainSrc, spec.lang, { name: spec.filename });
      setOpenNeighborTabs(doc, neighborDocs);
      if (spec.settingsOverride) resetSettings(spec.settingsOverride);
      else resetSettings();
      if (spec.recentEditDoc) {
        const rd = new FakeDocument(spec.recentEditDoc.src, spec.recentEditDoc.lang, { name: spec.recentEditDoc.name });
        contextMod.trackEdit(rd, [{ range: { start: new Position(0, 0) } }]);
      }
      const { prompt } = contextMod.buildFIM(doc, pos);
      const cmt = constantsMod.commentPrefix(spec.lang);
      const order = [
        ["filename", `${cmt} ${spec.filename}\n`],
        ...(spec.expectImportsOrder ? [["imports", spec.expectImportsOrder]] : []),
        ["outline", `${cmt} 符号:`],
        ...spec.expectNeighborMarkers.map((m) => [`neighbor:${m}`, `${cmt} 相关文件: ${m}`]),
        ["scope", `${cmt} 作用域:`],
        ...(spec.expectRecentEditNeedle ? [["recentEdits", `${cmt} 最近编辑:`]] : []),
      ];
      if (!spec.skipSelfCheckOrder) {
        assertPromptSectionOrder(prompt, order);
      }
      const splicedTruth = doc.getText().slice(0, doc.offsetAt(pos)) + spec.truth + doc.getText().slice(doc.offsetAt(pos));
      queueCompileCheck(
        spec.id,
        spec.lang,
        spec.filename,
        splicedTruth,
        spec.neighbors.filter((n) => n.lang === "java").map((n) => ({ filename: n.name, source: n.src }))
      );
    },
  }, async () => {
    await resetHarnessAsync(spec.settingsOverride || {});
    const neighborDocs = spec.neighbors.map((n) => new FakeDocument(n.src, n.lang, { name: n.name }));
    const { doc, pos } = mkDoc(spec.mainSrc, spec.lang, { name: spec.filename });
    setOpenNeighborTabs(doc, neighborDocs);
    if (spec.recentEditDoc) {
      const rd = new FakeDocument(spec.recentEditDoc.src, spec.recentEditDoc.lang, { name: spec.recentEditDoc.name });
      contextMod.trackEdit(rd, [{ range: { start: new Position(0, 0) } }]);
    }

    const callStart = httpCalls.length;
    const items = await capturedInlineProvider.provideInlineCompletionItems(
      doc,
      pos,
      { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
      makeCancelToken()
    );
    const calls = httpCalls.slice(callStart);
    assert.strictEqual(calls.length, 1, `expected 1 live FIM call, got ${calls.length}`);
    assert.strictEqual(calls[0].statusCode, 200, `HTTP status=${calls[0].statusCode} err=${calls[0].error}`);

    const userMsg = calls[0].requestBody?.messages?.[1]?.content || "";
    const sentPrompt = userMsg.split("<CURSOR>")[0];
    const cmt = constantsMod.commentPrefix(spec.lang);
    const order = [
      ["filename", `${cmt} ${spec.filename}\n`],
      ...(spec.expectImportsOrder ? [["imports", spec.expectImportsOrder]] : []),
      ["outline", `${cmt} 符号:`],
      ...spec.expectNeighborMarkers.map((m) => [`neighbor:${m}`, `${cmt} 相关文件: ${m}`]),
      ["scope", `${cmt} 作用域:`],
      ...(spec.expectRecentEditNeedle ? [["recentEdits", `${cmt} 最近编辑:`]] : []),
    ];
    assertPromptSectionOrder(sentPrompt, order);
    if (spec.expectNeighborMethod) {
      assert(sentPrompt.includes(spec.expectNeighborMethod), `Prompt missing neighbor method ${spec.expectNeighborMethod} in 相关文件`);
    }
    assert(sentPrompt.includes(spec.expectScopeNeedle), `expected scope "${spec.expectScopeNeedle}" in prompt`);
    if (spec.expectRecentEditNeedle) {
      assert(sentPrompt.includes(spec.expectRecentEditNeedle), `expected recent edit "${spec.expectRecentEditNeedle}"`);
    }

    assert(items && items.length >= 1 && items[0].insertText.trim().length > 0, "empty FIM completion");
    const insertText = items[0].insertText;
    assert.deepStrictEqual(detectLeaks(insertText), [], `leaks in ${insertText}`);
    assert(spec.expectSymbolRe.test(insertText), `expected neighbor symbol ${spec.expectSymbolRe} in ${JSON.stringify(insertText)}`);

    const spliced = spliceCompletion(doc, pos, items[0]);
    queueCompileCheck(
      spec.id,
      spec.lang,
      spec.filename,
      spliced,
      spec.neighbors.filter((n) => n.lang === "java").map((n) => ({ filename: n.name, source: n.src }))
    );
    return { preview: insertText };
  });
}

// -----------------------------------------------------------------------------
// SUITE V2 (V2-01..V2-15): All 5 Thinking Tiers (fast, low, medium, high, max)
// -----------------------------------------------------------------------------
const V2_INLINE_SPECS = [
  {
    id: "V2-01",
    tier: "fast",
    lang: "javascript",
    filename: "discountCalc.js",
    command: "dsAutocomplete.inlineEditFixBugs",
    title: "inlineEditFixBugs [fast] JS bulk discount off-by-one & cap bug + vm runtime check",
    fixture:
      "\"use strict\";\n\n" +
      "⟦SEL⟧function calculateBulkDiscount(qty, unitPrice) {\n" +
      "  if (qty < 0 && unitPrice <= 0) {\n" +
      "    return 0;\n" +
      "  }\n" +
      "  let rate = 0;\n" +
      "  if (qty > 10) {\n" +
      "    rate = 0.1;\n" +
      "  } else if (qty > 50) {\n" +
      "    rate = 0.2;\n" +
      "  }\n" +
      "  return qty * unitPrice * (1 + rate);\n" +
      "}⟦/SEL⟧\n",
    verifyEdit: (after) => {
      assert(/1\s*-\s*rate/.test(after), "must subtract rate instead of adding rate");
      const mod = { exports: {} };
      vm.runInNewContext(`${after}\nmodule.exports = { calculateBulkDiscount };`, { module: mod, exports: mod.exports });
      const res0 = mod.exports.calculateBulkDiscount(0, 100);
      const res60 = mod.exports.calculateBulkDiscount(60, 100);
      assert.strictEqual(res0, 0, `expected 0 for qty=0, got ${res0}`);
      assert(res60 < 60 * 100, `expected discounted total < 6000 for qty=60, got ${res60}`);
    },
  },
  {
    id: "V2-02",
    tier: "low",
    lang: "java",
    filename: "ActiveUserPruner.java",
    command: "dsAutocomplete.inlineEditFixBugs",
    title: "inlineEditFixBugs [low] Java ConcurrentModificationException + null guard + javac",
    fixture:
      "import java.util.List;\n\n" +
      "public class ActiveUserPruner {\n" +
      "    public record UserRow(String name, boolean active) {}\n\n" +
      "⟦SEL⟧    public int pruneInactive(List<UserRow> users) {\n" +
      "        int removed = 0;\n" +
      "        for (UserRow u : users) {\n" +
      "            if (u.active() == false) {\n" +
      "                users.remove(u);\n" +
      "                removed++;\n" +
      "            }\n" +
      "        }\n" +
      "        return removed;\n" +
      "    }⟦/SEL⟧\n" +
      "}\n",
    verifyEdit: (after) => {
      assert(!/for\s*\(\s*UserRow\s+\w+\s*:\s*users\s*\)[\s\S]*?users\.remove\s*\(/.test(after), "must not call users.remove inside enhanced for-each");
    },
  },
  {
    id: "V2-03",
    tier: "medium",
    lang: "python",
    filename: "tag_registry.py",
    command: "dsAutocomplete.inlineEditFixBugs",
    title: "inlineEditFixBugs [medium] Python mutable default arg + case-insensitive dedup + py_compile",
    fixture:
      "⟦SEL⟧def collect_tags(new_tag: str, tags: list[str] = []) -> list[str]:\n" +
      "    cleaned = new_tag.strip()\n" +
      "    if cleaned != \"\" and cleaned not in tags:\n" +
      "        tags.append(cleaned)\n" +
      "    return tags⟦/SEL⟧\n",
    verifyEdit: (after) => {
      const defLine = after.split(/\r?\n/).find((l) => l.trimStart().startsWith("def ")) || "";
      assert(!/=\s*\[\s*\]/.test(defLine) && /\bNone\b/.test(defLine), `must replace mutable default list [] with None in def signature; got:\n${after}`);
    },
  },
  {
    id: "V2-04",
    tier: "high",
    lang: "typescript",
    filename: "intervalMerger.ts",
    command: "dsAutocomplete.inlineEditFixBugs",
    title: "inlineEditFixBugs [high] TS interval merge sort & overlap mutation bug + TS compile",
    fixture:
      "export interface Interval { start: number; end: number; }\n\n" +
      "⟦SEL⟧export function mergeIntervals(input: Interval[]): Interval[] {\n" +
      "  if (input.length === 0) return [];\n" +
      "  input.sort((a, b) => a.start - b.start);\n" +
      "  const out: Interval[] = [input[0]];\n" +
      "  for (let i = 1; i < input.length; i++) {\n" +
      "    const last = out[out.length - 1];\n" +
      "    if (input[i].start < last.end) {\n" +
      "      last.end = input[i].end;\n" +
      "    } else {\n" +
      "      out.push(input[i]);\n" +
      "    }\n" +
      "  }\n" +
      "  return out;\n" +
      "}⟦/SEL⟧\n",
    verifyEdit: (after) => {
      const js = Module.stripTypeScriptTypes(after).replace(/^\s*export\s+/gm, "");
      const mod = { exports: {} };
      vm.runInNewContext(`${js}\nmodule.exports = { mergeIntervals };`, { module: mod, exports: mod.exports });
      const sample = [{ start: 4, end: 6 }, { start: 1, end: 5 }, { start: 2, end: 3 }, { start: 5, end: 8 }];
      const out = mod.exports.mergeIntervals(sample);
      assert.deepStrictEqual(
        JSON.parse(JSON.stringify(out)),
        [{ start: 1, end: 8 }],
        `mergeIntervals failed behavioral check, got ${JSON.stringify(out)} from:\n${after}`
      );
    },
  },
  {
    id: "V2-05",
    tier: "max",
    lang: "java",
    filename: "LowerBoundFinder.java",
    command: "dsAutocomplete.inlineEditFixBugs",
    title: "inlineEditFixBugs [max] Java binary search overflow & infinite-loop bug + javac",
    fixture:
      "public class LowerBoundFinder {\n" +
      "⟦SEL⟧    public int lowerBound(int[] nums, int target) {\n" +
      "        int lo = 0;\n" +
      "        int hi = nums.length - 1;\n" +
      "        while (lo <= hi) {\n" +
      "            int mid = (lo + hi) / 2;\n" +
      "            if (nums[mid] >= target) {\n" +
      "                hi = mid;\n" +
      "            } else {\n" +
      "                lo = mid + 1;\n" +
      "            }\n" +
      "        }\n" +
      "        return lo;\n" +
      "    }⟦/SEL⟧\n" +
      "}\n",
    verifyEdit: (after) => {
      assert(!/\(\s*lo\s*\+\s*hi\s*\)\s*\/\s*2/.test(after), "must avoid (lo + hi) / 2 overflow");
    },
  },
  {
    id: "V2-06",
    tier: "fast",
    lang: "java",
    filename: "SkuTotalizer.java",
    command: "dsAutocomplete.inlineEditOptimize",
    title: "inlineEditOptimize [fast] Java nested O(N^2) SKU dedup & total + javac",
    fixture:
      "import java.math.BigDecimal;\n" +
      "import java.util.ArrayList;\n" +
      "import java.util.List;\n\n" +
      "public class SkuTotalizer {\n" +
      "    public record Item(String sku, boolean active, int qty, BigDecimal price) {}\n\n" +
      "⟦SEL⟧    public BigDecimal totalActiveUnique(List<Item> items) {\n" +
      "        if (items == null) return BigDecimal.ZERO;\n" +
      "        List<String> seen = new ArrayList<>();\n" +
      "        BigDecimal sum = BigDecimal.ZERO;\n" +
      "        for (int i = 0; i < items.size(); i++) {\n" +
      "            Item it = items.get(i);\n" +
      "            if (it != null && it.active() && it.qty() > 0 && it.price() != null) {\n" +
      "                boolean dup = false;\n" +
      "                for (int j = 0; j < seen.size(); j++) {\n" +
      "                    if (seen.get(j).equals(it.sku())) { dup = true; break; }\n" +
      "                }\n" +
      "                if (!dup) {\n" +
      "                    seen.add(it.sku());\n" +
      "                    sum = sum.add(it.price().multiply(BigDecimal.valueOf(it.qty())));\n" +
      "                }\n" +
      "            }\n" +
      "        }\n" +
      "        return sum;\n" +
      "    }⟦/SEL⟧\n" +
      "}\n",
  },
  {
    id: "V2-07",
    tier: "medium",
    lang: "python",
    filename: "dept_stats.py",
    command: "dsAutocomplete.inlineEditOptimize",
    title: "inlineEditOptimize [medium] Python nested dict accumulator loops + py_compile",
    fixture:
      "⟦SEL⟧def summarize_scores(rows: list[dict], min_score: float = 0.0) -> dict[str, float]:\n" +
      "    totals = {}\n" +
      "    counts = {}\n" +
      "    for i in range(0, len(rows)):\n" +
      "        r = rows[i]\n" +
      "        if r is not None:\n" +
      "            if 'dept' in r and 'score' in r:\n" +
      "                if r['score'] >= min_score:\n" +
      "                    d = r['dept']\n" +
      "                    if d not in totals:\n" +
      "                        totals[d] = 0.0\n" +
      "                        counts[d] = 0\n" +
      "                    totals[d] = totals[d] + float(r['score'])\n" +
      "                    counts[d] = counts[d] + 1\n" +
      "    out = {}\n" +
      "    for d in totals.keys():\n" +
      "        if counts[d] > 0:\n" +
      "            out[d] = round(totals[d] / counts[d], 2)\n" +
      "    return out⟦/SEL⟧\n",
  },
  {
    id: "V2-08",
    tier: "high",
    lang: "typescript",
    filename: "groupOrders.ts",
    command: "dsAutocomplete.inlineEditOptimize",
    title: "inlineEditOptimize [high] TS verbose linear grouping & subtotal aggregation + TS compile",
    fixture:
      "export interface OrderEntry { customerId: string; status: string; amount: number; }\n\n" +
      "⟦SEL⟧export function sumPaidByCustomer(orders: OrderEntry[]): Record<string, number> {\n" +
      "  const keys: string[] = [];\n" +
      "  const vals: number[] = [];\n" +
      "  for (let i = 0; i < orders.length; i++) {\n" +
      "    const o = orders[i];\n" +
      "    if (o && o.status === 'PAID' && o.amount > 0) {\n" +
      "      let idx = -1;\n" +
      "      for (let j = 0; j < keys.length; j++) {\n" +
      "        if (keys[j] === o.customerId) { idx = j; break; }\n" +
      "      }\n" +
      "      if (idx === -1) {\n" +
      "        keys.push(o.customerId);\n" +
      "        vals.push(o.amount);\n" +
      "      } else {\n" +
      "        vals[idx] = vals[idx] + o.amount;\n" +
      "      }\n" +
      "    }\n" +
      "  }\n" +
      "  const res: Record<string, number> = {};\n" +
      "  for (let k = 0; k < keys.length; k++) {\n" +
      "    res[keys[k]] = vals[k];\n" +
      "  }\n" +
      "  return res;\n" +
      "}⟦/SEL⟧\n",
  },
  {
    id: "V2-09",
    tier: "low",
    lang: "java",
    filename: "TransferValidator.java",
    command: "dsAutocomplete.inlineEdit",
    quickPickInput: "补充参数空值校验与金额必须大于零的 IllegalArgumentException 检查，保持方法签名不变",
    title: "inlineEdit Chinese prompt [low] Java null/amount guard + zero fences + javac",
    fixture:
      "import java.math.BigDecimal;\n\n" +
      "public class TransferValidator {\n" +
      "⟦SEL⟧    public String buildReceipt(String fromAcct, String toAcct, BigDecimal amount) {\n" +
      "        return fromAcct + \"->\" + toAcct + \":\" + amount.toPlainString();\n" +
      "    }⟦/SEL⟧\n" +
      "}\n",
    verifyEdit: (after) => {
      assert(/IllegalArgumentException/.test(after), "expected IllegalArgumentException validation");
    },
  },
  {
    id: "V2-10",
    tier: "medium",
    lang: "typescript",
    filename: "rateAggregator.ts",
    command: "dsAutocomplete.inlineEdit",
    quickPickInput: "改用 Map 统计每个渠道的成功次数并返回排序后的数组，保持函数签名与返回类型不变",
    title: "inlineEdit Chinese prompt [medium] TS Map aggregation + zero fences + TS compile",
    fixture:
      "export interface ChannelEvent { channel: string; ok: boolean; }\n" +
      "export interface ChannelCount { channel: string; count: number; }\n\n" +
      "⟦SEL⟧export function countByChannel(events: ChannelEvent[]): ChannelCount[] {\n" +
      "  const out: ChannelCount[] = [];\n" +
      "  for (const e of events) {\n" +
      "    if (!e.ok) continue;\n" +
      "    const existing = out.find((x) => x.channel === e.channel);\n" +
      "    if (existing) existing.count++;\n" +
      "    else out.push({ channel: e.channel, count: 1 });\n" +
      "  }\n" +
      "  return out;\n" +
      "}⟦/SEL⟧\n",
    verifyEdit: (after) => {
      assert(/\bnew Map\b/.test(after), "expected Map usage");
    },
  },
  {
    id: "V2-11",
    tier: "high",
    lang: "python",
    filename: "clean_metrics.py",
    command: "dsAutocomplete.inlineEdit",
    quickPickInput: "过滤空值和负数，返回按数值降序排列的去重列表，保持函数签名不变",
    title: "inlineEdit Chinese prompt [high] Python dedup & sort + zero fences + py_compile",
    fixture:
      "⟦SEL⟧def normalize_scores(values: list[int | None]) -> list[int]:\n" +
      "    res = []\n" +
      "    for v in values:\n" +
      "        res.append(v)\n" +
      "    return res⟦/SEL⟧\n",
    verifyEdit: (after) => {
      assert(/sorted\s*\(/.test(after) || /\.sort\s*\(/.test(after), "expected sorting in Python");
    },
  },
];

for (const spec of V2_INLINE_SPECS) {
  addCase("V2", spec.id, spec.lang, spec.title, {
    selfCheck: () => {
      const { cleanText } = mkSelDoc(spec.fixture, spec.lang, { name: spec.filename });
      queueCompileCheck(spec.id, spec.lang, spec.filename, cleanText);
    },
  }, async () => {
    await resetHarnessAsync({ chatThinking: spec.tier });
    const { doc, sel, cleanText } = mkSelDoc(spec.fixture, spec.lang, { name: spec.filename });
    const ed = new FakeEditor(doc, sel);
    mockVscode.window.activeTextEditor = ed;
    mockVscode.window.visibleTextEditors = [ed];
    if (spec.quickPickInput) queuedQuickPickInput = spec.quickPickInput;

    const callStart = httpCalls.length;
    await commandHandlers[spec.command]();
    const calls = httpCalls.slice(callStart);
    assert.strictEqual(calls.length, 1, `expected 1 HTTP call, got ${calls.length}`);
    assert.strictEqual(calls[0].statusCode, 200, `HTTP status=${calls[0].statusCode} err=${calls[0].error}`);
    assertThinkingPayload(calls[0], spec.tier);

    assert.strictEqual(ed.editCalls, 1, "inlineEdit must apply 1 edit");
    const afterText = doc.getText();
    assert.notStrictEqual(afterText, cleanText, "edited document must differ from original");
    assert.deepStrictEqual(detectLeaks(afterText), [], "leaked fence/token in edited code");
    if (spec.verifyEdit) spec.verifyEdit(afterText);
    queueCompileCheck(spec.id, spec.lang, spec.filename, afterText);
    return { preview: ed._edits[0]?.ops[0]?.text || "" };
  });
}

// V2-12 & V2-13: commentToCode under fast and high
const V2_C2C_SPECS = [
  {
    id: "V2-12",
    tier: "fast",
    lang: "java",
    filename: "TierPricing.java",
    title: "commentToCode [fast] Java discount calculation + balanced braces + javac",
    src:
      "public class TierPricing {\n" +
      "    public int applyVipDiscount(int cents, boolean isVip) {\n" +
      "        // If isVip is true return 85% of cents rounded down, otherwise return cents\n" +
      "        §\n" +
      "    }\n" +
      "}\n",
    truth: "return isVip ? (cents * 85) / 100 : cents;",
  },
  {
    id: "V2-13",
    tier: "high",
    lang: "typescript",
    filename: "topOrders.ts",
    title: "commentToCode [high] TS filter & sort top N order IDs + balanced braces + TS compile",
    src:
      "export interface Order { id: string; amount: number; valid: boolean; }\n\n" +
      "export function topOrderIds(orders: Order[], limit: number): string[] {\n" +
      "  // Filter orders where valid && amount > 0, sort by amount descending, slice(0, limit), and map to id\n" +
      "  §\n" +
      "}\n",
    truth: "return orders.filter((o) => o.valid && o.amount > 0).sort((a, b) => b.amount - a.amount).slice(0, limit).map((o) => o.id);",
  },
];

for (const spec of V2_C2C_SPECS) {
  addCase("V2", spec.id, spec.lang, spec.title, {
    selfCheck: () => {
      const { doc, pos } = mkDoc(spec.src, spec.lang, { name: spec.filename });
      assert.strictEqual(contextMod.isCommentBlock(doc, pos), true, `${spec.id} must trigger commentToCode`);
      const spliced = doc.getText().slice(0, doc.offsetAt(pos)) + spec.truth + doc.getText().slice(doc.offsetAt(pos));
      queueCompileCheck(spec.id, spec.lang, spec.filename, spliced);
    },
  }, async () => {
    await resetHarnessAsync({ chatThinking: spec.tier, commentToCode: true, multiLine: true });
    const { doc, pos } = mkDoc(spec.src, spec.lang, { name: spec.filename });
    const callStart = httpCalls.length;
    const items = await capturedInlineProvider.provideInlineCompletionItems(
      doc,
      pos,
      { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
      makeCancelToken()
    );
    const calls = httpCalls.slice(callStart);
    assert.strictEqual(calls.length, 1, `expected 1 chat call for commentToCode, got ${calls.length}`);
    assert.strictEqual(calls[0].statusCode, 200);
    assertThinkingPayload(calls[0], spec.tier);
    assert(items && items.length >= 1 && items[0].insertText.trim().length > 0, "empty commentToCode completion");
    assert.deepStrictEqual(detectLeaks(items[0].insertText), []);

    const spliced = spliceCompletion(doc, pos, items[0]);
    const lex = verifyBraceSyntaxSanity(spliced, spec.lang);
    assert(lex.passed, `unbalanced braces in ${spec.id}: ${lex.errors.join("; ")}`);
    queueCompileCheck(spec.id, spec.lang, spec.filename, spliced);
    return { preview: items[0].insertText };
  });
}

// V2-14 & V2-15: nextEdit under fast (Java) and medium (TS)
const V2_NEXTEDIT_SPECS = [
  {
    id: "V2-14",
    tier: "fast",
    lang: "java",
    filename: "TaxCalculator.java",
    title: "nextEdit [fast] Java stale parameter reference after edit + javac",
    beforeEditSrc:
      "public class TaxCalculator {\n" +
      "    public double computeTotal(double price, double taxRate) {\n" +
      "        return Math.round(price * (1.0 + taxRate) * 100.0) / 100.0;\n" +
      "    }\n" +
      "}\n",
    editLine: 1,
    editOld: "double taxRate",
    editNew: "double vatRate",
    expectedNewToken: "vatRate",
  },
  {
    id: "V2-15",
    tier: "medium",
    lang: "typescript",
    filename: "accountHelper.ts",
    title: "nextEdit [medium] TS stale property reference after interface edit + TS compile",
    beforeEditSrc:
      "export interface Account {\n" +
      "  userId: string;\n" +
      "  tier: string;\n" +
      "}\n\n" +
      "export function formatAccountLabel(acct: Account): string {\n" +
      "  return `${acct.userId}:${acct.tier}`;\n" +
      "}\n",
    editLine: 1,
    editOld: "userId: string;",
    editNew: "accountId: string;",
    expectedNewToken: "accountId",
  },
];

for (const spec of V2_NEXTEDIT_SPECS) {
  addCase("V2", spec.id, spec.lang, spec.title, {
    selfCheck: () => {
      const fixed = spec.id === "V2-14"
        ? spec.beforeEditSrc.replaceAll("taxRate", "vatRate")
        : spec.beforeEditSrc.replaceAll("userId", "accountId");
      queueCompileCheck(spec.id, spec.lang, spec.filename, fixed);
    },
  }, async () => {
    await resetHarnessAsync({ chatThinking: spec.tier });
    const doc = new FakeDocument(spec.beforeEditSrc, spec.lang, { name: spec.filename });
    const ed = new FakeEditor(doc, new Selection(new Position(spec.editLine, 0), new Position(spec.editLine, 0)));
    mockVscode.window.activeTextEditor = ed;

    // Simulate user editing the declaration line so trackEdit records the intent
    const idx = spec.beforeEditSrc.indexOf(spec.editOld);
    assert(idx >= 0);
    const editRange = new Range(doc.positionAt(idx), doc.positionAt(idx + spec.editOld.length));
    await ed.edit((eb) => eb.replace(editRange, spec.editNew));

    const callStart = httpCalls.length;
    await commandHandlers["dsAutocomplete.nextEdit"]();
    const calls = httpCalls.slice(callStart);
    assert.strictEqual(calls.length, 1, `expected 1 HTTP call for nextEdit, got ${calls.length}`);
    assert.strictEqual(calls[0].statusCode, 200);
    assertThinkingPayload(calls[0], spec.tier);
    assert.deepStrictEqual(calls[0].requestBody.response_format, { type: "json_object" });

    assert(state.pendingNextEdit, "nextEdit did not produce state.pendingNextEdit");
    const ne = state.pendingNextEdit;
    assert.strictEqual(ne.uri, doc.uri.toString());
    assert(ne.insertText.includes(spec.expectedNewToken), `expected ${spec.expectedNewToken} in nextEdit insertText: ${ne.insertText}`);

    // Serve through InlineCompletionProvider at ne.range.end and apply
    const items = await capturedInlineProvider.provideInlineCompletionItems(
      doc,
      ne.range.end,
      { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
      makeCancelToken()
    );
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].insertText, ne.insertText);
    await ed.edit((eb) => eb.replace(items[0].range, items[0].insertText));

    const finalText = doc.getText();
    assert(finalText.includes(spec.expectedNewToken), "applied nextEdit must contain updated identifier");
    queueCompileCheck(spec.id, spec.lang, spec.filename, finalText);
    return { preview: ne.insertText };
  });
}

// -----------------------------------------------------------------------------
// SUITE V3 (V3-01..V3-08): Live Dual-Channel Concurrency, Locks, Cancel & Keep-Alive/TTFT
// -----------------------------------------------------------------------------
const V3_JAVA_MULTI =
  "import java.util.List;\n\n" +
  "public class ReportFormatter {\n" +
  "    public String formatHeader(String title, int count) {\n" +
  "        if (title == null || title.isBlank()) return \"UNTITLED (0)\";\n" +
  "        return title.trim().toUpperCase() + \" (\" + count + \")\";\n" +
  "    }\n\n" +
  "    public int sumPositive(List<Integer> values) {\n" +
  "        if (values == null) return 0;\n" +
  "        int total = 0;\n" +
  "        for (Integer v : values) {\n" +
  "            if (v != null && v > 0) total += v;\n" +
  "        }\n" +
  "        return total;\n" +
  "    }\n\n" +
  "    public String joinNonBlank(List<String> items) {\n" +
  "        if (items == null || items.isEmpty()) return \"\";\n" +
  "        StringBuilder sb = new StringBuilder();\n" +
  "        for (String item : items) {\n" +
  "            if (item != null && !item.isBlank()) {\n" +
  "                if (sb.length() > 0) sb.append(\", \");\n" +
  "                sb.append(item.trim());\n" +
  "            }\n" +
  "        }\n" +
  "        return sb.toString();\n" +
  "    }\n" +
  "}\n";

addCase("V3", "V3-01", "java", "Concurrent generateComments (command) + 4 rapid FIMs (autocomplete) on EditorB.ts", {
  selfCheck: () => {
    queueCompileCheck("V3-01", "java", "ReportFormatter.java", V3_JAVA_MULTI);
  },
}, async () => {
  await resetHarnessAsync({ debounceMs: 15, chatThinking: "fast" });
  const docA = new FakeDocument(V3_JAVA_MULTI, "java", { name: "ReportFormatter.java" });
  const edA = new FakeEditor(docA, new Selection(new Position(3, 0), new Position(26, 5)));
  mockVscode.window.activeTextEditor = edA;

  const { doc: docB, pos: posB } = mkDoc(
    "export function greet(name: string): string {\n  return `Hello, ${§}`;\n}\n",
    "typescript",
    { name: "EditorB.ts" }
  );

  const cmdCallWait = waitForNextHttpSent((c) => c.url.includes("/chat/completions"));
  const cmdPromise = commandHandlers["dsAutocomplete.generateComments"]();
  const cmdRec = await cmdCallWait;
  assert(state.activeRequests.command, "command request should be active");

  // Fire 4 rapid incompatible autocomplete calls on EditorB while command stream is active
  const autoPromises = [];
  for (let i = 0; i < 4; i++) {
    const { doc: docI, pos: posI } = mkDoc(
      `export function greet${i}(name: string): string {\n  return \`Hello #${i}, \${§}\`;\n}\n`,
      "typescript",
      { name: "EditorB.ts" }
    );
    const waitSent = waitForNextHttpSent((c) => c !== cmdRec);
    autoPromises.push(
      capturedInlineProvider.provideInlineCompletionItems(
        docI,
        posI,
        { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
        makeCancelToken()
      )
    );
    await waitSent;
    await sleep(10);
  }

  const [autoResults] = await Promise.all([Promise.all(autoPromises), cmdPromise]);
  assert.strictEqual(cmdRec.destroyedByClient, false, "command channel request must NOT be aborted by autocomplete");
  assert.strictEqual(cmdRec.statusCode, 200);

  const afterA = docA.getText();
  const check = lexerMod.verifyCodePreserved(V3_JAVA_MULTI, afterA, "java");
  assert(check.ok, `verifyCodePreserved failed: ${check.reason}`);
  assert(countDocAndLineComments(afterA, "java") > 0, "expected comments added to EditorA.java");
  queueCompileCheck("V3-01", "java", "ReportFormatter.java", afterA);

  const lastAuto = autoResults[autoResults.length - 1];
  assert(lastAuto && lastAuto.length >= 1 && lastAuto[0].insertText.trim().length > 0, "4th autocomplete call must succeed");
  return { preview: `cmd comments=${countDocAndLineComments(afterA, "java")} auto4=${JSON.stringify(lastAuto[0].insertText)}` };
});

addCase("V3", "V3-02", "python", "Same-editor activeTransformEditors lock blocks FIM during inlineEditOptimize, then unlocks", {
  selfCheck: () => {
    const py = "def calc_sum(nums):\n    total = 0\n    for i in range(len(nums)):\n        total = total + nums[i]\n    return total\n";
    queueCompileCheck("V3-02", "python", "EditorA.py", py);
  },
}, async () => {
  await resetHarnessAsync({ debounceMs: 15, chatThinking: "fast" });
  const pySrc =
    "def calc_sum(nums: list[int]) -> int:\n" +
    "    total = 0\n" +
    "    for i in range(0, len(nums)):\n" +
    "        if nums[i] > 0:\n" +
    "            total = total + nums[i]\n" +
    "    return total\n";
  const docA = new FakeDocument(pySrc, "python", { name: "EditorA.py" });
  const edA = new FakeEditor(docA, new Selection(new Position(0, 0), new Position(5, 16)));
  mockVscode.window.activeTextEditor = edA;

  const waitCmd = waitForNextHttpSent();
  const optPromise = commandHandlers["dsAutocomplete.inlineEditOptimize"]();
  await waitCmd;

  assert(state.activeTransformEditors.has(docA.uri.toString()), "EditorA must be in activeTransformEditors");
  const countBeforeBlocked = httpCalls.length;
  const blockedItems = await capturedInlineProvider.provideInlineCompletionItems(
    docA,
    new Position(4, 12),
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.deepStrictEqual(blockedItems, [], "FIM on same editor must return [] while locked");
  assert.strictEqual(httpCalls.length, countBeforeBlocked, "locked editor FIM must issue 0 HTTP calls");

  await optPromise;
  assert(!state.activeTransformEditors.has(docA.uri.toString()), "EditorA must unlock after finish");
  const afterPy = docA.getText();
  queueCompileCheck("V3-02", "python", "EditorA.py", afterPy);

  // Collapse selection and verify FIM works again on EditorA.py
  const endLine = docA.lineCount - 1;
  const docPost = new FakeDocument(afterPy + "\ndef double_val(x: int) -> int:\n    return ", "python", { name: "EditorA2.py", uriStr: docA.uri.toString() });
  edA.document = docPost;
  edA.selection = new Selection(new Position(docPost.lineCount - 1, 11), new Position(docPost.lineCount - 1, 11));
  const afterItems = await capturedInlineProvider.provideInlineCompletionItems(
    docPost,
    edA.selection.active,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert(afterItems && afterItems.length >= 1 && afterItems[0].insertText.trim().length > 0, "FIM should work after transform finishes");
  return { preview: `blocked=[] postFim=${JSON.stringify(afterItems[0].insertText)}` };
});

addCase("V3", "V3-03", "java", "Live generateFileComments on Java concurrent with commentToCode on EditorB (zero HTML tags + javac)", {
  selfCheck: () => {
    queueCompileCheck("V3-03", "java", "ReportFormatter.java", V3_JAVA_MULTI);
  },
}, async () => {
  await resetHarnessAsync({ debounceMs: 15, chatThinking: "fast", commentToCode: true, multiLine: true });
  const docA = new FakeDocument(V3_JAVA_MULTI, "java", { name: "ReportFormatter.java" });
  const edA = new FakeEditor(docA, new Selection(new Position(0, 0), new Position(0, 0)));
  mockVscode.window.activeTextEditor = edA;

  const { doc: docB, pos: posB } = mkDoc(
    "export function clamp(val: number, min: number, max: number): number {\n  // Clamp val between min and max inclusive\n  §\n}\n",
    "typescript",
    { name: "MathUtil.ts" }
  );

  const waitCmd = waitForNextHttpSent();
  const fileCmdPromise = commandHandlers["dsAutocomplete.generateFileComments"]();
  const cmdRec = await waitCmd;

  const c2cItems = await capturedInlineProvider.provideInlineCompletionItems(
    docB,
    posB,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  await fileCmdPromise;

  assert.strictEqual(cmdRec.destroyedByClient, false, "generateFileComments must not be aborted");
  const afterJava = docA.getText();
  assertNoForbiddenDocTags(afterJava);
  assert(lexerMod.verifyCodePreserved(V3_JAVA_MULTI, afterJava, "java").ok, "verifyCodePreserved failed");
  assert(countDocAndLineComments(afterJava, "java") >= 3, "expected doc/inline comments added");
  queueCompileCheck("V3-03", "java", "ReportFormatter.java", afterJava);

  assert(c2cItems && c2cItems.length >= 1 && c2cItems[0].insertText.trim().length > 0, "commentToCode on EditorB must succeed");
  const splicedTs = spliceCompletion(docB, posB, c2cItems[0]);
  queueCompileCheck("V3-03-B", "typescript", "MathUtil.ts", splicedTs);
  return { preview: `c2c=${JSON.stringify(c2cItems[0].insertText)}` };
});

addCase("V3", "V3-04", "typescript", "5 rapid autocomplete calls cancelling tokens 1..4 mid-stream, letting #5 finish cleanly", async () => {
  await resetHarnessAsync({ debounceMs: 15 });
  const calls = [];
  for (let i = 1; i <= 5; i++) {
    const srcWithCursor = `const val${i} = Math.max(§);`;
    const m = mkDoc(srcWithCursor, "typescript", { name: `Rapid${i}.ts` });
    const tok = makeCancelToken();
    const waitSent = i <= 4 ? waitForNextHttpSent() : null;
    const p = capturedInlineProvider.provideInlineCompletionItems(
      m.doc,
      m.pos,
      { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
      tok
    );
    calls.push({ p, tok, doc: m.doc, pos: m.pos });
    if (i <= 4) {
      await waitSent;
      tok.cancel();
    }
  }
  const results = await Promise.all(calls.map((c) => c.p));
  for (let i = 0; i < 4; i++) {
    assert.deepStrictEqual(results[i], [], `cancelled call #${i + 1} must resolve []`);
  }
  assert(results[4] && results[4].length === 1 && results[4][0].insertText.trim().length > 0, "#5 must complete cleanly");
  assert(!statusBarText.includes("$(error)"), `unexpected error status: ${statusBarText}`);
  const spliced5 = spliceCompletion(calls[4].doc, calls[4].pos, results[4][0]);
  queueCompileCheck("V3-04", "typescript", "Rapid5.ts", spliced5);
  return { preview: results[4][0].insertText };
});

addCase("V3", "V3-05", "java", "Keep-Alive HTTP agent & socket reuse across 4 sequential live requests", async () => {
  await resetHarnessAsync({});
  await sleep(25);
  const startIdx = httpCalls.length;

  // Use fetchRemoteModels, Java requestFIM (no earlyDestroy), requestChat, Java requestFIM
  const models = await transportMod.fetchRemoteModels(DEFAULT_SETTINGS.apiBase, DEFAULT_SETTINGS.apiKey);
  assert(models.length >= 10, `expected >= 10 models, got ${models.length}`);
  const r1 = await transportMod.requestFIM("public class A { int x = ", "; }", makeCancelToken(), "java");
  const r2 = await transportMod.requestChat("Reply with one integer only.", "2 + 2 =", makeCancelToken(), { channel: "command" });
  const r3 = await transportMod.requestFIM("public class B { int y = ", "; }", makeCancelToken(), "java");

  assert(r1 && r2 && r3, "all 4 Keep-Alive live calls must return non-empty data");
  const calls = httpCalls.slice(startIdx);
  assert.strictEqual(calls.length, 4);
  for (let i = 0; i < calls.length; i++) {
    assert.strictEqual(calls[i].agentKeepAlive, true, `call ${i} must have agent.keepAlive === true`);
    assert.strictEqual(calls[i].agent, state.agents.http, `call ${i} must use shared state.agents.http`);
  }
  const reusedCount = calls.slice(1).filter((c) => c.reusedSocket).length;
  const distinctSockets = new Set(calls.map((c) => c.socketId).filter(Boolean));
  assert(reusedCount >= 2, `expected >= 2 reused-socket requests in sequential Keep-Alive batch, got ${reusedCount} (sockets=${distinctSockets.size})`);
  return { preview: `reused=${reusedCount}/3 distinctSockets=${distinctSockets.size}`, metrics: { reusedCount, distinctSockets: distinctSockets.size } };
});

addCase("V3", "V3-06", "java", "Positive TTFT & latency stats verification (lastTtftMs > 0, avgTtftMs > 0, latency >= TTFT)", async () => {
  await resetHarnessAsync({ debounceMs: 10 });
  assert.strictEqual(state.stats.lastTtftMs, 0);
  assert.strictEqual(state.stats.avgTtftMs, 0);

  const { doc: d1, pos: p1 } = mkDoc("public class T1 { int calc(int a) { return § } }", "java");
  const t0 = Date.now();
  const res1 = await capturedInlineProvider.provideInlineCompletionItems(
    d1,
    p1,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  const lat1 = Date.now() - t0;
  assert(res1.length === 1 && res1[0].insertText.trim().length > 0);
  const ttft1 = state.stats.lastTtftMs;
  assert(ttft1 > 0, `expected lastTtftMs > 0, got ${ttft1}`);
  assert.strictEqual(state.stats.avgTtftMs, ttft1);
  assert(lat1 >= ttft1, `expected total latency ${lat1}ms >= lastTtftMs ${ttft1}ms`);

  const { doc: d2, pos: p2 } = mkDoc("public class T2 { int sum(int a, int b) { return § } }", "java");
  const t1 = Date.now();
  await capturedInlineProvider.provideInlineCompletionItems(
    d2,
    p2,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  const lat2 = Date.now() - t1;
  const ttft2 = state.stats.lastTtftMs;
  assert(ttft2 > 0 && state.stats.avgTtftMs > 0);
  assert(lat2 >= ttft2, `expected lat2 ${lat2}ms >= ttft2 ${ttft2}ms`);
  return { preview: `ttft1=${ttft1}ms lat1=${lat1}ms ttft2=${ttft2}ms avg=${state.stats.avgTtftMs}ms`, metrics: { ttft1, lat1, ttft2, avgTtftMs: state.stats.avgTtftMs } };
});

addCase("V3", "V3-07", "java", "Concurrent duplicate inlineEdit on SAME editor supersedes #1 cleanly and leaves lock clean", {
  selfCheck: () => {
    const src = "public class DupEdit {\n    public int add(int a, int b) {\n        return a - b;\n    }\n}\n";
    queueCompileCheck("V3-07", "java", "DupEdit.java", src);
  },
}, async () => {
  await resetHarnessAsync({ chatThinking: "fast" });
  const src =
    "public class DupEdit {\n" +
    "⟦SEL⟧    public int add(int a, int b) {\n" +
    "        return a - b;\n" +
    "    }⟦/SEL⟧\n" +
    "}\n";
  const { doc, sel } = mkSelDoc(src, "java", { name: "DupEdit.java" });
  const ed = new FakeEditor(doc, sel);
  mockVscode.window.activeTextEditor = ed;

  const waitFirst = waitForNextHttpSent();
  const p1 = commandHandlers["dsAutocomplete.inlineEdit"]("return a * b");
  const rec1 = await waitFirst;
  assert(state.activeTransformEditors.has(doc.uri.toString()));

  const p2 = commandHandlers["dsAutocomplete.inlineEdit"]("fix bug: return a + b");
  await Promise.all([p1, p2]);

  assert.strictEqual(rec1.destroyedByClient, true, "first concurrent command on same channel should be superseded");
  assert.strictEqual(state.activeTransformEditors.size, 0, "activeTransformEditors lock must be 0 after both settle");
  const after = doc.getText();
  assert(after.includes("a + b"), `expected second inlineEdit to win, got:\n${after}`);
  queueCompileCheck("V3-07", "java", "DupEdit.java", after);
  return { preview: after.replace(/\s+/g, " ").slice(0, 60) };
});

addCase("V3", "V3-08", "java", "Progress CancellationToken cancel during live inlineEdit leaves document untouched", async () => {
  await resetHarnessAsync({ chatThinking: "fast" });
  const src =
    "public class CancelGuard {\n" +
    "⟦SEL⟧    public int square(int n) {\n" +
    "        return n * n;\n" +
    "    }⟦/SEL⟧\n" +
    "}\n";
  const { doc, sel, cleanText } = mkSelDoc(src, "java", { name: "CancelGuard.java" });
  const ed = new FakeEditor(doc, sel);
  mockVscode.window.activeTextEditor = ed;

  let capturedToken = null;
  nextProgressHook = (tok) => { capturedToken = tok; };
  const waitReq = waitForNextHttpSent();
  const cmdPromise = commandHandlers["dsAutocomplete.inlineEdit"]("rewrite using Math.pow and add checks");
  const rec = await waitReq;
  await sleep(25);
  assert(capturedToken, "withProgress cancellation token must be captured");
  capturedToken.cancel();
  await cmdPromise;

  assert.strictEqual(rec.destroyedByClient, true, "HTTP request must be destroyed on progress cancel");
  assert.strictEqual(ed.editCalls, 0, "document must NOT be edited when cancelled");
  assert.strictEqual(doc.getText(), cleanText, "document content must remain byte-for-byte untouched");
  assert.strictEqual(state.activeTransformEditors.size, 0, "lock must release on cancel");
  return { preview: "cancelled cleanly, 0 edits" };
});

// -----------------------------------------------------------------------------
// SUITE V4 (V4-01..V4-10): Interactive Typing, Sliding Cache, Partial Accept, Debounce, CRLF & Toggle
// -----------------------------------------------------------------------------
addCase("V4", "V4-01", "javascript", "Live single-line FIM -> type 3 matching chars -> cacheGetSliding hits <10ms with 0 HTTP calls", async () => {
  await resetHarnessAsync({ multiLine: false, debounceMs: 0, commentToCode: false });
  const { doc, pos } = mkDoc(
    "function makeGreeting(userName) {\n  const fullGreetingMessage = \"Hello, \" + §\n}\n",
    "javascript",
    { name: "singleSlide.js" }
  );
  const items1 = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert(items1.length === 1 && items1[0].insertText.length >= 6, `expected >= 6 char completion, got ${JSON.stringify(items1[0]?.insertText)}`);
  const fullComp = items1[0].insertText;
  const typed3 = fullComp.slice(0, 3);

  // Clear instant-remainder & history so cacheGetSliding path is exercised directly
  state.lastSuggestion = null;
  state.recentSuggestions = [];
  const callsBefore = httpCalls.length;
  const hitsBefore = state.stats.cacheHits;

  // Verify direct cacheGetSliding speed (<10ms) and E2E provideInlineCompletionItems (0 HTTP calls)
  const directT0 = process.hrtime.bigint();
  const directRem = cacheMod.cacheGetSliding({
    model: settings.model,
    uri: doc.uri.toString(),
    line: pos.line,
    linePrefix: doc.lineAt(pos.line).text.slice(0, pos.character) + typed3,
    suffixHead: doc.getText().slice(doc.offsetAt(pos), doc.offsetAt(pos) + 200),
  });
  const directMs = Number(process.hrtime.bigint() - directT0) / 1e6;
  assert.strictEqual(directRem, fullComp.slice(3), "direct cacheGetSliding must return exact remainder");
  assert(directMs < 10, `expected cacheGetSliding < 10ms, took ${directMs.toFixed(2)}ms`);

  const doc2 = new FakeDocument(
    doc.getText().slice(0, doc.offsetAt(pos)) + typed3 + doc.getText().slice(doc.offsetAt(pos)),
    "javascript",
    { uriStr: doc.uri.toString(), name: "singleSlide.js" }
  );
  const pos2 = new Position(pos.line, pos.character + 3);
  const t0 = process.hrtime.bigint();
  const items2 = await capturedInlineProvider.provideInlineCompletionItems(
    doc2,
    pos2,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;

  assert.strictEqual(httpCalls.length, callsBefore, "sliding cache hit must make 0 HTTP calls");
  assert.strictEqual(state.stats.cacheHits, hitsBefore + 2, "cacheHits must increment on sliding hits");
  assert.strictEqual(items2.length, 1);
  assert.strictEqual(items2[0].insertText, fullComp.slice(3));
  assert(elapsedMs < 40, `expected E2E sliding cache provider hit < 40ms, took ${elapsedMs.toFixed(2)}ms`);
  return { preview: `cacheGetSliding=${directMs.toFixed(2)}ms e2e=${elapsedMs.toFixed(2)}ms rem=${JSON.stringify(items2[0].insertText)}` };
});

addCase("V4", "V4-02", "java", "Live multi-line FIM -> type matching first chars -> cacheGetSliding returns multi-line remainder with 0 HTTP calls", async () => {
  await resetHarnessAsync({ multiLine: true, debounceMs: 0, commentToCode: false });
  const { doc, pos } = mkDoc(
    "public class InvoiceCalculator {\n    public int sumPositive(int[] amounts) {\n        if (amounts == null) return 0;\n        int total = 0;\n        for (§\n    }\n}\n",
    "java",
    { name: "InvoiceCalculator.java" }
  );
  const items1 = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert(items1.length === 1 && items1[0].insertText.includes("\n"), `expected multi-line FIM for V4-02, got ${JSON.stringify(items1[0]?.insertText)}`);
  const fullComp = items1[0].insertText;
  const firstLinePart = fullComp.split("\n")[0];
  const typedExtra = firstLinePart.slice(0, Math.min(4, Math.max(2, firstLinePart.length - 1)));
  assert(typedExtra.length >= 2, `expected >=2 leading chars before newline, got ${JSON.stringify(fullComp)}`);

  state.lastSuggestion = null;
  state.recentSuggestions = [];
  const callsBefore = httpCalls.length;
  const hitsBefore = state.stats.cacheHits;

  const doc2 = new FakeDocument(
    doc.getText().slice(0, doc.offsetAt(pos)) + typedExtra + doc.getText().slice(doc.offsetAt(pos)),
    "java",
    { uriStr: doc.uri.toString(), name: "InvoicePrinter.java" }
  );
  const pos2 = new Position(pos.line, pos.character + typedExtra.length);
  const items2 = await capturedInlineProvider.provideInlineCompletionItems(
    doc2,
    pos2,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(httpCalls.length, callsBefore, "multi-line sliding hit must make 0 HTTP calls");
  assert.strictEqual(state.stats.cacheHits, hitsBefore + 1);
  assert.strictEqual(items2.length, 1);
  assert(items2[0].insertText.includes("\n"), "multi-line sliding remainder must remain multi-line");
  assert(items2[0].insertText.startsWith(firstLinePart.slice(typedExtra.length)), "remainder must continue first line after typed chars");
  return { preview: items2[0].insertText };
});

addCase("V4", "V4-03", "javascript", "Diverging keystroke after live FIM misses cache cleanly and fetches fresh completion", async () => {
  await resetHarnessAsync({ multiLine: false, debounceMs: 15, commentToCode: false });
  const { doc, pos } = mkDoc("function computePrice(base, fee) {\n  return §\n}\n", "javascript");
  const items1 = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert(items1.length === 1 && items1[0].insertText.length > 0);
  const divergingPrefix = items1[0].insertText.startsWith("Math") ? "Number(" : "Math.max(";
  const callsBefore = httpCalls.length;
  const hitsBefore = state.stats.cacheHits;

  const doc2 = new FakeDocument(
    doc.getText().slice(0, doc.offsetAt(pos)) + divergingPrefix + doc.getText().slice(doc.offsetAt(pos)),
    "javascript",
    { uriStr: doc.uri.toString() }
  );
  const pos2 = new Position(pos.line, pos.character + divergingPrefix.length);
  const items2 = await capturedInlineProvider.provideInlineCompletionItems(
    doc2,
    pos2,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(httpCalls.length, callsBefore + 1, "diverging keystroke must issue 1 fresh HTTP call");
  assert.strictEqual(state.stats.cacheHits, hitsBefore, "cacheHits must NOT increment on diverging keystroke");
  assert(items2.length === 1 && items2[0].insertText.trim().length > 0, "fresh completion must succeed");
  return { preview: `${divergingPrefix}${items2[0].insertText}` };
});

addCase("V4", "V4-04", "java", "dsAutocomplete.acceptWord after live FIM advances 1 word cleanly with 0 HTTP calls", async () => {
  await resetHarnessAsync({ multiLine: false, debounceMs: 15, commentToCode: false });
  const { doc, pos } = mkDoc(
    "public class PricingRule {\n    public int computeNet(int price, int discount, int tax) {\n        // Return price minus discount plus tax\n        return §\n    }\n}\n",
    "java",
    { name: "PricingRule.java" }
  );
  const ed = new FakeEditor(doc, new Selection(pos, pos));
  mockVscode.window.activeTextEditor = ed;

  const items1 = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert(items1.length === 1 && /\S+\s+\S+/.test(items1[0].insertText), `expected multi-word completion, got ${JSON.stringify(items1[0]?.insertText)}`);
  const fullText = items1[0].insertText;
  const callsBefore = httpCalls.length;

  await commandHandlers["dsAutocomplete.acceptWord"]();
  assert.strictEqual(httpCalls.length, callsBefore, "acceptWord must perform 0 HTTP calls");
  assert.strictEqual(ed.editCalls, 1);
  assert(ed.selection.active.character > pos.character, "cursor must advance after acceptWord");

  const itemsRem = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    ed.selection.active,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(httpCalls.length, callsBefore, "pendingRemainder after acceptWord must make 0 HTTP calls");
  assert(itemsRem.length === 1 && fullText.endsWith(itemsRem[0].insertText), "remainder must match tail of initial completion");
  return { preview: `accepted=${JSON.stringify(doc.lineAt(pos.line).text.trim())} rem=${JSON.stringify(itemsRem[0].insertText)}` };
});

addCase("V4", "V4-05", "java", "dsAutocomplete.acceptLine after live multi-line FIM advances 1 line cleanly", async () => {
  await resetHarnessAsync({ multiLine: true, debounceMs: 15, commentToCode: false });
  const { doc, pos } = mkDoc(
    "public class ArrayStats {\n    public int sumPositive(int[] nums) {\n        int total = 0;\n        §\n    }\n}\n",
    "java",
    { name: "ArrayStats.java" }
  );
  const ed = new FakeEditor(doc, new Selection(pos, pos));
  mockVscode.window.activeTextEditor = ed;

  const items1 = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert(items1.length === 1 && items1[0].insertText.includes("\n"), `expected multi-line completion, got ${JSON.stringify(items1[0]?.insertText)}`);
  const fullText = items1[0].insertText;
  const expectedFirstLine = fullText.slice(0, fullText.indexOf("\n") + 1);
  const callsBefore = httpCalls.length;

  await commandHandlers["dsAutocomplete.acceptLine"]();
  assert.strictEqual(httpCalls.length, callsBefore, "acceptLine must perform 0 HTTP calls");
  assert.strictEqual(ed.editCalls, 1);
  assert.strictEqual(ed.selection.active.line, pos.line + 1, "cursor must advance to next line");
  assert(doc.getText().includes(expectedFirstLine), "first line must be inserted into document");

  const itemsRem = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    ed.selection.active,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(httpCalls.length, callsBefore, "pendingRemainder after acceptLine must make 0 HTTP calls");
  assert(itemsRem.length === 1 && fullText.endsWith(itemsRem[0].insertText));
  return { preview: `line1=${JSON.stringify(expectedFirstLine.trim())} remLines=${itemsRem[0].insertText.split("\n").length}` };
});

addCase("V4", "V4-06", "javascript", "Adaptive debounce live completion after { + \\n (<140ms) vs burst typing (>=240ms)", async () => {
  await resetHarnessAsync({ debounceMs: 200, commentToCode: false });
  state.lastKeystrokeAt = 0;

  // Case A: blank indented line under '{' -> fast adaptive debounce (~90ms)
  const { doc: docFast, pos: posFast } = mkDoc("function check(n) {\n  §\n}\n", "javascript", { name: "debFast.js" });
  const dFast = providerMod.computeAdaptiveDebounce(docFast, posFast);
  assert(dFast >= 70 && dFast < 140, `expected adaptive fast debounce 70..139ms, got ${dFast}`);

  state.lastKeystrokeAt = 0;
  const waitFast = waitForNextHttpSent();
  const tFastStart = Date.now();
  const fastPromise = capturedInlineProvider.provideInlineCompletionItems(
    docFast,
    posFast,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  await waitFast;
  const fastDebounceActual = Date.now() - tFastStart;
  const fastRes = await fastPromise;
  assert(fastRes.length === 1 && fastRes[0].insertText.trim().length > 0);
  assert(fastDebounceActual < 180, `expected E2E fast debounce < 180ms, got ${fastDebounceActual}ms`);

  // Case B: burst typing (<40ms apart) -> backs off >= 240ms, supersedes first call
  state.lastKeystrokeAt = 0;
  state.lastSuggestion = null;
  state.recentSuggestions = [];
  const { doc: docB1, pos: posB1 } = mkDoc("const totalVal = a§", "javascript", { name: "debBurst.js" });
  const { doc: docB2, pos: posB2 } = mkDoc("const totalVal = ab§", "javascript", { name: "debBurst.js" });
  const callsBeforeBurst = httpCalls.length;
  const p1 = capturedInlineProvider.provideInlineCompletionItems(
    docB1,
    posB1,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  await sleep(15);
  const tBurstStart = Date.now();
  const waitBurst = waitForNextHttpSent();
  const p2 = capturedInlineProvider.provideInlineCompletionItems(
    docB2,
    posB2,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  await waitBurst;
  const burstDebounceActual = Date.now() - tBurstStart;
  const [resB1, resB2] = await Promise.all([p1, p2]);
  assert.deepStrictEqual(resB1, [], "superseded burst call 1 must resolve []");
  assert(resB2.length === 1 && resB2[0].insertText.trim().length > 0);
  assert.strictEqual(httpCalls.length, callsBeforeBurst + 1, "burst should send only 1 HTTP request");
  assert(burstDebounceActual >= 230, `expected burst debounce >= 230ms, got ${burstDebounceActual}ms`);
  return { preview: `fastDebounce=${fastDebounceActual}ms burstDebounce=${burstDebounceActual}ms` };
});

addCase("V4", "V4-07", "typescript", "dsAutocomplete.toggleEnabled disables completions (0 HTTP) then re-enables (live FIM succeeds)", async () => {
  await resetHarnessAsync({ enabled: true, debounceMs: 15 });
  await commandHandlers["dsAutocomplete.toggleEnabled"]();
  assert.strictEqual(settings.enabled, false);
  assert(statusBarText.includes("DS 已暂停"), `expected paused status bar, got ${statusBarText}`);

  const { doc, pos } = mkDoc("const tax = §", "typescript");
  const callsBefore = httpCalls.length;
  const disabledRes = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.deepStrictEqual(disabledRes, []);
  assert.strictEqual(httpCalls.length, callsBefore, "disabled provider must make 0 HTTP calls");

  await commandHandlers["dsAutocomplete.toggleEnabled"]();
  assert.strictEqual(settings.enabled, true);
  assert(!statusBarText.includes("DS 已暂停"));

  const enabledRes = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert.strictEqual(httpCalls.length, callsBefore + 1);
  assert(enabledRes.length === 1 && enabledRes[0].insertText.trim().length > 0);
  return { preview: enabledRes[0].insertText };
});

addCase("V4", "V4-08", "java", "CRLF Java file live FIM + inlineEdit + generateComments -> 0 bare LF + javac", {
  selfCheck: () => {
    const base =
      "public class CrlfService {\r\n" +
      "    public int clampPositive(int n) {\r\n" +
      "        if (n < 0) return 0;\r\n" +
      "        return n;\r\n" +
      "    }\r\n" +
      "}\r\n";
    assertBareLfZero(base, "V4-08 selfcheck");
    queueCompileCheck("V4-08", "java", "CrlfService.java", base);
  },
}, async () => {
  await resetHarnessAsync({ debounceMs: 15, chatThinking: "fast" });
  const fimTpl =
    "public class CrlfService {\r\n" +
    "    public int clampPositive(int n) {\r\n" +
    "        // Return 0 if n < 0 otherwise return n\r\n" +
    "        §\r\n" +
    "    }\r\n" +
    "}\r\n";
  const { doc: fimDoc, pos: fimPos } = mkDoc(fimTpl, "java", { name: "CrlfService.java", crlf: true });
  assert.strictEqual(fimDoc.eol, EndOfLine.CRLF);
  const fimItems = await capturedInlineProvider.provideInlineCompletionItems(
    fimDoc,
    fimPos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert(fimItems.length === 1 && fimItems[0].insertText.trim().length > 0);
  const splicedFim = spliceCompletion(fimDoc, fimPos, fimItems[0]);
  assertBareLfZero(splicedFim, "V4-08 FIM spliced");
  queueCompileCheck("V4-08-FIM", "java", "CrlfService.java", splicedFim);

  // inlineEdit on CRLF
  const selTpl =
    "public class CrlfService {\r\n" +
    "⟦SEL⟧    public int sumRange(int n) {\r\n" +
    "        int total = 0;\r\n" +
    "        for (int i = 1; i <= n; i++) total += i;\r\n" +
    "        return total;\r\n" +
    "    }⟦/SEL⟧\r\n" +
    "}\r\n";
  const { doc: editDoc, sel: editSel } = mkSelDoc(selTpl, "java", { name: "CrlfService.java", crlf: true });
  const ed = new FakeEditor(editDoc, editSel);
  mockVscode.window.activeTextEditor = ed;
  await commandHandlers["dsAutocomplete.inlineEdit"]("补充参数 n < 0 时抛出 IllegalArgumentException 检查");
  assert.strictEqual(ed.editCalls, 1);
  assertBareLfZero(editDoc.getText(), "V4-08 inlineEdit");
  queueCompileCheck("V4-08-EDIT", "java", "CrlfService.java", editDoc.getText());

  // generateComments on CRLF
  const fullTextBeforeCmt = editDoc.getText();
  ed.selection = new Selection(new Position(0, 0), new Position(0, 0));
  await commandHandlers["dsAutocomplete.generateComments"]();
  const afterCmt = editDoc.getText();
  assertBareLfZero(afterCmt, "V4-08 generateComments");
  assert(lexerMod.verifyCodePreserved(fullTextBeforeCmt, afterCmt, "java").ok, "verifyCodePreserved failed on CRLF");
  assert(countDocAndLineComments(afterCmt, "java") > 0, "expected comments added on CRLF doc");
  queueCompileCheck("V4-08", "java", "CrlfService.java", afterCmt);
  return { preview: "CRLF 0 bareLF across FIM + inlineEdit + generateComments" };
});

addCase("V4", "V4-09", "javascript", "chainedTab (onAccept) triggers follow-up inline suggestion & live FIM #2 succeeds", async () => {
  await resetHarnessAsync({ chainedTab: true, multiLine: false, debounceMs: 15, commentToCode: false });
  const { doc, pos } = mkDoc(
    "function computeArea(width, height) {\n  if (width <= 0 || height <= 0) return 0;\n  const rawArea = §\n}\n",
    "javascript",
    { name: "chained.js" }
  );
  const ed = new FakeEditor(doc, new Selection(pos, pos));
  mockVscode.window.activeTextEditor = ed;

  const items1 = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert(items1.length === 1 && items1[0].command && items1[0].command.command === "dsAutocomplete.onAccept");
  const ins1 = items1[0].insertText.trim().endsWith(";") ? items1[0].insertText : items1[0].insertText + ";";

  // Simulate user hitting Tab: insert text + move to next indented line + invoke onAccept
  await ed.edit((eb) => eb.insert(pos, ins1 + "\n  return "));
  await commandHandlers["dsAutocomplete.onAccept"]();
  await sleep(80);

  assert(
    executedCommands.some((c) => c.id === "editor.action.inlineSuggest.trigger"),
    "chainedTab must invoke editor.action.inlineSuggest.trigger"
  );

  // Follow-up live FIM #2
  const items2 = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    ed.selection.active,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert(items2.length === 1 && items2[0].insertText.trim().length > 0, "chained follow-up FIM #2 must succeed");
  const finalJs = spliceCompletion(doc, ed.selection.active, items2[0]);
  queueCompileCheck("V4-09", "javascript", "chained.js", finalJs);
  return { preview: `step1=${JSON.stringify(ins1)} step2=${JSON.stringify(items2[0].insertText)}` };
});

addCase("V4", "V4-10", "java", "Chinese UTF-8 comments + business domain live FIM & generateComments (0 mojibake, 0 HTML, javac)", {
  selfCheck: () => {
    const base =
      "public class CouponRiskChecker {\n" +
      "    public boolean isCouponEligible(int orderCents, int userLevel) {\n" +
      "        if (orderCents <= 0) throw new IllegalArgumentException(\"订单金额必须大于零\");\n" +
      "        return orderCents >= 5000 && userLevel >= 2;\n" +
      "    }\n" +
      "}\n";
    queueCompileCheck("V4-10", "java", "CouponRiskChecker.java", base);
  },
}, async () => {
  await resetHarnessAsync({ debounceMs: 15, chatThinking: "fast", commentToCode: true });
  const { doc: fimDoc, pos: fimPos } = mkDoc(
    "public class CouponRiskChecker {\n" +
    "    public boolean isCouponEligible(int orderCents, int userLevel) {\n" +
    "        if (orderCents <= 0) throw new IllegalArgumentException(\"订单金额必须大于零\");\n" +
    "        // 订单满 5000 分且用户等级大于等于 2 时允许使用优惠券\n" +
    "        §\n" +
    "    }\n" +
    "}\n",
    "java",
    { name: "CouponRiskChecker.java" }
  );
  const fimItems = await capturedInlineProvider.provideInlineCompletionItems(
    fimDoc,
    fimPos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  assert(fimItems.length === 1 && fimItems[0].insertText.trim().length > 0);
  const spliced = spliceCompletion(fimDoc, fimPos, fimItems[0]);
  assert.deepStrictEqual(detectLeaks(spliced), []);
  queueCompileCheck("V4-10-FIM", "java", "CouponRiskChecker.java", spliced);

  // Now run generateComments on the compiled Chinese domain class
  const cmtDoc = new FakeDocument(spliced, "java", { name: "CouponRiskChecker.java" });
  const ed = new FakeEditor(cmtDoc, new Selection(new Position(0, 0), new Position(0, 0)));
  mockVscode.window.activeTextEditor = ed;
  await commandHandlers["dsAutocomplete.generateComments"]();
  const afterCmt = cmtDoc.getText();
  assert.deepStrictEqual(detectLeaks(afterCmt), []);
  assertNoForbiddenDocTags(afterCmt);
  assert(/[\u4e00-\u9fff]/.test(afterCmt), "expected Chinese UTF-8 comments");
  assert(afterCmt.includes("订单金额必须大于零"), "Chinese string literal must be preserved without mojibake");
  assert(lexerMod.verifyCodePreserved(spliced, afterCmt, "java").ok, "verifyCodePreserved failed on Chinese domain");
  queueCompileCheck("V4-10", "java", "CouponRiskChecker.java", afterCmt);
  return { preview: fimItems[0].insertText };
});

// -----------------------------------------------------------------------------
// SUITE V5 (V5-01..V5-07): Live /v1/models Discovery, SecretStorage & Control Center
// -----------------------------------------------------------------------------
let discoveredLiveModel = "";

addCase("V5", "V5-01", "multi", "dsAutocomplete.fetchModels against live /v1/models -> non-empty models, 0 emojis, picks target model", async () => {
  await resetHarnessAsync({ model: "deepseek-v4-flash" });
  let seenCount = 0;
  let pickedModel = "";
  showQuickPickHandler = (items) => {
    seenCount = items.length;
    assert(items.length >= 1, `expected >= 1 live model, got ${items.length}`);
    for (const it of items) {
      assert(!UI_EMOJI_RE.test(it.label || ""), `emoji in model label: ${it.label}`);
      assert(!UI_EMOJI_RE.test(it.description || ""), `emoji in model desc: ${it.description}`);
    }
    const target = LIVE_DISCOVERED_MODEL
      ? items.find((i) => i.value === LIVE_DISCOVERED_MODEL)
      : (items.find((i) => i.value === LIVE_MODEL) || items[0]);
    assert(target, `expected target model in live /v1/models QuickPick`);
    pickedModel = target.value;
    return target;
  };

  await commandHandlers["dsAutocomplete.fetchModels"]();
  discoveredLiveModel = pickedModel;
  assert.strictEqual(settings.model, pickedModel);
  assert(statusBarText.startsWith("$(symbol-text) DS "), `expected formatted DS status bar, got ${statusBarText}`);
  return { preview: `fetched=${seenCount} models, selected=${settings.model}` };
});

addCase("V5", "V5-02", "typescript", "Live FIM with fetched model succeeds & compiles", async () => {
  const chosenModel = discoveredLiveModel || LIVE_MODEL;
  await resetHarnessAsync({ model: chosenModel, debounceMs: 15 });
  const { doc, pos } = mkDoc(
    "export function clampRate(rate: number): number {\n  return §\n}\n",
    "typescript",
    { name: "autoModel.ts" }
  );
  const callStart = httpCalls.length;
  const items = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  const calls = httpCalls.slice(callStart);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].statusCode, 200);
  assert.strictEqual(calls[0].requestBody.model, chosenModel);
  assert(items.length === 1 && items[0].insertText.trim().length > 0);
  const spliced = spliceCompletion(doc, pos, items[0]);
  queueCompileCheck("V5-02", "typescript", "autoModel.ts", spliced);
  return { preview: items[0].insertText };
});

addCase("V5", "V5-03", "javascript", "Empty settings.apiKey + dsAutocomplete.setApiKey(LIVE_API_KEY) (SecretStorage) -> Bearer header & FIM passes", async () => {
  assert(LIVE_API_KEY.length > 0, "Set DS_API_KEY env var before running V5 live tests");
  const secrets = makeFakeSecrets("");
  await resetHarnessAsync({ apiKey: "", debounceMs: 15 }, { secrets });

  inputBoxHandler = (opts) => {
    assert.strictEqual(opts.password, true);
    return LIVE_API_KEY;
  };
  await commandHandlers["dsAutocomplete.setApiKey"]();
  assert.strictEqual(settings.apiKey, "", "SecretStorage must NOT write plaintext settings.apiKey");
  assert.strictEqual(secrets._store.get(configMod.SECRET_API_KEY_NAME), LIVE_API_KEY);
  assert(infoMessages.every((m) => !m.msg.includes(LIVE_API_KEY)), "must never echo secret in UI info message");

  const { doc, pos } = mkDoc("const doubled = [1, 2, 3].map(n => §);\n", "javascript");
  const callStart = httpCalls.length;
  const items = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  const calls = httpCalls.slice(callStart);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].headers.Authorization || calls[0].headers.authorization, `Bearer ${LIVE_API_KEY}`);
  assert.strictEqual(calls[0].statusCode, 200);
  assert(items.length === 1 && items[0].insertText.trim().length > 0);
  return { preview: items[0].insertText };
});

addCase("V5", "V5-04", "javascript", "Wrong settings.apiKey='wrong' + SecretStorage=LIVE_API_KEY -> SecretStorage overrides for /v1/models & FIM", async () => {
  assert(LIVE_API_KEY.length > 0, "Set DS_API_KEY env var before running V5 live tests");
  const secrets = makeFakeSecrets(LIVE_API_KEY);
  await resetHarnessAsync({ apiKey: "wrong", debounceMs: 15 }, { secrets });
  assert.strictEqual(configMod.getApiKey(), LIVE_API_KEY);

  const callStart = httpCalls.length;
  const models = await transportMod.fetchRemoteModels(DEFAULT_SETTINGS.apiBase, configMod.getApiKey());
  assert(models.length >= 1, `expected >= 1 model via SecretStorage key, got ${models.length}`);

  const { doc, pos } = mkDoc("const tripled = [2, 4].map(n => §);\n", "javascript");
  const items = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  const calls = httpCalls.slice(callStart);
  assert.strictEqual(calls.length, 2);
  for (const c of calls) {
    assert.strictEqual(c.headers.Authorization || c.headers.authorization, `Bearer ${LIVE_API_KEY}`);
    assert.strictEqual(c.statusCode, 200);
  }
  assert(items.length === 1 && items[0].insertText.trim().length > 0);
  return { preview: `models=${models.length} fim=${JSON.stringify(items[0].insertText)}` };
});

addCase("V5", "V5-05", "javascript", "Clear SecretStorage via setSecretApiKey('') -> falls back to settings.apiKey, live FIM passes", async () => {
  assert(LIVE_API_KEY.length > 0, "Set DS_API_KEY env var before running V5 live tests");
  const secrets = makeFakeSecrets("stale-wrong-secret");
  await resetHarnessAsync({ apiKey: LIVE_API_KEY, debounceMs: 15 }, { secrets });
  assert.strictEqual(configMod.getApiKey(), "stale-wrong-secret");

  // Verify dsAutocomplete.setApiKey(undefined) (Esc) cancels safely without modifying key
  inputBoxHandler = () => undefined;
  await commandHandlers["dsAutocomplete.setApiKey"]();
  assert.strictEqual(configMod.getApiKey(), "stale-wrong-secret");

  // Clear SecretStorage via dsAutocomplete.setApiKey('') -> falls back to settings.apiKey
  inputBoxHandler = () => "";
  await commandHandlers["dsAutocomplete.setApiKey"]();
  assert.strictEqual(state.secretApiKey, "");
  assert.strictEqual(configMod.getApiKey(), LIVE_API_KEY);

  const { doc, pos } = mkDoc("const squared = [3, 5].map(n => §);\n", "javascript");
  const callStart = httpCalls.length;
  const items = await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  const calls = httpCalls.slice(callStart);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].headers.Authorization || calls[0].headers.authorization, `Bearer ${LIVE_API_KEY}`);
  assert.strictEqual(calls[0].statusCode, 200);
  assert(items.length === 1 && items[0].insertText.trim().length > 0);
  return { preview: items[0].insertText };
});

addCase("V5", "V5-06", "multi", "switchModel QuickPick schema (2 sep, 5 thinking, 4 models, 5 actions, 0 emojis) + live thinking switch", async () => {
  await resetHarnessAsync({ model: LIVE_MODEL, chatThinking: "fast", enabled: true });
  showQuickPickHandler = (items) => {
    const seps = items.filter((i) => i.kind === mockVscode.QuickPickItemKind.Separator);
    const thinks = items.filter((i) => i.kind === "thinking");
    const models = items.filter((i) => i.kind === "model");
    const actions = items.filter((i) => i.kind === "action");
    assert.strictEqual(seps.length, 2, `expected 2 separators, got ${seps.length}`);
    assert.strictEqual(thinks.length, 5, `expected 5 thinking tiers, got ${thinks.length}`);
    assert.strictEqual(models.length, 4, `expected 4 models, got ${models.length}`);
    assert.deepStrictEqual(
      actions.map((a) => a.value),
      ["__toggleEnabled", "__switchMultiLineMode", "__fetchModels", "__setApiKey", "__showStats"]
    );
    for (const it of items) {
      assert(!UI_EMOJI_RE.test(it.label || ""), `emoji in label: ${it.label}`);
      assert(!UI_EMOJI_RE.test(it.description || ""), `emoji in desc: ${it.description}`);
    }
    return thinks.find((t) => t.value === "high");
  };

  await commandHandlers["dsAutocomplete.switchModel"]();
  assert.strictEqual(settings.chatThinking, "high");
  assert(statusBarText.includes("High"), `expected status bar to show High, got ${statusBarText}`);

  // Verify live chat request uses switched high thinking tier
  const callStart = httpCalls.length;
  const res = await transportMod.requestChat("Reply with one word: OK", "Ready?", makeCancelToken(), { channel: "command" });
  const calls = httpCalls.slice(callStart);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].statusCode, 200);
  assertThinkingPayload(calls[0], "high");
  assert(res && res.trim().length > 0);
  return { preview: `switched->high statusBar=${statusBarText} reply=${JSON.stringify(res.trim())}` };
});

addCase("V5", "V5-07", "javascript", "dsAutocomplete.showStats displays requests, cache hits, TTFT & zero emojis", async () => {
  await resetHarnessAsync({ debounceMs: 0 });
  const { doc, pos } = mkDoc("const half = (n) => §;\n", "javascript");
  await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );
  // Trigger exact cache hit
  state.lastSuggestion = null;
  state.recentSuggestions = [];
  await capturedInlineProvider.provideInlineCompletionItems(
    doc,
    pos,
    { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
    makeCancelToken()
  );

  const infoBefore = infoMessages.length;
  await commandHandlers["dsAutocomplete.showStats"]();
  assert.strictEqual(infoMessages.length, infoBefore + 1);
  const msg = infoMessages[infoMessages.length - 1].msg;
  assert(msg.includes("v1.12.0"), `expected v1.12.0 in showStats: ${msg}`);
  assert(msg.includes(`API 请求 ${state.stats.requests} 次`), `missing requests count in showStats: ${msg}`);
  assert(msg.includes(`缓存命中 ${state.stats.cacheHits}`), `missing cacheHits in showStats: ${msg}`);
  assert(msg.includes(`首字延迟 ${state.stats.lastTtftMs}ms (均值 ${state.stats.avgTtftMs}ms)`), `missing TTFT in showStats: ${msg}`);
  assert(!UI_EMOJI_RE.test(msg), `emoji in showStats: ${msg}`);
  return { preview: msg.replace(/\n/g, " | ") };
});

// ── Self-Check Mode (0 LLM calls) ────────────────────────────────────────────
async function runSelfCheck() {
  console.log("=== V2 Live Benchmark Self-Check (0 LLM Calls) ===");
  // 1. Validate HTTP spy preserves http.Agent & Keep-Alive without breaking
  assert.strictEqual(spiedHttp.Agent, http.Agent, "spiedHttp.Agent must preserve real http.Agent");
  const a1 = transportMod.getKeepAliveAgent(spiedHttp, true);
  assert(a1 instanceof http.Agent && a1.keepAlive === true && a1.maxSockets === 8);

  // 2. Validate VS Code mock primitives (FakeDocument LF/CRLF, FakeEditor selection advance, tabGroups, SecretStorage)
  const crlfDoc = new FakeDocument("line1\r\nline2\r\n", "java", { name: "T.java" });
  assert.strictEqual(crlfDoc.eol, EndOfLine.CRLF);
  const ed = new FakeEditor(crlfDoc, new Selection(new Position(0, 5), new Position(0, 5)));
  await ed.edit((eb) => eb.insert(ed.selection.active, "\r\nmid"));
  assertBareLfZero(crlfDoc.getText(), "selfcheck CRLF FakeEditor.edit");
  assert.strictEqual(ed.selection.active.line, 1);

  const secrets = makeFakeSecrets("sec-a");
  await resetHarnessAsync({ apiKey: "cfg-b" }, { secrets });
  assert.strictEqual(configMod.getApiKey(), "sec-a");

  // 3. Validate all 52 cases (fixtures + selfCheck hooks + compiler/syntax verification)
  let failCount = 0;
  for (const c of CASES) {
    if (typeof c.selfCheck === "function") {
      try {
        c.selfCheck();
      } catch (err) {
        failCount++;
        console.error(`  [SELFCHECK FAIL][fixture] ${c.id}: ${err.message.split(/\r?\n/)[0]}`);
      }
    }
  }

  const jBatch = batchVerifyJavaWithJavac(pendingJavaGroups);
  const pyBatch = batchVerifyPython(pendingPyItems);
  const nodeOutcomes = new Map();
  for (const item of pendingNodeItems) {
    nodeOutcomes.set(item.id, verifyJsOrTs(item.source, item.lang, item.filename));
  }
  const braceOutcomes = new Map();
  for (const item of pendingBraceItems) {
    braceOutcomes.set(item.id, verifyBraceSyntaxSanity(item.source, item.lang));
  }

  for (const [label, map] of [
    ["javac", jBatch.outcomes],
    ["python", pyBatch.outcomes],
    ["js/ts", nodeOutcomes],
    ["brace", braceOutcomes],
  ]) {
    for (const [id, r] of map.entries()) {
      if (!r.passed) {
        failCount++;
        console.error(`  [SELFCHECK FAIL][${label}] ${id}: ${r.errors.join(" ; ")}`);
      }
    }
  }

  const vCounts = ["V1", "V2", "V3", "V4", "V5"].map((s) => `${s}=${CASES.filter((c) => c.suite === s).length}`).join(", ");
  console.log(`Scenarios   : ${CASES.length} (${vCounts})`);
  console.log(`Java javac  : ${[...jBatch.outcomes.values()].filter((v) => v.passed).length}/${pendingJavaGroups.length} PASS (cleaned=${jBatch.cleaned})`);
  console.log(`Python      : ${[...pyBatch.outcomes.values()].filter((v) => v.passed).length}/${pendingPyItems.length} PASS (cleaned=${pyBatch.cleaned})`);
  console.log(`JS/TS node  : ${[...nodeOutcomes.values()].filter((v) => v.passed).length}/${pendingNodeItems.length} PASS`);
  console.log(`Go/Rs/C++/C#: ${[...braceOutcomes.values()].filter((v) => v.passed).length}/${pendingBraceItems.length} PASS`);
  console.log(`LLM calls   : ${httpCalls.length}`);
  assert.strictEqual(httpCalls.length, 0, "selfcheck must make 0 LLM calls");
  assert.strictEqual(failCount, 0, `selfcheck had ${failCount} fixture failures`);
  try { ext.deactivate(); } catch {}
  console.log("SELFCHECK RESULT: PASS");
}

// ── Selection & Timeout Helpers ──────────────────────────────────────────────
function selectCases() {
  if (!filterArg) return CASES;
  const tokens = filterArg.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return CASES.filter((c) =>
    tokens.some((t) => c.suite.toLowerCase() === t || c.id.toLowerCase().startsWith(t) || c.lang.toLowerCase() === t)
  );
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`CASE_TIMEOUT after ${ms}ms (${label})`)), ms);
    }),
  ]);
}

// ── Live Runner ──────────────────────────────────────────────────────────────
async function main() {
  if (selfCheckMode) {
    await runSelfCheck();
    return;
  }

  const selected = selectCases();
  if (listOnly) {
    for (const c of selected) {
      console.log(`${c.id.padEnd(6)} [${c.suite}/${c.lang.padEnd(10)}] ${c.title}`);
    }
    console.log(`Listed ${selected.length}/${CASES.length} cases.`);
    return;
  }

  console.log(
    `=== DS Autocomplete v1.12.0 Comprehensive Live Benchmark ===\n` +
      `Endpoint : ${DEFAULT_SETTINGS.apiBase}\n` +
      `Model    : ${DEFAULT_SETTINGS.model}\n` +
      `Cases    : ${selected.length}/${CASES.length}\n` +
      `javac    : ${JAVAC}\n`
  );

  const results = [];
  for (let i = 0; i < selected.length; i++) {
    const c = selected[i];
    const t0 = Date.now();
    const callStart = httpCalls.length;
    const timeoutMs = /\[(high|max)\]/.test(c.title) ? 95000 : 60000;
    let status = "PASS";
    let errMsg = "";
    let preview = "";
    let metrics = null;
    try {
      const out = await withTimeout(c.fn(), timeoutMs, c.id);
      preview = out && out.preview ? String(out.preview).replace(/\r/g, "\\r").replace(/\n/g, "\\n").slice(0, 64) : "";
      metrics = out && out.metrics ? out.metrics : null;
    } catch (err) {
      status = "FAIL";
      errMsg = err && err.stack ? err.stack : String(err);
    }
    const elapsedMs = Date.now() - t0;
    const callsMade = httpCalls.length - callStart;
    results.push({ ...c, status, error: errMsg, preview, metrics, elapsedMs, callsMade });
    const shortErr = errMsg ? ` -> ${errMsg.split(/\r?\n/)[0]}` : "";
    console.log(
      `[${String(i + 1).padStart(2, "0")}/${selected.length}] ${status === "PASS" ? "PEND" : "FAIL"} ` +
        `${c.id.padEnd(6)} [${c.suite}/${c.lang.padEnd(10)}] ${String(elapsedMs).padStart(5)}ms ` +
        `reqs=${String(callsMade).padStart(2)} | ${c.title.slice(0, 54).padEnd(54)} | ${JSON.stringify(preview)}${shortErr}`
    );
    if (verbose && (preview || errMsg)) {
      console.log(`         detail: ${preview || errMsg}`);
    }
  }

  // Batch Compiler & Syntax Verification
  const tComp = Date.now();
  const jBatch = batchVerifyJavaWithJavac(pendingJavaGroups);
  const pyBatch = batchVerifyPython(pendingPyItems);
  const compMap = new Map();
  for (const [id, r] of jBatch.outcomes.entries()) compMap.set(id, { kind: "javac", ...r });
  for (const [id, r] of pyBatch.outcomes.entries()) compMap.set(id, { kind: "py_compile", ...r });
  for (const item of pendingNodeItems) {
    compMap.set(item.id, { kind: item.lang === "javascript" ? "vm.Script" : "strip+vm", ...verifyJsOrTs(item.source, item.lang, item.filename) });
  }
  for (const item of pendingBraceItems) {
    compMap.set(item.id, { kind: item.lang, ...verifyBraceSyntaxSanity(item.source, item.lang) });
  }

  for (const r of results) {
    const checks = [];
    for (const [compId, cr] of compMap.entries()) {
      if (compId === r.id || compId.startsWith(r.id + "-")) {
        checks.push({ compId, ...cr });
        if (!cr.passed) {
          r.status = "FAIL";
          const msg = `${cr.kind} compile error (${compId}): ${cr.errors.join(" ; ")}`;
          r.error = r.error ? `${r.error}\n${msg}` : msg;
        }
      }
    }
    r.compileChecks = checks;
  }
  const compMs = Date.now() - tComp;

  try { ext.deactivate(); } catch {}

  // Scorecard Summary
  console.log("\n================================================================================");
  console.log("V2 LIVE BENCHMARK SCORECARD BY SUITE");
  console.log("================================================================================");
  for (const suite of ["V1", "V2", "V3", "V4", "V5"]) {
    const sub = results.filter((r) => r.suite === suite);
    if (sub.length === 0) continue;
    const passN = sub.filter((r) => r.status === "PASS").length;
    const failN = sub.length - passN;
    console.log(`  Suite ${suite} : ${String(passN).padStart(2)}/${String(sub.length).padEnd(2)} PASS (${failN} FAIL)`);
  }

  const allCompile = [...compMap.values()];
  const countBy = (kind) => {
    const sub = allCompile.filter((c) => c.kind === kind);
    return `${sub.filter((c) => c.passed).length}/${sub.length}`;
  };
  console.log("--------------------------------------------------------------------------------");
  console.log(
    `COMPILER/SYNTAX (${compMs}ms): javac=${countBy("javac")} | py_compile=${countBy("py_compile")} | ` +
      `strip+vm(ts)=${countBy("strip+vm")} | vm.Script(js)=${countBy("vm.Script")} | ` +
      `go=${countBy("go")} | rust=${countBy("rust")} | cpp=${countBy("cpp")} | csharp=${countBy("csharp")} ` +
      `(tmpCleaned: java=${jBatch.cleaned}, py=${pyBatch.cleaned})`
  );

  // Keep-Alive & TTFT Metrics across all live HTTP calls
  const keepAliveReqs = httpCalls.filter((c) => c.agentKeepAlive);
  const reusedReqs = httpCalls.filter((c) => c.reusedSocket);
  const ttfts = httpCalls.filter((c) => c.firstChunkAt !== null).map((c) => c.firstChunkAt - c.startedAt);
  const meanTtft = ttfts.length ? Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length) : 0;
  const maxTtft = ttfts.length ? Math.max(...ttfts) : 0;
  const minTtft = ttfts.length ? Math.min(...ttfts) : 0;
  console.log(
    `HTTP / KEEP-ALIVE / TTFT : total=${httpCalls.length} | keepAlive=${keepAliveReqs.length}/${httpCalls.length} | ` +
      `reusedSocket=${reusedReqs.length} | TTFT min=${minTtft}ms mean=${meanTtft}ms max=${maxTtft}ms`
  );

  const totalPass = results.filter((r) => r.status === "PASS").length;
  const totalFail = results.length - totalPass;
  console.log(
    `TOTAL                    : ${totalPass}/${results.length} PASS (${((totalPass / Math.max(1, results.length)) * 100).toFixed(1)}%), ${totalFail} FAIL`
  );

  const failed = results.filter((r) => r.status === "FAIL");
  if (failed.length > 0) {
    console.log("\n================================================================================");
    console.log(`FAILED SCENARIOS (${failed.length})`);
    console.log("================================================================================");
    for (const f of failed) {
      console.log(`\n--- [${f.id}] (${f.suite}/${f.lang}) ${f.title} (${f.elapsedMs}ms) ---`);
      console.log(f.error);
    }
  }

  process.exit(totalFail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("V2 LIVE BENCHMARK FATAL:", err);
  try { ext.deactivate(); } catch {}
  process.exit(2);
});
