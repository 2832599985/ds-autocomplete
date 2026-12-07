// Protocol, Indentation & Fault-Injection Test Suite for ds-autocomplete
// Run: node test/protocol-fault-test.js
//
// Exercises the real extension.js provider and commands over a real local
// Node http.createServer (real TCP sockets, chunk fragmentation, HTTP codes).
// Only `vscode` is mocked; Node's `http` and `https` modules are untouched.

const assert = require("assert");
const http = require("http");
const Module = require("module");
const path = require("path");

// ── Test Configuration (mirrors package.json defaults with fast debounce) ──
const defaultSettings = {
  apiKey: "test-protocol-key",
  model: "deepseek-v4-flash",
  apiBase: "http://127.0.0.1:0/beta/completions",
  maxTokens: 80,
  temperature: 0,
  debounceMs: 25,
  requestTimeoutMs: 3000,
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
  chatThinking: "med",
  chatMaxTokens: 0,
  chainedTab: false,
  wholeFileMaxChars: 24000,
};

let settings = { ...defaultSettings };
function resetSettings(overrides = {}) {
  settings = { ...defaultSettings, apiBase: serverBaseUrl + "/beta/completions", ...overrides };
}

// ── VSCode Primitives & Accurate LF/CRLF FakeDocument ───────────────────────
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
  }
}

class Selection {
  constructor(anchor, active) {
    this.anchor = anchor;
    this.active = active;
    this.isEmpty = anchor.line === active.line && anchor.character === active.character;
  }
}

class FakeDocument {
  constructor(text, lang = "python", uriStr = null) {
    this.languageId = lang;
    this.eol = text.includes("\r\n") ? "\r\n" : "\n";
    const id = FakeDocument._nextId++;
    const extMap = {
      python: "py",
      javascript: "js",
      typescript: "ts",
      go: "go",
      rust: "rs",
      markdown: "md",
    };
    const fext = extMap[lang] || lang;
    const resolvedUri = uriStr || `file:///workspace/test_${id}.${fext}`;
    const fsPath = resolvedUri.replace(/^file:\/\//, "");
    this.uri = {
      fsPath,
      toString: () => resolvedUri,
    };
    this.version = 0;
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
    const lineText = this._lines[line];
    const ch = Math.max(0, Math.min(pos.character, lineText.length));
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
    const ch = Math.min(off - this._lineStarts[lo], this._lines[lo].length);
    return new Position(lo, ch);
  }

  lineAt(line) {
    return { text: this._lines[line] !== undefined ? this._lines[line] : "" };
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

  applyInsert(pos, insertText) {
    const off = this.offsetAt(pos);
    const normalized = this.eol === "\r\n" ? insertText.replace(/\r?\n/g, "\r\n") : insertText;
    this._setText(this.text.slice(0, off) + normalized + this.text.slice(off));
    this.version++;
    return this.positionAt(off + normalized.length);
  }
}
FakeDocument._nextId = 1;

// ── Captured Extension Host State ───────────────────────────────────────────
let capturedProvider = null;
let registeredSelectors = [];
let statusBarText = "";
let infoMsgChoice = null;
let lastInfoMsg = null;
let appliedEdit = null;
let executedCommands = [];
let selectionListeners = [];
let docListeners = [];
let configListeners = [];
let outputLines = [];
const commandHandlers = {};

const mockVscode = {
  Position,
  Range,
  Selection,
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
    applyEdit: async (e) => {
      appliedEdit = e;
      return true;
    },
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
    onDidChangeConfiguration: (fn) => {
      configListeners.push(fn);
      return { dispose() {} };
    },
  },
  languages: {
    registerInlineCompletionItemProvider: (sel, provider) => {
      capturedProvider = provider;
      registeredSelectors.push(sel);
      return { dispose() {} };
    },
  },
  window: {
    createStatusBarItem: () => ({
      show() {},
      dispose() {},
      set text(v) {
        statusBarText = v;
      },
      set command(v) {},
      set tooltip(v) {},
    }),
    showQuickPick: async () => null,
    showInformationMessage: async (msg, ...buttons) => {
      lastInfoMsg = { msg, buttons };
      return infoMsgChoice;
    },
    showWarningMessage: async () => null,
    activeTextEditor: null,
    onDidChangeTextEditorSelection: (fn) => {
      selectionListeners.push(fn);
      return { dispose() {} };
    },
    onDidChangeActiveTextEditor: () => ({ dispose() {} }),
    createOutputChannel: () => ({
      appendLine(line) {
        outputLines.push(line);
      },
      show() {},
      dispose() {},
    }),
  },
  commands: {
    registerCommand: (id, fn) => {
      commandHandlers[id] = fn;
      return { dispose() {} };
    },
    executeCommand: async (cmd) => {
      executedCommands.push(cmd);
    },
  },
  env: { openExternal: async () => true },
  Uri: { parse: (s) => ({ toString: () => s }) },
};

// Hook ONLY `vscode` — keep real Node `http` / `https`!
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === "vscode") return mockVscode;
  return origRequire.apply(this, arguments);
};

const ext = origRequire.call(module, path.resolve(__dirname, "..", "extension.js"));

// ── Real HTTP Mock Server ───────────────────────────────────────────────────
let server = null;
let serverBaseUrl = "";
let serverRequests = [];
let handlerQueue = [];
let defaultHandler = null;

function resetServer() {
  serverRequests = [];
  handlerQueue = [];
  defaultHandler = null;
}

function enqueueHandlers(...fns) {
  handlerQueue.push(...fns);
}

function setDefaultHandler(fn) {
  defaultHandler = fn;
}

function ssePayload(text, mode = "both") {
  const choice = {};
  if (mode === "fim" || mode === "both") choice.text = text;
  if (mode === "chat" || mode === "both") choice.delta = { content: text };
  return JSON.stringify({ choices: [choice] });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeSSEHandler(chunks, opts = {}) {
  return async (req, res) => {
    const sep = opts.crlf ? "\r\n\r\n" : "\n\n";
    const prefix = opts.noSpace ? "data:" : "data: ";
    const mode = opts.mode || "both";

    if (opts.headerDelayMs) {
      await sleep(opts.headerDelayMs);
      if (res.destroyed || res.writableEnded) return;
    }

    res.writeHead(opts.statusCode || 200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    if (res.socket) res.socket.setNoDelay(true);

    if (opts.rawHandler) {
      await opts.rawHandler(req, res);
      return;
    }

    if (opts.malformedBefore) {
      res.write(`${prefix}{broken_json_here${sep}`);
    }
    if (opts.sseCommentsBefore) {
      res.write(`: keep-alive${sep}event: ping${sep}`);
    }

    for (let i = 0; i < chunks.length; i++) {
      if (res.destroyed || res.writableEnded) return;
      const isLast = i === chunks.length - 1;
      const ev = `${prefix}${ssePayload(chunks[i], mode)}`;
      const term = isLast && opts.omitFinalNewlines ? "" : sep;
      res.write(ev + term);
      if (opts.destroyAfterChunk === i) {
        await sleep(5);
        if (res.socket) res.socket.destroy();
        else res.destroy();
        return;
      }
      if (opts.chunkDelayMs) {
        await sleep(opts.chunkDelayMs);
      }
    }

    if (opts.holdOpenAfterChunks) {
      // Wait for client cancel/disconnect
      await new Promise((resolve) => {
        const t = setTimeout(resolve, opts.holdTimeoutMs || 3000);
        req.on("close", () => {
          clearTimeout(t);
          resolve();
        });
        res.on("close", () => {
          clearTimeout(t);
          resolve();
        });
      });
      return;
    }

    if (!opts.omitDone && !opts.omitFinalNewlines) {
      res.write(`${prefix}[DONE]${sep}`);
    }
    if (!res.writableEnded) res.end();
  };
}

function makeStatusHandler(statusCode, bodyObjOrText, contentType = "application/json", delayMs = 0) {
  return async (req, res) => {
    if (delayMs) {
      await sleep(delayMs);
      if (res.destroyed || res.writableEnded) return;
    }
    const body = typeof bodyObjOrText === "string" ? bodyObjOrText : JSON.stringify(bodyObjOrText);
    res.writeHead(statusCode, { "Content-Type": contentType });
    res.end(body);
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
        try {
          jsonBody = JSON.parse(rawBody);
        } catch {}
        const rec = {
          method: req.method,
          url: req.url,
          headers: req.headers,
          rawBody,
          jsonBody,
          closed: false,
        };
        req.on("close", () => {
          rec.closed = true;
        });
        serverRequests.push(rec);

        const fn = handlerQueue.length > 0 ? handlerQueue.shift() : defaultHandler;
        if (!fn) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "No handler configured" } }));
          return;
        }
        try {
          await fn(req, res, rec);
        } catch (err) {
          if (!res.headersSent) {
            res.writeHead(500, { "Content-Type": "text/plain" });
          }
          if (!res.writableEnded) res.end(String(err.message));
        }
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      serverBaseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
    server.on("error", reject);
  });
}

function closeServer() {
  return new Promise((resolve) => {
    if (!server) return resolve();
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    server.close(() => resolve());
  });
}

// ── Test Helpers ────────────────────────────────────────────────────────────
function makeCancelToken() {
  const tok = {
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
  return tok;
}

const autoCtx = { triggerKind: 0 };
const explicitCtx = { triggerKind: 1 };

async function clearProviderState() {
  // Clear _lastSuggestion, _ghostAnchor, _pendingNextEdit without triggering chainedTab
  const savedChained = settings.chainedTab;
  settings.chainedTab = false;
  await commandHandlers["dsAutocomplete.onAccept"]();
  settings.chainedTab = savedChained;
  // Clear _pendingNextEdit / _pendingRemainder if left set by a failing test
  const dummy = new FakeDocument("x = 1", "python", "file:///__clear_state__.py");
  mockVscode.window.activeTextEditor = {
    document: dummy,
    selection: new Selection(new Position(0, 0), new Position(0, 0)),
    revealRange() {},
    edit: async () => true,
  };
  // Query with empty-before position so shouldSkip immediately returns [] after clearing _pendingNextEdit/_pendingRemainder
  await capturedProvider.provideInlineCompletionItems(dummy, new Position(0, 0), autoCtx, makeCancelToken());
  mockVscode.window.activeTextEditor = null;
}

function spliceCompletion(doc, position, item) {
  const startOff = item.range ? doc.offsetAt(item.range.start) : doc.offsetAt(position);
  const endOff = item.range ? doc.offsetAt(item.range.end) : doc.offsetAt(position);
  const rawInsert = String(item.insertText);
  const normalizedInsert = doc.eol === "\r\n" ? rawInsert.replace(/\r?\n/g, "\r\n") : rawInsert;
  const spliced = doc.text.slice(0, startOff) + normalizedInsert + doc.text.slice(endOff);
  return {
    spliced,
    rawInsert,
    normalizedInsert,
    lines: spliced.split(doc.eol === "\r\n" ? "\r\n" : "\n"),
  };
}

async function runSingleCompletion(doc, pos, chunksOrText, serverOpts = {}, ctx = autoCtx) {
  const chunks = Array.isArray(chunksOrText) ? chunksOrText : [chunksOrText];
  enqueueHandlers(makeSSEHandler(chunks, serverOpts));
  return await capturedProvider.provideInlineCompletionItems(doc, pos, ctx, makeCancelToken());
}

// ── Test Registry & Runner ──────────────────────────────────────────────────
const cases = [];
function test(suite, id, name, fn) {
  cases.push({ suite, id, name, fn });
}

// ════════════════════════════════════════════════════════════════════════════
// SUITE 1: Newline & Indentation Matrix (41 cases)
// ════════════════════════════════════════════════════════════════════════════

// --- Cursor at END OF INDENT / INSIDE INDENT (double indentation checks) ---
test("Suite 1: Newline & Indentation Matrix", "S1-01", "4-space LF end-of-indent col 4 + single-line '    return x' must NOT double-indent", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("def foo(x):\n    ", "python");
  const pos = new Position(1, 4);
  const items = await runSingleCompletion(doc, pos, "    return x");
  assert.strictEqual(items.length, 1, "expected 1 completion item");
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[1], "    return x", `Double indentation detected: got ${JSON.stringify(lines[1])}`);
});

test("Suite 1: Newline & Indentation Matrix", "S1-02", "4-space LF end-of-indent col 4 + multi-line '    x = 1\\n    return x' must NOT double-indent", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("def foo(x):\n    ", "python");
  const pos = new Position(1, 4);
  const items = await runSingleCompletion(doc, pos, "    x = 1\n    return x");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[1], "    x = 1", `Line 1 double-indented: ${JSON.stringify(lines[1])}`);
  assert.strictEqual(lines[2], "    return x", `Line 2 indent wrong: ${JSON.stringify(lines[2])}`);
});

test("Suite 1: Newline & Indentation Matrix", "S1-03", "4-space LF end-of-indent col 4 + multi-line unindented line0 'x = 1\\n    return x' must NOT double-indent", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("def foo(x):\n    ", "python");
  const pos = new Position(1, 4);
  const items = await runSingleCompletion(doc, pos, "x = 1\n    return x");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[1], "    x = 1", `Line 1 double-indented: ${JSON.stringify(lines[1])}`);
  assert.strictEqual(lines[2], "    return x", `Line 2 indent wrong: ${JSON.stringify(lines[2])}`);
});

