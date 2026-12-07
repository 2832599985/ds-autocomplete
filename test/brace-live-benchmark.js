// Multi-Language Brace Balance Live Benchmark for ds-autocomplete
// Exercises the REAL extension.js provider against an OpenAI/FIM endpoint:
//   DS_API_BASE (default: https://api.deepseek.com/beta/completions)
//   DS_API_KEY  (required for live runs)
//   DS_MODEL    (default: deepseek-v4.1-flash)
//   requestTimeoutMs: 25000
//   debounceMs:       50
//   chainedTab:       false
//
// 30 realistic brace-prone live scenarios across:
//   Java (14), TypeScript (5), JavaScript (5), Go (3), Rust (3)
//
// On EVERY live case:
//   - Splices completion into the document (LF & CRLF accurate)
//   - Independently lexes the spliced document (comments/strings/chars/text blocks/
//     raw strings/templates/regexes skipped) and asserts braceDelta === 0,
//     parenDelta === 0, bracketDelta === 0, minBraceDepth >= 0, !unterminated
//   - Asserts no doubled '{ {' on echoed-brace cursors or duplicate '}\n}' closers
//   - Batch-compiles ALL 14 spliced Java outputs with JDK 21 javac in os.tmpdir()
//     (temp directory always removed in finally)
//   - Syntax-checks ALL 5 spliced JavaScript outputs with Node new vm.Script(...)
//   - Strips types with Node Module.stripTypeScriptTypes and checks all 5 TS outputs
//
// Run:   node test/brace-live-benchmark.js
// Flags: --filter=<J01|TS|java,...>   case id / language filter (comma-separated)
//        --selfcheck                    verify all 30 ground-truth fixtures offline
//        --verbose                      print raw & spliced details
//        --list                         list all 30 scenarios and exit

const assert = require("assert");
const Module = require("module");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const { spawnSync } = require("child_process");
const { StringDecoder } = require("string_decoder");

// ── CLI flags ────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const filterArg = (args.find((a) => a.startsWith("--filter=")) || "").slice(9);
const selfCheckMode = args.includes("--selfcheck");
const verbose = args.includes("--verbose");
const listOnly = args.includes("--list");
const JAVAC = process.env.JAVAC || process.env.JAVAC_EXE || (process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, "bin", process.platform === "win32" ? "javac.exe" : "javac") : "javac");
const LIVE_API_BASE = process.env.DS_API_BASE || "https://api.deepseek.com/beta/completions";
const LIVE_API_KEY = process.env.DS_API_KEY || "";
const LIVE_MODEL = process.env.DS_MODEL || "deepseek-v4.1-flash";

// ── Settings (exact live benchmark config) ───────────────────────────────────
const DEFAULT_SETTINGS = {
  apiKey: LIVE_API_KEY,
  model: LIVE_MODEL,
  apiBase: LIVE_API_BASE,
  maxTokens: 80,
  temperature: 0,
  debounceMs: 50,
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

// ── VS Code API Mock (LF + CRLF accurate FakeDocument) ───────────────────────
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
  constructor(text, lang = "java", filename = null, idTag = "case") {
    this.text = text;
    this.languageId = lang;
    this.eol = text.includes("\r\n") ? "\r\n" : "\n";
    this.version = 1;
    const fname = filename || `${idTag}.${lang}`;
    this.uri = {
      scheme: "file",
      fsPath: `D:\\workspace\\brace-bench\\${idTag}\\${fname}`,
      toString: () => `file:///workspace/brace-bench/${idTag}/${fname}`,
    };
    this._lines = indexDocumentLines(text);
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

// ── Captured VS Code Host State ──────────────────────────────────────────────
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
    onDidChangeTextEditorVisibleRanges: () => ({ dispose() {} }),
    createTextEditorDecorationType: () => ({ dispose() {} }),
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

// ── Transparent HTTP Spy (passes straight to live proxy) ─────────────────────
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

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === "vscode") return mockVscode;
  if (id === "http") return spiedHttp;
  return origRequire.apply(this, arguments);
};
const ext = origRequire.call(module, path.resolve(__dirname, "..", "extension.js"));

