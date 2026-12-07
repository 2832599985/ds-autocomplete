"use strict";

// ══════════════════════════════════════════════════════════════════════
// Constants, language sets, compiled regexes, model/thinking configs,
// and pure position/text helpers.
// ══════════════════════════════════════════════════════════════════════

const EXTENSION_VERSION = "1.12.0";

const DEFAULT_MODEL = "deepseek-v4.1-flash";
const DEFAULT_FIM_URL = "https://api.deepseek.com/beta/completions";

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
const RE_THINK_CLOSED = /<think>[\s\S]*?<\/think>/gi;
const RE_THINK_UNCLOSED = /<think>[\s\S]*$/i;
const RE_THINKING_CLOSED = /<thinking>[\s\S]*?<\/thinking>/gi;
const RE_THINKING_UNCLOSED = /<thinking>[\s\S]*$/i;
const RE_GATEWAY_TOKENS = /<\|(?:fim_prefix|fim_suffix|fim_middle|file_sep|im_end|EOT)\|>/g;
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
const RE_RUST_ATTR_LINE = /^\s*#!?\s*\[[^\]\n]*\]\s*$/;
const RE_CSHARP_ATTR_LINE = /^\s*\[\s*[A-Za-z_][^\]\n]*\]\s*$/;

// Python 块语句行(以 : 结尾) —— 行尾补全若无前导换行且非缩进, 需要补 \n
const RE_PY_BLOCK_LINE = /^\s*(?:(?:async\s+)?(?:def|for|with)|class|if|elif|else|while|try|except|finally|match|case)\b.*:\s*$/;
// 补全首行"像代码语句"(用于注释行尾: 模型直接吐下一行代码却没带换行)
const RE_CODE_STATEMENT_START = /^(?:(?:return|import|from|def|class|const|let|var|function|if|for|while|async|await|print|func|fn|pub|package|try|with|raise|throw|yield|export|public|private|static|protected|final|switch)\b|[A-Za-z_$][\w$.<>\[\]?, ]*\s+[A-Za-z_$][\w$]*\s*(?:=|;)|[A-Za-z_$][\w$.]*\s*(?:[-+*/]?=(?!=)|\())/;
const RE_INCOMPLETE_TAIL = /(?:[=*/%<!&|^~?.\\:]|(?<!\+)\+|(?<!-)-|(?<!<\/[A-Za-z0-9_.:-]{0,64}|<[A-Za-z_][A-Za-z0-9_.:-]{0,64}(?:\s[^<>|&\n]{0,64})?|\/)>|=>|->|\b(?:return|await|throw|typeof|yield|new|case|delete|void|in|instanceof|of|else|and|or|not|const|let|var|val|mut|func|fn|def|class|struct|enum|trait|impl|type|interface|import|from|export|async|if|elif|for|while|with|match|switch|catch))$/;
const RE_EARLY_COLON_CASE = /(?:^|\n)[ \t]*(?:case\b[^:\n]*|default):$/;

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
const SEMICOLON_STMT_LANGS = new Set([
  "java", "javascript", "typescript", "javascriptreact", "typescriptreact",
  "c", "cpp", "csharp", "rust",
]);
const IMPORT_AT_TOP_BRACE_LANGS = new Set([
  "java", "kotlin", "csharp", "typescript", "javascript", "typescriptreact", "javascriptreact", "go",
]);
const EDITABLE_URI_SCHEMES = new Set(["file", "untitled", "vscode-userdata"]);

const LANGUAGE_ALIASES = {
  java: "java",
  kotlin: "kotlin",
  kt: "kotlin",
  kts: "kotlin",
  python: "python",
  py: "python",
  pyi: "python",
  pyw: "python",
  typescript: "typescript",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  "typescript jsx": "typescriptreact",
  typescriptreact: "typescriptreact",
  tsx: "typescriptreact",
  javascript: "javascript",
  "ecmascript 6": "javascript",
  es6: "javascript",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  "javascript jsx": "javascriptreact",
  "jsx harmony": "javascriptreact",
  javascriptreact: "javascriptreact",
  jsx: "javascriptreact",
  go: "go",
  golang: "go",
  rust: "rust",
  rs: "rust",
  "c++": "cpp",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  hh: "cpp",
  objectivec: "cpp",
  "objective-c": "cpp",
  "objectivec++": "cpp",
  objc: "cpp",
  c: "c",
  h: "c",
  "c#": "csharp",
  csharp: "csharp",
  cs: "csharp",
  scala: "scala",
  sc: "scala",
  groovy: "groovy",
  gradle: "groovy",
  swift: "swift",
  dart: "dart",
  php: "php",
  ruby: "ruby",
  rb: "ruby",
  json: "json",
  json5: "jsonc",
  jsonc: "jsonc",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  sql: "sql",
  mysql: "sql",
  postgresql: "sql",
  sqlite: "sql",
  tsql: "sql",
  "pl/sql": "sql",
  oracle: "sql",
  "shell script": "shellscript",
  shellscript: "shellscript",
  bash: "shellscript",
  sh: "shellscript",
  zsh: "shellscript",
  powershell: "powershell",
  ps1: "powershell",
  psm1: "powershell",
  xml: "xml",
  xhtml: "xml",
  html: "html",
  htm: "html",
  svg: "svg",
  vue: "vue",
  svelte: "svelte",
  css: "css",
  scss: "scss",
  less: "less",
  markdown: "markdown",
  md: "markdown",
  dockerfile: "dockerfile",
  makefile: "makefile",
  "gnu makefile": "makefile",
  lua: "lua",
  haskell: "haskell",
  hs: "haskell",
  perl: "perl",
  pl: "perl",
  r: "r",
  proto: "proto",
  protobuf: "proto",
  solidity: "solidity",
  sol: "solidity",
  zig: "zig",
  elixir: "elixir",
  ex: "elixir",
  exs: "elixir",
  nim: "nim",
  julia: "julia",
  jl: "julia",
  coffeescript: "coffeescript",
  coffee: "coffeescript",
  plain_text: "plaintext",
  text: "plaintext",
  txt: "plaintext",
};

const REGEX_PREFIX_TOKENS = new Set([
  "=", "(", "[", "{", ",", ":", ";", "!", "&", "|", "?", "+", "-", "*", "%", "~", "^", "<", ">",
  "return", "case", "throw", "typeof", "yield", "await", "delete", "void", "in", "instanceof", "new",
  "else", "do", "export", "default", "of",
]);

const RECENT_EDITS_MAX = 20;
const RECENT_EDITS_TTL_MS = 120000;   // 2 分钟前的编辑不算"最近"
const RECENT_EDITS_BUDGET = 300;

// ── Pure helpers ────────────────────────────────────────────────────────

function normalizeLanguageId(langOrExtension) {
  const raw = String(langOrExtension || "").trim().toLowerCase();
  if (!raw) return "";
  if (Object.prototype.hasOwnProperty.call(LANGUAGE_ALIASES, raw)) {
    return LANGUAGE_ALIASES[raw];
  }
  const dotIdx = raw.lastIndexOf(".");
  if (dotIdx >= 0 && dotIdx + 1 < raw.length) {
    const ext = raw.substring(dotIdx + 1);
    if (Object.prototype.hasOwnProperty.call(LANGUAGE_ALIASES, ext)) {
      return LANGUAGE_ALIASES[ext];
    }
  }
  return raw;
}

function commentPrefix(languageId) {
  const lang = normalizeLanguageId(languageId);
  if (C_FAMILY_LANGS.has(lang)) return "//";
  if (DASH_COMMENT_LANGS.has(lang)) return "--";
  return "#";
}

// 单行注释识别: # (Python/Shell/Ruby) | // (C 系/JS/TS/Go/Rust) | -- (SQL/Lua/Haskell)
function isCommentLine(s, languageId) {
  const str = String(s || "");
  if (languageId) {
    const lang = normalizeLanguageId(languageId);
    if (C_FAMILY_LANGS.has(lang) && !HASH_COMMENT_LANGS.has(lang)) {
      return /^\s*\/\//.test(str);
    }
    if (DASH_COMMENT_LANGS.has(lang)) {
      return /^\s*--(?:\s|$)/.test(str);
    }
    if (HASH_COMMENT_LANGS.has(lang)) {
      return /^\s*#/.test(str);
    }
  }
  return /^\s*(?:#|\/\/|--(?:\s|$))/.test(str);
}

// 检查行 idx 是否闭合了一个纯注释 /* ... */ 或 /** ... */ 块(闭合后无代码, 开头前也无代码)
function findBlockCommentStart(lineGetter, idx) {
  const raw = lineGetter(idx);
  const closePos = raw.lastIndexOf("*/");
  if (closePos < 0 || raw.slice(closePos + 2).trim() !== "") return -1;
  const openSame = raw.lastIndexOf("/*", closePos);
  if (openSame >= 0) {
    return raw.slice(0, openSame).trim() === "" ? idx : -1;
  }
  const minIdx = Math.max(0, idx - 60);
  for (let k = idx - 1; k >= minIdx; k--) {
    const line = lineGetter(k);
    if (line.includes("*/")) return -1;
    const openPos = line.lastIndexOf("/*");
    if (openPos >= 0) {
      return line.slice(0, openPos).trim() === "" ? k : -1;
    }
  }
  return -1;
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
  if (norm === "auto" || norm === "smart") return { multiLine: true, multiLineMode: "auto" };
  return { multiLine: true, multiLineMode: "always" };
}

module.exports = {
  EXTENSION_VERSION,
  DEFAULT_MODEL,
  DEFAULT_FIM_URL,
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
  RE_THINK_CLOSED,
  RE_THINK_UNCLOSED,
  RE_THINKING_CLOSED,
  RE_THINKING_UNCLOSED,
  RE_GATEWAY_TOKENS,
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
  RE_RUST_ATTR_LINE,
  RE_CSHARP_ATTR_LINE,
  RE_PY_BLOCK_LINE,
  RE_CODE_STATEMENT_START,
  RE_INCOMPLETE_TAIL,
  RE_EARLY_COLON_CASE,
  RE_JAVADOC_INLINE_CODE,
  RE_JAVADOC_LINK,
  RE_JAVADOC_HTML_TAG,
  C_FAMILY_LANGS,
  BRACE_LANGS,
  HASH_COMMENT_LANGS,
  SLASH_LINE_EXTRA_LANGS,
  SLASH_BLOCK_EXTRA_LANGS,
  DASH_COMMENT_LANGS,
  SEMICOLON_STMT_LANGS,
  IMPORT_AT_TOP_BRACE_LANGS,
  EDITABLE_URI_SCHEMES,
  REGEX_PREFIX_TOKENS,
  RECENT_EDITS_MAX,
  RECENT_EDITS_TTL_MS,
  RECENT_EDITS_BUDGET,
  normalizeLanguageId,
  commentPrefix,
  isCommentLine,
  findBlockCommentStart,
  indentWidth,
  safeLineAt,
  comparePos,
  getDocumentUriScheme,
  isEditableCodeDocument,
  resolveEffectiveMultiLine,
};
