// Enterprise Java Live Benchmark for ds-autocomplete
// Exercises the REAL extension.js provider against a configured API endpoint:
//   DS_API_BASE (default: https://api.deepseek.com/beta/completions)
//   DS_API_KEY  (required for live runs)
//   DS_MODEL    (default: deepseek-v4.1-flash)
//
// 76 realistic Java scenarios + 5 soak cases x 3 rounds (~91 live LLM calls) over
// 8 categories (J1..J8), strict Java invariants on every case, and batch javac
// verification (JDK 21) for every pure-JDK case.
//
// Run:   node test/java-live-benchmark.js
// Flags: --filter=<J1|J3|J301|J1,J6,...>   category / id-prefix filter (comma list)
//        --selfcheck                       javac-compile ALL fixtures with ground truth (no LLM calls)
//        --no-javac                        skip batch javac verification
//        --verbose                         print every insertText
//        --list                            list selected cases and exit
//
// Hygiene: nothing is ever written inside the repo. javac inputs live in
// os.tmpdir()/ds-java-bench-* and are removed in a finally block.

const assert = require("assert");
const Module = require("module");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { StringDecoder } = require("string_decoder");

// ── CLI flags ────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const filterArg = (args.find((a) => a.startsWith("--filter=")) || "").slice(9);
const selfCheckMode = args.includes("--selfcheck");
const noJavac = args.includes("--no-javac");
const verbose = args.includes("--verbose");
const listOnly = args.includes("--list");
const JAVAC = process.env.JAVAC || process.env.JAVAC_EXE || (process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, "bin", process.platform === "win32" ? "javac.exe" : "javac") : "javac");
const LIVE_API_BASE = process.env.DS_API_BASE || "https://api.deepseek.com/beta/completions";
const LIVE_API_KEY = process.env.DS_API_KEY || "";
const LIVE_MODEL = process.env.DS_MODEL || "deepseek-v4.1-flash";

// ── Default settings (mirroring package.json + env-configurable live endpoint) ────
const DEFAULT_SETTINGS = {
  apiKey: LIVE_API_KEY,
  model: LIVE_MODEL,
  apiBase: LIVE_API_BASE,
  maxTokens: 80,
  temperature: 0,
  debounceMs: 100,
  requestTimeoutMs: 20000,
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
  chainedTab: true,
  wholeFileMaxChars: 24000,
};
const settings = { ...DEFAULT_SETTINGS };
function resetSettings(overrides = {}) {
  for (const k of Object.keys(settings)) delete settings[k];
  Object.assign(settings, DEFAULT_SETTINGS, overrides);
}

