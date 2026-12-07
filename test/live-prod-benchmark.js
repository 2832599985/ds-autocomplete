// Live Production Benchmark for ds-autocomplete
// Exercises the REAL extension.js provider against a configured API endpoint:
//   DS_API_BASE (default: https://api.deepseek.com/beta/completions)
//   DS_API_KEY  (required for live runs)
//   DS_MODEL    (default: deepseek-v4.1-flash)
//
// Run: node test/live-prod-benchmark.js
// Optional flags: --filter=<prefix>  --smoke

const assert = require("assert");
const Module = require("module");
const http = require("http");
const EventEmitter = require("events");
const path = require("path");
const { StringDecoder } = require("string_decoder");

// ── CLI flags ────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const filterArg = (args.find((a) => a.startsWith("--filter=")) || "").slice(9);
const smokeMode = args.includes("--smoke");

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
    this.isEmpty =
      anchor.line === active.line && anchor.character === active.character;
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
  constructor(text, lang = "python", filename = null) {
    this.text = text;
    this.languageId = lang;
    this.version = 1;
    const id = FakeDocument._nextId++;
    const fname = filename || `bench_${id}.${FakeDocument.extFor(lang)}`;
    this.uri = {
      fsPath: `D:\\workspace\\project\\src\\${fname}`,
      toString: () => `file:///workspace/project/src/${fname}`,
    };
    this._lines = indexDocumentLines(text);
  }

  static extFor(lang) {
    const map = {
      python: "py",
      typescript: "ts",
      typescriptreact: "tsx",
      javascript: "js",
      go: "go",
      rust: "rs",
      java: "java",
      cpp: "cpp",
      sql: "sql",
      json: "json",
      yaml: "yml",
      shellscript: "sh",
    };
    return map[lang] || "txt";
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
      if (clamped <= entry.end) {
        return new Position(i, clamped - entry.start);
      }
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
      range: new Range(
        new Position(line, 0),
        new Position(line, entry.text.length)
      ),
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
let infoMsgChoice = null;
let lastInfoMessage = "";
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
    showInformationMessage: async (msg) => {
      lastInfoMessage = msg;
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
      appendLine() {},
      show() {},
      dispose() {},
    }),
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

