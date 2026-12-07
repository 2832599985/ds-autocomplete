package com.dsautocomplete.core.context

import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.NeighborFileSnapshot
import com.dsautocomplete.settings.DsEditorSupport
import com.dsautocomplete.settings.DsRuntimeService
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.module.Module
import com.intellij.openapi.module.ModuleManager
import com.intellij.openapi.progress.ProcessCanceledException
import com.intellij.openapi.project.DumbService
import com.intellij.openapi.project.IndexNotReadyException
import com.intellij.openapi.project.Project
import com.intellij.openapi.roots.ContentIterator
import com.intellij.openapi.roots.ModuleRootManager
import com.intellij.openapi.roots.ProjectFileIndex
import com.intellij.openapi.roots.ProjectRootManager
import com.intellij.openapi.vfs.VfsUtilCore
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.openapi.vfs.VirtualFileManager
import com.intellij.psi.search.FilenameIndex
import com.intellij.psi.search.GlobalSearchScope
import kotlinx.coroutines.CancellationException

data class DiscoveredFileMeta(
    val uri: String,
    val path: String,
    val name: String,
    val languageId: String,
    val isTestSource: Boolean = false,
    val moduleName: String = "",
    val length: Long = 0L,
    val modStamp: Long = -1L,
    val isOpenTab: Boolean = false,
    val inMemoryText: String? = null,
) {
    val stem: String
        get() {
            val dot = name.lastIndexOf('.')
            return if (dot > 0) name.substring(0, dot) else name
        }
}

data class ImportTarget(
    val rawTarget: String,
    val isRelative: Boolean = false,
    val relativePaths: List<String> = emptyList(),
    val pathSuffixes: List<String> = emptyList(),
    val packageDirSuffixes: List<String> = emptyList(),
    val fileNames: List<String> = emptyList(),
    val symbolHints: Set<String> = emptySet(),
)

data class CaretTokens(
    val receiverToken: String = "",
    val allTokens: Set<String> = emptySet(),
)

data class RankedNeighborCandidate(
    val meta: DiscoveredFileMeta,
    val score: Int,
    val reason: String,
)

/**
 * Pure, fixture-free multi-language import parser, security/noise filter, and ranked cross-module
 * neighbor selector.
 */
object CrossFileDiscoveryCore {
    const val MAX_CANDIDATES: Int = 6
    const val MAX_FILE_SIZE_BYTES: Long = 200_000L
    const val PHASE_B_BUDGET_MS: Long = 30L
    const val PROJECT_SCAN_TTL_MS: Long = 8_000L
    const val SCAN_MAX_VISITED: Int = 2_500
    const val SCAN_MAX_MATCHED: Int = 300

    const val SCORE_IMPORT_CARET: Int = 100
    const val SCORE_IMPORT: Int = 80
    const val SCORE_CARET_IDENT: Int = 70
    const val SCORE_RECENT_EDIT: Int = 60
    const val SCORE_OPEN_TAB: Int = 45
    const val SCORE_SAME_DIR: Int = 35
    const val SCORE_SAME_OR_DEP_MODULE: Int = 25
    const val SCORE_OTHER_MODULE: Int = 15
    const val TEST_SOURCE_PENALTY: Int = 40

    private val JS_TS_LANGS = setOf("javascript", "typescript", "javascriptreact", "typescriptreact")
    private val JS_TS_EXTS = listOf("ts", "tsx", "js", "jsx", "mts", "cts", "mjs", "cjs")

    val SUPPORTED_NEIGHBOR_LANGUAGES: Set<String> = setOf(
        "java",
        "kotlin",
        "typescript",
        "typescriptreact",
        "javascript",
        "javascriptreact",
        "python",
        "go",
        "rust",
        "c",
        "cpp",
        "csharp",
    )

    private val ALLOWED_URI_SCHEMES = setOf("file", "temp", "mock")

    private val EXCLUDED_DIR_SEGMENTS = setOf(
        "node_modules",
        ".git",
        "build",
        "target",
        "dist",
        "out",
        ".gradle",
        "__pycache__",
        ".venv",
        ".idea",
    )

    private val TEST_DIR_SEGMENTS = setOf(
        "test",
        "tests",
        "__tests__",
        "spec",
        "specs",
        "androidtest",
        "testfixtures",
    )

    private val SENSITIVE_EXACT_NAMES = setOf(
        ".env",
        ".npmrc",
        ".pypirc",
        ".netrc",
    )

    private val SENSITIVE_SUFFIXES = setOf(
        ".pem",
        ".key",
        ".p12",
        ".pfx",
        ".jks",
    )

    private val MINIFIED_SUFFIXES = setOf(
        ".min.js",
        ".min.mjs",
        ".min.cjs",
        ".min.css",
        ".bundle.js",
        ".map",
    )

    private val KEYWORD_STOP_WORDS = setOf(
        "abstract", "and", "as", "async", "await", "bool", "boolean", "break", "byte", "case",
        "catch", "char", "class", "const", "continue", "crate", "def", "default", "defer", "del",
        "delete", "do", "double", "elif", "else", "enum", "err", "error", "except", "export",
        "extends", "extern", "false", "final", "finally", "float", "fn", "for", "from", "fun",
        "func", "function", "global", "go", "if", "impl", "implements", "import", "in", "int",
        "interface", "internal", "is", "lambda", "let", "list", "long", "loop", "map", "match",
        "mod", "mut", "namespace", "new", "nil", "none", "not", "null", "nullptr", "object",
        "of", "or", "out", "override", "package", "pass", "private", "protected", "pub", "public",
        "raise", "record", "ref", "require", "return", "sealed", "select", "self", "short",
        "sizeof", "static", "str", "string", "struct", "super", "switch", "template", "this",
        "throw", "throws", "trait", "true", "try", "type", "typedef", "typeof", "uint", "undef",
        "unsafe", "use", "using", "val", "var", "void", "volatile", "where", "while", "with",
        "yield",
    )

    private val RE_URI_SCHEME = Regex("^([A-Za-z][A-Za-z0-9+.-]*):")
    private val RE_CARET_RECEIVER = Regex("([A-Za-z_][A-Za-z0-9_]*)\\s*(?:\\.|::|->)\\s*[A-Za-z0-9_]*\\z")
    private val RE_IDENT_TOKEN = Regex("\\b([A-Za-z_][A-Za-z0-9_]{2,})\\b")

    private val RE_JAVA_IMPORT = Regex("^import\\s+(static\\s+)?([\\w.\$*]+)\\s*;")
    private val RE_KOTLIN_IMPORT = Regex("^import\\s+([\\w.`*]+)(?:\\s+as\\s+([A-Za-z_`][\\w`]*))?\\s*;?")
    private val RE_JS_FROM = Regex("\\bfrom\\s+['\"]([^'\"]+)['\"]")
    private val RE_JS_BARE = Regex("^import\\s+['\"]([^'\"]+)['\"]")
    private val RE_JS_REQUIRE = Regex("\\brequire\\s*\\(\\s*['\"]([^'\"]+)['\"]\\s*\\)")
    private val RE_JS_NAMED_BLOCK = Regex("\\{([^}]*)}")
    private val RE_JS_DEFAULT_IMPORT = Regex("^import\\s+(?:type\\s+)?([A-Za-z_\$][\\w\$]*)(?:\\s*,|\\s+from\\b)")
    private val RE_JS_STAR_ALIAS = Regex("\\*\\s+as\\s+([A-Za-z_\$][\\w\$]*)")
    private val RE_PY_FROM = Regex("^from\\s+(\\.*[A-Za-z0-9_.]*)\\s+import\\s+(.+)$")
    private val RE_PY_IMPORT = Regex("^import\\s+(.+)$")
    private val RE_GO_IMPORT_SPEC = Regex("^(?:([A-Za-z_]\\w*|\\.|_)\\s+)?\"([^\"]+)\"$")
    private val RE_RUST_MOD = Regex("^(?:pub(?:\\s*\\([^)]*\\))?\\s+)?mod\\s+([A-Za-z_]\\w*)\\s*;")
    private val RE_RUST_USE = Regex("^(?:pub(?:\\s*\\([^)]*\\))?\\s+)?use\\s+(.+?);\\s*$")
    private val RE_CPP_INCLUDE = Regex("^#\\s*include\\s*(?:\"([^\"]+)\"|<([^>]+)>)")
    private val RE_CSHARP_USING = Regex("^(?:global\\s+)?using\\s+(?:(static)\\s+)?(?:([A-Za-z_]\\w*)\\s*=\\s*)?([A-Za-z_][\\w.]*)\\s*;")

    fun normalizeLang(raw: String): String =
        if (raw.isBlank()) "" else DsConstants.normalizeLanguageId(raw)

    fun isCompatibleLanguage(langA: String, langB: String): Boolean {
        val a = normalizeLang(langA)
        val b = normalizeLang(langB)
        if (a.isEmpty() || b.isEmpty()) return false
        if (a == b) return true
        if (a in JS_TS_LANGS && b in JS_TS_LANGS) return true
        if ((a == "c" && b == "cpp") || (a == "cpp" && b == "c")) return true
        if ((a == "java" && b == "kotlin") || (a == "kotlin" && b == "java")) return true
        return false
    }

