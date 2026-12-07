// Java Deterministic & javac Verification Suite for ds-autocomplete
// Run: node test/java-suite-test.js
//
// Exercises the REAL extension.js provider/commands against a REAL local
// http.createServer mock (real TCP + SSE). Only `vscode` is mocked.
// The suite asserts IDEAL production Java behaviour, so current Java gaps in
// extension.js surface as clear FAILs. It never aborts on first failure and
// prints a full per-suite PASS/FAIL summary.
//
// Suites:
//   1. Java Context & Prompt Header
//   2. Javadoc & Annotation Comment-to-Code
//   3. VS Code Auto-Closed Bracket & Semicolon Overlap
//   4. Java Early-Resolve & Fluent Chain Streaming
//   5. Java Formatting, Annotations, Modern Syntax & CRLF
//   6. Batch javac Compilation Verification (JDK 21, single batch call)

const assert = require("assert");
const http = require("http");
const Module = require("module");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { spawnSync } = require("child_process");

const JAVAC = process.env.JAVAC || process.env.JAVAC_EXE || (process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, "bin", process.platform === "win32" ? "javac.exe" : "javac") : "javac");

// ── Settings (package.json defaults, fast debounce) ─────────────────────────
const defaultSettings = {
  apiKey: "test-java-key",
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

let _docSeq = 0;
class FakeDocument {
  constructor(text, lang = "java", name = null) {
    this.languageId = lang;
    this.eol = text.includes("\r\n") ? "\r\n" : "\n";
    const id = ++_docSeq;
    const base = name || `Test${id}.java`;
    // unique directory per document → unique uri (import/outline caches are keyed by uri+version)
    const resolvedUri = `file:///workspace/c${id}/${base}`;
    this.uri = { fsPath: `/workspace/c${id}/${base}`, toString: () => resolvedUri };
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

// One SSE event per chunk, each written separately (optionally delayed).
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

// All SSE events in ONE TCP write: every chunk "immediately follows" the previous one.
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

// Run one completion through the real provider against the mock server.
//   modelOut: string | string[] (SSE chunks)
//   opts: { settings, crlf, name, burst, mode }
let _runSeq = 0;
async function complete(src, modelOut, opts = {}) {
  await clearProviderState();
  const model = `deepseek-v4-flash#t${++_runSeq}`;
  resetSettings({ model, ...(opts.settings || {}) });
  resetServer();
  const { doc, pos } = mkDoc(src, opts);
  const chunks = Array.isArray(modelOut) ? modelOut : [modelOut];
  enqueueHandlers(opts.burst ? makeBurstSSE(chunks, opts.mode) : makeSSEHandler(chunks, { mode: opts.mode }));
  const items = await capturedProvider.provideInlineCompletionItems(doc, pos, autoCtx, makeCancelToken());
  const req = serverRequests[0] || null;
  const sp = items && items.length ? spliceCompletion(doc, pos, items[0]) : null;
  return { doc, pos, items: items || [], req, sp };
}

function mustSplice(r) {
  assert(r.sp, `expected 1 completion item, got ${r.items.length}`);
  return r.sp;
}

const RE_SCOPE = /^(?:\/\/|#)\s*(?:作用域|[Ss]cope)\s*[:：]\s*(.*)$/m;
const RE_OUTLINE = /^(?:\/\/|#)\s*(?:符号|[Ss]ymbols?|[Oo]utline)\s*[:：]\s*(.*)$/m;

async function fimPrompt(src, opts = {}) {
  const r = await complete(src, opts.out || "return null;", opts);
  assert(r.req, "no request reached the mock server (skipped or cache hit)");
  assert.strictEqual(r.req.url, "/beta/completions", "expected native FIM route");
  const prompt = r.req.jsonBody.prompt;
  const sm = prompt.match(RE_SCOPE);
  const om = prompt.match(RE_OUTLINE);
  return { ...r, prompt, scope: sm ? sm[1] : "", outline: om ? om[1] : "" };
}

// Where (in the document) the raw code portion of the FIM prompt begins.
function rawStartInDoc(prompt, doc, pos) {
  const before = doc.text.slice(0, doc.offsetAt(pos));
  let k = 0;
  while (k < prompt.length && k < before.length && prompt[prompt.length - 1 - k] === before[before.length - 1 - k]) k++;
  let off = before.length - k;
  while (off < before.length && (before[off] === "\n" || before[off] === "\r")) off++;
  return doc.positionAt(off);
}

// first line of a method "header block" (Javadoc / annotations) above its signature line
function methodWindow(doc, sigNeedle) {
  const sig = doc._lines.findIndex((l) => l.includes(sigNeedle));
  if (sig < 0) throw new Error("signature not found: " + sigNeedle);
  let start = sig;
  while (start > 0) {
    const t = doc._lines[start - 1].trim();
    if (t.startsWith("@") || t.startsWith("/**") || t.startsWith("*") || t.startsWith("*/")) start--;
    else break;
  }
  return { start, sig };
}

function assertIncludes(hay, needle, label = "") {
  assert(hay.includes(needle), `${label}expected to contain ${JSON.stringify(needle)}\n         got: ${JSON.stringify(hay)}`);
}

// ── Registry ────────────────────────────────────────────────────────────────
const cases = [];
function test(suite, id, name, fn) {
  cases.push({ suite, id, name, fn });
}

// ════════════════════════════════════════════════════════════════════════════
// SUITE 1: Java Context & Prompt Header
// ════════════════════════════════════════════════════════════════════════════
const S1 = "Suite 1: Java Context & Prompt Header";

const ORDER_SERVICE = `package com.example.orders;

import java.util.List;
import java.util.ArrayList;

public class OrderService {
    private final OrderRepository repo;

    public OrderService(OrderRepository repo) {
        this.repo = repo;
        §CTOR
    }

    public List<OrderDto> findAll(int page) {
        List<OrderDto> out = new ArrayList<>();
        §FIND
    }
§BODY
    public OrderDto save(OrderDto dto) {
        return repo.save(dto);
    }
}
`;
function orderService(where) {
  return ORDER_SERVICE.replace("§CTOR", where === "ctor" ? "§" : "")
    .replace("§FIND", where === "find" ? "§" : "")
    .replace("§BODY", where === "body" ? "\n    §\n" : "\n");
}

test(S1, "S1-01", "Java header uses // comments: first prompt line is '// OrderService.java' (not '# ...')", async () => {
  const r = await fimPrompt(orderService("find"), { name: "OrderService.java" });
  const first = r.prompt.split("\n")[0];
  assert(/^\/\/.*OrderService\.java\s*$/.test(first), `header first line must be a // comment, got ${JSON.stringify(first)}`);
});

test(S1, "S1-02", "Java prompt contains NO '#'-prefixed header lines (# is not a Java comment)", async () => {
  const r = await fimPrompt(orderService("find"), { name: "OrderService.java" });
  const bad = r.prompt.split("\n").filter((l) => /^#/.test(l));
  assert.strictEqual(bad.length, 0, `found #-prefixed lines in Java prompt: ${JSON.stringify(bad)}`);
});

test(S1, "S1-03", "CRLF .java file header also uses // comments", async () => {
  const r = await fimPrompt(orderService("find"), { name: "OrderService.java", crlf: true });
  const first = r.prompt.split(/\r?\n/)[0];
  assert(/^\/\/.*OrderService\.java\s*$/.test(first), `got ${JSON.stringify(first)}`);
});

// --- findScopeChain ---
async function scopeCase(src, name, needles, opts = {}) {
  const r = await fimPrompt(src, { name, ...opts });
  for (const n of needles) assertIncludes(r.scope, n, "scope chain ");
  return r;
}

test(S1, "S1-04", "scope chain: public class + method (OrderService > findAll)", async () => {
  await scopeCase(orderService("find"), "OrderService.java", ["class OrderService", "findAll("]);
});

test(S1, "S1-05", "scope chain: public final class + static method", async () => {
  await scopeCase(
    `public final class MathUtils {
    private MathUtils() {}

    public static int clamp(int v, int lo, int hi) {
        §
    }
}
`,
    "MathUtils.java",
    ["class MathUtils", "clamp("]
  );
});

test(S1, "S1-06", "scope chain: record + compact constructor", async () => {
  await scopeCase(
    `public record OrderDto(Long id, String name) {
    public OrderDto {
        §
    }
}
`,
    "OrderDto.java",
    ["record OrderDto"]
  );
});

test(S1, "S1-07", "scope chain: interface + default method", async () => {
  await scopeCase(
    `public interface Greeter {
    String name();

    default String greet(String who) {
        §
    }
}
`,
    "Greeter.java",
    ["interface Greeter", "greet("]
  );
});

test(S1, "S1-08", "scope chain: enum + method", async () => {
  await scopeCase(
    `public enum Status {
    NEW, PAID, SHIPPED;

    public boolean isFinal() {
        §
    }
}
`,
    "Status.java",
    ["enum Status", "isFinal("]
  );
});

test(S1, "S1-09", "scope chain: inner static class ordered Outer > Builder > x(int)", async () => {
  const r = await scopeCase(
    `public class Outer {
    private int x;

    public static class Builder {
        private int x;

        public Builder x(int x) {
            §
        }
    }
}
`,
    "Outer.java",
    ["Outer", "Builder", "x(int x)"]
  );
  const a = r.scope.indexOf("Outer");
  const b = r.scope.indexOf("class Builder");
  const c = r.scope.indexOf("x(int x)");
  assert(a >= 0 && b > a && c > b, `scope order must be Outer > Builder > x(int): ${JSON.stringify(r.scope)}`);
});

test(S1, "S1-10", "scope chain: annotated generic method with throws", async () => {
  await scopeCase(
    `import java.io.IOException;
import java.util.List;

public class Repo {
    @Override
    @SuppressWarnings("unchecked")
    public <T extends Comparable<T>> List<T> sortAll(List<T> in) throws IOException {
        §
    }
}
`,
    "Repo.java",
    ["class Repo", "sortAll("]
  );
});

test(S1, "S1-11", "scope chain: constructor (OrderService(OrderRepository repo))", async () => {
  await scopeCase(orderService("ctor"), "OrderService.java", ["class OrderService", "OrderService(OrderRepository"]);
});

test(S1, "S1-12", "scope chain: abstract generic class + protected method", async () => {
  await scopeCase(
    `public abstract class BaseHandler<T> {
    protected abstract void handle(T t);

    protected void log(String msg) {
        §
    }
}
`,
    "BaseHandler.java",
    ["BaseHandler", "log("]
  );
});

test(S1, "S1-13", "scope chain at class-body level includes class but NOT the previous method", async () => {
  const r = await scopeCase(orderService("body"), "OrderService.java", ["class OrderService"]);
  assert(!r.scope.includes("findAll"), `class-body cursor must not report previous method findAll: ${JSON.stringify(r.scope)}`);
});

test(S1, "S1-14", "scope chain: tab-indented Java class + method", async () => {
  await scopeCase("public class Tabbed {\n\tpublic void run() {\n\t\t§\n\t}\n}\n", "Tabbed.java", ["class Tabbed", "run("]);
});

test(S1, "S1-15", "scope chain: method with wrapped multi-line parameters", async () => {
  await scopeCase(
    `public class Ctl {
    public ResponseEntity<OrderDto> create(
            @RequestBody OrderDto dto,
            @RequestHeader("X-Id") String id) {
        §
    }
}
`,
    "Ctl.java",
    ["class Ctl", "create("]
  );
});

test(S1, "S1-16", "scope chain: final class implementing sealed interface", async () => {
  await scopeCase(
    `public sealed interface Shape permits Circle {
    double area();
}

final class Circle implements Shape {
    public double area() {
        §
    }
}
`,
    "Shape.java",
    ["class Circle", "area("]
  );
});

test(S1, "S1-17", "scope chain inside if-block reports method, never control flow ('if (')", async () => {
  const r = await scopeCase(
    `public class Guard {
    public int check(int x) {
        if (x > 0) {
            §
        }
        return 0;
    }
}
`,
    "Guard.java",
    ["class Guard", "check("]
  );
  assert(!/\bif\s*\(/.test(r.scope), `scope must not contain control flow: ${JSON.stringify(r.scope)}`);
});

// --- getCachedOutline ---
test(S1, "S1-18", "outline includes Java class name", async () => {
  const r = await fimPrompt(orderService("find"), { name: "OrderService.java" });
  assertIncludes(r.outline, "OrderService", "outline ");
});

test(S1, "S1-19", "outline includes Java method names (findAll, save)", async () => {
  const r = await fimPrompt(orderService("find"), { name: "OrderService.java" });
  assertIncludes(r.outline, "findAll", "outline ");
  assertIncludes(r.outline, "save", "outline ");
});

test(S1, "S1-20", "outline includes record declaration", async () => {
  const r = await fimPrompt(
    `public class Dtos {
    public record OrderDto(Long id, String name) {}

    public OrderDto make() {
        §
    }
}
`,
    { name: "Dtos.java" }
  );
  assertIncludes(r.outline, "OrderDto", "outline ");
  assertIncludes(r.outline, "make", "outline ");
});

test(S1, "S1-21", "outline includes Java fields (private final OrderRepository repo)", async () => {
  const r = await fimPrompt(orderService("find"), { name: "OrderService.java" });
  assertIncludes(r.outline, "repo", "outline ");
});

test(S1, "S1-22", "outline includes interface and enum names", async () => {
  const r = await fimPrompt(
    `interface Pricing {
    long price(long base);
}

enum Tier { GOLD, SILVER }

public class Shop {
    long total() {
        §
    }
}
`,
    { name: "Shop.java" }
  );
  assertIncludes(r.outline, "Pricing", "outline ");
  assertIncludes(r.outline, "Tier", "outline ");
  assertIncludes(r.outline, "Shop", "outline ");
});

test(S1, "S1-23", "outline is non-empty and excludes control-flow statements", async () => {
  const r = await fimPrompt(
    `public class Flow {
    public int run(int[] xs) {
        int s = 0;
        for (int x : xs) {
            if (x > 0) {
                s += x;
            }
        }
        while (s > 100) s -= 100;
        switch (s) { default -> s++; }
        §
    }
}
`,
    { name: "Flow.java" }
  );
  assert(r.outline.length > 0, "outline must not be empty for a Java class");
  assert(!/\b(?:if|for|while|switch)\s*\(/.test(r.outline), `outline contains control flow: ${JSON.stringify(r.outline)}`);
});

test(S1, "S1-24", "outline capped (<=30 entries) for a 50-method Java class but non-empty", async () => {
  let s = "public class Many {\n";
  for (let i = 0; i < 50; i++) s += `    public int m${i}(int a) {\n        return a + ${i};\n    }\n\n`;
  s += "    public void tail() {\n        §\n    }\n}\n";
  const r = await fimPrompt(s, { name: "Many.java" });
  const n = r.outline ? r.outline.split("|").length : 0;
  assert(n > 0 && n <= 30, `expected 1..30 outline entries, got ${n}: ${JSON.stringify(r.outline.slice(0, 120))}`);
});

// --- imports (wholeFile disabled, large file so imports are only reachable via extraction) ---
let _bigSeq = 0;
function bigJava(head) {
  const u = ++_bigSeq;
  let s = head + `\npublic class Big${u} {\n`;
  for (let i = 0; i < 150; i++) s += `    public int f${i}() {\n        return ${i};\n    }\n\n`;
  s += `    public void target() {\n        int uniq${u} = ${u};\n        §\n    }\n}\n`;
  return s;
}
const SMALL_WINDOW = { wholeFileMaxChars: 0, maxPrefixChars: 2000 };
async function importsCase(head, mustHave, opts = {}) {
  const r = await fimPrompt(bigJava(head), { settings: SMALL_WINDOW, ...opts });
  for (const imp of mustHave) assertIncludes(r.prompt, imp, "prompt imports ");
}

test(S1, "S1-25", "imports: basic java.util imports reach the prompt in a large file", async () => {
  await importsCase("package com.x;\n\nimport java.util.List;\nimport java.util.Map;\n", ["import java.util.List;", "import java.util.Map;"]);
});

test(S1, "S1-26", "imports: 'import static' is extracted", async () => {
  await importsCase("package com.x;\n\nimport java.util.List;\nimport static java.util.Objects.requireNonNull;\n", [
    "import static java.util.Objects.requireNonNull;",
  ]);
});

test(S1, "S1-27", "imports: past line 40 (45-line license block comment first)", async () => {
  let lic = "/*\n";
  for (let i = 0; i < 43; i++) lic += ` * License line ${i}\n`;
  lic += " */\npackage com.x;\n\nimport java.util.List;\nimport java.util.concurrent.CompletableFuture;\n";
  await importsCase(lic, ["import java.util.List;", "import java.util.concurrent.CompletableFuture;"]);
});

test(S1, "S1-28", "imports: separated by a // comment line", async () => {
  await importsCase("package com.x;\n\nimport java.util.List;\n// spring\nimport org.springframework.stereotype.Service;\n", [
    "import java.util.List;",
    "import org.springframework.stereotype.Service;",
  ]);
});

test(S1, "S1-29", "imports: separated by a /* */ block comment", async () => {
  await importsCase("package com.x;\n\nimport java.util.List;\n/* jdk io */\nimport java.io.IOException;\n", [
    "import java.util.List;",
    "import java.io.IOException;",
  ]);
});

test(S1, "S1-30", "imports: short /** */ license header before package", async () => {
  await importsCase("/**\n * Copyright\n * Apache-2.0\n */\npackage com.x;\n\nimport java.util.Set;\n", ["import java.util.Set;"]);
});

test(S1, "S1-31", "imports: CRLF .java file", async () => {
  await importsCase("package com.x;\n\nimport java.util.Deque;\nimport java.util.ArrayDeque;\n", ["import java.util.Deque;", "import java.util.ArrayDeque;"], {
    crlf: true,
  });
});

test(S1, "S1-32", "imports: 45 consecutive imports (last ones past line 40) all extracted", async () => {
  let head = "package com.x;\n\n";
  for (let i = 0; i < 45; i++) head += `import com.example.gen.Type${i};\n`;
  await importsCase(head, ["import com.example.gen.Type0;", "import com.example.gen.Type39;", "import com.example.gen.Type44;"]);
});

// --- findPrefixBoundary ---
function overrides(n) {
  let s = "";
  for (let i = 0; i < n; i++) s += `    @Override\n    public String m${i}() {\n        return "v${i}";\n    }\n\n`;
  return s;
}
async function boundaryCase(src, sigNeedle, budget) {
  const r = await fimPrompt(src, { name: "Proc.java", settings: { wholeFileMaxChars: 0, maxPrefixChars: budget } });
  const w = methodWindow(r.doc, sigNeedle);
  const p = rawStartInDoc(r.prompt, r.doc, r.pos);
  assert.strictEqual(p.character, 0, `raw prefix starts mid-line at ${p.line}:${p.character} ${JSON.stringify(r.doc._lines[p.line])}`);
  assert(
    p.line >= w.start && p.line <= w.sig,
    `raw prefix must start at enclosing method block (lines ${w.start}-${w.sig}), got line ${p.line}: ${JSON.stringify(r.doc._lines[p.line])}`
  );
}

test(S1, "S1-33", "prefix boundary: un-annotated enclosing method after 7 @Override methods", async () => {
  const src = `package com.x;

import java.util.List;

public class Proc {
${overrides(6)}    @Override
    public String prev() {
        String s = "PREV_BODY_MARKER";
        return s;
    }

    /**
     * Processes orders.
     */
    public void process(List<Order> orders) {
        int uniqB1 = 1;
        for (Order o : orders) {
            o.validate();
        }
        §
    }
}
`;
  await boundaryCase(src, "public void process(", 6000);
});

test(S1, "S1-34", "prefix boundary: local @SuppressWarnings inside @Override method must not cut off the signature", async () => {
  const src = `public class Proc {
${overrides(6)}    @Override
    public List<Order> load(Object obj) {
        int uniqB2 = 2;
        @SuppressWarnings("unchecked")
        List<Order> raw = (List<Order>) obj;
        §
    }
}
`;
  await boundaryCase(src, "public List<Order> load(", 6000);
});

test(S1, "S1-35", "prefix boundary: annotated enclosing method after 5 @Override methods starts at its @Override", async () => {
  const src = `public class Proc {
${overrides(5)}    @Override
    public String describe() {
        int uniqB3 = 3;
        StringBuilder sb = new StringBuilder();
        §
    }
}
`;
  await boundaryCase(src, "public String describe(", 6000);
});

test(S1, "S1-36", "prefix boundary: budget-limited, previous @Override method huge → boundary at enclosing signature, not mid-line", async () => {
  let prevBody = "";
  for (let i = 0; i < 70; i++) prevBody += `        total += compute(${i}, "pad-pad-pad-${i}");\n`;
  let body = "";
  for (let i = 0; i < 12; i++) body += `        acc.add(item${i});\n`;
  const src = `public class Proc {
${overrides(6)}    @Override
    public int prev() {
        int total = 0;
${prevBody}        return total; // PREV_TAIL_MARKER
    }

    public void collect(List<String> acc) {
        int uniqB4 = 4;
${body}        §
    }
}
`;
  await boundaryCase(src, "public void collect(", 2500);
});

test(S1, "S1-37", "prefix boundary: @Override inside body comment after 5 @Override methods does not hijack lastIndexOf", async () => {
  const src = `public class Proc {
${overrides(5)}    @Override
    public String toString() {
        // note:     @Override marker in comment
        int uniqB5 = 5;
        §
    }
}
`;
  await boundaryCase(src, "public String toString(", 6000);
});

// ════════════════════════════════════════════════════════════════════════════
// SUITE 2: Javadoc & Annotation Comment-to-Code
// ════════════════════════════════════════════════════════════════════════════
const S2 = "Suite 2: Javadoc & Annotation Comment-to-Code";
const S2_HEAD = "package com.example;\n\npublic class OrderController {\n    private final OrderService service = null;\n\n";
const S2_TAIL = "\n}\n";
const S2_OUT = "public OrderDto find(Long id) {\n        return service.find(id);\n    }";

async function c2c(body, opts = {}) {
  const src = opts.raw ? body : S2_HEAD + body + S2_TAIL;
  const r = await complete(src, opts.out || S2_OUT, {
    name: "OrderController.java",
    ...opts,
    settings: { commentToCode: true, ...(opts.settings || {}) },
  });
  assert(r.req, "no request reached the mock server");
  const content = r.req.jsonBody && Array.isArray(r.req.jsonBody.messages) ? r.req.jsonBody.messages.map((m) => m.content).join("\n") : "";
  const m = content.match(/任务（根据注释）:\n([\s\S]*?)\n\n(?:光标后的代码|只输出)/);
  return { ...r, url: r.req.url, content, instruction: m ? m[1].trim() : "" };
}
function assertChat(r, mustInclude = []) {
  assert.strictEqual(r.url, "/v1/chat/completions", `expected comment-to-code chat route /v1/chat/completions, got ${r.url}`);
  assert(r.instruction.length > 0, "extracted comment instruction is empty");
  for (const s of mustInclude) assertIncludes(r.instruction, s, "instruction ");
  assert(r.items.length === 1 && String(r.items[0].insertText).trim(), "expected a non-empty completion item");
}

const JAVADOC_FIND = `    /**
     * Finds an order by id.
     * @param id the order id
     * @return the order dto
     */
`;

test(S2, "S2-01", "// comment + blank line → chat route with instruction", async () => {
  assertChat(await c2c("    // find an order by id\n    §"), ["find an order by id"]);
});

test(S2, "S2-02", "multiple // lines → instruction contains all lines", async () => {
  assertChat(await c2c("    // find an order by id\n    // throw if missing\n    §"), ["find an order by id", "throw if missing"]);
});

test(S2, "S2-03", "cursor at end of // comment line → chat route", async () => {
  assertChat(await c2c("    // return the order count§"), ["return the order count"]);
});

test(S2, "S2-04", "indented // TODO inside method body → chat route", async () => {
  assertChat(await c2c("    public void run() {\n        // TODO: validate input\n        §\n    }", { out: "validate();" }), ["validate input"]);
});

test(S2, "S2-05", "Chinese // comment → chat route", async () => {
  assertChat(await c2c("    // 根据ID查询订单\n    §"), ["根据ID查询订单"]);
});

test(S2, "S2-06", "multi-line Javadoc /** @param @return */ → chat route", async () => {
  const r = await c2c(JAVADOC_FIND + "    §");
  assert.strictEqual(r.url, "/v1/chat/completions", `Javadoc must route to chat, got ${r.url}`);
});

test(S2, "S2-07", "multi-line Javadoc → instruction contains description and @param", async () => {
  assertChat(await c2c(JAVADOC_FIND + "    §"), ["Finds an order by id", "@param id"]);
});

test(S2, "S2-08", "single-line /** ... */ Javadoc → chat route + instruction", async () => {
  assertChat(await c2c("    /** Returns the total price. */\n    §"), ["Returns the total price"]);
});

test(S2, "S2-09", "single-line /* ... */ block comment → chat route + instruction", async () => {
  assertChat(await c2c("    /* compute discount for vip */\n    §"), ["compute discount for vip"]);
});

test(S2, "S2-10", "multi-line /* ... */ block comment → chat route + instruction", async () => {
  assertChat(await c2c("    /*\n     * Cancel the order\n     * and refund\n     */\n    §"), ["Cancel the order", "and refund"]);
});

test(S2, "S2-11", "Chinese single-line Javadoc /** 根据ID查询订单 */ → chat route", async () => {
  assertChat(await c2c("    /** 根据ID查询订单 */\n    §"), ["根据ID查询订单"]);
});

test(S2, "S2-12", "Javadoc + @Override before cursor → chat route, Javadoc in instruction", async () => {
  assertChat(await c2c("    /** Returns a readable name. */\n    @Override\n    §", { out: "public String toString() {\n        return \"x\";\n    }" }), [
    "Returns a readable name",
  ]);
});

test(S2, "S2-13", 'Javadoc + @PostMapping("/orders") → chat route, Javadoc in instruction', async () => {
  assertChat(await c2c('    /**\n     * Creates a new order.\n     */\n    @PostMapping("/orders")\n    §'), ["Creates a new order"]);
});

test(S2, "S2-14", "Javadoc + @Transactional → chat route", async () => {
  assertChat(await c2c("    /** Pays the order atomically. */\n    @Transactional\n    §"), ["Pays the order atomically"]);
});

test(S2, "S2-15", "Javadoc + @Test → chat route", async () => {
  assertChat(await c2c("    /** Saving an order assigns an id. */\n    @Test\n    §", { out: "void savesOrder() {\n        assert true;\n    }" }), [
    "Saving an order assigns an id",
  ]);
});

test(S2, "S2-16", 'Javadoc + stacked @Transactional + @PostMapping("/orders") → chat route', async () => {
  assertChat(await c2c('    /** Places an order. */\n    @Transactional\n    @PostMapping("/orders")\n    §'), ["Places an order"]);
});

test(S2, "S2-17", "// comment + @Override → chat route, comment in instruction", async () => {
  assertChat(await c2c("    // human readable name\n    @Override\n    §", { out: "public String toString() {\n        return \"x\";\n    }" }), [
    "human readable name",
  ]);
});

test(S2, "S2-18", 'Javadoc + @PostMapping → instruction carries the annotation "@PostMapping"', async () => {
  const r = await c2c('    /** Creates an order. */\n    @PostMapping("/orders")\n    §');
  assertChat(r, ["Creates an order", "@PostMapping"]);
});

test(S2, "S2-19", "CRLF multi-line Javadoc → chat route + instruction", async () => {
  assertChat(await c2c(JAVADOC_FIND + "    §", { crlf: true }), ["Finds an order by id"]);
});

test(S2, "S2-20", "sanity: commentToCode=false + Javadoc → native FIM route", async () => {
  const r = await c2c(JAVADOC_FIND + "    §", { settings: { commentToCode: false } });
  assert.strictEqual(r.url, "/beta/completions");
});

test(S2, "S2-21", "sanity: plain code line above blank line → native FIM route (no comment-to-code)", async () => {
  const r = await c2c("    private int count = 0;\n    §");
  assert.strictEqual(r.url, "/beta/completions");
});

test(S2, "S2-22", "// comment chat result splices with correct 8-space body indentation", async () => {
  const r = await c2c("    public Order get(Long id) {\n        // load the order\n        §\n    }", { out: "Order o = repo.load(id);\nreturn o;" });
  assertChat(r, ["load the order"]);
  const { lines } = mustSplice(r);
  assert.strictEqual(lines[7], "        Order o = repo.load(id);");
  assert.strictEqual(lines[8], "        return o;");
  assert.strictEqual(lines[9], "    }");
});

test(S2, "S2-23", "Javadoc on interface method → chat route", async () => {
  const src = "public interface OrderApi {\n    /**\n     * Lists all orders.\n     * @return orders\n     */\n    §\n}\n";
  assertChat(await c2c(src, { raw: true, out: "List<OrderDto> list();" }), ["Lists all orders"]);
});

test(S2, "S2-24", "tab-indented Javadoc → chat route", async () => {
  const src = "public class T {\n\t/**\n\t * Sums two ints.\n\t */\n\t§\n}\n";
  assertChat(await c2c(src, { raw: true, out: "int sum(int a, int b) {\n\t\treturn a + b;\n\t}" }), ["Sums two ints"]);
});

test(S2, "S2-25", "Javadoc + @Transactional keeps annotation in preceding and strips duplicate @Transactional from output", async () => {
  const r = await c2c("    /** Pays the order atomically. */\n    @Transactional\n    §", {
    out: "@Override\n    @Transactional(rollbackFor = Exception.class)\n    public OrderDto markPaid(Long orderId) {\n        return service.find(orderId);\n    }",
  });
  assertChat(r, ["Pays the order atomically", "@Transactional"]);
  const preCtx = r.content.match(/文件上下文\(光标前\):\n([\s\S]*?)\n\n任务（根据注释）:/)?.[1] || "";
  assertIncludes(preCtx, "@Transactional", "preceding context ");
  const { spliced } = mustSplice(r);
  assert.strictEqual((spliced.match(/@Transactional/g) || []).length, 1, `duplicate @Transactional in:\n${spliced}`);
  assertIncludes(spliced, "@Override");
  assertIncludes(spliced, "public OrderDto markPaid(Long orderId)");
});

// ════════════════════════════════════════════════════════════════════════════
// SUITE 3: VS Code Auto-Closed Bracket & Semicolon Overlap
// ════════════════════════════════════════════════════════════════════════════
const S3 = "Suite 3: Auto-Closed Bracket & Semicolon Overlap";
const S3_HEAD = "import java.util.*;\n\npublic class S3Case {\n    void run(OrderRepository repo, Logger log, long id, String val, List<String> items) {\n";
const S3_TAIL = "\n    }\n}\n";

const S3_CASES = [
  ["repo.findById(|);  + 'id);'", "        Order o = repo.findById(§);", "id);", "        Order o = repo.findById(id);"],
  ["repo.findById(|);  + 'id)'", "        Order o = repo.findById(§);", "id)", "        Order o = repo.findById(id);"],
  ["repo.findById(|);  + 'id' (control)", "        Order o = repo.findById(§);", "id", "        Order o = repo.findById(id);"],
  ["return repo.findById(|)  + 'id)'", "        return repo.findById(§)", "id)", "        return repo.findById(id)"],
  ['log.info("id={}", |);  + \'id);\'', '        log.info("id={}", §);', "id);", '        log.info("id={}", id);'],
  ['log.info("id={}", |);  + \'id)\'', '        log.info("id={}", §);', "id)", '        log.info("id={}", id);'],
  ['log.info("id={}", |);  + \'id\' (control)', '        log.info("id={}", §);', "id", '        log.info("id={}", id);'],
  ["new ArrayList<>(|);  + 'items);'", "        List<String> copy = new ArrayList<>(§);", "items);", "        List<String> copy = new ArrayList<>(items);"],
  ["new ArrayList<>(|);  + 'items)'", "        List<String> copy = new ArrayList<>(§);", "items)", "        List<String> copy = new ArrayList<>(items);"],
  ["new ArrayList<>(|);  + 'items' (control)", "        List<String> copy = new ArrayList<>(§);", "items", "        List<String> copy = new ArrayList<>(items);"],
  ['Map.of("a", "|");  + \'val");\'', '        Map<String, String> m = Map.of("a", "§");', 'val");', '        Map<String, String> m = Map.of("a", "val");'],
  ['Map.of("a", "|")  + \'val")\'', '        Map<String, String> m = Map.of("a", "§")', 'val")', '        Map<String, String> m = Map.of("a", "val")'],
  ['Map.of("a", "|");  + \'val"\'', '        Map<String, String> m = Map.of("a", "§");', 'val"', '        Map<String, String> m = Map.of("a", "val");'],
  ['Map.of("a", "|");  + \'val\' (control)', '        Map<String, String> m = Map.of("a", "§");', "val", '        Map<String, String> m = Map.of("a", "val");'],
  ["Optional.of(|).map(...)  + 'id)'", "        Optional<Long> o = Optional.of(§).map(x -> x + 1);", "id)", "        Optional<Long> o = Optional.of(id).map(x -> x + 1);"],
  ["Optional.of(|).map(...)  + 'id' (control)", "        Optional<Long> o = Optional.of(§).map(x -> x + 1);", "id", "        Optional<Long> o = Optional.of(id).map(x -> x + 1);"],
  ["if (|) {  + 'id > 0)'", "        if (§) {", "id > 0)", "        if (id > 0) {"],
  ["if (|) {  + 'id > 0) {'", "        if (§) {", "id > 0) {", "        if (id > 0) {"],
  ["items.add(|);  + 'val);'", "        items.add(§);", "val);", "        items.add(val);"],
  ['System.out.println("|");  + \'hello");\'', '        System.out.println("§");', 'hello");', '        System.out.println("hello");'],
  ["process(compute(|));  + 'id));'", "        process(compute(§));", "id));", "        process(compute(id));"],
  ['String.format("%s=%d", |);  + \'val, id);\'', '        String s = String.format("%s=%d", §);', "val, id);", '        String s = String.format("%s=%d", val, id);'],
  ["repo.findById(|);  + 'id).orElseThrow();'", "        Order o = repo.findById(§);", "id).orElseThrow();", "        Order o = repo.findById(id).orElseThrow();"],
  ["if (val == null) {|}  + 'return;}'", "        if (val == null) {§}", "return;}", "        if (val == null) {return;}"],
  ["new int[|];  + '10];'", "        int[] arr = new int[§];", "10];", "        int[] arr = new int[10];"],
];
S3_CASES.forEach(([label, line, out, expected], i) => {
  test(S3, `S3-${String(i + 1).padStart(2, "0")}`, label, async () => {
    const r = await complete(S3_HEAD + line + S3_TAIL, out, { name: "S3Case.java" });
    const { lines } = mustSplice(r);
    const got = lines[4];
    assert(!/\)\)\s*;?\s*$/.test(got) || /\)\)/.test(expected), `doubled ')' in spliced line: ${JSON.stringify(got)}`);
    assert(!/\);\s*\);/.test(got), `doubled ');' in spliced line: ${JSON.stringify(got)}`);
    assert(!/"";|""\)/.test(got), `doubled quote in spliced line: ${JSON.stringify(got)}`);
    assert.strictEqual(got, expected, "spliced Java line");
  });
});

test(S3, "S3-26", "multi-line sorted(|) Comparator strips trailing surplus ')'", async () => {
  const src =
    "import java.util.*;\n\npublic class S3Case26 {\n    void run(Map<String, Integer> m) {\n        m.entrySet().stream()\n            .sorted(§)\n            .toList();\n    }\n}\n";
  const out = "Map.Entry.<String, Integer>comparingByValue(Comparator.reverseOrder())\n                .thenComparing(Map.Entry.comparingByKey()))";
  const r = await complete(src, out, { name: "S3Case26.java" });
  const { spliced, lines } = mustSplice(r);
  assert(!lines[6].endsWith("))))"), `extra ')' in spliced line: ${JSON.stringify(lines[6])}`);
  assert(lines[6].endsWith(")))"), `expected balanced ')))' at end of .sorted(...), got ${JSON.stringify(lines[6])}`);
  assert.strictEqual((r.items[0].insertText.match(/\)+$/)[0] || "").length, 2, "surplus ')' stripped from multi-line completion");
  assertIncludes(spliced, ".thenComparing(Map.Entry.comparingByKey()))\n");
});