test("Suite 1: Newline & Indentation Matrix", "S1-04", "4-space LF end-of-indent col 4 + single-line unindented 'return x' splices to 4 spaces", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("def foo(x):\n    ", "python");
  const pos = new Position(1, 4);
  const items = await runSingleCompletion(doc, pos, "return x");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[1], "    return x");
});

test("Suite 1: Newline & Indentation Matrix", "S1-05", "2-space LF end-of-indent col 2 + single-line '  return x;' must NOT double-indent", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("function foo(x) {\n  \n}", "javascript");
  const pos = new Position(1, 2);
  const items = await runSingleCompletion(doc, pos, "  return x;");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[1], "  return x;", `Got ${JSON.stringify(lines[1])}`);
});

test("Suite 1: Newline & Indentation Matrix", "S1-06", "2-space LF end-of-indent col 2 + multi-line '  const y = 1;\\n  return y;' with suffix '\\n}'", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("function foo(x) {\n  \n}", "javascript");
  const pos = new Position(1, 2);
  const items = await runSingleCompletion(doc, pos, "  const y = 1;\n  return y;");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[1], "  const y = 1;", `Line 1: ${JSON.stringify(lines[1])}`);
  assert.strictEqual(lines[2], "  return y;", `Line 2: ${JSON.stringify(lines[2])}`);
  assert.strictEqual(lines[3], "}", `Closing brace preserved: ${JSON.stringify(lines[3])}`);
});

test("Suite 1: Newline & Indentation Matrix", "S1-07", "4-space LF inside-indent col 2 of '    ' + multi-line must align to 4 spaces total", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("def foo(x):\n    \n    pass", "python");
  const pos = new Position(1, 2);
  const items = await runSingleCompletion(doc, pos, "    a = 1\n    b = 2");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[1], "    a = 1", `Expected 4 spaces, got ${JSON.stringify(lines[1])}`);
  assert.strictEqual(lines[2], "    b = 2", `Expected 4 spaces without trailing indent, got ${JSON.stringify(lines[2])}`);
});

test("Suite 1: Newline & Indentation Matrix", "S1-08", "2-space LF inside-indent col 1 of '  ' + multiLine:false must align to 2 spaces total", async () => {
  resetSettings({ multiLine: false });
  const doc = new FakeDocument("function f() {\n  \n}", "javascript");
  const pos = new Position(1, 1);
  const items = await runSingleCompletion(doc, pos, "  return 1;\n  x = 2;");
  assert.strictEqual(items.length, 1);
  assert(!String(items[0].insertText).includes("\n"), "multiLine:false must not contain \\n");
  const { lines } = spliceCompletion(doc, pos, items[0]);
  // Cursor at col 1 of "  " leaves one trailing space after the cursor; compare trimmed-end
  assert.strictEqual(lines[1].trimEnd(), "  return 1;", `Got ${JSON.stringify(lines[1])}`);
});

test("Suite 1: Newline & Indentation Matrix", "S1-09", "1-tab LF end-of-indent col 1 + single-line '\\treturn x' must NOT double-tab", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("func foo(x int) int {\n\t\n}", "go");
  const pos = new Position(1, 1);
  const items = await runSingleCompletion(doc, pos, "\treturn x");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[1], "\treturn x", `Double-tabbed: ${JSON.stringify(lines[1])}`);
});

test("Suite 1: Newline & Indentation Matrix", "S1-10", "1-tab LF end-of-indent col 1 + multi-line nested block preserves 1-tab/2-tab depth", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("func foo(x int) int {\n\t\n}", "go");
  const pos = new Position(1, 1);
  const items = await runSingleCompletion(doc, pos, "\tif x > 0 {\n\t\treturn x\n\t}");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[1], "\tif x > 0 {", `Line 1: ${JSON.stringify(lines[1])}`);
  assert.strictEqual(lines[2], "\t\treturn x", `Line 2: ${JSON.stringify(lines[2])}`);
  assert.strictEqual(lines[3], "\t}", `Line 3: ${JSON.stringify(lines[3])}`);
  assert.strictEqual(lines[4], "}", `Line 4: ${JSON.stringify(lines[4])}`);
});

test("Suite 1: Newline & Indentation Matrix", "S1-11", "2-tab LF col 0 on nested line + 1-tab model block preserves relative +1 tab nesting", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("func f(x int) int {\n\tif x > 0 {\n\t\ty := 1\n\t}\n\treturn 0\n}", "go");
  const pos = new Position(2, 0);
  // Model outputs 1-tab anchor + 2-tab inner line; rebased to line 2's 2-tab indent => 2 tabs + 3 tabs
  const items = await runSingleCompletion(doc, pos, "\tif x > 10 {\n\t\treturn x\n\t}\n");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[2], "\t\tif x > 10 {", `Expected 2 tabs, got ${JSON.stringify(lines[2])}`);
  assert.strictEqual(lines[3], "\t\t\treturn x", `Expected 3 tabs (relative +1 tab), got ${JSON.stringify(lines[3])}`);
});

test("Suite 1: Newline & Indentation Matrix", "S1-12", "2-tab LF end-of-indent col 2 + '\\t\\treturn x' must NOT become 4 tabs", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("func f(x int) int {\n\tif x > 0 {\n\t\t\n\t}\n}", "go");
  const pos = new Position(2, 2);
  const items = await runSingleCompletion(doc, pos, "\t\treturn x\n\t}");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[2], "\t\treturn x", `Got ${JSON.stringify(lines[2])}`);
});

test("Suite 1: Newline & Indentation Matrix", "S1-13", "Mixed indent ('\\t  ') end-of-indent col 3 + '\\t  return x' must NOT double-indent", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("func mix() {\n\tif ok {\n\t  \n\t}\n}", "go");
  const pos = new Position(2, 3);
  const items = await runSingleCompletion(doc, pos, "\t  return 1");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[2], "\t  return 1", `Got ${JSON.stringify(lines[2])}`);
});

test("Suite 1: Newline & Indentation Matrix", "S1-14", "Mixed indent doc col 0 on '\\t  next()' preserves mixed indent cleanly", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("void fn() {\n\t  a = 1;\n\t  b = 2;\n}", "c");
  const pos = new Position(2, 0);
  const items = await runSingleCompletion(doc, pos, "if (a) {\n    c = 3;\n}");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert(lines[2].startsWith("\t  if (a) {"), `Expected '\\t  if (a) {', got ${JSON.stringify(lines[2])}`);
});

test("Suite 1: Newline & Indentation Matrix", "S1-15", "4-space LF empty line col 0 preserves model 4-space block indent", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("def f():\n\nprint(1)\n", "python");
  const pos = new Position(1, 0);
  const items = await runSingleCompletion(doc, pos, "    x = 1\n    return x");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[1], "    x = 1");
  assert.strictEqual(lines[2], "    return x");
});

test("Suite 1: Newline & Indentation Matrix", "S1-16", "4-space LF empty line col 0 between indented lines preserves indent", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("def f():\n    x = 1\n\n    return x\n", "python");
  const pos = new Position(2, 0);
  const items = await runSingleCompletion(doc, pos, "    y = 2\n    z = 3");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[2], "    y = 2");
  assert.strictEqual(lines[3], "    z = 3");
  assert.strictEqual(lines[4], "    return x");
});

test("Suite 1: Newline & Indentation Matrix", "S1-17", "4-space LF col 0 on '    next()' with unindented multi-line completion rebases to 4 spaces", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("def f():\n    x = 1\n    next()\n", "python");
  const pos = new Position(2, 0);
  const items = await runSingleCompletion(doc, pos, "y = 2\n    z = 3");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[2], "    y = 2", `Got ${JSON.stringify(lines[2])}`);
});

// --- Windows CRLF (\r\n) documents ---
test("Suite 1: Newline & Indentation Matrix", "S1-18", "4-space CRLF end-of-line 'def foo(x):' restores leading newline", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("def foo(x):\r\n", "python");
  const pos = new Position(0, 11);
  const items = await runSingleCompletion(doc, pos, "    return x");
  assert.strictEqual(items.length, 1);
  const { spliced, lines } = spliceCompletion(doc, pos, items[0]);
  assert(spliced.includes("\r\n"), "CRLF preserved");
  assert.strictEqual(lines[0], "def foo(x):", `Glued line: ${JSON.stringify(lines[0])}`);
  assert.strictEqual(lines[1], "    return x", `Got ${JSON.stringify(lines[1])}`);
});

test("Suite 1: Newline & Indentation Matrix", "S1-19", "4-space CRLF end-of-line with suffix '\\r\\n    next()' preserves leading newline & suffix", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("def foo(x):\r\n    next()\r\n", "python");
  const pos = new Position(0, 11);
  const items = await runSingleCompletion(doc, pos, "\n    return x");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[0], "def foo(x):");
  assert.strictEqual(lines[1], "    return x");
  assert.strictEqual(lines[2], "    next()");
});

test("Suite 1: Newline & Indentation Matrix", "S1-20", "4-space CRLF end-of-indent col 4 + '    return x\\n    y = 2' must NOT double-indent", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("def foo(x):\r\n    \r\n", "python");
  const pos = new Position(1, 4);
  const items = await runSingleCompletion(doc, pos, "    return x\n    y = 2");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[1], "    return x", `CRLF double-indent: ${JSON.stringify(lines[1])}`);
  assert.strictEqual(lines[2], "    y = 2");
});

test("Suite 1: Newline & Indentation Matrix", "S1-21", "2-space CRLF TS end-of-line '  if (ok) {' + suffix '\\r\\n  }' restores newline", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("function f(ok: boolean) {\r\n  if (ok) {\r\n  }\r\n}\r\n", "typescript");
  const pos = new Position(1, 11);
  const items = await runSingleCompletion(doc, pos, "    return true;");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[1], "  if (ok) {");
  assert.strictEqual(lines[2], "    return true;");
  assert.strictEqual(lines[3], "  }");
});

test("Suite 1: Newline & Indentation Matrix", "S1-22", "1-tab CRLF Go end-of-line '\\tif x > 0 {' + suffix '\\r\\n\\t}' restores newline", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("func f(x int) int {\r\n\tif x > 0 {\r\n\t}\r\n}\r\n", "go");
  const pos = new Position(1, 11);
  const items = await runSingleCompletion(doc, pos, "\t\treturn x");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[1], "\tif x > 0 {");
  assert.strictEqual(lines[2], "\t\treturn x");
  assert.strictEqual(lines[3], "\t}");
});

test("Suite 1: Newline & Indentation Matrix", "S1-23", "4-space LF end-of-line + suffix '\\n\\nnext_call()' keeps double newline separation", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("def f(x):\n\nnext_call()\n", "python");
  const pos = new Position(0, 9);
  const items = await runSingleCompletion(doc, pos, "\n    return x * 2");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[0], "def f(x):");
  assert.strictEqual(lines[1], "    return x * 2");
  assert.strictEqual(lines[2], "");
  assert.strictEqual(lines[3], "next_call()");
});

test("Suite 1: Newline & Indentation Matrix", "S1-24", "4-space LF end-of-line 'def f(x):' + 'return x' (0-space, no leading \\n) must NOT glue tokens", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("def f(x):", "python");
  const pos = new Position(0, 9);
  const items = await runSingleCompletion(doc, pos, "return x");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[0], "def f(x):", `Glued token detected: ${JSON.stringify(lines[0])}`);
});

test("Suite 1: Newline & Indentation Matrix", "S1-25", "2-space LF JS end-of-line 'function f(x) {' + suffix '\\n}' + '  return x * 2;'", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("function f(x) {\n}", "javascript");
  const pos = new Position(0, 15);
  const items = await runSingleCompletion(doc, pos, "  return x * 2;");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[0], "function f(x) {");
  assert.strictEqual(lines[1], "  return x * 2;");
  assert.strictEqual(lines[2], "}");
});

// --- Mid-line & mid-line suffix ---
test("Suite 1: Newline & Indentation Matrix", "S1-26", "4-space LF mid-line with mid-line suffix ', b)' splices cleanly", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("def f():\n    result = calc(a, b)\n", "python");
  const pos = new Position(1, 19);
  const items = await runSingleCompletion(doc, pos, " + 1");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[1], "    result = calc(a + 1, b)");
});

test("Suite 1: Newline & Indentation Matrix", "S1-27", "2-space CRLF mid-line with suffix ');\\r\\n' splices cleanly", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("const arr = [1, 2];\r\n  const v = arr.map(x => );\r\n", "typescript");
  const pos = new Position(1, 25);
  const items = await runSingleCompletion(doc, pos, "x * 2");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[1], "  const v = arr.map(x => x * 2);");
});

test("Suite 1: Newline & Indentation Matrix", "S1-28", "4-space LF mid-line single-space ' + b' must NOT prepend newline", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("def f(a, b):\n    x = a", "python");
  const pos = new Position(1, 11);
  const items = await runSingleCompletion(doc, pos, " + b");
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].insertText, " + b");
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[1], "    x = a + b");
});

test("Suite 1: Newline & Indentation Matrix", "S1-29", "4-space LF mid-line end '    x = ' + 'a + b' stays inline", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("def f(a, b):\n    x = ", "python");
  const pos = new Position(1, 10);
  const items = await runSingleCompletion(doc, pos, "a + b");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[1], "    x = a + b");
});