    fun isAllowedUri(uri: String): Boolean {
        if (uri.isBlank()) return true
        val match = RE_URI_SCHEME.find(uri) ?: return true
        val scheme = match.groupValues[1].lowercase()
        // Windows drive letters like "C:" or "D:" have length 1.
        if (scheme.length == 1) return true
        return scheme in ALLOWED_URI_SCHEMES
    }

    fun isSensitiveFileName(name: String): Boolean {
        val lower = name.trim().lowercase()
        if (lower.isEmpty()) return false
        if (lower in SENSITIVE_EXACT_NAMES || lower.startsWith(".env.")) return true
        if (lower.startsWith("id_rsa")) return true
        return SENSITIVE_SUFFIXES.any { lower.endsWith(it) }
    }

    fun isMinifiedOrBundleName(name: String): Boolean {
        val lower = name.trim().lowercase()
        if (lower.isEmpty()) return false
        return MINIFIED_SUFFIXES.any { lower.endsWith(it) }
    }

    fun hasExcludedDirectory(pathOrUri: String): Boolean {
        val cleaned = normalizeSlashes(stripUriPrefix(pathOrUri))
        val segments = cleaned.split('/').filter { it.isNotEmpty() }
        if (segments.size <= 1) return false
        for (i in 0 until segments.lastIndex) {
            if (segments[i].lowercase() in EXCLUDED_DIR_SEGMENTS) {
                return true
            }
        }
        return false
    }

    fun isSafeCandidatePathAndName(
        uri: String,
        path: String,
        name: String,
        length: Long,
    ): Boolean {
        if (length < 0L || length > MAX_FILE_SIZE_BYTES) return false
        if (!isAllowedUri(uri)) return false
        val effectiveName = name.ifBlank { path.substringAfterLast('/').substringAfterLast('\\') }
        if (effectiveName.isBlank()) return false
        if (isSensitiveFileName(effectiveName)) return false
        if (isMinifiedOrBundleName(effectiveName)) return false
        val targetPath = path.ifBlank { uri }
        if (hasExcludedDirectory(targetPath)) return false
        return true
    }

    fun isTestPathOrName(path: String, name: String): Boolean {
        val normPath = normalizeSlashes(stripUriPrefix(path)).lowercase()
        val segments = normPath.split('/').filter { it.isNotEmpty() }
        for (i in 0 until maxOf(0, segments.size - 1)) {
            if (segments[i] in TEST_DIR_SEGMENTS) return true
        }
        val lower = name.trim().lowercase()
        val dot = lower.lastIndexOf('.')
        val stem = if (dot > 0) lower.substring(0, dot) else lower
        val ext = if (dot > 0) lower.substring(dot + 1) else ""
        if (stem.endsWith(".test") || stem.endsWith(".spec")) return true
        if (stem.startsWith("test_") || stem.endsWith("_test")) return true
        if (ext == "java" || ext == "kt" || ext == "kts" || ext == "cs") {
            val rawStem = if (dot > 0) name.substring(0, dot) else name
            if (rawStem.endsWith("Test") || rawStem.endsWith("Tests") || rawStem.endsWith("IT")) {
                return true
            }
        }
        return false
    }

    fun hasBinaryNulByte(text: String): Boolean = text.indexOf('\u0000') >= 0

    fun extractCaretTokens(text: String, caretOffset: Int): CaretTokens {
        if (text.isEmpty()) return CaretTokens()
        val safeOffset = caretOffset.coerceIn(0, text.length)
        val lineStart = text.lastIndexOf('\n', (safeOffset - 1).coerceAtLeast(0)).let { if (it < 0) 0 else it + 1 }
        val linePrefix = text.substring(lineStart, safeOffset)
        val receiverToken = RE_CARET_RECEIVER.find(linePrefix)?.groupValues?.getOrNull(1).orEmpty()

        val winStart = (safeOffset - 320).coerceAtLeast(0)
        val window = text.substring(winStart, safeOffset)
        val tokens = linkedSetOf<String>()
        if (receiverToken.isNotEmpty()) {
            tokens.add(receiverToken)
        }
        var inMultilineImport = false
        for (rawLine in window.split('\n')) {
            val trimmed = rawLine.trim()
            val codeTrim = rawLine.substringBefore('#').substringBefore("//").trim()
            if (inMultilineImport) {
                if (')' in codeTrim || '}' in codeTrim) {
                    inMultilineImport = false
                }
                continue
            }
            if (trimmed.startsWith("import ") ||
                trimmed.startsWith("import(") ||
                trimmed.startsWith("package ") ||
                trimmed.startsWith("using ") ||
                trimmed.startsWith("from ") ||
                trimmed.startsWith("#include")
            ) {
                if (('(' in codeTrim && ')' !in codeTrim) || ('{' in codeTrim && '}' !in codeTrim)) {
                    inMultilineImport = true
                }
                continue
            }
            for (m in RE_IDENT_TOKEN.findAll(rawLine)) {
                val tok = m.groupValues[1]
                if (tok.lowercase() !in KEYWORD_STOP_WORDS) {
                    tokens.add(tok)
                }
            }
        }
        return CaretTokens(receiverToken = receiverToken, allTokens = tokens)
    }

    fun parseImportTargets(text: String, languageId: String): List<ImportTarget> {
        val lang = normalizeLang(languageId)
        if (text.isEmpty() || lang !in SUPPORTED_NEIGHBOR_LANGUAGES) return emptyList()
        val normText = if ('\r' in text) text.replace("\r\n", "\n").replace('\r', '\n') else text
        val lines = normText.split('\n')
        return when (lang) {
            "java" -> parseJavaImports(lines)
            "kotlin" -> parseKotlinImports(lines)
            in JS_TS_LANGS -> parseJsTsImports(lines)
            "python" -> parsePythonImports(lines)
            "go" -> parseGoImports(lines)
            "rust" -> parseRustImports(lines)
            "c", "cpp" -> parseCppIncludes(lines)
            "csharp" -> parseCSharpUsings(lines)
            else -> emptyList()
        }
    }

    private fun parseJavaImports(lines: List<String>): List<ImportTarget> {
        val targets = ArrayList<ImportTarget>()
        val limit = minOf(lines.size, 250)
        var inBlock = false
        for (i in 0 until limit) {
            var line = lines[i].trim()
            if (inBlock) {
                val end = line.indexOf("*/")
                if (end < 0) continue
                inBlock = false
                line = line.substring(end + 2).trim()
            }
            if (line.startsWith("/*")) {
                val end = line.indexOf("*/", 2)
                if (end < 0) {
                    inBlock = true
                    continue
                }
                line = line.substring(end + 2).trim()
            }
            if (line.isEmpty() || line.startsWith("//") || line.startsWith("package ")) continue
            val m = RE_JAVA_IMPORT.find(line)
            if (m == null) {
                if (targets.isNotEmpty() && !line.startsWith("@")) break
                continue
            }
            val isStatic = m.groupValues[1].isNotBlank()
            val fqn = m.groupValues[2].replace('$', '.')
            val parts = fqn.split('.').filter { it.isNotEmpty() }
            if (parts.isEmpty()) continue
            if (parts.last() == "*") {
                val pkgParts = parts.dropLast(1)
                if (pkgParts.isEmpty()) continue
                if (isStatic && pkgParts.last().firstOrNull()?.isUpperCase() == true) {
                    val clsName = pkgParts.last()
                    val pkgPath = pkgParts.joinToString("/")
                    targets.add(
                        ImportTarget(
                            rawTarget = fqn,
                            pathSuffixes = listOf("$pkgPath.java", "$pkgPath.kt"),
                            fileNames = listOf("$clsName.java", "$clsName.kt"),
                            symbolHints = setOf(clsName),
                        ),
                    )
                } else {
                    targets.add(
                        ImportTarget(
                            rawTarget = fqn,
                            packageDirSuffixes = listOf(pkgParts.joinToString("/")),
                        ),
                    )
                }
                continue
            }

            val classParts = if (isStatic && parts.size >= 2) parts.dropLast(1) else parts
            val symbols = linkedSetOf<String>()
            if (isStatic) symbols.add(parts.last())
            val clsName = classParts.last()
            symbols.add(clsName)
            val pkgPath = classParts.joinToString("/")
            val suffixes = linkedSetOf("$pkgPath.java", "$pkgPath.kt")
            val fnames = linkedSetOf("$clsName.java", "$clsName.kt")
            if (classParts.size >= 2 && classParts[classParts.size - 2].firstOrNull()?.isUpperCase() == true) {
                val outerName = classParts[classParts.size - 2]
                val outerPath = classParts.dropLast(1).joinToString("/")
                suffixes.add("$outerPath.java")
                suffixes.add("$outerPath.kt")
                fnames.add("$outerName.java")
                fnames.add("$outerName.kt")
                symbols.add(outerName)
            }
            targets.add(
                ImportTarget(
                    rawTarget = fqn,
                    pathSuffixes = suffixes.toList(),
                    fileNames = fnames.toList(),
                    symbolHints = symbols,
                ),
            )
        }
        return targets
    }