// ════════════════════════════════════════════════════════════════════════════
// SUITE 4: Java Early-Resolve & Fluent Chain Streaming (burst SSE: chunks immediately follow)
// ════════════════════════════════════════════════════════════════════════════
const S4 = "Suite 4: Java Early-Resolve & Fluent Chain Streaming";
const S4_CLASS = "public class OrderController {\n    private final OrderService service = null;\n\n    §\n}\n";
const S4_METHOD = (line) => `public class Flow {\n    void run(List<Integer> xs, List<String> names, Long id) {\n${line}\n    }\n}\n`;

async function streamCase(src, chunks, expected, opts = {}) {
  assert(chunks.length >= 10 || opts.allowShort, "stream case should use 10-20 chunks");
  const r = await complete(src, chunks, { burst: true, name: "Stream.java", ...opts });
  const { spliced } = mustSplice(r);
  for (const e of [].concat(expected)) assertIncludes(spliced, e, "early-resolve truncated stream; spliced ");
  return r;
}

test(S4, "S4-01", "generic signature: no cut right after '>>> ' (ResponseEntity<ApiResponse<List<OrderDto>>>)", async () => {
  await streamCase(
    S4_CLASS,
    ["public", " ", "ResponseEntity", "<", "ApiResponse", "<", "List", "<OrderDto>>> ", "getOrders", "()", " {", "\n", "        return", " ResponseEntity", ".ok", "(ApiResponse", ".of", "(service", ".list", "()));", "\n", "    }"],
    "    public ResponseEntity<ApiResponse<List<OrderDto>>> getOrders() {\n        return ResponseEntity.ok(ApiResponse.of(service.list()));\n    }\n}"
  );
});

