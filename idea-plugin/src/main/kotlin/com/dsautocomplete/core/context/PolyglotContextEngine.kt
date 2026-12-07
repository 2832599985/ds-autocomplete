package com.dsautocomplete.core.context

import com.dsautocomplete.core.lexer.CodeLexer
import com.dsautocomplete.core.model.BraceScanResult
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.NeighborFileSnapshot
import com.dsautocomplete.core.model.RecentEdit
import com.dsautocomplete.core.privacy.DsIgnoreFilter

enum class CommentContextKind {
    NONE,
    IN_COMMENT,
    AFTER_COMMENT,
}

data class ContextOptions(
    val maxPrefixChars: Int = 8000,
    val maxSuffixChars: Int = 2500,
    val wholeFileMaxChars: Int = 12000,
    val multiLine: Boolean = true,
    val commentToCode: Boolean = true,
    val skipInString: Boolean = false,
    val suggestInComments: String = "prose",
    val maxLineLength: Int = DsIgnoreFilter.MAX_LINE_LENGTH_FOR_COMPLETION,
    val checkGitConflict: Boolean = true,
)

data class FimPromptPayload(
    val prompt: String,
    val suffix: String,
    val linePrefix: String,
    val suffixHead: String,
)

object PolyglotContextEngine {
    private val JS_TS_LANGS = setOf("javascript", "typescript", "javascriptreact", "typescriptreact")
    private val C_LIKE_LANGS = setOf("c", "cpp", "csharp")
    private val MULTI_OUTLINE_LANGS = setOf(
        "javascript",
        "typescript",
        "javascriptreact",
        "typescriptreact",
        "go",
        "rust",
        "c",
        "cpp",
        "csharp",
        "kotlin",
    )

    private val NON_IMPORT_LANGS = setOf(
        "sql", "yaml", "toml", "markdown", "html", "xml", "svg", "vue", "svelte",
        "json", "jsonc", "css", "scss", "less", "plaintext", "dockerfile", "makefile",
        "shellscript", "powershell",
    )
    private val RE_FUNC_START = Regex("^(?:def |class |async def |@)")
    private val RE_CONTROL_FLOW_HEAD = Regex(
        "^(?:if|else(?:\\s+if)?|for(?:\\s+await)?|foreach|while|do|switch|match|select|try|catch|finally|with|using\\s*\\(|lock\\s*\\(|fixed\\s*\\(|checked|unchecked|synchronized\\s*\\(|defer|loop|return|throw|yield|case|default|new|await|delete|sizeof|typeof|nameof|decltype|when|repeat)\\b"
    )
    private val RE_RUST_ATTR_LINE = Regex("^\\s*#!?\\s*\\[[^\\]]*]\\s*$")
    private val RE_CSHARP_ATTR_LINE = Regex("^\\s*\\[[^\\]\\n]+]\\s*$")
    private val RE_PY_OUTLINE_HEAD = Regex("^\\s*((?:async\\s+)?def|class)\\s+([A-Za-z_]\\w*)")
    private val RE_JAVA_TYPE = Regex(
        "^(?:(?:public|protected|private|static|final|abstract|sealed|non-sealed|strictfp)\\s+)*(class|interface|enum|record|@interface)\\s+([A-Za-z_\$][\\w\$]*)"
    )
    private val RE_JAVA_COMPACT_CTOR = Regex("^(?:(?:public|protected|private|strictfp)\\s+)*([A-Z][\\w\$]*)\\s*\\{$")
    private val RE_JAVA_CTRL_PREFIX = Regex(
        "^(?:if|else|for|while|do|switch|case|default\\s*:|default\\s*->|try|catch|finally|synchronized\\s*$|return|throw|new|assert|yield|break|continue|package|import)\\b"
    )
    private val RE_JAVA_MODIFIER = Regex(
        "^(?:public|protected|private|static|final|abstract|synchronized|native|strictfp|default)\\b\\s*"
    )
    private val RE_JAVA_FIELD_MODIFIER = Regex(
        "^(?:public|protected|private|static|final|volatile|transient)\\b\\s*"
    )

    private const val RECENT_EDITS_TTL_MS = 120_000L
    private const val RECENT_EDITS_BUDGET = 300
    private const val NEIGHBOR_SUMMARY_CACHE_MAX = 64
    private const val NEIGHBOR_OUTLINE_MAX_DOCS = 3
    private const val NEIGHBOR_OUTLINE_BUDGET = 500
    private const val NEIGHBOR_SCAN_CAP = 12

    private data class CachedOutlineEntry(val text: String, val languageId: String, val outline: String)
    private data class CachedImportsEntry(val text: String, val languageId: String, val imports: String)

    internal data class NeighborCacheKey(
        val uri: String,
        val lang: String,
        val textLength: Int,
        val textHash: Int,
        val headHash: Int,
        val tailHash: Int,
    )

    internal val neighborSummaryCache: MutableMap<NeighborCacheKey, String> =
        object : LinkedHashMap<NeighborCacheKey, String>(NEIGHBOR_SUMMARY_CACHE_MAX + 1, 0.75f, true) {
            override fun removeEldestEntry(eldest: MutableMap.MutableEntry<NeighborCacheKey, String>?): Boolean =
                size > NEIGHBOR_SUMMARY_CACHE_MAX
        }
    private val outlineCacheLock = Any()
    private var lastDocOutlineUri: String = ""
    private var lastDocOutlineEntry: CachedOutlineEntry? = null
    private var lastDocImportsUri: String = ""
    private var lastDocImportsEntry: CachedImportsEntry? = null

    private fun normalizeLang(doc: DocumentSnapshot): String {
        val raw = doc.languageId.ifBlank { doc.fileName.substringAfterLast('.', "") }
        return DsConstants.normalizeLanguageId(raw)
    }

    private fun normalizeLangId(languageId: String): String =
        if (languageId.isBlank()) "" else DsConstants.normalizeLanguageId(languageId)

    private fun normalizeLineEndings(s: String): String =
        s.replace("\r\n", "\n").replace('\r', '\n')

    private fun docFileName(doc: DocumentSnapshot): String {
        if (doc.fileName.isNotBlank()) return doc.fileName
        val tail = doc.uri.substringAfterLast('/').substringAfterLast('\\').substringBefore('?')
        return tail.ifBlank { "untitled" }
    }

    private fun uriFileName(uri: String): String {
        val tail = uri.substringAfterLast('/').substringAfterLast('\\').substringBefore('?')
        return tail.ifBlank { "untitled" }
    }

    private fun compactParams(raw: String, maxLen: Int = 64): String {
        val clean = raw.replace(Regex("\\s+"), " ").trim()
        if (clean.length <= maxLen) return clean
        return if (maxLen >= 4) clean.substring(0, maxLen - 3).trimEnd() + "..." else "..."
    }

    private fun safeRawCaretOffset(doc: DocumentSnapshot, caretOffset: Int): Int {
        var safeOffset = caretOffset.coerceIn(0, doc.text.length)
        if (safeOffset in 1 until doc.text.length &&
            doc.text[safeOffset - 1] == '\r' &&
            doc.text[safeOffset] == '\n'
        ) {
            safeOffset--
        }
        return safeOffset
    }

    fun shouldSkip(doc: DocumentSnapshot, caretOffset: Int, opts: ContextOptions = ContextOptions()): Boolean {
        val safeOffset = safeRawCaretOffset(doc, caretOffset)
        val before = normalizeLineEndings(doc.text.substring(0, safeOffset))
        if (before.trim().isEmpty()) return true

        val caretPos = doc.positionAt(safeOffset)
        val curLine = doc.lineAt(caretPos.line)
        if (opts.maxLineLength > 0 && DsIgnoreFilter.isMinifiedLine(curLine, opts.maxLineLength)) {
            return true
        }
        if (opts.checkGitConflict && DsIgnoreFilter.isInsideGitConflict(doc.lines, caretPos.line)) {
            return true
        }

        if (opts.skipInString) {
            val lang = normalizeLang(doc)
            val st = CodeLexer.scanCodeBrackets(before, lang).endState
            if (
                st.quote != null ||
                st.templateBacktick ||
                st.inTextBlock ||
                st.inTripleSingle ||
                st.inRawStringDelim.isNotEmpty() ||
                st.inCsharpVerbatim
            ) {
                return true
            }
        }
        return false
    }

    // ── Imports 提取 ────────────────────────────────────────────────────────

    private class BlockState(var inBlockComment: Boolean = false)

    private fun consumeLeadingBlockComments(line: String, blockState: BlockState): String {
        var cur = line
        while (cur.isNotEmpty()) {
            if (blockState.inBlockComment) {
                val endIdx = cur.indexOf("*/")
                if (endIdx < 0) {
                    cur = ""
                    break
                }
                blockState.inBlockComment = false
                cur = cur.substring(endIdx + 2).trim()
                continue
            }
            if (cur.startsWith("/*")) {
                val endIdx = cur.indexOf("*/", 2)
                if (endIdx < 0) {
                    blockState.inBlockComment = true
                    cur = ""
                    break
                }
                cur = cur.substring(endIdx + 2).trim()
                continue
            }
            break
        }
        return cur
    }

    private fun stripInlineCommentsOutsideStrings(line: String): String {
        var quote = '\u0000'
        var out = line
        var i = 0
        while (i < out.length) {
            val c = out[i]
            if (quote != '\u0000') {
                if (c == '\\') {
                    i += 2
                    continue
                }
                if (c == quote) quote = '\u0000'
                i++
                continue
            }
            if (c == '"' || c == '\'' || c == '`') {
                quote = c
                i++
                continue
            }
            if (c == '/' && i + 1 < out.length && out[i + 1] == '/') {
                return out.substring(0, i).trimEnd()
            }
            if (c == '/' && i + 1 < out.length && out[i + 1] == '*') {
                val close = out.indexOf("*/", i + 2)
                if (close < 0) return out.substring(0, i).trimEnd()
                out = out.substring(0, i) + " " + out.substring(close + 2)
                continue
            }
            i++
        }
        return out
    }

    private fun extractJavaImports(lines: List<String>): String {
        val imports = ArrayList<String>()
        val maxLines = minOf(lines.size, 300)
        val blockState = BlockState()
        val rePackage = Regex("^package\\s+[\\w.]+\\s*;")
        val reImport = Regex("^import\\s+(?:static\\s+)?[\\w.\$*]+\\s*;")

        for (i in 0 until maxLines) {
            val line = consumeLeadingBlockComments(lines[i].trimEnd('\r').trim(), blockState)
            if (line.isEmpty() || line.startsWith("//")) continue
            if (rePackage.containsMatchIn(line)) continue
            val m = reImport.find(line)
            if (m != null) {
                imports.add(m.value)
                continue
            }
            break
        }
        return if (imports.isNotEmpty()) imports.joinToString("\n") + "\n\n" else ""
    }

    private fun extractKotlinImports(lines: List<String>): String {
        val imports = ArrayList<String>()
        val maxLines = minOf(lines.size, 300)
        val blockState = BlockState()
        val rePackage = Regex("^package\\s+[\\w.`]+\\s*;?")
        val reImport = Regex("^import\\s+[\\w.`*]+(?:\\s+as\\s+[A-Za-z_`][\\w`]*|\\s*\\.\\*)?\\s*;?")
        val reFileAnnotation = Regex("^@file:\\s*.*$")

        for (i in 0 until maxLines) {
            val line = consumeLeadingBlockComments(lines[i].trimEnd('\r').trim(), blockState)
            if (line.isEmpty() || line.startsWith("//") || reFileAnnotation.matches(line)) continue
            if (rePackage.matches(line)) continue
            val m = reImport.find(line)
            if (m != null) {
                imports.add(m.value)
                continue
            }
            break
        }
        return if (imports.isNotEmpty()) imports.joinToString("\n") + "\n\n" else ""
    }

    private fun extractJsTsImports(lines: List<String>): String {
        val imports = ArrayList<String>()
        val maxLines = minOf(lines.size, 150)
        val blockState = BlockState()
        var totalChars = 0

        val reUseDirective = Regex("^['\"]use\\s+[a-z]+['\"]\\s*;?$")
        val reImportStart = Regex("^import(?:\\s+type\\b|\\s*[\\{*'\"]|\\s+[A-Za-z_\$])")
        val reImportFrom = Regex("\\bfrom\\s+['\"][^'\"]+['\"]")
        val reImportBare = Regex("^import\\s+['\"][^'\"]+['\"]")
        val reImportEqReq = Regex("^import\\s+[A-Za-z_\$][\\w\$]*\\s*=\\s*require\\s*\\(")
        val reDeclBreak = Regex("^(?:export\\b|function\\b|class\\b|interface\\b|const\\b|let\\b|var\\b|type\\s+[A-Za-z_\$][\\w\$]*(?:<[^>]*>)?\\s*=)")
        val reReqConst = Regex("^(?:const|let|var)\\s+[\\w\${},\\s:*]+\\s*=\\s*require\\s*\\([^)]*\\)")
        val reReqDestructStart = Regex("^(?:const|let|var)\\s+\\{")
        val reReqDestructEnd = Regex("}\\s*=\\s*require\\s*\\([^)]*\\)")

        var i = 0
        while (i < maxLines && imports.size < 40 && totalChars < 2000) {
            val raw = lines[i].trimEnd('\r')
            var line = raw.trim()
            if (i == 0 && line.startsWith("#!")) {
                i++
                continue
            }
            line = consumeLeadingBlockComments(line, blockState)
            if (line.isEmpty() || line.startsWith("//") || reUseDirective.matches(line)) {
                i++
                continue
            }
            val code = stripInlineCommentsOutsideStrings(line).trim()
            if (code.isEmpty()) {
                i++
                continue
            }

            if (reImportStart.containsMatchIn(code) && !code.startsWith("import(") && !Regex("^import\\s*\\(").containsMatchIn(code) && !code.startsWith("import.meta")) {
                if (reImportFrom.containsMatchIn(code) || reImportBare.containsMatchIn(code) || reImportEqReq.containsMatchIn(code)) {
                    imports.add(line)
                    totalChars += line.length + 1
                    i++
                    continue
                }
                val block = mutableListOf(raw)
                var closed = false
                val endJ = minOf(lines.size, i + 30)
                for (j in (i + 1) until endJ) {
                    val nextRaw = lines[j].trimEnd('\r')
                    val nextCode = stripInlineCommentsOutsideStrings(nextRaw.trim()).trim()
                    if (reDeclBreak.containsMatchIn(nextCode)) break
                    block.add(nextRaw)
                    if (reImportFrom.containsMatchIn(nextCode)) {
                        closed = true
                        i = j
                        break
                    }
                }
                if (!closed) break
                val joined = block.joinToString("\n")
                imports.add(joined)
                totalChars += joined.length + 1
                i++
                continue
            }

            if (reReqConst.containsMatchIn(code)) {
                imports.add(line)
                totalChars += line.length + 1
                i++
                continue
            }

            if (reReqDestructStart.containsMatchIn(code) && !code.contains('}')) {
                val block = mutableListOf(raw)
                var isReq = false
                val endJ = minOf(lines.size, i + 20)
                for (j in (i + 1) until endJ) {
                    val nextRaw = lines[j].trimEnd('\r')
                    val nextCode = stripInlineCommentsOutsideStrings(nextRaw.trim()).trim()
                    block.add(nextRaw)
                    if (nextCode.contains('}')) {
                        if (reReqDestructEnd.containsMatchIn(nextCode)) {
                            isReq = true
                            i = j
                        }
                        break
                    }
                }
                if (!isReq) break
                val joined = block.joinToString("\n")
                imports.add(joined)
                totalChars += joined.length + 1
                i++
                continue
            }

            break
        }
        return if (imports.isNotEmpty()) imports.joinToString("\n") + "\n\n" else ""
    }