    private fun parseKotlinImports(lines: List<String>): List<ImportTarget> {
        val targets = ArrayList<ImportTarget>()
        val limit = minOf(lines.size, 250)
        var inBlock = false
        for (i in 0 until limit) {
            var line = lines[i].trim()
            if (inBlock) {
                val end = line.indexOf("*/")
                if (end < 0) continue
                inBlock = false
                line = line.substring(end + 2).trim()
            }
            if (line.startsWith("/*")) {
                val end = line.indexOf("*/", 2)
                if (end < 0) {
                    inBlock = true
                    continue
                }
                line = line.substring(end + 2).trim()
            }
            if (line.isEmpty() || line.startsWith("//") || line.startsWith("package ") || line.startsWith("@file:")) continue
            val m = RE_KOTLIN_IMPORT.find(line)
            if (m == null) {
                if (targets.isNotEmpty() && !line.startsWith("@")) break
                continue
            }
            val fqn = m.groupValues[1].replace("`", "")
            val alias = m.groupValues[2].replace("`", "").trim()
            val parts = fqn.split('.').filter { it.isNotEmpty() }
            if (parts.isEmpty()) continue
            if (parts.last() == "*") {
                val pkgParts = parts.dropLast(1)
                if (pkgParts.isNotEmpty()) {
                    targets.add(
                        ImportTarget(
                            rawTarget = fqn,
                            packageDirSuffixes = listOf(pkgParts.joinToString("/")),
                        ),
                    )
                }
                continue
            }
            val last = parts.last()
            val symbols = linkedSetOf(last)
            if (alias.isNotEmpty()) symbols.add(alias)
            val pathBase = parts.joinToString("/")
            val suffixes = linkedSetOf("$pathBase.kt", "$pathBase.java")
            val fnames = linkedSetOf("$last.kt", "$last.java")
            val pkgDirs = if (last.firstOrNull()?.isLowerCase() == true && parts.size >= 2) {
                // Top-level Kotlin function/property import may live in any .kt file in the package.
                listOf(parts.dropLast(1).joinToString("/"))
            } else {
                emptyList()
            }
            if (parts.size >= 2 && parts[parts.size - 2].firstOrNull()?.isUpperCase() == true) {
                val outer = parts[parts.size - 2]
                val outerBase = parts.dropLast(1).joinToString("/")
                suffixes.add("$outerBase.kt")
                suffixes.add("$outerBase.java")
                fnames.add("$outer.kt")
                fnames.add("$outer.java")
                symbols.add(outer)
            }
            targets.add(
                ImportTarget(
                    rawTarget = fqn,
                    pathSuffixes = suffixes.toList(),
                    packageDirSuffixes = pkgDirs,
                    fileNames = fnames.toList(),
                    symbolHints = symbols,
                ),
            )
        }
        return targets
    }

    private fun parseJsTsImports(lines: List<String>): List<ImportTarget> {
        val targets = ArrayList<ImportTarget>()
        val limit = minOf(lines.size, 180)
        var i = 0
        while (i < limit) {
            val line = lines[i].trim()
            if (line.isEmpty() || line.startsWith("//") || line.startsWith("/*") || line.startsWith("*")) {
                i++
                continue
            }
            var statement = line
            if ((line.startsWith("import ") || line.startsWith("export ")) &&
                !RE_JS_FROM.containsMatchIn(line) &&
                !RE_JS_BARE.containsMatchIn(line) &&
                !RE_JS_REQUIRE.containsMatchIn(line)
            ) {
                val buf = StringBuilder(line)
                var j = i + 1
                val maxJ = minOf(limit, i + 25)
                while (j < maxJ) {
                    val next = lines[j].trim()
                    buf.append(' ').append(next)
                    if (RE_JS_FROM.containsMatchIn(next) || ";" in next) {
                        i = j
                        break
                    }
                    j++
                }
                statement = buf.toString()
            }

            val spec = RE_JS_FROM.find(statement)?.groupValues?.getOrNull(1)
                ?: RE_JS_BARE.find(statement)?.groupValues?.getOrNull(1)
                ?: RE_JS_REQUIRE.find(statement)?.groupValues?.getOrNull(1)
            if (!spec.isNullOrBlank()) {
                val symbols = linkedSetOf<String>()
                RE_JS_DEFAULT_IMPORT.find(statement)?.groupValues?.getOrNull(1)?.let { symbols.add(it) }
                RE_JS_STAR_ALIAS.find(statement)?.groupValues?.getOrNull(1)?.let { symbols.add(it) }
                RE_JS_NAMED_BLOCK.find(statement)?.groupValues?.getOrNull(1)?.let { block ->
                    for (item in block.split(',')) {
                        val cleaned = item.trim().removePrefix("type ").trim()
                        if (cleaned.isEmpty()) continue
                        val parts = cleaned.split(Regex("\\s+as\\s+"))
                        for (p in parts) {
                            val id = p.trim()
                            if (id.isNotEmpty() && id != "type") symbols.add(id)
                        }
                    }
                }
                targets.add(buildJsTsTarget(spec, symbols))
            }
            i++
        }
        return targets
    }

    private fun buildJsTsTarget(spec: String, symbols: MutableSet<String>): ImportTarget {
        val normSpec = normalizeSlashes(spec).trim()
        val isRel = normSpec.startsWith("./") || normSpec.startsWith("../")
        val cleaned = if (!isRel) {
            normSpec.removePrefix("@/").removePrefix("~/")
        } else {
            normSpec
        }
        val baseNoJsExt = when {
            cleaned.endsWith(".js") -> cleaned.dropLast(3)
            cleaned.endsWith(".jsx") -> cleaned.dropLast(4)
            cleaned.endsWith(".mjs") -> cleaned.dropLast(4)
            cleaned.endsWith(".cjs") -> cleaned.dropLast(4)
            else -> cleaned
        }
        val hasKnownExt = JS_TS_EXTS.any { cleaned.endsWith(".$it") }
        val candidates = linkedSetOf<String>()
        if (hasKnownExt) {
            candidates.add(cleaned)
            if (baseNoJsExt != cleaned) {
                for (ext in listOf("ts", "tsx", "mts", "cts")) {
                    candidates.add("$baseNoJsExt.$ext")
                }
            }
        } else {
            for (ext in JS_TS_EXTS) {
                candidates.add("$cleaned.$ext")
            }
            for (ext in listOf("ts", "tsx", "js", "jsx")) {
                candidates.add("$cleaned/index.$ext")
            }
        }
        val lastSeg = baseNoJsExt.substringAfterLast('/').takeIf { it.isNotEmpty() && it != "." && it != ".." }
        if (lastSeg != null) symbols.add(lastSeg)

        val fnames = linkedSetOf<String>()
        for (c in candidates) {
            val fn = c.substringAfterLast('/')
            if (fn.isNotEmpty() && !fn.startsWith("index.")) {
                fnames.add(fn)
            }
        }
        return ImportTarget(
            rawTarget = spec,
            isRelative = isRel,
            relativePaths = if (isRel) candidates.toList() else emptyList(),
            pathSuffixes = if (!isRel) candidates.map { it.trimStart('/') } else emptyList(),
            fileNames = fnames.toList(),
            symbolHints = symbols,
        )
    }

    private fun parsePythonImports(lines: List<String>): List<ImportTarget> {
        val targets = ArrayList<ImportTarget>()
        val limit = minOf(lines.size, 150)
        var i = 0
        while (i < limit) {
            val line = lines[i].substringBefore('#').trim()
            if (line.isEmpty()) {
                i++
                continue
            }
            var stmt = line
            if (line.startsWith("from ") && line.endsWith("(")) {
                val buf = StringBuilder(line)
                var j = i + 1
                val maxJ = minOf(limit, i + 25)
                while (j < maxJ) {
                    val next = lines[j].substringBefore('#').trim()
                    if (next.isNotEmpty()) {
                        buf.append(' ').append(next)
                        if (')' in next) {
                            i = j
                            break
                        }
                    }
                    j++
                }
                stmt = buf.toString()
            }
            val fromMatch = RE_PY_FROM.find(stmt)
            if (fromMatch != null) {
                val modSpec = fromMatch.groupValues[1].trim()
                val itemsRaw = fromMatch.groupValues[2].replace("(", "").replace(")", "").trim()
                val dots = modSpec.takeWhile { it == '.' }.length
                val isRel = dots > 0
                val modPathPart = modSpec.substring(dots).replace('.', '/').trim('/')
                val relPrefix = if (dots <= 1) "./" else "../".repeat(dots - 1)

                val itemNames = itemsRaw.split(',').mapNotNull { entry ->
                    val clean = entry.substringBefore('#').trim()
                    if (clean.isEmpty() || clean == "*") return@mapNotNull null
                    val parts = clean.split(Regex("\\s+as\\s+"))
                    parts[0].trim() to parts.getOrNull(1)?.trim()
                }

                val relPaths = linkedSetOf<String>()
                val suffixes = linkedSetOf<String>()
                val fnames = linkedSetOf<String>()
                val symbols = linkedSetOf<String>()

                if (modPathPart.isNotEmpty()) {
                    val modPy = "$modPathPart.py"
                    val modInit = "$modPathPart/__init__.py"
                    if (isRel) {
                        relPaths.add("$relPrefix$modPy")
                        relPaths.add("$relPrefix$modInit")
                    } else {
                        suffixes.add(modPy)
                        suffixes.add(modInit)
                    }
                    fnames.add("${modPathPart.substringAfterLast('/')}.py")
                }

                for ((orig, alias) in itemNames) {
                    symbols.add(orig)
                    if (!alias.isNullOrEmpty()) symbols.add(alias)
                    val subRel = if (modPathPart.isNotEmpty()) "$modPathPart/$orig" else orig
                    if (isRel) {
                        relPaths.add("$relPrefix$subRel.py")
                        relPaths.add("$relPrefix$subRel/__init__.py")
                    } else {
                        suffixes.add("$subRel.py")
                        suffixes.add("$subRel/__init__.py")
                    }
                    fnames.add("$orig.py")
                }

                targets.add(
                    ImportTarget(
                        rawTarget = stmt,
                        isRelative = isRel,
                        relativePaths = relPaths.toList(),
                        pathSuffixes = suffixes.toList(),
                        fileNames = fnames.toList(),
                        symbolHints = symbols,
                    ),
                )
                i++
                continue
            }

            val impMatch = RE_PY_IMPORT.find(stmt)
            if (impMatch != null) {
                val items = impMatch.groupValues[1].split(',')
                for (entry in items) {
                    val clean = entry.substringBefore('#').trim()
                    if (clean.isEmpty()) continue
                    val parts = clean.split(Regex("\\s+as\\s+"))
                    val mod = parts[0].trim()
                    val alias = parts.getOrNull(1)?.trim()
                    val modPath = mod.replace('.', '/')
                    val last = mod.substringAfterLast('.')
                    val symbols = linkedSetOf(last)
                    if (!alias.isNullOrEmpty()) symbols.add(alias)
                    targets.add(
                        ImportTarget(
                            rawTarget = mod,
                            pathSuffixes = listOf("$modPath.py", "$modPath/__init__.py"),
                            fileNames = listOf("$last.py"),
                            symbolHints = symbols,
                        ),
                    )
                }
            }
            i++
        }
        return targets
    }

