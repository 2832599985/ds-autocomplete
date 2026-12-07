// Track 3 Post-Processing Self-Healing & Lexer Dirty Edge Cases Test Suite
// Run: node test/postprocess-edge-cases-test.js

"use strict";

const assert = require("assert");
const Module = require("module");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");

const settings = {
  enabled: true,
  multiLine: true,
  multiLineMode: "always",
  replacePartialWord: false,
  debug: false,
};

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

class InlineCompletionItem {
  constructor(insertText, range, command) {
    this.insertText = insertText;
    this.range = range;
    this.command = command;
  }
}

let docSeq = 0;
class FakeDocument {
  constructor(text, languageId = "java", fileName = "") {
    this.languageId = languageId;
    this.fileName = fileName;
    const id = ++docSeq;
    const ext = languageId || "txt";
    const name = fileName || `Edge${id}.${ext}`;
    this.uri = {
      scheme: "file",
      fsPath: `/workspace/${name}`,
      toString: () => `file:///workspace/${name}`,
    };
    this.version = 1;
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

const mockVscode = {
  Position,
  Range,
  InlineCompletionItem,
  workspace: {
    getConfiguration: () => ({
      get: (k) => settings[k],
    }),
  },
  window: {
    createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
  },
};

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === "vscode") return mockVscode;
  return origRequire.apply(this, arguments);
};

const constants = require(path.join(ROOT, "src", "constants"));
const lexer = require(path.join(ROOT, "src", "lexer"));
const postProcess = require(path.join(ROOT, "src", "postProcess"));

const {
  cleanCompletion,
  stripTransformLeakage,
  firstCodeLineIndex,
  detectIndentUnit,
  resolvePartialWordCompletion,
  postProcessCompletion,
} = postProcess;

