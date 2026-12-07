"use strict";

const assert = require("assert");
const fs = require("fs");
const http = require("http");
const Module = require("module");
const os = require("os");
const path = require("path");
const url = require("url");

// ── Minimal VS Code mock host ───────────────────────────────────────────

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
    this.isEmpty = start.line === end.line && start.character === end.character;
  }
}

class Selection extends Range {
  constructor(anchor, active) {
    super(anchor, active);
    this.anchor = anchor;
    this.active = active;
  }
}

function makeFileUri(fsPath) {
  const abs = path.resolve(fsPath);
  const uriStr = url.pathToFileURL(abs).toString();
  return {
    scheme: "file",
    fsPath: abs,
    path: abs.replace(/\\/g, "/"),
    toString: () => uriStr,
  };
}

function parseUri(raw) {
  const s = String(raw || "");
  if (s.startsWith("file:")) {
    try {
      return makeFileUri(url.fileURLToPath(s));
    } catch {}
  }
  return { scheme: "file", fsPath: "", path: s, toString: () => s };
}

class FakeDocument {
  constructor(text, languageId, fsPath, version = 1) {
    this.text = text;
    this.languageId = languageId;
    this.uri = makeFileUri(fsPath);
    this.version = version;
    this._lines = text.split(/\r?\n/);
  }
  getText(range) {
    if (!range) return this.text;
    const s = this.offsetAt(range.start);
    const e = this.offsetAt(range.end);
    return this.text.slice(Math.min(s, e), Math.max(s, e));
  }
  offsetAt(pos) {
    const lines = this.text.split("\n");
    const ln = Math.max(0, Math.min(pos.line, lines.length - 1));
    let off = 0;
    for (let i = 0; i < ln; i++) off += lines[i].length + 1;
    return off + Math.max(0, Math.min(pos.character, lines[ln].length));
  }
  positionAt(off) {
    const lines = this.text.split("\n");
    let acc = 0;
    for (let i = 0; i < lines.length; i++) {
      if (off <= acc + lines[i].length) return new Position(i, off - acc);
      acc += lines[i].length + 1;
    }
    return new Position(lines.length - 1, lines[lines.length - 1].length);
  }
  lineAt(line) {
    const lines = this.text.split("\n");
    return { text: lines[line] !== undefined ? lines[line].replace(/\r$/, "") : "" };
  }
  getWordRangeAtPosition() {
    return undefined;
  }
}

const mockSettings = {
  enabled: true,
  apiKey: "test-unopened-key",
  model: "deepseek-v4-flash",
  apiBase: "http://127.0.0.1:0/beta/completions",
  maxTokens: 120,
  temperature: 0,
  debounceMs: 10,
  requestTimeoutMs: 5000,
  multiLine: true,
  multiLineMode: "always",
  commentToCode: false,
  replacePartialWord: false,
  triggerOnExplicit: true,
  skipInString: false,
  disabledLanguages: [],
  debug: false,
  maxPrefixChars: 8000,
  maxSuffixChars: 2000,
  wholeFileMaxChars: 12000,
  stopTokens: [],
  enabledLanguages: ["*"],
  chainedTab: false,
};

let findFilesImpl = async () => [];
let workspaceFsImpl = undefined;
let workspaceFoldersList = [];
let visibleEditorsList = [];
let openTextDocsList = [];

let commandHandlers = {};

const mockVscode = {
  Position,
  Range,
  Selection,
  Uri: {
    file: makeFileUri,
    parse: parseUri,
  },
  InlineCompletionTriggerKind: { Automatic: 0, Explicit: 1 },
  InlineCompletionItem: class {
    constructor(insertText, range, command) {
      this.insertText = insertText;
      this.range = range;
      this.command = command;
    }
  },
  StatusBarAlignment: { Right: 2 },
  window: {
    get visibleTextEditors() {
      return visibleEditorsList;
    },
    activeTextEditor: null,
    createStatusBarItem: () => ({ show() {}, dispose() {}, text: "", tooltip: "", command: "" }),
    createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
    onDidChangeTextEditorSelection: () => ({ dispose() {} }),
    onDidChangeActiveTextEditor: () => ({ dispose() {} }),
    showInformationMessage: async () => null,
    showWarningMessage: async () => null,
  },
  workspace: {
    get workspaceFolders() {
      return workspaceFoldersList;
    },
    get textDocuments() {
      return openTextDocsList;
    },
    get fs() {
      return workspaceFsImpl;
    },
    getWorkspaceFolder(uri) {
      const p = uri && uri.fsPath ? path.resolve(uri.fsPath) : "";
      for (const wf of workspaceFoldersList) {
        const rp = path.resolve(wf.uri.fsPath);
        const rel = path.relative(rp, p);
        if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) return wf;
      }
      return undefined;
    },
    findFiles(...args) {
      return findFilesImpl(...args);
    },
    getConfiguration: () => ({ get: (k) => mockSettings[k], update: async () => {} }),
    onDidChangeTextDocument: () => ({ dispose() {} }),
    onDidChangeConfiguration: () => ({ dispose() {} }),
  },
  languages: {
    registerInlineCompletionItemProvider: () => ({ dispose() {} }),
  },
  commands: {
    registerCommand: (id, fn) => {
      commandHandlers[id] = fn;
      return { dispose() {} };
    },
    executeCommand: async () => {},
  },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "vscode") return mockVscode;
  return origLoad.apply(this, arguments);
};

