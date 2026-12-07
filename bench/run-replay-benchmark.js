"use strict";

const fs = require("fs");
const path = require("path");
const Module = require("module");

const ROOT = path.resolve(__dirname, "..");
const DEFAULT_CORPUS_PATH = path.join(__dirname, "replay-cases.json");
const CURSOR_MARKER = "<CURSOR>";

// ── Minimal VS Code API Mock ─────────────────────────────────────────────────

const defaultSettings = {
  enabled: true,
  apiKey: "",
  model: "deepseek-v4.1-flash",
  apiBase: "https://api.deepseek.com/beta/completions",
  maxTokens: 80,
  temperature: 0,
  debounceMs: 200,
  requestTimeoutMs: 25000,
  multiLine: true,
  commentToCode: true,
  multiLineMode: "auto",
  replacePartialWord: false,
  triggerOnExplicit: true,
  skipInString: false,
  disabledLanguages: [],
  debug: false,
  maxPrefixChars: 8000,
  maxSuffixChars: 2500,
  stopTokens: [],
  enabledLanguages: ["*"],
  chatThinking: "fast",
  chatMaxTokens: 0,
  chainedTab: false,
  wholeFileMaxChars: 12000,
  selectionHint: true,
};

let currentSettings = { ...defaultSettings };

function resetSettings(overrides = {}) {
  currentSettings = { ...defaultSettings, ...overrides };
}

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
    this.isEmpty =
      this.start.line === this.end.line && this.start.character === this.end.character;
  }
}

class Selection extends Range {
  constructor(anchor, active) {
    super(anchor, active);
    this.anchor = anchor;
    this.active = active;
  }
}

let docSeq = 0;

class FakeDocument {
  constructor(text, languageId = "plaintext", fileName = "Untitled.txt") {
    this.languageId = String(languageId || "plaintext");
    this.eol = text.includes("\r\n") ? "\r\n" : "\n";
    const id = ++docSeq;
    const safeName = path.basename(String(fileName || `Replay${id}.txt`));
    const fsPath = `/replay/${id}/${safeName}`;
    const uriStr = `file://${fsPath}`;
    this.uri = { scheme: "file", fsPath, toString: () => uriStr };
    this.version = 1;
    this.isReadonly = false;
    this._setText(text);
  }

  _setText(text) {
    this.text = String(text || "");
    this._lines = [];
    this._lineStarts = [];
    let pos = 0;
    while (pos <= this.text.length) {
      const nl = this.text.indexOf("\n", pos);
      if (nl === -1) {
        const raw = this.text.slice(pos);
        this._lines.push(raw.endsWith("\r") ? raw.slice(0, -1) : raw);
        this._lineStarts.push(pos);
        break;
      }
      const hasCr = nl > pos && this.text[nl - 1] === "\r";
      this._lines.push(this.text.slice(pos, hasCr ? nl - 1 : nl));
      this._lineStarts.push(pos);
      pos = nl + 1;
    }
    this.lineCount = this._lines.length;
  }

  getText(range) {
    if (!range) return this.text;
    const s = this.offsetAt(range.start);
    const e = this.offsetAt(range.end);
    return this.text.slice(Math.min(s, e), Math.max(s, e));
  }

  offsetAt(pos) {
    const line = Math.max(0, Math.min((pos && pos.line) || 0, this._lines.length - 1));
    const ch = Math.max(0, Math.min((pos && pos.character) || 0, this._lines[line].length));
    return this._lineStarts[line] + ch;
  }

  positionAt(offset) {
    const off = Math.max(0, Math.min(offset || 0, this.text.length));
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
    return { text: line >= 0 && line < this._lines.length ? this._lines[line] : "" };
  }
}

const mockVscode = {
  Position,
  Range,
  Selection,
  EndOfLine: { LF: 1, CRLF: 2 },
  InlineCompletionTriggerKind: { Automatic: 0, Explicit: 1 },
  InlineCompletionItem: class {
    constructor(text, range, command) {
      this.insertText = text;
      this.range = range;
      this.command = command;
    }
  },
  workspace: {
    getConfiguration: () => ({
      get: (k) => currentSettings[k],
      update: async (k, v) => {
        currentSettings[k] = v;
      },
    }),
    get textDocuments() {
      return [];
    },
    fs: {
      isWritableFileSystem: (scheme) =>
        !["output", "git", "debug", "vscode-scm"].includes(String(scheme)),
    },
  },
  window: {
    activeTextEditor: null,
    visibleTextEditors: [],
    createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
  },
  Uri: { parse: (s) => ({ toString: () => s }) },
};