function docWithCaret(marked, languageId, fileName = "") {
  const idx = marked.indexOf("§");
  assert(idx >= 0, "Fixture must contain caret marker §");
  const clean = marked.slice(0, idx) + marked.slice(idx + 1);
  const doc = new FakeDocument(clean, languageId, fileName);
  return { doc, pos: doc.positionAt(idx) };
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// 1. Stray Reasoning / Gateway Token / Chat Preamble Leakage Stripping

test("constants expose compiled reasoning and gateway regexes", () => {
  assert(constants.RE_THINK_CLOSED instanceof RegExp);
  assert(constants.RE_THINK_UNCLOSED instanceof RegExp);
  assert(constants.RE_THINKING_CLOSED instanceof RegExp);
  assert(constants.RE_THINKING_UNCLOSED instanceof RegExp);
  assert(constants.RE_GATEWAY_TOKENS instanceof RegExp);
});

test("cleanCompletion strips closed and unclosed <think> / <thinking> blocks without eating preceding code", () => {
  assert.strictEqual(
    cleanCompletion("<think>\nstep 1\nstep 2\n</think>\nreturn x + 1;", true),
    "return x + 1;"
  );
  assert.strictEqual(
    cleanCompletion("<THINKING>plan</THINKING>\n    int y = 2;", false),
    "    int y = 2;"
  );
  assert.strictEqual(
    cleanCompletion("int a = 1;\n<think>unclosed reasoning tail", true),
    "int a = 1;"
  );
  assert.strictEqual(
    cleanCompletion("int a = 1;\n<thinking>unclosed thinking tail", true),
    "int a = 1;"
  );
  assert.strictEqual(cleanCompletion("<think>only reasoning without close", true), "");
  assert.strictEqual(
    cleanCompletion("<think>first</think>\nint x = 1;\n<think>trailing unclosed", true),
    "int x = 1;"
  );
});

test("cleanCompletion strips all gateway tokens cleanly across single-line and multi-line", () => {
  const raw =
    "<|fim_prefix|><|fim_suffix|><|fim_middle|>\nconst ok = true;<|file_sep|><|im_end|><|EOT|>";
  assert.strictEqual(cleanCompletion(raw, true), "const ok = true;");
  assert.strictEqual(cleanCompletion(raw, false), "const ok = true;");
  assert.strictEqual(cleanCompletion("<|im_end|><|EOT|>", true), "");
});

test("stripTransformLeakage extracts fenced block after brief English or Chinese chat preamble", () => {
  const enRaw =
    "<think>checking...</think>\nHere is the updated code:\n```java\npublic int add(int a, int b) {\n    return a + b;\n}\n```<|im_end|>";
  assert.strictEqual(
    stripTransformLeakage(enRaw, "java"),
    "public int add(int a, int b) {\n    return a + b;\n}"
  );

  const zhRaw = "修改后的代码如下：\n\n```typescript\nconst total = items.length;\n```\n";
  assert.strictEqual(stripTransformLeakage(zhRaw, "typescript"), "const total = items.length;");
});

test("stripTransformLeakage preserves triple backticks inside Java text block and leaves markdown or multi-block responses safe", () => {
  const withJavaTextBlock =
    'Here is the updated code:\n```java\nString md = """\n```json\n{"ok":true}\n```\n""";\n```';
  assert.strictEqual(
    stripTransformLeakage(withJavaTextBlock, "java"),
    'String md = """\n```json\n{"ok":true}\n```\n""";'
  );

  const markdownRaw = "Here is the updated code:\n```markdown\n# Heading\n```";
  assert.strictEqual(stripTransformLeakage(markdownRaw, "markdown"), markdownRaw);

  const multiFenceRaw =
    "Here is the updated code:\n```java\nfoo();\n```\nAnd test:\n```java\nbar();\n```";
  assert.strictEqual(stripTransformLeakage(multiFenceRaw, "java"), multiFenceRaw);

  const codeBeforeFence = "def f():\n```python\npass\n```";
  assert.strictEqual(stripTransformLeakage(codeBeforeFence, "python"), codeBeforeFence);
});

// 2. Duplicate Import & Illegal Mid-Block Import Guard

test("postProcessCompletion strips leading duplicate top-of-file imports with normalized spacing", () => {
  const { doc, pos } = docWithCaret(
    [
      "package com.acme;",
      "",
      "import java.util.List;",
      "import   java.util.Map;",
      "",
      "§",
      "public class Demo {}",
    ].join("\n"),
    "java"
  );
  const raw = "import  java.util.Map;\nimport java.util.Set;\nclass Helper {}";
  assert.strictEqual(
    postProcessCompletion(raw, doc, pos),
    "import java.util.Set;\nclass Helper {}"
  );

  assert.strictEqual(postProcessCompletion("import java.util.List;", doc, pos), "");

  const py = docWithCaret(
    "import os\nfrom typing import List\n\n§\ndef main():\n    pass\n",
    "python"
  );
  assert.strictEqual(
    postProcessCompletion("from   typing   import   List\nimport sys", py.doc, py.pos),
    "import sys"
  );
});

test("postProcessCompletion strips illegal mid-block top-level import in brace languages", () => {
  const javaBlock = docWithCaret(
    "public class A {\n    void run() {\n        §\n    }\n}\n",
    "java"
  );
  assert.strictEqual(
    postProcessCompletion("import java.util.Arrays;\n        int[] arr = {1, 2};", javaBlock.doc, javaBlock.pos),
    "int[] arr = {1, 2};"
  );
  assert.strictEqual(
    postProcessCompletion("import java.util.Arrays;", javaBlock.doc, javaBlock.pos),
    ""
  );

  const tsBlock = docWithCaret(
    "export function load(): void {\n  §\n}\n",
    "typescript"
  );
  assert.strictEqual(
    postProcessCompletion("import { readFile } from 'fs';\n  const x = 1;", tsBlock.doc, tsBlock.pos),
    "const x = 1;"
  );

  const goBlock = docWithCaret(
    "package main\n\nfunc run() {\n\t§\n}\n",
    "go"
  );
  assert.strictEqual(
    postProcessCompletion("import \"fmt\"\n\tfmt.Println(\"ok\")", goBlock.doc, goBlock.pos),
    "fmt.Println(\"ok\")"
  );
});

test("postProcessCompletion preserves JS dynamic import(), import.meta, Python local import, and imports in strings/comments", () => {
  const tsFn = docWithCaret(
    "async function loadLazy() {\n  §\n}\n",
    "typescript"
  );
  assert.strictEqual(
    postProcessCompletion("import('./lazy').then((m) => m.init());", tsFn.doc, tsFn.pos),
    "import('./lazy').then((m) => m.init());"
  );
  assert.strictEqual(
    postProcessCompletion("import.meta.url;", tsFn.doc, tsFn.pos),
    "import.meta.url;"
  );

  const pyFn = docWithCaret("def helper():\n    §\n", "python");
  assert.strictEqual(
    postProcessCompletion("import json\n    return json.dumps({})", pyFn.doc, pyFn.pos),
    "import json\n    return json.dumps({})"
  );

  const javaStr = docWithCaret(
    'class Doc {\n    String s = """\n§\n""";\n}\n',
    "java"
  );
  assert.strictEqual(
    postProcessCompletion("import java.util.List;", javaStr.doc, javaStr.pos),
    "import java.util.List;"
  );
  const javaInlineStr = docWithCaret(
    'class Doc {\n    String s = "§";\n}\n',
    "java"
  );
  assert.strictEqual(
    postProcessCompletion("import java.util.List;", javaInlineStr.doc, javaInlineStr.pos),
    "import java.util.List;"
  );

  const javaCmt = docWithCaret(
    "class Doc {\n    void f() {\n        // §\n    }\n}\n",
    "java"
  );
  assert.strictEqual(
    postProcessCompletion("import java.util.List;", javaCmt.doc, javaCmt.pos),
    "import java.util.List;"
  );
});

// 3. Auto-Closed Delimiter & Partial-Word Overlap Edge Cases

test("Step 1b handles backticks, template expressions, Go raw backticks, multi-char auto-closed tails, and exactInlineSuffixOverlap", () => {
  const tpl = docWithCaret("const s = `hel§`;", "typescript");
  assert.strictEqual(postProcessCompletion("lo`;", tpl.doc, tpl.pos), "lo");

  const tplExpr = docWithCaret("const s = `val=${foo(§)}`;", "typescript");
  assert.strictEqual(postProcessCompletion("x)} `;".replace(" ", ""), tplExpr.doc, tplExpr.pos), "x");
  assert.strictEqual(postProcessCompletion("x)", tplExpr.doc, tplExpr.pos), "x");

  const tplEsc = docWithCaret("const s = `hel§`;", "typescript");
  assert.strictEqual(postProcessCompletion("lo\\`", tplEsc.doc, tplEsc.pos), "lo\\`");

  const goRaw = docWithCaret("path := `C:\\dir\\§`", "go");
  assert.strictEqual(postProcessCompletion("sub`", goRaw.doc, goRaw.pos), "sub");

  const multi1 = docWithCaret('System.out.println("hi§");', "java");
  assert.strictEqual(postProcessCompletion('!");', multi1.doc, multi1.pos), "!");

  const multi2 = docWithCaret('arr.push(["a§"]);', "javascript");
  assert.strictEqual(postProcessCompletion('b"]);', multi2.doc, multi2.pos), "b");

  const jsx = docWithCaret("<Tag data={'x§'}>", "typescriptreact");
  assert.strictEqual(postProcessCompletion("y'}>", jsx.doc, jsx.pos), "y");

  const exact = docWithCaret("int sum = § + bonus;", "java");
  assert.strictEqual(postProcessCompletion("base + bonus;", exact.doc, exact.pos), "base");
});

test("Step 0b surgical 2-char identifier overlap trims sb + sb.append(x) but never int id = id", () => {
  const sb = docWithCaret("sb§", "java");
  assert.strictEqual(postProcessCompletion("sb.append(x);", sb.doc, sb.pos), ".append(x);");

  const memberSb = docWithCaret("this.sb§", "java");
  assert.strictEqual(postProcessCompletion("sb.append(x);", memberSb.doc, memberSb.pos), ".append(x);");

  const fn = docWithCaret("return fn§", "typescript");
  assert.strictEqual(postProcessCompletion("fn(a, b);", fn.doc, fn.pos), "(a, b);");

  const mp = docWithCaret("val = mp§", "python");
  assert.strictEqual(postProcessCompletion("mp[key]", mp.doc, mp.pos), "[key]");

  const io = docWithCaret("std::io§", "rust");
  assert.strictEqual(postProcessCompletion("io::stdin()", io.doc, io.pos), "::stdin()");

  const ptr = docWithCaret("pt§", "cpp");
  assert.strictEqual(postProcessCompletion("pt->next;", ptr.doc, ptr.pos), "->next;");

  // Negative controls
  const idDecl = docWithCaret("int id = id§", "java");
  assert.strictEqual(postProcessCompletion("id", idDecl.doc, idDecl.pos), "id");
  assert.strictEqual(postProcessCompletion("id;", idDecl.doc, idDecl.pos), "id;");

  const noBoundary = docWithCaret("my_sb§", "java");
  assert.strictEqual(postProcessCompletion("sb.append(x);", noBoundary.doc, noBoundary.pos), "sb.append(x);");

  const diffIdent = docWithCaret("id§", "java");
  assert.strictEqual(postProcessCompletion("idx.foo();", diffIdent.doc, diffIdent.pos), "idx.foo();");
});

test("resolvePartialWordCompletion preserves partial word when model omitted it", () => {
  assert.strictEqual(resolvePartialWordCompletion("int v = order.get", "Total();"), "getTotal();");
  assert.strictEqual(resolvePartialWordCompletion("sb", ".append(x);"), "sb.append(x);");
  assert.strictEqual(resolvePartialWordCompletion("    ret", "urn 42;"), "return 42;");
  assert.strictEqual(resolvePartialWordCompletion("fn", "(a, b)"), "fn(a, b)");
  assert.strictEqual(resolvePartialWordCompletion("int v = order.get", "getTotal();"), "getTotal();");
  assert.strictEqual(resolvePartialWordCompletion("int v = ", "getTotal();"), "getTotal();");
  assert.strictEqual(resolvePartialWordCompletion("order.", "size()"), "size()");
  assert.strictEqual(resolvePartialWordCompletion("order.get", ""), "");
  assert.strictEqual(resolvePartialWordCompletion("order.get", "   "), "   ");
});

// 4. Mixed Tab / Space Indentation Normalization

test("detectIndentUnit respects homogeneous cursorIndent style before global file majority", () => {
  const spaceMajorityLines = Array.from({ length: 30 }, (_, i) => `    int x${i} = ${i};`).join("\n");
  const mixedTabCursor = docWithCaret(
    spaceMajorityLines + "\nvoid legacy() {\n\tif (ok) {\n\t\t§\n\t}\n}\n",
    "java"
  );
  assert.deepStrictEqual(detectIndentUnit(mixedTabCursor.doc, "\t\t", ["    return 1;"]), {
    indentUnit: "\t",
    unitCols: 4,
  });
  assert.strictEqual(
    postProcessCompletion("    if (ready) {\n        return;\n    }", mixedTabCursor.doc, mixedTabCursor.pos),
    "if (ready) {\n\t\t\treturn;\n\t\t}"
  );

  const tabMajorityLines = Array.from({ length: 30 }, (_, i) => `\tint x${i} = ${i};`).join("\n");
  const mixedSpaceCursor = docWithCaret(
    tabMajorityLines + "\nvoid modern() {\n    if (ok) {\n        §\n    }\n}\n",
    "java"
  );
  assert.deepStrictEqual(detectIndentUnit(mixedSpaceCursor.doc, "        ", ["\treturn;"]), {
    indentUnit: "    ",
    unitCols: 4,
  });
  assert.strictEqual(
    postProcessCompletion("\tif (ready) {\n\t\treturn;\n\t}", mixedSpaceCursor.doc, mixedSpaceCursor.pos),
    "if (ready) {\n            return;\n        }"
  );

  const twoSpaceInFourSpace = docWithCaret(
    spaceMajorityLines + "\nfunction f() {\n  §\n}\n",
    "typescript"
  );
  assert.deepStrictEqual(detectIndentUnit(twoSpaceInFourSpace.doc, "  ", []), {
    indentUnit: "  ",
    unitCols: 2,
  });
});

// 5. Cross-Language Attribute Dedup & Block-Comment Alignment

test("firstCodeLineIndex skips leading block comments and aligns JS Step 0a with Kotlin", () => {
  const lines = [
    "",
    "/* multi-line",
    "   block comment */",
    "// line comment",
    "int a = 1;",
    "int b = 2;",
  ];
  assert.strictEqual(firstCodeLineIndex(lines, "java"), 4);

  const { doc, pos } = docWithCaret(
    "class Echo {\n    void run() {\n        int a = 1;\n        int b = 2;\n        §\n    }\n}\n",
    "java"
  );
  const raw = "\n        /* cached step */\n        int a = 1;\n        int b = 2;\n        int c = a + b;";
  assert.strictEqual(postProcessCompletion(raw, doc, pos), "/* cached step */\n        int c = a + b;");
});

test("Step 0a-ann skips up to 2 blank lines and deduplicates Rust #[...] and C# [...] attributes", () => {
  const javaTwoBlanks = docWithCaret(
    "class Child {\n    @Override\n\n\n    §\n}\n",
    "java"
  );
  assert.strictEqual(
    postProcessCompletion("@Override\n    public String toString() { return \"x\"; }", javaTwoBlanks.doc, javaTwoBlanks.pos),
    "public String toString() { return \"x\"; }"
  );

  const javaThreeBlanks = docWithCaret(
    "class Child {\n    @Override\n\n\n\n    §\n}\n",
    "java"
  );
  assert(
    postProcessCompletion("@Override\n    public String toString() { return \"x\"; }", javaThreeBlanks.doc, javaThreeBlanks.pos)
      .includes("@Override")
  );

  const rustAttr = docWithCaret(
    "struct S;\nimpl S {\n    #[inline]\n\n    §\n}\n",
    "rust"
  );
  assert.strictEqual(
    postProcessCompletion("#[inline]\n    pub fn fast(&self) {}", rustAttr.doc, rustAttr.pos),
    "pub fn fast(&self) {}"
  );

  const rustDiffArgs = docWithCaret(
    "#[allow(dead_code)]\n§\n",
    "rust"
  );
  assert.strictEqual(
    postProcessCompletion("#[allow(unused_variables)]\nfn helper() {}", rustDiffArgs.doc, rustDiffArgs.pos),
    "#[allow(unused_variables)]\nfn helper() {}"
  );

  const csAttr = docWithCaret(
    'class Ctrl {\n    [HttpGet("v1/items")]\n\n    §\n}\n',
    "csharp"
  );
  assert.strictEqual(
    postProcessCompletion('[HttpGet("v1/items")]\n    public string Get() => "ok";', csAttr.doc, csAttr.pos),
    'public string Get() => "ok";'
  );
});

let passed = 0;
let failed = 0;
for (const t of tests) {
  try {
    t.fn();
    passed++;
    console.log(`  [PASS] ${t.name}`);
  } catch (err) {
    failed++;
    console.log(`  [FAIL] ${t.name}\n         -> ${err && err.stack ? err.stack : err}`);
  }
}
console.log(`\nTOTAL: ${passed} PASSED, ${failed} FAILED`);
process.exit(failed > 0 ? 1 : 0);
