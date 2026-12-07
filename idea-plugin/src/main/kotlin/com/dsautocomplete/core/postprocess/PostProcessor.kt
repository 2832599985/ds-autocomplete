package com.dsautocomplete.core.postprocess

import com.dsautocomplete.core.context.CompletionScopePlanner
import com.dsautocomplete.core.lexer.BraceReconciler
import com.dsautocomplete.core.lexer.CodeLexer
import com.dsautocomplete.core.model.BraceContext
import com.dsautocomplete.core.model.BraceScanResult
import com.dsautocomplete.core.model.CompletionGranularity
import com.dsautocomplete.core.model.CompletionScopePlan
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.LexerState
import com.dsautocomplete.core.model.PostProcessOptions
import kotlin.math.abs
import kotlin.math.roundToInt

object PostProcessor {

    private val RE_ANNOTATION_NAME = Regex("^\\s*@([A-Za-z_]\\w*(?:\\.[A-Za-z_]\\w*)*)")
    private val RE_ASSIGN_EQ_END = Regex("(?:^|[^=!<>])=\\z")
    private val RE_RETURN_END = Regex("\\breturn\\z")
    private val RE_OPEN_BRACE_ONLY_HEAD = Regex("^[ \\t]*\\{(?:\\s*\\n|\\s*\\z)")
    private val RE_OPEN_BRACE_STRIP = Regex("^[ \\t]*\\{[ \\t]*")
    private val RE_NEWLINE_NON_WS = Regex("^\\n\\S")
    private val RE_DOT_IDENT_START = Regex("^\\.[A-Za-z_\$]")
    private val RE_TRIPLE_QUOTE_LINE = Regex("^\"\"\"\\s*;?\\z")
    private val RE_LEADING_HWS = Regex("^[ \\t]+")
    private val RE_OUTER_CLOSER_LINE = Regex("^\\s*\\}(?:\\s*(?:else|catch|finally|while)\\b|\\s*[;,\\)\\]]*\\s*$)")
    private val RE_INDENTED_NEXT_LINE = Regex("^(?: {2,}|\\t+)[ \\t]*\\S")
    private val RE_INLINE_COMMENT_INDENTED = Regex("^(?: {2,}|\\t+)(?:#|//|/\\*|--)")
    private val RE_ANY_INLINE_COMMENT = Regex("^\\s*(?:#|//|/\\*|--)")
    private val RE_BRACED_INLINE_CLOSE = Regex("\\}\\s*;?\\s*\\z")
    private val RE_FOR_INIT_HEADER = Regex("\\bfor\\s*\\([^)]*\\z")
    private val RE_PUNCT_ONLY_LINE = Regex("^[{}()\\[\\];,]+$")
    private val RE_DOUBLE_SEMI = Regex(";\\s*;")
    private val RE_FOR_LOOP = Regex("\\bfor\\s*\\(")
    private val RE_DOUBLE_COMMA = Regex(",\\s*,")
    private val RE_LEADING_NEWLINES = Regex("^\\n+")
    private val RE_TRAILING_NEWLINES = Regex("\\n+\\z")
    private val RE_WRAPPER_OPEN = Regex("^\\s*</?(?:SELECTED_CODE|TARGET_CODE)>\\s*\\n?", RegexOption.IGNORE_CASE)
    private val RE_WRAPPER_CLOSE = Regex("\\n?\\s*</(?:SELECTED_CODE|TARGET_CODE)>\\s*\\z", RegexOption.IGNORE_CASE)
    private val RE_SINGLE_FENCE_BLOCK = Regex("^```[^\\n]*\\n([\\s\\S]*?)\\n?```\\z")
    private val RE_FENCE_OPEN_LINE = Regex("^\\s*```[A-Za-z0-9_+-]*\\s*$")
    private val RE_FENCE_CLOSE_LINE = Regex("^\\s*```\\s*$")
    private val RE_RUST_ATTR_LINE = Regex("^\\s*#!?\\s*\\[[^\\]\\n]*]\\s*$")
    private val RE_CSHARP_ATTR_LINE = Regex("^\\s*\\[\\s*[A-Za-z_][^\\]\\n]*]\\s*$")
    private val RE_LEADING_LEAK_TAG = Regex(
        "^[ \\t\\n]*(?:<(?:think|thinking)>|<\\|(?:fim_prefix|fim_suffix|fim_middle|file_sep|im_end|EOT)\\|>)",
        RegexOption.IGNORE_CASE,
    )
    private val RE_LEADING_BLANK_LINES = Regex("^(?:[ \\t]*\\n)+")
    private val RE_PREAMBLE_CODE_START = Regex(
        "^(?://|/\\*|\\*|#|--|```|<|@(?:interface|param|return|throws|Override)\\b|(?:async\\s+)?(?:def|for|with|class|if|elif|else|while|try|except|finally|match|case|default|switch|return|import|from|export|const|let|var|function|public|private|protected|static|final|abstract|func|fn|pub|package|struct|enum|trait|impl|interface|type|namespace|using)\\b)",
        RegexOption.IGNORE_CASE,
    )
    private val RE_SINGLE_IDENT_COLON = Regex("^[A-Za-z_\$][A-Za-z0-9_\$.-]*\\s*:\\z")
    private val RE_PREAMBLE_CALL_START = Regex("^[A-Za-z_\$]\\w*\\s*\\(")
    private val RE_PREAMBLE_CODE_PUNCT_END = Regex("[;{},(\\[]\\z")
    private val RE_PREAMBLE_CODE_SYNTAX = Regex("[={}\\[\\];`]|=>|->")
    private val RE_CJK_CHAR = Regex("[\\u4e00-\\u9fff]")
    private val RE_MULTI_WORD_PROSE = Regex("\\S+\\s+\\S+")
    private val RE_MULTI_SPACE = Regex("\\s+")
    private val RE_SPACE_AFTER_OPEN_BRACKET = Regex("\\[\\s+")
    private val RE_SPACE_BEFORE_CLOSE_BRACKET = Regex("\\s+]")
    private val RE_SPACE_AFTER_OPEN_PAREN = Regex("\\(\\s+")
    private val RE_SPACE_BEFORE_CLOSE_PAREN = Regex("\\s+\\)")
    private val RE_TOP_IMPORT_STMT = Regex("^(?:import(?:\\s+|(?=[*{\"\']))|from\\s+\\S+\\s+import\\b)")
    private val RE_TOP_IMPORT_KEYWORD = Regex("^import(?:\\s+|(?=[*{\"\']))")
    private val RE_TWO_CHAR_BOUNDARY_TOK = Regex("(?:^|[^A-Za-z0-9_\$])([A-Za-z_\$][A-Za-z0-9_\$])\\z")
    private val RE_TWO_CHAR_FOLLOW = Regex("^(?:\\.|::|->|\\(|\\[)")
    private val RE_GO_GROUP_IMPORT_OPEN = Regex("^import\\s*\\(\\s*\\z")
    private val RE_GO_IMPORT_ENTRY = Regex("^(?:(?:[A-Za-z_]\\w*|\\.|_)\\s+)?\"[^\"]+\"\\z")
    private val RE_JS_MULTI_IMPORT_FROM = Regex("\\bfrom\\s+['\"][^'\"]+['\"]")
    private val RE_PACKAGE_OR_DIRECTIVE = Regex("^(?:package\\s|@file:|['\"]use\\s+[a-z]+['\"]\\s*;?\\z|namespace\\s|using\\s)")
    private val RE_UNCLOSED_GO_IMPORT_OPEN = Regex("^import\\s*\\([^)]*\\z")
    private val SEMICOLON_HEAL_LANGS = setOf("java", "csharp", "c", "cpp", "php", "dart")
    private val RE_STMT_KW_START = Regex("^(?:return|throw|yield|assert)\\b")
    private val RE_CONTROL_OR_DECL_HEADER = Regex(
        "^\\s*(?:if|for|while|switch|catch|synchronized|try|else|do|case|default|class|interface|enum|record|struct|union|namespace|template|@interface|@\\w+)\\b"
    )
    private val RE_CONTINUATION_NEXT_LINE = Regex(
        "^(?:\\.|\\?\\.|::|\\?(?!=)|:(?!:)|&&|\\|\\||\\+|-(?!-)|\\*|/|%|==|!=|<=|>=|,|\\)|\\]|\\{|else\\b|catch\\b|finally\\b|while\\b|throws\\b|extends\\b|implements\\b|permits\\b|where\\b)"
    )
    private val RE_ENDS_COMPLETE_VALUE = Regex("(?:[A-Za-z0-9_\$)\"']|\\+\\+|--)$")
    private val RE_TRAILING_EXPECTS_OPERAND = Regex(
        "\\b(?:new|return|throw|yield|else|in|instanceof|is|as|extends|implements|throws|case|default|typeof|sizeof|await|delete|const|final|static|var|val|int|long|double|float|boolean|char|byte|short|void)\\z"
    )
    private val RE_TRAILING_PARTIAL_WORD = Regex("[A-Za-z0-9_\$]+\\z")

