package com.dsautocomplete.core.lexer

import com.dsautocomplete.core.model.BraceLineMetric
import com.dsautocomplete.core.model.BraceOpenEntry
import com.dsautocomplete.core.model.BraceScanResult
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.LexerState
import com.dsautocomplete.core.model.VerifyResult

object CodeLexer {

    private val RE_LEADING_WS = Regex("^[ \\t]*")
    private val RE_LEADING_INDENT_TOKEN = Regex("^([ \\t]+)\\S")
    private val RE_CPP_RAW_PREFIX = Regex("^R\"([^()\\s\\\\]{0,16})\\(")
    private val RE_STRIP_DOC_FIRST_STAR = Regex("^[ \\t]*\\*[ \\t]?")
    private val RE_STRIP_DOC_NEWLINE_STAR = Regex("\\r?\\n[ \\t]*\\*[ \\t]?")
    private val RE_TRIM_TRAIL_HWS = Regex("[ \\t]+\\z")
    private val RE_ONLY_STAR_OR_BLANK = Regex("^\\s*\\*?\\s*$")
    private val RE_LEADING_STAR_WS = Regex("^\\s*\\*?\\s*")
    private val RE_TAIL_ONLY_CLOSE = Regex("^[ \\t]*(?:\\*[ \\t]*)?$")
    private val RE_OMISSION_PLACEHOLDER = Regex(
        "^(?:(?://|#|--|/\\*+|\\*)\\s*(?:\\.\\.\\.|…)|(?:\\.\\.\\.|…)\\s*$|(?://|#|--|/\\*|\\*).*?(?:其余代码|其余部分|此处省略|代码略|代码同上|existing code|rest of (?:the )?(?:file|code)|unchanged code|omitted))",
        RegexOption.IGNORE_CASE,
    )
    private val RE_BLOCK_ELLIPSIS = Regex("^/\\*\\s*(?:\\.\\.\\.|…)\\s*\\*/$")
    private val RE_COMMENT_SLASH = Regex("^\\s*//")
    private val RE_COMMENT_DASH = Regex("^\\s*--(?:\\s|\\z)")
    private val RE_COMMENT_HASH = Regex("^\\s*#")
    private val RE_COMMENT_ANY = Regex("^\\s*(?:#|//|--(?:\\s|\\z))")

    private fun isIdentChar(ch: Char): Boolean {
        return ch in 'A'..'Z' || ch in 'a'..'z' || ch in '0'..'9' || ch == '_' || ch == '$'
    }

    private fun isAsciiAlpha(ch: Char): Boolean {
        return ch in 'a'..'z' || ch in 'A'..'Z'
    }

    private fun isAsciiDigit(ch: Char): Boolean {
        return ch in '0'..'9'
    }

    private fun isCppDigitSepChar(ch: Char): Boolean {
        return ch in '0'..'9' || ch in 'a'..'f' || ch in 'A'..'F' || ch == 'x' || ch == 'X' || ch == 'b' || ch == 'B'
    }

    private fun isCppNumericLiteralBefore(src: String, quoteIdx: Int): Boolean {
        if (quoteIdx <= 0 || !isCppDigitSepChar(src[quoteIdx - 1])) return false
        var k = quoteIdx - 1
        while (k > 0 && (isCppDigitSepChar(src[k - 1]) || src[k - 1] == '\'')) {
            k--
        }
        return isAsciiDigit(src[k]) && (k == 0 || !isIdentChar(src[k - 1]))
    }

    internal fun leadingWhitespace(line: String): String {
        val m = RE_LEADING_WS.find(line)
        return m?.value ?: ""
    }

    internal fun isCommentLine(s: String, languageId: String = ""): Boolean {
        if (languageId.isNotEmpty()) {
            val lang = DsConstants.normalizeLanguageId(languageId)
            if (lang in DsConstants.C_FAMILY_LANGS && lang !in DsConstants.HASH_COMMENT_LANGS) {
                return RE_COMMENT_SLASH.containsMatchIn(s)
            }
            if (lang in DsConstants.DASH_COMMENT_LANGS) {
                return RE_COMMENT_DASH.containsMatchIn(s)
            }
            if (lang in DsConstants.HASH_COMMENT_LANGS) {
                return RE_COMMENT_HASH.containsMatchIn(s)
            }
        }
        return RE_COMMENT_ANY.containsMatchIn(s)
    }

    internal fun detectIndentUnitInternal(
        doc: DocumentSnapshot,
        cursorIndent: String,
        compLines: List<String>,
    ): Pair<String, Int> {
        val docLines = doc.lines
        var tabCount = 0
        val spaceSizes = mutableListOf<Int>()
        val limit = minOf(docLines.size, 400)
        for (i in 0 until limit) {
            val m = RE_LEADING_INDENT_TOKEN.find(docLines[i]) ?: continue
            val ws = m.groupValues[1]
            if (ws.startsWith('\t')) {
                tabCount++
            } else {
                spaceSizes.add(ws.length)
            }
        }

        fun pickSpaces(sizes: List<Int>): Int? {
            val ge2 = sizes.filter { it >= 2 }
            if (ge2.isEmpty()) return null
            if (2 in ge2) return 2
            if (4 in ge2 || ge2.all { it % 4 == 0 }) return 4
            return ge2.min()
        }

        // Respect non-empty homogeneous cursorIndent style before global file majority
        if (cursorIndent.isNotEmpty() && cursorIndent.all { it == '\t' }) {
            return "\t" to 4
        }
        if (cursorIndent.isNotEmpty() && cursorIndent.all { it == ' ' }) {
            val fromDocSpaces = pickSpaces(spaceSizes)
            if (
                fromDocSpaces != null &&
                !(fromDocSpaces >= 4 && cursorIndent.length % 2 == 0 && cursorIndent.length % fromDocSpaces != 0)
            ) {
                return " ".repeat(fromDocSpaces) to fromDocSpaces
            }
            val compSpaceSizes = compLines.mapNotNull { line ->
                val ws = RE_LEADING_INDENT_TOKEN.find(line)?.groupValues?.get(1) ?: return@mapNotNull null
                if (ws.all { it == ' ' }) ws.length else null
            }
            val fromCompSpaces = pickSpaces(compSpaceSizes)
            if (fromCompSpaces != null && cursorIndent.length % fromCompSpaces == 0) {
                return " ".repeat(fromCompSpaces) to fromCompSpaces
            }
            val n = cursorIndent.length
            val unit = if (n % 4 == 0) 4 else if (n % 2 == 0) 2 else 4
            return " ".repeat(unit) to unit
        }

        if (tabCount > 0 && tabCount > spaceSizes.size) return "\t" to 4

        pickSpaces(spaceSizes)?.let { return " ".repeat(it) to it }

        if (cursorIndent.startsWith('\t')) return "\t" to 4
        if (cursorIndent.isNotEmpty() && cursorIndent.all { it == ' ' }) {
            val n = cursorIndent.length
            val unit = if (n % 4 == 0) 4 else if (n % 2 == 0) 2 else 4
            return " ".repeat(unit) to unit
        }

        val compIndents = compLines.mapNotNull { line ->
            RE_LEADING_INDENT_TOKEN.find(line)?.groupValues?.get(1)
        }
        if (compIndents.any { it.startsWith('\t') }) return "\t" to 4
        pickSpaces(compIndents.map { it.length })?.let { return " ".repeat(it) to it }
        return "    " to 4
    }

