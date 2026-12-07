"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const RE_EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
const REGEX_PREFIX_KEYWORDS = new Set([
  "return", "case", "throw", "typeof", "yield", "await", "delete",
  "void", "in", "instanceof", "new", "else", "do", "export", "default", "of",
]);
const REGEX_PREFIX_CHARS = new Set([
  "=", "(", "[", "{", ",", ":", ";", "!", "&", "|", "?", "+", "-", "*", "%", "~", "^", "<", ">",
]);

function listJsFiles(dirRel) {
  const fullDir = path.join(ROOT, dirRel);
  if (!fs.existsSync(fullDir)) return [];
  return fs
    .readdirSync(fullDir)
    .filter((f) => f.endsWith(".js"))
    .sort()
    .map((f) => path.posix.join(dirRel, f));
}

function stripJsComments(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  let lastSigChar = "";
  let lastWord = "";
  const templateBraceStack = [];

  const canStartRegex = () => {
    if (!lastSigChar && !lastWord) return true;
    if (lastWord && REGEX_PREFIX_KEYWORDS.has(lastWord)) return true;
    return REGEX_PREFIX_CHARS.has(lastSigChar);
  };

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1] || "";

    // Line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i++;
      continue;
    }

    // Block comment (preserve newlines for accurate line numbers)
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") out += "\n";
        i++;
      }
      if (i < n) i += 2;
      continue;
    }

    // String literals (' or ")
    if (ch === "'" || ch === '"') {
      const q = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = src[i];
        out += c;
        i++;
        if (c === "\\") {
          if (i < n) {
            out += src[i];
            i++;
          }
          continue;
        }
        if (c === q || c === "\n") break;
      }
      lastSigChar = q;
      lastWord = "";
      continue;
    }

    // Template literal or resuming template after ${...}
    if (ch === "`") {
      out += ch;
      i++;
      while (i < n) {
        const c = src[i];
        if (c === "\\") {
          out += c;
          i++;
          if (i < n) {
            out += src[i];
            i++;
          }
          continue;
        }
        if (c === "$" && src[i + 1] === "{") {
          out += "${";
          i += 2;
          templateBraceStack.push(1);
          lastSigChar = "{";
          lastWord = "";
          break;
        }
        out += c;
        i++;
        if (c === "`") {
          lastSigChar = "`";
          lastWord = "";
          break;
        }
      }
      continue;
    }

    // Track braces inside template ${ ... }
    if (templateBraceStack.length > 0) {
      if (ch === "{") {
        templateBraceStack[templateBraceStack.length - 1]++;
      } else if (ch === "}") {
        templateBraceStack[templateBraceStack.length - 1]--;
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop();
          out += "}";
          i++;
          // Continue scanning the template literal tail
          while (i < n) {
            const c = src[i];
            if (c === "\\") {
              out += c;
              i++;
              if (i < n) {
                out += src[i];
                i++;
              }
              continue;
            }
            if (c === "$" && src[i + 1] === "{") {
              out += "${";
              i += 2;
              templateBraceStack.push(1);
              lastSigChar = "{";
              lastWord = "";
              break;
            }
            out += c;
            i++;
            if (c === "`") {
              lastSigChar = "`";
              lastWord = "";
              break;
            }
          }
          continue;
        }
      }
    }

    // Regex literal
    if (ch === "/" && next !== "/" && next !== "*" && canStartRegex()) {
      out += ch;
      i++;
      let inClass = false;
      while (i < n) {
        const c = src[i];
        out += c;
        i++;
        if (c === "\\") {
          if (i < n) {
            out += src[i];
            i++;
          }
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]" && inClass) inClass = false;
        else if (c === "/" && !inClass) {
          while (i < n && /[a-z]/i.test(src[i])) {
            out += src[i];
            i++;
          }
          break;
        } else if (c === "\n") {
          break;
        }
      }
      lastSigChar = "/";
      lastWord = "";
      continue;
    }

    out += ch;
    if (/[A-Za-z0-9_$]/.test(ch)) {
      let w = ch;
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(src[j])) {
        out += src[j];
        w += src[j];
        j++;
      }
      lastWord = w;
      lastSigChar = w[w.length - 1];
      i = j;
      continue;
    }
    if (!/\s/.test(ch)) {
      lastSigChar = ch;
      lastWord = "";
    }
    i++;
  }
  return out;
}