    private data class LineMetrics(
        val paren: Int,
        val bracket: Int,
        val brace: Int,
        val unterminatedQuote: Char?,
        val badness: Int,
        val doubleSemi: Boolean,
        val doubleComma: Boolean,
    )

    private data class NonEmptyLine(
        val lineIdx: Int,
        val text: String,
    )

    fun normalizeForIdeaDocument(text: String): String {
        if ('\r' !in text) return text
        return text.replace("\r\n", "\n").replace("\r", "\n")
    }

    private fun stripReasoningAndGatewayTokens(raw: String): String {
        var out = normalizeForIdeaDocument(raw)
        val hadLeadingTag = RE_LEADING_LEAK_TAG.containsMatchIn(out)
        out = out
            .replace(DsConstants.RE_THINK_CLOSED, "")
            .replace(DsConstants.RE_THINKING_CLOSED, "")
            .replace(DsConstants.RE_THINK_UNCLOSED, "")
            .replace(DsConstants.RE_THINKING_UNCLOSED, "")
            .replace(DsConstants.RE_GATEWAY_TOKENS, "")
        if (hadLeadingTag) {
            out = out.replaceFirst(RE_LEADING_BLANK_LINES, "")
        }
        return out
    }

    private fun isBriefChatPreambleLine(rawLine: String): Boolean {
        val s = rawLine.trim()
        if (s.isEmpty() || s.length > 120) return false
        if (RE_PREAMBLE_CODE_START.containsMatchIn(s)) return false
        if (RE_PREAMBLE_CODE_PUNCT_END.containsMatchIn(s)) return false
        if (RE_PREAMBLE_CODE_SYNTAX.containsMatchIn(s)) return false
        if (RE_PREAMBLE_CALL_START.containsMatchIn(s)) return false
        if (RE_SINGLE_IDENT_COLON.matches(s)) return false
        return RE_CJK_CHAR.containsMatchIn(s) || RE_MULTI_WORD_PROSE.containsMatchIn(s)
    }

    private fun extractPreambleSingleFence(text: String, normLang: String): String? {
        if (normLang == "markdown" || text.isBlank()) return null
        val lines = text.split('\n')
        var pIdx = 0
        while (pIdx < lines.size && lines[pIdx].trim().isEmpty()) pIdx++
        if (pIdx >= lines.size || !isBriefChatPreambleLine(lines[pIdx])) return null

        var fIdx = pIdx + 1
        if (fIdx < lines.size && lines[fIdx].trim().isEmpty()) fIdx++
        var endIdx = lines.lastIndex
        while (endIdx > fIdx && lines[endIdx].trim().isEmpty()) endIdx--

        if (fIdx >= endIdx || !RE_FENCE_OPEN_LINE.matches(lines[fIdx]) || !RE_FENCE_CLOSE_LINE.matches(lines[endIdx])) {
            return null
        }

        var st: LexerState? = null
        for (k in (fIdx + 1) until endIdx) {
            val curSt = st
            val insideLitBefore = curSt != null && CodeLexer.isInsideStringOrCommentState(curSt)
            st = CodeLexer.scanCodeBrackets(lines[k], normLang, curSt).endState
            if (!insideLitBefore && RE_FENCE_CLOSE_LINE.matches(lines[k])) {
                return null
            }
        }
        return lines.subList(fIdx + 1, endIdx).joinToString("\n")
    }

    fun stripTransformLeakage(raw: String, languageId: String = ""): String {
        val out = stripReasoningAndGatewayTokens(raw)
        val normLang = DsConstants.normalizeLanguageId(languageId)
        return extractPreambleSingleFence(out, normLang) ?: out
    }

    fun cleanCompletion(text: String?, multiLine: Boolean): String {
        var cleaned = stripReasoningAndGatewayTokens(text ?: "")
            .replace(DsConstants.RE_DSML_TAIL, "")
            .replace(DsConstants.RE_CURSOR_TAG, "")
            .replace(DsConstants.RE_FIM_END, "")
            .replace(DsConstants.RE_FIM_BEGIN, "")
            .replace(DsConstants.RE_FIM_HOLE, "")
            .replace(DsConstants.RE_EOS, "")
            .replace(DsConstants.RE_EOF, "")
            .replace(DsConstants.RE_MARKDOWN_FENCE, "")
            .replace(DsConstants.RE_MULTIBLANK, "\n\n")
            .trimEnd()
        if (!multiLine) {
            cleaned = cleaned.substringBefore('\n').trimEnd()
        }
        return cleaned
    }

    fun resolvePartialWordCompletion(beforeOnLine: String, completionText: String): String {
        val text = normalizeForIdeaDocument(completionText)
        if (text.isBlank()) return text
        val partial = RE_TRAILING_PARTIAL_WORD.find(beforeOnLine)?.value ?: return text
        if (text.startsWith(partial)) return text
        return partial + text
    }

    private fun extractAnnotationKey(line: String, langId: String): String? {
        if (DsConstants.RE_ANNOTATION_LINE.matches(line)) {
            val am = RE_ANNOTATION_NAME.find(line)
            return if (am != null) "at:${am.groupValues[1]}" else null
        }
        if (langId == "rust" && RE_RUST_ATTR_LINE.matches(line)) {
            val norm = line.trim()
                .replace(RE_MULTI_SPACE, " ")
                .replace(RE_SPACE_AFTER_OPEN_BRACKET, "[")
                .replace(RE_SPACE_BEFORE_CLOSE_BRACKET, "]")
                .replace(RE_SPACE_AFTER_OPEN_PAREN, "(")
                .replace(RE_SPACE_BEFORE_CLOSE_PAREN, ")")
            return "rust:$norm"
        }
        if (langId == "csharp" && RE_CSHARP_ATTR_LINE.matches(line)) {
            val norm = line.trim()
                .replace(RE_MULTI_SPACE, " ")
                .replace(RE_SPACE_AFTER_OPEN_BRACKET, "[")
                .replace(RE_SPACE_BEFORE_CLOSE_BRACKET, "]")
                .replace(RE_SPACE_AFTER_OPEN_PAREN, "(")
                .replace(RE_SPACE_BEFORE_CLOSE_PAREN, ")")
            return "cs:$norm"
        }
        return null
    }

    private fun extractTopNormalizedImports(prefixText: String, langId: String): Set<String> {
        if (prefixText.isEmpty()) return emptySet()
        val result = HashSet<String>()
        val lines = prefixText.split('\n')
        val maxLines = minOf(lines.size, 250)
        val hasSlashBlock = langId in DsConstants.C_FAMILY_LANGS ||
            langId in DsConstants.SLASH_BLOCK_EXTRA_LANGS ||
            langId.isEmpty()
        val isPython = langId == "python"
        var inBlockComment = false
        var pyTripleDelim = ""
        var inGoImportBlock = false
        var inMultiLineJsImport = false

        for (i in 0 until maxLines) {
            var t = lines[i].trim()
            if (inBlockComment) {
                val closePos = t.indexOf("*/")
                if (closePos < 0) continue
                inBlockComment = false
                t = t.substring(closePos + 2).trim()
            }
            if (pyTripleDelim.isNotEmpty()) {
                val closePos = t.indexOf(pyTripleDelim)
                if (closePos < 0) continue
                pyTripleDelim = ""
                t = t.substring(closePos + 3).trim()
            }
            if (t.isEmpty()) continue
            if (hasSlashBlock && t.startsWith("/*")) {
                val closePos = t.indexOf("*/", 2)
                if (closePos < 0) {
                    inBlockComment = true
                    continue
                }
                t = t.substring(closePos + 2).trim()
                if (t.isEmpty()) continue
            }
            if (isPython && (t.startsWith("\"\"\"") || t.startsWith("'''"))) {
                val delim = t.substring(0, 3)
                val closePos = t.indexOf(delim, 3)
                if (closePos < 0) {
                    pyTripleDelim = delim
                }
                continue
            }
            if (CodeLexer.isCommentLine(t, langId) || t.startsWith("#!")) continue
            if (inGoImportBlock) {
                if (t == ")") {
                    inGoImportBlock = false
                    continue
                }
                if (RE_GO_IMPORT_ENTRY.matches(t)) {
                    result.add("import ${t.replace(RE_MULTI_SPACE, " ")}")
                }
                continue
            }
            if (inMultiLineJsImport) {
                if (RE_JS_MULTI_IMPORT_FROM.containsMatchIn(t) || '}' in t) {
                    inMultiLineJsImport = false
                }
                continue
            }
            if (RE_PACKAGE_OR_DIRECTIVE.containsMatchIn(t)) continue
            if (langId == "go" && RE_GO_GROUP_IMPORT_OPEN.matches(t)) {
                inGoImportBlock = true
                continue
            }
            if (RE_TOP_IMPORT_STMT.containsMatchIn(t)) {
                result.add(t.replace(RE_MULTI_SPACE, " "))
                if (
                    langId in setOf("javascript", "typescript", "javascriptreact", "typescriptreact") &&
                    '{' in t &&
                    '}' !in t &&
                    !RE_JS_MULTI_IMPORT_FROM.containsMatchIn(t)
                ) {
                    inMultiLineJsImport = true
                }
                continue
            }
            break
        }
        return result
    }