    private fun extractGoImports(lines: List<String>): String {
        val imports = ArrayList<String>()
        val maxLines = minOf(lines.size, 150)
        val blockState = BlockState()
        var totalChars = 0

        val rePkg = Regex("^package\\s+[A-Za-z_]\\w*\\b")
        val reSingleImport = Regex("^import\\s+(?:(?:[A-Za-z_]\\w*|\\.|_)\\s+)?\"[^\"]+\"")
        val reInlineParenImport = Regex("^import\\s*\\([^)]*\\)\\s*;?$")
        val reBlockImportStart = Regex("^import\\s*\\(\\s*$")
        val reDeclBreak = Regex("^(?:func|type|var|const|package)\\b")

        var i = 0
        while (i < maxLines && imports.size < 40 && totalChars < 2000) {
            val raw = lines[i].trimEnd('\r')
            val line = consumeLeadingBlockComments(raw.trim(), blockState)
            if (line.isEmpty() || line.startsWith("//")) {
                i++
                continue
            }
            val code = stripInlineCommentsOutsideStrings(line).trim()
            if (code.isEmpty()) {
                i++
                continue
            }
            if (rePkg.containsMatchIn(code)) {
                i++
                continue
            }
            if (reSingleImport.containsMatchIn(code) || reInlineParenImport.matches(code)) {
                imports.add(line)
                totalChars += line.length + 1
                i++
                continue
            }
            if (reBlockImportStart.matches(code)) {
                val block = mutableListOf(raw)
                var closed = false
                val endJ = minOf(lines.size, i + 60)
                for (j in (i + 1) until endJ) {
                    val nextRaw = lines[j].trimEnd('\r')
                    val nextCode = stripInlineCommentsOutsideStrings(nextRaw.trim()).trim()
                    if (reDeclBreak.containsMatchIn(nextCode)) break
                    block.add(nextRaw)
                    if (nextCode == ")" || nextCode.endsWith(")")) {
                        closed = true
                        i = j
                        break
                    }
                }
                if (!closed) break
                val joined = block.joinToString("\n")
                imports.add(joined)
                totalChars += joined.length + 1
                i++
                continue
            }
            break
        }
        return if (imports.isNotEmpty()) imports.joinToString("\n") + "\n\n" else ""
    }

    private fun extractRustImports(lines: List<String>): String {
        val imports = ArrayList<String>()
        val maxLines = minOf(lines.size, 150)
        val blockState = BlockState()
        var totalChars = 0

        val reMod = Regex("^(?:pub(?:\\s*\\([^)]*\\))?\\s+)?mod\\s+[A-Za-z_]\\w*\\s*;$")
        val reUseStart = Regex("^(?:(?:pub(?:\\s*\\([^)]*\\))?\\s+)?use\\s+|extern\\s+crate\\s+)")
        val reDeclBreak = Regex("^(?:pub\\s+)?(?:fn|struct|enum|trait|impl|type|const|static|macro_rules!)\\b")

        var i = 0
        while (i < maxLines && imports.size < 40 && totalChars < 2000) {
            val raw = lines[i].trimEnd('\r')
            val line = consumeLeadingBlockComments(raw.trim(), blockState)
            if (line.isEmpty() || line.startsWith("//") || RE_RUST_ATTR_LINE.matches(line)) {
                i++
                continue
            }
            val code = stripInlineCommentsOutsideStrings(line).trim()
            if (code.isEmpty()) {
                i++
                continue
            }
            if (reMod.matches(code)) {
                i++
                continue
            }
            if (reUseStart.containsMatchIn(code)) {
                if (code.endsWith(";")) {
                    imports.add(line)
                    totalChars += line.length + 1
                    i++
                    continue
                }
                val block = mutableListOf(raw)
                var closed = false
                val endJ = minOf(lines.size, i + 25)
                for (j in (i + 1) until endJ) {
                    val nextRaw = lines[j].trimEnd('\r')
                    val nextCode = stripInlineCommentsOutsideStrings(nextRaw.trim()).trim()
                    if (reDeclBreak.containsMatchIn(nextCode)) break
                    block.add(nextRaw)
                    if (nextCode.endsWith(";")) {
                        closed = true
                        i = j
                        break
                    }
                }
                if (!closed) break
                val joined = block.joinToString("\n")
                imports.add(joined)
                totalChars += joined.length + 1
                i++
                continue
            }
            break
        }
        return if (imports.isNotEmpty()) imports.joinToString("\n") + "\n\n" else ""
    }

    private fun extractCLikeImports(lines: List<String>, languageId: String): String {
        val imports = ArrayList<String>()
        val maxLines = minOf(lines.size, 150)
        val blockState = BlockState()
        val isCsharp = languageId == "csharp"
        var totalChars = 0

        val reCsDirective = Regex("^#\\s*(?:region|endregion|nullable|pragma|if|elif|else|endif|define|undef)\\b")
        val reCsUsing = Regex("^(?:global\\s+)?using\\s+(?:static\\s+)?(?:[A-Za-z_]\\w*\\s*=\\s*)?[A-Za-z_][\\w.]*\\s*;")
        val reCsNs = Regex("^namespace\\s+[A-Za-z_][\\w.]*\\s*(?:\\{|;|$)")
        val reInclude = Regex("^#\\s*include\\s*(?:<[^>]+>|\"[^\"]+\")")
        val reCppUsing = Regex("^using\\s+(?:namespace\\s+)?[A-Za-z_][\\w:]*\\s*;")
        val reCppPragma = Regex("^#\\s*(?:pragma|ifndef|ifdef|if|elif|else|endif)\\b")
        val reCppDefine = Regex("^#\\s*define\\b")

        var i = 0
        while (i < maxLines && imports.size < 40 && totalChars < 2000) {
            val line = consumeLeadingBlockComments(lines[i].trimEnd('\r').trim(), blockState)
            if (line.isEmpty() || line.startsWith("//")) {
                i++
                continue
            }
            val code = stripInlineCommentsOutsideStrings(line).trim()
            if (code.isEmpty()) {
                i++
                continue
            }
            if (isCsharp) {
                if (reCsDirective.containsMatchIn(code)) {
                    i++
                    continue
                }
                if (reCsUsing.containsMatchIn(code)) {
                    imports.add(line)
                    totalChars += line.length + 1
                    i++
                    continue
                }
                if (imports.isEmpty() && reCsNs.containsMatchIn(code)) {
                    i++
                    continue
                }
                break
            }
            if (reInclude.containsMatchIn(code)) {
                imports.add(line)
                totalChars += line.length + 1
                i++
                continue
            }
            if (languageId == "cpp" && reCppUsing.containsMatchIn(code)) {
                imports.add(line)
                totalChars += line.length + 1
                i++
                continue
            }
            if (reCppPragma.containsMatchIn(code)) {
                i++
                continue
            }
            if (imports.isEmpty() && reCppDefine.containsMatchIn(code)) {
                i++
                continue
            }
            break
        }
        return if (imports.isNotEmpty()) imports.joinToString("\n") + "\n\n" else ""
    }

    private fun extractPythonImports(lines: List<String>, languageId: String): String {
        val imports = ArrayList<String>()
        val maxLines = minOf(lines.size, 60)
        var i = 0
        while (i < maxLines) {
            val raw = lines[i].trimEnd('\r')
            val line = raw.trim()
            if (line.startsWith("import ") || (languageId == "python" && line.startsWith("from "))) {
                if (languageId == "python" && line.endsWith("(")) {
                    val block = mutableListOf(raw)
                    var closed = false
                    val endJ = minOf(lines.size, i + 25)
                    for (j in (i + 1) until endJ) {
                        val nextRaw = lines[j].trimEnd('\r')
                        block.add(nextRaw)
                        if (nextRaw.contains(')')) {
                            closed = true
                            i = j
                            break
                        }
                    }
                    imports.add(if (closed) block.joinToString("\n") else line)
                    i++
                    continue
                }
                imports.add(line)
            } else if (imports.isNotEmpty() && line.isEmpty()) {
                i++
                continue
            } else if (imports.isNotEmpty() && !line.startsWith("#")) {
                break
            }
            i++
        }
        return if (imports.isNotEmpty()) imports.joinToString("\n") + "\n\n" else ""
    }

    fun extractImportsFast(text: String, languageId: String): String {
        val lang = normalizeLangId(languageId)
        val lines = normalizeLineEndings(text).split('\n')
        return when {
            lang == "java" -> extractJavaImports(lines)
            lang == "kotlin" -> extractKotlinImports(lines)
            lang in JS_TS_LANGS -> extractJsTsImports(lines)
            lang == "go" -> extractGoImports(lines)
            lang == "rust" -> extractRustImports(lines)
            lang in C_LIKE_LANGS -> extractCLikeImports(lines, lang)
            lang in NON_IMPORT_LANGS -> ""
            else -> extractPythonImports(lines, lang)
        }
    }

    private fun getCachedImports(uri: String, text: String, languageId: String): String {
        synchronized(outlineCacheLock) {
            val cached = lastDocImportsEntry
            if (uri.isNotEmpty() && uri == lastDocImportsUri && cached != null && cached.languageId == languageId && cached.text == text) {
                return cached.imports
            }
        }
        val computed = extractImportsFast(text, languageId)
        synchronized(outlineCacheLock) {
            lastDocImportsUri = uri
            lastDocImportsEntry = CachedImportsEntry(text, languageId, computed)
        }
        return computed
    }

    // ── Java 词法/声明解析辅助 ────────────────────────────────────────────

    private data class JavaBraceState(var inBlockComment: Boolean = false, var inTextBlock: Boolean = false)
    private data class JavaBraceLineResult(val code: String, val openBraces: Int, val closeBraces: Int) {
        val braceDelta: Int get() = openBraces - closeBraces
    }

    private fun scanJavaLineBraces(line: String, state: JavaBraceState? = null): JavaBraceLineResult {
        var inBlock = state?.inBlockComment ?: false
        var inTb = state?.inTextBlock ?: false
        var openBraces = 0
        var closeBraces = 0
        val code = StringBuilder(line.length)
        val n = line.length
        var i = 0
        while (i < n) {
            val c = line[i]
            if (inBlock) {
                if (c == '*' && i + 1 < n && line[i + 1] == '/') {
                    inBlock = false
                    i += 2
                } else {
                    i++
                }
                continue
            }
            if (inTb) {
                if (c == '\\') {
                    i += 2
                    continue
                }
                if (c == '"' && line.startsWith("\"\"\"", i)) {
                    inTb = false
                    i += 3
                    continue
                }
                i++
                continue
            }
            if (c == '/' && i + 1 < n && line[i + 1] == '/') break
            if (c == '/' && i + 1 < n && line[i + 1] == '*') {
                inBlock = true
                i += 2
                continue
            }
            if (c == '"' && line.startsWith("\"\"\"", i)) {
                inTb = true
                i += 3
                continue
            }
            if (c == '"') {
                i++
                while (i < n && line[i] != '"') {
                    if (line[i] == '\\') {
                        i += 2
                        continue
                    }
                    i++
                }
                if (i < n && line[i] == '"') i++
                continue
            }
            if (c == '\'') {
                i++
                while (i < n && line[i] != '\'') {
                    if (line[i] == '\\') {
                        i += 2
                        continue
                    }
                    i++
                }
                if (i < n && line[i] == '\'') i++
                continue
            }
            if (c == '{') openBraces++
            else if (c == '}') closeBraces++
            code.append(c)
            i++
        }
        if (state != null) {
            state.inBlockComment = inBlock
            state.inTextBlock = inTb
        }
        return JavaBraceLineResult(code.toString(), openBraces, closeBraces)
    }

    private fun isInsideJavaTextBlock(languageId: String, beforeText: String): Boolean {
        if (languageId != "java") return false
        val state = JavaBraceState()
        for (rawLine in beforeText.split('\n')) {
            scanJavaLineBraces(rawLine.trimEnd('\r'), state)
        }
        return state.inTextBlock
    }