    private fun parseGoImports(lines: List<String>): List<ImportTarget> {
        val targets = ArrayList<ImportTarget>()
        val limit = minOf(lines.size, 150)
        var inBlock = false
        for (i in 0 until limit) {
            val line = lines[i].substringBefore("//").trim()
            if (line.isEmpty()) continue
            if (inBlock) {
                if (line.startsWith(")")) {
                    inBlock = false
                    continue
                }
                parseGoSpec(line)?.let { targets.add(it) }
                continue
            }
            if (line.startsWith("import")) {
                val rest = line.removePrefix("import").trim()
                if (rest == "(") {
                    inBlock = true
                    continue
                }
                if (rest.startsWith("(") && rest.endsWith(")")) {
                    val inner = rest.substring(1, rest.length - 1).trim()
                    for (part in inner.split(';')) {
                        parseGoSpec(part.trim())?.let { targets.add(it) }
                    }
                    continue
                }
                parseGoSpec(rest)?.let { targets.add(it) }
            }
        }
        return targets
    }

    private fun parseGoSpec(specLine: String): ImportTarget? {
        val m = RE_GO_IMPORT_SPEC.find(specLine) ?: return null
        val alias = m.groupValues[1].trim()
        val pkgPath = normalizeSlashes(m.groupValues[2]).trim('/')
        if (pkgPath.isEmpty()) return null
        val segments = pkgPath.split('/').filter { it.isNotEmpty() }
        val pkgDirs = linkedSetOf(pkgPath)
        if (segments.size >= 3) {
            for (dropIdx in 1..(segments.size - 2)) {
                pkgDirs.add(segments.drop(dropIdx).joinToString("/"))
            }
        }
        val last = segments.last()
        val symbols = linkedSetOf(last)
        if (alias.isNotEmpty() && alias != "." && alias != "_") {
            symbols.add(alias)
        }
        return ImportTarget(
            rawTarget = pkgPath,
            packageDirSuffixes = pkgDirs.toList(),
            symbolHints = symbols,
        )
    }

    private fun parseRustImports(lines: List<String>): List<ImportTarget> {
        val targets = ArrayList<ImportTarget>()
        val limit = minOf(lines.size, 180)
        var i = 0
        while (i < limit) {
            val line = lines[i].substringBefore("//").trim()
            if (line.isEmpty() || line.startsWith("#")) {
                i++
                continue
            }
            RE_RUST_MOD.find(line)?.let { m ->
                val modName = m.groupValues[1]
                targets.add(
                    ImportTarget(
                        rawTarget = line,
                        isRelative = true,
                        relativePaths = listOf("$modName.rs", "$modName/mod.rs"),
                        fileNames = listOf("$modName.rs"),
                        symbolHints = setOf(modName),
                    ),
                )
                i++
                continue
            }

            var stmt = line
            if (Regex("^(?:pub(?:\\s*\\([^)]*\\))?\\s+)?use\\s+").containsMatchIn(line) && !line.endsWith(";")) {
                val buf = StringBuilder(line)
                var j = i + 1
                val maxJ = minOf(limit, i + 25)
                while (j < maxJ) {
                    val next = lines[j].substringBefore("//").trim()
                    buf.append(' ').append(next)
                    if (next.endsWith(";")) {
                        i = j
                        break
                    }
                    j++
                }
                stmt = buf.toString()
            }

            RE_RUST_USE.find(stmt)?.let { m ->
                val body = m.groupValues[1].trim()
                val braceIdx = body.indexOf('{')
                val basePath = (if (braceIdx >= 0) body.substring(0, braceIdx) else body).trim().trimEnd(':')
                val innerSymbols = if (braceIdx >= 0) {
                    val closeIdx = body.lastIndexOf('}')
                    val inside = if (closeIdx > braceIdx) body.substring(braceIdx + 1, closeIdx) else ""
                    inside.split(',').mapNotNull { it.trim().takeIf { s -> s.isNotEmpty() && s != "*" } }
                } else {
                    emptyList()
                }
                val rawSegs = basePath.split("::").map { it.trim() }.filter { it.isNotEmpty() && it != "*" }
                if (rawSegs.isNotEmpty()) {
                    var isRel = false
                    var relPrefix = ""
                    val segs = when (rawSegs.first()) {
                        "crate" -> rawSegs.drop(1)
                        "self" -> {
                            isRel = true
                            relPrefix = "./"
                            rawSegs.drop(1)
                        }
                        "super" -> {
                            isRel = true
                            val superCount = rawSegs.takeWhile { it == "super" }.size
                            relPrefix = "../".repeat(superCount)
                            rawSegs.drop(superCount)
                        }
                        else -> rawSegs
                    }
                    val symbols = linkedSetOf<String>()
                    for (sym in innerSymbols) {
                        val parts = sym.split(Regex("\\s+as\\s+"))
                        for (p in parts) {
                            val id = p.substringAfterLast("::").trim()
                            if (id.isNotEmpty() && id != "self") symbols.add(id)
                        }
                    }
                    val lastSeg = segs.lastOrNull()?.substringBefore(" as ")?.trim().orEmpty()
                    if (lastSeg.isNotEmpty()) symbols.add(lastSeg)

                    val relPaths = linkedSetOf<String>()
                    val suffixes = linkedSetOf<String>()
                    val fnames = linkedSetOf<String>()

                    fun addModulePath(parts: List<String>) {
                        if (parts.isEmpty()) return
                        val joined = parts.joinToString("/")
                        val last = parts.last()
                        if (isRel) {
                            relPaths.add("$relPrefix$joined.rs")
                            relPaths.add("$relPrefix$joined/mod.rs")
                        } else {
                            suffixes.add("$joined.rs")
                            suffixes.add("$joined/mod.rs")
                            if (parts.size >= 2) {
                                val withoutCrate = parts.drop(1).joinToString("/")
                                suffixes.add("$withoutCrate.rs")
                                suffixes.add("$withoutCrate/mod.rs")
                            }
                        }
                        fnames.add("$last.rs")
                    }

                    addModulePath(segs)
                    if (segs.size >= 2 && braceIdx < 0) {
                        // `use crate::billing::Order;` -> module could be `billing.rs`
                        addModulePath(segs.dropLast(1))
                    }
                    targets.add(
                        ImportTarget(
                            rawTarget = stmt,
                            isRelative = isRel,
                            relativePaths = relPaths.toList(),
                            pathSuffixes = suffixes.toList(),
                            fileNames = fnames.toList(),
                            symbolHints = symbols,
                        ),
                    )
                }
            }
            i++
        }
        return targets
    }

    private fun parseCppIncludes(lines: List<String>): List<ImportTarget> {
        val targets = ArrayList<ImportTarget>()
        val limit = minOf(lines.size, 160)
        for (i in 0 until limit) {
            val line = lines[i].trim()
            if (line.isEmpty() || line.startsWith("//")) continue
            val m = RE_CPP_INCLUDE.find(line) ?: continue
            val quoted = m.groupValues[1].trim()
            val angled = m.groupValues[2].trim()
            val inc = normalizeSlashes(quoted.ifEmpty { angled }).trimStart('/')
            if (inc.isEmpty()) continue
            val fileName = inc.substringAfterLast('/')
            val stem = fileName.substringBeforeLast('.')
            val isRel = quoted.isNotEmpty()
            targets.add(
                ImportTarget(
                    rawTarget = inc,
                    isRelative = isRel,
                    relativePaths = if (isRel) listOf(inc) else emptyList(),
                    pathSuffixes = listOf(inc),
                    fileNames = listOf(fileName),
                    symbolHints = if (stem.isNotEmpty()) setOf(stem) else emptySet(),
                ),
            )
        }
        return targets
    }

