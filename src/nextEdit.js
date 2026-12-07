"use strict";

const path = require("path");
const vscode = require("vscode");
const {
  RE_DSML_TAIL,
  RECENT_EDITS_TTL_MS,
  safeLineAt,
  isEditableCodeDocument,
} = require("./constants");
const { state } = require("./state");
const {
  config,
  outputChannel,
  dbg,
  isEditorReadonly,
  isLanguageAllowedByDynamicSetting,
  isSnoozed,
  resolveNesConfig,
  isSensitiveOrIgnoredDocument,
  isPeekViewEditor,
} = require("./config");
const {
  statBump,
  recordAcceptedSuggestion,
  recordRejectionCooldown,
  isSuggestionBlacklisted,
} = require("./stats");
const {
  recordTransformDiff,
  formatCrossFileDiffHistories,
  extractDiagnosticsContext,
} = require("./contextEngine");
const { requestChat } = require("./transport");
const { showStatus, updateStatusBarModel } = require("./ui");

// ══════════════════════════════════════════════════════════════════════
// Phase 2/3/4 Next-Edit Prediction Engine (Cursor Tab-to-Jump Parity)
// - Auto event-driven NES (edit/delete/paste pause, post-Tab, diagnostics)
// - 4-state Tab-to-Jump & Cross-File Portal state machine
// - Zero-layout-jitter Red/Green Diff & Portal decorations (stable API)
// - Tab-to-Import deterministic atomic import preview & insertion
// - Dual-track NES model routing & JSON / Zeta editable-window protocols
// ══════════════════════════════════════════════════════════════════════

const NesPhase = Object.freeze({
  IDLE: "IDLE",
  READY_TO_APPLY: "READY_TO_APPLY",
  READY_TO_JUMP: "READY_TO_JUMP",
  READY_TO_CROSS_FILE: "READY_TO_CROSS_FILE",
});

const JS_TS_SET = new Set(["javascript", "typescript", "javascriptreact", "typescriptreact"]);
const BUILTIN_GLOBAL_SYMBOLS = new Set([
  "Array", "Boolean", "Buffer", "Console", "Date", "Error", "Function", "Int32Array",
  "JSON", "Map", "Math", "Number", "Object", "Promise", "Proxy", "RangeError",
  "Record", "Partial", "Required", "Readonly", "Pick", "Omit", "Exclude", "Extract",
  "RegExp", "Set", "String", "Symbol", "SyntaxError", "TypeError", "Uint8Array",
  "URL", "URLSearchParams", "WeakMap", "WeakSet",
  "Integer", "Long", "Double", "Float", "Character", "Byte", "Short", "Void",
  "Class", "System", "Thread", "Runnable", "Throwable", "Exception", "RuntimeException",
  "IllegalArgumentException", "IllegalStateException", "NullPointerException",
  "Override", "Deprecated", "SuppressWarnings", "FunctionalInterface",
  "List", "Dict", "Tuple", "Optional", "Union", "Any", "Callable", "Iterable",
  "True", "False", "None", "ValueError", "KeyError", "IndexError", "AttributeError",
]);

function canRenderInlineDiff(editor, cfg = config()) {
  if (!editor || typeof editor.setDecorations !== "function") return false;
  if (!vscode.window || typeof vscode.window.createTextEditorDecorationType !== "function") return false;
  if (cfg && typeof cfg.get === "function" && cfg.get("nesInlineDiff") === false) return false;
  return true;
}

function setNesContextKey(active) {
  const flag = Boolean(active);
  try {
    if (vscode.commands && typeof vscode.commands.executeCommand === "function") {
      Promise.resolve(vscode.commands.executeCommand("setContext", "dsAutocomplete.nesActive", flag)).catch(() => {});
    }
  } catch {}
}

function ensureNesDecorationTypes() {
  if (!vscode.window || typeof vscode.window.createTextEditorDecorationType !== "function") {
    return null;
  }
  const d = state.nesDecorations || (state.nesDecorations = {});
  if (!d.del) {
    d.del = vscode.window.createTextEditorDecorationType({
      backgroundColor: "rgba(248, 81, 73, 0.22)",
      textDecoration: "line-through",
    });
  }
  if (!d.add) {
    d.add = vscode.window.createTextEditorDecorationType({
      isWholeLine: false,
      after: {
        backgroundColor: "rgba(46, 160, 67, 0.18)",
        color: typeof vscode.ThemeColor === "function"
          ? new vscode.ThemeColor("editorSuggestWidget.highlightForeground")
          : "#3fb950",
        margin: "0 0 0 10px",
      },
    });
  }
  if (!d.jump) {
    d.jump = vscode.window.createTextEditorDecorationType({
      isWholeLine: false,
      after: {
        backgroundColor: "rgba(56, 139, 253, 0.18)",
        color: typeof vscode.ThemeColor === "function"
          ? new vscode.ThemeColor("editorInfo.foreground")
          : "#58a6ff",
        fontStyle: "italic",
        margin: "0 0 0 12px",
      },
    });
  }
  if (!d.portal) {
    d.portal = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: "rgba(56, 139, 253, 0.10)",
      after: {
        backgroundColor: "rgba(56, 139, 253, 0.22)",
        color: typeof vscode.ThemeColor === "function"
          ? new vscode.ThemeColor("editorInfo.foreground")
          : "#58a6ff",
        margin: "0 0 0 14px",
      },
    });
  }
  if (!d.importPreview) {
    d.importPreview = vscode.window.createTextEditorDecorationType({
      isWholeLine: false,
      after: {
        color: typeof vscode.ThemeColor === "function"
          ? new vscode.ThemeColor("editorCodeLens.foreground")
          : "#8b949e",
        fontStyle: "italic",
        margin: "0 0 0 12px",
      },
    });
  }
  return d;
}

function clearAllNesDecorations() {
  const d = state.nesDecorations;
  if (!d) return;
  const editors = [];
  if (vscode.window) {
    if (Array.isArray(vscode.window.visibleTextEditors)) {
      editors.push(...vscode.window.visibleTextEditors);
    }
    if (vscode.window.activeTextEditor && !editors.includes(vscode.window.activeTextEditor)) {
      editors.push(vscode.window.activeTextEditor);
    }
  }
  for (const ed of editors) {
    if (!ed || typeof ed.setDecorations !== "function") continue;
    for (const key of ["del", "add", "jump", "portal", "importPreview"]) {
      if (d[key]) {
        try { ed.setDecorations(d[key], []); } catch {}
      }
    }
  }
}

function clearActiveNes(opts = null) {
  if (state.nesTimer && (!opts || opts.keepTimer !== true)) {
    clearTimeout(state.nesTimer);
    state.nesTimer = null;
  }
  const hadActive = Boolean(state.activeNes);
  state.activeNes = null;
  clearAllNesDecorations();
  if (hadActive) {
    setNesContextKey(false);
    if (!opts || opts.keepStatus !== true) {
      updateStatusBarModel();
    }
  }
}

function buildNesHoverMarkdown(session) {
  if (typeof vscode.MarkdownString !== "function") return null;
  const diffLines = [];
  for (const ol of String(session.oldText || "").replace(/\r\n?/g, "\n").split("\n").slice(0, 12)) {
    diffLines.push("- " + ol);
  }
  if (!session.isDelete) {
    for (const nl of String(session.newText || "").replace(/\r\n?/g, "\n").split("\n").slice(0, 14)) {
      diffLines.push("+ " + nl);
    }
  }
  if (session.importSpec && session.importSpec.previewText) {
    diffLines.push("+ [auto-import] " + session.importSpec.previewText);
  }
  const header = `**DS 预测修改** (${session.fileName}:${session.range.start.line + 1}) — ${session.reason || "联动编辑"}`;
  const actions = "[采纳 / 跳转 (Tab)](command:dsAutocomplete.acceptNes) · [取消 (Esc)](command:dsAutocomplete.dismissNes)";
  const md = new vscode.MarkdownString(`${header}\n\n\`\`\`diff\n${diffLines.join("\n")}\n\`\`\`\n\n${actions}`);
  md.isTrusted = true;
  return md;
}