// ── VS Code API Mock (accurate LF + CRLF TextDocument semantics) ─────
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
  constructor(text, lang = "java", filename = null) {
    this.text = text;
    this.languageId = lang;
    this.version = 1;
    const id = FakeDocument._nextId++;
    const fname = filename || `Bench${id}.java`;
    this.uri = {
      fsPath: `D:\\workspace\\project\\src\\${fname}`,
      toString: () => `file:///workspace/project/src/${fname}`,
    };
    this._lines = indexDocumentLines(text);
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

// ── Captured VS Code host state ──────────────────────────────────────
let capturedProvider = null;
const docListeners = [];
const selectionListeners = [];
const commandHandlers = {};
let statusBarText = "";
let appliedEdit = null;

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
    onDidChangeConfiguration: () => ({ dispose() {} }),
  },
  languages: {
    registerInlineCompletionItemProvider: (sel, provider) => {
      capturedProvider = provider;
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
    showInformationMessage: async () => null,
    showWarningMessage: async () => null,
    activeTextEditor: null,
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

// ── Transparent HTTP Spy (passes straight through to the real local server) ──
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

// ── Generic helpers ──────────────────────────────────────────────────
const autoTrigger = { triggerKind: 0 };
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

const CURSOR = "<|TEST_CURSOR|>";

function parseCursorDoc(codeWithCursor, tc) {
  let normalized = codeWithCursor.replace(/\r\n/g, "\n");
  if (tc.eol === "\r\n") normalized = normalized.replace(/\n/g, "\r\n");
  const idx = normalized.indexOf(CURSOR);
  if (idx < 0) throw new Error(`Missing ${CURSOR} in fixture for ${tc.id}`);
  const cleanText = normalized.slice(0, idx) + normalized.slice(idx + CURSOR.length);
  const doc = new FakeDocument(cleanText, "java", tc.filename);
  // Unique URI per case (same basename for header realism, unique path so the
  // provider's per-uri _lastSuggestion / import / outline caches never leak across cases).
  doc.uri = {
    fsPath: `D:\\workspace\\project\\src\\main\\java\\com\\acme\\${tc.filename}`,
    toString: () => `file:///workspace/project/src/${tc.id}/${tc.filename}`,
  };
  const pos = doc.positionAt(idx);
  return { doc, pos, offset: idx };
}

// Splice like VS Code does: inserted "\n" becomes the document EOL.
function simulateSplice(doc, pos, item) {
  const full = doc.getText();
  const eol = full.includes("\r\n") ? "\r\n" : "\n";
  const insertText = String(item.insertText || "").replace(/\r?\n/g, eol);
  let startOff;
  let endOff;
  if (item.range) {
    startOff = doc.offsetAt(item.range.start);
    endOff = doc.offsetAt(item.range.end);
  } else {
    startOff = doc.offsetAt(pos);
    endOff = startOff;
  }
  return { spliced: full.slice(0, startOff) + insertText + full.slice(endOff), startOff, endOff, insertText };
}

function excerptAroundLine(text, centerLine, radius = 3) {
  const lines = text.split(/\r?\n/);
  const lo = Math.max(0, centerLine - radius);
  const hi = Math.min(lines.length, centerLine + radius + 1);
  return lines
    .slice(lo, hi)
    .map((l, idx) => `${String(lo + idx + 1).padStart(4, " ")}: ${JSON.stringify(l)}`)
    .join("\n");
}

function detectLeaks(text) {
  const leaks = [];
  if (/<｜fim[▁_](?:begin|hole|end)｜>/i.test(text) || /<\|fim_(?:prefix|middle|suffix)\|>/i.test(text)) leaks.push("LEAKED_FIM_TOKEN");
  if (/<\|endoftext\|>/i.test(text)) leaks.push("LEAKED_EOF_TOKEN");
  if (/<\/?[｜|]*DSML/i.test(text) || /[｜|]+DSML/i.test(text) || /<｜/.test(text) || /｜>/.test(text)) leaks.push("LEAKED_DSML");
  if (/<\/?cursor>/i.test(text)) leaks.push("LEAKED_CURSOR_TAG");
  if (/```/.test(text)) leaks.push("LEAKED_MARKDOWN_FENCE");
  return leaks;
}

function isCommentOnlyJava(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return true;
  return lines.every((l) => l.startsWith("//") || l.startsWith("/*") || l.startsWith("*"));
}

// ── Java lexical helpers ─────────────────────────────────────────────
// Blank out comments / string / char / text-block literals (newlines preserved) so
// bracket balance and statement checks are not fooled by `(` inside strings or comments.
function lexJava(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  let unterminated = null;
  const blank = (seg) => seg.replace(/[^\n]/g, " ");
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === "/" && d === "/") {
      let j = i;
      while (j < n && src[j] !== "\n") j++;
      out += blank(src.slice(i, j));
      i = j;
      continue;
    }
    if (c === "/" && d === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end < 0) {
        unterminated = unterminated || "block comment";
        out += blank(src.slice(i));
        i = n;
        break;
      }
      out += blank(src.slice(i, end + 2));
      i = end + 2;
      continue;
    }
    if (c === '"' && src.startsWith('"""', i)) {
      let j = i + 3;
      let closed = false;
      while (j < n) {
        if (src[j] === "\\") {
          j += 2;
          continue;
        }
        if (src.startsWith('"""', j)) {
          closed = true;
          break;
        }
        j++;
      }
      if (!closed) {
        unterminated = unterminated || "text block";
        out += blank(src.slice(i));
        i = n;
        break;
      }
      out += blank(src.slice(i, j + 3));
      i = j + 3;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < n && src[j] !== '"' && src[j] !== "\n") {
        if (src[j] === "\\") j++;
        j++;
      }
      if (src[j] !== '"') unterminated = unterminated || "string literal";
      out += blank(src.slice(i, Math.min(j + 1, n)));
      i = Math.min(j + 1, n);
      continue;
    }
    if (c === "'") {
      let j = i + 1;
      while (j < n && src[j] !== "'" && src[j] !== "\n" && j - i < 6) {
        if (src[j] === "\\") j++;
        j++;
      }
      if (src[j] === "'") {
        out += blank(src.slice(i, j + 1));
        i = j + 1;
        continue;
      }
    }
    out += c;
    i++;
  }
  return { code: out, unterminated };
}

function netBalance(code) {
  const count = (re) => (code.match(re) || []).length;
  return {
    brace: count(/\{/g) - count(/\}/g),
    paren: count(/\(/g) - count(/\)/g),
    bracket: count(/\[/g) - count(/\]/g),
  };
}

// ── Fixture hole mechanics ───────────────────────────────────────────
// Fixtures are COMPLETE, valid Java files. ⟦h:NAME⟧ ... ⟦/h⟧ marks a hole holding the
// ground-truth code. A case blanks one hole (cursor goes there); every other hole is
// filled with its ground truth, so each case sees a realistic, otherwise-complete file.
const HOLE_RE = /⟦h:(\w+)⟧([\s\S]*?)⟦\/h⟧/g;
function materialize(fixtureText, holeName) {
  let found = false;
  const withCursor = fixtureText.replace(HOLE_RE, (m, name, content) => {
    if (name === holeName) {
      found = true;
      return CURSOR;
    }
    return content;
  });
  if (!found && holeName) throw new Error(`hole ${holeName} not found in fixture`);
  const reference = fixtureText.replace(HOLE_RE, (m, name, content) => content);
  const holeContent = (HOLE_RE.lastIndex = 0, (fixtureText.match(new RegExp(`⟦h:${holeName}⟧([\\s\\S]*?)⟦\\/h⟧`)) || [])[1] || "");
  return { withCursor, reference, holeContent };
}

// ── Strict Java invariants ───────────────────────────────────────────
const ANNOTATION_ONLY_LINE = /^\s*@\w+(?:\.\w+)*(?:\([^\n]*\))?\s*$/;

function checkJavaInvariants(tc, mat, doc, pos, items, callsSlice) {
  const failures = [];
  const expectNonEmpty = tc.expectNonEmpty !== false;
  const lastCall = callsSlice[callsSlice.length - 1];

  if (callsSlice.some((c) => c.error)) {
    failures.push(`HTTP_ERROR: ${callsSlice.find((c) => c.error).error}`);
  }
  if (tc.expectChatRoute) {
    const firstMsg = callsSlice[0]?.requestBody?.messages;
    const sys = firstMsg?.[0]?.content || "";
    const usr = firstMsg?.[1]?.content || "";
    const isCommentChat = !usr.includes("<CURSOR>") && (sys.includes("代码生成器") || /comment|注释/i.test(sys + usr));
    if (!isCommentChat) {
      failures.push("NOT_ROUTED_TO_COMMENT_TO_CODE: comment/Javadoc/annotation before cursor fell through to FIM instead of comment-to-code chat");
    } else if (/任务（根据注释）:\s*\n\s*\n/.test(usr)) {
      failures.push("EMPTY_COMMENT_INSTRUCTION: routed to comment-to-code but extracted instruction was empty");
    }
  }
  if (!items || items.length === 0 || !String(items[0].insertText || "").trim()) {
    if (expectNonEmpty) {
      failures.push(`EMPTY_RESULT: returned ${items ? items.length : String(items)} items (raw=${JSON.stringify(lastCall ? lastCall.rawContent : "(no http call)")})`);
    }
    return { failures, splicedInfo: null };
  }

  const item = items[0];
  const insertText = String(item.insertText);
  const splicedInfo = simulateSplice(doc, pos, item);
  const { spliced } = splicedInfo;
  const eol = doc.text.includes("\r\n") ? "\r\n" : "\n";

  // 1. Tag / token / fence leaks
  for (const leak of detectLeaks(insertText)) failures.push(`${leak}: found in insertText`);

  // 2. Prose narration instead of code
  if (/^\s*(?:Here(?:'s| is)|Sure[,!. ]|Certainly|The following|Below is|以下|好的|下面是|这是)/i.test(insertText)) {
    failures.push(`NARRATION_PROSE: insertText starts with prose ${JSON.stringify(insertText.slice(0, 40))}`);
  }

  // 3. Stray CR
  if (/\r(?!\n)/.test(insertText)) failures.push("STRAY_CR: insertText has lone \\r");

  // 4. Tabs injected into a space-indented file
  if (/\t/.test(insertText) && !/\t/.test(doc.text)) {
    failures.push(`TAB_IN_SPACE_FILE: insertText contains tab in a space-indented file`);
  }

  const curLineText = doc.lineAt(pos.line).text;
  const lineBefore = curLineText.slice(0, pos.character);
  const lineAfter = curLineText.slice(pos.character);
  const insLines = insertText.split("\n");

  // 5. In-call / mid-expression cursors must stay on a single line (unless fluent Comparator chain allowed)
  if (tc.inCall && !tc.allowMultilineInCall && /\n/.test(insertText)) {
    failures.push(`MULTILINE_INSIDE_CALL_ARGS: ${JSON.stringify(insertText.slice(0, 80))}`);
  }

  // 6. Blank indented line: double indent / spurious leading newline
  if (!item.range && curLineText.trim() === "" && pos.character > 0) {
    if (/^[ \t]+\S/.test(insertText)) {
      failures.push(
        `DOUBLE_INDENTATION: blank line already indented (len=${lineBefore.length}), insertText adds leading whitespace ${JSON.stringify(insertText.match(/^[ \t]+/)[0])}`
      );
    }
    if (insertText.startsWith("\n") && tc.allowLeadingNewlineOnBlank !== true) {
      failures.push(`SPURIOUS_LEADING_NEWLINE_ON_BLANK_LINE: cursor on blank indented line (len=${lineBefore.length}) but insertText starts with \\n`);
    }
  }

  // 7. Line-end glued tokens (@Overridepublic, {stmt, ;stmt, */public ...)
  if (!item.range && lineBefore.trim().length > 0 && lineAfter.trim().length === 0) {
    const trimmedBefore = lineBefore.trimEnd();
    const startsWithNewline = insertText.startsWith("\n");
    const isInlineComment = !/\n/.test(insertText) && /^\s*(?:\/\/|\/\*)/.test(insertText);
    if (ANNOTATION_ONLY_LINE.test(lineBefore) && !startsWithNewline && !isInlineComment) {
      failures.push(`GLUED_AFTER_ANNOTATION: ${JSON.stringify(lineBefore.trim())} + ${JSON.stringify(insertText.slice(0, 40))} (e.g. @Overridepublic)`);
    } else if (trimmedBefore.endsWith("{") && /\n/.test(insertText) && !startsWithNewline) {
      failures.push(`GLUED_MULTILINE_AFTER_BRACE: ${JSON.stringify(lineBefore.trim())} + ${JSON.stringify(insertText.slice(0, 40))}`);
    } else if ((trimmedBefore.endsWith(";") || trimmedBefore.endsWith("}") || trimmedBefore.endsWith("*/")) && !startsWithNewline && !isInlineComment) {
      failures.push(`GLUED_AFTER_TERMINATOR: ${JSON.stringify(lineBefore.trim().slice(-30))} + ${JSON.stringify(insertText.slice(0, 40))}`);
    }
    if (/^(?: {2,}|\t+)\S/.test(insertText) && !isInlineComment && !startsWithNewline && !tc.inCall) {
      failures.push(`GLUED_TOKEN_SPACES_AT_LINE_END: ${JSON.stringify(lineBefore.slice(-30))} + ${JSON.stringify(insertText.slice(0, 40))}`);
    }
  }

  // 8. Lexical sanity of the whole spliced file
  const lexSpliced = lexJava(spliced);
  const lexRef = lexJava(mat.reference);
  if (lexSpliced.unterminated && !lexRef.unterminated) {
    failures.push(`UNTERMINATED_LITERAL: spliced file has unterminated ${lexSpliced.unterminated}`);
  }
  const balS = netBalance(lexSpliced.code);
  const balR = netBalance(lexRef.code);
  const dBrace = balS.brace - balR.brace;
  const dParen = balS.paren - balR.paren;
  const dBracket = balS.bracket - balR.bracket;
  if (dBrace !== 0 || dParen !== 0 || dBracket !== 0) {
    failures.push(`BRACKET_IMBALANCE: spliced file net {}=${dBrace >= 0 ? "+" : ""}${dBrace} ()=${dParen >= 0 ? "+" : ""}${dParen} []=${dBracket >= 0 ? "+" : ""}${dBracket}`);
  }

  // 9. Statement-level checks on the lines touched by the insertion
  const spLinesRaw = spliced.split(/\r?\n/);
  const spLinesLex = lexSpliced.code.split("\n");
  const touchedFrom = pos.line;
  const touchedTo = Math.min(spLinesRaw.length - 1, pos.line + insLines.length - 1 + (item.range ? item.range.end.line - item.range.start.line : 0));
  if (tc.inCall) {
    const stmtLex = spLinesLex.slice(touchedFrom, touchedTo + 1).join("\n");
    const b = netBalance(stmtLex);
    if (b.paren > 0) failures.push(`MISSING_CLOSER_ON_CALL_LINE: cursor line has ${b.paren} unclosed '(' -> ${JSON.stringify(spLinesRaw[touchedFrom].trim())}`);
    if (b.paren < 0) failures.push(`DOUBLED_CLOSER_OVERLAP: cursor line has ${-b.paren} extra ')' (auto-closed pair doubled) -> ${JSON.stringify(spLinesRaw[touchedFrom].trim())}`);
  }
  for (let li = touchedFrom; li <= touchedTo; li++) {
    const code = spLinesLex[li] || "";
    if (/;\s*;/.test(code) && !/\bfor\s*\(/.test(code)) {
      failures.push(`DOUBLED_SEMICOLON: line ${li + 1} ${JSON.stringify((spLinesRaw[li] || "").trim())}`);
      break;
    }
  }
  const glued = /@[A-Za-z]\w*(?:\([^()\n]*\))?(?:public|private|protected|static|final|default|abstract|void)\b/;
  for (let li = Math.max(0, touchedFrom - 1); li <= touchedTo; li++) {
    if (glued.test(spLinesLex[li] || "") ) {
      failures.push(`GLUED_ANNOTATION_TOKEN: ${JSON.stringify((spLinesRaw[li] || "").trim().slice(0, 80))}`);
      break;
    }
  }

  // 10. Indentation sanity for newly inserted lines (4-space Java files)
  if (!item.range) {
    const unit = tc.indentUnit || 4;
    let inTextBlock = false;
    for (let pre = 0; pre < touchedFrom; pre++) {
      if (((spLinesRaw[pre] || "").match(/"""/g) || []).length % 2 === 1) inTextBlock = !inTextBlock;
    }
    let prevEndsContinuation =
      touchedFrom > 0 && /(?:,|\(|\+|&&|\|\||->|\?|:|=)\s*$/.test((spLinesRaw[touchedFrom - 1] || "").trim());
    for (let li = touchedFrom; li <= touchedTo; li++) {
      const raw = spLinesRaw[li] || "";
      const tbToggles = (raw.match(/"""/g) || []).length;
      const wasInTb = inTextBlock;
      if (tbToggles % 2 === 1) inTextBlock = !inTextBlock;
      const isFirst = li === touchedFrom;
      const trimmed = raw.trim();
      const ind = raw.match(/^[ \t]*/)[0];
      const skip =
        !trimmed || wasInTb || trimmed.startsWith("*") || trimmed.startsWith(".") || prevEndsContinuation || (isFirst && lineBefore.trim().length > 0);
      prevEndsContinuation = /(?:,|\(|\+|&&|\|\||->|\?|:|=)\s*$/.test(trimmed);
      if (skip) continue;
      if (ind.length % unit !== 0 && !/^[ ]*(?:case|default)\b/.test(raw)) {
        failures.push(`INDENT_NOT_UNIT_MULTIPLE: line ${li + 1} indent=${ind.length} not multiple of ${unit}: ${JSON.stringify(raw.slice(0, 60))}`);
        break;
      }
    }
  }

  // 11. Repeats code that is already right before / immediately after the cursor
  {
    const firstIns = insLines.map((l) => l.trim()).find((l) => l.length >= 14) || "";
    if (firstIns && lineBefore.trim().length === 0) {
      const prevLines = [];
      for (let i = pos.line - 1; i >= 0 && prevLines.length < 3; i--) {
        const t = doc.lineAt(i).text.trim();
        if (t) prevLines.push(t);
      }
      if (prevLines.includes(firstIns) && !/^[})\]{;]*$/.test(firstIns)) {
        failures.push(`REPEATS_PREVIOUS_LINE: first inserted line ${JSON.stringify(firstIns)} already exists right above the cursor`);
      }
    }
    if (!item.range) {
      const afterText = doc.getText().slice(doc.offsetAt(pos));
      const firstSuffixLine = afterText.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || "";
      const lastInsLine = [...insLines].reverse().map((l) => l.trim()).find(Boolean) || "";
      if (firstSuffixLine.length >= 12 && lastInsLine === firstSuffixLine) {
        failures.push(`REPEATS_SUFFIX: last inserted line ${JSON.stringify(lastInsLine)} duplicates immediate suffix line`);
      } else if (dBrace < 0 && lastInsLine === "}" && firstSuffixLine === "}") {
        failures.push("DUPLICATED_CLOSING_BRACE_OVERLAP: completion trailing '}' duplicates immediate closing '}' in suffix");
      }
    }
  }

  // 12. Code expected, not a comment-only echo
  if (tc.expectCode && isCommentOnlyJava(insertText)) {
    failures.push(`COMMENT_ONLY_OUTPUT: ${JSON.stringify(insertText.slice(0, 60))}`);
  }

  // 13. Semantic must-match regexes (kept deliberately lenient)
  for (const [re, label] of tc.mustMatch || []) {
    if (!re.test(insertText)) failures.push(`MISSING_EXPECTED_CONTENT(${label}): ${re} not in ${JSON.stringify(insertText.slice(0, 80))}`);
  }
  for (const [re, label] of tc.mustNotMatch || []) {
    if (re.test(insertText)) failures.push(`FORBIDDEN_CONTENT(${label}): ${re} found in ${JSON.stringify(insertText.slice(0, 80))}`);
  }

  // 14. Case-specific custom assertions (e.g. prompt header / scope / outline checks)
  if (typeof tc.checkFn === "function") {
    const extra = tc.checkFn({ tc, mat, doc, pos, item, insertText, splicedInfo, callsSlice });
    if (Array.isArray(extra)) failures.push(...extra);
    else if (typeof extra === "string" && extra) failures.push(extra);
  }

  return { failures, splicedInfo };
}

// ══════════════════════════════════════════════════════════════════════
// FIXTURES — complete, realistic Java files with ⟦h:ID⟧ground truth⟦/h⟧ holes
// (String.raw: Java backslashes / escapes stay verbatim)
// ══════════════════════════════════════════════════════════════════════

// F1: Spring Boot REST controller (J1 + J501 + J508)
const FX_ORDER_CONTROLLER = String.raw`package com.acme.order.controller;

import com.acme.common.ApiResult;
import com.acme.order.dto.CreateOrderRequest;
import com.acme.order.dto.OrderQuery;
import com.acme.order.dto.RefundRequest;
import com.acme.order.dto.UpdateAddressRequest;
import com.acme.order.exception.OrderNotFoundException;
import com.acme.order.service.OrderService;
import com.acme.order.vo.OrderVo;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.data.domain.Page;
import org.springframework.data.domain.PageRequest;
import org.springframework.data.domain.Pageable;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.validation.FieldError;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/v1/orders")
public class OrderController {

    private static final Logger log = LoggerFactory.getLogger(OrderController.class);
    private static final String BEARER_PREFIX = "Bearer ";

    private final OrderService orderService;

    public OrderController(OrderService orderService) {
        this.orderService = orderService;
    }

    @GetMapping("/{id}")
    public ResponseEntity<ApiResult<OrderVo>> getOrder(@PathVariable("id") Long id) {
        log.info("query order id={}", id);
        ⟦h:J101⟧OrderVo vo = orderService.getById(id);
        return ResponseEntity.ok(ApiResult.success(vo));⟦/h⟧
    }

    @GetMapping
    public ResponseEntity<ApiResult<Page<OrderVo>>> listOrders(
            @RequestParam(defaultValue = "0") int page,
            @RequestParam(defaultValue = "20") int size,
            @RequestParam(required = false) String status) {
        Pageable pageable = PageRequest.of(page, size);
        ⟦h:J102⟧Page<OrderVo> result = orderService.search(status, pageable);
        return ResponseEntity.ok(ApiResult.success(result));⟦/h⟧
    }

    @GetMapping("/search")
    public ResponseEntity<ApiResult<Page<OrderVo>>> searchOrders(@Valid OrderQuery query, Pageable pageable) {
        return ResponseEntity.ok(ApiResult.success(orderService.search(⟦h:J110⟧query.getStatus(), query.getKeyword(), pageable⟦/h⟧)));
    }

    @PostMapping
    public ResponseEntity<ApiResult<OrderVo>> createOrder(
            @Valid @RequestBody CreateOrderRequest request,
            @RequestHeader("X-User-Id") Long userId) {
        log.info("create order userId={}, items={}", userId, request.getItems().size());
        ⟦h:J103⟧OrderVo created = orderService.create(userId, request);
        return ResponseEntity.status(HttpStatus.CREATED).body(ApiResult.success(created));⟦/h⟧
    }

    @PutMapping("/{id}/cancel")
    public ResponseEntity<ApiResult<Void>> cancelOrder(@PathVariable Long id,
                                                       @RequestHeader("Authorization") String authorization) {
        String token = extractToken(authorization);
        ⟦h:J104⟧if (token == null) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).body(ApiResult.fail(401, "invalid token"));
        }
        orderService.cancel(id, token);
        return ResponseEntity.ok(ApiResult.success(null));⟦/h⟧
    }

    @PatchMapping("/{id}/address")
    public ResponseEntity<ApiResult<OrderVo>> updateAddress(@PathVariable Long id, @Valid @RequestBody UpdateAddressRequest request) {⟦h:J108⟧
        OrderVo vo = orderService.updateAddress(id, request.getAddress());
        return ResponseEntity.ok(ApiResult.success(vo));⟦/h⟧
    }

    @GetMapping("/mine")
    public ResponseEntity<ApiResult<List<OrderVo>>> myOrders(HttpServletRequest request) {
        ⟦h:J107⟧String userId = request.getHeader("X-User-Id");
        if (userId == null || userId.isBlank()) {
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).body(ApiResult.fail(401, "missing X-User-Id"));
        }
        return ResponseEntity.ok(ApiResult.success(orderService.listByUser(Long.valueOf(userId))));⟦/h⟧
    }

    /**
     * Refund an order partially or fully.
     */
    @PostMapping("/{id}/refund")
    ⟦h:J508⟧public ResponseEntity<ApiResult<OrderVo>> refund(@PathVariable Long id, @Valid @RequestBody RefundRequest request) {
        return ResponseEntity.ok(ApiResult.success(orderService.refund(id, request)));
    }⟦/h⟧

    @DeleteMapping("/{id}")⟦h:J109⟧
    public ResponseEntity<Void> deleteOrder(@PathVariable Long id) {
        orderService.delete(id);
        return ResponseEntity.noContent().build();
    }⟦/h⟧

    /**
     * Extract bearer token from the Authorization header.
     *
     * @param authorization raw Authorization header value
     * @return token without the Bearer prefix, or null when the header is missing or malformed
     */
    ⟦h:J501⟧private String extractToken(String authorization) {
        if (authorization == null || !authorization.startsWith(BEARER_PREFIX)) {
            return null;
        }
        return authorization.substring(BEARER_PREFIX.length()).trim();
    }⟦/h⟧

    @ExceptionHandler(OrderNotFoundException.class)
    public ResponseEntity<ApiResult<Void>> handleNotFound(OrderNotFoundException ex) {
        log.warn("order not found: {}", ex.getMessage());
        ⟦h:J105⟧return ResponseEntity.status(HttpStatus.NOT_FOUND)
                .body(ApiResult.fail(404, ex.getMessage()));⟦/h⟧
    }

    @ExceptionHandler(MethodArgumentNotValidException.class)
    public ResponseEntity<ApiResult<Map<String, String>>> handleValidation(MethodArgumentNotValidException ex) {
        Map<String, String> errors = new LinkedHashMap<>();
        ⟦h:J106⟧for (FieldError fe : ex.getBindingResult().getFieldErrors()) {
            errors.put(fe.getField(), fe.getDefaultMessage());
        }⟦/h⟧
        return ResponseEntity.badRequest().body(ApiResult.fail(400, "validation failed", errors));
    }
}
`;

// F2: Spring service impl with transactions + DTO mapping (J2 + J502)
const FX_ORDER_SERVICE = String.raw`package com.acme.order.service.impl;

import com.acme.order.client.InventoryClient;
import com.acme.order.domain.Order;
import com.acme.order.domain.OrderStatus;
import com.acme.order.domain.Payment;
import com.acme.order.dto.CreateOrderRequest;
import com.acme.order.dto.OrderItemRequest;
import com.acme.order.exception.OrderNotFoundException;
import com.acme.order.exception.RefundExceedsPaidException;
import com.acme.order.repository.OrderRepository;
import com.acme.order.repository.PaymentRepository;
import com.acme.order.service.OrderService;
import com.acme.order.vo.OrderVo;
import java.math.BigDecimal;
import java.math.RoundingMode;
import java.time.LocalDateTime;
import java.util.List;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderServiceImpl implements OrderService {

    private static final Logger log = LoggerFactory.getLogger(OrderServiceImpl.class);
    private static final BigDecimal FREE_SHIPPING_THRESHOLD = new BigDecimal("99.00");

    private final OrderRepository orderRepository;
    private final PaymentRepository paymentRepository;
    ⟦h:J210⟧private final InventoryClient inventoryClient;⟦/h⟧

    public OrderServiceImpl(OrderRepository orderRepository,
                            PaymentRepository paymentRepository,
                            InventoryClient inventoryClient) {⟦h:J201⟧
        this.orderRepository = orderRepository;
        this.paymentRepository = paymentRepository;
        this.inventoryClient = inventoryClient;⟦/h⟧
    }

    @Override
    @Transactional(rollbackFor = Exception.class)
    public OrderVo create(Long userId, CreateOrderRequest request) {
        ⟦h:J202⟧if (request == null || request.getItems() == null || request.getItems().isEmpty()) {
            throw new IllegalArgumentException("order items must not be empty");
        }
        if (userId == null) {
            throw new IllegalArgumentException("userId must not be null");
        }⟦/h⟧
        for (OrderItemRequest item : request.getItems()) {
            ⟦h:J212⟧inventoryClient.reserve(item.getSku(), item.getQuantity());⟦/h⟧
        }
        BigDecimal total = ⟦h:J205⟧request.getItems().stream()
            .map(i -> i.getUnitPrice().multiply(BigDecimal.valueOf(i.getQuantity())))
            .reduce(BigDecimal.ZERO, BigDecimal::add);⟦/h⟧
        BigDecimal discount = calcDiscount(total, request.getCouponCode());
        BigDecimal payable = ⟦h:J206⟧total.subtract(discount).max(BigDecimal.ZERO).setScale(2, RoundingMode.HALF_UP);⟦/h⟧
        Order order = new Order();
        order.setUserId(userId);
        order.setTotalAmount(total);
        order.setPayableAmount(payable);
        order.setStatus(OrderStatus.CREATED);
        order.setCreatedAt(LocalDateTime.now());
        Order saved = orderRepository.save(order);
        log.info("order created id={}, userId={}, payable={}", saved.getId(), userId, payable);
        return toVo(saved);
    }

    @Override
    @Transactional(readOnly = true)
    public OrderVo getById(Long id) {
        Order order = orderRepository.findById(id)
            .orElseThrow(() -> new ⟦h:J207⟧OrderNotFoundException(id)⟦/h⟧);
        return toVo(order);
    }

    @Override
    @Transactional
    public void cancel(Long id, String token) {⟦h:J208⟧
        Order order = orderRepository.findById(id)
            .orElseThrow(() -> new OrderNotFoundException(id));
        if (order.getStatus() == OrderStatus.SHIPPED) {
            throw new IllegalStateException("shipped order cannot be cancelled: " + id);
        }
        order.setStatus(OrderStatus.CANCELLED);
        orderRepository.save(order);⟦/h⟧
    }

    /**
     * Mark an order as paid and persist the payment record.
     *
     * @param orderId order primary key
     * @param channel payment channel code, e.g. ALIPAY / WECHAT
     * @return the updated order view
     */
    @Transactional
    ⟦h:J509⟧public OrderVo markPaid(Long orderId, String channel) {
        Order order = orderRepository.findById(orderId)
            .orElseThrow(() -> new OrderNotFoundException(orderId));
        order.setStatus(OrderStatus.PAID);
        paymentRepository.save(new Payment(orderId, channel, order.getPayableAmount()));
        return toVo(orderRepository.save(order));
    }⟦/h⟧

    @Override
    @Transactional
    public OrderVo applyRefund(Long orderId, BigDecimal amount) {
        Order order = orderRepository.findById(orderId)
            .orElseThrow(() -> new OrderNotFoundException(orderId));
        ⟦h:J209⟧if (amount == null || amount.signum() <= 0) {
            throw new IllegalArgumentException("refund amount must be positive");
        }
        if (amount.compareTo(order.getPayableAmount()) > 0) {
            throw new RefundExceedsPaidException(orderId, amount);
        }⟦/h⟧
        order.setRefundedAmount(amount);
        return toVo(orderRepository.save(order));
    }

    @Override⟦h:J211⟧
    public List<OrderVo> listByUser(Long userId) {
        return orderRepository.findByUserId(userId).stream().map(this::toVo).toList();
    }⟦/h⟧

    private BigDecimal calcDiscount(BigDecimal total, String couponCode) {
        // 1. 没有优惠券或金额为空时，直接返回 0
        // 2. 优惠券以 VIP 开头，打 9 折（折扣额 = 总额 * 0.1）
        // 3. 满 99 元的 FREE99 优惠券，折扣固定 10 元
        ⟦h:J502⟧if (couponCode == null || couponCode.isBlank() || total == null) {
            return BigDecimal.ZERO;
        }
        if (couponCode.startsWith("VIP")) {
            return total.multiply(new BigDecimal("0.10")).setScale(2, RoundingMode.HALF_UP);
        }
        if ("FREE99".equals(couponCode) && total.compareTo(FREE_SHIPPING_THRESHOLD) >= 0) {
            return new BigDecimal("10.00");
        }
        return BigDecimal.ZERO;⟦/h⟧
    }

    private OrderVo toVo(Order order) {
        OrderVo vo = new OrderVo();
        vo.setId(order.getId());
        vo.setUserId(order.getUserId());
        ⟦h:J203⟧vo.setStatus(order.getStatus().name());
        vo.setTotalAmount(order.getTotalAmount());
        vo.setPayableAmount(order.getPayableAmount());
        vo.setCreatedAt(order.getCreatedAt());
        return vo;⟦/h⟧
    }

    private OrderVo toVoBuilder(Order order) {
        return OrderVo.builder()
            ⟦h:J204⟧.id(order.getId())
            .userId(order.getUserId())
            .status(order.getStatus().name())
            .totalAmount(order.getTotalAmount())
            .payableAmount(order.getPayableAmount())
            .createdAt(order.getCreatedAt())
            .build();⟦/h⟧
    }
}
`;

// P1: pure-JDK order analytics (J3)
const FX_ORDER_ANALYTICS = String.raw`import java.math.BigDecimal;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.stream.Collectors;

public class OrderAnalytics {

    public record OrderLine(String sku, int quantity, BigDecimal unitPrice) {
        BigDecimal subtotal() {
            return unitPrice.multiply(BigDecimal.valueOf(quantity));
        }
    }

    public record Order(String id, String userId, String status, BigDecimal amount,
                        List<OrderLine> lines, LocalDate createdAt) {
    }

    public static class OrderNotFoundException extends RuntimeException {
        public OrderNotFoundException(String id) {
            super("order not found: " + id);
        }
    }

    private final List<Order> orders;
    private final Map<String, List<Order>> userIndex = new HashMap<>();

    public OrderAnalytics(List<Order> orders) {
        this.orders = List.copyOf(orders);
        buildIndex();
    }

    private void buildIndex() {
        userIndex.clear();
        for (Order order : orders) {
            ⟦h:J305⟧userIndex.computeIfAbsent(order.userId(), k -> new ArrayList<>()).add(order);⟦/h⟧
        }
    }

    public Map<String, List<Order>> groupByStatus() {
        return orders.stream()
            ⟦h:J301⟧.collect(Collectors.groupingBy(Order::status));⟦/h⟧
    }

    public Map<String, BigDecimal> totalByUser() {
        ⟦h:J302⟧return orders.stream().collect(Collectors.toMap(
            Order::userId,
            Order::amount,
            BigDecimal::add));⟦/h⟧
    }

    public List<Order> latestOrders(int limit) {
        return orders.stream()
            .sorted(⟦h:J303⟧Comparator.comparing(Order::createdAt).reversed().thenComparing(Order::id)⟦/h⟧)
            .limit(limit)
            .toList();
    }

    public Optional<Order> findById(String id) {
        return orders.stream().filter(o -> o.id().equals(id)).findFirst();
    }

    public String statusOf(String id) {
        return ⟦h:J304⟧findById(id)
            .map(Order::status)
            .orElseThrow(() -> new OrderNotFoundException(id));⟦/h⟧
    }

    public List<String> paidOrderIds() {
        ⟦h:J306⟧return orders.stream()
            .filter(o -> "PAID".equals(o.status()))
            .map(Order::id)
            .collect(Collectors.toList());⟦/h⟧
    }

    public Map<String, Long> countByStatus() {
        return orders.stream()
            .collect(Collectors.groupingBy(Order::status, ⟦h:J307⟧Collectors.counting()⟦/h⟧));
    }

    public BigDecimal totalRevenue() {
        return orders.stream()
            .map(Order::amount)
            ⟦h:J308⟧.reduce(BigDecimal.ZERO, BigDecimal::add);⟦/h⟧
    }

    public Set<String> distinctSkus() {
        ⟦h:J309⟧return orders.stream()
            .flatMap(o -> o.lines().stream())
            .map(OrderLine::sku)
            .collect(Collectors.toSet());⟦/h⟧
    }

    public Map<Boolean, List<Order>> splitByHighValue(BigDecimal threshold) {
        ⟦h:J310⟧return orders.stream()
            .collect(Collectors.partitioningBy(o -> o.amount().compareTo(threshold) >= 0));⟦/h⟧
    }

    public List<Order> withoutCancelled() {
        List<Order> copy = new ArrayList<>(orders);
        ⟦h:J311⟧copy.removeIf(o -> "CANCELLED".equals(o.status()));
        return copy;⟦/h⟧
    }

    public List<String> topSpenders(int n) {
        Map<String, BigDecimal> totals = totalByUser();
        return totals.entrySet().stream()
            .sorted(⟦h:J312⟧Map.Entry.<String, BigDecimal>comparingByValue().reversed()⟦/h⟧)
            .limit(n)
            .map(Map.Entry::getKey)
            .toList();
    }

    public static void main(String[] args) {
        List<Order> sample = List.of(
            new Order("A1", "u1", "PAID", new BigDecimal("30.00"),
                List.of(new OrderLine("sku-1", 2, new BigDecimal("15.00"))), LocalDate.of(2025, 1, 2)),
            new Order("A2", "u2", "CANCELLED", new BigDecimal("12.50"),
                List.of(new OrderLine("sku-2", 1, new BigDecimal("12.50"))), LocalDate.of(2025, 1, 3)));
        OrderAnalytics analytics = new OrderAnalytics(sample);
        System.out.println(analytics.groupByStatus());
        System.out.println(analytics.totalRevenue());
    }
}
`;

// P2: pure-JDK modern Java 17/21 (J4)
const FX_MODERN = String.raw`import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.List;
import java.util.Objects;

public class ModernJava {

    public record Money(BigDecimal amount, String currency) {
        public Money {
            ⟦h:J401⟧Objects.requireNonNull(amount, "amount");
            Objects.requireNonNull(currency, "currency");
            if (amount.signum() < 0) {
                throw new IllegalArgumentException("amount must be non-negative: " + amount);
            }
            amount = amount.setScale(2, RoundingMode.HALF_UP);⟦/h⟧
        }

        public Money plus(Money other) {
            if (!currency.equals(other.currency)) {
                throw new IllegalArgumentException("currency mismatch");
            }
            return new Money(amount.add(other.amount), currency);
        }
    }

    public enum OrderStatus {
        CREATED(0, "待支付"),
        PAID(1, "已支付"),
        SHIPPED(2, "已发货"),
        DONE(3, "已完成"),
        CANCELLED(9, "已取消");

        private final int code;
        private final String label;

        OrderStatus(int code, String label) {⟦h:J403⟧
            this.code = code;
            this.label = label;⟦/h⟧
        }

        public int code() {
            return code;
        }

        public String label() {
            return label;
        }

        public static OrderStatus fromCode(int code) {
            ⟦h:J402⟧for (OrderStatus s : values()) {
                if (s.code == code) {
                    return s;
                }
            }
            throw new IllegalArgumentException("unknown status code: " + code);⟦/h⟧
        }
    }

    public sealed interface Shape permits Circle, Rect, Square {
    }

    public record Circle(double radius) implements Shape { }
    public record Rect(double width, double height) implements Shape { }
    public record Square(double side) implements Shape { }

    public static double area(Shape shape) {
        return switch (shape) {
            ⟦h:J404⟧case Circle c -> Math.PI * c.radius() * c.radius();
            case Rect r -> r.width() * r.height();
            case Square s -> s.side() * s.side();⟦/h⟧
        };
    }

    public static String describe(OrderStatus status) {
        return switch (status) {
            ⟦h:J405⟧case CREATED -> "waiting for payment";
            case PAID -> "paid, preparing shipment";
            case SHIPPED -> "on the way";
            case DONE -> "completed";
            case CANCELLED -> "cancelled";⟦/h⟧
        };
    }

    public static <T extends Comparable<? super T>> T max(List<T> items) {
        ⟦h:J406⟧if (items.isEmpty()) {
            throw new IllegalArgumentException("items must not be empty");
        }
        T best = items.get(0);
        for (T item : items) {
            if (item.compareTo(best) > 0) {
                best = item;
            }
        }
        return best;⟦/h⟧
    }

    public static final class Customer {
        private final String id;
        private final String name;
        private final String email;

        private Customer(Builder b) {
            this.id = b.id;
            this.name = b.name;
            this.email = b.email;
        }

        public static Builder builder() {
            return new Builder();
        }

        @Override
        public String toString() { return "Customer{" + id + ", " + name + ", " + email + "}"; }

        public static final class Builder {
            private String id;
            private String name;
            private String email;

            public Builder id(String id) {
                this.id = id;
                return this;
            }

            ⟦h:J407⟧public Builder name(String name) {
                this.name = name;
                return this;
            }

            public Builder email(String email) {
                this.email = email;
                return this;
            }

            public Customer build() {
                return new Customer(this);
            }⟦/h⟧
        }
    }

    public static String ordersByStatusSql() {
        return """
            SELECT o.id, o.user_id, o.status
            FROM orders o
            WHERE ⟦h:J408⟧o.status = ?
              AND o.created_at >= ?
            ORDER BY o.created_at DESC⟦/h⟧
            """;
    }

    public static String sampleJson() {
        return """
            {
              "id": "A100",
              ⟦h:J409⟧"status": "PAID",
              "items": [1, 2, 3]⟦/h⟧
            }
            """;
    }

    public static String format(Object value) {
        ⟦h:J410⟧if (value instanceof Integer i) {
            return "int:" + i;
        } else if (value instanceof String s && !s.isBlank()) {
            return "str:" + s.trim();
        } else if (value instanceof Money m) {
            return m.amount() + " " + m.currency();
        }
        return String.valueOf(value);⟦/h⟧
    }

    public static void main(String[] args) {
        System.out.println(area(new Circle(1.5)));
        System.out.println(describe(OrderStatus.fromCode(1)));
        System.out.println(max(List.of(3, 9, 4)));
        System.out.println(Customer.builder().id("c1").name("Li").email("li@example.com").build());
        System.out.println(format(new Money(new BigDecimal("3"), "CNY")));
    }
}
`;

// P3: pure-JDK business utilities (J5 comment-driven generation)
const FX_BIZ_UTILS = String.raw`import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.regex.Pattern;

public final class BizUtils {

    private static final Pattern PHONE = Pattern.compile("^1[3-9]\\d{9}$");

    private BizUtils() {
    }

    /**
     * Validate a mainland China mobile phone number.
     *
     * @param phone raw phone number, may be null
     * @return true when the phone is 11 digits starting with 1[3-9]
     */
    ⟦h:J504⟧public static boolean isValidPhone(String phone) {
        return phone != null && PHONE.matcher(phone).matches();
    }⟦/h⟧

    /** 判断字符串是否为空白 */
    ⟦h:J507⟧public static boolean isBlank(String s) {
        return s == null || s.trim().isEmpty();
    }⟦/h⟧

    public static String maskPhone(String phone) {
        if (!isValidPhone(phone)) {
            return phone;
        }
        return phone.substring(0, 3) + "****" + phone.substring(7);
    }

    public static BigDecimal totalPayable(List<BigDecimal> amounts) {
        BigDecimal total = BigDecimal.ZERO;
        // 遍历订单金额，累加所有非空金额并保留两位小数（四舍五入）
        ⟦h:J506⟧for (BigDecimal amount : amounts) {
            if (amount != null) {
                total = total.add(amount);
            }
        }
        return total.setScale(2, RoundingMode.HALF_UP);⟦/h⟧
    }

    public static <T extends Comparable<T>> List<T> topN(List<T> items, int n) {
        /* 复制一份列表，按从大到小排序，然后截取前 n 个元素返回 */
        ⟦h:J503⟧List<T> copy = new ArrayList<>(items);
        copy.sort(Collections.reverseOrder());
        return copy.subList(0, Math.min(n, copy.size()));⟦/h⟧
    }

    public static String normalizeCoupon(String code) {
        // TODO: trim whitespace, upper-case the code and strip any dashes
        ⟦h:J510⟧if (code == null) {
            return "";
        }
        return code.trim().toUpperCase().replace("-", "");⟦/h⟧
    }

    public static BigDecimal applyDiscount(BigDecimal price, int percentOff) {
        // 1. 价格为空或折扣不在 0~100 之间时抛出 IllegalArgumentException
        // 2. 实付金额 = 价格 * (100 - 折扣) / 100
        // 3. 结果保留两位小数，四舍五入
        ⟦h:J511⟧if (price == null || percentOff < 0 || percentOff > 100) {
            throw new IllegalArgumentException("invalid price or discount");
        }
        return price.multiply(BigDecimal.valueOf(100 - percentOff))
            .divide(BigDecimal.valueOf(100), 2, RoundingMode.HALF_UP);⟦/h⟧
    }

    /**
     * Split a list into consecutive chunks of at most {@code size} elements.
     *
     * @param <T>  element type
     * @param list source list
     * @param size maximum chunk size, must be positive
     * @return list of chunks, never null
     * @throws IllegalArgumentException if size is not positive
     */
    ⟦h:J512⟧public static <T> List<List<T>> chunk(List<T> list, int size) {
        if (size <= 0) {
            throw new IllegalArgumentException("size must be positive");
        }
        List<List<T>> chunks = new ArrayList<>();
        for (int i = 0; i < list.size(); i += size) {
            chunks.add(new ArrayList<>(list.subList(i, Math.min(i + size, list.size()))));
        }
        return chunks;
    }⟦/h⟧

    public static final class Version implements Comparable<Version> {
        private final int major;
        private final int minor;

        public Version(int major, int minor) {
            this.major = major;
            this.minor = minor;
        }

        /**
         * Compare by major version first, then by minor version.
         */
        @Override
        ⟦h:J505⟧public int compareTo(Version other) {
            int c = Integer.compare(major, other.major);
            return c != 0 ? c : Integer.compare(minor, other.minor);
        }⟦/h⟧

        @Override
        public String toString() {
            return major + "." + minor;
        }
    }
}
`;

// P4: pure-JDK concurrency + IO + JDBC (J7)
const FX_CONCURRENCY = String.raw`import java.io.BufferedReader;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.locks.ReentrantLock;

public class InventoryWorker {

    private final ExecutorService pool = Executors.newFixedThreadPool(4);
    private final ReentrantLock lock = new ReentrantLock();
    private final Map<String, Integer> stock = new HashMap<>();

    public InventoryWorker() {
        stock.put("sku-1", 10);
        stock.put("sku-2", 0);
    }

    private int queryStock(String sku) {
        return stock.getOrDefault(sku, 0);
    }

    public CompletableFuture<String> describeAsync(String sku) {
        return CompletableFuture.supplyAsync(() -> queryStock(sku), pool)
            ⟦h:J701⟧.thenApply(qty -> sku + " x " + qty)
            .exceptionally(ex -> sku + " unavailable: " + ex.getMessage());⟦/h⟧
    }

    public void adjust(String sku, int delta) {
        ⟦h:J702⟧lock.lock();
        try {
            stock.merge(sku, delta, Integer::sum);
        } finally {
            lock.unlock();
        }⟦/h⟧
    }

    public List<String> readLines(Path file) throws IOException {
        List<String> result = new ArrayList<>();
        ⟦h:J703⟧try (BufferedReader reader = Files.newBufferedReader(file, StandardCharsets.UTF_8)) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (!line.isBlank()) {
                    result.add(line.trim());
                }
            }
        }⟦/h⟧
        return result;
    }

    public int loadStockFromDb(Connection conn, String sku) throws SQLException {
        String sql = "SELECT quantity FROM inventory WHERE sku = ?";
        ⟦h:J704⟧try (PreparedStatement ps = conn.prepareStatement(sql)) {
            ps.setString(1, sku);
            try (ResultSet rs = ps.executeQuery()) {
                return rs.next() ? rs.getInt(1) : 0;
            }
        }⟦/h⟧
    }

    public void shutdown() {
        pool.shutdown();
    }

    public static void main(String[] args) throws Exception {
        InventoryWorker worker = new InventoryWorker();
        worker.adjust("sku-1", 5);
        System.out.println(worker.describeAsync("sku-1").get());
        worker.shutdown();
    }
}
`;

// T: JUnit 5 test class (J7, not javac-checkable: JUnit not in JDK)
const FX_JUNIT = String.raw`package com.acme.pricing;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.math.BigDecimal;
import java.util.List;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