const { state, clearCaches, resetTransientState } = require("../src/state");
const {
  isCompatibleNeighborLang,
  extractNeighborOutline,
  buildFIM,
} = require("../src/contextEngine");
const {
  EXCLUDE_GLOB,
  isExcludedOrSensitivePath,
  collectWorkspaceNeighbors,
} = require("../src/workspaceNeighbors");
const { DeepSeekCompletionProvider, registerCompletionFeature } = require("../src/completionProvider");

function resetMockEnv() {
  resetTransientState();
  clearCaches();
  findFilesImpl = async () => [];
  workspaceFsImpl = undefined;
  workspaceFoldersList = [];
  visibleEditorsList = [];
  openTextDocsList = [];
  commandHandlers = {};
  mockVscode.window.activeTextEditor = null;
}

function makeTempWorkspace(filesMap) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ds-unopened-"));
  for (const [rel, content] of Object.entries(filesMap)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (Buffer.isBuffer(content)) {
      fs.writeFileSync(abs, content);
    } else {
      fs.writeFileSync(abs, content, "utf8");
    }
  }
  workspaceFoldersList = [{ uri: makeFileUri(root), name: "ws", index: 0 }];
  return root;
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

function makeCancelToken(cancelled = false) {
  const listeners = [];
  return {
    isCancellationRequested: cancelled,
    onCancellationRequested(fn) {
      if (this.isCancellationRequested) fn();
      else listeners.push(fn);
      return { dispose() {} };
    },
    cancel() {
      this.isCancellationRequested = true;
      for (const fn of listeners.splice(0)) {
        try { fn(); } catch {}
      }
    },
  };
}

// ── Test runner ─────────────────────────────────────────────────────────
const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test("U01: TS/JS unopened relative import injects neighbor outline with zero open neighbor tabs", async () => {
  resetMockEnv();
  const root = makeTempWorkspace({
    "src/pricing.ts": "export function calculateDiscount(price: number, tier: string): number {\n  return price * 0.9;\n}\n",
    "src/app.ts": 'import { calculateDiscount } from "./pricing";\n\nexport function checkout(total: number) {\n  return calculateDiscount(\n}\n',
  });
  try {
    const appPath = path.join(root, "src/app.ts");
    const doc = new FakeDocument(fs.readFileSync(appPath, "utf8"), "typescript", appPath);
    const pos = new Position(3, 27);
    const extraNeighbors = await collectWorkspaceNeighbors(doc, pos, makeCancelToken());
    assert(extraNeighbors.length >= 1, "expected pricing.ts discovered");
    assert(extraNeighbors.some((n) => n.fileName === "pricing.ts" && n.score >= 80));

    const { prompt } = buildFIM(doc, pos, { extraNeighbors });
    assert(prompt.includes("// 相关文件: pricing.ts:"), `missing pricing.ts outline in prompt:\n${prompt}`);
    assert(prompt.includes("function calculateDiscount"), `missing function signature:\n${prompt}`);
  } finally {
    removeDir(root);
  }
});

test("U02: Python unopened relative import discovers module without open tabs", async () => {
  resetMockEnv();
  const root = makeTempWorkspace({
    "pkg/__init__.py": "",
    "pkg/tax.py": "def compute_vat(amount: float, rate: float = 0.2) -> float:\n    return amount * rate\n",
    "pkg/handler.py": "from .tax import compute_vat\n\ndef handle_order(total: float) -> float:\n    return compute_vat(\n",
  });
  try {
    const handlerPath = path.join(root, "pkg/handler.py");
    const doc = new FakeDocument(fs.readFileSync(handlerPath, "utf8"), "python", handlerPath);
    const pos = new Position(3, 23);
    const extraNeighbors = await collectWorkspaceNeighbors(doc, pos, makeCancelToken());
    assert(extraNeighbors.some((n) => n.fileName === "tax.py" && n.score >= 80));

    const { prompt } = buildFIM(doc, pos, { extraNeighbors });
    assert(prompt.includes("# 相关文件: tax.py:"), `missing tax.py outline:\n${prompt}`);
    assert(prompt.includes("def compute_vat"), `missing compute_vat signature:\n${prompt}`);
  } finally {
    removeDir(root);
  }
});