test(S4, "S4-02", "generic signature: no cut after 'getOrders()' before the method body", async () => {
  await streamCase(
    S4_CLASS,
    ["public", " ResponseEntity", "<ApiResponse", "<List", "<OrderDto", ">>>", " getOrders", "()", " {", "\n", "        return", " ResponseEntity", ".ok", "(ApiResponse", ".of", "(service", ".list", "()));", "\n", "    }"],
    "    public ResponseEntity<ApiResponse<List<OrderDto>>> getOrders() {\n        return ResponseEntity.ok(ApiResponse.of(service.list()));\n    }\n}"
  );
});

test(S4, "S4-03", "Lombok builder: no cut after first .id(1L)", async () => {
  await streamCase(
    S4_METHOD("        §"),
    ["OrderDto", " dto", " =", " OrderDto", ".builder", "()", ".id", "(1L)", ".name", '("a")', ".build", "();"],
    '        OrderDto dto = OrderDto.builder().id(1L).name("a").build();'
  );
});

test(S4, "S4-04", "Lombok builder multi-line chain (+8 indent): no cut after .id(1L)", async () => {
  await streamCase(
    S4_METHOD("        §"),
    ["OrderDto", " dto", " = OrderDto", ".builder", "()", "\n                ", ".id", "(1L)", "\n                ", ".name", '("a")', "\n                ", ".build", "();"],
    ['                .name("a")', "                .build();"]
  );
});