    fun isInsideStringOrCommentState(state: LexerState): Boolean {
        return state.quote != null ||
            state.templateBacktick ||
            state.inBlockComment ||
            state.inTextBlock ||
            state.inRawStringDelim.isNotEmpty() ||
            state.inCsharpVerbatim ||
            state.inLineComment ||
            state.inTripleSingle ||
            state.inRegex
    }

    fun canStartJsRegex(tokens: List<String>, hasCodeBeforeOnLine: Boolean): Boolean {
        if (tokens.isEmpty() || !hasCodeBeforeOnLine) return true
        val prev = tokens[tokens.size - 1]
        val prev2 = if (tokens.size >= 2) tokens[tokens.size - 2] else ""
        if ((prev == "+" && prev2 == "+") || (prev == "-" && prev2 == "-")) return false
        return prev in DsConstants.REGEX_PREFIX_TOKENS
    }

    fun scanJsRegexLiteral(line: String, startIdx: Int): Int {
        val n = line.length
        if (startIdx < 0 || startIdx >= n) return -1
        var i = startIdx + 1
        var inClass = false
        var hasBody = false
        while (i < n) {
            val ch = line[i]
            if (ch == '\n' || ch == '\r') return -1
            if (ch == '\\') {
                if (i + 1 >= n || line[i + 1] == '\n' || line[i + 1] == '\r') return -1
                hasBody = true
                i += 2
                continue
            }
            if (ch == '[') {
                inClass = true
                hasBody = true
                i++
                continue
            }
            if (ch == ']' && inClass) {
                inClass = false
                hasBody = true
                i++
                continue
            }
            if (ch == '/' && !inClass) {
                if (!hasBody) return -1
                i++
                while (i < n && isAsciiAlpha(line[i])) i++
                return i
            }
            hasBody = true
            i++
        }
        return -1
    }

