// Live Production Benchmark for Selection Inline Edit & Context-Menu Comment Generation
// Exercises the REAL extension.js commands against a configured API endpoint:
//   DS_API_BASE (default: https://api.deepseek.com/beta/completions)
//   DS_API_KEY  (required for live runs)
//   DS_MODEL    (default: deepseek-v4.1-flash)
//
// 31 realistic live scenarios across Java, Python, TypeScript, JavaScript, and Go:
//   - Feature 1 (F1, 16 cases): Selection Inline Edit (Optimize, FixBugs, Validation/Exception,
//     Custom Stream/Context prompts, Sub-line expression & Sub-line FixBugs, \n\n\n multi-method, CRLF)
//   - Feature 2 (F2, 15 cases): Context-Menu Comment Generation (Selection generateComments across
//     Java/Python/TS/JS/Go/CRLF/Regex-String-traps + Whole-file generateFileComments with \n\n\n)
//   - Real Compiler & Syntax Verification:
//     * JDK 21 javac batch compilation on all 13 pure-JDK Java outputs
//     * Python py_compile + AST code-preservation check on all 5 Python outputs
//     * Node --check + vm.Script syntax verification on all 4 JS and 3 TS outputs
//     * Go lexical/brace/declaration verification on all 3 Go outputs
//
// Hygiene: ZERO files or temp artifacts are ever written inside the repo.
// All compiler/syntax checks use os.tmpdir() and are removed in finally blocks.
//
// Run:   node test/inline-live-benchmark.js
// Flags: --filter=<F1|F2|IE01|CG08,...>   category / id-prefix filter
//        --selfcheck                      compile/syntax-check all fixtures offline (no LLM calls)
//        --verbose                        print full replaced text for every case
//        --list                           list selected cases and exit

const assert = require("assert");
const Module = require("module");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const { spawnSync } = require("child_process");
const { StringDecoder } = require("string_decoder");

// ── CLI flags ────────────────────────────────────────────────────────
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

// ── Default settings (env-configurable live endpoint) ──────────────────
const DEFAULT_SETTINGS = {
  apiKey: LIVE_API_KEY,
  model: LIVE_MODEL,
  apiBase: LIVE_API_BASE,
  maxTokens: 80,
  temperature: 0,
  debounceMs: 100,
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
  chatThinking: "med",
  chatMaxTokens: 0,
  chainedTab: false,
  wholeFileMaxChars: 24000,
  selectionHint: true,
};
const settings = { ...DEFAULT_SETTINGS };
function resetSettings(overrides = {}) {
  for (const k of Object.keys(settings)) delete settings[k];
  Object.assign(settings, DEFAULT_SETTINGS, overrides);
}

// ── Accurate VS Code API Mock (LF + CRLF, Selection, Editor.edit, QuickPick) ──
class Position {
  constructor(line, character) {
    this.line = line;
    this.character = character;
  }
}

function comparePos(a, b) {
  if (a.line !== b.line) return a.line - b.line;
  return a.character - b.character;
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

class CodeAction {
  constructor(title, kind) {
    this.title = title;
    this.kind = kind;
    this.command = null;
  }
}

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

class FakeDocument {
  constructor(text, lang, filename, idTag) {
    this.languageId = lang;
    this.version = 1;
    this.isReadonly = false;
    const tag = idTag || `doc_${FakeDocument._nextId++}`;
    this.uri = {
      scheme: "file",
      fsPath: `D:\\workspace\\project\\src\\${filename}`,
      toString: () => `file:///workspace/project/src/${tag}/${filename}`,
    };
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
    return this.text.slice(this.offsetAt(range.start), this.offsetAt(range.end));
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
    if (line < 0 || line >= this._lines.length) return { text: "" };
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
    const isW = /\w/;
    while (s > 0 && isW.test(line[s - 1])) s--;
    while (e < line.length && isW.test(line[e])) e++;
    if (s === e) return undefined;
    return new Range(new Position(pos.line, s), new Position(pos.line, e));
  }
}
FakeDocument._nextId = 1;

class FakeEditor {
  constructor(document, selection) {
    this.document = document;
    this.selection = selection;
    this.readOnly = false;
    this._edits = [];
    this._decorations = [];
  }
  setDecorations(deco, ranges) {
    this._decorations.push({ deco, ranges });
  }
  revealRange() {}
  async edit(callback) {
    const ops = [];
    const eb = {
      replace(range, text) {
        ops.push({ kind: "replace", range, text: String(text) });
      },
      insert(pos, text) {
        ops.push({ kind: "insert", range: new Range(pos, pos), text: String(text) });
      },
      delete(range) {
        ops.push({ kind: "delete", range, text: "" });
      },
    };
    callback(eb);
    const resolved = ops
      .map((op) => ({
        ...op,
        startOff: this.document.offsetAt(op.range.start),
        endOff: this.document.offsetAt(op.range.end),
        replacedText: this.document.getText(op.range),
      }))
      .sort((a, b) => b.startOff - a.startOff);

    // Intentionally preserve op.text verbatim without normalizing EOLs so the benchmark
    // directly verifies that extension.js itself preserved LF vs CRLF (\r\n).
    let nextText = this.document.text;
    for (const op of resolved) {
      nextText = nextText.slice(0, op.startOff) + op.text + nextText.slice(op.endOff);
    }
    this.document._applyUpdate(nextText);
    for (const fn of docListeners) {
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

// ── Captured VS Code host state ──────────────────────────────────────
const docListeners = [];
const selectionListeners = [];
const commandHandlers = {};
let statusBarHistory = [];
let infoMessages = [];
let warningMessages = [];
let queuedQuickPickInput = null;
let queuedWarningChoice = "继续生成";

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
        try {
          fn();
        } catch {}
      }
    },
  };
}

const mockVscode = {
  Position,
  Range,
  Selection,
  ThemeColor,
  MarkdownString,
  CodeAction,
  EndOfLine,
  ProgressLocation: { Notification: 15 },
  CodeActionKind: {
    QuickFix: "quickfix",
    Refactor: "refactor",
    RefactorRewrite: "refactor.rewrite",
  },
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
    constructor() {
      this.deleted = null;
    }
    delete(uri, range) {
      this.deleted = [uri, range];
    }
  },
  workspace: {
    applyEdit: async () => true,
    fs: { isWritableFileSystem: () => true },
    getConfiguration: () => ({
      get: (k) => settings[k],
      update: async (k, v) => {
        settings[k] = v;
      },
    }),
    onDidChangeTextDocument: (fn) => {
      docListeners.push(fn);
      return { dispose() {} };
    },
    onDidChangeConfiguration: () => ({ dispose() {} }),
  },
  languages: {
    registerInlineCompletionItemProvider: () => ({ dispose() {} }),
    registerCodeActionsProvider: () => ({ dispose() {} }),
  },
  window: {
    activeTextEditor: null,
    visibleTextEditors: [],
    createStatusBarItem: () => ({
      show() {},
      dispose() {},
      set text(v) {
        statusBarHistory.push(v);
      },
      set command(_v) {},
      set tooltip(_v) {},
    }),
    createTextEditorDecorationType: (opts) => ({ opts, dispose() {} }),
    withProgress: async (_opts, task) => task({ report() {} }, makeCancelToken()),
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
        onDidChangeValue(fn) {
          changeValueCb = fn;
          return { dispose() {} };
        },
        onDidAccept(fn) {
          acceptCb = fn;
          return { dispose() {} };
        },
        onDidHide(fn) {
          hideCb = fn;
          return { dispose() {} };
        },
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
    showInputBox: async () => queuedQuickPickInput,
    showQuickPick: async () => null,
    showInformationMessage: async (msg) => {
      infoMessages.push(String(msg));
      return null;
    },
    showWarningMessage: async (msg) => {
      warningMessages.push(String(msg));
      return queuedWarningChoice;
    },
    onDidChangeTextEditorSelection: (fn) => {
      selectionListeners.push(fn);
      return { dispose() {} };
    },
    onDidChangeActiveTextEditor: () => ({ dispose() {} }),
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

// ── Transparent HTTP Spy (passes straight through to configured apiBase) ──
const httpCalls = [];
const realHttpRequest = http.request.bind(http);

function parseSseInto(callRecord, text) {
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
    const callRecord = {
      index: httpCalls.length,
      url: String(url),
      method: opts?.method || "GET",
      startedAt: Date.now(),
      endedAt: null,
      statusCode: null,
      requestBody: null,
      rawContent: "",
      destroyedByClient: false,
      error: null,
    };
    httpCalls.push(callRecord);

    const reqChunks = [];
    const req = realHttpRequest(url, opts, (res) => {
      callRecord.statusCode = res.statusCode;
      const decoder = new StringDecoder("utf8");
      let sseBuf = "";
      let errBuf = "";
      res.on("data", (chunk) => {
        if (res.statusCode !== 200) {
          errBuf += chunk.toString("utf8");
          return;
        }
        sseBuf += decoder.write(chunk).replace(/\r\n/g, "\n");
        let idx;
        while ((idx = sseBuf.indexOf("\n\n")) >= 0) {
          const ev = sseBuf.slice(0, idx);
          sseBuf = sseBuf.slice(idx + 2);
          parseSseInto(callRecord, ev);
        }
      });
      res.on("end", () => {
        if (res.statusCode !== 200) {
          callRecord.error = `HTTP ${res.statusCode}: ${errBuf.slice(0, 200)}`;
        } else {
          const rem = decoder.end();
          if (rem) sseBuf += rem;
          parseSseInto(callRecord, sseBuf);
        }
        callRecord.endedAt = Date.now();
      });
      res.on("error", (err) => {
        callRecord.error = err.message;
        callRecord.endedAt = Date.now();
      });
      cb(res);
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
        callRecord.requestBody = JSON.parse(Buffer.concat(reqChunks).toString("utf8"));
      } catch {}
      return origEnd(chunk, ...rest);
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

// ── Hook require('vscode') and require('http') before loading extension.js ──
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === "vscode") return mockVscode;
  if (id === "http") return spiedHttp;
  return origRequire.apply(this, arguments);
};
const ext = origRequire.call(module, path.resolve(__dirname, "..", "extension.js"));

// ══════════════════════════════════════════════════════════════════════
// INDEPENDENT LEXICAL / CODE-PRESERVATION DIAGNOSTIC HELPERS
// ══════════════════════════════════════════════════════════════════════

const SEL_START = "⟦SEL⟧";
const SEL_END = "⟦/SEL⟧";

function materializeFixture(tc) {
  let text = tc.fixture.replace(/\r\n/g, "\n");
  const hasSel = text.includes(SEL_START);
  let startOff = 0;
  let endOff = 0;
  if (hasSel) {
    startOff = text.indexOf(SEL_START);
    text = text.slice(0, startOff) + text.slice(startOff + SEL_START.length);
    endOff = text.indexOf(SEL_END);
    if (endOff < 0) throw new Error(`Missing ${SEL_END} in ${tc.id}`);
    text = text.slice(0, endOff) + text.slice(endOff + SEL_END.length);
  }
  if (tc.eol === "\r\n") {
    // Recompute offsets accurately after LF -> CRLF expansion
    const beforeSel = text.slice(0, startOff).replace(/\n/g, "\r\n");
    const midSel = text.slice(startOff, endOff).replace(/\n/g, "\r\n");
    const afterSel = text.slice(endOff).replace(/\n/g, "\r\n");
    text = beforeSel + midSel + afterSel;
    startOff = beforeSel.length;
    endOff = beforeSel.length + midSel.length;
  }
  const doc = new FakeDocument(text, tc.lang, tc.filename, tc.id);
  let selection;
  if (hasSel) {
    const sPos = doc.positionAt(startOff);
    let ePos = doc.positionAt(endOff);
    if (tc.tripleClickNextLineStart) {
      ePos = new Position(ePos.line + 1, 0);
    }
    selection = new Selection(sPos, ePos);
  } else {
    selection = new Selection(new Position(0, 0), new Position(0, 0));
  }
  return { doc, selection, cleanText: text, hasSel };
}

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
  return leaks;
}

// Independent regex-aware & docstring-aware code tokenizer (used both to verify 100%
// executable code preservation and to diagnose any verifyCodePreserved false positives).
const JS_REGEX_PRECEDERS = new Set([
  "(", "[", "{", ",", ";", ":", "=", "!", "&", "|", "?", "+", "-", "*", "/", "%", "~", "^", "<", ">",
  "return", "throw", "case", "typeof", "void", "delete", "in", "instanceof", "new", "await", "yield", "of",
]);