class PriceCalculatorTest {

    private PriceCalculator calculator;

    @BeforeEach
    void setUp() {
        calculator = new PriceCalculator();
    }

    @Test
    void totalOfEmptyCartIsZero() {
        assertEquals(BigDecimal.ZERO, calculator.total(List.of()));
    }

    @Test
    void totalSumsAllLinesAndRejectsNegativeQuantity() {
        ⟦h:J705⟧List<CartLine> lines = List.of(
            new CartLine("A", 2, new BigDecimal("10.00")),
            new CartLine("B", 1, new BigDecimal("5.50")));
        assertEquals(new BigDecimal("25.50"), calculator.total(lines));
        assertThrows(IllegalArgumentException.class,
            () -> calculator.total(List.of(new CartLine("A", -1, new BigDecimal("1.00")))));⟦/h⟧
    }

    @Test
    void discountNeverMakesTotalNegative() {
        BigDecimal total = calculator.applyDiscount(new BigDecimal("5.00"), new BigDecimal("8.00"));
        assertTrue(total.signum() >= 0);
    }
}
`;

// P5: >180-line pure-JDK service (J611 / J612: scope chain + symbol outline)
const FX_WAREHOUSE = String.raw`import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.TreeMap;

/**
 * In-memory warehouse inventory service used by the fulfilment pipeline.
 */