    fun scanCodeBrackets(
        text: String,
        languageId: String,
        initialState: LexerState? = null,
    ): BraceScanResult {
        val normText = if ('\r' in text) text.replace("\r\n", "\n").replace("\r", "\n") else text
        val lang = DsConstants.normalizeLanguageId(languageId)
        val isPython = lang == "python"
        val isRust = lang == "rust"
        val isGo = lang == "go"
        val isJava = lang == "java"
        val isJson = lang == "json"
        val isCpp = lang == "cpp" || lang == "c"
        val isCsharp = lang == "csharp"
        val isPhp = lang == "php"
        val isJsTs = lang == "javascript" ||
            lang == "typescript" ||
            lang == "javascriptreact" ||
            lang == "typescriptreact"
        val isTripleEscaped = isJava || isPython || lang == "groovy" || lang == "swift" || lang == "dart"
        val isTripleRaw = lang == "kotlin" || lang == "scala" || isCsharp
        val isHashLang = lang in DsConstants.HASH_COMMENT_LANGS
        val isSlashLine = lang in DsConstants.C_FAMILY_LANGS || lang in DsConstants.SLASH_LINE_EXTRA_LANGS || lang.isEmpty()
        val isSlashBlock = lang in DsConstants.C_FAMILY_LANGS || lang in DsConstants.SLASH_BLOCK_EXTRA_LANGS || lang.isEmpty()
        val isDashLang = lang in DsConstants.DASH_COMMENT_LANGS

        var inBlockComment = initialState?.inBlockComment ?: false
        var blockCommentIsDoc = initialState?.blockCommentIsDoc ?: false
        var blockCloseDelim = initialState?.blockCloseDelim ?: ""
        var inLineComment = initialState?.inLineComment ?: false
        var inTextBlock = initialState?.inTextBlock ?: false
        var inTripleSingle = initialState?.inTripleSingle ?: false
        var textBlockEscaped = initialState?.textBlockEscaped ?: isTripleEscaped
        var inQuote: Char? = initialState?.quote
        var quoteMultiLine = initialState?.quoteMultiLine ?: isPhp
        var quoteEscape = initialState?.quoteEscape ?: !(isGo && inQuote == '`')
        var rawCloseDelim = initialState?.inRawStringDelim ?: ""
        var inCsharpVerbatim = initialState?.inCsharpVerbatim ?: false
        var inTemplate = initialState?.templateBacktick ?: false
        val templateExprBraceStack = initialState?.templateExprBraceStack?.toMutableList() ?: mutableListOf()
        var inRegex = initialState?.inRegex ?: false
        var regexInClass = initialState?.regexInClass ?: false
        var regexHasBody = initialState?.regexHasBody ?: false
        var escapeNext = initialState?.escapeNext ?: false
        var lineHasNonWsBefore = initialState?.lineHasNonWsBefore ?: false
        val lastTokens = initialState?.prevTokens?.takeLast(2)?.toMutableList() ?: mutableListOf()

        val initTemplateDepth = templateExprBraceStack.size
        fun pushToken(tok: String) {
            lastTokens.add(tok)
            if (lastTokens.size > 2) lastTokens.removeAt(0)
        }

        val lines = normText.split('\n')
        val lineIndents = lines.map { leadingWhitespace(it) }
        val lineMetrics = mutableListOf<BraceLineMetric>()
        val openBraceStack = mutableListOf<BraceOpenEntry>()
        val unmatchedCloses = mutableListOf<BraceOpenEntry>()

        var openBraces = 0
        var closeBraces = 0
        var parenDelta = 0
        var bracketDelta = 0
        var braceDepth = 0
        var minParenDepth = 0
        var minBracketDepth = 0
        var minBraceDepth = 0

        var line = 0
        var lineStartIdx = 0
        var lineOpenBraces = 0
        var lineCloseBraces = 0
        var lineBraceDelta = 0
        var lineMinDepth = 0
        val lineOpenBraceCols = mutableListOf<Int>()
        var lineFirstCloseCol: Int? = null
        var lastCodeToken = ""

        fun flushLine() {
            val metric = BraceLineMetric(
                openBraceCount = lineOpenBraces,
                closeBraceCount = lineCloseBraces,
                braceDelta = lineBraceDelta,
                openBraceCols = lineOpenBraceCols.toList(),
                firstCloseCol = lineFirstCloseCol,
            ).also {
                it.endsWithCodeOpenBrace = (lastCodeToken == "{")
                it.indent = lineIndents.getOrElse(line) { "" }
                it.minDepth = lineMinDepth
            }
            lineMetrics.add(metric)
            lineOpenBraces = 0
            lineCloseBraces = 0
            lineBraceDelta = 0
            lineMinDepth = 0
            lineOpenBraceCols.clear()
            lineFirstCloseCol = null
            lastCodeToken = ""
            lineHasNonWsBefore = false
            line++
        }

        val n = normText.length
        var i = 0
        while (i < n) {
            val c = normText[i]

            if (inLineComment) {
                if (c == '\n') {
                    inLineComment = false
                    flushLine()
                    lineStartIdx = i + 1
                }
                i++
                continue
            }

            if (inBlockComment) {
                if (c == '\n') {
                    flushLine()
                    lineStartIdx = i + 1
                    i++
                    continue
                }
                val closeDelim = blockCloseDelim.ifEmpty { "*/" }
                if (normText.startsWith(closeDelim, i)) {
                    inBlockComment = false
                    blockCommentIsDoc = false
                    blockCloseDelim = ""
                    i += closeDelim.length
                    continue
                }
                i++
                continue
            }

            if (inTextBlock || inTripleSingle) {
                val delim = if (inTextBlock) "\"\"\"" else "'''"
                if (c == '\n') {
                    escapeNext = false
                    flushLine()
                    lineStartIdx = i + 1
                    i++
                    continue
                }
                if (escapeNext) {
                    escapeNext = false
                    i++
                    continue
                }
                if (textBlockEscaped && c == '\\') {
                    escapeNext = true
                    i++
                    continue
                }
                if (normText.startsWith(delim, i)) {
                    inTextBlock = false
                    inTripleSingle = false
                    textBlockEscaped = false
                    lastCodeToken = "\""
                    lineHasNonWsBefore = true
                    pushToken(delim)
                    i += 3
                    continue
                }
                i++
                continue
            }

            if (rawCloseDelim.isNotEmpty()) {
                if (c == '\n') {
                    flushLine()
                    lineStartIdx = i + 1
                    i++
                    continue
                }
                if (normText.startsWith(rawCloseDelim, i)) {
                    val dlen = rawCloseDelim.length
                    rawCloseDelim = ""
                    lastCodeToken = "\""
                    lineHasNonWsBefore = true
                    pushToken("\"\"")
                    i += dlen
                    continue
                }
                i++
                continue
            }

            if (inCsharpVerbatim) {
                if (c == '\n') {
                    flushLine()
                    lineStartIdx = i + 1
                    i++
                    continue
                }
                if (c == '"') {
                    if (normText.getOrNull(i + 1) == '"') {
                        i += 2
                        continue
                    }
                    inCsharpVerbatim = false
                    lastCodeToken = "\""
                    lineHasNonWsBefore = true
                    pushToken("\"\"")
                    i++
                    continue
                }
                i++
                continue
            }

            if (inTemplate) {
                if (c == '\n') {
                    escapeNext = false
                    flushLine()
                    lineStartIdx = i + 1
                    i++
                    continue
                }
                if (escapeNext) {
                    escapeNext = false
                    i++
                    continue
                }
                if (c == '\\') {
                    escapeNext = true
                    i++
                    continue
                }
                if (c == '$' && normText.getOrNull(i + 1) == '{') {
                    inTemplate = false
                    templateExprBraceStack.add(0)
                    lastCodeToken = "\${"
                    lineHasNonWsBefore = true
                    pushToken("\${")
                    i += 2
                    continue
                }
                if (c == '`') {
                    inTemplate = false
                    lastCodeToken = "`"
                    lineHasNonWsBefore = true
                    pushToken("`")
                    i++
                    continue
                }
                i++
                continue
            }

            val activeQuote = inQuote
            if (activeQuote != null) {
                if (c == '\n') {
                    val escapedNl = escapeNext
                    escapeNext = false
                    if (!quoteMultiLine && !escapedNl) {
                        inQuote = null
                        quoteEscape = false
                    }
                    flushLine()
                    lineStartIdx = i + 1
                    i++
                    continue
                }
                if (escapeNext) {
                    escapeNext = false
                    i++
                    continue
                }
                if (quoteEscape && c == '\\') {
                    escapeNext = true
                    i++
                    continue
                }
                if (c == activeQuote) {
                    inQuote = null
                    quoteMultiLine = false
                    quoteEscape = false
                    lastCodeToken = activeQuote.toString()
                    lineHasNonWsBefore = true
                    pushToken("$activeQuote$activeQuote")
                    i++
                    continue
                }
                i++
                continue
            }

            if (inRegex) {
                if (c == '\n') {
                    inRegex = false
                    regexInClass = false
                    regexHasBody = false
                    escapeNext = false
                    flushLine()
                    lineStartIdx = i + 1
                    i++
                    continue
                }
                if (escapeNext) {
                    escapeNext = false
                    regexHasBody = true
                    i++
                    continue
                }
                if (c == '\\') {
                    escapeNext = true
                    regexHasBody = true
                    i++
                    continue
                }
                if (c == '[') {
                    regexInClass = true
                    regexHasBody = true
                    i++
                    continue
                }
                if (c == ']' && regexInClass) {
                    regexInClass = false
                    regexHasBody = true
                    i++
                    continue
                }
                if (c == '/' && !regexInClass) {
                    inRegex = false
                    regexHasBody = false
                    i++
                    while (i < n && isAsciiAlpha(normText[i])) i++
                    lastCodeToken = "/"
                    lineHasNonWsBefore = true
                    pushToken("/re/")
                    continue
                }
                regexHasBody = true
                i++
                continue
            }

            // Code context
            if (c == '\n') {
                flushLine()
                lineStartIdx = i + 1
                i++
                continue
            }
            if (c == ' ' || c == '\t') {
                i++
                continue
            }

            if (isSlashLine && c == '/' && normText.getOrNull(i + 1) == '/') {
                inLineComment = true
                i += 2
                continue
            }
            if (isSlashBlock && c == '/' && normText.getOrNull(i + 1) == '*') {
                inBlockComment = true
                blockCommentIsDoc = normText.getOrNull(i + 2) == '*' && normText.getOrNull(i + 3) != '/'
                blockCloseDelim = "*/"
                i += 2
                continue
            }
            if (isHashLang && c == '#') {
                inLineComment = true
                i++
                continue
            }
            if (isDashLang && c == '-' && normText.getOrNull(i + 1) == '-') {
                if (lang == "lua" && normText.startsWith("--[[", i)) {
                    inBlockComment = true
                    blockCommentIsDoc = false
                    blockCloseDelim = "]]"
                    i += 4
                } else {
                    inLineComment = true
                    i += 2
                }
                continue
            }

            if (
                isJsTs &&
                c == '/' &&
                normText.getOrNull(i + 1) != '/' &&
                normText.getOrNull(i + 1) != '*' &&
                normText.getOrNull(i - 1) != '<' &&
                lastTokens.lastOrNull() != "<" &&
                canStartJsRegex(lastTokens, lineHasNonWsBefore)
            ) {
                val regexEnd = scanJsRegexLiteral(normText, i)
                if (regexEnd > i) {
                    lastCodeToken = "/"
                    lineHasNonWsBefore = true
                    pushToken(normText.substring(i, regexEnd))
                    i = regexEnd
                    continue
                }
                if (normText.getOrNull(i + 1) != '>' && normText.indexOf('\n', i + 1) < 0) {
                    inRegex = true
                    regexInClass = false
                    regexHasBody = false
                    i++
                    continue
                }
            }

            if (
                isPython &&
                (c == 'r' || c == 'R') &&
                (normText.startsWith("\"\"\"", i + 1) || normText.startsWith("'''", i + 1)) &&
                (i == 0 || !isIdentChar(normText[i - 1]))
            ) {
                if (normText.startsWith("\"\"\"", i + 1)) inTextBlock = true else inTripleSingle = true
                textBlockEscaped = false
                lastCodeToken = normText[i + 1].toString()
                lineHasNonWsBefore = true
                i += 4
                continue
            }

            if ((isTripleEscaped || isTripleRaw) && normText.startsWith("\"\"\"", i)) {
                inTextBlock = true
                textBlockEscaped = isTripleEscaped
                lastCodeToken = "\""
                lineHasNonWsBefore = true
                i += 3
                continue
            }
            if ((isPython || lang == "dart") && normText.startsWith("'''", i)) {
                inTripleSingle = true
                textBlockEscaped = true
                lastCodeToken = "'"
                lineHasNonWsBefore = true
                i += 3
                continue
            }

            if (
                isRust &&
                (c == 'r' || ((c == 'b' || c == 'c') && normText.getOrNull(i + 1) == 'r')) &&
                (i == 0 || !isIdentChar(normText[i - 1]))
            ) {
                var j = if (c == 'r') i + 1 else i + 2
                var hashes = 0
                while (j < n && normText[j] == '#') {
                    hashes++
                    j++
                }
                if (j < n && normText[j] == '"') {
                    rawCloseDelim = "\"" + "#".repeat(hashes)
                    lastCodeToken = "\""
                    lineHasNonWsBefore = true
                    i = j + 1
                    continue
                }
            }

            if (
                isCpp &&
                c == 'R' &&
                normText.getOrNull(i + 1) == '"' &&
                (i == 0 || !isIdentChar(normText[i - 1]))
            ) {
                val m = RE_CPP_RAW_PREFIX.find(normText.substring(i, minOf(n, i + 32)))
                if (m != null) {
                    rawCloseDelim = ")" + m.groupValues[1] + "\""
                    lastCodeToken = "\""
                    lineHasNonWsBefore = true
                    i += m.value.length
                    continue
                }
            }

            if (
                isCsharp &&
                ((c == '@' && normText.getOrNull(i + 1) == '"') ||
                    ((c == '$' || c == '@') &&
                        (normText.getOrNull(i + 1) == '@' || normText.getOrNull(i + 1) == '$') &&
                        normText.getOrNull(i + 2) == '"'))
            ) {
                inCsharpVerbatim = true
                lastCodeToken = "\""
                lineHasNonWsBefore = true
                i += if (c == '@' && normText.getOrNull(i + 1) == '"') 2 else 3
                continue
            }

            if (isJsTs && c == '`') {
                inTemplate = true
                lastCodeToken = "`"
                lineHasNonWsBefore = true
                i++
                continue
            }

            if (isGo && c == '`') {
                inQuote = '`'
                quoteMultiLine = true
                quoteEscape = false
                lastCodeToken = "`"
                lineHasNonWsBefore = true
                i++
                continue
            }

            if (c == '"') {
                inQuote = '"'
                quoteMultiLine = isPhp
                quoteEscape = true
                lastCodeToken = "\""
                lineHasNonWsBefore = true
                i++
                continue
            }

            if (c == '\'' && !isJson) {
                if (
                    isCpp &&
                    isCppNumericLiteralBefore(normText, i) &&
                    i + 1 < n &&
                    isCppDigitSepChar(normText[i + 1])
                ) {
                    i++
                    continue
                }
                if (isRust) {
                    val next1 = normText.getOrNull(i + 1)
                    val next2 = normText.getOrNull(i + 2)
                    val isCharLiteral = next1 == '\\' || (next2 == '\'' && next1 != '\'' && next1 != '\n')
                    if (!isCharLiteral) {
                        var j = i + 1
                        while (j < n && isIdentChar(normText[j])) j++
                        val tok = normText.substring(i, j)
                        lastCodeToken = if (tok.isNotEmpty()) tok.last().toString() else ""
                        lineHasNonWsBefore = true
                        pushToken(tok)
                        i = j
                        continue
                    }
                }
                inQuote = '\''
                quoteMultiLine = isPhp
                quoteEscape = true
                lastCodeToken = "'"
                lineHasNonWsBefore = true
                i++
                continue
            }

            if (isIdentChar(c)) {
                val start = i
                i++
                while (i < n && isIdentChar(normText[i])) i++
                lastCodeToken = normText[i - 1].toString()
                lineHasNonWsBefore = true
                pushToken(normText.substring(start, i))
                continue
            }

            if (c == '{') {
                if (isJsTs && templateExprBraceStack.isNotEmpty()) {
                    templateExprBraceStack[templateExprBraceStack.lastIndex]++
                }
                openBraces++
                braceDepth++
                lineOpenBraces++
                lineBraceDelta++
                val col = i - lineStartIdx
                lineOpenBraceCols.add(col)
                openBraceStack.add(
                    BraceOpenEntry(line = line, col = col).also {
                        it.indent = lineIndents.getOrElse(line) { "" }
                    },
                )
                lastCodeToken = "{"
                lineHasNonWsBefore = true
                pushToken("{")
                i++
                continue
            }

            if (c == '}') {
                if (isJsTs && templateExprBraceStack.isNotEmpty()) {
                    val topIdx = templateExprBraceStack.lastIndex
                    if (templateExprBraceStack[topIdx] == 0) {
                        templateExprBraceStack.removeAt(topIdx)
                        inTemplate = true
                        lastCodeToken = "}"
                        lineHasNonWsBefore = true
                        pushToken("}")
                        i++
                        continue
                    }
                    templateExprBraceStack[topIdx]--
                }
                closeBraces++
                braceDepth--
                lineCloseBraces++
                lineBraceDelta--
                if (braceDepth < minBraceDepth) minBraceDepth = braceDepth
                if (lineBraceDelta < lineMinDepth) lineMinDepth = lineBraceDelta
                val col = i - lineStartIdx
                if (lineFirstCloseCol == null) lineFirstCloseCol = col
                if (openBraceStack.isNotEmpty()) {
                    openBraceStack.removeAt(openBraceStack.lastIndex)
                } else {
                    unmatchedCloses.add(
                        BraceOpenEntry(line = line, col = col).also {
                            it.indent = lineIndents.getOrElse(line) { "" }
                        },
                    )
                }
                lastCodeToken = "}"
                lineHasNonWsBefore = true
                pushToken("}")
                i++
                continue
            }

            when (c) {
                '(' -> parenDelta++
                ')' -> {
                    parenDelta--
                    if (parenDelta < minParenDepth) minParenDepth = parenDelta
                }
                '[' -> bracketDelta++
                ']' -> {
                    bracketDelta--
                    if (bracketDelta < minBracketDepth) minBracketDepth = bracketDelta
                }
            }

            lastCodeToken = c.toString()
            lineHasNonWsBefore = true
            pushToken(c.toString())
            i++
        }

        flushLine()

        val unterminatedString = inQuote != null ||
            inTextBlock ||
            inTripleSingle ||
            rawCloseDelim.isNotEmpty() ||
            inCsharpVerbatim ||
            inTemplate ||
            templateExprBraceStack.size > initTemplateDepth ||
            inRegex

        val endState = LexerState(
            quote = inQuote,
            templateBacktick = inTemplate,
            templateExprBraceStack = templateExprBraceStack,
            inBlockComment = inBlockComment,
            blockCommentIsDoc = blockCommentIsDoc,
            inTextBlock = inTextBlock,
            inRawStringDelim = rawCloseDelim,
            inCsharpVerbatim = inCsharpVerbatim,
            prevTokens = lastTokens,
        ).also {
            it.blockCloseDelim = blockCloseDelim
            it.inLineComment = inLineComment
            it.inTripleSingle = inTripleSingle
            it.textBlockEscaped = textBlockEscaped
            it.quoteMultiLine = quoteMultiLine
            it.quoteEscape = quoteEscape
            it.inRegex = inRegex
            it.regexInClass = regexInClass
            it.regexHasBody = regexHasBody
            it.escapeNext = escapeNext
            it.lineHasNonWsBefore = lineHasNonWsBefore
        }

        return BraceScanResult(
            parenDelta = parenDelta,
            bracketDelta = bracketDelta,
            braceDelta = openBraces - closeBraces,
            minParenDepth = minParenDepth,
            minBracketDepth = minBracketDepth,
            minBraceDepth = minBraceDepth,
            openBraceStack = openBraceStack,
            unmatchedCloseBraces = unmatchedCloses.size,
            lineMetrics = lineMetrics,
            unterminatedString = unterminatedString,
            endState = endState,
        ).also {
            it.openBracesCount = openBraces
            it.closeBracesCount = closeBraces
            it.unmatchedCloseEntries = unmatchedCloses
        }
    }