function checkPackageJson() {
  const errors = [];
  const pkgPath = path.join(ROOT, "package.json");
  if (!fs.existsSync(pkgPath)) {
    return { ok: false, errors: ["package.json does not exist"] };
  }
  const raw = fs.readFileSync(pkgPath, "utf8");
  const bareLf = (raw.replace(/\r\n/g, "").match(/\n/g) || []).length;
  if (bareLf > 1) {
    errors.push(`package.json has ${bareLf} bare LF line endings (expected <= 1)`);
  }
  if (RE_EMOJI.test(raw)) {
    errors.push("package.json contains disallowed emoji characters");
  }

  let pkg;
  try {
    pkg = JSON.parse(raw);
  } catch (err) {
    return { ok: false, errors: [`package.json invalid JSON: ${err.message}`] };
  }

  if (!pkg || typeof pkg !== "object") errors.push("package.json root must be an object");
  if (typeof pkg.name !== "string" || !pkg.name.trim()) errors.push("package.json missing name");
  if (typeof pkg.version !== "string" || !/^\d+\.\d+\.\d+/.test(pkg.version)) {
    errors.push(`package.json invalid version: ${pkg.version}`);
  }
  if (pkg.main !== "./extension.js") {
    errors.push(`package.json main expected "./extension.js", got ${JSON.stringify(pkg.main)}`);
  }
  if (!pkg.engines || typeof pkg.engines.vscode !== "string" || !pkg.engines.vscode.trim()) {
    errors.push("package.json missing engines.vscode");
  }
  if (!Array.isArray(pkg.activationEvents) || pkg.activationEvents.length === 0) {
    errors.push("package.json missing activationEvents");
  }
  if (!pkg.scripts || !pkg.scripts.check || !pkg.scripts.test || !pkg.scripts.package) {
    errors.push("package.json scripts must define check, test, and package");
  }

  const contributes = pkg.contributes;
  if (!contributes || typeof contributes !== "object") {
    errors.push("package.json missing contributes");
    return { ok: false, errors };
  }
  const props = contributes.configuration && contributes.configuration.properties;
  if (!props || typeof props !== "object") {
    errors.push("package.json missing contributes.configuration.properties");
  } else if (!props["dsAutocomplete.enabled"]) {
    errors.push("package.json missing dsAutocomplete.enabled setting");
  }

  const cmds = contributes.commands;
  if (!Array.isArray(cmds) || cmds.length === 0) {
    errors.push("package.json missing contributes.commands");
  } else {
    const seen = new Set();
    for (const c of cmds) {
      if (!c || typeof c.command !== "string" || !c.command.trim()) {
        errors.push("contributes.commands entry missing command id");
        continue;
      }
      if (seen.has(c.command)) errors.push(`duplicate command id in package.json: ${c.command}`);
      seen.add(c.command);
      if (typeof c.title !== "string" || !c.title.trim()) {
        errors.push(`command ${c.command} missing title`);
      }
    }
    for (const kb of contributes.keybindings || []) {
      if (!seen.has(kb.command)) {
        errors.push(`keybinding references unknown command: ${kb.command}`);
      }
    }
    const ctxMenus = (contributes.menus && contributes.menus["editor/context"]) || [];
    for (const m of ctxMenus) {
      if (!seen.has(m.command)) {
        errors.push(`editor/context menu references unknown command: ${m.command}`);
      }
    }
  }

  return { ok: errors.length === 0, errors, version: pkg.version };
}

function checkVscodeIgnore() {
  const errors = [];
  const igPath = path.join(ROOT, ".vscodeignore");
  if (!fs.existsSync(igPath)) {
    return { ok: false, errors: [".vscodeignore does not exist"] };
  }
  const lines = fs
    .readFileSync(igPath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  if (!lines.some((l) => l === "scripts/" || l === "scripts" || l === "scripts/**")) {
    errors.push(".vscodeignore must ignore scripts/");
  }
  if (!lines.some((l) => l === "test/" || l === "test" || l === "test/**")) {
    errors.push(".vscodeignore must ignore test/");
  }
  if (lines.some((l) => /^src(?:\/|\*\*?)?$/.test(l) || l === "extension.js")) {
    errors.push(".vscodeignore must NOT ignore src/ or extension.js");
  }
  return { ok: errors.length === 0, errors };
}

function checkSyntax(files) {
  const errors = [];
  for (const rel of files) {
    const abs = path.join(ROOT, rel);
    const res = spawnSync(process.execPath, ["--check", abs], { encoding: "utf8" });
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || "").trim() || `exit ${res.status}`;
      errors.push(`${rel}: ${detail}`);
    }
  }
  return { ok: errors.length === 0, errors, count: files.length };
}