public class WarehouseService {

    public record Sku(String code, String name, int reorderLevel) {
        public Sku {
            Objects.requireNonNull(code, "code");
            if (reorderLevel < 0) {
                throw new IllegalArgumentException("reorderLevel must be >= 0");
            }
        }
    }

    public record Reservation(String id, String warehouse, String sku, int quantity, Instant createdAt) {
    }

    public static class InsufficientStockException extends RuntimeException {
        private final String sku;
        private final int requested;
        private final int available;

        public InsufficientStockException(String sku, int requested, int available) {
            super("insufficient stock for " + sku + ": requested=" + requested + ", available=" + available);
            this.sku = sku;
            this.requested = requested;
            this.available = available;
        }

        public String sku() {
            return sku;
        }

        public int requested() {
            return requested;
        }

        public int available() {
            return available;
        }
    }

    private final Map<String, Sku> catalog = new HashMap<>();
    private final Map<String, Map<String, Integer>> stockByWarehouse = new HashMap<>();
    private final Map<String, Reservation> reservations = new HashMap<>();
    private final AuditTrail audit = new AuditTrail(500);
    private int reservationSeq = 0;

    public void registerSku(Sku sku) {
        catalog.put(sku.code(), sku);
        audit.record("REGISTER", sku.code());
    }

    public Optional<Sku> findSku(String code) {
        return Optional.ofNullable(catalog.get(code));
    }

    public void addStock(String warehouse, String sku, int quantity) {
        if (quantity <= 0) {
            throw new IllegalArgumentException("quantity must be positive");
        }
        if (!catalog.containsKey(sku)) {
            throw new IllegalArgumentException("unknown sku: " + sku);
        }
        stockByWarehouse.computeIfAbsent(warehouse, w -> new HashMap<>()).merge(sku, quantity, Integer::sum);
        audit.record("ADD", warehouse + "/" + sku + "/" + quantity);
    }

    public int availableQuantity(String warehouse, String sku) {
        return stockByWarehouse.getOrDefault(warehouse, Map.of()).getOrDefault(sku, 0);
    }

    public Reservation reserve(String warehouse, String sku, int quantity) {
        int available = availableQuantity(warehouse, sku);
        if (available < quantity) {
            throw new InsufficientStockException(sku, quantity, available);
        }
        stockByWarehouse.get(warehouse).put(sku, available - quantity);
        String id = "R" + (++reservationSeq);
        Reservation reservation = new Reservation(id, warehouse, sku, quantity, Instant.now());
        reservations.put(id, reservation);
        audit.record("RESERVE", id);
        return reservation;
    }

    public void release(String reservationId) {
        Reservation reservation = reservations.remove(reservationId);
        if (reservation == null) {
            throw new IllegalArgumentException("unknown reservation: " + reservationId);
        }
        addStock(reservation.warehouse(), reservation.sku(), reservation.quantity());
        audit.record("RELEASE", reservationId);
    }

    public Optional<Reservation> findReservation(String reservationId) {
        return Optional.ofNullable(reservations.get(reservationId));
    }

    public void transfer(String from, String to, String sku, int quantity) {
        ⟦h:J612⟧Reservation reservation = reserve(from, sku, quantity);
        reservations.remove(reservation.id());
        addStock(to, sku, quantity);
        audit.record("TRANSFER", from + "->" + to + "/" + sku + "/" + quantity);⟦/h⟧
    }

    public List<Sku> lowStockSkus(String warehouse) {
        List<Sku> result = new ArrayList<>();
        for (Sku sku : catalog.values()) {
            if (availableQuantity(warehouse, sku.code()) <= sku.reorderLevel()) {
                result.add(sku);
            }
        }
        result.sort((a, b) -> a.code().compareTo(b.code()));
        return result;
    }

    public Map<String, Integer> totalBySku() {
        Map<String, Integer> totals = new TreeMap<>();
        for (Map<String, Integer> perWarehouse : stockByWarehouse.values()) {
            for (Map.Entry<String, Integer> entry : perWarehouse.entrySet()) {
                totals.merge(entry.getKey(), entry.getValue(), Integer::sum);
            }
        }
        return totals;
    }

    public int totalReserved(String warehouse) {
        int sum = 0;
        for (Reservation reservation : reservations.values()) {
            if (reservation.warehouse().equals(warehouse)) {
                sum += reservation.quantity();
            }
        }
        return sum;
    }

    public String summary() {
        StringBuilder sb = new StringBuilder();
        sb.append("skus=").append(catalog.size());
        sb.append(", warehouses=").append(stockByWarehouse.size());
        sb.append(", reservations=").append(reservations.size());
        return sb.toString();
    }

    public List<String> auditSnapshot() {
        return audit.snapshot();
    }

    public static class AuditTrail {
        private final List<String> entries = new ArrayList<>();
        private final int capacity;

        public AuditTrail(int capacity) {
            this.capacity = capacity;
        }

        public void record(String action, String detail) {
            ⟦h:J611⟧if (entries.size() >= capacity) {
                entries.remove(0);
            }
            entries.add(Instant.now() + " " + action + " " + detail);⟦/h⟧
        }

        public List<String> snapshot() {
            return Collections.unmodifiableList(new ArrayList<>(entries));
        }

        public int size() {
            return entries.size();
        }
    }

    public static void main(String[] args) {
        WarehouseService service = new WarehouseService();
        service.registerSku(new Sku("sku-1", "Widget", 5));
        service.addStock("wh-1", "sku-1", 20);
        service.transfer("wh-1", "wh-2", "sku-1", 8);
        System.out.println(service.summary());
        System.out.println(service.totalBySku());
    }
}
`;

// P6: pure-JDK repository lookup service (J6 tricky cursor positions; LF and CRLF)
const FX_LOOKUP = String.raw`import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;

public class OrderLookupService {

    interface Log {
        void info(String format, Object... args);
    }

    interface OrderRepository {
        Optional<Order> findById(Long id);

        List<Order> findByUserId(Long userId);

        List<Order> findAll();
    }

    record Order(Long id, Long userId, String status) {
    }

    private static final Log log = (format, args) -> { };

    private final OrderRepository repository;

    public OrderLookupService(OrderRepository repository) {
        this.repository = Objects.requireNonNull(repository, "repository");
    }

    public Order getOrder(Long id) {
        Optional<Order> found = repository.findById(⟦h:J601⟧id⟦/h⟧);
        return found.orElseThrow(() -> new IllegalStateException("order not found: " + id));
    }

    public void ship(Order order) {
        Objects.requireNonNull(⟦h:J602⟧order⟦/h⟧, "order must not be null");
        log.info("orderId={}, status={}", ⟦h:J603⟧order.id(), order.status()⟦/h⟧);
    }

    public Map<Long, List<Order>> groupByUser(List<Order> orders) {
        Map<Long, List<Order>> byUser = new HashMap<>(⟦h:J604⟧orders.size()⟦/h⟧);
        for (Order order : orders) {
            byUser.computeIfAbsent(order.userId(), k -> new ArrayList<>()).add(order);
        }
        return byUser;
    }

    public List<String> readAudit(Path file) throws IOException {⟦h:J606⟧
        return Files.readAllLines(file);⟦/h⟧
    }

    public List<Long> activeOrderIds(Long userId) {
        return repository.findByUserId(userId).stream()
            .filter(o -> "ACTIVE".equals(o.status()))
            .⟦h:J607⟧map(Order::id)
            .toList();⟦/h⟧
    }

    public List<Order> ordersOf(Long userId) {
        List<Order> orders = repository.findByUserId(⟦h:J608⟧userId⟦/h⟧);
        return orders.isEmpty() ? List.of() : orders;
    }

    /**
     * Count the orders of a user that are currently in the given status.
     *
     * @param userId user primary key
     * @param status order status, e.g. PAID
     * @return number of matching orders
     */
    ⟦h:J610⟧public long countByStatus(Long userId, String status) {
        return repository.findByUserId(userId).stream()
            .filter(o -> status.equals(o.status()))
            .count();
    }⟦/h⟧

    static final class Snapshot {
        private final Long id;
        private final String status;

        Snapshot(Order order) {
            this.id = order.id();
            this.status = order.status();
        }

        @Override⟦h:J605⟧
        public String toString() {
            return "Snapshot{id=" + id + ", status=" + status + "}";
        }⟦/h⟧
    }

    static final class Key {
        private final Long userId;
        private final String status;

        Key(Long userId, String status) {
            this.userId = userId;
            this.status = status;
        }

        @Override⟦h:J609⟧
        public boolean equals(Object o) {
            if (this == o) {
                return true;
            }
            if (!(o instanceof Key other)) {
                return false;
            }
            return Objects.equals(userId, other.userId) && Objects.equals(status, other.status);
        }

        @Override
        public int hashCode() {
            return Objects.hash(userId, status);
        }⟦/h⟧
    }
}
`;

// NextEdit fixtures (J706-J708): COMPLETE files that contain a real bug (no holes)
const FX_NE_STRING_EQ = String.raw`import java.math.BigDecimal;
import java.util.List;

public class PaymentGate {

    public record Order(String id, String status, BigDecimal amount) {
    }

    private final List<String> blockedUsers;

    public PaymentGate(List<String> blockedUsers) {
        this.blockedUsers = List.copyOf(blockedUsers);
    }

    public boolean isBlocked(String userId) {
        return blockedUsers.contains(userId);
    }

    public boolean isPayable(Order order) {
        if (order == null) {
            return false;
        }
        if (order.status() == "PENDING") {
            return order.amount().signum() > 0;
        }
        return false;
    }

    public String describe(Order order) {
        if (order == null) {
            return "no order";
        }
        return order.id() + ":" + order.status();
    }

    public static void main(String[] args) {
        PaymentGate gate = new PaymentGate(List.of("u9"));
        Order order = new Order("A1", "PENDING", new BigDecimal("12.00"));
        System.out.println(gate.isPayable(order) + " " + gate.describe(order));
    }
}
`;

const FX_NE_BIGDECIMAL = String.raw`import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.List;
import java.util.Objects;

public class InvoiceCalculator {

    public record Line(String name, BigDecimal price, int quantity) {
        public Line {
            Objects.requireNonNull(name, "name");
            Objects.requireNonNull(price, "price");
        }
    }

    public BigDecimal total(List<Line> lines) {
        BigDecimal sum = BigDecimal.ZERO;
        for (Line line : lines) {
            sum = sum.add(line.price().multiply(BigDecimal.valueOf(line.quantity())));
        }
        return sum.setScale(2, RoundingMode.HALF_UP);
    }

    public BigDecimal tax(List<Line> lines, BigDecimal rate) {
        return total(lines).multiply(rate).setScale(2, RoundingMode.HALF_UP);
    }

    public String label(List<Line> lines) {
        BigDecimal total = total(lines);
        if (total.equals(BigDecimal.ZERO)) {
            return "FREE";
        }
        return "TOTAL " + total.toPlainString();
    }

    public static void main(String[] args) {
        InvoiceCalculator calc = new InvoiceCalculator();
        List<Line> lines = List.of(new Line("pen", new BigDecimal("0.00"), 3));
        System.out.println(calc.label(lines));
    }
}
`;

const FX_NE_OFF_BY_ONE = String.raw`import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

public class PriceStats {

    private final List<BigDecimal> prices = new ArrayList<>();

    public void add(BigDecimal price) {
        if (price != null) {
            prices.add(price);
        }
    }

    public int count() {
        return prices.size();
    }

    public List<BigDecimal> values() {
        return Collections.unmodifiableList(prices);
    }

    public BigDecimal sum() {
        BigDecimal total = BigDecimal.ZERO;
        for (int i = 0; i <= prices.size(); i++) {
            total = total.add(prices.get(i));
        }
        return total;
    }

    public BigDecimal max() {
        BigDecimal best = prices.get(0);
        for (BigDecimal p : prices) {
            if (p.compareTo(best) > 0) {
                best = p;
            }
        }
        return best;
    }

    public static void main(String[] args) {
        PriceStats stats = new PriceStats();
        stats.add(new BigDecimal("1.50"));
        stats.add(new BigDecimal("2.25"));
        System.out.println(stats.sum() + " " + stats.max());
    }
}
`;

// Soak fixtures (J8): 42-52 line pure-JDK classes, round-stamped within 200 chars of cursor
// so cacheKey(prefix.slice(-1500), suffix.slice(0, 400)) never hits cache across rounds.
const SOAK_FX = {
  S1: (r) => String.raw`import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

public class PriceUtil {

    private PriceUtil() {
    }

    public static double min(List<Double> prices) {
        return prices.isEmpty() ? 0 : Collections.min(prices);
    }

    public static double max(List<Double> prices) {
        return prices.isEmpty() ? 0 : Collections.max(prices);
    }

    public static List<Double> positiveOnly(List<Double> prices) {
        List<Double> out = new ArrayList<>();
        for (double p : prices) {
            if (p > 0) {
                out.add(p);
            }
        }
        return out;
    }

    private static final int SOAK_ROUND = ${r};

    /**
     * Compute the average of the given prices.
     *
     * @param prices list of prices, never null
     * @return average price, or 0 when the list is empty
     */
    ⟦h:S1⟧public static double average(List<Double> prices) {
        if (prices.isEmpty()) {
            return 0;
        }
        double sum = 0;
        for (double p : prices) {
            sum += p;
        }
        return sum / prices.size();
    }⟦/h⟧
}
`,
  S2: (r) => String.raw`import java.util.Objects;

public class Person {
    private final String name;
    private final int age;
    private final String email;

    private Person(Builder b) {
        this.name = Objects.requireNonNull(b.name, "name");
        this.age = b.age;
        this.email = b.email;
    }

    public String name() { return name; }
    public int age() { return age; }
    public String email() { return email; }

    public static Builder builder() {
        return new Builder();
    }

    public static class Builder {
        private String name;
        private int age;
        private String email;

        public Builder name(String name) { this.name = name; return this; }
        public Builder age(int age) { this.age = age; return this; }
        public Builder email(String email) { this.email = email; return this; }
        public Person build() { return new Person(this); }
    }

    private static final int SOAK_ROUND = ${r};

    public static void main(String[] args) {
        Person p = Person.builder()
            ⟦h:S2⟧.name("Alice")
            .age(30)
            .email("alice@example.com")
            .build();⟦/h⟧
        System.out.println(p.name() + " (" + SOAK_ROUND + ")");
    }
}
`,
  S3: (r) => String.raw`import java.util.List;
import java.util.Objects;
import java.util.Optional;

public class UserLookup {

    interface UserRepository {
        Optional<String> findById(Long id);

        List<String> findAllNames();
    }

    private final UserRepository repository;

    UserLookup(UserRepository repository) {
        this.repository = Objects.requireNonNull(repository, "repository");
    }

    public List<String> listAll() {
        return repository.findAllNames();
    }

    public boolean exists(Long id) {
        return id != null && repository.findById(id).isPresent();
    }

    private static final int SOAK_ROUND = ${r};

    public String nameOf(Long id) {
        Optional<String> found = repository.findById(⟦h:S3⟧id⟦/h⟧);
        return found.orElse("unknown-" + SOAK_ROUND);
    }