    private fun stripLeadingJavaAnnotations(s: String): String {
        var cur = s.trimStart()
        val reAnnName = Regex("^@[A-Za-z_]\\w*(?:\\.[A-Za-z_]\\w*)*")
        while (cur.startsWith("@")) {
            val m = reAnnName.find(cur) ?: break
            if (m.value == "@interface") break
            var i = m.value.length
            while (i < cur.length && cur[i].isWhitespace()) i++
            if (i < cur.length && cur[i] == '(') {
                var depth = 0
                var quote = '\u0000'
                while (i < cur.length) {
                    val ch = cur[i]
                    if (quote != '\u0000') {
                        if (ch == '\\') {
                            i += 2
                            continue
                        }
                        if (ch == quote) quote = '\u0000'
                    } else {
                        if (ch == '"' || ch == '\'') quote = ch
                        else if (ch == '(') depth++
                        else if (ch == ')') {
                            depth--
                            i++
                            if (depth == 0) break
                            continue
                        }
                    }
                    i++
                }
                if (depth != 0) break
            }
            cur = cur.substring(i).trimStart()
        }
        return cur
    }

    private fun findJavaTopLevelParen(s: String): Int {
        var angle = 0
        for (i in s.indices) {
            when (val c = s[i]) {
                '<' -> angle++
                '>' -> if (angle > 0) angle--
                '(' -> if (angle == 0) return i
            }
        }
        return -1
    }

    private fun findMatchingParen(s: String, openIdx: Int): Int {
        var depth = 0
        var quote = '\u0000'
        var i = openIdx
        while (i < s.length) {
            val c = s[i]
            if (quote != '\u0000') {
                if (c == '\\') {
                    i += 2
                    continue
                }
                if (c == quote) quote = '\u0000'
            } else {
                when (c) {
                    '"', '\'' -> quote = c
                    '(' -> depth++
                    ')' -> {
                        depth--
                        if (depth == 0) return i
                    }
                }
            }
            i++
        }
        return -1
    }

    private fun hasTopLevelComma(s: String): Boolean {
        var angle = 0
        for (c in s) {
            when (c) {
                '<' -> angle++
                '>' -> if (angle > 0) angle--
                ',' -> if (angle == 0) return true
            }
        }
        return false
    }

    private fun splitJavaReturnAndName(sigTail: String): Pair<String, String> {
        var angle = 0
        var lastSpace = -1
        for (i in sigTail.indices) {
            val c = sigTail[i]
            when {
                c == '<' -> angle++
                c == '>' && angle > 0 -> angle--
                c.isWhitespace() && angle == 0 -> lastSpace = i
            }
        }
        if (lastSpace < 0) return "" to sigTail
        return sigTail.substring(0, lastSpace).trim() to sigTail.substring(lastSpace + 1).trim()
    }

    private data class JavaDeclHeader(
        val kind: String,
        val opensBlock: Boolean,
        val endsSemi: Boolean,
        val scope: String,
        val outline: String,
    )

    private fun parseJavaDeclHeader(headerText: String): JavaDeclHeader? {
        val raw = headerText.trim()
        if (raw.isEmpty()) return null
        val cleaned = stripLeadingJavaAnnotations(raw)
        if (cleaned.isEmpty()) return null
        val opensBlock = scanJavaLineBraces(cleaned).braceDelta > 0

        val tm = RE_JAVA_TYPE.find(cleaned)
        if (tm != null) {
            if (!cleaned.contains('{')) return null
            val scope = raw.replace(Regex("\\s*\\{[\\s\\S]*$"), "").trim()
            var outline = "${tm.groupValues[1]} ${tm.groupValues[2]}"
            if (tm.groupValues[1] == "record") {
                val braceIdx = cleaned.indexOf('{')
                val recParenIdx = findJavaTopLevelParen(cleaned)
                if (recParenIdx in 1 until braceIdx) {
                    val recCloseIdx = findMatchingParen(cleaned, recParenIdx)
                    if (recCloseIdx in (recParenIdx + 1)..braceIdx) {
                        val recParams = compactParams(cleaned.substring(recParenIdx + 1, recCloseIdx), 64)
                        outline += "($recParams)"
                    }
                }
            }
            return JavaDeclHeader("type", opensBlock, false, scope, outline)
        }

        val cm = RE_JAVA_COMPACT_CTOR.find(cleaned)
        if (cm != null && !RE_JAVA_CTRL_PREFIX.containsMatchIn(cm.groupValues[1])) {
            val scope = raw.replace(Regex("\\s*\\{[\\s\\S]*$"), "").trim()
            return JavaDeclHeader("ctor", true, false, scope, cm.groupValues[1])
        }

        val parenIdx = findJavaTopLevelParen(cleaned)
        if (parenIdx <= 0) return null
        val beforeParen = cleaned.substring(0, parenIdx).trim()
        if (beforeParen.isEmpty() || RE_JAVA_CTRL_PREFIX.containsMatchIn(beforeParen) ||
            beforeParen.contains('=') || beforeParen.contains(';') || beforeParen.contains("->")
        ) {
            return null
        }
        val closeIdx = findMatchingParen(cleaned, parenIdx)
        if (closeIdx < 0) return null
        val afterParen = cleaned.substring(closeIdx + 1).trim()
        val endsSemi = afterParen == ";"
        if (!endsSemi && !Regex("^(?:throws\\s+[\\w\$.<>,\\s\\[\\]?&]+)?\\{").containsMatchIn(afterParen)) {
            return null
        }

        var rest = beforeParen
        while (true) {
            val mm = RE_JAVA_MODIFIER.find(rest)
            if (mm != null) {
                rest = rest.substring(mm.value.length).trimStart()
                continue
            }
            if (rest.startsWith("<")) {
                var angle = 0
                var i = 0
                while (i < rest.length) {
                    if (rest[i] == '<') angle++
                    else if (rest[i] == '>') {
                        angle--
                        if (angle == 0) {
                            i++
                            break
                        }
                    }
                    i++
                }
                if (angle != 0) return null
                rest = rest.substring(i).trimStart()
                continue
            }
            break
        }
        if (rest.isEmpty() || RE_JAVA_CTRL_PREFIX.containsMatchIn(rest)) return null

        val (ret, name) = splitJavaReturnAndName(rest)
        if (!Regex("^[A-Za-z_\$][\\w\$]*$").matches(name)) return null
        if (ret.isEmpty()) {
            if (endsSemi || !Regex("^[A-Z][\\w\$]*$").matches(name)) return null
        } else if (Regex("\\b(?:return|throw|new|else|case|yield)\\b").containsMatchIn(ret)) {
            return null
        }

        val paramsCompact = compactParams(cleaned.substring(parenIdx + 1, closeIdx), 64)
        val outline = if (ret.isNotEmpty()) "$ret $name($paramsCompact)" else "$name($paramsCompact)"
        val scope = raw.replace(Regex("\\s*\\{[\\s\\S]*$"), "").trim()
        return JavaDeclHeader(if (ret.isNotEmpty()) "method" else "ctor", opensBlock, endsSemi, scope, outline)
    }

    private fun parseJavaFieldDecl(line: String): String? {
        var clean = stripLeadingJavaAnnotations(line.trim())
        if (!clean.endsWith(";")) return null
        if (RE_JAVA_CTRL_PREFIX.containsMatchIn(clean) || clean.contains("->")) return null
        clean = clean.dropLast(1).trim()
        val eqIdx = clean.indexOf('=')
        val lhs = (if (eqIdx >= 0) clean.substring(0, eqIdx) else clean).trim()
        if (lhs.isEmpty() || lhs.contains('(') || hasTopLevelComma(lhs)) return null
        var rest = lhs
        while (true) {
            val mm = RE_JAVA_FIELD_MODIFIER.find(rest) ?: break
            rest = rest.substring(mm.value.length).trimStart()
        }
        val (typePart, name) = splitJavaReturnAndName(rest)
        if (typePart.isEmpty() || !Regex("^[A-Za-z_\$][\\w\$]*$").matches(name)) return null
        if (Regex("\\b(?:return|throw|new|else|case|yield)\\b").containsMatchIn(typePart)) return null
        return "$typePart $name"
    }

    // ── 多语言词法行扫描 & 声明头解析 ─────────────────────────────────────

    private class CodeScanState(
        var blockDepth: Int = 0,
        var inBacktick: Boolean = false,
        var inTripleRaw: Boolean = false,
        var rawCloseDelim: String = "",
        var inCsharpVerbatim: Boolean = false,
        val templateBraceStack: MutableList<Int> = mutableListOf(),
        val lastTokens: MutableList<String> = mutableListOf(),
    ) {
        fun copy(): CodeScanState = CodeScanState(
            blockDepth = blockDepth,
            inBacktick = inBacktick,
            inTripleRaw = inTripleRaw,
            rawCloseDelim = rawCloseDelim,
            inCsharpVerbatim = inCsharpVerbatim,
            templateBraceStack = templateBraceStack.toMutableList(),
            lastTokens = lastTokens.toMutableList(),
        )
    }

    private data class CodeLineScan(
        val code: String,
        val openBraces: Int,
        val closeBraces: Int,
        val wasInBlock: Boolean,
    )

    private fun scanCodeLine(line: String, scanState: CodeScanState, languageId: String): CodeLineScan {
        val lang = languageId.lowercase()
        val isJsTs = lang in JS_TS_LANGS
        val isGo = lang == "go"
        val isRust = lang == "rust"
        val isCpp = lang == "c" || lang == "cpp"
        val isCsharp = lang == "csharp"
        val isKotlin = lang == "kotlin"

        val wasInBlock =
            scanState.blockDepth > 0 ||
                scanState.inBacktick ||
                scanState.inTripleRaw ||
                scanState.rawCloseDelim.isNotEmpty() ||
                scanState.inCsharpVerbatim

        var openBraces = 0
        var closeBraces = 0
        val code = StringBuilder(line.length)
        var lineHasNonWsBefore = false
        val n = line.length

        fun pushTok(tok: String) {
            scanState.lastTokens.add(tok)
            if (scanState.lastTokens.size > 2) scanState.lastTokens.removeAt(0)
        }

        fun isIdentChar(ch: Char): Boolean =
            ch in 'A'..'Z' || ch in 'a'..'z' || ch in '0'..'9' || ch == '_' || ch == '$'

        var i = 0
        while (i < n) {
            val c = line[i]

            if (scanState.blockDepth > 0) {
                if ((isRust || isKotlin) && c == '/' && i + 1 < n && line[i + 1] == '*') {
                    scanState.blockDepth++
                    i += 2
                    continue
                }
                if (c == '*' && i + 1 < n && line[i + 1] == '/') {
                    scanState.blockDepth--
                    if (scanState.blockDepth == 0) code.append(' ')
                    i += 2
                    continue
                }
                i++
                continue
            }

            if (scanState.inTripleRaw) {
                if (line.startsWith("\"\"\"", i)) {
                    scanState.inTripleRaw = false
                    lineHasNonWsBefore = true
                    pushTok("\"\"\"")
                    i += 3
                    continue
                }
                i++
                continue
            }

            if (scanState.rawCloseDelim.isNotEmpty()) {
                if (line.startsWith(scanState.rawCloseDelim, i)) {
                    i += scanState.rawCloseDelim.length
                    scanState.rawCloseDelim = ""
                    lineHasNonWsBefore = true
                    pushTok("\"\"")
                    continue
                }
                i++
                continue
            }

            if (scanState.inCsharpVerbatim) {
                if (c == '"') {
                    if (i + 1 < n && line[i + 1] == '"') {
                        i += 2
                        continue
                    }
                    scanState.inCsharpVerbatim = false
                    lineHasNonWsBefore = true
                    pushTok("\"\"")
                }
                i++
                continue
            }

            if (scanState.inBacktick) {
                if (isJsTs) {
                    if (c == '\\') {
                        i += 2
                        continue
                    }
                    if (c == '$' && i + 1 < n && line[i + 1] == '{') {
                        scanState.inBacktick = false
                        scanState.templateBraceStack.add(0)
                        lineHasNonWsBefore = true
                        pushTok("\${")
                        i += 2
                        continue
                    }
                }
                if (c == '`') {
                    scanState.inBacktick = false
                    lineHasNonWsBefore = true
                    pushTok("`")
                }
                i++
                continue
            }

            if (c == ' ' || c == '\t') {
                code.append(c)
                i++
                continue
            }

            if (c == '/' && i + 1 < n && line[i + 1] == '/') break
            if (c == '/' && i + 1 < n && line[i + 1] == '*') {
                scanState.blockDepth = 1
                i += 2
                continue
            }

            if (isJsTs && c == '/' &&
                (i + 1 >= n || (line[i + 1] != '/' && line[i + 1] != '*')) &&
                (i == 0 || line[i - 1] != '<') &&
                scanState.lastTokens.lastOrNull() != "<" &&
                CodeLexer.canStartJsRegex(scanState.lastTokens, lineHasNonWsBefore)
            ) {
                val regexEnd = CodeLexer.scanJsRegexLiteral(line, i)
                if (regexEnd > i) {
                    code.append(" /re/")
                    lineHasNonWsBefore = true
                    pushTok(line.substring(i, regexEnd))
                    i = regexEnd
                    continue
                }
            }

            if (isKotlin && line.startsWith("\"\"\"", i)) {
                scanState.inTripleRaw = true
                code.append(" \"\"")
                lineHasNonWsBefore = true
                i += 3
                continue
            }

            if (isRust &&
                (c == 'r' || ((c == 'b' || c == 'c') && i + 1 < n && line[i + 1] == 'r')) &&
                (i == 0 || !isIdentChar(line[i - 1]))
            ) {
                var j = if (c == 'r') i + 1 else i + 2
                var hashes = 0
                while (j < n && line[j] == '#') {
                    hashes++
                    j++
                }
                if (j < n && line[j] == '"') {
                    scanState.rawCloseDelim = "\"" + "#".repeat(hashes)
                    code.append(" \"\"")
                    lineHasNonWsBefore = true
                    i = j + 1
                    continue
                }
            }

            if (isCpp && c == 'R' && i + 1 < n && line[i + 1] == '"' && (i == 0 || !isIdentChar(line[i - 1]))) {
                val slice = line.substring(i, minOf(n, i + 32))
                val m = Regex("^R\"([^()\\s\\\\]{0,16})\\(").find(slice)
                if (m != null) {
                    scanState.rawCloseDelim = ")" + m.groupValues[1] + "\""
                    code.append(" \"\"")
                    lineHasNonWsBefore = true
                    i += m.value.length
                    continue
                }
            }

            if (isCsharp &&
                ((c == '@' && i + 1 < n && line[i + 1] == '"') ||
                    ((c == '$' || c == '@') && i + 2 < n && (line[i + 1] == '@' || line[i + 1] == '$') && line[i + 2] == '"'))
            ) {
                scanState.inCsharpVerbatim = true
                code.append(" \"\"")
                lineHasNonWsBefore = true
                i += if (c == '@' && line[i + 1] == '"') 2 else 3
                continue
            }

            if ((isJsTs || isGo) && c == '`') {
                val start = i
                if (isGo) {
                    val end = line.indexOf('`', i + 1)
                    if (end >= 0) {
                        code.append(line, start, end + 1)
                        lineHasNonWsBefore = true
                        pushTok("`")
                        i = end + 1
                        continue
                    }
                }
                scanState.inBacktick = true
                lineHasNonWsBefore = true
                i++
                continue
            }

            if (c == '"' || c == '\'') {
                if (c == '\'' && isCpp && i > 0 && line[i - 1].isDigit() &&
                    i + 1 < n && line[i + 1] in "0123456789abcdefABCDEFxXbB"
                ) {
                    code.append(c)
                    i++
                    continue
                }
                if (c == '\'' && isRust) {
                    val isChar = (i + 1 < n && line[i + 1] == '\\') ||
                        (i + 2 < n && line[i + 2] == '\'' && line[i + 1] != '\'')
                    if (!isChar) {
                        var j = i + 1
                        while (j < n && isIdentChar(line[j])) j++
                        val tok = line.substring(i, j)
                        code.append(tok)
                        lineHasNonWsBefore = true
                        pushTok(tok)
                        i = j
                        continue
                    }
                }
                val start = i
                val q = c
                i++
                while (i < n && line[i] != q) {
                    if (line[i] == '\\') {
                        i += 2
                        continue
                    }
                    i++
                }
                if (i < n && line[i] == q) i++
                i = minOf(i, n)
                code.append(line, start, i)
                lineHasNonWsBefore = true
                pushTok("$q$q")
                continue
            }

            if (isIdentChar(c)) {
                val start = i
                i++
                while (i < n && isIdentChar(line[i])) i++
                val tok = line.substring(start, i)
                code.append(tok)
                lineHasNonWsBefore = true
                pushTok(tok)
                continue
            }

            if (c == '{') {
                if (isJsTs && scanState.templateBraceStack.isNotEmpty()) {
                    val topIdx = scanState.templateBraceStack.lastIndex
                    scanState.templateBraceStack[topIdx]++
                    i++
                    continue
                }
                openBraces++
                code.append(c)
                lineHasNonWsBefore = true
                pushTok("{")
                i++
                continue
            }

            if (c == '}') {
                if (isJsTs && scanState.templateBraceStack.isNotEmpty()) {
                    val topIdx = scanState.templateBraceStack.lastIndex
                    if (scanState.templateBraceStack[topIdx] == 0) {
                        scanState.templateBraceStack.removeAt(topIdx)
                        scanState.inBacktick = true
                        i++
                        continue
                    }
                    scanState.templateBraceStack[topIdx]--
                    i++
                    continue
                }
                closeBraces++
                code.append(c)
                lineHasNonWsBefore = true
                pushTok("}")
                i++
                continue
            }

            code.append(c)
            lineHasNonWsBefore = true
            pushTok(c.toString())
            i++
        }

        return CodeLineScan(code.toString(), openBraces, closeBraces, wasInBlock)
    }

