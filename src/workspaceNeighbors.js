"use strict";

const fs = require("fs");
const path = require("path");
const url = require("url");
const vscode = require("vscode");
const {
  RECENT_EDITS_TTL_MS,
  normalizeLanguageId,
  safeLineAt,
  isEditableCodeDocument,
} = require("./constants");
const { state } = require("./state");
const { isSensitiveOrIgnoredDocument } = require("./config");
const { extractImportsFast, isCompatibleNeighborLang } = require("./contextEngine");

// ══════════════════════════════════════════════════════════════════════
// Workspace Unopened Neighbor Discovery — bounded async context lookup
// ══════════════════════════════════════════════════════════════════════

const MAX_FILE_BYTES = 200000;
const MAX_READ_FILES = 6;
const BUDGET_MS = 30;
const FIND_FILES_MAX_RESULTS = 80;
const FILE_INDEX_TTL_MS = 15000;
const NEIGHBOR_CACHE_MAX = 32;

const EXCLUDE_GLOB =
  "{**/node_modules/**,**/.git/**,**/dist/**,**/build/**,**/target/**,**/.venv/**,**/__pycache__/**,**/*.min.js,**/*.bundle.js,**/*.map,**/.env,**/.env.*,**/*.pem,**/*.key,**/*.p12,**/*.pfx,**/*.jks,**/id_rsa*,**/.npmrc,**/.pypirc,**/.netrc}";

const EXCLUDED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "target",
  ".venv",
  "__pycache__",
]);

const JS_TS_EXTS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];
const JS_TS_LANGS = new Set(["javascript", "typescript", "javascriptreact", "typescriptreact"]);

const CARET_STOP_WORDS = new Set([
  "if", "else", "for", "while", "do", "switch", "case", "break", "continue",
  "return", "throw", "try", "catch", "finally", "new", "delete", "typeof",
  "void", "in", "of", "instanceof", "const", "let", "var", "val", "mut",
  "function", "func", "fn", "def", "class", "interface", "struct", "enum",
  "trait", "impl", "type", "import", "from", "export", "default", "package",
  "public", "private", "protected", "static", "final", "async", "await",
  "yield", "this", "self", "super", "true", "false", "null", "none", "nil",
  "undefined", "int", "long", "double", "float", "bool", "boolean", "string",
  "str", "char", "byte", "auto", "pub", "use", "mod", "crate", "where",
]);

function raceWithBudget(promiseOrFn, remainingMs, fallbackVal) {
  if (remainingMs <= 0) return Promise.resolve(fallbackVal);
  let targetPromise;
  try {
    targetPromise = typeof promiseOrFn === "function" ? promiseOrFn() : promiseOrFn;
  } catch {
    return Promise.resolve(fallbackVal);
  }
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallbackVal), remainingMs);
    if (timer && typeof timer.unref === "function") timer.unref();
  });
  return Promise.race([
    Promise.resolve(targetPromise).catch(() => fallbackVal),
    timeoutPromise,
  ]).finally(() => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  });
}

function getUriString(u) {
  if (!u) return "";
  if (typeof u === "string") return u;
  return typeof u.toString === "function" ? u.toString() : "";
}

function getUriScheme(u, uriStr) {
  if (u && u.scheme) return String(u.scheme).toLowerCase();
  const s = uriStr || getUriString(u);
  const m = s.match(/^([A-Za-z][A-Za-z0-9+.-]*):/);
  return m ? m[1].toLowerCase() : "";
}

function uriToFsPath(u) {
  if (!u) return "";
  if (typeof u === "object" && typeof u.fsPath === "string" && u.fsPath) {
    return u.fsPath;
  }
  const s = getUriString(u);
  if (s.startsWith("file:")) {
    try {
      return url.fileURLToPath(s);
    } catch {}
  }
  if (typeof u === "object" && typeof u.path === "string" && u.path && (!u.scheme || u.scheme === "file")) {
    return u.path;
  }
  return "";
}

function fsPathToUri(fsPath, vsc) {
  if (vsc && vsc.Uri && typeof vsc.Uri.file === "function") {
    return vsc.Uri.file(fsPath);
  }
  const uriStr = url.pathToFileURL(fsPath).toString();
  return {
    scheme: "file",
    fsPath,
    path: fsPath.replace(/\\/g, "/"),
    toString: () => uriStr,
  };
}

function normalizePathKey(p) {
  if (!p) return "";
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function normalizeUriKey(uriOrObj, fsPathOpt) {
  const fp = fsPathOpt || uriToFsPath(uriOrObj);
  if (fp) return normalizePathKey(fp);
  const s = getUriString(uriOrObj);
  if (!s) return "";
  let decoded = s;
  try {
    decoded = decodeURIComponent(s);
  } catch {}
  const slashNorm = decoded.replace(/\\/g, "/");
  return process.platform === "win32" ? slashNorm.toLowerCase() : slashNorm;
}

function normalizeStem(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[-_]/g, "");
}