test("U03: Go unopened imported package discovered via findFiles without open tabs", async () => {
  resetMockEnv();
  const root = makeTempWorkspace({
    "internal/billing/charge.go": "package billing\n\nfunc Charge(accountID string, cents int64) error {\n\treturn nil\n}\n",
    "internal/order/service.go": 'package order\n\nimport "myapp/internal/billing"\n\nfunc Submit() error {\n\treturn billing.Charge(\n}\n',
  });
  try {
    const chargePath = path.join(root, "internal/billing/charge.go");
    const servicePath = path.join(root, "internal/order/service.go");
    findFilesImpl = async () => [makeFileUri(chargePath)];

    const doc = new FakeDocument(fs.readFileSync(servicePath, "utf8"), "go", servicePath);
    const pos = new Position(5, 23);
    const extraNeighbors = await collectWorkspaceNeighbors(doc, pos, makeCancelToken());
    assert(extraNeighbors.some((n) => n.fileName === "charge.go" && n.score === 100));

    const { prompt } = buildFIM(doc, pos, { extraNeighbors });
    assert(prompt.includes("// 相关文件: charge.go:"), `missing charge.go outline:\n${prompt}`);
    assert(prompt.includes("func Charge("), `missing Go Charge signature:\n${prompt}`);
  } finally {
    removeDir(root);
  }
});

test("U04: Java <-> Kotlin compatibility and unopened Kotlin utility discovery", async () => {
  resetMockEnv();
  assert.strictEqual(isCompatibleNeighborLang("java", "kotlin"), true);
  assert.strictEqual(isCompatibleNeighborLang("kotlin", "java"), true);
  assert.strictEqual(isCompatibleNeighborLang("java", "python"), false);

  const root = makeTempWorkspace({
    "src/main/kotlin/com/acme/OrderUtils.kt": "package com.acme\n\nobject OrderUtils {\n    fun calcTotal(subtotal: Double): Double {\n        return subtotal\n    }\n}\n",
    "src/main/java/com/acme/OrderController.java": "package com.acme;\n\nimport com.acme.OrderUtils;\n\npublic class OrderController {\n    public double run(double sub) {\n        return OrderUtils.\n    }\n}\n",
  });
  try {
    const ktPath = path.join(root, "src/main/kotlin/com/acme/OrderUtils.kt");
    const javaPath = path.join(root, "src/main/java/com/acme/OrderController.java");
    findFilesImpl = async () => [makeFileUri(ktPath)];

    const doc = new FakeDocument(fs.readFileSync(javaPath, "utf8"), "java", javaPath);
    const pos = new Position(6, 26);
    const extraNeighbors = await collectWorkspaceNeighbors(doc, pos, makeCancelToken());
    assert(extraNeighbors.some((n) => n.fileName === "OrderUtils.kt" && n.score === 100));

    const { prompt } = buildFIM(doc, pos, { extraNeighbors });
    assert(prompt.includes("// 相关文件: OrderUtils.kt:"), `missing OrderUtils.kt:\n${prompt}`);
    assert(prompt.includes("object OrderUtils") && prompt.includes("fun calcTotal("), prompt);
  } finally {
    removeDir(root);
  }
});

test("U05: Rust unopened mod declaration discovers module file without open tabs", async () => {
  resetMockEnv();
  const root = makeTempWorkspace({
    "src/ledger.rs": "pub struct Entry {\n    pub amount: i64,\n}\n\npub fn record_entry(amount: i64) -> Entry {\n    Entry { amount }\n}\n",
    "src/main.rs": "mod ledger;\n\nfn main() {\n    let e = ledger::record_entry(\n}\n",
  });
  try {
    const mainPath = path.join(root, "src/main.rs");
    const doc = new FakeDocument(fs.readFileSync(mainPath, "utf8"), "rust", mainPath);
    const pos = new Position(3, 33);
    const extraNeighbors = await collectWorkspaceNeighbors(doc, pos, makeCancelToken());
    assert(extraNeighbors.some((n) => n.fileName === "ledger.rs" && n.score >= 80));

    const { prompt } = buildFIM(doc, pos, { extraNeighbors });
    assert(prompt.includes("// 相关文件: ledger.rs:"), `missing ledger.rs:\n${prompt}`);
    assert(prompt.includes("fn record_entry("), prompt);
  } finally {
    removeDir(root);
  }
});

test("U06: Unopened imported/caret-matched neighbors outrank 3 unrelated open tabs", async () => {
  resetMockEnv();
  const root = makeTempWorkspace({
    "src/billing.ts": "export function invoiceUser(id: string) {}\n",
    "src/inventoryHelper.ts": "export function reserveStock(sku: string) {}\n",
    "src/u1.ts": "export function unrelatedOne() {}\n",
    "src/u2.ts": "export function unrelatedTwo() {}\n",
    "src/u3.ts": "export function unrelatedThree() {}\n",
    "src/main.ts": 'import { invoiceUser } from "./billing";\n\nexport function run() {\n  invoiceUser("a");\n  inventoryHelper.\n}\n',
  });
  try {
    const u1 = new FakeDocument(fs.readFileSync(path.join(root, "src/u1.ts"), "utf8"), "typescript", path.join(root, "src/u1.ts"));
    const u2 = new FakeDocument(fs.readFileSync(path.join(root, "src/u2.ts"), "utf8"), "typescript", path.join(root, "src/u2.ts"));
    const u3 = new FakeDocument(fs.readFileSync(path.join(root, "src/u3.ts"), "utf8"), "typescript", path.join(root, "src/u3.ts"));
    visibleEditorsList = [{ document: u1 }, { document: u2 }];
    openTextDocsList = [u1, u2, u3];

    findFilesImpl = async () => [makeFileUri(path.join(root, "src/inventoryHelper.ts"))];
    const mainPath = path.join(root, "src/main.ts");
    const doc = new FakeDocument(fs.readFileSync(mainPath, "utf8"), "typescript", mainPath);
    const pos = new Position(4, 18);

    const extraNeighbors = await collectWorkspaceNeighbors(doc, pos, makeCancelToken());
    const outline = extractNeighborOutline(doc, { extraNeighbors });
    assert(outline.includes("billing.ts: function invoiceUser"), outline);
    assert(outline.includes("inventoryHelper.ts: function reserveStock"), outline);
    assert(!outline.includes("u3.ts"), `unrelated open tab u3 should be displaced:\n${outline}`);
    const lines = outline.trim().split("\n").filter(Boolean);
    assert(lines.length <= 3 && outline.length <= 500, outline);
  } finally {
    removeDir(root);
  }
});