// --- multiLine: false ---
test("Suite 1: Newline & Indentation Matrix", "S1-30", "multiLine:false at end-of-line 'def foo(x):' never emits \\n", async () => {
  resetSettings({ multiLine: false });
  const doc = new FakeDocument("def foo(x):", "python");
  const pos = new Position(0, 11);
  const items = await runSingleCompletion(doc, pos, "    return x\n    print(x)");
  // Single-line mode can't insert a newline; gluing the indented body onto "def foo(x):" is broken code -> no ghost text.
  assert.strictEqual(items.length, 0, `Expected no completion, got ${JSON.stringify(items.map((it) => it.insertText))}`);
});

test("Suite 1: Newline & Indentation Matrix", "S1-31", "multiLine:false with leading '\\n    return x' does not emit \\n", async () => {
  resetSettings({ multiLine: false });
  const doc = new FakeDocument("def foo(x):", "python");
  const pos = new Position(0, 11);
  const items = await runSingleCompletion(doc, pos, "\n    return x");
  for (const it of items) {
    assert(!String(it.insertText).includes("\n"), `multiLine:false leaked newline: ${JSON.stringify(it.insertText)}`);
  }
});

test("Suite 1: Newline & Indentation Matrix", "S1-32", "multiLine:false at end-of-indent col 4 + '    return x\\n    y = 1' must NOT double-indent", async () => {
  resetSettings({ multiLine: false });
  const doc = new FakeDocument("def foo(x):\n    ", "python");
  const pos = new Position(1, 4);
  const items = await runSingleCompletion(doc, pos, "    return x\n    y = 1");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[1], "    return x", `Double indentation under multiLine:false: ${JSON.stringify(lines[1])}`);
});

// --- Early-resolve (5 / 8 SSE chunks) vs full stream ---
test("Suite 1: Newline & Indentation Matrix", "S1-33", "multiLine:false 5-chunk early-resolve stops at boundary without \\n", async () => {
  resetSettings({ multiLine: false });
  const doc = new FakeDocument("function f() {\n  let a = ", "javascript");
  const pos = new Position(1, 10);
  const items = await runSingleCompletion(
    doc,
    pos,
    ["x", " ", "+", " ", "y", ";", " ", "z"],
    { chunkDelayMs: 2 }
  );
  assert.strictEqual(items.length, 1);
  assert(!String(items[0].insertText).includes("\n"));
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[1], "  let a = x + y;");
});

test("Suite 1: Newline & Indentation Matrix", "S1-34", "multiLine:true 8-chunk early-resolve preserves leading \\n and 4-space indent", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("def fn34(x):", "python");
  const pos = new Position(0, 12);
  const items = await runSingleCompletion(
    doc,
    pos,
    ["\n", "    ", "if", " x", " >", " 0", ":\n", "        ", "return", " x"],
    { chunkDelayMs: 2 }
  );
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].insertText, "\n    if x > 0:");
});

test("Suite 1: Newline & Indentation Matrix", "S1-35", "multiLine:true 8-chunk early-resolve on CRLF end-of-indent col 4 preserves single 4-space indent", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("def fn35(x):\r\n    ", "python");
  const pos = new Position(1, 4);
  const items = await runSingleCompletion(
    doc,
    pos,
    ["if", " x", " >", " 0", ":", "\n", "        ", "return ", "x"],
    { chunkDelayMs: 2 }
  );
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[1], "    if x > 0:", `Got ${JSON.stringify(lines[1])}`);
});

test("Suite 1: Newline & Indentation Matrix", "S1-36", "multiLine:true early-exit on '\\n\\n' stops before trailing top-level def", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("def fn36(x):", "python");
  const pos = new Position(0, 12);
  const items = await runSingleCompletion(
    doc,
    pos,
    ["\n    ", "y = x + 1", "\n\n", "def other():\n    pass"],
    { chunkDelayMs: 2 }
  );
  assert.strictEqual(items.length, 1);
  assert(!String(items[0].insertText).includes("def other"), `Leaked trailing def: ${JSON.stringify(items[0].insertText)}`);
});

test("Suite 1: Newline & Indentation Matrix", "S1-37", "multiLine:true full stream (<8 chunks) at col 4 of '    ' with multi-line must NOT double-indent", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("def fn37(x):\n    ", "python");
  const pos = new Position(1, 4);
  const items = await runSingleCompletion(doc, pos, ["    a = 1\n", "    return a"]);
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[1], "    a = 1", `Double-indented: ${JSON.stringify(lines[1])}`);
  assert.strictEqual(lines[2], "    return a");
});

test("Suite 1: Newline & Indentation Matrix", "S1-38", "4-space LF suffix '\\n    next_stmt()' + completion '\\n        do_work()' keeps 8-space nested indent", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("def f(cond):\n    if cond:\n    next_stmt()\n", "python");
  const pos = new Position(1, 12);
  const items = await runSingleCompletion(doc, pos, "\n        do_work()");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[1], "    if cond:");
  assert.strictEqual(lines[2], "        do_work()");
  assert.strictEqual(lines[3], "    next_stmt()");
});

test("Suite 1: Newline & Indentation Matrix", "S1-39", "2-space LF JS col 0 with closing brace suffix '  }\\n}'", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("function f(ok) {\n  if (ok) {\n\n  }\n}\n", "javascript");
  const pos = new Position(2, 0);
  const items = await runSingleCompletion(doc, pos, "    doIt();");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[2], "    doIt();");
  assert.strictEqual(lines[3], "  }");
  assert.strictEqual(lines[4], "}");
});

test("Suite 1: Newline & Indentation Matrix", "S1-40", "4-space LF de-dent on col 0 of '        next()' rebases relative negative depth", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("def f(x):\n    if x:\n        a = 1\n", "python");
  const pos = new Position(2, 0);
  const items = await runSingleCompletion(doc, pos, "    b = 2\nc = 3\n");
  assert.strictEqual(items.length, 1);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert(lines[2].startsWith("        b = 2"), `Line 2: ${JSON.stringify(lines[2])}`);
  assert(lines[3].startsWith("    c = 3"), `Line 3 dedent: ${JSON.stringify(lines[3])}`);
});

test("Suite 1: Newline & Indentation Matrix", "S1-41", "CRLF doc with multiLine:false strips CR/LF and never leaks \\r or \\n", async () => {
  resetSettings({ multiLine: false });
  const doc = new FakeDocument("def f(x):\r\n    y = ", "python");
  const pos = new Position(1, 8);
  const items = await runSingleCompletion(doc, pos, "x + 1\r\n    return y");
  assert.strictEqual(items.length, 1);
  assert(!String(items[0].insertText).includes("\n"));
  assert(!String(items[0].insertText).includes("\r"));
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[1], "    y = x + 1");
});

test("Suite 1: Newline & Indentation Matrix", "S1-42", "maxTokens-truncated Rust block opening '{' on line 0 keeps balanced statements (P2b depth-0 fallback)", async () => {
  resetSettings({ multiLine: true });
  const doc = new FakeDocument("fn parse(s: &str) -> Result<(), String> {\n    for line in s.lines() {\n        \n    }\n}", "rust");
  const pos = new Position(2, 8);
  const raw =
    "if let Some((key, value)) = line.split_once('=') {\n" +
    "            let key = key.trim();\n" +
    "            let value = value.trim();\n" +
    "            return Err(format!(\n";
  const items = await runSingleCompletion(doc, pos, raw);
  assert.strictEqual(items.length, 1, "truncated block must not be dropped entirely");
  const text = String(items[0].insertText);
  assert(text.includes("let value = value.trim();"), `balanced statements must be kept, got ${JSON.stringify(text)}`);
  assert(!text.includes("format!("), `dangling unclosed '(' line must be trimmed, got ${JSON.stringify(text)}`);
  const { lines } = spliceCompletion(doc, pos, items[0]);
  assert.strictEqual(lines[2], "        if let Some((key, value)) = line.split_once('=') {", `Line 2: ${JSON.stringify(lines[2])}`);
  assert.strictEqual(lines[3], "            let key = key.trim();", `Line 3: ${JSON.stringify(lines[3])}`);
  assert.strictEqual(lines[4], "            let value = value.trim();", `Line 4: ${JSON.stringify(lines[4])}`);
});

// ════════════════════════════════════════════════════════════════════════════
// SUITE 2: Network & SSE Fault Injection over real HTTP server (28 cases)
// ════════════════════════════════════════════════════════════════════════════

test("Suite 2: Network & SSE Fault Injection", "S2-01", "HTTP 401 does NOT retry and resolves [] cleanly", async () => {
  resetSettings();
  resetServer();
  enqueueHandlers(makeStatusHandler(401, { error: { message: "Invalid API key" } }));
  const doc = new FakeDocument("def s201():\n    x = ");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 8), autoCtx, makeCancelToken());
  assert.deepStrictEqual(items, []);
  assert.strictEqual(serverRequests.length, 1, `401 must not retry, got ${serverRequests.length} requests`);
  assert(statusBarText.includes("Invalid API key"), `Status bar: ${statusBarText}`);
});

test("Suite 2: Network & SSE Fault Injection", "S2-02", "HTTP 403 does NOT retry and resolves []", async () => {
  resetSettings();
  resetServer();
  enqueueHandlers(makeStatusHandler(403, { error: { message: "Forbidden" } }));
  const doc = new FakeDocument("def s202():\n    x = ");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 8), autoCtx, makeCancelToken());
  assert.deepStrictEqual(items, []);
  assert.strictEqual(serverRequests.length, 1);
});

test("Suite 2: Network & SSE Fault Injection", "S2-03", "HTTP 404 does NOT retry and resolves []", async () => {
  resetSettings();
  resetServer();
  enqueueHandlers(makeStatusHandler(404, { error: { message: "Not Found" } }));
  const doc = new FakeDocument("def s203():\n    x = ");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 8), autoCtx, makeCancelToken());
  assert.deepStrictEqual(items, []);
  assert.strictEqual(serverRequests.length, 1);
});

test("Suite 2: Network & SSE Fault Injection", "S2-04", "HTTP 429 retries and succeeds on 2nd attempt", async () => {
  resetSettings();
  resetServer();
  enqueueHandlers(
    makeStatusHandler(429, { error: { message: "Rate limit" } }),
    makeSSEHandler(["42"])
  );
  const doc = new FakeDocument("def s204():\n    x = ");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 8), autoCtx, makeCancelToken());
  assert.strictEqual(serverRequests.length, 2, `Expected 2 attempts, got ${serverRequests.length}`);
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].insertText, "42");
});

test("Suite 2: Network & SSE Fault Injection", "S2-05", "HTTP 500 retries and succeeds on 2nd attempt", async () => {
  resetSettings();
  resetServer();
  enqueueHandlers(
    makeStatusHandler(500, { error: { message: "Server Error" } }),
    makeSSEHandler(["100"])
  );
  const doc = new FakeDocument("def s205():\n    x = ");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 8), autoCtx, makeCancelToken());
  assert.strictEqual(serverRequests.length, 2);
  assert.strictEqual(items[0].insertText, "100");
});

test("Suite 2: Network & SSE Fault Injection", "S2-06", "HTTP 502 retries and succeeds on 2nd attempt", async () => {
  resetSettings();
  resetServer();
  enqueueHandlers(
    makeStatusHandler(502, { error: { message: "Bad Gateway" } }),
    makeSSEHandler(["200"])
  );
  const doc = new FakeDocument("def s206():\n    x = ");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 8), autoCtx, makeCancelToken());
  assert.strictEqual(serverRequests.length, 2);
  assert.strictEqual(items[0].insertText, "200");
});

test("Suite 2: Network & SSE Fault Injection", "S2-07", "HTTP 503 retries and succeeds on 2nd attempt", async () => {
  resetSettings();
  resetServer();
  enqueueHandlers(
    makeStatusHandler(503, { error: { message: "Overloaded" } }),
    makeSSEHandler(["300"])
  );
  const doc = new FakeDocument("def s207():\n    x = ");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 8), autoCtx, makeCancelToken());
  assert.strictEqual(serverRequests.length, 2);
  assert.strictEqual(items[0].insertText, "300");
});

test("Suite 2: Network & SSE Fault Injection", "S2-08", "HTTP 500 twice exhausts retry cleanly and resolves []", async () => {
  resetSettings();
  resetServer();
  enqueueHandlers(
    makeStatusHandler(500, { error: { message: "Down 1" } }),
    makeStatusHandler(500, { error: { message: "Down 2" } })
  );
  const doc = new FakeDocument("def s208():\n    x = ");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 8), autoCtx, makeCancelToken());
  assert.strictEqual(serverRequests.length, 2);
  assert.deepStrictEqual(items, []);
});

test("Suite 2: Network & SSE Fault Injection", "S2-09", "HTML 502 error body parses safely and succeeds on retry", async () => {
  resetSettings();
  resetServer();
  enqueueHandlers(
    makeStatusHandler(502, "<html><body><h1>502 Bad Gateway</h1><p>nginx</p></body></html>", "text/html"),
    makeSSEHandler(["ok_html"])
  );
  const doc = new FakeDocument("def s209():\n    x = ");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 8), autoCtx, makeCancelToken());
  assert.strictEqual(serverRequests.length, 2);
  assert.strictEqual(items[0].insertText, "ok_html");
});

test("Suite 2: Network & SSE Fault Injection", "S2-10", "HTML 502 twice falls back to 'HTTP 502' status cleanly", async () => {
  resetSettings();
  resetServer();
  enqueueHandlers(
    makeStatusHandler(502, "<html>502 Bad Gateway</html>", "text/html"),
    makeStatusHandler(502, "<html>502 Bad Gateway</html>", "text/html")
  );
  const doc = new FakeDocument("def s210():\n    x = ");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 8), autoCtx, makeCancelToken());
  assert.strictEqual(serverRequests.length, 2);
  assert.deepStrictEqual(items, []);
  assert(statusBarText.includes("HTTP 502"), `Expected HTTP 502 in status, got ${statusBarText}`);
});