    private fun stripLeadingDecorators(s: String, languageId: String): String {
        var cur = s.trimStart()
        val reAtName = Regex("^@[A-Za-z_]\\w*(?:\\.[A-Za-z_]\\w*)*")
        while (cur.isNotEmpty()) {
            if (cur.startsWith("@")) {
                val m = reAtName.find(cur) ?: break
                if (m.value == "@interface") break
                var i = m.value.length
                while (i < cur.length && cur[i].isWhitespace()) i++
                if (i < cur.length && cur[i] == '(') {
                    val close = findMatchingParen(cur, i)
                    if (close < 0) break
                    i = close + 1
                }
                cur = cur.substring(i).trimStart()
                continue
            }
            if ((languageId == "rust" && cur.startsWith("#[")) || (languageId == "csharp" && cur.startsWith("["))) {
                val close = cur.indexOf(']')
                if (close < 0) break
                cur = cur.substring(close + 1).trimStart()
                continue
            }
            break
        }
        return cur
    }

    private data class BraceScopeHeader(val kind: String, val scope: String)

    private fun parseBraceScopeHeader(headerText: String, languageId: String): BraceScopeHeader? {
        val lang = languageId.lowercase()
        val scan = scanCodeLine(headerText, CodeScanState(), lang)
        if (scan.openBraces <= scan.closeBraces) return null

        val lastBrace = scan.code.lastIndexOf('{')
        if (lastBrace < 0) return null
        val rawHead = stripLeadingDecorators(
            scan.code.substring(0, lastBrace).replace(Regex("^(?:\\s*})+"), ""),
            lang
        )
        val head = rawHead.replace(Regex("\\s+"), " ").trim()
        if (head.isEmpty()) return null
        if (RE_CONTROL_FLOW_HEAD.containsMatchIn(head) || Regex("^(?:unsafe|async(?:\\s+move)?)$").matches(head)) {
            return null
        }

        fun compactScope(s: String): String = if (s.length > 100) s.substring(0, 97) + "..." else s

        if (lang == "kotlin") {
            val reKtType = Regex(
                "^(?:(?:public|private|protected|internal|open|final|abstract|sealed|data|inner|value|enum|annotation|expect|actual)\\s+)*(?:class|interface|object|companion\\s+object)\\b"
            )
            val reKtFun = Regex(
                "^(?:(?:public|private|protected|internal|open|final|abstract|override|suspend|inline|noinline|crossinline|tailrec|operator|infix|external|expect|actual)\\s+)*fun\\b"
            )
            if (reKtType.containsMatchIn(head)) return BraceScopeHeader("type", compactScope(head))
            if (reKtFun.containsMatchIn(head)) return BraceScopeHeader("func", compactScope(head))
        }

        val reTypeHead = Regex(
            "^(?:(?:export\\s+(?:default\\s+)?)?(?:declare\\s+)?(?:abstract\\s+)?(?:class|interface|enum|namespace|module)|type\\s+[A-Za-z_]\\w*(?:\\[[^\\]]*])?\\s+(?:struct|interface)|(?:pub(?:\\s*\\([^)]*\\))?\\s+)?(?:unsafe\\s+)?(?:struct|enum|trait|impl|mod)|(?:template\\s*<[^>]*>\\s*)?(?:(?:public|private|protected|internal|static|sealed|abstract|partial|readonly|ref|unsafe|new|export)\\s+)*(?:class|struct|interface|enum|record|namespace|union))\\b"
        )
        if (reTypeHead.containsMatchIn(head)) {
            return BraceScopeHeader("type", compactScope(head))
        }

        val reFuncKw = Regex(
            "^(?:(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?function|func|(?:pub(?:\\s*\\([^)]*\\))?\\s+)?(?:default\\s+)?(?:const\\s+)?(?:async\\s+)?(?:unsafe\\s+)?(?:extern\\s+(?:\"[^\"]*\"\\s+)?)?fn)\\b"
        )
        if (reFuncKw.containsMatchIn(head)) {
            return BraceScopeHeader("func", compactScope(head))
        }

        if (lang in JS_TS_LANGS && head.endsWith("=>")) {
            return BraceScopeHeader("func", compactScope(head))
        }

        val parenIdx = findJavaTopLevelParen(head)
        if (parenIdx <= 0) return null
        val beforeParen = head.substring(0, parenIdx).trim()
        if (beforeParen.isEmpty() ||
            RE_CONTROL_FLOW_HEAD.containsMatchIn(beforeParen) ||
            Regex("[=;,+\\-*/&|!?]$").containsMatchIn(beforeParen) ||
            beforeParen.contains('=') ||
            beforeParen.contains('{') ||
            beforeParen.contains('}')
        ) {
            return null
        }
        val closeIdx = findMatchingParen(head, parenIdx)
        if (closeIdx < 0) return null
        val afterParen = head.substring(closeIdx + 1).trim()
        if (afterParen.isNotEmpty() &&
            !Regex("^(?::\\s*[^=]+|->\\s*.+|const\\b|volatile\\b|override\\b|final\\b|noexcept(?:\\([^)]*\\))?|throws\\b.*|where\\b.*)$")
                .matches(afterParen)
        ) {
            return null
        }
        if (Regex("^(?:case|return|throw|new|await|typeof|sizeof)\\b").containsMatchIn(beforeParen)) return null
        return BraceScopeHeader("func", compactScope(head))
    }

    // ── 作用域链 ────────────────────────────────────────────────────────────

    fun findScopeChain(text: String, languageId: String, caretOffset: Int): List<String> {
        val lang = normalizeLangId(languageId)
        val norm = normalizeLineEndings(text)
        val safeOff = caretOffset.coerceIn(0, norm.length)
        val lines = norm.split('\n')
        val before = norm.substring(0, safeOff)
        val beforeLines = before.split('\n')
        val caretLine = beforeLines.size - 1
        val caretChar = beforeLines.last().length
        return findScopeChainInternal(lines, lang, caretLine, caretChar)
    }