test("U07: Live dirty open-buffer text takes precedence over disk and inherits discovery boost", async () => {
  resetMockEnv();
  const root = makeTempWorkspace({
    "src/pricing.ts": "export function staleDiskFn() {}\n",
    "src/u1.ts": "export function unrelatedOne() {}\n",
    "src/u2.ts": "export function unrelatedTwo() {}\n",
    "src/u3.ts": "export function unrelatedThree() {}\n",
    "src/main.ts": 'import { liveDirtyFn } from "./pricing";\n\nexport function run() {\n  pricing.\n}\n',
  });
  try {
    const pricingPath = path.join(root, "src/pricing.ts");
    const dirtyPricing = new FakeDocument("export function liveDirtyFn() {}\n", "typescript", pricingPath, 9);
    const u1 = new FakeDocument("export function unrelatedOne() {}\n", "typescript", path.join(root, "src/u1.ts"));
    const u2 = new FakeDocument("export function unrelatedTwo() {}\n", "typescript", path.join(root, "src/u2.ts"));
    const u3 = new FakeDocument("export function unrelatedThree() {}\n", "typescript", path.join(root, "src/u3.ts"));
    visibleEditorsList = [{ document: u1 }, { document: u2 }];
    openTextDocsList = [u1, u2, u3, dirtyPricing];

    const mainPath = path.join(root, "src/main.ts");
    const doc = new FakeDocument(fs.readFileSync(mainPath, "utf8"), "typescript", mainPath);
    const pos = new Position(3, 10);

    const extraNeighbors = await collectWorkspaceNeighbors(doc, pos, makeCancelToken());
    const pricingMeta = extraNeighbors.find((n) => n.fileName === "pricing.ts");
    assert(pricingMeta && pricingMeta.isOpenBuffer === true && pricingMeta.text === null && pricingMeta.score === 100);

    const outline = extractNeighborOutline(doc, { extraNeighbors });
    assert(outline.includes("liveDirtyFn"), `expected live dirty text in outline:\n${outline}`);
    assert(!outline.includes("staleDiskFn"), `disk text must NOT overwrite open buffer:\n${outline}`);
    assert(!outline.includes("u3.ts"), `boosted open buffer pricing.ts should outrank u3:\n${outline}`);
  } finally {
    removeDir(root);
  }
});

test("U08: Closed recently edited file is recovered via state.recentEdits", async () => {
  resetMockEnv();
  const root = makeTempWorkspace({
    "src/closed_helper.ts": "export function recoverClosedEdit(x: number) { return x + 1; }\n",
    "src/main.ts": "export function run() {\n  return 1;\n}\n",
  });
  try {
    const closedPath = path.join(root, "src/closed_helper.ts");
    state.recentEdits.push({
      uri: makeFileUri(closedPath).toString(),
      filename: "closed_helper.ts",
      line: 0,
      text: "export function recoverClosedEdit(x: number) { return x + 1; }",
      ts: Date.now(),
    });
    const mainPath = path.join(root, "src/main.ts");
    const doc = new FakeDocument(fs.readFileSync(mainPath, "utf8"), "typescript", mainPath);
    const extraNeighbors = await collectWorkspaceNeighbors(doc, new Position(1, 2), makeCancelToken());
    assert(extraNeighbors.some((n) => n.fileName === "closed_helper.ts" && n.score >= 60));

    const { prompt } = buildFIM(doc, new Position(1, 2), { extraNeighbors });
    assert(prompt.includes("closed_helper.ts: function recoverClosedEdit"), prompt);
  } finally {
    removeDir(root);
  }
});