    private fun scanCodeLexemesInternal(
        src: String,
        languageId: String,
        stopOnLineComment: Boolean = false,
    ): Pair<List<String>, Int> {
        val text = if ('\r' in src) src.replace("\r\n", "\n").replace("\r", "\n") else src
        val lang = DsConstants.normalizeLanguageId(languageId)
        val isPython = lang == "python"
        val isRust = lang == "rust"
        val isGo = lang == "go"
        val isJava = lang == "java"
        val isCpp = lang == "cpp" || lang == "c"
        val isCsharp = lang == "csharp"
        val isJsTs = lang == "javascript" ||
            lang == "typescript" ||
            lang == "javascriptreact" ||
            lang == "typescriptreact"
        val isSingleLineStringLang = isJava ||
            isJsTs ||
            isPython ||
            isGo ||
            isRust ||
            lang == "c" ||
            lang == "cpp" ||
            lang == "csharp" ||
            lang == "kotlin"
        val isTripleEscaped = isPython || isJava || lang == "groovy" || lang == "swift" || lang == "dart"
        val isTripleRaw = lang == "kotlin" || lang == "scala" || lang == "csharp"
        val isHashLang = lang in DsConstants.HASH_COMMENT_LANGS
        val isSlashLine = lang in DsConstants.C_FAMILY_LANGS || lang in DsConstants.SLASH_LINE_EXTRA_LANGS || lang.isEmpty()
        val isSlashBlock = lang in DsConstants.C_FAMILY_LANGS || lang in DsConstants.SLASH_BLOCK_EXTRA_LANGS || lang.isEmpty()
        val isDashLang = lang in DsConstants.DASH_COMMENT_LANGS
        val isHtmlLang = lang == "html" || lang == "xml" || lang == "svg" || lang == "vue" || lang == "svelte"

        val tokens = mutableListOf<String>()
        val n = text.length
        var i = 0
        var parenDepth = 0
        var lineHasNonWsBefore = false

        while (i < n) {
            val c = text[i]
            if (c == '\n') {
                lineHasNonWsBefore = false
                i++
                continue
            }
            if (c == ' ' || c == '\t') {
                i++
                continue
            }

            if (isSlashLine && c == '/' && text.getOrNull(i + 1) == '/') {
                if (stopOnLineComment) return tokens to i
                while (i < n && text[i] != '\n') i++
                continue
            }
            if (isSlashBlock && c == '/' && text.getOrNull(i + 1) == '*') {
                i += 2
                while (i < n && !(text[i] == '*' && text.getOrNull(i + 1) == '/')) i++
                if (i < n) i += 2
                continue
            }
            if (isHashLang && c == '#') {
                if (stopOnLineComment) return tokens to i
                while (i < n && text[i] != '\n') i++
                continue
            }
            if (isDashLang && c == '-' && text.getOrNull(i + 1) == '-') {
                if (lang == "lua" && text.startsWith("--[[", i)) {
                    i += 4
                    val endIdx = text.indexOf("]]", i)
                    i = if (endIdx >= 0) endIdx + 2 else n
                    continue
                }
                if (stopOnLineComment) return tokens to i
                while (i < n && text[i] != '\n') i++
                continue
            }
            if (isHtmlLang && c == '<' && text.startsWith("<!--", i)) {
                val endIdx = text.indexOf("-->", i + 4)
                i = if (endIdx >= 0) endIdx + 3 else n
                continue
            }

            if (
                isJsTs &&
                c == '/' &&
                text.getOrNull(i + 1) != '/' &&
                text.getOrNull(i + 1) != '*' &&
                canStartJsRegex(tokens, lineHasNonWsBefore)
            ) {
                val regexEnd = scanJsRegexLiteral(text, i)
                if (regexEnd > i) {
                    tokens.add(text.substring(i, regexEnd))
                    lineHasNonWsBefore = true
                    i = regexEnd
                    continue
                }
            }

            if (isPython && parenDepth == 0 && !lineHasNonWsBefore) {
                var qStart = i
                if (
                    (c == 'r' || c == 'R' || c == 'u' || c == 'U') &&
                    (text.startsWith("\"\"\"", i + 1) || text.startsWith("'''", i + 1))
                ) {
                    qStart = i + 1
                }
                val delim = when {
                    text.startsWith("\"\"\"", qStart) -> "\"\"\""
                    text.startsWith("'''", qStart) -> "'''"
                    else -> ""
                }
                if (delim.isNotEmpty()) {
                    var j = qStart + 3
                    while (j < n) {
                        if (text[j] == '\\') {
                            j += 2
                            continue
                        }
                        if (text.startsWith(delim, j)) {
                            j += 3
                            break
                        }
                        j++
                    }
                    var k = j
                    while (k < n && (text[k] == ' ' || text[k] == '\t')) k++
                    if (k >= n || text[k] == '\n' || text[k] == '#') {
                        while (k < n && text[k] != '\n') k++
                        i = k
                        continue
                    }
                }
            }

            if (
                (isTripleEscaped && (text.startsWith("\"\"\"", i) || (isPython && text.startsWith("'''", i)))) ||
                (isTripleRaw && text.startsWith("\"\"\"", i))
            ) {
                val delim = text.substring(i, minOf(n, i + 3))
                val start = i
                i += 3
                while (i < n) {
                    if (isTripleEscaped && text[i] == '\\') {
                        i += 2
                        continue
                    }
                    if (text.startsWith(delim, i)) {
                        i += 3
                        break
                    }
                    i++
                }
                tokens.add(text.substring(start, minOf(i, n)))
                lineHasNonWsBefore = true
                continue
            }

            if (
                isRust &&
                (c == 'r' || ((c == 'b' || c == 'c') && text.getOrNull(i + 1) == 'r')) &&
                (i == 0 || !isIdentChar(text[i - 1]))
            ) {
                var j = if (c == 'r') i + 1 else i + 2
                var hashes = 0
                while (j < n && text[j] == '#') {
                    hashes++
                    j++
                }
                if (j < n && text[j] == '"') {
                    val start = i
                    i = j + 1
                    val closing = "\"" + "#".repeat(hashes)
                    val endIdx = text.indexOf(closing, i)
                    i = if (endIdx >= 0) endIdx + closing.length else n
                    tokens.add(text.substring(start, i))
                    lineHasNonWsBefore = true
                    continue
                }
            }

            if (
                isCpp &&
                c == 'R' &&
                text.getOrNull(i + 1) == '"' &&
                (i == 0 || !isIdentChar(text[i - 1]))
            ) {
                val m = RE_CPP_RAW_PREFIX.find(text.substring(i, minOf(n, i + 32)))
                if (m != null) {
                    val start = i
                    val closing = ")" + m.groupValues[1] + "\""
                    val endIdx = text.indexOf(closing, i + m.value.length)
                    i = if (endIdx >= 0) endIdx + closing.length else n
                    tokens.add(text.substring(start, i))
                    lineHasNonWsBefore = true
                    continue
                }
            }

            if (
                isCsharp &&
                ((c == '@' && text.getOrNull(i + 1) == '"') ||
                    ((c == '$' || c == '@') &&
                        (text.getOrNull(i + 1) == '@' || text.getOrNull(i + 1) == '$') &&
                        text.getOrNull(i + 2) == '"'))
            ) {
                val start = i
                i += if (c == '@' && text.getOrNull(i + 1) == '"') 2 else 3
                while (i < n) {
                    if (text[i] == '"') {
                        if (text.getOrNull(i + 1) == '"') {
                            i += 2
                            continue
                        }
                        i++
                        break
                    }
                    i++
                }
                tokens.add(text.substring(start, minOf(i, n)))
                lineHasNonWsBefore = true
                continue
            }

            if (
                c == '\'' &&
                isCpp &&
                isCppNumericLiteralBefore(text, i) &&
                i + 1 < n &&
                isCppDigitSepChar(text[i + 1])
            ) {
                tokens.add("'")
                lineHasNonWsBefore = true
                i++
                continue
            }

            if (
                c == '"' ||
                (c == '`' && (isJsTs || isGo)) ||
                (c == '\'' && (!isRust || text.getOrNull(i + 1) == '\\' || text.getOrNull(i + 2) == '\''))
            ) {
                val quote = c
                val start = i
                i++
                val allowEscape = !(isGo && quote == '`')
                while (i < n) {
                    if (allowEscape && text[i] == '\\') {
                        i += 2
                        continue
                    }
                    if (text[i] == '\n' && quote != '`' && isSingleLineStringLang) break
                    if (text[i] == quote) {
                        i++
                        break
                    }
                    i++
                }
                tokens.add(text.substring(start, minOf(i, n)))
                lineHasNonWsBefore = true
                continue
            }

            if (isIdentChar(c)) {
                val start = i
                i++
                while (i < n && isIdentChar(text[i])) i++
                tokens.add(text.substring(start, i))
                lineHasNonWsBefore = true
                continue
            }

            if (c == '(' || c == '[' || c == '{') {
                parenDepth++
            } else if (c == ')' || c == ']' || c == '}') {
                parenDepth = maxOf(0, parenDepth - 1)
            }
            tokens.add(c.toString())
            lineHasNonWsBefore = true
            i++
        }
        return tokens to -1
    }