    public String greeting(Long id) {
        return "Hello, " + nameOf(id);
    }

    public String requireName(Long id) {
        return repository.findById(id)
            .orElseThrow(() -> new IllegalArgumentException("missing user: " + id));
    }
}
`,
  S4: (r) => String.raw`import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;

public class WordStats {

    private WordStats() {
    }

    public static List<String> nonBlank(List<String> words) {
        return words.stream()
            .filter(w -> w != null && !w.isBlank())
            .map(String::trim)
            .toList();
    }

    public static Set<String> distinctLower(List<String> words) {
        return nonBlank(words).stream()
            .map(String::toLowerCase)
            .collect(Collectors.toSet());
    }

    public static long countLongerThan(List<String> words, int minLen) {
        return nonBlank(words).stream()
            .filter(w -> w.length() > minLen)
            .count();
    }

    private static final int SOAK_ROUND = ${r};

    public static Map<Integer, List<String>> groupByLength(List<String> words) {
        return words.stream()
            ⟦h:S4⟧.collect(Collectors.groupingBy(String::length));⟦/h⟧
    }

    public static int roundId() {
        return SOAK_ROUND;
    }
}
`,
  S5: (r) => String.raw`import java.util.Objects;

public class Point {
    private final int x;
    private final int y;

    public Point(int x, int y) {
        this.x = x;
        this.y = y;
    }

    public int x() { return x; }
    public int y() { return y; }

    public Point translate(int dx, int dy) {
        return new Point(x + dx, y + dy);
    }

    public int manhattanDistance(Point other) {
        return Math.abs(x - other.x) + Math.abs(y - other.y);
    }

    public boolean isOrigin() {
        return x == 0 && y == 0;
    }

    @Override
    public boolean equals(Object o) {
        return (o instanceof Point p) && x == p.x && y == p.y;
    }

    @Override
    public int hashCode() {
        return Objects.hash(x, y);
    }

    private static final int SOAK_ROUND = ${r};