    private fun parseCSharpUsings(lines: List<String>): List<ImportTarget> {
        val targets = ArrayList<ImportTarget>()
        val limit = minOf(lines.size, 180)
        for (i in 0 until limit) {
            val line = lines[i].trim()
            if (line.isEmpty() || line.startsWith("//")) continue
            val m = RE_CSHARP_USING.find(line) ?: continue
            val isStatic = m.groupValues[1].isNotBlank()
            val alias = m.groupValues[2].trim()
            val nsOrType = m.groupValues[3].trim()
            val parts = nsOrType.split('.').filter { it.isNotEmpty() }
            if (parts.isEmpty()) continue
            if (isStatic || alias.isNotEmpty()) {
                val cls = parts.last()
                val clsPath = parts.joinToString("/") + ".cs"
                val symbols = linkedSetOf(cls)
                if (alias.isNotEmpty()) symbols.add(alias)
                targets.add(
                    ImportTarget(
                        rawTarget = nsOrType,
                        pathSuffixes = listOf(clsPath),
                        fileNames = listOf("$cls.cs"),
                        symbolHints = symbols,
                    ),
                )
            } else {
                val dirSuffixes = linkedSetOf(parts.joinToString("/"))
                if (parts.size >= 3) {
                    dirSuffixes.add(parts.drop(1).joinToString("/"))
                }
                targets.add(
                    ImportTarget(
                        rawTarget = nsOrType,
                        packageDirSuffixes = dirSuffixes.toList(),
                        symbolHints = setOf(parts.last()),
                    ),
                )
            }
        }
        return targets
    }

    fun rankCandidates(
        currentFile: DiscoveredFileMeta,
        caretOffset: Int,
        currentText: String,
        candidates: List<DiscoveredFileMeta>,
        recentEditUris: Set<String> = emptySet(),
        sameOrDependentModules: Set<String> = emptySet(),
        maxResults: Int = MAX_CANDIDATES,
    ): List<RankedNeighborCandidate> {
        val currentLang = normalizeLang(currentFile.languageId)
        if (currentLang.isEmpty() || candidates.isEmpty() || maxResults <= 0) return emptyList()

        val curUriNorm = normalizeUriForCompare(currentFile.uri)
        val curPathNorm = normalizePathForCompare(currentFile.path)
        val curDir = parentDir(curPathNorm)
        val currentIsTest = currentFile.isTestSource || isTestPathOrName(currentFile.path, currentFile.name)

        // Merge duplicates by normalized URI (preserving live in-memory open buffer text over disk).
        val mergedByKey = LinkedHashMap<String, DiscoveredFileMeta>()
        for (raw in candidates) {
            val key = normalizeUriForCompare(raw.uri).ifEmpty { normalizePathForCompare(raw.path) }
            if (key.isEmpty()) continue
            if (curUriNorm.isNotEmpty() && key == curUriNorm) continue
            val rawPathNorm = normalizePathForCompare(raw.path)
            if (curPathNorm.isNotEmpty() && rawPathNorm == curPathNorm) continue

            val prev = mergedByKey[key]
            mergedByKey[key] = if (prev == null) {
                raw
            } else {
                val preferPrevText = prev.inMemoryText != null
                DiscoveredFileMeta(
                    uri = prev.uri.ifBlank { raw.uri },
                    path = prev.path.ifBlank { raw.path },
                    name = prev.name.ifBlank { raw.name },
                    languageId = prev.languageId.ifBlank { raw.languageId },
                    isTestSource = prev.isTestSource || raw.isTestSource,
                    moduleName = prev.moduleName.ifBlank { raw.moduleName },
                    length = if (preferPrevText) prev.length else if (raw.inMemoryText != null) raw.length else maxOf(prev.length, raw.length),
                    modStamp = if (preferPrevText) prev.modStamp else if (raw.inMemoryText != null) raw.modStamp else maxOf(prev.modStamp, raw.modStamp),
                    isOpenTab = prev.isOpenTab || raw.isOpenTab,
                    inMemoryText = prev.inMemoryText ?: raw.inMemoryText,
                )
            }
        }

        val imports = parseImportTargets(currentText, currentLang)
        val caretTokens = extractCaretTokens(currentText, caretOffset)
        val recentNorm = recentEditUris.map { normalizeUriForCompare(it) }.toSet()

        data class ScoredRow(
            val candidate: RankedNeighborCandidate,
            val exactPackageMatch: Int,
            val caretReceiverMatch: Int,
            val sameOrDepModule: Int,
            val dirDistance: Int,
        )

        val scored = ArrayList<ScoredRow>(mergedByKey.size)
        for (c in mergedByKey.values) {
            if (!isSafeCandidatePathAndName(c.uri, c.path, c.name, c.length)) continue
            if (!isCompatibleLanguage(currentLang, c.languageId)) continue

            val candPath = normalizePathForCompare(c.path.ifBlank { stripUriPrefix(c.uri) })
            val candDir = parentDir(candPath)
            val candStem = c.stem
            val candUriNorm = normalizeUriForCompare(c.uri)
            val candIsTest = c.isTestSource || isTestPathOrName(c.path, c.name)

            val importMatch = matchImport(c, candPath, candDir, curDir, imports)
            val directReceiverHit = caretTokens.receiverToken.isNotEmpty() &&
                candStem.equals(caretTokens.receiverToken, ignoreCase = true)
            fun symbolHintMatchesToken(tok: String): Boolean {
                if (importMatch == null) return false
                val target = importMatch.target
                if (target.symbolHints.none { it.equals(tok, ignoreCase = true) }) return false
                // If this multi-file import maps `tok` directly to another distinct module filename,
                // don't promote sibling files from the same import statement to `import+caret`.
                val matchesOtherFileStem = target.fileNames.size > 1 &&
                    target.fileNames.any { fn ->
                        val fnStem = fn.substringBeforeLast('.')
                        fnStem.equals(tok, ignoreCase = true) && !fnStem.equals(candStem, ignoreCase = true)
                    }
                return !matchesOtherFileStem
            }
            val receiverHit = directReceiverHit ||
                (caretTokens.receiverToken.isNotEmpty() && symbolHintMatchesToken(caretTokens.receiverToken))
            val tokenHit = receiverHit ||
                caretTokens.allTokens.any { tok ->
                    candStem.equals(tok, ignoreCase = true) || symbolHintMatchesToken(tok)
                }

            var baseScore: Int
            var reason: String
            when {
                importMatch != null && tokenHit -> {
                    baseScore = SCORE_IMPORT_CARET
                    reason = "import+caret"
                }
                importMatch != null -> {
                    baseScore = SCORE_IMPORT
                    reason = "import"
                }
                candStem.length >= 3 && (
                    candStem.equals(caretTokens.receiverToken, ignoreCase = true) ||
                        caretTokens.allTokens.any { it.equals(candStem, ignoreCase = true) }
                    ) -> {
                    baseScore = SCORE_CARET_IDENT
                    reason = "caret-ident"
                }
                candUriNorm in recentNorm -> {
                    baseScore = SCORE_RECENT_EDIT
                    reason = "recent-edit"
                }
                c.isOpenTab -> {
                    baseScore = SCORE_OPEN_TAB
                    reason = "open-tab"
                }
                curDir.isNotEmpty() && candDir == curDir -> {
                    baseScore = SCORE_SAME_DIR
                    reason = "same-dir"
                }
                c.moduleName.isNotEmpty() && c.moduleName in sameOrDependentModules -> {
                    baseScore = SCORE_SAME_OR_DEP_MODULE
                    reason = "module-dep"
                }
                else -> {
                    baseScore = SCORE_OTHER_MODULE
                    reason = "project-module"
                }
            }

            if (!currentIsTest && candIsTest) {
                // Filter out non-test-to-test noise when editing production code (allow only recent edits with penalty).
                if (candUriNorm !in recentNorm) {
                    continue
                }
                baseScore -= TEST_SOURCE_PENALTY
            }

            val exactPkg = if (importMatch?.exactPathOrDirMatch == true) 1 else 0
            val sameDepMod = if (c.moduleName.isNotEmpty() && c.moduleName in sameOrDependentModules) 1 else 0
            val dist = directoryDistance(curDir, candDir)

            scored.add(
                ScoredRow(
                    candidate = RankedNeighborCandidate(meta = c, score = baseScore, reason = reason),
                    exactPackageMatch = exactPkg,
                    caretReceiverMatch = if (receiverHit) 1 else 0,
                    sameOrDepModule = sameDepMod,
                    dirDistance = dist,
                ),
            )
        }

        scored.sortWith(
            compareByDescending<ScoredRow> { it.candidate.score }
                .thenByDescending { it.exactPackageMatch }
                .thenByDescending { it.caretReceiverMatch }
                .thenByDescending { it.sameOrDepModule }
                .thenBy { it.dirDistance }
                .thenBy { it.candidate.meta.name.lowercase() }
                .thenBy { it.candidate.meta.uri },
        )

        return scored.take(maxResults).map { it.candidate }
    }

    private data class ImportMatchResult(
        val target: ImportTarget,
        val exactPathOrDirMatch: Boolean,
    )

