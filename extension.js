const vscode = require("vscode");
const http = require("http");
const https = require("https");
const { StringDecoder } = require("string_decoder");

// ══════════════════════════════════════════════════════════════════════
// dsAutocomplete — DeepSeek 代码自动补全
//
// 设计原则: 不浪费 token | 幽灵文跟随打字 | 双模式补全 | 状态自愈
//
// 数据流: 打字 → debounce(200ms) → buildFIM → requestFIM → cleanCompletion
//        → postProcess(去重/缩进) → 幽灵文 → Tab/Cmd+Right 接受
// ══════════════════════════════════════════════════════════════════════

function config() {
  return vscode.workspace.getConfiguration("dsAutocomplete");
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

// ══════════════════════════════════════════════════════════════════════
// 调试日志 — 输出到 "DS Autocomplete" 面板
// 只有设置开 debug 才输出；自带 2 秒去重防止刷屏
// ══════════════════════════════════════════════════════════════════════

let _output = null;
let _lastDbgMsg = "";
let _lastDbgTime = 0;
function outputChannel() {
  if (!_output) _output = vscode.window.createOutputChannel("DS Autocomplete");
  return _output;
}
let _debugEnabled = false; // cached copy, updated on config change
function dbg(msg) {
  if (!_debugEnabled) return;
  const now = Date.now();
  if (msg === _lastDbgMsg && now - _lastDbgTime < 2000) return;
  _lastDbgMsg = msg;
  _lastDbgTime = now;
  const t = new Date().toISOString().slice(11, 23);
  outputChannel().appendLine(`[${t}] ${msg}`);
}

// ══════════════════════════════════════════════════════════════════════
// 状态栏 — 右下角显示模型名，点击切换；语言禁用时显示 ⊘
// ══════════════════════════════════════════════════════════════════════

let _statusBar = null;
let _statusTimer = null;
const _availableModels = [
  { label: "DeepSeek V4.1 Flash", description: "v4.1 · fast · cheap", value: "deepseek-v4.1-flash" },
  { label: "DeepSeek V4 Flash", description: "fast · cheap · default", value: "deepseek-v4-flash" },
  { label: "DeepSeek V4 Pro", description: "smart · slower · higher quality", value: "deepseek-v4-pro" },
  { label: "DeepSeek Coder", description: "code-specialized · FIM-native", value: "deepseek-coder" },
];

function initStatusBar() {
  _statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
  _statusBar.command = "dsAutocomplete.switchModel";
  _statusBar.tooltip = "Click to switch model";
  updateStatusBarModel();
  _statusBar.show();
}

function updateStatusBarModel() {
  if (!_statusBar) return;
  const model = config().get("model");
  const entry = _availableModels.find((m) => m.value === model);
  const label = entry ? entry.label.replace("DeepSeek ", "") : model;

  // Check if the current language is disabled
  const editor = vscode.window.activeTextEditor;
  const lang = (editor && editor.document) ? editor.document.languageId : "";
  const disabled = (config().get("disabledLanguages") || []).includes(lang);
  const langIcon = disabled ? "$(circle-slash)" : "$(symbol-text)";

  _statusBar.text = `${langIcon} DS ${label}`;
  _statusBar.tooltip = disabled
    ? `DeepSeek: ${label} (disabled for ${lang} — check dsAutocomplete.disabledLanguages)`
    : `DeepSeek: ${label} · ${lang}`;
}

function showStatus(text, icon, ms) {
  if (!_statusBar) return;
  _statusBar.text = `${icon || "$(sync~spin)"} ${text}`;
  _statusBar.show();
  if (_statusTimer) clearTimeout(_statusTimer);
  if (ms) {
    _statusTimer = setTimeout(() => updateStatusBarModel(), ms);
  }
}

function flashError(text) {
  showStatus(text, "$(error)", 5000);
}

// ══════════════════════════════════════════════════════════════════════
// 补全统计 — 本地持久化，不上传
// shown/accepted/rejected/cacheHits/requests/tokensUsed
// ══════════════════════════════════════════════════════════════════════

let _context = null;
let _stats = { shown: 0, accepted: 0, rejected: 0, cacheHits: 0, requests: 0, retries: 0, tokensUsed: 0 };

function loadStats() {
  const saved = _context?.globalState.get("dsAutocomplete.stats");
  if (saved && typeof saved === "object") Object.assign(_stats, saved);
}

let _statsSaveTimer = null;
function saveStats() {
  if (_statsSaveTimer) clearTimeout(_statsSaveTimer);
  _statsSaveTimer = setTimeout(() => {
    _context?.globalState.update("dsAutocomplete.stats", _stats);
  }, 2000);
}

function statBump(key, n = 1) {
  _stats[key] = (_stats[key] || 0) + n;
  saveStats();
}

// ══════════════════════════════════════════════════════════════════════
// 补全缓存 — 相同上下文 5 分钟内秒回，key = 模型+prefix尾+suffix头
// ══════════════════════════════════════════════════════════════════════

const CACHE_MAX = 120;
const CACHE_TTL = 5 * 60 * 1000;
const _cache = new Map(); // key -> { text, time }

function hashStr(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return h.toString(36);
}

function cacheKey(prefix, suffix, model) {
  // 缓存 key: prefix 末尾 1500 + suffix 开头 400
  return model + "|" + hashStr(prefix.slice(-1500)) + "|" + hashStr(suffix.slice(0, 400));
}

function cacheGet(key) {
  const hit = _cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.time > CACHE_TTL) {
    _cache.delete(key);
    return null;
  }
  // LRU 访问更新
  _cache.delete(key);
  _cache.set(key, hit);
  statBump("cacheHits");
  return hit.text;
}

function cacheSet(key, text) {
  if (!text) return;
  _cache.set(key, { text, time: Date.now() });
  if (_cache.size > CACHE_MAX) {
    const oldest = _cache.keys().next().value;
    _cache.delete(oldest);
  }
}

// ══════════════════════════════════════════════════════════════════════
// 上下文过滤 — 不该补全的场景返回 true 跳过
// 场景1: 空文件光标在开头（无上下文可猜）
// 场景2: 光标在字符串内且引号为奇数（默认关闭，FIM 模型自己能处理）
// ══════════════════════════════════════════════════════════════════════

function shouldSkip(document, position) {
  // 场景1: 空文件光标在开头
  const before = document.getText(new vscode.Range(new vscode.Position(0, 0), position)).trim();
  if (!before) return true;

  // 场景2: 光标在字符串内（默认关闭）
  // 开着会杀掉 print("hello 这类最需要的补全
  // 所以默认关闭

  if (config().get("skipInString")) {
    const linePrefix = safeLineAt(document, position.line).text.slice(0, position.character);
    const singles = (linePrefix.match(RE_SINGLE_QUOTE) || []).length;
    const doubles = (linePrefix.match(RE_DOUBLE_QUOTE) || []).length;
    const backticks = (linePrefix.match(RE_BACKTICK) || []).length;
    if (singles % 2 === 1 || doubles % 2 === 1 || backticks % 2 === 1) return true;
  }

  return false;
}

// ══════════════════════════════════════════════════════════════════════
// 正则编译到模块顶层 — JS 正则每次用都重新编译，这里编译一次复用
// ══════════════════════════════════════════════════════════════════════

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

const C_FAMILY_LANGS = new Set([
  "java", "javascript", "typescript", "javascriptreact", "typescriptreact",
  "go", "rust", "c", "cpp", "csharp", "kotlin", "scala", "swift", "dart",
  "php", "groovy",
]);
const DASH_COMMENT_LANGS = new Set(["sql", "lua", "haskell"]);

function commentPrefix(languageId) {
  if (C_FAMILY_LANGS.has(languageId)) return "//";
  if (DASH_COMMENT_LANGS.has(languageId)) return "--";
  return "#";
}

// 缩进列宽: 每个 \t 记 tabCols 列, 每个空格记 1 列(tab/空格混用也能正确比较深浅)
function indentWidth(ws, tabCols) {
  let w = 0;
  for (const ch of String(ws || "")) w += ch === "\t" ? tabCols : 1;
  return w;
}

// ══════════════════════════════════════════════════════════════════════
// Java 词法/声明解析辅助 — scope chain / outline / prefix boundary 共用
// ══════════════════════════════════════════════════════════════════════

// 扫描单行 Java 源码的括号增量, 跳过字符串/字符字面量/注释中的虚假括号
function scanJavaLineBraces(line, state) {
  let inBlock = state ? !!state.inBlockComment : false;
  let inTb = state ? !!state.inTextBlock : false;
  let openBraces = 0;
  let closeBraces = 0;
  let code = "";
  const n = line.length;
  for (let i = 0; i < n; i++) {
    const c = line[i];
    if (inBlock) {
      if (c === "*" && line[i + 1] === "/") { inBlock = false; i++; }
      continue;
    }
    if (inTb) {
      if (c === "\\") { i++; continue; }
      if (c === '"' && line.startsWith('"""', i)) { inTb = false; i += 2; }
      continue;
    }
    if (c === "/" && line[i + 1] === "/") break;
    if (c === "/" && line[i + 1] === "*") { inBlock = true; i++; continue; }
    if (c === '"' && line.startsWith('"""', i)) { inTb = true; i += 2; continue; }
    if (c === '"') {
      i++;
      while (i < n && line[i] !== '"') { if (line[i] === "\\") i++; i++; }
      continue;
    }
    if (c === "'") {
      i++;
      while (i < n && line[i] !== "'") { if (line[i] === "\\") i++; i++; }
      continue;
    }
    if (c === "{") openBraces++;
    else if (c === "}") closeBraces++;
    code += c;
  }
  if (state) {
    state.inBlockComment = inBlock;
    state.inTextBlock = inTb;
  }
  return { code, openBraces, closeBraces, braceDelta: openBraces - closeBraces };
}

function isInsideJavaTextBlock(document, position) {
  if (document.languageId !== "java") return false;
  const before = document.getText(new vscode.Range(new vscode.Position(0, 0), position));
  const state = { inBlockComment: false, inTextBlock: false };
  for (const rawLine of before.split("\n")) {
    scanJavaLineBraces(rawLine.replace(/\r$/, ""), state);
  }
  return state.inTextBlock;
}

const JAVA_TYPE_RE = /^(?:(?:public|protected|private|static|final|abstract|sealed|non-sealed|strictfp)\s+)*(class|interface|enum|record|@interface)\s+([A-Za-z_$][\w$]*)/;
const JAVA_COMPACT_CTOR_RE = /^(?:(?:public|protected|private|strictfp)\s+)*([A-Z][\w$]*)\s*\{$/;
const JAVA_CTRL_PREFIX_RE = /^(?:if|else|for|while|do|switch|case|default\s*:|default\s*->|try|catch|finally|synchronized\s*$|return|throw|new|assert|yield|break|continue|package|import)\b/;
const JAVA_MODIFIER_RE = /^(?:public|protected|private|static|final|abstract|synchronized|native|strictfp|default)\b\s*/;

function stripLeadingJavaAnnotations(s) {
  let cur = s.trimStart();
  while (cur.startsWith("@")) {
    const m = cur.match(/^@[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*/);
    if (!m || m[0] === "@interface") break;
    let i = m[0].length;
    while (i < cur.length && /\s/.test(cur[i])) i++;
    if (cur[i] === "(") {
      let depth = 0;
      let quote = null;
      while (i < cur.length) {
        const ch = cur[i];
        if (quote) {
          if (ch === "\\") { i += 2; continue; }
          if (ch === quote) quote = null;
        } else {
          if (ch === '"' || ch === "'") quote = ch;
          else if (ch === "(") depth++;
          else if (ch === ")") { depth--; i++; if (depth === 0) break; continue; }
        }
        i++;
      }
      if (depth !== 0) break;
    }
    cur = cur.slice(i).trimStart();
  }
  return cur;
}

function findJavaTopLevelParen(s) {
  let angle = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "<") angle++;
    else if (c === ">" && angle > 0) angle--;
    else if (c === "(" && angle === 0) return i;
  }
  return -1;
}

function findMatchingParen(s, openIdx) {
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === "\\") { i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function hasTopLevelComma(s) {
  let angle = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "<") angle++;
    else if (s[i] === ">" && angle > 0) angle--;
    else if (s[i] === "," && angle === 0) return true;
  }
  return false;
}

function splitJavaReturnAndName(sigTail) {
  let angle = 0;
  let lastSpace = -1;
  for (let i = 0; i < sigTail.length; i++) {
    const c = sigTail[i];
    if (c === "<") angle++;
    else if (c === ">" && angle > 0) angle--;
    else if (/\s/.test(c) && angle === 0) lastSpace = i;
  }
  if (lastSpace < 0) return { ret: "", name: sigTail };
  return { ret: sigTail.slice(0, lastSpace).trim(), name: sigTail.slice(lastSpace + 1).trim() };
}