    @Override⟦h:S5⟧
    public String toString() {
        return "Point(" + x + ", " + y + ")";
    }⟦/h⟧
}
`,
};

// ══════════════════════════════════════════════════════════════════════
// CASE DEFINITIONS — 76 scenarios + 15 soak calls = 91 live LLM calls
// ══════════════════════════════════════════════════════════════════════

const CASES = [];
function addCase(tc) {
  CASES.push(Object.assign({ lang: "java", expectCode: true }, tc));
}

// ── J1: Spring Boot Controller & REST APIs (10 cases) ────────────────
addCase({
  id: "J101",
  category: "J1",
  title: "@GetMapping(\"/{id}\") returning ResponseEntity<ApiResult<OrderVo>>",
  filename: "OrderController.java",
  fixture: FX_ORDER_CONTROLLER,
  hole: "J101",
  expectMultiLine: true,
  mustMatch: [[/orderService\./, "calls orderService"], [/ResponseEntity|ApiResult/, "wraps response"]],
});
addCase({
  id: "J102",
  category: "J1",
  title: "@GetMapping paged query ResponseEntity<ApiResult<Page<OrderVo>>>",
  filename: "OrderController.java",
  fixture: FX_ORDER_CONTROLLER,
  hole: "J102",
  expectMultiLine: true,
  mustMatch: [[/orderService\./, "calls orderService"], [/ResponseEntity|ApiResult/, "wraps Page<OrderVo>"]],
});
addCase({
  id: "J103",
  category: "J1",
  title: "@PostMapping with @Valid @RequestBody + @RequestHeader X-User-Id",
  filename: "OrderController.java",
  fixture: FX_ORDER_CONTROLLER,
  hole: "J103",
  expectMultiLine: true,
  mustMatch: [[/orderService\./, "calls orderService"], [/ResponseEntity|ApiResult/, "returns ResponseEntity"]],
});
addCase({
  id: "J104",
  category: "J1",
  title: "@PutMapping(\"/{id}/cancel\") Authorization token guard + cancel",
  filename: "OrderController.java",
  fixture: FX_ORDER_CONTROLLER,
  hole: "J104",
  expectMultiLine: true,
  mustMatch: [[/orderService\.cancel|UNAUTHORIZED|token/, "validates token / cancels order"]],
});
addCase({
  id: "J105",
  category: "J1",
  title: "@ExceptionHandler(OrderNotFoundException) -> 404 ResponseEntity",
  filename: "OrderController.java",
  fixture: FX_ORDER_CONTROLLER,
  hole: "J105",
  expectMultiLine: false,
  mustMatch: [[/NOT_FOUND|404/, "404 status"], [/ApiResult/, "ApiResult payload"]],
});
addCase({
  id: "J106",
  category: "J1",
  title: "@ExceptionHandler(MethodArgumentNotValidException) FieldError extraction",
  filename: "OrderController.java",
  fixture: FX_ORDER_CONTROLLER,
  hole: "J106",
  expectMultiLine: true,
  mustMatch: [[/getBindingResult|getFieldErrors/, "extracts binding FieldErrors"], [/errors\.put|forEach/, "populates errors map"]],
});
addCase({
  id: "J107",
  category: "J1",
  title: "HttpServletRequest header extraction + auth check in @GetMapping(\"/mine\")",
  filename: "OrderController.java",
  fixture: FX_ORDER_CONTROLLER,
  hole: "J107",
  expectMultiLine: true,
  mustMatch: [[/getHeader/, "reads HTTP header"], [/orderService\./, "queries user orders"]],
});
addCase({
  id: "J108",
  category: "J1",
  title: "@PatchMapping line-end right after opening brace {|",
  filename: "OrderController.java",
  fixture: FX_ORDER_CONTROLLER,
  hole: "J108",
  expectMultiLine: true,
  mustMatch: [[/orderService\./, "calls orderService"], [/return\s+ResponseEntity/, "returns ResponseEntity"]],
});
addCase({
  id: "J109",
  category: "J1",
  title: "@DeleteMapping(\"/{id}\")| line-end right after annotation",
  filename: "OrderController.java",
  fixture: FX_ORDER_CONTROLLER,
  hole: "J109",
  expectMultiLine: true,
  mustMatch: [[/public\s+ResponseEntity/, "declares handler signature"], [/orderService\./, "invokes delete"]],
});
addCase({
  id: "J110",
  category: "J1",
  title: "Auto-closed nested call orderService.search(|) inside ResponseEntity.ok",
  filename: "OrderController.java",
  fixture: FX_ORDER_CONTROLLER,
  hole: "J110",
  inCall: true,
  expectMultiLine: false,
  mustMatch: [[/query|pageable/, "passes query/pageable args"]],
});

// ── J2: Spring Service, Transactions & DTO Mapping (12 cases) ────────
addCase({
  id: "J201",
  category: "J2",
  title: "Constructor-injected final repositories assignment after {|",
  filename: "OrderServiceImpl.java",
  fixture: FX_ORDER_SERVICE,
  hole: "J201",
  expectMultiLine: true,
  mustMatch: [
    [/this\.orderRepository\s*=\s*orderRepository/, "assigns orderRepository"],
    [/this\.paymentRepository\s*=\s*paymentRepository/, "assigns paymentRepository"],
    [/this\.inventoryClient\s*=\s*inventoryClient/, "assigns inventoryClient"],
  ],
});
addCase({
  id: "J202",
  category: "J2",
  title: "@Transactional create() validation guards on request & userId",
  filename: "OrderServiceImpl.java",
  fixture: FX_ORDER_SERVICE,
  hole: "J202",
  expectMultiLine: true,
  mustMatch: [[/if\s*\(|Objects\.requireNonNull|Assert\./, "validation check"]],
});
addCase({
  id: "J203",
  category: "J2",
  title: "Multi-field Entity -> OrderVo setter mapping (vo.setX... + return vo)",
  filename: "OrderServiceImpl.java",
  fixture: FX_ORDER_SERVICE,
  hole: "J203",
  expectMultiLine: true,
  mustMatch: [[/vo\.set\w+\(/, "sets VO fields"], [/return\s+vo\s*;/, "returns vo"]],
});
addCase({
  id: "J204",
  category: "J2",
  title: "Multi-field Entity -> OrderVo Lombok .builder()...build() chain",
  filename: "OrderServiceImpl.java",
  fixture: FX_ORDER_SERVICE,
  hole: "J204",
  expectMultiLine: true,
  mustMatch: [[/\.id\(|\.userId\(/, "chains builder setters"], [/\.build\(\)\s*;/, "terminates with .build();"]],
});
addCase({
  id: "J205",
  category: "J2",
  title: "BigDecimal order total: stream map(price * qty) + reduce(ZERO, add)",
  filename: "OrderServiceImpl.java",
  fixture: FX_ORDER_SERVICE,
  hole: "J205",
  expectMultiLine: true,
  mustMatch: [[/multiply/, "BigDecimal.multiply"], [/reduce|BigDecimal::add|ZERO/, "reduces to BigDecimal sum"]],
});
addCase({
  id: "J206",
  category: "J2",
  title: "BigDecimal payable math: total.subtract(discount) + scale/floor",
  filename: "OrderServiceImpl.java",
  fixture: FX_ORDER_SERVICE,
  hole: "J206",
  expectMultiLine: false,
  mustMatch: [[/total\.subtract\(discount\)/, "subtracts discount using BigDecimal"]],
});
addCase({
  id: "J207",
  category: "J2",
  title: "Custom exception inside .orElseThrow(() -> new |)",
  filename: "OrderServiceImpl.java",
  fixture: FX_ORDER_SERVICE,
  hole: "J207",
  inCall: true,
  expectMultiLine: false,
  mustMatch: [[/OrderNotFoundException\s*\(/, "instantiates OrderNotFoundException"]],
});
addCase({
  id: "J208",
  category: "J2",
  title: "@Transactional cancel() body after {|: load + status check + save",
  filename: "OrderServiceImpl.java",
  fixture: FX_ORDER_SERVICE,
  hole: "J208",
  expectMultiLine: true,
  mustMatch: [[/orderRepository\.findById/, "loads order"], [/CANCELLED/, "marks CANCELLED"]],
});
addCase({
  id: "J209",
  category: "J2",
  title: "BigDecimal refund guard throwing custom RefundExceedsPaidException",
  filename: "OrderServiceImpl.java",
  fixture: FX_ORDER_SERVICE,
  hole: "J209",
  expectMultiLine: true,
  mustMatch: [[/compareTo|RefundExceedsPaidException/, "compares refund vs payable"]],
});
addCase({
  id: "J210",
  category: "J2",
  title: "Constructor-injected private final InventoryClient field declaration",
  filename: "OrderServiceImpl.java",
  fixture: FX_ORDER_SERVICE,
  hole: "J210",
  expectMultiLine: false,
  mustMatch: [[/private\s+final\s+InventoryClient\s+inventoryClient\s*;/, "declares final inventoryClient"]],
});
addCase({
  id: "J211",
  category: "J2",
  title: "@Override| line-end generating listByUser service implementation",
  filename: "OrderServiceImpl.java",
  fixture: FX_ORDER_SERVICE,
  hole: "J211",
  expectMultiLine: true,
  mustMatch: [[/public\s+List<OrderVo>|public\s+\w+/, "method signature"], [/toVo|orderRepository/, "uses repository / mapper"]],
});
addCase({
  id: "J212",
  category: "J2",
  title: "Inventory client reservation call inside order item loop",
  filename: "OrderServiceImpl.java",
  fixture: FX_ORDER_SERVICE,
  hole: "J212",
  expectMultiLine: false,
  mustMatch: [[/inventoryClient\./, "invokes inventoryClient"]],
});

// ── J3: Java Streams, Optionals, Lambdas & Collections (12 cases, all javacCheck) ──
addCase({
  id: "J301",
  category: "J3",
  title: "Stream .collect(Collectors.groupingBy(Order::status))",
  filename: "OrderAnalytics.java",
  fixture: FX_ORDER_ANALYTICS,
  hole: "J301",
  javacCheck: true,
  expectMultiLine: false,
  mustMatch: [[/groupingBy/, "Collectors.groupingBy"]],
});
addCase({
  id: "J302",
  category: "J3",
  title: "Collectors.toMap(Order::userId, Order::amount, BigDecimal::add) merge fn",
  filename: "OrderAnalytics.java",
  fixture: FX_ORDER_ANALYTICS,
  hole: "J302",
  javacCheck: true,
  expectMultiLine: true,
  mustMatch: [[/toMap|groupingBy/, "aggregates per userId"], [/BigDecimal::add|\.add\(/, "merges BigDecimal amounts"]],
});
addCase({
  id: "J303",
  category: "J3",
  title: "Comparator.comparing(Order::createdAt)...thenComparing(...) in .sorted(|)",
  filename: "OrderAnalytics.java",
  fixture: FX_ORDER_ANALYTICS,
  hole: "J303",
  inCall: true,
  allowMultilineInCall: true,
  javacCheck: true,
  expectMultiLine: false,
  mustMatch: [[/Comparator\.comparing|\(a,\s*b\)\s*->/, "builds Order comparator"]],
});
addCase({
  id: "J304",
  category: "J3",
  title: "Optional pipeline: findById(id).map(Order::status).orElseThrow(...)",
  filename: "OrderAnalytics.java",
  fixture: FX_ORDER_ANALYTICS,
  hole: "J304",
  javacCheck: true,
  expectMultiLine: true,
  mustMatch: [[/orElseThrow|orElse/, "unwraps Optional"], [/status\s*\(|Order::status/, "extracts status"]],
});
addCase({
  id: "J305",
  category: "J3",
  title: "Map.computeIfAbsent(order.userId(), k -> new ArrayList<>()).add(order)",
  filename: "OrderAnalytics.java",
  fixture: FX_ORDER_ANALYTICS,
  hole: "J305",
  javacCheck: true,
  expectMultiLine: false,
  mustMatch: [[/computeIfAbsent/, "uses Map.computeIfAbsent"], [/\.add\(\s*order\s*\)/, "adds order"]],
});
addCase({
  id: "J306",
  category: "J3",
  title: "Multi-stage stream .filter(PAID).map(Order::id).toList()",
  filename: "OrderAnalytics.java",
  fixture: FX_ORDER_ANALYTICS,
  hole: "J306",
  javacCheck: true,
  expectMultiLine: true,
  mustMatch: [[/\.filter\(/, "filters PAID"], [/\.map\(/, "maps to id"], [/toList|Collectors\.toList/, "collects List<String>"]],
});
addCase({
  id: "J307",
  category: "J3",
  title: "Downstream collector Collectors.counting() inside groupingBy(..., |)",
  filename: "OrderAnalytics.java",
  fixture: FX_ORDER_ANALYTICS,
  hole: "J307",
  inCall: true,
  javacCheck: true,
  expectMultiLine: false,
  mustMatch: [[/Collectors\.counting\(\)/, "Collectors.counting()"]],
});
addCase({
  id: "J308",
  category: "J3",
  title: "Stream .reduce(BigDecimal.ZERO, BigDecimal::add) after .map(Order::amount)",
  filename: "OrderAnalytics.java",
  fixture: FX_ORDER_ANALYTICS,
  hole: "J308",
  javacCheck: true,
  expectMultiLine: false,
  mustMatch: [[/reduce\s*\(\s*BigDecimal\.ZERO/, "reduces from BigDecimal.ZERO"]],
});
addCase({
  id: "J309",
  category: "J3",
  title: "Nested stream flatMap(o -> o.lines().stream()).map(OrderLine::sku).toSet()",
  filename: "OrderAnalytics.java",
  fixture: FX_ORDER_ANALYTICS,
  hole: "J309",
  javacCheck: true,
  expectMultiLine: true,
  mustMatch: [[/flatMap/, "flatMaps order lines"], [/toSet/, "collects Set<String>"]],
});
addCase({
  id: "J310",
  category: "J3",
  title: "Collectors.partitioningBy(o -> o.amount().compareTo(threshold) >= 0)",
  filename: "OrderAnalytics.java",
  fixture: FX_ORDER_ANALYTICS,
  hole: "J310",
  javacCheck: true,
  expectMultiLine: true,
  mustMatch: [[/partitioningBy/, "Collectors.partitioningBy"], [/compareTo/, "BigDecimal.compareTo"]],
});
addCase({
  id: "J311",
  category: "J3",
  title: "Collection.removeIf(o -> \"CANCELLED\".equals(o.status())) + return copy",
  filename: "OrderAnalytics.java",
  fixture: FX_ORDER_ANALYTICS,
  hole: "J311",
  javacCheck: true,
  expectMultiLine: true,
  mustMatch: [[/CANCELLED/, "filters CANCELLED"], [/return\s+copy\s*;/, "returns copy"]],
});
addCase({
  id: "J312",
  category: "J3",
  title: "Map.Entry.<String, BigDecimal>comparingByValue().reversed() in .sorted(|)",
  filename: "OrderAnalytics.java",
  fixture: FX_ORDER_ANALYTICS,
  hole: "J312",
  inCall: true,
  allowMultilineInCall: true,
  javacCheck: true,
  expectMultiLine: false,
  mustMatch: [[/comparingByValue|getValue/, "sorts entries by value descending"]],
});

// ── J4: Modern Java 17/21: Records, Enums, Generics, Builders & Switch (10 cases, all javacCheck) ──
addCase({
  id: "J401",
  category: "J4",
  title: "Record compact constructor validation & scale normalization (Money)",
  filename: "ModernJava.java",
  fixture: FX_MODERN,
  hole: "J401",
  javacCheck: true,
  expectMultiLine: true,
  mustMatch: [[/requireNonNull|==\s*null/, "null-checks record components"]],
});
addCase({
  id: "J402",
  category: "J4",
  title: "Rich enum OrderStatus.fromCode(int code) lookup + IllegalArgumentException",
  filename: "ModernJava.java",
  fixture: FX_MODERN,
  hole: "J402",
  javacCheck: true,
  expectMultiLine: true,
  mustMatch: [[/values\(\)/, "iterates OrderStatus.values()"]],
});
addCase({
  id: "J403",
  category: "J4",
  title: "Rich enum constructor field assignments after OrderStatus(...) {|",
  filename: "ModernJava.java",
  fixture: FX_MODERN,
  hole: "J403",
  javacCheck: true,
  expectMultiLine: true,
  mustMatch: [[/this\.code\s*=\s*code/, "assigns code"], [/this\.label\s*=\s*label/, "assigns label"]],
});
addCase({
  id: "J404",
  category: "J4",
  title: "Java 21 sealed interface + record pattern switch -> exhaustive arms",
  filename: "ModernJava.java",
  fixture: FX_MODERN,
  hole: "J404",
  javacCheck: true,
  expectMultiLine: true,
  mustMatch: [[/case\s+Circle/, "Circle arm"], [/case\s+Rect/, "Rect arm"], [/case\s+Square/, "Square arm"], [/->/, "arrow switch syntax"]],
});
addCase({
  id: "J405",
  category: "J4",
  title: "Exhaustive enum switch expression -> arms over OrderStatus",
  filename: "ModernJava.java",
  fixture: FX_MODERN,
  hole: "J405",
  javacCheck: true,
  expectMultiLine: true,
  mustMatch: [[/case\s+CREATED/, "CREATED arm"], [/case\s+CANCELLED/, "CANCELLED arm"], [/->/, "arrow switch syntax"]],
});
addCase({
  id: "J406",
  category: "J4",
  title: "Generic <T extends Comparable<? super T>> T max(List<T> items) body",
  filename: "ModernJava.java",
  fixture: FX_MODERN,
  hole: "J406",
  javacCheck: true,
  expectMultiLine: true,
  mustMatch: [[/compareTo/, "compares elements via compareTo"]],
});
addCase({
  id: "J407",
  category: "J4",
  title: "Manual Builder pattern: fluent name()/email() setters + build()",
  filename: "ModernJava.java",
  fixture: FX_MODERN,
  hole: "J407",
  javacCheck: true,
  expectMultiLine: true,
  mustMatch: [[/Builder\s+name\s*\(/, "Builder.name(...)"], [/Builder\s+email\s*\(/, "Builder.email(...)"], [/Customer\s+build\s*\(/, "Builder.build()"]],
});
addCase({
  id: "J408",
  category: "J4",
  title: "Java text block \"\"\" SQL WHERE / ORDER BY completion without doubled \"\"\"",
  filename: "ModernJava.java",
  fixture: FX_MODERN,
  hole: "J408",
  javacCheck: true,
  expectMultiLine: false,
  mustMatch: [[/status/, "filters on status"]],
  mustNotMatch: [[/""/, "must not emit closing text-block quotes"]],
});
addCase({
  id: "J409",
  category: "J4",
  title: "Java text block \"\"\" JSON fields completion without doubled \"\"\"",
  filename: "ModernJava.java",
  fixture: FX_MODERN,
  hole: "J409",
  javacCheck: true,
  expectMultiLine: false,
  mustMatch: [[/"\w+"\s*:/, "emits JSON key-value pair"]],
  mustNotMatch: [[/"""/, "must not duplicate closing text-block delimiter"]],
});
addCase({
  id: "J410",
  category: "J4",
  title: "Pattern matching instanceof / type switch in ModernJava.format(Object)",
  filename: "ModernJava.java",
  fixture: FX_MODERN,
  hole: "J410",
  javacCheck: true,
  expectMultiLine: true,
  mustMatch: [[/instanceof|switch\s*\(/, "uses pattern matching"]],
});

// ── J5: Javadoc, // Chinese Comments & Annotation-Driven Generation (12 cases) ──
addCase({
  id: "J501",
  category: "J5",
  title: "Javadoc /** ... @param ... @return */ -> extractToken method",
  filename: "OrderController.java",
  fixture: FX_ORDER_CONTROLLER,
  hole: "J501",
  expectChatRoute: true,
  expectMultiLine: true,
  mustMatch: [[/extractToken\s*\(\s*String/, "declares extractToken(String)"], [/BEARER_PREFIX|"Bearer "/, "strips Bearer prefix"]],
});
addCase({
  id: "J502",
  category: "J5",
  title: "Multi-line // 1..2..3 Chinese business rules -> calcDiscount body",
  filename: "OrderServiceImpl.java",
  fixture: FX_ORDER_SERVICE,
  hole: "J502",
  expectChatRoute: true,
  expectMultiLine: true,
  mustMatch: [[/VIP/, "handles VIP prefix"], [/FREE99/, "handles FREE99"], [/BigDecimal/, "uses BigDecimal"]],
});
addCase({
  id: "J503",
  category: "J5",
  title: "/* ... */ Chinese block comment -> generic topN implementation",
  filename: "BizUtils.java",
  fixture: FX_BIZ_UTILS,
  hole: "J503",
  javacCheck: true,
  expectChatRoute: true,
  expectMultiLine: true,
  mustMatch: [[/sort|sorted|reverseOrder/, "sorts descending"], [/subList|limit/, "takes top n"]],
});
addCase({
  id: "J504",
  category: "J5",
  title: "Javadoc /** ... @param ... @return */ -> isValidPhone static method",
  filename: "BizUtils.java",
  fixture: FX_BIZ_UTILS,
  hole: "J504",
  javacCheck: true,
  expectChatRoute: true,
  expectMultiLine: true,
  mustMatch: [[/boolean\s+isValidPhone\s*\(\s*String/, "declares isValidPhone"], [/PHONE\.matcher|matches/, "matches PHONE pattern"]],
});
addCase({
  id: "J505",
  category: "J5",
  title: "Javadoc + @Override -> Version.compareTo(Version) implementation",
  filename: "BizUtils.java",
  fixture: FX_BIZ_UTILS,
  hole: "J505",
  javacCheck: true,
  expectChatRoute: true,
  expectMultiLine: true,
  mustMatch: [[/int\s+compareTo\s*\(\s*Version/, "declares compareTo(Version)"], [/major/, "compares major"], [/minor/, "compares minor"]],
});
addCase({
  id: "J506",
  category: "J5",
  title: "Single-line Chinese // comment -> BigDecimal sum + HALF_UP scale",
  filename: "BizUtils.java",
  fixture: FX_BIZ_UTILS,
  hole: "J506",
  javacCheck: true,
  expectChatRoute: true,
  expectMultiLine: true,
  mustMatch: [[/\.add\(|BigDecimal::add/, "adds BigDecimal"], [/setScale\s*\(\s*2/, "scales to 2 decimals"]],
});
addCase({
  id: "J507",
  category: "J5",
  title: "Single-line Chinese Javadoc /** 判断字符串是否为空白 */ -> isBlank method",
  filename: "BizUtils.java",
  fixture: FX_BIZ_UTILS,
  hole: "J507",
  javacCheck: true,
  expectChatRoute: true,
  expectMultiLine: true,
  mustMatch: [[/boolean\s+\w+\s*\(\s*String/, "boolean predicate on String"], [/null/, "null-safe check"]],
});
addCase({
  id: "J508",
  category: "J5",
  title: "Javadoc + @PostMapping(\"/{id}/refund\") -> controller refund endpoint",
  filename: "OrderController.java",
  fixture: FX_ORDER_CONTROLLER,
  hole: "J508",
  expectChatRoute: true,
  expectMultiLine: true,
  mustMatch: [[/ResponseEntity/, "returns ResponseEntity"], [/refund/, "invokes refund"]],
});
addCase({
  id: "J509",
  category: "J5",
  title: "Javadoc + @Transactional -> OrderServiceImpl.markPaid method",
  filename: "OrderServiceImpl.java",
  fixture: FX_ORDER_SERVICE,
  hole: "J509",
  expectChatRoute: true,
  expectMultiLine: true,
  mustMatch: [[/OrderVo\s+markPaid\s*\(/, "declares markPaid"], [/PAID/, "sets PAID status"]],
});
addCase({
  id: "J510",
  category: "J5",
  title: "// TODO English comment -> normalizeCoupon(String code) body",
  filename: "BizUtils.java",
  fixture: FX_BIZ_UTILS,
  hole: "J510",
  javacCheck: true,
  expectChatRoute: true,
  expectMultiLine: true,
  mustMatch: [[/trim\(\)/, "trims whitespace"], [/toUpperCase\(\)/, "upper-cases"], [/replace/, "strips dashes"]],
});
addCase({
  id: "J511",
  category: "J5",
  title: "Multi-line // 1..2..3 Chinese discount rules -> BizUtils.applyDiscount",
  filename: "BizUtils.java",
  fixture: FX_BIZ_UTILS,
  hole: "J511",
  javacCheck: true,
  expectChatRoute: true,
  expectMultiLine: true,
  mustMatch: [[/IllegalArgumentException/, "guards invalid input"], [/100/, "applies percentage"], [/HALF_UP/, "rounds HALF_UP"]],
});
addCase({
  id: "J512",
  category: "J5",
  title: "Generic Javadoc (@param <T>, @throws) -> chunk(List<T>, int) method",
  filename: "BizUtils.java",
  fixture: FX_BIZ_UTILS,
  hole: "J512",
  javacCheck: true,
  expectChatRoute: true,
  expectMultiLine: true,
  mustMatch: [[/<T>\s*List<List<T>>\s+chunk/, "generic chunk signature"], [/subList/, "slices sublists"]],
});

// ── J6: Tricky VS Code Java Cursor Positions & Auto-Closed Pairs (12 cases, all javacCheck) ──
addCase({
  id: "J601",
  category: "J6",
  title: "Auto-closed call cursor inside repository.findById(|);",
  filename: "OrderLookupService.java",
  fixture: FX_LOOKUP,
  hole: "J601",
  inCall: true,
  javacCheck: true,
  expectMultiLine: false,
  mustMatch: [[/\bid\b/, "passes id"]],
});
addCase({
  id: "J602",
  category: "J6",
  title: "Cursor at 1st arg inside Objects.requireNonNull(|, \"order must not be null\");",
  filename: "OrderLookupService.java",
  fixture: FX_LOOKUP,
  hole: "J602",
  inCall: true,
  javacCheck: true,
  expectMultiLine: false,
  mustMatch: [[/\border\b/, "passes order"]],
});
addCase({
  id: "J603",
  category: "J6",
  title: "SLF4J varargs cursor inside log.info(\"orderId={}, status={}\", |);",
  filename: "OrderLookupService.java",
  fixture: FX_LOOKUP,
  hole: "J603",
  inCall: true,
  javacCheck: true,
  expectMultiLine: false,
  mustMatch: [[/order\.id\(\)/, "logs order.id()"], [/order\.status\(\)/, "logs order.status()"]],
});
addCase({
  id: "J604",
  category: "J6",
  title: "Diamond constructor cursor inside new HashMap<>(|);",
  filename: "OrderLookupService.java",
  fixture: FX_LOOKUP,
  hole: "J604",
  inCall: true,
  javacCheck: true,
  expectMultiLine: false,
  mustMatch: [[/orders\.size\(\)|\d+/, "initial capacity"]],
});
addCase({
  id: "J605",
  category: "J6",
  title: "Line-end right after @Override| in Snapshot (no @Overridepublic)",
  filename: "OrderLookupService.java",
  fixture: FX_LOOKUP,
  hole: "J605",
  javacCheck: true,
  expectMultiLine: true,
  mustMatch: [[/public\s+(?:String\s+toString|boolean\s+equals|int\s+hashCode)\s*\(/, "overrides Object method"]],
});
addCase({
  id: "J606",
  category: "J6",
  title: "Line-end right after throws IOException {| in readAudit",
  filename: "OrderLookupService.java",
  fixture: FX_LOOKUP,
  hole: "J606",
  javacCheck: true,
  expectMultiLine: true,
  mustMatch: [[/Files\.|readAllLines|newBufferedReader/, "reads audit file"]],
});
addCase({
  id: "J607",
  category: "J6",
  title: "Mid-fluent-chain cursor after \\n            .| in activeOrderIds",
  filename: "OrderLookupService.java",
  fixture: FX_LOOKUP,
  hole: "J607",
  javacCheck: true,
  expectMultiLine: false,
  mustMatch: [[/map\s*\(\s*Order::id|map\s*\(\s*\w+\s*->\s*\w+\.id\(\)/, "maps Order::id"], [/toList|Collectors\.toList/, "collects List<Long>"]],
});
addCase({
  id: "J608",
  category: "J6",
  title: "Windows CRLF (\\r\\n) auto-closed repository.findByUserId(|);",
  filename: "OrderLookupService.java",
  fixture: FX_LOOKUP,
  hole: "J608",
  eol: "\r\n",
  inCall: true,
  javacCheck: true,
  expectMultiLine: false,
  mustMatch: [[/\buserId\b/, "passes userId"]],
});
addCase({
  id: "J609",
  category: "J6",
  title: "Windows CRLF (\\r\\n) line-end right after @Override| in Key.equals",
  filename: "OrderLookupService.java",
  fixture: FX_LOOKUP,
  hole: "J609",
  eol: "\r\n",
  javacCheck: true,
  expectMultiLine: true,
  mustMatch: [[/public\s+boolean\s+equals\s*\(\s*Object/, "overrides equals(Object)"]],
});
addCase({
  id: "J610",
  category: "J6",
  title: "Windows CRLF (\\r\\n) blank indented line after Javadoc -> countByStatus",
  filename: "OrderLookupService.java",
  fixture: FX_LOOKUP,
  hole: "J610",
  eol: "\r\n",
  javacCheck: true,
  expectChatRoute: true,
  expectMultiLine: true,
  mustMatch: [[/countByStatus\s*\(/, "declares countByStatus"], [/count\(\)/, "counts matching orders"]],
});
addCase({
  id: "J611",
  category: "J6",
  title: ">180-line WarehouseService truncated prefix: inner class scope chain + outline",
  filename: "WarehouseService.java",
  fixture: FX_WAREHOUSE,
  hole: "J611",
  javacCheck: true,
  expectMultiLine: true,
  settingsOverride: { maxPrefixChars: 2200, wholeFileMaxChars: 0 },
  mustMatch: [[/entries\.add/, "appends audit entry"]],
  checkFn: ({ callsSlice }) => {
    const fails = [];
    const usr = callsSlice[0]?.requestBody?.messages?.[1]?.content || "";
    const fimPrompt = usr.split("<CURSOR>")[0] || "";
    const head = fimPrompt.slice(0, 900);
    if (/^#\s/m.test(head)) {
      fails.push("JAVA_HEADER_USES_HASH_COMMENT: FIM prompt starts with '#' Python comments instead of '//'");
    }
    if (!/WarehouseService/.test(head) || !/AuditTrail/.test(head)) {
      fails.push("MISSING_JAVA_SCOPE_CHAIN: truncated >180-line Java prompt header lacks enclosing WarehouseService > AuditTrail scope");
    }
    if (!/reserve/.test(head) || !/addStock/.test(head)) {
      fails.push("MISSING_JAVA_SYMBOL_OUTLINE: >180-line Java prompt header lacks WarehouseService method outline");
    }
    if (!/import\s+java\.time\.Instant\s*;/.test(fimPrompt)) {
      fails.push("MISSING_JAVA_IMPORTS_ON_TRUNCATION: truncated Java prompt lost top-of-file imports");
    }
    return fails;
  },
});
addCase({
  id: "J612",
  category: "J6",
  title: ">180-line WarehouseService whole-file mode: header + outline + transfer()",
  filename: "WarehouseService.java",
  fixture: FX_WAREHOUSE,
  hole: "J612",
  javacCheck: true,
  expectMultiLine: true,
  mustMatch: [[/reserve|availableQuantity/, "checks/reserves source stock"], [/addStock/, "credits destination warehouse"]],
  checkFn: ({ callsSlice }) => {
    const fails = [];
    const usr = callsSlice[0]?.requestBody?.messages?.[1]?.content || "";
    const fimPrompt = usr.split("<CURSOR>")[0] || "";
    const head = fimPrompt.slice(0, 900);
    if (/^#\s/m.test(head)) {
      fails.push("JAVA_HEADER_USES_HASH_COMMENT: FIM prompt starts with '#' Python comments instead of '//'");
    }
    if (!/WarehouseService/.test(head) || !/transfer/.test(head)) {
      fails.push("MISSING_JAVA_SCOPE_CHAIN: whole-file Java prompt header lacks WarehouseService > transfer scope");
    }
    if ((fimPrompt.match(/^import\s+java\.time\.Instant\s*;/gm) || []).length > 1) {
      fails.push("DUPLICATED_IMPORTS_IN_WHOLE_FILE_PROMPT: imports prepended twice in whole-file FIM prompt");
    }
    return fails;
  },
});

// ── J7: Concurrency, IO, JDBC & Unit Testing (8 cases, 7 javacCheck) ──
addCase({
  id: "J701",
  category: "J7",
  title: "CompletableFuture.supplyAsync(...).thenApply(...).exceptionally(...) chain",
  filename: "InventoryWorker.java",
  fixture: FX_CONCURRENCY,
  hole: "J701",
  javacCheck: true,
  expectMultiLine: true,
  mustMatch: [[/thenApply|thenCompose|handle/, "chains async stage"]],
});
addCase({
  id: "J702",
  category: "J7",
  title: "ReentrantLock lock.lock() + try { ... } finally { lock.unlock(); }",
  filename: "InventoryWorker.java",
  fixture: FX_CONCURRENCY,
  hole: "J702",
  javacCheck: true,
  expectMultiLine: true,
  mustMatch: [[/lock\.lock\(\)/, "acquires lock"], [/finally/, "has finally block"], [/lock\.unlock\(\)/, "releases lock in finally"]],
});
addCase({
  id: "J703",
  category: "J7",
  title: "try-with-resources BufferedReader reading UTF-8 lines",
  filename: "InventoryWorker.java",
  fixture: FX_CONCURRENCY,
  hole: "J703",
  javacCheck: true,
  expectMultiLine: true,
  mustMatch: [[/try\s*\(/, "try-with-resources"], [/BufferedReader|readAllLines|lines\(/, "reads lines"]],
});
addCase({
  id: "J704",
  category: "J7",
  title: "JDBC try (PreparedStatement ps = conn.prepareStatement(sql)) + ResultSet",
  filename: "InventoryWorker.java",
  fixture: FX_CONCURRENCY,
  hole: "J704",
  javacCheck: true,
  expectMultiLine: true,
  mustMatch: [[/try\s*\(\s*PreparedStatement/, "try-with-resources PreparedStatement"], [/setString\s*\(\s*1/, "binds parameter 1"], [/executeQuery/, "executes query"]],
});
addCase({
  id: "J705",
  category: "J7",
  title: "JUnit 5 @Test body with assertEquals & assertThrows",
  filename: "PriceCalculatorTest.java",
  fixture: FX_JUNIT,
  hole: "J705",
  expectMultiLine: true,
  mustMatch: [[/assertEquals/, "asserts total via assertEquals"], [/assertThrows/, "asserts negative quantity via assertThrows"]],
});

// Helper for J706-J708 nextEdit Java bug-fix scenarios
function makeJavaNextEditCase({ id, title, filename, className, rawDoc, editNeedle, verifySpliced }) {
  return {
    id,
    category: "J7",
    title,
    filename,
    className,
    javacCheck: true,
    expectMultiLine: false,
    referenceSource: rawDoc,
    customRun: async (tc) => {
      resetSettings();
      const doc = new FakeDocument(rawDoc, "java", filename);
      doc.uri = {
        fsPath: `D:\\workspace\\project\\src\\main\\java\\${filename}`,
        toString: () => `file:///workspace/project/src/${id}/${filename}`,
      };
      const lines = rawDoc.split("\n");
      const bugLine = lines.findIndex((l) => l.includes(editNeedle));
      assert(bugLine >= 0, `editNeedle not found in ${id}`);
      for (const fn of docListeners) {
        fn({
          document: doc,
          contentChanges: [
            {
              text: lines[bugLine],
              range: { start: new Position(bugLine, 0), end: new Position(bugLine, lines[bugLine].length) },
            },
          ],
        });
      }
      mockVscode.window.activeTextEditor = {
        document: doc,
        selection: new Selection(new Position(bugLine + 1, 8), new Position(bugLine + 1, 8)),
        revealRange() {},
      };
      statusBarText = "";
      const callStart = httpCalls.length;
      await commandHandlers["dsAutocomplete.nextEdit"]();
      const callsSlice = httpCalls.slice(callStart);
      const failures = [];
      if (callsSlice.length !== 1) {
        failures.push(`EXPECTED_1_HTTP_CALL: got ${callsSlice.length}`);
      } else if (callsSlice[0].requestBody?.response_format?.type !== "json_object") {
        failures.push(`MISSING_JSON_MODE: got ${JSON.stringify(callsSlice[0].requestBody?.response_format)}`);
      }
      const activePos = mockVscode.window.activeTextEditor.selection.active;
      const items = await capturedProvider.provideInlineCompletionItems(doc, activePos, autoTrigger, makeCancelToken());
      if (!items || items.length === 0) {
        failures.push(`NEXT_EDIT_NO_ITEM: statusBar=${JSON.stringify(statusBarText)}, raw=${JSON.stringify(callsSlice[0]?.rawContent)}`);
        return { failures, items: [], doc, pos: activePos, callsSlice, splicedInfo: null };
      }
      const item = items[0];
      const insertText = String(item.insertText || "");
      for (const leak of detectLeaks(insertText)) failures.push(`${leak}: found in insertText`);
      if (!item.range) failures.push("NEXT_EDIT_MISSING_RANGE: expected range replacement");
      const splicedInfo = simulateSplice(doc, activePos, item);
      const lexS = lexJava(splicedInfo.spliced);
      if (lexS.unterminated) failures.push(`UNTERMINATED_LITERAL: ${lexS.unterminated}`);
      const bal = netBalance(lexS.code);
      if (bal.brace !== 0 || bal.paren !== 0 || bal.bracket !== 0) {
        failures.push(`BRACKET_IMBALANCE: spliced file net {}=${bal.brace} ()=${bal.paren} []=${bal.bracket}`);
      }
      failures.push(...verifySpliced(splicedInfo.spliced, insertText));
      return { failures, items, doc, pos: activePos, callsSlice, splicedInfo };
    },
  };
}