    private fun matchImport(
        cand: DiscoveredFileMeta,
        candPath: String,
        candDir: String,
        currentDir: String,
        imports: List<ImportTarget>,
    ): ImportMatchResult? {
        var nameOnlyMatch: ImportTarget? = null
        for (t in imports) {
            if (t.isRelative && currentDir.isNotEmpty()) {
                for (rel in t.relativePaths) {
                    val resolved = resolveRelativePath(currentDir, rel)
                    if (resolved.isNotEmpty() && pathsEqualNormalized(candPath, resolved)) {
                        return ImportMatchResult(target = t, exactPathOrDirMatch = true)
                    }
                }
            }
            for (suffix in t.pathSuffixes) {
                val normSuffix = normalizePathForCompare(suffix).trimStart('/')
                if (normSuffix.isNotEmpty() && pathEndsWithSegment(candPath, normSuffix)) {
                    return ImportMatchResult(target = t, exactPathOrDirMatch = true)
                }
            }
            for (dirSuffix in t.packageDirSuffixes) {
                val normDirSuffix = normalizePathForCompare(dirSuffix).trim('/')
                if (normDirSuffix.isNotEmpty() && pathEndsWithSegment(candDir, normDirSuffix)) {
                    return ImportMatchResult(target = t, exactPathOrDirMatch = true)
                }
            }
            if (nameOnlyMatch == null && t.fileNames.any { it.equals(cand.name, ignoreCase = true) }) {
                nameOnlyMatch = t
            }
        }
        return nameOnlyMatch?.let { ImportMatchResult(target = it, exactPathOrDirMatch = false) }
    }

    fun resolveRelativePath(baseDirPath: String, relSpec: String): String {
        val baseClean = normalizeSlashes(baseDirPath).trimEnd('/')
        val relClean = normalizeSlashes(relSpec)
        val combined = if (baseClean.isEmpty()) relClean else "$baseClean/$relClean"
        val isLeadingSlash = combined.startsWith("/")
        val drivePrefix = if (combined.length >= 2 && combined[1] == ':' && combined[0].isLetter()) {
            combined.substring(0, 2)
        } else {
            ""
        }
        val body = if (drivePrefix.isNotEmpty()) combined.substring(2) else combined
        val stack = ArrayList<String>()
        for (seg in body.split('/')) {
            when (seg) {
                "", "." -> continue
                ".." -> if (stack.isNotEmpty()) stack.removeAt(stack.lastIndex)
                else -> stack.add(seg)
            }
        }
        val joined = stack.joinToString("/")
        return when {
            drivePrefix.isNotEmpty() -> "$drivePrefix/$joined"
            isLeadingSlash -> "/$joined"
            else -> joined
        }
    }

    private fun normalizeSlashes(s: String): String = s.replace('\\', '/')

    private fun stripUriPrefix(uriOrPath: String): String {
        if (uriOrPath.startsWith("file://", ignoreCase = true)) {
            val rest = uriOrPath.substring(7)
            // file:///C:/... -> C:/...
            return if (rest.length >= 3 && rest[0] == '/' && rest[2] == ':') rest.substring(1) else rest
        }
        val idx = uriOrPath.indexOf("://")
        if (idx > 1) return uriOrPath.substring(idx + 3)
        return uriOrPath
    }

    private fun normalizeUriForCompare(uri: String): String {
        val norm = normalizeSlashes(uri.trim())
        return if (isWindowsLikePath(stripUriPrefix(norm))) norm.lowercase() else norm
    }

    private fun normalizePathForCompare(path: String): String {
        val norm = normalizeSlashes(stripUriPrefix(path.trim())).trimEnd('/')
        return if (isWindowsLikePath(norm)) norm.lowercase() else norm
    }

    private fun isWindowsLikePath(p: String): Boolean =
        p.length >= 2 && p[0].isLetter() && p[1] == ':'

    private fun pathsEqualNormalized(a: String, b: String): Boolean =
        a.equals(b, ignoreCase = isWindowsLikePath(a) || isWindowsLikePath(b))

    private fun pathEndsWithSegment(fullPath: String, suffix: String): Boolean {
        val ignoreCase = isWindowsLikePath(fullPath)
        if (fullPath.equals(suffix, ignoreCase = ignoreCase)) return true
        return fullPath.endsWith("/$suffix", ignoreCase = ignoreCase)
    }

    private fun parentDir(normPath: String): String {
        val idx = normPath.lastIndexOf('/')
        return if (idx > 0) normPath.substring(0, idx) else ""
    }

    private fun directoryDistance(dirA: String, dirB: String): Int {
        if (dirA.isEmpty() || dirB.isEmpty()) return 99
        if (dirA == dirB) return 0
        val segA = dirA.split('/').filter { it.isNotEmpty() }
        val segB = dirB.split('/').filter { it.isNotEmpty() }
        var common = 0
        val minLen = minOf(segA.size, segB.size)
        while (common < minLen && segA[common].equals(segB[common], ignoreCase = true)) {
            common++
        }
        return (segA.size - common) + (segB.size - common)
    }
}

data class NeighborCandidateHandle(
    val candidate: RankedNeighborCandidate,
    val virtualFile: VirtualFile? = null,
)

data class PhaseAResult(
    val currentFile: DiscoveredFileMeta,
    val handles: List<NeighborCandidateHandle>,
)

/**
 * Abstraction over IntelliJ Platform project/VFS services so [IdeaCrossFileBridge] can be exercised
 * both in live IDE runs and in deterministic JUnit 5 unit tests without a heavy IDEA test fixture.
 */
internal interface IdeaDiscoveryEnv {
    fun getOpenFiles(project: Project): Array<VirtualFile>
    fun getCachedDocumentText(vf: VirtualFile): CachedDocData?
    fun isBrokenLink(vf: VirtualFile): Boolean
    fun isFileBinary(vf: VirtualFile): Boolean
    fun resolveLanguageId(vf: VirtualFile): String
    fun isExcludedOrIgnoredOrGenerated(project: Project, vf: VirtualFile): Boolean
    fun isInTestSourceContent(project: Project, vf: VirtualFile): Boolean
    fun getModuleForFile(project: Project, vf: VirtualFile): Module?
    fun getModuleDependencies(module: Module): Array<Module>
    fun isDumb(project: Project): Boolean
    fun findFilesByName(project: Project, fileName: String): Collection<VirtualFile>
    fun findFileByUrl(url: String): VirtualFile?
    fun findRelativeFile(baseDir: VirtualFile, relativePath: String): VirtualFile?
    fun iterateProjectContent(project: Project, visitor: (VirtualFile) -> Boolean)
    fun getStructureModificationCount(): Long
    fun getProjectRootModificationCount(project: Project): Long
    fun loadFileText(vf: VirtualFile, maxBytes: Int): String?

    data class CachedDocData(
        val text: String,
        val modStamp: Long,
        val length: Long,
    )
}

internal object LiveIdeaDiscoveryEnv : IdeaDiscoveryEnv {
    override fun getOpenFiles(project: Project): Array<VirtualFile> =
        FileEditorManager.getInstance(project).openFiles

    override fun getCachedDocumentText(vf: VirtualFile): IdeaDiscoveryEnv.CachedDocData? {
        val doc = FileDocumentManager.getInstance().getCachedDocument(vf) ?: return null
        return IdeaDiscoveryEnv.CachedDocData(
            text = doc.text,
            modStamp = doc.modificationStamp,
            length = doc.textLength.toLong(),
        )
    }

    override fun isBrokenLink(vf: VirtualFile): Boolean = VfsUtilCore.isBrokenLink(vf)

    override fun isFileBinary(vf: VirtualFile): Boolean = vf.fileType.isBinary

    override fun resolveLanguageId(vf: VirtualFile): String =
        DsEditorSupport.resolveLanguageId(null, vf)

    override fun isExcludedOrIgnoredOrGenerated(project: Project, vf: VirtualFile): Boolean {
        if (DsEditorSupport.isSensitiveOrIgnored(project, vf)) return true
        val index = ProjectFileIndex.getInstance(project)
        return index.isExcluded(vf) || index.isUnderIgnored(vf) || index.isInGeneratedSources(vf)
    }

    override fun isInTestSourceContent(project: Project, vf: VirtualFile): Boolean =
        ProjectFileIndex.getInstance(project).isInTestSourceContent(vf)

    override fun getModuleForFile(project: Project, vf: VirtualFile): Module? =
        ProjectFileIndex.getInstance(project).getModuleForFile(vf)

    override fun getModuleDependencies(module: Module): Array<Module> =
        ModuleRootManager.getInstance(module).dependencies

    override fun isDumb(project: Project): Boolean = DumbService.isDumb(project)

    override fun findFilesByName(project: Project, fileName: String): Collection<VirtualFile> =
        FilenameIndex.getVirtualFilesByName(fileName, GlobalSearchScope.projectScope(project))

    override fun findFileByUrl(url: String): VirtualFile? =
        VirtualFileManager.getInstance().findFileByUrl(url)

    override fun findRelativeFile(baseDir: VirtualFile, relativePath: String): VirtualFile? =
        baseDir.findFileByRelativePath(relativePath)

    override fun iterateProjectContent(project: Project, visitor: (VirtualFile) -> Boolean) {
        ProjectFileIndex.getInstance(project).iterateContent(ContentIterator { vf -> visitor(vf) })
    }

    override fun getStructureModificationCount(): Long =
        VirtualFileManager.getInstance().structureModificationCount

    override fun getProjectRootModificationCount(project: Project): Long =
        ProjectRootManager.getInstance(project).modificationCount