test("Suite 2: Network & SSE Fault Injection", "S2-11", "Socket timeout on attempt 1 retries and succeeds on attempt 2", async () => {
  resetSettings({ requestTimeoutMs: 120 });
  resetServer();
  enqueueHandlers(
    makeStatusHandler(200, "", "text/event-stream", 400),
    makeSSEHandler(["recovered_after_timeout"])
  );
  const doc = new FakeDocument("def s211():\n    x = ");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 8), autoCtx, makeCancelToken());
  assert.strictEqual(serverRequests.length, 2, `Expected retry after timeout, got ${serverRequests.length}`);
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].insertText, "recovered_after_timeout");
});

test("Suite 2: Network & SSE Fault Injection", "S2-12", "Persistent timeout exhausts retries cleanly and resolves []", async () => {
  resetSettings({ requestTimeoutMs: 100 });
  resetServer();
  enqueueHandlers(
    makeStatusHandler(200, "", "text/event-stream", 350),
    makeStatusHandler(200, "", "text/event-stream", 350)
  );
  const doc = new FakeDocument("def s212():\n    x = ");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 8), autoCtx, makeCancelToken());
  assert.strictEqual(serverRequests.length, 2);
  assert.deepStrictEqual(items, []);
  assert(statusBarText.includes("timeout"), `Expected timeout status, got ${statusBarText}`);
});

test("Suite 2: Network & SSE Fault Injection", "S2-13", "Mid-stream TCP socket destroy (ECONNRESET) retries and succeeds on 2nd attempt", async () => {
  resetSettings();
  resetServer();
  enqueueHandlers(
    makeSSEHandler(["partial", " chunk"], { destroyAfterChunk: 0, chunkDelayMs: 15 }),
    makeSSEHandler(["full_recovery"])
  );
  const doc = new FakeDocument("def s213():\n    x = ");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 8), autoCtx, makeCancelToken());
  assert.strictEqual(serverRequests.length, 2, `Expected ECONNRESET retry, got ${serverRequests.length}`);
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].insertText, "full_recovery");
});

test("Suite 2: Network & SSE Fault Injection", "S2-14", "FIM SSE 1-byte TCP chunks splitting UTF-8 '你好世界' must NOT produce U+FFFD", async () => {
  resetSettings();
  resetServer();
  enqueueHandlers(
    makeSSEHandler([], {
      rawHandler: async (req, res) => {
        const frame = Buffer.from(`data: ${ssePayload("# 你好世界")}\n\ndata: [DONE]\n\n`, "utf8");
        for (let i = 0; i < frame.length; i++) {
          if (res.destroyed || res.writableEnded) return;
          res.write(frame.subarray(i, i + 1));
          await sleep(1);
        }
        res.end();
      },
    })
  );
  const doc = new FakeDocument("def s214():\n    ");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 4), autoCtx, makeCancelToken());
  assert.strictEqual(items.length, 1);
  assert(!String(items[0].insertText).includes("\uFFFD"), `UTF-8 corruption (U+FFFD): ${JSON.stringify(items[0].insertText)}`);
  assert.strictEqual(items[0].insertText, "# 你好世界");
});

test("Suite 2: Network & SSE Fault Injection", "S2-15", "Chat SSE split multi-byte UTF-8 '你好世界' across chunks must NOT produce U+FFFD", async () => {
  resetSettings({ commentToCode: true, multiLine: true });
  resetServer();
  enqueueHandlers(
    makeSSEHandler([], {
      rawHandler: async (req, res) => {
        const prefix = Buffer.from('data: {"choices":[{"delta":{"content":"print(\\"', "utf8");
        const zh = Buffer.from("你好世界", "utf8"); // 12 bytes
        const suffix = Buffer.from('\\")"}}]}\n\ndata: [DONE]\n\n', "utf8");
        const full = Buffer.concat([prefix, zh, suffix]);
        // Split right inside multi-byte UTF-8 sequences!
        const cut1 = prefix.length + 2; // middle of '你' (3 bytes)
        const cut2 = prefix.length + 5; // middle of '好'
        const cut3 = prefix.length + 8; // middle of '世'
        for (const slice of [
          full.subarray(0, cut1),
          full.subarray(cut1, cut2),
          full.subarray(cut2, cut3),
          full.subarray(cut3),
        ]) {
          res.write(slice);
          await sleep(4);
        }
        res.end();
      },
    })
  );
  const doc = new FakeDocument("# 打印中文\n", "python");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 0), autoCtx, makeCancelToken());
  assert.strictEqual(items.length, 1);
  assert(!String(items[0].insertText).includes("\uFFFD"), `Chat UTF-8 corruption: ${JSON.stringify(items[0].insertText)}`);
  assert.strictEqual(items[0].insertText, 'print("你好世界")');
});

test("Suite 2: Network & SSE Fault Injection", "S2-16", "CRLF (\\r\\n\\r\\n) SSE delimiters parse cleanly", async () => {
  resetSettings();
  resetServer();
  enqueueHandlers(makeSSEHandler(["x", " + ", "1"], { crlf: true, chunkDelayMs: 2 }));
  const doc = new FakeDocument("def s216():\n    return ");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 11), autoCtx, makeCancelToken());
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].insertText, "x + 1");
});

test("Suite 2: Network & SSE Fault Injection", "S2-17", "CRLF SSE delimiter split across chunks (\\r | \\n\\r\\n) parses cleanly", async () => {
  resetSettings();
  resetServer();
  enqueueHandlers(
    makeSSEHandler([], {
      rawHandler: async (req, res) => {
        res.write(`data: ${ssePayload("a + b")}\r`);
        await sleep(5);
        res.write(`\n\r\ndata: [DONE]\r\n\r\n`);
        res.end();
      },
    })
  );
  const doc = new FakeDocument("def s217():\n    return ");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 11), autoCtx, makeCancelToken());
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].insertText, "a + b");
});

test("Suite 2: Network & SSE Fault Injection", "S2-18", "FIM final SSE event missing trailing \\n\\n before EOF must still emit completion", async () => {
  resetSettings();
  resetServer();
  enqueueHandlers(makeSSEHandler(["return 42"], { omitFinalNewlines: true, omitDone: true }));
  const doc = new FakeDocument("def s218():\n    ");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 4), autoCtx, makeCancelToken());
  assert.strictEqual(items.length, 1, `Final SSE event without \\n\\n was dropped (got ${items.length} items)`);
  assert.strictEqual(items[0].insertText, "return 42");
});

test("Suite 2: Network & SSE Fault Injection", "S2-19", "Chat final SSE event missing trailing \\n\\n before EOF must still emit completion", async () => {
  resetSettings({ commentToCode: true, multiLine: true });
  resetServer();
  enqueueHandlers(makeSSEHandler(["return 42"], { omitFinalNewlines: true, omitDone: true, mode: "chat" }));
  const doc = new FakeDocument("# return 42\n", "python");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 0), autoCtx, makeCancelToken());
  assert.strictEqual(items.length, 1, `Chat SSE event without \\n\\n was dropped`);
  assert.strictEqual(items[0].insertText, "return 42");
});

test("Suite 2: Network & SSE Fault Injection", "S2-20", "FIM SSE 'data:{...}' without space after colon must parse cleanly", async () => {
  resetSettings();
  resetServer();
  enqueueHandlers(makeSSEHandler(["return 99"], { noSpace: true }));
  const doc = new FakeDocument("def s220():\n    ");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 4), autoCtx, makeCancelToken());
  assert.strictEqual(items.length, 1, `data:{...} without space was silently ignored`);
  assert.strictEqual(items[0].insertText, "return 99");
});

test("Suite 2: Network & SSE Fault Injection", "S2-21", "Chat SSE 'data:{...}' without space after colon must parse cleanly", async () => {
  resetSettings({ commentToCode: true, multiLine: true });
  resetServer();
  enqueueHandlers(makeSSEHandler(["return 99"], { noSpace: true, mode: "chat" }));
  const doc = new FakeDocument("# return 99\n", "python");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 0), autoCtx, makeCancelToken());
  assert.strictEqual(items.length, 1, `Chat data:{...} without space was silently ignored`);
  assert.strictEqual(items[0].insertText, "return 99");
});

test("Suite 2: Network & SSE Fault Injection", "S2-22", "Malformed JSON SSE chunk is skipped cleanly without aborting stream", async () => {
  resetSettings();
  resetServer();
  enqueueHandlers(makeSSEHandler(["return 123"], { malformedBefore: true }));
  const doc = new FakeDocument("def s222():\n    ");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 4), autoCtx, makeCancelToken());
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].insertText, "return 123");
});

test("Suite 2: Network & SSE Fault Injection", "S2-23", "Empty [DONE] stream resolves [] cleanly without errors", async () => {
  resetSettings();
  resetServer();
  enqueueHandlers(makeSSEHandler([]));
  const doc = new FakeDocument("def s223():\n    ");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 4), autoCtx, makeCancelToken());
  assert.deepStrictEqual(items, []);
});

test("Suite 2: Network & SSE Fault Injection", "S2-24", "SSE keep-alive comments and 'event:' lines ignored cleanly", async () => {
  resetSettings();
  resetServer();
  enqueueHandlers(makeSSEHandler(["return 7"], { sseCommentsBefore: true }));
  const doc = new FakeDocument("def s224():\n    ");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 4), autoCtx, makeCancelToken());
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].insertText, "return 7");
});

test("Suite 2: Network & SSE Fault Injection", "S2-25", "All DSML variants (<｜DSML｜>, </｜DSML｜>, </｜｜DSML｜｜>, <||DSML||>) stripped in FIM & Chat", async () => {
  resetSettings();
  const variants = [
    "return a<｜DSML｜>invoke name='x'",
    "return b\n</｜DSML｜ parameter>junk",
    "return c\n</｜｜DSML｜｜ parameter>junk",
    "return d<||DSML||>foo\nbar",
  ];
  for (let i = 0; i < variants.length; i++) {
    const doc = new FakeDocument(`def s225_${i}():\n    `);
    const items = await runSingleCompletion(doc, new Position(1, 4), variants[i]);
    assert.strictEqual(items.length, 1, `variant ${i}`);
    assert(!/DSML/i.test(items[0].insertText), `Leaked DSML in variant ${i}: ${JSON.stringify(items[0].insertText)}`);
    assert.strictEqual(items[0].insertText, `return ${"abcd"[i]}`);
  }

  // Also test <||DSML||> via Chat path (commentToCode)
  resetSettings({ commentToCode: true, multiLine: true });
  const chatDoc = new FakeDocument("# compute d\n");
  const chatItems = await runSingleCompletion(chatDoc, new Position(1, 0), "return e<||DSML||>junk", { mode: "chat" });
  assert.strictEqual(chatItems.length, 1);
  assert.strictEqual(chatItems[0].insertText, "return e");
});

test("Suite 2: Network & SSE Fault Injection", "S2-26", "<CURSOR>, </Cursor>, FIM tokens, and <|endoftext|> stripped cleanly", async () => {
  resetSettings();
  const doc = new FakeDocument("def s226(x):\n    if x > 0:");
  const items = await runSingleCompletion(
    doc,
    new Position(1, 13),
    "\n        return x<｜fim▁begin｜><｜fim▁end｜><|endoftext|></Cursor><CURSOR>"
  );
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].insertText, "\n        return x");
});

test("Suite 2: Network & SSE Fault Injection", "S2-27", "Markdown fences (lowercase & uppercase/symbol langs like ```Python / ```c++) stripped cleanly", async () => {
  resetSettings();
  const docA = new FakeDocument("def s227a():\n    ");
  const itemsA = await runSingleCompletion(docA, new Position(1, 4), "```python\nreturn 1\n```");
  assert.strictEqual(itemsA.length, 1);
  assert.strictEqual(itemsA[0].insertText, "return 1");

  const docB = new FakeDocument("def s227b():\n    ");
  const itemsB = await runSingleCompletion(docB, new Position(1, 4), "```Python\nreturn 2\n```");
  assert.strictEqual(itemsB.length, 1);
  assert.strictEqual(itemsB[0].insertText, "return 2", `Leaked fence lang tag: ${JSON.stringify(itemsB[0].insertText)}`);

  const docC = new FakeDocument("int s227c() {\n  ", "cpp");
  const itemsC = await runSingleCompletion(docC, new Position(1, 2), "```c++\nreturn 3;\n```");
  assert.strictEqual(itemsC.length, 1);
  assert.strictEqual(itemsC[0].insertText, "return 3;", `Leaked fence lang tag: ${JSON.stringify(itemsC[0].insertText)}`);
});

test("Suite 2: Network & SSE Fault Injection", "S2-28", "Chat HTTP 500 in commentToCode falls back cleanly to FIM over HTTP", async () => {
  resetSettings({ commentToCode: true, multiLine: true });
  resetServer();
  enqueueHandlers(
    makeStatusHandler(500, { error: { message: "Chat unavailable" } }),
    makeSSEHandler(["return x * 2"])
  );
  const doc = new FakeDocument("# double x\n");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 0), autoCtx, makeCancelToken());
  assert.strictEqual(serverRequests.length, 2);
  assert.strictEqual(serverRequests[0].url, "/v1/chat/completions");
  assert.strictEqual(serverRequests[1].url, "/beta/completions");
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].insertText, "return x * 2");
});