    fun detectIndentUnit(
        doc: DocumentSnapshot,
        cursorIndent: String,
        compLines: List<String>,
    ): Pair<String, Int> {
        return CodeLexer.detectIndentUnitInternal(doc, cursorIndent, compLines)
    }

    private fun firstCodeLineIndex(compLines: List<String>, langId: String = ""): Int {
        var i = 0
        var inBlockComment = false
        while (i < compLines.size - 1) {
            val raw = compLines[i]
            val t = raw.trim()
            if (inBlockComment) {
                val closeIdx = t.indexOf("*/")
                if (closeIdx < 0) {
                    i++
                    continue
                }
                inBlockComment = false
                if (t.substring(closeIdx + 2).trim().isEmpty()) {
                    i++
                    continue
                }
                break
            }
            if (t.isEmpty() || CodeLexer.isCommentLine(raw, langId)) {
                i++
                continue
            }
            if (t.startsWith("/*")) {
                val closeIdx = t.indexOf("*/", 2)
                if (closeIdx < 0) {
                    inBlockComment = true
                    i++
                    continue
                }
                if (t.substring(closeIdx + 2).trim().isEmpty()) {
                    i++
                    continue
                }
                break
            }
            break
        }
        return i
    }

    private fun scanLineMetrics(s: String, langId: String = ""): LineMetrics {
        var paren = 0
        var bracket = 0
        var brace = 0
        var quote: Char? = null
        var inTemplate = false
        val templateBraces = mutableListOf<Int>()
        val codeOnly = StringBuilder()
        val n = s.length
        var i = 0
        while (i < n) {
            val c = s[i]
            if (inTemplate) {
                if (c == '\\') {
                    i += 2
                    continue
                }
                if (c == '$' && s.getOrNull(i + 1) == '{') {
                    inTemplate = false
                    templateBraces.add(0)
                    i += 2
                    continue
                }
                if (c == '`') {
                    inTemplate = false
                }
                i++
                continue
            }
            if (quote != null) {
                val allowEscape = !(langId == "go" && quote == '`')
                if (allowEscape && c == '\\') {
                    i += 2
                    continue
                }
                if (c == quote || (c == '\n' && quote != '`')) {
                    quote = null
                }
                i++
                continue
            }
            if (c == '/' && s.getOrNull(i + 1) == '/') {
                val nl = s.indexOf('\n', i)
                if (nl < 0) break
                i = nl + 1
                continue
            }
            if (c == '/' && s.getOrNull(i + 1) == '*') {
                val endC = s.indexOf("*/", i + 2)
                if (endC < 0) break
                i = endC + 2
                continue
            }
            if (c == '"' && s.startsWith("\"\"\"", i)) {
                val endTb = s.indexOf("\"\"\"", i + 3)
                if (endTb < 0) break
                i = endTb + 3
                continue
            }
            if (c == '`') {
                if (langId == "go") {
                    quote = '`'
                } else {
                    inTemplate = true
                }
                i++
                continue
            }
            if (c == '"' || c == '\'') {
                quote = c
                i++
                continue
            }
            when (c) {
                '(' -> paren++
                ')' -> paren--
                '[' -> bracket++
                ']' -> bracket--
                '{' -> {
                    if (templateBraces.isNotEmpty()) {
                        templateBraces[templateBraces.lastIndex]++
                    }
                    brace++
                }
                '}' -> {
                    if (templateBraces.isNotEmpty()) {
                        if (templateBraces.last() == 0) {
                            templateBraces.removeAt(templateBraces.lastIndex)
                            inTemplate = true
                            i++
                            continue
                        }
                        templateBraces[templateBraces.lastIndex]--
                    }
                    brace--
                }
            }
            codeOnly.append(c)
            i++
        }
        val codeStr = codeOnly.toString()
        val badness = abs(paren) + abs(bracket) + abs(brace)
        val doubleSemi = RE_DOUBLE_SEMI.containsMatchIn(codeStr) && !RE_FOR_LOOP.containsMatchIn(codeStr)
        val doubleComma = RE_DOUBLE_COMMA.containsMatchIn(codeStr)
        val unterminated = quote ?: if (inTemplate || templateBraces.isNotEmpty()) '`' else null
        return LineMetrics(paren, bracket, brace, unterminated, badness, doubleSemi, doubleComma)
    }

    private fun countTripleQuotes(s: String): Int {
        var count = 0
        var idx = 0
        while (true) {
            val found = s.indexOf("\"\"\"", idx)
            if (found < 0) break
            count++
            idx = found + 3
        }
        return count
    }

