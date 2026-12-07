package com.dsautocomplete.core.lexer

import com.dsautocomplete.core.model.BraceContext
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.core.model.DsConstants

object BraceReconciler {

    private val RE_CLOSING_WITH_TAIL = Regex("^\\}\\s*[;,\\)]+$")
    private val RE_TRAILING_CLOSE_ON_LINE = Regex("[ \\t]*\\}[ \\t]*$")
    private val RE_TRAILING_BLOCK_COMMENT = Regex("/\\*[^\\n]*\\*/[ \\t]*\\z")
    private val RE_RETURN_OR_THROW_SEMI_END = Regex("(?:return|throw)\\b[^;{}]*;\\s*\\z")
    private val RE_RETURN_OR_THROW_SEMI_LINE = Regex("^(?:return|throw)\\b.*;\\s*$")
    private val RE_BARE_RETURN_LINE = Regex("^return(?:\\s|\\z)")
    private val RE_FOR_KW = Regex("\\bfor\\b")
    private val RE_RUST_OR_CSHARP_ATTR = Regex("^\\s*(?:#!?\\s*\\[[^\\]]*]|\\[[^\\]\\n]+])\\s*$")

    private val BARE_RETURN_LANGS = setOf(
        "go", "rust", "javascript", "typescript", "javascriptreact", "typescriptreact",
        "kotlin", "scala", "swift", "groovy",
    )

    private fun extractLeadingCloses(suffixFull: String): List<String> {
        val sufLines = suffixFull.split('\n')
        val firstSufIdx = sufLines.indexOfFirst { it.trim().isNotEmpty() }
        if (firstSufIdx < 0) return emptyList()
        val closes = mutableListOf<String>()
        for (idx in firstSufIdx until sufLines.size) {
            val t = sufLines[idx].trim()
            if (t.isEmpty()) continue
            if (!t.startsWith("}")) break
            closes.add(t)
            if (closes.size >= 6) break
        }
        return closes
    }

    private fun computeForHeaderStateBeforeCaret(prefix: String, langId: String): Int {
        if (langId !in DsConstants.C_FAMILY_LANGS && langId !in DsConstants.BRACE_LANGS) return 0
        val tailStart = maxOf(0, prefix.length - 1200)
        val tail = prefix.substring(tailStart)
        val scan = CodeLexer.scanCodeBrackets(tail, langId)
        if (scan.parenDelta <= 0) return 0
        val codeOnly = stripCommentsAndStringsForForCheck(tail, langId)
        var depth = 0
        var lastBoundary = 0
        for (idx in codeOnly.indices) {
            when (codeOnly[idx]) {
                '(' -> depth++
                ')' -> if (depth > 0) depth--
                '{', '}', ';' -> {
                    if (depth == 0) lastBoundary = idx + 1
                }
            }
        }
        val stmt = codeOnly.substring(lastBoundary)
        val matches = RE_FOR_KW.findAll(stmt).toList()
        if (matches.isEmpty()) return 0
        val lastFor = matches.last().range.first
        val openIdx = stmt.indexOf('(', lastFor)
        if (openIdx < 0) return 0
        if (stmt.substring(lastFor + 3, openIdx).any { !it.isWhitespace() }) return 0
        var forParen = 0
        for (idx in openIdx until stmt.length) {
            when (stmt[idx]) {
                '(' -> forParen++
                ')' -> forParen--
            }
        }
        return maxOf(0, forParen)
    }

    private fun stripCommentsAndStringsForForCheck(text: String, langId: String): String {
        val sb = StringBuilder(text.length)
        val n = text.length
        var i = 0
        var inBlock = false
        var inQuote: Char? = null
        val isSlashLang = langId in DsConstants.C_FAMILY_LANGS || langId in DsConstants.SLASH_LINE_EXTRA_LANGS || langId.isEmpty()
        while (i < n) {
            val c = text[i]
            if (inBlock) {
                if (c == '*' && i + 1 < n && text[i + 1] == '/') {
                    inBlock = false
                    i += 2
                    sb.append(' ')
                } else {
                    if (c == '\n') sb.append('\n')
                    i++
                }
                continue
            }
            if (inQuote != null) {
                if (c == '\\') {
                    i += 2
                    continue
                }
                if (c == inQuote || (c == '\n' && inQuote != '`')) {
                    inQuote = null
                    sb.append(' ')
                }
                i++
                continue
            }
            if (isSlashLang && c == '/' && i + 1 < n && text[i + 1] == '/') {
                while (i < n && text[i] != '\n') i++
                continue
            }
            if (isSlashLang && c == '/' && i + 1 < n && text[i + 1] == '*') {
                inBlock = true
                i += 2
                continue
            }
            if (c == '"' || c == '\'' || c == '`') {
                inQuote = c
                i++
                continue
            }
            sb.append(c)
            i++
        }
        return sb.toString()
    }