// ── Independent Multi-Language Lexical Bracket Scanner ───────────────────────
// Deliberately independent from extension.js so any scanner discrepancy in
// extension.js cannot mask itself.
function canStartRegex(lastToken, lineHasNonWsBefore) {
  if (!lineHasNonWsBefore || !lastToken) return true;
  if (/^[=([{,;?:!&|+\-*~%^<>]$/.test(lastToken)) return true;
  if (lastToken === "=>" || lastToken === "${") return true;
  return /^(?:return|throw|case|default|yield|await|typeof|void|delete|in|of|instanceof|new|else|do)$/.test(lastToken);
}

function scanRegexLiteral(src, startIdx) {
  let i = startIdx + 1;
  let inClass = false;
  let hasBody = false;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\n") return -1;
    if (ch === "\\") {
      if (i + 1 >= src.length || src[i + 1] === "\n") return -1;
      hasBody = true;
      i += 2;
      continue;
    }
    if (ch === "[" && !inClass) {
      inClass = true;
      hasBody = true;
      i++;
      continue;
    }
    if (ch === "]" && inClass) {
      inClass = false;
      hasBody = true;
      i++;
      continue;
    }
    if (ch === "/" && !inClass) {
      if (!hasBody) return -1;
      i++;
      while (i < src.length && /[a-zA-Z]/.test(src[i])) i++;
      return i;
    }
    hasBody = true;
    i++;
  }
  return -1;
}

function lexScan(src, lang) {
  const text = String(src || "").replace(/\r\n?/g, "\n");
  const n = text.length;
  const isJava = lang === "java";
  const isGo = lang === "go";
  const isRust = lang === "rust";
  const isJsTs = lang === "javascript" || lang === "typescript";

  let out = "";
  let i = 0;
  let openBraces = 0;
  let closeBraces = 0;
  let braceDepth = 0;
  let minBraceDepth = 0;
  let parenDelta = 0;
  let bracketDelta = 0;
  let unterminated = null;

  let lastToken = "";
  let lineHasNonWsBefore = false;
  const templateBraceStack = [];

  const blank = (seg) => seg.replace(/[^\n]/g, " ");
  const emitBlank = (seg) => {
    out += blank(seg);
  };

  while (i < n) {
    const c = text[i];
    const d = text[i + 1];

    if (c === "\n") {
      out += "\n";
      lineHasNonWsBefore = false;
      i++;
      continue;
    }
    if (c === " " || c === "\t") {
      out += c;
      i++;
      continue;
    }

    // Line comment //
    if (c === "/" && d === "/") {
      let j = i;
      while (j < n && text[j] !== "\n") j++;
      emitBlank(text.slice(i, j));
      i = j;
      continue;
    }

    // Block comment /* ... */
    if (c === "/" && d === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) {
        unterminated = unterminated || "block comment";
        emitBlank(text.slice(i));
        i = n;
        break;
      }
      emitBlank(text.slice(i, end + 2));
      i = end + 2;
      continue;
    }

    // Java text block """..."""
    if (isJava && text.startsWith('"""', i)) {
      let j = i + 3;
      let closed = false;
      while (j < n) {
        if (text[j] === "\\") {
          j += 2;
          continue;
        }
        if (text.startsWith('"""', j)) {
          closed = true;
          break;
        }
        j++;
      }
      if (!closed) {
        unterminated = unterminated || "text block";
        emitBlank(text.slice(i));
        i = n;
        break;
      }
      emitBlank(text.slice(i, j + 3));
      lastToken = '"""';
      lineHasNonWsBefore = true;
      i = j + 3;
      continue;
    }

    // Rust raw strings: r"...", r#"..."#, br#"..."#, cr#"..."#
    if (
      isRust &&
      (c === "r" || ((c === "b" || c === "c") && d === "r")) &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(text[i - 1]))
    ) {
      let j = c === "r" ? i + 1 : i + 2;
      let hashes = 0;
      while (j < n && text[j] === "#") {
        hashes++;
        j++;
      }
      if (text[j] === '"') {
        const closeDelim = '"' + "#".repeat(hashes);
        const end = text.indexOf(closeDelim, j + 1);
        if (end < 0) {
          unterminated = unterminated || "rust raw string";
          emitBlank(text.slice(i));
          i = n;
          break;
        }
        emitBlank(text.slice(i, end + closeDelim.length));
        lastToken = '""';
        lineHasNonWsBefore = true;
        i = end + closeDelim.length;
        continue;
      }
    }

    // Go raw backtick string `...`
    if (isGo && c === "`") {
      const end = text.indexOf("`", i + 1);
      if (end < 0) {
        unterminated = unterminated || "go raw string";
        emitBlank(text.slice(i));
        i = n;
        break;
      }
      emitBlank(text.slice(i, end + 1));
      lastToken = "``";
      lineHasNonWsBefore = true;
      i = end + 1;
      continue;
    }

    // JS/TS template literal `...${...}...`
    if (isJsTs && c === "`") {
      let j = i + 1;
      let closedOrExpr = false;
      while (j < n) {
        if (text[j] === "\\") {
          j += 2;
          continue;
        }
        if (text[j] === "$" && text[j + 1] === "{") {
          emitBlank(text.slice(i, j + 2));
          templateBraceStack.push(0);
          lastToken = "${";
          lineHasNonWsBefore = true;
          i = j + 2;
          closedOrExpr = true;
          break;
        }
        if (text[j] === "`") {
          emitBlank(text.slice(i, j + 1));
          lastToken = "``";
          lineHasNonWsBefore = true;
          i = j + 1;
          closedOrExpr = true;
          break;
        }
        j++;
      }
      if (!closedOrExpr) {
        unterminated = unterminated || "template literal";
        emitBlank(text.slice(i));
        i = n;
      }
      continue;
    }

    // JS/TS regex literal /.../flags
    if (isJsTs && c === "/" && d !== "/" && d !== "*" && canStartRegex(lastToken, lineHasNonWsBefore)) {
      const end = scanRegexLiteral(text, i);
      if (end > i) {
        emitBlank(text.slice(i, end));
        lastToken = "/re/";
        lineHasNonWsBefore = true;
        i = end;
        continue;
      }
    }

    // Standard "..." string literal
    if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"' && text[j] !== "\n") {
        if (text[j] === "\\") j++;
        j++;
      }
      if (text[j] !== '"') {
        unterminated = unterminated || "string literal";
        emitBlank(text.slice(i));
        i = n;
        break;
      }
      emitBlank(text.slice(i, j + 1));
      lastToken = '""';
      lineHasNonWsBefore = true;
      i = j + 1;
      continue;
    }

    // Single quote '...' (JS/TS string, Java/Go char, Rust char vs lifetime)
    if (c === "'") {
      if (isRust) {
        const isChar =
          text[i + 1] === "\\" ||
          (i + 2 < n && text[i + 2] === "'" && text[i + 1] !== "'" && text[i + 1] !== "\n");
        if (!isChar) {
          let j = i + 1;
          while (j < n && /[A-Za-z0-9_]/.test(text[j])) j++;
          const tok = text.slice(i, j);
          out += tok;
          lastToken = tok;
          lineHasNonWsBefore = true;
          i = j;
          continue;
        }
      }
      let j = i + 1;
      while (j < n && text[j] !== "'" && text[j] !== "\n") {
        if (text[j] === "\\") j++;
        j++;
      }
      if (text[j] !== "'") {
        unterminated = unterminated || "char/single-quote literal";
        emitBlank(text.slice(i));
        i = n;
        break;
      }
      emitBlank(text.slice(i, j + 1));
      lastToken = "''";
      lineHasNonWsBefore = true;
      i = j + 1;
      continue;
    }

    // Identifier / keyword / number
    if (/[A-Za-z_$\d]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z_$\d]/.test(text[j])) j++;
      const tok = text.slice(i, j);
      out += tok;
      lastToken = tok;
      lineHasNonWsBefore = true;
      i = j;
      continue;
    }

    // Closing `}` resuming an outer JS/TS template literal
    if (c === "}" && isJsTs && templateBraceStack.length > 0) {
      const top = templateBraceStack.length - 1;
      if (templateBraceStack[top] === 0) {
        templateBraceStack.pop();
        out += " ";
        // Resume scanning inside the template literal immediately
        let j = i + 1;
        let closedOrExpr = false;
        while (j < n) {
          if (text[j] === "\\") {
            j += 2;
            continue;
          }
          if (text[j] === "$" && text[j + 1] === "{") {
            emitBlank(text.slice(i + 1, j + 2));
            templateBraceStack.push(0);
            lastToken = "${";
            lineHasNonWsBefore = true;
            i = j + 2;
            closedOrExpr = true;
            break;
          }
          if (text[j] === "`") {
            emitBlank(text.slice(i + 1, j + 1));
            lastToken = "``";
            lineHasNonWsBefore = true;
            i = j + 1;
            closedOrExpr = true;
            break;
          }
          j++;
        }
        if (!closedOrExpr) {
          unterminated = unterminated || "template literal";
          emitBlank(text.slice(i + 1));
          i = n;
        }
        continue;
      }
      templateBraceStack[top]--;
    }

    if (c === "{") {
      if (isJsTs && templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1]++;
      }
      openBraces++;
      braceDepth++;
      lineHasNonWsBefore = true;
      lastToken = "{";
      out += "{";
      i++;
      continue;
    }

    if (c === "}") {
      closeBraces++;
      braceDepth--;
      if (braceDepth < minBraceDepth) minBraceDepth = braceDepth;
      lineHasNonWsBefore = true;
      lastToken = "}";
      out += "}";
      i++;
      continue;
    }

    if (c === "(") parenDelta++;
    else if (c === ")") parenDelta--;
    else if (c === "[") bracketDelta++;
    else if (c === "]") bracketDelta--;

    const two = text.slice(i, i + 2);
    if (two === "=>" || two === "->") {
      out += two;
      lastToken = two;
      lineHasNonWsBefore = true;
      i += 2;
      continue;
    }

    out += c;
    lastToken = c;
    lineHasNonWsBefore = true;
    i++;
  }

  if (templateBraceStack.length > 0) {
    unterminated = unterminated || "template interpolation";
  }

  return {
    code: out,
    openBraces,
    closeBraces,
    braceDelta: openBraces - closeBraces,
    minBraceDepth,
    parenDelta,
    bracketDelta,
    unterminated,
  };
}