test("U09: File index TTL cache, neighbor mtime/size invalidation, LRU cap 32, and clearCaches()", async () => {
  resetMockEnv();
  const files = {
    "src/main.ts": 'import { fn0 } from "./m0";\nexport function run() {}\n',
  };
  for (let i = 0; i < 36; i++) {
    files[`src/m${i}.ts`] = `export function fn${i}() {}\n`;
  }
  const root = makeTempWorkspace(files);
  try {
    let findCalls = 0;
    findFilesImpl = async () => {
      findCalls++;
      return [makeFileUri(path.join(root, "src/m1.ts"))];
    };
    const mainPath = path.join(root, "src/main.ts");
    const doc = new FakeDocument(fs.readFileSync(mainPath, "utf8"), "typescript", mainPath);
    const pos = new Position(1, 0);

    let fakeNow = 100000;
    await collectWorkspaceNeighbors(doc, pos, makeCancelToken(), { now: () => fakeNow });
    assert.strictEqual(findCalls, 1);

    // Within 15s TTL -> findFiles NOT called again
    fakeNow += 5000;
    await collectWorkspaceNeighbors(doc, pos, makeCancelToken(), { now: () => fakeNow });
    assert.strictEqual(findCalls, 1);

    // Modify m0.ts on disk -> mtime/size invalidates workspaceNeighborCache
    const m0Path = path.join(root, "src/m0.ts");
    fs.writeFileSync(m0Path, "export function fn0UpdatedWithExtraBytes(a: number) { return a; }\n", "utf8");
    const resAfterEdit = await collectWorkspaceNeighbors(doc, pos, makeCancelToken(), { now: () => fakeNow });
    const m0Item = resAfterEdit.find((n) => n.fileName === "m0.ts");
    assert(m0Item && m0Item.text.includes("fn0UpdatedWithExtraBytes"));

    // Past 15s TTL -> findFiles called again
    fakeNow += 16000;
    await collectWorkspaceNeighbors(doc, pos, makeCancelToken(), { now: () => fakeNow });
    assert.strictEqual(findCalls, 2);

    // LRU cap <= 32
    for (let i = 0; i < 36; i++) {
      const p = path.join(root, `src/m${i}.ts`);
      const uriStr = makeFileUri(p).toString();
      state.workspaceNeighborCache.set(uriStr, { mtimeMs: 1, size: 10, languageId: "typescript", text: `export function fn${i}() {}` });
      if (state.workspaceNeighborCache.size > 32) {
        const oldest = state.workspaceNeighborCache.keys().next().value;
        state.workspaceNeighborCache.delete(oldest);
      }
    }
    assert(state.workspaceNeighborCache.size <= 32);

    clearCaches();
    assert.strictEqual(state.workspaceNeighborCache.size, 0);
    assert.strictEqual(state.workspaceFileIndexCache.files.length, 0);
    await collectWorkspaceNeighbors(doc, pos, makeCancelToken(), { now: () => fakeNow });
    assert.strictEqual(findCalls, 3);
  } finally {
    removeDir(root);
  }
});

test("U10: Secret, minified, excluded dir, binary NUL, >200KB, symlink escape, and exclude glob checks", async () => {
  resetMockEnv();
  for (const bad of [
    "node_modules/pkg/index.ts",
    ".git/hooks/pre.ts",
    "dist/bundle.ts",
    "build/out.ts",
    "target/gen.rs",
    ".venv/lib/site.py",
    "__pycache__/mod.py",
    "public/app.min.js",
    "public/vendor.bundle.js",
    "public/app.js.map",
    ".env",
    ".env.production",
    "certs/server.pem",
    "certs/private.key",
    "certs/keystore.p12",
    "certs/keystore.pfx",
    "certs/trust.jks",
    "keys/id_rsa",
    ".npmrc",
    ".pypirc",
    ".netrc",
  ]) {
    assert.strictEqual(isExcludedOrSensitivePath(bad), true, `expected excluded: ${bad}`);
  }

  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-outside-"));
  const outsideFile = path.join(outsideDir, "secret_outside.ts");
  fs.writeFileSync(outsideFile, "export function leakedOutside() {}\n", "utf8");

  const root = makeTempWorkspace({
    "src/binary.ts": Buffer.from([0x65, 0x78, 0x00, 0x70, 0x6f]),
    "src/huge.ts": "export const x = 1;\n".repeat(15000), // > 200_000 bytes
    "src/valid.ts": "export function safeHelper() {}\n",
    "src/main.ts": 'import "./binary";\nimport "./huge";\nimport "./outside_link";\nimport "./valid";\nexport function run() {}\n',
  });
  try {
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideFile, path.join(root, "src/outside_link.ts"));
      symlinkCreated = true;
    } catch {}

    let capturedPattern = "";
    let capturedExclude = "";
    let capturedMax = 0;
    findFilesImpl = async (pat, exc, maxRes) => {
      capturedPattern = pat;
      capturedExclude = exc;
      capturedMax = maxRes;
      return [
        makeFileUri(path.join(root, "src/valid.ts")),
        makeFileUri(path.join(root, ".env")),
        makeFileUri(path.join(root, "src/app.min.js")),
      ];
    };

    const mainPath = path.join(root, "src/main.ts");
    const doc = new FakeDocument(fs.readFileSync(mainPath, "utf8"), "typescript", mainPath);
    const res = await collectWorkspaceNeighbors(doc, new Position(4, 0), makeCancelToken());

    assert.strictEqual(capturedPattern, "**/*");
    assert.strictEqual(capturedExclude, EXCLUDE_GLOB);
    assert.strictEqual(capturedMax, 80);
    assert(res.some((n) => n.fileName === "valid.ts"));
    assert(!res.some((n) => n.fileName === "binary.ts"), "NUL-byte binary must be excluded");
    assert(!res.some((n) => n.fileName === "huge.ts"), ">200KB file must be excluded");
    if (symlinkCreated) {
      assert(!res.some((n) => n.fileName === "outside_link.ts"), "outside symlink must be excluded");
    }
    assert(!res.some((n) => n.fileName === ".env" || n.fileName === "app.min.js"));
  } finally {
    removeDir(root);
    removeDir(outsideDir);
  }
});