function installVscodeMockAndLoadModules() {
  const origRequire = Module.prototype.require;
  let patched = false;
  try {
    origRequire.call(module, "vscode");
  } catch {
    patched = true;
    Module.prototype.require = function (id) {
      if (id === "vscode") return mockVscode;
      return origRequire.apply(this, arguments);
    };
  }
  try {
    const stateMod = require(path.join(ROOT, "src", "state.js"));
    const contextEngine = require(path.join(ROOT, "src", "contextEngine.js"));
    const lexer = require(path.join(ROOT, "src", "lexer.js"));
    const scopePlanner = require(path.join(ROOT, "src", "scopePlanner.js"));
    const postProcess = require(path.join(ROOT, "src", "postProcess.js"));
    const transport = require(path.join(ROOT, "src", "transport.js"));
    return {
      stateMod,
      contextEngine,
      lexer,
      scopePlanner,
      postProcess,
      transport,
    };
  } finally {
    if (patched) {
      Module.prototype.require = origRequire;
    }
  }
}

const core = installVscodeMockAndLoadModules();

// ── Helpers & Metrics ────────────────────────────────────────────────────────

function normalizeLF(text) {
  const s = String(text || "");
  return s.includes("\r") ? s.replace(/\r\n/g, "\n").replace(/\r/g, "\n") : s;
}

function roundTo(n, decimals) {
  if (typeof n !== "number" || !Number.isFinite(n)) return 0;
  const factor = Math.pow(10, decimals);
  return Math.round(n * factor) / factor;
}

function computePercentile(values, percentile) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1)
  );
  return roundTo(sorted[idx], 3);
}

function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 4);
}

/**
 * Loads and validates the shared replay corpus JSON file.
 */