    fun scanCodeLexemes(text: String, languageId: String): List<String> {
        return scanCodeLexemesInternal(text, languageId, stopOnLineComment = false).first
    }

    fun stripTrailingLineComment(line: String, languageId: String): String {
        val (_, lineCommentIndex) = scanCodeLexemesInternal(line, languageId, stopOnLineComment = true)
        return if (lineCommentIndex >= 0) line.substring(0, lineCommentIndex).trimEnd() else line
    }

    private fun hasOmissionPlaceholder(originalText: String, candidateText: String): Boolean {
        val origLines = originalText
            .replace("\r\n", "\n")
            .replace("\r", "\n")
            .split('\n')
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .toHashSet()
        val candLines = candidateText
            .replace("\r\n", "\n")
            .replace("\r", "\n")
            .split('\n')
        for (raw in candLines) {
            val t = raw.trim()
            if (t.isEmpty() || t in origLines) continue
            if (RE_OMISSION_PLACEHOLDER.containsMatchIn(t) || RE_BLOCK_ELLIPSIS.matches(t)) {
                return true
            }
        }
        return false
    }

    fun verifyCodePreserved(origText: String, newText: String, languageId: String): VerifyResult {
        val orig = origText.replace("\r\n", "\n").replace("\r", "\n")
        val cand = newText.replace("\r\n", "\n").replace("\r", "\n")
        if (cand.isBlank()) return VerifyResult(ok = false, reason = "empty")
        if (hasOmissionPlaceholder(orig, cand)) return VerifyResult(ok = false, reason = "placeholder")

        val origTokens = scanCodeLexemes(orig, languageId)
        val candTokens = scanCodeLexemes(cand, languageId)
        if (origTokens.isEmpty()) {
            return if (candTokens.isEmpty()) VerifyResult(ok = true) else VerifyResult(ok = false, reason = "code_added")
        }
        if (candTokens == origTokens) {
            return VerifyResult(ok = true)
        }
        return VerifyResult(ok = false, reason = "code_modified")
    }