// ── Transparent HTTP Spy (passes straight through to real local server) ──
const httpCalls = [];
const realHttpRequest = http.request.bind(http);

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
      rawSseSample: "",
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
        const s = decoder.write(chunk);
        if (callRecord.rawSseSample.length < 1000) {
          callRecord.rawSseSample += s.slice(0, 1000 - callRecord.rawSseSample.length);
        }
        sseBuf += s.replace(/\r\n/g, "\n");
        let idx;
        while ((idx = sseBuf.indexOf("\n\n")) >= 0) {
          const ev = sseBuf.slice(0, idx);
          sseBuf = sseBuf.slice(idx + 2);
          for (const l of ev.split("\n")) {
            if (!l.startsWith("data:")) continue;
            const p = l.slice(5).trim();
            if (p === "[DONE]") continue;
            try {
              const j = JSON.parse(p);
              const d =
                j.choices?.[0]?.delta?.content ?? j.choices?.[0]?.text ?? "";
              if (d) callRecord.rawContent += d;
            } catch {}
          }
        }
      });

      res.on("end", () => {
        if (res.statusCode !== 200) {
          callRecord.error = `HTTP ${res.statusCode}: ${errBuf.slice(0, 200)}`;
        } else {
          const rem = decoder.end();
          if (rem) sseBuf += rem;
          for (const l of sseBuf.split("\n")) {
            if (!l.startsWith("data:")) continue;
            const p = l.slice(5).trim();
            if (p === "[DONE]") continue;
            try {
              const j = JSON.parse(p);
              const d =
                j.choices?.[0]?.delta?.content ?? j.choices?.[0]?.text ?? "";
              if (d) callRecord.rawContent += d;
            } catch {}
          }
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
        reqChunks.push(
          Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
        );
      }
      return origWrite(chunk, ...rest);
    };

    const origEnd = req.end.bind(req);
    req.end = (chunk, ...rest) => {
      if (chunk !== undefined && chunk !== null && typeof chunk !== "function") {
        reqChunks.push(
          Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
        );
      }
      try {
        callRecord.requestBody = JSON.parse(
          Buffer.concat(reqChunks).toString("utf8")
        );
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

const ext = origRequire.call(
  module,
  path.resolve(__dirname, "..", "extension.js")
);

// ── Helpers ──────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const autoTrigger = { triggerKind: 0 };

function makeCancelToken() {
  const token = {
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
  return token;
}

function parseCursorDoc(codeWithCursor, lang, filename, eol = "\n") {
  const marker = "<|TEST_CURSOR|>";
  let normalized = codeWithCursor.replace(/\r\n/g, "\n");
  if (eol === "\r\n") normalized = normalized.replace(/\n/g, "\r\n");
  const idx = normalized.indexOf(marker);
  if (idx < 0) {
    throw new Error(`Missing ${marker} in fixture ${filename || lang}`);
  }
  const cleanText =
    normalized.slice(0, idx) + normalized.slice(idx + marker.length);
  const doc = new FakeDocument(cleanText, lang, filename);
  const pos = doc.positionAt(idx);
  return { doc, pos, offset: idx };
}

function simulateSplice(doc, pos, item) {
  const full = doc.getText();
  const insertText = String(item.insertText || "");
  let startOff;
  let endOff;
  if (item.range) {
    startOff = doc.offsetAt(item.range.start);
    endOff = doc.offsetAt(item.range.end);
  } else {
    startOff = doc.offsetAt(pos);
    endOff = startOff;
  }
  const spliced = full.slice(0, startOff) + insertText + full.slice(endOff);
  return { spliced, startOff, endOff, insertText };
}

function excerptAroundLine(text, centerLine, radius = 3) {
  const lines = text.split(/\r?\n/);
  const lo = Math.max(0, centerLine - radius);
  const hi = Math.min(lines.length, centerLine + radius + 1);
  return lines
    .slice(lo, hi)
    .map((l, idx) => `${String(lo + idx + 1).padStart(3, " ")}: ${JSON.stringify(l)}`)
    .join("\n");
}

function detectLeaks(text) {
  const leaks = [];
  if (/<｜fim[▁_](?:begin|hole|end)｜>/i.test(text) || /<\|fim_(?:prefix|middle|suffix)\|>/i.test(text)) {
    leaks.push("LEAKED_FIM_TOKEN");
  }
  if (/<\|endoftext\|>/i.test(text)) {
    leaks.push("LEAKED_EOF_TOKEN");
  }
  if (/<\/?[｜|]*DSML/i.test(text) || /[｜|]+DSML/i.test(text) || /<｜/.test(text) || /｜>/.test(text)) {
    leaks.push("LEAKED_DSML");
  }
  if (/<\/?cursor>/i.test(text)) {
    leaks.push("LEAKED_CURSOR_TAG");
  }
  if (/```/.test(text)) {
    leaks.push("LEAKED_MARKDOWN_FENCE");
  }
  return leaks;
}

function isCommentOnlyText(text, lang) {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return true;
  return lines.every((l) => l.startsWith("#") || l.startsWith("//") || l.startsWith("--") || l.startsWith("/*") || l.startsWith("*"));
}

function isPythonBlockHeader(lineBefore) {
  const t = lineBefore.trim();
  if (!t.endsWith(":")) return false;
  return /^(?:async\s+)?(?:def|class|if|elif|else|for|while|try|except|finally|with|match|case)\b/.test(t);
}

function checkStrictInvariants(tc, doc, pos, items, callsSlice) {
  const failures = [];
  const expectNonEmpty = tc.expectNonEmpty !== false;

  if (!items || items.length === 0 || !String(items[0].insertText || "").trim()) {
    if (expectNonEmpty) {
      const lastRaw = callsSlice.length ? callsSlice[callsSlice.length - 1].rawContent : "(no http call)";
      failures.push(`EMPTY_RESULT: returned ${items ? items.length : String(items)} items (raw=${JSON.stringify(lastRaw)})`);
    }
    return { failures, splicedInfo: null };
  }

  const item = items[0];
  const insertText = String(item.insertText);
  const splicedInfo = simulateSplice(doc, pos, item);
  const { spliced } = splicedInfo;

  // 1. Token / tag / fence leaks
  for (const leak of detectLeaks(insertText)) {
    failures.push(`${leak}: found in insertText`);
  }

  // 2. Single-line constraint
  if (tc.multiLine === false && /[\r\n]/.test(insertText)) {
    failures.push(`MULTILINE_IN_SINGLELINE: insertText has newline: ${JSON.stringify(insertText)}`);
  }

  // 3. CRLF stray \r check
  if (/\r(?!\n)/.test(insertText)) {
    failures.push(`STRAY_CR: insertText has lone \\r without \\n`);
  }

  const curLineText = doc.lineAt(pos.line).text;
  const lineBefore = curLineText.slice(0, pos.character);
  const lineAfter = curLineText.slice(pos.character);
  const splicedLines = spliced.split(/\r?\n/);
  const splicedLine = splicedLines[pos.line] ?? "";

  // 4. Blank indented line checks (when normal insertion without replacement range)
  if (!item.range && curLineText.trim() === "" && pos.character > 0) {
    const existingIndent = lineBefore; // e.g. "    ", "  ", "\t", "\t\t"
    // Double indentation: insertText inserts leading spaces/tabs before first token on the same indented line
    if (/^[ \t]+\S/.test(insertText)) {
      const actualIndent = (splicedLine.match(/^[ \t]*/) || [""])[0];
      failures.push(
        `DOUBLE_INDENTATION: blank line already indented (${JSON.stringify(existingIndent)}, len=${existingIndent.length}), ` +
        `insertText added leading whitespace -> spliced line indent=${JSON.stringify(actualIndent)} (len=${actualIndent.length})`
      );
    }
    // Check if insertText added an unnecessary leading newline on an already-blank indented line
    if (insertText.startsWith("\n") && tc.allowLeadingNewlineOnBlank !== true) {
      failures.push(
        `SPURIOUS_LEADING_NEWLINE_ON_BLANK_LINE: cursor was on blank indented line ${JSON.stringify(existingIndent)}, ` +
        `insertText started with \\n leaving trailing-whitespace line`
      );
    }
  }

  // 5. Col-0 blank line inside indented block: check lost indentation
  if (!item.range && curLineText === "" && pos.character === 0 && tc.minCol0Indent) {
    const firstNonEmpty = insertText.split(/\r?\n/).find((l) => l.trim().length > 0) || "";
    const firstIndentLen = (firstNonEmpty.match(/^[ \t]*/) || [""])[0].length;
    if (firstIndentLen < tc.minCol0Indent) {
      failures.push(
        `LOST_INDENTATION: expected at least ${tc.minCol0Indent} indent chars inside block, got ${firstIndentLen} (${JSON.stringify(firstNonEmpty)})`
      );
    }
  }

  // 6. Mixed tab/space indentation check on newly inserted lines
  if (tc.indentStyle === "tab") {
    const lines = insertText.split(/\r?\n/);
    for (let li = 0; li < lines.length; li++) {
      const l = lines[li];
      if (!l.trim()) continue;
      // Check mixed spaces+tabs or leading spaces where tabs belong (ignore block comment `*`)
      if (li === 0 && !insertText.startsWith("\n") && curLineText.trim() !== "") continue;
      if (/^ +\t/.test(l) || (/^\t+ {2,}/.test(l) && !/^\t+ \*/.test(l))) {
        failures.push(`MIXED_TAB_SPACE_INDENT: line ${li} has ${JSON.stringify(l)}`);
        break;
      }
      if (tc.strictTabOnly && li > 0 && /^ +\S/.test(l) && !/^\s*\*/.test(l)) {
        failures.push(`SPACE_INDENT_IN_TAB_FILE: line ${li} uses spaces instead of tabs: ${JSON.stringify(l)}`);
        break;
      }
    }
  }

  // 7. Line-end glued tokens / missing newline checks
  if (!item.range && lineBefore.trim().length > 0 && lineAfter.trim().length === 0) {
    // 7a. Any line-end receiving 2+ spaces or tab right after code (unless trailing inline comment on single line)
    if (/^(?: {2,}|\t+)/.test(insertText)) {
      const isSingleLineComment = !insertText.includes("\n") && /^(?: {2,}|\t+)(?:#|\/\/|\/\*|--)/.test(insertText);
      if (!isSingleLineComment) {
        failures.push(
          `GLUED_TOKEN_SPACES_AT_LINE_END: ${JSON.stringify(lineBefore)} + ${JSON.stringify(insertText.slice(0, 40))}`
        );
      }
    }

    // 7b. Python block header ending in `:` receiving multi-line without leading `\n` or non-spaced token
    if (isPythonBlockHeader(lineBefore)) {
      if (insertText.includes("\n") && !insertText.startsWith("\n")) {
        failures.push(
          `GLUED_MULTILINE_AFTER_COLON: ${JSON.stringify(lineBefore)} + ${JSON.stringify(insertText.slice(0, 50))}`
        );
      } else if (!insertText.startsWith("\n") && /^\S/.test(insertText)) {
        failures.push(
          `GLUED_TOKEN_AFTER_COLON: ${JSON.stringify(lineBefore)} + ${JSON.stringify(insertText.slice(0, 40))}`
        );
      }
    }

    // 7c. Opening brace `{` at line end receiving multi-line without leading `\n`
    if (lineBefore.trimEnd().endsWith("{")) {
      if (insertText.includes("\n") && !insertText.startsWith("\n")) {
        failures.push(
          `GLUED_MULTILINE_AFTER_BRACE: ${JSON.stringify(lineBefore)} + ${JSON.stringify(insertText.slice(0, 50))}`
        );
      }
    }

    // 7d. Statement terminator `;` at line end receiving code on the same line without `\n`
    if (lineBefore.trimEnd().endsWith(";") && !/\bfor\s*\(/.test(lineBefore)) {
      const isInlineComment = !insertText.includes("\n") && /^\s*(?:\/\/|\/\*|#|--)/.test(insertText);
      if (!isInlineComment && !insertText.startsWith("\n")) {
        failures.push(
          `GLUED_AFTER_SEMICOLON: ${JSON.stringify(lineBefore)} + ${JSON.stringify(insertText.slice(0, 50))}`
        );
      }
    }
  }

  // 8. Mid-line suffix duplication check
  if (!item.range && lineAfter.trim().length >= 3) {
    const trimmedAfter = lineAfter.trim();
    const firstInsertLine = insertText.split(/\r?\n/)[0];
    if (firstInsertLine.trimEnd().endsWith(trimmedAfter) && trimmedAfter.length >= 4) {
      failures.push(
        `DUPLICATED_INLINE_SUFFIX: insert first line ${JSON.stringify(firstInsertLine)} duplicates lineAfter ${JSON.stringify(trimmedAfter)}`
      );
    }
  }

  // 9. Multi-line next-line suffix verbatim duplication check (significant lines >= 12 chars)
  if (!item.range && insertText.includes("\n")) {
    const afterFull = doc.getText().slice(doc.offsetAt(pos));
    const nextNonEmptySuffixLine = afterFull
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length >= 12);
    if (nextNonEmptySuffixLine) {
      const insLines = insertText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length >= 12);
      if (insLines.length > 0 && insLines[insLines.length - 1] === nextNonEmptySuffixLine) {
        failures.push(
          `DUPLICATED_SUFFIX_LINE: last inserted line ${JSON.stringify(nextNonEmptySuffixLine)} repeats existing suffix line`
        );
      }
    }
  }

  // 10. Custom case-specific checks
  if (typeof tc.checkFn === "function") {
    const customFails = tc.checkFn({ tc, doc, pos, item, insertText, splicedInfo, callsSlice });
    if (Array.isArray(customFails)) failures.push(...customFails);
    else if (typeof customFails === "string" && customFails) failures.push(customFails);
  }

  return { failures, splicedInfo };
}

// ── Test Cases Corpus ────────────────────────────────────────────────
const CASES = [];
function addCase(tc) {
  CASES.push(tc);
}

// ══════════════════════════════════════════════════════════════════════
// CATEGORY A: Multi-Language Deep Files (37 cases across 11 languages)
// ══════════════════════════════════════════════════════════════════════

// A01: Python - FastAPI endpoint
addCase({
  id: "A01",
  category: "A",
  lang: "python",
  title: "Python FastAPI async POST endpoint",
  filename: "orders_api.py",
  codeWithCursor: `from datetime import datetime
from typing import Optional
from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_session
from app.models import Order, OrderItem
from app.auth import CurrentUser, get_current_user

router = APIRouter(prefix="/orders", tags=["orders"])

class OrderItemIn(BaseModel):
    sku: str = Field(..., min_length=3, max_length=64)
    quantity: int = Field(..., gt=0, le=999)

class CreateOrderRequest(BaseModel):
    items: list[OrderItemIn]
    coupon_code: Optional[str] = None
    shipping_address: str

@router.post("/", status_code=status.CREATED)
async def create_order(
    payload: CreateOrderRequest,
    db: AsyncSession = Depends(get_session),
    user: CurrentUser = Depends(get_current_user),
):
    if not payload.items:
        raise HTTPException(status_code=400, detail="Order must contain at least one item")
    order = Order(
        user_id=user.id,
        shipping_address=payload.shipping_address,
        created_at=datetime.utcnow(),
    )
    <|TEST_CURSOR|>
    await db.commit()
    await db.refresh(order)
    return {"order_id": order.id, "status": order.status}

@router.get("/{order_id}")
async def get_order(order_id: int, db: AsyncSession = Depends(get_session)):
    order = await db.get(Order, order_id)
    if not order:
        raise HTTPException(status_code=404, detail="Order not found")
    return order
`,
});

// A02: Python - Dataclass + async method
addCase({
  id: "A02",
  category: "A",
  lang: "python",
  title: "Python dataclass with async rate limiter method",
  filename: "rate_limiter.py",
  codeWithCursor: `import asyncio
import time
from dataclasses import dataclass, field
from typing import Dict

@dataclass
class TokenBucket:
    capacity: int
    refill_rate: float
    tokens: float = field(init=False)
    last_refill: float = field(default_factory=time.monotonic)
    _lock: asyncio.Lock = field(default_factory=asyncio.Lock, repr=False)

    def __post_init__(self) -> None:
        self.tokens = float(self.capacity)

    def _refill_locked(self) -> None:
        now = time.monotonic()
        elapsed = max(0.0, now - self.last_refill)
        self.tokens = min(self.capacity, self.tokens + elapsed * self.refill_rate)
        self.last_refill = now

    async def acquire(self, weight: int = 1) -> bool:
        if weight <= 0 or weight > self.capacity:
            raise ValueError(f"Invalid weight: {weight}")
        async with self._lock:
            self._refill_locked()
            <|TEST_CURSOR|>
            return False

class RateLimiterRegistry:
    def __init__(self, capacity: int = 60, refill_rate: float = 1.0) -> None:
        self.capacity = capacity
        self.refill_rate = refill_rate
        self._buckets: Dict[str, TokenBucket] = {}

    def get_bucket(self, tenant_id: str) -> TokenBucket:
        if tenant_id not in self._buckets:
            self._buckets[tenant_id] = TokenBucket(self.capacity, self.refill_rate)
        return self._buckets[tenant_id]
`,
});

// A03: Python - Pytest async test
addCase({
  id: "A03",
  category: "A",
  lang: "python",
  title: "Python pytest async unit test with mock",
  filename: "test_billing.py",
  codeWithCursor: `import pytest
from decimal import Decimal
from unittest.mock import AsyncMock, MagicMock

from app.billing import BillingService, InvoiceError
from app.models import Subscription, PlanTier

@pytest.fixture
def mock_gateway():
    gw = MagicMock()
    gw.charge = AsyncMock(return_value={"tx_id": "tx_991", "status": "succeeded"})
    gw.refund = AsyncMock(return_value={"status": "refunded"})
    return gw

@pytest.fixture
def billing_service(mock_gateway):
    return BillingService(payment_gateway=mock_gateway, tax_rate=Decimal("0.08"))

@pytest.mark.asyncio
async def test_charge_annual_subscription_applies_discount(billing_service, mock_gateway):
    sub = Subscription(
        id="sub_123",
        customer_id="cus_456",
        tier=PlanTier.PRO,
        monthly_price=Decimal("50.00"),
        annual=True,
    )
    <|TEST_CURSOR|>
    assert receipt["tx_id"] == "tx_991"
    assert receipt["currency"] == "USD"
    mock_gateway.charge.assert_awaited_once()

@pytest.mark.asyncio
async def test_charge_fails_on_declined_card(billing_service, mock_gateway):
    mock_gateway.charge.side_effect = InvoiceError("Card declined")
    with pytest.raises(InvoiceError, match="declined"):
        await billing_service.charge_customer("cus_bad", Decimal("25.00"))
`,
});

// A04: Python - Decorator with functools.wraps
addCase({
  id: "A04",
  category: "A",
  lang: "python",
  title: "Python retry decorator with exponential backoff",
  filename: "retry_util.py",
  codeWithCursor: `import functools
import logging
import time
from typing import Callable, Tuple, Type, TypeVar

logger = logging.getLogger(__name__)
F = TypeVar("F", bound=Callable)

def retry(
    max_attempts: int = 3,
    base_delay: float = 0.25,
    exceptions: Tuple[Type[BaseException], ...] = (TimeoutError, ConnectionError),
) -> Callable[[F], F]:
    if max_attempts < 1:
        raise ValueError("max_attempts must be >= 1")

    def decorator(func: F) -> F:
        @functools.wraps(func)
        def wrapper(*args, **kwargs):
            last_err = None
            for attempt in range(1, max_attempts + 1):
                try:
                    return func(*args, **kwargs)
                except exceptions as exc:
                    last_err = exc
                    <|TEST_CURSOR|>
            raise last_err

        return wrapper  # type: ignore[return-value]

    return decorator

@retry(max_attempts=4, base_delay=0.1)
def fetch_remote_manifest(url: str) -> bytes:
    raise ConnectionError(f"Simulated transient failure for {url}")
`,
});

// A05: Python - try/except/finally block
addCase({
  id: "A05",
  category: "A",
  lang: "python",
  title: "Python try/except/finally transaction cleanup",
  filename: "job_runner.py",
  codeWithCursor: `import json
import logging
import sqlite3
from pathlib import Path
from typing import Any, Dict

logger = logging.getLogger(__name__)

class JobExecutionError(RuntimeError):
    pass

def ingest_metrics_batch(db_path: Path, payload_path: Path) -> int:
    conn = sqlite3.connect(str(db_path))
    inserted = 0
    try:
        raw_data: list[Dict[str, Any]] = json.loads(payload_path.read_text(encoding="utf-8"))
        cursor = conn.cursor()
        for row in raw_data:
            cursor.execute(
                "INSERT INTO metrics (service, latency_ms, status) VALUES (?, ?, ?)",
                (row["service"], float(row["latency_ms"]), int(row["status"])),
            )
            inserted += 1
        conn.commit()
        return inserted
    except (json.JSONDecodeError, KeyError, ValueError) as exc:
        <|TEST_CURSOR|>
    except sqlite3.DatabaseError as exc:
        conn.rollback()
        logger.exception("Database write failed during ingest")
        raise JobExecutionError("Database error") from exc
    finally:
        conn.close()
`,
});

// A06: Python - Comprehension
addCase({
  id: "A06",
  category: "A",
  lang: "python",
  title: "Python dictionary/list comprehension on nested records",
  filename: "analytics.py",
  codeWithCursor: `from dataclasses import dataclass
from typing import Dict, Iterable, List

@dataclass(frozen=True)
class EventRecord:
    user_id: str
    event_type: str
    duration_ms: float
    success: bool

def summarize_latency_by_user(records: Iterable[EventRecord], min_duration: float = 10.0) -> Dict[str, List[float]]:
    grouped: Dict[str, List[float]] = {}
    for rec in records:
        if not rec.success or rec.duration_ms < min_duration:
            continue
        grouped.setdefault(rec.user_id, []).append(rec.duration_ms)
    return grouped

def extract_slow_user_ids(records: List[EventRecord], threshold_ms: float = 500.0) -> List[str]:
    seen = set()
    slow_ids = [<|TEST_CURSOR|>
    for uid in slow_ids:
        seen.add(uid)
    return sorted(seen)

def average_duration(values: List[float]) -> float:
    return sum(values) / len(values) if values else 0.0
`,
});

// A07: Python - Chinese docstring & comments
addCase({
  id: "A07",
  category: "A",
  lang: "python",
  title: "Python function with Chinese docstring and business logic",
  filename: "discount_cn.py",
  codeWithCursor: `from dataclasses import dataclass
from decimal import Decimal, ROUND_HALF_UP

@dataclass
class CartItem:
    sku: str
    unit_price: Decimal
    quantity: int
    is_tax_exempt: bool = False

def calculate_checkout_total(
    items: list[CartItem],
    vip_level: int,
    tax_rate: Decimal = Decimal("0.06"),
) -> dict[str, Decimal]:
    """计算购物车结算总价（含会员折扣与税费）。

    规则说明：
    - VIP 1 享受 95 折，VIP 2 享受 9 折，VIP 3 及以上享受 85 折
    - 免税商品不计入税费基数
    - 最终金额四舍五入保留两位小数
    """
    if not items:
        return {"subtotal": Decimal("0.00"), "tax": Decimal("0.00"), "total": Decimal("0.00")}

    discount_map = {1: Decimal("0.95"), 2: Decimal("0.90"), 3: Decimal("0.85")}
    discount = discount_map.get(min(vip_level, 3), Decimal("1.00")) if vip_level > 0 else Decimal("1.00")
    subtotal = Decimal("0.00")
    taxable = Decimal("0.00")
    for item in items:
        <|TEST_CURSOR|>
    tax = (taxable * tax_rate).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    total = (subtotal + tax).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    return {"subtotal": subtotal, "tax": tax, "total": total}
`,
});

// A08: Python - Class inheritance + property
addCase({
  id: "A08",
  category: "A",
  lang: "python",
  title: "Python class inheritance and property accessor",
  filename: "repository.py",
  codeWithCursor: `from abc import ABC, abstractmethod
from typing import Generic, Optional, TypeVar

T = TypeVar("T")

class BaseRepository(ABC, Generic[T]):
    def __init__(self, namespace: str) -> None:
        self._namespace = namespace
        self._hits = 0
        self._misses = 0

    @property
    def hit_ratio(self) -> float:
        total = self._hits + self._misses
        return self._hits / total if total > 0 else 0.0

    @abstractmethod
    def get(self, key: str) -> Optional[T]:
        raise NotImplementedError

class InMemoryRepository(BaseRepository[T]):
    def __init__(self, namespace: str, max_items: int = 256) -> None:
        super().__init__(namespace)
        self._max_items = max_items
        self._store: dict[str, T] = {}

    def get(self, key: str) -> Optional[T]:
        full_key = f"{self._namespace}:{key}"
        <|TEST_CURSOR|>
        self._misses += 1
        return None

    def set(self, key: str, value: T) -> None:
        if len(self._store) >= self._max_items:
            oldest = next(iter(self._store))
            del self._store[oldest]
        self._store[f"{self._namespace}:{key}"] = value
`,
});

// A09: Python - Context manager / with statement
addCase({
  id: "A09",
  category: "A",
  lang: "python",
  title: "Python contextlib atomic file write",
  filename: "file_store.py",
  codeWithCursor: `import os
import tempfile
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator, IO

@contextmanager
def atomic_write(target_path: Path, encoding: str = "utf-8") -> Iterator[IO[str]]:
    target_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=f".{target_path.name}.",
        suffix=".tmp",
        dir=str(target_path.parent),
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding=encoding) as handle:
            yield handle
            handle.flush()
            os.fsync(handle.fileno())
        <|TEST_CURSOR|>
    except BaseException:
        if tmp_path.exists():
            tmp_path.unlink()
        raise

def save_config_text(path: Path, content: str) -> None:
    with atomic_write(path) as f:
        f.write(content)
`,
});

// A10: TypeScript - API handler
addCase({
  id: "A10",
  category: "A",
  lang: "typescript",
  title: "TypeScript Next.js API route handler",
  filename: "route.ts",
  codeWithCursor: `import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { verifySession } from "@/lib/auth";

const UpdateProfileSchema = z.object({
  displayName: z.string().min(2).max(50),
  bio: z.string().max(300).optional(),
  timezone: z.string().min(2).max(64),
});

export async function PATCH(req: NextRequest): Promise<NextResponse> {
  const session = await verifySession(req);
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let parsedBody: z.infer<typeof UpdateProfileSchema>;
  try {
    const raw = await req.json();
    parsedBody = UpdateProfileSchema.parse(raw);
  } catch (err) {
    return NextResponse.json({ error: "Invalid request payload" }, { status: 400 });
  }

  const updated = await prisma.user.update({
    where: { id: session.userId },
    <|TEST_CURSOR|>
  });

  return NextResponse.json({ user: updated }, { status: 200 });
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const session = await verifySession(req);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const user = await prisma.user.findUnique({ where: { id: session.userId } });
  return NextResponse.json({ user });
}
`,
});

// A11: TypeScript - Generic helper
addCase({
  id: "A11",
  category: "A",
  lang: "typescript",
  title: "TypeScript generic groupBy and partition helpers",
  filename: "collections.ts",
  codeWithCursor: `export type KeySelector<T, K extends PropertyKey> = (item: T, index: number) => K;

export function groupBy<T, K extends PropertyKey>(
  items: readonly T[],
  selectKey: KeySelector<T, K>
): Record<K, T[]> {
  const result = {} as Record<K, T[]>;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const key = selectKey(item, i);
    <|TEST_CURSOR|>
  }
  return result;
}

export function partition<T>(
  items: readonly T[],
  predicate: (item: T) => boolean
): [T[], T[]] {
  const truthy: T[] = [];
  const falsy: T[] = [];
  for (const item of items) {
    if (predicate(item)) truthy.push(item);
    else falsy.push(item);
  }
  return [truthy, falsy];
}
`,
});

// A12: TSX - React component hooks
addCase({
  id: "A12",
  category: "A",
  lang: "typescriptreact",
  title: "TSX React component with useEffect fetch and AbortController",
  filename: "UserSearchPanel.tsx",
  codeWithCursor: `import React, { useEffect, useMemo, useState } from "react";

export interface UserSummary {
  id: string;
  name: string;
  email: string;
  role: "admin" | "member" | "viewer";
}

interface Props {
  initialRole?: UserSummary["role"] | "all";
  onSelectUser: (user: UserSummary) => void;
}

export const UserSearchPanel: React.FC<Props> = ({ initialRole = "all", onSelectUser }) => {
  const [query, setQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState(initialRole);
  const [users, setUsers] = useState<UserSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    async function loadUsers() {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(\`/api/users?q=\${encodeURIComponent(query)}\`, {
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(\`HTTP \${res.status}\`);
        const data: UserSummary[] = await res.json();
        setUsers(data);
      } catch (err) {
        <|TEST_CURSOR|>
      } finally {
        setLoading(false);
      }
    }
    loadUsers();
    return () => controller.abort();
  }, [query]);

  const filtered = useMemo(
    () => (roleFilter === "all" ? users : users.filter((u) => u.role === roleFilter)),
    [users, roleFilter]
  );

  return (
    <section className="user-panel">
      <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search users..." />
      {loading && <span>Loading...</span>}
      {error && <p role="alert">{error}</p>}
      <ul>
        {filtered.map((u) => (
          <li key={u.id} onClick={() => onSelectUser(u)}>{u.name} ({u.role})</li>
        ))}
      </ul>
    </section>
  );
};
`,
});

// A13: TSX - React JSX render list
addCase({
  id: "A13",
  category: "A",
  lang: "typescriptreact",
  title: "TSX React table row JSX rendering",
  filename: "InvoiceTable.tsx",
  codeWithCursor: `import React from "react";

export interface InvoiceRow {
  id: string;
  number: string;
  customerName: string;
  amountCents: number;
  status: "paid" | "pending" | "overdue";
  dueDate: string;
}

interface InvoiceTableProps {
  rows: InvoiceRow[];
  onDownloadPdf: (invoiceId: string) => void;
}

function formatUsd(cents: number): string {
  return \`$\${(cents / 100).toFixed(2)}\`;
}

export function InvoiceTable({ rows, onDownloadPdf }: InvoiceTableProps) {
  if (rows.length === 0) {
    return <div className="empty-state">No invoices found.</div>;
  }

  return (
    <table className="invoice-table">
      <thead>
        <tr>
          <th>Invoice #</th>
          <th>Customer</th>
          <th>Amount</th>
          <th>Status</th>
          <th>Actions</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.id} data-status={row.status}>
            <|TEST_CURSOR|>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
`,
});

// A14: TypeScript - Interface + implementing class
addCase({
  id: "A14",
  category: "A",
  lang: "typescript",
  title: "TypeScript interface and payment gateway class",
  filename: "stripeGateway.ts",
  codeWithCursor: `export interface ChargeResult {
  transactionId: string;
  captured: boolean;
  amountCents: number;
}

export interface PaymentGateway {
  charge(customerId: string, amountCents: number, idempotencyKey: string): Promise<ChargeResult>;
  refund(transactionId: string, amountCents?: number): Promise<{ refundId: string; status: string }>;
}

export class StripeGateway implements PaymentGateway {
  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string = "https://api.stripe.com/v1"
  ) {}

  async charge(customerId: string, amountCents: number, idempotencyKey: string): Promise<ChargeResult> {
    if (amountCents <= 0) throw new Error("amountCents must be positive");
    const response = await fetch(\`\${this.baseUrl}/charges\`, {
      method: "POST",
      headers: {
        Authorization: \`Bearer \${this.apiKey}\`,
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({ customer: customerId, amount: amountCents }),
    });
    const payload = await response.json();
    return { transactionId: payload.id, captured: Boolean(payload.paid), amountCents };
  }

  async refund(transactionId: string, amountCents?: number): Promise<{ refundId: string; status: string }> {
    <|TEST_CURSOR|>
    const data = await res.json();
    return { refundId: data.id, status: data.status };
  }
}
`,
});

// A15: TypeScript - Discriminated union exhaustive switch
addCase({
  id: "A15",
  category: "A",
  lang: "typescript",
  title: "TypeScript discriminated union switch with assertNever",
  filename: "eventReducer.ts",
  codeWithCursor: `export type OrderEvent =
  | { type: "CREATED"; orderId: string; totalCents: number }
  | { type: "PAID"; orderId: string; paymentRef: string }
  | { type: "SHIPPED"; orderId: string; trackingCode: string }
  | { type: "CANCELLED"; orderId: string; reason: string };

export interface OrderState {
  status: "pending" | "paid" | "shipped" | "cancelled";
  trackingCode?: string;
  cancelReason?: string;
}

function assertNever(value: never): never {
  throw new Error(\`Unhandled event: \${JSON.stringify(value)}\`);
}

export function applyOrderEvent(state: OrderState, event: OrderEvent): OrderState {
  switch (event.type) {
    case "CREATED":
      return { ...state, status: "pending" };
    case "PAID":
      return { ...state, status: "paid" };
    case "SHIPPED":
      <|TEST_CURSOR|>
    case "CANCELLED":
      return { ...state, status: "cancelled", cancelReason: event.reason };
    default:
      return assertNever(event);
  }
}
`,
});

// A16: TypeScript - Async timeout wrapper with Promise.race
addCase({
  id: "A16",
  category: "A",
  lang: "typescript",
  title: "TypeScript async timeout wrapper with cleanup",
  filename: "withTimeout.ts",
  codeWithCursor: `export class TimeoutError extends Error {
  constructor(public readonly timeoutMs: number, message?: string) {
    super(message ?? \`Operation timed out after \${timeoutMs}ms\`);
    this.name = "TimeoutError";
  }
}

export async function withTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new TimeoutError(timeoutMs));
    }, timeoutMs);
  });

  try {
    <|TEST_CURSOR|>
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
`,
});

// A17: JavaScript - Promise / async chain
addCase({
  id: "A17",
  category: "A",
  lang: "javascript",
  title: "JavaScript async Promise.all enrichment pipeline",
  filename: "userAggregator.js",
  codeWithCursor: `const { fetchProfile, fetchPermissions, fetchRecentLogins } = require("./clients");

async function loadUserContext(userId, logger) {
  if (!userId) {
    throw new TypeError("userId is required");
  }

  try {
    const [profile, permissions, logins] = await Promise.all([
      fetchProfile(userId),
      fetchPermissions(userId),
      fetchRecentLogins(userId, { limit: 5 }),
    ]);

    <|TEST_CURSOR|>
  } catch (err) {
    logger.error({ userId, err: err.message }, "Failed to load user context");
    throw err;
  }
}

function summarizeRoles(permissions) {
  return Array.from(new Set(permissions.map((p) => p.role))).sort();
}

module.exports = { loadUserContext, summarizeRoles };
`,
});

// A18: JavaScript - Class method (LRU Cache)
addCase({
  id: "A18",
  category: "A",
  lang: "javascript",
  title: "JavaScript LRUCache class put method",
  filename: "lruCache.js",
  codeWithCursor: `class LRUCache {
  constructor(maxEntries = 100) {
    if (maxEntries <= 0) throw new RangeError("maxEntries must be positive");
    this.maxEntries = maxEntries;
    this.map = new Map();
  }

  get(key) {
    if (!this.map.has(key)) return undefined;
    const val = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }

  put(key, value) {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      <|TEST_CURSOR|>
    }
    this.map.set(key, value);
  }

  clear() {
    this.map.clear();
  }

  get size() {
    return this.map.size;
  }
}

module.exports = { LRUCache };
`,
});

// A19: JavaScript - Closure / middleware factory
addCase({
  id: "A19",
  category: "A",
  lang: "javascript",
  title: "JavaScript closure factory for sliding window limiter",
  filename: "slidingWindow.js",
  codeWithCursor: `function createSlidingWindowLimiter({ windowMs = 60000, maxHits = 30 } = {}) {
  const hitsByIp = new Map();

  function pruneOld(timestamps, cutoff) {
    while (timestamps.length > 0 && timestamps[0] <= cutoff) {
      timestamps.shift();
    }
  }

  return function rateLimitMiddleware(req, res, next) {
    const ip = req.ip || req.socket?.remoteAddress || "unknown";
    const now = Date.now();
    const cutoff = now - windowMs;
    const list = hitsByIp.get(ip) || [];
    pruneOld(list, cutoff);

    <|TEST_CURSOR|>
    list.push(now);
    hitsByIp.set(ip, list);
    res.setHeader("X-RateLimit-Remaining", String(maxHits - list.length));
    next();
  };
}

module.exports = { createSlidingWindowLimiter };
`,
});

// A20: JavaScript - Node EventEmitter / stream handler
addCase({
  id: "A20",
  category: "A",
  lang: "javascript",
  title: "JavaScript Node.js line-delimited JSON stream parser",
  filename: "ndjsonStream.js",
  codeWithCursor: `const { Transform } = require("stream");

class NdjsonParser extends Transform {
  constructor(options = {}) {
    super({ ...options, readableObjectMode: true });
    this._buffer = "";
    this._lineCount = 0;
  }

  _transform(chunk, encoding, callback) {
    this._buffer += chunk.toString("utf8");
    const lines = this._buffer.split(/\r?\n/);
    this._buffer = lines.pop() || "";

    for (const line of lines) {
      this._lineCount += 1;
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        <|TEST_CURSOR|>
      } catch (err) {
        callback(new SyntaxError(\`Invalid JSON on line \${this._lineCount}: \${err.message}\`));
        return;
      }
    }
    callback();
  }

  _flush(callback) {
    const tail = this._buffer.trim();
    if (tail) {
      try {
        this.push(JSON.parse(tail));
      } catch (err) {
        callback(err);
        return;
      }
    }
    callback();
  }
}

module.exports = { NdjsonParser };
`,
});

// A21: Go - HTTP handler (tab-indented)
addCase({
  id: "A21",
  category: "A",
  lang: "go",
  title: "Go HTTP JSON handler with validation",
  filename: "handler.go",
  indentStyle: "tab",
  codeWithCursor: `package api

import (
\t"encoding/json"
\t"net/http"
\t"strings"
)

type CreateWebhookReq struct {
\tURL    string   \`json:"url"\`
\tEvents []string \`json:"events"\`
}

type Server struct {
\tstore WebhookStore
}

func (s *Server) handleCreateWebhook(w http.ResponseWriter, r *http.Request) {
\tif r.Method != http.MethodPost {
\t\thttp.Error(w, "method not allowed", http.StatusMethodNotAllowed)
\t\treturn
\t}
\tvar req CreateWebhookReq
\tif err := json.NewDecoder(r.Body).Decode(&req); err != nil {
\t\thttp.Error(w, "invalid json", http.StatusBadRequest)
\t\treturn
\t}
\tif !strings.HasPrefix(req.URL, "https://") {
\t\t<|TEST_CURSOR|>
\t}
\tid, err := s.store.Create(r.Context(), req.URL, req.Events)
\tif err != nil {
\t\thttp.Error(w, err.Error(), http.StatusInternalServerError)
\t\treturn
\t}
\tw.Header().Set("Content-Type", "application/json")
\tw.WriteHeader(http.StatusCreated)
\t_ = json.NewEncoder(w).Encode(map[string]string{"id": id})
}
`,
});

// A22: Go - if err != nil wrapping
addCase({
  id: "A22",
  category: "A",
  lang: "go",
  title: "Go if err != nil wrapping and error return",
  filename: "config_loader.go",
  indentStyle: "tab",
  codeWithCursor: `package config

import (
\t"encoding/json"
\t"fmt"
\t"os"
)

type AppConfig struct {
\tListenAddr string \`json:"listen_addr"\`
\tDatabase   string \`json:"database"\`
\tMaxWorkers int    \`json:"max_workers"\`
}

func LoadFromFile(path string) (*AppConfig, error) {
\traw, err := os.ReadFile(path)
\tif err != nil {
\t\t<|TEST_CURSOR|>
\t}
\tvar cfg AppConfig
\tif err := json.Unmarshal(raw, &cfg); err != nil {
\t\treturn nil, fmt.Errorf("parse config %s: %w", path, err)
\t}
\tif cfg.MaxWorkers <= 0 {
\t\tcfg.MaxWorkers = 4
\t}
\treturn &cfg, nil
}
`,
});

// A23: Go - Struct method with \t\t multi-tab nesting
addCase({
  id: "A23",
  category: "A",
  lang: "go",
  title: "Go struct method with multi-tab nesting",
  filename: "scheduler.go",
  indentStyle: "tab",
  codeWithCursor: `package scheduler

import (
\t"context"
\t"errors"
)

type Task struct {
\tID       string
\tActive   bool
\tAttempts int
}

type Runner struct {
\tmaxRetries int
}

func (r *Runner) FilterRunnable(ctx context.Context, tasks []Task) ([]Task, error) {
\tif ctx == nil {
\t\treturn nil, errors.New("nil context")
\t}
\tvar out []Task
\tfor _, t := range tasks {
\t\tif t.Active && t.Attempts < r.maxRetries {
\t\t\t<|TEST_CURSOR|>
\t\t}
\t}
\treturn out, nil
}

func (r *Runner) MaxRetries() int {
\treturn r.maxRetries
}
`,
});

// A24: Go - select statement
addCase({
  id: "A24",
  category: "A",
  lang: "go",
  title: "Go worker loop select over context and channel",
  filename: "worker.go",
  indentStyle: "tab",
  codeWithCursor: `package worker

import (
\t"context"
\t"time"
)

type Job struct {
\tID      string
\tPayload []byte
}

func RunLoop(ctx context.Context, jobs <-chan Job, process func(Job) error) error {
\tticker := time.NewTicker(30 * time.Second)
\tdefer ticker.Stop()

\tfor {
\t\tselect {
\t\tcase <-ctx.Done():
\t\t\treturn ctx.Err()
\t\tcase job, ok := <-jobs:
\t\t\t<|TEST_CURSOR|>
\t\tcase <-ticker.C:
\t\t\t// periodic heartbeat
\t\t}
\t}
}
`,
});

// A25: Go - sync.RWMutex cache method
addCase({
  id: "A25",
  category: "A",
  lang: "go",
  title: "Go sync.RWMutex thread-safe cache method",
  filename: "memcache.go",
  indentStyle: "tab",
  codeWithCursor: `package cache

import "sync"

type Store struct {
\tmu    sync.RWMutex
\titems map[string]string
}

func NewStore() *Store {
\treturn &Store{items: make(map[string]string)}
}

func (s *Store) GetOrSet(key, fallback string) string {
\ts.mu.RLock()
\tval, ok := s.items[key]
\ts.mu.RUnlock()
\tif ok {
\t\treturn val
\t}
\ts.mu.Lock()
\tdefer s.mu.Unlock()
\t<|TEST_CURSOR|>
\ts.items[key] = fallback
\treturn fallback
}

func (s *Store) Len() int {
\ts.mu.RLock()
\tdefer s.mu.RUnlock()
\treturn len(s.items)
}
`,
});

// A26: Rust - match arms
addCase({
  id: "A26",
  category: "A",
  lang: "rust",
  title: "Rust match arms on enum Action",
  filename: "state_machine.rs",
  codeWithCursor: `use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConnectionState {
    Disconnected,
    Connecting { attempt: u32 },
    Connected { session_id: String },
    Failed(String),
}

#[derive(Debug, Clone)]
pub enum Event {
    Connect,
    HandshakeOk(String),
    HandshakeErr(String),
    Disconnect,
}

impl ConnectionState {
    pub fn transition(self, event: Event) -> Self {
        match (self, event) {
            (ConnectionState::Disconnected, Event::Connect) => {
                ConnectionState::Connecting { attempt: 1 }
            }
            (ConnectionState::Connecting { .. }, Event::HandshakeOk(session_id)) => {
                ConnectionState::Connected { session_id }
            }
            (ConnectionState::Connecting { attempt }, Event::HandshakeErr(msg)) => {
                <|TEST_CURSOR|>
            }
            (_, Event::Disconnect) => ConnectionState::Disconnected,
            (state, _) => state,
        }
    }
}

impl fmt::Display for ConnectionState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?}", self)
    }
}
`,
});

// A27: Rust - impl method
addCase({
  id: "A27",
  category: "A",
  lang: "rust",
  title: "Rust HashMap-backed Counter impl method",
  filename: "counter.rs",
  codeWithCursor: `use std::collections::HashMap;

#[derive(Debug, Default)]
pub struct FrequencyCounter {
    counts: HashMap<String, usize>,
    total: usize,
}

impl FrequencyCounter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn record(&mut self, token: &str) {
        *self.counts.entry(token.to_owned()).or_insert(0) += 1;
        self.total += 1;
    }

    pub fn top_k(&self, k: usize) -> Vec<(&str, usize)> {
        let mut pairs: Vec<(&str, usize)> = self
            .counts
            .iter()
            .map(|(key, &count)| (key.as_str(), count))
            .collect();
        <|TEST_CURSOR|>
        pairs.truncate(k);
        pairs
    }

    pub fn total_count(&self) -> usize {
        self.total
    }
}
`,
});

// A28: Rust - Result ? propagation
addCase({
  id: "A28",
  category: "A",
  lang: "rust",
  title: "Rust Result error propagation with ? operator",
  filename: "manifest.rs",
  codeWithCursor: `use std::fs;
use std::io;
use std::path::Path;

#[derive(Debug)]
pub enum ManifestError {
    Io(io::Error),
    InvalidFormat(String),
}

impl From<io::Error> for ManifestError {
    fn from(err: io::Error) -> Self {
        ManifestError::Io(err)
    }
}

pub struct Manifest {
    pub name: String,
    pub version: String,
}

pub fn load_manifest(path: &Path) -> Result<Manifest, ManifestError> {
    let raw = fs::read_to_string(path)?;
    let mut name: Option<String> = None;
    let mut version: Option<String> = None;

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        <|TEST_CURSOR|>
    }

    Ok(Manifest {
        name: name.ok_or_else(|| ManifestError::InvalidFormat("missing name".into()))?,
        version: version.ok_or_else(|| ManifestError::InvalidFormat("missing version".into()))?,
    })
}
`,
});

// A29: Java - Service method
addCase({
  id: "A29",
  category: "A",
  lang: "java",
  title: "Java Spring service method with repository & validation",
  filename: "OrderService.java",
  codeWithCursor: `package com.acme.orders;

import java.math.BigDecimal;
import java.time.Instant;
import java.util.Objects;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderService {
    private final OrderRepository orderRepository;
    private final InventoryClient inventoryClient;

    public OrderService(OrderRepository orderRepository, InventoryClient inventoryClient) {
        this.orderRepository = Objects.requireNonNull(orderRepository);
        this.inventoryClient = Objects.requireNonNull(inventoryClient);
    }

    @Transactional
    public OrderSummary placeOrder(String customerId, String sku, int quantity) {
        if (quantity <= 0) {
            throw new IllegalArgumentException("Quantity must be positive");
        }
        boolean reserved = inventoryClient.reserveStock(sku, quantity);
        if (!reserved) {
            throw new IllegalStateException("Insufficient stock for SKU: " + sku);
        }
        OrderEntity entity = new OrderEntity();
        entity.setCustomerId(customerId);
        entity.setSku(sku);
        <|TEST_CURSOR|>
        OrderEntity saved = orderRepository.save(entity);
        return OrderSummary.from(saved);
    }

    public BigDecimal computeFee(BigDecimal amount) {
        return amount.multiply(new BigDecimal("0.025"));
    }
}
`,
});

// A30: Java - Stream pipeline
addCase({
  id: "A30",
  category: "A",
  lang: "java",
  title: "Java Stream pipeline filter/map/collect",
  filename: "ReportAggregator.java",
  codeWithCursor: `package com.acme.reports;

import java.math.BigDecimal;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;

public class ReportAggregator {
    public record SaleRecord(String region, String category, BigDecimal amount, boolean refunded) {}

    public Map<String, BigDecimal> totalNetSalesByRegion(List<SaleRecord> records) {
        if (records == null || records.isEmpty()) {
            return Map.of();
        }
        return records.stream()
            .filter(r -> !r.refunded())
            <|TEST_CURSOR|>
    }

    public List<SaleRecord> topSales(List<SaleRecord> records, int limit) {
        return records.stream()
            .filter(r -> !r.refunded())
            .sorted(Comparator.comparing(SaleRecord::amount).reversed())
            .limit(limit)
            .toList();
    }
}
`,
});

// A31: Java - try-with-resources
addCase({
  id: "A31",
  category: "A",
  lang: "java",
  title: "Java JDBC try-with-resources query mapping",
  filename: "JdbcUserDao.java",
  codeWithCursor: `package com.acme.dao;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;
import javax.sql.DataSource;

public class JdbcUserDao {
    private final DataSource dataSource;

    public JdbcUserDao(DataSource dataSource) {
        this.dataSource = dataSource;
    }

    public List<String> findActiveEmailsByDomain(String domain) throws SQLException {
        String sql = "SELECT email FROM users WHERE active = TRUE AND email LIKE ?";
        List<String> emails = new ArrayList<>();
        try (Connection conn = dataSource.getConnection();
             PreparedStatement ps = conn.prepareStatement(sql)) {
            ps.setString(1, "%@" + domain);
            try (ResultSet rs = ps.executeQuery()) {
                <|TEST_CURSOR|>
            }
        }
        return emails;
    }
}
`,
});

// A32: C++ - Class method
addCase({
  id: "A32",
  category: "A",
  lang: "cpp",
  title: "C++ class method with mutex and std::map",
  filename: "session_pool.cpp",
  codeWithCursor: `#include <chrono>
#include <mutex>
#include <optional>
#include <string>
#include <unordered_map>

struct SessionEntry {
    std::string user_id;
    std::chrono::steady_clock::time_point expires_at;
};

class SessionPool {
public:
    explicit SessionPool(std::chrono::seconds ttl) : ttl_(ttl) {}

    void put(const std::string& token, const std::string& user_id) {
        std::lock_guard<std::mutex> lock(mu_);
        auto exp = std::chrono::steady_clock::now() + ttl_;
        sessions_[token] = SessionEntry{user_id, exp};
    }

    std::optional<std::string> get_user(const std::string& token) {
        std::lock_guard<std::mutex> lock(mu_);
        auto it = sessions_.find(token);
        if (it == sessions_.end()) {
            return std::nullopt;
        }
        <|TEST_CURSOR|>
        return it->second.user_id;
    }

private:
    std::chrono::seconds ttl_;
    std::mutex mu_;
    std::unordered_map<std::string, SessionEntry> sessions_;
};
`,
});

// A33: C++ - STL loop
addCase({
  id: "A33",
  category: "A",
  lang: "cpp",
  title: "C++ STL range-based loop and std::sort aggregation",
  filename: "metrics_summary.cpp",
  codeWithCursor: `#include <algorithm>
#include <numeric>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

struct EndpointMetric {
    std::string path;
    double latency_ms;
    int status_code;
};

std::vector<std::pair<std::string, double>> compute_mean_latencies(
    const std::vector<EndpointMetric>& samples
) {
    std::unordered_map<std::string, std::pair<double, int>> acc;
    for (const auto& s : samples) {
        if (s.status_code >= 500) continue;
        auto& entry = acc[s.path];
        entry.first += s.latency_ms;
        entry.second += 1;
    }

    std::vector<std::pair<std::string, double>> results;
    results.reserve(acc.size());
    for (const auto& [path, totals] : acc) {
        <|TEST_CURSOR|>
    }

    std::sort(results.begin(), results.end(), [](const auto& a, const auto& b) {
        return a.second > b.second;
    });
    return results;
}
`,
});

// A34: SQL - CTE query
addCase({
  id: "A34",
  category: "A",
  lang: "sql",
  title: "SQL multi-CTE customer revenue ranking query",
  filename: "revenue_report.sql",
  codeWithCursor: `-- Monthly customer revenue report excluding refunded transactions
WITH valid_orders AS (
    SELECT
        o.id AS order_id,
        o.customer_id,
        DATE_TRUNC('month', o.created_at) AS order_month,
        o.total_cents
    FROM orders o
    WHERE o.status IN ('paid', 'fulfilled')
      AND o.created_at >= DATE_TRUNC('year', CURRENT_DATE)
),
customer_monthly AS (
    SELECT
        customer_id,
        order_month,
        COUNT(*) AS order_count,
        <|TEST_CURSOR|>
    FROM valid_orders
    GROUP BY customer_id, order_month
)
SELECT
    c.email,
    cm.order_month,
    cm.order_count,
    cm.total_revenue_cents
FROM customer_monthly cm
JOIN customers c ON c.id = cm.customer_id
ORDER BY cm.order_month DESC, cm.total_revenue_cents DESC
LIMIT 100;
`,
});

// A35: JSON - Config object
addCase({
  id: "A35",
  category: "A",
  lang: "json",
  title: "JSON TypeScript tsconfig compilerOptions",
  filename: "tsconfig.json",
  codeWithCursor: `{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "outDir": "./dist",
    <|TEST_CURSOR|>
  },
  "include": [
    "src/**/*.ts"
  ],
  "exclude": [
    "node_modules",
    "dist"
  ]
}
`,
  checkFn: ({ splicedInfo }) => {
    try {
      JSON.parse(splicedInfo.spliced);
      return [];
    } catch (e) {
      return [`INVALID_SPLICED_JSON: ${e.message}`];
    }
  },
});

// A36: YAML - GitHub Actions workflow
addCase({
  id: "A36",
  category: "A",
  lang: "yaml",
  title: "YAML GitHub Actions CI pipeline step",
  filename: "ci.yml",
  codeWithCursor: `name: CI

on:
  push:
    branches: [main]
  pull_request:
    branches: [main]

jobs:
  test:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        node-version: [20.x, 22.x]
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: \${{ matrix.node-version }}
          cache: npm
      - name: Install dependencies
        run: npm ci
      - name: Run unit tests
        <|TEST_CURSOR|>

  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci && npm run lint
`,
});

// A37: Bash - Production backup script
addCase({
  id: "A37",
  category: "A",
  lang: "shellscript",
  title: "Bash database backup function with error checks",
  filename: "backup_db.sh",
  codeWithCursor: `#!/usr/bin/env bash
set -euo pipefail

BACKUP_DIR="/var/backups/postgres"
RETENTION_DAYS=14
TIMESTAMP="$(date +%Y%m%d_%H%M%S)"

log() {
  echo "[$(date -Iseconds)] $*" >&2
}

backup_database() {
  local db_name="$1"
  local out_file="\${BACKUP_DIR}/\${db_name}_\${TIMESTAMP}.sql.gz"

  mkdir -p "$BACKUP_DIR"
  log "Starting backup for database: \${db_name}"
  if ! pg_dump --no-owner "$db_name" | gzip > "$out_file"; then
    <|TEST_CURSOR|>
  fi
  log "Backup written to \${out_file}"
}

prune_old_backups() {
  find "$BACKUP_DIR" -type f -name "*.sql.gz" -mtime "+\${RETENTION_DAYS}" -delete
}

main() {
  backup_database "production_core"
  prune_old_backups
}

main "$@"
`,
});

// ══════════════════════════════════════════════════════════════════════
// CATEGORY B: Tricky Cursor & Formatting Edge Cases (21 cases)
// ══════════════════════════════════════════════════════════════════════

// B01: Mid-file insertion with indented prefix AND indented suffix (Python)
addCase({
  id: "B01",
  category: "B",
  lang: "python",
  title: "Mid-file insertion with indented prefix and indented suffix (Python)",
  filename: "b01_mid_file.py",
  codeWithCursor: `from dataclasses import dataclass
from typing import List

@dataclass
class LineItem:
    name: str
    price: float
    qty: int

def compute_invoice(items: List[LineItem], tax_rate: float = 0.1) -> dict:
    if not items:
        return {"subtotal": 0.0, "tax": 0.0, "total": 0.0}
    subtotal = 0.0
    for item in items:
        if item.qty <= 0:
            continue
        subtotal += item.price * item.qty
    <|TEST_CURSOR|>
    tax = round(subtotal * tax_rate, 2)
    total = round(subtotal + tax, 2)
    return {"subtotal": round(subtotal, 2), "tax": tax, "total": total}
`,
});

// B02: Mid-file insertion with indented prefix AND indented suffix (TypeScript)
addCase({
  id: "B02",
  category: "B",
  lang: "typescript",
  title: "Mid-file insertion with indented prefix and indented suffix (TS)",
  filename: "b02_mid_file.ts",
  codeWithCursor: `export interface AuditEntry {
  actorId: string;
  action: string;
  resourceId: string;
  timestamp: number;
}

export async function recordAuditEvent(
  db: { insert: (table: string, row: AuditEntry) => Promise<void> },
  actorId: string,
  action: string,
  resourceId: string
): Promise<AuditEntry> {
  if (!actorId.trim()) {
    throw new Error("actorId cannot be empty");
  }
  const entry: AuditEntry = {
    actorId,
    action,
    resourceId,
    timestamp: Date.now(),
  };
  <|TEST_CURSOR|>
  return entry;
}
`,
});

// B03: Line-end after :
addCase({
  id: "B03",
  category: "B",
  lang: "python",
  title: "Line-end right after : (Python function header)",
  filename: "b03_colon_eol.py",
  codeWithCursor: `import re

PHONE_RE = re.compile(r"\\D+")

def normalize_phone(raw_phone: str, default_country: str = "1") -> str:<|TEST_CURSOR|>

def format_display_name(first: str, last: str) -> str:
    return f"{first.strip()} {last.strip()}".strip()
`,
});

// B04: Line-end after {
addCase({
  id: "B04",
  category: "B",
  lang: "typescript",
  title: "Line-end right after { (TypeScript if block)",
  filename: "b04_brace_eol.ts",
  codeWithCursor: `export interface Session {
  userId: string;
  expiresAt: number;
}

export function assertValidSession(session: Session | null, nowMs: number): Session {
  if (!session || session.expiresAt <= nowMs) {<|TEST_CURSOR|>
  }
  return session;
}
`,
});

// B05: Line-end after =>
addCase({
  id: "B05",
  category: "B",
  lang: "javascript",
  title: "Line-end right after => (JavaScript arrow function)",
  filename: "b05_arrow_eol.js",
  codeWithCursor: `function summarizeActiveAccounts(accounts) {
  const active = accounts.filter((acc) => acc.active && acc.balanceCents > 0);
  const sorted = active.sort((a, b) =><|TEST_CURSOR|>
  return sorted.map((acc) => ({
    id: acc.id,
    name: acc.name,
    balanceCents: acc.balanceCents,
  }));
}

module.exports = { summarizeActiveAccounts };
`,
});

// B06: Line-end after (
addCase({
  id: "B06",
  category: "B",
  lang: "python",
  title: "Line-end right after ( (Python multi-line call)",
  filename: "b06_paren_eol.py",
  codeWithCursor: `import logging

logger = logging.getLogger("payments")

def notify_retry(order_id: str, attempt: int, delay_sec: float) -> None:
    logger.warning(<|TEST_CURSOR|>
    )
    if attempt >= 5:
        raise RuntimeError(f"Exhausted retries for {order_id}")
`,
});

// B07: Line-end after [
addCase({
  id: "B07",
  category: "B",
  lang: "typescript",
  title: "Line-end right after [ (TypeScript array literal)",
  filename: "b07_bracket_eol.ts",
  codeWithCursor: `export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export const IDEMPOTENT_METHODS: HttpMethod[] = [<|TEST_CURSOR|>
];

export function isSafeToRetry(method: HttpMethod): boolean {
  return IDEMPOTENT_METHODS.includes(method);
}
`,
});

// B08: Line-end after ,
addCase({
  id: "B08",
  category: "B",
  lang: "python",
  title: "Line-end right after , (Python dict literal)",
  filename: "b08_comma_eol.py",
  codeWithCursor: `from typing import Any, Dict

def build_retry_policy(service_name: str, timeout_ms: int = 5000) -> Dict[str, Any]:
    policy = {
        "service": service_name,
        "timeout_ms": timeout_ms,
        "max_retries": 3,<|TEST_CURSOR|>
    }
    return policy
`,
});

// B09: Line-end after =
addCase({
  id: "B09",
  category: "B",
  lang: "typescript",
  title: "Line-end right after = (TypeScript assignment)",
  filename: "b09_equals_eol.ts",
  codeWithCursor: `export function parseBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  const prefix = "Bearer ";
  if (!trimmed.startsWith(prefix)) return null;
  const token =<|TEST_CURSOR|>
  return token.length > 0 ? token : null;
}
`,
});

// B10: Line-end after ;
addCase({
  id: "B10",
  category: "B",
  lang: "typescript",
  title: "Line-end right after ; (TypeScript statement end)",
  filename: "b10_semicolon_eol.ts",
  codeWithCursor: `export interface Invoice {
  id: string;
  subtotalCents: number;
  taxCents: number;
}

export function computeTotalCents(invoice: Invoice): number {
  const subtotal = Math.max(0, invoice.subtotalCents);
  const tax = Math.max(0, invoice.taxCents);<|TEST_CURSOR|>
  return subtotal + tax;
}
`,
});

// B11: Blank indented line (2 spaces)
addCase({
  id: "B11",
  category: "B",
  lang: "typescript",
  title: "Blank indented line (2 spaces) no double-indentation",
  filename: "b11_blank_2sp.ts",
  codeWithCursor: `export function clampNumber(value: number, min: number, max: number): number {
  if (min > max) {
    throw new RangeError("min must be <= max");
  }
  <|TEST_CURSOR|>
  return value;
}

export function sumArray(nums: number[]): number {
  return nums.reduce((acc, n) => acc + n, 0);
}
`,
});

// B12: Blank indented line (4 spaces)
addCase({
  id: "B12",
  category: "B",
  lang: "python",
  title: "Blank indented line (4 spaces) no double-indentation",
  filename: "b12_blank_4sp.py",
  codeWithCursor: `from typing import Iterable

def clamp_score(value: float, low: float = 0.0, high: float = 100.0) -> float:
    if low > high:
        raise ValueError("low must not exceed high")
    <|TEST_CURSOR|>
    return value

def average_scores(scores: Iterable[float]) -> float:
    vals = list(scores)
    return sum(vals) / len(vals) if vals else 0.0
`,
});

// B13: Blank indented line (1 tab)
addCase({
  id: "B13",
  category: "B",
  lang: "go",
  title: "Blank indented line (1 tab) no double-tab",
  filename: "b13_blank_1tab.go",
  indentStyle: "tab",
  strictTabOnly: true,
  codeWithCursor: `package mathutil

import "errors"

func Clamp(val, low, high int) (int, error) {
\tif low > high {
\t\treturn 0, errors.New("low must not exceed high")
\t}
\t<|TEST_CURSOR|>
\treturn val, nil
}

func Abs(n int) int {
\tif n < 0 {
\t\treturn -n
\t}
\treturn n
}
`,
});

// B14: Blank indented line (2 tabs)
addCase({
  id: "B14",
  category: "B",
  lang: "go",
  title: "Blank indented line (2 tabs) no double-indentation",
  filename: "b14_blank_2tab.go",
  indentStyle: "tab",
  strictTabOnly: true,
  codeWithCursor: `package router

import (
\t"net/http"
\t"strings"
)

func ExtractBearer(r *http.Request) (string, bool) {
\tauth := strings.TrimSpace(r.Header.Get("Authorization"))
\tif strings.HasPrefix(auth, "Bearer ") {
\t\t<|TEST_CURSOR|>
\t}
\treturn "", false
}

func IsJSONRequest(r *http.Request) bool {
\treturn strings.Contains(r.Header.Get("Content-Type"), "application/json")
}
`,
});

// B15: Windows CRLF (\r\n) Python realistic file - blank 4-space indented line
addCase({
  id: "B15",
  category: "B",
  lang: "python",
  title: "Windows CRLF (\\r\\n) Python blank 4-space indented line",
  filename: "b15_crlf.py",
  eol: "\r\n",
  codeWithCursor: `import hashlib
from dataclasses import dataclass
from typing import Optional

@dataclass
class ApiToken:
    token_id: str
    secret_hash: str
    revoked: bool = False

def hash_secret(secret: str) -> str:
    return hashlib.sha256(secret.encode("utf-8")).hexdigest()

def verify_token(record: Optional[ApiToken], raw_secret: str) -> bool:
    if record is None or record.revoked:
        return False
    <|TEST_CURSOR|>
    return candidate_hash == record.secret_hash
`,
});

// B16: Windows CRLF (\r\n) TypeScript realistic file - line-end after {
addCase({
  id: "B16",
  category: "B",
  lang: "typescript",
  title: "Windows CRLF (\\r\\n) TypeScript line-end after {",
  filename: "b16_crlf.ts",
  eol: "\r\n",
  codeWithCursor: `export interface RetryConfig {
  maxAttempts: number;
  delayMs: number;
}

export async function retryAsync<T>(
  fn: () => Promise<T>,
  cfg: RetryConfig
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= cfg.maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {<|TEST_CURSOR|>
    }
  }
  throw lastError;
}
`,
});

// B17: Chinese UTF-8 strings & comments
addCase({
  id: "B17",
  category: "B",
  lang: "python",
  title: "Chinese UTF-8 comments and error strings",
  filename: "b17_chinese_utf8.py",
  codeWithCursor: `from dataclasses import dataclass
from typing import Optional

@dataclass
class PaymentRequest:
    order_no: str
    amount_fen: int
    channel: str
    user_id: Optional[str] = None

def validate_payment_request(req: PaymentRequest) -> tuple[bool, str]:
    """校验支付请求参数并返回 (是否合法, 中文错误提示)。"""
    if not req.order_no.strip():
        return False, "订单号不能为空"
    if req.amount_fen <= 0:
        return False, "支付金额必须大于 0 分"
    if req.channel not in ("wechat", "alipay", "unionpay"):
        <|TEST_CURSOR|>
    if not req.user_id:
        return False, "用户未登录，请先完成身份认证"
    return True, "校验通过"
`,
});

// B18: Deeply nested 4-level indentation (16 spaces)
addCase({
  id: "B18",
  category: "B",
  lang: "python",
  title: "Deeply nested 4-level indentation (16 spaces)",
  filename: "b18_deep_nest.py",
  codeWithCursor: `from typing import Dict, List

class InventoryAllocator:
    def __init__(self, warehouses: Dict[str, Dict[str, int]]) -> None:
        self.warehouses = warehouses

    def reserve(self, orders: List[Dict[str, int]]) -> Dict[str, List[str]]:
        allocated: Dict[str, List[str]] = {}
        for order in orders:
            sku = order["sku"]
            needed = order["qty"]
            for wh_id, stock_map in self.warehouses.items():
                if stock_map.get(sku, 0) >= needed:
                    <|TEST_CURSOR|>
                    break
        return allocated
`,
});

// B19: Bracket-heavy structure
addCase({
  id: "B19",
  category: "B",
  lang: "typescript",
  title: "Bracket-heavy nested pipeline config structure",
  filename: "b19_brackets.ts",
  codeWithCursor: `export interface PipelineRule {
  name: string;
  match: { headers: Record<string, string[]>; paths: string[] };
  transform: (input: Record<string, unknown>) => Record<string, unknown>;
}

export function createDefaultRules(): PipelineRule[] {
  return [
    {
      name: "normalize-auth",
      match: {
        headers: { authorization: ["Bearer", "Token"] },
        paths: ["/api/v1/orders", "/api/v1/users"],
      },
      transform: (input) => ({
        ...input,
        normalized: true,
        <|TEST_CURSOR|>
      }),
    },
  ];
}
`,
});

// B20: 150+ line large file testing scope chain & outline header (whole-file mode)
addCase({
  id: "B20",
  category: "B",
  lang: "python",
  title: "155-line large Python file testing scope chain and outline header",
  filename: "b20_large_scope.py",
  codeWithCursor: (() => {
    const helperFuncs = [];
    for (let i = 1; i <= 16; i++) {
      helperFuncs.push(
        `def helper_step_${i}(value: float, weight: float = 1.${i}) -> float:\n` +
        `    \"\"\"Helper step ${i} for pipeline normalization.\"\"\"\n` +
        `    if value < 0:\n` +
        `        return 0.0\n` +
        `    adjusted = value * weight\n` +
        `    return round(adjusted, 4)\n`
      );
    }
    return `import logging
from dataclasses import dataclass
from typing import Dict, List, Optional

logger = logging.getLogger(__name__)

${helperFuncs.join("\n")}
@dataclass
class OrderRecord:
    order_id: str
    customer_id: str
    gross_amount: float
    refunded: bool = False

class OrderProcessor:
    def __init__(self, tax_rate: float = 0.07) -> None:
        self.tax_rate = tax_rate
        self._processed: Dict[str, float] = {}

    def validate_order(self, order: OrderRecord) -> None:
        if not order.order_id:
            raise ValueError("Missing order_id")
        if order.gross_amount < 0:
            raise ValueError("Negative gross_amount")

    async def process_refund(self, order: OrderRecord, reason: str) -> Optional[float]:
        self.validate_order(order)
        if order.refunded:
            logger.info("Order %s already refunded (%s)", order.order_id, reason)
            return None
        base_fee = helper_step_1(order.gross_amount)
        <|TEST_CURSOR|>
        self._processed[order.order_id] = net_refund
        return net_refund

    def summary(self) -> List[str]:
        return sorted(self._processed.keys())
`;
  })(),
  checkFn: ({ callsSlice }) => {
    const fails = [];
    const req = callsSlice[callsSlice.length - 1]?.requestBody;
    const promptText = req?.messages?.[1]?.content || req?.prompt || "";
    if (!promptText.includes("# 作用域: class OrderProcessor: > async def process_refund")) {
      fails.push(`MISSING_SCOPE_CHAIN: expected '# 作用域: class OrderProcessor: > async def process_refund' in prompt`);
    }
    if (!promptText.includes("# 符号:") || !promptText.includes("class OrderProcessor") || !promptText.includes("def helper_step_1")) {
      fails.push(`MISSING_OUTLINE_HEADER: expected '# 符号:' with class/def signatures in prompt`);
    }
    return fails;
  },
});

// B21: 165+ line truncated large file (wholeFileMaxChars=0, maxPrefixChars=2000) testing scope chain & outline survival
addCase({
  id: "B21",
  category: "B",
  lang: "python",
  title: "165-line truncated large file (wholeFileMaxChars=0) testing scope chain survival",
  filename: "b21_truncated_scope.py",
  settingsOverride: { wholeFileMaxChars: 0, maxPrefixChars: 2000, maxSuffixChars: 1000 },
  codeWithCursor: (() => {
    const topHelpers = [];
    for (let i = 1; i <= 14; i++) {
      topHelpers.push(
        `def utility_calc_${i}(x: int, factor: int = ${i}) -> int:\n` +
        `    total = x * factor\n` +
        `    return total + ${i}\n`
      );
    }
    const longMethodBody = [];
    for (let j = 1; j <= 35; j++) {
      longMethodBody.push(
        `        step_${j} = utility_calc_${(j % 14) + 1}(raw_score + ${j})\n` +
        `        accumulator += step_${j} * 0.01\n`
      );
    }
    return `import math
from typing import List

${topHelpers.join("\n")}
class RiskScorer:
    def __init__(self, threshold: float = 0.75) -> None:
        self.threshold = threshold

    def evaluate_profile(self, customer_id: str, raw_score: int, flags: List[str]) -> float:
        accumulator = float(raw_score)
${longMethodBody.join("")}        if "vip" in flags:
            <|TEST_CURSOR|>
        return min(1.0, max(0.0, accumulator / 100.0))
`;
  })(),
  checkFn: ({ callsSlice }) => {
    const fails = [];
    const req = callsSlice[callsSlice.length - 1]?.requestBody;
    const promptText = req?.messages?.[1]?.content || req?.prompt || "";
    if (!promptText.includes("# 作用域: class RiskScorer: > def evaluate_profile")) {
      fails.push(`MISSING_SCOPE_CHAIN_ON_TRUNCATE: expected scope chain in truncated prompt`);
    }
    if (!promptText.includes("# 符号:") || !promptText.includes("class RiskScorer")) {
      fails.push(`MISSING_OUTLINE_ON_TRUNCATE: expected outline header in truncated prompt`);
    }
    return fails;
  },
});

// ══════════════════════════════════════════════════════════════════════
// CATEGORY C: Full Feature Paths Live (14 cases)
// ══════════════════════════════════════════════════════════════════════

// C01: commentToCode - Python # English comment (indented 4 spaces)
addCase({
  id: "C01",
  category: "C",
  lang: "python",
  title: "commentToCode: Python # English comment on indented line",
  filename: "c01_c2c_en.py",
  codeWithCursor: `import re
from typing import Optional

EMAIL_PATTERN = re.compile(r"^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$")

def validate_and_normalize_email(raw_email: Optional[str]) -> str:
    if raw_email is None:
        raise ValueError("Email cannot be None")
    cleaned = raw_email.strip().lower()
    # Validate cleaned against EMAIL_PATTERN and raise ValueError if invalid, otherwise return cleaned
    <|TEST_CURSOR|>

def is_corporate_domain(email: str, domain: str) -> bool:
    return email.endswith("@" + domain.lower())
`,
  checkFn: ({ insertText, callsSlice }) => {
    const fails = [];
    const lastReq = callsSlice[callsSlice.length - 1]?.requestBody;
    const sysMsg = lastReq?.messages?.[0]?.content || "";
    if (!sysMsg.includes("代码生成器")) {
      fails.push(`NOT_ROUTED_TO_COMMENT_TO_CODE: expected chat system prompt '代码生成器', got ${JSON.stringify(sysMsg.slice(0, 60))}`);
    }
    if (isCommentOnlyText(insertText, "python")) {
      fails.push(`COMMENT_ONLY_OUTPUT: expected implementation code, got ${JSON.stringify(insertText)}`);
    }
    return fails;
  },
});

// C02: commentToCode - Python # Chinese comment (indented 4 spaces)
addCase({
  id: "C02",
  category: "C",
  lang: "python",
  title: "commentToCode: Python # Chinese comment on indented line",
  filename: "c02_c2c_cn.py",
  codeWithCursor: `from dataclasses import dataclass
from typing import List

@dataclass
class OrderItem:
    sku: str
    amount: float
    refunded: bool

class OrderStatsService:
    def __init__(self, currency: str = "CNY") -> None:
        self.currency = currency

    def total_valid_amount(self, items: List[OrderItem]) -> float:
        # 遍历 items，过滤掉 refunded 为 True 的订单项，累加 amount 并四舍五入保留两位小数返回
        <|TEST_CURSOR|>

    def count_refunded(self, items: List[OrderItem]) -> int:
        return sum(1 for item in items if item.refunded)
`,
  checkFn: ({ insertText, callsSlice }) => {
    const fails = [];
    const lastReq = callsSlice[callsSlice.length - 1]?.requestBody;
    const sysMsg = lastReq?.messages?.[0]?.content || "";
    if (!sysMsg.includes("代码生成器")) {
      fails.push(`NOT_ROUTED_TO_COMMENT_TO_CODE: expected chat system prompt '代码生成器', got ${JSON.stringify(sysMsg.slice(0, 60))}`);
    }
    if (isCommentOnlyText(insertText, "python")) {
      fails.push(`COMMENT_ONLY_OUTPUT: expected implementation code, got ${JSON.stringify(insertText)}`);
    }
    return fails;
  },
});

// C03: commentToCode - Python # Chinese comment at col 0 inside function
addCase({
  id: "C03",
  category: "C",
  lang: "python",
  title: "commentToCode: Python # Chinese comment with cursor at col 0 inside function",
  filename: "c03_c2c_col0.py",
  minCol0Indent: 4,
  codeWithCursor: `from typing import Dict, List

def group_scores_by_class(records: List[Dict[str, object]]) -> Dict[str, List[int]]:
    grouped: Dict[str, List[int]] = {}
    # 按记录中的 class_name 分组，将每条记录的 score 追加到对应列表并返回 grouped
<|TEST_CURSOR|>
`,
  checkFn: ({ insertText, callsSlice }) => {
    const fails = [];
    const lastReq = callsSlice[callsSlice.length - 1]?.requestBody;
    const sysMsg = lastReq?.messages?.[0]?.content || "";
    if (!sysMsg.includes("代码生成器")) {
      fails.push(`NOT_ROUTED_TO_COMMENT_TO_CODE: expected chat system prompt`);
    }
    if (isCommentOnlyText(insertText, "python")) {
      fails.push(`COMMENT_ONLY_OUTPUT: expected implementation code`);
    }
    return fails;
  },
});

// C04: commentToCode - JavaScript // English comment
addCase({
  id: "C04",
  category: "C",
  lang: "javascript",
  title: "commentToCode: JavaScript // English comment",
  filename: "c04_c2c_js.js",
  codeWithCursor: `function createDebouncedSearch(searchFn, delayMs = 300) {
  let timerId = null;

  // Return a debounced wrapper function that clears any pending timerId and schedules searchFn(...args) after delayMs
  <|TEST_CURSOR|>
}

function formatQuery(raw) {
  return String(raw || "").trim().toLowerCase();
}

module.exports = { createDebouncedSearch, formatQuery };
`,
  checkFn: ({ insertText, callsSlice }) => {
    const fails = [];
    const lastReq = callsSlice[callsSlice.length - 1]?.requestBody;
    const sysMsg = lastReq?.messages?.[0]?.content || "";
    if (!sysMsg.includes("代码生成器")) {
      fails.push(
        `COMMENT_TO_CODE_JS_SLASH_SLASH_NOT_ROUTED: JS '//' comment fell back to FIM instead of requestCommentToCode (systemMsg=${JSON.stringify(sysMsg.slice(0, 60))})`
      );
    }
    if (isCommentOnlyText(insertText, "javascript")) {
      fails.push(`COMMENT_ONLY_OUTPUT: expected implementation code, got ${JSON.stringify(insertText)}`);
    }
    return fails;
  },
});

// C05: commentToCode - TypeScript // Chinese comment
addCase({
  id: "C05",
  category: "C",
  lang: "typescript",
  title: "commentToCode: TypeScript // Chinese comment",
  filename: "c05_c2c_ts_cn.ts",
  codeWithCursor: `export interface UserActivity {
  id: string;
  email: string;
  lastActiveAt: number;
  isSuspended: boolean;
}

export function getActiveUserEmails(users: UserActivity[], nowMs: number): string[] {
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  // 过滤出未停用且最近 7 天内活跃的用户，按 lastActiveAt 降序排列并返回 email 字符串数组
  <|TEST_CURSOR|>
}
`,
  checkFn: ({ insertText, callsSlice }) => {
    const fails = [];
    const lastReq = callsSlice[callsSlice.length - 1]?.requestBody;
    const sysMsg = lastReq?.messages?.[0]?.content || "";
    if (!sysMsg.includes("代码生成器")) {
      fails.push(
        `COMMENT_TO_CODE_TS_SLASH_SLASH_NOT_ROUTED: TS '//' comment fell back to FIM instead of requestCommentToCode (systemMsg=${JSON.stringify(sysMsg.slice(0, 60))})`
      );
    }
    if (isCommentOnlyText(insertText, "typescript")) {
      fails.push(`COMMENT_ONLY_OUTPUT: expected implementation code, got ${JSON.stringify(insertText)}`);
    }
    return fails;
  },
});

// C06: nextEdit - Bug-fix scenario (custom runner)
addCase({
  id: "C06",
  category: "C",
  lang: "python",
  title: "nextEdit: Python real bug-fix (off-by-one / wrong operator)",
  filename: "c06_nextedit_bug.py",
  customRun: async (tc, ctx) => {
    const docText = `from typing import List

def calculate_discount_price(price: float, discount_percent: float) -> float:
    """Apply percentage discount (e.g., 20 means 20% off -> pay 80%)."""
    if price < 0:
        raise ValueError("price must be non-negative")
    if discount_percent <= 0:
        return price
    # BUG: multiplies by (1 + rate) instead of (1 - rate), inflating the price!
    final_price = price * (1 + discount_percent / 100.0)
    return round(final_price, 2)

def batch_discount(prices: List[float], discount_percent: float) -> List[float]:
    return [calculate_discount_price(p, discount_percent) for p in prices]
`;
    const doc = new FakeDocument(docText, "python", tc.filename);
    // Simulate recent edit on the buggy line (line 9: 0-indexed)
    for (const fn of docListeners) {
      fn({
        document: doc,
        contentChanges: [
          {
            text: "    final_price = price * (1 + discount_percent / 100.0)",
            range: { start: new Position(9, 0), end: new Position(9, 55) },
          },
        ],
      });
    }
    mockVscode.window.activeTextEditor = {
      document: doc,
      selection: new Selection(new Position(10, 4), new Position(10, 4)),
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
    const items = await capturedProvider.provideInlineCompletionItems(
      doc,
      activePos,
      autoTrigger,
      makeCancelToken()
    );

    if (!items || items.length === 0) {
      failures.push(`NEXT_EDIT_NO_ITEM: statusBar=${JSON.stringify(statusBarText)}, raw=${JSON.stringify(callsSlice[0]?.rawContent)}`);
      return { failures, items, doc, pos: activePos, callsSlice, splicedInfo: null };
    }

    const item = items[0];
    const insertText = String(item.insertText || "");
    for (const leak of detectLeaks(insertText)) failures.push(leak);
    if (!item.range) {
      failures.push(`NEXT_EDIT_MISSING_RANGE: expected range replacement`);
    }
    if (!insertText.includes("1 - discount_percent") && !insertText.includes("100 - discount_percent") && !insertText.includes("- discount_percent")) {
      failures.push(`NEXT_EDIT_DID_NOT_FIX_BUG: insertText=${JSON.stringify(insertText)}`);
    }
    const splicedInfo = simulateSplice(doc, activePos, item);
    return { failures, items, doc, pos: activePos, callsSlice, splicedInfo };
  },
});

// C07: nextEdit - Refactoring scenario (parameter rename propagation)
addCase({
  id: "C07",
  category: "C",
  lang: "typescript",
  title: "nextEdit: TypeScript refactoring (propagating renamed parameter userId -> accountId)",
  filename: "c07_nextedit_refactor.ts",
  customRun: async (tc) => {
    const docText = `export interface OrderSummary {
  id: string;
  accountId: string;
  totalCents: number;
}

export async function fetchAccountOrders(
  repo: { findByAccount: (id: string) => Promise<OrderSummary[]> },
  accountId: string
): Promise<OrderSummary[]> {
  if (!accountId.trim()) {
    throw new Error("accountId is required");
  }
  const rows = await repo.findByAccount(userId);
  return rows.filter((row) => row.totalCents > 0);
}
`;
    const doc = new FakeDocument(docText, "typescript", tc.filename);
    // Simulate recent edit renaming userId -> accountId in signature & guard
    for (const fn of docListeners) {
      fn({
        document: doc,
        contentChanges: [
          { text: "  accountId: string", range: { start: new Position(8, 0), end: new Position(8, 19) } },
          { text: "  if (!accountId.trim()) {", range: { start: new Position(10, 0), end: new Position(10, 26) } },
        ],
      });
    }
    mockVscode.window.activeTextEditor = {
      document: doc,
      selection: new Selection(new Position(11, 4), new Position(11, 4)),
      revealRange() {},
    };
    statusBarText = "";
    const callStart = httpCalls.length;
    await commandHandlers["dsAutocomplete.nextEdit"]();
    const callsSlice = httpCalls.slice(callStart);
    const failures = [];
    if (callsSlice.length !== 1) failures.push(`EXPECTED_1_HTTP_CALL: got ${callsSlice.length}`);

    const activePos = mockVscode.window.activeTextEditor.selection.active;
    const items = await capturedProvider.provideInlineCompletionItems(
      doc,
      activePos,
      autoTrigger,
      makeCancelToken()
    );

    if (!items || items.length === 0) {
      failures.push(`NEXT_EDIT_NO_ITEM: statusBar=${JSON.stringify(statusBarText)}, raw=${JSON.stringify(callsSlice[0]?.rawContent)}`);
      return { failures, items, doc, pos: activePos, callsSlice, splicedInfo: null };
    }

    const item = items[0];
    const insertText = String(item.insertText || "");
    for (const leak of detectLeaks(insertText)) failures.push(leak);
    if (!item.range) failures.push(`NEXT_EDIT_MISSING_RANGE`);
    const splicedInfo = simulateSplice(doc, activePos, item);
    if (!splicedInfo.spliced.includes("findByAccount(accountId)")) {
      failures.push(`REFACTOR_INCOMPLETE: expected findByAccount(accountId) in spliced file, got insertText=${JSON.stringify(insertText)}`);
    }
    return { failures, items, doc, pos: activePos, callsSlice, splicedInfo };
  },
});

// C08: nextEdit - Deletion scenario (dead debug/garbage line cleanup)
addCase({
  id: "C08",
  category: "C",
  lang: "python",
  title: "nextEdit: Python deletion prediction of dead debug/garbage line",
  filename: "c08_nextedit_delete.py",
  customRun: async (tc) => {
    const docText = `import logging

logger = logging.getLogger(__name__)

def authenticate_user(username: str, password_hash: str) -> bool:
    if not username or not password_hash:
        return False
    ewyuqwweh_accidental_junk_line
    logger.info("Authenticating user %s", username)
    return len(password_hash) == 64
`;
    const doc = new FakeDocument(docText, "python", tc.filename);
    for (const fn of docListeners) {
      fn({
        document: doc,
        contentChanges: [
          { text: "    logger.info(\"Authenticating user %s\", username)", range: { start: new Position(8, 0), end: new Position(8, 49) } },
        ],
      });
    }
    mockVscode.window.activeTextEditor = {
      document: doc,
      selection: new Selection(new Position(9, 4), new Position(9, 4)),
      revealRange() {},
    };
    infoMsgChoice = "删除";
    appliedEdit = null;
    statusBarText = "";
    const callStart = httpCalls.length;
    await commandHandlers["dsAutocomplete.nextEdit"]();
    const callsSlice = httpCalls.slice(callStart);
    infoMsgChoice = null;

    const failures = [];
    if (callsSlice.length !== 1) failures.push(`EXPECTED_1_HTTP_CALL: got ${callsSlice.length}`);

    if (!appliedEdit || !appliedEdit.deleted) {
      // Check if model replaced it instead of empty new or failed to delete
      failures.push(
        `NEXT_EDIT_DELETE_NOT_APPLIED: appliedEdit=${JSON.stringify(appliedEdit)}, statusBar=${JSON.stringify(statusBarText)}, raw=${JSON.stringify(callsSlice[0]?.rawContent)}`
      );
      return { failures, items: [], doc, pos: new Position(7, 4), callsSlice, splicedInfo: null };
    }

    const [, delRange] = appliedEdit.deleted;
    const full = doc.getText();
    const startOff = doc.offsetAt(delRange.start);
    const endOff = doc.offsetAt(delRange.end);
    const spliced = full.slice(0, startOff) + full.slice(endOff);
    if (spliced.includes("ewyuqwweh_accidental_junk_line")) {
      failures.push(`DELETE_FAILED: garbage line still present in spliced doc`);
    }
    if (spliced.includes("return False\n\n    logger.info")) {
      failures.push(`DELETE_LEFT_BLANK_LINE: expected newline consumption on full-line deletion`);
    }
    return {
      failures,
      items: [{ insertText: "<DELETED>", range: delRange }],
      doc,
      pos: delRange.start,
      callsSlice,
      splicedInfo: { spliced, startOff, endOff, insertText: "" },
    };
  },
});

// C09: multiLine: false - Python
addCase({
  id: "C09",
  category: "C",
  lang: "python",
  title: "multiLine: false — Python expression completion",
  filename: "c09_single_py.py",
  multiLine: false,
  settingsOverride: { multiLine: false },
  codeWithCursor: `from typing import List

def weighted_average(values: List[float], weights: List[float]) -> float:
    if len(values) != len(weights) or not values:
        raise ValueError("Mismatched or empty inputs")
    total_weight = sum(weights)
    if total_weight == 0:
        return 0.0
    weighted_sum = sum(v * w for v, w in zip(values, weights))
    return weighted_sum / <|TEST_CURSOR|>

def normalize_weights(weights: List[float]) -> List[float]:
    s = sum(weights)
    return [w / s for w in weights] if s else []
`,
});

// C10: multiLine: false - TypeScript
addCase({
  id: "C10",
  category: "C",
  lang: "typescript",
  title: "multiLine: false — TypeScript expression completion",
  filename: "c10_single_ts.ts",
  multiLine: false,
  settingsOverride: { multiLine: false },
  codeWithCursor: `export interface Product {
  id: string;
  name: string;
  priceCents: number;
  inStock: boolean;
}

export function findCheapestInStock(products: readonly Product[]): Product | undefined {
  const available = products.filter((p) => p.inStock);
  if (available.length === 0) return undefined;
  return available.reduce((best, cur) => (cur.priceCents < best.priceCents ? <|TEST_CURSOR|>
}
`,
});

// C11: multiLine: false - Go
addCase({
  id: "C11",
  category: "C",
  lang: "go",
  title: "multiLine: false — Go expression completion",
  filename: "c11_single_go.go",
  indentStyle: "tab",
  multiLine: false,
  settingsOverride: { multiLine: false },
  codeWithCursor: `package formatutil

import "fmt"

type User struct {
\tID    string
\tEmail string
}

func FormatUserLabel(u User) string {
\tif u.Email == "" {
\t\treturn fmt.Sprintf("user:%s", u.ID)
\t}
\treturn fmt.Sprintf("%s <%s>", u.ID, <|TEST_CURSOR|>
}
`,
});

// C12: multiLine: false - Python line-end after :
addCase({
  id: "C12",
  category: "C",
  lang: "python",
  title: "multiLine: false — Python line-end after :",
  filename: "c12_single_colon.py",
  multiLine: false,
  expectNonEmpty: false, // single-line mode drops an indented next-line body glued at line end
  settingsOverride: { multiLine: false },
  codeWithCursor: `def clamp_int(val: int, lo: int, hi: int) -> int:
    if val < lo:<|TEST_CURSOR|>
    if val > hi:
        return hi
    return val
`,
});

// C13: Rapid typing burst + coalescing (custom runner)
addCase({
  id: "C13",
  category: "C",
  lang: "python",
  title: "Rapid typing burst (5 keystrokes @ 20ms) coalesces to 1 live HTTP call",
  filename: "c13_burst.py",
  customRun: async (tc) => {
    resetSettings({ debounceMs: 140 });
    const basePrefix = `from typing import List

def find_max_delta(nums: List[int]) -> int:
    if len(nums) < 2:
        return 0
    best = 0
    for i in range(1, len(nums)):
        delta = nums[i] - nums[i - 1]
        if delta > best:
            best = delta
    `;
    const suffix = `\n\ndef is_monotonic(nums: List[int]) -> bool:\n    return all(nums[i] >= nums[i - 1] for i in range(1, len(nums)))\n`;
    const typedSteps = ["r", "re", "ret", "retu", "return "];
    const callStart = httpCalls.length;
    const promises = [];
    let finalDoc = null;
    let finalPos = null;

    for (let i = 0; i < typedSteps.length; i++) {
      const text = basePrefix + typedSteps[i] + suffix;
      const doc = new FakeDocument(text, "python", tc.filename);
      const pos = doc.positionAt((basePrefix + typedSteps[i]).length);
      finalDoc = doc;
      finalPos = pos;
      promises.push(
        capturedProvider.provideInlineCompletionItems(
          doc,
          pos,
          autoTrigger,
          makeCancelToken()
        )
      );
      if (i < typedSteps.length - 1) await sleep(20);
    }

    const allResults = await Promise.all(promises);
    const callsSlice = httpCalls.slice(callStart);
    const failures = [];

    for (let i = 0; i < allResults.length - 1; i++) {
      if (allResults[i].length !== 0) {
        failures.push(`BURST_EARLY_PROMISE_${i}_NOT_EMPTY: got ${allResults[i].length} items`);
      }
    }
    if (callsSlice.length !== 1) {
      failures.push(`BURST_COALESCE_FAILED: expected 1 live HTTP call, got ${callsSlice.length}`);
    }
    const items = allResults[allResults.length - 1];
    const inv = checkStrictInvariants(tc, finalDoc, finalPos, items, callsSlice);
    failures.push(...inv.failures);
    return { failures, items, doc: finalDoc, pos: finalPos, callsSlice, splicedInfo: inv.splicedInfo };
  },
});

// C14: Mid-flight cancellation + recovery (custom runner)
addCase({
  id: "C14",
  category: "C",
  lang: "typescript",
  title: "Mid-flight cancellation during live HTTP stream + immediate recovery",
  filename: "c14_cancel_recover.ts",
  customRun: async (tc) => {
    resetSettings({ debounceMs: 80 });
    const doc1Text = `export interface MetricPoint {
  ts: number;
  value: number;
}

export function movingAverage(points: MetricPoint[], windowSize: number): number[] {
  if (windowSize <= 0) throw new Error("windowSize must be > 0");
  const out: number[] = [];
  for (let i = 0; i < points.length; i++) {
    <|TEST_CURSOR|>
  }
  return out;
}
`;
    const parsed1 = parseCursorDoc(doc1Text, "typescript", "c14_cancel_1.ts");
    const token1 = makeCancelToken();
    const callStart = httpCalls.length;
    const p1 = capturedProvider.provideInlineCompletionItems(
      parsed1.doc,
      parsed1.pos,
      autoTrigger,
      token1
    );

    // Wait until live HTTP request #1 is actually in flight on socket (max 2s)
    const waitStart = Date.now();
    while (httpCalls.length === callStart && Date.now() - waitStart < 2000) {
      await sleep(15);
    }
    // Cancel mid-flight!
    token1.cancel();
    const res1 = await p1;

    // Immediately fire recovery request on updated document
    await sleep(30);
    const doc2Text = `export interface MetricPoint {
  ts: number;
  value: number;
}

export function movingAverage(points: MetricPoint[], windowSize: number): number[] {
  if (windowSize <= 0) throw new Error("windowSize must be > 0");
  const out: number[] = [];
  let rollingSum = 0;
  for (let i = 0; i < points.length; i++) {
    rollingSum += points[i].value;
    <|TEST_CURSOR|>
  }
  return out;
}
`;
    const parsed2 = parseCursorDoc(doc2Text, "typescript", "c14_recover_2.ts");
    const callStart2 = httpCalls.length;
    const res2 = await capturedProvider.provideInlineCompletionItems(
      parsed2.doc,
      parsed2.pos,
      autoTrigger,
      makeCancelToken()
    );
    const callsSlice = httpCalls.slice(callStart2);
    const failures = [];
    if (!Array.isArray(res1) || res1.length !== 0) {
      failures.push(`CANCELLED_REQUEST_NOT_EMPTY: expected [], got ${JSON.stringify(res1)}`);
    }
    if (callsSlice.length < 1) {
      failures.push(`RECOVERY_DID_NOT_FIRE_HTTP`);
    }
    const inv = checkStrictInvariants(tc, parsed2.doc, parsed2.pos, res2, callsSlice);
    failures.push(...inv.failures);
    return { failures, items: res2, doc: parsed2.doc, pos: parsed2.pos, callsSlice, splicedInfo: inv.splicedInfo };
  },
});

// ══════════════════════════════════════════════════════════════════════
// CATEGORY D: Repeatability Soak (6 highest-risk cases x 3 rounds = 18 calls)
// Note: prefixes kept < 1400 chars so per-round filename in header creates
// a distinct cacheKey -> guarantees 18 genuine live LLM calls (verified via httpDelta === 1).
// ══════════════════════════════════════════════════════════════════════

const SOAK_TEMPLATES = [
  {
    baseId: "D01",
    lang: "python",
    title: "Soak: Python line-end after : with suffix",
    ext: "py",
    codeWithCursor: `from typing import List

class Record:
    def __init__(self, id: str, active: bool) -> None:
        self.id = id
        self.active = active

def filter_active_ids(records: List[Record]) -> List[str]:<|TEST_CURSOR|>

def count_inactive(records: List[Record]) -> int:
    return sum(1 for r in records if not r.active)
`,
  },
  {
    baseId: "D02",
    lang: "python",
    title: "Soak: Python blank 4-space indented line inside try block",
    ext: "py",
    codeWithCursor: `import json
from pathlib import Path
from typing import Any, Dict

def read_json_safe(path: Path) -> Dict[str, Any]:
    if not path.exists():
        return {}
    try:
        raw = path.read_text(encoding="utf-8")
        <|TEST_CURSOR|>
    except (OSError, json.JSONDecodeError):
        return {}
`,
  },
  {
    baseId: "D03",
    lang: "go",
    title: "Soak: Go \\t\\t double-tab blank indented line",
    ext: "go",
    indentStyle: "tab",
    strictTabOnly: true,
    codeWithCursor: `package filter

type Item struct {
\tID      string
\tEnabled bool
}

func ActiveIDs(items []Item) []string {
\tvar ids []string
\tfor _, it := range items {
\t\tif it.Enabled {
\t\t\t<|TEST_CURSOR|>
\t\t}
\t}
\treturn ids
}
`,
  },
  {
    baseId: "D04",
    lang: "typescript",
    title: "Soak: TypeScript line-end after { in auth check",
    ext: "ts",
    codeWithCursor: `export interface AuthContext {
  userId: string;
  scopes: string[];
}

export function requireAdmin(ctx: AuthContext | null): AuthContext {
  if (!ctx || !ctx.scopes.includes("admin")) {<|TEST_CURSOR|>
  }
  return ctx;
}
`,
  },
  {
    baseId: "D05",
    lang: "python",
    title: "Soak: Windows CRLF (\\r\\n) Python blank 4-space indented line",
    ext: "py",
    eol: "\r\n",
    codeWithCursor: `from typing import Dict

def merge_counts(left: Dict[str, int], right: Dict[str, int]) -> Dict[str, int]:
    merged = dict(left)
    for key, val in right.items():
        <|TEST_CURSOR|>
    return merged
`,
  },
  {
    baseId: "D06",
    lang: "python",
    title: "Soak: commentToCode Python Chinese # comment",
    ext: "py",
    codeWithCursor: `import json
from typing import Any, Dict, List

def parse_active_items(raw_json: str) -> List[Dict[str, Any]]:
    # 解析 raw_json 数组，过滤出 status 字段等于 "active" 的字典项并返回
    <|TEST_CURSOR|>
`,
    checkFn: ({ insertText, callsSlice }) => {
      const fails = [];
      const sysMsg = callsSlice[callsSlice.length - 1]?.requestBody?.messages?.[0]?.content || "";
      if (!sysMsg.includes("代码生成器")) {
        fails.push(`NOT_ROUTED_TO_COMMENT_TO_CODE`);
      }
      if (isCommentOnlyText(insertText, "python")) {
        fails.push(`COMMENT_ONLY_OUTPUT`);
      }
      return fails;
    },
  },
];

for (const tmpl of SOAK_TEMPLATES) {
  for (let round = 1; round <= 3; round++) {
    addCase({
      id: `${tmpl.baseId}_R${round}`,
      category: "D",
      lang: tmpl.lang,
      title: `${tmpl.title} (round ${round}/3)`,
      filename: `soak_${tmpl.baseId.toLowerCase()}_r${round}.${tmpl.ext}`,
      eol: tmpl.eol || "\n",
      indentStyle: tmpl.indentStyle,
      strictTabOnly: tmpl.strictTabOnly,
      codeWithCursor: tmpl.codeWithCursor,
      checkFn: (arg) => {
        const fails = [];
        if (arg.callsSlice.length !== 1) {
          fails.push(`CACHE_HIT_IN_SOAK: expected 1 live HTTP call, got ${arg.callsSlice.length}`);
        }
        if (typeof tmpl.checkFn === "function") {
          fails.push(...tmpl.checkFn(arg));
        }
        return fails;
      },
    });
  }
}

// ── Benchmark Execution & Reporting ──────────────────────────────────
function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(idx, sorted.length - 1))];
}

function summarizeLatencies(msList) {
  if (msList.length === 0) {
    return { count: 0, min: 0, p50: 0, p90: 0, p95: 0, max: 0, mean: 0 };
  }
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
      timer = setTimeout(
        () => reject(new Error(`CASE_TIMEOUT after ${ms}ms (${label})`)),
        ms
      );
    }),
  ]);
}

async function runStandardCase(tc) {
  resetSettings(tc.settingsOverride || {});
  mockVscode.window.activeTextEditor = null;
  const parsed = parseCursorDoc(
    tc.codeWithCursor,
    tc.lang,
    tc.filename,
    tc.eol || "\n"
  );
  const callStart = httpCalls.length;
  const items = await capturedProvider.provideInlineCompletionItems(
    parsed.doc,
    parsed.pos,
    autoTrigger,
    makeCancelToken()
  );
  const callsSlice = httpCalls.slice(callStart);
  const inv = checkStrictInvariants(tc, parsed.doc, parsed.pos, items, callsSlice);
  return {
    failures: inv.failures,
    items,
    doc: parsed.doc,
    pos: parsed.pos,
    callsSlice,
    splicedInfo: inv.splicedInfo,
  };
}

async function main() {
  ext.activate({
    subscriptions: [],
    globalState: { get: () => undefined, update: async () => {} },
  });
  assert(capturedProvider, "extension.js registered inline completion provider");

  let selected = CASES;
  if (filterArg) {
    selected = CASES.filter(
      (c) => c.id.startsWith(filterArg) || c.category === filterArg
    );
  } else if (smokeMode) {
    const smokeIds = new Set([
      "A01", "A23", "B03", "B12", "B15", "C01", "C04", "C06", "C08", "C13", "C14", "D01_R1",
    ]);
    selected = CASES.filter((c) => smokeIds.has(c.id));
  }

  console.log(
    `=== DS Autocomplete Live Production Benchmark ===\n` +
    `Endpoint : ${DEFAULT_SETTINGS.apiBase}\n` +
    `Model    : ${DEFAULT_SETTINGS.model}\n` +
    `Cases    : ${selected.length} (total corpus: ${CASES.length})\n`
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
    const passed = outcome.failures.length === 0;
    const itemText = outcome.items?.[0]?.insertText
      ? String(outcome.items[0].insertText)
      : "";
    const preview = itemText.replace(/\r/g, "\\r").replace(/\n/g, "\\n").slice(0, 52);

    results.push({
      id: tc.id,
      category: tc.category,
      lang: tc.lang,
      title: tc.title,
      passed,
      elapsedMs,
      httpCallsCount: outcome.callsSlice.length,
      failures: outcome.failures,
      rawOutputs: outcome.callsSlice.map((c) => c.rawContent),
      httpErrors: outcome.callsSlice.map((c) => c.error).filter(Boolean),
      insertText: itemText,
      itemRange: outcome.items?.[0]?.range || null,
      spliced: outcome.splicedInfo?.spliced || null,
      cursorLine: outcome.pos ? outcome.pos.line : 0,
    });

    const tag = passed ? "PASS" : "FAIL";
    const errSuffix = passed ? "" : ` -> ${outcome.failures[0]}`;
    console.log(
      `[${String(i + 1).padStart(2, "0")}/${selected.length}] ${tag} ${tc.id.padEnd(7)} ` +
      `${String(elapsedMs).padStart(5)}ms  http=${outcome.callsSlice.length}  ` +
      `[${tc.lang}] ${tc.title} | ${JSON.stringify(preview)}${errSuffix}`
    );
  }

  // ── Scorecard Summary ──────────────────────────────────────────────
  const cats = ["A", "B", "C", "D"];
  const catNames = {
    A: "Multi-Language Deep Files",
    B: "Tricky Cursor & Formatting Edge Cases",
    C: "Full Feature Paths Live",
    D: "Repeatability Soak",
  };

  console.log("\n======================================================================");
  console.log("SCORECARD SUMMARY");
  console.log("======================================================================");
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
    console.log(
      `Category ${cat} (${catNames[cat]}): ` +
      `${passCount}/${subset.length} PASS (${failCount} FAIL) | ` +
      `p50=${lat.p50}ms p95=${lat.p95}ms max=${lat.max}ms mean=${lat.mean}ms`
    );
  }

  const allLat = summarizeLatencies(results.map((r) => r.elapsedMs));
  console.log("----------------------------------------------------------------------");
  console.log(
    `TOTAL: ${totalPass}/${results.length} PASS, ${totalFail} FAIL | ` +
    `Live HTTP calls: ${httpCalls.length} | ` +
    `Latency min=${allLat.min}ms p50=${allLat.p50}ms p90=${allLat.p90}ms p95=${allLat.p95}ms max=${allLat.max}ms mean=${allLat.mean}ms`
  );

  // ── Detailed Failure Diagnostics ───────────────────────────────────
  const failedResults = results.filter((r) => !r.passed);
  if (failedResults.length > 0) {
    console.log("\n======================================================================");
    console.log(`DETAILED FAILURES (${failedResults.length})`);
    console.log("======================================================================");
    for (const f of failedResults) {
      console.log(`\n--- [${f.id}] (${f.category}/${f.lang}) ${f.title} (${f.elapsedMs}ms) ---`);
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
  console.error("BENCHMARK FATAL:", err);
  process.exit(2);
});