function loadCorpus(corpusPath = DEFAULT_CORPUS_PATH) {
  const resolved = path.resolve(corpusPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Replay corpus file not found: ${resolved}`);
  }
  const raw = fs.readFileSync(resolved, "utf8");
  const parsed = JSON.parse(raw);
  const cases = Array.isArray(parsed) ? parsed : parsed && parsed.cases;
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new Error(`Replay corpus contains no cases: ${resolved}`);
  }
  return {
    corpusPath: resolved,
    schemaVersion: parsed && !Array.isArray(parsed) && parsed.schemaVersion ? parsed.schemaVersion : 1,
    cases,
  };
}

function parseMarkedDocument(entry) {
  const rawDoc = String(entry.documentText || "");
  const firstIdx = rawDoc.indexOf(CURSOR_MARKER);
  if (firstIdx < 0) {
    throw new Error(`Case ${entry.id}: documentText missing ${CURSOR_MARKER}`);
  }
  const secondIdx = rawDoc.indexOf(CURSOR_MARKER, firstIdx + CURSOR_MARKER.length);
  if (secondIdx >= 0) {
    throw new Error(`Case ${entry.id}: documentText contains multiple ${CURSOR_MARKER} markers`);
  }
  const cleanText = rawDoc.slice(0, firstIdx) + rawDoc.slice(firstIdx + CURSOR_MARKER.length);
  return { cleanText, caretOffset: firstIdx };
}

function resolveModeSettings(rawMode, extraOverrides = {}) {
  const modeNorm = String(rawMode || "auto").trim().toLowerCase();
  const isNever = modeNorm === "never";
  const isAlways = modeNorm === "always" || modeNorm === "block";
  const isLine = modeNorm === "line";
  const multiLine = !isNever;
  const multiLineMode = isNever ? "never" : isAlways ? "always" : isLine ? "line" : "auto";
  return {
    modeNorm,
    multiLine,
    multiLineMode,
    overrides: {
      multiLine,
      multiLineMode,
      commentToCode: true,
      replacePartialWord: false,
      maxPrefixChars: 8000,
      maxSuffixChars: 2500,
      wholeFileMaxChars: 12000,
      maxTokens: 80,
      ...extraOverrides,
    },
  };
}

function evaluateCaseAssertions(entry, cleanText, caretOffset, doc, position, finalText) {
  const assertions = entry.assertions || {};
  const failures = [];
  const normFinal = normalizeLF(finalText);
  const normClean = normalizeLF(cleanText);
  const normCaret = normalizeLF(cleanText.slice(0, caretOffset)).length;
  const lineText = doc.lineAt(position.line).text;
  const lineBeforeCursor = lineText.slice(0, position.character);

  if (assertions.expectEmpty === true && normFinal.trim().length > 0) {
    failures.push(`expectEmpty violated: got ${JSON.stringify(normFinal)}`);
  }
  if (assertions.expectNonEmpty === true && normFinal.trim().length === 0) {
    failures.push("expectNonEmpty violated: output was empty");
  }
  if (Array.isArray(assertions.mustContain)) {
    for (const needle of assertions.mustContain) {
      if (!normFinal.includes(needle)) {
        failures.push(`mustContain missing ${JSON.stringify(needle)} in ${JSON.stringify(normFinal)}`);
      }
    }
  }
  if (Array.isArray(assertions.mustNotContain)) {
    for (const needle of assertions.mustNotContain) {
      if (normFinal.includes(needle)) {
        failures.push(`mustNotContain matched ${JSON.stringify(needle)} in ${JSON.stringify(normFinal)}`);
      }
    }
  }

  let duplicateMainChecked = false;
  let duplicateMainViolation = false;
  if (assertions.forbidDuplicateMain === true) {
    duplicateMainChecked = true;
    duplicateMainViolation = core.scopePlanner.containsEntryPointMainDecl(
      lineBeforeCursor + normFinal,
      entry.languageId
    );
    if (duplicateMainViolation) {
      failures.push("forbidDuplicateMain violated: completion introduced an entry-point main() declaration");
    }
  }

  let braceChecked = false;
  let braceBalanced = null;
  if (assertions.requireBalancedBraces === true) {
    braceChecked = true;
    const spliced = normClean.slice(0, normCaret) + normFinal + normClean.slice(normCaret);
    const scan = core.lexer.scanCodeBrackets(spliced, entry.languageId);
    braceBalanced =
      scan.braceDelta === 0 &&
      scan.minBraceDepth >= 0 &&
      scan.parenDelta === 0 &&
      scan.bracketDelta === 0 &&
      !scan.unterminatedString;
    if (!braceBalanced) {
      failures.push(
        `requireBalancedBraces violated: braceDelta=${scan.braceDelta}, minBraceDepth=${scan.minBraceDepth}, parenDelta=${scan.parenDelta}, bracketDelta=${scan.bracketDelta}, unterminatedString=${scan.unterminatedString}`
      );
    }
  }

  const outputLines = normFinal.length === 0 ? 0 : normFinal.split("\n").length;
  if (typeof assertions.maxLines === "number" && outputLines > assertions.maxLines) {
    failures.push(`maxLines=${assertions.maxLines} violated: got ${outputLines} lines`);
  }

  return {
    passed: failures.length === 0,
    failures,
    duplicateMainChecked,
    duplicateMainViolation,
    braceChecked,
    braceBalanced,
    outputLines,
  };
}

function runCorePipelineForCase(entry, rawCompletionOverride = null, settingOverrides = {}) {
  const { cleanText, caretOffset } = parseMarkedDocument(entry);
  const modeCfg = resolveModeSettings(entry.mode, settingOverrides);

  core.stateMod.resetTransientState();
  core.stateMod.state.stats = core.stateMod.createDefaultStats();
  resetSettings(modeCfg.overrides);

  const doc = new FakeDocument(cleanText, entry.languageId, entry.fileName);
  const position = doc.positionAt(caretOffset);
  const curLine = doc.lineAt(position.line).text;
  const beforeOnLine = curLine.slice(0, position.character);
  const afterOnLine = curLine.slice(position.character);

  const rawCompletion =
    rawCompletionOverride !== null ? rawCompletionOverride : String(entry.mockRawCompletion || "");

  const t0 = process.hrtime.bigint();
  const fim = core.contextEngine.buildFIM(doc, position);
  const braceCtx = core.lexer.analyzeCursorBraceContext(doc, position);
  const isComment = core.contextEngine.isCommentBlock(doc, position);
  const scopePlan = core.scopePlanner.planCompletionScope({
    document: doc,
    position,
    braceCtx,
    isComment,
    mode: modeCfg.modeNorm,
    multiLine: modeCfg.multiLine,
    userMaxTokens: currentSettings.maxTokens,
  });
  const effMultiLine = Boolean(scopePlan.multiLine);
  const cleaned = core.postProcess.cleanCompletion(rawCompletion, effMultiLine);
  let finalText = core.postProcess.postProcessCompletion(cleaned, doc, position, braceCtx, {
    scopePlan,
  });
  if (finalText) {
    finalText = core.postProcess.trimPostProcessedToScope(
      finalText,
      scopePlan,
      doc.languageId,
      beforeOnLine,
      {
        afterOnLine,
        braceCtx,
        document: doc,
        position,
      }
    );
  }
  finalText = normalizeLF(finalText || "");
  const t1 = process.hrtime.bigint();
  const latencyMs = roundTo(Number(t1 - t0) / 1e6, 3);

  return {
    cleanText,
    caretOffset,
    doc,
    position,
    fim,
    braceCtx,
    isComment,
    scopePlan,
    finalText,
    latencyMs,
  };
}

function buildReportSummary(caseResults, modeLabel, corpusPath) {
  const totalCases = caseResults.length;
  const passedCases = caseResults.filter((r) => r.passed).length;
  const failedCases = totalCases - passedCases;
  const passRatePct = totalCases > 0 ? roundTo((passedCases / totalCases) * 100, 2) : 0;

  const dupChecked = caseResults.filter((r) => r.duplicateMainChecked).length;
  const dupViolations = caseResults.filter((r) => r.duplicateMainViolation).length;
  const duplicateMainViolationRatePct =
    dupChecked > 0 ? roundTo((dupViolations / dupChecked) * 100, 2) : 0;

  const braceChecked = caseResults.filter((r) => r.braceChecked).length;
  const bracePassed = caseResults.filter((r) => r.braceChecked && r.braceBalanced === true).length;
  const braceBalancePassRatePct =
    braceChecked > 0 ? roundTo((bracePassed / braceChecked) * 100, 2) : 100;

  const latencies = caseResults.map((r) => r.latencyMs);
  const latencyP50Ms = computePercentile(latencies, 50);
  const latencyP95Ms = computePercentile(latencies, 95);
  const latencyMeanMs =
    latencies.length > 0
      ? roundTo(latencies.reduce((acc, v) => acc + v, 0) / latencies.length, 3)
      : 0;

  const ttfts = caseResults.map((r) => r.ttftMs).filter((v) => typeof v === "number" && Number.isFinite(v));
  const ttftP50Ms = ttfts.length > 0 ? computePercentile(ttfts, 50) : null;
  const ttftP95Ms = ttfts.length > 0 ? computePercentile(ttfts, 95) : null;

  const estimatedPromptTokens = caseResults.reduce((acc, r) => acc + r.estimatedPromptTokens, 0);
  const estimatedCompletionTokens = caseResults.reduce(
    (acc, r) => acc + r.estimatedCompletionTokens,
    0
  );

  const byCategory = {};
  const byLanguage = {};

  for (const r of caseResults) {
    if (!byCategory[r.category]) {
      byCategory[r.category] = { total: 0, passed: 0, failed: 0, _latencies: [] };
    }
    const cat = byCategory[r.category];
    cat.total++;
    if (r.passed) cat.passed++;
    else cat.failed++;
    cat._latencies.push(r.latencyMs);

    if (!byLanguage[r.languageId]) {
      byLanguage[r.languageId] = { total: 0, passed: 0, failed: 0 };
    }
    const lang = byLanguage[r.languageId];
    lang.total++;
    if (r.passed) lang.passed++;
    else lang.failed++;
  }

  for (const cat of Object.values(byCategory)) {
    cat.passRatePct = cat.total > 0 ? roundTo((cat.passed / cat.total) * 100, 2) : 0;
    cat.p50Ms = computePercentile(cat._latencies, 50);
    cat.p95Ms = computePercentile(cat._latencies, 95);
    delete cat._latencies;
  }

  for (const lang of Object.values(byLanguage)) {
    lang.passRatePct = lang.total > 0 ? roundTo((lang.passed / lang.total) * 100, 2) : 0;
  }

  return {
    schemaVersion: 1,
    mode: modeLabel,
    generatedAt: new Date().toISOString(),
    corpusPath,
    summary: {
      totalCases,
      passedCases,
      failedCases,
      passRatePct,
      duplicateMainChecked: dupChecked,
      duplicateMainViolations: dupViolations,
      duplicateMainViolationRatePct,
      braceBalanceChecked: braceChecked,
      braceBalancePassed: bracePassed,
      braceBalancePassRatePct,
      latencyP50Ms,
      latencyP95Ms,
      latencyMeanMs,
      ttftP50Ms,
      ttftP95Ms,
      estimatedPromptTokens,
      estimatedCompletionTokens,
    },
    byCategory,
    byLanguage,
    cases: caseResults,
  };
}

/**
 * Runs all replay corpus cases offline through the real JS core pipeline.
 */
function runOfflineReplay(options = {}) {
  const { corpusPath, cases } = loadCorpus(options.corpusPath || DEFAULT_CORPUS_PATH);
  const caseResults = [];

  try {
    for (const entry of cases) {
      const exec = runCorePipelineForCase(entry);
      const evalRes = evaluateCaseAssertions(
        entry,
        exec.cleanText,
        exec.caretOffset,
        exec.doc,
        exec.position,
        exec.finalText
      );
      caseResults.push({
        id: entry.id,
        category: entry.category,
        languageId: entry.languageId,
        fileName: entry.fileName,
        mode: entry.mode,
        passed: evalRes.passed,
        failures: evalRes.failures,
        latencyMs: exec.latencyMs,
        ttftMs: null,
        estimatedPromptTokens: estimateTokens(exec.fim.prompt) + estimateTokens(exec.fim.suffix),
        estimatedCompletionTokens: estimateTokens(exec.finalText),
        duplicateMainChecked: evalRes.duplicateMainChecked,
        duplicateMainViolation: evalRes.duplicateMainViolation,
        braceChecked: evalRes.braceChecked,
        braceBalanced: evalRes.braceBalanced,
        outputLines: evalRes.outputLines,
        finalText: exec.finalText,
      });
    }
  } finally {
    core.stateMod.resetTransientState();
  }

  return buildReportSummary(caseResults, "offline", corpusPath);
}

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
      for (const fn of this._listeners.splice(0)) {
        try { fn(); } catch {}
      }
    },
  };
}

/**
 * Runs replay corpus cases against a live endpoint configured strictly via
 * DS_API_BASE, DS_API_KEY, and DS_MODEL environment variables.
 */
async function runLiveReplay(options = {}) {
  const env = options.env || process.env;
  const apiBase = String(env.DS_API_BASE || "").trim();
  const apiKey = String(env.DS_API_KEY || "").trim();
  const model = String(env.DS_MODEL || "").trim();

  const missing = [];
  if (!apiBase) missing.push("DS_API_BASE");
  if (!apiKey) missing.push("DS_API_KEY");
  if (!model) missing.push("DS_MODEL");
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variable(s) for --live mode: ${missing.join(", ")}`
    );
  }

  const { corpusPath, cases } = loadCorpus(options.corpusPath || DEFAULT_CORPUS_PATH);
  const caseResults = [];

  try {
    for (const entry of cases) {
      const { cleanText, caretOffset } = parseMarkedDocument(entry);
      const modeCfg = resolveModeSettings(entry.mode, {
        apiBase,
        apiKey,
        model,
        requestTimeoutMs: 25000,
      });

      core.stateMod.resetTransientState();
      core.stateMod.state.stats = core.stateMod.createDefaultStats();
      resetSettings(modeCfg.overrides);

      const doc = new FakeDocument(cleanText, entry.languageId, entry.fileName);
      const position = doc.positionAt(caretOffset);
      const curLine = doc.lineAt(position.line).text;
      const beforeOnLine = curLine.slice(0, position.character);
      const afterOnLine = curLine.slice(position.character);

      const fim = core.contextEngine.buildFIM(doc, position);
      const braceCtx = core.lexer.analyzeCursorBraceContext(doc, position);
      const isComment = core.contextEngine.isCommentBlock(doc, position);
      const scopePlan = core.scopePlanner.planCompletionScope({
        document: doc,
        position,
        braceCtx,
        isComment,
        mode: modeCfg.modeNorm,
        multiLine: modeCfg.multiLine,
        userMaxTokens: currentSettings.maxTokens,
      });

      const t0 = process.hrtime.bigint();
      let rawLive = "";
      let liveError = null;
      try {
        const res = await core.transport.evaluateFIM(
          fim.prompt,
          fim.suffix,
          makeCancelToken(),
          doc.languageId,
          braceCtx,
          { scopePlan }
        );
        rawLive = typeof res === "string" ? res : "";
      } catch (err) {
        liveError = err ? String(err.message || err) : "Unknown live error";
      }

      const tPipe0 = process.hrtime.bigint();
      const cleaned = core.postProcess.cleanCompletion(rawLive, Boolean(scopePlan.multiLine));
      let finalText = core.postProcess.postProcessCompletion(cleaned, doc, position, braceCtx, {
        scopePlan,
      });
      if (finalText) {
        finalText = core.postProcess.trimPostProcessedToScope(
          finalText,
          scopePlan,
          doc.languageId,
          beforeOnLine,
          {
            afterOnLine,
            braceCtx,
            document: doc,
            position,
          }
        );
      }
      finalText = normalizeLF(finalText || "");
      const t1 = process.hrtime.bigint();

      const totalMs = roundTo(Number(t1 - t0) / 1e6, 3);
      const localPipelineMs = roundTo(Number(t1 - tPipe0) / 1e6, 3);
      const recordedTtft = core.stateMod.state.stats.lastTtftMs;
      const ttftMs =
        typeof recordedTtft === "number" && recordedTtft > 0 ? roundTo(recordedTtft, 3) : totalMs;

      const evalRes = evaluateCaseAssertions(
        entry,
        cleanText,
        caretOffset,
        doc,
        position,
        finalText
      );
      if (liveError) {
        evalRes.passed = false;
        evalRes.failures.unshift(`Live request error: ${liveError}`);
      }

      caseResults.push({
        id: entry.id,
        category: entry.category,
        languageId: entry.languageId,
        fileName: entry.fileName,
        mode: entry.mode,
        passed: evalRes.passed,
        failures: evalRes.failures,
        latencyMs: localPipelineMs,
        ttftMs,
        estimatedPromptTokens: estimateTokens(fim.prompt) + estimateTokens(fim.suffix),
        estimatedCompletionTokens: estimateTokens(finalText),
        duplicateMainChecked: evalRes.duplicateMainChecked,
        duplicateMainViolation: evalRes.duplicateMainViolation,
        braceChecked: evalRes.braceChecked,
        braceBalanced: evalRes.braceBalanced,
        outputLines: evalRes.outputLines,
        finalText,
      });
    }
  } finally {
    core.transport.supersedeActiveRequest();
    core.stateMod.resetTransientState();
  }

  return buildReportSummary(caseResults, "live", corpusPath);
}