function parseJavaDeclHeader(headerText) {
  const raw = String(headerText || "").trim();
  if (!raw) return null;
  const cleaned = stripLeadingJavaAnnotations(raw);
  if (!cleaned) return null;
  const { braceDelta } = scanJavaLineBraces(cleaned);
  const opensBlock = braceDelta > 0;

  // 1. Type declaration (class / interface / enum / record / @interface)
  const tm = cleaned.match(JAVA_TYPE_RE);
  if (tm) {
    if (!cleaned.includes("{")) return null;
    const scope = raw.replace(/\s*\{[\s\S]*$/, "").trim();
    return { kind: "type", opensBlock, endsSemi: false, scope, outline: `${tm[1]} ${tm[2]}` };
  }

  // 2. Record compact constructor: `public OrderDto {` / `Point {`
  const cm = cleaned.match(JAVA_COMPACT_CTOR_RE);
  if (cm && !JAVA_CTRL_PREFIX_RE.test(cm[1])) {
    const scope = raw.replace(/\s*\{[\s\S]*$/, "").trim();
    return { kind: "ctor", opensBlock: true, endsSemi: false, scope, outline: cm[1] };
  }

  // 3. Method or constructor declaration ending in `{...}` or `;`
  const parenIdx = findJavaTopLevelParen(cleaned);
  if (parenIdx <= 0) return null;
  const beforeParen = cleaned.slice(0, parenIdx).trim();
  if (!beforeParen || JAVA_CTRL_PREFIX_RE.test(beforeParen) || /[=;]/.test(beforeParen) || beforeParen.includes("->")) {
    return null;
  }
  const closeIdx = findMatchingParen(cleaned, parenIdx);
  if (closeIdx < 0) return null;
  const afterParen = cleaned.slice(closeIdx + 1).trim();
  const endsSemi = afterParen === ";";
  if (!endsSemi && !/^(?:throws\s+[\w$.<>,\s[\]?&]+)?\{/.test(afterParen)) {
    return null;
  }

  // Strip modifiers and optional generic <...> params from beforeParen
  let rest = beforeParen;
  while (true) {
    const mm = rest.match(JAVA_MODIFIER_RE);
    if (mm) { rest = rest.slice(mm[0].length).trimStart(); continue; }
    if (rest.startsWith("<")) {
      let angle = 0;
      let i = 0;
      for (; i < rest.length; i++) {
        if (rest[i] === "<") angle++;
        else if (rest[i] === ">") { angle--; if (angle === 0) { i++; break; } }
      }
      if (angle !== 0) return null;
      rest = rest.slice(i).trimStart();
      continue;
    }
    break;
  }
  if (!rest || JAVA_CTRL_PREFIX_RE.test(rest)) return null;

  const { ret, name } = splitJavaReturnAndName(rest);
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) return null;
  if (!ret) {
    // Constructor: must open a block (never ';') and start with uppercase class name
    if (endsSemi || !/^[A-Z][\w$]*$/.test(name)) return null;
  } else {
    if (/\b(?:return|throw|new|else|case|yield)\b/.test(ret)) return null;
  }

  const paramsRaw = cleaned.slice(parenIdx + 1, closeIdx).replace(/\s+/g, " ").trim();
  const paramsCompact = paramsRaw.length > 24 ? "..." : paramsRaw;
  const outline = ret ? `${ret} ${name}(${paramsCompact})` : `${name}(${paramsCompact})`;
  const scope = raw.replace(/\s*\{[\s\S]*$/, "").trim();
  return { kind: ret ? "method" : "ctor", opensBlock, endsSemi, scope, outline };
}

function parseJavaFieldDecl(line) {
  let clean = stripLeadingJavaAnnotations(String(line || "").trim());
  if (!clean.endsWith(";")) return null;
  if (JAVA_CTRL_PREFIX_RE.test(clean) || clean.includes("->")) return null;
  clean = clean.slice(0, -1).trim();
  const eqIdx = clean.indexOf("=");
  const lhs = (eqIdx >= 0 ? clean.slice(0, eqIdx) : clean).trim();
  if (!lhs || lhs.includes("(") || hasTopLevelComma(lhs)) return null;
  let rest = lhs;
  while (true) {
    const mm = rest.match(/^(?:public|protected|private|static|final|volatile|transient)\b\s*/);
    if (!mm) break;
    rest = rest.slice(mm[0].length).trimStart();
  }
  const { ret: typePart, name } = splitJavaReturnAndName(rest);
  if (!typePart || !/^[A-Za-z_$][\w$]*$/.test(name)) return null;
  if (/\b(?:return|throw|new|else|case|yield)\b/.test(typePart)) return null;
  return `${typePart} ${name}`;
}

// ══════════════════════════════════════════════════════════════════════
// imports 缓存 — getText() 便宜，扫 imports 贵。按 (uri,version) 缓存
// ══════════════════════════════════════════════════════════════════════
// getText() 便宜，扫 imports 贵


let _importCache = { uri: "", version: -1, imports: "" };

function getCachedImports(document) {
  const uri = document.uri.toString();
  if (_importCache.uri === uri && _importCache.version === document.version) {
    return _importCache.imports;
  }
  _importCache.uri = uri;
  _importCache.version = document.version;
  _importCache.imports = extractImportsFast(document.getText(), document.languageId);
  return _importCache.imports;
}

function extractImportsFast(text, languageId) {
  const lines = String(text || "").split("\n");
  const imports = [];
  const isJava = languageId === "java";
  const maxLines = Math.min(lines.length, isJava ? 300 : 60);
  let inBlockComment = false;

  for (let i = 0; i < maxLines; i++) {
    let line = lines[i].replace(/\r$/, "").trim();
    if (isJava) {
      while (line.length > 0) {
        if (inBlockComment) {
          const endIdx = line.indexOf("*/");
          if (endIdx < 0) { line = ""; break; }
          inBlockComment = false;
          line = line.slice(endIdx + 2).trim();
          continue;
        }
        if (line.startsWith("/*")) {
          const endIdx = line.indexOf("*/", 2);
          if (endIdx < 0) { inBlockComment = true; line = ""; break; }
          line = line.slice(endIdx + 2).trim();
          continue;
        }
        break;
      }
      if (!line || line.startsWith("//")) continue;
      if (/^package\s+[\w.]+\s*;/.test(line)) continue;
      const im = line.match(/^import\s+(?:static\s+)?[\w.*]+\s*;/);
      if (im) {
        imports.push(im[0]);
        continue;
      }
      break;
    } else {
      if (line.startsWith("import ") || line.startsWith("from ")) {
        imports.push(line);
      } else if (imports.length > 0 && line.length === 0) {
        continue;
      } else if (imports.length > 0 && !line.startsWith("#")) {
        break;
      }
    }
  }
  return imports.length > 0 ? imports.join("\n") + "\n\n" : "";
}

// ══════════════════════════════════════════════════════════════════════
// P0 作用域链 — 光标在哪个 class > def 里
// 长函数被 maxPrefixChars 截断后，def 行就丢了，模型不知道自己在哪个函数里
// 把作用域链写进 prompt 头部，模型就知道该用什么 self/参数名
// ══════════════════════════════════════════════════════════════════════

function findScopeChain(document, position) {
  // 估计光标处的上下文缩进：
  // 空行时光标列(VSCode auto-indent 已放好)和上方非空行缩进取大者
  const curLine = safeLineAt(document, position.line).text;
  let ctxIndent;
  if (curLine.trim().length === 0) {
    let aboveIndent = 0;
    for (let i = position.line - 1; i >= 0; i--) {
      const t = safeLineAt(document, i).text;
      if (t.trim().length > 0) { aboveIndent = indentWidth(t.match(/^\s*/)[0], 4); break; }
    }
    ctxIndent = Math.max(position.character, indentWidth(curLine.slice(0, position.character), 4), aboveIndent);
  } else {
    ctxIndent = indentWidth(curLine.match(/^\s*/)[0], 4);
  }
  if (ctxIndent === 0) return []; // 模块级，无外层作用域

  const chain = [];
  let bound = ctxIndent;
  if (document.languageId !== "java") {
    // 向上找缩进逐级减小的 def/class —— 那些才是包住光标的作用域
    for (let i = position.line - 1; i >= 0 && chain.length < 4; i--) {
      const t = safeLineAt(document, i).text;
      const m = t.match(/^(\s*)(?:async\s+def|def|class)\s+\w+/);
      if (m) {
        const w = indentWidth(m[1], 4);
        if (w < bound) {
          chain.unshift(t.trim());
          bound = w;
          if (bound === 0) break;
        }
      }
    }
    return chain;
  }

  for (let i = position.line - 1; i >= 0 && chain.length < 4; i--) {
    const raw = safeLineAt(document, i).text;
    const t = raw.trim();
    if (!t || t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") || t.startsWith("@")) continue;
    const w = indentWidth(raw.match(/^\s*/)[0], 4);
    if (w >= bound) continue;

    let decl = null;
    if (t.includes("{") && !t.endsWith(";")) {
      decl = parseJavaDeclHeader(t);
    } else if (!t.endsWith(";") && !t.endsWith("}") && (t.includes("(") || /\b(?:class|interface|enum|record)\b/.test(t))) {
      let joined = t;
      for (let j = i + 1; j < position.line && j <= i + 12; j++) {
        const nt = safeLineAt(document, j).text.trim();
        if (!nt || nt.startsWith("//") || nt.startsWith("/*") || nt.startsWith("*")) continue;
        joined += " " + nt;
        if (nt.includes("{") || nt.includes(";")) break;
      }
      if (joined.includes("{") && !joined.endsWith(";")) {
        decl = parseJavaDeclHeader(joined);
      }
    }
    if (decl && decl.opensBlock && (decl.kind === "type" || decl.kind === "method" || decl.kind === "ctor")) {
      chain.unshift(decl.scope);
      bound = w;
      if (bound === 0) break;
    }
  }
  return chain;
}

// ══════════════════════════════════════════════════════════════════════
// P1 文件符号大纲 — 文件里所有 def/class 签名
// 模型调函数不瞎编名字（Copilot neighboring tabs 的轻量版）
// 缓存同 imports：(uri, version) 失效重扫
// ══════════════════════════════════════════════════════════════════════

let _outlineCache = { uri: "", version: -1, text: "" };

function getCachedOutline(document) {
  const uri = document.uri.toString();
  if (_outlineCache.uri === uri && _outlineCache.version === document.version) {
    return _outlineCache.text;
  }
  const sigs = [];
  if (document.languageId !== "java") {
    for (const line of document.getText().split("\n")) {
      const m = line.match(/^\s*(?:(?:async\s+)?def\s+\w+\s*\([^)]*\)|class\s+\w+[^:]*):/);
      if (m) sigs.push(m[0].trim().replace(/:\s*$/, ""));
      if (sigs.length >= 30) break; // 防爆 token，30 个签名足够
    }
  } else {
    const lines = document.getText().replace(/\r\n?/g, "\n").split("\n");
    const state = { inBlockComment: false, inTextBlock: false };
    const braceStack = []; // "type" | "block"
    for (let i = 0; i < lines.length && sigs.length < 30; i++) {
      const rawLine = lines[i];
      const wasInCmt = state.inBlockComment || state.inTextBlock;
      const { code, openBraces, closeBraces } = scanJavaLineBraces(rawLine, state);
      const t = code.trim();
      const top = braceStack[braceStack.length - 1];
      let pushedKind = null;

      if (!wasInCmt && t && top !== "block") {
        // Handle multi-line Java method/type signatures that open '{' or ';' on a later line
        let joined = t;
        let lastIdx = i;
        if (
          !t.includes("{") &&
          !t.endsWith(";") &&
          !t.startsWith("package ") &&
          !t.startsWith("import ") &&
          !RE_ANNOTATION_LINE.test(t) &&
          (t.includes("(") || JAVA_TYPE_RE.test(t))
        ) {
          const probeState = { inBlockComment: state.inBlockComment, inTextBlock: state.inTextBlock };
          for (let j = i + 1; j < lines.length && j <= i + 10; j++) {
            const p = scanJavaLineBraces(lines[j], probeState);
            const pt = p.code.trim();
            if (!pt) continue;
            joined += " " + pt;
            lastIdx = j;
            if (p.openBraces > 0 || pt.endsWith(";")) break;
          }
        }
        const decl = parseJavaDeclHeader(joined);
        if (decl) {
          sigs.push(decl.outline);
          if (lastIdx > i) {
            // Advance outer line cursor & brace state past consumed multi-line header
            for (let j = i + 1; j <= lastIdx; j++) {
              const p = scanJavaLineBraces(lines[j], state);
              for (let k = 0; k < p.openBraces; k++) braceStack.push(decl.kind === "type" ? "type" : "block");
              for (let k = 0; k < p.closeBraces; k++) braceStack.pop();
            }
            i = lastIdx;
            continue;
          }
          pushedKind = decl.kind === "type" ? "type" : "block";
        } else if (top === "type" && t.endsWith(";")) {
          const fieldSig = parseJavaFieldDecl(t);
          if (fieldSig) sigs.push(fieldSig);
        }
      }

      for (let k = 0; k < openBraces; k++) braceStack.push(pushedKind || "block");
      for (let k = 0; k < closeBraces; k++) braceStack.pop();
    }
  }
  _outlineCache = { uri, version: document.version, text: sigs.join(" | ") };
  return _outlineCache.text;
}

// ══════════════════════════════════════════════════════════════════════
// P3 最近编辑注入 — Continue recentlyEdited 的轻量版
// 用户刚改过的代码是"下一步要改什么"的最强信号（Cursor 核心卖点）
// 全局环形缓冲跨文件生效；写进 prompt 头部注释
// 预算硬顶 300 字符，防爆 token
// ══════════════════════════════════════════════════════════════════════

const _recentEdits = []; // {uri, filename, line, text, ts}
const RECENT_EDITS_MAX = 20;
const RECENT_EDITS_TTL_MS = 120000;   // 2 分钟前的编辑不算"最近"
const RECENT_EDITS_BUDGET = 300;

function trackEdit(document, contentChanges) {
  if (!contentChanges || contentChanges.length === 0) return;
  if (typeof document.lineAt !== "function") return; // mock 部分事件无完整文档
  const uri = document.uri.toString();
  const filename = document.uri.fsPath
    ? path.basename(document.uri.fsPath)
    : uri.split("/").pop();
  for (const change of contentChanges) {
    const line = change.range?.start?.line;
    if (line === undefined) continue; // 无法定位的编辑不追踪
    // 快照改动后的整行（比 diff 片段可读，模型看得懂上下文）
    const lineText = safeLineAt(document, line).text.trim();
    if (!lineText) continue;
    // 同行的打字爆发只留最新快照（5 次按键 = 1 条记录）
    const last = _recentEdits[_recentEdits.length - 1];
    if (last && last.uri === uri && last.line === line) {
      last.text = lineText;
      last.ts = Date.now();
    } else {
      _recentEdits.push({ uri, filename, line, text: lineText, ts: Date.now() });
      if (_recentEdits.length > RECENT_EDITS_MAX) _recentEdits.shift();
    }
  }
}

function formatRecentEdits(document, position) {
  const now = Date.now();
  const curUri = document.uri.toString();
  // 排除光标±1行的编辑——那部分内容已经在 prefix 里了，重复注入浪费 token
  // 最近编辑的价值在于 prefix 窗口看不到的地方：其他文件、同文件远处
  const fresh = _recentEdits.filter(e =>
    now - e.ts < RECENT_EDITS_TTL_MS &&
    !(e.uri === curUri && Math.abs(e.line - position.line) <= 1)
  );
  if (fresh.length === 0) return "";
  const cmt = commentPrefix(document.languageId);
  const out = [];
  let used = 0;
  for (let i = fresh.length - 1; i >= 0 && out.length < 5; i--) {
    const e = fresh[i];
    const entry = `${cmt}   ${e.filename}:${e.line + 1}: ${e.text}`;
    if (used + entry.length > RECENT_EDITS_BUDGET) break;
    out.unshift(entry);
    used += entry.length;
  }
  return out.length ? `${cmt} 最近编辑:\n${out.join("\n")}\n` : "";
}

// ══════════════════════════════════════════════════════════════════════
// 注释转代码 — Copilot 同款 Next Edit Suggestion
// 光标在注释后 → 模型把注释当指令执行，生成实现代码（走 chat API）
// ══════════════════════════════════════════════════════════════════════
// 注释后自动切 chat API
// 模型把注释当指令执行

// 单行注释识别: # (Python/Shell/Ruby) | // (C 系/JS/TS/Go/Rust) | -- (SQL/Lua/Haskell)
function isCommentLine(s) {
  return /^\s*(?:#|\/\/|--(?:\s|$))/.test(String(s || ""));
}

// 文档字符串开头("""xxx / '''xxx); 仅限 Python (避免与 Java 文本块闭合 """; 冲突)
function isDocstringOpen(s, languageId) {
  if (languageId !== "python") return false;
  const t = String(s || "").trim();
  if (!(t.startsWith('"""') || t.startsWith("'''"))) return false;
  return t.length > 3;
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

function isCommentBlock(document, position) {
  const cfg = config();
  if (!cfg.get("commentToCode")) return false;
  if (!cfg.get("multiLine")) return false;
  if (isInsideJavaTextBlock(document, position)) return false;

  const line = safeLineAt(document, position.line).text;
  const trimmed = line.slice(0, position.character).trim();

  // 注释后空行(含仅缩进的行, 以及中间隔了 @Annotation 的情况) → 触发
  if (trimmed.length === 0) {
    if (position.line === 0) return false;
    let idx = position.line - 1;
    while (idx > 0 && RE_ANNOTATION_LINE.test(safeLineAt(document, idx).text)) idx--;
    const prev = safeLineAt(document, idx).text;
    if (isCommentLine(prev) || isDocstringOpen(prev, document.languageId)) return true;
    return findBlockCommentStart((k) => safeLineAt(document, k).text, idx) >= 0;
  }

  // 注释行上 → 生成下一行
  return isCommentLine(trimmed);
}

// ══════════════════════════════════════════════════════════════════════
// FIM 提示词构造 — prefix(上文) + suffix(下文) + header(文件路径+imports)
// prefix 从函数/类开头截断（不是从中间随机字符开始）
// ══════════════════════════════════════════════════════════════════════
// 对齐 PyCharm/Cursor/Copilot 的上下文策略

//   - 文件路径标注
//   - import 语句（模型知道可用模块）
//   - 从函数/类开头截断

const path = require("path");

function buildContextHeader(document, position) {
  const filename = document.uri.fsPath
    ? path.basename(document.uri.fsPath)
    : document.uri.toString().split("/").pop();
  const cmt = commentPrefix(document.languageId);
  let header = `${cmt} ${filename}\n`;
  // P0: 作用域链——模型知道自己在哪个函数/类里，用对 self/参数名
  if (position) {
    const scope = findScopeChain(document, position);
    if (scope.length > 0) header += `${cmt} 作用域: ${scope.join(" > ")}\n`;
  }
  // P1: 符号大纲——模型调函数不瞎编名字
  const outline = getCachedOutline(document);
  if (outline) header += `${cmt} 符号: ${outline}\n`;
  // P3: 最近编辑——用户刚改过的代码是"下一步改什么"的最强信号
  if (position) header += formatRecentEdits(document, position);
  return header;
}

function extractImports(document) {
  return extractImportsFast(document.getText(), document.languageId);
}

function findPrefixBoundary(text, offset, maxChars, languageId) {
  const rawStart = Math.max(0, offset - maxChars);
  const before = text.slice(0, offset);
  const lines = before.split("\n");
  const lineStarts = new Array(lines.length);
  let acc = 0;
  for (let i = 0; i < lines.length; i++) {
    lineStarts[i] = acc;
    acc += lines[i].length + 1;
  }
  const snapLineStart = (pos) => {
    if (pos <= 0 || before[pos - 1] === "\n") return pos;
    const nextNl = before.indexOf("\n", pos);
    return (nextNl >= 0 && nextNl + 1 < offset) ? nextNl + 1 : pos;
  };

  if (languageId !== "java") {
    for (let i = lines.length - 1; i >= 0; i--) {
      if (RE_FUNC_START.test(lines[i].replace(/\r$/, "").trim())) {
        const pos = lineStarts[i];
        if (pos >= rawStart) return pos;
        return snapLineStart(rawStart);
      }
    }
    return snapLineStart(rawStart);
  }

  let depth = 0;
  let minDepth = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const rawLine = lines[i].replace(/\r$/, "");
    const t = rawLine.trim();
    if (!t || t.startsWith("//") || t.startsWith("/*") || t.startsWith("*")) continue;
    const { braceDelta } = scanJavaLineBraces(rawLine);
    depth -= braceDelta;
    if (depth < minDepth) {
      minDepth = depth;
      if (t.includes("{") && !t.endsWith(";")) {
        let sigLine = i;
        let joined = t;
        let decl = parseJavaDeclHeader(joined);
        if (!decl) {
          for (let j = i - 1; j >= 0 && j >= i - 12; j--) {
            const pt = lines[j].replace(/\r$/, "").trim();
            if (!pt || pt.startsWith("//") || pt.startsWith("/*") || pt.startsWith("*")) continue;
            joined = pt + " " + joined;
            decl = parseJavaDeclHeader(joined);
            if (decl && decl.opensBlock) { sigLine = j; break; }
            if (pt.includes(";") || pt.includes("{") || pt.includes("}")) break;
          }
        }
        if (decl && decl.opensBlock && (decl.kind === "type" || decl.kind === "method" || decl.kind === "ctor")) {
          let winStart = sigLine;
          let inCmt = false;
          while (winStart > 0) {
            const prev = lines[winStart - 1].replace(/\r$/, "").trim();
            if (inCmt) {
              winStart--;
              if (prev.includes("/*")) inCmt = false;
              continue;
            }
            if (RE_ANNOTATION_LINE.test(prev) || prev.startsWith("//")) {
              winStart--;
              continue;
            }
            if (prev.endsWith("*/")) {
              winStart--;
              if (!prev.startsWith("/*")) inCmt = true;
              continue;
            }
            break;
          }
          if (inCmt) winStart = sigLine;
          if (lineStarts[winStart] >= rawStart) return lineStarts[winStart];
          if (lineStarts[sigLine] >= rawStart) return lineStarts[sigLine];
          return snapLineStart(rawStart);
        }
      }
    }
  }
  return snapLineStart(rawStart);
}

function buildFIM(document, position) {
  const cfg = config();
  const full = document.getText();
  const offset = document.offsetAt(position);

  const header = buildContextHeader(document, position);
  const imports = getCachedImports(document);

  // Single-line: only need current-line context (token efficiency)
  const multiLine = cfg.get("multiLine");
  let maxPrefix = multiLine
    ? cfg.get("maxPrefixChars")
    : Math.min(cfg.get("maxPrefixChars"), 800);
  let maxSuffix = multiLine
    ? cfg.get("maxSuffixChars")
    : Math.min(cfg.get("maxSuffixChars"), 200);

  // 全文件模式(2026-07 官方文档: DeepSeek V4 上下文 1M, 缓存命中价 2%):
  // 小文件整篇喂给模型, 不截断——imports/函数定义/下文全保住, 这是"全局补全"的地基。
  // 单行模式保持 800/200 小窗口(快优先), 不参与; 大文件仍按 maxPrefixChars 截断。
  const wholeMax = cfg.get("wholeFileMaxChars") || 0;
  const wholeFile = multiLine && wholeMax > 0 && full.length <= wholeMax;
  const overhead = header.length + (wholeFile ? 0 : imports.length);
  if (wholeFile) {
    maxPrefix = overhead + offset;        // header + 光标前全量
    maxSuffix = full.length - offset;     // 光标后全量
  }

  const prefixStart = wholeFile ? 0 : findPrefixBoundary(full, offset, Math.max(200, maxPrefix - overhead), document.languageId);
  const rawPrefix = full.slice(prefixStart, offset);
  const effectiveImports = (wholeFile || prefixStart === 0) ? "" : imports;
  const prefix = (header + effectiveImports + rawPrefix).slice(-maxPrefix);
  const suffix = full.slice(offset, offset + maxSuffix);

  return { prompt: prefix, suffix: suffix };
}

// ══════════════════════════════════════════════════════════════════════
// 补全结果清洗 — 去 FIM token/markdown/多余空行
// ══════════════════════════════════════════════════════════════════════

function cleanCompletion(text, multiLine) {
  // 先统一换行(CRLF/孤立 CR → LF), 再剥标签/FIM token/围栏, 最后才折叠空行
  // (顺序反了的话, 标签剥掉后留下的空行不会被折叠)
  let cleaned = String(text || "")
    .replace(/\r\n?/g, "\n")
    .replace(RE_DSML_TAIL, "")
    .replace(RE_CURSOR_TAG, "")
    .replace(RE_FIM_END, "")
    .replace(RE_FIM_BEGIN, "")
    .replace(RE_FIM_HOLE, "")
    .replace(RE_EOS, "")
    .replace(RE_EOF, "")
    .replace(RE_MARKDOWN_FENCE, "")
    .replace(RE_MULTIBLANK, "\n\n")
    .trimEnd();
  if (!multiLine) {
    cleaned = cleaned.split("\n")[0].trimEnd();
  }
  return cleaned;
}

// ══════════════════════════════════════════════════════════════════════
// 改正模式(NES/Zeta 范式) — 模型想【改正】你刚写的代码, 而不是续写
// ══════════════════════════════════════════════════════════════════════
// 用户原话: "如果我前面写错了可以给我改正"。
// 没有本模式时, 改正版补全被当成新代码插入旧错行【下面】, 错行永远还在。
// 借鉴 Zed Zeta/Cursor NES: 给补全项带 range 覆盖旧行, 接受 = 替换。
// 安全门: 被改的行必须在 P3 最近编辑缓冲里——改正目标几乎总是刚写的代码,
// 避免把"长得像的新行"误判成改正(那是真数据丢失)。

// 行相似度: 公共前缀+后缀占比。"total = 0" vs "total = 1" → 8/9 ≈ 0.89
function lineSimilarity(a, b) {
  if (!a.length || !b.length) return 0;
  const minLen = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  return (prefix + suffix) / Math.max(a.length, b.length);
}

// 模型改正/重复前常先输出解释性注释("# 这里应该是…" / "// fix: …")。
// 注释行不参与和 doc 代码行的对齐(注释 vs 代码相似度≈0, 会把对齐打飞),
// 但注释本身保留在最终文本里——用户能看到模型的解释。
// 返回首个非注释行的下标。
function firstCodeLineIndex(compLines) {
  let i = 0;
  while (i < compLines.length - 1) {
    const t = compLines[i].trim();
    if (t.startsWith("#") || t.startsWith("//")) { i++; continue; }
    break;
  }
  return i;
}

// 检测补全的前几行是否构成"对光标前几行的改正"。
// 返回 { startLine } — 被改正区域的起点行; 不构成改正返回 null。
function detectCorrectionRange(compLines, document, position) {
  // 光标行前缀非空 = 正在续写当前行, 不判改正(与 0a 同一前提)
  const curLineText = safeLineAt(document, position.line).text;
  if (curLineText.slice(0, position.character).trim() !== "") return null;

  // 最近编辑过的行集合(Zeta 范式: 改正目标几乎总是刚写/刚改的代码)
  const now = Date.now();
  const uri = document.uri.toString();
  const recentLines = new Set();
  for (const e of _recentEdits) {
    if (e.uri === uri && now - e.ts < RECENT_EDITS_TTL_MS) recentLines.add(e.line);
  }
  if (recentLines.size === 0) return null;

  const tok = (s) => s.match(/[A-Za-z_$][\w$]*|\d+(?:\.\d+)?|[^\s\w]/g) || [];
  const memberCalls = (s) => (s.match(/\.[A-Za-z_$][\w$]*\s*\(/g) || []).join("|");

  // 从长到短试 k 行: 每行要么与 doc 精确相同, 要么"相似但不同"且是最近编辑行
  // 前导注释行跳过对齐(注释保留在最终文本里)
  const codeStart = firstCodeLineIndex(compLines);
  const codeLines = compLines.slice(codeStart);
  const maxK = Math.min(codeLines.length - 1, 3, position.line);
  for (let k = maxK; k >= 1; k--) {
    const startLine = position.line - k;
    let similarCount = 0;
    let valid = true;
    for (let i = 0; i < k; i++) {
      const docLine = safeLineAt(document, startLine + i).text.trim();
      const compLine = codeLines[i].trim();
      if (compLine === docLine) continue;                    // 精确重复, 不算改正
      if (!recentLines.has(startLine + i)) { valid = false; break; }
      if (lineSimilarity(compLine, docLine) < 0.85) { valid = false; break; }
      if (tok(compLine).length !== tok(docLine).length) { valid = false; break; }
      // 顺序调用不同方法(如 verify(repo).save(...) vs verify(repo).delete(...), dto.setA(...) vs dto.setB(...))是下一行而非纠错
      if (docLine.endsWith(";") && compLine.endsWith(";")) {
        const dm = memberCalls(docLine);
        const cm = memberCalls(compLine);
        if (dm && cm && dm !== cm) { valid = false; break; }
      }
      similarCount++;
    }
    // 至少一行"相似但不同"(全精确重复是 0a 的活, 轮不到我们)
    if (valid && similarCount >= 1) {
      return { startLine };
    }
  }
  return null;
}

// 构造补全项: 构成改正 → range 覆盖旧行(接受=替换); 否则普通插入。
// 三个产出补全项的路径(chat/cache/FIM)统一走这里。
function makeCorrectionAwareItem(final, document, position) {
  const corr = detectCorrectionRange(final.split("\n"), document, position);
  // 光标严格在空白行缩进内部: range 覆盖光标后剩余缩进(唯一的非改正 range 场景)
  const indentRange = indentReplaceRange(document, position);
  if (corr) {
    dbg(`correction mode: replacing from line ${corr.startLine}`);
    return makeCompletionItem(final, new vscode.Range(
      new vscode.Position(corr.startLine, 0), indentRange ? indentRange.end : position));
  }
  return makeCompletionItem(final, indentRange);
}

// ══════════════════════════════════════════════════════════════════════
// 后处理 — 去重(模型把下文重抄) + 缩进对齐(模型不知道你在几层)
// ══════════════════════════════════════════════════════════════════════

function scanLineMetrics(s) {
  let paren = 0, bracket = 0, brace = 0;
  let quote = null;
  let codeOnly = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === "\\") { i++; continue; }
      if (c === quote) quote = null;
      else if (c === "\n") quote = null;
      continue;
    }
    if (c === "/" && s[i + 1] === "/") {
      const nl = s.indexOf("\n", i);
      if (nl < 0) break;
      i = nl;
      continue;
    }
    if (c === "/" && s[i + 1] === "*") {
      const endC = s.indexOf("*/", i + 2);
      if (endC < 0) break;
      i = endC + 1;
      continue;
    }
    if (c === '"' && s.startsWith('"""', i)) {
      const endTb = s.indexOf('"""', i + 3);
      if (endTb < 0) break;
      i = endTb + 2;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === "(") paren++;
    else if (c === ")") paren--;
    else if (c === "[") bracket++;
    else if (c === "]") bracket--;
    else if (c === "{") brace++;
    else if (c === "}") brace--;
    codeOnly += c;
  }
  const badness = Math.abs(paren) + Math.abs(bracket) + Math.abs(brace);
  const doubleSemi = /;\s*;/.test(codeOnly) && !/\bfor\s*\(/.test(codeOnly);
  const doubleComma = /,\s*,/.test(codeOnly);
  return { paren, bracket, brace, unterminatedQuote: quote, badness, doubleSemi, doubleComma };
}

// 探测文档缩进单位:
//   tab 行占多数 → "\t"(按 4 列折算);
//   否则取空格缩进: 有 2 用 2, 有 4(或全是 4 的倍数)用 4, 再否则取最小的 ≥2 缩进; 兜底 4 空格。
//   文档里没有任何可参考的缩进行时, 依次参考光标行缩进、补全自身缩进。
function detectIndentUnit(document, cursorIndent, completionLines) {
  const docLines = document.getText().replace(/\r\n?/g, "\n").split("\n");
  let tabCount = 0;
  const spaceSizes = [];
  for (let i = 0; i < Math.min(docLines.length, 200); i++) {
    const m = docLines[i].match(/^([ \t]+)\S/);
    if (!m) continue;
    if (m[1].startsWith("\t")) { tabCount++; continue; }
    spaceSizes.push(m[1].length);
  }
  if (tabCount > 0 && tabCount > spaceSizes.length) return { indentUnit: "\t", unitCols: 4 };
  const pickSpaces = (sizes) => {
    const ge2 = sizes.filter((n) => n >= 2);
    if (ge2.length === 0) return null;
    if (ge2.includes(2)) return 2;
    if (ge2.includes(4) || ge2.every((n) => n % 4 === 0)) return 4;
    return Math.min(...ge2);
  };
  const fromDoc = pickSpaces(spaceSizes);
  if (fromDoc) return { indentUnit: " ".repeat(fromDoc), unitCols: fromDoc };
  // 文档无缩进参考: 光标行缩进
  if (cursorIndent.startsWith("\t")) return { indentUnit: "\t", unitCols: 4 };
  if (/^ +$/.test(cursorIndent)) {
    const n = cursorIndent.length;
    const unit = n % 4 === 0 ? 4 : n % 2 === 0 ? 2 : 4;
    return { indentUnit: " ".repeat(unit), unitCols: unit };
  }
  // 再看补全自身
  const compIndents = (completionLines || [])
    .map((l) => (l.match(/^([ \t]+)\S/) || [])[1])
    .filter(Boolean);
  if (compIndents.some((s) => s.startsWith("\t"))) return { indentUnit: "\t", unitCols: 4 };
  const fromComp = pickSpaces(compIndents.map((s) => s.length));
  if (fromComp) return { indentUnit: " ".repeat(fromComp), unitCols: fromComp };
  return { indentUnit: "    ", unitCols: 4 };
}

// 光标严格位于【空白行】的缩进内部(列 < 缩进长度)时, 补全项需要 range 覆盖光标后剩余的缩进,
// 否则剩余缩进会被挤到插入文本最后一行的末尾("    b = 2  ")。其他场景一律不带 range。
function indentReplaceRange(document, position) {
  const line = safeLineAt(document, position.line).text;
  if (line.trim() !== "") return undefined;
  if (position.character >= line.length) return undefined;
  return new vscode.Range(position, new vscode.Position(position.line, line.length));
}

// Python 块语句行(以 : 结尾) —— 行尾补全若无前导换行且非缩进, 需要补 \n
const RE_PY_BLOCK_LINE = /^\s*(?:(?:async\s+)?(?:def|for|with)|class|if|elif|else|while|try|except|finally|match|case)\b.*:\s*$/;
// 补全首行"像代码语句"(用于注释行尾: 模型直接吐下一行代码却没带换行)
const RE_CODE_STATEMENT_START = /^(?:(?:return|import|from|def|class|const|let|var|function|if|for|while|async|await|print|func|fn|pub|package|try|with|raise|throw|yield|export|public|private|static|protected|final|switch)\b|[A-Za-z_$][\w$.<>\[\]?, ]*\s+[A-Za-z_$][\w$]*\s*(?:=|;)|[A-Za-z_$][\w$.]*\s*(?:[-+*/]?=(?!=)|\())/;

function postProcessCompletion(cleaned, document, position) {
  if (!cleaned) return cleaned;
  cleaned = String(cleaned).replace(/\r\n?/g, "\n");

  const curLine = safeLineAt(document, position.line).text;
  const charIdx = position.character;

  // 0. 前缀去重 — 模型把光标前已写好的代码又输出一遍时裁掉
  //    用户痛点: 前面写了2行正确代码, 补全又原样重复一遍
  //    边界: 只裁"精确重复"(trim后相同); 模型想改正用户代码时输出不同, 不会误裁
  {
    // 0a. 整行重复: 补全的前 k 行 == 光标前 k 行 → 丢这 k 行
    //     仅在光标行前缀为空时启用——否则补全首行是当前行的延续, 不是重复
    //     前导注释行跳过对齐但保留在结果里(模型的解释是有价值的)
    //     空行不算重复("" === "" 会把模型有意输出的前导空行误裁)
    const curPrefix = curLine.slice(0, charIdx).trim();
    if (curPrefix === "" && cleaned.includes("\n")) {
      const compLines = cleaned.split("\n");
      const codeStart = firstCodeLineIndex(compLines);
      const codeLines = compLines.slice(codeStart);
      let drop = 0;
      const maxK = Math.min(codeLines.length - 1, 10);
      for (let k = maxK; k >= 1; k--) {
        const startLine = position.line - k;
        if (startLine < 0) continue;
        let ok = true;
        for (let i = 0; i < k; i++) {
          const compT = codeLines[i].trim();
          const docLine = safeLineAt(document, startLine + i).text;
          if (compT === "" || compT !== docLine.trim()) { ok = false; break; }
        }
        if (ok) { drop = k; break; }
      }
      if (drop > 0) {
        // 前导注释 + 丢行后的剩余代码
        cleaned = compLines.slice(0, codeStart).concat(codeLines.slice(drop)).join("\n");
        if (!cleaned.trim()) return "";
      }
    }
    // 0a-ann. 光标前紧邻 @Annotation 行时, 剥掉补全开头重复输出的同名注解(如 @Transactional(...) / @Override)
    if (curPrefix === "" && position.line > 0) {
      const prevAnns = new Set();
      for (let ln = position.line - 1; ln >= 0; ln--) {
        const lt = safeLineAt(document, ln).text;
        if (!RE_ANNOTATION_LINE.test(lt)) break;
        const am = lt.match(/^\s*@([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)/);
        if (am) prevAnns.add(am[1]);
      }
      if (prevAnns.size > 0) {
        const compLines = cleaned.split("\n");
        const codeStart = firstCodeLineIndex(compLines);
        let idx = codeStart;
        const keptAnns = [];
        let droppedAnn = false;
        while (idx < compLines.length) {
          const lt = compLines[idx];
          if (lt.trim() === "") { idx++; continue; }
          if (!RE_ANNOTATION_LINE.test(lt)) break;
          const am = lt.match(/^\s*@([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)/);
          if (am && prevAnns.has(am[1])) {
            droppedAnn = true;
          } else {
            keptAnns.push(lt);
          }
          idx++;
        }
        if (droppedAnn && idx < compLines.length) {
          cleaned = compLines.slice(0, codeStart).concat(keptAnns, compLines.slice(idx)).join("\n");
          if (!cleaned.trim()) return "";
        }
      }
    }
    // 0b. 行内重叠: 补全开头与光标前文本尾部重叠(如光标在 "pri" 后, 模型输出 "print(x)")
    //     replacePartialWord=true 时跳过——range 替换机制需要完整词
    if (!config().get("replacePartialWord")) {
      const before = document
        .getText(new vscode.Range(new vscode.Position(0, 0), position))
        .replace(/\r\n?/g, "\n");
      if (before.endsWith(".") && !before.endsWith("..") && /^\.[A-Za-z_$]/.test(cleaned)) {
        cleaned = cleaned.slice(1);
        if (!cleaned.trim()) return "";
      }
      const maxLen = Math.min(cleaned.length, before.length, 120);
      for (let len = maxLen; len >= 3; len--) {
        const prefixCand = cleaned.slice(0, len);
        if (/\S/.test(prefixCand) && before.endsWith(prefixCand)) {
          cleaned = cleaned.slice(len);
          break;
        }
      }
      if (!cleaned.trim()) return "";
    }
  }

  // 1. Dedup — trim prefix that already appears right after cursor
  const endPos = document.positionAt(document.getText().length);
  const suffix = document.getText(new vscode.Range(position, endPos)).replace(/\r\n?/g, "\n");
  if (suffix) {
    // Try each prefix length from longest to shortest
    for (let len = Math.min(cleaned.length, suffix.length, 40); len >= 2; len--) {
      const candidate = cleaned.slice(0, len);
      if (/\S/.test(candidate) && suffix.startsWith(candidate)) {
        cleaned = cleaned.slice(len);
        break;
      }
    }
    if (!cleaned) return "";
  }

  // 1b. Tail overlap dedup against auto-closed brackets/quotes/semicolons on rest of line
  const afterOnLineCur = curLine.slice(charIdx);
  if (afterOnLineCur.length > 0) {
    const beforeOnLineCur = curLine.slice(0, charIdx);
    if (!isCommentLine(beforeOnLineCur)) {
      const mBase = scanLineMetrics(beforeOnLineCur);
      const maxOverlap = Math.min(cleaned.length, afterOnLineCur.length);
      for (let len = maxOverlap; len >= 1; len--) {
        const tail = cleaned.slice(-len);
        if (!/^[)\]}'";,\s]/.test(tail)) continue;
        if (afterOnLineCur.slice(0, len) !== tail) continue;
        const rem = cleaned.slice(0, -len);
        if (!rem.length) continue;
        if ((tail.startsWith('"') || tail.startsWith("'")) && rem.endsWith("\\")) continue;
        const mRem = scanLineMetrics((mBase.unterminatedQuote || "") + rem);
        const mWithout = scanLineMetrics(beforeOnLineCur + cleaned + afterOnLineCur);
        const mWith = scanLineMetrics(beforeOnLineCur + rem + afterOnLineCur);
        if (mWithout.unterminatedQuote === null && mWith.unterminatedQuote !== null) continue;
        const quoteFixed = mWithout.unterminatedQuote !== null && mWith.unterminatedQuote === null;
        if (/[)\]}]/.test(tail) && (mRem.paren > 0 || mRem.bracket > 0 || mRem.brace > 0)) continue;
        if (mWith.badness > mWithout.badness) continue;
        const delimImproved =
          quoteFixed ||
          mWith.badness < mWithout.badness ||
          (mWithout.doubleSemi && !mWith.doubleSemi) ||
          (mWithout.doubleComma && !mWith.doubleComma) ||
          /^\s+$/.test(tail);
        if (delimImproved) {
          cleaned = rem;
          break;
        }
      }
      if (!cleaned) return "";
    }
  }

  // 1c. Multi-line trailing closing line dedup against immediate suffix start
  if (cleaned.includes("\n") && afterOnLineCur.trim() === "") {
    const sufNl = suffix.indexOf("\n");
    if (sufNl >= 0) {
      const sufRestLines = suffix.slice(sufNl + 1).split("\n");
      const firstSufIdx = sufRestLines.findIndex((l) => l.trim().length > 0);
      const firstSufTrim = firstSufIdx >= 0 ? sufRestLines[firstSufIdx].trim() : "";
      if (firstSufTrim === "}" || (document.languageId === "java" && /^"""\s*;?$/.test(firstSufTrim))) {
        const compLines = cleaned.split("\n");
        const countCodeBraces = (text) => {
          const st = { inBlockComment: false, inTextBlock: false };
          let d = 0;
          for (const ln of text.split("\n")) d += scanJavaLineBraces(ln, st).braceDelta;
          return d;
        };
        const beforeDoc = document
          .getText(new vscode.Range(new vscode.Position(0, 0), position))
          .replace(/\r\n?/g, "\n");
        let changed = false;
        while (compLines.length > 1) {
          let lastIdx = compLines.length - 1;
          while (lastIdx >= 0 && compLines[lastIdx].trim() === "") lastIdx--;
          if (lastIdx <= 0) break;
          const lastTrim = compLines[lastIdx].trim();
          if (firstSufTrim === "}" && lastTrim === "}") {
            if (countCodeBraces(compLines.slice(0, lastIdx + 1).join("\n")) < 0) {
              compLines.length = lastIdx;
              changed = true;
              continue;
            }
          } else if (
            document.languageId === "java" &&
            /^"""\s*;?$/.test(firstSufTrim) &&
            lastTrim === firstSufTrim
          ) {
            const beforeTb = (beforeDoc.match(/"""/g) || []).length;
            const compTb = (compLines.slice(0, lastIdx + 1).join("\n").match(/"""/g) || []).length;
            if (beforeTb % 2 === 1 && compTb % 2 === 1) {
              compLines.length = lastIdx;
              changed = true;
              continue;
            }
          }
          break;
        }
        if (changed) {
          cleaned = compLines.join("\n").trimEnd();
          if (!cleaned.trim()) return "";
        }
      }
    }
  }

  // 2. Fix indentation — 光标在缩进行(列 0 / 缩进内部 / 缩进末尾)时对齐到光标行缩进
  //    VSCode 在 position 处插入, 光标前已有的缩进会保留——首行只能补"缺的那部分",
  //    否则就是 cursorIndent + cursorIndent 的双重缩进。
  const cursorIndent = curLine.match(/^[ \t]*/)[0];
  if (cursorIndent.length > 0 && charIdx <= cursorIndent.length) {
    const lineBlank = curLine.trim() === "";
    const insideIndent = lineBlank && charIdx < cursorIndent.length; // 有 range 覆盖光标后剩余缩进
    const { indentUnit, unitCols } = detectIndentUnit(document, cursorIndent, cleaned.split("\n"));
    const cursorCols = indentWidth(cursorIndent, unitCols);
    const beforeOnLine = curLine.slice(0, charIdx);
    const beforeCols = indentWidth(beforeOnLine, unitCols);

    if (!cleaned.includes("\n")) {
      // 单行: 去掉与光标前已有缩进重复的部分, 保留比光标更深的缩进
      const m = cleaned.match(/^[ \t]+/);
      if ((charIdx > 0 && m) || insideIndent) {
        const modelCols = m ? indentWidth(m[0], unitCols) : 0;
        const extraCols = Math.max(0, modelCols - cursorCols);
        const target = cursorIndent + indentUnit.repeat(Math.round(extraCols / unitCols));
        cleaned = target.slice(charIdx) + cleaned.slice(m ? m[0].length : 0);
      }
    } else {
      const lines = cleaned.split("\n");
      const indentOf = (l) => l.match(/^[ \t]*/)[0];
      const firstNonEmpty = lines.findIndex((l) => l.trim().length > 0);
      if (firstNonEmpty >= 0) {
        const modelFirstCols = indentWidth(indentOf(lines[firstNonEmpty]), unitCols);
        // 模型的"锚点缩进": 后续行相对它计算深浅
        let modelAnchorCols = modelFirstCols;
        let extraFluentUnits = 0;
        if (
          firstNonEmpty === 0 &&
          lines[0].trimStart().startsWith(".") &&
          modelFirstCols > cursorCols
        ) {
          // 流式链续行(+8 缩进): 保留相对于光标缩进的额外链式缩进, 避免首行被压平
          const extraCols = Math.min(8, modelFirstCols - cursorCols);
          extraFluentUnits = Math.max(0, Math.round(extraCols / unitCols));
          modelAnchorCols = modelFirstCols - extraFluentUnits * unitCols;
        } else if (firstNonEmpty === 0 && modelFirstCols === 0 && beforeCols > 0) {
          // 首行无缩进(模型知道光标已在缩进后, 或被 0b 裁掉了重复缩进):
          // 后续行可能是"相对 0"(首行是块开头, 下一行 +1 级), 也可能是"文件绝对缩进"
          const refCols = lineBlank ? cursorCols : beforeCols;
          const laterCols = lines
            .slice(1)
            .filter((l) => l.trim().length > 0)
            .map((l) => indentWidth(indentOf(l), unitCols));
          if (
            laterCols.length === 0 ||
            Math.min(...laterCols) === 0 ||
            (Math.max(...laterCols) <= refCols && /[:{([]\s*$/.test(lines[0].trimEnd()))
          ) {
            modelAnchorCols = 0;
          } else {
            modelAnchorCols = refCols;
          }
        }
        const extraFluentIndent = indentUnit.repeat(extraFluentUnits);

        for (let i = firstNonEmpty; i < lines.length; i++) {
          if (lines[i].trim().length === 0) continue;
          if (i === firstNonEmpty) {
            // 首行: 光标前已有 charIdx 个缩进字符, 只补剩下的(消灭双重缩进)
            if (i === 0 && charIdx > 0) lines[0] = cursorIndent.slice(charIdx) + extraFluentIndent + lines[0].trimStart();
            else lines[i] = cursorIndent + extraFluentIndent + lines[i].trimStart();
            continue;
          }
          // 后续行: 保留相对锚点的深浅, 按列宽换算成缩进单位后重定基到光标缩进
          const relCols = indentWidth(indentOf(lines[i]), unitCols) - modelAnchorCols;
          let newIndent;
          if (relCols >= 0) {
            newIndent = cursorIndent + indentUnit.repeat(Math.max(0, Math.round(relCols / unitCols)));
          } else {
            const totalUnits = Math.max(
              0,
              Math.round(cursorCols / unitCols) - Math.round(Math.abs(relCols) / unitCols)
            );
            newIndent = indentUnit.repeat(totalUnits);
          }
          lines[i] = newIndent + lines[i].trimStart();
        }
        cleaned = lines.join("\n");
      }
    }
  }

  // P2a. 复读循环截断 — 模型陷入重复时同一非空行连续出现3+次
  // （Continue processSingleLineCompletion 同款思路）
  if (cleaned.includes("\n")) {
    const lines = cleaned.split("\n");
    for (let i = 2; i < lines.length; i++) {
      const t = lines[i].trim();
      if (t.length > 3 && t === lines[i - 1].trim() && t === lines[i - 2].trim()) {
        cleaned = lines.slice(0, i - 1).join("\n").trimEnd();
        break;
      }
    }
    if (!cleaned.trim()) return "";
  }

  // P2b. 括号整体配平 — 模型被 maxTokens 截断时括号不收尾
  // （Continue processSingleLineCompletion 的 bracket balance 思路）
  // 开括号 > 闭括号 = 表达式没写完：从尾部丢行直到配平(完全配平的前缀优先)；
  // 首行就开了块 { 导致永远配不平时, 退而保留"( [ 深度恰为 0"的最长行前缀(只剩块 { 未闭合);
  // 连这样的前缀都没有(未闭合的 ( [ 表达式)才不显示
  // （显示半个未闭合表达式会和编辑器自动闭括号打架）
  if (cleaned.includes("\n")) {
    const countB = (s, re) => (s.match(re) || []).length;
    let opens = countB(cleaned, /[([{]/g);
    let closes = countB(cleaned, /[)\]}]/g);
    if (opens > closes) {
      const allLines = cleaned.split("\n");
      const lines = allLines.slice();
      while (lines.length > 1 && opens > closes) {
        lines.pop();
        const t = lines.join("\n");
        opens = countB(t, /[([{]/g);
        closes = countB(t, /[)\]}]/g);
      }
      if (opens <= closes) {
        cleaned = lines.join("\n").trimEnd();
      } else {
        // 回退: 最长的、末行结束时 ( [ 深度恰为 0 的行前缀
        let depth = 0;
        let keep = 0;
        for (let i = 0; i < allLines.length; i++) {
          depth += countB(allLines[i], /[([]/g) - countB(allLines[i], /[)\]]/g);
          if (depth === 0 && allLines[i].trim().length > 0) keep = i + 1;
        }
        cleaned = keep > 0 ? allLines.slice(0, keep).join("\n").trimEnd() : "";
      }
      if (!cleaned.trim()) return "";
    }
  }

  // 3. 行尾补全的换行处理 — 光标在一行代码末尾(后面没东西)
  {
    const beforeOnLine = curLine.slice(0, charIdx);
    const afterOnLine = curLine.slice(charIdx);
    if (beforeOnLine.trim().length > 0 && afterOnLine.trim().length === 0) {
      // 模型给的是"下一行的缩进代码"却没带换行(Chat-FIM 常见)
      const isIndentedNextLine = /^(?: {2,}|\t+)[ \t]*\S/.test(cleaned);
      // 例外: 行尾注释(PEP8 两空格 + #)本来就该留在同一行
      const isInlineComment =
        !cleaned.includes("\n") && /^(?: {2,}|\t+)(?:#|\/\/|\/\*|--)/.test(cleaned);
      if (!config().get("multiLine")) {
        // 单行模式不能插入换行; 把下一行的语句体粘在当前行尾("def f():    return x")
        // 是坏代码——宁可不显示
        if (isIndentedNextLine && !isInlineComment) return "";
      } else if (!cleaned.startsWith("\n")) {
        const isCFamily = C_FAMILY_LANGS.has(document.languageId);
        const isAnyInlineComment = !cleaned.includes("\n") && /^\s*(?:#|\/\/|\/\*|--)/.test(cleaned);
        if (isIndentedNextLine && !isInlineComment) {
          cleaned = "\n" + cleaned;
        } else if (RE_PY_BLOCK_LINE.test(beforeOnLine) && /^\S/.test(cleaned)) {
          // "def f(x):" + "return x" → 换行并缩进到块体(模型给的是相对 0 的缩进)
          const lineIndent = curLine.match(/^[ \t]*/)[0];
          const { indentUnit } = detectIndentUnit(document, lineIndent, cleaned.split("\n"));
          const bodyIndent = lineIndent + indentUnit;
          cleaned = "\n" + cleaned
            .split("\n")
            .map((l) => (l.trim().length > 0 ? bodyIndent + l : l))
            .join("\n");
        } else if (isCFamily && !isCommentLine(beforeOnLine) && /^\S/.test(cleaned) && !isAnyInlineComment) {
          const trimmedBefore = beforeOnLine.trimEnd();
          const lineIndent = curLine.match(/^[ \t]*/)[0];
          const { indentUnit, unitCols } = detectIndentUnit(document, lineIndent, cleaned.split("\n"));
          const prependLines = (baseIndent) => {
            const baseCols = indentWidth(baseIndent, unitCols);
            const ls = cleaned.split("\n");
            const laterCols = ls
              .slice(1)
              .filter((l) => l.trim().length > 0)
              .map((l) => indentWidth(l.match(/^[ \t]*/)[0], unitCols));
            if (laterCols.length === 0 || Math.min(...laterCols) < baseCols) {
              return "\n" + ls.map((l) => (l.trim().length > 0 ? baseIndent + l : l)).join("\n");
            }
            return "\n" + baseIndent + ls[0] + "\n" + ls.slice(1).join("\n");
          };
          if (RE_ANNOTATION_LINE.test(beforeOnLine)) {
            cleaned = prependLines(lineIndent);
          } else if (
            document.languageId === "java" &&
            trimmedBefore.endsWith('"""') &&
            (beforeOnLine.match(/"""/g) || []).length % 2 === 1
          ) {
            cleaned = prependLines(lineIndent + indentUnit);
          } else if (
            trimmedBefore.endsWith("{") &&
            !(!cleaned.includes("\n") && /\}\s*;?\s*$/.test(cleaned))
          ) {
            cleaned = prependLines(lineIndent + indentUnit);
          } else if (
            trimmedBefore.endsWith(";") &&
            !/\bfor\s*\([^)]*$/.test(trimmedBefore)
          ) {
            cleaned = prependLines(lineIndent);
          }
        } else if (
          isCommentLine(beforeOnLine) &&
          /\S$/.test(beforeOnLine) &&
          cleaned.includes("\n") &&
          RE_CODE_STATEMENT_START.test(cleaned)
        ) {
          // 注释行尾: 模型直接吐出下一行的代码 → 换行, 不能把代码吞进注释里
          cleaned = "\n" + cleaned;
        }
      }
    }
  }

  return cleaned;
}

// ══════════════════════════════════════════════════════════════════════
// DeepSeek FIM API — SSE 流式 + 早停(5-8 token) + 429/5xx 重试
// ══════════════════════════════════════════════════════════════════════

let _activeRequest = null;
const DEFAULT_FIM_URL = "https://api.deepseek.com/beta/completions";

// 顺替在途请求: 标记 _superseded 后 destroy, 其 finish 会 resolve(null) 而不是 reject "socket hang up"
function supersedeActiveRequest() {
  if (!_activeRequest) return;
  const prev = _activeRequest;
  _activeRequest = null;
  prev._superseded = true;
  try { prev.destroy(); } catch {}
}

// 非 200(或 200 HTML) 响应: 收集错误体(UTF-8 安全), 抽取 error.message, 带 statusCode reject
function collectErrorBody(res, finish) {
  const errDecoder = new StringDecoder("utf8");
  let errData = "";
  res.on("data", (c) => { errData += errDecoder.write(c); });
  res.on("end", () => {
    errData += errDecoder.end();
    let msg = res.statusCode === 200
      ? "HTTP 200 text/html (proxy/portal page?)"
      : `HTTP ${res.statusCode}`;
    try {
      msg = JSON.parse(errData).error?.message || msg;
    } catch {}
    const err = new Error(msg);
    err.statusCode = res.statusCode;
    finish(err, true);
  });
  res.on("aborted", () => finish(makeAbortError(), true));
  res.on("error", (e) => finish(e, true));
}

function makeAbortError() {
  const err = new Error("aborted");
  err.code = "ECONNRESET";
  return err;
}

function makeTimeoutError() {
  const err = new Error("timeout");
  err.code = "ETIMEDOUT";
  return err;
}
function isChatFimBase(apiBase) {
  // 空 apiBase = 默认的 DeepSeek 原生 FIM 端点(不是 Chat-FIM)
  const b = String(apiBase || "").trim().split(/[?#]/)[0].replace(/\/+$/, "");
  if (!b) return false;
  return b.endsWith("/chat/completions") || !b.endsWith("/completions");
}

function resolveChatUrl(apiBase) {
  const raw = String(apiBase || "").trim() || "https://api.deepseek.com/beta/completions";
  // query string(如 ?api-version=...)原样保留到最终 URL 尾部
  const qIdx = raw.search(/[?#]/);
  const query = qIdx >= 0 ? raw.slice(qIdx) : "";
  const b = (qIdx >= 0 ? raw.slice(0, qIdx) : raw).replace(/\/+$/, "");
  let url;
  if (b.endsWith("/chat/completions")) url = b;
  else if (/(?:\/beta|\/v1)?\/completions$/.test(b)) {
    url = b.replace(/(?:\/beta|\/v1)?\/completions$/, "/v1/chat/completions");
  } else if (b.endsWith("/v1")) url = b + "/chat/completions";
  else url = b + "/v1/chat/completions";
  return url + query;
}

function requestTransport(urlStr) {
  return /^http:\/\//i.test(String(urlStr || "")) ? http : https;
}

function requestFIM(prompt, suffix, cancelToken, languageId = "") {
  const cfg = config();
  const key = cfg.get("apiKey");
  if (!key) return Promise.reject(new Error("No API key"));

  const multiLine = cfg.get("multiLine");
  const rawMaxTokens = cfg.get("maxTokens");
  const effectiveMaxTokens =
    languageId === "java" && multiLine && (rawMaxTokens || 80) <= 80
      ? Math.max(rawMaxTokens || 80, 180)
      : rawMaxTokens;
  // Smart stop tokens: single-line stops at newline; multi-line stops at
  // 3-blank-line boundary (PEP 8: two blank lines between top-level defs).
  // Using \n\n was too aggressive — it cut off return statements that
  // follow a blank separator line within a function body.
  const stops = multiLine ? ["\n\n\n"] : ["\n"];
  const extraStops = cfg.get("stopTokens") || [];

  const apiBase = cfg.get("apiBase");
  const isChatFim = isChatFimBase(apiBase);
  const targetUrl = isChatFim ? resolveChatUrl(apiBase) : (String(apiBase || "").trim() || DEFAULT_FIM_URL);

  const body = JSON.stringify(
    isChatFim
      ? {
          model: cfg.get("model"),
          messages: [
            {
              role: "system",
              content:
                "You are a code completion engine. Given code with a <CURSOR> marker, output ONLY the exact code to insert at <CURSOR>. Preserve leading newlines and indentation if the completion starts on a new line. Do not repeat surrounding code, do not wrap in markdown fences, and do not add explanations.",
            },
            {
              role: "user",
              content: prompt + "<CURSOR>" + suffix,
            },
          ],
          max_tokens: effectiveMaxTokens,
          temperature: cfg.get("temperature"),
          stream: true,
          stop: [...stops, ...extraStops],
          thinking: { type: "disabled" },
        }
      : {
          model: cfg.get("model"),
          prompt,
          suffix,
          max_tokens: effectiveMaxTokens,
          temperature: cfg.get("temperature"),
          stream: true,
          stop: [...stops, ...extraStops],
        }
  );

  statBump("requests");

  return new Promise((resolve, reject) => {
    // 新请求顶替旧请求: 先标记 superseded 再 destroy——旧请求随后触发的
    // "socket hang up"/"aborted" 错误会被 finish 识别并 resolve(null), 而不是 reject
    supersedeActiveRequest();

    let done = false;
    let accumulated = "";
    let buffer = "";
    let tokenCount = 0;
    let req = null;
    const decoder = new StringDecoder("utf8"); // 多字节 UTF-8(中文/emoji)跨 TCP 分片不乱码

    const finish = (value, isError) => {
      if (done) return;
      done = true;
      if (_activeRequest === req) _activeRequest = null;
      if (isError && req && req._superseded) { resolve(null); return; }
      if (isError) reject(value);
      else resolve(value);
    };

    // 处理一个 SSE 事件; 返回 true 表示请求已结束
    const handleEvent = (event) => {
      const line = event.split("\n").find((l) => l.startsWith("data:"));
      if (!line) return false;
      const payload = line.slice(5).trim(); // "data: {...}" 与 "data:{...}" 都合规
      if (payload === "[DONE]") {
        finish(accumulated, false);
        return true;
      }
      try {
        const j = JSON.parse(payload);
        const delta = isChatFim
          ? (j.choices?.[0]?.delta?.content ?? "")
          : (j.choices?.[0]?.text ?? "");
        if (delta) {
          accumulated += delta;
          tokenCount++;

          // Early resolve — show ghost text as soon as we have
          // enough to be useful. Copilot/Cursor prioritize speed
          // over completion completeness. 5 tokens for single-line,
          // 8 for multi-line (skip for Java where generics/builders/signatures get cut).
          // 括号未闭合时不早停: 早停会把多行对象/代码块拦腰截断, 随后 P2b 配平会把整段丢光
          if (languageId !== "java") {
            const minTokens = multiLine ? 8 : 5;
            if (tokenCount >= minTokens && accumulated.trim().length > 0) {
              const unclosed =
                (accumulated.match(/[([{]/g) || []).length > (accumulated.match(/[)\]}]/g) || []).length;
              const trimmed = accumulated.trimEnd();
              // Resolve at a word boundary for cleaner partial results
              if (!unclosed && (RE_EARLY_BOUNDARY.test(trimmed) || trimmed.endsWith(":") || accumulated.endsWith(" "))) {
                req.destroy();
                finish(trimmed, false);
                return true;
              }
            }
          }

          // Early exit: we have enough, kill the stream (saves server-side generation)
          // 仅当已有实际内容且括号已闭合时才按 \n\n 早停——流的首个 token 就是 "\n\n" 或方法体内部空行时要继续读
          // Java 类/Builder 中多个兄弟方法之间常以 \n\n 分隔且单个方法括号已闭合, 跳过客户端 \n\n 早停(依赖服务端 stop: ["\n\n\n"])
          if (languageId !== "java" && multiLine && accumulated.endsWith("\n\n") && accumulated.trim().length > 0) {
            const unclosed =
              (accumulated.match(/[([{]/g) || []).length > (accumulated.match(/[)\]}]/g) || []).length;
            if (!unclosed) {
              req.destroy();
              finish(accumulated.replace(RE_DOUBLENEWLINE_END, "\n"), false);
              return true;
            }
          }
          if (!multiLine && accumulated.includes("\n")) {
            req.destroy();
            finish(accumulated.split("\n")[0], false);
            return true;
          }
        }
      } catch {}
      return false;
    };

    req = requestTransport(targetUrl).request(
      targetUrl,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + key,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          Accept: "text/event-stream",
        },
        timeout: cfg.get("requestTimeoutMs"),
      },
      (res) => {
        const ctype = String((res.headers && res.headers["content-type"]) || "").toLowerCase();
        // 非 200, 或 200 却是 HTML(代理/认证门户页) → 当错误处理, 不能静默返回空
        if (res.statusCode !== 200 || ctype.includes("text/html")) {
          collectErrorBody(res, finish);
          return;
        }

        res.on("data", (chunk) => {
          if (done) return;
          buffer = (buffer + decoder.write(chunk)).replace(/\r\n/g, "\n");
          let idx;
          while ((idx = buffer.indexOf("\n\n")) >= 0) {
            const event = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            if (handleEvent(event)) return;
          }
        });
        res.on("end", () => {
          if (!done) {
            // 流结束时最后一个事件没有以 \n\n 收尾: 照样解析, 不能丢
            buffer = (buffer + decoder.end()).replace(/\r\n/g, "\n");
            for (const event of buffer.split("\n\n")) {
              if (done) break;
              if (event.trim()) handleEvent(event);
            }
            buffer = "";
          }
          finish(accumulated, false);
        });
        res.on("aborted", () => finish(makeAbortError(), true));
        res.on("error", (e) => finish(e, true));
      }
    );

    req.on("error", (e) => finish(e, true));
    req.on("timeout", () => {
      req.destroy();
      finish(makeTimeoutError(), true);
    });

    _activeRequest = req;

    if (cancelToken) {
      cancelToken.onCancellationRequested(() => {
        finish(null, false);
        req.destroy();
      });
    }

    req.write(body);
    req.end();
  });
}

// ══════════════════════════════════════════════════════════════════════
// Chat API — 注释转代码专用。FIM=文本填空，Chat=指令执行
// ══════════════════════════════════════════════════════════════════════
// When the cursor follows a comment block, switch from FIM to chat/completions.
// 模型把注释当指令执行

function requestCommentToCode(document, position, cancelToken) {
  const cfg = config();
  if (!cfg.get("apiKey")) return Promise.reject(new Error("No API key"));

  const full = document.getText();
  const offset = document.offsetAt(position);

  // Collect the comment block above the cursor as instructions.
  // 光标在注释后的空行/纯缩进行时, 先跨过这行再向上收集注释——
  // 否则收集循环从空行开始立刻停下, instruction 永远是空串(模型拿到空任务就重贴整个文件)
  const lines = full.slice(0, offset).replace(/\r\n?/g, "\n").split("\n");
  let end = lines.length - 1; // exclusive upper bound of the comment block
  while (end >= 0 && lines[end].trim() === "") end--;

  let annStart = end;
  const annotations = [];
  while (annStart >= 0 && RE_ANNOTATION_LINE.test(lines[annStart])) {
    annotations.unshift(lines[annStart].trim());
    annStart--;
  }

  let commentStart = annStart + 1;
  let commentParts = [];
  if (annStart >= 0 && isCommentLine(lines[annStart])) {
    let cs = annStart;
    while (cs >= 0 && isCommentLine(lines[cs])) cs--;
    cs++;
    commentStart = cs;
    commentParts = lines.slice(cs, annStart + 1);
  } else if (annStart >= 0) {
    const blockStart = findBlockCommentStart((k) => lines[k], annStart);
    if (blockStart >= 0) {
      commentStart = blockStart;
      const rawBlock = lines.slice(blockStart, annStart + 1);
      const cleanedBlock = rawBlock
        .map((l) => l.trim().replace(/^\/\*\*?/, "").replace(/\*\/$/, "").replace(/^\*\s?/, "").trim())
        .filter(Boolean);
      commentParts = cleanedBlock.length > 0 ? cleanedBlock : rawBlock;
    }
  }

  let instruction = commentParts.join("\n").trim();
  if (annotations.length > 0) {
    instruction = instruction ? `${instruction}\n${annotations.join("\n")}` : annotations.join("\n");
  }
  // 注释块为空(比如上一行是 docstring 开头)→退而取光标前最后一行非空文本
  if (!instruction && end >= 0) {
    commentStart = end;
    instruction = lines[end].trim();
  }
  const rawAnnLines = annotations.length > 0 && commentStart <= annStart
    ? lines.slice(annStart + 1, end + 1)
    : [];
  const preceding = lines
    .slice(0, Math.max(0, commentStart))
    .concat(rawAnnLines)
    .join("\n")
    .slice(-6000);
  const suffixBrief = full.slice(offset, offset + 600).replace(/\r\n?/g, "\n");
  const lang = document.languageId || "";

  const systemMsg =
    "你是一个代码生成器。根据注释描述的任务，直接输出在光标处插入的实现代码。" +
    "严禁重复文件中已有的 import、光标前已存在的注解(@Override/@Transactional等)、函数/类定义或光标前后的周边代码；" +
    "不要输出 markdown 代码块标记，不要解释——只要代码。";
  const userMsg =
    `语言: ${lang}\n` +
    `文件上下文(光标前):\n${preceding}\n\n` +
    `任务（根据注释）:\n${instruction}\n\n` +
    (suffixBrief.trim() ? `光标后的代码(仅供参考, 不要重复):\n${suffixBrief}\n\n` : "") +
    `只输出要插入的新代码（不要重复已有 import/注解/定义/周边代码）:`;
  return requestChat(systemMsg, userMsg, cancelToken);
}

// ══════════════════════════════════════════════════════════════════════
// chat 通用请求(SSE 流式) — comment-to-code 与全局编辑预测共用
// 思考强度两档(2026-07 实测官方 API):
//   - 不传 thinking = 默认开思考, reasoning 先流式输出且计入 max_tokens
//   - med → 显式 disabled: 秒出, 实测 1 token vs 20+ token 推理开销
//   - max → 显式 enabled + 更高预算补偿 reasoning 消耗
// max_tokens 是上限不是消费——短回答只花几个 token, 实测 40000 也照收
// FIM 裸补全端点免疫 thinking, 不走这里
// opts.jsonMode: 加 response_format json_object(官方要求 prompt 含 "json")
// ══════════════════════════════════════════════════════════════════════
function requestChat(systemMsg, userMsg, cancelToken, opts = {}) {
  const cfg = config();
  const key = cfg.get("apiKey");
  if (!key) return Promise.reject(new Error("No API key"));

  const thinkMax = cfg.get("chatThinking") === "max";
  const chatBudget = cfg.get("chatMaxTokens") || (thinkMax ? 16000 : 8000);
  const bodyObj = {
    model: cfg.get("model"),
    messages: [
      { role: "system", content: systemMsg },
      { role: "user", content: userMsg },
    ],
    stream: true,
    max_tokens: chatBudget,
    temperature: 0,
    stop: ["\n\n\n"],
    thinking: { type: thinkMax ? "enabled" : "disabled" },
  };
  if (opts.jsonMode) bodyObj.response_format = { type: "json_object" };
  const body = JSON.stringify(bodyObj);

  statBump("requests");

  return new Promise((resolve, reject) => {
    // Kill any in-flight FIM/chat request — this one takes over (superseded → 旧请求 resolve null)
    supersedeActiveRequest();

    let done = false;
    let accumulated = "";
    let buffer = "";
    let req = null;
    const decoder = new StringDecoder("utf8");

    const finish = (value, isError) => {
      if (done) return;
      done = true;
      if (_activeRequest === req) _activeRequest = null;
      if (isError && req && req._superseded) { resolve(null); return; }
      if (isError) reject(value);
      else resolve(typeof value === "string" ? value.replace(RE_DSML_TAIL, "") : value);
    };

    // 处理一个 SSE 事件; 返回 true 表示请求已结束
    const handleEvent = (event) => {
      const line = event.split("\n").find((l) => l.startsWith("data:"));
      if (!line) return false;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") { finish(accumulated, false); return true; }
      try {
        const j = JSON.parse(payload);
        const delta = j.choices?.[0]?.delta?.content ?? "";
        accumulated += delta;
        // Stop at a natural break — 并掐断流, 不让服务端白白继续生成
        if (accumulated.includes("\n\n\n")) {
          req.destroy();
          finish(accumulated.replace(/\n\n\n.*$/s, ""), false);
          return true;
        }
      } catch {}
      return false;
    };

    const chatUrl = resolveChatUrl(cfg.get("apiBase"));

    req = requestTransport(chatUrl).request(
      chatUrl,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + key,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          Accept: "text/event-stream",
        },
        timeout: cfg.get("requestTimeoutMs"),
      },
      (res) => {
        const ctype = String((res.headers && res.headers["content-type"]) || "").toLowerCase();
        if (res.statusCode !== 200 || ctype.includes("text/html")) {
          collectErrorBody(res, finish);
          return;
        }
        res.on("data", (chunk) => {
          if (done) return;
          buffer = (buffer + decoder.write(chunk)).replace(/\r\n/g, "\n");
          let idx;
          while ((idx = buffer.indexOf("\n\n")) >= 0) {
            const event = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            if (handleEvent(event)) return;
          }
        });
        res.on("end", () => {
          if (!done) {
            buffer = (buffer + decoder.end()).replace(/\r\n/g, "\n");
            for (const event of buffer.split("\n\n")) {
              if (done) break;
              if (event.trim()) handleEvent(event);
            }
            buffer = "";
          }
          finish(accumulated, false);
        });
        res.on("aborted", () => finish(makeAbortError(), true));
        res.on("error", (e) => finish(e, true));
      }
    );
    req.on("error", (e) => finish(e, true));
    req.on("timeout", () => { req.destroy(); finish(makeTimeoutError(), true); });
    _activeRequest = req;
    if (cancelToken) {
      cancelToken.onCancellationRequested(() => { finish(null, false); req.destroy(); });
    }
    req.write(body);
    req.end();
  });
}

// ══════════════════════════════════════════════════════════════════════
// 全局编辑预测(第二层, Cursor NES 同款) — 预测文件任意位置的下一个编辑
// ══════════════════════════════════════════════════════════════════════
// 与光标处补全的区别: 补全问"这里接着写什么", 本功能问"整个文件下一步该改哪"。
// 输入: 最近编辑历史(P3) + 全文件(1M 上下文+缓存 2% 价, 全量喂; 超大文件绕光标截)
// 输出协议: {"old": "文件里逐字存在的原文", "new": "新内容", "reason": "一句话"}
//   — 用 old 在文件里定位, 不信模型给的行号(会幻觉); old 找不到就拒展示
// 展示: 光标跳过去 + range 替换幽灵文, Tab 接受 / Esc 拒绝 — 与改正模式同一 UX
// 手动触发(命令/快捷键), 每次按键一次 chat 调用, 不打爆 API

let _pendingNextEdit = null; // {uri, range, insertText} 预计算的编辑, provider 直接吐出

// old 文本在文件中定位。逐字优先(多处出现取离光标最近); 失败按行 trim 模糊匹配
// (模型可能丢缩进)。返回 {start, end} 字符偏移; 找不到返回 null。
function locateOldText(full, old, anchorOffset) {
  const hits = [];
  const pushExact = (needle) => {
    if (!needle) return;
    let i = full.indexOf(needle);
    while (i >= 0) { hits.push({ start: i, end: i + needle.length }); i = full.indexOf(needle, i + 1); }
  };
  pushExact(old);
  // CRLF 文件: 模型给的 old 是 \n 换行, 换成 \r\n 再精确找一次
  if (hits.length === 0 && full.includes("\r\n") && old.includes("\n")) {
    pushExact(old.replace(/\r?\n/g, "\r\n"));
  }
  if (hits.length === 0) {
    // 模糊: 按行 trim 比较(模型可能丢缩进); 去掉首尾空行, 保留内部空行
    const oldLines = old.replace(/\r/g, "").split("\n").map((l) => l.trim());
    while (oldLines.length && !oldLines[0]) oldLines.shift();
    while (oldLines.length && !oldLines[oldLines.length - 1]) oldLines.pop();
    if (oldLines.length === 0) return null;
    const docLines = full.split("\n");
    const offsets = [0];
    for (let r = 0; r < docLines.length; r++) offsets.push(offsets[r] + docLines[r].length + 1);
    const bare = (s) => s.replace(/\r$/, "");
    outer:
    for (let s = 0; s + oldLines.length <= docLines.length; s++) {
      for (let j = 0; j < oldLines.length; j++) {
        if (bare(docLines[s + j]).trim() !== oldLines[j]) continue outer;
      }
      // 命中: 覆盖整行(含缩进, 不含行尾 \r), 替换时把缩进控制权交给模型的 new
      const last = s + oldLines.length - 1;
      hits.push({ start: offsets[s], end: offsets[last] + bare(docLines[last]).length });
      // 不 break: 收集全部命中, 下面取离光标最近的
    }
  }
  if (hits.length === 0) return null;
  hits.sort((a, b) => Math.abs(a.start - anchorOffset) - Math.abs(b.start - anchorOffset));
  return hits[0];
}

async function nextEditCommand() {
  // 手动命令低频, 步骤日志无条件写输出面板——排查"按了没反应"时不用开 debug
  const log = (m) => outputChannel().appendLine(`[nextEdit] ${m}`);
  log("命令触发");
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    log("中止: 无活动编辑器(焦点不在代码页?)");
    vscode.window.showInformationMessage("DS: 请先把光标点进代码编辑器, 再按 Ctrl+Alt+E");
    return;
  }
  const document = editor.document;
  const uri = document.uri.toString();
  log(`目标文件: ${document.uri.fsPath || uri}`);

  // 收集本文件最近编辑(P3 缓冲), 模型靠它判断"用户正在干什么"
  const now = Date.now();
  const edits = _recentEdits.filter((e) => e.uri === uri && now - e.ts < RECENT_EDITS_TTL_MS);
  const editsText = edits.length
    ? edits.map((e, i) => `${i + 1}. [第${e.line + 1}行] ${e.text}`).join("\n")
    : "(无记录——按文件现状直接预测)";
  const fileName = document.uri.fsPath ? path.basename(document.uri.fsPath) : "untitled";
  // 超大文件绕光标截取(手动触发也要控制单次成本)。
  // ⚠ 截断后所有偏移都是"截断串内偏移", 用回文档必须加 baseOffset 重定基——
  //   自查抓到的坑: 不重定基时, >60000 字符文件的跳转位置必错(偏 baseOffset)。
  let full = document.getText();
  let baseOffset = 0;
  if (full.length > 60000) {
    const cur = document.offsetAt(editor.selection.active);
    baseOffset = Math.max(0, cur - 30000);
    full = full.slice(baseOffset, cur + 30000);
  }

  const systemMsg = "你是代码编辑预测器。根据用户最近的编辑和文件内容,预测用户下一步最可能要做的修改。只输出 JSON,不要解释。";
  const userMsg = `文件: ${fileName}

最近编辑(按时间顺序):
${editsText}

文件全文:
${full}

预测下一步最可能的修改,严格输出 JSON(不要 markdown 代码块):
{"old": "要被替换的现有代码原文,必须在文件全文里逐字出现", "new": "替换后的新代码", "reason": "一句话中文原因"}
old 必须逐字存在于文件(含缩进),可以跨行;没有值得预测的修改就输出 {"old": "", "new": "", "reason": "无"}。`;

  showStatus("DS: 预测下一处编辑…");
  log(`发送请求(全文 ${full.length} 字符, 最近编辑 ${edits.length} 条)`);
  try {
    const raw = await requestChat(systemMsg, userMsg, null, { jsonMode: true });
    // 空响应(流没吐内容)也要复位状态栏——否则 spinner 永远卡在"预测中"(自查抓的坑)
    log(`收到响应 ${raw ? raw.length : 0} 字符`);
    if (!raw) { showStatus("DS: 空响应", "$(warning)", 4000); return; }
    // JSON 提取: 模型偶尔包一层废话, 抠出第一个 {...}
    let pred = null;
    try { pred = JSON.parse(raw.trim()); } catch {
      const m = raw.match(/\{[\s\S]*\}/);
      if (m) { try { pred = JSON.parse(m[0]); } catch {} }
    }
    if (!pred || !pred.old) { log(`无可预测编辑: ${raw.slice(0, 80)}`); showStatus("DS: 暂无可预测的编辑", "$(info)", 4000); return; }

    const anchor = document.offsetAt(editor.selection.active);
    // anchor/loc 都在截断串坐标系里比较, 用回文档时统一 +baseOffset
    const loc = locateOldText(full, String(pred.old), anchor - baseOffset);
    if (!loc) { log(`原文定位失败(幻觉?): old=${String(pred.old).slice(0, 50)}`); showStatus("DS: 预测原文不在文件中(已拒展示,防幻觉)", "$(warning)", 5000); return; }

    const startPos = document.positionAt(loc.start + baseOffset);
    const endPos = document.positionAt(loc.end + baseOffset);
    const range = new vscode.Range(startPos, endPos);
    const newText = String(pred.new || "");
    // 纯删除预测(new 为空): 空幽灵文什么都渲染不出来(实测"没反应"的元凶之一)。
    // 改走可点击通知: 用户点"删除"才动手, 且 old 覆盖整行时连换行符一起吃,
    // 不留空行。预览优先原则不变——没有确认绝不动文件。
    if (!newText.trim()) {
      log(`删除类预测: 建议删除「${String(pred.old).slice(0, 40)}」@line${startPos.line + 1}, 等待用户确认`);
      showStatus(`DS: 模型建议删除第${startPos.line + 1}行`, "$(trash)", 8000);
      const choice = await vscode.window.showInformationMessage(
        `DS: 模型建议删除第${startPos.line + 1}行「${String(pred.old).slice(0, 30)}」`,
        "删除", "忽略"
      );
      if (choice !== "删除") { log("用户忽略删除"); return; }
      // old 若覆盖整行内容(前后只剩空白), 把行尾换行也吞掉, 删完不留空行
      const fullNow = document.getText();
      const lineStartOff = document.offsetAt(new vscode.Position(startPos.line, 0));
      const brk = fullNow.indexOf("\n", loc.end + baseOffset);
      const before = fullNow.slice(lineStartOff, loc.start + baseOffset);
      const after = fullNow.slice(loc.end + baseOffset, brk < 0 ? fullNow.length : brk);
      let delRange = range;
      if (!before.trim() && !after.trim() && brk >= 0) {
        delRange = new vscode.Range(new vscode.Position(startPos.line, 0), document.positionAt(brk + 1));
      }
      const edit = new vscode.WorkspaceEdit();
      edit.delete(document.uri, delRange);
      await vscode.workspace.applyEdit(edit);
      log(`已删除 line${startPos.line + 1}(整行=${delRange !== range})`);
      showStatus("DS: 已删除", "$(check)", 3000);
      return;
    }
    _pendingNextEdit = { uri, range, insertText: newText };
    // 跳到目标位置: 光标放 old 末尾, 幽灵文 range 覆盖 old, Tab 即替换
    editor.selection = new vscode.Selection(endPos, endPos);
    editor.revealRange(range);
    showStatus("DS: " + String(pred.reason || "下一处编辑"), "$(lightbulb)", 6000);
    log(`跳转 line=${startPos.line + 1}, new=${String(pred.new || "").slice(0, 50)}`);
    await vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
  } catch (e) {
    log(`失败: ${e.message}`);
    showStatus("DS: 预测失败 " + String(e.message).slice(0, 40), "$(error)", 6000);
  }
}

function isRetryableNetworkError(err) {
  if (!err) return false;
  if (err.code === "ECONNRESET" || err.code === "ETIMEDOUT" || err.code === "ECONNABORTED") return true;
  const msg = String(err.message).toLowerCase();
  return ["econnreset", "etimedout", "timeout", "socket hang up", "aborted"].some((m) => msg.includes(m));
}

// 可取消的等待: cancelToken 触发时立即返回, 不干等到超时
function cancellableSleep(ms, cancelToken) {
  return new Promise((resolve) => {
    if (cancelToken && cancelToken.isCancellationRequested) { resolve(); return; }
    const t = setTimeout(resolve, ms);
    if (cancelToken && typeof cancelToken.onCancellationRequested === "function") {
      cancelToken.onCancellationRequested(() => { clearTimeout(t); resolve(); });
    }
  });
}

async function evaluateFIM(prompt, suffix, cancelToken, languageId = "") {
  const maxRetry = 1;
  for (let attempt = 0; attempt <= maxRetry; attempt++) {
    try {
      return await requestFIM(prompt, suffix, cancelToken, languageId);
    } catch (err) {
      const retryable =
        err.statusCode === 429 ||
        (err.statusCode >= 500 && err.statusCode < 600) ||
        isRetryableNetworkError(err);
      if (attempt < maxRetry && retryable && !(cancelToken && cancelToken.isCancellationRequested)) {
        statBump("retries");
        await cancellableSleep(800, cancelToken);
        if (cancelToken && cancelToken.isCancellationRequested) return null;
        continue;
      }
      throw err;
    }
  }
}

// ══════════════════════════════════════════════════════════════════════
// 请求生命周期 — UUID 追踪 shown→accepted/rejected/ignored
// ══════════════════════════════════════════════════════════════════════
// Each suggestion gets a UUID; tracked through show→accept/reject/ignore.
// Used for quality telemetry — understanding WHY a suggestion didn't get used.
let _requestUuid = 0;
let _currentRequest = null; // { id, text, uri, line, character, shownAt }

function startRequest(suggestionText, document, position) {
  _requestUuid++;
  _currentRequest = {
    id: _requestUuid,
    text: suggestionText,
    uri: document.uri.toString(),
    line: position.line,
    character: position.character,
    shownAt: Date.now(),
    status: "shown",
  };
  statBump("shown");
  if (_currentRequest.id % 50 === 0) dbg(`stats panel → Shown:${_stats.shown} Accepted:${_stats.accepted} Rejected:${_stats.rejected} Cache:${_stats.cacheHits}`);
}

function endRequest(status) {
  if (!_currentRequest) return;
  _currentRequest.status = status;
  _currentRequest.durationMs = Date.now() - _currentRequest.shownAt;
  statBump(status);
  _currentRequest = null;
}

// ── Word-by-word accept ─────────────────────────────────────────────

let _lastSuggestion = null; // { text, uri, line, character }
let _pendingRemainder = null; // remainder after partial accept
// 部分接受(Cmd+Right/Cmd+Down)的 edit 进行中标志。
// 真实 VSCode 会在 edit() 期间【同步】派发文档变更和光标移动事件,
// 监听器若把这些当成"用户行为"就会误判(幽灵文被拒→状态清空→remainder 丢失),
// 最终用户看到的是一次全新 API 补全——即"补全的不是幽灵文"bug。
// 所有监听器入口必须检查此标志并直接放行。
let _partialAcceptInFlight = false;

// ══════════════════════════════════════════════════════════════════════
// 幽灵文接受追踪 — 光标移到幽灵文末尾+文本匹配=接受，移开=拒绝
// ══════════════════════════════════════════════════════════════════════
// 补全展示时记录幽灵文结束位置
// 光标移到末尾 → 接受
// 光标移开 → 拒绝
let _ghostAnchor = null; // { uri, text, startLine, startCharacter, endLine, endCharacter }

function setGhostAnchor(document, text, startPosition) {
  if (!text) { _ghostAnchor = null; return; }
  const lines = text.split("\n");
  _ghostAnchor = {
    uri: document.uri.toString(),
    text,
    startLine: startPosition.line,
    startCharacter: startPosition.character,
    endLine: startPosition.line + lines.length - 1,
    endCharacter: lines.length === 1
      ? startPosition.character + text.length
      : lines[lines.length - 1].length,
  };
}

function checkGhostAccepted(document, newPosition) {
  if (!_ghostAnchor) return false;
  if (_ghostAnchor.uri !== document.uri.toString()) return false;
  if (newPosition.line !== _ghostAnchor.endLine ||
      newPosition.character !== _ghostAnchor.endCharacter) return false;
  try {
    const range = new vscode.Range(
      new vscode.Position(_ghostAnchor.startLine, _ghostAnchor.startCharacter),
      new vscode.Position(_ghostAnchor.endLine, _ghostAnchor.endCharacter)
    );
    if (document.getText(range).replace(/\r\n/g, "\n") === _ghostAnchor.text.replace(/\r\n/g, "\n")) {
      _ghostAnchor = null;
      return true;
    }
  } catch {}
  return false;
}

// ══════════════════════════════════════════════════════════════════════
// 建议历史 — 幽灵文的后悔药。widget/IME/竞态清掉的状态，从历史恢复
// ══════════════════════════════════════════════════════════════════════
// _lastSuggestion 被 widget/IME/竞态清掉时
// 从历史恢复幽灵文

// TTL 15 秒，startsWith 防错配

let _suggestionHistory = []; // [{text, uri, line, character, ts}]
const HISTORY_MAX = 8;
const HISTORY_TTL = 15000; // 15s — survives widget flicker + IME pause

function rememberSuggestion(sug) {
  // Dedup: same text at same position → just update timestamp
  const last = _suggestionHistory[_suggestionHistory.length - 1];
  if (last && last.text === sug.text && last.uri === sug.uri &&
      last.line === sug.line) {
    last.ts = Date.now();
    return;
  }
  _suggestionHistory.push({
    text: sug.text, uri: sug.uri,
    line: sug.line, character: sug.character,
    ts: Date.now()
  });
  const cutoff = Date.now() - HISTORY_TTL;
  _suggestionHistory = _suggestionHistory.filter(s => s.ts > cutoff);
  if (_suggestionHistory.length > HISTORY_MAX) _suggestionHistory.shift();
}

function recoverSuggestion(uri, pos) {
  for (let i = _suggestionHistory.length - 1; i >= 0; i--) {
    const s = _suggestionHistory[i];
    if (Date.now() - s.ts > HISTORY_TTL) continue;
    if (s.uri !== uri || s.line !== pos.line || s.character > pos.character) continue;
    return { text:s.text, uri:s.uri, line:s.line, character:s.character };
  }
  return null;
}
let _cursorTriggerTimer = null;

// ══════════════════════════════════════════════════════════════════════
// 补全提供者 — 核心入口
// 优先级: selectedCompletionInfo→_pendingRemainder→_lastSuggestion
//        →历史恢复→debounce→API
// ══════════════════════════════════════════════════════════════════════

function makeCompletionItem(text, range) {
  // Tabby pattern: attach a command that fires when the user accepts
  // (Tab). More reliable than cursor-position heuristics.
  return new vscode.InlineCompletionItem(text, range, {
    title: "",
    command: "dsAutocomplete.onAccept",
    arguments: [],
  });
}

class DeepSeekCompletionProvider {
  constructor() {
    this._debounceTimer = null;
    this._pendingResolve = null;
  }

  async provideInlineCompletionItems(document, position, context, token) {
    const cfg = config();

    // Skip when text is selected (Tabby pattern) — prevents interference
    // with multi-cursor, selection edits, or highlight-then-type workflows.
    const editor = vscode.window.activeTextEditor;
    if (editor && editor.selection && !editor.selection.isEmpty &&
        editor.document && editor.document.uri &&
        editor.document.uri.toString() === document.uri.toString()) {
      return [];
    }

    // Explicit language disable (per-language control, Copilot pattern)
    const disabled = cfg.get("disabledLanguages") || [];
    if (disabled.includes(document.languageId)) {
      return [];
    }

    const kind = context.triggerKind === vscode.InlineCompletionTriggerKind.Explicit ? "Explicit" : "Auto";
    dbg(`call ${kind} @${position.line}:${position.character} lastSug=${_lastSuggestion ? _lastSuggestion.text.length + "c" : "null"}`);

    // 全局编辑预测的预计算结果: 最高优先级直接吐出, 不走任何其他分支。
    // ⚠ 不一供即弃: 跳转时的光标移动会自动触发一次补全, 命令又显式触发一次——
    //   若第一次就消费掉, 第二次落入普通 FIM 流程会把预计算幽灵文顶掉/清空
    //   (实测"按了没反应"的元凶之一)。光标还在原地就重复供同一项, 挪走才作废。
    if (_pendingNextEdit) {
      const ne = _pendingNextEdit;
      if (ne.uri !== document.uri.toString() ||
          position.line !== ne.range.end.line ||
          position.character !== ne.range.end.character) {
        _pendingNextEdit = null; // 换了文件或光标挪走 → 作废
      } else {
        dbg(`nextEdit serve range=${ne.range.start.line}-${ne.range.end.line}`);
        outputChannel().appendLine(`[nextEdit] 已供给幽灵文 @line${ne.range.start.line + 1}: ${ne.insertText.slice(0, 40).replace(/\n/g, "⏎")}`);
        startRequest(ne.insertText, document, ne.range.end);
        setGhostAnchor(document, ne.insertText, ne.range.end);
        return [makeCompletionItem(ne.insertText, ne.range)];
      }
    }

    if (context.triggerKind === vscode.InlineCompletionTriggerKind.Explicit && !cfg.get("triggerOnExplicit")) {
      return [];
    }

    // Pending remainder from partial accept — serve immediately
    if (_pendingRemainder && _pendingRemainder.uri === document.uri.toString()) {
      const rem = _pendingRemainder;
      _pendingRemainder = null;
      if (rem.text) {
        startRequest(rem.text, document, position);
        setGhostAnchor(document, rem.text, position);
        return [makeCompletionItem(rem.text)];
      }
      return [];
    }

    // ── VSCode-native ghost-text tracking (Continue's approach) ──
    // 幽灵文可见时 VSCode 传权威状态
    // text=完整补全，range=锚点→光标
    // 权威状态，零竞态

    // Continue completionProvider.ts:187-205
    if (context.selectedCompletionInfo) {
      const { text, range } = context.selectedCompletionInfo;
      const typed = document.getText(range);
      if (text.startsWith(typed)) {
        const remainder = text.slice(typed.length);
        if (remainder) {
          // VSCode auto-shrinks ghost text when we return null — no need
          // to return a new item (which would trigger a model update and
          // potentially cause a re-query loop). Continue does the same.
          dbg(`instant-remainder(vscode) typed=${JSON.stringify(typed)} → return null (VSCode shrinks)`);
          return null;
        }
        endRequest("accepted");
        dbg("instant-remainder(vscode) fully consumed");
        return [];
      }
      // Typed text diverged from ghost → let VSCode dismiss, fall through
      dbg("instant-remainder(vscode) mismatch, falling through");
    }

    // ── Instant remainder: user is typing along with the current suggestion ──
    // If the typed characters match the start of _lastSuggestion, serve the
    // remainder instantly — no debounce, no API call. This eliminates the
    // flicker/vanishing ghost text when you type what the model predicted.
    if (_lastSuggestion && _lastSuggestion.uri === document.uri.toString()) {
      const anchorOff = document.offsetAt(
        new vscode.Position(_lastSuggestion.line, _lastSuggestion.character)
      );
      const cursorOff = document.offsetAt(position);
      const typedLen = cursorOff - anchorOff;
      // typedLen === 0: VSCode re-queried at the SAME position (widget toggled,
      // explicit refresh…). Re-serve the current suggestion — never clear it.
      if (typedLen >= 0 && typedLen <= _lastSuggestion.text.length) {
        const typed = document.getText(
          new vscode.Range(document.positionAt(anchorOff), position)
        );
        if (_lastSuggestion.text.startsWith(typed)) {
          const remainder = _lastSuggestion.text.slice(typed.length);
          if (remainder) {
            dbg(`instant-remainder typed=${JSON.stringify(typed)} rem=${remainder.length}c`);
            _lastSuggestion.text = remainder;
            _lastSuggestion.line = position.line;
            _lastSuggestion.character = position.character;
            rememberSuggestion(_lastSuggestion);
            const itext = remainder.length > 30 ? remainder.slice(0, 30) + "…" : remainder;
            dbg(`instant-remainder SHRANK state→${remainder.length}c @${position.line}:${position.character} [${itext}]`);
            // Reset debounce timer — we're serving instantly, no need for API
            if (this._debounceTimer) clearTimeout(this._debounceTimer);
            if (this._pendingResolve) {
              this._pendingResolve([]);
              this._pendingResolve = null;
            }
            startRequest(remainder, document, position);
            setGhostAnchor(document, remainder, position);
            return [makeCompletionItem(remainder)];
          }
          // Perfect match — entire suggestion consumed
          endRequest("accepted");
          dbg("state CLEAR ≡ perfect-match (whole suggestion consumed)");
          _lastSuggestion = null;
          return [];
        }
      }
      // Typed something that doesn't match, or cursor moved elsewhere → stale
      dbg(`state CLEAR ≡ stale typedLen=${typedLen}`);
      _lastSuggestion = null;
    }

    // ── Recovery from suggestion history ──
    // _lastSuggestion 被 widget/IME 清掉
    // 从历史恢复

    if (!_lastSuggestion) {
      const rec = recoverSuggestion(document.uri.toString(), position);
      if (rec) {
        const recAnchorOff = document.offsetAt(new vscode.Position(rec.line, rec.character));
        const recCursorOff = document.offsetAt(position);
        const recLen = recCursorOff - recAnchorOff;
        if (recLen >= 0 && recLen <= rec.text.length) {
          const recTyped = document.getText(new vscode.Range(document.positionAt(recAnchorOff), position));
          if (rec.text.startsWith(recTyped)) {
            const recRem = rec.text.slice(recTyped.length);
            if (recRem) {
              dbg(`history RECOVER typed=${JSON.stringify(recTyped)} rem=${recRem.length}c`);
              _lastSuggestion = {
                text: recRem, uri: rec.uri,
                line: position.line, character: position.character
              };
              rememberSuggestion(_lastSuggestion);
              startRequest(recRem, document, position);
              setGhostAnchor(document, recRem, position);
              return [makeCompletionItem(recRem)];
            }
          }
        }
      }
    }

    if (shouldSkip(document, position)) {
      dbg("shouldSkip → []");
      return [];
    }

    // Supersede any pending debounced call — resolve its promise so nothing dangles.
    // EVERY keystroke must reschedule the timer; dropping one without rescheduling
    // means the user's final keystroke never produces a completion.
    if (this._debounceTimer) clearTimeout(this._debounceTimer);
    if (this._pendingResolve) {
      endRequest("ignored");
      dbg("debounce supersede → prev resolved []");
      this._pendingResolve([]);
      this._pendingResolve = null;
    }

    return new Promise((resolve) => {
      this._pendingResolve = resolve;
      token.onCancellationRequested(() => {
        // 只有当前挂起的还是自己时才清定时器——否则会误杀后续按键排好的 debounce
        if (this._pendingResolve === resolve) {
          clearTimeout(this._debounceTimer);
          this._debounceTimer = null;
          this._pendingResolve = null;
          resolve([]);
        }
      });
      this._debounceTimer = setTimeout(async () => {
        this._debounceTimer = null;
        this._pendingResolve = null;
        if (token.isCancellationRequested) {
          resolve([]);
          return;
        }

        const { prompt, suffix } = buildFIM(document, position);

        // Comment-to-code mode: cursor follows a comment → use chat API
        if (isCommentBlock(document, position)) {
          dbg("comment-to-code mode → using chat API");
          try {
            const result = await requestCommentToCode(document, position, token);
            if (token.isCancellationRequested || !result) { resolve([]); return; }
            const cleaned = cleanCompletion(result, true);
            let final = postProcessCompletion(cleaned, document, position);
            if (!final) { resolve([]); return; }
            const curLineText = safeLineAt(document, position.line).text;
            const beforeOnLine = curLineText.slice(0, position.character);
            if (beforeOnLine.trim().length > 0 && !final.startsWith("\n")) {
              const curIndent = curLineText.match(/^[ \t]*/)[0];
              const fLines = final.split("\n");
              const hasLaterIndent = fLines.slice(1).some((l) => /^[ \t]+\S/.test(l));
              if (/^[ \t]/.test(fLines[0])) {
                final = "\n" + final;
              } else if (hasLaterIndent || fLines.length === 1) {
                final = "\n" + curIndent + final;
              } else {
                final = "\n" + fLines.map((l) => (l.trim().length > 0 ? curIndent + l : l)).join("\n");
              }
            }
            startRequest(final, document, position);
            dbg(`state SET (chat) → ${final.length}c`);
            _lastSuggestion = {
              text: final, uri: document.uri.toString(),
              line: position.line, character: position.character,
            };
            rememberSuggestion(_lastSuggestion);
            setGhostAnchor(document, final, position);

            const item = makeCorrectionAwareItem(final, document, position);
            resolve([item]);
            return;
          } catch (err) {
            dbg(`comment-to-code failed: ${err.message}, falling back to FIM`);
            // Fall through to FIM below
          }
        }
        const model = cfg.get("model");
        const cKey = cacheKey(prompt, suffix, model);

        // Cache hit → instant
        const cached = cacheGet(cKey);
        if (cached) {
          const cleaned = cleanCompletion(cached, cfg.get("multiLine"));
          const final = postProcessCompletion(cleaned, document, position);
          if (final) {
            startRequest(final, document, position);
          const itext = final.length > 30 ? final.slice(0, 30) + "…" : final;
            dbg(`state SET (cache) → ${final.length}c @${position.line}:${position.character} [${itext}]`);
            _lastSuggestion = {
              text: final,
              uri: document.uri.toString(),
              line: position.line,
              character: position.character,
            };
            rememberSuggestion(_lastSuggestion);
            setGhostAnchor(document, final, position);
            resolve([makeCorrectionAwareItem(final, document, position)]);
            return;
          }
        }

        showStatus("DS…", "$(sync~spin)");

        try {
          const result = await evaluateFIM(prompt, suffix, token, document.languageId);
          if (token.isCancellationRequested || !result) {
            updateStatusBarModel();
            resolve([]);
            return;
          }

          cacheSet(cKey, result);
          statBump("tokensUsed", Math.ceil(result.length / 4));

          const cleaned = cleanCompletion(result, cfg.get("multiLine"));
          const final = postProcessCompletion(cleaned, document, position);
          updateStatusBarModel();
          if (!final) {
            resolve([]);
            return;
          }

          startRequest(final, document, position);
          const itext = final.length > 30 ? final.slice(0, 30) + "…" : final;
          dbg(`state SET (API) → ${final.length}c @${position.line}:${position.character} [${itext}]`);
          _lastSuggestion = {
            text: final,
            uri: document.uri.toString(),
            line: position.line,
            character: position.character,
          };
          rememberSuggestion(_lastSuggestion);
          setGhostAnchor(document, final, position);

          const item = makeCorrectionAwareItem(final, document, position);
          if (cfg.get("replacePartialWord")) {
            const wordRange = document.getWordRangeAtPosition(position);
            if (wordRange) item.range = wordRange;
          }
          resolve([item]);
        } catch (err) {
          updateStatusBarModel();
          if (err.message !== "canceled") {
            console.error("[DS Autocomplete]", err.message, err.stack?.slice(0, 300));
            flashError(`DS: ${String(err.message).slice(0, 40)}`);
          }
          resolve([]);
        }
      }, cfg.get("debounceMs"));
    });
  }
}

// ══════════════════════════════════════════════════════════════════════
// 接受追踪 — 监听文档变化，检测 Tab 全接受（change.text 完全匹配）
// ══════════════════════════════════════════════════════════════════════

function watchAcceptance(context) {
  // P3: 编辑追踪独立注册——即使 watchAcceptance 提前 return 也不漏记
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((e) => {
      try { trackEdit(e.document, e.contentChanges); } catch {}
    })
  );
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((e) => {
      // 部分接受的 edit 由我们自己发起, 不是用户打字——放行, 不做分歧判断
      if (_partialAcceptInFlight) return;
      const cur = _lastSuggestion ? `${_lastSuggestion.text.length}c@${_lastSuggestion.line}:${_lastSuggestion.character}` : "null";
      const chg = e.contentChanges.length ? e.contentChanges.map(c => c.text.length + "c").join(",") : "zero";
      dbg(`watchAcceptance ENTRY state=${cur} changes=[${chg}]`);
      if (!_lastSuggestion) return;
      if (e.document.uri.toString() !== _lastSuggestion.uri) {
        dbg("state CLEAR ≡ uri-mismatch (watchAcceptance)");
        _lastSuggestion = null;
        return;
      }
      for (const change of e.contentChanges) {
        if (!change.text || !_lastSuggestion) continue;
        // Tab 全接受: VSCode 把幽灵文全部插入
        if (change.text.replace(/\r\n/g, "\n") === _lastSuggestion.text.replace(/\r\n/g, "\n")) {
          endRequest("accepted");
          dbg("state CLEAR ≡ Tab full-accept (watchAcceptance)");
          _lastSuggestion = null;
          return;
        }
        // 不要在非匹配编辑时清状态（和 provider 竞态）
        // provider 的即时收缩是单一事实来源




      }
    })
  );
}

// ══════════════════════════════════════════════════════════════════════
// 扩展激活入口 — VSCode 启动时调用，初始化所有组件
// ══════════════════════════════════════════════════════════════════════

function activate(context) {
  _context = context;
  loadStats();
  initStatusBar();
  outputChannel(); // eager: channel must exist in the Output dropdown immediately
  // ⚠ debug 开关必须启动时读一次——此前只在 onDidChangeConfiguration 里赋值,
  //   "启动前就是 true"的场景(最常见)变化事件不触发, dbg 一辈子哑火。
  _debugEnabled = !!config().get("debug");
  dbg(`v1.10.0 activated, debug=${_debugEnabled}`);
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("dsAutocomplete.debug")) {
        _debugEnabled = config().get("debug");
        if (_debugEnabled) {
          dbg("debug logging ENABLED via settings change");
        } else {
          outputChannel().appendLine("[debug] logging DISABLED via settings change");
        }
      }
    })
  );

  const provider = new DeepSeekCompletionProvider();
  const langs = config().get("enabledLanguages");
  const selectors = langs.includes("*")
    ? [{ scheme: "file" }, { scheme: "untitled" }]
    : langs.map((l) => ({ language: l }));

  for (const sel of selectors) {
    context.subscriptions.push(
      vscode.languages.registerInlineCompletionItemProvider(sel, provider)
    );
  }

  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.nextEdit", nextEditCommand)
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.onAccept", async () => {
      endRequest("accepted");
      _lastSuggestion = null;
      _ghostAnchor = null;
      _pendingNextEdit = null; // 全局编辑预测已被接受, 不能再重复供给
      dbg("ghost accepted (Tab via command callback — Tabby pattern)");

      // ── 连锁补全(Cursor/Zed 的 tab-tab-tab 心流) ──
      // 接受一段补全后, 光标落在新位置, 下一刻的上下文往往立刻可续——
      // Cursor Tab 和 Zed 的 edit prediction 都靠"接受后立刻给下一段"
      // 制造连续心流。VSCode 不会在 accept 后自动重触发, 手动补一枪。
      // 防抖(200ms)和缓存会兜底, 连续按 Tab 不会打爆 API。
      if (config().get("chainedTab")) {
        setTimeout(() => {
          // 用户若已开始打字/移动, 把触发权交给自然流程
          if (_partialAcceptInFlight) return;
          vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
        }, 50);
      }
    })
  );

  watchAcceptance(context);

  // 切换编辑器时更新状态栏语言指示
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(() => updateStatusBarModel())
  );

  // 空括号自动触发: 用户打了 () 后光标在中间
  // VSCode 不重新触发 → 手动检测并触发
  context.subscriptions.push(
    vscode.window.onDidChangeTextEditorSelection((e) => {
      // 部分接受的 edit 会移动光标——这是我们造成的, 不是用户把光标移开,
      // 绝不能走下面的"拒绝幽灵文"分支(该分支会清空 _lastSuggestion,
      // 导致 acceptWord 丢失 remainder, 这正是 Cmd+Right 补全内容错乱的根因)
      if (_partialAcceptInFlight) return;
      // ── Ghost text acceptance detection (Continue/Copilot pattern) ──
      // 光标移动 → 检查是否在幽灵文末尾
      // 末尾+文本匹配 → 接受
      // 不在末尾 → 拒绝
      const editor = e.textEditor;
      const pos = editor.selection.active;
      if (checkGhostAccepted(editor.document, pos)) {
        endRequest("accepted");
        dbg("ghost accepted (cursor at ghost end + text match)");
        _lastSuggestion = null;
        // 继续执行空括号触发
        return;
      }
      // Cursor moved elsewhere while ghost was showing → rejection
      // 例外: 光标只是顺着幽灵文往前打字(锚点→光标的文本是幽灵文前缀), 不算拒绝
      if (_ghostAnchor && _ghostAnchor.uri === editor.document.uri.toString()) {
        let typingAlong = false;
        try {
          const anchorStart = new vscode.Position(_ghostAnchor.startLine, _ghostAnchor.startCharacter);
          const doc0 = editor.document;
          if (doc0.offsetAt(pos) >= doc0.offsetAt(anchorStart)) {
            const typed = doc0.getText(new vscode.Range(anchorStart, pos)).replace(/\r\n/g, "\n");
            typingAlong = _ghostAnchor.text.replace(/\r\n/g, "\n").startsWith(typed);
          }
        } catch {}
        if (!typingAlong) {
          endRequest("rejected");
          dbg("ghost rejected (cursor moved away from ghost end)");
          _ghostAnchor = null;
          _lastSuggestion = null;
        }
      }

      // ── Empty-paren auto-trigger ──
      if (!config().get("triggerOnExplicit")) return;
      const doc = editor.document;
      const line = safeLineAt(doc, pos.line).text;
      const before = line.slice(0, pos.character);
      const after = line.slice(pos.character);
      const openParen = before.lastIndexOf("(");
      if (openParen === -1) return;
      const closeParen = after.indexOf(")");
      if (closeParen === -1) return;
      const between = before.slice(openParen + 1) + after.slice(0, closeParen);
      if (between.trim().length === 0) {
        if (_cursorTriggerTimer) clearTimeout(_cursorTriggerTimer);
        _cursorTriggerTimer = setTimeout(() => {
          vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
        }, 200);
      }
    })
  );

  // Model switcher
  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.switchModel", async () => {
      const picked = await vscode.window.showQuickPick(_availableModels, {
        placeHolder: "Select autocomplete model…",
      });
      if (picked) {
        await config().update("model", picked.value, true);
        updateStatusBarModel();
        vscode.window.showInformationMessage(`DS Autocomplete → ${picked.label}`);
      }
    })
  );

  // Word-by-word accept (Ctrl/Cmd+Right)
  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.acceptWord", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || !_lastSuggestion) {
        await vscode.commands.executeCommand("editor.action.inlineSuggest.commit");
        return;
      }

      // ── 第一步: 快照共享状态到局部变量 ──
      // edit() 期间 VSCode 会同步派发文档/光标事件, 监听器可能改动 _lastSuggestion。
      // 局部快照不受任何监听器影响, 是部分接受逻辑的唯一事实来源。
      // (v1.6.2 曾用 `if (!_lastSuggestion) return;` 防空指针, 但那会把 remainder
      //  一起丢掉——崩溃修了, bug 变成了"补全的不是幽灵文"。快照是根治。)
      const full = _lastSuggestion.text;
      const uri = _lastSuggestion.uri;

      // ── 第二步: 计算"本次插入"与"剩余部分" ──
      const m = full.match(RE_WHITESPACE_WORD);
      const word = m ? m[0] : full;
      const after = full.slice(word.length);
      const trailingSpace = after.startsWith(" ") ? " " : "";
      const remainder = after.slice(trailingSpace.length);

      // ── 第三步: 举旗 → 插入 → 收旗 ──
      // 旗子竖起期间, 所有监听器对本次 edit 引起的事件直接放行。
      _partialAcceptInFlight = true;
      try {
        await editor.edit((eb) => eb.insert(editor.selection.active, word + trailingSpace));
      } finally {
        _partialAcceptInFlight = false;
      }

      // ── 第四步: 用快照写回新状态(edit 后光标已在插入内容末尾) ──
      if (remainder) {
        _lastSuggestion = {
          text: remainder,
          uri,
          line: editor.selection.active.line,
          character: editor.selection.active.character,
        };
        _pendingRemainder = { text: remainder, uri };
      } else {
        endRequest("accepted");
        dbg("state CLEAR ≡ partial-accept consumed all");
        _lastSuggestion = null;
      }
    })
  );

  // Line-by-line accept (Cmd+Down)
  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.acceptLine", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || !_lastSuggestion) {
        await vscode.commands.executeCommand("editor.action.inlineSuggest.commit");
        return;
      }

      // 快照 + 计算(与 acceptWord 同构, 见上方注释)
      const full = _lastSuggestion.text;
      const uri = _lastSuggestion.uri;
      const nl = full.indexOf("\n");
      // First line INCLUDING its line break — cursor lands on the next line,
      // where the remainder renders as fresh ghost text.
      const unit = nl === -1 ? full : full.slice(0, nl + 1);
      const remainder = nl === -1 ? "" : full.slice(nl + 1);

      _partialAcceptInFlight = true;
      try {
        await editor.edit((eb) => eb.insert(editor.selection.active, unit));
      } finally {
        _partialAcceptInFlight = false;
      }

      if (remainder) {
        _lastSuggestion = {
          text: remainder,
          uri,
          line: editor.selection.active.line,
          character: editor.selection.active.character,
        };
        _pendingRemainder = { text: remainder, uri };
      } else {
        endRequest("accepted");
        dbg("state CLEAR ≡ partial-accept consumed all");
        _lastSuggestion = null;
      }
    })
  );

  // Stats
  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.showStats", () => {
      const s = _stats;
      const rate = s.shown > 0 ? Math.round((s.accepted / s.shown) * 100) : 0;
      const cacheRate = s.requests > 0 ? Math.round((s.cacheHits / (s.requests + s.cacheHits)) * 100) : 0;
      vscode.window.showInformationMessage(
        `DS Autocomplete v1.10.0 · ${config().get("model")}\n` +
          `补全 ${s.shown} 次 · 接受 ${s.accepted} (${rate}%) · 缓存命中 ${s.cacheHits} (${cacheRate}%)\n` +
          `API 请求 ${s.requests} 次 · 重试 ${s.retries} 次 · 约 ${s.tokensUsed} tokens`
      );
    })
  );

  console.log(`[DS Autocomplete] v1.10.0 activated — ${langs.join(", ")}`);

  // No API key? Prompt once
  if (!config().get("apiKey")) {
    vscode.window
      .showWarningMessage(
        "DS Autocomplete: 未配置 API key。请先获取 DeepSeek API 密钥。",
        "获取 Key",
        "打开设置"
      )
      .then((choice) => {
        if (choice === "获取 Key") {
          vscode.env.openExternal(vscode.Uri.parse("https://platform.deepseek.com/api_keys"));
        } else if (choice === "打开设置") {
          vscode.commands.executeCommand("workbench.action.openSettings", "dsAutocomplete.apiKey");
        }
      });
  }

  showStatus("DS ready", "$(check)", 3000);
}

function deactivate() {
  // 在途 HTTP 请求、定时器、输出面板、状态一并释放, 不留泄漏/延迟回调
  supersedeActiveRequest();
  if (_statusTimer) { clearTimeout(_statusTimer); _statusTimer = null; }
  if (_cursorTriggerTimer) { clearTimeout(_cursorTriggerTimer); _cursorTriggerTimer = null; }
  if (_statsSaveTimer) {
    clearTimeout(_statsSaveTimer);
    _statsSaveTimer = null;
    try { _context?.globalState.update("dsAutocomplete.stats", _stats); } catch {} // 落盘未保存的统计
  }
  if (_statusBar) {
    _statusBar.dispose();
    _statusBar = null;
  }
  if (_output) {
    try { _output.dispose(); } catch {}
    _output = null;
  }
  _pendingNextEdit = null;
  _pendingRemainder = null;
  _lastSuggestion = null;
  _ghostAnchor = null;
}

module.exports = { activate, deactivate };