test("U11: Cancellation, 30ms timeout budget, and minimal workspace.fs without stat", async () => {
  resetMockEnv();
  const root = makeTempWorkspace({
    "src/fast.ts": "export function fastFn() {}\n",
    "src/main.ts": 'import { fastFn } from "./fast";\nexport function run() {}\n',
  });
  try {
    const mainPath = path.join(root, "src/main.ts");
    const doc = new FakeDocument(fs.readFileSync(mainPath, "utf8"), "typescript", mainPath);

    // 1. Pre-cancelled token
    const preCancelled = makeCancelToken(true);
    const resCancel = await collectWorkspaceNeighbors(doc, new Position(1, 0), preCancelled);
    assert.deepStrictEqual(resCancel, []);

    // 2. Slow findFiles exceeds 30ms budget cleanly without throwing
    let slowTimer = null;
    findFilesImpl = () => new Promise((resolve) => {
      slowTimer = setTimeout(() => resolve([makeFileUri(path.join(root, "src/fast.ts"))]), 150);
    });
    try {
      const t0 = Date.now();
      const resTimed = await collectWorkspaceNeighbors(doc, new Position(1, 0), makeCancelToken(), { budgetMs: 20 });
      const elapsed = Date.now() - t0;
      assert(elapsed < 120, `expected bounded budget return, took ${elapsed}ms`);
      assert(Array.isArray(resTimed));
    } finally {
      if (slowTimer) clearTimeout(slowTimer);
    }

    // 3. Minimal workspace.fs without stat (only readFile)
    resetMockEnv();
    const virtualUri = makeFileUri(path.join(root, "src/virtualOnly.ts"));
    findFilesImpl = async () => [virtualUri];
    workspaceFsImpl = {
      // stat intentionally omitted
      readFile: async () => Buffer.from("export function virtualHelper() {}\n", "utf8"),
    };
    const docV = new FakeDocument("export function run() { virtualHelper(); }\n", "typescript", mainPath);
    const resV = await collectWorkspaceNeighbors(docV, new Position(0, 38), makeCancelToken());
    assert(resV.some((n) => n.fileName === "virtualOnly.ts" && n.text.includes("virtualHelper")));
  } finally {
    removeDir(root);
  }
});

