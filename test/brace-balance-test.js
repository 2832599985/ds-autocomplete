// Brace Balance & Lexical Scanning Deterministic + javac / vm.Script Suite
// Run: node test/brace-balance-test.js
//
// Exercises the REAL extension.js provider/commands against a REAL local
// http.createServer mock (real TCP + SSE for both /beta/completions native FIM
// and /v1/chat/completions Chat-FIM / commentToCode). Only `vscode` is mocked.
// Never aborts on first failure; prints per-suite & total PASS/FAIL summary.
//
// Suites:
//   1. Excess Closing `}` Deduplication
//   2. Echoed Opening `{` Dedup vs Valid Nested Initializers
//   3. Lexical Immunity — Brackets Inside Strings/Comments/Regex/Templates
//   4. Missing Closing `}` Synthesis & Safety Boundaries
//   5. Streaming SSE + Chat-FIM / Comment-to-Code Prompts
//   6. Batch JDK 21 `javac` + Node `vm.Script` Compilation Verification

const assert = require("assert");
const http = require("http");
const Module = require("module");
const path = require("path");
const fs = require("fs");
const os = require("os");
const vm = require("vm");
const { spawnSync } = require("child_process");

const JAVAC = process.env.JAVAC || process.env.JAVAC_EXE || (process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, "bin", process.platform === "win32" ? "javac.exe" : "javac") : "javac");

// ── Settings (package.json defaults, fast debounce) ─────────────────────────
const defaultSettings = {
  apiKey: "test-brace-key",
  model: "deepseek-v4-flash",
  apiBase: "http://127.0.0.1:0/beta/completions",
  maxTokens: 200,
  temperature: 0,
  debounceMs: 10,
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
let serverBaseUrl = "";
function resetSettings(overrides = {}) {
  settings = { ...defaultSettings, apiBase: serverBaseUrl + "/beta/completions", ...overrides };
}

// ── VSCode primitives + LF/CRLF-accurate FakeDocument ───────────────────────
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

const EXT_MAP = {
  java: "java",
  javascript: "js",
  typescript: "ts",
  javascriptreact: "jsx",
  typescriptreact: "tsx",
  go: "go",
  rust: "rs",
  c: "c",
  cpp: "cpp",
  csharp: "cs",
  kotlin: "kt",
  json: "json",
  jsonc: "jsonc",
  css: "css",
  scss: "scss",
  python: "py",
  sql: "sql",
  markdown: "md",
};

let _docSeq = 0;
class FakeDocument {
  constructor(text, lang = "java", name = null) {
    this.languageId = lang;
    this.eol = text.includes("\r\n") ? "\r\n" : "\n";
    const id = ++_docSeq;
    const ext = EXT_MAP[lang] || "txt";
    const base = name || `Test${id}.${ext}`;
    const resolvedUri = `file:///workspace/c${id}/${base}`;
    this.uri = { scheme: "file", fsPath: `/workspace/c${id}/${base}`, toString: () => resolvedUri };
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

// Build a document from source containing a single `§` cursor marker.
function mkDoc(src, opts = {}) {
  let text = opts.crlf ? src.replace(/\r?\n/g, "\r\n") : src;
  const idx = text.indexOf("§");
  if (idx < 0) throw new Error("mkDoc: missing § cursor marker");
  text = text.slice(0, idx) + text.slice(idx + 1);
  const doc = new FakeDocument(text, opts.lang || "java", opts.name || null);
  return { doc, pos: doc.positionAt(idx) };
}

// ── Captured extension-host state ───────────────────────────────────────────
let capturedProvider = null;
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
    applyEdit: async () => true,
    getConfiguration: () => ({
      get: (k) => settings[k],
      update: async (k, v) => {
        settings[k] = v;
      },
    }),
    onDidChangeTextDocument: () => ({ dispose() {} }),
    onDidChangeConfiguration: () => ({ dispose() {} }),
  },
  languages: {
    registerInlineCompletionItemProvider: (sel, provider) => {
      capturedProvider = provider;
      return { dispose() {} };
    },
  },
  window: {
    createStatusBarItem: () => ({ show() {}, dispose() {}, set text(v) {}, set command(v) {}, set tooltip(v) {} }),
    showQuickPick: async () => null,
    showInformationMessage: async () => null,
    showWarningMessage: async () => null,
    activeTextEditor: null,
    onDidChangeTextEditorSelection: () => ({ dispose() {} }),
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

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === "vscode") return mockVscode;
  return origRequire.apply(this, arguments);
};
const ext = origRequire.call(module, path.resolve(__dirname, "..", "extension.js"));

// ── Real HTTP mock server ───────────────────────────────────────────────────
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
function ssePayload(text, mode = "both") {
  const choice = {};
  if (mode === "fim" || mode === "both") choice.text = text;
  if (mode === "chat" || mode === "both") choice.delta = { content: text };
  return JSON.stringify({ choices: [choice] });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeSSEHandler(chunks, opts = {}) {
  return async (req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
    if (res.socket) res.socket.setNoDelay(true);
    res.on("error", () => {});
    for (const c of chunks) {
      if (res.destroyed || res.writableEnded) return;
      res.write(`data: ${ssePayload(c, opts.mode || "both")}\n\n`);
      if (opts.chunkDelayMs) await sleep(opts.chunkDelayMs);
    }
    if (!res.writableEnded && !res.destroyed) {
      res.write("data: [DONE]\n\n");
      res.end();
    }
  };
}

function makeBurstSSE(chunks, mode = "both") {
  return async (req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
    if (res.socket) res.socket.setNoDelay(true);
    res.on("error", () => {});
    const body = chunks.map((c) => `data: ${ssePayload(c, mode)}\n\n`).join("") + "data: [DONE]\n\n";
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
        serverRequests.push({ method: req.method, url: req.url, headers: req.headers, rawBody, jsonBody });
        const fn = handlerQueue.shift();
        if (!fn) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "No handler configured" } }));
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

// ── Helpers ─────────────────────────────────────────────────────────────────
function makeCancelToken() {
  return {
    isCancellationRequested: false,
    _l: [],
    onCancellationRequested(fn) {
      this._l.push(fn);
      return { dispose() {} };
    },
  };
}
const autoCtx = { triggerKind: 0 };

async function clearProviderState() {
  const saved = settings.chainedTab;
  settings.chainedTab = false;
  await commandHandlers["dsAutocomplete.onAccept"]();
  settings.chainedTab = saved;
  const dummy = new FakeDocument("x = 1", "python", "__clear_state__.py");
  mockVscode.window.activeTextEditor = {
    document: dummy,
    selection: new Selection(new Position(0, 0), new Position(0, 0)),
    revealRange() {},
    edit: async () => true,
  };
  await capturedProvider.provideInlineCompletionItems(dummy, new Position(0, 0), autoCtx, makeCancelToken());
  mockVscode.window.activeTextEditor = null;
}

function spliceCompletion(doc, position, item) {
  const startOff = item.range ? doc.offsetAt(item.range.start) : doc.offsetAt(position);
  const endOff = item.range ? doc.offsetAt(item.range.end) : doc.offsetAt(position);
  const rawInsert = String(item.insertText);
  const ins = doc.eol === "\r\n" ? rawInsert.replace(/\r?\n/g, "\r\n") : rawInsert;
  const spliced = doc.text.slice(0, startOff) + ins + doc.text.slice(endOff);
  return { spliced, rawInsert, lines: spliced.split(doc.eol) };
}

let _runSeq = 0;
async function complete(src, modelOut, opts = {}) {
  await clearProviderState();
  const model = `deepseek-v4-flash#b${++_runSeq}`;
  const chatOverrides = opts.chatFim ? { apiBase: serverBaseUrl + "/v1/chat/completions" } : {};
  resetSettings({ model, ...chatOverrides, ...(opts.settings || {}) });
  resetServer();
  const { doc, pos } = mkDoc(src, opts);
  const chunks = Array.isArray(modelOut) ? modelOut : [modelOut];
  const mode = opts.mode || (opts.chatFim ? "chat" : "both");
  enqueueHandlers(opts.burst ? makeBurstSSE(chunks, mode) : makeSSEHandler(chunks, { mode }));
  const items = await capturedProvider.provideInlineCompletionItems(doc, pos, autoCtx, makeCancelToken());
  const req = serverRequests[0] || null;
  const sp = items && items.length ? spliceCompletion(doc, pos, items[0]) : null;
  return { doc, pos, items: items || [], req, sp };
}

function mustSplice(r) {
  assert(r.sp, `expected 1 completion item, got ${r.items.length}`);
  return r.sp;
}

function assertIncludes(hay, needle, label = "") {
  assert(hay.includes(needle), `${label}expected to contain ${JSON.stringify(needle)}\n         got: ${JSON.stringify(hay)}`);
}

// Simple C-family code-only brace delta helper for sanity checks on clean code
function rawCodeBraceDelta(src) {
  let d = 0;
  let inBlock = false;
  let inLine = false;
  let quote = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inLine) {
      if (c === "\n") inLine = false;
      continue;
    }
    if (inBlock) {
      if (c === "*" && src[i + 1] === "/") {
        inBlock = false;
        i++;
      }
      continue;
    }
    if (quote) {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      inLine = true;
      i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      inBlock = true;
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === "{") d++;
    else if (c === "}") d--;
  }
  return d;
}

// ── Registry ────────────────────────────────────────────────────────────────
const cases = [];
function test(suite, id, name, fn) {
  cases.push({ suite, id, name, fn });
}

// ════════════════════════════════════════════════════════════════════════════
// SUITE 1: Excess Closing `}` Deduplication (30 cases)
// ════════════════════════════════════════════════════════════════════════════
const S1 = "Suite 1: Excess Closing `}` Deduplication";