    private fun findScopeChainInternal(lines: List<String>, lang: String, caretLine: Int, caretChar: Int): List<String> {
        val curLine = lines.getOrElse(caretLine) { "" }
        val ctxIndent = if (curLine.trim().isEmpty()) {
            var aboveIndent = 0
            for (i in (caretLine - 1) downTo 0) {
                val t = lines[i]
                if (t.trim().isNotEmpty()) {
                    aboveIndent = DsConstants.indentWidth(leadingWs(t), 4)
                    break
                }
            }
            val prefixWs = leadingWs(curLine.substring(0, caretChar.coerceAtMost(curLine.length)))
            maxOf(caretChar, DsConstants.indentWidth(prefixWs, 4), aboveIndent)
        } else {
            DsConstants.indentWidth(leadingWs(curLine), 4)
        }
        if (ctxIndent == 0) return emptyList()

        val chain = mutableListOf<String>()
        var bound = ctxIndent

        if (lang == "java") {
            val reDeclProbe = Regex("\\b(?:class|interface|enum|record)\\b")
            for (i in (caretLine - 1) downTo 0) {
                if (chain.size >= 4) break
                val raw = lines[i]
                val t = raw.trim()
                if (t.isEmpty() || t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") || t.startsWith("@")) continue
                val w = DsConstants.indentWidth(leadingWs(raw), 4)
                if (w >= bound) continue

                var decl: JavaDeclHeader? = null
                if (t.contains('{') && !t.endsWith(";")) {
                    decl = parseJavaDeclHeader(t)
                } else if (!t.endsWith(";") && !t.endsWith("}") && (t.contains('(') || reDeclProbe.containsMatchIn(t))) {
                    val joined = StringBuilder(t)
                    val maxJ = minOf(caretLine, i + 13)
                    for (j in (i + 1) until maxJ) {
                        val nt = lines[j].trim()
                        if (nt.isEmpty() || nt.startsWith("//") || nt.startsWith("/*") || nt.startsWith("*")) continue
                        joined.append(' ').append(nt)
                        if (nt.contains('{') || nt.contains(';')) break
                    }
                    val js = joined.toString()
                    if (js.contains('{') && !js.endsWith(";")) {
                        decl = parseJavaDeclHeader(js)
                    }
                }
                if (decl != null && decl.opensBlock && (decl.kind == "type" || decl.kind == "method" || decl.kind == "ctor")) {
                    chain.add(0, decl.scope)
                    bound = w
                    if (bound == 0) break
                }
            }
            return chain
        }

        if (lang in DsConstants.BRACE_LANGS) {
            val reCloseTail = Regex("^(?:\\)|:|->|=>|where\\b)")
            val reUpStart = Regex("^(?:export|async|function|func|fn|fun|pub|class|interface|object|struct|trait|impl|namespace|const|let|var|data|sealed|open)\\b")
            val reDownProbe = Regex("\\b(?:class|interface|object|struct|enum|trait|impl|namespace|record|union|mod|type|fn|func|fun|function)\\b")

            var i = caretLine - 1
            while (i >= 0 && chain.size < 4) {
                val raw = lines[i]
                val t = raw.trim()
                if (t.isEmpty() || t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") || t.startsWith("@")) {
                    i--
                    continue
                }
                if (lang == "rust" && RE_RUST_ATTR_LINE.matches(t)) {
                    i--
                    continue
                }
                val w = DsConstants.indentWidth(leadingWs(raw), 4)
                if (w >= bound) {
                    i--
                    continue
                }
                val codeOnly = stripInlineCommentsOutsideStrings(t).trim()
                if (codeOnly.isEmpty()) {
                    i--
                    continue
                }

                var parsed: BraceScopeHeader? = null
                var nextIdx = i

                if (codeOnly.contains('{') && !codeOnly.endsWith(";")) {
                    if (reCloseTail.containsMatchIn(codeOnly)) {
                        var joined = codeOnly
                        var startIdx = i
                        var k = i - 1
                        while (k >= 0 && k >= i - 10) {
                            val pt = stripInlineCommentsOutsideStrings(lines[k].trim()).trim()
                            if (pt.isEmpty() || pt.endsWith(";") || pt.endsWith("}") || pt.endsWith("{")) break
                            joined = "$pt $joined"
                            startIdx = k
                            if (reUpStart.containsMatchIn(pt)) break
                            k--
                        }
                        parsed = parseBraceScopeHeader(joined, lang)
                        if (parsed != null) nextIdx = startIdx
                    } else {
                        parsed = parseBraceScopeHeader(codeOnly, lang)
                    }
                } else if (!codeOnly.endsWith(";") && !codeOnly.endsWith("}") &&
                    (codeOnly.contains('(') || reDownProbe.containsMatchIn(codeOnly) || codeOnly.endsWith("=>"))
                ) {
                    val joined = StringBuilder(codeOnly)
                    val maxJ = minOf(caretLine, i + 13)
                    for (j in (i + 1) until maxJ) {
                        val nt = stripInlineCommentsOutsideStrings(lines[j].trim()).trim()
                        if (nt.isEmpty()) continue
                        joined.append(' ').append(nt)
                        if (nt.contains('{') || nt.contains(';')) break
                    }
                    val js = joined.toString()
                    if (js.contains('{') && !js.endsWith(";")) {
                        parsed = parseBraceScopeHeader(js, lang)
                    }
                }

                if (parsed != null) {
                    chain.add(0, parsed.scope)
                    bound = minOf(w, DsConstants.indentWidth(leadingWs(lines[nextIdx]), 4))
                    i = nextIdx
                    if (bound == 0) break
                }
                i--
            }
            return chain
        }

        val rePyScope = Regex("^(\\s*)(?:async\\s+def|def|class)\\s+\\w+")
        val pyState = PythonScanState()
        val limit = minOf(caretLine, lines.size)
        val pyCodes = ArrayList<String>(limit)
        for (idx in 0 until limit) {
            pyCodes.add(scanPythonCodeLine(lines[idx], pyState).code)
        }
        for (i in (limit - 1) downTo 0) {
            if (chain.size >= 4) break
            val codeLine = pyCodes[i]
            val m = rePyScope.find(codeLine)
            if (m != null) {
                val w = DsConstants.indentWidth(m.groupValues[1], 4)
                if (w < bound) {
                    chain.add(0, codeLine.trim())
                    bound = w
                    if (bound == 0) break
                }
            }
        }
        return chain
    }

    // ── 符号大纲（支持 Python PEP 484 / Java / Kotlin / JS / TS / Go / Rust / C / C++ / C#）

    private data class OutlineDecl(val sig: String, val blockKind: String)

    private fun stripTemplateParamsLeading(s: String): String {
        if (!s.startsWith("<")) return s
        var angle = 0
        for (i in s.indices) {
            if (s[i] == '<') angle++
            else if (s[i] == '>') {
                angle--
                if (angle == 0) return s.substring(i + 1).trimStart()
            }
        }
        return s
    }

    private fun splitCLikeReturnAndName(sigTail: String): Pair<String, String> {
        var angle = 0
        var lastSpace = -1
        for (i in sigTail.indices) {
            val c = sigTail[i]
            when {
                c == '<' -> angle++
                c == '>' && angle > 0 -> angle--
                c.isWhitespace() && angle == 0 -> lastSpace = i
            }
        }
        var ret = if (lastSpace < 0) "" else sigTail.substring(0, lastSpace).trim()
        var name = if (lastSpace < 0) sigTail.trim() else sigTail.substring(lastSpace + 1).trim()
        val ptrMatch = Regex("^([*&]+)(.+)$").find(name)
        if (ptrMatch != null) {
            ret = (ret + " " + ptrMatch.groupValues[1]).trim()
            name = ptrMatch.groupValues[2].trim()
        }
        return ret to name
    }

    private fun parseJsTsOutlineDecl(text: String, topKind: String?): OutlineDecl? {
        val t = stripLeadingDecorators(text, "typescript")
        if (t.isEmpty() || RE_CONTROL_FLOW_HEAD.containsMatchIn(t)) return null

        val tm = Regex("^(?:export\\s+(?:default\\s+)?)?(?:declare\\s+)?(?:abstract\\s+)?(class|interface|enum|namespace)\\s+([A-Za-z_\$][\\w\$.]*)")
            .find(t)
        if (tm != null) {
            val kind = tm.groupValues[1]
            val blockKind = if (kind == "class" || kind == "interface" || kind == "namespace") "class" else "block"
            return OutlineDecl("$kind ${tm.groupValues[2]}", blockKind)
        }

        val tym = Regex("^(?:export\\s+)?(?:declare\\s+)?type\\s+([A-Za-z_\$][\\w\$]*)(?:<[^=]*>)?\\s*=").find(t)
        if (tym != null) return OutlineDecl("type ${tym.groupValues[1]}", "block")

        val fm = Regex("^(?:export\\s+(?:default\\s+)?)?(?:declare\\s+)?(async\\s+)?function\\s*(\\*?)\\s*([A-Za-z_\$][\\w\$]*)?\\s*(?:<[^>]*>)?\\s*\\(")
            .find(t)
        if (fm != null) {
            val openIdx = t.indexOf('(', fm.range.last)
            val closeIdx = findMatchingParen(t, openIdx)
            if (closeIdx < 0) return null
            val name = fm.groupValues[3].ifEmpty { if (t.contains("default")) "default" else "" }
            if (name.isEmpty()) return null
            val prefix = (if (fm.groupValues[1].isNotEmpty()) "async " else "") + "function" + (if (fm.groupValues[2].isNotEmpty()) "*" else "")
            val params = compactParams(t.substring(openIdx + 1, closeIdx))
            return OutlineDecl("$prefix $name($params)", "block")
        }

        if (topKind == null) {
            val cm = Regex("^(?:export\\s+)?(?:const|let|var)\\s+([A-Za-z_\$][\\w\$]*)(?:\\s*:[^=]+)?\\s*=\\s*(async\\s+)?")
                .find(t)
            if (cm != null) {
                var rhs = t.substring(cm.value.length).trimStart()
                rhs = stripTemplateParamsLeading(rhs)
                if (rhs.startsWith("(")) {
                    val closeIdx = findMatchingParen(rhs, 0)
                    if (closeIdx >= 0) {
                        val after = rhs.substring(closeIdx + 1).trim()
                        if (Regex("^(?::[^=]+)?=>").containsMatchIn(after)) {
                            val params = compactParams(rhs.substring(1, closeIdx))
                            return OutlineDecl("const ${cm.groupValues[1]} = ($params) =>", "block")
                        }
                    }
                } else {
                    val sm = Regex("^([A-Za-z_\$][\\w\$]*)\\s*=>").find(rhs)
                    if (sm != null) return OutlineDecl("const ${cm.groupValues[1]} = (${sm.groupValues[1]}) =>", "block")
                    val fe = Regex("^function\\s*(\\*?)\\s*(?:[A-Za-z_\$][\\w\$]*)?\\s*\\(").find(rhs)
                    if (fe != null) {
                        val openIdx = rhs.indexOf('(', fe.range.last)
                        val closeIdx = findMatchingParen(rhs, openIdx)
                        if (closeIdx >= 0) {
                            val params = compactParams(rhs.substring(openIdx + 1, closeIdx))
                            return OutlineDecl("const ${cm.groupValues[1]} = ($params) =>", "block")
                        }
                    }
                }
            }
        }

        if (topKind == "class") {
            val parenIdx = findJavaTopLevelParen(t)
            if (parenIdx > 0) {
                val before = t.substring(0, parenIdx).trim()
                if (!before.contains('=') && !RE_CONTROL_FLOW_HEAD.containsMatchIn(before)) {
                    val closeIdx = findMatchingParen(t, parenIdx)
                    if (closeIdx > parenIdx) {
                        val after = t.substring(closeIdx + 1).trim()
                        if (Regex("^(?::\\s*[^{;]+)?(?:\\{|;|$)").containsMatchIn(after)) {
                            val nameMatch = Regex("^(?:(?:public|private|protected|static|readonly|override|abstract|declare|async|get|set)\\s+)*(\\*?\\s*[A-Za-z_\$#][\\w\$]*)$")
                                .find(before)
                            if (nameMatch != null) {
                                val name = nameMatch.groupValues[1].replace(Regex("\\s+"), "")
                                if (!RE_CONTROL_FLOW_HEAD.containsMatchIn(name)) {
                                    val isAsync = if (Regex("\\basync\\b").containsMatchIn(before)) "async " else ""
                                    val params = compactParams(t.substring(parenIdx + 1, closeIdx))
                                    return OutlineDecl("$isAsync$name($params)", "block")
                                }
                            }
                        }
                    }
                }
            }
            val arrowField = Regex("^(?:(?:public|private|protected|static|readonly|override)\\s+)*([A-Za-z_\$#][\\w\$]*)\\s*=\\s*(?:async\\s+)?\\(")
                .find(t)
            if (arrowField != null) {
                val openIdx = t.indexOf('(', arrowField.range.last)
                val closeIdx = findMatchingParen(t, openIdx)
                if (closeIdx >= 0 && Regex("^(?::[^=]+)?=>").containsMatchIn(t.substring(closeIdx + 1).trim())) {
                    val params = compactParams(t.substring(openIdx + 1, closeIdx))
                    return OutlineDecl("${arrowField.groupValues[1]}($params)", "block")
                }
            }
        }
        return null
    }

    private fun parseGoOutlineDecl(text: String, topKind: String?): OutlineDecl? {
        val t = text.trim()
        if (t.isEmpty() || RE_CONTROL_FLOW_HEAD.containsMatchIn(t)) return null

        val tm = Regex("^type\\s+([A-Za-z_]\\w*)(?:\\[[^\\]]*])?\\s+(struct|interface)\\b").find(t)
        if (tm != null) {
            return OutlineDecl(
                "type ${tm.groupValues[1]} ${tm.groupValues[2]}",
                if (tm.groupValues[2] == "interface") "interface" else "block"
            )
        }

        if (t.startsWith("func ")) {
            val rest = t.substring(5).trimStart()
            if (rest.startsWith("(")) {
                val recvClose = findMatchingParen(rest, 0)
                if (recvClose < 0) return null
                val recv = rest.substring(1, recvClose).replace(Regex("\\s+"), " ").trim()
                val tail = rest.substring(recvClose + 1).trimStart()
                val nm = Regex("^([A-Za-z_]\\w*)(?:\\[[^\\]]*])?\\s*\\(").find(tail) ?: return null
                val pOpen = tail.indexOf('(', nm.range.last)
                val pClose = findMatchingParen(tail, pOpen)
                if (pClose < 0) return null
                val params = compactParams(tail.substring(pOpen + 1, pClose))
                return OutlineDecl("func ($recv) ${nm.groupValues[1]}($params)", "block")
            }
            val nm = Regex("^([A-Za-z_]\\w*)(?:\\[[^\\]]*])?\\s*\\(").find(rest)
            if (nm != null) {
                val pOpen = rest.indexOf('(', nm.range.last)
                val pClose = findMatchingParen(rest, pOpen)
                if (pClose < 0) return null
                val params = compactParams(rest.substring(pOpen + 1, pClose))
                return OutlineDecl("func ${nm.groupValues[1]}($params)", "block")
            }
        }

        if (topKind == "interface") {
            val im = Regex("^([A-Za-z_]\\w*)\\s*\\(").find(t)
            if (im != null) {
                val pOpen = t.indexOf('(', im.range.last)
                val pClose = findMatchingParen(t, pOpen)
                if (pClose >= 0) {
                    return OutlineDecl("${im.groupValues[1]}(${compactParams(t.substring(pOpen + 1, pClose))})", "block")
                }
            }
        }
        return null
    }

    private fun parseRustOutlineDecl(text: String): OutlineDecl? {
        val t = stripLeadingDecorators(text, "rust")
        if (t.isEmpty() || RE_CONTROL_FLOW_HEAD.containsMatchIn(t)) return null

        val tm = Regex("^(?:pub(?:\\s*\\([^)]*\\))?\\s+)?(struct|enum|trait|mod)\\s+([A-Za-z_]\\w*)").find(t)
        if (tm != null) {
            if (tm.groupValues[1] == "mod" && t.endsWith(";")) return null
            val blockKind = if (tm.groupValues[1] == "trait" || tm.groupValues[1] == "mod") "container" else "block"
            return OutlineDecl("${tm.groupValues[1]} ${tm.groupValues[2]}", blockKind)
        }

        val im = Regex("^(?:unsafe\\s+)?impl(?:\\s*<[^>]*>)?\\s+([^{]+)").find(t)
        if (im != null && t.contains('{')) {
            val target = im.groupValues[1].replace(Regex("\\s+where\\b[\\s\\S]*$"), "").replace(Regex("\\s+"), " ").trim()
            if (target.isNotEmpty()) {
                val label = if (target.length > 44) target.substring(0, 41) + "..." else target
                return OutlineDecl("impl $label", "container")
            }
        }

        val fnm = Regex(
            "^(?:pub(?:\\s*\\([^)]*\\))?\\s+)?(?:default\\s+)?(?:const\\s+)?(async\\s+)?(unsafe\\s+)?(?:extern\\s+(?:\"[^\"]*\"\\s+)?)?fn\\s+([A-Za-z_]\\w*)(?:<[^>]*>)?\\s*\\("
        ).find(t)
        if (fnm != null) {
            val openIdx = t.indexOf('(', fnm.range.last)
            val closeIdx = findMatchingParen(t, openIdx)
            if (closeIdx < 0) return null
            val mods = (if (fnm.groupValues[1].isNotEmpty()) "async " else "") +
                (if (fnm.groupValues[2].isNotEmpty()) "unsafe " else "")
            val params = compactParams(t.substring(openIdx + 1, closeIdx))
            return OutlineDecl("${mods}fn ${fnm.groupValues[3]}($params)", "block")
        }
        return null
    }

    private fun parseKotlinOutlineDecl(text: String): OutlineDecl? {
        val t = stripLeadingDecorators(text, "kotlin")
        if (t.isEmpty() || RE_CONTROL_FLOW_HEAD.containsMatchIn(t)) return null

        val companion = Regex("^(?:(?:public|private|internal|protected)\\s+)?companion\\s+object(?:\\s+([A-Za-z_`]\\w*))?\\b").find(t)
        if (companion != null) {
            val name = companion.groupValues[1]
            return OutlineDecl(if (name.isNotEmpty()) "companion object $name" else "companion object", "class")
        }

        val tm = Regex(
            "^(?:(?:public|private|protected|internal|open|final|abstract|sealed|data|inner|value|enum|annotation|expect|actual)\\s+)*(class|interface|object)\\s+([A-Za-z_`]\\w*)"
        ).find(t)
        if (tm != null) {
            val kind = tm.groupValues[1]
            val name = tm.groupValues[2]
            return OutlineDecl("$kind $name", "class")
        }

        val tam = Regex("^(?:(?:public|private|protected|internal)\\s+)?typealias\\s+([A-Za-z_`]\\w*)").find(t)
        if (tam != null) return OutlineDecl("typealias ${tam.groupValues[1]}", "block")

        val fm = Regex(
            "^(?:(?:public|private|protected|internal|open|final|abstract|override|suspend|inline|noinline|crossinline|tailrec|operator|infix|external|expect|actual)\\s+)*fun\\s+(?:<[^>]*>\\s*)?([A-Za-z_`][\\w.`*<>?, ]*?)\\s*\\("
        ).find(t)
        if (fm != null) {
            val openIdx = t.indexOf('(', fm.range.last)
            val closeIdx = findMatchingParen(t, openIdx)
            if (closeIdx < 0) return null
            val sus = if (Regex("(?:^|\\s)suspend\\s+fun\\b").containsMatchIn(t)) "suspend " else ""
            val fnName = fm.groupValues[1].replace(Regex("\\s+"), "")
            val params = compactParams(t.substring(openIdx + 1, closeIdx))
            val after = t.substring(closeIdx + 1).trim()
            val retMatch = Regex("^:\\s*([A-Za-z_`][\\w.<>?, *]*?)\\s*(?:=|\\{|where\\b|$)").find(after)
            val retPart = if (retMatch != null) ": ${retMatch.groupValues[1].trim()}" else ""
            return OutlineDecl("${sus}fun $fnName($params)$retPart", "block")
        }
        return null
    }

    private fun parseCLikeOutlineDecl(text: String, languageId: String, topKind: String?): OutlineDecl? {
        val t = stripLeadingDecorators(text, languageId)
        if (t.isEmpty() || t.startsWith("#") || RE_CONTROL_FLOW_HEAD.containsMatchIn(t)) return null
        val isCsharp = languageId == "csharp"

        val nsm = Regex("^namespace\\s+([A-Za-z_][\\w.:]*)").find(t)
        if (nsm != null) return OutlineDecl("namespace ${nsm.groupValues[1]}", "container")

        val cleanT = t.replace(Regex("^template\\s*<[^>]*>\\s*"), "").replace(Regex("^typedef\\s+"), "")
        val tym = if (isCsharp) {
            Regex("^(?:(?:public|private|protected|internal|static|sealed|abstract|partial|readonly|ref|unsafe|new)\\s+)*(class|struct|interface|enum|record(?:\\s+class|\\s+struct)?)\\s+([A-Za-z_]\\w*)")
                .find(cleanT)
        } else {
            Regex("^(?:(?:export|extern)\\s+)?(class|struct|enum(?:\\s+(?:class|struct))?|union)\\s+([A-Za-z_]\\w*)(?:\\s*[:{]|$)")
                .find(cleanT)
        }
        if (tym != null) {
            if (!isCsharp && cleanT.endsWith(";") && !cleanT.contains('{')) return null
            val kind = tym.groupValues[1].replace(Regex("\\s+"), " ")
            val blockKind = if (kind.startsWith("enum")) "block" else "class"
            return OutlineDecl("$kind ${tym.groupValues[2]}", blockKind)
        }

        val parenIdx = findJavaTopLevelParen(cleanT)
        if (parenIdx <= 0) return null
        val beforeParen = cleanT.substring(0, parenIdx).trim()
        if (beforeParen.isEmpty() || beforeParen.contains('=') || beforeParen.contains("->") ||
            RE_CONTROL_FLOW_HEAD.containsMatchIn(beforeParen)
        ) {
            return null
        }
        val closeIdx = findMatchingParen(cleanT, parenIdx)
        if (closeIdx < 0) return null
        val afterParen = cleanT.substring(closeIdx + 1).trim()
        if (!Regex("^(?:(?:const|volatile|override|final|noexcept(?:\\([^)]*\\))?|where\\b[^;{]*|:\\s*[^{;]+)\\s*)*(?:\\{|;|$)")
                .containsMatchIn(afterParen) && !(isCsharp && afterParen.startsWith("=>"))
        ) {
            return null
        }

        var rest = beforeParen
        val modRe = if (isCsharp) {
            Regex("^(?:public|private|protected|internal|static|virtual|override|abstract|sealed|async|extern|unsafe|partial|new|readonly)\\b\\s*")
        } else {
            Regex("^(?:static|inline|virtual|explicit|constexpr|consteval|constinit|friend|extern(?:\\s+\"[^\"]*\")?|__inline__|__forceinline)\\b\\s*")
        }
        while (true) {
            val mm = modRe.find(rest) ?: break
            rest = rest.substring(mm.value.length).trimStart()
        }
        if (rest.isEmpty() || RE_CONTROL_FLOW_HEAD.containsMatchIn(rest)) return null

        val (ret, name) = splitCLikeReturnAndName(rest)
        if (!Regex("^[A-Za-z_~][\\w:]*(?:::[A-Za-z_~]\\w*)?$").matches(name)) return null
        if (ret.isEmpty()) {
            val isCtor = topKind == "class" || (!isCsharp && name.contains("::"))
            if (!isCtor || afterParen.endsWith(";")) return null
        } else if (Regex("\\b(?:return|throw|new|else|case|delete|sizeof|typedef|using)\\b").containsMatchIn(ret)) {
            return null
        }

        val params = compactParams(cleanT.substring(parenIdx + 1, closeIdx))
        return OutlineDecl(if (ret.isNotEmpty()) "$ret $name($params)" else "$name($params)", "block")
    }

    private fun parseOutlineDeclByLang(text: String, languageId: String, topKind: String?): OutlineDecl? = when {
        languageId in JS_TS_LANGS -> parseJsTsOutlineDecl(text, topKind)
        languageId == "go" -> parseGoOutlineDecl(text, topKind)
        languageId == "rust" -> parseRustOutlineDecl(text)
        languageId == "kotlin" -> parseKotlinOutlineDecl(text)
        languageId in C_LIKE_LANGS -> parseCLikeOutlineDecl(text, languageId, topKind)
        else -> null
    }

    private fun extractJavaOutline(text: String): String {
        val sigs = mutableListOf<String>()
        val lines = normalizeLineEndings(text).split('\n')
        val scanState = JavaBraceState()
        val braceStack = mutableListOf<String>()
        var i = 0
        while (i < lines.size && sigs.size < 30) {
            val rawLine = lines[i]
            val wasInCmt = scanState.inBlockComment || scanState.inTextBlock
            val res = scanJavaLineBraces(rawLine, scanState)
            val t = res.code.trim()
            val top = braceStack.lastOrNull()
            var pushedKind: String? = null

            if (!wasInCmt && t.isNotEmpty() && top != "block") {
                var joined = t
                var lastIdx = i
                if (!t.contains('{') && !t.endsWith(";") &&
                    !t.startsWith("package ") && !t.startsWith("import ") &&
                    !DsConstants.RE_ANNOTATION_LINE.containsMatchIn(t) &&
                    (t.contains('(') || RE_JAVA_TYPE.containsMatchIn(t))
                ) {
                    val probeState = JavaBraceState(scanState.inBlockComment, scanState.inTextBlock)
                    val maxJ = minOf(lines.size, i + 11)
                    for (j in (i + 1) until maxJ) {
                        val p = scanJavaLineBraces(lines[j], probeState)
                        val pt = p.code.trim()
                        if (pt.isEmpty()) continue
                        joined += " $pt"
                        lastIdx = j
                        if (p.openBraces > 0 || pt.endsWith(";")) break
                    }
                }
                val decl = parseJavaDeclHeader(joined)
                if (decl != null) {
                    sigs.add(decl.outline)
                    if (lastIdx > i) {
                        for (j in (i + 1)..lastIdx) {
                            val p = scanJavaLineBraces(lines[j], scanState)
                            repeat(p.openBraces) { braceStack.add(if (decl.kind == "type") "type" else "block") }
                            repeat(p.closeBraces) { if (braceStack.isNotEmpty()) braceStack.removeAt(braceStack.lastIndex) }
                        }
                        i = lastIdx + 1
                        continue
                    }
                    pushedKind = if (decl.kind == "type") "type" else "block"
                } else if (top == "type" && t.endsWith(";")) {
                    val fieldSig = parseJavaFieldDecl(t)
                    if (fieldSig != null) sigs.add(fieldSig)
                }
            }

            repeat(res.openBraces) { braceStack.add(pushedKind ?: "block") }
            repeat(res.closeBraces) { if (braceStack.isNotEmpty()) braceStack.removeAt(braceStack.lastIndex) }
            i++
        }
        return sigs.joinToString(" | ")
    }

    private fun hasUnclosedParen(s: String): Boolean {
        var depth = 0
        for (c in s) {
            if (c == '(') depth++
            else if (c == ')' && depth > 0) depth--
        }
        return depth > 0
    }

    private fun extractMultiLangOutline(text: String, languageId: String): String {
        val sigs = mutableListOf<String>()
        val lines = normalizeLineEndings(text).split('\n')
        val scanState = CodeScanState()
        val braceStack = mutableListOf<String>()
        val reContainerStart = Regex("\\b(?:class|interface|object|struct|trait|impl|namespace|mod)\\b")
        val reWrapCont = Regex("^(?:\\{|extends\\b|implements\\b|where\\b|for\\b|:)")

        var i = 0
        while (i < lines.size && sigs.size < 30) {
            val res = scanCodeLine(lines[i], scanState, languageId)
            val t = res.code.trim()
            val top = braceStack.lastOrNull()
            var pushedKind: String? = null

            if (!res.wasInBlock && t.isNotEmpty() && top != "block") {
                var joined = t
                var lastIdx = i
                val unclosed = hasUnclosedParen(t)
                val isContainerStart = reContainerStart.containsMatchIn(t)
                val mayWrapHeader =
                    !t.contains('{') && !t.endsWith(";") && !t.startsWith("#") &&
                        !DsConstants.RE_ANNOTATION_LINE.containsMatchIn(t) &&
                        !(languageId == "rust" && RE_RUST_ATTR_LINE.matches(t)) &&
                        !(languageId == "csharp" && RE_CSHARP_ATTR_LINE.matches(t)) &&
                        (unclosed || isContainerStart)

                if (mayWrapHeader) {
                    val probeState = scanState.copy()
                    var accJoined = t
                    var committedIdx = i
                    val maxJ = minOf(lines.size, i + 11)
                    for (j in (i + 1) until maxJ) {
                        val p = scanCodeLine(lines[j], probeState, languageId)
                        val pt = p.code.trim()
                        if (pt.isEmpty()) continue
                        if (p.closeBraces > 0 && p.openBraces == 0) break
                        val accTrim = accJoined.trimEnd()
                        val prevEndedCont = accTrim.endsWith(",") ||
                            accTrim.endsWith(":") ||
                            accTrim.endsWith("extends") ||
                            accTrim.endsWith("implements") ||
                            accTrim.endsWith("with") ||
                            accTrim.endsWith("where")
                        if (!unclosed && !prevEndedCont && !reWrapCont.containsMatchIn(pt)) break
                        accJoined += " $pt"
                        if (p.openBraces > 0 || pt.endsWith(";")) {
                            joined = accJoined
                            committedIdx = j
                            break
                        }
                    }
                    lastIdx = committedIdx
                }

                val parsed = parseOutlineDeclByLang(joined, languageId, top)
                if (parsed != null) {
                    sigs.add(parsed.sig)
                    if (lastIdx > i) {
                        for (j in (i + 1)..lastIdx) {
                            val p = scanCodeLine(lines[j], scanState, languageId)
                            repeat(p.openBraces) { braceStack.add(parsed.blockKind) }
                            repeat(p.closeBraces) { if (braceStack.isNotEmpty()) braceStack.removeAt(braceStack.lastIndex) }
                        }
                        i = lastIdx + 1
                        continue
                    }
                    pushedKind = parsed.blockKind
                }
            }

            repeat(res.openBraces) { braceStack.add(pushedKind ?: "block") }
            repeat(res.closeBraces) { if (braceStack.isNotEmpty()) braceStack.removeAt(braceStack.lastIndex) }
            i++
        }
        return sigs.joinToString(" | ")
    }

    private class PythonScanState(var tripleQuote: String = "")
    private data class PythonLineScan(val code: String, val wasInTriple: Boolean)

    private fun scanPythonCodeLine(rawLine: String, scanState: PythonScanState): PythonLineScan {
        val out = StringBuilder(rawLine.length)
        var quote = '\u0000'
        var i = 0
        val wasInTriple = scanState.tripleQuote.isNotEmpty()
        while (i < rawLine.length) {
            val c = rawLine[i]
            if (scanState.tripleQuote.isNotEmpty()) {
                if (c == '\\') {
                    i += 2
                    continue
                }
                if (rawLine.startsWith(scanState.tripleQuote, i)) {
                    scanState.tripleQuote = ""
                    i += 3
                    continue
                }
                i++
                continue
            }
            if (quote != '\u0000') {
                out.append(c)
                if (c == '\\') {
                    if (i + 1 < rawLine.length) out.append(rawLine[i + 1])
                    i += 2
                    continue
                }
                if (c == quote) quote = '\u0000'
                i++
                continue
            }
            if (c == '#') break
            if ((c == '"' || c == '\'') && rawLine.startsWith("$c$c$c", i)) {
                scanState.tripleQuote = "$c$c$c"
                out.append(c).append(c)
                i += 3
                continue
            }
            if (c == '"' || c == '\'') {
                quote = c
                out.append(c)
                i++
                continue
            }
            out.append(c)
            i++
        }
        return PythonLineScan(out.toString(), wasInTriple)
    }

    private fun findPythonHeaderColon(s: String): Pair<Int, Int> {
        var paren = 0
        var bracket = 0
        var brace = 0
        var quote = '\u0000'
        var i = 0
        while (i < s.length) {
            val c = s[i]
            if (quote != '\u0000') {
                if (c == '\\') {
                    i += 2
                    continue
                }
                if (c == quote) quote = '\u0000'
                i++
                continue
            }
            when (c) {
                '"', '\'' -> quote = c
                '(' -> paren++
                ')' -> if (paren > 0) paren--
                '[' -> bracket++
                ']' -> if (bracket > 0) bracket--
                '{' -> brace++
                '}' -> if (brace > 0) brace--
                ':' -> if (paren == 0 && bracket == 0 && brace == 0) return i to 0
            }
            i++
        }
        return -1 to (paren + bracket + brace)
    }

    fun extractPythonOutline(text: String): String {
        val sigs = mutableListOf<String>()
        val lines = normalizeLineEndings(text).split('\n')
        val scanState = PythonScanState()

        var i = 0
        while (i < lines.size && sigs.size < 30) {
            val res = scanPythonCodeLine(lines[i], scanState)
            val t = res.code.trim()
            if (res.wasInTriple || t.isEmpty() || !RE_PY_OUTLINE_HEAD.containsMatchIn(t)) {
                i++
                continue
            }

            var (colonIdx, openDepth) = findPythonHeaderColon(t)
            var joined = t
            var lastIdx = i

            if (colonIdx < 0 && openDepth > 0) {
                val probeState = PythonScanState(scanState.tripleQuote)
                var accJoined = t
                var nonEmpty = 0
                val maxJ = minOf(lines.size, i + 31)
                for (j in (i + 1) until maxJ) {
                    if (nonEmpty >= 10) break
                    val p = scanPythonCodeLine(lines[j], probeState)
                    val pt = p.code.trim()
                    if (pt.isEmpty()) continue
                    nonEmpty++
                    accJoined += " $pt"
                    val (nextColon, nextDepth) = findPythonHeaderColon(accJoined)
                    if (nextColon >= 0) {
                        colonIdx = nextColon
                        joined = accJoined
                        lastIdx = j
                        break
                    }
                    if (nextDepth == 0) break
                }
            }

            if (colonIdx >= 0) {
                val sig = joined.substring(0, colonIdx).replace(Regex("\\s+"), " ").trim().removeSuffix(":").trim()
                if (sig.isNotEmpty()) sigs.add(sig)
                if (lastIdx > i) {
                    for (j in (i + 1)..lastIdx) {
                        scanPythonCodeLine(lines[j], scanState)
                    }
                    i = lastIdx
                }
            }
            i++
        }
        return sigs.joinToString(" | ")
    }

    fun extractOutlineFast(text: String, languageId: String): String {
        val lang = normalizeLangId(languageId)
        if (lang == "java") return extractJavaOutline(text)
        if (lang == "python") return extractPythonOutline(text)
        if (lang in MULTI_OUTLINE_LANGS) return extractMultiLangOutline(text, lang)

        val sigs = mutableListOf<String>()
        val reGeneric = Regex("^\\s*(?:(?:async\\s+)?def\\s+\\w+\\s*\\([^)]*\\)|class\\s+\\w+[^:]*):")
        for (line in normalizeLineEndings(text).split('\n')) {
            val m = reGeneric.find(line)
            if (m != null) sigs.add(m.value.trim().removeSuffix(":"))
            if (sigs.size >= 30) break
        }
        return sigs.joinToString(" | ")
    }

    private fun getCachedOutline(uri: String, text: String, languageId: String): String {
        synchronized(outlineCacheLock) {
            val cached = lastDocOutlineEntry
            if (uri.isNotEmpty() && uri == lastDocOutlineUri && cached != null && cached.languageId == languageId && cached.text == text) {
                return cached.outline
            }
        }
        val computed = extractOutlineFast(text, languageId)
        synchronized(outlineCacheLock) {
            lastDocOutlineUri = uri
            lastDocOutlineEntry = CachedOutlineEntry(text, languageId, computed)
        }
        return computed
    }

    // ── 跨标签页邻接文件签名上下文 ──────────────────────────────────────────

    private fun isCompatibleNeighborLang(langA: String, langB: String): Boolean {
        if (langA.isEmpty() || langB.isEmpty()) return false
        if (langA == langB) return true
        if (langA in JS_TS_LANGS && langB in JS_TS_LANGS) return true
        if ((langA == "c" && langB == "cpp") || (langA == "cpp" && langB == "c")) return true
        if ((langA == "java" && langB == "kotlin") || (langA == "kotlin" && langB == "java")) return true
        return false
    }

    private fun isExcludedUriScheme(uri: String): Boolean {
        val m = Regex("^([A-Za-z][A-Za-z0-9+.-]*):").find(uri) ?: return false
        val scheme = m.groupValues[1].lowercase()
        // Windows drive letters like "C:" or "D:" have length 1
        if (scheme.length == 1) return false
        return scheme in setOf("output", "git", "debug", "vscode-scm")
    }

    internal fun neighborCacheKey(neighbor: NeighborFileSnapshot, normLang: String): NeighborCacheKey {
        val uri = neighbor.uri.ifBlank { neighbor.fileName }
        val text = neighbor.text
        return NeighborCacheKey(
            uri = uri,
            lang = normLang,
            textLength = text.length,
            textHash = text.hashCode(),
            headHash = text.take(128).hashCode(),
            tailHash = text.takeLast(128).hashCode(),
        )
    }

    internal fun extractSingleNeighborSummary(
        neighbor: NeighborFileSnapshot,
        normLang: String = normalizeLangId(neighbor.languageId.ifBlank { neighbor.fileName.substringAfterLast('.', "") }),
    ): String {
        val key = neighborCacheKey(neighbor, normLang)
        synchronized(neighborSummaryCache) {
            val cached = neighborSummaryCache[key]
            if (cached != null) return cached
        }
        val computed = extractOutlineFast(neighbor.text, normLang)
        synchronized(neighborSummaryCache) {
            neighborSummaryCache[key] = computed
        }
        return computed
    }

    private fun trimOutlineToBudget(outline: String, maxLen: Int): String {
        if (outline.length <= maxLen) return outline
        val cut = outline.lastIndexOf(" | ", maxLen)
        if (cut > 0) return outline.substring(0, cut)
        val firstSep = outline.indexOf(" | ")
        val first = if (firstSep >= 0) outline.substring(0, firstSep) else outline
        if (first.length <= maxLen) return first
        return if (maxLen >= 24) first.substring(0, maxLen - 3) + "..." else ""
    }

    fun extractNeighborOutline(doc: DocumentSnapshot, neighbors: List<NeighborFileSnapshot>): String {
        val curLang = normalizeLang(doc)
        if (curLang.isEmpty() || neighbors.isEmpty()) return ""

        val seen = HashSet<String>().apply { add(doc.uri) }
        val entries = ArrayList<Pair<String, String>>(NEIGHBOR_OUTLINE_MAX_DOCS)
        var scanned = 0
        for (n in neighbors) {
            if (scanned >= NEIGHBOR_SCAN_CAP || entries.size >= NEIGHBOR_OUTLINE_MAX_DOCS) break
            val uri = n.uri.ifBlank { n.fileName }
            if (uri.isEmpty() || !seen.add(uri)) continue
            if (isExcludedUriScheme(uri)) continue
            if (DsIgnoreFilter.isBuiltinSensitiveOrNoise(uri, n.fileName)) continue
            val nLang = normalizeLangId(n.languageId.ifBlank { n.fileName.substringAfterLast('.', "") })
            if (!isCompatibleNeighborLang(curLang, nLang)) continue
            scanned++
            val sigs = extractSingleNeighborSummary(n, nLang)
            if (sigs.isEmpty()) continue
            val name = n.fileName.ifBlank { uriFileName(uri) }
            entries.add(name to sigs)
        }
        if (entries.isEmpty()) return ""

        val cmt = DsConstants.commentPrefix(curLang)
        val totalFullLen = entries.sumOf { (name, sigs) -> "$cmt 相关文件: $name: $sigs\n".length }
        val out = StringBuilder()
        var used = 0
        for (i in entries.indices) {
            val (name, sigs) = entries[i]
            val prefix = "$cmt 相关文件: $name: "
            val remaining = NEIGHBOR_OUTLINE_BUDGET - used
            val leftCount = entries.size - i
            val maxLineChars = if (totalFullLen <= NEIGHBOR_OUTLINE_BUDGET || leftCount <= 1) {
                remaining
            } else {
                minOf(remaining, maxOf(prefix.length + 40, remaining / leftCount))
            }
            val maxSigsLen = maxLineChars - prefix.length - 1
            if (maxSigsLen <= 0) break
            val fitted = trimOutlineToBudget(sigs, maxSigsLen)
            if (fitted.isEmpty()) continue
            val line = "$prefix$fitted\n"
            out.append(line)
            used += line.length
        }
        return out.toString()
    }

    // ── 最近编辑 ────────────────────────────────────────────────────────────

    fun formatRecentEdits(
        doc: DocumentSnapshot,
        caretLine: Int,
        recentEdits: List<RecentEdit>,
        nowMs: Long = System.currentTimeMillis(),
    ): String {
        if (recentEdits.isEmpty()) return ""
        val fresh = recentEdits.filter { e ->
            nowMs - e.ts < RECENT_EDITS_TTL_MS &&
                !DsIgnoreFilter.isBuiltinSensitiveOrNoise(e.uri, e.fileName) &&
                !(e.uri == doc.uri && !e.isDelete && kotlin.math.abs(e.line - caretLine) <= 1)
        }
        if (fresh.isEmpty()) return ""
        val lang = normalizeLang(doc)
        val cmt = DsConstants.commentPrefix(lang)
        val hasStructured = fresh.any { it.isDelete || it.oldText.isNotEmpty() }
        val budget = if (hasStructured) DsConstants.STRUCTURED_DIFF_BUDGET else RECENT_EDITS_BUDGET
        val out = mutableListOf<String>()
        var used = 0
        for (i in (fresh.size - 1) downTo 0) {
            if (out.size >= 5) break
            val e = fresh[i]
            val fname = when {
                e.fileName.isNotBlank() -> e.fileName
                e.uri == doc.uri && doc.fileName.isNotBlank() -> doc.fileName
                else -> uriFileName(e.uri)
            }
            val entry = when {
                e.isDelete -> {
                    val delBody = if (e.oldText.isNotEmpty()) "- ${e.oldText}" else e.text
                    "$cmt   $fname:${e.line + 1}: [删] $delBody"
                }
                e.oldText.isNotEmpty() && e.oldText != e.text ->
                    "$cmt   $fname:${e.line + 1}: - ${e.oldText} -> + ${e.text}"
                else ->
                    "$cmt   $fname:${e.line + 1}: ${e.text}"
            }
            if (used + entry.length > budget) break
            out.add(0, entry)
            used += entry.length
        }
        return if (out.isNotEmpty()) "$cmt 最近修改:\n${out.joinToString("\n")}\n" else ""
    }

    // ── 注释识别与 Comment-to-Code 检测 ─────────────────────────────────────

    fun isCommentLine(s: String, languageId: String = ""): Boolean {
        val lang = normalizeLangId(languageId)
        if (lang.isNotEmpty()) {
            if (lang in DsConstants.C_FAMILY_LANGS && lang !in DsConstants.HASH_COMMENT_LANGS) {
                return Regex("^\\s*//").containsMatchIn(s)
            }
            if (lang in DsConstants.DASH_COMMENT_LANGS) {
                return Regex("^\\s*--(?:\\s|$)").containsMatchIn(s)
            }
            if (lang in DsConstants.HASH_COMMENT_LANGS) {
                return Regex("^\\s*#").containsMatchIn(s)
            }
        }
        return Regex("^\\s*(?:#|//|--(?:\\s|$))").containsMatchIn(s)
    }

    private fun isDocstringOpen(s: String, languageId: String): Boolean {
        if (languageId != "python") return false
        val t = s.trim()
        if (!(t.startsWith("\"\"\"") || t.startsWith("'''"))) return false
        return t.length > 3
    }

    fun findBlockCommentStart(lineGetter: (Int) -> String, idx: Int): Int {
        val raw = lineGetter(idx)
        val closePos = raw.lastIndexOf("*/")
        if (closePos < 0 || raw.substring(closePos + 2).trim().isNotEmpty()) return -1
        val openSame = raw.lastIndexOf("/*", closePos)
        if (openSame >= 0) {
            return if (raw.substring(0, openSame).trim().isEmpty()) idx else -1
        }
        val minIdx = maxOf(0, idx - 60)
        for (k in (idx - 1) downTo minIdx) {
            val line = lineGetter(k)
            if (line.contains("*/")) return -1
            val openPos = line.lastIndexOf("/*")
            if (openPos >= 0) {
                return if (line.substring(0, openPos).trim().isEmpty()) k else -1
            }
        }
        return -1
    }

    private fun findPrecedingCommentLine(lines: List<String>, line: Int, lang: String): Int {
        if (line <= 0) return -1
        var idx = line - 1
        while (idx > 0 &&
            (DsConstants.RE_ANNOTATION_LINE.containsMatchIn(lines[idx]) ||
                (lang == "rust" && RE_RUST_ATTR_LINE.matches(lines[idx])) ||
                (lang == "csharp" && RE_CSHARP_ATTR_LINE.matches(lines[idx])))
        ) {
            idx--
        }
        val prev = lines.getOrElse(idx) { "" }
        if (isCommentLine(prev, lang) || isDocstringOpen(prev, lang)) return idx
        return findBlockCommentStart({ k -> lines.getOrElse(k) { "" } }, idx)
    }

    fun getPrecedingCommentIndent(doc: DocumentSnapshot, caretOffset: Int): String {
        val safeOffset = safeRawCaretOffset(doc, caretOffset)
        val before = normalizeLineEndings(doc.text.substring(0, safeOffset))
        val beforeLines = before.split('\n')
        val caretLine = beforeLines.size - 1
        if (caretLine <= 0) return ""
        val fullLines = normalizeLineEndings(doc.text).split('\n')
        if (fullLines.getOrElse(caretLine) { "" }.trim().isNotEmpty()) return ""
        val lang = normalizeLang(doc)
        val commentLineIdx = findPrecedingCommentLine(fullLines, caretLine, lang)
        if (commentLineIdx < 0) return ""
        return leadingWs(fullLines.getOrElse(commentLineIdx) { "" })
    }

    fun isCommentBlock(doc: DocumentSnapshot, caretOffset: Int, opts: ContextOptions = ContextOptions()): Boolean {
        if (!opts.commentToCode || !opts.multiLine) return false
        val safeOffset = safeRawCaretOffset(doc, caretOffset)
        val before = normalizeLineEndings(doc.text.substring(0, safeOffset))
        val lang = normalizeLang(doc)
        if (isInsideJavaTextBlock(lang, before)) return false

        val beforeLines = before.split('\n')
        val caretLine = beforeLines.size - 1
        val trimmedBefore = beforeLines.last().trim()

        if (trimmedBefore.isEmpty()) {
            return findPrecedingCommentLine(beforeLines, caretLine, lang) >= 0
        }
        return isCommentLine(trimmedBefore, lang)
    }

    /**
     * Distinguishes actively typing ON a comment line ([CommentContextKind.IN_COMMENT]) from
     * standing on a blank/indented line BELOW a finished comment block ([CommentContextKind.AFTER_COMMENT]),
     * allowing `suggestInComments` (`prose`/`off`/`code`) to be cleanly decoupled from `commentToCode`.
     */
    fun classifyCommentContext(
        doc: DocumentSnapshot,
        caretOffset: Int,
        opts: ContextOptions = ContextOptions(),
    ): CommentContextKind {
        val safeOffset = safeRawCaretOffset(doc, caretOffset)
        val before = normalizeLineEndings(doc.text.substring(0, safeOffset))
        val lang = normalizeLang(doc)
        if (isInsideJavaTextBlock(lang, before)) return CommentContextKind.NONE

        val beforeLines = before.split('\n')
        val caretLine = beforeLines.size - 1
        val trimmedBefore = beforeLines.last().trim()

        if (trimmedBefore.isEmpty()) {
            if (opts.commentToCode && opts.multiLine && findPrecedingCommentLine(beforeLines, caretLine, lang) >= 0) {
                return CommentContextKind.AFTER_COMMENT
            }
            val scanStart = (caretLine - 40).coerceAtLeast(0)
            var inOpenBlock = false
            for (i in scanStart..caretLine) {
                val lt = beforeLines[i]
                val openIdx = lt.lastIndexOf("/*")
                val closeIdx = lt.lastIndexOf("*/")
                if (openIdx >= 0 && openIdx > closeIdx) inOpenBlock = true
                if (closeIdx >= 0 && closeIdx > openIdx) inOpenBlock = false
            }
            return if (inOpenBlock) CommentContextKind.IN_COMMENT else CommentContextKind.NONE
        }

        if (isCommentLine(trimmedBefore, lang)) return CommentContextKind.IN_COMMENT
        if ((trimmedBefore.startsWith("/*") && "*/" !in trimmedBefore) ||
            (trimmedBefore.startsWith("*") && !trimmedBefore.startsWith("*/"))
        ) {
            return CommentContextKind.IN_COMMENT
        }
        return CommentContextKind.NONE
    }

    // ── 前缀边界对齐 & KV-Cache 最优 FIM 构造 ──────────────────────────────

    private fun isAttachedHeaderLine(trimmed: String, languageId: String): Boolean {
        if (DsConstants.RE_ANNOTATION_LINE.containsMatchIn(trimmed) || trimmed.startsWith("//")) return true
        if (languageId == "rust" && RE_RUST_ATTR_LINE.matches(trimmed)) return true
        if (languageId == "csharp" && RE_CSHARP_ATTR_LINE.matches(trimmed)) return true
        return false
    }

    private fun walkLeadingHeaderLines(lines: List<String>, sigLine: Int, languageId: String): Int {
        var winStart = sigLine
        var inCmt = false
        while (winStart > 0) {
            val prev = lines[winStart - 1].trimEnd('\r').trim()
            if (inCmt) {
                winStart--
                if (prev.contains("/*")) inCmt = false
                continue
            }
            if (isAttachedHeaderLine(prev, languageId)) {
                winStart--
                continue
            }
            if (prev.endsWith("*/")) {
                val openSame = prev.lastIndexOf("/*")
                if (openSame >= 0) {
                    if (prev.substring(0, openSame).trim().isNotEmpty()) break
                    winStart--
                    continue
                }
                winStart--
                inCmt = true
                continue
            }
            break
        }
        return if (inCmt) sigLine else winStart
    }

    fun findPrefixBoundary(text: String, offset: Int, maxChars: Int, languageId: String): Int {
        val lang = normalizeLangId(languageId)
        val safeOffset = offset.coerceIn(0, text.length)
        val rawStart = maxOf(0, safeOffset - maxChars)
        val before = text.substring(0, safeOffset)
        val lines = before.split('\n')
        val lineStarts = IntArray(lines.size)
        var acc = 0
        for (i in lines.indices) {
            lineStarts[i] = acc
            acc += lines[i].length + 1
        }

        fun snapLineStart(pos: Int): Int {
            if (pos <= 0 || before[pos - 1] == '\n') return pos
            val nextNl = before.indexOf('\n', pos)
            return if (nextNl >= 0 && nextNl + 1 < safeOffset) nextNl + 1 else pos
        }

        if (lang == "java") {
            var depth = 0
            var minDepth = 0
            for (i in (lines.size - 1) downTo 0) {
                if (lineStarts[i] < rawStart) break
                val rawLine = lines[i].trimEnd('\r')
                val t = rawLine.trim()
                if (t.isEmpty() || t.startsWith("//") || t.startsWith("/*") || t.startsWith("*")) continue
                depth -= scanJavaLineBraces(rawLine).braceDelta
                if (depth < minDepth) {
                    minDepth = depth
                    if (t.contains('{') && !t.endsWith(";")) {
                        var sigLine = i
                        var joined = t
                        var decl = parseJavaDeclHeader(joined)
                        if (decl == null) {
                            var j = i - 1
                            while (j >= 0 && j >= i - 12) {
                                val pt = lines[j].trimEnd('\r').trim()
                                if (pt.isEmpty() || pt.startsWith("//") || pt.startsWith("/*") || pt.startsWith("*")) {
                                    j--
                                    continue
                                }
                                joined = "$pt $joined"
                                decl = parseJavaDeclHeader(joined)
                                if (decl != null && decl.opensBlock) {
                                    sigLine = j
                                    break
                                }
                                if (pt.contains(';') || pt.contains('{') || pt.contains('}')) break
                                j--
                            }
                        }
                        if (decl != null && decl.opensBlock && (decl.kind == "type" || decl.kind == "method" || decl.kind == "ctor")) {
                            val winStart = walkLeadingHeaderLines(lines, sigLine, lang)
                            if (lineStarts[winStart] >= rawStart) return lineStarts[winStart]
                            if (lineStarts[sigLine] >= rawStart) return lineStarts[sigLine]
                            return snapLineStart(rawStart)
                        }
                    }
                }
            }
            return snapLineStart(rawStart)
        }

        if (lang in DsConstants.BRACE_LANGS) {
            val scan: BraceScanResult = CodeLexer.scanCodeBrackets(before, lang)
            val lineMetrics = scan.lineMetrics
            var depth = 0
            var minDepth = 0
            val reCloseTail = Regex("^(?:\\)|:|->|=>|where\\b)")
            for (i in (lines.size - 1) downTo 0) {
                if (lineStarts[i] < rawStart) break
                val delta = lineMetrics.getOrNull(i)?.braceDelta ?: 0
                depth -= delta
                if (depth < minDepth) {
                    minDepth = depth
                    val rawLine = lines[i].trimEnd('\r')
                    val t = stripInlineCommentsOutsideStrings(rawLine.trim()).trim()
                    if (t.contains('{') && !t.endsWith(";")) {
                        var sigLine = i
                        var parsed = parseBraceScopeHeader(t, lang)
                        if (parsed == null || reCloseTail.containsMatchIn(t)) {
                            var accJoin = t
                            var j = i - 1
                            while (j >= 0 && j >= i - 12) {
                                val pt = stripInlineCommentsOutsideStrings(lines[j].trimEnd('\r').trim()).trim()
                                if (pt.isEmpty()) {
                                    j--
                                    continue
                                }
                                if (pt.endsWith(";") || pt.endsWith("}") || pt.endsWith("{")) break
                                accJoin = "$pt $accJoin"
                                val p = parseBraceScopeHeader(accJoin, lang)
                                if (p != null) {
                                    parsed = p
                                    sigLine = j
                                    break
                                }
                                j--
                            }
                        }
                        if (parsed != null) {
                            val winStart = walkLeadingHeaderLines(lines, sigLine, lang)
                            if (lineStarts[winStart] >= rawStart) return lineStarts[winStart]
                            if (lineStarts[sigLine] >= rawStart) return lineStarts[sigLine]
                            return snapLineStart(rawStart)
                        }
                    }
                }
            }
            return snapLineStart(rawStart)
        }

        for (i in (lines.size - 1) downTo 0) {
            if (lineStarts[i] < rawStart) break
            if (RE_FUNC_START.containsMatchIn(lines[i].trimEnd('\r').trim())) {
                val pos = lineStarts[i]
                if (pos >= rawStart) return pos
                return snapLineStart(rawStart)
            }
        }
        return snapLineStart(rawStart)
    }

    fun buildFIM(
        doc: DocumentSnapshot,
        caretOffset: Int,
        opts: ContextOptions = ContextOptions(),
        neighbors: List<NeighborFileSnapshot> = emptyList(),
        recentEdits: List<RecentEdit> = emptyList(),
        psiTypeContext: String = "",
        psiScopeOverride: String? = null,
        psiOutlineOverride: String? = null,
        diagnosticsContext: String = "",
        recentViewportsContext: String = "",
        notebookCellsContext: String = "",
        optionalEnvContext: String = "",
    ): FimPromptPayload {
        val safeOffset = safeRawCaretOffset(doc, caretOffset)
        val before = normalizeLineEndings(doc.text.substring(0, safeOffset))
        val suffixNorm = normalizeLineEndings(doc.text.substring(safeOffset))
        val full = before + suffixNorm

        val lang = normalizeLang(doc)
        val cmt = DsConstants.commentPrefix(lang)
        val fileName = docFileName(doc)
        val fileLine = "$cmt $fileName\n"

        val beforeLines = before.split('\n')
        val caretLine = beforeLines.size - 1
        val linePrefix = beforeLines.last()
        val caretChar = linePrefix.length

        val outline = psiOutlineOverride?.takeIf { it.isNotBlank() }?.trim()
            ?: getCachedOutline(doc.uri, full, lang)
        val cleanTypeCtx = psiTypeContext.trim().removePrefix("$cmt 相关类型:").removePrefix("// 相关类型:").trim()
        val neighborOutline = extractNeighborOutline(doc, neighbors)

        val staticMeta = buildString {
            if (outline.isNotEmpty()) append(cmt).append(" 符号: ").append(outline).append('\n')
            if (cleanTypeCtx.isNotEmpty()) append(cmt).append(" 相关类型: ").append(cleanTypeCtx).append('\n')
            if (neighborOutline.isNotEmpty()) append(neighborOutline)
            if (notebookCellsContext.isNotBlank()) {
                append(notebookCellsContext.trimEnd()).append('\n')
            }
        }

        val scopeStr = psiScopeOverride?.takeIf { it.isNotBlank() }?.trim()
            ?: findScopeChainInternal(beforeLines, lang, caretLine, caretChar).joinToString(" > ")
        val recentStr = formatRecentEdits(doc, caretLine, recentEdits)

        val dynamicPart = buildString {
            if (scopeStr.isNotEmpty()) append(cmt).append(" 作用域: ").append(scopeStr).append('\n')
            if (recentViewportsContext.isNotBlank()) append(recentViewportsContext.trimEnd()).append('\n')
            if (recentStr.isNotEmpty()) append(recentStr)
            if (diagnosticsContext.isNotBlank()) append(diagnosticsContext.trimEnd()).append('\n')
            if (optionalEnvContext.isNotBlank()) append(optionalEnvContext.trimEnd()).append('\n')
        }

        val imports = getCachedImports(doc.uri, full, lang)

        var maxPrefix = if (opts.multiLine) opts.maxPrefixChars else minOf(opts.maxPrefixChars, 800)
        var maxSuffix = if (opts.multiLine) opts.maxSuffixChars else minOf(opts.maxSuffixChars, 200)

        val wholeMax = opts.wholeFileMaxChars
        val wholeFile = opts.multiLine && wholeMax > 0 && full.length <= wholeMax
        val overhead = fileLine.length + (if (wholeFile) 0 else imports.length) + staticMeta.length + dynamicPart.length
        if (wholeFile) {
            maxPrefix = overhead + before.length
            maxSuffix = suffixNorm.length
        }

        val prefixStart = if (wholeFile) 0 else findPrefixBoundary(before, before.length, maxOf(200, maxPrefix - overhead), lang)
        val rawPrefix = before.substring(prefixStart)
        val effectiveImports = if (wholeFile || prefixStart == 0) "" else imports

        val combinedPrefix = fileLine + effectiveImports + staticMeta + dynamicPart + rawPrefix
        val prompt = if (maxPrefix <= 0) "" else combinedPrefix.takeLast(maxPrefix)
        val suffix = if (maxSuffix <= 0) "" else suffixNorm.take(maxSuffix)
        val suffixHead = suffix.take(200)

        return FimPromptPayload(
            prompt = prompt,
            suffix = suffix,
            linePrefix = linePrefix,
            suffixHead = suffixHead,
        )
    }

    private fun leadingWs(s: String): String {
        var i = 0
        while (i < s.length && (s[i] == ' ' || s[i] == '\t')) i++
        return s.substring(0, i)
    }
}