function checkCrlf(files) {
  const errors = [];
  for (const rel of files) {
    const raw = fs.readFileSync(path.join(ROOT, rel), "utf8");
    const bareLf = (raw.replace(/\r\n/g, "").match(/\n/g) || []).length;
    if (bareLf !== 0) {
      errors.push(`${rel}: bareLF=${bareLf} (expected 0; CRLF required)`);
    }
  }
  return { ok: errors.length === 0, errors, count: files.length };
}

function checkDagAndEmojis(moduleFiles) {
  const dagErrors = [];
  const emojiErrors = [];
  const graph = new Map();
  const moduleSet = new Set(moduleFiles);
  let edgeCount = 0;

  for (const rel of moduleFiles) {
    const raw = fs.readFileSync(path.join(ROOT, rel), "utf8");
    const stripped = stripJsComments(raw);

    // Emoji check on non-comment code & runtime strings
    const lines = stripped.split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (RE_EMOJI.test(line)) {
        emojiErrors.push(`${rel}:${idx + 1}: emoji found in non-comment code/string`);
      }
    });

    // Relative require extraction
    const deps = [];
    const reqRe = /\brequire\s*\(\s*["'](\.[^"']+)["']\s*\)/g;
    let m;
    while ((m = reqRe.exec(stripped)) !== null) {
      const fromDir = path.posix.dirname(rel);
      let resolved = path.posix.normalize(path.posix.join(fromDir, m[1]));
      if (!resolved.endsWith(".js")) resolved += ".js";
      if (!moduleSet.has(resolved) && !fs.existsSync(path.join(ROOT, resolved))) {
        dagErrors.push(`${rel}: unresolved local require("${m[1]}") -> ${resolved}`);
      } else {
        deps.push(resolved);
      }
    }
    const uniqueDeps = [...new Set(deps)];
    edgeCount += uniqueDeps.length;
    graph.set(rel, uniqueDeps);
  }

  // 3-color DFS cycle detection
  const color = new Map(); // 0/undefined = white, 1 = gray, 2 = black
  const stack = [];
  const dfs = (node) => {
    color.set(node, 1);
    stack.push(node);
    for (const dep of graph.get(node) || []) {
      const c = color.get(dep) || 0;
      if (c === 1) {
        const idx = stack.indexOf(dep);
        const cycle = stack.slice(idx).concat(dep).join(" -> ");
        dagErrors.push(`Circular dependency detected: ${cycle}`);
      } else if (c === 0) {
        dfs(dep);
      }
    }
    stack.pop();
    color.set(node, 2);
  };
  for (const rel of moduleFiles) {
    if (!color.get(rel)) dfs(rel);
  }

  return {
    dag: { ok: dagErrors.length === 0, errors: dagErrors, modules: moduleFiles.length, edges: edgeCount },
    emoji: { ok: emojiErrors.length === 0, errors: emojiErrors, files: moduleFiles.length },
  };
}

function main() {
  const srcFiles = listJsFiles("src");
  const testFiles = listJsFiles("test");
  const scriptFiles = listJsFiles("scripts");
  const moduleFiles = ["extension.js", ...srcFiles];
  const syntaxFiles = [...moduleFiles, ...testFiles, ...scriptFiles];

  const pkgRes = checkPackageJson();
  const ignoreRes = checkVscodeIgnore();
  const syntaxRes = checkSyntax(syntaxFiles);
  const crlfRes = checkCrlf(moduleFiles);
  const { dag: dagRes, emoji: emojiRes } = checkDagAndEmojis(moduleFiles);

  const checks = [
    { name: `package.json syntax & schema (v${pkgRes.version || "?"})`, res: pkgRes },
    { name: ".vscodeignore packaging rules", res: ignoreRes },
    { name: `node --check (${syntaxRes.count} JS files)`, res: syntaxRes },
    { name: `CRLF line endings (${crlfRes.count} runtime files)`, res: crlfRes },
    { name: `DAG acyclicity (${dagRes.modules} modules, ${dagRes.edges} edges)`, res: dagRes },
    { name: `Zero UI emojis (package.json + ${emojiRes.files} runtime files)`, res: emojiRes },
  ];

  console.log("=== DS Autocomplete Project Check ===");
  let allOk = true;
  for (const c of checks) {
    const tag = c.res.ok ? "[PASS]" : "[FAIL]";
    console.log(`${tag} ${c.name}`);
    if (!c.res.ok) {
      allOk = false;
      for (const err of c.res.errors) {
        console.log(`       -> ${err}`);
      }
    }
  }
  console.log(allOk ? "\nCHECK RESULT: PASS" : "\nCHECK RESULT: FAIL");
  process.exit(allOk ? 0 : 1);
}

main();