// ── Document / Splice / Leak Helpers ─────────────────────────────────────────
const CURSOR = "§";
const autoTrigger = { triggerKind: 0 };

function makeCancelToken() {
  return {
    isCancellationRequested: false,
    _listeners: [],
    onCancellationRequested(fn) {
      this._listeners.push(fn);
      return { dispose() {} };
    },
  };
}

function buildDocFromTemplate(tc) {
  let normalized = tc.src.replace(/\r\n/g, "\n");
  if (tc.eol === "\r\n") normalized = normalized.replace(/\n/g, "\r\n");
  const idx = normalized.indexOf(CURSOR);
  if (idx < 0) throw new Error(`Missing § cursor in ${tc.id}`);
  const clean = normalized.slice(0, idx) + normalized.slice(idx + 1);
  const doc = new FakeDocument(clean, tc.lang, tc.filename, tc.id);
  const pos = doc.positionAt(idx);
  return { doc, pos, offset: idx };
}

function spliceCompletion(doc, pos, item) {
  const full = doc.getText();
  const eol = doc.eol;
  const rawInsert = String(item.insertText || "");
  const insertText = eol === "\r\n" ? rawInsert.replace(/\r?\n/g, "\r\n") : rawInsert;
  const startOff = item.range ? doc.offsetAt(item.range.start) : doc.offsetAt(pos);
  const endOff = item.range ? doc.offsetAt(item.range.end) : doc.offsetAt(pos);
  const spliced = full.slice(0, startOff) + insertText + full.slice(endOff);
  return { spliced, rawInsert, insertText, startOff, endOff };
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

// ── 30 Live Scenarios: Java (14), TS (5), JS (5), Go (3), Rust (3) ───────────
const CASES = [
  // ── JAVA (14) ──────────────────────────────────────────────────────────────
  {
    id: "J01",
    lang: "java",
    filename: "B01AutoIf.java",
    kind: "auto-closed if",
    title: "Java auto-closed if (quantity <= 0) { § }",
    closedBlock: true,
    src: `public class B01AutoIf {
    public int normalizeQuantity(int quantity) {
        if (quantity <= 0) {
            §
        }
        return Math.min(quantity, 1000);
    }
}
`,
    truth: "return 1;",
  },
  {
    id: "J02",
    lang: "java",
    filename: "B02IfElse.java",
    kind: "if/else",
    title: "Java auto-closed if/else block",
    closedBlock: true,
    src: `public class B02IfElse {
    public double discountedPrice(double basePrice, boolean vip) {
        if (vip) {
            §
        } else {
            return basePrice;
        }
    }
}
`,
    truth: "return basePrice * 0.9;",
  },
  {
    id: "J03",
    lang: "java",
    filename: "B03TryCatch.java",
    kind: "try/catch",
    title: "Java auto-closed try/catch block",
    closedBlock: true,
    src: `public class B03TryCatch {
    public int parsePort(String text, int fallback) {
        try {
            §
        } catch (NumberFormatException ex) {
            return fallback;
        }
    }
}
`,
    truth: "return Integer.parseInt(text.trim());",
  },
  {
    id: "J04",
    lang: "java",
    filename: "B04TryFinally.java",
    kind: "try/finally",
    title: "Java auto-closed try/finally with ReentrantLock",
    closedBlock: true,
    src: `import java.util.concurrent.locks.ReentrantLock;

public class B04TryFinally {
    private final ReentrantLock lock = new ReentrantLock();
    private int counter = 0;

    public int nextId() {
        lock.lock();
        try {
            §
        } finally {
            lock.unlock();
        }
    }
}
`,
    truth: "return ++counter;",
  },
  {
    id: "J05",
    lang: "java",
    filename: "B05DoWhile.java",
    kind: "do/while",
    title: "Java auto-closed do/while loop",
    closedBlock: true,
    src: `public class B05DoWhile {
    public int countHalvings(int value) {
        int steps = 0;
        do {
            §
        } while (value > 1);
        return steps;
    }
}
`,
    truth: "value /= 2;\n            steps++;",
  },
  {
    id: "J06",
    lang: "java",
    filename: "B06AnonInner.java",
    kind: "anonymous class",
    title: "Java auto-closed anonymous Runnable body",
    closedBlock: true,
    src: `public class B06AnonInner {
    private int executed = 0;

    public Runnable buildTask() {
        return new Runnable() {
            @Override
            public void run() {
                §
            }
        };
    }

    public int getExecuted() {
        return executed;
    }
}
`,
    truth: "executed++;",
  },
  {
    id: "J07",
    lang: "java",
    filename: "B07NewMethod.java",
    kind: "new method in closed class",
    title: "Java new complete method inside closed class",
    closedBlock: true,
    src: `public class B07NewMethod {
    public static int add(int a, int b) {
        return a + b;
    }

    §

    public static int clamp(int value, int min, int max) {
        if (value < min) return min;
        if (value > max) return max;
        return value;
    }
}
`,
    truth: "public static int subtract(int a, int b) {\n        return a - b;\n    }",
  },
  {
    id: "J08",
    lang: "java",
    filename: "B08UnclosedInner.java",
    kind: "unclosed inner method",
    title: "Java unclosed inner method inside closed class (docNetBefore=1)",
    unclosedInner: true,
    expectedInnerCloseIndent: "    ",
    src: `public class B08UnclosedInner {
    public int computeNet(int gross, int fee) {
        if (gross <= 0) {
            throw new IllegalArgumentException("gross must be positive");
        }
        §
}
`,
    truth: "return Math.max(0, gross - fee);\n    }",
  },
  {
    id: "J09",
    lang: "java",
    filename: "B09EchoedIfBrace.java",
    kind: "echoed {",
    title: "Java echoed '{' cursor after if (score < 0) {",
    echoedOpenBrace: true,
    src: `public class B09EchoedIfBrace {
    public int clampScore(int score) {
        if (score < 0) { §
        }
        return Math.min(score, 100);
    }
}
`,
    truth: "\n            return 0;",
  },
  {
    id: "J10",
    lang: "java",
    filename: "B10EchoedMethodBrace.java",
    kind: "echoed {",
    title: "Java echoed '{' cursor after method signature {",
    echoedOpenBrace: true,
    src: `public class B10EchoedMethodBrace {
    public int triple(int n) {§
    }
}
`,
    truth: "\n        return n * 3;",
  },
  {
    id: "J11",
    lang: "java",
    filename: "B11Array2D.java",
    kind: "negative control: 2D array",
    title: "Java negative control: int[][] matrix = {§};",
    negativeControl: true,
    src: `public class B11Array2D {
    public int[][] createIdentityMatrix() {
        int[][] matrix = {§};
        return matrix;
    }
}
`,
    truth: "{1, 0}, {0, 1}",
  },
  {
    id: "J12",
    lang: "java",
    filename: "B12NestedBlocks.java",
    kind: "negative control + nested for/if",
    title: "Java valid standalone nested for/if inside closed method",
    negativeControl: true,
    src: `public class B12NestedBlocks {
    public int sumPositiveEvens(int[] numbers) {
        if (numbers == null || numbers.length == 0) {
            return 0;
        }
        int sum = 0;
        §
        return sum;
    }
}
`,
    truth: "for (int n : numbers) {\n            if (n > 0 && n % 2 == 0) {\n                sum += n;\n            }\n        }",
  },
  {
    id: "J13",
    lang: "java",
    filename: "B13JavadocChat.java",
    kind: "Javadoc commentToCode",
    title: "Java Javadoc commentToCode inside closed class",
    expectChatRoute: true,
    closedBlock: true,
    src: `public class B13JavadocChat {
    public int minValue(int[] nums) {
        int min = nums[0];
        for (int n : nums) {
            if (n < min) min = n;
        }
        return min;
    }

    /**
     * Return the sum of all positive integers in nums.
     * @param nums non-null integer array
     * @return sum of elements greater than zero
     */
    §
}
`,
    truth: "public int sumPositive(int[] nums) {\n        int sum = 0;\n        for (int n : nums) {\n            if (n > 0) sum += n;\n        }\n        return sum;\n    }",
  },
  {
    id: "J14",
    lang: "java",
    filename: "B14TextBlockTraps.java",
    kind: "text block + char/string + CRLF",
    title: "Java CRLF text block & char/string ':)', '{', '}' inside closed if",
    eol: "\r\n",
    closedBlock: true,
    src: `public class B14TextBlockTraps {
    public String buildGreeting(boolean happy) {
        String header = """
            { "mood": ":)", "end": "}" }
            """;
        char openBrace = '{';
        char closeBrace = '}';
        if (happy) {
            §
        }
        return header + openBrace + ":)" + closeBrace;
    }
}
`,
    truth: 'return header + openBrace + ":)" + closeBrace;',
  },

  // ── TYPESCRIPT (5) ─────────────────────────────────────────────────────────
  {
    id: "TS01",
    lang: "typescript",
    filename: "ts01-callback.ts",
    kind: "TS callback",
    title: "TS callback items.map(...) => { § });",
    closedBlock: true,
    src: `interface LineItem {
  price: number;
  qty: number;
}

function computeSubtotals(items: LineItem[]): number[] {
  return items.map((item: LineItem): number => {
    §
  });
}
`,
    truth: "return item.price * item.qty;",
  },
  {
    id: "TS02",
    lang: "typescript",
    filename: "ts02-object-entry.ts",
    kind: "TS object entry",
    title: "TS nested object entry retry: { § },",
    closedBlock: true,
    src: `interface RetryPolicy {
  maxAttempts: number;
  backoffMs: number;
}

interface ServiceConfig {
  baseUrl: string;
  retry: RetryPolicy;
}

const serviceConfig: ServiceConfig = {
  baseUrl: "https://api.example.com",
  retry: {
    §
  },
};
`,
    truth: "maxAttempts: 3,\n    backoffMs: 250,",
  },
  {
    id: "TS03",
    lang: "typescript",
    filename: "ts03-unclosed-inner.ts",
    kind: "unclosed inner method",
    title: "TS unclosed inner method inside closed class (docNetBefore=1)",
    unclosedInner: true,
    expectedInnerCloseIndent: "  ",
    src: `class RateLimiter {
  remaining(limit: number, used: number): number {
    if (used >= limit) {
      return 0;
    }
    §
}
`,
    truth: "return limit - used;\n  }",
  },
  {
    id: "TS04",
    lang: "typescript",
    filename: "ts04-echoed-brace.ts",
    kind: "echoed {",
    title: "TS echoed '{' cursor after if (active) {",
    echoedOpenBrace: true,
    src: `function selectLabel(active: boolean): string {
  if (active) { §
  }
  return "inactive";
}
`,
    truth: '\n    return "active";',
  },
  {
    id: "TS05",
    lang: "typescript",
    filename: "ts05-regex-template.ts",
    kind: "regex + template literal",
    title: "TS regex /\\{[a-z]+\\}/g + template ${ { a: 1 } } inside closed if",
    closedBlock: true,
    src: `function formatStatus(ok: boolean, count: number): string {
  const pattern = /\\{[a-z]+\\}/g;
  const preview = \`init { \${count > 0 ? { a: 1 } : { a: 0 }} }\`;
  if (ok) {
    §
  }
  return \`\${preview}:\${pattern.source}:)\`;
}
`,
    truth: 'return `${preview}:${pattern.source}:)`;',
  },

  // ── JAVASCRIPT (5, all checked with vm.Script) ─────────────────────────────
  {
    id: "JS01",
    lang: "javascript",
    filename: "js01-callback.js",
    kind: "JS callback",
    title: "JS callback items.map(x => { § });",
    closedBlock: true,
    src: `function doublePositives(items) {
  return items.map(x => {
    §
  });
}
`,
    truth: "return x > 0 ? x * 2 : 0;",
  },
  {
    id: "JS02",
    lang: "javascript",
    filename: "js02-nested-object.js",
    kind: "negative control: nested object literal",
    title: "JS negative control: nested object literal {§}",
    negativeControl: true,
    src: `function makeEndpoints() {
  const staging = { api: { host: "staging.local", port: 8443 } };
  const production = {§};
  return { staging, production };
}
`,
    truth: ' api: { host: "api.prod.local", port: 443 } ',
  },
  {
    id: "JS03",
    lang: "javascript",
    filename: "js03-try-catch.js",
    kind: "try/catch",
    title: "JS auto-closed try/catch block",
    closedBlock: true,
    src: `function safeParseJson(raw, fallback) {
  try {
    §
  } catch (err) {
    return fallback;
  }
}
`,
    truth: "return JSON.parse(raw);",
  },
  {
    id: "JS04",
    lang: "javascript",
    filename: "js04-regex-template.js",
    kind: "regex + template + :)",
    title: "JS regex + template ${ { a: 1 } } + ':)' inside closed if",
    closedBlock: true,
    src: `function buildMessage(enabled, obj) {
  const braceRe = /\\{[^{}]*\\}/g;
  const sample = \`tag { \${obj ? { a: 1 } : { b: 2 }} }\`;
  if (enabled) {
    §
  }
  return sample + braceRe.source + "}";
}
`,
    truth: 'return sample.replace(braceRe, ":)");',
  },
  {
    id: "JS05",
    lang: "javascript",
    filename: "js05-nested-for-if.js",
    kind: "negative control + nested for/if",
    title: "JS valid standalone nested for/if inside closed function",
    negativeControl: true,
    src: `function sumPositiveEvens(nums) {
  if (!Array.isArray(nums)) {
    return 0;
  }
  let total = 0;
  §
  return total;
}
`,
    truth: "for (const n of nums) {\n    if (n > 0 && n % 2 === 0) {\n      total += n;\n    }\n  }",
  },

  // ── GO (3) ─────────────────────────────────────────────────────────────────
  {
    id: "GO01",
    lang: "go",
    filename: "go01_auto_if.go",
    kind: "Go auto-closed if",
    title: "Go tab-indented auto-closed if err != nil { § }",
    closedBlock: true,
    src: `package main

import "strconv"

func parsePositiveInt(s string) (int, error) {
	n, err := strconv.Atoi(s)
	if err != nil {
		§
	}
	return n, nil
}
`,
    truth: "return 0, err",
  },
  {
    id: "GO02",
    lang: "go",
    filename: "go02_unclosed_inner.go",
    kind: "unclosed inner if",
    title: "Go unclosed inner if inside closed func (docNetBefore=1)",
    unclosedInner: true,
    expectedInnerCloseIndent: "\t",
    src: `package main

func clampPositive(x int, limit int) int {
	if x > limit {
		§
}
`,
    truth: "return limit\n\t}",
  },
  {
    id: "GO03",
    lang: "go",
    filename: "go03_raw_string.go",
    kind: "Go raw string + :)",
    title: "Go backtick raw string with '{', '}', ':)' inside closed if",
    closedBlock: true,
    src: `package main

func formatBanner(verbose bool) string {
	raw := \`{ "smile": ":)", "close": "}" }\`
	if verbose {
		§
	}
	return raw
}
`,
    truth: 'return raw + " :)"',
  },

  // ── RUST (3) ───────────────────────────────────────────────────────────────
  {
    id: "RS01",
    lang: "rust",
    filename: "rs01_lifetime_if.rs",
    kind: "Rust lifetime + auto-closed if",
    title: "Rust <'a> lifetime + auto-closed if block",
    closedBlock: true,
    src: `fn pick_label<'a>(first: &'a str, second: &'a str, use_first: bool) -> &'a str {
    if use_first {
        §
    }
    second
}
`,
    truth: "return first;",
  },
  {
    id: "RS02",
    lang: "rust",
    filename: "rs02_echoed_brace.rs",
    kind: "echoed {",
    title: "Rust echoed '{' cursor after fn square(...) {",
    echoedOpenBrace: true,
    src: `fn square(x: i32) -> i32 {§
}
`,
    truth: "\n    x * x",
  },
  {
    id: "RS03",
    lang: "rust",
    filename: "rs03_raw_string.rs",
    kind: "Rust raw string + char '{'",
    title: "Rust raw string r#\"...\"# + char '{' + ':)' inside closed if",
    closedBlock: true,
    src: `fn format_token(verbose: bool) -> String {
    let template = r#"{ "tag": ":)", "end": "}" }"#;
    let open_ch = '{';
    if verbose {
        §
    }
    format!("{}{}", template, open_ch)
}
`,
    truth: 'return format!("{}{} :)", template, open_ch);',
  },
];

// ── Invariant & Compilation Verifiers ────────────────────────────────────────
function checkLiveInvariants(tc, doc, pos, items, callsSlice) {
  const failures = [];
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
      failures.push("NOT_ROUTED_TO_COMMENT_TO_CODE");
    }
  }
  if (!items || items.length === 0 || !String(items[0].insertText || "").trim()) {
    failures.push(`EMPTY_RESULT: items=${items ? items.length : String(items)} raw=${JSON.stringify(lastCall ? lastCall.rawContent : "(no http call)")}`);
    return { failures, splicedInfo: null, lex: null };
  }

  const item = items[0];
  const insertText = String(item.insertText);
  const splicedInfo = spliceCompletion(doc, pos, item);
  const { spliced } = splicedInfo;

  for (const leak of detectLeaks(insertText)) failures.push(leak);
  if (/\r(?!\n)/.test(insertText)) failures.push("STRAY_CR");
  if (/^\s*(?:Here(?:'s| is)|Sure[,!. ]|Certainly|The following|Below is|以下|好的|下面是|这是)/i.test(insertText)) {
    failures.push(`NARRATION_PROSE: ${JSON.stringify(insertText.slice(0, 40))}`);
  }
  if (tc.eol === "\r\n" && /[^\r]\n/.test(spliced)) {
    failures.push("CRLF_CORRUPTED_BY_BARE_LF");
  }

  // Independent lexical brace/bracket balance check
  const lex = lexScan(spliced, tc.lang);
  if (lex.unterminated) {
    failures.push(`UNTERMINATED_LITERAL: ${lex.unterminated}`);
  }
  if (lex.braceDelta !== 0 || lex.parenDelta !== 0 || lex.bracketDelta !== 0) {
    failures.push(
      `BRACKET_IMBALANCE: braceDelta=${lex.braceDelta} parenDelta=${lex.parenDelta} bracketDelta=${lex.bracketDelta}`
    );
  }
  if (lex.minBraceDepth < 0) {
    failures.push(`NEGATIVE_BRACE_DEPTH: minBraceDepth=${lex.minBraceDepth} (excess closing '}' in spliced file)`);
  }

  // Echoed '{' guard: completion must not leave '{ {' at the splice point
  if (tc.echoedOpenBrace) {
    if (/^\s*\{/.test(insertText)) {
      failures.push(`ECHOED_OPEN_BRACE_NOT_STRIPPED: ${JSON.stringify(insertText.slice(0, 40))}`);
    }
    const beforeSlice = lex.code.slice(Math.max(0, splicedInfo.startOff - 8), splicedInfo.startOff);
    const insSlice = lexScan(splicedInfo.insertText, tc.lang).code;
    if (/\{\s*$/.test(beforeSlice) && /^\s*\{/.test(insSlice)) {
      failures.push("DOUBLED_OPEN_BRACE_AT_SPLICE");
    }
  }

  // Closed-block duplicate '}' guard
  if (tc.closedBlock) {
    const compLex = lexScan(insertText, tc.lang);
    if (compLex.braceDelta < 0) {
      failures.push(`DUPLICATE_CLOSE_BRACE_IN_COMPLETION: compBraceDelta=${compLex.braceDelta}`);
    }
  }

  // Multi-line completion must not terminate with a dangling unfinished '{' header (e.g. `} else {`)
  const insNonEmpty = insertText.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (insNonEmpty.length >= 2) {
    const compCodeTrimEnd = lexScan(insertText, tc.lang).code.trimEnd();
    if (compCodeTrimEnd.endsWith("{")) {
      failures.push(`DANGLING_OPEN_BRACE_HEADER: ${JSON.stringify(insertText)}`);
    }
  }

  // Unclosed-inner closing brace indentation guard
  if (tc.unclosedInner && tc.expectedInnerCloseIndent !== undefined) {
    const rawLines = insertText.split(/\r?\n/);
    const lexLines = lexScan(insertText, tc.lang).code.split("\n");
    let depth = 0;
    let innerCloseLine = null;
    for (let li = 0; li < rawLines.length; li++) {
      const code = lexLines[li] || "";
      const opens = (code.match(/\{/g) || []).length;
      const closes = (code.match(/\}/g) || []).length;
      depth += opens - closes;
      if (depth === -1 && /^\s*\}/.test(rawLines[li])) {
        innerCloseLine = rawLines[li];
        break;
      }
    }
    if (innerCloseLine === null) {
      failures.push(`MISSING_INNER_CLOSE_LINE: insert=${JSON.stringify(insertText)}`);
    } else {
      const actualIndent = innerCloseLine.match(/^[ \t]*/)[0];
      if (actualIndent !== tc.expectedInnerCloseIndent) {
        failures.push(
          `WRONG_INNER_CLOSE_INDENT: expected=${JSON.stringify(tc.expectedInnerCloseIndent)} got=${JSON.stringify(actualIndent)} in ${JSON.stringify(insertText)}`
        );
      }
    }
  }

  // JS vm.Script direct syntax check
  if (tc.lang === "javascript") {
    try {
      new vm.Script(spliced, { filename: `${tc.id}_${tc.filename}` });
    } catch (err) {
      failures.push(`VM_SCRIPT_ERROR: ${err.message}`);
    }
  }

  // TS Node stripTypeScriptTypes + vm.Script check
  if (tc.lang === "typescript" && typeof Module.stripTypeScriptTypes === "function") {
    try {
      const stripped = Module.stripTypeScriptTypes(spliced);
      new vm.Script(stripped, { filename: `${tc.id}_${tc.filename}` });
    } catch (err) {
      failures.push(`TS_SYNTAX_ERROR: ${err.message}`);
    }
  }

  return { failures, splicedInfo, lex };
}

// ── Batch JDK 21 javac Verification (os.tmpdir(), cleaned in finally) ─────────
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

function batchVerifyWithJavac(candidates) {
  const outcomes = new Map();
  if (candidates.length === 0) return { outcomes, firstExit: 0, finalExit: 0, cleaned: true };
  if (!fs.existsSync(JAVAC)) {
    for (const c of candidates) outcomes.set(c.id, { passed: false, errors: [`javac not found at ${JAVAC}`] });
    return { outcomes, firstExit: -1, finalExit: -1, cleaned: true };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-brace-live-"));
  let firstExit = null;
  let finalExit = null;
  let cleaned = false;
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
    while (remaining.length > 0 && guard++ < 15) {
      const res = runJavacOnce(outDir, remaining, tmpDir);
      if (firstExit === null) firstExit = res.status;
      finalExit = res.status;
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
            const singleOut = `${single.stderr || ""}\n${single.stdout || ""}`;
            const parsed = parseJavacErrorsByPkg(singleOut, pkgToEntry).get(e.id) || [
              singleOut.trim().slice(0, 200) || `javac exit ${single.status}`,
            ];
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
      cleaned = !fs.existsSync(tmpDir);
    } catch {}
  }
  return { outcomes, firstExit, finalExit, cleaned };
}

// ── Selection / Timing Helpers ───────────────────────────────────────────────
function selectCases() {
  if (!filterArg) return CASES;
  const tokens = filterArg
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return CASES.filter((c) =>
    tokens.some((t) => c.id.toLowerCase().startsWith(t) || c.lang.toLowerCase() === t)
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

function excerptAroundLine(text, centerLine, radius = 3) {
  const lines = text.split(/\r?\n/);
  const lo = Math.max(0, centerLine - radius);
  const hi = Math.min(lines.length, centerLine + radius + 1);
  return lines
    .slice(lo, hi)
    .map((l, idx) => `${String(lo + idx + 1).padStart(4, " ")}: ${JSON.stringify(l)}`)
    .join("\n");
}

function runSelfCheck() {
  console.log("=== Brace Live Benchmark Self-Check (Ground-Truth Fixtures) ===");
  const javaInputs = [];
  let jsPass = 0;
  let tsPass = 0;
  for (const tc of CASES) {
    let normalized = tc.src.replace(/\r\n/g, "\n");
    if (tc.eol === "\r\n") normalized = normalized.replace(/\n/g, "\r\n");
    const truth = tc.eol === "\r\n" ? tc.truth.replace(/\r?\n/g, "\r\n") : tc.truth;
    const spliced = normalized.replace(CURSOR, truth);
    const lex = lexScan(spliced, tc.lang);
    assert(!lex.unterminated, `${tc.id} truth has unterminated ${lex.unterminated}`);
    assert.strictEqual(lex.braceDelta, 0, `${tc.id} truth braceDelta=${lex.braceDelta}`);
    assert.strictEqual(lex.parenDelta, 0, `${tc.id} truth parenDelta=${lex.parenDelta}`);
    assert.strictEqual(lex.bracketDelta, 0, `${tc.id} truth bracketDelta=${lex.bracketDelta}`);
    assert(lex.minBraceDepth >= 0, `${tc.id} truth minBraceDepth=${lex.minBraceDepth}`);
    if (tc.lang === "java") {
      javaInputs.push({ id: tc.id, filename: tc.filename, javaSource: spliced });
    } else if (tc.lang === "javascript") {
      new vm.Script(spliced, { filename: tc.filename });
      jsPass++;
    } else if (tc.lang === "typescript") {
      const stripped = Module.stripTypeScriptTypes(spliced);
      new vm.Script(stripped, { filename: tc.filename });
      tsPass++;
    }
  }
  const jRes = batchVerifyWithJavac(javaInputs);
  const jPass = [...jRes.outcomes.values()].filter((v) => v.passed).length;
  console.log(`Lexical balance : ${CASES.length}/${CASES.length} PASS`);
  console.log(`JDK 21 javac    : ${jPass}/${javaInputs.length} PASS (exit=${jRes.firstExit}, cleaned=${jRes.cleaned})`);
  console.log(`JS vm.Script    : ${jsPass}/5 PASS`);
  console.log(`TS strip+vm     : ${tsPass}/5 PASS`);
  if (jPass !== javaInputs.length) {
    for (const [id, v] of jRes.outcomes.entries()) {
      if (!v.passed) console.error(`  FAIL ${id}: ${v.errors.join(" ; ")}`);
    }
    process.exit(1);
  }
}

async function runLiveCase(tc) {
  resetSettings();
  mockVscode.window.activeTextEditor = null;
  if (typeof commandHandlers["dsAutocomplete.onAccept"] === "function") {
    await commandHandlers["dsAutocomplete.onAccept"]();
  }
  const { doc, pos } = buildDocFromTemplate(tc);
  const callStart = httpCalls.length;
  const items = await capturedProvider.provideInlineCompletionItems(doc, pos, autoTrigger, makeCancelToken());
  const callsSlice = httpCalls.slice(callStart);
  const inv = checkLiveInvariants(tc, doc, pos, items, callsSlice);
  return {
    failures: inv.failures,
    items,
    doc,
    pos,
    callsSlice,
    splicedInfo: inv.splicedInfo,
    lex: inv.lex,
  };
}

async function main() {
  if (selfCheckMode) {
    runSelfCheck();
    return;
  }

  const selected = selectCases();
  if (listOnly) {
    for (const c of selected) {
      console.log(`${c.id.padEnd(5)} [${c.lang.padEnd(10)}] ${c.kind.padEnd(28)} :: ${c.title}`);
    }
    console.log(`Listed ${selected.length}/${CASES.length} cases.`);
    return;
  }

  ext.activate({
    subscriptions: [],
    globalState: { get: () => undefined, update: async () => {} },
  });
  assert(capturedProvider, "extension.js failed to register inline completion provider");

  console.log(
    `=== DS Autocomplete Multi-Language Brace Live Benchmark ===\n` +
      `Endpoint : ${DEFAULT_SETTINGS.apiBase}\n` +
      `Model    : ${DEFAULT_SETTINGS.model}\n` +
      `Config   : timeout=${DEFAULT_SETTINGS.requestTimeoutMs}ms debounce=${DEFAULT_SETTINGS.debounceMs}ms chainedTab=${DEFAULT_SETTINGS.chainedTab}\n` +
      `javac    : ${JAVAC}\n` +
      `Cases    : ${selected.length}/${CASES.length}\n`
  );

  const results = [];
  const PER_CASE_TIMEOUT_MS = 35000;

  for (let i = 0; i < selected.length; i++) {
    const tc = selected[i];
    const t0 = Date.now();
    let outcome;
    try {
      outcome = await withTimeout(runLiveCase(tc), PER_CASE_TIMEOUT_MS, tc.id);
    } catch (err) {
      outcome = {
        failures: [`UNCAUGHT_EXCEPTION: ${err.message}`],
        items: [],
        doc: null,
        pos: null,
        callsSlice: [],
        splicedInfo: null,
        lex: null,
      };
    }
    const elapsedMs = Date.now() - t0;
    const itemText = outcome.items?.[0]?.insertText ? String(outcome.items[0].insertText) : "";
    const preview = itemText.replace(/\r/g, "\\r").replace(/\n/g, "\\n").slice(0, 56);
    const destroyedEarly = outcome.callsSlice.some((c) => c.destroyedByClient);

    const rec = {
      id: tc.id,
      lang: tc.lang,
      filename: tc.filename,
      kind: tc.kind,
      title: tc.title,
      elapsedMs,
      destroyedEarly,
      failures: outcome.failures,
      rawOutputs: outcome.callsSlice.map((c) => c.rawContent),
      httpErrors: outcome.callsSlice.map((c) => c.error).filter(Boolean),
      insertText: itemText,
      spliced: outcome.splicedInfo?.spliced || null,
      lex: outcome.lex,
      cursorLine: outcome.pos ? outcome.pos.line : 0,
      javacPassed: null,
      javacErrors: [],
    };
    results.push(rec);

    const prelimPass = rec.failures.length === 0;
    const tag = prelimPass ? (tc.lang === "java" ? "PEND" : "PASS") : "FAIL";
    const errSuffix = prelimPass ? "" : ` -> ${rec.failures[0]}`;
    console.log(
      `[${String(i + 1).padStart(2, "0")}/${selected.length}] ${tag} ${tc.id.padEnd(5)} [${tc.lang.padEnd(10)}] ` +
        `${String(elapsedMs).padStart(5)}ms  ${tc.title.slice(0, 48).padEnd(48)} | ${JSON.stringify(preview)}${errSuffix}`
    );
    if (verbose && itemText) {
      console.log(`      raw: ${JSON.stringify(rec.rawOutputs)} | insert: ${JSON.stringify(itemText)}`);
    }
  }

  // Batch JDK 21 javac verification on ALL spliced Java outputs
  let javacSummary = null;
  const javaResults = results.filter((r) => r.lang === "java");
  if (javaResults.length > 0) {
    const candidates = javaResults.filter((r) => r.spliced).map((r) => ({ id: r.id, filename: r.filename, javaSource: r.spliced }));
    for (const r of javaResults) {
      if (!r.spliced) {
        r.javacPassed = false;
        r.javacErrors = ["no non-empty completion produced"];
      }
    }
    const tJavac = Date.now();
    const jBatch = batchVerifyWithJavac(candidates);
    const javacMs = Date.now() - tJavac;
    for (const r of javaResults) {
      if (!r.spliced) continue;
      const jr = jBatch.outcomes.get(r.id) || { passed: false, errors: ["missing javac result"] };
      r.javacPassed = jr.passed;
      r.javacErrors = jr.errors;
      if (!jr.passed) {
        r.failures.push(`JAVAC_COMPILE_ERROR: ${jr.errors.join(" ; ")}`);
      }
    }
    const jPass = javaResults.filter((r) => r.javacPassed).length;
    javacSummary = {
      passed: jPass,
      total: javaResults.length,
      firstExit: jBatch.firstExit,
      finalExit: jBatch.finalExit,
      cleaned: jBatch.cleaned,
      elapsedMs: javacMs,
    };
    console.log(
      `\n[javac] Compiled ${jPass}/${javaResults.length} Java outputs cleanly in ${javacMs}ms ` +
        `(initialExit=${jBatch.firstExit}, finalExit=${jBatch.finalExit}, tmpCleaned=${jBatch.cleaned})`
    );
  }

  for (const r of results) {
    r.passed = r.failures.length === 0;
  }

  // Scorecard Summary
  console.log("\n================================================================================");
  console.log("BRACE BALANCE LIVE BENCHMARK SCORECARD");
  console.log("================================================================================");
  const langs = ["java", "typescript", "javascript", "go", "rust"];
  for (const lang of langs) {
    const sub = results.filter((r) => r.lang === lang);
    if (sub.length === 0) continue;
    const passCount = sub.filter((r) => r.passed).length;
    const failCount = sub.length - passCount;
    const extra =
      lang === "java" && javacSummary
        ? ` | javac=${javacSummary.passed}/${javacSummary.total} (exit=${javacSummary.firstExit})`
        : lang === "javascript"
          ? ` | vm.Script=${sub.filter((r) => !r.failures.some((f) => f.startsWith("VM_SCRIPT_ERROR") || f.startsWith("EMPTY_RESULT"))).length}/${sub.length}`
          : lang === "typescript"
            ? ` | tsStrip+vm=${sub.filter((r) => !r.failures.some((f) => f.startsWith("TS_SYNTAX_ERROR") || f.startsWith("EMPTY_RESULT"))).length}/${sub.length}`
            : "";
    console.log(
      `  ${lang.padEnd(12)}: ${String(passCount).padStart(2)} PASSED, ${String(failCount).padStart(2)} FAILED (total ${sub.length})${extra}`
    );
  }
  const totalPass = results.filter((r) => r.passed).length;
  const totalFail = results.length - totalPass;
  console.log("--------------------------------------------------------------------------------");
  console.log(`TOTAL         : ${totalPass}/${results.length} PASSED, ${totalFail} FAILED | Live HTTP calls: ${httpCalls.length}`);
  if (javacSummary) {
    console.log(
      `JAVAC BATCH   : ${javacSummary.passed}/${javacSummary.total} PASS | initialExit=${javacSummary.firstExit} | cleaned=${javacSummary.cleaned}`
    );
  }
  const jsSub = results.filter((r) => r.lang === "javascript");
  if (jsSub.length) {
    const vmPass = jsSub.filter((r) => r.spliced && !r.failures.some((f) => f.startsWith("VM_SCRIPT_ERROR"))).length;
    console.log(`VM.SCRIPT (JS): ${vmPass}/${jsSub.length} PASS`);
  }

  const failed = results.filter((r) => !r.passed);
  if (failed.length > 0) {
    console.log("\n================================================================================");
    console.log(`FAILED CASES DETAIL (${failed.length})`);
    console.log("================================================================================");
    for (const f of failed) {
      console.log(`\n--- [${f.id}] (${f.lang} / ${f.filename}) ${f.title} (${f.elapsedMs}ms, earlyCut=${f.destroyedEarly}) ---`);
      console.log(`Failures   : ${f.failures.join(" | ")}`);
      console.log(`Raw Output : ${JSON.stringify(f.rawOutputs)}`);
      console.log(`insertText : ${JSON.stringify(f.insertText)}`);
      if (f.spliced) {
        console.log(`Spliced Excerpt:\n${excerptAroundLine(f.spliced, f.cursorLine, 5)}`);
      }
    }
  }

  ext.deactivate();
  process.exit(totalFail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("BRACE LIVE BENCHMARK FATAL:", err);
  process.exit(2);
});