test("Suite 2: Network & SSE Fault Injection", "S2-29", "multiLine stream whose first token is '\\n\\n' (leading blank line) must keep reading and yield the code", async () => {
  resetSettings({ multiLine: true });
  resetServer();
  enqueueHandlers(makeSSEHandler(["\n\n", "  const total = subtotal + tax;"], { chunkDelayMs: 5 }));
  const doc = new FakeDocument("function sum(subtotal, taxCents) {\n  const tax = Math.max(0, taxCents);\n  return subtotal + tax;\n}", "typescript");
  const pos = new Position(1, 36);
  const items = await capturedProvider.provideInlineCompletionItems(doc, pos, autoCtx, makeCancelToken());
  assert.strictEqual(items.length, 1, "leading '\\n\\n' token must not end the stream with an empty completion");
  assert(
    String(items[0].insertText).includes("const total = subtotal + tax;"),
    `Got ${JSON.stringify(items[0].insertText)}`
  );
});

// ════════════════════════════════════════════════════════════════════════════
// SUITE 3: URL Resolution & Payload Schema Matrix (18 cases)
// ════════════════════════════════════════════════════════════════════════════

async function triggerFIMWithBase(apiBase, docText = "def u(x): ", col = 10) {
  resetSettings({ apiBase, commentToCode: false });
  resetServer();
  enqueueHandlers(makeSSEHandler(["pass"]));
  const doc = new FakeDocument(docText, "python");
  await capturedProvider.provideInlineCompletionItems(doc, new Position(0, col), autoCtx, makeCancelToken());
  return serverRequests[0];
}

async function triggerCommentChatWithBase(apiBase, extraSettings = {}) {
  resetSettings({ apiBase, commentToCode: true, multiLine: true, ...extraSettings });
  resetServer();
  enqueueHandlers(makeSSEHandler(["return 1"], { mode: "chat" }));
  const doc = new FakeDocument("def c():\n    # return 1\n    ", "python");
  await capturedProvider.provideInlineCompletionItems(doc, new Position(2, 4), autoCtx, makeCancelToken());
  return serverRequests[0];
}

async function triggerNextEditWithBase(apiBase) {
  resetSettings({ apiBase, commentToCode: false });
  resetServer();
  enqueueHandlers(
    makeSSEHandler([JSON.stringify({ old: "a = 1", new: "a = 2", reason: "r" })], { mode: "chat" })
  );
  const doc = new FakeDocument("a = 1\nb = 2\n", "python");
  mockVscode.window.activeTextEditor = {
    document: doc,
    selection: new Selection(new Position(1, 0), new Position(1, 0)),
    revealRange() {},
  };
  await commandHandlers["dsAutocomplete.nextEdit"]();
  await clearProviderState();
  return serverRequests[0];
}

test("Suite 3: URL Resolution & Payload Schema", "S3-01", "bare host FIM -> /v1/chat/completions + Chat-FIM messages+thinking", async () => {
  const req = await triggerFIMWithBase(serverBaseUrl);
  assert.strictEqual(req.url, "/v1/chat/completions");
  assert(Array.isArray(req.jsonBody.messages) && req.jsonBody.messages.length === 2);
  assert(req.jsonBody.messages[1].content.includes("<CURSOR>"));
  assert.deepStrictEqual(req.jsonBody.thinking, { type: "disabled" });
  assert.strictEqual(req.jsonBody.prompt, undefined);
});

test("Suite 3: URL Resolution & Payload Schema", "S3-02", "bare host nextEdit -> /v1/chat/completions + json_object + thinking", async () => {
  const req = await triggerNextEditWithBase(serverBaseUrl);
  assert.strictEqual(req.url, "/v1/chat/completions");
  assert.deepStrictEqual(req.jsonBody.response_format, { type: "json_object" });
  assert.deepStrictEqual(req.jsonBody.thinking, { type: "disabled" });
});

test("Suite 3: URL Resolution & Payload Schema", "S3-03", "trailing slash '/' FIM -> /v1/chat/completions", async () => {
  const req = await triggerFIMWithBase(serverBaseUrl + "/");
  assert.strictEqual(req.url, "/v1/chat/completions");
  assert(Array.isArray(req.jsonBody.messages));
});

test("Suite 3: URL Resolution & Payload Schema", "S3-04", "trailing slash '/' commentToCode -> /v1/chat/completions + med thinking", async () => {
  const req = await triggerCommentChatWithBase(serverBaseUrl + "/");
  assert.strictEqual(req.url, "/v1/chat/completions");
  assert.deepStrictEqual(req.jsonBody.thinking, { type: "disabled" });
  assert.strictEqual(req.jsonBody.max_tokens, 8000);
  assert.strictEqual(req.jsonBody.response_format, undefined);
});

test("Suite 3: URL Resolution & Payload Schema", "S3-05", "'/v1' FIM -> /v1/chat/completions + Chat-FIM payload", async () => {
  const req = await triggerFIMWithBase(serverBaseUrl + "/v1");
  assert.strictEqual(req.url, "/v1/chat/completions");
  assert(Array.isArray(req.jsonBody.messages));
  assert.deepStrictEqual(req.jsonBody.thinking, { type: "disabled" });
});

test("Suite 3: URL Resolution & Payload Schema", "S3-06", "'/v1' nextEdit -> /v1/chat/completions + json_object", async () => {
  const req = await triggerNextEditWithBase(serverBaseUrl + "/v1");
  assert.strictEqual(req.url, "/v1/chat/completions");
  assert.deepStrictEqual(req.jsonBody.response_format, { type: "json_object" });
});

test("Suite 3: URL Resolution & Payload Schema", "S3-07", "'/v1/' FIM -> /v1/chat/completions", async () => {
  const req = await triggerFIMWithBase(serverBaseUrl + "/v1/");
  assert.strictEqual(req.url, "/v1/chat/completions");
  assert(Array.isArray(req.jsonBody.messages));
});

test("Suite 3: URL Resolution & Payload Schema", "S3-08", "'/v1/' commentToCode chatThinking='max' -> thinking enabled + 16000 max_tokens", async () => {
  const req = await triggerCommentChatWithBase(serverBaseUrl + "/v1/", { chatThinking: "max" });
  assert.strictEqual(req.url, "/v1/chat/completions");
  assert.deepStrictEqual(req.jsonBody.thinking, { type: "enabled" });
  assert.strictEqual(req.jsonBody.max_tokens, 16000);
});

test("Suite 3: URL Resolution & Payload Schema", "S3-09", "'/beta/completions' FIM -> /beta/completions + native prompt/suffix", async () => {
  const req = await triggerFIMWithBase(serverBaseUrl + "/beta/completions", "def u9(x):\n    ", 15);
  assert.strictEqual(req.url, "/beta/completions");
  assert.strictEqual(typeof req.jsonBody.prompt, "string");
  assert.strictEqual(typeof req.jsonBody.suffix, "string");
  assert.strictEqual(req.jsonBody.messages, undefined);
  assert.strictEqual(req.jsonBody.thinking, undefined);
});

test("Suite 3: URL Resolution & Payload Schema", "S3-10", "'/beta/completions' commentToCode -> /v1/chat/completions", async () => {
  const req = await triggerCommentChatWithBase(serverBaseUrl + "/beta/completions");
  assert.strictEqual(req.url, "/v1/chat/completions");
  assert(Array.isArray(req.jsonBody.messages));
});

test("Suite 3: URL Resolution & Payload Schema", "S3-11", "'/v1/completions' FIM -> /v1/completions + native prompt/suffix", async () => {
  const req = await triggerFIMWithBase(serverBaseUrl + "/v1/completions");
  assert.strictEqual(req.url, "/v1/completions");
  assert.strictEqual(typeof req.jsonBody.prompt, "string");
  assert.strictEqual(typeof req.jsonBody.suffix, "string");
  assert.strictEqual(req.jsonBody.messages, undefined);
});

test("Suite 3: URL Resolution & Payload Schema", "S3-12", "'/v1/completions' nextEdit -> /v1/chat/completions", async () => {
  const req = await triggerNextEditWithBase(serverBaseUrl + "/v1/completions");
  assert.strictEqual(req.url, "/v1/chat/completions");
  assert.deepStrictEqual(req.jsonBody.response_format, { type: "json_object" });
});

test("Suite 3: URL Resolution & Payload Schema", "S3-13", "'/v1/chat/completions' FIM -> /v1/chat/completions + Chat-FIM messages", async () => {
  const req = await triggerFIMWithBase(serverBaseUrl + "/v1/chat/completions");
  assert.strictEqual(req.url, "/v1/chat/completions");
  assert(Array.isArray(req.jsonBody.messages));
  assert(req.jsonBody.messages[1].content.includes("<CURSOR>"));
  assert.deepStrictEqual(req.jsonBody.thinking, { type: "disabled" });
});

test("Suite 3: URL Resolution & Payload Schema", "S3-14", "'/v1/chat/completions' commentToCode -> /v1/chat/completions", async () => {
  const req = await triggerCommentChatWithBase(serverBaseUrl + "/v1/chat/completions", { chatMaxTokens: 32000 });
  assert.strictEqual(req.url, "/v1/chat/completions");
  assert.strictEqual(req.jsonBody.max_tokens, 32000);
});

test("Suite 3: URL Resolution & Payload Schema", "S3-15", "subpath proxy '/proxy/v1' FIM -> /proxy/v1/chat/completions", async () => {
  const req = await triggerFIMWithBase(serverBaseUrl + "/proxy/v1");
  assert.strictEqual(req.url, "/proxy/v1/chat/completions");
  assert(Array.isArray(req.jsonBody.messages));
  assert.deepStrictEqual(req.jsonBody.thinking, { type: "disabled" });
});

test("Suite 3: URL Resolution & Payload Schema", "S3-16", "subpath proxy '/proxy/v1' nextEdit -> /proxy/v1/chat/completions", async () => {
  const req = await triggerNextEditWithBase(serverBaseUrl + "/proxy/v1");
  assert.strictEqual(req.url, "/proxy/v1/chat/completions");
  assert.deepStrictEqual(req.jsonBody.response_format, { type: "json_object" });
});

test("Suite 3: URL Resolution & Payload Schema", "S3-17", "subpath proxy '/proxy/beta/completions' FIM vs Chat resolution", async () => {
  const fimReq = await triggerFIMWithBase(serverBaseUrl + "/proxy/beta/completions");
  assert.strictEqual(fimReq.url, "/proxy/beta/completions");
  assert.strictEqual(typeof fimReq.jsonBody.prompt, "string");

  const chatReq = await triggerNextEditWithBase(serverBaseUrl + "/proxy/beta/completions");
  assert.strictEqual(chatReq.url, "/proxy/v1/chat/completions");
  assert(Array.isArray(chatReq.jsonBody.messages));
});

test("Suite 3: URL Resolution & Payload Schema", "S3-18", "HTTP auth/SSE headers + stop tokens for multiLine true vs false", async () => {
  resetSettings({ apiBase: serverBaseUrl + "/beta/completions", multiLine: true, stopTokens: ["END_MARK"] });
  resetServer();
  enqueueHandlers(makeSSEHandler(["x"]));
  await capturedProvider.provideInlineCompletionItems(new FakeDocument("a = "), new Position(0, 4), autoCtx, makeCancelToken());
  const r1 = serverRequests[0];
  assert.strictEqual(r1.headers.authorization, "Bearer test-protocol-key");
  assert.strictEqual(r1.headers["content-type"], "application/json");
  assert.strictEqual(r1.headers.accept, "text/event-stream");
  assert.deepStrictEqual(r1.jsonBody.stop, ["\n\n\n", "END_MARK"]);

  resetSettings({ apiBase: serverBaseUrl + "/beta/completions", multiLine: false, stopTokens: ["END_MARK"] });
  resetServer();
  enqueueHandlers(makeSSEHandler(["y"]));
  await capturedProvider.provideInlineCompletionItems(new FakeDocument("b = "), new Position(0, 4), autoCtx, makeCancelToken());
  const r2 = serverRequests[0];
  assert.deepStrictEqual(r2.jsonBody.stop, ["\n", "END_MARK"]);
});

// ════════════════════════════════════════════════════════════════════════════
// SUITE 4: State Machine & Editor UX (28 cases)
// ════════════════════════════════════════════════════════════════════════════

test("Suite 4: State Machine & Editor UX", "S4-01", "20-keystroke rapid burst coalesces to 1 HTTP request with final context", async () => {
  await clearProviderState();
  resetSettings({ debounceMs: 60 });
  resetServer();
  enqueueHandlers(makeSSEHandler([" + 20"]));

  const uri = "file:///burst20.py";
  let line = "total = ";
  const promises = [];
  for (let i = 1; i <= 20; i++) {
    line += String(i % 10);
    const doc = new FakeDocument("def burst():\n    " + line, "python", uri);
    promises.push(
      capturedProvider.provideInlineCompletionItems(doc, new Position(1, 4 + line.length), autoCtx, makeCancelToken())
    );
    if (i < 20) await sleep(5);
  }
  const results = await Promise.all(promises);
  assert.strictEqual(serverRequests.length, 1, `Expected 1 request, got ${serverRequests.length}`);
  for (let i = 0; i < 19; i++) {
    assert.deepStrictEqual(results[i], [], `Superseded keystroke ${i} did not resolve []`);
  }
  assert.strictEqual(results[19].length, 1);
  assert.strictEqual(results[19][0].insertText, " + 20");
  assert(serverRequests[0].jsonBody.prompt.endsWith(line), "Final request did not carry 20th keystroke prefix");
});