test(S1, "S1-01", "Java auto-closed if (x) { | } + multi-line 'return a;\\n}' strips duplicate '}'", async () => {
  const src = "class A {\n    int f(boolean x, int a) {\n        if (x) {\n            §\n        }\n        return 0;\n    }\n}\n";
  const r = await complete(src, "return a;\n}");
  const { spliced, rawInsert, lines } = mustSplice(r);
  assert.strictEqual(rawInsert, "return a;");
  assert.strictEqual(lines[3], "            return a;");
  assert.strictEqual(lines[4], "        }");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S1, "S1-02", "Java auto-closed if (x) { | } + single-line 'return a; }' strips trailing '}'", async () => {
  const src = "class A {\n    int f(boolean x, int a) {\n        if (x) {\n            §\n        }\n        return 0;\n    }\n}\n";
  const r = await complete(src, "return a; }");
  const { spliced, rawInsert, lines } = mustSplice(r);
  assert.strictEqual(rawInsert, "return a;");
  assert.strictEqual(lines[3], "            return a;");
  assert.strictEqual(lines[4], "        }");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S1, "S1-03", "Java auto-closed if (x) { | } + single-line 'return a;}' (no space) strips '}'", async () => {
  const src = "class A {\n    int f(boolean x, int a) {\n        if (x) {\n            §\n        }\n        return 0;\n    }\n}\n";
  const r = await complete(src, "return a;}");
  const { spliced, rawInsert } = mustSplice(r);
  assert.strictEqual(rawInsert, "return a;");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S1, "S1-04", "Java auto-closed if (x) { | } + completion ONLY '}' -> suppressed (0 items)", async () => {
  const src = "class A {\n    void f(boolean x) {\n        if (x) {\n            §\n        }\n    }\n}\n";
  const r = await complete(src, "}");
  assert.strictEqual(r.items.length, 0, `expected 0 items, got ${JSON.stringify(r.items[0]?.insertText)}`);
});

test(S1, "S1-05", "Java auto-closed if (x) { | } + completion ONLY '\\n}' -> suppressed (0 items)", async () => {
  const src = "class A {\n    void f(boolean x) {\n        if (x) {\n            §\n        }\n    }\n}\n";
  const r = await complete(src, "\n}");
  assert.strictEqual(r.items.length, 0, `expected 0 items, got ${JSON.stringify(r.items[0]?.insertText)}`);
});

test(S1, "S1-06", "Java auto-closed if (x) { | } + completion ONLY '        }' -> suppressed (0 items)", async () => {
  const src = "class A {\n    void f(boolean x) {\n        if (x) {\n            §\n        }\n    }\n}\n";
  const r = await complete(src, "        }");
  assert.strictEqual(r.items.length, 0, `expected 0 items, got ${JSON.stringify(r.items[0]?.insertText)}`);
});

test(S1, "S1-07", "Java if (x) { | } else { fallback(); } + 'a();\\n}' strips duplicate '}' before else", async () => {
  const src = "class A {\n    void f(boolean x) {\n        if (x) {\n            §\n        } else {\n            fallback();\n        }\n    }\n    void a() {} void fallback() {}\n}\n";
  const r = await complete(src, "a();\n}");
  const { spliced, rawInsert, lines } = mustSplice(r);
  assert.strictEqual(rawInsert, "a();");
  assert.strictEqual(lines[3], "            a();");
  assert.strictEqual(lines[4], "        } else {");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S1, "S1-08", "JS if (x) { | } else { fallback(); } + 'a();\\n}' strips duplicate '}' before else", async () => {
  const src = "function f(x) {\n  if (x) {\n    §\n  } else {\n    fallback();\n  }\n}\n";
  const r = await complete(src, "a();\n}", { lang: "javascript" });
  const { spliced, rawInsert, lines } = mustSplice(r);
  assert.strictEqual(rawInsert, "a();");
  assert.strictEqual(lines[2], "    a();");
  assert.strictEqual(lines[3], "  } else {");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S1, "S1-09", "Java try { | } catch (Exception e) { ... } + 'run();\\n}' strips duplicate '}'", async () => {
  const src = "class A {\n    void f() {\n        try {\n            §\n        } catch (Exception e) {\n            handle(e);\n        }\n    }\n    void run() {} void handle(Exception e) {}\n}\n";
  const r = await complete(src, "run();\n}");
  const { spliced, rawInsert, lines } = mustSplice(r);
  assert.strictEqual(rawInsert, "run();");
  assert.strictEqual(lines[4], "        } catch (Exception e) {");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S1, "S1-10", "JS try { | } catch (err) { ... } + 'run();\\n}' strips duplicate '}'", async () => {
  const src = "function f() {\n  try {\n    §\n  } catch (err) {\n    handle(err);\n  }\n}\n";
  const r = await complete(src, "run();\n}", { lang: "javascript" });
  const { spliced, rawInsert, lines } = mustSplice(r);
  assert.strictEqual(rawInsert, "run();");
  assert.strictEqual(lines[3], "  } catch (err) {");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S1, "S1-11", "Java try { | } finally { cleanup(); } + 'run();\\n}' strips duplicate '}'", async () => {
  const src = "class A {\n    void f() {\n        try {\n            §\n        } finally {\n            cleanup();\n        }\n    }\n    void run() {} void cleanup() {}\n}\n";
  const r = await complete(src, "run();\n}");
  const { spliced, rawInsert, lines } = mustSplice(r);
  assert.strictEqual(rawInsert, "run();");
  assert.strictEqual(lines[4], "        } finally {");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S1, "S1-12", "Java do { | } while (cond); + 'step();\\n}' strips duplicate '}'", async () => {
  const src = "class A {\n    void f(boolean cond) {\n        do {\n            §\n        } while (cond);\n    }\n    void step() {}\n}\n";
  const r = await complete(src, "step();\n}");
  const { spliced, rawInsert, lines } = mustSplice(r);
  assert.strictEqual(rawInsert, "step();");
  assert.strictEqual(lines[4], "        } while (cond);");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S1, "S1-13", "JS do { | } while (cond); + 'step();\\n}' strips duplicate '}'", async () => {
  const src = "function f(cond) {\n  do {\n    §\n  } while (cond);\n}\n";
  const r = await complete(src, "step();\n}", { lang: "javascript" });
  const { spliced, rawInsert, lines } = mustSplice(r);
  assert.strictEqual(rawInsert, "step();");
  assert.strictEqual(lines[3], "  } while (cond);");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S1, "S1-14", "JS callback items.map(x => { | }); + '  return x * 2;\\n});' strips '});'", async () => {
  const src = "function doubleAll(items) {\n  return items.map(x => {\n    §\n  });\n}\n";
  const r = await complete(src, "  return x * 2;\n});", { lang: "javascript" });
  const { spliced, rawInsert, lines } = mustSplice(r);
  assert.strictEqual(rawInsert, "return x * 2;");
  assert.strictEqual(lines[2], "    return x * 2;");
  assert.strictEqual(lines[3], "  });");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S1, "S1-15", "JS callback items.map(x => { | }); + '  return x * 2;\\n}' strips '}'", async () => {
  const src = "function doubleAll(items) {\n  return items.map(x => {\n    §\n  });\n}\n";
  const r = await complete(src, "  return x * 2;\n}", { lang: "javascript" });
  const { spliced, rawInsert, lines } = mustSplice(r);
  assert.strictEqual(rawInsert, "return x * 2;");
  assert.strictEqual(lines[2], "    return x * 2;");
  assert.strictEqual(lines[3], "  });");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S1, "S1-16", "TS callback items.filter(...) + '  return x > 0;\\n});' strips '});'", async () => {
  const src = "const pos = items.filter((x: number): boolean => {\n  §\n});\n";
  const r = await complete(src, "  return x > 0;\n});", { lang: "typescript" });
  const { spliced, rawInsert, lines } = mustSplice(r);
  assert.strictEqual(rawInsert, "return x > 0;");
  assert.strictEqual(lines[1], "  return x > 0;");
  assert.strictEqual(lines[2], "});");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S1, "S1-17", "Java anonymous inner class new Runnable() + 'doWork();\\n    }\\n};' strips both closers", async () => {
  const src = "Runnable r = new Runnable() {\n    public void run() {\n        §\n    }\n};\n";
  const r = await complete(src, "doWork();\n    }\n};");
  const { spliced, rawInsert, lines } = mustSplice(r);
  assert.strictEqual(rawInsert, "doWork();");
  assert.strictEqual(lines[2], "        doWork();");
  assert.strictEqual(lines[3], "    }");
  assert.strictEqual(lines[4], "};");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S1, "S1-18", "Java anonymous inner class new Runnable() + 'doWork();\\n    }' strips inner '}'", async () => {
  const src = "Runnable r = new Runnable() {\n    public void run() {\n        §\n    }\n};\n";
  const r = await complete(src, "doWork();\n    }");
  const { spliced, rawInsert, lines } = mustSplice(r);
  assert.strictEqual(rawInsert, "doWork();");
  assert.strictEqual(lines[3], "    }");
  assert.strictEqual(lines[4], "};");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S1, "S1-19", "JS object entry inner: { | }, + 'a: 1\\n  },' strips '},'", async () => {
  const src = "const cfg = {\n  inner: {\n    §\n  },\n};\n";
  const r = await complete(src, "a: 1\n  },", { lang: "javascript" });
  const { spliced, rawInsert, lines } = mustSplice(r);
  assert.strictEqual(rawInsert, "a: 1");
  assert.strictEqual(lines[2], "    a: 1");
  assert.strictEqual(lines[3], "  },");
  assert.strictEqual(lines[4], "};");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S1, "S1-20", "TS object entry inner: { | }, + 'a: 1,\\n  },\\n};' strips both '},' and '};'", async () => {
  const src = "const cfg = {\n  inner: {\n    §\n  },\n};\n";
  const r = await complete(src, "a: 1,\n  },\n};", { lang: "typescript" });
  const { spliced, rawInsert, lines } = mustSplice(r);
  assert.strictEqual(rawInsert, "a: 1,");
  assert.strictEqual(lines[2], "    a: 1,");
  assert.strictEqual(lines[3], "  },");
  assert.strictEqual(lines[4], "};");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S1, "S1-21", "Java new complete method inside closed class strips surplus class-closing '}'", async () => {
  const src = "class A {\n    §\n    void existing() {}\n}\n";
  const r = await complete(src, "void added() {\n    return;\n}\n}");
  const { spliced, rawInsert } = mustSplice(r);
  assert.strictEqual(rawCodeBraceDelta(rawInsert), 0, `expected 0 braceDelta in insert, got:\n${rawInsert}`);
  assert.strictEqual(rawCodeBraceDelta(spliced), 0, `expected balanced class, got:\n${spliced}`);
  assertIncludes(spliced, "    void added() {\n        return;\n    }\n    void existing() {}\n}");
});

test(S1, "S1-22", "Java double closing brace 'doSomething();\\n    }\\n}' before '\\n    }\\n}' -> net braceDelta 0", async () => {
  const src = "class A {\n    void f(boolean a) {\n        if (a) {\n            §\n        }\n    }\n}\n";
  const r = await complete(src, "doSomething();\n        }\n    }");
  const { spliced, rawInsert } = mustSplice(r);
  assert.strictEqual(rawCodeBraceDelta(rawInsert), 0, `expected net braceDelta 0, got:\n${rawInsert}`);
  assert.strictEqual(rawInsert, "doSomething();");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S1, "S1-23", "JS double closing brace 'doSomething();\\n}\\n}' before '\\n}' -> net braceDelta 0", async () => {
  const src = "if (a) {\n  §\n}\n";
  const r = await complete(src, "doSomething();\n}\n}", { lang: "javascript" });
  const { spliced, rawInsert } = mustSplice(r);
  assert.strictEqual(rawCodeBraceDelta(rawInsert), 0, `expected net braceDelta 0, got:\n${rawInsert}`);
  assert.strictEqual(rawInsert, "doSomething();");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S1, "S1-24", "CRLF .java excess '}' dedup preserves CRLF without stray LF", async () => {
  const src = "public class C {\n    void f(boolean ok) {\n        if (ok) {\n            §\n        }\n    }\n}\n";
  const r = await complete(src, "work();\n}", { crlf: true });
  const { spliced, rawInsert } = mustSplice(r);
  assert.strictEqual(rawInsert, "work();");
  assert(!/[^\r]\n/.test(spliced), "found bare LF in CRLF .java file");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S1, "S1-25", "Tab-indented .go excess '}' dedup preserves tab indentation", async () => {
  const src = "package main\n\nfunc run(ok bool) {\n\tif ok {\n\t\t§\n\t}\n}\n";
  const r = await complete(src, "\twork()\n\t}", { lang: "go" });
  const { spliced, rawInsert, lines } = mustSplice(r);
  assert.strictEqual(rawInsert, "work()");
  assert.strictEqual(lines[4], "\t\twork()");
  assert.strictEqual(lines[5], "\t}");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S1, "S1-26", "Broken unrelated method far below: same-line 'if (ok) { | }' STILL strips duplicate '}'", async () => {
  const filler = Array.from({ length: 25 }, (_, i) => `    void pad${i}() { int v = ${i}; }`).join("\n");
  const src =
    `class BrokenBelow {\n    void good(boolean ok) {\n        if (ok) { § }\n    }\n` +
    `${filler}\n    void brokenLater() {\n        int z = 1;\n}\n`;
  const r = await complete(src, "doWork(); }");
  const { rawInsert, lines } = mustSplice(r);
  assert.strictEqual(rawInsert, "doWork();");
  assert.strictEqual(lines[2], "        if (ok) { doWork(); }");
});

test(S1, "S1-27", "Broken unrelated method far below: multi-line 'if (ok) {\\n | \\n}' STILL strips duplicate '}'", async () => {
  const filler = Array.from({ length: 25 }, (_, i) => `    void pad${i}() { int v = ${i}; }`).join("\n");
  const src =
    `class BrokenBelow {\n    void good(boolean ok) {\n        if (ok) {\n            §\n        }\n    }\n` +
    `${filler}\n    void brokenLater() {\n        int z = 1;\n}\n`;
  const r = await complete(src, "doWork();\n        }");
  const { rawInsert, lines } = mustSplice(r);
  assert.strictEqual(rawInsert, "doWork();");
  assert.strictEqual(lines[3], "            doWork();");
  assert.strictEqual(lines[4], "        }");
});

test(S1, "S1-28", "Negative control: valid standalone nested block if (a) { doA(); } MUST keep '}'", async () => {
  const src = "class A {\n    void run(boolean a) {\n        §\n    }\n    void doA() {}\n}\n";
  const r = await complete(src, "if (a) {\n    doA();\n}");
  const { spliced, rawInsert } = mustSplice(r);
  assert.strictEqual(rawCodeBraceDelta(rawInsert), 0);
  assertIncludes(rawInsert, "}");
  assertIncludes(spliced, "        if (a) {\n            doA();\n        }\n    }");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S1, "S1-29", "Negative control: two sibling blocks inside closed method keep both '}'", async () => {
  const src = "function run(a, b) {\n  §\n}\n";
  const r = await complete(src, "if (a) {\n  doA();\n}\nif (b) {\n  doB();\n}", { lang: "javascript" });
  const { spliced, rawInsert } = mustSplice(r);
  assert.strictEqual((rawInsert.match(/\}/g) || []).length, 2);
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S1, "S1-30", "Negative control: valid Go 'if err != nil { return err }' inside closed func keeps '}'", async () => {
  const src = "package main\n\nfunc run(err error) error {\n\t§\n\treturn nil\n}\n";
  const r = await complete(src, "if err != nil {\n\treturn err\n}", { lang: "go" });
  const { spliced, rawInsert } = mustSplice(r);
  assertIncludes(rawInsert, "}");
  assertIncludes(spliced, "\tif err != nil {\n\t\treturn err\n\t}\n\treturn nil\n}");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

// ════════════════════════════════════════════════════════════════════════════
// SUITE 2: Echoed Opening `{` Dedup vs Valid Nested Initializers (18 cases)
// ════════════════════════════════════════════════════════════════════════════
const S2 = "Suite 2: Echoed Opening `{` Dedup vs Valid Nested Initializers";

test(S2, "S2-01", "Java void f() {§\\n} + '{\\n        return;\\n    }' strips echoed '{' and surplus '}'", async () => {
  const src = "class A {\n    void f() {§\n    }\n}\n";
  const r = await complete(src, "{\n        return;\n    }");
  const { spliced } = mustSplice(r);
  assert(!/\{\s*\{/.test(spliced), `doubled '{' in:\n${spliced}`);
  assertIncludes(spliced, "return;");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S2, "S2-02", "Java void f() {§\\n} + '{\\n        return;' strips echoed '{' without leaving '{ {'", async () => {
  const src = "class A {\n    void f() {§\n    }\n}\n";
  const r = await complete(src, "{\n        return;");
  const { spliced } = mustSplice(r);
  assert(!/\{\s*\{/.test(spliced), `doubled '{' in:\n${spliced}`);
  assertIncludes(spliced, "return;");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S2, "S2-03", "Java if (cond) { §\\n} + '{\\n            act();\\n        }' strips echoed '{' and surplus '}'", async () => {
  const src = "class A {\n    void f(boolean cond) {\n        if (cond) { §\n        }\n    }\n    void act() {}\n}\n";
  const r = await complete(src, "{\n            act();\n        }");
  const { spliced } = mustSplice(r);
  assert(!/\{\s*\{/.test(spliced), `doubled '{' in:\n${spliced}`);
  assertIncludes(spliced, "act();");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S2, "S2-04", "Java if (cond) { §\\n} + '{\\n            act();' strips echoed '{'", async () => {
  const src = "class A {\n    void f(boolean cond) {\n        if (cond) { §\n        }\n    }\n    void act() {}\n}\n";
  const r = await complete(src, "{\n            act();");
  const { spliced } = mustSplice(r);
  assert(!/\{\s*\{/.test(spliced), `doubled '{' in:\n${spliced}`);
  assertIncludes(spliced, "act();");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S2, "S2-05", "JS function f(x) {§\\n} + '{\\n  return x;\\n}' strips echoed '{' and surplus '}'", async () => {
  const src = "function f(x) {§\n}\n";
  const r = await complete(src, "{\n  return x;\n}", { lang: "javascript" });
  const { spliced } = mustSplice(r);
  assert(!/\{\s*\{/.test(spliced), `doubled '{' in:\n${spliced}`);
  assertIncludes(spliced, "return x;");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S2, "S2-06", "TS if (ok) { §\\n} + '{\\n    return true;\\n  }' strips echoed '{' and surplus '}'", async () => {
  const src = "function f(ok: boolean): boolean {\n  if (ok) { §\n  }\n  return false;\n}\n";
  const r = await complete(src, "{\n    return true;\n  }", { lang: "typescript" });
  const { spliced } = mustSplice(r);
  assert(!/\{\s*\{/.test(spliced), `doubled '{' in:\n${spliced}`);
  assertIncludes(spliced, "return true;");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S2, "S2-07", "Go func f() {§\\n} + '{\\n\\treturn\\n}' strips echoed '{' and surplus '}'", async () => {
  const src = "package main\n\nfunc f() {§\n}\n";
  const r = await complete(src, "{\n\treturn\n}", { lang: "go" });
  const { spliced } = mustSplice(r);
  assert(!/\{\s*\{/.test(spliced), `doubled '{' in:\n${spliced}`);
  assertIncludes(spliced, "\treturn");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S2, "S2-08", "Rust fn f() {§\\n} + '{\\n    return;\\n}' strips echoed '{' and surplus '}'", async () => {
  const src = "fn f() {§\n}\n";
  const r = await complete(src, "{\n    return;\n}", { lang: "rust" });
  const { spliced } = mustSplice(r);
  assert(!/\{\s*\{/.test(spliced), `doubled '{' in:\n${spliced}`);
  assertIncludes(spliced, "return;");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S2, "S2-09", "Negative control: Java 2D array int[][] grid = {§}; + '{1, 2}' keeps nested '{'", async () => {
  const src = "class A {\n    int[][] grid = {§};\n}\n";
  const r = await complete(src, "{1, 2}");
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, "int[][] grid = {{1, 2}};");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S2, "S2-10", "Negative control: Java 2D array multi-line int[][] grid = {\\n    {1, 2}\\n}; keeps '{'", async () => {
  const src = "class A {\n    int[][] grid = {\n        §\n    };\n}\n";
  const r = await complete(src, "{1, 2}");
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, "        {1, 2}\n    };");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S2, "S2-11", "Negative control: Java return new int[][] {§}; + '{1, 2}' keeps nested '{'", async () => {
  const src = "class A {\n    int[][] g() { return new int[][] {§}; }\n}\n";
  const r = await complete(src, "{1, 2}");
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, "return new int[][] {{1, 2}};");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S2, "S2-12", "Negative control: JS nested object literal const cfg = {§}; + ' inner: { a: 1 }' keeps '{'", async () => {
  const src = "const cfg = {§};\n";
  const r = await complete(src, " inner: { a: 1 }", { lang: "javascript" });
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, "const cfg = { inner: { a: 1 }};");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S2, "S2-13", "Negative control: JS nested object multi-line const obj = {\\n  §\\n}; + 'nested: { a: 1 }'", async () => {
  const src = "const obj = {\n  §\n};\n";
  const r = await complete(src, "nested: { a: 1 }", { lang: "javascript" });
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, "const obj = {\n  nested: { a: 1 }\n};");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S2, "S2-14", "Negative control: JS object property const obj = { a: § }; + '{ b: 1 }' keeps '{'", async () => {
  const src = "const obj = { a: § };\n";
  const r = await complete(src, "{ b: 1 }", { lang: "javascript" });
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, "const obj = { a: { b: 1 } };");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S2, "S2-15", "Negative control: Go slice composite literal xs := [][]int{§} + '{1, 2}' keeps '{'", async () => {
  const src = "package main\n\nfunc f() {\n\txs := [][]int{§}\n\t_ = xs\n}\n";
  const r = await complete(src, "{1, 2}", { lang: "go" });
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, "xs := [][]int{{1, 2}}");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S2, "S2-16", "Negative control: Go nested map literal m := map[string]map[string]int{§} + '\"a\": {\"x\": 1}'", async () => {
  const src = "package main\n\nfunc f() {\n\tm := map[string]map[string]int{§}\n\t_ = m\n}\n";
  const r = await complete(src, '"a": {"x": 1}', { lang: "go" });
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, 'm := map[string]map[string]int{"a": {"x": 1}}');
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S2, "S2-17", "Negative control: Inline JSON { \"k\": § } + '{\"v\": 1}' keeps '{'", async () => {
  const src = '{ "k": § }\n';
  const r = await complete(src, '{"v": 1}', { lang: "json" });
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, '{ "k": {"v": 1} }');
  assert.doesNotThrow(() => JSON.parse(spliced));
});

test(S2, "S2-18", "Negative control: JSON array item { \"items\": [§] } + '{\"v\": 1}' keeps '{'", async () => {
  const src = '{ "items": [§] }\n';
  const r = await complete(src, '{"v": 1}', { lang: "json" });
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, '{ "items": [{"v": 1}] }');
  assert.doesNotThrow(() => JSON.parse(spliced));
});

// ════════════════════════════════════════════════════════════════════════════
// SUITE 3: Lexical Immunity — Brackets Inside Strings/Comments/Regex/Templates (24 cases)
// ════════════════════════════════════════════════════════════════════════════
const S3 = "Suite 3: Lexical Immunity — Brackets Inside Strings/Comments/Regex/Templates";

test(S3, "S3-01", "JS multi-line completion with \"hello :(\" string is NOT dropped by P2b", async () => {
  const src = "function greet() {\n  §\n}\n";
  const r = await complete(src, 'const msg = "hello :(";\nreturn msg;', { lang: "javascript" });
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, 'const msg = "hello :(";');
  assertIncludes(spliced, "return msg;");
});

test(S3, "S3-02", "Java multi-line completion with \"{unclosed\" string is NOT dropped or closed with '}'", async () => {
  const src = "class A {\n    String f() {\n        §\n    }\n}\n";
  const r = await complete(src, 'String s = "{unclosed";\nreturn s;');
  const { spliced, rawInsert } = mustSplice(r);
  assertIncludes(spliced, 'String s = "{unclosed";');
  assertIncludes(spliced, "return s;");
  assert(!rawInsert.includes("}"), `unexpected synthesized '}' in: ${JSON.stringify(rawInsert)}`);
});

test(S3, "S3-03", "JS string \"foo } bar\" and trailing log(\"}\") inside closed if are NOT treated as closing brace", async () => {
  const src = "function f(ok) {\n  if (ok) {\n    §\n  }\n}\n";
  const r = await complete(src, 'const s = "foo } bar";\nlog("}")', { lang: "javascript" });
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, 'const s = "foo } bar";');
  assertIncludes(spliced, 'log("}")');
  assertIncludes(spliced, "  }\n}");
});

test(S3, "S3-04", "Java escaped quote + brace \"escaped \\\"{\" is NOT dropped or closed with '}'", async () => {
  const src = "class A {\n    String f() {\n        §\n    }\n}\n";
  const r = await complete(src, 'String s = "escaped \\"{";\nreturn s;');
  const { spliced, rawInsert } = mustSplice(r);
  assertIncludes(spliced, 'String s = "escaped \\"{";');
  assertIncludes(spliced, "return s;");
  assert(!rawInsert.includes("}"), `unexpected '}': ${JSON.stringify(rawInsert)}`);
});

test(S3, "S3-05", "Java char literal '{' does NOT trigger P2b drop or '}' synthesis", async () => {
  const src = "class A {\n    char f() {\n        §\n    }\n}\n";
  const r = await complete(src, "char c = '{';\nreturn c;");
  const { spliced, rawInsert } = mustSplice(r);
  assertIncludes(spliced, "char c = '{';");
  assertIncludes(spliced, "return c;");
  assert(!rawInsert.includes("}"), `unexpected '}': ${JSON.stringify(rawInsert)}`);
});

test(S3, "S3-06", "Java char literal '}' inside closed if (ok) is NOT stripped", async () => {
  const src = "class A {\n    char f(boolean ok) {\n        if (ok) {\n            §\n        }\n        return 'a';\n    }\n}\n";
  const r = await complete(src, "char c = '}';\nreturn c;");
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, "char c = '}';");
  assertIncludes(spliced, "return c;");
});

test(S3, "S3-07", "C char literals '(' and ')' do NOT confuse P2b", async () => {
  const src = "char f(int x) {\n    §\n}\n";
  const r = await complete(src, "char a = '(';\nreturn a;", { lang: "c" });
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, "char a = '(';");
  assertIncludes(spliced, "return a;");
});

test(S3, "S3-08", "Java text block '\"\"\"\\n  { unpaired\\n\"\"\"' does NOT trigger P2b drop or '}' synthesis", async () => {
  const src = "class A {\n    String f() {\n        §\n    }\n}\n";
  const r = await complete(src, 'String q = """\n  { unpaired\n""";\nreturn q;');
  const { spliced, rawInsert } = mustSplice(r);
  assertIncludes(spliced, "{ unpaired");
  assertIncludes(spliced, "return q;");
  assert(!rawInsert.includes("}"), `unexpected '}': ${JSON.stringify(rawInsert)}`);
});

test(S3, "S3-09", "Java text block '{ unpaired' in prefix does NOT block excess '}' dedup", async () => {
  const src = 'class A {\n    void f(boolean ok) {\n        String q = """\n          { unpaired\n        """;\n        if (ok) {\n            §\n        }\n    }\n}\n';
  const r = await complete(src, "System.out.println(q);\n}");
  const { rawInsert } = mustSplice(r);
  assert.strictEqual(rawInsert, "System.out.println(q);");
});

test(S3, "S3-10", "Line comment '// { [ (' in completion does NOT trigger P2b drop or '}' synthesis", async () => {
  const src = "function f() {\n  §\n}\n";
  const r = await complete(src, "// { [ (\nreturn 1;", { lang: "javascript" });
  const { spliced, rawInsert } = mustSplice(r);
  assertIncludes(spliced, "// { [ (");
  assertIncludes(spliced, "return 1;");
  assert(!rawInsert.includes("}"), `unexpected '}': ${JSON.stringify(rawInsert)}`);
});

test(S3, "S3-11", "Block comment '/* } ) ] */' in completion inside closed if is NOT stripped", async () => {
  const src = "function f(ok) {\n  if (ok) {\n    §\n  }\n}\n";
  const r = await complete(src, "/* } ) ] */\nreturn 1;", { lang: "javascript" });
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, "/* } ) ] */");
  assertIncludes(spliced, "return 1;");
});

test(S3, "S3-12", "Comments '// { [ (' and '/* } ) ] */' in prefix do NOT break excess '}' dedup", async () => {
  const src = "function f(ok) {\n  // { [ (\n  /* } ) ] */\n  if (ok) {\n    §\n  }\n}\n";
  const r = await complete(src, "act();\n}", { lang: "javascript" });
  const { rawInsert } = mustSplice(r);
  assert.strictEqual(rawInsert, "act();");
});

test(S3, "S3-13", "JS/TS regex literals '/\\{[0-9]+\\}/g' and '/\\(abc/' do NOT break P2b or synthesize '}'", async () => {
  const src = "function f() {\n  §\n}\n";
  const r = await complete(src, "const r1 = /\\{[0-9]+\\}/g;\nconst r2 = /\\(abc/;\nreturn [r1, r2];", { lang: "typescript" });
  const { spliced, rawInsert } = mustSplice(r);
  assertIncludes(spliced, "/\\{[0-9]+\\}/g");
  assertIncludes(spliced, "/\\(abc/");
  assertIncludes(spliced, "return [r1, r2];");
  assert(!rawInsert.includes(";\n}"), `unexpected synthesized '}': ${JSON.stringify(rawInsert)}`);
});

test(S3, "S3-14", "JS regex literal '/\\{/' in prefix does NOT corrupt brace balance for excess '}' dedup", async () => {
  const src = "function f(ok) {\n  const re = /\\{/;\n  if (ok) {\n    §\n  }\n}\n";
  const r = await complete(src, "act();\n}", { lang: "javascript" });
  const { rawInsert } = mustSplice(r);
  assert.strictEqual(rawInsert, "act();");
});

test(S3, "S3-15", "JS/TS template literal with literal '{'/'}' and nested ${obj ? { a: 1 } : { b: 2 }} handled cleanly", async () => {
  const src = "function f(obj) {\n  §\n}\n";
  const code = "const s = `literal { here ${obj ? { a: 1 } : { b: 2 }} more }`;\nreturn s;";
  const r = await complete(src, code, { lang: "javascript" });
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, "`literal { here ${obj ? { a: 1 } : { b: 2 }} more }`");
  assertIncludes(spliced, "return s;");
  assert.doesNotThrow(() => new vm.Script(spliced));
});

test(S3, "S3-16", "JS/TS template literal with unclosed literal '{' outside ${...} does NOT drop lines or add '}'", async () => {
  const src = "function f() {\n  §\n}\n";
  const r = await complete(src, "const s = `literal { only`;\nreturn s;", { lang: "typescript" });
  const { spliced, rawInsert } = mustSplice(r);
  assertIncludes(spliced, "`literal { only`");
  assertIncludes(spliced, "return s;");
  assert(!rawInsert.includes("}"), `unexpected '}': ${JSON.stringify(rawInsert)}`);
});

test(S3, "S3-17", "JS/TS template literal with ${ { k: 1 } } and literal '{' in prefix keeps excess '}' dedup intact", async () => {
  const src = "function f(ok, obj) {\n  const s = `literal { ${obj ? { k: 1 } : { k: 2 }}`;\n  if (ok) {\n    §\n  }\n}\n";
  const r = await complete(src, "return s;\n}", { lang: "javascript" });
  const { rawInsert } = mustSplice(r);
  assert.strictEqual(rawInsert, "return s;");
});

test(S3, "S3-18", "Go raw backtick string '`{ [ (`' does NOT break P2b or synthesize '}'", async () => {
  const src = "package main\n\nfunc f() string {\n\t§\n}\n";
  const r = await complete(src, "s := `{ [ (`\nreturn s", { lang: "go" });
  const { spliced, rawInsert } = mustSplice(r);
  assertIncludes(spliced, "s := `{ [ (`");
  assertIncludes(spliced, "\treturn s");
  assert(!rawInsert.includes("}"), `unexpected '}': ${JSON.stringify(rawInsert)}`);
});

test(S3, "S3-19", "Rust lifetime <'a> & raw string r#\"{ [ (\"# in completion do NOT misparse char '{' or trigger P2b", async () => {
  const src = "fn f<'a>(x: &'a str) -> &'a str {\n    §\n}\n";
  const r = await complete(src, 'let s = r#"{ [ ("#;\nlet c = \'{\';\nlet _: &\'a str = x;\nreturn s;', { lang: "rust" });
  const { spliced, rawInsert } = mustSplice(r);
  assertIncludes(spliced, 'let s = r#"{ [ ("#;');
  assertIncludes(spliced, "let c = '{';");
  assertIncludes(spliced, "return s;");
  assert(!rawInsert.includes("}"), `unexpected '}': ${JSON.stringify(rawInsert)}`);
});

test(S3, "S3-20", "Rust lifetime &'a str in prefix does NOT swallow '}' during excess '}' dedup", async () => {
  const src = "fn f<'a>(x: &'a str, ok: bool) -> &'a str {\n    if ok {\n        §\n    }\n    x\n}\n";
  const r = await complete(src, "return x;\n}", { lang: "rust" });
  const { rawInsert } = mustSplice(r);
  assert.strictEqual(rawInsert, "return x;");
});

test(S3, "S3-21", "JSONC comments // { and /* } */ do NOT corrupt brace balance for excess '}' dedup", async () => {
  const src = '{\n  // {\n  /* } */\n  "nested": {\n    §\n  }\n}\n';
  const r = await complete(src, '"ok": true\n  }', { lang: "jsonc" });
  const { rawInsert } = mustSplice(r);
  assert.strictEqual(rawInsert, '"ok": true');
});

test(S3, "S3-22", "Cursor inside // comment with '{' and '}' in completion does NOT mutate comment text", async () => {
  const src = "function f() {\n  // todo: §\n}\n";
  const r = await complete(src, "handle { and }", { lang: "javascript" });
  const { rawInsert, spliced } = mustSplice(r);
  assert.strictEqual(rawInsert, "handle { and }");
  assertIncludes(spliced, "// todo: handle { and }");
});

test(S3, "S3-23", "Cursor inside \"...\" string with '{' in completion does NOT synthesize '\\n}'", async () => {
  const src = 'function f() {\n  const s = "hello §";\n  return s;\n}\n';
  const r = await complete(src, "world {\nline2", { lang: "javascript" });
  const { rawInsert } = mustSplice(r);
  assert(!rawInsert.includes("}"), `must not synthesize '}' inside string: ${JSON.stringify(rawInsert)}`);
});

test(S3, "S3-24", "Cursor inside Java \"\"\"...\"\"\" text block with '{' in completion does NOT synthesize '\\n}'", async () => {
  const src = 'class A {\n    String q() {\n        String s = """\n            §\n        """;\n        return s;\n    }\n}\n';
  const r = await complete(src, "{\n            key: 1");
  const { rawInsert } = mustSplice(r);
  assertIncludes(rawInsert, "{");
  assert(!rawInsert.includes("}"), `must not synthesize '}' inside text block: ${JSON.stringify(rawInsert)}`);
});

// ════════════════════════════════════════════════════════════════════════════
// SUITE 4: Missing Closing `}` Synthesis & Safety Boundaries (26 cases)
// ════════════════════════════════════════════════════════════════════════════
const S4 = "Suite 4: Missing Closing `}` Synthesis & Safety Boundaries";

test(S4, "S4-01", "Java maxTokens-truncated 'if (x) {\\n    a = 1;\\n    b = 2;' synthesizes '\\n        }'", async () => {
  const src = "class A {\n    void f(boolean x) {\n        int a = 0, b = 0;\n        §\n    }\n}\n";
  const r = await complete(src, "if (x) {\n    a = 1;\n    b = 2;");
  const { spliced, rawInsert } = mustSplice(r);
  assertIncludes(rawInsert, "\n        }");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S4, "S4-02", "JS maxTokens-truncated 'if (x) {\\n  a = 1;\\n  b = 2;' synthesizes '\\n  }'", async () => {
  const src = "function f(x) {\n  let a = 0, b = 0;\n  §\n}\n";
  const r = await complete(src, "if (x) {\n  a = 1;\n  b = 2;", { lang: "javascript" });
  const { spliced, rawInsert } = mustSplice(r);
  assertIncludes(rawInsert, "\n  }");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S4, "S4-03", "Go tab-indented truncated 'if x > 0 {\\n\\ta = 1\\n\\tb = 2' synthesizes '\\n\\t}'", async () => {
  const src = "package main\n\nfunc f(x int) {\n\ta, b := 0, 0\n\t§\n\t_, _ = a, b\n}\n";
  const r = await complete(src, "if x > 0 {\n\ta = 1\n\tb = 2", { lang: "go" });
  const { spliced, rawInsert } = mustSplice(r);
  assertIncludes(rawInsert, "\n\t}");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S4, "S4-04", "Java nested truncated blocks synthesize LIFO '\\n            }\\n        }'", async () => {
  const src = "class A {\n    int f(boolean a, int[] xs) {\n        int sum = 0;\n        §\n        return sum;\n    }\n}\n";
  const r = await complete(src, "if (a) {\n    for (int i : xs) {\n        sum += i;");
  const { spliced, rawInsert } = mustSplice(r);
  assertIncludes(rawInsert, "\n            }\n        }");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S4, "S4-05", "JS nested truncated blocks synthesize LIFO '\\n    }\\n  }'", async () => {
  const src = "function f(a, xs) {\n  let sum = 0;\n  §\n  return sum;\n}\n";
  const r = await complete(src, "  if (a) {\n    for (const x of xs) {\n      sum += x;", { lang: "javascript" });
  const { spliced, rawInsert } = mustSplice(r);
  assertIncludes(rawInsert, "\n    }\n  }");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S4, "S4-06", "Truncated block ending with unfinished header 'if (b) {' pops 'if (b) {' and closes 'if (a) {'", async () => {
  const src = "class A {\n    void f(boolean a, boolean b) {\n        §\n    }\n    void doWork() {}\n}\n";
  const r = await complete(src, "if (a) {\n    doWork();\n    if (b) {");
  const { spliced, rawInsert } = mustSplice(r);
  assert(!rawInsert.includes("if (b)"), `unfinished header 'if (b) {' must be popped, got:\n${rawInsert}`);
  assertIncludes(rawInsert, "doWork();");
  assertIncludes(rawInsert, "\n        }");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S4, "S4-07", "Closed block followed by trailing unfinished header 'if (b) {' pops 'if (b) {' cleanly", async () => {
  const src = "class A {\n    void f(boolean a, boolean b) {\n        §\n    }\n    void doWork() {}\n}\n";
  const r = await complete(src, "if (a) {\n    doWork();\n}\nif (b) {");
  const { spliced, rawInsert } = mustSplice(r);
  assert(!rawInsert.includes("if (b)"), `unfinished header 'if (b) {' must be popped, got:\n${rawInsert}`);
  assertIncludes(rawInsert, "doWork();");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S4, "S4-08", "Unclosed inner method (return) inside closed outer class synthesizes '\\n    }' before outer '}'", async () => {
  const src = "class A {\n    int calc(int x) {\n        §\n}\n";
  const r = await complete(src, "return x * 2;");
  const { spliced, rawInsert } = mustSplice(r);
  assertIncludes(rawInsert, "\n    }");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
  assertIncludes(spliced, "        return x * 2;\n    }\n}");
});

test(S4, "S4-09", "Unclosed inner method (throw) inside closed outer class synthesizes '\\n    }' before outer '}'", async () => {
  const src = "class A {\n    void fail() {\n        §\n}\n";
  const r = await complete(src, "throw new IllegalStateException();");
  const { spliced, rawInsert } = mustSplice(r);
  assertIncludes(rawInsert, "\n    }");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S4, "S4-10", "Unclosed inner TS method inside closed outer class synthesizes '\\n  }' before outer '}'", async () => {
  const src = "class Svc {\n  compute(x: number): number {\n    §\n}\n";
  const r = await complete(src, "return x + 1;", { lang: "typescript" });
  const { spliced, rawInsert } = mustSplice(r);
  assertIncludes(rawInsert, "\n  }");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S4, "S4-11", "Unclosed inner Go if inside closed func synthesizes '\\n\\t}' before outer '}'", async () => {
  const src = "package main\n\nfunc f(x int) int {\n\tif x > 0 {\n\t\t§\n}\n";
  const r = await complete(src, "return x", { lang: "go" });
  const { spliced, rawInsert } = mustSplice(r);
  assertIncludes(rawInsert, "\n\t}");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S4, "S4-12", "Line-end after '{' in unclosed inner method inside closed outer class synthesizes '\\n    }'", async () => {
  const src = "class A {\n    int calc(int x) {§\n}\n";
  const r = await complete(src, "return x * 2;");
  const { spliced, rawInsert } = mustSplice(r);
  assertIncludes(rawInsert, "\n        return x * 2;\n    }");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S4, "S4-13", "Safety boundary: header-only 'public void foo() {' NOT prematurely closed", async () => {
  const src = "class A {\n    §\n}\n";
  const r = await complete(src, "public void foo() {");
  const { rawInsert } = mustSplice(r);
  assert.strictEqual(rawInsert, "public void foo() {");
});

test(S4, "S4-14", "Safety boundary: header-only 'if (ready) {' in JS NOT prematurely closed", async () => {
  const src = "function run(ready) {\n  §\n}\n";
  const r = await complete(src, "if (ready) {", { lang: "javascript" });
  const { rawInsert } = mustSplice(r);
  assert.strictEqual(rawInsert, "if (ready) {");
});

test(S4, "S4-15", "Safety boundary: multiLine: false inside unclosed block NEVER emits '\\n' or '\\n}'", async () => {
  const src = "function f(x) {\n  if (x) {\n    §\n";
  const r = await complete(src, "return a;", { lang: "javascript", settings: { multiLine: false } });
  const { rawInsert } = mustSplice(r);
  assert.strictEqual(rawInsert, "return a;");
  assert(!rawInsert.includes("\n"));
  assert(!rawInsert.includes("}"));
});

test(S4, "S4-16", "Safety boundary: multiLine: false with 'if (x) {\\n  return a;\\n}' NEVER emits '\\n' or '}'", async () => {
  const src = "function f(x) {\n  §\n}\n";
  const r = await complete(src, "if (x) {\n  return a;\n}", { lang: "javascript", settings: { multiLine: false } });
  const { rawInsert } = mustSplice(r);
  assert.strictEqual(rawInsert, "if (x) {");
  assert(!rawInsert.includes("\n"));
  assert(!rawInsert.includes("}"));
});

test(S4, "S4-17", "Safety boundary: Python jinja/f-string '{{ x }}' untouched by brace logic", async () => {
  const src = "def render(x):\n    §\n";
  const r = await complete(src, 'return f"{{ {x} }}"', { lang: "python" });
  const { rawInsert } = mustSplice(r);
  assert.strictEqual(rawInsert, 'return f"{{ {x} }}"');
});

test(S4, "S4-18", "Safety boundary: Python multi-line string with '{' untouched (no '\\n}')", async () => {
  const src = "def f():\n    §\n";
  const r = await complete(src, 's = "{"\nreturn s', { lang: "python" });
  const { spliced, rawInsert } = mustSplice(r);
  assert.strictEqual(rawInsert, 's = "{"\n    return s');
  assert(!rawInsert.includes("}"), `must not synthesize '}' in python: ${JSON.stringify(rawInsert)}`);
  assert.strictEqual(spliced, 'def f():\n    s = "{"\n    return s\n');
});

test(S4, "S4-19", "Safety boundary: SQL untouched (no '}' synthesized or stripped)", async () => {
  const src = "-- {\nSELECT *\nFROM events\nWHERE payload = '§';\n";
  const r = await complete(src, "{ok: true", { lang: "sql" });
  const { rawInsert } = mustSplice(r);
  assert.strictEqual(rawInsert, "{ok: true");
});

test(S4, "S4-20", "Safety boundary: Markdown untouched (trailing '}' in example block NOT stripped)", async () => {
  const src = "# Example\n\n§\n}\n";
  const r = await complete(src, "block {\n}", { lang: "markdown" });
  const { rawInsert } = mustSplice(r);
  assert.strictEqual(rawInsert, "block {\n}");
});

test(S4, "S4-21", "Safety boundary: unclosed '(' keeps P2b protection (does not return unbalanced '(')", async () => {
  const src = "function f(x, y) {\n  §\n}\n";
  const r = await complete(src, "const r = compute(\n  x + y", { lang: "javascript" });
  const ins = r.items.length ? r.items[0].insertText : "";
  assert.strictEqual(ins, "", `expected P2b to discard unbalanced '(', got ${JSON.stringify(ins)}`);
});

test(S4, "S4-22", "Safety boundary: unclosed '[' keeps P2b protection (does not return unbalanced '[')", async () => {
  const src = "function f() {\n  §\n}\n";
  const r = await complete(src, "const xs = [\n  1,\n  2", { lang: "javascript" });
  const ins = r.items.length ? r.items[0].insertText : "";
  assert.strictEqual(ins, "", `expected P2b to discard unbalanced '[', got ${JSON.stringify(ins)}`);
});

test(S4, "S4-23", "Safety boundary: unclosed '{' + unclosed '(' NEVER synthesizes '}'", async () => {
  const src = "function f(ok) {\n  §\n}\n";
  const r = await complete(src, "if (ok) {\n  call(\n    arg", { lang: "javascript" });
  const ins = r.items.length ? r.items[0].insertText : "";
  assert(!ins.includes("call(") && !ins.includes("}"), `unclosed '(' must not synthesize '}': ${JSON.stringify(ins)}`);
});

test(S4, "S4-24", "Safety boundary: unclosed '{' + unterminated string NEVER synthesizes '}'", async () => {
  const src = "function f(ok) {\n  §\n}\n";
  const r = await complete(src, 'if (ok) {\n  const s = "abc\n  x = 1;', { lang: "javascript" });
  const ins = r.items.length ? r.items[0].insertText : "";
  assert(!ins.includes("}"), `unterminated string must not synthesize '}': ${JSON.stringify(ins)}`);
});

test(S4, "S4-25", "Unclosed inner Java method with model emitting both '\\n    }\\n}' keeps 4-space '}' indent (no over-indent)", async () => {
  const src = "class B08UnclosedInner {\n    public int computeNet(int gross, int fee) {\n        §\n}\n";
  const r = await complete(src, "return gross - fee;\n    }\n}");
  const { spliced, rawInsert } = mustSplice(r);
  assert.strictEqual(rawInsert, "return gross - fee;\n    }");
  assertIncludes(spliced, "        return gross - fee;\n    }\n}");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S4, "S4-26", "Trailing unfinished '} else {' header (braceDelta === 0) is popped rather than leaving empty else {}", async () => {
  const src = "fn pick(a: i32, b: i32, ok: bool) -> i32 {\n    if ok {\n        §\n    }\n    b\n}\n";
  const r = await complete(src, "a\n    } else {", { lang: "rust" });
  const { spliced, rawInsert } = mustSplice(r);
  assert.strictEqual(rawInsert, "a");
  assert(!spliced.includes("else"), `dangling else { must be popped, got:\n${spliced}`);
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

// ════════════════════════════════════════════════════════════════════════════
// SUITE 5: Streaming SSE + Chat-FIM / Comment-to-Code Prompts (14 cases)
// ════════════════════════════════════════════════════════════════════════════
const S5 = "Suite 5: Streaming SSE + Chat-FIM / Comment-to-Code Prompts";

test(S5, "S5-01", "Non-Java JS burst SSE with ':)' in string does NOT early-cut before closing '}'", async () => {
  const src = "function f(ok, log, finish) {\n  §\n}\n";
  const chunks = ["if", " (ok", ")", " {", "\n", "  log", '("', ":)", '"', ");", "\n", "  finish", "();", "\n", "}"];
  const r = await complete(src, chunks, { lang: "javascript", burst: true });
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, "finish();");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S5, "S5-02", "Non-Java JS burst SSE with '}' in string does NOT early-cut before outer '};'", async () => {
  const src = "function f() {\n  §\n}\n";
  const chunks = ["const", " obj", " =", " {", " ", "tag", ":", ' "}"', ",", " ", "count", ":", " 1", " };"];
  const r = await complete(src, chunks, { lang: "javascript", burst: true });
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, "count: 1 };");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S5, "S5-03", "Non-Java TS burst SSE with '\\n\\n' and '}' inside string does NOT early-cut at '\\n\\n'", async () => {
  const src = "function f(ok: boolean) {\n  §\n}\n";
  const chunks = ["if (ok) {\n", '  const s = "}";\n\n', "  finish();\n", "}"];
  const r = await complete(src, chunks, { lang: "typescript", burst: true });
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, "finish();");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S5, "S5-04", "Non-Java Go burst SSE with ':)' in string stays open until closing '}'", async () => {
  const src = "package main\n\nfunc f(ok bool) {\n\t§\n}\n";
  const chunks = ["if", " ok", " {", "\n", "\tlog", '("', ":)", '"', ")", "\n", "\tfinish", "()", "\n", "}"];
  const r = await complete(src, chunks, { lang: "go", burst: true });
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, "\tfinish()");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S5, "S5-05", "Non-Java JS burst SSE with unclosedInnerBraces > 0 stays open until closing '}' arrives", async () => {
  const src = "function run(x) {\n  if (x > 0) {\n    §\n}\n";
  const chunks = ["const", " a", " =", " 1", ";", " ", "const", " b", " =", " 2", ";", "\n", "    return", " a", " +", " b", ";", "\n", "  }"];
  const r = await complete(src, chunks, { lang: "javascript", burst: true });
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, "const b = 2;");
  assertIncludes(spliced, "return a + b;");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S5, "S5-06", "Non-Java TS burst SSE with unclosedInnerBraces === 2 waits past 8 tokens for both closing '}'", async () => {
  const src = "function run(a: boolean, b: boolean) {\n  if (a) {\n    if (b) {\n      §\n}\n";
  const chunks = ["const", " x", " =", " 1", ";", " ", "const", " y", " =", " 2", ";", "\n", "    }", "\n", "  }"];
  const r = await complete(src, chunks, { lang: "typescript", burst: true });
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, "const y = 2;");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S5, "S5-07", "Chat-FIM (/v1/chat/completions) closed block: system prompt warns against duplicate '}' & strips it", async () => {
  const src = "class A {\n    void f(boolean ok) {\n        if (ok) {\n            §\n        }\n    }\n    void act() {}\n}\n";
  const r = await complete(src, "act();\n        }", { chatFim: true });
  assert(r.req, "expected request");
  assert.strictEqual(r.req.url, "/v1/chat/completions");
  const sys = r.req.jsonBody.messages[0].content;
  assert(/already exists|do NOT output a duplicate|duplicate closing/i.test(sys), `expected duplicate '}' hint in system prompt, got:\n${sys}`);
  const { spliced, rawInsert } = mustSplice(r);
  assert.strictEqual(rawInsert, "act();");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S5, "S5-08", "Chat-FIM (/v1/chat/completions) unclosed inner block: system prompt mentions unclosed '{' & synthesizes '}'", async () => {
  const src = "class A {\n    int calc(int x) {\n        §\n}\n";
  const r = await complete(src, "return x * 2;", { chatFim: true });
  assert(r.req, "expected request");
  assert.strictEqual(r.req.url, "/v1/chat/completions");
  const sys = r.req.jsonBody.messages[0].content;
  assert(/unclosed\s+'?\{'?|close every block/i.test(sys), `expected unclosed '{' hint in system prompt, got:\n${sys}`);
  const { spliced } = mustSplice(r);
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S5, "S5-09", "Chat-FIM inside '//' comment (inCodeContext=false): system prompt omits brace hint", async () => {
  const src = "function f() {\n  // note: §\n}\n";
  const r = await complete(src, "keep { this }", { lang: "javascript", chatFim: true });
  assert(r.req);
  const sys = r.req.jsonBody.messages[0].content;
  assert(!/duplicate closing|unclosed/i.test(sys), `unexpected brace hint inside comment: ${sys}`);
  const { rawInsert } = mustSplice(r);
  assert.strictEqual(rawInsert, "keep { this }");
});

test(S5, "S5-10", "Chat-FIM for Python (!isBraceLang): system prompt omits brace hint", async () => {
  const src = "def f():\n    §\n";
  const r = await complete(src, "return 1", { lang: "python", chatFim: true });
  assert(r.req);
  const sys = r.req.jsonBody.messages[0].content;
  assert(!/duplicate closing|unclosed/i.test(sys), `unexpected brace hint for python: ${sys}`);
});

function stripChatPromptCodeSections(userMsg) {
  return String(userMsg || "")
    .replace(/文件上下文\(光标前\):[\s\S]*?(?=任务（根据注释）:)/, "")
    .replace(/光标后的代码\(仅供参考, 不要重复\):[\s\S]*?(?=只输出要插入的新代码)/, "");
}

test(S5, "S5-11", "commentToCode inside closed if (ok): user prompt includes brace hint & strips duplicate '}'", async () => {
  const src = "function f(ok) {\n  if (ok) {\n    // log and return\n    §\n  }\n}\n";
  const r = await complete(src, "console.log(ok);\nreturn;\n  }", {
    lang: "javascript",
    mode: "chat",
    settings: { commentToCode: true },
  });
  assert(r.req);
  assert.strictEqual(r.req.url, "/v1/chat/completions");
  const userMsg = r.req.jsonBody.messages[1].content;
  const nonCode = stripChatPromptCodeSections(userMsg);
  assert(/\}/.test(nonCode) && /重复|duplicate|不要|already|闭合/i.test(nonCode), `expected brace hint in commentToCode prompt, got:\n${nonCode}`);
  const { spliced } = mustSplice(r);
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S5, "S5-12", "commentToCode inside unclosed inner if in closed function: user prompt hints closing '}' & synthesizes it", async () => {
  const src = "function f(ok) {\n  if (ok) {\n    // return fallback\n    §\n}\n";
  const r = await complete(src, "return 0;", {
    lang: "javascript",
    mode: "chat",
    settings: { commentToCode: true },
  });
  assert(r.req);
  assert.strictEqual(r.req.url, "/v1/chat/completions");
  const userMsg = r.req.jsonBody.messages[1].content;
  const nonCode = stripChatPromptCodeSections(userMsg);
  assert(/\}/.test(nonCode) && /闭合|close|匹配/i.test(nonCode), `expected close-block brace hint in commentToCode prompt, got:\n${nonCode}`);
  const { spliced } = mustSplice(r);
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S5, "S5-13", "Non-Java Rust burst SSE with '} else {' (net braceDelta === 0) does NOT early-cut before else body finishes", async () => {
  const src = "fn pick(a: i32, b: i32, ok: bool) -> i32 {\n    if ok {\n        §\n    }\n    b\n}\n";
  const chunks = ["a", "\n", "    }", " else", " {", "\n", "        ", "b", " ", "+", " 1"];
  const r = await complete(src, chunks, { lang: "rust", burst: true });
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, "b + 1");
  assert.strictEqual(rawCodeBraceDelta(spliced), 0);
});

test(S5, "S5-14", "JS burst SSE inside template literal '${obj ? { a: 1 } :' does NOT early-cut on ':' or ' ' before template closes", async () => {
  const src = "function build(ok, obj) {\n  if (ok) {\n    §\n  }\n}\n";
  const chunks = ["return", " `value", " {", " ${", "obj", " ?", " {", " a:", " 1", " }", " :", " {", " b:", " 2", " }", "}", "}`;"];
  const r = await complete(src, chunks, { lang: "javascript", burst: true });
  const { spliced } = mustSplice(r);
  assertIncludes(spliced, "${obj ? { a: 1 } : { b: 2 }}");
  assert.doesNotThrow(() => new vm.Script(spliced));
});

// ════════════════════════════════════════════════════════════════════════════
// SUITE 6: Batch JDK 21 `javac` + Node `vm.Script` Compilation Verification (32 cases)
// ════════════════════════════════════════════════════════════════════════════
const S6 = "Suite 6: Batch JDK 21 `javac` + Node `vm.Script` Compilation Verification";

const J_CASES = [
  {
    id: "S6-01", cls: "B01IfMultiline", label: "auto-closed if + multi-line duplicate '}'",
    src: "class B01IfMultiline {\n    int f(boolean x, int a) {\n        if (x) {\n            §\n        }\n        return 0;\n    }\n}\n",
    out: "return a;\n        }",
  },
  {
    id: "S6-02", cls: "B02IfSingleLine", label: "auto-closed if + single-line 'return a; }'",
    src: "class B02IfSingleLine {\n    int f(boolean x, int a) {\n        if (x) {\n            §\n        }\n        return 0;\n    }\n}\n",
    out: "return a; }",
  },
  {
    id: "S6-03", cls: "B03IfOnlyBrace", label: "auto-closed if + completion ONLY '}'", expectEmpty: true,
    src: "class B03IfOnlyBrace {\n    void f(boolean x) {\n        if (x) {\n            §\n        }\n    }\n}\n",
    out: "}",
  },
  {
    id: "S6-04", cls: "B04IfElse", label: "if/else strips duplicate '}' before '} else {'",
    src: "class B04IfElse {\n    int f(boolean x) {\n        if (x) {\n            §\n        } else {\n            return -1;\n        }\n    }\n}\n",
    out: "return 1;\n        }",
  },
  {
    id: "S6-05", cls: "B05TryCatch", label: "try/catch strips duplicate '}' before '} catch'",
    src: "class B05TryCatch {\n    void work() {}\n    void f() {\n        try {\n            §\n        } catch (RuntimeException e) {\n            throw e;\n        }\n    }\n}\n",
    out: "work();\n        }",
  },
  {
    id: "S6-06", cls: "B06TryFinally", label: "try/finally strips duplicate '}' before '} finally'",
    src: "class B06TryFinally {\n    void work() {} void cleanup() {}\n    void f() {\n        try {\n            §\n        } finally {\n            cleanup();\n        }\n    }\n}\n",
    out: "work();\n        }",
  },
  {
    id: "S6-07", cls: "B07DoWhile", label: "do/while strips duplicate '}' before '} while'",
    src: "class B07DoWhile {\n    void step() {}\n    void f(int n) {\n        do {\n            §\n        } while (n-- > 0);\n    }\n}\n",
    out: "step();\n        }",
  },
  {
    id: "S6-08", cls: "B08AnonRunnable", label: "anonymous Runnable strips double '}\\n};'",
    src: "class B08AnonRunnable {\n    void step() {}\n    Runnable make() {\n        return new Runnable() {\n            public void run() {\n                §\n            }\n        };\n    }\n}\n",
    out: "step();\n            }\n        };",
  },
  {
    id: "S6-09", cls: "B09NewMethodInClass", label: "new complete method in closed class strips extra '}'",
    src: "class B09NewMethodInClass {\n    §\n    void existing() {}\n}\n",
    out: "void added() {\n        return;\n    }\n}",
  },
  {
    id: "S6-10", cls: "B10DoubleClose", label: "double closing brace before closed if/method",
    src: "class B10DoubleClose {\n    void step() {}\n    void run(boolean a) {\n        if (a) {\n            §\n        }\n    }\n}\n",
    out: "step();\n        }\n    }",
  },
  {
    id: "S6-11", cls: "B11CrlfExcessClose", label: "CRLF .java excess '}' dedup", crlf: true,
    src: "class B11CrlfExcessClose {\n    int f(boolean ok) {\n        if (ok) {\n            §\n        }\n        return 0;\n    }\n}\n",
    out: "return 1;\n        }",
  },
  {
    id: "S6-12", cls: "B12EchoedOpenBrace", label: "echoed '{' after 'void f() {' stripped",
    src: "class B12EchoedOpenBrace {\n    int f() {§\n    }\n}\n",
    out: "{\n        return 1;\n    }",
  },
  {
    id: "S6-13", cls: "B13Array2D", label: "negative control: 2D array initializer int[][] grid = {{1, 2}};",
    src: "class B13Array2D {\n    int[][] grid = {§};\n}\n",
    out: "{1, 2}",
  },
  {
    id: "S6-14", cls: "B14TextBlockBraces", label: "text block with '{ unpaired' + closed if excess '}' dedup",
    src: 'class B14TextBlockBraces {\n    String f(boolean ok) {\n        String q = """\n          { unpaired\n        """;\n        if (ok) {\n            §\n        }\n        return "";\n    }\n}\n',
    out: "return q;\n        }",
  },
  {
    id: "S6-15", cls: "B15StringAndCharBraces", label: "escaped string '{' and char '{' inside closed if",
    src: "class B15StringAndCharBraces {\n    String f(boolean ok) {\n        if (ok) {\n            §\n        }\n        return \"\";\n    }\n}\n",
    out: 'String s = "escaped \\"{ and }";\nchar c = \'{\';\nreturn s + c;',
  },
  {
    id: "S6-16", cls: "B16CommentTraps", label: "comments '// { [ (' and '/* } ) ] */' inside closed if",
    src: "class B16CommentTraps {\n    int f(boolean ok) {\n        if (ok) {\n            §\n        }\n        return 0;\n    }\n}\n",
    out: "// { [ (\n/* } ) ] */\nreturn 1;",
  },
  {
    id: "S6-17", cls: "B17TruncatedIf", label: "truncated 'if (x > 0) { a = 1; b = 2;' synthesizes '}'",
    src: "class B17TruncatedIf {\n    int f(int x) {\n        int a = 0, b = 0;\n        §\n        return a + b;\n    }\n}\n",
    out: "if (x > 0) {\n    a = 1;\n    b = 2;",
  },
  {
    id: "S6-18", cls: "B18TruncatedNested", label: "truncated nested if/for synthesizes two '}'",
    src: "class B18TruncatedNested {\n    int f(int x, int[] xs) {\n        int sum = 0;\n        §\n        return sum;\n    }\n}\n",
    out: "if (x > 0) {\n    for (int v : xs) {\n        sum += v;",
  },
  {
    id: "S6-19", cls: "B19TruncatedTrailingHeader", label: "truncated trailing unfinished 'if (x > 10) {' popped and outer closed",
    src: "class B19TruncatedTrailingHeader {\n    int f(int x) {\n        int sum = 0;\n        §\n        return sum;\n    }\n}\n",
    out: "if (x > 0) {\n    sum += 1;\n    if (x > 10) {",
  },
  {
    id: "S6-20", cls: "B20UnclosedInnerMethod", label: "unclosed inner method in closed class synthesizes '\\n    }'",
    src: "class B20UnclosedInnerMethod {\n    int calc(int x) {\n        §\n}\n",
    out: "return x * 2;",
  },
  {
    id: "S6-21", cls: "B21ChatFimExcess", label: "Chat-FIM (/v1/chat/completions) excess '}' dedup", chatFim: true,
    src: "class B21ChatFimExcess {\n    int f(boolean ok) {\n        if (ok) {\n            §\n        }\n        return 0;\n    }\n}\n",
    out: "return 1;\n        }",
  },
  {
    id: "S6-22", cls: "B22ValidNestedBlock", label: "negative control: valid nested block keeps '}'",
    src: "class B22ValidNestedBlock {\n    void step() {}\n    void f(boolean a) {\n        §\n    }\n}\n",
    out: "if (a) {\n    step();\n}",
  },
];

const batch = { ran: false, tmp: null, results: {}, exit: null, output: "", error: null, cleaned: false };

async function runBatch() {
  if (batch.ran) return;
  batch.ran = true;
  batch.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ds-brace-suite-"));
  const files = [];
  try {
    for (const c of J_CASES) {
      const res = { spliceErr: null, file: `${c.cls}.java`, source: "", errors: [] };
      try {
        const r = await complete(c.src, c.out, {
          name: res.file,
          burst: !!c.burst,
          crlf: !!c.crlf,
          chatFim: !!c.chatFim,
          settings: c.settings || {},
        });
        if (c.expectEmpty) {
          if (r.items.length === 0) res.source = r.doc.text;
          else {
            res.spliceErr = `expected 0 items for ${c.cls}, got ${JSON.stringify(r.items[0].insertText)}`;
            res.source = r.sp.spliced;
          }
        } else if (r.sp) {
          res.source = r.sp.spliced;
        } else {
          res.spliceErr = `no completion item (items=${r.items.length})`;
          res.source = r.doc.text;
        }
      } catch (e) {
        res.spliceErr = "provider error: " + e.message;
        res.source = (c.crlf ? c.src.replace(/\n/g, "\r\n") : c.src).replace("§", "");
      }
      fs.writeFileSync(path.join(batch.tmp, res.file), res.source, "utf8");
      files.push(res.file);
      batch.results[c.id] = res;
    }
    if (!fs.existsSync(JAVAC)) throw new Error(`javac not found at ${JAVAC}`);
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

test(S6, "S6-00", `single batch javac -proc:none -encoding UTF-8 over ${J_CASES.length} spliced files exits 0`, async () => {
  await runBatch();
  if (batch.error) throw batch.error;
  const bad = Object.entries(batch.results)
    .filter(([, r]) => r.errors.length)
    .map(([id, r]) => `${id}:${r.file}`);
  assert.strictEqual(batch.exit, 0, `javac exit ${batch.exit}; files with errors: ${bad.join(", ")}`);
});

for (const c of J_CASES) {
  test(S6, c.id, `javac: ${c.label} (${c.cls}.java)`, async () => {
    await runBatch();
    if (batch.error) throw batch.error;
    const r = batch.results[c.id];
    assert(r, "case not executed");
    assert(!r.spliceErr, r.spliceErr || "");
    const srcLines = r.source.split(/\r?\n/);
    const detail = r.errors
      .map((e) => {
        const n = +e.match(/^line (\d+)/)[1];
        return `${e}  ->  ${JSON.stringify(srcLines[n - 1])}`;
      })
      .join("\n            ");
    assert.strictEqual(r.errors.length, 0, `javac errors in ${r.file}:\n            ${detail}`);
  });
}

test(S6, "S6-23", "temp compilation folder under os.tmpdir() cleaned up", async () => {
  await runBatch();
  assert(batch.tmp && batch.tmp.startsWith(os.tmpdir()), `temp dir not under os.tmpdir(): ${batch.tmp}`);
  assert(batch.cleaned, `temp dir not removed: ${batch.tmp}`);
});

const JS_CASES = [
  {
    id: "S6-24", label: "vm.Script: callback items.map(x => { | }); excess '});'",
    src: "function doubleAll(items) {\n  return items.map(x => {\n    §\n  });\n}\n",
    out: "  return x * 2;\n});",
  },
  {
    id: "S6-25", label: "vm.Script: nested object entry excess '},'",
    src: "const cfg = {\n  inner: {\n    §\n  },\n};\n",
    out: "a: 1\n  },",
  },
  {
    id: "S6-26", label: "vm.Script: nested object literal negative control { inner: { a: 1 } }",
    src: "const cfg = {§};\n",
    out: " inner: { a: 1 }",
  },
  {
    id: "S6-27", label: "vm.Script: regex literals + template ${...} inside closed if",
    src: "function check(ok, obj) {\n  if (ok) {\n    §\n  }\n}\n",
    out: "const r1 = /\\{[0-9]+\\}/g;\nconst r2 = /\\(abc/;\nconst s = `literal { here ${obj ? { a: 1 } : { b: 2 }} more }`;\nreturn [r1, r2, s];",
  },
  {
    id: "S6-28", label: "vm.Script: try/catch excess '}' dedup",
    src: "function safeRun(work, handle) {\n  try {\n    §\n  } catch (e) {\n    handle(e);\n  }\n}\n",
    out: "work();\n}",
  },
  {
    id: "S6-29", label: "vm.Script: echoed '{' dedup after 'function f() {'",
    src: "function f() {§\n}\n",
    out: "{\n  return 1;\n}",
  },
  {
    id: "S6-30", label: "vm.Script: truncated nested if/for synthesizes closing braces",
    src: "function sumAll(xs) {\n  let total = 0;\n  §\n  return total;\n}\n",
    out: "  if (xs.length) {\n    for (const x of xs) {\n      total += x;",
  },
  {
    id: "S6-31", label: "vm.Script: burst SSE with ':)' in string parses cleanly", burst: true,
    src: "function run(ok, log, finish) {\n  §\n}\n",
    out: ["if", " (ok", ")", " {", "\n", "  log", '("', ":)", '"', ");", "\n", "  finish", "();", "\n", "}"],
  },
];

for (const c of JS_CASES) {
  test(S6, c.id, c.label, async () => {
    const r = await complete(c.src, c.out, { lang: "javascript", burst: !!c.burst });
    const { spliced } = mustSplice(r);
    assert.doesNotThrow(() => new vm.Script(spliced, { filename: `${c.id}.js` }), `vm.Script failed for:\n${spliced}`);
  });
}

// ── Main runner ─────────────────────────────────────────────────────────────
async function main() {
  await startServer();
  resetSettings();
  ext.activate({ subscriptions: [], globalState: { get: () => undefined, update: async () => {} } });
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