function getFileStem(fileName) {
  const base = path.posix.basename(String(fileName || "").replace(/\\/g, "/"));
  const dot = base.indexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

function isExcludedOrSensitivePath(filePathOrName) {
  const norm = String(filePathOrName || "").replace(/\\/g, "/");
  if (!norm) return true;
  const parts = norm.split("/").filter(Boolean);
  for (let i = 0; i < parts.length - 1; i++) {
    if (EXCLUDED_DIRS.has(parts[i].toLowerCase())) return true;
  }
  const base = (parts[parts.length - 1] || "").toLowerCase();
  if (!base) return true;
  if (EXCLUDED_DIRS.has(base)) return true;
  if (base.endsWith(".min.js") || base.endsWith(".bundle.js") || base.endsWith(".map")) return true;
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (
    base.endsWith(".pem") ||
    base.endsWith(".key") ||
    base.endsWith(".p12") ||
    base.endsWith(".pfx") ||
    base.endsWith(".jks")
  ) {
    return true;
  }
  if (base.startsWith("id_rsa")) return true;
  if (base === ".npmrc" || base === ".pypirc" || base === ".netrc") return true;
  if (isSensitiveOrIgnoredDocument(filePathOrName)) return true;
  return false;
}

function inferLanguageIdFromPath(filePath) {
  const base = path.posix.basename(String(filePath || "").replace(/\\/g, "/")).toLowerCase();
  const dot = base.lastIndexOf(".");
  if (dot < 0 || dot === base.length - 1) return "";
  const ext = base.slice(dot + 1);
  return normalizeLanguageId(ext);
}

function isTestFileName(filePath) {
  const norm = String(filePath || "").replace(/\\/g, "/").toLowerCase();
  const base = path.posix.basename(norm);
  return (
    norm.includes("/test/") ||
    norm.includes("/tests/") ||
    norm.includes("/__tests__/") ||
    base.includes(".test.") ||
    base.includes(".spec.") ||
    base.endsWith("_test.go") ||
    base.endsWith("test.java") ||
    base.endsWith("test.kt") ||
    base.startsWith("test_")
  );
}

function isWithinRoots(realPath, allowedRoots) {
  if (!realPath || !allowedRoots || allowedRoots.length === 0) return false;
  const target = normalizePathKey(realPath);
  for (const root of allowedRoots) {
    const normRoot = normalizePathKey(root);
    const rel = path.relative(normRoot, target);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

function extractCaretTokens(document, position) {
  const exact = new Set();
  const norm = new Set();
  const receiverExact = new Set();
  const receiverNorm = new Set();
  if (!document || !position) return { exact, norm, receiverExact, receiverNorm };

  const startLine = Math.max(0, position.line - 12);
  const lines = [];
  for (let i = startLine; i <= position.line; i++) {
    const raw = safeLineAt(document, i).text;
    lines.push(i === position.line ? raw.slice(0, position.character) : raw);
  }
  const snippet = lines.join("\n");
  const curLinePrefix = lines[lines.length - 1] || "";

  // Direct receiver before '.', '::', or '(' on current / recent lines
  const recRe = /([A-Za-z_][A-Za-z0-9_]*)\s*(?:\.|::|\()/g;
  let rm;
  while ((rm = recRe.exec(snippet)) !== null) {
    const tok = rm[1];
    const low = tok.toLowerCase();
    if (tok.length >= 2 && !CARET_STOP_WORDS.has(low)) {
      receiverExact.add(low);
      receiverNorm.add(normalizeStem(tok));
    }
  }
  // Trailing partial/dot token right at caret
  const tailMatch = curLinePrefix.match(/([A-Za-z_][A-Za-z0-9_]*)\s*\.?\s*$/);
  if (tailMatch) {
    const tok = tailMatch[1];
    const low = tok.toLowerCase();
    if (tok.length >= 2 && !CARET_STOP_WORDS.has(low)) {
      receiverExact.add(low);
      receiverNorm.add(normalizeStem(tok));
    }
  }

  const idRe = /[A-Za-z_][A-Za-z0-9_]{1,}/g;
  let m;
  while ((m = idRe.exec(snippet)) !== null) {
    const tok = m[0];
    const low = tok.toLowerCase();
    if (CARET_STOP_WORDS.has(low)) continue;
    exact.add(low);
    norm.add(normalizeStem(tok));
  }
  return { exact, norm, receiverExact, receiverNorm };
}

function splitTopLevelComma(expr) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i];
    if (c === "{") depth++;
    else if (c === "}") depth = Math.max(0, depth - 1);
    else if (c === "," && depth === 0) {
      parts.push(expr.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(expr.slice(start));
  return parts;
}

function expandRustUseTree(prefixSegs, rawExpr, out, maxItems = 32) {
  if (out.length >= maxItems) return;
  const expr = String(rawExpr || "").trim();
  if (!expr) return;
  const branches = splitTopLevelComma(expr);
  if (branches.length > 1) {
    for (const br of branches) {
      expandRustUseTree(prefixSegs, br, out, maxItems);
      if (out.length >= maxItems) break;
    }
    return;
  }
  const openIdx = expr.indexOf("{");
  if (openIdx >= 0) {
    const closeIdx = expr.lastIndexOf("}");
    if (closeIdx > openIdx) {
      const head = expr.slice(0, openIdx).replace(/::\s*$/, "").trim();
      const headSegs = head
        ? head.split("::").map((s) => s.trim()).filter(Boolean)
        : [];
      const inner = expr.slice(openIdx + 1, closeIdx);
      expandRustUseTree(prefixSegs.concat(headSegs), inner, out, maxItems);
      return;
    }
  }
  const asMatch = expr.match(/^([\s\S]+?)\s+as\s+([A-Za-z_]\w*)$/);
  const pathPart = asMatch ? asMatch[1].trim() : expr;
  const alias = asMatch ? asMatch[2].trim() : "";
  const leafSegs = pathPart
    .split("::")
    .map((s) => s.trim())
    .filter((s) => s && s !== "*");
  const fullSegs = prefixSegs.concat(leafSegs);
  if (fullSegs.length > 0 || alias) {
    out.push({ segs: fullSegs, alias });
  }
}

function matchesPathSuffix(normSlash, suf) {
  const s = String(suf || "").toLowerCase();
  if (!s) return false;
  const clean = s.replace(/^\/+/, "");
  if (!clean) return false;
  if (s.endsWith("/")) {
    return normSlash.includes("/" + clean) || normSlash.startsWith(clean);
  }
  return normSlash === clean || normSlash.endsWith("/" + clean);
}

function parseImportTargets(docText, languageId, docDir, allowedRoots) {
  const normLang = normalizeLanguageId(languageId);
  const importsText = extractImportsFast(docText, normLang);
  const directPaths = [];
  const suffixTargets = [];
  const stems = new Set();
  const symbolsByTarget = new Map(); // normalized target key -> Set<symbolLower>

  const addStem = (s) => {
    const clean = String(s || "").trim();
    if (!clean || clean.length < 2) return;
    stems.add(clean.toLowerCase());
    stems.add(normalizeStem(clean));
  };

  const addTargetSymbol = (targetKey, sym) => {
    const k = String(targetKey || "").replace(/^\/+/, "").toLowerCase();
    const s = String(sym || "").trim().toLowerCase();
    if (!k || !s || s === "*" || s === "self") return;
    let set = symbolsByTarget.get(k);
    if (!set) {
      set = new Set();
      symbolsByTarget.set(k, set);
    }
    set.add(s);
    set.add(normalizeStem(s));
  };

  const pushRelativeJsTs = (spec) => {
    if (!docDir) return;
    const base = path.resolve(docDir, spec);
    directPaths.push(base);
    const ext = path.extname(base).toLowerCase();
    if (!ext) {
      for (const e of JS_TS_EXTS) directPaths.push(base + e);
      for (const e of [".ts", ".tsx", ".js", ".jsx"]) directPaths.push(path.join(base, "index" + e));
    } else if (ext === ".js" || ext === ".jsx" || ext === ".mjs" || ext === ".cjs") {
      // ESM TS projects often import "./foo.js" for "./foo.ts"
      const noExt = base.slice(0, -ext.length);
      for (const e of [".ts", ".tsx", ".mts", ".cts"]) directPaths.push(noExt + e);
    }
    addStem(path.basename(spec, ext));
  };

  if (JS_TS_LANGS.has(normLang)) {
    const specRe = /(?:from\s+|import\s+|require\s*\(\s*)['"]([^'"]+)['"]/g;
    let m;
    while ((m = specRe.exec(importsText)) !== null) {
      const spec = m[1].trim();
      if (!spec) continue;
      if (spec.startsWith("./") || spec.startsWith("../")) {
        pushRelativeJsTs(spec);
      } else {
        const seg = spec.split("/").filter(Boolean).pop();
        if (seg) addStem(seg.replace(/\.[^.]+$/, ""));
        suffixTargets.push(spec.replace(/^@[^/]+\//, ""));
      }
    }
    const namedRe = /import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/g;
    let nm;
    while ((nm = namedRe.exec(importsText)) !== null) {
      for (const part of nm[1].split(",")) {
        const id = part.trim().split(/\s+as\s+/)[0].trim();
        addStem(id);
      }
    }
    const defRe = /import\s+(?:type\s+)?([A-Za-z_$][\w$]*)\s*(?:,|\s+from\b)/g;
    let dm;
    while ((dm = defRe.exec(importsText)) !== null) {
      addStem(dm[1]);
    }
  } else if (normLang === "python") {
    const lines = importsText.split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      const fm = line.match(/^from\s+(\.+)([A-Za-z0-9_.]*)\s+import\s+(.+)$/);
      if (fm) {
        const dots = fm[1].length;
        const mod = fm[2] || "";
        const importedList = fm[3].replace(/[()]/g, "");
        if (docDir) {
          let baseDir = docDir;
          for (let d = 1; d < dots; d++) baseDir = path.dirname(baseDir);
          if (mod) {
            const modParts = mod.split(".").filter(Boolean);
            const target = path.join(baseDir, ...modParts);
            directPaths.push(target + ".py", path.join(target, "__init__.py"));
            const modStem = modParts[modParts.length - 1];
            addStem(modStem);
            for (const item of importedList.split(",")) {
              const sym = item.trim().split(/\s+as\s+/)[0].trim();
              if (!sym || sym === "*") continue;
              directPaths.push(path.join(target, sym + ".py"), path.join(target, sym, "__init__.py"));
              addStem(sym);
              addTargetSymbol(modStem, sym);
            }
          } else {
            for (const item of importedList.split(",")) {
              const sym = item.trim().split(/\s+as\s+/)[0].trim();
              if (!sym || sym === "*") continue;
              const target = path.join(baseDir, sym);
              directPaths.push(target + ".py", path.join(target, "__init__.py"));
              addStem(sym);
            }
          }
        }
        for (const item of importedList.split(",")) {
          const sym = item.trim().split(/\s+as\s+/)[0].trim();
          if (sym && sym !== "*") addStem(sym);
        }
        continue;
      }

      const absFrom = line.match(/^from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\s+(.+)$/);
      if (absFrom) {
        const modParts = absFrom[1].split(".").filter(Boolean);
        const modPath = modParts.join("/");
        suffixTargets.push(modPath + ".py", modPath + "/__init__.py");
        const modStem = modParts[modParts.length - 1];
        addStem(modStem);
        const roots = allowedRoots && allowedRoots.length > 0 ? allowedRoots : (docDir ? [docDir] : []);
        for (const r of roots) {
          const base = path.join(r, ...modParts);
          directPaths.push(base + ".py", path.join(base, "__init__.py"));
        }
        for (const item of absFrom[2].replace(/[()]/g, "").split(",")) {
          const sym = item.trim().split(/\s+as\s+/)[0].trim();
          if (!sym || sym === "*") continue;
          addStem(sym);
          addTargetSymbol(modPath + ".py", sym);
          addTargetSymbol(modPath + "/__init__.py", sym);
          addTargetSymbol(modStem, sym);
          suffixTargets.push(modPath + "/" + sym + ".py", modPath + "/" + sym + "/__init__.py");
          for (const r of roots) {
            const subBase = path.join(r, ...modParts, sym);
            directPaths.push(subBase + ".py", path.join(subBase, "__init__.py"));
          }
        }
        continue;
      }

      const imp = line.match(/^import\s+(.+)$/);
      if (imp) {
        for (const item of imp[1].split(",")) {
          const mod = item.trim().split(/\s+as\s+/)[0].trim();
          if (!mod) continue;
          const modParts = mod.split(".").filter(Boolean);
          const modPath = modParts.join("/");
          suffixTargets.push(modPath + ".py", modPath + "/__init__.py");
          addStem(modParts[modParts.length - 1]);
          const roots = allowedRoots && allowedRoots.length > 0 ? allowedRoots : (docDir ? [docDir] : []);
          for (const r of roots) {
            const base = path.join(r, ...modParts);
            directPaths.push(base + ".py", path.join(base, "__init__.py"));
          }
        }
      }
    }
  } else if (normLang === "go") {
    const strRe = /"([^"]+)"/g;
    let m;
    while ((m = strRe.exec(importsText)) !== null) {
      const impPath = m[1].trim();
      if (!impPath) continue;
      const parts = impPath.split("/").filter(Boolean);
      const pkg = parts[parts.length - 1];
      if (pkg) addStem(pkg);
      if (parts.length >= 2) {
        suffixTargets.push(parts.slice(-2).join("/") + "/");
      }
      if (pkg) suffixTargets.push("/" + pkg + "/");
    }
  } else if (normLang === "java" || normLang === "kotlin") {
    const impRe = /^import\s+(?:static\s+)?([\w.]+)\s*;?/gm;
    let m;
    while ((m = impRe.exec(importsText)) !== null) {
      const fqn = m[1].trim();
      if (!fqn || fqn.endsWith(".*")) {
        const pkg = fqn.replace(/\.\*$/, "");
        if (pkg) suffixTargets.push(pkg.replace(/\./g, "/") + "/");
        continue;
      }
      const parts = fqn.split(".");
      const last = parts[parts.length - 1];
      addStem(last);
      const relSlash = parts.join("/");
      suffixTargets.push(relSlash + ".java", relSlash + ".kt");
      if (m[0].includes("static") && parts.length >= 2) {
        const clsParts = parts.slice(0, -1);
        addStem(clsParts[clsParts.length - 1]);
        const clsSlash = clsParts.join("/");
        suffixTargets.push(clsSlash + ".java", clsSlash + ".kt");
      }
    }
  } else if (normLang === "rust") {
    // extractImportsFast omits `mod foo;`, so scan top lines for mod declarations
    const topLines = String(docText || "").split(/\r?\n/).slice(0, 150);
    for (const raw of topLines) {
      const mm = raw.trim().match(/^(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*;/);
      if (mm) {
        const modName = mm[1];
        addStem(modName);
        if (docDir) {
          directPaths.push(path.join(docDir, `${modName}.rs`));
          directPaths.push(path.join(docDir, modName, "mod.rs"));
        }
      }
    }
    const useRe = /(?:pub(?:\s*\([^)]*\))?\s+)?use\s+([\s\S]*?);/g;
    let m;
    while ((m = useRe.exec(importsText)) !== null) {
      const expanded = [];
      expandRustUseTree([], m[1], expanded);
      for (const item of expanded) {
        const rawSegs = item.segs;
        if (rawSegs.length === 0) continue;
        const headScope = rawSegs[0];
        const cleanSegs = (headScope === "crate" || headScope === "self" || headScope === "super")
          ? rawSegs.slice(1)
          : rawSegs;
        if (cleanSegs.length === 0) continue;

        for (const seg of cleanSegs) {
          if (seg !== "self") addStem(seg);
        }
        if (item.alias) addStem(item.alias);

        const modSegs = cleanSegs.filter((s) => s !== "self");
        if (modSegs.length >= 1) {
          const firstMod = modSegs[0];
          const firstRs = firstMod + ".rs";
          const firstModRs = firstMod + "/mod.rs";
          suffixTargets.push(firstRs, firstModRs);
          if (docDir && (headScope === "self" || headScope === "super")) {
            const base = headScope === "super" ? path.dirname(docDir) : docDir;
            directPaths.push(path.join(base, firstRs), path.join(base, firstMod, "mod.rs"));
          }
          if (modSegs.length >= 2) {
            const twoPath = modSegs.slice(0, 2).join("/");
            suffixTargets.push(twoPath + ".rs", twoPath + "/mod.rs");
            const parentPath = modSegs.slice(0, -1).join("/");
            suffixTargets.push(parentPath + ".rs", parentPath + "/mod.rs");
            const leaf = modSegs[modSegs.length - 1];
            addTargetSymbol(firstRs, leaf);
            addTargetSymbol(firstModRs, leaf);
            addTargetSymbol(parentPath + ".rs", leaf);
            addTargetSymbol(parentPath + "/mod.rs", leaf);
            addTargetSymbol(firstMod, leaf);
            if (item.alias) {
              addTargetSymbol(firstRs, item.alias);
              addTargetSymbol(firstModRs, item.alias);
              addTargetSymbol(parentPath + ".rs", item.alias);
              addTargetSymbol(parentPath + "/mod.rs", item.alias);
              addTargetSymbol(firstMod, item.alias);
            }
          }
        }
      }
    }
  } else if (normLang === "c" || normLang === "cpp") {
    const incRe = /#\s*include\s*"([^"]+)"/g;
    let m;
    while ((m = incRe.exec(importsText)) !== null) {
      const inc = m[1].trim();
      if (!inc) continue;
      if (docDir) directPaths.push(path.resolve(docDir, inc));
      if (allowedRoots) {
        for (const r of allowedRoots) directPaths.push(path.resolve(r, inc));
      }
      suffixTargets.push(inc.replace(/\\/g, "/"));
      addStem(path.basename(inc, path.extname(inc)));
    }
  }

  return { directPaths, suffixTargets, stems, symbolsByTarget };
}

function collectOpenBufferSets(vsc) {
  const openUris = new Set();
  const openUriByKey = new Map();
  const addDoc = (doc) => {
    if (!doc || !doc.uri) return;
    const u = getUriString(doc.uri);
    if (u) openUris.add(u);
    const key = normalizeUriKey(doc.uri);
    if (key && u && !openUriByKey.has(key)) openUriByKey.set(key, u);
  };
  const visible = vsc.window && Array.isArray(vsc.window.visibleTextEditors)
    ? vsc.window.visibleTextEditors
    : [];
  for (const ed of visible) addDoc(ed && ed.document);
  const openDocs = vsc.workspace && Array.isArray(vsc.workspace.textDocuments)
    ? vsc.workspace.textDocuments
    : [];
  for (const doc of openDocs) addDoc(doc);
  return { openUris, openUriByKey };
}

async function resolveRealPath(p, fsApi, fsPromises) {
  if (!p) return "";
  if (fsPromises && typeof fsPromises.realpath === "function") {
    try {
      return await fsPromises.realpath(p);
    } catch {}
  }
  if (fsApi && typeof fsApi.realpathSync === "function") {
    try {
      if (typeof fsApi.realpathSync.native === "function") {
        return fsApi.realpathSync.native(p);
      }
      return fsApi.realpathSync(p);
    } catch {}
  }
  return path.resolve(p);
}

async function getAllowedWorkspaceRoots(vsc, document, docFsPath, fsApi, fsPromises) {
  const roots = [];
  const seen = new Set();
  const addRoot = async (p) => {
    if (!p) return;
    const real = await resolveRealPath(p, fsApi, fsPromises);
    const key = normalizePathKey(real);
    if (!seen.has(key)) {
      seen.add(key);
      roots.push(real);
    }
  };

  if (vsc.workspace) {
    if (typeof vsc.workspace.getWorkspaceFolder === "function" && document && document.uri) {
      try {
        const wf = vsc.workspace.getWorkspaceFolder(document.uri);
        if (wf && wf.uri) await addRoot(uriToFsPath(wf.uri));
      } catch {}
    }
    if (Array.isArray(vsc.workspace.workspaceFolders)) {
      for (const wf of vsc.workspace.workspaceFolders) {
        if (wf && wf.uri) await addRoot(uriToFsPath(wf.uri));
      }
    }
  }
  const hasExplicitRoots = roots.length > 0;
  if (!hasExplicitRoots && docFsPath) {
    await addRoot(path.dirname(docFsPath));
  }
  return { roots, hasExplicitRoots };
}

async function getWorkspaceFilesCached(vsc, rootKey, token, remainingMs, nowFn) {
  const cache = state.workspaceFileIndexCache;
  if (
    cache &&
    cache.rootKey === rootKey &&
    Array.isArray(cache.files) &&
    nowFn() - cache.ts < FILE_INDEX_TTL_MS
  ) {
    return cache.files;
  }
  if (!vsc.workspace || typeof vsc.workspace.findFiles !== "function") {
    return [];
  }
  const found = await raceWithBudget(
    () => vsc.workspace.findFiles("**/*", EXCLUDE_GLOB, FIND_FILES_MAX_RESULTS, token),
    remainingMs,
    null
  );
  if (!Array.isArray(found)) return [];
  state.workspaceFileIndexCache = {
    rootKey,
    ts: nowFn(),
    files: found,
  };
  return found;
}

async function verifyAndStatCandidate(cand, allowedRoots, hasExplicitRoots, vsc, fsPromises, remainingMs) {
  const fsPath = cand.fsPath;
  if (fsPath && fsPromises && typeof fsPromises.lstat === "function") {
    let lstatRes = null;
    try {
      lstatRes = await raceWithBudget(() => fsPromises.lstat(fsPath), remainingMs, null);
    } catch {
      lstatRes = null;
    }
    if (lstatRes) {
      if (typeof lstatRes.isFile === "function" && !lstatRes.isFile() && !(typeof lstatRes.isSymbolicLink === "function" && lstatRes.isSymbolicLink())) {
        return { ok: false };
      }
      let realPath = fsPath;
      if (typeof fsPromises.realpath === "function") {
        try {
          realPath = await raceWithBudget(() => fsPromises.realpath(fsPath), remainingMs, "");
        } catch {
          return { ok: false };
        }
        if (!realPath) return { ok: false };
      }
      if ((hasExplicitRoots || cand.isRelativeImport) && !isWithinRoots(realPath, allowedRoots)) {
        return { ok: false };
      }
      let fileStat = lstatRes;
      if (typeof lstatRes.isSymbolicLink === "function" && lstatRes.isSymbolicLink() && typeof fsPromises.stat === "function") {
        try {
          fileStat = await raceWithBudget(() => fsPromises.stat(realPath), remainingMs, null);
        } catch {
          return { ok: false };
        }
        if (!fileStat) return { ok: false };
      }
      if (typeof fileStat.isFile === "function" && !fileStat.isFile()) {
        return { ok: false };
      }
      const size = typeof fileStat.size === "number" ? fileStat.size : 0;
      if (size > MAX_FILE_BYTES) return { ok: false };
      const mtimeMs = typeof fileStat.mtimeMs === "number" ? fileStat.mtimeMs : -1;
      return { ok: true, realPath, size, mtimeMs, usedDisk: true };
    }
  }

  // Fallback to vscode.workspace.fs.stat when disk fsPath is virtual/mocked
  if (vsc.workspace && vsc.workspace.fs && typeof vsc.workspace.fs.stat === "function" && cand.uriObj) {
    try {
      const st = await raceWithBudget(() => vsc.workspace.fs.stat(cand.uriObj), remainingMs, null);
      if (st) {
        const size = typeof st.size === "number" ? st.size : 0;
        if (size > MAX_FILE_BYTES) return { ok: false };
        const mtimeMs = typeof st.mtime === "number" ? st.mtime : -1;
        return { ok: true, realPath: fsPath, size, mtimeMs, usedDisk: false };
      }
    } catch {
      return { ok: false };
    }
  }

  // Minimal mock fallback when workspace.fs.stat is absent but workspace.fs.readFile exists
  if (vsc.workspace && vsc.workspace.fs && typeof vsc.workspace.fs.readFile === "function" && cand.uriObj) {
    if (fsPath && (hasExplicitRoots || cand.isRelativeImport) && !isWithinRoots(path.resolve(fsPath), allowedRoots)) {
      return { ok: false };
    }
    return { ok: true, realPath: "", size: -1, mtimeMs: -1, usedDisk: false };
  }

  return fsPath ? { ok: false } : { ok: true, realPath: "", size: -1, mtimeMs: -1, usedDisk: false };
}

async function readCandidateText(cand, statInfo, vsc, fsPromises, remainingMs) {
  let rawBuf = null;
  if (vsc.workspace && vsc.workspace.fs && typeof vsc.workspace.fs.readFile === "function" && cand.uriObj && !statInfo.usedDisk) {
    rawBuf = await raceWithBudget(() => vsc.workspace.fs.readFile(cand.uriObj), remainingMs, null);
  } else if (statInfo.realPath && fsPromises && typeof fsPromises.readFile === "function") {
    rawBuf = await raceWithBudget(() => fsPromises.readFile(statInfo.realPath), remainingMs, null);
  } else if (vsc.workspace && vsc.workspace.fs && typeof vsc.workspace.fs.readFile === "function" && cand.uriObj) {
    rawBuf = await raceWithBudget(() => vsc.workspace.fs.readFile(cand.uriObj), remainingMs, null);
  }
  if (!rawBuf) return null;

  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf);
  if (buf.byteLength === 0 || buf.byteLength > MAX_FILE_BYTES) return null;
  if (buf.includes(0)) return null; // Binary NUL-byte guard

  let text = buf.toString("utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text.length > 0 ? text : null;
}

/**
 * Discovers and reads up to 6 relevant unopened workspace neighbor files within a 30 ms async budget.
 * Never returns or overwrites disk content for URIs already open in editor tabs (returns score-only metadata for open tabs).
 */
async function collectWorkspaceNeighbors(document, position, token, deps = {}) {
  try {
    if (!isEditableCodeDocument(document)) return [];
    if (token && token.isCancellationRequested) return [];

    const vsc = deps.vscode || vscode;
    const fsApi = deps.fs || fs;
    const fsPromises = (fsApi && fsApi.promises) || fs.promises;
    const nowFn = typeof deps.now === "function" ? deps.now : () => Date.now();
    const budgetMs = typeof deps.budgetMs === "number" && deps.budgetMs > 0 ? deps.budgetMs : BUDGET_MS;
    const deadline = nowFn() + budgetMs;
    const remaining = () => Math.max(0, deadline - nowFn());

    const curUri = getUriString(document.uri);
    const curLang = normalizeLanguageId(document.languageId);
    if (!curUri || !curLang) return [];

    const docFsPath = uriToFsPath(document.uri);
    const curKey = normalizeUriKey(document.uri, docFsPath);
    const docDir = docFsPath ? path.dirname(docFsPath) : "";
    const curIsTest = isTestFileName(docFsPath || curUri);

    const { roots: allowedRoots, hasExplicitRoots } = await getAllowedWorkspaceRoots(
      vsc,
      document,
      docFsPath,
      fsApi,
      fsPromises
    );
    const rootKey = allowedRoots.map(normalizePathKey).sort().join("|") || "__default__";

    const docText = typeof document.getText === "function" ? document.getText() : "";
    const caretTokens = extractCaretTokens(document, position);
    const { directPaths, suffixTargets, stems: importStems, symbolsByTarget } = parseImportTargets(
      docText,
      curLang,
      docDir,
      allowedRoots
    );

    const { openUris, openUriByKey } = collectOpenBufferSets(vsc);
    const candidateMap = new Map();

    const upsertCandidate = (uriObj, fsPathOpt, score, isRelativeImport = false) => {
      const uriStr = getUriString(uriObj);
      if (!uriStr) return;
      const scheme = getUriScheme(uriObj, uriStr);
      if (scheme && scheme !== "file" && scheme !== "untitled") return;
      const fsPath = fsPathOpt || uriToFsPath(uriObj);
      const key = normalizeUriKey(uriObj, fsPath);
      if (!key || key === curKey) return;

      const checkTarget = fsPath || uriStr;
      if (isExcludedOrSensitivePath(checkTarget)) return;

      const lang = inferLanguageIdFromPath(checkTarget);
      if (!lang || !isCompatibleNeighborLang(curLang, lang)) return;

      const fileName = path.posix.basename(checkTarget.replace(/\\/g, "/"));
      const adjustedScore = curIsTest === false && isTestFileName(checkTarget) ? score - 40 : score;

      const existing = candidateMap.get(key);
      if (existing) {
        if (adjustedScore > existing.score) existing.score = adjustedScore;
        if (isRelativeImport) existing.isRelativeImport = true;
      } else {
        candidateMap.set(key, {
          key,
          uri: uriStr,
          uriObj,
          fsPath,
          fileName,
          languageId: lang,
          score: adjustedScore,
          isRelativeImport,
        });
      }
    };

    const scoreMatchForTarget = (filePath, baseDefaultScore) => {
      const normSlash = String(filePath || "").replace(/\\/g, "/").toLowerCase();
      const stem = getFileStem(normSlash);
      const parentDir = path.posix.basename(path.posix.dirname(normSlash));
      const effectiveStem = (stem === "mod" || stem === "__init__" || stem === "index") && parentDir
        ? parentDir
        : stem;
      const stemNorm = normalizeStem(effectiveStem);
      const parentNorm = normalizeStem(parentDir);

      const matchesImport =
        importStems.has(stem) ||
        importStems.has(effectiveStem) ||
        importStems.has(stemNorm) ||
        suffixTargets.some((suf) => matchesPathSuffix(normSlash, suf));

      let matchesImportedCaretSymbol = false;
      if (symbolsByTarget.size > 0) {
        for (const [targetKey, symSet] of symbolsByTarget.entries()) {
          const targetHit =
            targetKey === effectiveStem ||
            targetKey === stem ||
            (targetKey.includes("/") && matchesPathSuffix(normSlash, targetKey));
          if (!targetHit) continue;
          for (const sym of symSet) {
            if (
              caretTokens.receiverExact.has(sym) ||
              caretTokens.receiverNorm.has(sym) ||
              caretTokens.exact.has(sym) ||
              caretTokens.norm.has(sym)
            ) {
              matchesImportedCaretSymbol = true;
              break;
            }
          }
          if (matchesImportedCaretSymbol) break;
        }
      }

      const matchesCaret =
        matchesImportedCaretSymbol ||
        caretTokens.receiverExact.has(effectiveStem) ||
        caretTokens.receiverNorm.has(stemNorm) ||
        caretTokens.exact.has(effectiveStem) ||
        caretTokens.norm.has(stemNorm) ||
        (curLang === "go" && (caretTokens.receiverExact.has(parentDir) || caretTokens.receiverNorm.has(parentNorm)));

      if (matchesImport && matchesCaret) return 100;
      if (matchesImport) return 80;
      if (matchesCaret) return 70;
      if (docDir && normalizePathKey(path.dirname(filePath)) === normalizePathKey(docDir)) {
        return Math.max(baseDefaultScore, 35);
      }
      return baseDefaultScore;
    };

    // 1. Direct relative / package path candidates
    for (const dp of directPaths) {
      if (isExcludedOrSensitivePath(dp)) continue;
      const uriObj = fsPathToUri(dp, vsc);
      const sc = scoreMatchForTarget(dp, 80);
      upsertCandidate(uriObj, dp, Math.max(80, sc), true);
    }

    // 2. Recent edits recovery (even after tab is closed)
    if (Array.isArray(state.recentEdits) && state.recentEdits.length > 0) {
      const now = nowFn();
      for (let i = state.recentEdits.length - 1; i >= 0; i--) {
        const re = state.recentEdits[i];
        if (!re || !re.uri || now - re.ts >= RECENT_EDITS_TTL_MS) continue;
        if (re.uri === curUri) continue;
        const fakeUri = vsc.Uri && typeof vsc.Uri.parse === "function"
          ? vsc.Uri.parse(re.uri)
          : { toString: () => re.uri, fsPath: uriToFsPath({ toString: () => re.uri }) };
        const p = uriToFsPath(fakeUri) || re.filename || re.uri;
        const sc = Math.max(60, scoreMatchForTarget(p, 60));
        upsertCandidate(fakeUri, uriToFsPath(fakeUri), sc, false);
      }
    }

    // 3. Cached workspace file index via findFiles
    if (remaining() > 0 && !(token && token.isCancellationRequested)) {
      const foundFiles = await getWorkspaceFilesCached(vsc, rootKey, token, remaining(), nowFn);
      if (token && token.isCancellationRequested) return [];
      for (const fUri of foundFiles) {
        const fp = uriToFsPath(fUri) || getUriString(fUri);
        const sc = scoreMatchForTarget(fp, 20);
        upsertCandidate(fUri, uriToFsPath(fUri), sc, false);
      }
    }

    if (candidateMap.size === 0) return [];

    const ranked = Array.from(candidateMap.values()).sort((a, b) => b.score - a.score);
    const results = [];
    let readCount = 0;

    for (const cand of ranked) {
      if (token && token.isCancellationRequested) return [];
      if (remaining() <= 0) break;

      const matchedOpenUri = openUris.has(cand.uri)
        ? cand.uri
        : openUriByKey.get(cand.key);
      if (matchedOpenUri) {
        // Authoritative Open-Buffer Rule: skip disk read, pass score metadata only
        results.push({
          uri: matchedOpenUri,
          fileName: cand.fileName,
          languageId: cand.languageId,
          text: null,
          score: cand.score,
          isOpenBuffer: true,
        });
        continue;
      }

      if (readCount >= MAX_READ_FILES) break;

      const statInfo = await verifyAndStatCandidate(
        cand,
        allowedRoots,
        hasExplicitRoots,
        vsc,
        fsPromises,
        remaining()
      );
      if (!statInfo.ok) continue;
      if (token && token.isCancellationRequested) return [];
      if (remaining() <= 0) break;

      // Check LRU workspaceNeighborCache when mtimeMs & size are known
      const cache = state.workspaceNeighborCache;
      const cacheKey = cand.key || cand.uri;
      if (cache && statInfo.mtimeMs >= 0 && statInfo.size >= 0) {
        const cached = cache.get(cacheKey);
        if (cached && cached.mtimeMs === statInfo.mtimeMs && cached.size === statInfo.size) {
          cache.delete(cacheKey);
          cache.set(cacheKey, cached);
          results.push({
            uri: cand.uri,
            fileName: cand.fileName,
            languageId: cached.languageId || cand.languageId,
            text: cached.text,
            score: cand.score,
          });
          readCount++;
          continue;
        }
      }

      const text = await readCandidateText(cand, statInfo, vsc, fsPromises, remaining());
      if (token && token.isCancellationRequested) return [];
      if (!text) continue;

      if (cache && statInfo.mtimeMs >= 0 && statInfo.size >= 0) {
        if (cache.has(cacheKey)) cache.delete(cacheKey);
        else if (cache.size >= NEIGHBOR_CACHE_MAX) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        cache.set(cacheKey, {
          mtimeMs: statInfo.mtimeMs,
          size: statInfo.size,
          languageId: cand.languageId,
          text,
        });
      }

      results.push({
        uri: cand.uri,
        fileName: cand.fileName,
        languageId: cand.languageId,
        text,
        score: cand.score,
      });
      readCount++;
    }

    return results;
  } catch {
    return [];
  }
}

module.exports = {
  EXCLUDE_GLOB,
  MAX_FILE_BYTES,
  MAX_READ_FILES,
  BUDGET_MS,
  FIND_FILES_MAX_RESULTS,
  FILE_INDEX_TTL_MS,
  NEIGHBOR_CACHE_MAX,
  isExcludedOrSensitivePath,
  collectWorkspaceNeighbors,
};
