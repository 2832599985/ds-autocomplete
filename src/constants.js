"use strict";

// ══════════════════════════════════════════════════════════════════════
// Constants, language sets, compiled regexes, model/thinking configs,
// and pure position/text helpers.
// ══════════════════════════════════════════════════════════════════════

const EXTENSION_VERSION = "1.11.0";

const DEFAULT_MODEL = "deepseek-v4.1-flash";

const _availableModels = [
  { label: "DeepSeek V4.1 Flash", description: "v4.1 · fast · cheap · default", value: "deepseek-v4.1-flash" },
  { label: "DeepSeek V4 Flash", description: "fast · cheap", value: "deepseek-v4-flash" },
  { label: "DeepSeek V4 Pro", description: "smart · slower · higher quality", value: "deepseek-v4-pro" },
  { label: "DeepSeek Coder", description: "code-specialized · FIM-native", value: "deepseek-coder" },
];

const _thinkingLevels = {
  fast: { value: "fast", label: "Fast (极速)", shortLabel: "Fast", description: "关闭思考 · 0 推理延迟，最省 token（默认）", thinkingType: "disabled", effort: "none", defaultMaxTokens: 8000, minTimeoutMs: 12000 },
  low: { value: "low", label: "Low (轻量)", shortLabel: "Low", description: "轻量思考 · 快速简短推理，兼顾速度与准确率", thinkingType: "enabled", effort: "low", defaultMaxTokens: 12000, minTimeoutMs: 20000 },
  medium: { value: "medium", label: "Medium (中等)", shortLabel: "Med", description: "中等思考 · 均衡推理，适合常规修改与生成注释", thinkingType: "enabled", effort: "medium", defaultMaxTokens: 14000, minTimeoutMs: 25000 },
  high: { value: "high", label: "High (深度)", shortLabel: "High", description: "深度思考 · 高强度推理，适合复杂重构与找 Bug", thinkingType: "enabled", effort: "high", defaultMaxTokens: 16000, minTimeoutMs: 35000 },
  max: { value: "max", label: "Max (极限)", shortLabel: "Max", description: "极限思考 · 最高强度推理，适合疑难算法与多步逻辑", thinkingType: "enabled", effort: "max", defaultMaxTokens: 16000, minTimeoutMs: 45000 },
};

const _thinkingAliases = {
  "": "fast",
  fast: "fast",
  none: "fast",
  off: "fast",
  disabled: "fast",
  med: "fast",
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "high",
  max: "max",
};

function resolveThinkingConfig(raw) {
  const key = raw === undefined || raw === null ? "" : String(raw).trim().toLowerCase();
  const tier = Object.prototype.hasOwnProperty.call(_thinkingAliases, key)
    ? _thinkingAliases[key]
    : "fast";
  return _thinkingLevels[tier];
}

// ── Compiled regexes (compiled once at module load) ─────────────────────