    private fun cleanSingleDocCommentBlock(block: String): String {
        val eol = if ("\r\n" in block) "\r\n" else "\n"
        val normBlock = if ('\r' in block) block.replace("\r\n", "\n").replace("\r", "\n") else block
        if (normBlock.length < 5 || !normBlock.startsWith("/**") || !normBlock.endsWith("*/")) {
            return block
        }
        val rawInner = normBlock.substring(3, normBlock.length - 2)
        val origLines = rawInner.split('\n')

        fun stripTags(s: String): String {
            val afterInline = DsConstants.RE_JAVADOC_INLINE_CODE.replace(s) { m ->
                val ws = m.groupValues[1]
                val body = m.groupValues[2]
                if ('\n' in ws) body.replaceFirst(RE_STRIP_DOC_FIRST_STAR, "") else body
            }
            val afterLink = DsConstants.RE_JAVADOC_LINK.replace(afterInline) { m ->
                val target = m.groupValues[1]
                val label = m.groupValues[2]
                val cleanTarget = target.replace(RE_STRIP_DOC_NEWLINE_STAR, "").trim()
                val cleanLabel = label
                    .replace(RE_STRIP_DOC_NEWLINE_STAR, " ")
                    .replaceFirst(RE_STRIP_DOC_FIRST_STAR, "")
                    .trim()
                cleanLabel.ifEmpty { cleanTarget }
            }
            return afterLink.replace(DsConstants.RE_JAVADOC_HTML_TAG, "")
        }

        if (origLines.size == 1) {
            val cleaned = stripTags(rawInner)
            if (cleaned == rawInner) return block
            val trimmed = cleaned.trim()
            return if (trimmed.isNotEmpty()) "/** $trimmed */" else ""
        }

        val text = stripTags(rawInner)
        if (text == rawInner) return block

        val cleanedLines = text.split('\n')
        val headLine = cleanedLines[0].replace(RE_TRIM_TRAIL_HWS, "")
        val rawTail = cleanedLines[cleanedLines.lastIndex]
        val tailIsOnlyClose = RE_TAIL_ONLY_CLOSE.matches(rawTail)
        val closeIndent = leadingWhitespace(rawTail)
        val tailContent = if (tailIsOnlyClose) "" else rawTail.replace(RE_TRIM_TRAIL_HWS, "")

        val origMiddle = origLines.subList(1, origLines.size - 1)
        val middleLines = cleanedLines.subList(1, cleanedLines.size - 1)
        val sameLineCount = cleanedLines.size == origLines.size
        val keptMiddle = mutableListOf<String>()

        for (k in middleLines.indices) {
            val line = middleLines[k].replace(RE_TRIM_TRAIL_HWS, "")
            val isNowBlank = RE_ONLY_STAR_OR_BLANK.matches(line)
            if (isNowBlank) {
                val wasOrigBlank = sameLineCount && RE_ONLY_STAR_OR_BLANK.matches(origMiddle[k])
                if (!wasOrigBlank) continue
                if (keptMiddle.isNotEmpty() && RE_ONLY_STAR_OR_BLANK.matches(keptMiddle.last())) continue
                keptMiddle.add(line)
            } else {
                keptMiddle.add(line)
            }
        }

        while (keptMiddle.isNotEmpty() && RE_ONLY_STAR_OR_BLANK.matches(keptMiddle[0])) keptMiddle.removeAt(0)
        while (keptMiddle.isNotEmpty() && RE_ONLY_STAR_OR_BLANK.matches(keptMiddle.last())) {
            keptMiddle.removeAt(keptMiddle.lastIndex)
        }

        val headTrim = headLine.trim()
        if (keptMiddle.isEmpty()) {
            if (headTrim.isEmpty() && tailIsOnlyClose) return ""
            if (headTrim.isNotEmpty() && tailIsOnlyClose) return "/** $headTrim */"
            if (headTrim.isEmpty() && !tailIsOnlyClose) {
                val single = tailContent.replaceFirst(RE_LEADING_STAR_WS, "").trim()
                return if (single.isNotEmpty()) "/** $single */" else ""
            }
        }

        val first = if (headTrim.isNotEmpty()) "/** $headTrim" else "/**"
        val last = if (tailIsOnlyClose) "$closeIndent*/" else "$tailContent */"
        return (listOf(first) + keptMiddle + listOf(last)).joinToString(eol)
    }