function findEditorForUri(uriStr) {
  if (!uriStr || !vscode.window) return null;
  const active = vscode.window.activeTextEditor;
  if (active && active.document && active.document.uri && active.document.uri.toString() === uriStr) {
    return active;
  }
  const vis = Array.isArray(vscode.window.visibleTextEditors) ? vscode.window.visibleTextEditors : [];
  for (const ed of vis) {
    if (ed && ed.document && ed.document.uri && ed.document.uri.toString() === uriStr) {
      return ed;
    }
  }
  return null;
}

function renderActiveNesDecorations(editorArg = null) {
  const session = state.activeNes;
  if (!session) return;
  const decos = ensureNesDecorationTypes();
  if (!decos) return;

  clearAllNesDecorations();
  const hoverMd = buildNesHoverMarkdown(session);
  const activeEd = editorArg || (vscode.window && vscode.window.activeTextEditor);

  if (session.phase === NesPhase.READY_TO_CROSS_FILE) {
    if (!activeEd || typeof activeEd.setDecorations !== "function") return;
    const vis = Array.isArray(activeEd.visibleRanges) && activeEd.visibleRanges[0];
    const portalLine = vis && vis.end
      ? Math.max(0, Math.min(vis.end.line, (activeEd.document.lineCount || 1) - 1))
      : activeEd.selection.active.line;
    const lineEnd = safeLineAt(activeEd.document, portalLine).text.length;
    const pos = new vscode.Position(portalLine, lineEnd);
    const summary = session.isDelete
      ? `删除第 ${session.range.start.line + 1} 行`
      : String(session.newText || "").replace(/\s+/g, " ").trim().slice(0, 44);
    const portalOpt = {
      range: new vscode.Range(pos, pos),
      renderOptions: {
        after: {
          contentText: `  [Portal -> ${session.fileName}:${session.range.start.line + 1}] ${session.reason || summary} (Tab 传送 · Esc 关闭)`,
        },
      },
    };
    if (hoverMd) portalOpt.hoverMessage = hoverMd;
    try { activeEd.setDecorations(decos.portal, [portalOpt]); } catch {}
    showStatus(`Portal -> ${session.fileName}:${session.range.start.line + 1} (Tab 跳转)`, "$(arrow-swap)");
    return;
  }

  const targetEd = findEditorForUri(session.uri) || activeEd;
  if (!targetEd || !targetEd.document || typeof targetEd.setDecorations !== "function") return;

  if (session.phase === NesPhase.READY_TO_JUMP) {
    const targetLine = session.range.start.line;
    const targetEnd = safeLineAt(targetEd.document, targetLine).text.length;
    const targetPos = new vscode.Position(targetLine, targetEnd);
    const jumpItems = [
      {
        range: new vscode.Range(targetPos, targetPos),
        renderOptions: {
          after: {
            contentText: `  <- [Tab 跳至此处修改: ${session.reason || "下一处编辑"}]`,
          },
        },
        ...(hoverMd ? { hoverMessage: hoverMd } : {}),
      },
    ];

    const vis = Array.isArray(targetEd.visibleRanges) && targetEd.visibleRanges[0];
    if (vis && (targetLine < vis.start.line || targetLine > vis.end.line)) {
      const edgeLine = targetLine < vis.start.line ? vis.start.line : vis.end.line;
      const dir = targetLine < vis.start.line ? "上方" : "下方";
      const edgeEnd = safeLineAt(targetEd.document, edgeLine).text.length;
      const edgePos = new vscode.Position(edgeLine, edgeEnd);
      jumpItems.push({
        range: new vscode.Range(edgePos, edgePos),
        renderOptions: {
          after: {
            contentText: `  [Tab 跳转至${dir}第 ${targetLine + 1} 行: ${session.reason || "联动修改"}]`,
          },
        },
        ...(hoverMd ? { hoverMessage: hoverMd } : {}),
      });
    }
    try { targetEd.setDecorations(decos.jump, jumpItems); } catch {}
    showStatus(`DS: 第 ${targetLine + 1} 行有预测编辑 (Tab 跳转)`, "$(arrow-right)");
    return;
  }

  // READY_TO_APPLY: Zero-jitter in-place Red/Green Diff + optional top-of-file auto-import preview
  const delRange = session.displayRange || session.range;
  try {
    targetEd.setDecorations(decos.del, [{ range: delRange, ...(hoverMd ? { hoverMessage: hoverMd } : {}) }]);
  } catch {}

  const anchorLine = session.range.end.line;
  const anchorEnd = safeLineAt(targetEd.document, anchorLine).text.length;
  const anchorPos = new vscode.Position(anchorLine, anchorEnd);
  let previewLabel;
  if (session.isDelete) {
    previewLabel = `  [Tab 确认删除 · Esc 取消] (${session.reason || "删除冗余代码"})`;
  } else {
    const newLines = String(session.newText || "").replace(/\r\n?/g, "\n").split("\n");
    const headPreview = newLines[0].trim().slice(0, 64);
    const moreTag = newLines.length > 1 ? ` (+${newLines.length - 1} 行)` : "";
    const importTag = session.importSpec ? ` [+import ${session.importSpec.symbol}]` : "";
    previewLabel = `  + ${headPreview}${moreTag}${importTag}  [Tab 采纳 · Esc 取消]`;
  }
  const addOpt = {
    range: new vscode.Range(anchorPos, anchorPos),
    renderOptions: { after: { contentText: previewLabel } },
  };
  if (hoverMd) addOpt.hoverMessage = hoverMd;
  try { targetEd.setDecorations(decos.add, [addOpt]); } catch {}

  if (session.importSpec && typeof session.importSpec.line === "number") {
    const impLine = Math.max(0, Math.min(session.importSpec.line, (targetEd.document.lineCount || 1) - 1));
    const impEnd = safeLineAt(targetEd.document, impLine).text.length;
    const impPos = new vscode.Position(impLine, impEnd);
    try {
      targetEd.setDecorations(decos.importPreview, [
        {
          range: new vscode.Range(impPos, impPos),
          renderOptions: {
            after: { contentText: `  + ${session.importSpec.previewText} (Tab 同步导入)` },
          },
        },
      ]);
    } catch {}
  }
}

// ── Tab-to-Import Deterministic Auto-Import Resolver ───────────────────

const COMMON_LANG_KEYWORDS = new Set([
  "function", "return", "const", "let", "var", "async", "await", "import", "export", "from",
  "default", "class", "interface", "type", "enum", "extends", "implements", "public", "private",
  "protected", "static", "final", "void", "boolean", "string", "number", "object", "symbol",
  "undefined", "null", "true", "false", "this", "super", "new", "throw", "catch", "finally",
  "switch", "case", "break", "continue", "while", "for", "else", "elif", "typeof", "instanceof",
  "yield", "delete", "package", "record", "None", "True", "False", "self", "cls", "lambda",
]);