    fun postProcessCompletion(
        cleaned: String,
        doc: DocumentSnapshot,
        caretOffset: Int,
        options: PostProcessOptions = PostProcessOptions(),
        braceCtx: BraceContext? = null,
    ): String {
        if (cleaned.isEmpty()) return cleaned
        var out = normalizeForIdeaDocument(cleaned)
        val fullText = doc.normalizedText
        val safeOffset = caretOffset.coerceIn(0, fullText.length)
        val position = doc.positionAt(safeOffset)
        val bCtx = braceCtx ?: BraceReconciler.analyzeCursorBraceContext(doc, safeOffset)

        val curLine = doc.lineAt(position.line)
        val charIdx = position.character.coerceIn(0, curLine.length)
        val beforeOnLineCur = curLine.substring(0, charIdx)
        val prefixToCaret = fullText.substring(0, safeOffset)
        val langId = DsConstants.normalizeLanguageId(
            doc.languageId.ifBlank { doc.fileName.substringAfterLast('.', "") }
        )

        // 0. Prefix deduplication
        run {
            val curPrefix = curLine.substring(0, charIdx).trim()

            // 0a. Whole-line overlap with preceding lines
            if (curPrefix.isEmpty() && '\n' in out) {
                val compLines = out.split('\n')
                val codeStart = firstCodeLineIndex(compLines, langId)
                val codeLines = compLines.subList(codeStart, compLines.size)
                var drop = 0
                val maxK = minOf(codeLines.size - 1, 10)
                for (k in maxK downTo 1) {
                    val startLine = position.line - k
                    if (startLine < 0) continue
                    var ok = true
                    for (i in 0 until k) {
                        val compT = codeLines[i].trim()
                        val docLine = doc.lineAt(startLine + i)
                        if (compT.isEmpty() || compT != docLine.trim()) {
                            ok = false
                            break
                        }
                    }
                    if (ok) {
                        drop = k
                        break
                    }
                }
                if (drop > 0) {
                    out = (compLines.subList(0, codeStart) + codeLines.subList(drop, codeLines.size))
                        .joinToString("\n")
                    if (out.isBlank()) return ""
                }
            }

            // 0a-ann. Strip duplicate leading annotations/attributes already present right above caret
            if (curPrefix.isEmpty() && position.line > 0) {
                val prevAnns = HashSet<String>()
                var blankSkipped = 0
                var ln = position.line - 1
                while (ln >= 0) {
                    val lt = doc.lineAt(ln)
                    if (lt.trim().isEmpty()) {
                        if (blankSkipped >= 2) break
                        blankSkipped++
                        ln--
                        continue
                    }
                    val annKey = extractAnnotationKey(lt, langId) ?: break
                    prevAnns.add(annKey)
                    ln--
                }
                if (prevAnns.isNotEmpty()) {
                    val compLines = out.split('\n')
                    val codeStart = firstCodeLineIndex(compLines, langId)
                    var idx = codeStart
                    val keptAnns = mutableListOf<String>()
                    var droppedAnn = false
                    while (idx < compLines.size) {
                        val lt = compLines[idx]
                        if (lt.trim().isEmpty()) {
                            idx++
                            continue
                        }
                        val annKey = extractAnnotationKey(lt, langId) ?: break
                        if (annKey in prevAnns) {
                            droppedAnn = true
                        } else {
                            keptAnns.add(lt)
                        }
                        idx++
                    }
                    if (droppedAnn && (idx < compLines.size || keptAnns.isNotEmpty())) {
                        out = (compLines.subList(0, codeStart) + keptAnns + compLines.subList(idx, compLines.size))
                            .joinToString("\n")
                        if (out.isBlank()) return ""
                    }
                }
            }

            // 0a-imp. Duplicate import & illegal mid-block top-level import guard
            run {
                val inBraceBlockImportGuard = langId in DsConstants.IMPORT_AT_TOP_BRACE_LANGS &&
                    bCtx.isBraceLang &&
                    bCtx.inCodeContext &&
                    (bCtx.unclosedInnerBraces > 0 ||
                        bCtx.innerUnclosedIndent.isNotEmpty() ||
                        bCtx.openBraceCountBeforeCaret > 0)
                val pyCaretInCode = if (langId != "python") {
                    true
                } else {
                    val pyScan = CodeLexer.scanCodeBrackets(prefixToCaret, "python")
                    !pyScan.unterminatedString && !CodeLexer.isInsideStringOrCommentState(pyScan.endState)
                }
                val inSafeImportCodeContext =
                    (!bCtx.isBraceLang || bCtx.inCodeContext) &&
                        !CodeLexer.isCommentLine(beforeOnLineCur, langId) &&
                        pyCaretInCode
                val afterOpenBraceOnLine =
                    bCtx.isBraceLang && bCtx.inCodeContext && beforeOnLineCur.trimEnd().endsWith("{")

                if (inSafeImportCodeContext && (curPrefix.isEmpty() || out.startsWith("\n") || afterOpenBraceOnLine)) {
                    val existingImports = extractTopNormalizedImports(prefixToCaret, langId)
                    if (existingImports.isNotEmpty() || inBraceBlockImportGuard) {
                        val hasLeadingNl = curPrefix.isNotEmpty() && out.startsWith("\n")
                        val leadNl = if (hasLeadingNl) {
                            RE_LEADING_NEWLINES.find(out)?.value ?: ""
                        } else {
                            ""
                        }
                        val body = if (hasLeadingNl) out.substring(leadNl.length) else out
                        val lines = body.split('\n')
                        var idx = 0
                        while (idx < lines.size && lines[idx].trim().isEmpty()) idx++
                        var strippedAny = false
                        while (idx < lines.size) {
                            val lt = lines[idx].trim()
                            if (lt.isEmpty()) {
                                if (!strippedAny) break
                                idx++
                                continue
                            }
                            val norm = lt.replace(RE_MULTI_SPACE, " ")
                            if (!RE_TOP_IMPORT_STMT.containsMatchIn(norm)) break
                            val isDup = norm in existingImports
                            val isIllegalMid = inBraceBlockImportGuard && RE_TOP_IMPORT_KEYWORD.containsMatchIn(norm)
                            if (!isDup && !isIllegalMid) break
                            strippedAny = true
                            idx++
                            if (
                                isIllegalMid &&
                                (norm.startsWith("import {") || (langId == "go" && RE_UNCLOSED_GO_IMPORT_OPEN.matches(norm)))
                            ) {
                                val closeChar = if (langId == "go") ')' else '}'
                                if (closeChar !in norm) {
                                    val limit = minOf(lines.size, idx + 15)
                                    for (j in idx until limit) {
                                        if (closeChar in lines[j]) {
                                            idx = j + 1
                                            break
                                        }
                                    }
                                }
                            }
                        }
                        if (strippedAny) {
                            val rest = lines.subList(idx, lines.size).joinToString("\n")
                            if (rest.isBlank()) return ""
                            out = if (hasLeadingNl) leadNl + rest else rest
                        }
                    }
                }
            }

            // 0b. Inline prefix overlap against document before caret
            if (!options.replacePartialWord) {
                val before = prefixToCaret
                if (bCtx.isBraceLang && bCtx.inCodeContext) {
                    val beforeTrim = before.trimEnd { it == ' ' || it == '\t' }
                    if (beforeTrim.endsWith("{")) {
                        val beforeBrace = beforeTrim.dropLast(1).trimEnd()
                        val excludedBeforeBrace =
                            beforeBrace.endsWith("=>") ||
                                beforeBrace.endsWith("->") ||
                                (beforeBrace.isNotEmpty() && beforeBrace.last() in charArrayOf('(', '[', ',', ':')) ||
                                RE_ASSIGN_EQ_END.containsMatchIn(beforeBrace) ||
                                RE_RETURN_END.containsMatchIn(beforeBrace)
                        if (!excludedBeforeBrace && RE_OPEN_BRACE_ONLY_HEAD.containsMatchIn(out)) {
                            out = out.replaceFirst(RE_OPEN_BRACE_STRIP, "")
                            if (RE_NEWLINE_NON_WS.containsMatchIn(out)) out = out.substring(1)
                            if (out.isBlank()) return ""
                        }
                    }
                }
                if (before.endsWith(".") && !before.endsWith("..") && RE_DOT_IDENT_START.containsMatchIn(out)) {
                    out = out.substring(1)
                    if (out.isBlank()) return ""
                }
                var matchedPrefixOverlap = false
                val maxLen = minOf(out.length, before.length, 120)
                for (len in maxLen downTo 3) {
                    val prefixCand = out.substring(0, len)
                    if (prefixCand.any { !it.isWhitespace() } && before.endsWith(prefixCand)) {
                        out = out.substring(len)
                        matchedPrefixOverlap = true
                        break
                    }
                }
                if (!matchedPrefixOverlap && out.length >= 3) {
                    val tokMatch = RE_TWO_CHAR_BOUNDARY_TOK.find(before)
                    if (tokMatch != null) {
                        val tok = tokMatch.groupValues[1]
                        if (out.startsWith(tok) && RE_TWO_CHAR_FOLLOW.containsMatchIn(out.substring(2))) {
                            out = out.substring(2)
                        }
                    }
                }
                if (out.isBlank()) return ""
            }
        }

        // 1. Dedup — trim prefix that already appears right after cursor
        val suffix = fullText.substring(safeOffset)
        if (suffix.isNotEmpty()) {
            val maxLen = minOf(out.length, suffix.length, 40)
            for (len in maxLen downTo 2) {
                val candidate = out.substring(0, len)
                if (candidate.any { !it.isWhitespace() } && suffix.startsWith(candidate)) {
                    out = out.substring(len)
                    break
                }
            }
            if (out.isEmpty()) return ""
        }

        // 1b. Tail overlap dedup against auto-closed brackets/quotes/backticks/semicolons on rest of line
        val afterOnLineCur = curLine.substring(charIdx)
        if (afterOnLineCur.isNotEmpty()) {
            out = dedupInlineAutoCloseTail(out, beforeOnLineCur, afterOnLineCur, langId)
            if (out.isEmpty()) return ""
        }

        // 1c. Multi-line trailing Java text block """ dedup against immediate suffix start
        if (langId == "java" && '\n' in out && afterOnLineCur.trim().isEmpty()) {
            val sufNl = suffix.indexOf('\n')
            if (sufNl >= 0) {
                val sufRestLines = suffix.substring(sufNl + 1).split('\n')
                val firstSufIdx = sufRestLines.indexOfFirst { it.trim().isNotEmpty() }
                val firstSufTrim = if (firstSufIdx >= 0) sufRestLines[firstSufIdx].trim() else ""
                if (RE_TRIPLE_QUOTE_LINE.matches(firstSufTrim)) {
                    val compLines = out.split('\n').toMutableList()
                    val beforeDoc = fullText.substring(0, safeOffset)
                    var changed = false
                    while (compLines.size > 1) {
                        var lastIdx = compLines.lastIndex
                        while (lastIdx >= 0 && compLines[lastIdx].trim().isEmpty()) lastIdx--
                        if (lastIdx <= 0) break
                        val lastTrim = compLines[lastIdx].trim()
                        if (lastTrim == firstSufTrim) {
                            val beforeTb = countTripleQuotes(beforeDoc)
                            val compTb = countTripleQuotes(compLines.subList(0, lastIdx + 1).joinToString("\n"))
                            if (beforeTb % 2 == 1 && compTb % 2 == 1) {
                                compLines.subList(lastIdx, compLines.size).clear()
                                changed = true
                                continue
                            }
                        }
                        break
                    }
                    if (changed) {
                        out = compLines.joinToString("\n").trimEnd()
                        if (out.isBlank()) return ""
                    }
                }
            }
        }

        // 1d. Conservative duplicate leading single-space dedup when cursor is preceded by a space
        if (
            beforeOnLineCur.trim().isNotEmpty() &&
            beforeOnLineCur.endsWith(" ") &&
            '\n' !in out &&
            out.startsWith(" ") &&
            !out.startsWith("  ") &&
            !CodeLexer.isCommentLine(beforeOnLineCur, langId) &&
            bCtx.prefixEndState?.inBlockComment != true
        ) {
            val stripped = out.substring(1)
            val strippedTrim = stripped.trim()
            val isEmptyLineComment =
                strippedTrim == "//" ||
                    strippedTrim == "#" ||
                    strippedTrim == "--" ||
                    strippedTrim == "/*"
            if (strippedTrim.isNotEmpty() && !stripped[0].isWhitespace() && !isEmptyLineComment) {
                out = stripped
            }
        }

        // 2. Fix indentation when cursor sits within or at end of leading indent
        val cursorIndent = CodeLexer.leadingWhitespace(curLine)
        if (cursorIndent.isNotEmpty() && charIdx <= cursorIndent.length) {
            val lineBlank = curLine.trim().isEmpty()
            val insideIndent = lineBlank && charIdx < cursorIndent.length
            val (indentUnit, unitCols) = detectIndentUnit(doc, cursorIndent, out.split('\n'))
            val cursorCols = DsConstants.indentWidth(cursorIndent, unitCols)
            val beforeOnLine = curLine.substring(0, charIdx)
            val beforeCols = DsConstants.indentWidth(beforeOnLine, unitCols)

            if ('\n' !in out) {
                val m = RE_LEADING_HWS.find(out)
                if ((charIdx > 0 && m != null) || insideIndent) {
                    val modelCols = if (m != null) DsConstants.indentWidth(m.value, unitCols) else 0
                    val extraCols = maxOf(0, modelCols - cursorCols)
                    val target = cursorIndent + indentUnit.repeat((extraCols.toDouble() / unitCols).roundToInt())
                    val targetTail = if (charIdx <= target.length) target.substring(charIdx) else ""
                    out = targetTail + out.substring(m?.value?.length ?: 0)
                }
            } else {
                var lines = out.split('\n').toMutableList()
                var firstNonEmpty = lines.indexOfFirst { it.trim().isNotEmpty() }
                if (firstNonEmpty >= 0) {
                    if (lineBlank && firstNonEmpty > 0) {
                        lines = lines.subList(firstNonEmpty, lines.size).toMutableList()
                        firstNonEmpty = 0
                    }
                    val modelFirstCols = DsConstants.indentWidth(
                        CodeLexer.leadingWhitespace(lines[firstNonEmpty]),
                        unitCols,
                    )
                    var modelAnchorCols = modelFirstCols
                    var extraFluentUnits = 0
                    if (
                        firstNonEmpty == 0 &&
                        lines[0].trimStart().startsWith(".") &&
                        modelFirstCols > cursorCols
                    ) {
                        val extraCols = minOf(8, modelFirstCols - cursorCols)
                        extraFluentUnits = maxOf(0, (extraCols.toDouble() / unitCols).roundToInt())
                        modelAnchorCols = modelFirstCols - extraFluentUnits * unitCols
                    } else if (firstNonEmpty == 0 && modelFirstCols == 0 && beforeCols > 0) {
                        val refCols = if (lineBlank) cursorCols else beforeCols
                        val laterNonEmpty = lines.drop(1).filter { it.trim().isNotEmpty() }
                        val laterCols = laterNonEmpty
                            .map { DsConstants.indentWidth(CodeLexer.leadingWhitespace(it), unitCols) }
                        var hasRelativeZeroLater = laterCols.isEmpty()
                        var crossedOuterClose = false
                        if (!hasRelativeZeroLater) {
                            if (bCtx.isBraceLang && bCtx.inCodeContext) {
                                val indentScan = CodeLexer.scanCodeBrackets(
                                    lines.joinToString("\n"),
                                    langId,
                                    bCtx.prefixEndState,
                                )
                                var runningDepth = 0
                                for (li in lines.indices) {
                                    val lm = indentScan.lineMetrics.getOrNull(li)
                                    if (lm != null) runningDepth += lm.braceDelta
                                    if (li > 0 && runningDepth < 0) crossedOuterClose = true
                                    if (li == 0 || lines[li].trim().isEmpty()) continue
                                    val cols = DsConstants.indentWidth(CodeLexer.leadingWhitespace(lines[li]), unitCols)
                                    if (cols == 0) {
                                        val isOuterCloser = runningDepth < 0 && RE_OUTER_CLOSER_LINE.matches(lines[li])
                                        if (!isOuterCloser && !crossedOuterClose) {
                                            hasRelativeZeroLater = true
                                            break
                                        }
                                    }
                                }
                            } else {
                                hasRelativeZeroLater = laterCols.min() == 0
                            }
                        }
                        val firstTrimEnd = lines[0].trimEnd()
                        val hasLaterClauseOrCloser = crossedOuterClose || laterNonEmpty.any { l ->
                            val t = l.trim()
                            RE_OUTER_CLOSER_LINE.matches(l) ||
                                Regex("^(?:else|elif|except|finally|catch)\\b").containsMatchIn(t)
                        }
                        val firstLaterTrim = laterNonEmpty.firstOrNull()?.trimStart() ?: ""
                        val isDotContinuation = firstLaterTrim.startsWith(".") || firstLaterTrim.startsWith("?.")
                        val isIndentedContinuationFromZero = !hasLaterClauseOrCloser &&
                            laterCols.isNotEmpty() &&
                            laterCols.min() > 0 &&
                            ((laterCols.min() < refCols && (isDotContinuation ||
                                (firstTrimEnd.isNotEmpty() && firstTrimEnd.last() in charArrayOf(':', '{', '(', '[', '.', ',')) ||
                                DsConstants.RE_INCOMPLETE_TAIL.containsMatchIn(firstTrimEnd))) ||
                                (laterCols.max() <= refCols &&
                                    ((firstTrimEnd.isNotEmpty() && firstTrimEnd.last() in charArrayOf(':', '{', '(', '[')) || isDotContinuation)))
                        modelAnchorCols = if (hasRelativeZeroLater || isIndentedContinuationFromZero) {
                            0
                        } else {
                            refCols
                        }
                    }
                    val extraFluentIndent = indentUnit.repeat(extraFluentUnits)

                    for (i in firstNonEmpty until lines.size) {
                        if (lines[i].trim().isEmpty()) continue
                        if (i == firstNonEmpty) {
                            lines[i] = if (i == 0 && charIdx > 0) {
                                val cursorTail = if (charIdx <= cursorIndent.length) cursorIndent.substring(charIdx) else ""
                                cursorTail + extraFluentIndent + lines[0].trimStart()
                            } else {
                                cursorIndent + extraFluentIndent + lines[i].trimStart()
                            }
                            continue
                        }
                        val relCols =
                            DsConstants.indentWidth(CodeLexer.leadingWhitespace(lines[i]), unitCols) - modelAnchorCols
                        val newIndent = if (relCols >= 0) {
                            cursorIndent + indentUnit.repeat(maxOf(0, (relCols.toDouble() / unitCols).roundToInt()))
                        } else {
                            val totalUnits = maxOf(
                                0,
                                (cursorCols.toDouble() / unitCols).roundToInt() -
                                    (abs(relCols).toDouble() / unitCols).roundToInt(),
                            )
                            indentUnit.repeat(totalUnits)
                        }
                        lines[i] = newIndent + lines[i].trimStart()
                    }
                    out = lines.joinToString("\n")
                }
            }
        }

        // P2a. Repeat loop truncation (3+ consecutive identical non-empty lines)
        if ('\n' in out) {
            val lines = out.split('\n')
            for (i in 2 until lines.size) {
                val t = lines[i].trim()
                if (t.length > 3 && t == lines[i - 1].trim() && t == lines[i - 2].trim()) {
                    out = lines.subList(0, i - 1).joinToString("\n").trimEnd()
                    break
                }
            }
            if (out.isBlank()) return ""
        }

        // P2b. Overall bracket balancing (lexical scan)
        if ('\n' in out) {
            val initState: LexerState? = if (bCtx.isBraceLang) bCtx.prefixEndState else null
            val initTemplateDepth = initState?.templateExprBraceStack?.size ?: 0
            fun isUnbalanced(s: BraceScanResult): Boolean {
                return s.parenDelta > 0 ||
                    s.bracketDelta > 0 ||
                    s.braceDelta > 0 ||
                    (bCtx.isBraceLang &&
                        bCtx.inCodeContext &&
                        s.endState.templateExprBraceStack.size > initTemplateDepth)
            }
            var compScan = CodeLexer.scanCodeBrackets(out, langId, initState)
            if (isUnbalanced(compScan)) {
                val allLines = out.split('\n')
                val lines = allLines.toMutableList()
                while (lines.size > 1 && isUnbalanced(compScan)) {
                    lines.removeAt(lines.lastIndex)
                    compScan = CodeLexer.scanCodeBrackets(lines.joinToString("\n"), langId, initState)
                }
                if (!isUnbalanced(compScan)) {
                    out = lines.joinToString("\n").trimEnd()
                } else {
                    var parenDepth = 0
                    var bracketDepth = 0
                    var braceDepth = 0
                    var keep = 0
                    var lineState = initState
                    for (i in allLines.indices) {
                        val ls = CodeLexer.scanCodeBrackets(allLines[i], langId, lineState)
                        lineState = ls.endState
                        parenDepth = maxOf(0, parenDepth + ls.parenDelta)
                        bracketDepth = maxOf(0, bracketDepth + ls.bracketDelta)
                        braceDepth = maxOf(0, braceDepth + ls.braceDelta)
                        val inTemplateExpr = bCtx.isBraceLang &&
                            bCtx.inCodeContext &&
                            lineState.templateExprBraceStack.size > initTemplateDepth
                        if (
                            parenDepth == 0 &&
                            bracketDepth == 0 &&
                            braceDepth == 0 &&
                            !inTemplateExpr &&
                            allLines[i].trim().isNotEmpty() &&
                            !ls.unterminatedString &&
                            !lineState.inBlockComment
                        ) {
                            keep = i + 1
                        }
                    }
                    out = if (keep > 0) allLines.subList(0, keep).joinToString("\n").trimEnd() else ""
                }
                if (out.isBlank()) return ""
            }
        }

        // 3. End-of-line newline insertion handling
        run {
            val beforeOnLine = curLine.substring(0, charIdx)
            val afterOnLine = curLine.substring(charIdx)
            if (beforeOnLine.trim().isNotEmpty() && afterOnLine.trim().isEmpty()) {
                val isIndentedNextLine = RE_INDENTED_NEXT_LINE.containsMatchIn(out)
                val isInlineComment = '\n' !in out && RE_INLINE_COMMENT_INDENTED.containsMatchIn(out)
                if (!options.multiLine) {
                    if (isIndentedNextLine && !isInlineComment) return ""
                } else if (!out.startsWith("\n")) {
                    val isCFamily = langId in DsConstants.C_FAMILY_LANGS
                    val isAnyInlineComment = '\n' !in out && RE_ANY_INLINE_COMMENT.containsMatchIn(out)
                    if (isIndentedNextLine && !isInlineComment) {
                        out = "\n" + out
                    } else if (DsConstants.RE_PY_BLOCK_LINE.matches(beforeOnLine) && out.isNotEmpty() && !out[0].isWhitespace()) {
                        val lineIndent = CodeLexer.leadingWhitespace(curLine)
                        val (indentUnit, _) = detectIndentUnit(doc, lineIndent, out.split('\n'))
                        val bodyIndent = lineIndent + indentUnit
                        out = "\n" + out.split('\n').joinToString("\n") { l ->
                            if (l.trim().isNotEmpty()) bodyIndent + l else l
                        }
                    } else if (
                        isCFamily &&
                        !CodeLexer.isCommentLine(beforeOnLine, langId) &&
                        out.isNotEmpty() &&
                        !out[0].isWhitespace() &&
                        !isAnyInlineComment
                    ) {
                        val trimmedBefore = beforeOnLine.trimEnd()
                        val lineIndent = CodeLexer.leadingWhitespace(curLine)
                        val (indentUnit, unitCols) = detectIndentUnit(doc, lineIndent, out.split('\n'))
                        fun prependLines(baseIndent: String): String {
                            val baseCols = DsConstants.indentWidth(baseIndent, unitCols)
                            val ls = out.split('\n')
                            val laterCols = ls.drop(1)
                                .filter { it.trim().isNotEmpty() }
                                .map { DsConstants.indentWidth(CodeLexer.leadingWhitespace(it), unitCols) }
                            return if (laterCols.isEmpty() || laterCols.min() < baseCols) {
                                "\n" + ls.joinToString("\n") { l ->
                                    if (l.trim().isNotEmpty()) baseIndent + l else l
                                }
                            } else {
                                "\n" + baseIndent + ls[0] + "\n" + ls.drop(1).joinToString("\n")
                            }
                        }
                        if (DsConstants.RE_ANNOTATION_LINE.matches(beforeOnLine) ||
                            (langId == "rust" && RE_RUST_ATTR_LINE.matches(beforeOnLine)) ||
                            (langId == "csharp" && RE_CSHARP_ATTR_LINE.matches(beforeOnLine))
                        ) {
                            out = prependLines(lineIndent)
                        } else if (
                            langId == "java" &&
                            trimmedBefore.endsWith("\"\"\"") &&
                            countTripleQuotes(beforeOnLine) % 2 == 1
                        ) {
                            out = prependLines(lineIndent + indentUnit)
                        } else if (
                            trimmedBefore.endsWith("{") &&
                            !('\n' !in out && RE_BRACED_INLINE_CLOSE.containsMatchIn(out))
                        ) {
                            out = prependLines(lineIndent + indentUnit)
                        } else if (
                            trimmedBefore.endsWith(";") &&
                            !RE_FOR_INIT_HEADER.containsMatchIn(trimmedBefore)
                        ) {
                            out = prependLines(lineIndent)
                        }
                    } else if (
                        CodeLexer.isCommentLine(beforeOnLine, langId) &&
                        beforeOnLine.isNotEmpty() &&
                        !beforeOnLine.last().isWhitespace() &&
                        '\n' in out &&
                        DsConstants.RE_CODE_STATEMENT_START.containsMatchIn(out)
                    ) {
                        out = "\n" + out
                    }
                }
            }
        }

        // 3a. Smart scope boundary truncation guard
        val scopePlan = options.scopePlan
        if (scopePlan != null) {
            out = CompletionScopePlanner.trimPostProcessedToScope(out, doc, safeOffset, bCtx, scopePlan)
            if (out.isBlank()) return ""
        }

        // 3b. Suffix next-line overlap / duplicate suppression
        out = dedupSuffixNextLines(out, curLine, charIdx, cursorIndent, suffix, afterOnLineCur)
        if (out.isEmpty()) return ""

        // 4. Unified brace balance reconciliation
        if (bCtx.isBraceLang && bCtx.inCodeContext) {
            out = BraceReconciler.reconcileCompletionBraces(out, doc, safeOffset, bCtx, options.multiLine)
            if (out.isEmpty()) return ""
        }

        out = healMissingStatementSemicolon(
            out = out,
            curLine = curLine,
            charIdx = charIdx,
            suffix = suffix,
            afterOnLineCur = afterOnLineCur,
            langId = langId,
            bCtx = bCtx,
            scopePlan = scopePlan,
        )

        if (scopePlan?.suppressDuplicateMain == true) {
            var hitsMainDecl = CompletionScopePlanner.containsEntryPointMainDecl(beforeOnLineCur + out, langId)
            if (!hitsMainDecl &&
                options.replacePartialWord &&
                (!bCtx.isBraceLang || bCtx.inCodeContext) &&
                !CodeLexer.isCommentLine(beforeOnLineCur, langId) &&
                RE_TRAILING_PARTIAL_WORD.containsMatchIn(beforeOnLineCur)
            ) {
                val lineWithoutPartial = beforeOnLineCur.replace(RE_TRAILING_PARTIAL_WORD, "")
                hitsMainDecl = CompletionScopePlanner.containsEntryPointMainDecl(lineWithoutPartial + out, langId)
            }
            if (hitsMainDecl) {
                return ""
            }
        }

        return out
    }