    fun cleanDocCommentBlock(raw: String, lang: String = "java"): String {
        if (raw.isEmpty()) return raw
        val firstClose = raw.indexOf("*/")
        val isSingleBlock = raw.startsWith("/**") &&
            !raw.startsWith("/**/") &&
            raw.endsWith("*/") &&
            firstClose == raw.length - 2
        if (isSingleBlock) {
            return cleanSingleDocCommentBlock(raw)
        }
        return stripDocCommentTags(raw, lang)
    }

    fun stripDocCommentTags(text: String, languageId: String): String {
        if (text.isEmpty()) return text
        val lang = DsConstants.normalizeLanguageId(languageId)
        if (lang.isNotEmpty() && lang !in DsConstants.C_FAMILY_LANGS) return text

        val isJava = lang == "java"
        val isJsTs = lang == "javascript" ||
            lang == "typescript" ||
            lang == "javascriptreact" ||
            lang == "typescriptreact"
        val isGo = lang == "go"
        val isRust = lang == "rust"
        val isCsharp = lang == "csharp"
        val isCpp = lang == "cpp" || lang == "c"
        val isPhp = lang == "php"
        val isTripleRaw = lang == "kotlin" || lang == "scala" || isCsharp
        val isTripleEscaped = isJava || lang == "groovy" || lang == "swift" || lang == "dart"

        val n = text.length
        var i = 0
        var lastEmit = 0
        val out = StringBuilder()
        val tokens = mutableListOf<String>()
        var lineHasNonWsBefore = false
        val templateBraceStack = mutableListOf<Int>()

        fun scanTemplateString() {
            while (i < n) {
                val ch = text[i]
                if (ch == '\\') {
                    i += 2
                    continue
                }
                if (ch == '$' && text.getOrNull(i + 1) == '{') {
                    i += 2
                    templateBraceStack.add(0)
                    tokens.add("\${")
                    lineHasNonWsBefore = true
                    return
                }
                if (ch == '`') {
                    i++
                    tokens.add("`")
                    lineHasNonWsBefore = true
                    return
                }
                if (ch == '\n') lineHasNonWsBefore = false
                i++
            }
        }

        while (i < n) {
            val c = text[i]
            if (c == '\n') {
                lineHasNonWsBefore = false
                i++
                continue
            }
            if (c == ' ' || c == '\t' || c == '\r') {
                i++
                continue
            }

            if (c == '/' && text.getOrNull(i + 1) == '/') {
                while (i < n && text[i] != '\n') i++
                continue
            }

            if (isPhp && c == '#') {
                while (i < n && text[i] != '\n') i++
                continue
            }

            if (c == '/' && text.getOrNull(i + 1) == '*') {
                val start = i
                val isDoc = text.getOrNull(i + 2) == '*' && text.getOrNull(i + 3) != '/'
                val closeIdx = text.indexOf("*/", i + 2)
                if (closeIdx < 0) {
                    i = n
                    break
                }
                val end = closeIdx + 2
                if (isDoc) {
                    val block = text.substring(start, end)
                    val cleaned = cleanSingleDocCommentBlock(block)
                    if (cleaned != block) {
                        if (cleaned.isEmpty()) {
                            var b = start - 1
                            while (b >= 0 && (text[b] == ' ' || text[b] == '\t')) b--
                            val onlyWsBefore = b < 0 || text[b] == '\n' || text[b] == '\r'
                            val leadingWsStart = maxOf(lastEmit, b + 1)
                            var f = end
                            while (f < n && (text[f] == ' ' || text[f] == '\t')) f++
                            val onlyWsAfter = f >= n || text[f] == '\r' || text[f] == '\n'

                            if (onlyWsBefore && onlyWsAfter) {
                                if (f + 1 < n && text[f] == '\r' && text[f + 1] == '\n') {
                                    f += 2
                                } else if (f < n && (text[f] == '\r' || text[f] == '\n')) {
                                    f += 1
                                }
                                out.append(text, lastEmit, leadingWsStart)
                                lastEmit = f
                                i = f
                                lineHasNonWsBefore = false
                                continue
                            }
                            if (!onlyWsBefore && onlyWsAfter) {
                                out.append(text, lastEmit, leadingWsStart)
                                lastEmit = f
                                i = f
                                continue
                            }
                            out.append(text, lastEmit, start)
                            lastEmit = f
                            i = f
                            continue
                        }
                        out.append(text, lastEmit, start).append(cleaned)
                        lastEmit = end
                    }
                }
                if ('\n' in text.substring(start, end)) lineHasNonWsBefore = false
                i = end
                continue
            }

            if (
                isJsTs &&
                c == '/' &&
                text.getOrNull(i + 1) != '/' &&
                text.getOrNull(i + 1) != '*' &&
                text.getOrNull(i - 1) != '<' &&
                canStartJsRegex(tokens, lineHasNonWsBefore)
            ) {
                val regexEnd = scanJsRegexLiteral(text, i)
                if (regexEnd > i) {
                    tokens.add(text.substring(i, regexEnd))
                    lineHasNonWsBefore = true
                    i = regexEnd
                    continue
                }
            }

            if ((isTripleEscaped || isTripleRaw) && text.startsWith("\"\"\"", i)) {
                val start = i
                i += 3
                while (i < n) {
                    if (isTripleEscaped && text[i] == '\\') {
                        i += 2
                        continue
                    }
                    if (text.startsWith("\"\"\"", i)) {
                        i += 3
                        break
                    }
                    i++
                }
                tokens.add(text.substring(start, minOf(i, n)))
                lineHasNonWsBefore = true
                continue
            }

            if (
                isRust &&
                (c == 'r' || ((c == 'b' || c == 'c') && text.getOrNull(i + 1) == 'r')) &&
                (i == 0 || !isIdentChar(text[i - 1]))
            ) {
                var j = if (c == 'r') i + 1 else i + 2
                var hashes = 0
                while (j < n && text[j] == '#') {
                    hashes++
                    j++
                }
                if (j < n && text[j] == '"') {
                    val start = i
                    i = j + 1
                    val closing = "\"" + "#".repeat(hashes)
                    val endIdx = text.indexOf(closing, i)
                    i = if (endIdx >= 0) endIdx + closing.length else n
                    tokens.add(text.substring(start, i))
                    lineHasNonWsBefore = true
                    continue
                }
            }

            if (
                isCpp &&
                c == 'R' &&
                text.getOrNull(i + 1) == '"' &&
                (i == 0 || !isIdentChar(text[i - 1]))
            ) {
                val m = RE_CPP_RAW_PREFIX.find(text.substring(i, minOf(n, i + 32)))
                if (m != null) {
                    val start = i
                    val closing = ")" + m.groupValues[1] + "\""
                    val endIdx = text.indexOf(closing, i + m.value.length)
                    i = if (endIdx >= 0) endIdx + closing.length else n
                    tokens.add(text.substring(start, i))
                    lineHasNonWsBefore = true
                    continue
                }
            }

            if (
                isCsharp &&
                ((c == '@' && text.getOrNull(i + 1) == '"') ||
                    ((c == '$' || c == '@') &&
                        (text.getOrNull(i + 1) == '@' || text.getOrNull(i + 1) == '$') &&
                        text.getOrNull(i + 2) == '"'))
            ) {
                val start = i
                i += if (c == '@' && text.getOrNull(i + 1) == '"') 2 else 3
                while (i < n) {
                    if (text[i] == '"') {
                        if (text.getOrNull(i + 1) == '"') {
                            i += 2
                            continue
                        }
                        i++
                        break
                    }
                    i++
                }
                tokens.add(text.substring(start, minOf(i, n)))
                lineHasNonWsBefore = true
                continue
            }

            if (isJsTs && c == '`') {
                i++
                scanTemplateString()
                continue
            }

            if (isGo && c == '`') {
                val start = i
                i++
                while (i < n && text[i] != '`') i++
                if (i < n) i++
                tokens.add(text.substring(start, i))
                lineHasNonWsBefore = true
                continue
            }

            if (
                c == '"' ||
                (c == '\'' && (!isRust || text.getOrNull(i + 1) == '\\' || text.getOrNull(i + 2) == '\''))
            ) {
                val quote = c
                val start = i
                i++
                while (i < n) {
                    if (text[i] == '\\') {
                        i += 2
                        continue
                    }
                    if (text[i] == '\n' && !isPhp) break
                    if (text[i] == quote) {
                        i++
                        break
                    }
                    i++
                }
                tokens.add(text.substring(start, minOf(i, n)))
                lineHasNonWsBefore = true
                continue
            }

            if (isIdentChar(c)) {
                val start = i
                i++
                while (i < n && isIdentChar(text[i])) i++
                tokens.add(text.substring(start, i))
                lineHasNonWsBefore = true
                continue
            }

            if (isJsTs && templateBraceStack.isNotEmpty()) {
                if (c == '{') {
                    templateBraceStack[templateBraceStack.lastIndex]++
                } else if (c == '}') {
                    if (templateBraceStack[templateBraceStack.lastIndex] == 0) {
                        templateBraceStack.removeAt(templateBraceStack.lastIndex)
                        i++
                        scanTemplateString()
                        continue
                    }
                    templateBraceStack[templateBraceStack.lastIndex]--
                }
            }

            tokens.add(c.toString())
            lineHasNonWsBefore = true
            i++
        }

        if (lastEmit == 0) return text
        if (lastEmit < n) out.append(text, lastEmit, n)
        return out.toString()
    }
}