test(S4, "S4-05", "stream().filter(x -> x > 0).map(Object::toString).toList(); not cut after filter(...)", async () => {
  await streamCase(
    S4_METHOD("        List<String> out = xs§"),
    [".stream", "()", ".filter", "(x", " ->", " x", " >", " 0)", ".map", "(Object", "::toString)", ".toList", "();"],
    "        List<String> out = xs.stream().filter(x -> x > 0).map(Object::toString).toList();"
  );
});

test(S4, "S4-06", "multi-line setters dto.setX(...);\\ndto.setY(...); keep all statements", async () => {
  await streamCase(
    S4_METHOD("        §"),
    ["dto", ".setId", "(1L", ");", "\n", "        dto", ".setName", '("a"', ");", "\n", "        dto", ".setPrice", "(BigDecimal", ".TEN", ");"],
    ['        dto.setName("a");', "        dto.setPrice(BigDecimal.TEN);"]
  );
});

test(S4, "S4-07", "control: Map<String, List<Integer>> declaration streams in full", async () => {
  await streamCase(
    S4_METHOD("        §"),
    ["Map", "<String", ",", " List", "<Integer", ">>", " map", " =", " new", " HashMap", "<>", "();"],
    "        Map<String, List<Integer>> map = new HashMap<>();"
  );
});