    /**
     * Reusable 1b inline auto-close tail deduplicator (`)`, `]`, `}`, `"`, `'`, `` ` ``, `;`, `,`),
     * shared between full post-processing, lookahead splicing, and shrink-on-type paths.
     */
    fun dedupInlineAutoCloseTail(
        candidate: String,
        beforeOnLineCur: String,
        afterOnLineCur: String,
        langId: String,
    ): String {
        if (candidate.isEmpty() || afterOnLineCur.isEmpty()) return candidate
        if (CodeLexer.isCommentLine(beforeOnLineCur, langId)) return candidate

        var out = candidate
        val mBase = scanLineMetrics(beforeOnLineCur, langId)
        val maxOverlap = minOf(out.length, afterOnLineCur.length)
        for (len in maxOverlap downTo 1) {
            val tail = out.substring(out.length - len)
            val firstTail = tail[0]
            val exactInlineSuffixOverlap =
                len == afterOnLineCur.length && afterOnLineCur.trim().length >= 3 && '\n' !in out
            val tailDelimOrSuffix =
                firstTail in charArrayOf(')', ']', '}', '\'', '"', '`', ';', ',') ||
                    firstTail.isWhitespace() ||
                    exactInlineSuffixOverlap
            if (!tailDelimOrSuffix) continue
            if (afterOnLineCur.substring(0, len) != tail) continue
            val rem = out.substring(0, out.length - len)
            if (rem.isBlank()) continue
            if (
                (tail.startsWith("\"") || tail.startsWith("'") || (tail.startsWith("`") && langId != "go")) &&
                rem.endsWith("\\")
            ) {
                continue
            }
            val mRem = scanLineMetrics((mBase.unterminatedQuote?.toString() ?: "") + rem, langId)
            val mWithout = scanLineMetrics(beforeOnLineCur + out + afterOnLineCur, langId)
            val mWith = scanLineMetrics(beforeOnLineCur + rem + afterOnLineCur, langId)
            if (mWithout.unterminatedQuote == null && mWith.unterminatedQuote != null) continue
            val quoteFixed = mWithout.unterminatedQuote != null && mWith.unterminatedQuote == null
            if (tail.any { it == ')' || it == ']' || it == '}' } &&
                (mRem.paren > 0 || mRem.bracket > 0 || mRem.brace > 0)
            ) {
                continue
            }
            if (mWith.badness > mWithout.badness) continue
            val delimImproved =
                quoteFixed ||
                    mWith.badness < mWithout.badness ||
                    (mWithout.doubleSemi && !mWith.doubleSemi) ||
                    (mWithout.doubleComma && !mWith.doubleComma) ||
                    tail.isBlank() ||
                    exactInlineSuffixOverlap
            if (delimImproved) {
                out = rem
                break
            }
        }
        return out
    }