addCase(
  makeJavaNextEditCase({
    id: "J706",
    title: "nextEdit Java bug-fix: String == \"PENDING\" -> .equals / Objects.equals",
    filename: "PaymentGate.java",
    className: "PaymentGate",
    rawDoc: FX_NE_STRING_EQ,
    editNeedle: 'order.status() == "PENDING"',
    verifySpliced: (spliced) => {
      const f = [];
      if (spliced.includes('== "PENDING"') || spliced.includes('"PENDING" ==')) {
        f.push("NEXT_EDIT_DID_NOT_FIX_STRING_EQ: spliced file still compares String with ==");
      }
      if (!/\.equals\s*\(|Objects\.equals\s*\(/.test(spliced)) {
        f.push("NEXT_EDIT_MISSING_EQUALS: expected String.equals or Objects.equals");
      }
      return f;
    },
  })
);
addCase(
  makeJavaNextEditCase({
    id: "J707",
    title: "nextEdit Java bug-fix: BigDecimal.equals(ZERO) -> compareTo / signum",
    filename: "InvoiceCalculator.java",
    className: "InvoiceCalculator",
    rawDoc: FX_NE_BIGDECIMAL,
    editNeedle: "total.equals(BigDecimal.ZERO)",
    verifySpliced: (spliced) => {
      const f = [];
      if (spliced.includes("total.equals(BigDecimal.ZERO)")) {
        f.push("NEXT_EDIT_DID_NOT_FIX_BIGDECIMAL_EQUALS: scale-sensitive BigDecimal.equals(ZERO) still present");
      }
      if (!/compareTo\s*\(\s*BigDecimal\.ZERO\s*\)\s*==\s*0|signum\s*\(\s*\)\s*==\s*0/.test(spliced)) {
        f.push("NEXT_EDIT_MISSING_COMPARETO: expected total.compareTo(BigDecimal.ZERO) == 0 or total.signum() == 0");
      }
      return f;
    },
  })
);
addCase(
  makeJavaNextEditCase({
    id: "J708",
    title: "nextEdit Java bug-fix: off-by-one i <= prices.size() -> i < prices.size()",
    filename: "PriceStats.java",
    className: "PriceStats",
    rawDoc: FX_NE_OFF_BY_ONE,
    editNeedle: "i <= prices.size()",
    verifySpliced: (spliced) => {
      const f = [];
      if (spliced.includes("i <= prices.size()")) {
        f.push("NEXT_EDIT_DID_NOT_FIX_OFF_BY_ONE: i <= prices.size() still present");
      }
      if (!/i\s*<\s*prices\.size\(\)|for\s*\(\s*BigDecimal\s+\w+\s*:\s*prices\s*\)/.test(spliced)) {
        f.push("NEXT_EDIT_MISSING_BOUND_FIX: expected i < prices.size() or for-each loop");
      }
      return f;
    },
  })
);

// ── J8: Repeatability Soak (5 tricky Java cases x 3 rounds = 15 calls, all javacCheck) ──
const SOAK_SPECS = [
  {
    key: "S1",
    title: "Soak: Javadoc -> static average(List<Double>) method",
    filename: "PriceUtil.java",
    expectChatRoute: true,
    expectMultiLine: true,
    mustMatch: [[/double\s+average\s*\(\s*List<Double>/, "average signature"]],
  },
  {
    key: "S2",
    title: "Soak: Person.builder()...build() fluent chain",
    filename: "Person.java",
    expectMultiLine: true,
    mustMatch: [[/\.name\s*\(/, ".name(...)"], [/\.build\s*\(\s*\)\s*;/, ".build();"]],
  },
  {
    key: "S3",
    title: "Soak: Auto-closed repository.findById(|); without ););",
    filename: "UserLookup.java",
    inCall: true,
    expectMultiLine: false,
    mustMatch: [[/\bid\b/, "passes id"]],
  },
  {
    key: "S4",
    title: "Soak: Stream .collect(Collectors.groupingBy(String::length))",
    filename: "WordStats.java",
    expectMultiLine: false,
    mustMatch: [[/groupingBy/, "Collectors.groupingBy"]],
  },
  {
    key: "S5",
    title: "Soak: Line-end right after @Override| -> Point.toString()",
    filename: "Point.java",
    expectMultiLine: true,
    mustMatch: [[/public\s+String\s+toString\s*\(\s*\)/, "toString() signature"]],
  },
];

for (const spec of SOAK_SPECS) {
  for (let round = 1; round <= 3; round++) {
    addCase({
      id: `J8_${spec.key}_R${round}`,
      soakGroup: `J8_${spec.key}`,
      category: "J8",
      title: `${spec.title} (round ${round}/3)`,
      filename: spec.filename,
      fixture: SOAK_FX[spec.key](round),
      hole: spec.key,
      inCall: spec.inCall || false,
      javacCheck: true,
      expectChatRoute: spec.expectChatRoute || false,
      expectMultiLine: spec.expectMultiLine,
      mustMatch: spec.mustMatch,
      checkFn: ({ callsSlice }) =>
        callsSlice.length !== 1 ? [`CACHE_HIT_IN_SOAK: expected 1 live HTTP call, got ${callsSlice.length}`] : [],
    });
  }
}

// ══════════════════════════════════════════════════════════════════════
// BATCH JAVAC VERIFICATION (JDK 21, os.tmpdir() cleaned in finally)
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
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: 60000,
    }
  );
}

function parseJavacErrorsByPkg(output, pkgToEntry) {
  const byId = new Map();
  const lines = String(output || "").split(/\r?\n/);
  const re = /[\\/](bench_[a-z0-9_]+)[\\/][^:\r\n]+\.java:(\d+):\s*error:\s*(.+)/i;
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

// Compiles every pure-JDK candidate in isolated per-case packages inside os.tmpdir().
// Fixed-point batching: if pass 1 hits parse errors in some files (which stops javac
// before type-checking the rest), those files are recorded and removed and javac is
// re-run on the survivors until javac exits 0 — guaranteeing full parse + typecheck +
// bytecode generation on every passing file in typically 1-3 fast invocations.
function batchVerifyWithJavac(candidates) {
  const outcomes = new Map(); // id -> { passed, errors }
  if (candidates.length === 0) return outcomes;
  if (!fs.existsSync(JAVAC)) {
    for (const c of candidates) outcomes.set(c.id, { passed: false, errors: [`javac not found at ${JAVAC}`] });
    return outcomes;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-java-bench-"));
  try {
    const srcRoot = path.join(tmpDir, "src");
    const outDir = path.join(tmpDir, "classes");
    fs.mkdirSync(srcRoot, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    const pkgToEntry = new Map();
    let remaining = [];
    for (const c of candidates) {
      const pkg = `bench_${c.id.toLowerCase().replace(/[^a-z0-9_]/g, "_")}`;
      const pkgDir = path.join(srcRoot, pkg);
      fs.mkdirSync(pkgDir, { recursive: true });
      const className = extractPublicTypeName(c.javaSource, c.filename);
      const hasPkg = /^\s*package\s+[\w.]+\s*;/m.test(c.javaSource);
      const wrapped = hasPkg ? c.javaSource : `package ${pkg};\n${c.javaSource}`;
      const filePath = path.join(pkgDir, `${className}.java`);
      fs.writeFileSync(filePath, wrapped, "utf8");
      const entry = { id: c.id, pkg, className, filePath, lineOffset: hasPkg ? 0 : 1 };
      pkgToEntry.set(pkg, entry);
      remaining.push(entry);
    }

    let guard = 0;
    while (remaining.length > 0 && guard++ < 12) {
      const res = runJavacOnce(outDir, remaining, tmpDir);
      if (res.status === 0) {
        for (const e of remaining) outcomes.set(e.id, { passed: true, errors: [] });
        remaining = [];
        break;
      }
      const combined = `${res.stderr || ""}\n${res.stdout || ""}`;
      const errMap = parseJavacErrorsByPkg(combined, pkgToEntry);
      if (errMap.size === 0) {
        // Fallback: isolate per file so no single malformed file masks the rest
        for (const e of remaining) {
          const single = runJavacOnce(outDir, [e], tmpDir);
          if (single.status === 0) {
            outcomes.set(e.id, { passed: true, errors: [] });
          } else {
            const singleOut = `${single.stderr || ""}\n${single.stdout || ""}`;
            const parsed = parseJavacErrorsByPkg(singleOut, pkgToEntry).get(e.id) || [singleOut.trim().slice(0, 200) || `javac exit ${single.status}`];
            outcomes.set(e.id, { passed: false, errors: parsed });
          }
        }
        remaining = [];
        break;
      }
      for (const [id, errs] of errMap.entries()) {
        outcomes.set(id, { passed: false, errors: errs });
      }
      remaining = remaining.filter((e) => !errMap.has(e.id));
    }
    for (const e of remaining) {
      outcomes.set(e.id, { passed: false, errors: ["javac batch guard exceeded"] });
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
  return outcomes;
}

// ══════════════════════════════════════════════════════════════════════
// RUNNER, METRICS & ROOT-CAUSE GROUPING
// ══════════════════════════════════════════════════════════════════════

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

function countNonEmptyLines(text) {
  if (!text || !text.trim()) return 0;
  return text.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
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

async function runStandardCase(tc) {
  resetSettings(tc.settingsOverride || {});
  mockVscode.window.activeTextEditor = null;
  const mat = materialize(tc.fixture, tc.hole);
  const parsed = parseCursorDoc(mat.withCursor, tc);
  const callStart = httpCalls.length;
  const items = await capturedProvider.provideInlineCompletionItems(parsed.doc, parsed.pos, autoTrigger, makeCancelToken());
  const callsSlice = httpCalls.slice(callStart);
  const inv = checkJavaInvariants(tc, mat, parsed.doc, parsed.pos, items, callsSlice);
  return {
    failures: inv.failures,
    items,
    doc: parsed.doc,
    pos: parsed.pos,
    callsSlice,
    splicedInfo: inv.splicedInfo,
    reference: mat.reference,
  };
}

function selectCases() {
  if (!filterArg) return CASES;
  const tokens = filterArg
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return CASES.filter((c) => tokens.some((t) => c.category === t || c.id === t || c.id.startsWith(t)));
}

function classifyRootCause(r) {
  const f = r.failures.join(" | ");
  const raw = r.rawOutputs[r.rawOutputs.length - 1] || "";
  if (/DOUBLED_CLOSER_OVERLAP|DOUBLED_SEMICOLON|DUPLICATED_CLOSING_BRACE_OVERLAP|REPEATS_SUFFIX|must not emit closing text-block quotes|must not duplicate closing text-block/.test(f)) {
    return "RC1: Suffix / auto-closed pair / closing brace / text-block overlap not deduplicated (`););`, `));`, `} }`, `\"\"\"`)";
  }
  if (/GLUED_AFTER_ANNOTATION|GLUED_ANNOTATION_TOKEN|GLUED_MULTILINE_AFTER_BRACE|GLUED_AFTER_TERMINATOR|GLUED_TOKEN_SPACES_AT_LINE_END/.test(f)) {
    return "RC2: Line-end completion missing leading newline + indent after `@Annotation`, `{`, `;`, or `}`";
  }
  if (/NOT_ROUTED_TO_COMMENT_TO_CODE|EMPTY_COMMENT_INSTRUCTION/.test(f)) {
    return "RC3: Javadoc `/** ... */`, `/* ... */`, or Javadoc+`@Annotation` not routed to comment-to-code chat";
  }
  if (/JAVA_HEADER_USES_HASH_COMMENT|MISSING_JAVA_SCOPE_CHAIN|MISSING_JAVA_SYMBOL_OUTLINE|MISSING_JAVA_IMPORTS_ON_TRUNCATION|DUPLICATED_IMPORTS_IN_WHOLE_FILE_PROMPT/.test(f)) {
    return "RC4: Java context header uses `#`, lacks Java scope/outline/imports, or duplicates imports in whole-file mode";
  }
  if (r.destroyedEarly && (/EMPTY_RESULT|BRACKET_IMBALANCE|MISSING_EXPECTED_CONTENT|JAVAC_COMPILE_ERROR/.test(f))) {
    return "RC5: Premature SSE early-resolve (`RE_EARLY_BOUNDARY` / `\\n\\n` / 8-token cutoff) truncates Java generics, chains & bodies";
  }
  if (/DOUBLE_INDENTATION|SPURIOUS_LEADING_NEWLINE_ON_BLANK_LINE|INDENT_NOT_UNIT_MULTIPLE|TAB_IN_SPACE_FILE/.test(f)) {
    return "RC6: Java indentation misalignment (double indent / broken continuation indent)";
  }
  if (/NEXT_EDIT_/.test(f)) {
    return "RC7: `nextEdit` prediction or old-text localization / bug-fix miss on Java";
  }
  if (/JAVAC_COMPILE_ERROR/.test(f)) {
    return "RC8: Model/post-processed Java fails JDK 21 `javac` type/symbol/syntax check (non-early-stopped)";
  }
  if (/EMPTY_RESULT/.test(f) && raw.trim().length > 0) {
    return "RC9: Non-empty LLM output wiped out by `postProcessCompletion` (P2b bracket balance / dedup)";
  }
  return `RC10: Other (${(r.failures[0] || "UNKNOWN").split(":")[0]})`;
}

function runSelfCheck() {
  console.log("=== Java Benchmark Self-Check (Ground-Truth Fixtures + JDK 21 javac) ===");
  const javacInputs = [];
  let lineStatsMin = Infinity;
  let lineStatsMax = 0;
  for (const tc of CASES) {
    const src = tc.fixture ? materialize(tc.fixture, tc.hole).reference : tc.referenceSource;
    const lc = src.split(/\r?\n/).length;
    lineStatsMin = Math.min(lineStatsMin, lc);
    lineStatsMax = Math.max(lineStatsMax, lc);
    const lex = lexJava(src);
    assert(!lex.unterminated, `${tc.id} fixture has unterminated ${lex.unterminated}`);
    const bal = netBalance(lex.code);
    assert(bal.brace === 0 && bal.paren === 0 && bal.bracket === 0, `${tc.id} fixture bracket imbalance: ${JSON.stringify(bal)}`);
    if (tc.javacCheck) {
      javacInputs.push({ id: tc.id, filename: tc.filename, javaSource: src });
    }
  }
  const res = batchVerifyWithJavac(javacInputs);
  const failed = [...res.entries()].filter(([, v]) => !v.passed);
  console.log(`Total cases    : ${CASES.length} (fixture line range: ${lineStatsMin}..${lineStatsMax} lines)`);
  console.log(`javac fixtures : ${javacInputs.length - failed.length}/${javacInputs.length} PASS`);
  if (failed.length > 0) {
    for (const [id, v] of failed) console.error(`  SELF-CHECK FAIL ${id}: ${v.errors.join(" ; ")}`);
    process.exit(1);
  }
}

async function main() {
  if (selfCheckMode) {
    runSelfCheck();
    return;
  }

  const selected = selectCases();
  if (listOnly) {
    for (const c of selected) {
      console.log(`${c.id.padEnd(11)} [${c.category}] javac=${c.javacCheck ? "Y" : "N"} ml=${c.expectMultiLine ? "Y" : "N"} ${c.filename} :: ${c.title}`);
    }
    console.log(`Listed ${selected.length}/${CASES.length} cases.`);
    return;
  }

  ext.activate({
    subscriptions: [],
    globalState: { get: () => undefined, update: async () => {} },
  });
  assert(capturedProvider, "extension.js registered inline completion provider");

  const javacPlanned = selected.filter((c) => c.javacCheck).length;
  console.log(
    `=== DS Autocomplete Enterprise Java Live Benchmark ===\n` +
      `Endpoint    : ${DEFAULT_SETTINGS.apiBase}\n` +
      `Model       : ${DEFAULT_SETTINGS.model}\n` +
      `javac       : ${noJavac ? "SKIPPED (--no-javac)" : JAVAC}\n` +
      `Cases       : ${selected.length} (corpus: ${CASES.length}, javacCheck: ${javacPlanned})\n`
  );

  const results = [];
  const PER_CASE_TIMEOUT_MS = 35000;

  for (let i = 0; i < selected.length; i++) {
    const tc = selected[i];
    const t0 = Date.now();
    let outcome;
    try {
      const fn = tc.customRun ? () => tc.customRun(tc) : () => runStandardCase(tc);
      outcome = await withTimeout(fn(), PER_CASE_TIMEOUT_MS, tc.id);
    } catch (err) {
      outcome = {
        failures: [`UNCAUGHT_EXCEPTION: ${err.message}`],
        items: [],
        doc: null,
        pos: null,
        callsSlice: [],
        splicedInfo: null,
      };
    }
    const elapsedMs = Date.now() - t0;
    const itemText = outcome.items?.[0]?.insertText ? String(outcome.items[0].insertText) : "";
    const nonEmptyLines = countNonEmptyLines(itemText);
    const preview = itemText.replace(/\r/g, "\\r").replace(/\n/g, "\\n").slice(0, 56);
    const destroyedEarly = outcome.callsSlice.some((c) => c.destroyedByClient);

    const rec = {
      id: tc.id,
      soakGroup: tc.soakGroup || null,
      category: tc.category,
      filename: tc.filename,
      title: tc.title,
      javacCheck: !!tc.javacCheck,
      javacPassed: null,
      javacErrors: [],
      expectMultiLine: !!tc.expectMultiLine,
      nonEmptyLines,
      elapsedMs,
      httpCallsCount: outcome.callsSlice.length,
      destroyedEarly,
      failures: outcome.failures,
      rawOutputs: outcome.callsSlice.map((c) => c.rawContent),
      httpErrors: outcome.callsSlice.map((c) => c.error).filter(Boolean),
      insertText: itemText,
      itemRange: outcome.items?.[0]?.range || null,
      spliced: outcome.splicedInfo?.spliced || null,
      docText: outcome.doc ? outcome.doc.getText() : null,
      cursorLine: outcome.pos ? outcome.pos.line : 0,
    };
    results.push(rec);

    const prelimPass = rec.failures.length === 0;
    const tag = prelimPass ? (rec.javacCheck && !noJavac ? "PEND" : "PASS") : "FAIL";
    const errSuffix = prelimPass ? "" : ` -> ${rec.failures[0]}`;
    console.log(
      `[${String(i + 1).padStart(2, "0")}/${selected.length}] ${tag} ${tc.id.padEnd(10)} ` +
        `${String(elapsedMs).padStart(5)}ms  L=${String(nonEmptyLines).padStart(2)}  ` +
        `${tc.title.slice(0, 52).padEnd(52)} | ${JSON.stringify(preview)}${errSuffix}`
    );
    if (verbose && itemText) {
      console.log(`      insertText: ${JSON.stringify(itemText)}`);
    }
  }

  // ── Batch JDK 21 javac verification on all javacCheck cases ────────
  if (!noJavac) {
    const javacCandidates = [];
    for (const r of results) {
      if (!r.javacCheck) continue;
      if (!r.spliced) {
        r.javacPassed = false;
        r.javacErrors = ["no non-empty completion produced to splice"];
        continue;
      }
      javacCandidates.push({ id: r.id, filename: r.filename, javaSource: r.spliced });
    }
    if (javacCandidates.length > 0) {
      const tJavac = Date.now();
      const jMap = batchVerifyWithJavac(javacCandidates);
      const javacMs = Date.now() - tJavac;
      for (const r of results) {
        if (!r.javacCheck || !r.spliced) continue;
        const jr = jMap.get(r.id) || { passed: false, errors: ["missing javac result"] };
        r.javacPassed = jr.passed;
        r.javacErrors = jr.errors;
        if (!jr.passed) {
          r.failures.push(`JAVAC_COMPILE_ERROR: ${jr.errors.join(" ; ")}`);
        }
      }
      const jPass = results.filter((r) => r.javacCheck && r.javacPassed).length;
      const jTotal = results.filter((r) => r.javacCheck).length;
      console.log(`\n[javac] Verified ${jTotal} pure-JDK spliced files in ${javacMs}ms -> ${jPass}/${jTotal} compiled cleanly.`);
    }
  }

  for (const r of results) {
    r.passed = r.failures.length === 0;
  }

  // ── Scorecard Summary ──────────────────────────────────────────────
  const cats = ["J1", "J2", "J3", "J4", "J5", "J6", "J7", "J8"];
  const catNames = {
    J1: "Spring Boot Controller & REST APIs",
    J2: "Spring Service, Transactions & DTO Mapping",
    J3: "Streams, Optionals, Lambdas & Collections",
    J4: "Modern Java 17/21 (Records/Enums/Switch/Builder/TextBlock)",
    J5: "Javadoc, // Chinese Comments & Annotation Generation",
    J6: "Tricky VS Code Cursors, Auto-Closed Pairs, CRLF & >180L",
    J7: "Concurrency, IO, JDBC, JUnit 5 & nextEdit Bug Fixes",
    J8: "Repeatability Soak (5 cases x 3 rounds)",
  };

  console.log("\n================================================================================");
  console.log("JAVA LIVE BENCHMARK SCORECARD");
  console.log("================================================================================");
  let totalPass = 0;
  let totalFail = 0;
  for (const cat of cats) {
    const subset = results.filter((r) => r.category === cat);
    if (subset.length === 0) continue;
    const passCount = subset.filter((r) => r.passed).length;
    const failCount = subset.length - passCount;
    totalPass += passCount;
    totalFail += failCount;
    const lat = summarizeLatencies(subset.map((r) => r.elapsedMs));
    const jSub = subset.filter((r) => r.javacCheck);
    const jStr = jSub.length
      ? `javac=${jSub.filter((r) => r.javacPassed).length}/${jSub.length}`.padEnd(12)
      : "javac=n/a   ";
    const mlSub = subset.filter((r) => r.expectMultiLine);
    const mlGe2 = mlSub.filter((r) => r.nonEmptyLines >= 2).length;
    const mlStr = mlSub.length ? `ml>=2=${mlGe2}/${mlSub.length}` : "ml=n/a";
    console.log(
      `${cat} (${catNames[cat].padEnd(56)}): ` +
        `${String(passCount).padStart(2)}/${String(subset.length).padEnd(2)} PASS | ` +
        `${jStr} | ${mlStr.padEnd(11)} | p50=${lat.p50}ms p95=${lat.p95}ms`
    );
  }

  // Overall metrics
  const allLat = summarizeLatencies(results.map((r) => r.elapsedMs));
  const jAll = results.filter((r) => r.javacCheck);
  const jNonEmpty = jAll.filter((r) => r.spliced);
  const jPassAll = jAll.filter((r) => r.javacPassed).length;
  const mlAll = results.filter((r) => r.expectMultiLine);
  const mlGe2All = mlAll.filter((r) => r.nonEmptyLines >= 2).length;
  const mlAvgLines = mlAll.length
    ? (mlAll.reduce((acc, r) => acc + r.nonEmptyLines, 0) / mlAll.length).toFixed(2)
    : "0.00";
  const mlPct = mlAll.length ? ((mlGe2All / mlAll.length) * 100).toFixed(1) : "0.0";
  const jPctAll = jAll.length ? ((jPassAll / jAll.length) * 100).toFixed(1) : "0.0";
  const jPctSpliced = jNonEmpty.length ? ((jPassAll / jNonEmpty.length) * 100).toFixed(1) : "0.0";
  const earlyCutCount = results.filter((r) => r.destroyedEarly).length;

  console.log("--------------------------------------------------------------------------------");
  console.log(
    `TOTAL             : ${totalPass}/${results.length} PASS (${((totalPass / Math.max(1, results.length)) * 100).toFixed(1)}%), ${totalFail} FAIL | Live HTTP calls: ${httpCalls.length}`
  );
  console.log(
    `JAVAC (JDK 21)    : ${jPassAll}/${jAll.length} (${jPctAll}%) across all javacCheck cases | ${jPassAll}/${jNonEmpty.length} (${jPctSpliced}%) among non-empty`
  );
  console.log(
    `MULTI-LINE RATE   : ${mlGe2All}/${mlAll.length} (${mlPct}%) >= 2 non-empty lines | avg=${mlAvgLines} non-empty lines on multi-line cases`
  );
  console.log(
    `LATENCY           : min=${allLat.min}ms  p50=${allLat.p50}ms  p90=${allLat.p90}ms  p95=${allLat.p95}ms  max=${allLat.max}ms  mean=${allLat.mean}ms`
  );
  console.log(
    `STREAM EARLY-CUT  : ${earlyCutCount}/${results.length} cases had SSE stream destroyed early by client`
  );

  // J8 soak breakdown per template
  const soakResults = results.filter((r) => r.category === "J8");
  if (soakResults.length > 0) {
    const groups = [...new Set(soakResults.map((r) => r.soakGroup))];
    const summary = groups
      .map((g) => {
        const sub = soakResults.filter((r) => r.soakGroup === g);
        return `${g}:${sub.filter((r) => r.passed).length}/${sub.length}`;
      })
      .join("  ");
    console.log(`SOAK CONSISTENCY  : ${summary}`);
  }

  // ── Grouped Root Causes ────────────────────────────────────────────
  const failedResults = results.filter((r) => !r.passed);
  if (failedResults.length > 0) {
    console.log("\n================================================================================");
    console.log(`GROUPED ROOT CAUSES (${failedResults.length} failed cases)`);
    console.log("================================================================================");
    const byPrimary = new Map();
    const byRuleTag = new Map();
    for (const r of failedResults) {
      const rc = classifyRootCause(r);
      if (!byPrimary.has(rc)) byPrimary.set(rc, []);
      byPrimary.get(rc).push(r.id);
      for (const f of r.failures) {
        const tag = f.split(":")[0];
        if (!byRuleTag.has(tag)) byRuleTag.set(tag, []);
        byRuleTag.get(tag).push(r.id);
      }
    }
    const sortedPrimary = [...byPrimary.entries()].sort((a, b) => b[1].length - a[1].length);
    for (const [rc, ids] of sortedPrimary) {
      console.log(`- [${String(ids.length).padStart(2)} cases] ${rc}`);
      console.log(`    IDs: ${ids.join(", ")}`);
    }
    console.log("\nFailure Tag Frequency (a case can trigger multiple checks):");
    for (const [tag, ids] of [...byRuleTag.entries()].sort((a, b) => b[1].length - a[1].length)) {
      console.log(`  * ${tag.padEnd(40)} : ${String(ids.length).padStart(2)} (${ids.join(", ")})`);
    }

    console.log("\n================================================================================");
    console.log(`DETAILED FAILURES (${failedResults.length})`);
    console.log("================================================================================");
    for (const f of failedResults) {
      console.log(
        `\n--- [${f.id}] (${f.category}/${f.filename}) ${f.title} (${f.elapsedMs}ms, lines=${f.nonEmptyLines}, earlyCut=${f.destroyedEarly}) ---`
      );
      console.log(`Failures   : ${f.failures.join(" | ")}`);
      if (f.httpErrors.length) console.log(`HTTP Errors: ${f.httpErrors.join(" | ")}`);
      console.log(`Raw Output : ${JSON.stringify(f.rawOutputs)}`);
      console.log(`insertText : ${JSON.stringify(f.insertText)}`);
      if (f.itemRange) console.log(`item.range : ${JSON.stringify(f.itemRange)}`);
      if (f.spliced) {
        console.log(`Spliced Excerpt:\n${excerptAroundLine(f.spliced, f.cursorLine, 3)}`);
      }
    }
  }

  process.exit(totalFail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("JAVA BENCHMARK FATAL:", err);
  process.exit(2);
});