function extractCandidateNewSymbols(document, newCode) {
  const fullText = document.getText();
  const codeStr = String(newCode || "");
  const lang = String(document.languageId || "").toLowerCase();
  const allowLowerSymbols = JS_TS_SET.has(lang) || lang === "python";
  const pattern = allowLowerSymbols
    ? /\b[A-Za-z_$][A-Za-z0-9_$]{2,48}\b/g
    : /\b[A-Z][A-Za-z0-9_$]{1,48}\b/g;
  const tokens = codeStr.match(pattern) || [];
  const unique = [];
  const seen = new Set();
  for (const sym of tokens) {
    if (seen.has(sym) || BUILTIN_GLOBAL_SYMBOLS.has(sym) || COMMON_LANG_KEYWORDS.has(sym)) continue;
    seen.add(sym);
    const escaped = sym.replace(/\$/g, "\\$");
    const wordRe = new RegExp(`\\b${escaped}\\b`);
    if (wordRe.test(fullText)) continue;
    // Skip symbols locally declared or already imported inside newCode itself
    const localDeclRe = new RegExp(
      `\\b(?:const|let|var|function|class|interface|type|enum|def|record|struct|object)\\s+${escaped}\\b|\\basync\\s+(?:function|def)\\s+${escaped}\\b`
    );
    if (localDeclRe.test(codeStr)) continue;
    if (isSymbolAlreadyImportedInText(codeStr, sym)) continue;
    unique.push(sym);
    if (unique.length >= 6) break;
  }
  return unique;
}

function isSymbolAlreadyImportedInText(docText, symbol) {
  if (!docText || !symbol) return false;
  const escaped = String(symbol).replace(/\$/g, "\\$");
  const symRe = new RegExp(`\\b${escaped}\\b`);
  const lines = String(docText).replace(/\r\n?/g, "\n").split("\n");
  const maxLines = Math.min(lines.length, 120);
  let inMultilineImport = false;
  for (let i = 0; i < maxLines; i++) {
    const t = lines[i].trim();
    if (!t || t.startsWith("//") || t.startsWith("#")) continue;
    if (inMultilineImport) {
      if (symRe.test(t)) return true;
      if (t.includes("from ") || t.endsWith(";") || t.includes(")")) {
        inMultilineImport = false;
      }
      continue;
    }
    if (/^(?:import|from)\s/.test(t)) {
      const importPart = t.includes(";") ? t.slice(0, t.indexOf(";") + 1) : t;
      if (symRe.test(importPart)) return true;
      if ((importPart.includes("{") && !importPart.includes("}")) || (importPart.endsWith("(") && !importPart.includes(")"))) {
        inMultilineImport = true;
      }
    }
  }
  return false;
}

function computeRelativeModulePath(fromFsPath, toFsPath) {
  if (!fromFsPath || !toFsPath) return "";
  const fromDir = path.dirname(fromFsPath);
  let rel = path.relative(fromDir, toFsPath).replace(/\\/g, "/");
  rel = rel.replace(/\.(?:[cm]?tsx?|[cm]?jsx?)$/i, "");
  rel = rel.replace(/\/index$/i, "");
  if (!rel) return "./index";
  return rel.startsWith(".") ? rel : "./" + rel;
}

function buildImportSpecForSymbol(document, symbol, neighborDoc) {
  const curLang = String(document.languageId || "").toLowerCase();
  const neighborText = neighborDoc.getText();
  const lines = document.getText().replace(/\r\n?/g, "\n").split("\n");
  const eol = document.eol === "\r\n" || (vscode.EndOfLine && document.eol === vscode.EndOfLine.CRLF) ? "\r\n" : "\n";

  // 1. JS / TS / JSX / TSX
  if (JS_TS_SET.has(curLang) && JS_TS_SET.has(String(neighborDoc.languageId || "").toLowerCase())) {
    const escaped = symbol.replace(/\$/g, "\\$");
    const namedExportRe = new RegExp(
      `\\bexport\\s+(?:declare\\s+)?(?:async\\s+)?(?:class|function|interface|type|enum|const|let|var)\\s+${escaped}\\b|\\bexport\\s*\\{[^}]*\\b${escaped}\\b`
    );
    const defaultExportRe = new RegExp(`\\bexport\\s+default\\s+(?:class|function)?\\s*${escaped}\\b`);
    const isNamed = namedExportRe.test(neighborText);
    const isDefault = !isNamed && defaultExportRe.test(neighborText);
    if (!isNamed && !isDefault) return null;

    const modSpec = computeRelativeModulePath(
      document.uri && document.uri.fsPath,
      neighborDoc.uri && neighborDoc.uri.fsPath
    ) || `./${path.basename(String((neighborDoc.uri && neighborDoc.uri.fsPath) || "module")).replace(/\.[^.]+$/, "")}`;

    // Merge into existing `import { a } from 'modSpec'` if present
    if (isNamed) {
      for (let i = 0; i < Math.min(lines.length, 80); i++) {
        const lineText = lines[i];
        const m = lineText.match(/^(\s*import\s*\{\s*)([^}]+?)(\s*\}\s*from\s*['"])([^'"]+)(['"]\s*;?)/);
        if (m && m[4] === modSpec) {
          const existingList = m[2].trim().replace(/,\s*$/, "");
          const mergedLine = `${m[1]}${existingList}, ${symbol}${m[3]}${m[4]}${m[5]}`;
          return {
            symbol,
            line: i,
            replaceRange: new vscode.Range(new vscode.Position(i, 0), new vscode.Position(i, m[0].length)),
            insertText: mergedLine,
            previewText: mergedLine.trim(),
          };
        }
      }
    }

    let insertLine = 0;
    for (let i = 0; i < Math.min(lines.length, 80); i++) {
      const t = lines[i].trim();
      if (/^['"]use\s+\w+['"]/.test(t) || t.startsWith("#!") || /^import\s/.test(t)) {
        insertLine = i + 1;
      } else if (t && !t.startsWith("//") && !t.startsWith("/*") && !t.startsWith("*")) {
        break;
      }
    }
    const stmt = isDefault
      ? `import ${symbol} from "${modSpec}";`
      : `import { ${symbol} } from "${modSpec}";`;
    return {
      symbol,
      line: insertLine,
      insertPos: new vscode.Position(insertLine, 0),
      insertText: stmt + eol,
      previewText: stmt,
    };
  }

  // 2. Java / Kotlin
  if ((curLang === "java" || curLang === "kotlin") &&
      (neighborDoc.languageId === "java" || neighborDoc.languageId === "kotlin")) {
    const pkgMatch = neighborText.match(/^\s*package\s+([\w.]+)\s*;?/m);
    if (!pkgMatch) return null;
    const targetPkg = pkgMatch[1];
    const curPkgMatch = document.getText().match(/^\s*package\s+([\w.]+)\s*;?/m);
    if (curPkgMatch && curPkgMatch[1] === targetPkg) return null;

    const escaped = symbol.replace(/\$/g, "\\$");
    const declRe = new RegExp(`\\b(?:class|interface|enum|record|object)\\s+${escaped}\\b`);
    if (!declRe.test(neighborText)) return null;

    let insertLine = 0;
    for (let i = 0; i < Math.min(lines.length, 100); i++) {
      const t = lines[i].trim();
      if (t.startsWith("package ") || t.startsWith("import ")) {
        insertLine = i + 1;
      }
    }
    const semi = curLang === "java" ? ";" : "";
    const stmt = `import ${targetPkg}.${symbol}${semi}`;
    const needsLeadingBlank = insertLine > 0 && lines[insertLine - 1].trim().startsWith("package ");
    return {
      symbol,
      line: insertLine,
      insertPos: new vscode.Position(insertLine, 0),
      insertText: (needsLeadingBlank ? eol : "") + stmt + eol,
      previewText: stmt,
    };
  }

  // 3. Python
  if (curLang === "python" && neighborDoc.languageId === "python") {
    const escaped = symbol.replace(/\$/g, "\\$");
    const pyDeclRe = new RegExp(`^(?:class|def|async\\s+def)\\s+${escaped}\\b|^${escaped}\\s*=`, "m");
    if (!pyDeclRe.test(neighborText)) return null;
    const rawName = path.basename(String((neighborDoc.uri && neighborDoc.uri.fsPath) || "")).replace(/\.pyi?$/i, "");
    if (!rawName || !/^[A-Za-z_]\w*$/.test(rawName)) return null;

    for (let i = 0; i < Math.min(lines.length, 80); i++) {
      const m = lines[i].match(new RegExp(`^(from\\s+${rawName}\\s+import\\s+)([^#\\r\\n]+)(.*)$`));
      if (m && !m[2].includes("(")) {
        const merged = `${m[1]}${m[2].trim().replace(/,\s*$/, "")}, ${symbol}${m[3] || ""}`;
        return {
          symbol,
          line: i,
          replaceRange: new vscode.Range(new vscode.Position(i, 0), new vscode.Position(i, safeLineAt(document, i).text.length)),
          insertText: merged,
          previewText: merged.trim(),
        };
      }
    }

    let insertLine = 0;
    for (let i = 0; i < Math.min(lines.length, 60); i++) {
      const t = lines[i].trim();
      if (t.startsWith("#!") || /^#\s*-\*-/.test(t) || t.startsWith("import ") || t.startsWith("from ")) {
        insertLine = i + 1;
      } else if (t && !t.startsWith("#") && !t.startsWith('"""') && !t.startsWith("'''")) {
        break;
      }
    }
    const stmt = `from ${rawName} import ${symbol}`;
    return {
      symbol,
      line: insertLine,
      insertPos: new vscode.Position(insertLine, 0),
      insertText: stmt + eol,
      previewText: stmt,
    };
  }

  return null;
}