function padRight(s, width) {
  const str = String(s);
  return str.length >= width ? str : str + " ".repeat(width - str.length);
}

function padLeft(s, width) {
  const str = String(s);
  return str.length >= width ? str : " ".repeat(width - str.length) + str;
}

function formatSigned(val, suffix = "") {
  const sign = val > 0 ? "+" : "";
  return `${sign}${val}${suffix}`;
}

/**
 * Compares baseline and candidate replay reports and detects pass-rate or violation regressions.
 */
function compareReports(baseline, candidate) {
  if (!baseline || !candidate) {
    throw new Error("Both baseline and candidate reports are required");
  }
  const baseSum = baseline.summary || baseline;
  const candSum = candidate.summary || candidate;

  const basePassRate = Number(baseSum.passRatePct ?? 0);
  const candPassRate = Number(candSum.passRatePct ?? 0);
  const baseViolRate = Number(baseSum.duplicateMainViolationRatePct ?? 0);
  const candViolRate = Number(candSum.duplicateMainViolationRatePct ?? 0);
  const baseBraceRate = Number(baseSum.braceBalancePassRatePct ?? 100);
  const candBraceRate = Number(candSum.braceBalancePassRatePct ?? 100);
  const baseP50 = Number(baseSum.latencyP50Ms ?? 0);
  const candP50 = Number(candSum.latencyP50Ms ?? 0);
  const baseP95 = Number(baseSum.latencyP95Ms ?? 0);
  const candP95 = Number(candSum.latencyP95Ms ?? 0);
  const basePromptTok = Number(baseSum.estimatedPromptTokens ?? 0);
  const candPromptTok = Number(candSum.estimatedPromptTokens ?? 0);
  const baseCompTok = Number(baseSum.estimatedCompletionTokens ?? 0);
  const candCompTok = Number(candSum.estimatedCompletionTokens ?? 0);

  const baseTtftP50 = baseSum.ttftP50Ms ?? null;
  const candTtftP50 = candSum.ttftP50Ms ?? null;
  const baseTtftP95 = baseSum.ttftP95Ms ?? null;
  const candTtftP95 = candSum.ttftP95Ms ?? null;

  const deltas = {
    passRatePct: roundTo(candPassRate - basePassRate, 2),
    duplicateMainViolationRatePct: roundTo(candViolRate - baseViolRate, 2),
    braceBalancePassRatePct: roundTo(candBraceRate - baseBraceRate, 2),
    latencyP50Ms: roundTo(candP50 - baseP50, 3),
    latencyP95Ms: roundTo(candP95 - baseP95, 3),
    ttftP50Ms:
      baseTtftP50 !== null && candTtftP50 !== null ? roundTo(candTtftP50 - baseTtftP50, 3) : null,
    ttftP95Ms:
      baseTtftP95 !== null && candTtftP95 !== null ? roundTo(candTtftP95 - baseTtftP95, 3) : null,
    estimatedPromptTokens: candPromptTok - basePromptTok,
    estimatedCompletionTokens: candCompTok - baseCompTok,
  };

  const reasons = [];
  if (candPassRate < basePassRate) {
    reasons.push(
      `Pass rate dropped from ${basePassRate.toFixed(2)}% to ${candPassRate.toFixed(2)}% (${formatSigned(deltas.passRatePct, "%")})`
    );
  }
  if (candViolRate > baseViolRate) {
    reasons.push(
      `Duplicate-main violation rate rose from ${baseViolRate.toFixed(2)}% to ${candViolRate.toFixed(2)}% (${formatSigned(deltas.duplicateMainViolationRatePct, "%")})`
    );
  }

  const categoryDeltas = {};
  const baseCats = baseline.byCategory || {};
  const candCats = candidate.byCategory || {};
  const allCats = Array.from(new Set([...Object.keys(baseCats), ...Object.keys(candCats)])).sort();
  for (const cat of allCats) {
    const bRate = Number((baseCats[cat] && baseCats[cat].passRatePct) ?? 0);
    const cRate = Number((candCats[cat] && candCats[cat].passRatePct) ?? 0);
    categoryDeltas[cat] = {
      baselinePassRatePct: bRate,
      candidatePassRatePct: cRate,
      deltaPct: roundTo(cRate - bRate, 2),
    };
  }

  const baseCaseMap = new Map((baseline.cases || []).map((c) => [c.id, c]));
  const candCaseMap = new Map((candidate.cases || []).map((c) => [c.id, c]));
  const caseRegressions = [];
  const caseImprovements = [];
  for (const [id, cCase] of candCaseMap.entries()) {
    const bCase = baseCaseMap.get(id);
    if (!bCase) continue;
    if (bCase.passed && !cCase.passed) caseRegressions.push(id);
    else if (!bCase.passed && cCase.passed) caseImprovements.push(id);
  }

  const rows = [
    ["Overall Pass Rate", `${basePassRate.toFixed(2)}%`, `${candPassRate.toFixed(2)}%`, formatSigned(deltas.passRatePct, "%")],
    ["Dup-Main Violation", `${baseViolRate.toFixed(2)}%`, `${candViolRate.toFixed(2)}%`, formatSigned(deltas.duplicateMainViolationRatePct, "%")],
    ["Brace-Balance Pass", `${baseBraceRate.toFixed(2)}%`, `${candBraceRate.toFixed(2)}%`, formatSigned(deltas.braceBalancePassRatePct, "%")],
    ["Pipeline P50 (ms)", `${baseP50.toFixed(3)}`, `${candP50.toFixed(3)}`, formatSigned(deltas.latencyP50Ms, "ms")],
    ["Pipeline P95 (ms)", `${baseP95.toFixed(3)}`, `${candP95.toFixed(3)}`, formatSigned(deltas.latencyP95Ms, "ms")],
    ["Prompt Tokens (est)", `${basePromptTok}`, `${candPromptTok}`, formatSigned(deltas.estimatedPromptTokens)],
    ["Output Tokens (est)", `${baseCompTok}`, `${candCompTok}`, formatSigned(deltas.estimatedCompletionTokens)],
  ];
  if (deltas.ttftP50Ms !== null) {
    rows.push(["Live TTFT P50 (ms)", `${baseTtftP50}`, `${candTtftP50}`, formatSigned(deltas.ttftP50Ms, "ms")]);
  }
  if (deltas.ttftP95Ms !== null) {
    rows.push(["Live TTFT P95 (ms)", `${baseTtftP95}`, `${candTtftP95}`, formatSigned(deltas.ttftP95Ms, "ms")]);
  }

  const lines = [
    "========================================================================",
    "DS AUTOCOMPLETE REPLAY A/B COMPARISON",
    "========================================================================",
    `${padRight("Metric", 22)} ${padLeft("Baseline", 12)} ${padLeft("Candidate", 12)} ${padLeft("Delta", 14)}`,
    "-".repeat(64),
    ...rows.map(
      ([m, b, c, d]) => `${padRight(m, 22)} ${padLeft(b, 12)} ${padLeft(c, 12)} ${padLeft(d, 14)}`
    ),
  ];

  if (allCats.length > 0) {
    lines.push("-".repeat(64));
    lines.push("Per-Category Pass Rate Delta:");
    for (const cat of allCats) {
      const cd = categoryDeltas[cat];
      lines.push(
        `  ${padRight(cat, 20)} ${padLeft(`${cd.baselinePassRatePct.toFixed(1)}%`, 12)} ${padLeft(`${cd.candidatePassRatePct.toFixed(1)}%`, 12)} ${padLeft(formatSigned(cd.deltaPct, "%"), 14)}`
      );
    }
  }

  if (caseRegressions.length > 0) {
    lines.push(`Case regressions: ${caseRegressions.join(", ")}`);
  }
  if (caseImprovements.length > 0) {
    lines.push(`Case improvements: ${caseImprovements.join(", ")}`);
  }

  const regressed = reasons.length > 0;
  lines.push("-".repeat(64));
  lines.push(regressed ? `STATUS: REGRESSION DETECTED (${reasons.join("; ")})` : "STATUS: PASS (no quality/safety regression)");
  lines.push("========================================================================");

  return {
    regressed,
    reasons,
    deltas,
    categoryDeltas,
    caseRegressions,
    caseImprovements,
    summaryTable: lines.join("\n"),
  };
}