test("Suite 4: State Machine & Editor UX", "S4-02", "Cancel during debounce resolves [] with 0 HTTP requests", async () => {
  await clearProviderState();
  resetSettings({ debounceMs: 60 });
  resetServer();
  const doc = new FakeDocument("def c_deb():\n    x = ");
  const tok = makeCancelToken();
  const p = capturedProvider.provideInlineCompletionItems(doc, new Position(1, 8), autoCtx, tok);
  await sleep(15);
  tok.cancel();
  const res = await p;
  await sleep(80);
  assert.deepStrictEqual(res, []);
  assert.strictEqual(serverRequests.length, 0);
});

test("Suite 4: State Machine & Editor UX", "S4-03", "Cancel mid-stream destroys socket and resolves [] cleanly", async () => {
  await clearProviderState();
  resetSettings({ debounceMs: 20 });
  resetServer();
  let serverSawClose = false;
  enqueueHandlers(
    makeSSEHandler([], {
      rawHandler: async (req, res) => {
        // headers already written by makeSSEHandler
        res.write(`data: ${ssePayload("part1")}\n\n`);
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 2000);
          const onClose = () => {
            serverSawClose = true;
            clearTimeout(t);
            resolve();
          };
          res.once("close", onClose);
          if (res.socket) res.socket.once("close", onClose);
        });
      },
    })
  );
  const doc = new FakeDocument("def c_mid():\n    x = ");
  const tok = makeCancelToken();
  const p = capturedProvider.provideInlineCompletionItems(doc, new Position(1, 8), autoCtx, tok);
  await sleep(60);
  tok.cancel();
  const res = await p;
  await sleep(50);
  assert.deepStrictEqual(res, []);
  assert(serverSawClose, "Server socket did not observe cancellation close");
});

test("Suite 4: State Machine & Editor UX", "S4-04", "Instant-remainder char-by-char typing shrinks with 0 extra HTTP requests", async () => {
  await clearProviderState();
  resetSettings();
  resetServer();
  enqueueHandlers(makeSSEHandler(["compute(alpha, beta)"]));
  const uri = "file:///instant_char.py";
  const base = "val = ";
  const target = "compute(alpha, beta)";
  const doc0 = new FakeDocument(base, "python", uri);
  const items0 = await capturedProvider.provideInlineCompletionItems(doc0, new Position(0, base.length), autoCtx, makeCancelToken());
  assert.strictEqual(items0[0].insertText, target);
  assert.strictEqual(serverRequests.length, 1);

  for (let i = 1; i <= 8; i++) {
    const typed = target.slice(0, i);
    const docN = new FakeDocument(base + typed, "python", uri);
    const itemsN = await capturedProvider.provideInlineCompletionItems(
      docN,
      new Position(0, base.length + typed.length),
      autoCtx,
      makeCancelToken()
    );
    assert.strictEqual(itemsN.length, 1);
    assert.strictEqual(itemsN[0].insertText, target.slice(i));
  }
  assert.strictEqual(serverRequests.length, 1, "Char-by-char matching fired unexpected HTTP requests");
});

test("Suite 4: State Machine & Editor UX", "S4-05", "Instant-remainder full consumption clears state; divergence triggers fresh HTTP call", async () => {
  await clearProviderState();
  resetSettings();
  resetServer();
  enqueueHandlers(makeSSEHandler(["abc"]), makeSSEHandler(["xyz"]), makeSSEHandler(["fresh"]));
  const uri = "file:///instant_diverge.py";
  const doc0 = new FakeDocument("v = ", "python", uri);
  await capturedProvider.provideInlineCompletionItems(doc0, new Position(0, 4), autoCtx, makeCancelToken());

  // Full consumption
  const docFull = new FakeDocument("v = abc", "python", uri);
  const resFull = await capturedProvider.provideInlineCompletionItems(docFull, new Position(0, 7), autoCtx, makeCancelToken());
  assert.deepStrictEqual(resFull, []);
  assert.strictEqual(serverRequests.length, 1);

  // Subsequent trigger fires new request
  const docNext = new FakeDocument("v = abc + ", "python", uri);
  const resNext = await capturedProvider.provideInlineCompletionItems(docNext, new Position(0, 10), autoCtx, makeCancelToken());
  assert.strictEqual(resNext[0].insertText, "xyz");
  assert.strictEqual(serverRequests.length, 2);

  // Divergence ("w" instead of "x") fires new request
  const docDiv = new FakeDocument("v = abc + w", "python", uri);
  const resDiv = await capturedProvider.provideInlineCompletionItems(docDiv, new Position(0, 11), autoCtx, makeCancelToken());
  assert.strictEqual(resDiv[0].insertText, "fresh");
  assert.strictEqual(serverRequests.length, 3);
});

test("Suite 4: State Machine & Editor UX", "S4-06", "acceptWord on multi-line suggestion preserves remaining line & newline", async () => {
  await clearProviderState();
  resetSettings();
  resetServer();
  enqueueHandlers(makeSSEHandler(["foo_bar baz\n    qux()"]));
  const doc = new FakeDocument("res = ");
  await capturedProvider.provideInlineCompletionItems(doc, new Position(0, 6), autoCtx, makeCancelToken());

  const inserted = [];
  mockVscode.window.activeTextEditor = {
    document: doc,
    selection: new Selection(new Position(0, 6), new Position(0, 6)),
    edit: async (fn) => {
      fn({
        insert: (p, txt) => {
          inserted.push(txt);
          const nextPos = doc.applyInsert(p, txt);
          mockVscode.window.activeTextEditor.selection = new Selection(nextPos, nextPos);
        },
      });
      return true;
    },
  };

  await commandHandlers["dsAutocomplete.acceptWord"]();
  assert.deepStrictEqual(inserted, ["foo_bar "]);
  const rem1 = await capturedProvider.provideInlineCompletionItems(doc, mockVscode.window.activeTextEditor.selection.active, autoCtx, makeCancelToken());
  assert.strictEqual(rem1[0].insertText, "baz\n    qux()");

  await commandHandlers["dsAutocomplete.acceptWord"]();
  assert.deepStrictEqual(inserted, ["foo_bar ", "baz"]);
  const rem2 = await capturedProvider.provideInlineCompletionItems(doc, mockVscode.window.activeTextEditor.selection.active, autoCtx, makeCancelToken());
  assert.strictEqual(rem2[0].insertText, "\n    qux()");
});

test("Suite 4: State Machine & Editor UX", "S4-07", "acceptWord on Chinese UTF-8 suggestion inserts whole word without splitting characters", async () => {
  await clearProviderState();
  resetSettings();
  resetServer();
  enqueueHandlers(makeSSEHandler(["计算总和 结果变量"]));
  const doc = new FakeDocument("# ");
  await capturedProvider.provideInlineCompletionItems(doc, new Position(0, 2), autoCtx, makeCancelToken());

  const inserted = [];
  mockVscode.window.activeTextEditor = {
    document: doc,
    selection: new Selection(new Position(0, 2), new Position(0, 2)),
    edit: async (fn) => {
      fn({
        insert: (p, txt) => {
          inserted.push(txt);
          const nextPos = doc.applyInsert(p, txt);
          mockVscode.window.activeTextEditor.selection = new Selection(nextPos, nextPos);
        },
      });
      return true;
    },
  };

  await commandHandlers["dsAutocomplete.acceptWord"]();
  assert.deepStrictEqual(inserted, ["计算总和 "]);
  const rem = await capturedProvider.provideInlineCompletionItems(doc, mockVscode.window.activeTextEditor.selection.active, autoCtx, makeCancelToken());
  assert.strictEqual(rem[0].insertText, "结果变量");
});

test("Suite 4: State Machine & Editor UX", "S4-08", "acceptLine on multi-line Chinese + CRLF with sync selection event preserves remainder", async () => {
  await clearProviderState();
  resetSettings();
  resetServer();
  enqueueHandlers(makeSSEHandler(["    # 第一行中文\n    result = 1\n    return result"]));
  const doc = new FakeDocument("def cn_fn():\r\n", "python");
  await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 0), autoCtx, makeCancelToken());

  const inserted = [];
  mockVscode.window.activeTextEditor = {
    document: doc,
    selection: new Selection(new Position(1, 0), new Position(1, 0)),
    edit: async (fn) => {
      fn({
        insert: (p, txt) => {
          inserted.push(txt);
          const nextPos = doc.applyInsert(p, txt);
          mockVscode.window.activeTextEditor.selection = new Selection(nextPos, nextPos);
          // Fire sync selection listener mid-edit (VSCode real behavior)
          for (const listener of selectionListeners) {
            listener({ textEditor: { document: doc, selection: mockVscode.window.activeTextEditor.selection } });
          }
        },
      });
      return true;
    },
  };

  await commandHandlers["dsAutocomplete.acceptLine"]();
  assert.deepStrictEqual(inserted, ["    # 第一行中文\n"]);
  const reqCountBefore = serverRequests.length;
  const rem = await capturedProvider.provideInlineCompletionItems(doc, mockVscode.window.activeTextEditor.selection.active, autoCtx, makeCancelToken());
  assert.strictEqual(serverRequests.length, reqCountBefore, "acceptLine remainder triggered unwanted API call");
  assert.strictEqual(rem[0].insertText, "    result = 1\n    return result");
});

test("Suite 4: State Machine & Editor UX", "S4-09", "acceptWord/acceptLine without active suggestion delegates to inlineSuggest.commit", async () => {
  await clearProviderState();
  executedCommands = [];
  mockVscode.window.activeTextEditor = {
    document: new FakeDocument("x = 1"),
    selection: new Selection(new Position(0, 5), new Position(0, 5)),
  };
  await commandHandlers["dsAutocomplete.acceptWord"]();
  await commandHandlers["dsAutocomplete.acceptLine"]();
  assert.deepStrictEqual(executedCommands, [
    "editor.action.inlineSuggest.commit",
    "editor.action.inlineSuggest.commit",
  ]);
});

test("Suite 4: State Machine & Editor UX", "S4-10", "selectedCompletionInfo: debounced live lookahead splices continuation, full returns [], mismatch falls through", async () => {
  await clearProviderState();
  resetSettings();
  resetServer();
  enqueueHandlers(makeSSEHandler(["(a, b)"]), makeSSEHandler(["fallback_val"]));

  const doc = new FakeDocument("x = com");
  const range = new Range(new Position(0, 4), new Position(0, 7));

  const lookaheadRes = await capturedProvider.provideInlineCompletionItems(
    doc,
    new Position(0, 7),
    { triggerKind: 0, selectedCompletionInfo: { text: "compute", range } },
    makeCancelToken()
  );
  assert(Array.isArray(lookaheadRes) && lookaheadRes.length === 1);
  assert.strictEqual(lookaheadRes[0].insertText, "compute(a, b)");
  assert.strictEqual(lookaheadRes[0].range, range);
  assert.strictEqual(serverRequests.length, 1);

  const fullDoc = new FakeDocument("x = compute(a)");
  const fullRes = await capturedProvider.provideInlineCompletionItems(
    fullDoc,
    new Position(0, 14),
    { triggerKind: 0, selectedCompletionInfo: { text: "compute(a)", range: new Range(new Position(0, 4), new Position(0, 14)) } },
    makeCancelToken()
  );
  assert.deepStrictEqual(fullRes, []);
  assert.strictEqual(serverRequests.length, 1);

  const divDoc = new FakeDocument("x = other");
  const divRes = await capturedProvider.provideInlineCompletionItems(
    divDoc,
    new Position(0, 9),
    { triggerKind: 0, selectedCompletionInfo: { text: "compute(a)", range: new Range(new Position(0, 4), new Position(0, 9)) } },
    makeCancelToken()
  );
  assert.strictEqual(serverRequests.length, 2);
  assert.strictEqual(divRes[0].insertText, "fallback_val");
});

test("Suite 4: State Machine & Editor UX", "S4-11", "History recovery restores suggestion after cursor rejection without API call", async () => {
  await clearProviderState();
  resetSettings();
  resetServer();
  enqueueHandlers(makeSSEHandler(["print(result)"]));
  const uri = "file:///history_recover.py";
  const doc = new FakeDocument("def h():\n    \n    pass", "python", uri);
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 4), autoCtx, makeCancelToken());
  assert.strictEqual(items[0].insertText, "print(result)");

  // Simulate cursor moving away -> selection listener rejects & clears _lastSuggestion
  for (const fn of selectionListeners) {
    fn({ textEditor: { document: doc, selection: new Selection(new Position(2, 4), new Position(2, 4)) } });
  }

  // User returns and types 'pr' on line 1 -> recovered from history without HTTP call
  const doc2 = new FakeDocument("def h():\n    pr\n    pass", "python", uri);
  const rec = await capturedProvider.provideInlineCompletionItems(doc2, new Position(1, 6), autoCtx, makeCancelToken());
  assert.strictEqual(serverRequests.length, 1, "History recovery must not call API");
  assert.strictEqual(rec.length, 1);
  assert.strictEqual(rec[0].insertText, "int(result)");
});