    override fun loadFileText(vf: VirtualFile, maxBytes: Int): String? =
        VfsUtilCore.loadText(vf, maxBytes)
}

/**
 * Two-phase IDEA cross-module neighbor discovery bridge:
 * - Phase A (`discoverPhaseA`): runs inside a fast `readAction` capturing metadata, open `Document`
 *   snapshots, relative/index/module candidates, and `RecentEditsTracker` hits. Performs ZERO disk reads.
 * - Phase B (`loadPhaseB`): runs outside `readAction` on a bounded `30 ms` / `6` file / `200 KB` budget,
 *   reading unopened files via `VfsUtilCore.loadText` and caching them in [DsRuntimeService].
 */
object IdeaCrossFileBridge {
    private const val MAX_FILENAME_INDEX_QUERIES = 14
    private const val MAX_FILES_PER_NAME_QUERY = 16

    fun discoverPhaseA(
        project: Project?,
        currentFile: VirtualFile?,
        currentUri: String,
        currentFileName: String,
        currentLanguageId: String,
        currentText: String,
        caretOffset: Int,
        runtime: DsRuntimeService,
    ): PhaseAResult = discoverPhaseAWithEnv(
        project = project,
        currentFile = currentFile,
        currentUri = currentUri,
        currentFileName = currentFileName,
        currentLanguageId = currentLanguageId,
        currentText = currentText,
        caretOffset = caretOffset,
        runtime = runtime,
        env = LiveIdeaDiscoveryEnv,
    )

    internal fun discoverPhaseAWithEnv(
        project: Project?,
        currentFile: VirtualFile?,
        currentUri: String,
        currentFileName: String,
        currentLanguageId: String,
        currentText: String,
        caretOffset: Int,
        runtime: DsRuntimeService,
        env: IdeaDiscoveryEnv = LiveIdeaDiscoveryEnv,
        nowMs: Long = System.currentTimeMillis(),
    ): PhaseAResult {
        val currentMeta = buildCurrentMeta(
            project = project,
            currentFile = currentFile,
            currentUri = currentUri,
            currentFileName = currentFileName,
            currentLanguageId = currentLanguageId,
            currentText = currentText,
            env = env,
        )
        if (project == null || safeCall { project.isDisposed } == true) {
            return PhaseAResult(currentFile = currentMeta, handles = emptyList())
        }
        val normLang = CrossFileDiscoveryCore.normalizeLang(currentLanguageId)
        if (normLang !in CrossFileDiscoveryCore.SUPPORTED_NEIGHBOR_LANGUAGES) {
            return PhaseAResult(currentFile = currentMeta, handles = emptyList())
        }

        val candidates = ArrayList<DiscoveredFileMeta>(32)
        val vfByUri = HashMap<String, VirtualFile>(32)

        fun tryCollectVf(vf: VirtualFile?, isOpenTab: Boolean) {
            if (vf == null) return
            val valid = safeCall { vf.isValid } ?: false
            val isDir = safeCall { vf.isDirectory } ?: true
            if (!valid || isDir) return
            if (currentFile != null && vf == currentFile) return
            val url = safeCall { vf.url } ?: return
            if (url.isEmpty() || url == currentUri) return
            if (safeCall { env.isBrokenLink(vf) } == true) return
            if (safeCall { env.isExcludedOrIgnoredOrGenerated(project, vf) } == true) return

            val cachedDoc = safeCall { env.getCachedDocumentText(vf) }
            if (cachedDoc == null && safeCall { env.isFileBinary(vf) } == true) return

            val langId = safeCall { env.resolveLanguageId(vf) }.orEmpty()
            if (!CrossFileDiscoveryCore.isCompatibleLanguage(normLang, langId)) return

            val length = cachedDoc?.length ?: (safeCall { vf.length } ?: 0L)
            val name = safeCall { vf.name }.orEmpty()
            val path = safeCall { vf.path }.orEmpty()
            if (!CrossFileDiscoveryCore.isSafeCandidatePathAndName(url, path, name, length)) return

            val modStamp = cachedDoc?.modStamp ?: (safeCall { vf.modificationStamp } ?: -1L)
            val isTest = safeCall { env.isInTestSourceContent(project, vf) }
                ?: CrossFileDiscoveryCore.isTestPathOrName(path, name)
            val modName = safeCall { env.getModuleForFile(project, vf)?.name }.orEmpty()

            vfByUri[url] = vf
            candidates.add(
                DiscoveredFileMeta(
                    uri = url,
                    path = path,
                    name = name,
                    languageId = langId,
                    isTestSource = isTest,
                    moduleName = modName,
                    length = length,
                    modStamp = modStamp,
                    isOpenTab = isOpenTab,
                    inMemoryText = cachedDoc?.text,
                ),
            )
        }

        // 1. Open editor tabs (capturing live Document text inside readAction).
        val openFiles = safeCall { env.getOpenFiles(project) } ?: emptyArray()
        for (vf in openFiles) {
            tryCollectVf(vf, isOpenTab = true)
        }

        // 2. Module dependency graph.
        val sameOrDepModules = LinkedHashSet<String>()
        if (currentMeta.moduleName.isNotEmpty()) {
            sameOrDepModules.add(currentMeta.moduleName)
        }
        val curModule = if (currentFile != null) safeCall { env.getModuleForFile(project, currentFile) } else null
        if (curModule != null) {
            safeCall { env.getModuleDependencies(curModule) }?.forEach { dep ->
                safeCall { dep.name }?.takeIf { it.isNotEmpty() }?.let { sameOrDepModules.add(it) }
            }
        }

        // 3. Recent edits recovery (even after tabs are closed).
        val recentEditUris = runtime.recentEdits.getAllRecent(nowMs).map { it.uri }.filter { it.isNotEmpty() }.toSet()
        for (recentUri in recentEditUris) {
            if (recentUri == currentUri || recentUri in vfByUri) continue
            val vf = safeCall { env.findFileByUrl(recentUri) }
            tryCollectVf(vf, isOpenTab = false)
        }

        // 4. Relative import resolution from current file's parent directory.
        val imports = CrossFileDiscoveryCore.parseImportTargets(currentText, normLang)
        val parentDir = currentFile?.let { safeCall { it.parent } }
        if (parentDir != null) {
            for (imp in imports) {
                if (!imp.isRelative) continue
                for (rel in imp.relativePaths) {
                    val resolved = safeCall { env.findRelativeFile(parentDir, rel) }
                    if (resolved != null) {
                        tryCollectVf(resolved, isOpenTab = false)
                    }
                }
            }
        }

        // 5. Targeted FilenameIndex lookups for imported/caret-referenced filenames (guarded by DumbService).
        val caretTokens = CrossFileDiscoveryCore.extractCaretTokens(currentText, caretOffset)
        val isDumb = safeCall { env.isDumb(project) } ?: true
        if (!isDumb) {
            val queryNames = collectIndexQueryNames(normLang, imports, caretTokens)
            for (qName in queryNames) {
                val matches = safeCall { env.findFilesByName(project, qName) } ?: continue
                var count = 0
                for (vf in matches) {
                    if (count >= MAX_FILES_PER_NAME_QUERY) break
                    tryCollectVf(vf, isOpenTab = false)
                    count++
                }
            }
        }

        // 6. Cached project-wide compatible-file scan (capped at 2,500 visited / 300 matched).
        val scanned = getOrScanProjectCompatibleFiles(project, normLang, runtime, env, nowMs)
        for (meta in scanned) {
            if (meta.uri == currentUri) continue
            val existingVf = vfByUri[meta.uri] ?: safeCall { env.findFileByUrl(meta.uri) }
            val cachedDoc = existingVf?.let { safeCall { env.getCachedDocumentText(it) } }
            if (existingVf != null) {
                vfByUri[meta.uri] = existingVf
            }
            if (cachedDoc != null) {
                candidates.add(
                    meta.copy(
                        length = cachedDoc.length,
                        modStamp = cachedDoc.modStamp,
                        inMemoryText = cachedDoc.text,
                    ),
                )
            } else {
                candidates.add(meta)
            }
        }

        val ranked = CrossFileDiscoveryCore.rankCandidates(
            currentFile = currentMeta,
            caretOffset = caretOffset,
            currentText = currentText,
            candidates = candidates,
            recentEditUris = recentEditUris,
            sameOrDependentModules = sameOrDepModules,
            maxResults = CrossFileDiscoveryCore.MAX_CANDIDATES,
        )

        val handles = ranked.map { rc ->
            val vf = vfByUri[rc.meta.uri] ?: safeCall { env.findFileByUrl(rc.meta.uri) }
            NeighborCandidateHandle(candidate = rc, virtualFile = vf)
        }
        return PhaseAResult(currentFile = currentMeta, handles = handles)
    }