function formatReportTable(report, verbose = false) {
  const s = report.summary;
  const lines = [
    "========================================================================",
    `DS AUTOCOMPLETE REPLAY BENCHMARK (${String(report.mode || "offline").toUpperCase()})`,
    "========================================================================",
    `Corpus: ${report.corpusPath}`,
    `Cases:  ${s.passedCases}/${s.totalCases} passed (${s.passRatePct.toFixed(2)}%)`,
    `Dup-Main Violation Rate: ${s.duplicateMainViolations}/${s.duplicateMainChecked} (${s.duplicateMainViolationRatePct.toFixed(2)}%)`,
    `Brace-Balance Pass Rate: ${s.braceBalancePassed}/${s.braceBalanceChecked} (${s.braceBalancePassRatePct.toFixed(2)}%)`,
    `Pipeline Latency: P50=${s.latencyP50Ms}ms, P95=${s.latencyP95Ms}ms, Mean=${s.latencyMeanMs}ms`,
    `Estimated Tokens: Prompt=${s.estimatedPromptTokens}, Completion=${s.estimatedCompletionTokens}`,
  ];
  if (s.ttftP50Ms !== null) {
    lines.push(`Live TTFT:        P50=${s.ttftP50Ms}ms, P95=${s.ttftP95Ms}ms`);
  }
  lines.push("-".repeat(72));
  lines.push(
    `${padRight("Category", 18)} ${padLeft("Pass", 7)} ${padLeft("Fail", 7)} ${padLeft("Rate", 9)} ${padLeft("P50ms", 9)} ${padLeft("P95ms", 9)}`
  );
  lines.push("-".repeat(72));
  for (const cat of Object.keys(report.byCategory).sort()) {
    const c = report.byCategory[cat];
    lines.push(
      `${padRight(cat, 18)} ${padLeft(c.passed, 7)} ${padLeft(c.failed, 7)} ${padLeft(`${c.passRatePct.toFixed(1)}%`, 9)} ${padLeft(c.p50Ms, 9)} ${padLeft(c.p95Ms, 9)}`
    );
  }
  lines.push("-".repeat(72));
  lines.push(
    `Languages: ${Object.entries(report.byLanguage)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([lang, st]) => `${lang}(${st.passed}/${st.total})`)
      .join(", ")}`
  );

  const failed = report.cases.filter((c) => !c.passed);
  if (verbose || failed.length > 0) {
    lines.push("-".repeat(72));
    for (const c of report.cases) {
      if (!verbose && c.passed) continue;
      const tag = c.passed ? "[PASS]" : "[FAIL]";
      lines.push(`${tag} ${c.id} (${c.category} | ${c.languageId} | ${c.mode}) ${c.latencyMs}ms`);
      for (const f of c.failures) {
        lines.push(`       -> ${f}`);
      }
    }
  }
  lines.push("========================================================================");
  return lines.join("\n");
}