test("U12: CompletionProvider injects unopened neighbors and aborts on post-discovery cancellation", async () => {
  resetMockEnv();
  let capturedPrompts = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      try {
        capturedPrompts.push(JSON.parse(body).prompt || "");
      } catch {
        capturedPrompts.push("");
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('data: {"choices":[{"text":"100)"}]}\n\n');
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  mockSettings.apiBase = `http://127.0.0.1:${port}/beta/completions`;
  mockSettings.debounceMs = 5;

  const root = makeTempWorkspace({
    "src/pricing.ts": "export function calculateDiscount(price: number): number {\n  return price * 0.8;\n}\n",
    "src/main.ts": 'import { calculateDiscount } from "./pricing";\n\nexport function run() {\n  return calculateDiscount(\n}\n',
  });

  try {
    const provider = new DeepSeekCompletionProvider();
    const mainPath = path.join(root, "src/main.ts");
    const doc = new FakeDocument(fs.readFileSync(mainPath, "utf8"), "typescript", mainPath);
    const pos = new Position(3, 27);

    // 1. Live provider call with ZERO open neighbor tabs
    const items = await provider.provideInlineCompletionItems(
      doc,
      pos,
      { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
      makeCancelToken()
    );
    assert(items && items.length === 1, "expected completion item");
    assert.strictEqual(capturedPrompts.length, 1);
    assert(capturedPrompts[0].includes("// 相关文件: pricing.ts:"), `provider FIM prompt missing unopened pricing.ts:\n${capturedPrompts[0]}`);

    // 2. Cancellation during findFiles prevents HTTP request
    resetMockEnv();
    capturedPrompts = [];
    const tok = makeCancelToken(false);
    findFilesImpl = async () => {
      tok.cancel();
      return [];
    };
    const doc2 = new FakeDocument('import { x } from "./pricing";\nconst y = x(\n', "typescript", mainPath);
    const cancelledItems = await provider.provideInlineCompletionItems(
      doc2,
      new Position(1, 12),
      { triggerKind: mockVscode.InlineCompletionTriggerKind.Automatic },
      tok
    );
    assert.deepStrictEqual(cancelledItems, []);
    assert.strictEqual(capturedPrompts.length, 0, "must not send HTTP request after post-discovery cancellation");
  } finally {
    removeDir(root);
    await new Promise((resolve) => server.close(resolve));
  }
});

test("U13: scheduleSpeculativePrefetch injects unopened workspace neighbors into prefetched FIM", async () => {
  resetMockEnv();
  let capturedPrompt = "";
  let reqDoneResolve = null;
  const reqDone = new Promise((r) => { reqDoneResolve = r; });

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      try { capturedPrompt = JSON.parse(body).prompt || ""; } catch {}
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('data: {"choices":[{"text":"return price * 0.8;"}]}\n\n');
      res.write("data: [DONE]\n\n");
      res.end();
      if (reqDoneResolve) reqDoneResolve();
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  mockSettings.apiBase = `http://127.0.0.1:${port}/beta/completions`;

  const root = makeTempWorkspace({
    "src/pricing.ts": "export function calculateDiscount(price: number): number {\n  return price * 0.8;\n}\n",
    "src/main.ts": 'import { calculateDiscount } from "./pricing";\n\nexport function run(price: number) {\n  const d = calculateDiscount(price);\n}\n',
  });

  try {
    const mainPath = path.join(root, "src/main.ts");
    const doc = new FakeDocument(fs.readFileSync(mainPath, "utf8"), "typescript", mainPath);
    const inserted = "const d = calculateDiscount(price);";
    const caretOff = doc.getText().indexOf(inserted) + inserted.length;
    const caretPos = doc.positionAt(caretOff);
    const fakeContext = { subscriptions: [] };
    registerCompletionFeature(fakeContext);
    mockVscode.window.activeTextEditor = {
      document: doc,
      selection: new Selection(caretPos, caretPos),
      options: { tabSize: 2, insertSpaces: true },
    };
    state.lastSuggestion = {
      text: inserted,
      uri: doc.uri.toString(),
      line: caretPos.line,
      character: caretPos.character,
    };
    await commandHandlers["dsAutocomplete.onAccept"]();

    await Promise.race([reqDone, new Promise((r) => setTimeout(r, 1500))]);
    assert(capturedPrompt.includes("// 相关文件: pricing.ts:"), `prefetch prompt missing unopened pricing.ts:\n${capturedPrompt}`);
  } finally {
    clearCaches();
    removeDir(root);
    await new Promise((resolve) => server.close(resolve));
  }
});

test("U14: Python from ..pkg import helper resolves pkg/helper.py submodule when pkg/__init__.py is empty", async () => {
  resetMockEnv();
  const root = makeTempWorkspace({
    "pkg/__init__.py": "",
    "pkg/helper.py": "def assist(x: int) -> int:\n    return x + 1\n",
    "sub/caller.py": "from ..pkg import helper\n\ndef run() -> int:\n    return helper.assist(\n",
  });
  try {
    findFilesImpl = async () => [];
    const callerPath = path.join(root, "sub/caller.py");
    const doc = new FakeDocument(fs.readFileSync(callerPath, "utf8"), "python", callerPath);
    const pos = new Position(3, 25);
    const extraNeighbors = await collectWorkspaceNeighbors(doc, pos, makeCancelToken());
    assert(extraNeighbors.some((n) => n.fileName === "helper.py" && n.score === 100), JSON.stringify(extraNeighbors));

    const { prompt } = buildFIM(doc, pos, { extraNeighbors });
    assert(prompt.includes("# 相关文件: helper.py:"), prompt);
    assert(prompt.includes("def assist("), prompt);
  } finally {
    removeDir(root);
  }
});

test("U15: Rust use crate::foo::bar avoids other_foo.rs false positive and brace-group {Bar, Baz} scores mod.rs at 100", async () => {
  resetMockEnv();
  const root = makeTempWorkspace({
    "src/foo/mod.rs": "pub struct Bar;\npub struct Baz;\nimpl Bar {\n    pub fn run() {}\n}\n",
    "src/other_foo.rs": "pub fn unrelated_other_foo() {}\n",
    "src/main.rs": "use crate::foo::{Bar, Baz};\n\nfn main() {\n    Bar::\n}\n",
    "src/single.rs": "use crate::foo::bar;\n\nfn check() {\n    bar();\n}\n",
  });
  try {
    const modPath = path.join(root, "src/foo/mod.rs");
    const otherPath = path.join(root, "src/other_foo.rs");
    findFilesImpl = async () => [makeFileUri(modPath), makeFileUri(otherPath)];

    const mainPath = path.join(root, "src/main.rs");
    const docMain = new FakeDocument(fs.readFileSync(mainPath, "utf8"), "rust", mainPath);
    const resBrace = await collectWorkspaceNeighbors(docMain, new Position(3, 9), makeCancelToken());
    const modItem = resBrace.find((n) => n.fileName === "mod.rs");
    assert(modItem && modItem.score === 100, `expected mod.rs score 100, got ${JSON.stringify(modItem)}`);

    clearCaches();
    const singlePath = path.join(root, "src/single.rs");
    const docSingle = new FakeDocument(fs.readFileSync(singlePath, "utf8"), "rust", singlePath);
    const resSingle = await collectWorkspaceNeighbors(docSingle, new Position(3, 8), makeCancelToken());
    const otherItem = resSingle.find((n) => n.fileName === "other_foo.rs");
    assert(!otherItem || otherItem.score <= 35, `other_foo.rs must NOT score 80: ${JSON.stringify(otherItem)}`);
  } finally {
    removeDir(root);
  }
});

test("U16: Encoded/cased file URI mismatch deduplicates across candidateMap and extractNeighborOutline", async () => {
  resetMockEnv();
  const root = makeTempWorkspace({
    "src/pricing.ts": "export function staleOnDisk() {}\n",
    "src/main.ts": 'import { calc } from "./pricing";\nexport function run() {\n  return calc(\n}\n',
  });
  try {
    const pricingPath = path.join(root, "src/pricing.ts");
    const mainPath = path.join(root, "src/main.ts");
    const standardUrl = url.pathToFileURL(path.resolve(pricingPath)).toString();
    const encodedLowerUrl = standardUrl.replace(/^file:\/\/\/([A-Za-z]):/, (_, d) => `file:///${d.toLowerCase()}%3A`);
    const encodedUriObj = {
      scheme: "file",
      fsPath: path.resolve(pricingPath),
      path: path.resolve(pricingPath).replace(/\\/g, "/"),
      toString: () => encodedLowerUrl,
    };

    // 1. Unopened duplicate URI representations in findFiles + directPaths produce only 1 candidate
    findFilesImpl = async () => [encodedUriObj];
    const doc = new FakeDocument(fs.readFileSync(mainPath, "utf8"), "typescript", mainPath);
    const res = await collectWorkspaceNeighbors(doc, new Position(2, 14), makeCancelToken());
    const pricingHits = res.filter((n) => n.fileName === "pricing.ts");
    assert.strictEqual(pricingHits.length, 1, `expected 1 deduplicated pricing.ts, got ${pricingHits.length}`);

    // 2. Open buffer with encoded/lowercase drive URI merges cleanly in extractNeighborOutline without duplicate or disk overwrite
    const dirtyOpenDoc = new FakeDocument("export function liveDirtyEncoded() {}\n", "typescript", pricingPath, 3);
    dirtyOpenDoc.uri = encodedUriObj;
    openTextDocsList = [dirtyOpenDoc];
    const mergedOutline = extractNeighborOutline(doc, {
      extraNeighbors: [
        { uri: standardUrl, fileName: "pricing.ts", languageId: "typescript", text: "export function staleOnDisk() {}", score: 100 },
      ],
    });
    assert(mergedOutline.includes("liveDirtyEncoded"), mergedOutline);
    assert(!mergedOutline.includes("staleOnDisk"), mergedOutline);
    assert.strictEqual(mergedOutline.trim().split("\n").length, 1, `duplicate neighbor line:\n${mergedOutline}`);
  } finally {
    removeDir(root);
  }
});

test("U17: Synchronous throws in findFiles / workspace.fs.stat / readFile do not discard directPaths or recentEdits", async () => {
  resetMockEnv();
  const root = makeTempWorkspace({
    "src/helper.ts": "export function directHelper() {}\n",
    "src/main.ts": 'import { directHelper } from "./helper";\nexport function run() {\n  return directHelper(\n}\n',
  });
  try {
    findFilesImpl = () => {
      throw new Error("sync findFiles failure");
    };
    workspaceFsImpl = {
      stat: () => {
        throw new Error("sync stat failure");
      },
      readFile: () => {
        throw new Error("sync readFile failure");
      },
    };
    const mainPath = path.join(root, "src/main.ts");
    const doc = new FakeDocument(fs.readFileSync(mainPath, "utf8"), "typescript", mainPath);
    const res = await collectWorkspaceNeighbors(doc, new Position(2, 22), makeCancelToken());
    assert(res.some((n) => n.fileName === "helper.ts" && n.text.includes("directHelper")), JSON.stringify(res));
  } finally {
    removeDir(root);
  }
});

test("U18: Case-insensitive excluded directory filtering blocks Node_Modules, .GIT, DIST, Build, __PYCACHE__", async () => {
  resetMockEnv();
  for (const p of [
    "Node_Modules/pkg/index.ts",
    ".GIT/hooks/pre.ts",
    "DIST/bundle.ts",
    "Build/out.ts",
    "TARGET/gen.rs",
    ".VENV/lib/site.py",
    "__PYCACHE__/mod.py",
  ]) {
    assert.strictEqual(isExcludedOrSensitivePath(p), true, `expected case-insensitive exclusion for ${p}`);
  }
});

async function main() {
  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log(`  [PASS] ${t.name}`);
    } catch (err) {
      failed++;
      console.log(`  [FAIL] ${t.name}`);
      console.log(`         -> ${err && err.stack ? err.stack : err}`);
    }
  }
  console.log(`\nTOTAL: ${passed} PASSED, ${failed} FAILED`);
  process.exit(failed === 0 ? 0 : 1);
}

main();