function independentExecutableTokens(src, lang) {
  const text = String(src || "").replace(/\r\n?/g, "\n");
  const l = String(lang || "").toLowerCase();
  const isPy = l === "python";
  const isJsTs = l === "javascript" || l === "typescript";
  const isGo = l === "go";
  const isJava = l === "java";
  const tokens = [];
  let i = 0;
  const n = text.length;
  let parenDepth = 0;
  let lineHasCode = false;

  while (i < n) {
    const c = text[i];
    if (c === "\n") {
      lineHasCode = false;
      i++;
      continue;
    }
    if (c === " " || c === "\t") {
      i++;
      continue;
    }
    // Comments
    if (!isPy && c === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (!isPy && c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end >= 0 ? end + 2 : n;
      continue;
    }
    if (isPy && c === "#") {
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    // Python standalone docstring statement
    if (isPy && parenDepth === 0 && !lineHasCode) {
      let qStart = i;
      if ((c === "r" || c === "R" || c === "u" || c === "U") &&
          (text.startsWith('"""', i + 1) || text.startsWith("'''", i + 1))) {
        qStart = i + 1;
      }
      const delim = text.startsWith('"""', qStart) ? '"""' : text.startsWith("'''", qStart) ? "'''" : "";
      if (delim) {
        let j = qStart + 3;
        while (j < n) {
          if (text[j] === "\\") { j += 2; continue; }
          if (text.startsWith(delim, j)) { j += 3; break; }
          j++;
        }
        let k = j;
        while (k < n && (text[k] === " " || text[k] === "\t")) k++;
        if (k >= n || text[k] === "\n" || text[k] === "#") {
          while (k < n && text[k] !== "\n") k++;
          i = k;
          continue;
        }
      }
    }
    // Triple-quoted strings (Java text blocks / Python expression strings)
    if ((isPy || isJava) && (text.startsWith('"""', i) || (isPy && text.startsWith("'''", i)))) {
      const delim = text.slice(i, i + 3);
      const start = i;
      i += 3;
      while (i < n) {
        if (text[i] === "\\") { i += 2; continue; }
        if (text.startsWith(delim, i)) { i += 3; break; }
        i++;
      }
      tokens.push(text.slice(start, i));
      lineHasCode = true;
      continue;
    }
    // JS/TS regex literal (proper lexical disambiguation so quotes/slashes inside /.../ don't confuse strings/comments)
    if (isJsTs && c === "/" && text[i + 1] !== "/" && text[i + 1] !== "*") {
      const prev = tokens.length > 0 ? tokens[tokens.length - 1] : "";
      if (!prev || JS_REGEX_PRECEDERS.has(prev)) {
        let j = i + 1;
        let inClass = false;
        let validRegex = false;
        while (j < n && text[j] !== "\n") {
          if (text[j] === "\\") { j += 2; continue; }
          if (text[j] === "[") inClass = true;
          else if (text[j] === "]") inClass = false;
          else if (text[j] === "/" && !inClass) {
            j++;
            while (j < n && /[A-Za-z]/.test(text[j])) j++;
            validRegex = true;
            break;
          }
          j++;
        }
        if (validRegex) {
          tokens.push(text.slice(i, j));
          lineHasCode = true;
          i = j;
          continue;
        }
      }
    }
    // Strings & template/raw literals
    if (c === '"' || c === "'" || (c === "`" && (isJsTs || isGo))) {
      const quote = c;
      const start = i;
      i++;
      const allowEscape = !(isGo && quote === "`");
      while (i < n) {
        if (allowEscape && text[i] === "\\") { i += 2; continue; }
        if (text[i] === "\n" && quote !== "`") break;
        if (text[i] === quote) { i++; break; }
        i++;
      }
      tokens.push(text.slice(start, i));
      lineHasCode = true;
      continue;
    }
    // Identifiers / numbers
    if (/[A-Za-z_$\d]/.test(c)) {
      const start = i;
      i++;
      while (i < n && /[A-Za-z_$\d]/.test(text[i])) i++;
      tokens.push(text.slice(start, i));
      lineHasCode = true;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") parenDepth++;
    else if (c === ")" || c === "]" || c === "}") parenDepth = Math.max(0, parenDepth - 1);
    tokens.push(c);
    lineHasCode = true;
    i++;
  }
  return tokens;
}

function diffTokens(origToks, candToks) {
  const minLen = Math.min(origToks.length, candToks.length);
  for (let i = 0; i < minLen; i++) {
    if (origToks[i] !== candToks[i]) {
      const origCtx = origToks.slice(Math.max(0, i - 3), i + 5).join(" ");
      const candCtx = candToks.slice(Math.max(0, i - 3), i + 5).join(" ");
      return `token[${i}] mismatch: orig=${JSON.stringify(origCtx)} vs cand=${JSON.stringify(candCtx)} (origLen=${origToks.length}, candLen=${candToks.length})`;
    }
  }
  if (origToks.length !== candToks.length) {
    if (candToks.length < origToks.length) {
      return `truncated at token[${minLen}]: missing ${origToks.length - candToks.length} tokens starting with ${JSON.stringify(origToks.slice(minLen, minLen + 6).join(" "))}`;
    }
    return `extra ${candToks.length - origToks.length} tokens starting at token[${minLen}]: ${JSON.stringify(candToks.slice(minLen, minLen + 6).join(" "))}`;
  }
  return null;
}

function stripRawFencesForDiag(raw) {
  let out = String(raw || "").replace(/\r\n?/g, "\n").trim();
  const m = out.match(/^```[^\n]*\n([\s\S]*?)\n?```$/);
  if (m) out = m[1];
  return out;
}

function stripLineCommentsOnly(src, lang) {
  const l = String(lang || "").toLowerCase();
  return String(src || "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      if (!t) return false;
      if (l === "python") return !t.startsWith("#");
      return !t.startsWith("//") && !t.startsWith("/*") && !t.startsWith("*");
    })
    .join("\n");
}

function countCommentSignals(text, lang) {
  const norm = String(text || "").replace(/\r\n?/g, "\n");
  const l = String(lang || "").toLowerCase();
  if (l === "python") {
    const docMatches = norm.match(/"""[\s\S]*?"""|'''[\s\S]*?'''/g) || [];
    const hashLines = norm.split("\n").filter((line) => /^\s*#/.test(line) || /\s+#\s*\S/.test(line));
    return {
      docCount: docMatches.length,
      lineCount: hashLines.length,
      totalMarkers: docMatches.length + hashLines.length,
    };
  }
  if (l === "go") {
    const slashLines = norm.split("\n").filter((line) => /^\s*\/\//.test(line) || /\s+\/\/\s*\S/.test(line));
    const blockMatches = norm.match(/\/\*[\s\S]*?\*\//g) || [];
    return {
      docCount: slashLines.length,
      lineCount: slashLines.length,
      totalMarkers: slashLines.length + blockMatches.length,
    };
  }
  const docMatches = norm.match(/\/\*\*[\s\S]*?\*\//g) || [];
  const lineComments = norm
    .split("\n")
    .filter((line) => /^\s*\/\//.test(line) || /(?:^|[^:"'`\\])\/\/\s*\S/.test(line));
  return {
    docCount: docMatches.length,
    lineCount: lineComments.length,
    totalMarkers: docMatches.length + lineComments.length,
  };
}

// ══════════════════════════════════════════════════════════════════════
// COMPILER & SYNTAX VERIFIERS (ALL IN os.tmpdir(), CLEANED IN finally)
// ══════════════════════════════════════════════════════════════════════

function extractPublicTypeName(javaSrc, fallbackFile) {
  const m = javaSrc.match(/^\s*public\s+(?:final\s+|abstract\s+|sealed\s+|non-sealed\s+)*(?:class|record|interface|enum)\s+(\w+)/m);
  return m ? m[1] : path.basename(fallbackFile, ".java");
}

function runJavacOnce(outDir, entries, tmpDir) {
  const argFile = path.join(tmpDir, "sources.argfile");
  const content = entries.map((e) => `"${e.filePath.replace(/\\/g, "/")}"`).join("\n");
  fs.writeFileSync(argFile, content, "utf8");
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
      "1000",
      "-d",
      outDir,
      "@" + argFile,
    ],
    { encoding: "utf8", windowsHide: true, timeout: 60000 }
  );
}

function parseJavacErrorsByPkg(output, pkgToEntry) {
  const byId = new Map();
  const lines = String(output || "").split(/\r?\n/);
  const re = /[\\/](inline_[a-z0-9_]+)[\\/][^:\r\n]+\.java:(\d+):\s*error:\s*(.+)/i;
  for (const line of lines) {
    const m = line.match(re);
    if (!m) continue;
    const entry = pkgToEntry.get(m[1].toLowerCase());
    if (!entry) continue;
    const adjLine = Math.max(1, Number(m[2]) - entry.lineOffset);
    const list = byId.get(entry.id) || [];
    if (list.length < 5) list.push(`line ${adjLine}: ${m[3].trim()}`);
    byId.set(entry.id, list);
  }
  return byId;
}

function batchVerifyJavaWithJavac(candidates) {
  const outcomes = new Map();
  if (candidates.length === 0) return outcomes;
  if (!fs.existsSync(JAVAC)) {
    for (const c of candidates) outcomes.set(c.id, { passed: false, errors: [`javac not found at ${JAVAC}`] });
    return outcomes;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-inline-javac-"));
  try {
    const srcRoot = path.join(tmpDir, "src");
    const outDir = path.join(tmpDir, "classes");
    fs.mkdirSync(srcRoot, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    const pkgToEntry = new Map();
    let remaining = [];
    for (const c of candidates) {
      const pkg = `inline_${c.id.toLowerCase().replace(/[^a-z0-9_]/g, "_")}`;
      const pkgDir = path.join(srcRoot, pkg);
      fs.mkdirSync(pkgDir, { recursive: true });
      const className = extractPublicTypeName(c.source, c.filename);
      const hasPkg = /^\s*package\s+[\w.]+\s*;/m.test(c.source);
      // Rewrite any existing package declaration to an isolated per-case package so two cases
      // sharing domain package names never collide during single-shot batch compilation.
      const wrapped = hasPkg
        ? c.source.replace(/^\s*package\s+[\w.]+\s*;/m, `package ${pkg};`)
        : `package ${pkg};\n${c.source}`;
      const filePath = path.join(pkgDir, `${className}.java`);
      fs.writeFileSync(filePath, wrapped, "utf8");
      const entry = { id: c.id, pkg, className, filePath, lineOffset: hasPkg ? 0 : 1 };
      pkgToEntry.set(pkg, entry);
      remaining.push(entry);
    }

    let guard = 0;
    while (remaining.length > 0 && guard++ < 10) {
      const res = runJavacOnce(outDir, remaining, tmpDir);
      if (res.status === 0) {
        for (const e of remaining) outcomes.set(e.id, { passed: true, errors: [] });
        remaining = [];
        break;
      }
      const combined = `${res.stderr || ""}\n${res.stdout || ""}`;
      const errMap = parseJavacErrorsByPkg(combined, pkgToEntry);
      if (errMap.size === 0) {
        for (const e of remaining) {
          const single = runJavacOnce(outDir, [e], tmpDir);
          if (single.status === 0) {
            outcomes.set(e.id, { passed: true, errors: [] });
          } else {
            const out = `${single.stderr || ""}\n${single.stdout || ""}`;
            const parsed = parseJavacErrorsByPkg(out, pkgToEntry).get(e.id) || [out.trim().slice(0, 200)];
            outcomes.set(e.id, { passed: false, errors: parsed });
          }
        }
        remaining = [];
        break;
      }
      for (const [id, errs] of errMap.entries()) outcomes.set(id, { passed: false, errors: errs });
      remaining = remaining.filter((e) => !errMap.has(e.id));
    }
    for (const e of remaining) outcomes.set(e.id, { passed: false, errors: ["javac guard exceeded"] });
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
  return outcomes;
}

function batchVerifyJsAndTs(candidates) {
  const outcomes = new Map();
  if (candidates.length === 0) return outcomes;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-inline-node-"));
  try {
    for (const c of candidates) {
      const errs = [];
      if (c.lang === "typescript") {
        let strippedJs = null;
        try {
          if (typeof Module.stripTypeScriptTypes === "function") {
            strippedJs = Module.stripTypeScriptTypes(c.source);
          }
        } catch (err) {
          errs.push(`stripTypeScriptTypes SyntaxError: ${err.message.split(/\r?\n/)[0]}`);
        }
        if (strippedJs !== null) {
          const mjsPath = path.join(tmpDir, `${c.id}_${path.basename(c.filename, path.extname(c.filename))}.mjs`);
          fs.writeFileSync(mjsPath, strippedJs, "utf8");
          const chk = spawnSync(process.execPath, ["--check", mjsPath], {
            encoding: "utf8",
            windowsHide: true,
            timeout: 15000,
          });
          if (chk.status !== 0) {
            const msg = `${chk.stderr || ""}\n${chk.stdout || ""}`.trim().split(/\r?\n/).slice(0, 4).join(" | ");
            errs.push(`node --check (.mjs) exit ${chk.status}: ${msg}`);
          }
        }
      } else {
        const jsPath = path.join(tmpDir, `${c.id}_${path.basename(c.filename, path.extname(c.filename))}.js`);
        fs.writeFileSync(jsPath, c.source, "utf8");
        if (!/^\s*(?:import|export)\b/m.test(c.source)) {
          try {
            new vm.Script(c.source, { filename: c.filename });
          } catch (err) {
            errs.push(`vm.Script: ${err.message}`);
          }
        }
        const chk = spawnSync(process.execPath, ["--check", jsPath], {
          encoding: "utf8",
          windowsHide: true,
          timeout: 15000,
        });
        if (chk.status !== 0) {
          const msg = `${chk.stderr || ""}\n${chk.stdout || ""}`.trim().split(/\r?\n/).slice(0, 4).join(" | ");
          errs.push(`node --check exit ${chk.status}: ${msg}`);
        }
      }
      outcomes.set(c.id, { passed: errs.length === 0, errors: errs });
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
  return outcomes;
}

function batchVerifyPython(candidates) {
  const outcomes = new Map();
  if (candidates.length === 0) return outcomes;
  const probe = spawnSync(PYTHON, ["--version"], { encoding: "utf8", windowsHide: true });
  if (probe.status !== 0) {
    for (const c of candidates) outcomes.set(c.id, { passed: true, skipped: true, errors: [] });
    return outcomes;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-inline-py-"));
  try {
    const manifest = [];
    for (const c of candidates) {
      const afterPath = path.join(tmpDir, `${c.id}_after.py`);
      fs.writeFileSync(afterPath, c.source, "utf8");
      let beforePath = null;
      if (c.checkAstPreserved && c.beforeSource) {
        beforePath = path.join(tmpDir, `${c.id}_before.py`);
        fs.writeFileSync(beforePath, c.beforeSource, "utf8");
      }
      manifest.push({ id: c.id, afterPath, beforePath });
    }
    const manifestPath = path.join(tmpDir, "manifest.json");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");

    const pyScript = [
      "import ast, json, py_compile, sys",
      "def is_doc_expr(stmt):",
      "    return isinstance(stmt, ast.Expr) and isinstance(getattr(stmt, 'value', None), ast.Constant) and isinstance(stmt.value.value, str)",
      "def strip_docs(node):",
      "    for n in ast.walk(node):",
      "        if isinstance(n, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)) and hasattr(n, 'body'):",
      "            filtered = [s for s in n.body if not is_doc_expr(s)]",
      "            n.body = filtered or [ast.Pass()]",
      "    return node",
      "items = json.load(open(sys.argv[1], encoding='utf-8'))",
      "out = {}",
      "for it in items:",
      "    errs = []",
      "    try:",
      "        py_compile.compile(it['afterPath'], doraise=True)",
      "    except Exception as e:",
      "        errs.append(f'py_compile: {e}')",
      "    if not errs and it.get('beforePath'):",
      "        try:",
      "            b = strip_docs(ast.parse(open(it['beforePath'], encoding='utf-8').read()))",
      "            a = strip_docs(ast.parse(open(it['afterPath'], encoding='utf-8').read()))",
      "            if ast.dump(b) != ast.dump(a):",
      "                errs.append('python AST mismatch after stripping docstrings (executable code altered!)')",
      "        except Exception as e:",
      "            errs.append(f'ast compare error: {e}')",
      "    out[it['id']] = errs",
      "print(json.dumps(out))",
    ].join("\n");

    const res = spawnSync(PYTHON, ["-c", pyScript, manifestPath], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 20000,
    });
    if (res.status !== 0) {
      for (const c of candidates) {
        outcomes.set(c.id, { passed: false, errors: [`python verifier failed: ${(res.stderr || "").trim().slice(0, 200)}`] });
      }
      return outcomes;
    }
    const parsed = JSON.parse(res.stdout.trim());
    for (const c of candidates) {
      const errs = parsed[c.id] || [];
      outcomes.set(c.id, { passed: errs.length === 0, errors: errs });
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
  return outcomes;
}

function verifyGoSyntaxSanity(source) {
  const errs = [];
  const norm = String(source || "").replace(/\r\n?/g, "\n");
  if (!/^\s*package\s+[A-Za-z_]\w*/m.test(norm)) {
    errs.push("missing Go `package` declaration");
  }
  // Scan strings, raw strings, rune literals, comments, and bracket balance
  let i = 0;
  const n = norm.length;
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  while (i < n) {
    const c = norm[i];
    if (c === "/" && norm[i + 1] === "/") {
      while (i < n && norm[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && norm[i + 1] === "*") {
      const end = norm.indexOf("*/", i + 2);
      if (end < 0) {
        errs.push("unterminated /* block comment");
        break;
      }
      i = end + 2;
      continue;
    }
    if (c === "`") {
      const end = norm.indexOf("`", i + 1);
      if (end < 0) {
        errs.push("unterminated Go raw string literal `...`");
        break;
      }
      i = end + 1;
      continue;
    }
    if (c === '"' || c === "'") {
      const q = c;
      i++;
      while (i < n && norm[i] !== q && norm[i] !== "\n") {
        if (norm[i] === "\\") i++;
        i++;
      }
      if (norm[i] !== q) errs.push(`unterminated Go ${q} literal`);
      else i++;
      continue;
    }
    if (c === "{") brace++;
    else if (c === "}") brace--;
    else if (c === "(") paren++;
    else if (c === ")") paren--;
    else if (c === "[") bracket++;
    else if (c === "]") bracket--;
    if (brace < 0 || paren < 0 || bracket < 0) {
      errs.push(`negative bracket balance at offset ${i}`);
      break;
    }
    i++;
  }
  if (brace !== 0 || paren !== 0 || bracket !== 0) {
    errs.push(`unbalanced brackets: {}=${brace} ()=${paren} []=${bracket}`);
  }
  return { passed: errs.length === 0, errors: errs };
}

// ══════════════════════════════════════════════════════════════════════
// 28 LIVE SCENARIOS (14 Feature 1 Inline Edit + 14 Feature 2 Comment Gen)
// ══════════════════════════════════════════════════════════════════════

const CASES = [
  // ── FEATURE 1: LIVE SELECTION INLINE EDIT (IE01..IE14) ─────────────

  {
    id: "IE01",
    category: "F1",
    subcat: "Optimize",
    lang: "java",
    filename: "OrderAggregator.java",
    title: "Java Optimize: verbose nested loops & manual dedup",
    command: "dsAutocomplete.inlineEditOptimize",
    javacCheck: true,
    expectedOuterIndent: "    ",
    mustMatch: [/\bBigDecimal\s+summarizeActiveTotals\s*\(/],
    fixture: String.raw`import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.List;

public class OrderAggregator {
    public record LineItem(String sku, boolean active, int quantity, BigDecimal unitPrice) {}

⟦SEL⟧    public BigDecimal summarizeActiveTotals(List<LineItem> items) {
        if (items == null) {
            return BigDecimal.ZERO;
        }
        List<String> seenSkus = new ArrayList<String>();
        BigDecimal total = BigDecimal.ZERO;
        for (int i = 0; i < items.size(); i++) {
            LineItem item = items.get(i);
            if (item != null) {
                if (item.active() == true) {
                    if (item.quantity() > 0 && item.unitPrice() != null) {
                        boolean duplicate = false;
                        for (int j = 0; j < seenSkus.size(); j++) {
                            if (seenSkus.get(j).equals(item.sku())) {
                                duplicate = true;
                                break;
                            }
                        }
                        if (!duplicate) {
                            seenSkus.add(item.sku());
                            BigDecimal line = item.unitPrice().multiply(BigDecimal.valueOf(item.quantity()));
                            total = total.add(line);
                        }
                    }
                }
            }
        }
        return total;
    }⟦/SEL⟧
}
`,
  },

  {
    id: "IE02",
    category: "F1",
    subcat: "Optimize",
    lang: "python",
    filename: "user_metrics.py",
    title: "Python Optimize: verbose nested loops & manual dict accumulators",
    command: "dsAutocomplete.inlineEditOptimize",
    pyCheck: true,
    expectedOuterIndent: "    ",
    mustMatch: [/def\s+compute_department_averages\s*\(/],
    fixture: String.raw`class MetricsAnalyzer:
    def __init__(self, min_score: float = 0.0):
        self.min_score = min_score

⟦SEL⟧    def compute_department_averages(self, records: list[dict]) -> dict[str, float]:
        totals = {}
        counts = {}
        for i in range(0, len(records)):
            rec = records[i]
            if rec is not None:
                if "dept" in rec and "score" in rec:
                    if rec["active"] == True:
                        if rec["score"] >= self.min_score:
                            dept = rec["dept"]
                            if dept not in totals:
                                totals[dept] = 0.0
                                counts[dept] = 0
                            totals[dept] = totals[dept] + float(rec["score"])
                            counts[dept] = counts[dept] + 1
        result = {}
        for dept in totals.keys():
            if counts[dept] > 0:
                result[dept] = round(totals[dept] / counts[dept], 2)
        return result⟦/SEL⟧
`,
  },

  {
    id: "IE03",
    category: "F1",
    subcat: "Optimize",
    lang: "javascript",
    filename: "cart_pricing.js",
    title: "JS Optimize: QuickPick '优化这段代码' on nested conditionals",
    command: "dsAutocomplete.inlineEdit",
    quickPickInput: "优化这段代码",
    jsCheck: true,
    expectedOuterIndent: "",
    mustMatch: [/function\s+calculateCartBreakdown\s*\(/],
    fixture: String.raw`"use strict";

⟦SEL⟧function calculateCartBreakdown(items, vipTier) {
  var subtotal = 0;
  var taxableSubtotal = 0;
  if (items !== null && items !== undefined) {
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (it !== null && it !== undefined) {
        if (it.qty > 0 && it.price > 0) {
          subtotal = subtotal + it.qty * it.price;
          if (it.taxable === true) {
            taxableSubtotal = taxableSubtotal + it.qty * it.price;
          }
        }
      }
    }
  }
  var discountRate = 0;
  if (vipTier === "PLATINUM") {
    discountRate = 0.15;
  } else {
    if (vipTier === "GOLD") {
      discountRate = 0.10;
    } else {
      if (vipTier === "SILVER") {
        discountRate = 0.05;
      } else {
        discountRate = 0;
      }
    }
  }
  var discount = subtotal * discountRate;
  var tax = (taxableSubtotal * (1 - discountRate)) * 0.08;
  return {
    subtotal: Number(subtotal.toFixed(2)),
    discount: Number(discount.toFixed(2)),
    tax: Number(tax.toFixed(2)),
    finalTotal: Number((subtotal - discount + tax).toFixed(2)),
  };
}⟦/SEL⟧

module.exports = { calculateCartBreakdown };
`,
  },

  {
    id: "IE04",
    category: "F1",
    subcat: "FixBugs",
    lang: "java",
    filename: "AuthTokenValidator.java",
    title: "Java FixBugs: NPE before null check + off-by-one <= + String ==",
    command: "dsAutocomplete.inlineEditFixBugs",
    javacCheck: true,
    expectedOuterIndent: "    ",
    mustMatch: [/boolean\s+hasAdminOrTargetRole\s*\(/, /\.equals\s*\(/],
    mustNotMatchCode: [/==\s*"ADMIN"/, /i\s*<=\s*roles\.length/],
    fixture: String.raw`import java.util.Objects;

public class AuthTokenValidator {
⟦SEL⟧    public boolean hasAdminOrTargetRole(String rawHeader, String requiredRole) {
        String cleaned = rawHeader.trim();
        if (rawHeader == null || cleaned.isEmpty()) {
            return false;
        }
        String[] roles = cleaned.split(",");
        for (int i = 0; i <= roles.length; i++) {
            String role = roles[i].trim();
            if (role == "ADMIN" || role == requiredRole) {
                return true;
            }
        }
        return false;
    }⟦/SEL⟧
}
`,
  },

  {
    id: "IE05",
    category: "F1",
    subcat: "FixBugs",
    lang: "python",
    filename: "batch_collector.py",
    title: "Python FixBugs: mutable default arg [] + range off-by-one",
    command: "dsAutocomplete.inlineEditFixBugs",
    pyCheck: true,
    expectedOuterIndent: "",
    mustMatch: [/def\s+collect_positive_scores\s*\(/, /\bNone\b/],
    mustNotMatchCode: [
      /def\s+collect_positive_scores\s*\([^)]*=\s*\[\s*\]/,
      /range\s*\(\s*len\s*\(\s*scores\s*\)\s*\+\s*1\s*\)/,
    ],
    fixture: String.raw`⟦SEL⟧def collect_positive_scores(scores: list[int], history: list[int] = []) -> list[int]:
    for idx in range(len(scores) + 1):
        val = scores[idx]
        if val > 0:
            history.append(val)
    return history⟦/SEL⟧


def summarize_max(values: list[int]) -> int:
    return max(values) if values else 0
`,
  },

  {
    id: "IE06",
    category: "F1",
    subcat: "FixBugs",
    lang: "javascript",
    filename: "order_fetcher.js",
    title: "JS FixBugs: missing await on async calls + accidental = in if",
    command: "dsAutocomplete.inlineEditFixBugs",
    jsCheck: true,
    expectedOuterIndent: "",
    mustMatch: [/async\s+function\s+fetchPaidOrderIds\s*\(/, /\bawait\b/],
    mustNotMatchCode: [/if\s*\(\s*order\.paid\s*=\s*true\s*\)/, /i\s*<=\s*payload\.orders\.length/],
    fixture: String.raw`"use strict";

⟦SEL⟧async function fetchPaidOrderIds(apiClient, userId) {
  const response = apiClient.fetchUserOrders(userId);
  const payload = response.json();
  const paidIds = [];
  for (let i = 0; i <= payload.orders.length; i++) {
    const order = payload.orders[i];
    if (order.paid = true) {
      paidIds.push(order.id);
    }
  }
  return paidIds;
}⟦/SEL⟧

module.exports = { fetchPaidOrderIds };
`,
  },

  {
    id: "IE07",
    category: "F1",
    subcat: "FixBugs",
    lang: "go",
    filename: "worker_pool.go",
    title: "Go FixBugs: nil map write panic + slice <= off-by-one",
    command: "dsAutocomplete.inlineEdit",
    quickPickInput: "找出这段代码里的bug并修复",
    goSyntaxCheck: true,
    expectedOuterIndent: "",
    mustMatch: [/func\s+AggregateTagCounts\s*\(/, /make\s*\(\s*map\[string\]int/],
    mustNotMatchCode: [/i\s*<=\s*len\s*\(\s*tags\s*\)/],
    fixture: String.raw`package worker

import "strings"

⟦SEL⟧func AggregateTagCounts(tags []string) map[string]int {
	var counts map[string]int
	for i := 0; i <= len(tags); i++ {
		cleaned := strings.TrimSpace(tags[i])
		if cleaned != "" {
			counts[cleaned]++
		}
	}
	return counts
}⟦/SEL⟧
`,
  },

  {
    id: "IE08",
    category: "F1",
    subcat: "Validation",
    lang: "java",
    filename: "TransferService.java",
    title: "Java Validation: QuickPick '补充参数校验与异常处理' on transfer()",
    command: "dsAutocomplete.inlineEdit",
    quickPickInput: "补充参数校验与异常处理",
    javacCheck: true,
    expectedOuterIndent: "    ",
    mustMatch: [/BigDecimal\s+transfer\s*\(/, /\bthrow\s+new\b|requireNonNull/],
    fixture: String.raw`import java.math.BigDecimal;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.ConcurrentHashMap;

public class TransferService {
    private final Map<String, BigDecimal> ledger = new ConcurrentHashMap<>();

    public void seedAccount(String accountId, BigDecimal initialBalance) {
        ledger.put(accountId, initialBalance);
    }

⟦SEL⟧    public BigDecimal transfer(String fromAccount, String toAccount, BigDecimal amount) {
        BigDecimal fromBalance = ledger.get(fromAccount);
        BigDecimal toBalance = ledger.getOrDefault(toAccount, BigDecimal.ZERO);
        BigDecimal updatedFrom = fromBalance.subtract(amount);
        ledger.put(fromAccount, updatedFrom);
        ledger.put(toAccount, toBalance.add(amount));
        return updatedFrom;
    }⟦/SEL⟧
}
`,
  },

  {
    id: "IE09",
    category: "F1",
    subcat: "Validation",
    lang: "typescript",
    filename: "payment_handler.ts",
    title: "TS Validation: '补充参数校验与异常处理' on async refund handler",
    command: "dsAutocomplete.inlineEdit",
    quickPickInput: "补充参数校验与异常处理",
    tsCheck: true,
    expectedOuterIndent: "",
    mustMatch: [/async\s+function\s+handleRefundRequest\s*\(/, /\b(?:try|throw\s+new)\b/],
    fixture: String.raw`export interface RefundPayload {
  orderId: string;
  amountCents: number;
  reason?: string;
}

export interface RefundResult {
  ok: boolean;
  refundId?: string;
  errorCode?: string;
  message?: string;
}

export interface PaymentGateway {
  submitRefund(orderId: string, amountCents: number, reason: string): Promise<{ id: string }>;
}

⟦SEL⟧export async function handleRefundRequest(
  req: RefundPayload,
  gateway: PaymentGateway
): Promise<RefundResult> {
  const receipt = await gateway.submitRefund(req.orderId.trim(), req.amountCents, req.reason || "USER_REQUEST");
  return {
    ok: true,
    refundId: receipt.id,
  };
}⟦/SEL⟧
`,
  },

  {
    id: "IE10",
    category: "F1",
    subcat: "CustomPrompt",
    lang: "java",
    filename: "SalesReportService.java",
    title: "Java Custom Prompt: '把这段改为使用 Java Stream API'",
    command: "dsAutocomplete.inlineEdit",
    quickPickInput: "把这段改为使用 Java Stream API",
    javacCheck: true,
    expectedOuterIndent: "    ",
    mustMatch: [/List<String>\s+topPaidCategories\s*\(/, /\.stream\s*\(\s*\)/],
    fixture: String.raw`import java.math.BigDecimal;
import java.util.*;
import java.util.function.*;
import java.util.stream.*;

public class SalesReportService {
    public record SaleOrder(String id, String category, boolean paid, BigDecimal amount) {}

⟦SEL⟧    public List<String> topPaidCategories(List<SaleOrder> orders, BigDecimal minOrderAmount, int limit) {
        if (orders == null || orders.isEmpty() || limit <= 0) {
            return List.of();
        }
        Map<String, BigDecimal> sumByCategory = new HashMap<>();
        for (SaleOrder order : orders) {
            if (order != null && order.paid() && order.category() != null && order.amount() != null) {
                if (order.amount().compareTo(minOrderAmount) >= 0) {
                    sumByCategory.merge(order.category(), order.amount(), BigDecimal::add);
                }
            }
        }
        List<Map.Entry<String, BigDecimal>> entries = new ArrayList<>(sumByCategory.entrySet());
        entries.sort((a, b) -> b.getValue().compareTo(a.getValue()));
        List<String> top = new ArrayList<>();
        for (int i = 0; i < Math.min(limit, entries.size()); i++) {
            top.add(entries.get(i).getKey());
        }
        return top;
    }⟦/SEL⟧
}
`,
  },

  {
    id: "IE11",
    category: "F1",
    subcat: "CustomPrompt",
    lang: "go",
    filename: "retry_client.go",
    title: "Go Custom Prompt: context cancellation + exponential backoff",
    command: "dsAutocomplete.inlineEdit",
    quickPickInput: "改为支持 context.Context 取消与指数退避等待的重试逻辑，保持函数签名不变",
    goSyntaxCheck: true,
    expectedOuterIndent: "",
    mustMatch: [/func\s+DoWithRetry\s*\(/, /ctx\.(?:Done|Err)\s*\(/],
    fixture: String.raw`package retry

import (
	"context"
	"errors"
	"time"
)

⟦SEL⟧func DoWithRetry(ctx context.Context, maxAttempts int, baseDelay time.Duration, op func() error) error {
	if maxAttempts <= 0 {
		return errors.New("maxAttempts must be positive")
	}
	var lastErr error
	for attempt := 0; attempt < maxAttempts; attempt++ {
		lastErr = op()
		if lastErr == nil {
			return nil
		}
		time.Sleep(baseDelay)
	}
	return lastErr
}⟦/SEL⟧
`,
  },

  {
    id: "IE12",
    category: "F1",
    subcat: "SubLine",
    lang: "java",
    filename: "DiscountRuleEngine.java",
    title: "Java Sub-line expression replacement inside if (...) condition",
    command: "dsAutocomplete.inlineEdit",
    quickPickInput: "改为：订单金额大于等于 200 且 VIP 等级大于等于 2，或者订单金额大于等于 1000",
    javacCheck: true,
    subLine: true,
    mustMatch: [/200/, /1000/, /\|\|/],
    mustNotMatch: [/\n/, /^\s*if\s*\(/, /\{\s*$/],
    checkFn({ afterText, callsSlice }) {
      const errs = [];
      const userPrompt = callsSlice[0]?.requestBody?.messages?.[1]?.content || "";
      if (!userPrompt.includes("行内片段替换")) {
        errs.push("SUBLINE_MODE_NOT_DETECTED: prompt did not use 行内片段替换 mode");
      }
      const lines = afterText.split("\n");
      const ifLine = lines.find((l) => l.includes("200") && l.includes("1000"));
      if (!ifLine || !/^\s{8}if\s*\(.+\)\s*\{\s*$/.test(ifLine)) {
        errs.push(`BROKEN_SURROUNDING_LINE: expected intact '        if (...) {' line, got ${JSON.stringify(ifLine)}`);
      }
      return errs;
    },
    fixture: String.raw`public class DiscountRuleEngine {
    public double computeDiscountRate(double orderAmount, int vipLevel) {
        if (⟦SEL⟧orderAmount > 100 && vipLevel == 1⟦/SEL⟧) {
            return 0.15;
        }
        return 0.0;
    }
}
`,
  },

  {
    id: "IE13",
    category: "F1",
    subcat: "MultiMethodTripleNewline",
    lang: "java",
    filename: "InventoryLedger.java",
    title: "Java Multi-method selection with \\n\\n\\n (verifies non-truncation)",
    command: "dsAutocomplete.inlineEdit",
    quickPickInput: "为这三个方法补充 sku 判空与 quantity 必须大于 0 的参数校验，保持三个方法签名不变",
    javacCheck: true,
    expectedOuterIndent: "    ",
    mustMatch: [
      /\bvoid\s+reserveStock\s*\(/,
      /\bvoid\s+releaseStock\s*\(/,
      /\bvoid\s+commitStock\s*\(/,
      /\bthrow\s+new\s+IllegalArgumentException\b/,
    ],
    fixture: String.raw`import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

public class InventoryLedger {
    private final Map<String, Integer> available = new ConcurrentHashMap<>();
    private final Map<String, Integer> reserved = new ConcurrentHashMap<>();

⟦SEL⟧    public void reserveStock(String sku, int quantity) {
        int cur = available.getOrDefault(sku, 0);
        if (cur < quantity) {
            throw new IllegalStateException("insufficient stock for " + sku);
        }
        available.put(sku, cur - quantity);
        reserved.merge(sku, quantity, Integer::sum);
    }


    public void releaseStock(String sku, int quantity) {
        int curReserved = reserved.getOrDefault(sku, 0);
        int delta = Math.min(curReserved, quantity);
        reserved.put(sku, curReserved - delta);
        available.merge(sku, delta, Integer::sum);
    }


    public void commitStock(String sku, int quantity) {
        int curReserved = reserved.getOrDefault(sku, 0);
        if (curReserved < quantity) {
            throw new IllegalStateException("insufficient reserved stock for " + sku);
        }
        reserved.put(sku, curReserved - quantity);
    }⟦/SEL⟧
}
`,
  },

  {
    id: "IE14",
    category: "F1",
    subcat: "CRLF",
    lang: "java",
    eol: "\r\n",
    tripleClickNextLineStart: true,
    filename: "CrlfRetryHelper.java",
    title: "Java Windows CRLF \\r\\n + triple-click block selection",
    command: "dsAutocomplete.inlineEditOptimize",
    javacCheck: true,
    expectedOuterIndent: "    ",
    mustMatch: [/\blong\s+computeBackoffMillis\s*\(/],
    checkFn({ afterText }) {
      const errs = [];
      if (!afterText.includes("public boolean isRetryableStatus(int httpStatus)")) {
        errs.push("TRIPLE_CLICK_ATE_NEXT_LINE: sibling method after selection was overwritten");
      }
      return errs;
    },
    fixture: String.raw`public class CrlfRetryHelper {
⟦SEL⟧    public long computeBackoffMillis(int attempt, long baseDelayMs, long maxDelayMs) {
        if (attempt <= 0) {
            return baseDelayMs;
        }
        long current = baseDelayMs;
        for (int i = 0; i < attempt; i++) {
            current = current * 2L;
            if (current > maxDelayMs) {
                current = maxDelayMs;
                break;
            }
        }
        if (current < 0L) {
            current = maxDelayMs;
        }
        return current;
    }⟦/SEL⟧

    public boolean isRetryableStatus(int httpStatus) {
        return httpStatus == 429 || (httpStatus >= 500 && httpStatus < 600);
    }
}
`,
  },

  {
    id: "IE15",
    category: "F1",
    subcat: "SubLineTS",
    lang: "typescript",
    filename: "event_router.ts",
    title: "TS Sub-line lambda predicate replacement inside .filter(...)",
    command: "dsAutocomplete.inlineEdit",
    quickPickInput: "改为过滤 priority 大于等于 8 且未归档 (!e.archived) 的事件",
    tsCheck: true,
    subLine: true,
    mustMatch: [/8/, /!\s*e\.archived|e\.archived\s*===\s*false/],
    mustNotMatch: [/\n/, /\.filter\s*\(/],
    checkFn({ afterText, callsSlice }) {
      const errs = [];
      const userPrompt = callsSlice[0]?.requestBody?.messages?.[1]?.content || "";
      if (!userPrompt.includes("行内片段替换")) {
        errs.push("SUBLINE_MODE_NOT_DETECTED: prompt did not use 行内片段替换 mode");
      }
      if (!afterText.includes("return events.filter(") || !afterText.includes(").map((e) => e.id);")) {
        errs.push("BROKEN_SURROUNDING_TS_CHAIN: surrounding .filter(...)...map(...) chain was damaged");
      }
      return errs;
    },
    fixture: String.raw`export interface RoutedEvent {
  id: string;
  priority: number;
  archived: boolean;
}

export function selectUrgentEventIds(events: RoutedEvent[]): string[] {
  return events.filter(⟦SEL⟧(e) => e.priority > 5⟦/SEL⟧).map((e) => e.id);
}
`,
  },

  {
    id: "IE16",
    category: "F1",
    subcat: "SubLineFixBugs",
    lang: "java",
    filename: "RoleGuardSubline.java",
    title: "Java Sub-line inlineEditFixBugs on `role == \"ADMIN\"` before `&& enabled`",
    command: "dsAutocomplete.inlineEditFixBugs",
    javacCheck: true,
    subLine: true,
    mustMatch: [/\.equals\s*\(/],
    mustNotMatch: [/\n/, /==\s*"ADMIN"/],
    fixture: String.raw`public class RoleGuardSubline {
    public boolean canAccessConsole(String role, boolean enabled) {
        if (⟦SEL⟧role == "ADMIN"⟦/SEL⟧ && enabled) {
            return true;
        }
        return false;
    }
}
`,
  },

  // ── FEATURE 2: LIVE CONTEXT MENU COMMENT GENERATION (CG01..CG15) ───

  {
    id: "CG01",
    category: "F2",
    subcat: "SelectionJava",
    lang: "java",
    filename: "PaymentCalculator.java",
    title: "Java Selection generateComments: complex installment method",
    command: "dsAutocomplete.generateComments",
    javacCheck: true,
    expectComments: { doc: true, inline: true },
    expectedOuterIndent: "    ",
    fixture: String.raw`import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.ArrayList;
import java.util.List;

public class PaymentCalculator {
⟦SEL⟧    public List<BigDecimal> calculateInstallmentSchedule(BigDecimal principal, BigDecimal annualRate, int months) {
        if (principal == null || principal.compareTo(BigDecimal.ZERO) <= 0) {
            throw new IllegalArgumentException("principal must be positive");
        }
        if (months <= 0 || months > 360) {
            throw new IllegalArgumentException("months out of range");
        }
        List<BigDecimal> schedule = new ArrayList<>(months);
        BigDecimal baseShare = principal.divide(BigDecimal.valueOf(months), 2, RoundingMode.DOWN);
        BigDecimal monthlyRate = annualRate == null
                ? BigDecimal.ZERO
                : annualRate.divide(BigDecimal.valueOf(12), 6, RoundingMode.HALF_UP);
        BigDecimal allocatedPrincipal = BigDecimal.ZERO;
        for (int m = 1; m <= months; m++) {
            BigDecimal currentPrincipal = (m == months)
                    ? principal.subtract(allocatedPrincipal)
                    : baseShare;
            BigDecimal remaining = principal.subtract(allocatedPrincipal);
            BigDecimal interest = remaining.multiply(monthlyRate).setScale(2, RoundingMode.HALF_UP);
            schedule.add(currentPrincipal.add(interest));
            allocatedPrincipal = allocatedPrincipal.add(currentPrincipal);
        }
        return schedule;
    }⟦/SEL⟧
}
`,
  },

  {
    id: "CG02",
    category: "F2",
    subcat: "SelectionJavaClass",
    lang: "java",
    filename: "LruSegment.java",
    title: "Java Selection generateComments: generic inner LRU cache class",
    command: "dsAutocomplete.generateComments",
    javacCheck: true,
    expectComments: { doc: true, inline: false },
    expectedOuterIndent: "    ",
    fixture: String.raw`import java.util.LinkedHashMap;
import java.util.Map;

public class LruSegment {
⟦SEL⟧    public static final class BoundedSegment<K, V> {
        private final int capacity;
        private final LinkedHashMap<K, V> storage;

        public BoundedSegment(int capacity) {
            if (capacity <= 0) {
                throw new IllegalArgumentException("capacity must be positive");
            }
            this.capacity = capacity;
            this.storage = new LinkedHashMap<>(capacity, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<K, V> eldest) {
                    return size() > BoundedSegment.this.capacity;
                }
            };
        }

        public synchronized V get(K key) {
            return storage.get(key);
        }

        public synchronized V put(K key, V value) {
            return storage.put(key, value);
        }
    }⟦/SEL⟧
}
`,
  },

  {
    id: "CG03",
    category: "F2",
    subcat: "SelectionJavaStringTrap",
    lang: "java",
    filename: "EndpointNormalizer.java",
    title: "Java Selection generateComments: strings containing // and /*",
    command: "dsAutocomplete.generateComments",
    javacCheck: true,
    expectComments: { doc: true, inline: false },
    expectedOuterIndent: "    ",
    fixture: String.raw`public class EndpointNormalizer {
⟦SEL⟧    public String normalizeEndpoint(String baseUrl, String rawPath) {
        if (baseUrl == null || baseUrl.isBlank()) {
            throw new IllegalArgumentException("baseUrl required");
        }
        String base = baseUrl.trim();
        if (!base.startsWith("https://") && !base.startsWith("http://")) {
            base = "https://" + base;
        }
        while (base.endsWith("/")) {
            base = base.substring(0, base.length() - 1);
        }
        String path = rawPath == null ? "" : rawPath.trim();
        if (path.endsWith("/*")) {
            path = path.substring(0, path.length() - 2);
        }
        while (path.contains("//")) {
            path = path.replace("//", "/");
        }
        if (!path.isEmpty() && !path.startsWith("/")) {
            path = "/" + path;
        }
        return base + path;
    }⟦/SEL⟧
}
`,
  },

  {
    id: "CG04",
    category: "F2",
    subcat: "SelectionJavaCRLF",
    lang: "java",
    eol: "\r\n",
    filename: "CrlfChecksumUtil.java",
    title: "Java CRLF Selection generateComments: CRC16 bit-shift loop",
    command: "dsAutocomplete.generateComments",
    javacCheck: true,
    expectComments: { doc: true, inline: true },
    expectedOuterIndent: "    ",
    fixture: String.raw`public class CrlfChecksumUtil {
⟦SEL⟧    public static int crc16Ccitt(byte[] payload, int offset, int length) {
        if (payload == null || offset < 0 || length < 0 || offset + length > payload.length) {
            throw new IllegalArgumentException("invalid buffer slice");
        }
        int crc = 0xFFFF;
        for (int i = offset; i < offset + length; i++) {
            crc ^= (payload[i] & 0xFF) << 8;
            for (int bit = 0; bit < 8; bit++) {
                if ((crc & 0x8000) != 0) {
                    crc = ((crc << 1) ^ 0x1021) & 0xFFFF;
                } else {
                    crc = (crc << 1) & 0xFFFF;
                }
            }
        }
        return crc;
    }⟦/SEL⟧
}
`,
  },

  {
    id: "CG05",
    category: "F2",
    subcat: "SelectionPython",
    lang: "python",
    filename: "rate_limiter.py",
    title: "Python Selection generateComments: sliding window (\"\"\" + #)",
    command: "dsAutocomplete.generateComments",
    pyCheck: true,
    pyAstPreserved: true,
    expectComments: { doc: true, inline: true },
    expectedOuterIndent: "",
    fixture: String.raw`from collections import deque

⟦SEL⟧def allow_sliding_window(
    buckets: dict[str, deque],
    tenant_id: str,
    route: str,
    now_ts: float,
    window_sec: float,
    max_requests: int,
) -> tuple[bool, int]:
    bucket_key = f"{tenant_id}#route:{route}"
    q = buckets.setdefault(bucket_key, deque())
    cutoff = now_ts - window_sec
    while q and q[0] <= cutoff:
        q.popleft()
    if len(q) >= max_requests:
        return False, 0
    q.append(now_ts)
    remaining = max_requests - len(q)
    return True, remaining⟦/SEL⟧
`,
  },

  {
    id: "CG06",
    category: "F2",
    subcat: "SelectionPythonClass",
    lang: "python",
    filename: "circuit_breaker.py",
    title: "Python Selection generateComments: indented class methods",
    command: "dsAutocomplete.generateComments",
    pyCheck: true,
    pyAstPreserved: true,
    expectComments: { doc: true, inline: false },
    expectedOuterIndent: "    ",
    fixture: String.raw`class CircuitBreaker:
    def __init__(self, failure_threshold: int = 5, recovery_timeout: float = 30.0):
        self.failure_threshold = failure_threshold
        self.recovery_timeout = recovery_timeout
        self.failures = 0
        self.state = "CLOSED"
        self.opened_at = 0.0

⟦SEL⟧    def can_execute(self, now_ts: float) -> bool:
        if self.state == "CLOSED":
            return True
        if self.state == "OPEN" and (now_ts - self.opened_at) >= self.recovery_timeout:
            self.state = "HALF_OPEN"
            return True
        return self.state == "HALF_OPEN"

    def record_result(self, succeeded: bool, now_ts: float) -> str:
        if succeeded:
            self.failures = 0
            self.state = "CLOSED"
        else:
            self.failures += 1
            if self.state == "HALF_OPEN" or self.failures >= self.failure_threshold:
                self.state = "OPEN"
                self.opened_at = now_ts
        return self.state⟦/SEL⟧
`,
  },

  {
    id: "CG07",
    category: "F2",
    subcat: "SelectionTS",
    lang: "typescript",
    filename: "async_batch_queue.ts",
    title: "TS Selection generateComments: generic AsyncBatchQueue (/** + //)",
    command: "dsAutocomplete.generateComments",
    tsCheck: true,
    expectComments: { doc: true, inline: false },
    expectedOuterIndent: "",
    fixture: String.raw`export interface BatchJob<T, R> {
  item: T;
  resolve: (value: R) => void;
  reject: (reason?: unknown) => void;
}

⟦SEL⟧export class AsyncBatchQueue<T, R> {
  private readonly maxBatchSize: number;
  private readonly processor: (items: T[]) => Promise<R[]>;
  private pending: Array<BatchJob<T, R>> = [];
  private scheduled = false;

  constructor(maxBatchSize: number, processor: (items: T[]) => Promise<R[]>) {
    this.maxBatchSize = Math.max(1, maxBatchSize);
    this.processor = processor;
  }

  enqueue(item: T): Promise<R> {
    return new Promise<R>((resolve, reject) => {
      this.pending.push({ item, resolve, reject });
      if (this.pending.length >= this.maxBatchSize) {
        void this.flush();
      } else if (!this.scheduled) {
        this.scheduled = true;
        queueMicrotask(() => void this.flush());
      }
    });
  }

  async flush(): Promise<void> {
    this.scheduled = false;
    if (this.pending.length === 0) return;
    const chunk = this.pending.splice(0, this.maxBatchSize);
    try {
      const outputs = await this.processor(chunk.map((c) => c.item));
      chunk.forEach((job, idx) => job.resolve(outputs[idx]));
    } catch (err) {
      chunk.forEach((job) => job.reject(err));
    }
  }
}⟦/SEL⟧
`,
  },

  {
    id: "CG08",
    category: "F2",
    subcat: "SelectionJS",
    lang: "javascript",
    filename: "query_parser.js",
    title: "JS Selection generateComments: query parser with regex & templates",
    command: "dsAutocomplete.generateComments",
    jsCheck: true,
    expectComments: { doc: false, inline: true },
    expectedOuterIndent: "",
    fixture: [
      '"use strict";',
      "",
      "⟦SEL⟧function parseSearchFilter(rawInput, allowedFields) {",
      "  const filters = {};",
      "  const terms = [];",
      '  if (typeof rawInput !== "string" || !rawInput.trim()) {',
      '    return { filters, terms, normalized: "" };',
      "  }",
      '  const tokens = rawInput.trim().match(/(?:[^\\s"]+|"[^"]*")+/g) || [];',
      "  for (const token of tokens) {",
      '    const colonIdx = token.indexOf(":");',
      '    if (colonIdx > 0 && !token.startsWith("http://") && !token.startsWith("https://")) {',
      "      const key = token.slice(0, colonIdx).toLowerCase();",
      '      const rawVal = token.slice(colonIdx + 1).replace(/^[\'"]|[\'"]$/g, "");',
      "      if (allowedFields.includes(key) && rawVal.length > 0) {",
      "        filters[key] = rawVal;",
      "        continue;",
      "      }",
      "    }",
      '    terms.push(token.replace(/^[\'"]|[\'"]$/g, ""));',
      "  }",
      "  const normalized = [",
      "    ...Object.entries(filters).map(([k, v]) => `${k}:${v}`),",
      "    ...terms,",
      '  ].join(" ");',
      "  return { filters, terms, normalized };",
      "}⟦/SEL⟧",
      "",
      "module.exports = { parseSearchFilter };",
      "",
    ].join("\n"),
  },

  {
    id: "CG09",
    category: "F2",
    subcat: "SelectionGo",
    lang: "go",
    filename: "consistent_hash.go",
    title: "Go Selection generateComments: ConsistentHash ring struct & lookup",
    command: "dsAutocomplete.generateComments",
    goSyntaxCheck: true,
    expectComments: { doc: true, inline: false },
    expectedOuterIndent: "",
    fixture: String.raw`package cluster

import (
	"hash/crc32"
	"sort"
	"strconv"
)

⟦SEL⟧type HashRing struct {
	replicas int
	keys     []uint32
	ring     map[uint32]string
}

func NewHashRing(replicas int, nodes []string) *HashRing {
	if replicas <= 0 {
		replicas = 32
	}
	hr := &HashRing{
		replicas: replicas,
		ring:     make(map[uint32]string),
	}
	for _, node := range nodes {
		for i := 0; i < replicas; i++ {
			vkey := crc32.ChecksumIEEE([]byte(strconv.Itoa(i) + "#" + node))
			hr.keys = append(hr.keys, vkey)
			hr.ring[vkey] = node
		}
	}
	sort.Slice(hr.keys, func(i, j int) bool { return hr.keys[i] < hr.keys[j] })
	return hr
}

func (hr *HashRing) PickNode(routingKey string) string {
	if len(hr.keys) == 0 {
		return ""
	}
	hash := crc32.ChecksumIEEE([]byte(routingKey))
	idx := sort.Search(len(hr.keys), func(i int) bool { return hr.keys[i] >= hash })
	if idx == len(hr.keys) {
		idx = 0
	}
	return hr.ring[hr.keys[idx]]
}⟦/SEL⟧
`,
  },

  {
    id: "CG10",
    category: "F2",
    subcat: "WholeFileJava",
    lang: "java",
    wholeFile: true,
    filename: "OrderSettlementEngine.java",
    title: "Whole-file Java generateFileComments: imports, fields, ctor, 3 methods + \\n\\n\\n",
    command: "dsAutocomplete.generateFileComments",
    javacCheck: true,
    expectComments: { doc: true, inline: true },
    mustMatch: [
      /\bclass\s+OrderSettlementEngine\b/,
      /\bBigDecimal\s+computeGrossTotal\s*\(/,
      /\bBigDecimal\s+computePlatformFee\s*\(/,
      /\bMap<String,\s*BigDecimal>\s+settleMerchantPayout\s*\(/,
    ],
    fixture: String.raw`package com.acme.settlement;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;


public class OrderSettlementEngine {
    public record SettlementLine(String sku, int quantity, BigDecimal unitPrice, BigDecimal discountAmount) {}

    private final BigDecimal feeRate;
    private final BigDecimal minFee;

    public OrderSettlementEngine(BigDecimal feeRate, BigDecimal minFee) {
        this.feeRate = Objects.requireNonNull(feeRate, "feeRate");
        this.minFee = Objects.requireNonNull(minFee, "minFee");
    }


    public BigDecimal computeGrossTotal(List<SettlementLine> lines) {
        if (lines == null || lines.isEmpty()) {
            return BigDecimal.ZERO.setScale(2, RoundingMode.HALF_UP);
        }
        BigDecimal sum = BigDecimal.ZERO;
        for (SettlementLine line : lines) {
            if (line == null || line.quantity() <= 0 || line.unitPrice() == null) {
                continue;
            }
            BigDecimal gross = line.unitPrice().multiply(BigDecimal.valueOf(line.quantity()));
            BigDecimal disc = line.discountAmount() == null ? BigDecimal.ZERO : line.discountAmount();
            BigDecimal netLine = gross.subtract(disc).max(BigDecimal.ZERO);
            sum = sum.add(netLine);
        }
        return sum.setScale(2, RoundingMode.HALF_UP);
    }


    public BigDecimal computePlatformFee(BigDecimal grossTotal) {
        if (grossTotal == null || grossTotal.compareTo(BigDecimal.ZERO) <= 0) {
            return BigDecimal.ZERO.setScale(2, RoundingMode.HALF_UP);
        }
        BigDecimal rawFee = grossTotal.multiply(feeRate).setScale(2, RoundingMode.HALF_UP);
        return rawFee.max(minFee).min(grossTotal);
    }


    public Map<String, BigDecimal> settleMerchantPayout(List<SettlementLine> lines, BigDecimal refundTotal) {
        BigDecimal gross = computeGrossTotal(lines);
        BigDecimal safeRefund = refundTotal == null ? BigDecimal.ZERO : refundTotal.max(BigDecimal.ZERO);
        BigDecimal effectiveGross = gross.subtract(safeRefund).max(BigDecimal.ZERO);
        BigDecimal fee = computePlatformFee(effectiveGross);
        BigDecimal payout = effectiveGross.subtract(fee).setScale(2, RoundingMode.HALF_UP);
        Map<String, BigDecimal> summary = new LinkedHashMap<>();
        summary.put("gross", gross);
        summary.put("effectiveGross", effectiveGross);
        summary.put("platformFee", fee);
        summary.put("merchantPayout", payout);
        return summary;
    }
}
`,
  },

  {
    id: "CG11",
    category: "F2",
    subcat: "WholeFileJavaCRLF",
    lang: "java",
    eol: "\r\n",
    wholeFile: true,
    filename: "TaskRetryPolicy.java",
    title: "Whole-file CRLF Java (empty-selection generateComments delegation + \\r\\n\\r\\n\\r\\n)",
    command: "dsAutocomplete.generateComments",
    javacCheck: true,
    expectComments: { doc: true, inline: false },
    mustMatch: [
      /\bclass\s+TaskRetryPolicy\b/,
      /\bboolean\s+canRetry\s*\(/,
      /\blong\s+nextDelayMillis\s*\(/,
      /\bString\s+classifyFailure\s*\(/,
    ],
    fixture: String.raw`package com.acme.scheduler;

import java.util.Set;


public class TaskRetryPolicy {
    private final int maxRetries;
    private final long baseDelayMs;
    private final long maxDelayMs;
    private final Set<String> fatalCodes;

    public TaskRetryPolicy(int maxRetries, long baseDelayMs, long maxDelayMs, Set<String> fatalCodes) {
        this.maxRetries = Math.max(0, maxRetries);
        this.baseDelayMs = Math.max(10L, baseDelayMs);
        this.maxDelayMs = Math.max(this.baseDelayMs, maxDelayMs);
        this.fatalCodes = fatalCodes == null ? Set.of() : Set.copyOf(fatalCodes);
    }


    public boolean canRetry(int currentAttempt, String errorCode) {
        if (currentAttempt >= maxRetries) {
            return false;
        }
        if (errorCode != null && fatalCodes.contains(errorCode)) {
            return false;
        }
        return true;
    }


    public long nextDelayMillis(int currentAttempt) {
        int shift = Math.max(0, Math.min(currentAttempt, 20));
        long multiplied = baseDelayMs * (1L << shift);
        if (multiplied <= 0L || multiplied > maxDelayMs) {
            return maxDelayMs;
        }
        return multiplied;
    }


    public String classifyFailure(int currentAttempt, String errorCode) {
        if (errorCode != null && fatalCodes.contains(errorCode)) {
            return "FATAL_NON_RETRYABLE";
        }
        return canRetry(currentAttempt, errorCode) ? "RETRY_SCHEDULED" : "RETRIES_EXHAUSTED";
    }
}
`,
  },

  {
    id: "CG12",
    category: "F2",
    subcat: "WholeFilePython",
    lang: "python",
    wholeFile: true,
    filename: "metrics_pipeline.py",
    title: "Whole-file Python generateFileComments: imports, class, 2 functions + \\n\\n\\n",
    command: "dsAutocomplete.generateFileComments",
    pyCheck: true,
    pyAstPreserved: true,
    expectComments: { doc: true, inline: false },
    mustMatch: [
      /class\s+RollingWindowStats\b/,
      /def\s+normalize_latencies\b/,
      /def\s+detect_zscore_anomalies\b/,
    ],
    fixture: String.raw`import math
from collections import deque


class RollingWindowStats:
    def __init__(self, max_samples: int = 100):
        if max_samples <= 0:
            raise ValueError("max_samples must be positive")
        self.samples = deque(maxlen=max_samples)

    def push(self, value: float) -> None:
        if math.isfinite(value):
            self.samples.append(float(value))

    def snapshot(self) -> dict[str, float]:
        if not self.samples:
            return {"count": 0, "mean": 0.0, "stdev": 0.0}
        n = len(self.samples)
        mean = sum(self.samples) / n
        variance = sum((x - mean) ** 2 for x in self.samples) / n
        return {"count": n, "mean": round(mean, 4), "stdev": round(math.sqrt(variance), 4)}


def normalize_latencies(raw_ms: list[float], cap_ms: float = 5000.0) -> list[float]:
    cleaned = []
    for item in raw_ms:
        if item < 0 or not math.isfinite(item):
            continue
        cleaned.append(min(float(item), cap_ms))
    return cleaned


def detect_zscore_anomalies(values: list[float], threshold: float = 2.5) -> list[int]:
    if len(values) < 3:
        return []
    mean = sum(values) / len(values)
    std = math.sqrt(sum((v - mean) ** 2 for v in values) / len(values))
    if std == 0:
        return []
    return [idx for idx, v in enumerate(values) if abs(v - mean) / std >= threshold]
`,
  },

  {
    id: "CG13",
    category: "F2",
    subcat: "WholeFileJS",
    lang: "javascript",
    wholeFile: true,
    filename: "webhook_signer.js",
    title: "Whole-file JS generateFileComments: helpers + exports + \\n\\n\\n",
    command: "dsAutocomplete.generateFileComments",
    jsCheck: true,
    expectComments: { doc: true, inline: false },
    mustMatch: [
      /function\s+buildCanonicalPayload\b/,
      /function\s+timingSafeHexEqual\b/,
      /function\s+signWebhook\b/,
      /function\s+verifyWebhook\b/,
      /module\.exports\s*=/,
    ],
    fixture: [
      '"use strict";',
      "",
      'const crypto = require("crypto");',
      "",
      "const DEFAULT_TOLERANCE_SEC = 300;",
      "",
      "",
      "function buildCanonicalPayload(timestampSec, eventId, rawBody) {",
      '  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody || "");',
      "  return `${timestampSec}.${eventId}.${bodyStr}`;",
      "}",
      "",
      "",
      "function timingSafeHexEqual(expectedHex, providedHex) {",
      '  if (typeof expectedHex !== "string" || typeof providedHex !== "string") {',
      "    return false;",
      "  }",
      '  const a = Buffer.from(expectedHex, "utf8");',
      '  const b = Buffer.from(providedHex, "utf8");',
      "  if (a.length !== b.length) {",
      "    return false;",
      "  }",
      "  return crypto.timingSafeEqual(a, b);",
      "}",
      "",
      "",
      "function signWebhook(secret, timestampSec, eventId, rawBody) {",
      "  if (!secret) {",
      '    throw new Error("webhook secret is required");',
      "  }",
      "  const canonical = buildCanonicalPayload(timestampSec, eventId, rawBody);",
      '  const digest = crypto.createHmac("sha256", secret).update(canonical, "utf8").digest("hex");',
      "  return `v1=${digest}`;",
      "}",
      "",
      "",
      "function verifyWebhook(secret, headerValue, timestampSec, eventId, rawBody, nowSec) {",
      '  if (typeof headerValue !== "string" || !headerValue.startsWith("v1=")) {',
      '    return { valid: false, reason: "MALFORMED_SIGNATURE" };',
      "  }",
      "  if (Math.abs(nowSec - Number(timestampSec)) > DEFAULT_TOLERANCE_SEC) {",
      '    return { valid: false, reason: "TIMESTAMP_EXPIRED" };',
      "  }",
      "  const expected = signWebhook(secret, timestampSec, eventId, rawBody);",
      "  const ok = timingSafeHexEqual(expected, headerValue.trim());",
      '  return ok ? { valid: true, reason: "OK" } : { valid: false, reason: "SIGNATURE_MISMATCH" };',
      "}",
      "",
      "",
      "module.exports = {",
      "  buildCanonicalPayload,",
      "  signWebhook,",
      "  verifyWebhook,",
      "};",
      "",
    ].join("\n"),
  },

  {
    id: "CG14",
    category: "F2",
    subcat: "WholeFileTS",
    lang: "typescript",
    wholeFile: true,
    filename: "ttl_cache_store.ts",
    title: "Whole-file TS generateFileComments: interfaces, generic class, helper + \\n\\n\\n",
    command: "dsAutocomplete.generateFileComments",
    tsCheck: true,
    expectComments: { doc: true, inline: false },
    mustMatch: [
      /export\s+interface\s+CacheEntry\b/,
      /export\s+class\s+TtlCacheStore\b/,
      /export\s+function\s+createShortLivedCache\b/,
    ],
    fixture: String.raw`export interface CacheEntry<V> {
  value: V;
  expiresAt: number;
}


export class TtlCacheStore<K, V> {
  private readonly defaultTtlMs: number;
  private readonly entries = new Map<K, CacheEntry<V>>();

  constructor(defaultTtlMs: number) {
    if (defaultTtlMs <= 0) {
      throw new Error("defaultTtlMs must be positive");
    }
    this.defaultTtlMs = defaultTtlMs;
  }


  set(key: K, value: V, customTtlMs?: number): void {
    const ttl = customTtlMs !== undefined && customTtlMs > 0 ? customTtlMs : this.defaultTtlMs;
    this.entries.set(key, { value, expiresAt: Date.now() + ttl });
  }


  get(key: K, nowMs: number = Date.now()): V | undefined {
    const found = this.entries.get(key);
    if (!found) {
      return undefined;
    }
    if (nowMs >= found.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    return found.value;
  }


  pruneExpired(nowMs: number = Date.now()): number {
    let removed = 0;
    for (const [key, entry] of this.entries.entries()) {
      if (nowMs >= entry.expiresAt) {
        this.entries.delete(key);
        removed++;
      }
    }
    return removed;
  }
}


export function createShortLivedCache<V>(seconds: number): TtlCacheStore<string, V> {
  return new TtlCacheStore<string, V>(Math.max(1, seconds) * 1000);
}
`,
  },

  {
    id: "CG15",
    category: "F2",
    subcat: "SelectionJSRegexTrap",
    lang: "javascript",
    filename: "config_line_parser.js",
    title: "JS Selection generateComments: regexes with quotes /^['\"]|['\"]$/g & //",
    command: "dsAutocomplete.generateComments",
    jsCheck: true,
    expectComments: { doc: false, inline: false },
    expectedOuterIndent: "",
    fixture: [
      '"use strict";',
      "",
      "⟦SEL⟧function parseEndpointEntry(rawLine) {",
      '  const cleaned = String(rawLine || "").trim().replace(/^[\'"]|[\'"]$/g, "");',
      "  if (!/^https?:\\/\\//.test(cleaned)) {",
      "    return null;",
      "  }",
      '  const [origin, ...rest] = cleaned.split("/");',
      '  return { origin, path: "/" + rest.slice(2).join("/") };',
      "}⟦/SEL⟧",
      "",
      "module.exports = { parseEndpointEntry };",
      "",
    ].join("\n"),
  },
];

// ══════════════════════════════════════════════════════════════════════
// INVARIANT CHECKER & RUNNER
// ══════════════════════════════════════════════════════════════════════

function verifyCaseOutcome(tc, mat, editor, callsSlice, warningsSlice, infosSlice) {
  const failures = [];
  const beforeText = mat.cleanText;
  const afterText = editor.document.getText();
  const editApplied = editor._edits.length > 0;
  const lastCall = callsSlice[callsSlice.length - 1] || null;

  // 1. HTTP & request payload verification
  if (callsSlice.length === 0) {
    failures.push("NO_HTTP_CALL: command did not send any request to local API");
  } else {
    for (const c of callsSlice) {
      if (c.error) failures.push(`HTTP_ERROR: ${c.error}`);
      if (c.requestBody && c.requestBody.stop !== undefined) {
        failures.push(`STOP_ARRAY_NOT_DISABLED: requestBody.stop=${JSON.stringify(c.requestBody.stop)} (will truncate \\n\\n\\n!)`);
      }
    }
    if (lastCall && lastCall.destroyedByClient) {
      failures.push("STREAM_DESTROYED_EARLY: client destroyed SSE stream before [DONE]");
    }
  }

  // 2. Did editor.edit succeed? (With deep false-positive vs true-positive diagnosis for F2)
  if (!editApplied) {
    if (tc.category === "F2") {
      const guardedWarn = warningsSlice.some((w) => w.includes("疑似删改") || w.includes("保护代码安全"));
      const raw = lastCall ? lastCall.rawContent : "";
      const cleanedCand = stripRawFencesForDiag(raw);
      // Reconstruct expected target code (whole file or block-expanded selection)
      let targetBefore = beforeText;
      if (mat.hasSel) {
        const sLine = mat.selection.start.line;
        const eLine = tc.tripleClickNextLineStart ? mat.selection.end.line - 1 : mat.selection.end.line;
        const tmpDoc = new FakeDocument(beforeText, tc.lang, tc.filename, tc.id + "_orig");
        const r = new Range(new Position(sLine, 0), new Position(eLine, tmpDoc.lineAt(eLine).text.length));
        targetBefore = tmpDoc.getText(r);
      }
      const origToks = independentExecutableTokens(targetBefore, tc.lang);
      const candToks = independentExecutableTokens(cleanedCand, tc.lang);
      const tokDiff = diffTokens(origToks, candToks);
      if (guardedWarn && tokDiff === null && cleanedCand.trim().length > 0) {
        failures.push(
          `VERIFY_CODE_PRESERVED_FALSE_POSITIVE: verifyCodePreserved REJECTED valid comments even though 100% of executable tokens (${origToks.length}) were preserved! Warnings=${JSON.stringify(warningsSlice)}`
        );
      } else if (guardedWarn) {
        failures.push(
          `EDIT_REJECTED_BY_CODE_GUARD (LLM altered/truncated code): ${tokDiff || "placeholder/empty"}`
        );
      } else {
        failures.push(
          `EDITOR_EDIT_NOT_APPLIED: warnings=${JSON.stringify(warningsSlice)} infos=${JSON.stringify(infosSlice)}`
        );
      }
    } else {
      failures.push(
        `EDITOR_EDIT_NOT_APPLIED: warnings=${JSON.stringify(warningsSlice)} infos=${JSON.stringify(infosSlice)}`
      );
    }
    return { failures, editApplied: false, replacedText: "", afterText };
  }

  const primaryOp = editor._edits[0].ops[0];
  const replacedText = primaryOp ? primaryOp.text : "";

  // 3. Leaked fences, DSML, FIM, cursor, or XML wrapper tags
  for (const leak of detectLeaks(replacedText)) {
    failures.push(`${leak}: found in replaced code`);
  }

  // 4. Prose narration check
  if (/^\s*(?:Here(?:'s| is)|Sure[,!. ]|Certainly|Below is|以下|好的|下面是|修改后)/i.test(replacedText)) {
    failures.push(`NARRATION_PROSE: replacedText starts with prose ${JSON.stringify(replacedText.slice(0, 48))}`);
  }

  // 5. Surrounding document untouched outside replaced range
  if (primaryOp) {
    const expectedPrefix = beforeText.slice(0, primaryOp.startOff);
    const expectedSuffix = beforeText.slice(primaryOp.endOff);
    if (!afterText.startsWith(expectedPrefix) || !afterText.endsWith(expectedSuffix)) {
      failures.push("SURROUNDING_CODE_CORRUPTED: text outside targetRange was modified");
    }
  }

  // 6. Line ending preservation (LF vs Windows CRLF \r\n)
  if (tc.eol === "\r\n") {
    if (/\r\r\n/.test(afterText)) {
      failures.push("DOUBLED_CR_IN_CRLF_DOC: found \\r\\r\\n in document");
    }
    const bareLf = afterText.replace(/\r\n/g, "").includes("\n");
    const bareCr = afterText.replace(/\r\n/g, "").includes("\r");
    if (bareLf || bareCr) {
      failures.push(`CRLF_NOT_PRESERVED: bareLF=${bareLf} bareCR=${bareCr} in CRLF document`);
    }
  } else if (/\r/.test(afterText)) {
    failures.push("STRAY_CR_IN_LF_DOC: found \\r in LF document");
  }

  // 7. Outer indentation preservation for block selections
  if (typeof tc.expectedOuterIndent === "string" && !tc.wholeFile && !tc.subLine) {
    const repLines = replacedText.replace(/\r\n/g, "\n").split("\n").filter((l) => l.trim().length > 0);
    if (repLines.length > 0) {
      const firstLine = repLines[0];
      const actualIndent = (firstLine.match(/^[ \t]*/) || [""])[0];
      if (tc.expectedOuterIndent === "" && actualIndent.length > 0) {
        failures.push(
          `UNEXPECTED_OUTER_INDENT: expected column-0 top-level code, got ${JSON.stringify(actualIndent)} on ${JSON.stringify(firstLine.slice(0, 50))}`
        );
      } else if (tc.expectedOuterIndent.length > 0 && !firstLine.startsWith(tc.expectedOuterIndent)) {
        failures.push(
          `OUTER_INDENT_LOST: expected ${JSON.stringify(tc.expectedOuterIndent)}, got ${JSON.stringify(actualIndent)} on ${JSON.stringify(firstLine.slice(0, 50))}`
        );
      } else if (
        tc.expectedOuterIndent.length > 0 &&
        actualIndent.startsWith(tc.expectedOuterIndent + tc.expectedOuterIndent)
      ) {
        failures.push(
          `DOUBLE_OUTER_INDENT: got ${JSON.stringify(actualIndent)} on ${JSON.stringify(firstLine.slice(0, 50))}`
        );
      }
    }
  }

  // 8. Feature-specific invariants
  let commentStats = null;
  if (tc.category === "F1") {
    if (primaryOp && replacedText.replace(/\r\n/g, "\n").trim() === primaryOp.replacedText.replace(/\r\n/g, "\n").trim()) {
      failures.push("NO_OP_INLINE_EDIT: inline edit produced identical code without applying requested transformation");
    }
    if (tc.subLine && primaryOp) {
      const restOfLine = beforeText.slice(primaryOp.endOff).split(/\r?\n/)[0] || "";
      if (restOfLine.trim().length > 0 && /(?:^|[^:"'`\\])\/\//.test(replacedText)) {
        failures.push(
          `SUBLINE_TRAILING_LINE_COMMENT_EATS_SUFFIX: replacement ${JSON.stringify(replacedText)} contains '//' before same-line suffix ${JSON.stringify(restOfLine)}`
        );
      }
    }
  } else if (tc.category === "F2") {
    // 8a. Comments genuinely added
    const beforeCmt = countCommentSignals(primaryOp ? primaryOp.replacedText : beforeText, tc.lang);
    const afterCmt = countCommentSignals(replacedText, tc.lang);
    commentStats = {
      docAdded: Math.max(0, afterCmt.docCount - beforeCmt.docCount),
      inlineAdded: Math.max(0, afterCmt.lineCount - beforeCmt.lineCount),
    };
    if (afterCmt.totalMarkers <= beforeCmt.totalMarkers) {
      failures.push(
        `NO_COMMENTS_ADDED: comment markers before=${beforeCmt.totalMarkers}, after=${afterCmt.totalMarkers}`
      );
    }
    if (tc.expectComments?.doc && afterCmt.docCount <= beforeCmt.docCount) {
      failures.push(
        `MISSING_DOC_COMMENTS: expected Javadoc/JSDoc/docstring/Go-doc increase (before=${beforeCmt.docCount}, after=${afterCmt.docCount})`
      );
    }
    if (tc.expectComments?.inline && afterCmt.lineCount <= beforeCmt.lineCount) {
      failures.push(
        `MISSING_INLINE_COMMENTS: expected // or # inline comments (before=${beforeCmt.lineCount}, after=${afterCmt.lineCount})`
      );
    }
    // 8b. Independent 100% executable-code preservation verification
    const origToks = independentExecutableTokens(beforeText, tc.lang);
    const afterToks = independentExecutableTokens(afterText, tc.lang);
    const tokDiff = diffTokens(origToks, afterToks);
    if (tokDiff !== null) {
      failures.push(`VERIFY_CODE_PRESERVED_MISSED_MODIFICATION: ${tokDiff}`);
    }
  }

  // 9. Semantic regex checks
  for (const re of tc.mustMatch || []) {
    if (!re.test(replacedText)) {
      failures.push(`MISSING_EXPECTED_PATTERN: ${re} not found in replaced code`);
    }
  }
  for (const re of tc.mustNotMatch || []) {
    if (re.test(replacedText)) {
      failures.push(`FORBIDDEN_PATTERN_PRESENT: ${re} still present in replaced code`);
    }
  }
  if (tc.mustNotMatchCode) {
    const codeOnly = stripLineCommentsOnly(replacedText, tc.lang);
    for (const re of tc.mustNotMatchCode) {
      if (re.test(codeOnly)) {
        failures.push(`FORBIDDEN_CODE_PATTERN_PRESENT: ${re} still present in executable code`);
      }
    }
  }

  // 10. Custom case assertions
  if (typeof tc.checkFn === "function") {
    const extra = tc.checkFn({ tc, mat, editor, beforeText, afterText, replacedText, callsSlice });
    if (Array.isArray(extra)) failures.push(...extra);
  }

  return { failures, editApplied: true, replacedText, afterText, commentStats };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(idx, sorted.length - 1))];
}

function summarizeLatencies(msList) {
  if (msList.length === 0) return { count: 0, min: 0, p50: 0, p90: 0, p95: 0, max: 0, mean: 0 };
  const s = [...msList].sort((a, b) => a - b);
  const sum = s.reduce((a, b) => a + b, 0);
  return {
    count: s.length,
    min: s[0],
    p50: percentile(s, 50),
    p90: percentile(s, 90),
    p95: percentile(s, 95),
    max: s[s.length - 1],
    mean: Math.round(sum / s.length),
  };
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

function selectCases() {
  if (!filterArg) return CASES;
  const tokens = filterArg.split(",").map((s) => s.trim()).filter(Boolean);
  return CASES.filter((c) =>
    tokens.some((t) => c.category === t || c.subcat === t || c.id === t || c.id.startsWith(t) || c.lang === t)
  );
}

function runSelfCheck() {
  console.log("=== Inline Live Benchmark Self-Check (Offline Fixture Compiler/Syntax Check) ===");
  const javaList = [];
  const jsTsList = [];
  const pyList = [];
  let goPass = 0;
  let goTotal = 0;

  for (const tc of CASES) {
    const mat = materializeFixture(tc);
    if (tc.id === "IE13" || tc.wholeFile) {
      const eolSeq = tc.eol === "\r\n" ? "\r\n\r\n\r\n" : "\n\n\n";
      assert(mat.cleanText.includes(eolSeq), `${tc.id} fixture must contain triple-newline blank lines`);
    }
    if (tc.javacCheck) javaList.push({ id: tc.id, filename: tc.filename, source: mat.cleanText });
    if (tc.jsCheck || tc.tsCheck) jsTsList.push({ id: tc.id, filename: tc.filename, lang: tc.lang, source: mat.cleanText });
    if (tc.pyCheck) pyList.push({ id: tc.id, filename: tc.filename, source: mat.cleanText, beforeSource: mat.cleanText, checkAstPreserved: !!tc.pyAstPreserved });
    if (tc.goSyntaxCheck) {
      goTotal++;
      const g = verifyGoSyntaxSanity(mat.cleanText);
      if (!g.passed) {
        console.error(`  GO SELF-CHECK FAIL ${tc.id}: ${g.errors.join("; ")}`);
        process.exit(1);
      }
      goPass++;
    }
  }

  const jMap = batchVerifyJavaWithJavac(javaList);
  const nMap = batchVerifyJsAndTs(jsTsList);
  const pMap = batchVerifyPython(pyList);

  let anyFail = false;
  for (const [label, map] of [["javac", jMap], ["node", nMap], ["python", pMap]]) {
    for (const [id, r] of map.entries()) {
      if (!r.passed) {
        console.error(`  [${label}] SELF-CHECK FAIL ${id}: ${r.errors.join(" ; ")}`);
        anyFail = true;
      }
    }
  }
  console.log(`Total cases : ${CASES.length} (F1=${CASES.filter((c) => c.category === "F1").length}, F2=${CASES.filter((c) => c.category === "F2").length})`);
  console.log(`Java javac  : ${[...jMap.values()].filter((v) => v.passed).length}/${javaList.length} PASS`);
  console.log(`JS/TS node  : ${[...nMap.values()].filter((v) => v.passed).length}/${jsTsList.length} PASS`);
  console.log(`Python      : ${[...pMap.values()].filter((v) => v.passed).length}/${pyList.length} PASS`);
  console.log(`Go syntax   : ${goPass}/${goTotal} PASS`);
  if (anyFail) process.exit(1);
}

async function main() {
  if (selfCheckMode) {
    runSelfCheck();
    return;
  }

  const selected = selectCases();
  if (listOnly) {
    for (const c of selected) {
      console.log(`${c.id.padEnd(6)} [${c.category}/${c.lang.padEnd(10)}] ${c.command.padEnd(36)} :: ${c.title}`);
    }
    console.log(`Listed ${selected.length}/${CASES.length} cases.`);
    return;
  }

  const subscriptions = [];
  ext.activate({
    subscriptions,
    globalState: { get: () => undefined, update: async () => {} },
  });

  for (const cmd of [
    "dsAutocomplete.inlineEdit",
    "dsAutocomplete.inlineEditOptimize",
    "dsAutocomplete.inlineEditFixBugs",
    "dsAutocomplete.generateComments",
    "dsAutocomplete.generateFileComments",
  ]) {
    assert(typeof commandHandlers[cmd] === "function", `Missing registered command ${cmd}`);
  }

  console.log(
    `=== DS Autocomplete Live Inline Edit & Comment Generation Benchmark ===\n` +
      `Endpoint    : ${DEFAULT_SETTINGS.apiBase}\n` +
      `Model       : ${DEFAULT_SETTINGS.model}\n` +
      `Cases       : ${selected.length} (F1=${selected.filter((c) => c.category === "F1").length}, F2=${selected.filter((c) => c.category === "F2").length})\n` +
      `javac       : ${JAVAC}\n`
  );

  const results = [];
  const PER_CASE_TIMEOUT_MS = 75000;

  try {
    for (let i = 0; i < selected.length; i++) {
      const tc = selected[i];
      resetSettings(tc.settingsOverride || {});
      const mat = materializeFixture(tc);
      const editor = new FakeEditor(mat.doc, mat.selection);
      mockVscode.window.activeTextEditor = editor;
      mockVscode.window.visibleTextEditors = [editor];
      queuedQuickPickInput = tc.quickPickInput !== undefined ? tc.quickPickInput : null;
      statusBarHistory = [];

      const callStart = httpCalls.length;
      const warnStart = warningMessages.length;
      const infoStart = infoMessages.length;
      const t0 = Date.now();

      let outcome;
      try {
        await withTimeout(commandHandlers[tc.command](), PER_CASE_TIMEOUT_MS, tc.id);
        const callsSlice = httpCalls.slice(callStart);
        const warningsSlice = warningMessages.slice(warnStart);
        const infosSlice = infoMessages.slice(infoStart);
        outcome = verifyCaseOutcome(tc, mat, editor, callsSlice, warningsSlice, infosSlice);
        outcome.callsSlice = callsSlice;
        outcome.warningsSlice = warningsSlice;
      } catch (err) {
        outcome = {
          failures: [`UNCAUGHT_EXCEPTION: ${err.message}`],
          editApplied: false,
          replacedText: "",
          afterText: editor.document.getText(),
          callsSlice: httpCalls.slice(callStart),
          warningsSlice: warningMessages.slice(warnStart),
        };
      }
      const elapsedMs = Date.now() - t0;
      const repLines = outcome.replacedText
        ? outcome.replacedText.replace(/\r\n/g, "\n").split("\n").length
        : 0;
      const preview = (outcome.replacedText || "")
        .replace(/\r/g, "\\r")
        .replace(/\n/g, "\\n")
        .slice(0, 52);

      const rec = {
        id: tc.id,
        category: tc.category,
        subcat: tc.subcat,
        lang: tc.lang,
        filename: tc.filename,
        title: tc.title,
        command: tc.command,
        javacCheck: !!tc.javacCheck,
        jsCheck: !!tc.jsCheck,
        tsCheck: !!tc.tsCheck,
        pyCheck: !!tc.pyCheck,
        pyAstPreserved: !!tc.pyAstPreserved,
        goSyntaxCheck: !!tc.goSyntaxCheck,
        compilerPassed: null,
        compilerErrors: [],
        elapsedMs,
        editApplied: outcome.editApplied,
        commentStats: outcome.commentStats || null,
        repLines,
        failures: outcome.failures,
        beforeText: mat.cleanText,
        afterText: outcome.afterText,
        replacedText: outcome.replacedText,
        rawOutputs: outcome.callsSlice.map((c) => c.rawContent),
        warnings: outcome.warningsSlice,
      };
      results.push(rec);

      const prelimOk = rec.failures.length === 0;
      const statusStr = prelimOk ? "PEND" : "FAIL";
      const errInfo = prelimOk ? "" : ` -> ${rec.failures[0]}`;
      console.log(
        `[${String(i + 1).padStart(2, "0")}/${selected.length}] ${statusStr} ${tc.id.padEnd(5)} ` +
          `[${tc.category}/${tc.lang.padEnd(10)}] ${String(elapsedMs).padStart(5)}ms L=${String(repLines).padStart(3)} ` +
          `${tc.title.slice(0, 46).padEnd(46)} | ${JSON.stringify(preview)}${errInfo}`
      );
      if (verbose && outcome.replacedText) {
        console.log(`      replacedText:\n${outcome.replacedText}`);
      }
    }

    // ── Section 3: Batch Real Compiler & Syntax Verification ─────────
    const javaCandidates = results
      .filter((r) => r.javacCheck && r.editApplied)
      .map((r) => ({ id: r.id, filename: r.filename, source: r.afterText }));
    const jsTsCandidates = results
      .filter((r) => (r.jsCheck || r.tsCheck) && r.editApplied)
      .map((r) => ({ id: r.id, filename: r.filename, lang: r.lang, source: r.afterText }));
    const pyCandidates = results
      .filter((r) => r.pyCheck && r.editApplied)
      .map((r) => ({
        id: r.id,
        filename: r.filename,
        source: r.afterText,
        beforeSource: r.beforeText,
        checkAstPreserved: r.pyAstPreserved,
      }));

    const tComp = Date.now();
    const javacMap = batchVerifyJavaWithJavac(javaCandidates);
    const nodeMap = batchVerifyJsAndTs(jsTsCandidates);
    const pyMap = batchVerifyPython(pyCandidates);

    for (const r of results) {
      if (!r.editApplied) {
        r.compilerPassed = false;
        r.compilerErrors = ["edit was not applied"];
        continue;
      }
      if (r.javacCheck) {
        const jr = javacMap.get(r.id) || { passed: false, errors: ["missing javac result"] };
        r.compilerPassed = jr.passed;
        r.compilerErrors = jr.errors;
        if (!jr.passed) r.failures.push(`JAVAC_COMPILE_ERROR: ${jr.errors.join(" ; ")}`);
      } else if (r.jsCheck || r.tsCheck) {
        const nr = nodeMap.get(r.id) || { passed: false, errors: ["missing node --check result"] };
        r.compilerPassed = nr.passed;
        r.compilerErrors = nr.errors;
        if (!nr.passed) r.failures.push(`NODE_SYNTAX_ERROR: ${nr.errors.join(" ; ")}`);
      } else if (r.pyCheck) {
        const pr = pyMap.get(r.id) || { passed: false, errors: ["missing py_compile result"] };
        r.compilerPassed = pr.passed;
        r.compilerErrors = pr.errors;
        if (!pr.passed) r.failures.push(`PYTHON_SYNTAX_OR_AST_ERROR: ${pr.errors.join(" ; ")}`);
      } else if (r.goSyntaxCheck) {
        const gr = verifyGoSyntaxSanity(r.afterText);
        r.compilerPassed = gr.passed;
        r.compilerErrors = gr.errors;
        if (!gr.passed) r.failures.push(`GO_SYNTAX_ERROR: ${gr.errors.join(" ; ")}`);
      }
    }
    const compMs = Date.now() - tComp;

    for (const r of results) r.passed = r.failures.length === 0;

    // ── Summary Scorecard ────────────────────────────────────────────
    const f1 = results.filter((r) => r.category === "F1");
    const f2 = results.filter((r) => r.category === "F2");
    const f1Lat = summarizeLatencies(f1.map((r) => r.elapsedMs));
    const f2Lat = summarizeLatencies(f2.map((r) => r.elapsedMs));
    const allLat = summarizeLatencies(results.map((r) => r.elapsedMs));

    const jSub = results.filter((r) => r.javacCheck);
    const pySub = results.filter((r) => r.pyCheck);
    const jsSub = results.filter((r) => r.jsCheck);
    const tsSub = results.filter((r) => r.tsCheck);
    const goSub = results.filter((r) => r.goSyntaxCheck);

    const totalPass = results.filter((r) => r.passed).length;
    const totalFail = results.length - totalPass;

    console.log("\n================================================================================");
    console.log("INLINE EDIT & COMMENT GENERATION LIVE BENCHMARK SCORECARD");
    console.log("================================================================================");
    if (f1.length > 0) {
      console.log(
        `F1 Selection Inline Edit     : ${String(f1.filter((r) => r.passed).length).padStart(2)}/${String(f1.length).padEnd(2)} PASS | ` +
          `min=${f1Lat.min}ms p50=${f1Lat.p50}ms p95=${f1Lat.p95}ms max=${f1Lat.max}ms mean=${f1Lat.mean}ms`
      );
    }
    if (f2.length > 0) {
      const f2Applied = f2.filter((r) => r.editApplied).length;
      const f2WithDoc = f2.filter((r) => r.commentStats && r.commentStats.docAdded > 0).length;
      const f2WithInline = f2.filter((r) => r.commentStats && r.commentStats.inlineAdded > 0).length;
      console.log(
        `F2 Comment Generation        : ${String(f2.filter((r) => r.passed).length).padStart(2)}/${String(f2.length).padEnd(2)} PASS | ` +
          `applied=${f2Applied}/${f2.length} (doc=${f2WithDoc}/${f2.length}, inline=${f2WithInline}/${f2.length}) | min=${f2Lat.min}ms p50=${f2Lat.p50}ms p95=${f2Lat.p95}ms max=${f2Lat.max}ms mean=${f2Lat.mean}ms`
      );
    }
    console.log("--------------------------------------------------------------------------------");
    console.log(
      `COMPILER / SYNTAX (${compMs}ms)   : ` +
        `javac=${jSub.filter((r) => r.compilerPassed).length}/${jSub.length} | ` +
        `py_compile+AST=${pySub.filter((r) => r.compilerPassed).length}/${pySub.length} | ` +
        `js(node+vm)=${jsSub.filter((r) => r.compilerPassed).length}/${jsSub.length} | ` +
        `ts(node)=${tsSub.filter((r) => r.compilerPassed).length}/${tsSub.length} | ` +
        `go=${goSub.filter((r) => r.compilerPassed).length}/${goSub.length}`
    );
    console.log(
      `OVERALL LATENCY              : min=${allLat.min}ms  p50=${allLat.p50}ms  p90=${allLat.p90}ms  p95=${allLat.p95}ms  max=${allLat.max}ms  mean=${allLat.mean}ms`
    );
    console.log(
      `TOTAL                        : ${totalPass}/${results.length} PASS (${((totalPass / Math.max(1, results.length)) * 100).toFixed(1)}%), ${totalFail} FAIL | HTTP calls: ${httpCalls.length}`
    );

    const failed = results.filter((r) => !r.passed);
    if (failed.length > 0) {
      console.log("\n================================================================================");
      console.log(`DETAILED FAILURES (${failed.length})`);
      console.log("================================================================================");
      for (const f of failed) {
        console.log(`\n--- [${f.id}] (${f.category}/${f.lang}/${f.filename}) ${f.title} (${f.elapsedMs}ms, editApplied=${f.editApplied}) ---`);
        console.log(`Failures     : ${f.failures.join(" | ")}`);
        if (f.warnings.length > 0) console.log(`Warnings     : ${JSON.stringify(f.warnings)}`);
        console.log(`Raw LLM Out  : ${JSON.stringify(f.rawOutputs[f.rawOutputs.length - 1] || "")}`);
        console.log(`Replaced Out : ${JSON.stringify(f.replacedText)}`);
      }
    }

    process.exitCode = totalFail === 0 ? 0 : 1;
  } finally {
    try {
      ext.deactivate();
    } catch {}
  }
}

main().catch((err) => {
  console.error("INLINE LIVE BENCHMARK FATAL:", err);
  process.exit(2);
});