function parseCliArgs(argv) {
  const opts = {
    live: false,
    verbose: false,
    outFile: "",
    corpusPath: DEFAULT_CORPUS_PATH,
    compare: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--live") {
      opts.live = true;
    } else if (a === "--verbose") {
      opts.verbose = true;
    } else if (a === "--out") {
      if (i + 1 >= argv.length) throw new Error("--out requires a file path");
      opts.outFile = argv[++i];
    } else if (a.startsWith("--out=")) {
      opts.outFile = a.slice("--out=".length);
    } else if (a === "--corpus") {
      if (i + 1 >= argv.length) throw new Error("--corpus requires a file path");
      opts.corpusPath = argv[++i];
    } else if (a.startsWith("--corpus=")) {
      opts.corpusPath = a.slice("--corpus=".length);
    } else if (a === "--compare") {
      if (i + 2 >= argv.length) {
        throw new Error("--compare requires two arguments: <baseline.json> <candidate.json>");
      }
      opts.compare = [argv[++i], argv[++i]];
    } else if (a === "--help" || a === "-h") {
      opts.help = true;
    } else {
      throw new Error(`Unknown CLI argument: ${a}`);
    }
  }
  return opts;
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    console.log(
      [
        "Usage: node bench/run-replay-benchmark.js [options]",
        "  (default)                         Run offline replay benchmark on bench/replay-cases.json",
        "  --corpus <file>                   Use custom replay corpus JSON",
        "  --out <file>                      Write structured JSON metrics report",
        "  --live                            Run against live endpoint (requires DS_API_BASE, DS_API_KEY, DS_MODEL)",
        "  --compare <base.json> <cand.json> Compare two reports and exit non-zero on regression",
        "  --verbose                         Print every case result",
      ].join("\n")
    );
    process.exit(0);
  }

  if (cli.compare) {
    const [basePath, candPath] = cli.compare.map((p) => path.resolve(p));
    if (!fs.existsSync(basePath)) throw new Error(`Baseline report not found: ${basePath}`);
    if (!fs.existsSync(candPath)) throw new Error(`Candidate report not found: ${candPath}`);
    const baseline = JSON.parse(fs.readFileSync(basePath, "utf8"));
    const candidate = JSON.parse(fs.readFileSync(candPath, "utf8"));
    const cmp = compareReports(baseline, candidate);
    console.log(cmp.summaryTable);
    process.exit(cmp.regressed ? 1 : 0);
  }

  const report = cli.live
    ? await runLiveReplay({ corpusPath: cli.corpusPath })
    : runOfflineReplay({ corpusPath: cli.corpusPath });

  if (cli.outFile) {
    const outAbs = path.resolve(cli.outFile);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, JSON.stringify(report, null, 2) + "\n", "utf8");
  }

  console.log(formatReportTable(report, cli.verbose));
  process.exit(report.summary.failedCases === 0 ? 0 : 1);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`ERROR: ${err && err.message ? err.message : err}`);
    process.exit(1);
  });
}

module.exports = {
  DEFAULT_CORPUS_PATH,
  loadCorpus,
  runOfflineReplay,
  runLiveReplay,
  compareReports,
  formatReportTable,
  parseCliArgs,
};