test(S4, "S4-08", "terminal ';' not dropped: return this.repository.findAll(Sort.by(\"id\"));", async () => {
  await streamCase(
    S4_METHOD("        §"),
    ["return", " this", ".repository", ".find", "All", "(Sort", ".by", '("id"', "))", ";"],
    '        return this.repository.findAll(Sort.by("id"));'
  );
});

test(S4, "S4-09", "control: Optional chain with lambda (unclosed parens until the end)", async () => {
  await streamCase(
    S4_METHOD("        return repo.findById(id)§"),
    [".map", "(Order", "::getId)", ".orElseThrow", "(()", " ->", " new", " NotFound", "Exception", "(id", "));"],
    "        return repo.findById(id).map(Order::getId).orElseThrow(() -> new NotFoundException(id));"
  );
});

test(S4, "S4-10", "if-block followed by return: not cut after closing '}'", async () => {
  await streamCase(
    S4_METHOD("        §"),
    ["if", " (x", " > 0)", " {", "\n", "            return", " x;", "\n", "        }", "\n", "        return", " 0;"],
    ["        if (x > 0) {\n            return x;\n        }", "        return 0;"]
  );
});

test(S4, "S4-11", "control: try-with-resources block streams in full", async () => {
  await streamCase(
    S4_METHOD("        §"),
    ["try", " (var", " in", " = Files", ".newInputStream", "(p))", " {", "\n", "            return", " in.readAllBytes();", "\n", "        }"],
    "        try (var in = Files.newInputStream(p)) {\n            return in.readAllBytes();\n        }"
  );
});

test(S4, "S4-12", "StringBuilder fluent chain not cut before .toString();", async () => {
  await streamCase(
    S4_METHOD("        String s = §"),
    ["new", " StringBuilder", "()", ".append", '("a")', ".append", "(1)", ".append", "('c')", ".toString", "();"],
    "        String s = new StringBuilder().append(\"a\").append(1).append('c').toString();"
  );
});