function resolveDeterministicAutoImport(document, newCode, explicitSymbol = "") {
  const cfg = config();
  if (!cfg || cfg.get("autoImport") === false) return null;
  if (!document || !document.uri || (!newCode && !explicitSymbol)) return null;
  const candidates = explicitSymbol
    ? (isSymbolAlreadyImportedInText(document.getText(), explicitSymbol) ? [] : [explicitSymbol])
    : extractCandidateNewSymbols(document, newCode);
  if (candidates.length === 0) return null;

  const curUri = document.uri.toString();
  const openDocs = [];
  if (vscode.window && Array.isArray(vscode.window.visibleTextEditors)) {
    for (const ed of vscode.window.visibleTextEditors) {
      if (ed && ed.document) openDocs.push(ed.document);
    }
  }
  if (vscode.workspace && Array.isArray(vscode.workspace.textDocuments)) {
    for (const d of vscode.workspace.textDocuments) {
      if (d && !openDocs.includes(d)) openDocs.push(d);
    }
  }

  for (const sym of candidates) {
    for (const nd of openDocs) {
      if (!nd || !nd.uri || typeof nd.getText !== "function") continue;
      if (nd.uri.toString() === curUri) continue;
      if (!isEditableCodeDocument(nd) || isSensitiveOrIgnoredDocument(nd)) continue;
      const spec = buildImportSpecForSymbol(document, sym, nd);
      if (spec) return spec;
    }
  }
  return null;
}

function renderPendingAutoImportPreview(editor, importSpec) {
  clearPendingAutoImportPreview();
  if (!editor || !importSpec || typeof editor.setDecorations !== "function") return;
  const decos = ensureNesDecorationTypes();
  if (!decos || !decos.importPreview) return;
  state.pendingAutoImport = {
    uri: editor.document.uri.toString(),
    spec: importSpec,
  };
  const line = Math.max(0, Math.min(importSpec.line || 0, (editor.document.lineCount || 1) - 1));
  const endCol = safeLineAt(editor.document, line).text.length;
  const pos = new vscode.Position(line, endCol);
  try {
    editor.setDecorations(decos.importPreview, [
      {
        range: new vscode.Range(pos, pos),
        renderOptions: {
          after: { contentText: `  + ${importSpec.previewText} (Tab 原子导入)` },
        },
      },
    ]);
  } catch {}
}

function clearPendingAutoImportPreview() {
  state.pendingAutoImport = null;
  const d = state.nesDecorations && state.nesDecorations.importPreview;
  if (!d || !vscode.window) return;
  const editors = Array.isArray(vscode.window.visibleTextEditors)
    ? vscode.window.visibleTextEditors
    : (vscode.window.activeTextEditor ? [vscode.window.activeTextEditor] : []);
  for (const ed of editors) {
    if (ed && typeof ed.setDecorations === "function") {
      try { ed.setDecorations(d, []); } catch {}
    }
  }
}

// ── Locate Old Text & Delete Range Calculation ─────────────────────────

// old 文本在文件中定位。逐字优先(多处出现取离光标最近); 失败按行 trim 模糊匹配
// 返回 {start, end} 字符偏移; 找不到返回 null。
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
      // 命中: 覆盖整行(含缩进, 不含行尾 \r)
      const last = s + oldLines.length - 1;
      hits.push({ start: offsets[s], end: offsets[last] + bare(docLines[last]).length });
    }
  }
  if (hits.length === 0) return null;
  hits.sort((a, b) => Math.abs(a.start - anchorOffset) - Math.abs(b.start - anchorOffset));
  return hits[0];
}

function computeFullLineDeleteRange(document, range) {
  const fullNow = document.getText();
  const liveStartOff = document.offsetAt(range.start);
  const liveEndOff = document.offsetAt(range.end);
  const lineStartOff = document.offsetAt(new vscode.Position(range.start.line, 0));
  const brk = fullNow.indexOf("\n", liveEndOff);
  const before = fullNow.slice(lineStartOff, liveStartOff);
  const after = fullNow.slice(liveEndOff, brk < 0 ? fullNow.length : brk);
  if (!before.trim() && !after.trim() && brk >= 0) {
    return new vscode.Range(new vscode.Position(range.start.line, 0), document.positionAt(brk + 1));
  }
  return range;
}

function parseNesPredictionPayload(raw, editableRegionOld = "") {
  const cleaned = String(raw || "")
    .replace(RE_DSML_TAIL, "")
    .trim();
  if (!cleaned) return null;

  // 1. Zeta <|editable_region_start|> ... <|editable_region_end|> window response
  const zetaMatch = cleaned.match(/<\|editable_region_start\|>\r?\n?([\s\S]*?)\r?\n?<\|editable_region_end\|>/);
  if (zetaMatch && editableRegionOld) {
    const newRegion = zetaMatch[1].replace(/<\|user_cursor_is_here\|>/g, "");
    if (newRegion.replace(/\r\n/g, "\n") === editableRegionOld.replace(/\r\n/g, "\n")) {
      return null;
    }
    return {
      file: "",
      old: editableRegionOld,
      new: newRegion,
      reason: "局部窗口改写",
    };
  }

  // 2. Strip optional markdown ```json fences
  let jsonCandidate = cleaned;
  const fence = cleaned.match(/```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```/i);
  if (fence) jsonCandidate = fence[1].trim();

  let pred = null;
  try {
    pred = JSON.parse(jsonCandidate);
  } catch {
    const m = jsonCandidate.match(/\{[\s\S]*\}/);
    if (m) {
      try { pred = JSON.parse(m[0]); } catch {}
    }
  }
  if (pred && typeof pred === "object" && Array.isArray(pred.edits) && pred.edits.length > 0) {
    pred = pred.edits[0];
  }
  if (!pred || typeof pred !== "object" || !pred.old) return null;
  return {
    file: typeof pred.file === "string" ? pred.file.trim() : "",
    old: String(pred.old),
    new: String(pred.new !== undefined ? pred.new : (pred.newCode || "")),
    reason: String(pred.reason || ""),
  };
}

// ── NES Session Activation, Tab Accept/Jump, and Esc Dismiss ───────────

function activateNesSession(session, editor = null) {
  if (typeof state.clearInlinePreviewHook === "function") {
    const activeUri =
      editor && editor.document && editor.document.uri ? editor.document.uri.toString() : "";
    try {
      if (activeUri) state.clearInlinePreviewHook(activeUri);
      if (session && session.uri && session.uri !== activeUri) {
        state.clearInlinePreviewHook(session.uri);
      }
    } catch {}
  }
  clearActiveNes({ keepTimer: true, keepStatus: true });
  state.activeNes = session;
  statBump("nesShown");
  setNesContextKey(true);
  renderActiveNesDecorations(editor);
}