    private fun stripTrailingCloseOnLine(line: String, langId: String): String? {
        val codeBeforeLineCmt = CodeLexer.stripTrailingLineComment(line, langId)
        val lineCmtTail = if (codeBeforeLineCmt.length < line.length) {
            line.substring(codeBeforeLineCmt.length).trimStart()
        } else {
            ""
        }
        val blockCmtMatch = RE_TRAILING_BLOCK_COMMENT.find(codeBeforeLineCmt)
        val codeCore = if (blockCmtMatch != null) {
            codeBeforeLineCmt.substring(0, blockCmtMatch.range.first).trimEnd()
        } else {
            codeBeforeLineCmt
        }
        val blockCmtTail = blockCmtMatch?.value?.trim() ?: ""
        if (!RE_TRAILING_CLOSE_ON_LINE.containsMatchIn(codeCore)) return null
        val newCore = codeCore.replace(RE_TRAILING_CLOSE_ON_LINE, "")
        val commentSuffix = listOf(blockCmtTail, lineCmtTail).filter { it.isNotEmpty() }.joinToString(" ")
        if (newCore.trim().isEmpty()) {
            return ""
        }
        return if (commentSuffix.isNotEmpty()) {
            newCore.trimEnd() + " " + commentSuffix
        } else {
            newCore
        }
    }

    fun analyzeCursorBraceContext(doc: DocumentSnapshot, caretOffset: Int): BraceContext {
        val langId = DsConstants.normalizeLanguageId(
            doc.languageId.ifBlank { doc.fileName.substringAfterLast('.', "") }
        )
        if (langId !in DsConstants.BRACE_LANGS) {
            return BraceContext(
                isBraceLang = false,
                inCodeContext = false,
                prefixEndState = null,
                unclosedInnerBraces = 0,
                innerUnclosedIndent = "",
                docNetBefore = 0,
                immediateSuffixStartsClose = false,
                suffixHasOuterCloseOnly = false,
            )
        }

        val fullText = doc.normalizedText
        val safeOffset = caretOffset.coerceIn(0, fullText.length)
        val position = doc.positionAt(safeOffset)
        val prefixFull = fullText.substring(0, safeOffset)
        val suffixFull = fullText.substring(safeOffset)

        val scanPrefix = CodeLexer.scanCodeBrackets(prefixFull, langId)
        val st = scanPrefix.endState
        val inCodeContext = !CodeLexer.isInsideStringOrCommentState(st)
        val scanSuffix = CodeLexer.scanCodeBrackets(suffixFull, langId, st)

        val docPreDelta = scanPrefix.braceDelta
        val docSufDelta = scanSuffix.braceDelta
        val docNetBefore = docPreDelta + docSufDelta

        val curLineText = doc.lineAt(position.line)
        val curLineIndent = CodeLexer.leadingWhitespace(curLineText)
        val charIdx = position.character.coerceIn(0, curLineText.length)
        val afterOnLineCur = curLineText.substring(charIdx)

        val sufLines = suffixFull.split('\n')
        val firstSufIdx = sufLines.indexOfFirst { it.trim().isNotEmpty() }
        val immediateSuffixTrim = if (firstSufIdx >= 0) sufLines[firstSufIdx].trim() else ""
        val immediateSuffixStartsClose = immediateSuffixTrim.startsWith("}")
        val firstSufLineIndent = when {
            firstSufIdx < 0 -> ""
            firstSufIdx == 0 -> curLineIndent
            else -> CodeLexer.leadingWhitespace(sufLines[firstSufIdx])
        }

        val sufLeadingCloses = extractLeadingCloses(suffixFull)

        val innerUnclosedIndent = if (scanPrefix.openBraceStack.isNotEmpty()) {
            scanPrefix.openBraceStack.last().indent
        } else {
            ""
        }

        val localImmediateCloseMatchesPrefix =
            (scanPrefix.openBraceStack.isNotEmpty() && afterOnLineCur.trimStart().startsWith("}")) ||
                (scanPrefix.openBraceStack.isNotEmpty() &&
                    immediateSuffixStartsClose &&
                    DsConstants.indentWidth(firstSufLineIndent, 4) >= DsConstants.indentWidth(innerUnclosedIndent, 4))

        val firstUnmatchedCloseIndent = if (scanSuffix.unmatchedCloseEntries.isNotEmpty()) {
            val firstUnmatched = scanSuffix.unmatchedCloseEntries[0]
            if (firstUnmatched.line == 0) curLineIndent else firstUnmatched.indent
        } else {
            ""
        }

        val suffixHasOuterCloseOnly =
            docNetBefore > 0 &&
                scanPrefix.openBraceStack.size >= 2 &&
                scanSuffix.unmatchedCloseEntries.isNotEmpty() &&
                DsConstants.indentWidth(firstUnmatchedCloseIndent, 4) < DsConstants.indentWidth(innerUnclosedIndent, 4)

        val unclosedInnerBraces = if (localImmediateCloseMatchesPrefix) {
            0
        } else {
            maxOf(0, minOf(scanPrefix.openBraceStack.size, docNetBefore))
        }

        val forHeaderParenDepth = if (inCodeContext) computeForHeaderStateBeforeCaret(prefixFull, langId) else 0

        return BraceContext(
            isBraceLang = true,
            inCodeContext = inCodeContext,
            prefixEndState = st,
            unclosedInnerBraces = unclosedInnerBraces,
            innerUnclosedIndent = innerUnclosedIndent,
            docNetBefore = docNetBefore,
            immediateSuffixStartsClose = immediateSuffixStartsClose,
            suffixHasOuterCloseOnly = suffixHasOuterCloseOnly,
        ).also {
            it.computedByAnalyzer = true
            it.localImmediateCloseMatchesPrefix = localImmediateCloseMatchesPrefix
            it.sufLeadingCloses = sufLeadingCloses
            it.insideForHeaderBeforeCaret = forHeaderParenDepth > 0
            it.forHeaderParenDepthBeforeCaret = forHeaderParenDepth
            it.openBraceCountBeforeCaret = scanPrefix.openBraceStack.size
        }
    }