    private fun hasTopLevelAssignmentEquals(s: String): Boolean {
        var paren = 0
        var bracket = 0
        var brace = 0
        var quote: Char? = null
        val n = s.length
        var i = 0
        while (i < n) {
            val c = s[i]
            if (quote != null) {
                if (c == '\\') {
                    i += 2
                    continue
                }
                if (c == quote || c == '\n') {
                    quote = null
                }
                i++
                continue
            }
            if (c == '/' && s.getOrNull(i + 1) == '/') {
                break
            }
            if (c == '/' && s.getOrNull(i + 1) == '*') {
                val endC = s.indexOf("*/", i + 2)
                if (endC < 0) break
                i = endC + 2
                continue
            }
            if (c == '"' && s.startsWith("\"\"\"", i)) {
                val endTb = s.indexOf("\"\"\"", i + 3)
                if (endTb < 0) break
                i = endTb + 3
                continue
            }
            if (c == '"' || c == '\'' || c == '`') {
                quote = c
                i++
                continue
            }
            when (c) {
                '(' -> paren++
                ')' -> paren--
                '[' -> bracket++
                ']' -> bracket--
                '{' -> brace++
                '}' -> brace--
                '=' -> {
                    if (paren == 0 && bracket == 0 && brace == 0) {
                        val prev = s.getOrNull(i - 1)
                        val next = s.getOrNull(i + 1)
                        val validPrev = prev != '!' && prev != '=' && prev != '<' && prev != '>'
                        val validNext = next != '=' && next != '>'
                        if (validPrev && validNext) {
                            return true
                        }
                    }
                }
            }
            i++
        }
        return false
    }