test(S4, "S4-13", "CompletableFuture multi-line chain not cut after .thenApply(...)", async () => {
  await streamCase(
    S4_METHOD("        §"),
    ["CompletableFuture", ".supplyAsync", "(() -> load", "(id))", "\n                ", ".thenApply", "(this", "::map)", "\n                ", ".thenAccept", "(out", "::add);"],
    ["                .thenApply(this::map)", "                .thenAccept(out::add);"]
  );
});

test(S4, "S4-14", '@GetMapping("/orders") method: not cut after signature list()', async () => {
  await streamCase(
    S4_CLASS,
    ["@GetMapping", '("/orders")', "\n", "    public", " List", "<OrderDto>", " list", "()", " {", "\n", "        return", " service", ".list", "();", "\n", "    }"],
    '    @GetMapping("/orders")\n    public List<OrderDto> list() {\n        return service.list();\n    }'
  );
});

test(S4, "S4-15", "single-line mode: stream().map(...).collect(Collectors.toList()); not cut after map(...)", async () => {
  await streamCase(
    S4_METHOD("        List<String> r = names§"),
    [".stream", "()", ".map", "(String", "::trim", ")", ".collect", "(Collectors", ".toList", "());"],
    "        List<String> r = names.stream().map(String::trim).collect(Collectors.toList());",
    { settings: { multiLine: false } }
  );
});

test(S4, "S4-16", "generic method <T extends Comparable<T>> T max(List<T> xs): body kept", async () => {
  await streamCase(
    S4_CLASS,
    ["public", " <T", " extends", " Comparable", "<T>> ", "T", " max", "(List<T> xs)", " {", "\n", "        return", " Collections.max(xs);", "\n", "    }"],
    "    public <T extends Comparable<T>> T max(List<T> xs) {\n        return Collections.max(xs);\n    }"
  );
});

test(S4, "S4-17", "Optional chain: .map(String::trim).filter(...).orElse(\"N/A\") not cut after .map(...)", async () => {
  await streamCase(
    S4_METHOD("        String name = names.isEmpty() ? null : names.get(0);\n        return Optional.ofNullable(name)§"),
    [".map", "(String", "::trim", ")", ".filter", "(s", " ->", " !s.isEmpty", "())", ".orElse", '("N/A"', ");"],
    '        return Optional.ofNullable(name).map(String::trim).filter(s -> !s.isEmpty()).orElse("N/A");'
  );
});

test(S4, "S4-18", "Builder sibling methods separated by \\n\\n are not cut by client early-exit", async () => {
  const src =
    "public class Customer {\n    public static final class Builder {\n        private String name;\n        private String email;\n\n        §\n    }\n}\n";
  const chunks = [
    "public", " Builder", " name(String", " name)", " {\n",
    "            this.name = name;\n",
    "            return this;\n",
    "        }",
    "\n\n",
    "        public", " Builder", " email(String", " email)", " {\n",
    "            this.email = email;\n",
    "            return this;\n",
    "        }",
    "\n\n",
    "        public", " Customer", " build()", " {\n",
    "            return new Customer();\n",
    "        }",
  ];
  await streamCase(src, chunks, ["public Builder name(", "public Builder email(", "public Customer build("]);
});

// ════════════════════════════════════════════════════════════════════════════
// SUITE 5: Java Formatting, Annotations, Modern Syntax & CRLF
// ════════════════════════════════════════════════════════════════════════════
const S5 = "Suite 5: Java Formatting, Modern Syntax & CRLF";

async function fmtCase(src, out, expectLines, opts = {}) {
  const r = await complete(src, out, { name: "Fmt.java", ...opts });
  const { lines, spliced } = mustSplice(r);
  for (const [idx, exp] of Object.entries(expectLines)) {
    assert.strictEqual(
      lines[idx],
      exp,
      `line ${idx} mismatch: got ${JSON.stringify(lines[idx])}, expected ${JSON.stringify(exp)}\n${spliced}`
    );
  }
  for (const l of lines) assert(!l.includes("\r"), `stray \\r in spliced line ${JSON.stringify(l)}`);
  return r;
}

test(S5, "S5-01", "line-end after @Override: method goes to the NEXT line", async () => {
  await fmtCase("public class F {\n    private String name;\n\n    @Override§\n}\n", "public String toString() {\n        return name;\n    }", {
    3: "    @Override",
    4: "    public String toString() {",
    5: "        return name;",
    6: "    }",
    7: "}",
  });
});

test(S5, "S5-02", "line-end after @Test: test method goes to the NEXT line", async () => {
  await fmtCase("class FTest {\n    @Test§\n}\n", "void savesOrder() {\n        assertTrue(true);\n    }", {
    1: "    @Test",
    2: "    void savesOrder() {",
    3: "        assertTrue(true);",
  });
});

test(S5, "S5-03", "line-end after '{': statement goes to next line with +4 indent", async () => {
  await fmtCase("public class F {\n    public void run() {§\n    }\n}\n", 'System.out.println("x");', {
    1: "    public void run() {",
    2: '        System.out.println("x");',
    3: "    }",
  });
});

test(S5, "S5-04", "line-end after ';': next statement on next line at same indent", async () => {
  await fmtCase("public class F {\n    void run() {\n        int a = 1;§\n    }\n}\n", "int b = 2;", {
    2: "        int a = 1;",
    3: "        int b = 2;",
  });
});

test(S5, "S5-05", "control: line-end after '{' + model output with leading newline", async () => {
  await fmtCase("public class F {\n    int f() {§\n    }\n}\n", "\n        return 1;", { 1: "    int f() {", 2: "        return 1;", 3: "    }" });
});

test(S5, "S5-06", "control: line-end after '{' + indented output without newline gets a newline", async () => {
  await fmtCase("public class F {\n    int f() {§\n    }\n}\n", "        return 1;", { 1: "    int f() {", 2: "        return 1;", 3: "    }" });
});

test(S5, "S5-07", "fluent chain +8 indent after items.stream() preserved", async () => {
  await fmtCase(
    "public class F {\n    List<String> f(List<String> items) {\n        List<String> r = items.stream()§\n        return r;\n    }\n}\n",
    "\n                .filter(Objects::nonNull)\n                .toList();",
    { 2: "        List<String> r = items.stream()", 3: "                .filter(Objects::nonNull)", 4: "                .toList();", 5: "        return r;" }
  );
});

test(S5, "S5-08", "fluent chain continuation on blank 16-space line keeps +8 indent", async () => {
  await fmtCase(
    "public class F {\n    List<String> f(List<String> items) {\n        return items.stream()\n                .filter(x -> x != null)\n                §\n    }\n}\n",
    ".map(String::trim)\n                .toList();",
    { 4: "                .map(String::trim)", 5: "                .toList();", 6: "    }" }
  );
});

test(S5, "S5-09", "Java 21 switch arrow: line-end after 'case 1 ->'", async () => {
  await fmtCase(
    'public class Sw {\n    String name(int n) {\n        return switch (n) {\n            case 1 ->§\n            default -> "other";\n        };\n    }\n}\n',
    ' "one";',
    { 3: '            case 1 -> "one";', 4: '            default -> "other";' }
  );
});

test(S5, "S5-10", "Java 21 switch arrow arms on blank 12-space line", async () => {
  await fmtCase(
    'public class Sw {\n    String name(int n) {\n        return switch (n) {\n            case 1 -> "one";\n            §\n        };\n    }\n}\n',
    'case 2 -> "two";\n            default -> "other";',
    { 4: '            case 2 -> "two";', 5: '            default -> "other";', 6: "        };" }
  );
});

test(S5, "S5-11", "switch arrow block arm: line-end after 'case 3 -> {' goes to next line +4", async () => {
  await fmtCase(
    "public class Sw {\n    void act(int n) {\n        switch (n) {\n            case 3 -> {§\n            }\n            default -> {}\n        }\n    }\n}\n",
    'log("three");',
    { 3: "            case 3 -> {", 4: '                log("three");', 5: "            }" }
  );
});

test(S5, "S5-12", "record compact constructor on blank 4-space line", async () => {
  await fmtCase("public record Point(int x, int y) {\n    §\n}\n", 'public Point {\n        if (x < 0) throw new IllegalArgumentException("x");\n    }', {
    1: "    public Point {",
    2: '        if (x < 0) throw new IllegalArgumentException("x");',
    3: "    }",
    4: "}",
  });
});