test("Suite 4: State Machine & Editor UX", "S4-12", "Non-empty selection skips only on the active document URI", async () => {
  await clearProviderState();
  resetSettings();
  resetServer();
  enqueueHandlers(makeSSEHandler(["ok"]));

  const docA = new FakeDocument("x = ", "python", "file:///sel_a.py");
  mockVscode.window.activeTextEditor = {
    document: docA,
    selection: new Selection(new Position(0, 0), new Position(0, 2)),
  };
  const skipped = await capturedProvider.provideInlineCompletionItems(docA, new Position(0, 4), autoCtx, makeCancelToken());
  assert.deepStrictEqual(skipped, []);
  assert.strictEqual(serverRequests.length, 0);

  const docB = new FakeDocument("y = ", "python", "file:///sel_b.py");
  const notSkipped = await capturedProvider.provideInlineCompletionItems(docB, new Position(0, 4), autoCtx, makeCancelToken());
  assert.strictEqual(serverRequests.length, 1);
  assert.strictEqual(notSkipped[0].insertText, "ok");
});

test("Suite 4: State Machine & Editor UX", "S4-13", "disabledLanguages skips configured language and allows others", async () => {
  await clearProviderState();
  resetSettings({ disabledLanguages: ["markdown"] });
  resetServer();
  enqueueHandlers(makeSSEHandler(["1"]));

  const md = new FakeDocument("# Title\nText ", "markdown");
  const rMd = await capturedProvider.provideInlineCompletionItems(md, new Position(1, 5), autoCtx, makeCancelToken());
  assert.deepStrictEqual(rMd, []);
  assert.strictEqual(serverRequests.length, 0);

  const py = new FakeDocument("x = ", "python");
  const rPy = await capturedProvider.provideInlineCompletionItems(py, new Position(0, 4), autoCtx, makeCancelToken());
  assert.strictEqual(serverRequests.length, 1);
  assert.strictEqual(rPy[0].insertText, "1");
});

test("Suite 4: State Machine & Editor UX", "S4-14", "replacePartialWord false vs true controls item.range and inline prefix dedup", async () => {
  await clearProviderState();
  resetSettings({ replacePartialWord: false });
  resetServer();
  enqueueHandlers(makeSSEHandler(["print(value)"]));
  const doc1 = new FakeDocument("pri");
  const r1 = await capturedProvider.provideInlineCompletionItems(doc1, new Position(0, 3), autoCtx, makeCancelToken());
  assert.strictEqual(r1[0].range, undefined);
  assert.strictEqual(r1[0].insertText, "nt(value)");

  await clearProviderState();
  resetSettings({ replacePartialWord: true });
  resetServer();
  enqueueHandlers(makeSSEHandler(["print(value)"]));
  const doc2 = new FakeDocument("pri_unique");
  // Cursor at col 3 of "pri"
  const doc3 = new FakeDocument("x = pri");
  const r2 = await capturedProvider.provideInlineCompletionItems(doc3, new Position(0, 7), autoCtx, makeCancelToken());
  assert(r2[0].range, "replacePartialWord=true must attach word range");
  assert.strictEqual(r2[0].range.start.character, 4);
  assert.strictEqual(r2[0].range.end.character, 7);
  assert.strictEqual(r2[0].insertText, "print(value)");
  assert.strictEqual(spliceCompletion(doc3, new Position(0, 7), r2[0]).spliced, "x = print(value)");
});

test("Suite 4: State Machine & Editor UX", "S4-15", "Cache hit on identical context/model across URIs; miss on model or suffix change", async () => {
  await clearProviderState();
  resetSettings();
  resetServer();
  enqueueHandlers(makeSSEHandler(["cached_res"]), makeSSEHandler(["model_miss"]), makeSSEHandler(["suffix_miss"]));

  const code = "def cache_test_unique_99():\n    x = ";
  const doc1 = new FakeDocument(code, "python", "file:///dirA/same.py");
  const r1 = await capturedProvider.provideInlineCompletionItems(doc1, new Position(1, 8), autoCtx, makeCancelToken());
  assert.strictEqual(r1[0].insertText, "cached_res");
  assert.strictEqual(serverRequests.length, 1);

  // Different URI, same basename & content -> bypasses _lastSuggestion/history and tests _cache directly
  const doc2 = new FakeDocument(code, "python", "file:///dirB/same.py");
  const r2 = await capturedProvider.provideInlineCompletionItems(doc2, new Position(1, 8), autoCtx, makeCancelToken());
  assert.strictEqual(r2[0].insertText, "cached_res");
  assert.strictEqual(serverRequests.length, 1, "Cache hit should not fire HTTP request");

  // Different model -> cache miss
  settings.model = "deepseek-v4-pro";
  const doc3 = new FakeDocument(code, "python", "file:///dirC/same.py");
  const r3 = await capturedProvider.provideInlineCompletionItems(doc3, new Position(1, 8), autoCtx, makeCancelToken());
  assert.strictEqual(r3[0].insertText, "model_miss");
  assert.strictEqual(serverRequests.length, 2);

  // Different suffix -> cache miss
  const doc4 = new FakeDocument(code + "\n    y = 999", "python", "file:///dirD/same.py");
  const r4 = await capturedProvider.provideInlineCompletionItems(doc4, new Position(1, 8), autoCtx, makeCancelToken());
  assert.strictEqual(r4[0].insertText, "suffix_miss");
  assert.strictEqual(serverRequests.length, 3);
});

test("Suite 4: State Machine & Editor UX", "S4-16", "Correction mode: recent edit triggers replacement range; non-recent or dissimilar does not", async () => {
  await clearProviderState();
  resetSettings();
  resetServer();
  enqueueHandlers(
    makeSSEHandler(["total_val = 1\nprint(total_val)"]),
    makeSSEHandler(["# fix typo\ntotal_v2 = 2\nprint(total_v2)"]),
    makeSSEHandler(["unrelated_fn()\nprint(1)"])
  );

  const doc = new FakeDocument("total_val = 0\n", "python", "file:///corr1.py");
  for (const fn of docListeners) {
    fn({ document: doc, contentChanges: [{ text: "total_val = 0", range: new Range(new Position(0, 0), new Position(0, 13)) }] });
  }
  const r1 = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 0), autoCtx, makeCancelToken());
  assert(r1[0].range && r1[0].range.start.line === 0, "Expected correction range from line 0");

  await clearProviderState();
  const doc2 = new FakeDocument("total_v2 = 0\n", "python", "file:///corr2.py");
  for (const fn of docListeners) {
    fn({ document: doc2, contentChanges: [{ text: "total_v2 = 0", range: new Range(new Position(0, 0), new Position(0, 12)) }] });
  }
  const r2 = await capturedProvider.provideInlineCompletionItems(doc2, new Position(1, 0), autoCtx, makeCancelToken());
  assert(r2[0].range && r2[0].range.start.line === 0, "Expected correction range with leading comment");
  assert(r2[0].insertText.startsWith("# fix typo"));

  // Dissimilar completion on recent line -> no range
  await clearProviderState();
  const docDissim = new FakeDocument("total_v3 = 0\n", "python", "file:///corr_dissim.py");
  for (const fn of docListeners) {
    fn({ document: docDissim, contentChanges: [{ text: "total_v3 = 0", range: new Range(new Position(0, 0), new Position(0, 12)) }] });
  }
  const r4 = await capturedProvider.provideInlineCompletionItems(docDissim, new Position(1, 0), autoCtx, makeCancelToken());
  assert(!r4[0].range || r4[0].range.start.line !== 0);
});

test("Suite 4: State Machine & Editor UX", "S4-17", "Correction mode does NOT trigger when line was not recently edited", async () => {
  await clearProviderState();
  resetSettings();
  resetServer();
  enqueueHandlers(makeSSEHandler(["fresh_var = 1\nprint(fresh_var)"]));
  const docNoEdit = new FakeDocument("fresh_var = 0\n", "python", "file:///corr_noedit.py");
  const r = await capturedProvider.provideInlineCompletionItems(docNoEdit, new Position(1, 0), autoCtx, makeCancelToken());
  assert.strictEqual(r[0].range, undefined, "Non-recent line must not trigger correction replacement range");
});

test("Suite 4: State Machine & Editor UX", "S4-18", "nextEdit exact match picks occurrence closest to cursor", async () => {
  await clearProviderState();
  resetSettings();
  resetServer();
  enqueueHandlers(makeSSEHandler([JSON.stringify({ old: "count = 0", new: "count = 1", reason: "nearest" })], { mode: "chat" }));

  const lines = ["count = 0", ...Array(8).fill("pass"), "count = 0", "return count"];
  const doc = new FakeDocument(lines.join("\n"), "python");
  mockVscode.window.activeTextEditor = {
    document: doc,
    selection: new Selection(new Position(10, 0), new Position(10, 0)),
    revealRange() {},
  };
  await commandHandlers["dsAutocomplete.nextEdit"]();
  const active = mockVscode.window.activeTextEditor.selection.active;
  assert.strictEqual(active.line, 9, `Expected closest occurrence on line 9, got line ${active.line}`);
  const items = await capturedProvider.provideInlineCompletionItems(doc, active, autoCtx, makeCancelToken());
  assert.strictEqual(items[0].range.start.line, 9);
  assert.strictEqual(items[0].insertText, "count = 1");
});

test("Suite 4: State Machine & Editor UX", "S4-19", "nextEdit fuzzy indent match locates stripped-indent multi-line block", async () => {
  await clearProviderState();
  resetSettings();
  resetServer();
  enqueueHandlers(
    makeSSEHandler([
      JSON.stringify({ old: "a = 1\nb = 2", new: "    a = 10\n    b = 20", reason: "fuzzy" }),
    ], { mode: "chat" })
  );
  const doc = new FakeDocument("def fn():\n    a = 1\n    b = 2\n    return a + b\n", "python");
  mockVscode.window.activeTextEditor = {
    document: doc,
    selection: new Selection(new Position(3, 4), new Position(3, 4)),
    revealRange() {},
  };
  await commandHandlers["dsAutocomplete.nextEdit"]();
  const active = mockVscode.window.activeTextEditor.selection.active;
  assert.strictEqual(active.line, 2);
  const items = await capturedProvider.provideInlineCompletionItems(doc, active, autoCtx, makeCancelToken());
  assert.strictEqual(items[0].range.start.line, 1);
  assert.strictEqual(items[0].range.end.line, 2);
});

test("Suite 4: State Machine & Editor UX", "S4-20", "nextEdit >60k large file rebases offset accurately", async () => {
  await clearProviderState();
  resetSettings();
  resetServer();
  enqueueHandlers(makeSSEHandler([JSON.stringify({ old: "target_val = 0", new: "target_val = 99", reason: "60k" })], { mode: "chat" }));

  const pad1 = "// pad line 12345678901234\n".repeat(1000); // 27000 chars
  const pad2 = "// pad line 12345678901234\n".repeat(1500); // 40500 chars
  const doc = new FakeDocument(pad1 + "target_val = 0\n" + pad2, "javascript");
  mockVscode.window.activeTextEditor = {
    document: doc,
    selection: new Selection(doc.positionAt(42000), doc.positionAt(42000)),
    revealRange() {},
  };
  await commandHandlers["dsAutocomplete.nextEdit"]();
  const expected = doc.positionAt(pad1.length + "target_val = 0".length);
  const active = mockVscode.window.activeTextEditor.selection.active;
  assert.strictEqual(active.line, expected.line);
  assert.strictEqual(active.character, expected.character);
});

test("Suite 4: State Machine & Editor UX", "S4-21", "nextEdit on Windows CRLF file (exact single-line + multi-line fuzzy nearest-to-cursor)", async () => {
  await clearProviderState();
  resetSettings();
  resetServer();
  // Case A: exact single-line on CRLF
  enqueueHandlers(
    makeSSEHandler([JSON.stringify({ old: "v = 0", new: "v = 1", reason: "crlf1" })], { mode: "chat" }),
    makeSSEHandler([JSON.stringify({ old: "a = 1\nb = 2", new: "    a = 10\n    b = 20", reason: "crlf2" })], { mode: "chat" })
  );
  const docA = new FakeDocument("x = 1\r\nv = 0\r\ny = 2\r\n", "python");
  mockVscode.window.activeTextEditor = {
    document: docA,
    selection: new Selection(new Position(2, 0), new Position(2, 0)),
    revealRange() {},
  };
  await commandHandlers["dsAutocomplete.nextEdit"]();
  assert.strictEqual(mockVscode.window.activeTextEditor.selection.active.line, 1);
  assert.strictEqual(mockVscode.window.activeTextEditor.selection.active.character, 5);
  await clearProviderState();

  // Case B: CRLF file where model outputs \n multi-line old that appears twice (line 1 and line 6) with cursor on line 7
  const docB = new FakeDocument(
    "def f1():\r\n    a = 1\r\n    b = 2\r\n\r\ndef f2():\r\n    a = 1\r\n    b = 2\r\n    return a\r\n",
    "python"
  );
  mockVscode.window.activeTextEditor = {
    document: docB,
    selection: new Selection(new Position(7, 4), new Position(7, 4)),
    revealRange() {},
  };
  await commandHandlers["dsAutocomplete.nextEdit"]();
  const activeB = mockVscode.window.activeTextEditor.selection.active;
  assert.strictEqual(
    activeB.line,
    6,
    `CRLF multi-line fuzzy match should pick closest occurrence (line 6), got line ${activeB.line}`
  );
});