    private fun healMissingStatementSemicolon(
        out: String,
        curLine: String,
        charIdx: Int,
        suffix: String,
        afterOnLineCur: String,
        langId: String,
        bCtx: BraceContext,
        scopePlan: CompletionScopePlan?,
    ): String {
        if (langId !in SEMICOLON_HEAL_LANGS) return out
        if (!bCtx.inCodeContext || bCtx.insideForHeaderBeforeCaret) return out
        if (afterOnLineCur.trim().isNotEmpty()) return out
        if ('\n' in out || out.isBlank()) return out
        if (
            scopePlan != null &&
            scopePlan.granularity !in setOf(
                CompletionGranularity.INLINE_STATEMENT,
                CompletionGranularity.SINGLE_LINE,
                CompletionGranularity.SHORT_STATEMENT,
            )
        ) {
            return out
        }

        val beforeOnLine = curLine.substring(0, charIdx)
        val beforeTrim = beforeOnLine.trim()
        if (
            beforeTrim.isEmpty() ||
            CodeLexer.isCommentLine(beforeOnLine, langId) ||
            beforeTrim.startsWith("#") ||
            RE_CONTROL_OR_DECL_HEADER.containsMatchIn(beforeTrim)
        ) {
            return out
        }

        val outTrim = out.trimEnd()
        if ("//" in outTrim || "/*" in outTrim) return out
        if (!RE_ENDS_COMPLETE_VALUE.containsMatchIn(outTrim)) return out
        if (RE_TRAILING_EXPECTS_OPERAND.containsMatchIn(outTrim)) return out
        if (DsConstants.RE_INCOMPLETE_TAIL.containsMatchIn(outTrim)) return out

        if (!RE_STMT_KW_START.containsMatchIn(beforeTrim) && !hasTopLevelAssignmentEquals(beforeOnLine)) {
            return out
        }

        val combined = beforeOnLine + outTrim
        val m = scanLineMetrics(combined)
        if (
            m.paren != 0 ||
            m.bracket != 0 ||
            m.brace != 0 ||
            m.unterminatedQuote != null ||
            countTripleQuotes(combined) % 2 != 0
        ) {
            return out
        }

        val sufNl = suffix.indexOf('\n')
        if (sufNl < 0) return out
        val nextTrim = suffix.substring(sufNl + 1)
            .lineSequence()
            .map { it.trim() }
            .firstOrNull { it.isNotEmpty() }
            ?: return out
        if (RE_CONTINUATION_NEXT_LINE.containsMatchIn(nextTrim)) return out

        return "$outTrim;"
    }

    private fun dedupSuffixNextLines(
        cleaned: String,
        curLine: String,
        charIdx: Int,
        cursorIndent: String,
        suffix: String,
        afterOnLineCur: String,
    ): String {
        var out = cleaned
        if (out.isEmpty() || afterOnLineCur.trim().isNotEmpty()) return out
        val sufNl = suffix.indexOf('\n')
        if (sufNl < 0) return out

        val sufNonEmpty = mutableListOf<String>()
        for (sl in suffix.substring(sufNl + 1).split('\n')) {
            if (sl.trim().isEmpty()) {
                if (sufNonEmpty.isNotEmpty()) break
                continue
            }
            sufNonEmpty.add(sl)
            if (sufNonEmpty.size >= 20) break
        }
        if (sufNonEmpty.isEmpty()) return out

        if ('\n' in out) {
            val compLines = out.split('\n')
            val compNonEmpty = mutableListOf<NonEmptyLine>()
            for (li in compLines.indices) {
                if (compLines[li].trim().isNotEmpty()) {
                    compNonEmpty.add(NonEmptyLine(li, compLines[li]))
                }
            }
            if (compNonEmpty.size >= 2) {
                val maxK = minOf(compNonEmpty.size, sufNonEmpty.size)
                for (k in maxK downTo 1) {
                    if (k == compNonEmpty.size) continue
                    if (
                        k == 1 &&
                        (sufNonEmpty[0].trim().length < 8 || RE_PUNCT_ONLY_LINE.matches(sufNonEmpty[0].trim()))
                    ) {
                        continue
                    }
                    var matched = true
                    for (j in 0 until k) {
                        if (compNonEmpty[compNonEmpty.size - k + j].text != sufNonEmpty[j]) {
                            matched = false
                            break
                        }
                    }
                    if (matched) {
                        val cutAt = compNonEmpty[compNonEmpty.size - k].lineIdx
                        out = compLines.subList(0, cutAt).joinToString("\n").trimEnd()
                        if (out.isBlank()) return ""
                        break
                    }
                }
            }
        }

        val effNonEmpty: List<String> = if (out.startsWith("\n")) {
            out.replaceFirst(RE_LEADING_NEWLINES, "")
                .split('\n')
                .filter { it.trim().isNotEmpty() }
        } else if (curLine.trim().isEmpty() && charIdx <= cursorIndent.length) {
            val candLines = out.split('\n').toMutableList()
            candLines[0] = curLine.substring(0, charIdx) + candLines[0]
            candLines.filter { it.trim().isNotEmpty() }
        } else {
            emptyList()
        }

        if (
            effNonEmpty.isNotEmpty() &&
            effNonEmpty.size <= sufNonEmpty.size &&
            effNonEmpty.indices.all { idx -> effNonEmpty[idx] == sufNonEmpty[idx] } &&
            effNonEmpty.any { l ->
                val t = l.trim()
                t.length >= 6 && !RE_PUNCT_ONLY_LINE.matches(t)
            }
        ) {
            return ""
        }

        return out
    }