    fun loadPhaseB(
        phaseA: PhaseAResult,
        runtime: DsRuntimeService,
        isCancelled: () -> Boolean = { false },
        budgetMs: Long = CrossFileDiscoveryCore.PHASE_B_BUDGET_MS,
        maxFiles: Int = CrossFileDiscoveryCore.MAX_CANDIDATES,
        maxBytes: Int = CrossFileDiscoveryCore.MAX_FILE_SIZE_BYTES.toInt(),
        clockNanos: () -> Long = System::nanoTime,
        fileTextLoader: ((VirtualFile, Int) -> String?)? = null,
    ): List<NeighborFileSnapshot> {
        if (phaseA.handles.isEmpty() || maxFiles <= 0 || isCancelled()) {
            return emptyList()
        }
        val budgetNanos = budgetMs.coerceAtLeast(0L) * 1_000_000L
        val deadlineNanos = clockNanos() + budgetNanos
        val out = ArrayList<NeighborFileSnapshot>(minOf(phaseA.handles.size, maxFiles))

        for (handle in phaseA.handles) {
            if (out.size >= maxFiles) break
            if (isCancelled()) break

            val meta = handle.candidate.meta
            val inMemory = meta.inMemoryText
            if (inMemory != null) {
                if (CrossFileDiscoveryCore.hasBinaryNulByte(inMemory)) continue
                val snapshot = runtime.getOrCreateNeighborSnapshot(
                    uri = meta.uri,
                    fileName = meta.name,
                    languageId = meta.languageId,
                    modStamp = meta.modStamp,
                    length = meta.length,
                    textProvider = { inMemory },
                )
                out.add(snapshot)
                continue
            }

            // Unopened file: check LRU cache by (uri, modStamp, length) -> 0 ms / 0 disk I/O on hit.
            val cached = runtime.getCachedNeighborSnapshot(
                uri = meta.uri,
                modStamp = meta.modStamp,
                length = meta.length,
            )
            if (cached != null) {
                if (!CrossFileDiscoveryCore.hasBinaryNulByte(cached.text)) {
                    out.add(cached)
                }
                continue
            }

            val vf = handle.virtualFile ?: continue
            if (clockNanos() >= deadlineNanos) {
                break
            }
            if (isCancelled()) break

            val loaded = try {
                if (fileTextLoader != null) {
                    fileTextLoader(vf, maxBytes)
                } else {
                    LiveIdeaDiscoveryEnv.loadFileText(vf, maxBytes)
                }
            } catch (e: ProcessCanceledException) {
                throw e
            } catch (e: CancellationException) {
                throw e
            } catch (_: Throwable) {
                null
            } ?: continue

            if (loaded.length > maxBytes || CrossFileDiscoveryCore.hasBinaryNulByte(loaded)) {
                continue
            }

            val snapshot = NeighborFileSnapshot(
                uri = meta.uri,
                fileName = meta.name,
                languageId = meta.languageId,
                text = loaded,
            )
            runtime.putCachedNeighborSnapshot(
                snapshot = snapshot,
                modStamp = meta.modStamp,
                length = meta.length,
            )
            out.add(snapshot)
        }
        return out
    }

    private fun buildCurrentMeta(
        project: Project?,
        currentFile: VirtualFile?,
        currentUri: String,
        currentFileName: String,
        currentLanguageId: String,
        currentText: String,
        env: IdeaDiscoveryEnv,
    ): DiscoveredFileMeta {
        val path = currentFile?.let { safeCall { it.path } }.orEmpty().ifBlank { currentUri }
        val isTest = if (project != null && currentFile != null) {
            safeCall { env.isInTestSourceContent(project, currentFile) }
                ?: CrossFileDiscoveryCore.isTestPathOrName(path, currentFileName)
        } else {
            CrossFileDiscoveryCore.isTestPathOrName(path, currentFileName)
        }
        val modName = if (project != null && currentFile != null) {
            safeCall { env.getModuleForFile(project, currentFile)?.name }.orEmpty()
        } else {
            ""
        }
        return DiscoveredFileMeta(
            uri = currentUri,
            path = path,
            name = currentFileName,
            languageId = currentLanguageId,
            isTestSource = isTest,
            moduleName = modName,
            length = currentText.length.toLong(),
            isOpenTab = true,
            inMemoryText = currentText,
        )
    }

    private fun collectIndexQueryNames(
        normLang: String,
        imports: List<ImportTarget>,
        caretTokens: CaretTokens,
    ): List<String> {
        val names = linkedSetOf<String>()
        for (imp in imports) {
            for (fn in imp.fileNames) {
                if (names.size >= MAX_FILENAME_INDEX_QUERIES) break
                names.add(fn)
            }
            if (names.size >= MAX_FILENAME_INDEX_QUERIES) break
        }
        val exts = defaultExtensionsForLang(normLang)
        val candidateStems = ArrayList<String>()
        if (caretTokens.receiverToken.length >= 3) {
            candidateStems.add(caretTokens.receiverToken)
        }
        for (tok in caretTokens.allTokens) {
            if (tok.length >= 3 && (tok[0].isUpperCase() || '_' in tok)) {
                candidateStems.add(tok)
            }
            if (candidateStems.size >= 6) break
        }
        for (stem in candidateStems) {
            for (ext in exts) {
                if (names.size >= MAX_FILENAME_INDEX_QUERIES) break
                names.add("$stem.$ext")
            }
            if (names.size >= MAX_FILENAME_INDEX_QUERIES) break
        }
        return names.toList()
    }

    private fun defaultExtensionsForLang(normLang: String): List<String> = when (normLang) {
        "java", "kotlin" -> listOf("java", "kt")
        "typescript", "typescriptreact", "javascript", "javascriptreact" -> listOf("ts", "tsx", "js", "jsx")
        "python" -> listOf("py")
        "go" -> listOf("go")
        "rust" -> listOf("rs")
        "c", "cpp" -> listOf("hpp", "h", "cpp", "c")
        "csharp" -> listOf("cs")
        else -> emptyList()
    }

    private fun getOrScanProjectCompatibleFiles(
        project: Project,
        normLang: String,
        runtime: DsRuntimeService,
        env: IdeaDiscoveryEnv,
        nowMs: Long,
    ): List<DiscoveredFileMeta> {
        val projKey = buildProjectScanKey(project, normLang)
        val structMod = safeCall { env.getStructureModificationCount() } ?: 0L
        val rootMod = safeCall { env.getProjectRootModificationCount(project) } ?: 0L

        runtime.getCachedProjectScan(
            projectKey = projKey,
            structureModCount = structMod,
            rootModCount = rootMod,
            ttlMs = CrossFileDiscoveryCore.PROJECT_SCAN_TTL_MS,
            nowMs = nowMs,
        )?.let { return it }

        val scanned = ArrayList<DiscoveredFileMeta>(64)
        var visited = 0
        safeCall {
            env.iterateProjectContent(project) { vf ->
                visited++
                if (visited > CrossFileDiscoveryCore.SCAN_MAX_VISITED ||
                    scanned.size >= CrossFileDiscoveryCore.SCAN_MAX_MATCHED
                ) {
                    return@iterateProjectContent false
                }
                val valid = safeCall { vf.isValid } ?: false
                val isDir = safeCall { vf.isDirectory } ?: true
                if (!valid || isDir) return@iterateProjectContent true
                if (safeCall { env.isBrokenLink(vf) } == true) return@iterateProjectContent true
                if (safeCall { env.isExcludedOrIgnoredOrGenerated(project, vf) } == true) return@iterateProjectContent true
                if (safeCall { env.isFileBinary(vf) } == true) return@iterateProjectContent true

                val langId = safeCall { env.resolveLanguageId(vf) }.orEmpty()
                if (!CrossFileDiscoveryCore.isCompatibleLanguage(normLang, langId)) {
                    return@iterateProjectContent true
                }
                val url = safeCall { vf.url } ?: return@iterateProjectContent true
                val path = safeCall { vf.path }.orEmpty()
                val name = safeCall { vf.name }.orEmpty()
                val length = safeCall { vf.length } ?: 0L
                if (!CrossFileDiscoveryCore.isSafeCandidatePathAndName(url, path, name, length)) {
                    return@iterateProjectContent true
                }
                val modStamp = safeCall { vf.modificationStamp } ?: -1L
                val isTest = safeCall { env.isInTestSourceContent(project, vf) }
                    ?: CrossFileDiscoveryCore.isTestPathOrName(path, name)
                val modName = safeCall { env.getModuleForFile(project, vf)?.name }.orEmpty()

                scanned.add(
                    DiscoveredFileMeta(
                        uri = url,
                        path = path,
                        name = name,
                        languageId = langId,
                        isTestSource = isTest,
                        moduleName = modName,
                        length = length,
                        modStamp = modStamp,
                        isOpenTab = false,
                        inMemoryText = null,
                    ),
                )
                true
            }
        }

        runtime.putCachedProjectScan(
            projectKey = projKey,
            structureModCount = structMod,
            rootModCount = rootMod,
            nowMs = nowMs,
            entries = scanned,
        )
        return scanned
    }

    private fun buildProjectScanKey(project: Project, normLang: String): String {
        val base = safeCall { project.locationHash }
            ?: safeCall { project.basePath }
            ?: safeCall { project.name }
            ?: System.identityHashCode(project).toString()
        val langGroup = when {
            normLang in setOf("javascript", "typescript", "javascriptreact", "typescriptreact") -> "js_ts"
            normLang == "java" || normLang == "kotlin" -> "jvm"
            normLang == "c" || normLang == "cpp" -> "c_cpp"
            else -> normLang
        }
        return "$base|$langGroup"
    }

    private inline fun <T> safeCall(block: () -> T): T? {
        return try {
            block()
        } catch (e: ProcessCanceledException) {
            throw e
        } catch (e: CancellationException) {
            throw e
        } catch (_: IndexNotReadyException) {
            null
        } catch (_: Throwable) {
            null
        }
    }
}