test(S5, "S5-13", "record: line-end after 'record Point(...) {' → member on next line", async () => {
  await fmtCase("public record Point(int x, int y) {§\n}\n", "public Point {\n        if (x < 0) throw new IllegalArgumentException();\n    }", {
    0: "public record Point(int x, int y) {",
    1: "    public Point {",
  });
});

test(S5, "S5-14", "try-with-resources: line-end after '{' → body on next line +4", async () => {
  await fmtCase(
    "public class F {\n    byte[] read(Path p) throws IOException {\n        try (var in = Files.newInputStream(p)) {§\n        }\n    }\n}\n",
    "return in.readAllBytes();",
    { 2: "        try (var in = Files.newInputStream(p)) {", 3: "            return in.readAllBytes();", 4: "        }" }
  );
});

test(S5, "S5-15", 'text block: line-end after """ opener', async () => {
  await fmtCase(
    'public class F {\n    String q() {\n        String s = """§\n        return s;\n    }\n}\n',
    '\n            SELECT * FROM orders\n            """;',
    { 2: '        String s = """', 3: "            SELECT * FROM orders", 4: '            """;', 5: "        return s;" }
  );
});

test(S5, "S5-16", "text block: continuation on blank 12-space line inside block", async () => {
  await fmtCase(
    'public class F {\n    String q() {\n        String s = """\n            SELECT * FROM orders\n            §\n        return s;\n    }\n}\n',
    'WHERE id = ?\n            """;',
    { 4: "            WHERE id = ?", 5: '            """;', 6: "        return s;" }
  );
});

test(S5, "S5-17", "CRLF .java: multi-line completion on blank line, no stray \\r", async () => {
  await fmtCase("public class C {\n    public int f() {\n        §\n    }\n}\n", "int a = 1;\nreturn a;", { 2: "        int a = 1;", 3: "        return a;", 4: "    }" }, { crlf: true });
});

test(S5, "S5-18", "CRLF .java: line-end after '{' → body on next line", async () => {
  await fmtCase("public class C {\n    public int f() {§\n    }\n}\n", "return 1;", { 1: "    public int f() {", 2: "        return 1;", 3: "    }" }, { crlf: true });
});

test(S5, "S5-19", "CRLF .java: fluent chain continuation preserved", async () => {
  await fmtCase(
    "public class C {\n    List<String> f(List<String> items) {\n        return items.stream()§\n    }\n}\n",
    "\n                .map(String::trim)\n                .toList();",
    { 2: "        return items.stream()", 3: "                .map(String::trim)", 4: "                .toList();", 5: "    }" },
    { crlf: true }
  );
});

test(S5, "S5-20", "tab-indented .java: line-end after '{' → body on next line with 2 tabs", async () => {
  await fmtCase("public class T {\n\tpublic int f() {§\n\t}\n}\n", "return 1;", { 1: "\tpublic int f() {", 2: "\t\treturn 1;", 3: "\t}" });
});

test(S5, "S5-21", "pattern-matching instanceof: line-end after '{' → body on next line", async () => {
  await fmtCase(
    "public class F {\n    int len(Object o) {\n        if (o instanceof String s) {§\n        }\n        return 0;\n    }\n}\n",
    "return s.length();",
    { 2: "        if (o instanceof String s) {", 3: "            return s.length();", 4: "        }" }
  );
});

test(S5, "S5-22", "control: line-end after @Override + output with leading newline", async () => {
  await fmtCase("public class F {\n    @Override§\n}\n", "\n    public int hashCode() {\n        return 1;\n    }", {
    1: "    @Override",
    2: "    public int hashCode() {",
    3: "        return 1;",
    4: "    }",
  });
});

// --- nextEdit on Java classes ---
async function runNextEdit(doc, cursorPos, pred, wrap) {
  await clearProviderState();
  resetSettings();
  resetServer();
  const payload = wrap ? wrap(JSON.stringify(pred)) : JSON.stringify(pred);
  enqueueHandlers(makeSSEHandler([payload], { mode: "chat" }));
  mockVscode.window.activeTextEditor = {
    document: doc,
    selection: new Selection(cursorPos, cursorPos),
    revealRange() {},
    edit: async () => true,
  };
  await commandHandlers["dsAutocomplete.nextEdit"]();
  const active = mockVscode.window.activeTextEditor.selection.active;
  const items = await capturedProvider.provideInlineCompletionItems(doc, active, autoCtx, makeCancelToken());
  mockVscode.window.activeTextEditor = null;
  return { active, items: items || [] };
}
const CALC_JAVA = "public class Calc {\n    private int total = 0;\n\n    public int sum(int[] xs) {\n        for (int x : xs) total += x;\n        return 0;\n    }\n}\n";

test(S5, "S5-23", "nextEdit: Java CRLF exact single-line jump + range replacement", async () => {
  const doc = new FakeDocument(CALC_JAVA.replace(/\n/g, "\r\n"), "java", "Calc.java");
  const { active, items } = await runNextEdit(doc, new Position(6, 0), { old: "return 0;", new: "return total;", reason: "r" });
  assert.strictEqual(active.line, 5);
  assert.strictEqual(active.character, 17);
  assert.strictEqual(items.length, 1, "nextEdit item not served");
  const { lines } = spliceCompletion(doc, active, items[0]);
  assert.strictEqual(lines[5], "        return total;");
});

test(S5, "S5-24", "nextEdit: Java CRLF multi-line fuzzy (indent-stripped old) picks occurrence nearest cursor", async () => {
  const src =
    "public class Two {\n    void a() {\n        int a = 1;\n        int b = 2;\n    }\n\n    void b() {\n        int a = 1;\n        int b = 2;\n        log(a + b);\n    }\n}\n";
  const doc = new FakeDocument(src.replace(/\n/g, "\r\n"), "java", "Two.java");
  const { active, items } = await runNextEdit(doc, new Position(9, 8), {
    old: "int a = 1;\nint b = 2;",
    new: "        int a = 10;\n        int b = 20;",
    reason: "r",
  });
  assert.strictEqual(active.line, 8, `expected nearest occurrence ending on line 8, got ${active.line}`);
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].range.start.line, 7);
});

function bigJavaForNextEdit() {
  const pad1 = "    // filler 0123456789012345678901234567\n".repeat(1000);
  const pad2 = "    // filler 0123456789012345678901234567\n".repeat(1000);
  const head = "public class Huge {\n";
  const target = "    int target = 0;\n";
  return { text: head + pad1 + target + pad2 + "}\n", targetOff: head.length + pad1.length, targetLen: "    int target = 0;".length };
}

test(S5, "S5-25", "nextEdit: >60k LF Java class rebases offsets accurately", async () => {
  const b = bigJavaForNextEdit();
  const doc = new FakeDocument(b.text, "java", "Huge.java");
  assert(doc.text.length > 60000);
  const { active } = await runNextEdit(doc, doc.positionAt(b.targetOff + 12000), { old: "int target = 0;", new: "int target = 42;", reason: "r" });
  const exp = doc.positionAt(b.targetOff + b.targetLen);
  assert.strictEqual(active.line, exp.line);
  assert.strictEqual(active.character, exp.character);
});

test(S5, "S5-26", "nextEdit: >60k CRLF Java class rebases offsets accurately", async () => {
  const b = bigJavaForNextEdit();
  const text = b.text.replace(/\n/g, "\r\n");
  const doc = new FakeDocument(text, "java", "HugeCrlf.java");
  const tOff = text.indexOf("    int target = 0;");
  const { active } = await runNextEdit(doc, doc.positionAt(tOff + 12000), { old: "int target = 0;", new: "int target = 42;", reason: "r" });
  const exp = doc.positionAt(tOff + b.targetLen);
  assert.strictEqual(active.line, exp.line);
  assert.strictEqual(active.character, exp.character);
});

test(S5, "S5-27", "nextEdit: Java prediction wrapped in ```json fences still located", async () => {
  const doc = new FakeDocument(CALC_JAVA, "java", "CalcFence.java");
  const { active, items } = await runNextEdit(doc, new Position(6, 0), { old: "private int total = 0;", new: "private long total = 0;", reason: "r" }, (j) => "```json\n" + j + "\n```");
  assert.strictEqual(active.line, 1);
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].insertText, "private long total = 0;");
});

test(S5, "S5-28", 'text block: line-end after """ without leading \\n moves content to next line', async () => {
  await fmtCase(
    'public class F {\n    String q() {\n        String s = """§\n        return s;\n    }\n}\n',
    'SELECT * FROM orders\n            """;',
    { 2: '        String s = """', 3: "            SELECT * FROM orders", 4: '            """;', 5: "        return s;" }
  );
});