    fun alignCommentBlockToPrecedingIndent(
        finalText: String,
        doc: DocumentSnapshot,
        caretOffset: Int,
        precedingCommentIndent: String,
    ): String {
        val fullText = doc.normalizedText
        val safeOffset = caretOffset.coerceIn(0, fullText.length)
        val position = doc.positionAt(safeOffset)
        val curLineText = doc.lineAt(position.line)
        val charIdx = position.character.coerceIn(0, curLineText.length)
        val beforeOnLine = curLineText.substring(0, charIdx)
        if (beforeOnLine.trim().isNotEmpty() || curLineText.trim().isNotEmpty()) return finalText
        if (precedingCommentIndent.isEmpty() || charIdx >= precedingCommentIndent.length) return finalText

        val stripped = normalizeForIdeaDocument(finalText).replaceFirst(RE_LEADING_NEWLINES, "")
        var fLines = stripped.split('\n').toMutableList()
        val firstNonEmpty = fLines.indexOfFirst { it.trim().isNotEmpty() }
        if (firstNonEmpty < 0) return finalText
        if (firstNonEmpty > 0) fLines = fLines.subList(firstNonEmpty, fLines.size).toMutableList()

        val (indentUnit, unitCols) = detectIndentUnit(doc, precedingCommentIndent, fLines)
        val commentCols = DsConstants.indentWidth(precedingCommentIndent, unitCols)
        val beforeCols = DsConstants.indentWidth(beforeOnLine, unitCols)
        val modelFirstCols = DsConstants.indentWidth(CodeLexer.leadingWhitespace(fLines[0]), unitCols)
        val effFirstCols = beforeCols + modelFirstCols

        if (effFirstCols < commentCols) {
            val line0Prefix = if (precedingCommentIndent.startsWith(beforeOnLine)) {
                precedingCommentIndent.substring(beforeOnLine.length)
            } else {
                precedingCommentIndent
            }
            val laterCols = fLines.drop(1)
                .filter { it.trim().isNotEmpty() }
                .map { DsConstants.indentWidth(CodeLexer.leadingWhitespace(it), unitCols) }
            val shiftAll = laterCols.isNotEmpty() &&
                (laterCols.min() < commentCols || laterCols.max() < commentCols + unitCols)

            fLines[0] = line0Prefix + fLines[0].trimStart()
            if (shiftAll) {
                for (i in 1 until fLines.size) {
                    if (fLines[i].trim().isEmpty()) continue
                    val relCols = DsConstants.indentWidth(CodeLexer.leadingWhitespace(fLines[i]), unitCols) - modelFirstCols
                    val extraUnits = maxOf(0, (relCols.toDouble() / unitCols).roundToInt())
                    fLines[i] = precedingCommentIndent + indentUnit.repeat(extraUnits) + fLines[i].trimStart()
                }
            }
        }

        return fLines.joinToString("\n")
    }

    private fun isTransformCommentLine(trimmed: String): Boolean {
        return trimmed.startsWith("//") ||
            trimmed.startsWith("/*") ||
            trimmed.startsWith("*") ||
            trimmed.startsWith("#") ||
            trimmed.startsWith("--") ||
            trimmed.startsWith("\"\"\"") ||
            trimmed.startsWith("'''")
    }

    fun cleanTransformOutput(raw: String, selectedText: String, isBlockSelection: Boolean): String {
        return cleanTransformOutput(
            raw = raw,
            selectedText = selectedText,
            isBlockSelection = isBlockSelection,
            languageId = "",
            hasTrailingCodeOnLine = false,
        )
    }

    fun cleanTransformOutput(
        raw: String,
        selectedText: String,
        isBlockSelection: Boolean,
        languageId: String,
        hasTrailingCodeOnLine: Boolean = false,
    ): String {
        var out = stripReasoningAndGatewayTokens(raw)
            .replace(DsConstants.RE_DSML_TAIL, "")
            .replace(DsConstants.RE_CURSOR_TAG, "")
            .replace(DsConstants.RE_FIM_END, "")
            .replace(DsConstants.RE_FIM_BEGIN, "")
            .replace(DsConstants.RE_FIM_HOLE, "")
            .replace(DsConstants.RE_EOS, "")
            .replace(DsConstants.RE_EOF, "")

        fun stripWrapperTags(s: String): String {
            return s
                .replaceFirst(RE_WRAPPER_OPEN, "")
                .replace(RE_WRAPPER_CLOSE, "")
        }

        out = stripWrapperTags(out)

        val normLang = DsConstants.normalizeLanguageId(languageId)
        val trimmedForFence = out.trim()
        val singleFence = RE_SINGLE_FENCE_BLOCK.find(trimmedForFence)
        if (singleFence != null) {
            out = singleFence.groupValues[1]
        } else {
            val extractedPreambleFence = extractPreambleSingleFence(out, normLang)
            if (extractedPreambleFence != null) {
                out = extractedPreambleFence
            } else {
                val lines = out.split('\n').toMutableList()
                while (lines.isNotEmpty() && RE_FENCE_OPEN_LINE.matches(lines[0])) lines.removeAt(0)
                while (lines.isNotEmpty() && RE_FENCE_CLOSE_LINE.matches(lines.last())) lines.removeAt(lines.lastIndex)
                out = if (normLang != "markdown") {
                    var st: LexerState? = null
                    lines.filter { ln ->
                        val curSt = st
                        val insideLitBefore = curSt != null && CodeLexer.isInsideStringOrCommentState(curSt)
                        st = CodeLexer.scanCodeBrackets(ln, normLang, curSt).endState
                        insideLitBefore || !RE_FENCE_OPEN_LINE.matches(ln)
                    }.joinToString("\n")
                } else {
                    lines.joinToString("\n")
                }
            }
        }

        out = stripWrapperTags(out)

        val selNorm = normalizeForIdeaDocument(selectedText)
        if (!selNorm.startsWith("\n")) out = out.replaceFirst(RE_LEADING_NEWLINES, "")
        if (!selNorm.endsWith("\n")) out = out.replace(RE_TRAILING_NEWLINES, "")

        if (!isBlockSelection && hasTrailingCodeOnLine && out.trim().isNotEmpty()) {
            val outLines = out.split('\n').toMutableList()
            val lastIdx = outLines.lastIndex
            outLines[lastIdx] = CodeLexer.stripTrailingLineComment(outLines[lastIdx], languageId)
            out = outLines.joinToString("\n").trimEnd()
        }

        if (isBlockSelection && out.trim().isNotEmpty()) {
            val selLines = selNorm.split('\n')
            val origFirstLine = selLines.firstOrNull { it.trim().isNotEmpty() } ?: ""
            val origIndent = CodeLexer.leadingWhitespace(origFirstLine)
            val origFirstTrim = origFirstLine.trim()

            val outLines = out.split('\n').toMutableList()
            val outFirstIdx = outLines.indexOfFirst { it.trim().isNotEmpty() }
            if (origIndent.isNotEmpty() && outFirstIdx >= 0) {
                val outIndent = CodeLexer.leadingWhitespace(outLines[outFirstIdx])
                val nonEmptyIdxs = outLines.indices.filter { outLines[it].trim().isNotEmpty() }
                if (outIndent.isEmpty()) {
                    val matchIdx = if (origFirstTrim.isNotEmpty()) {
                        nonEmptyIdxs.firstOrNull { idx ->
                            idx > outFirstIdx &&
                                outLines[idx].trim() == origFirstTrim &&
                                outLines[idx].startsWith(origIndent)
                        }
                    } else {
                        null
                    }
                    val onlyLeadingCommentsBeforeMatch =
                        matchIdx != null &&
                            matchIdx > outFirstIdx &&
                            nonEmptyIdxs.filter { it < matchIdx }
                                .all { isTransformCommentLine(outLines[it].trim()) }

                    if (onlyLeadingCommentsBeforeMatch) {
                        for (idx in nonEmptyIdxs) {
                            if (idx < matchIdx && !outLines[idx].startsWith(origIndent)) {
                                outLines[idx] = origIndent + outLines[idx]
                            }
                        }
                    } else {
                        for (idx in nonEmptyIdxs) {
                            outLines[idx] = origIndent + outLines[idx]
                        }
                    }
                    out = outLines.joinToString("\n")
                } else if (
                    outIndent.startsWith(origIndent + origIndent) &&
                    nonEmptyIdxs.all { outLines[it].startsWith(origIndent) }
                ) {
                    for (idx in nonEmptyIdxs) {
                        outLines[idx] = outLines[idx].substring(origIndent.length)
                    }
                    out = outLines.joinToString("\n")
                }
            }
        }

        return normalizeForIdeaDocument(out)
    }
}