function mergeOverlappingImportIntoReplacement(doc, editRange, replacementText, importSpec, isCrlf) {
  const eol = isCrlf ? "\r\n" : "\n";
  const impText = isCrlf
    ? String(importSpec.insertText || "").replace(/\r?\n/g, "\r\n")
    : String(importSpec.insertText || "");
  if (!impText || isSymbolAlreadyImportedInText(replacementText, importSpec.symbol)) {
    return replacementText;
  }
  if (importSpec.replaceRange) {
    const oldImpLine = doc.getText(importSpec.replaceRange);
    if (oldImpLine && replacementText.includes(oldImpLine)) {
      return replacementText.replace(oldImpLine, impText);
    }
  }
  const editStartOff = doc.offsetAt(editRange.start);
  const impOff = importSpec.replaceRange
    ? doc.offsetAt(importSpec.replaceRange.start)
    : (importSpec.insertPos ? doc.offsetAt(importSpec.insertPos) : 0);
  if (impOff <= editStartOff) {
    const sep = impText.endsWith("\n") ? "" : eol;
    return impText + sep + replacementText;
  }
  const repLines = replacementText.split(/\r?\n/);
  let insIdx = 0;
  for (let i = 0; i < Math.min(repLines.length, 40); i++) {
    const t = repLines[i].trim();
    if (
      t.startsWith("package ") ||
      t.startsWith("import ") ||
      t.startsWith("from ") ||
      t.startsWith("#!") ||
      /^['"]use\s+\w+['"]/.test(t)
    ) {
      insIdx = i + 1;
    } else if (t && !t.startsWith("//") && !t.startsWith("/*") && !t.startsWith("*") && !t.startsWith("#")) {
      break;
    }
  }
  const cleanImpLine = impText.replace(/\r?\n$/, "");
  repLines.splice(insIdx, 0, cleanImpLine);
  return repLines.join(eol);
}

async function acceptNesCommand() {
  const session = state.activeNes;
  if (!session) return false;

  const activeEd = vscode.window && vscode.window.activeTextEditor;
  // Multi-line selection yields to native indent Tab; single-line selection adopts directly (Cursor 0.47.2+)
  if (activeEd && activeEd.selection && !activeEd.selection.isEmpty) {
    if (activeEd.selection.start.line !== activeEd.selection.end.line) {
      clearActiveNes();
      try {
        await vscode.commands.executeCommand("editor.action.indentLines");
      } catch {}
      return false;
    }
  }

  const revealCenter =
    (vscode.TextEditorRevealType && vscode.TextEditorRevealType.InCenterIfOutsideViewport) || 2;

  // Step 1: Cross-file Portal jump -> validate target snapshot, open target file, center target line, transition to READY_TO_APPLY
  if (session.phase === NesPhase.READY_TO_CROSS_FILE) {
    if (session.targetDoc && typeof session.targetDoc.getText === "function") {
      if (session.targetDoc.getText(session.range) !== session.oldText) {
        clearActiveNes();
        showStatus("DS: 目标文件已变更，已取消过期预测", "$(warning)", 3000);
        return false;
      }
    }
    let targetEditor = findEditorForUri(session.uri);
    if (!targetEditor && session.targetDoc && vscode.window && typeof vscode.window.showTextDocument === "function") {
      try {
        targetEditor = await vscode.window.showTextDocument(session.targetDoc, { preview: false });
      } catch {}
    }
    if (!targetEditor) {
      clearActiveNes();
      return false;
    }
    session.version = typeof targetEditor.document.version === "number" ? targetEditor.document.version : session.version;
    targetEditor.selection = new vscode.Selection(session.range.start, session.range.start);
    if (typeof targetEditor.revealRange === "function") {
      targetEditor.revealRange(session.range, revealCenter);
    }
    session.phase = NesPhase.READY_TO_APPLY;
    renderActiveNesDecorations(targetEditor);
    showStatus(`DS: 已跳转至 ${session.fileName}:${session.range.start.line + 1} (再按 Tab 应用修改)`, "$(diff)");
    return true;
  }

  const targetEd = findEditorForUri(session.uri) || activeEd;
  if (!targetEd || !targetEd.document || targetEd.document.uri.toString() !== session.uri) {
    clearActiveNes();
    return false;
  }

  const doc = targetEd.document;
  if (
    (session.version !== null && session.version !== undefined &&
      typeof doc.version === "number" && doc.version !== session.version) ||
    doc.getText(session.range) !== session.oldText
  ) {
    clearActiveNes();
    showStatus("DS: 文档已变更，已取消过期预测", "$(warning)", 3000);
    return false;
  }

  // Step 2: Same-file distant jump -> smooth center scroll + move caret + transition to READY_TO_APPLY
  if (session.phase === NesPhase.READY_TO_JUMP) {
    targetEd.selection = new vscode.Selection(session.range.end, session.range.end);
    if (typeof targetEd.revealRange === "function") {
      targetEd.revealRange(session.range, revealCenter);
    }
    session.phase = NesPhase.READY_TO_APPLY;
    renderActiveNesDecorations(targetEd);
    showStatus(`DS: 再按一次 Tab 应用第 ${session.range.start.line + 1} 行修改`, "$(diff)");
    return true;
  }

  // Step 3: READY_TO_APPLY -> apply edit + auto-import in 1 atomic Undo transaction (safe against overlapping ranges!)
  const isCrlf =
    doc.eol === "\r\n" ||
    (vscode.EndOfLine && doc.eol === vscode.EndOfLine.CRLF) ||
    doc.getText().includes("\r\n");
  const finalNew = isCrlf
    ? String(session.newText || "").replace(/\r?\n/g, "\r\n")
    : String(session.newText || "");

  const editRange = session.isDelete ? computeFullLineDeleteRange(doc, session.range) : session.range;
  const editStartOff = doc.offsetAt(editRange.start);
  const editEndOff = doc.offsetAt(editRange.end);
  let applySeparateImport = Boolean(session.importSpec);
  let effectiveNewText = session.isDelete ? "" : finalNew;

  if (session.importSpec) {
    const impStartOff = session.importSpec.replaceRange
      ? doc.offsetAt(session.importSpec.replaceRange.start)
      : (session.importSpec.insertPos ? doc.offsetAt(session.importSpec.insertPos) : -1);
    const impEndOff = session.importSpec.replaceRange
      ? doc.offsetAt(session.importSpec.replaceRange.end)
      : impStartOff;
    const overlapsOrTouches = impStartOff >= 0 && impEndOff >= editStartOff && impStartOff <= editEndOff;
    if (overlapsOrTouches) {
      applySeparateImport = false;
      effectiveNewText = mergeOverlappingImportIntoReplacement(
        doc,
        editRange,
        effectiveNewText,
        session.importSpec,
        isCrlf
      );
    }
  }

  state.pendingNextEdit = null;
  state.lastSuggestion = null;
  state.ghostAnchor = null;
  clearActiveNes({ keepStatus: true });

  state.partialAcceptInFlight = true;
  let applied = false;
  try {
    if (typeof targetEd.edit === "function") {
      applied = await targetEd.edit((eb) => {
        if (session.isDelete && !effectiveNewText) {
          eb.delete(editRange);
        } else {
          eb.replace(editRange, effectiveNewText);
        }
        if (applySeparateImport && session.importSpec) {
          if (session.importSpec.replaceRange) {
            eb.replace(session.importSpec.replaceRange, session.importSpec.insertText);
          } else if (session.importSpec.insertPos) {
            eb.insert(session.importSpec.insertPos, session.importSpec.insertText);
          }
        }
      });
    } else if (vscode.workspace && typeof vscode.workspace.applyEdit === "function") {
      const wsEdit = new vscode.WorkspaceEdit();
      if (session.isDelete && !effectiveNewText) {
        wsEdit.delete(doc.uri, editRange);
      } else if (typeof wsEdit.replace === "function") {
        wsEdit.replace(doc.uri, editRange, effectiveNewText);
      }
      if (applySeparateImport && session.importSpec) {
        if (session.importSpec.replaceRange && typeof wsEdit.replace === "function") {
          wsEdit.replace(doc.uri, session.importSpec.replaceRange, session.importSpec.insertText);
        } else if (session.importSpec.insertPos && typeof wsEdit.insert === "function") {
          wsEdit.insert(doc.uri, session.importSpec.insertPos, session.importSpec.insertText);
        }
      }
      applied = await vscode.workspace.applyEdit(wsEdit);
    }
  } finally {
    state.partialAcceptInFlight = false;
  }

  if (!applied) {
    updateStatusBarModel();
    return false;
  }

  statBump("nesAccepted");
  const linePrefix = safeLineAt(doc, session.range.start.line).text;
  recordAcceptedSuggestion(session.uri, session.range.start.line, linePrefix, finalNew || session.oldText);
  recordTransformDiff(doc, session.range, session.oldText, finalNew);
  showStatus(
    session.importSpec
      ? `DS: 已应用修改并自动导入 ${session.importSpec.symbol}`
      : (session.isDelete ? "DS: 已删除冗余代码" : "DS: 已应用预测编辑"),
    "$(check)",
    3000
  );

  // Speculative next-jump prefetch for seamless Tab -> Tab -> Tab chaining
  scheduleAutoNes(targetEd, "post_accept", 90);
  return true;
}

function dismissNesCommand() {
  const session = state.activeNes;
  if (!session) return false;
  const doc = session.targetDoc || (findEditorForUri(session.uri) && findEditorForUri(session.uri).document);
  const linePrefix = doc ? safeLineAt(doc, session.range.start.line).text : "";
  recordRejectionCooldown(
    session.uri,
    session.range.start.line,
    linePrefix,
    session.newText || session.oldText,
    "escape"
  );
  state.pendingNextEdit = null;
  clearActiveNes();
  return true;
}

// ── Background Low-Frequency Event-Driven Auto-NES Pipeline ────────────

function collectOpenCrossFileSummaries(currentDoc, maxFiles = 3, maxCharsPerFile = 900) {
  if (!vscode.workspace || !Array.isArray(vscode.workspace.textDocuments)) return [];
  const curUri = currentDoc.uri.toString();
  const out = [];
  for (const doc of vscode.workspace.textDocuments) {
    if (!doc || !doc.uri || doc.uri.toString() === curUri) continue;
    if (!isEditableCodeDocument(doc) || isSensitiveOrIgnoredDocument(doc)) continue;
    if (doc.isReadonly === true) continue;
    const fname = doc.uri.fsPath ? path.basename(doc.uri.fsPath) : doc.uri.toString().split("/").pop();
    const text = String(doc.getText() || "");
    if (!text.trim()) continue;
    out.push({
      doc,
      uri: doc.uri.toString(),
      fileName: fname,
      snippet: text.slice(0, maxCharsPerFile),
    });
    if (out.length >= maxFiles) break;
  }
  return out;
}

function buildZetaEditableWindowPrompt(fileName, document, cursorLine, diffHistories, diagText) {
  const totalLines = document.lineCount || 1;
  const editStart = Math.max(0, cursorLine - 15);
  const editEnd = Math.min(totalLines - 1, cursorLine + 20);
  const ctxBeforeStart = Math.max(0, editStart - 30);
  const ctxAfterEnd = Math.min(totalLines - 1, editEnd + 25);

  const beforeLines = [];
  for (let i = ctxBeforeStart; i < editStart; i++) beforeLines.push(safeLineAt(document, i).text);
  const editableLines = [];
  const rawOldLines = [];
  for (let i = editStart; i <= editEnd; i++) {
    const t = safeLineAt(document, i).text;
    rawOldLines.push(t);
    editableLines.push(i === cursorLine ? t + "<|user_cursor_is_here|>" : t);
  }
  const afterLines = [];
  for (let i = editEnd + 1; i <= ctxAfterEnd; i++) afterLines.push(safeLineAt(document, i).text);

  const editableOld = rawOldLines.join("\n");
  const systemMsg =
    "You are a next-edit prediction engine. Rewrite ONLY the region inside <|editable_region_start|>...<|editable_region_end|> if a high-confidence follow-up edit or fix is clearly needed. If no edit is needed, output an empty JSON {\"old\":\"\",\"new\":\"\"}.";
  const userMsg =
    `File: ${fileName}\n\n` +
    `Recent Diff History:\n${diffHistories || "(none)"}\n\n` +
    (diagText ? `Diagnostics:\n${diagText}\n\n` : "") +
    `${beforeLines.join("\n")}\n` +
    `<|editable_region_start|>\n${editableLines.join("\n")}\n<|editable_region_end|>\n` +
    `${afterLines.join("\n")}`;

  return { systemMsg, userMsg, editableOld };
}

async function runAutoNes(editor, triggerSource) {
  const cfg = config();
  if (!cfg || cfg.get("enabled") === false || isSnoozed()) return;
  if (cfg.get("cursorPrediction") === false) return;
  if (!editor || !editor.document || isEditorReadonly(editor)) return;
  const document = editor.document;
  if (!isEditableCodeDocument(document) || isSensitiveOrIgnoredDocument(document)) return;
  const disabled = cfg.get("disabledLanguages") || [];
  if (disabled.includes(document.languageId) || !isLanguageAllowedByDynamicSetting(document.languageId)) return;
  if (cfg.get("tabInPeek") === false && isPeekViewEditor(editor, document)) return;
  if (!canRenderInlineDiff(editor, cfg)) return;

  const nesCfg = resolveNesConfig(cfg);
  if (!nesCfg.apiKey) return;

  const uri = document.uri.toString();
  if (state.inlinePreviewActive) return;
  if (state.activeTransformEditors && state.activeTransformEditors.has(uri)) return;
  // Do not interrupt an active inline ghost suggestion
  if (state.lastSuggestion && state.lastSuggestion.uri === uri) return;

  const initialVersion = typeof document.version === "number" ? document.version : null;
  const cursorPos = editor.selection.active;
  const diffHistories = formatCrossFileDiffHistories(8, 1200);
  const diagText = extractDiagnosticsContext(document, cursorPos, { plainFormat: true, lineRadius: 40 });
  if (!diffHistories && !diagText) return;

  const fileName = document.uri.fsPath ? path.basename(document.uri.fsPath) : (uri.split("/").pop() || "untitled");
  const neighbors = collectOpenCrossFileSummaries(document, 2, 900);

  let full = document.getText();
  let baseOffset = 0;
  if (full.length > 36000) {
    const curOff = document.offsetAt(cursorPos);
    baseOffset = Math.max(0, curOff - 18000);
    full = full.slice(baseOffset, curOff + 18000);
  }

  let systemMsg;
  let userMsg;
  let editableOld = "";
  if (nesCfg.promptFormat === "zeta") {
    ({ systemMsg, userMsg, editableOld } = buildZetaEditableWindowPrompt(
      fileName,
      document,
      cursorPos.line,
      diffHistories,
      diagText
    ));
  } else {
    const neighborBlock = neighbors.length > 0
      ? "\n\n其他已打开相关文件:\n" +
        neighbors.map((n) => `=== ${n.fileName} ===\n${n.snippet}`).join("\n\n")
      : "";
    systemMsg =
      "你是低打扰的下一处代码编辑预测器(Cursor Tab NES)。仅在存在高置信度的联动修改(如签名变更同步、重命名联动、编译报错修复、冗余清理)时才输出修改；不确定或无需修改时必须返回空 old，保持沉默不打扰用户。只输出 JSON。";
    userMsg =
      `当前文件: ${fileName} (光标第 ${cursorPos.line + 1} 行, 触发源: ${triggerSource})\n\n` +
      `跨文件最近编辑轨迹:\n${diffHistories || "(无)"}\n\n` +
      (diagText ? `实时编译器/Linter 诊断:\n${diagText}\n\n` : "") +
      `当前文件代码:\n${full}${neighborBlock}\n\n` +
      `严格输出 JSON: {"file": "${fileName} 或上述其他相关文件名", "old": "目标文件中逐字存在的待替换原代码", "new": "替换后的新代码(纯删除则为空串)", "reason": "简短中文原因"}\n` +
      `若无把握或无需修改，严格输出 {"file": "", "old": "", "new": "", "reason": ""}。`;
  }

  try {
    const raw = await requestChat(systemMsg, userMsg, null, {
      jsonMode: nesCfg.promptFormat !== "zeta",
      channel: "nes",
      thinkingOverride: "fast",
      maxTokens: 600,
      modelOverride: nesCfg.model,
      apiBaseOverride: nesCfg.apiBase,
      apiKeyOverride: nesCfg.apiKey,
    });
    if (!raw) return;

    const pred = parseNesPredictionPayload(raw, editableOld);
    if (!pred || !pred.old || pred.old === pred.new) return;

    // Resolve target document (current file or cross-file open neighbor!)
    let targetDoc = document;
    let targetBaseOffset = baseOffset;
    let targetFull = full;
    let isCrossFile = false;

    if (pred.file && pred.file !== fileName) {
      const hitNeighbor = neighbors.find(
        (n) => n.fileName === pred.file || n.fileName.toLowerCase() === pred.file.toLowerCase()
      );
      if (hitNeighbor) {
        targetDoc = hitNeighbor.doc;
        targetFull = targetDoc.getText();
        targetBaseOffset = 0;
        isCrossFile = true;
      }
    }

    if (!isCrossFile && initialVersion !== null && typeof document.version === "number" && document.version !== initialVersion) {
      return;
    }

    const anchorOff = isCrossFile ? 0 : Math.max(0, document.offsetAt(editor.selection.active) - targetBaseOffset);
    let loc = locateOldText(targetFull, pred.old, anchorOff);
    if (!loc && !isCrossFile && neighbors.length > 0) {
      for (const n of neighbors) {
        const nFull = n.doc.getText();
        const nLoc = locateOldText(nFull, pred.old, 0);
        if (nLoc) {
          targetDoc = n.doc;
          targetFull = nFull;
          targetBaseOffset = 0;
          loc = nLoc;
          isCrossFile = true;
          break;
        }
      }
    }
    if (!loc) return;

    const startPos = targetDoc.positionAt(loc.start + targetBaseOffset);
    const endPos = targetDoc.positionAt(loc.end + targetBaseOffset);
    const range = new vscode.Range(startPos, endPos);
    const snapshotOldText = targetFull.slice(loc.start, loc.end);
    if (targetDoc.getText(range) !== snapshotOldText || snapshotOldText === pred.new) return;

    const targetUri = targetDoc.uri.toString();
    const targetLinePrefix = safeLineAt(targetDoc, startPos.line).text;
    if (isSuggestionBlacklisted(targetUri, startPos.line, targetLinePrefix, pred.new || snapshotOldText)) {
      return;
    }

    const isDelete = !pred.new.trim();
    const liveCursorLine = editor.selection.active.line;
    const lineDist = Math.abs(startPos.line - liveCursorLine);
    const phase = isCrossFile
      ? NesPhase.READY_TO_CROSS_FILE
      : lineDist <= 2
        ? NesPhase.READY_TO_APPLY
        : NesPhase.READY_TO_JUMP;

    const importSpec = !isDelete ? resolveDeterministicAutoImport(targetDoc, pred.new) : null;
    const targetFileName = targetDoc.uri.fsPath
      ? path.basename(targetDoc.uri.fsPath)
      : (targetUri.split("/").pop() || fileName);

    if (state.inlinePreviewActive) return;

    activateNesSession(
      {
        phase,
        uri: targetUri,
        targetDoc,
        fileName: targetFileName,
        range,
        displayRange: isDelete ? computeFullLineDeleteRange(targetDoc, range) : range,
        oldText: snapshotOldText,
        newText: pred.new,
        reason: pred.reason || (isDelete ? "清理冗余代码" : "联动修改"),
        version: typeof targetDoc.version === "number" ? targetDoc.version : null,
        isDelete,
        importSpec,
        createdAt: Date.now(),
      },
      editor
    );
  } catch (err) {
    dbg(`auto-NES silent skip: ${err && err.message}`);
  }
}

function scheduleAutoNes(editor, triggerSource = "edit_pause", delayMs = 340) {
  const cfg = config();
  if (!cfg || cfg.get("enabled") === false || isSnoozed()) return;
  if (cfg.get("cursorPrediction") === false) return;
  if (!editor || !editor.document || !canRenderInlineDiff(editor, cfg)) return;
  if (state.nesTimer) {
    clearTimeout(state.nesTimer);
    state.nesTimer = null;
  }
  const wait = Math.max(40, Number(delayMs) || 340);
  const timer = setTimeout(() => {
    state.nesTimer = null;
    runAutoNes(editor, triggerSource);
  }, wait);
  if (timer && typeof timer.unref === "function") timer.unref();
  state.nesTimer = timer;
}

// ── Manual Ctrl+Alt+E Command (100% backward-compatible + upgraded Diff/Import) ──

async function nextEditCommand() {
  const log = (m) => outputChannel().appendLine(`[nextEdit] ${m}`);
  log("命令触发");
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    log("中止: 无活动编辑器(焦点不在代码页?)");
    vscode.window.showInformationMessage("DS: 请先把光标点进代码编辑器, 再按 Ctrl+Alt+E");
    return;
  }
  if (isEditorReadonly(editor)) {
    log("中止: 当前文档为只读");
    vscode.window.showInformationMessage("DS: 当前文档为只读，无法预测并应用编辑");
    return;
  }
  const document = editor.document;
  if (isSensitiveOrIgnoredDocument(document)) {
    log("中止: 当前文件命中隐私保护忽略规则");
    vscode.window.showInformationMessage("DS: 当前文件受隐私忽略规则保护，不外发上下文");
    return;
  }
  const uri = document.uri.toString();
  const initialVersion = typeof document.version === "number" ? document.version : null;
  log(`目标文件: ${document.uri.fsPath || uri}`);

  // 收集本文件 + 跨文件最近编辑轨迹 + 实时诊断
  const now = Date.now();
  const allFresh = state.recentEdits.filter(
    (e) => now - e.ts < RECENT_EDITS_TTL_MS && !isSensitiveOrIgnoredDocument(e.uri)
  );
  const editsText = allFresh.length
    ? allFresh
        .map((e, i) => {
          const locLabel = e.uri === uri ? `[第${e.line + 1}行]` : `[${e.filename} 第${e.line + 1}行]`;
          const diffPart = e.oldText && e.oldText !== e.text ? `${e.oldText} -> ${e.text}` : e.text;
          return `${i + 1}. ${locLabel} ${diffPart}`;
        })
        .join("\n")
    : "(无记录——按文件现状直接预测)";
  const diagText = extractDiagnosticsContext(document, editor.selection.active, {
    plainFormat: true,
    lineRadius: 50,
  });
  const fileName = document.uri.fsPath ? path.basename(document.uri.fsPath) : "untitled";

  // 超大文件绕光标截取; 截断后偏移需加 baseOffset 重定基
  let full = document.getText();
  let baseOffset = 0;
  if (full.length > 60000) {
    const cur = document.offsetAt(editor.selection.active);
    baseOffset = Math.max(0, cur - 30000);
    full = full.slice(baseOffset, cur + 30000);
  }

  const nesCfg = resolveNesConfig(config());
  const systemMsg = "你是代码编辑预测器。根据用户最近的编辑和文件内容,预测用户下一步最可能要做的修改。只输出 JSON,不要解释。";
  const userMsg = `文件: ${fileName}

最近编辑(按时间顺序):
${editsText}
${diagText ? `\n实时诊断:\n${diagText}\n` : ""}
文件全文:
${full}

预测下一步最可能的修改,严格输出 JSON(不要 markdown 代码块):
{"old": "要被替换的现有代码原文,必须在文件全文里逐字出现", "new": "替换后的新代码", "reason": "一句话中文原因"}
old 必须逐字存在于文件(含缩进),可以跨行;没有值得预测的修改就输出 {"old": "", "new": "", "reason": "无"}。`;

  showStatus("DS: 预测下一处编辑…");
  log(`发送请求(全文 ${full.length} 字符, 最近编辑 ${allFresh.length} 条)`);
  try {
    const raw = await requestChat(systemMsg, userMsg, null, {
      jsonMode: true,
      channel: "command",
      modelOverride: nesCfg.model,
      apiBaseOverride: nesCfg.apiBase,
      apiKeyOverride: nesCfg.apiKey,
    });
    log(`收到响应 ${raw ? raw.length : 0} 字符`);
    if (!raw) { showStatus("DS: 空响应", "$(warning)", 4000); return; }
    const pred = parseNesPredictionPayload(raw);
    if (!pred || !pred.old) {
      log(`无可预测编辑: ${raw.slice(0, 80)}`);
      showStatus("DS: 暂无可预测的编辑", "$(info)", 4000);
      return;
    }

    if (initialVersion !== null && typeof document.version === "number" && document.version !== initialVersion) {
      log(`中止: 文档版本已变更 (${initialVersion} -> ${document.version})`);
      showStatus("DS: 文档在预测期间已修改，已取消过时建议", "$(warning)", 4000);
      return;
    }

    const anchor = document.offsetAt(editor.selection.active);
    const loc = locateOldText(full, String(pred.old), anchor - baseOffset);
    if (!loc) {
      log(`原文定位失败(幻觉?): old=${String(pred.old).slice(0, 50)}`);
      showStatus("DS: 预测原文不在文件中(已拒展示,防幻觉)", "$(warning)", 5000);
      return;
    }

    const startPos = document.positionAt(loc.start + baseOffset);
    const endPos = document.positionAt(loc.end + baseOffset);
    const range = new vscode.Range(startPos, endPos);
    const snapshotOldText = full.slice(loc.start, loc.end);
    if (document.getText(range) !== snapshotOldText) {
      log("中止: 实时文档文本与预测快照不一致");
      showStatus("DS: 文档在预测期间已修改，已取消过时建议", "$(warning)", 4000);
      return;
    }
    const newText = String(pred.new || "");
    const cfg = config();

    // 纯删除预测(new 为空): 支持装饰器时走零弹窗原地红底删除线预览(Tab确认/Esc取消); 无装饰器环境回退确认框
    if (!newText.trim()) {
      const delRange = computeFullLineDeleteRange(document, range);
      if (canRenderInlineDiff(editor, cfg)) {
        editor.selection = new vscode.Selection(startPos, startPos);
        if (typeof editor.revealRange === "function") editor.revealRange(range);
        activateNesSession(
          {
            phase: NesPhase.READY_TO_APPLY,
            uri,
            targetDoc: document,
            fileName,
            range,
            displayRange: delRange,
            oldText: snapshotOldText,
            newText: "",
            reason: pred.reason || "删除冗余代码",
            version: initialVersion,
            isDelete: true,
            importSpec: null,
            createdAt: Date.now(),
          },
          editor
        );
        showStatus(`DS: 建议删除第 ${startPos.line + 1} 行 (按 Tab 确认 · Esc 取消)`, "$(trash)", 8000);
        return;
      }

      log(`删除类预测: 建议删除「${String(pred.old).slice(0, 40)}」@line${startPos.line + 1}, 等待用户确认`);
      showStatus(`DS: 模型建议删除第${startPos.line + 1}行`, "$(trash)", 8000);
      const choice = await vscode.window.showInformationMessage(
        `DS: 模型建议删除第${startPos.line + 1}行「${String(pred.old).slice(0, 30)}」`,
        "删除", "忽略"
      );
      if (choice !== "删除") { log("用户忽略删除"); return; }
      if (
        (initialVersion !== null && typeof document.version === "number" && document.version !== initialVersion) ||
        document.getText(range) !== snapshotOldText
      ) {
        log("中止: 确认删除期间文档已修改");
        showStatus("DS: 文档在确认期间已修改，已取消删除", "$(warning)", 4000);
        return;
      }
      const liveDelRange = computeFullLineDeleteRange(document, range);
      const edit = new vscode.WorkspaceEdit();
      edit.delete(document.uri, liveDelRange);
      await vscode.workspace.applyEdit(edit);
      log(`已删除 line${startPos.line + 1}(整行=${liveDelRange !== range})`);
      showStatus("DS: 已删除", "$(check)", 3000);
      return;
    }

    const importSpec = resolveDeterministicAutoImport(document, newText);
    state.pendingNextEdit = {
      uri,
      range,
      insertText: newText,
      version: initialVersion,
      oldText: snapshotOldText,
      importSpec,
    };
    state.lastSuggestion = {
      text: newText,
      uri,
      line: endPos.line,
      character: endPos.character,
      isNextEdit: true,
    };
    editor.selection = new vscode.Selection(endPos, endPos);
    if (typeof editor.revealRange === "function") editor.revealRange(range);

    if (canRenderInlineDiff(editor, cfg)) {
      activateNesSession(
        {
          phase: NesPhase.READY_TO_APPLY,
          uri,
          targetDoc: document,
          fileName,
          range,
          displayRange: range,
          oldText: snapshotOldText,
          newText,
          reason: pred.reason || "下一处编辑",
          version: initialVersion,
          isDelete: false,
          importSpec,
          createdAt: Date.now(),
        },
        editor
      );
    }

    showStatus("DS: " + String(pred.reason || "下一处编辑"), "$(lightbulb)", 6000);
    log(`跳转 line=${startPos.line + 1}, new=${String(pred.new || "").slice(0, 50)}`);
    await vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
  } catch (e) {
    log(`失败: ${e.message}`);
    showStatus("DS: 预测失败 " + String(e.message).slice(0, 40), "$(error)", 6000);
  }
}

function installClearNesHook() {
  state.clearActiveNesHook = () => {
    clearActiveNes();
    clearPendingAutoImportPreview();
  };
}
installClearNesHook();

function registerNextEditCommand(context) {
  installClearNesHook();
  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.nextEdit", nextEditCommand)
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.acceptNes", acceptNesCommand)
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.dismissNes", dismissNesCommand)
  );
}

module.exports = {
  NesPhase,
  NES_STATES: NesPhase,
  canRenderInlineDiff,
  locateOldText,
  buildZetaEditableWindowPrompt,
  parseNesPredictionPayload,
  isSymbolAlreadyImportedInText,
  resolveDeterministicAutoImport,
  mergeOverlappingImportIntoReplacement,
  renderPendingAutoImportPreview,
  clearPendingAutoImportPreview,
  activateNesSession,
  clearActiveNes,
  acceptNesCommand,
  dismissNesCommand,
  scheduleAutoNes,
  runAutoNes,
  nextEditCommand,
  registerNextEditCommand,
};