test(S5, "S5-29", "fluent chain: blank 8-space line under stream() preserves +8 (16-space) continuation indent", async () => {
  await fmtCase(
    "public class F {\n    List<String> f(List<String> items) {\n        return items.stream()\n        §\n    }\n}\n",
    "                .filter(Objects::nonNull)\n                .toList();",
    { 2: "        return items.stream()", 3: "                .filter(Objects::nonNull)", 4: "                .toList();", 5: "    }" }
  );
});

test(S5, "S5-30", "fluent chain after trailing '.' strips duplicate leading '.' (no '..map')", async () => {
  await fmtCase(
    "public class F {\n    List<Long> ids(List<Order> orders) {\n        return orders.stream()\n            .§\n    }\n}\n",
    ".map(Order::id)\n            .toList();",
    { 3: "            .map(Order::id)", 4: "            .toList();", 5: "    }" }
  );
});

// ════════════════════════════════════════════════════════════════════════════
// SUITE 6: Batch javac Compilation Verification
// ════════════════════════════════════════════════════════════════════════════
const S6 = "Suite 6: Batch javac Compilation Verification";

const J_CASES = [
  { id: "S6-01", cls: "J01Sum", label: "return statement in method body", src: "class J01Sum {\n    int sum(int a, int b) {\n        §\n    }\n}\n", out: "return a + b;" },
  {
    id: "S6-02", cls: "J02Find", label: "auto-closed find(|); + 'id);'",
    src: "import java.util.Optional;\nclass J02Find {\n    Optional<String> find(long id) { return Optional.empty(); }\n    void run(long id) {\n        Optional<String> o = find(§);\n    }\n}\n",
    out: "id);",
  },
  {
    id: "S6-03", cls: "J03Format", label: 'auto-closed String.format("%s", |); + \'name);\'',
    src: 'class J03Format {\n    String f(String name) {\n        String s = String.format("%s", §);\n        return s;\n    }\n}\n',
    out: "name);",
  },
  {
    id: "S6-04", cls: "J04Copy", label: "auto-closed new ArrayList<>(|); + 'items);'",
    src: "class J04Copy {\n    java.util.List<String> f(java.util.List<String> items) {\n        java.util.List<String> copy = new java.util.ArrayList<>(§);\n        return copy;\n    }\n}\n",
    out: "items);",
  },
  {
    id: "S6-05", cls: "J05Map", label: 'auto-closed Map.of("a", "|"); + \'val");\'',
    src: 'class J05Map {\n    java.util.Map<String, String> f() {\n        java.util.Map<String, String> m = java.util.Map.of("a", "§");\n        return m;\n    }\n}\n',
    out: 'val");',
  },
  {
    id: "S6-06", cls: "J06Name", label: "line-end after @Override + method",
    src: "class J06Base { void step() {} }\nclass J06Name extends J06Base {\n    @Override§\n}\n",
    out: "void step() {}",
  },
  { id: "S6-07", cls: "J07Brace", label: "line-end after '{' + statement", src: "class J07Brace {\n    int f() {§\n    }\n}\n", out: "return 1;" },
  { id: "S6-08", cls: "J08Semi", label: "line-end after ';' + statement", src: "class J08Semi {\n    int f() {\n        int a = 1;§\n        return a;\n    }\n}\n", out: "int b = a + 1;" },
  {
    id: "S6-09", cls: "J09Generic", label: "early-resolve generic signature stream keeps method body", burst: true,
    src: "class J09Generic {\n    §\n}\n",
    out: ["public", " static", " java", ".util", ".List", "<String", ">", " names", "()", " {", "\n", "        return", ' java.util.List.of("a");', "\n", "    }"],
  },
  {
    id: "S6-10", cls: "J10Builder", label: "early-resolve StringBuilder chain keeps ';'", burst: true,
    src: "class J10Builder {\n    String f() {\n        String s = §\n        return s;\n    }\n}\n",
    out: ["new", " StringBuilder", "()", ".append", '("a")', ".append", "(1)", ".append", "('c')", ".toString", "();"],
  },
  {
    id: "S6-11", cls: "J11Stream", label: "early-resolve stream chain keeps .toList();", burst: true,
    src: "class J11Stream {\n    java.util.List<String> f(java.util.List<Integer> xs) {\n        java.util.List<String> out = xs§\n        return out;\n    }\n}\n",
    out: [".stream", "()", ".filter", "(x", " ->", " x", " >", " 0)", ".map", "(String", "::valueOf)", ".toList", "();"],
  },
  {
    id: "S6-12", cls: "J12Setters", label: "multi-line setters + return stream", burst: true,
    src: "class J12Setters {\n    static class Dto { long id; String name; java.math.BigDecimal price;\n        void setId(long v) { id = v; } void setName(String v) { name = v; } void setPrice(java.math.BigDecimal v) { price = v; } }\n    Dto fill() {\n        Dto dto = new Dto();\n        §\n    }\n}\n",
    out: ["dto", ".setId", "(1L", ");", "\n", "        dto", ".setName", '("a"', ");", "\n", "        return", " dto", ";"],
  },
  {
    id: "S6-13", cls: "J13Switch", label: "Java 21 switch arrow arms",
    src: 'class J13Switch {\n    String name(int n) {\n        return switch (n) {\n            case 1 -> "one";\n            §\n        };\n    }\n}\n',
    out: 'case 2 -> "two";\n            default -> "other";',
  },
  {
    id: "S6-14", cls: "J14Point", label: "record compact constructor",
    src: "record J14Point(int x, int y) {\n    §\n}\n",
    out: 'J14Point {\n        if (x < 0) throw new IllegalArgumentException("x");\n    }',
  },
  {
    id: "S6-15", cls: "J15Twr", label: "try-with-resources body",
    src: "import java.io.*;\nclass J15Twr {\n    String read(String p) throws IOException {\n        try (BufferedReader r = new BufferedReader(new StringReader(p))) {\n            §\n        }\n    }\n}\n",
    out: "return r.readLine();",
  },
  {
    id: "S6-16", cls: "J16Text", label: "text block completion",
    src: 'class J16Text {\n    String q() {\n        String s = """§\n        return s;\n    }\n}\n',
    out: '\n            SELECT 1\n            """;',
  },
  {
    id: "S6-17", cls: "J17Javadoc", label: "Javadoc comment-to-code method", burst: true, settings: { commentToCode: true },
    src: "class J17Javadoc {\n    /**\n     * Returns the larger of two ints.\n     * @param a first\n     * @param b second\n     * @return max\n     */\n    §\n}\n",
    out: ["public", " int", " max", "(int", " a,", " int", " b)", " {", "\n", "        return", " a > b ? a : b;", "\n", "    }"],
  },
  {
    id: "S6-18", cls: "J18Crlf", label: "CRLF file multi-line completion", crlf: true,
    src: "class J18Crlf {\n    int f() {\n        §\n    }\n}\n",
    out: "int a = 1;\nreturn a;",
  },
  {
    id: "S6-19", cls: "J19If", label: "auto-closed if (|) { + 'x > 0)'",
    src: "class J19If {\n    int f(int x) {\n        if (§) {\n            return 1;\n        }\n        return 0;\n    }\n}\n",
    out: "x > 0)",
  },
  {
    id: "S6-20", cls: "J20Opt", label: "auto-closed Optional.of(|).map(...) + 'id)'",
    src: "class J20Opt {\n    java.util.Optional<String> f(Integer id) {\n        java.util.Optional<String> o = java.util.Optional.of(§).map(String::valueOf);\n        return o;\n    }\n}\n",
    out: "id)",
  },
  {
    id: "S6-21", cls: "J21Print", label: 'auto-closed println("|"); + \'hello");\'',
    src: 'class J21Print {\n    void f() {\n        System.out.println("§");\n    }\n}\n',
    out: 'hello");',
  },
  {
    id: "S6-22", cls: "J22Deprecated", label: "line-end after @Deprecated + method",
    src: "class J22Deprecated {\n    @Deprecated§\n}\n",
    out: "void old() {}",
  },
];

const batch = { ran: false, tmp: null, results: {}, exit: null, output: "", error: null, cleaned: false };

async function runBatch() {
  if (batch.ran) return;
  batch.ran = true;
  batch.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ds-java-suite-"));
  const files = [];
  try {
    for (const c of J_CASES) {
      const res = { spliceErr: null, file: `${c.cls}.java`, source: "", errors: [] };
      try {
        const r = await complete(c.src, c.out, { name: res.file, burst: !!c.burst, crlf: !!c.crlf, settings: c.settings || {} });
        if (r.sp) res.source = r.sp.spliced;
        else {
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
        return `${e}  ⟶  ${JSON.stringify(srcLines[n - 1])}`;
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