    fun reconcileCompletionBraces(
        completionText: String,
        doc: DocumentSnapshot,
        caretOffset: Int,
        braceCtx: BraceContext,
    ): String {
        return reconcileCompletionBraces(
            completionText = completionText,
            doc = doc,
            caretOffset = caretOffset,
            braceCtx = braceCtx,
            multiLine = true,
        )
    }

    internal fun reconcileCompletionBraces(
        completionText: String,
        doc: DocumentSnapshot,
        caretOffset: Int,
        braceCtx: BraceContext,
        multiLine: Boolean,
    ): String {
        var cleaned = completionText
        if (cleaned.isEmpty() || !braceCtx.isBraceLang || !braceCtx.inCodeContext) return cleaned

        val langId = DsConstants.normalizeLanguageId(
            doc.languageId.ifBlank { doc.fileName.substringAfterLast('.', "") }
        )
        val fullText = doc.normalizedText
        val safeOffset = caretOffset.coerceIn(0, fullText.length)
        val position = doc.positionAt(safeOffset)
        val curLine = doc.lineAt(position.line)
        val charIdx = position.character.coerceIn(0, curLine.length)
        val beforeOnLineCur = curLine.substring(0, charIdx)
        val afterOnLineCur = curLine.substring(charIdx)
        val initState = braceCtx.prefixEndState

        val localImmediateCloseMatchesPrefix = if (braceCtx.computedByAnalyzer) {
            braceCtx.localImmediateCloseMatchesPrefix
        } else {
            braceCtx.immediateSuffixStartsClose && braceCtx.unclosedInnerBraces == 0
        }
        val sufLeadingCloses = if (braceCtx.computedByAnalyzer) {
            braceCtx.sufLeadingCloses
        } else {
            extractLeadingCloses(fullText.substring(safeOffset))
        }

        // A. Strip excess closing '}'
        val allowedNetClose = if (localImmediateCloseMatchesPrefix) {
            0
        } else {
            maxOf(0, braceCtx.docNetBefore)
        }
        var lines = cleaned.split('\n').toMutableList()
        var compScan = CodeLexer.scanCodeBrackets(lines.joinToString("\n"), langId, initState)
        var strippedSingleLineAfterOpenBrace = false

        fun stripExcessCloses(): Boolean {
            while (compScan.braceDelta < -allowedNetClose) {
                var lastIdx = lines.lastIndex
                while (lastIdx >= 0 && lines[lastIdx].trim().isEmpty()) lastIdx--
                if (lastIdx < 0) return false
                val lastTrim = lines[lastIdx].trim()
                if (
                    lastTrim == "}" ||
                    (RE_CLOSING_WITH_TAIL.matches(lastTrim) &&
                        sufLeadingCloses.any { it.startsWith(lastTrim) })
                ) {
                    lines = lines.subList(0, lastIdx).toMutableList()
                    while (lines.isNotEmpty() && lines.last().trim().isEmpty()) {
                        lines.removeAt(lines.lastIndex)
                    }
                    if (lines.isEmpty()) return false
                    compScan = CodeLexer.scanCodeBrackets(lines.joinToString("\n"), langId, initState)
                    continue
                }
                val candTrailingLine = if (
                    (afterOnLineCur.trim().isEmpty() || afterOnLineCur.trimStart().startsWith("}")) &&
                    braceCtx.immediateSuffixStartsClose
                ) {
                    stripTrailingCloseOnLine(lines[lastIdx], langId)
                } else {
                    null
                }
                if (candTrailingLine != null) {
                    val candLines = if (candTrailingLine.isEmpty()) {
                        lines.subList(0, lastIdx).toMutableList()
                    } else {
                        lines.toMutableList().also { it[lastIdx] = candTrailingLine }
                    }
                    val nextScan = CodeLexer.scanCodeBrackets(candLines.joinToString("\n"), langId, initState)
                    if (
                        nextScan.closeBracesCount == compScan.closeBracesCount - 1 &&
                        nextScan.openBraceStack.size <= compScan.openBraceStack.size
                    ) {
                        if (
                            '\n' !in cleaned &&
                            beforeOnLineCur.trimEnd().endsWith("{") &&
                            afterOnLineCur.trim().isEmpty()
                        ) {
                            strippedSingleLineAfterOpenBrace = true
                        }
                        lines = candLines
                        while (lines.isNotEmpty() && lines.last().trim().isEmpty()) {
                            lines.removeAt(lines.lastIndex)
                        }
                        if (lines.isEmpty()) return false
                        compScan = nextScan
                        continue
                    }
                }
                break
            }
            return true
        }

        if (!stripExcessCloses()) return ""

        cleaned = lines.joinToString("\n").trimEnd()
        if (cleaned.isBlank()) return ""

        if (
            strippedSingleLineAfterOpenBrace &&
            multiLine &&
            '\n' !in cleaned &&
            !cleaned.startsWith(" ") &&
            !cleaned.startsWith("\t")
        ) {
            val lineIndent = CodeLexer.leadingWhitespace(curLine)
            val (indentUnit, _) = CodeLexer.detectIndentUnitInternal(doc, lineIndent, listOf(cleaned))
            cleaned = "\n" + lineIndent + indentUnit + cleaned
            lines = cleaned.split('\n').toMutableList()
            compScan = CodeLexer.scanCodeBrackets(cleaned, langId, initState)
        }

        // B. Synthesize missing closing '}' (ONLY when multiLine == true)
        if (!multiLine) return cleaned

        fun buildEffLines(ls: List<String>): List<String> {
            val eff = ls.toMutableList()
            if (!cleaned.startsWith("\n") && beforeOnLineCur.isNotEmpty() && eff.isNotEmpty()) {
                eff[0] = beforeOnLineCur + eff[0]
            }
            return eff
        }

        fun hasNonEmptyAfter(ls: List<String>, idx: Int): Boolean {
            for (j in idx + 1 until ls.size) {
                if (ls[j].trim().isNotEmpty()) return true
            }
            return false
        }

        fun nonEmptyCount(ls: List<String>): Int = ls.count { it.trim().isNotEmpty() }

        fun hasSubstantiveCodeBefore(ls: List<String>, idx: Int): Boolean {
            for (k in 0 until minOf(idx, ls.size)) {
                val l = ls[k]
                val t = l.trim()
                if (
                    t.isNotEmpty() &&
                    !CodeLexer.isCommentLine(l, langId) &&
                    !t.startsWith("/*") &&
                    !t.startsWith("*") &&
                    !DsConstants.RE_ANNOTATION_LINE.matches(l)
                ) {
                    return true
                }
            }
            return false
        }

        if (
            compScan.openBraceStack.isNotEmpty() &&
            compScan.parenDelta == 0 &&
            compScan.bracketDelta == 0 &&
            !compScan.unterminatedString
        ) {
            lines = cleaned.split('\n').toMutableList()
            var poppedOpenHeader = false
            while (nonEmptyCount(lines) >= 2) {
                var lastIdx = lines.lastIndex
                while (lastIdx >= 0 && lines[lastIdx].trim().isEmpty()) lastIdx--
                if (lastIdx < 0) break
                val lastInStack = compScan.openBraceStack.any { it.line == lastIdx }
                val endsOpen = compScan.lineMetrics.getOrNull(lastIdx)?.endsWithCodeOpenBrace == true
                if (
                    lastInStack &&
                    endsOpen &&
                    !hasNonEmptyAfter(lines, lastIdx) &&
                    hasSubstantiveCodeBefore(lines, lastIdx)
                ) {
                    lines = lines.subList(0, lastIdx).toMutableList()
                    var inTrailingBlockCmt = false
                    while (lines.isNotEmpty()) {
                        val tailLine = lines.last()
                        val tt = tailLine.trim()
                        if (tt.isEmpty()) {
                            lines.removeAt(lines.lastIndex)
                            continue
                        }
                        if (inTrailingBlockCmt) {
                            lines.removeAt(lines.lastIndex)
                            if (tt.contains("/*")) inTrailingBlockCmt = false
                            continue
                        }
                        if (tt.endsWith("*/") && !tt.contains("/*")) {
                            lines.removeAt(lines.lastIndex)
                            inTrailingBlockCmt = true
                            continue
                        }
                        if (
                            DsConstants.RE_ANNOTATION_LINE.matches(tailLine) ||
                            ((langId == "rust" || langId == "csharp") && RE_RUST_OR_CSHARP_ATTR.matches(tailLine)) ||
                            CodeLexer.isCommentLine(tailLine, langId) ||
                            (tt.startsWith("/*") && tt.endsWith("*/"))
                        ) {
                            lines.removeAt(lines.lastIndex)
                            continue
                        }
                        break
                    }
                    if (lines.isEmpty()) return ""
                    cleaned = lines.joinToString("\n").trimEnd()
                    compScan = CodeLexer.scanCodeBrackets(cleaned, langId, initState)
                    poppedOpenHeader = true
                    continue
                }
                break
            }
            if (poppedOpenHeader) {
                if (!stripExcessCloses()) return ""
                cleaned = lines.joinToString("\n").trimEnd()
                if (cleaned.isBlank()) return ""
            }
        }

        if (
            compScan.braceDelta > 0 &&
            braceCtx.docNetBefore + compScan.braceDelta > maxOf(0, braceCtx.docNetBefore) &&
            compScan.parenDelta == 0 &&
            compScan.bracketDelta == 0 &&
            !compScan.unterminatedString
        ) {
            lines = cleaned.split('\n').toMutableList()
            val effLines = buildEffLines(lines)
            val toClose = compScan.openBraceStack.filter { hasNonEmptyAfter(lines, it.line) }
            if (toClose.isNotEmpty()) {
                val closers = ArrayList<String>(toClose.size)
                for (i in toClose.lastIndex downTo 0) {
                    val effIndent = CodeLexer.leadingWhitespace(effLines.getOrElse(toClose[i].line) { "" })
                    closers.add("$effIndent}")
                }
                cleaned = cleaned + "\n" + closers.joinToString("\n")
            }
        } else if (
            braceCtx.suffixHasOuterCloseOnly &&
            compScan.braceDelta == 0 &&
            compScan.parenDelta == 0 &&
            compScan.bracketDelta == 0 &&
            !compScan.unterminatedString
        ) {
            lines = cleaned.split('\n').toMutableList()
            val effLines = buildEffLines(lines)
            var lastEffIdx = effLines.lastIndex
            while (lastEffIdx >= 0 && effLines[lastEffIdx].trim().isEmpty()) lastEffIdx--
            if (lastEffIdx >= 0) {
                val lastEff = effLines[lastEffIdx]
                val lastIndent = CodeLexer.leadingWhitespace(lastEff)
                val lastTrim = lastEff.trim()
                val deeperIndent =
                    DsConstants.indentWidth(lastIndent, 4) > DsConstants.indentWidth(braceCtx.innerUnclosedIndent, 4)
                val isReturnOrThrowSemi =
                    RE_RETURN_OR_THROW_SEMI_END.containsMatchIn(cleaned) ||
                        (deeperIndent && RE_RETURN_OR_THROW_SEMI_LINE.matches(lastTrim))
                val isBareReturn =
                    deeperIndent &&
                        RE_BARE_RETURN_LINE.containsMatchIn(lastTrim) &&
                        langId in BARE_RETURN_LANGS
                if (isReturnOrThrowSemi || isBareReturn) {
                    cleaned = cleaned + "\n" + braceCtx.innerUnclosedIndent + "}"
                }
            }
        }

        return cleaned
    }
}