const RE_FIM_END = /<｜fim▁end｜>/g;
const RE_FIM_BEGIN = /<｜fim▁begin｜>/g;
const RE_FIM_HOLE = /<｜fim▁hole｜>/g;
const RE_EOS = /<｜end▁of▁sentence｜>/g;
const RE_EOF = /<\|endoftext\|>/g;
const RE_DSML_TAIL = /<\/?[｜|]+DSML[｜|]+[\s\S]*$/i;
const RE_CURSOR_TAG = /<\/?cursor>/gi;
const RE_MARKDOWN_FENCE = /```[^\r\n]*\r?\n?/g;
const RE_MULTIBLANK = /\n{3,}/g;
const RE_FUNC_START = /^(def |class |async def |@)/;
const RE_SINGLE_QUOTE = /'/g;
const RE_DOUBLE_QUOTE = /"/g;
const RE_BACKTICK = /`/g;
const RE_EARLY_BOUNDARY = /[)\]}'"\s,;]$/;
const RE_DOUBLENEWLINE_END = /\n\n$/;
const RE_WHITESPACE_WORD = /^\s*\S+/;
const RE_ANNOTATION_LINE = /^\s*@[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*(?:\s*\([^()\n]*(?:\([^()\n]*\)[^()\n]*)*\))?\s*$/;

// Python 块语句行(以 : 结尾) —— 行尾补全若无前导换行且非缩进, 需要补 \n
const RE_PY_BLOCK_LINE = /^\s*(?:(?:async\s+)?(?:def|for|with)|class|if|elif|else|while|try|except|finally|match|case)\b.*:\s*$/;
// 补全首行"像代码语句"(用于注释行尾: 模型直接吐下一行代码却没带换行)
const RE_CODE_STATEMENT_START = /^(?:(?:return|import|from|def|class|const|let|var|function|if|for|while|async|await|print|func|fn|pub|package|try|with|raise|throw|yield|export|public|private|static|protected|final|switch)\b|[A-Za-z_$][\w$.<>\[\]?, ]*\s+[A-Za-z_$][\w$]*\s*(?:=|;)|[A-Za-z_$][\w$.]*\s*(?:[-+*/]?=(?!=)|\())/;

const RE_JAVADOC_INLINE_CODE = /\{@(?:code|literal)(\s+)((?:[^{}]|\{[^{}]*\})*)\}/g;
const RE_JAVADOC_LINK = /\{@link(?:plain)?\s+(?:[^#}\s(<]*#)?([^}\s(<]+(?:<[^>\n]*>)?(?:\([^)\n]*\))?)(?:\s+([^}]*?))?\s*\}/g;
const RE_JAVADOC_HTML_TAG = /<\/?(?:p|br|ul|ol|li|pre|code|em|strong|b|i)\s*\/?>/gi;

// ── Language sets ───────────────────────────────────────────────────────

const C_FAMILY_LANGS = new Set([
  "java", "javascript", "typescript", "javascriptreact", "typescriptreact",
  "go", "rust", "c", "cpp", "csharp", "kotlin", "scala", "swift", "dart",
  "php", "groovy",
]);
const BRACE_LANGS = new Set([
  ...C_FAMILY_LANGS,
  "css", "scss", "less", "json", "jsonc", "proto", "solidity", "zig",
]);
const HASH_COMMENT_LANGS = new Set([
  "python", "ruby", "shellscript", "bash", "sh", "zsh", "powershell",
  "yaml", "toml", "perl", "r", "dockerfile", "makefile", "php",
  "elixir", "nim", "julia", "coffeescript",
]);
const SLASH_LINE_EXTRA_LANGS = new Set(["scss", "less", "jsonc", "proto", "solidity", "zig"]);
const SLASH_BLOCK_EXTRA_LANGS = new Set(["css", "scss", "less", "jsonc", "proto", "solidity", "zig"]);
const DASH_COMMENT_LANGS = new Set(["sql", "lua", "haskell"]);
const EDITABLE_URI_SCHEMES = new Set(["file", "untitled", "vscode-userdata"]);

const REGEX_PREFIX_TOKENS = new Set([
  "=", "(", "[", "{", ",", ":", ";", "!", "&", "|", "?", "+", "-", "*", "%", "~", "^", "<", ">",
  "return", "case", "throw", "typeof", "yield", "await", "delete", "void", "in", "instanceof", "new",
  "else", "do", "export", "default", "of",
]);

const RECENT_EDITS_MAX = 20;
const RECENT_EDITS_TTL_MS = 120000;   // 2 分钟前的编辑不算"最近"
const RECENT_EDITS_BUDGET = 300;

// ── Pure helpers ────────────────────────────────────────────────────────

function commentPrefix(languageId) {
  if (C_FAMILY_LANGS.has(languageId)) return "//";
  if (DASH_COMMENT_LANGS.has(languageId)) return "--";
  return "#";
}

// 缩进列宽: 每个 \t 记 tabCols 列, 每个空格记 1 列(tab/空格混用也能正确比较深浅)
function indentWidth(ws, tabCols = 4) {
  let w = 0;
  for (const ch of String(ws || "")) w += ch === "\t" ? tabCols : 1;
  return w;
}

// document.lineAt 越界会抛异常(真实 VSCode) 或返回 undefined(mock/竞态),
// 统一兜底成 { text: "" }, 调用方不用每处 try/catch
function safeLineAt(document, line) {
  try {
    const l = document.lineAt(line);
    if (l && typeof l.text === "string") return l;
  } catch {}
  return { text: "" };
}

function comparePos(a, b) {
  if (a.line !== b.line) return a.line - b.line;
  return a.character - b.character;
}

/** Extracts normalized lowercase URI scheme from a document or URI string. */
function getDocumentUriScheme(doc, uriStr) {
  if (doc && doc.uri && doc.uri.scheme) return String(doc.uri.scheme).toLowerCase();
  const raw = uriStr !== undefined
    ? String(uriStr)
    : (doc && doc.uri && typeof doc.uri.toString === "function" ? doc.uri.toString() : "");
  const m = raw.match(/^([A-Za-z][A-Za-z0-9+.-]*):/);
  return m ? m[1].toLowerCase() : "";
}

/** Returns true when the document belongs to an editable code URI scheme (excludes output/git/debug). */
function isEditableCodeDocument(doc) {
  if (!doc || !doc.uri || typeof doc.uri.toString !== "function") return false;
  const scheme = getDocumentUriScheme(doc);
  return !scheme || EDITABLE_URI_SCHEMES.has(scheme);
}

/** Resolves effective multiLine flag and multiLineMode ("always" | "auto" | "never"). */
function resolveEffectiveMultiLine(cfg) {
  const multiLineEnabled = !cfg || typeof cfg.get !== "function" || cfg.get("multiLine") !== false;
  if (!multiLineEnabled) return { multiLine: false, multiLineMode: "never" };
  const rawMode = cfg && typeof cfg.get === "function" ? cfg.get("multiLineMode") : "always";
  const norm = String(rawMode || "always").trim().toLowerCase();
  if (norm === "never") return { multiLine: false, multiLineMode: "never" };
  if (norm === "auto") return { multiLine: true, multiLineMode: "auto" };
  return { multiLine: true, multiLineMode: "always" };
}

module.exports = {
  EXTENSION_VERSION,
  DEFAULT_MODEL,
  _availableModels,
  _thinkingLevels,
  _thinkingAliases,
  resolveThinkingConfig,
  RE_FIM_END,
  RE_FIM_BEGIN,
  RE_FIM_HOLE,
  RE_EOS,
  RE_EOF,
  RE_DSML_TAIL,
  RE_CURSOR_TAG,
  RE_MARKDOWN_FENCE,
  RE_MULTIBLANK,
  RE_FUNC_START,
  RE_SINGLE_QUOTE,
  RE_DOUBLE_QUOTE,
  RE_BACKTICK,
  RE_EARLY_BOUNDARY,
  RE_DOUBLENEWLINE_END,
  RE_WHITESPACE_WORD,
  RE_ANNOTATION_LINE,
  RE_PY_BLOCK_LINE,
  RE_CODE_STATEMENT_START,
  RE_JAVADOC_INLINE_CODE,
  RE_JAVADOC_LINK,
  RE_JAVADOC_HTML_TAG,
  C_FAMILY_LANGS,
  BRACE_LANGS,
  HASH_COMMENT_LANGS,
  SLASH_LINE_EXTRA_LANGS,
  SLASH_BLOCK_EXTRA_LANGS,
  DASH_COMMENT_LANGS,
  EDITABLE_URI_SCHEMES,
  REGEX_PREFIX_TOKENS,
  RECENT_EDITS_MAX,
  RECENT_EDITS_TTL_MS,
  RECENT_EDITS_BUDGET,
  commentPrefix,
  indentWidth,
  safeLineAt,
  comparePos,
  getDocumentUriScheme,
  isEditableCodeDocument,
  resolveEffectiveMultiLine,
};