test("Suite 4: State Machine & Editor UX", "S4-22", "nextEdit deletion confirm (deletes full line + newline) vs ignore (no edit)", async () => {
  await clearProviderState();
  resetSettings();
  resetServer();
  enqueueHandlers(
    makeSSEHandler([JSON.stringify({ old: "dead_code()", new: "", reason: "unused" })], { mode: "chat" }),
    makeSSEHandler([JSON.stringify({ old: "dead_code()", new: "", reason: "unused" })], { mode: "chat" })
  );
  const doc = new FakeDocument("x = 1\r\ndead_code()\r\ny = 2\r\n", "python");
  mockVscode.window.activeTextEditor = {
    document: doc,
    selection: new Selection(new Position(2, 0), new Position(2, 0)),
    revealRange() {},
  };

  infoMsgChoice = "删除";
  appliedEdit = null;
  await commandHandlers["dsAutocomplete.nextEdit"]();
  assert(appliedEdit && appliedEdit.deleted, "Expected WorkspaceEdit.delete on confirm");
  const [, delRange] = appliedEdit.deleted;
  assert.strictEqual(delRange.start.line, 1);
  assert.strictEqual(delRange.start.character, 0);
  assert.strictEqual(delRange.end.line, 2);
  assert.strictEqual(delRange.end.character, 0);

  infoMsgChoice = "忽略";
  appliedEdit = null;
  await commandHandlers["dsAutocomplete.nextEdit"]();
  assert.strictEqual(appliedEdit, null, "Ignore must not applyEdit");
});

test("Suite 4: State Machine & Editor UX", "S4-23", "nextEdit strips DSML & markdown fences around JSON and rejects hallucinated old", async () => {
  await clearProviderState();
  resetSettings();
  resetServer();
  enqueueHandlers(
    makeSSEHandler(['```json\n{"old": "k = 1", "new": "k = 2", "reason": "wrapped"}\n```\n<||DSML||>extra'], { mode: "chat" }),
    makeSSEHandler([JSON.stringify({ old: "totally_missing_symbol()", new: "x", reason: "hallucinated" })], { mode: "chat" })
  );
  const doc = new FakeDocument("k = 1\nm = 2\n", "python");
  mockVscode.window.activeTextEditor = {
    document: doc,
    selection: new Selection(new Position(1, 0), new Position(1, 0)),
    revealRange() {},
  };
  await commandHandlers["dsAutocomplete.nextEdit"]();
  assert(statusBarText.includes("wrapped"), `Status: ${statusBarText}`);
  const items1 = await capturedProvider.provideInlineCompletionItems(doc, new Position(0, 5), autoCtx, makeCancelToken());
  assert.strictEqual(items1[0].insertText, "k = 2");

  await clearProviderState();
  mockVscode.window.activeTextEditor = {
    document: doc,
    selection: new Selection(new Position(1, 0), new Position(1, 0)),
    revealRange() {},
  };
  statusBarText = "";
  await commandHandlers["dsAutocomplete.nextEdit"]();
  assert(statusBarText.includes("已拒展示"), `Expected rejection status, got ${statusBarText}`);
});

test("Suite 4: State Machine & Editor UX", "S4-24", "commentToCode with Python '#' triggers chat API and inserts implementation", async () => {
  await clearProviderState();
  resetSettings({ commentToCode: true, multiLine: true });
  resetServer();
  enqueueHandlers(makeSSEHandler(["def add(a, b):\n    return a + b"], { mode: "chat" }));
  const doc = new FakeDocument("# write add(a, b)\n", "python");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 0), autoCtx, makeCancelToken());
  assert.strictEqual(serverRequests.length, 1);
  assert.strictEqual(serverRequests[0].url, "/v1/chat/completions");
  assert.strictEqual(items.length, 1);
  assert(items[0].insertText.includes("def add(a, b):"));
});

test("Suite 4: State Machine & Editor UX", "S4-25", "commentToCode with JS/TS '//' comment should trigger chat API", async () => {
  await clearProviderState();
  resetSettings({ commentToCode: true, multiLine: true });
  resetServer();
  enqueueHandlers(makeSSEHandler(["return a + b;"], { mode: "chat" }));
  const doc = new FakeDocument("function add(a, b) {\n  // return the sum of a and b\n  ", "javascript");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(2, 2), autoCtx, makeCancelToken());
  assert.strictEqual(serverRequests.length, 1);
  assert.strictEqual(
    serverRequests[0].url,
    "/v1/chat/completions",
    `Expected '//' comment to route to /v1/chat/completions, got ${serverRequests[0].url}`
  );
  assert.strictEqual(items.length, 1);
});

test("Suite 4: State Machine & Editor UX", "S4-26", "commentToCode with empty post-processed result must return [] (never emit empty insertText)", async () => {
  await clearProviderState();
  resetSettings({ commentToCode: true, multiLine: true });
  resetServer();
  // Returns markdown fence that cleans to "" (non-empty raw response -> empty post-processed result!)
  enqueueHandlers(makeSSEHandler(["```python\n```"], { mode: "chat" }));
  const doc = new FakeDocument("# empty cleanup test\n", "python");
  const items = await capturedProvider.provideInlineCompletionItems(doc, new Position(1, 0), autoCtx, makeCancelToken());
  assert.deepStrictEqual(
    items,
    [],
    `commentToCode emitted empty item instead of []: ${JSON.stringify(items)}`
  );
});

// ════════════════════════════════════════════════════════════════════════════
// SUITE 5: Property / Fuzz Invariants (35 deterministic randomized cases)
// ════════════════════════════════════════════════════════════════════════════

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rng = mulberry32(0x5eed2026);
const pick = (arr) => arr[Math.floor(rng() * arr.length)];

const FUZZ_LANGS = ["python", "javascript", "typescript", "go", "rust"];
const FUZZ_INDENTS = ["  ", "    ", "\t", "\t\t"];
const FUZZ_TAGS = [
  "",
  "<｜DSML｜>param>x",
  "</｜DSML｜>extra",
  "</｜｜DSML｜｜>extra",
  "<||DSML||>junk",
  "<CURSOR>",
  "</Cursor>",
  "<｜fim▁begin｜>",
  "<｜fim▁end｜>",
  "<|endoftext|>",
];

for (let i = 1; i <= 35; i++) {
  test("Suite 5: Property / Fuzz Invariants", `S5-${String(i).padStart(2, "0")}`, `Fuzz invariant #${i} (no crash, non-empty insertText, no leaked tags, multiLine/UTF-8 invariants)`, async () => {
    await clearProviderState();
    const lang = pick(FUZZ_LANGS);
    const eol = rng() < 0.35 ? "\r\n" : "\n";
    const indent = pick(FUZZ_INDENTS);
    const multiLine = rng() < 0.65;
    const replacePartialWord = rng() < 0.4;
    const commentToCode = rng() < 0.35;
    const useChatFim = rng() < 0.3;
    const crlfSSE = rng() < 0.35;
    const splitUtf8 = rng() < 0.25;

    resetSettings({
      apiBase: serverBaseUrl + (useChatFim ? "/v1" : "/beta/completions"),
      multiLine,
      replacePartialWord,
      commentToCode,
      debounceMs: 15,
    });
    resetServer();

    const headerLine =
      lang === "python"
        ? "def fuzz_fn(x):"
        : lang === "go"
        ? "func fuzzFn(x int) int {"
        : lang === "rust"
        ? "fn fuzz_fn(x: i32) -> i32 {"
        : "function fuzzFn(x) {";
    const commentLine = commentToCode && lang === "python" ? `${indent}# compute fuzz ${i}` : `${indent}let base = x`;
    const cursorMode = pick(["end_of_line", "end_of_indent", "inside_indent", "mid_line", "empty_line"]);
    let targetLine = `${indent}`;
    let curCol = indent.length;
    if (cursorMode === "end_of_line") {
      targetLine = `${indent}val = compute(x)`;
      curCol = targetLine.length;
    } else if (cursorMode === "inside_indent") {
      curCol = Math.max(0, Math.floor(indent.length / 2));
    } else if (cursorMode === "mid_line") {
      targetLine = `${indent}res = alpha + beta`;
      curCol = `${indent}res = alp`.length;
    } else if (cursorMode === "empty_line") {
      targetLine = "";
      curCol = 0;
    }

    const suffix = pick(["", `${eol}${indent}next_step()`, `${eol}}`]);
    const docText = [headerLine, commentLine, targetLine].join(eol) + suffix;
    const doc = new FakeDocument(docText, lang);
    const pos = new Position(2, curCol);

    // Construct messy raw completion payload
    const tag1 = pick(FUZZ_TAGS);
    const tag2 = pick(FUZZ_TAGS);
    const fenceWrap = rng() < 0.25;
    const hasZh = splitUtf8 || rng() < 0.3;
    const zh = hasZh ? " # 中文测试" : "";
    const candidates = [
      `${indent}return x + ${i}${zh}`,
      `\n${indent}val_${i} = x * 2${zh}\n${indent}return val_${i}`,
      `${indent}total = (\n${indent}${indent}x + ${i}`, // unbalanced bracket
      `${indent}a += 1\n${indent}a += 1\n${indent}a += 1\n${indent}a += 1`, // repeat loop
      `${commentLine.trim()}`, // duplicate line
      ``, // empty
    ];
    let raw = pick(candidates) + tag1 + (rng() < 0.5 ? `\n${tag2}` : "");
    if (fenceWrap) raw = "```python\n" + raw + "\n```";

    if (splitUtf8 && raw.length > 0) {
      enqueueHandlers(
        makeSSEHandler([], {
          rawHandler: async (req, res) => {
            const buf = Buffer.from(
              `data: ${ssePayload(raw, "both")}${crlfSSE ? "\r\n\r\n" : "\n\n"}data: [DONE]${crlfSSE ? "\r\n\r\n" : "\n\n"}`,
              "utf8"
            );
            // Split into 2-byte chunks to slice multi-byte UTF-8
            for (let k = 0; k < buf.length; k += 2) {
              if (res.destroyed || res.writableEnded) return;
              res.write(buf.subarray(k, k + 2));
              await sleep(1);
            }
            res.end();
          },
        })
      );
    } else {
      const mid = Math.max(1, Math.floor(raw.length / 2));
      const chunks = raw.length > 4 ? [raw.slice(0, mid), raw.slice(mid)] : [raw];
      enqueueHandlers(makeSSEHandler(chunks, { crlf: crlfSSE, chunkDelayMs: 1 }));
    }

    const items = await capturedProvider.provideInlineCompletionItems(doc, pos, autoCtx, makeCancelToken());
    assert(items === null || Array.isArray(items), "Provider must return array or null");
    if (Array.isArray(items)) {
      for (const item of items) {
        const text = String(item.insertText);
        assert(text.length > 0, `Fuzz #${i} emitted empty insertText (commentToCode=${commentToCode}, raw=${JSON.stringify(raw)})`);
        assert(!/DSML/i.test(text), `Fuzz #${i} leaked DSML: ${JSON.stringify(text)}`);
        assert(!/<｜fim▁(?:begin|end)｜>|<\|endoftext\|>/i.test(text), `Fuzz #${i} leaked FIM token: ${JSON.stringify(text)}`);
        assert(!/<\/?cursor>/i.test(text), `Fuzz #${i} leaked cursor tag: ${JSON.stringify(text)}`);
        if (!multiLine) {
          assert(!text.includes("\n") && !text.includes("\r"), `Fuzz #${i} multiLine:false leaked newline: ${JSON.stringify(text)}`);
        }
        if (hasZh) {
          assert(!text.includes("\uFFFD"), `Fuzz #${i} UTF-8 corruption (U+FFFD): ${JSON.stringify(text)}`);
        }
      }
    }
  });
}

// ── Main Runner (never aborts on first failure; prints full PASSED/FAILED summary) ──
async function main() {
  await startServer();
  resetSettings();
  ext.activate({
    subscriptions: [],
    globalState: { get: () => undefined, update: async () => {} },
  });
  assert(capturedProvider, "Provider failed to register during activate()");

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
      results.push({ ...c, status: "FAIL", error: err && err.message ? err.message : String(err), durationMs: dt });
      console.log(`  [FAIL] ${c.id} ${c.name} (${dt}ms)\n         -> ${err && err.message ? err.message : String(err)}`);
    }
  }

  // Group summary by suite
  const suites = [...new Set(results.map((r) => r.suite))];
  console.log("\n========================================================================");
  console.log("SUMMARY BY SUITE");
  console.log("========================================================================");
  for (const s of suites) {
    const sRes = results.filter((r) => r.suite === s);
    const passed = sRes.filter((r) => r.status === "PASS").length;
    const failed = sRes.filter((r) => r.status === "FAIL").length;
    console.log(`  ${s}: ${passed} PASSED, ${failed} FAILED (total ${sRes.length})`);
  }

  const passedAll = results.filter((r) => r.status === "PASS");
  const failedAll = results.filter((r) => r.status === "FAIL");
  console.log("\n------------------------------------------------------------------------");
  console.log(`TOTAL: ${passedAll.length} PASSED, ${failedAll.length} FAILED (out of ${results.length} cases)`);
  console.log("------------------------------------------------------------------------");

  if (failedAll.length > 0) {
    console.log("\nFAILED CASES DETAIL:");
    for (const f of failedAll) {
      console.log(`  - [${f.id}] (${f.suite}) ${f.name}\n      Reason: ${f.error}`);
    }
  }

  await closeServer();
  ext.deactivate();
  process.exit(failedAll.length > 0 ? 1 : 0);
}

main().catch(async (err) => {
  console.error("FATAL HARNESS ERROR:", err);
  await closeServer();
  process.exit(2);
});
