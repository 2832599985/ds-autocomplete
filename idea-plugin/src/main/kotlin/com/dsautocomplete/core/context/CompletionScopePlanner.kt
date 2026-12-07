package com.dsautocomplete.core.context

import com.dsautocomplete.core.lexer.BraceReconciler
import com.dsautocomplete.core.lexer.CodeLexer
import com.dsautocomplete.core.model.BraceContext
import com.dsautocomplete.core.model.BraceScanResult
import com.dsautocomplete.core.model.CompletionGranularity
import com.dsautocomplete.core.model.CompletionLengthMode
import com.dsautocomplete.core.model.CompletionScopePlan
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.core.model.DsConstants

/**
 * Classifies cursor context into a concise completion granularity scope ([CompletionScopePlan])
 * and enforces matching stream early-stop + lexical post-process truncation boundaries.
 */
object CompletionScopePlanner {

    private val SEMICOLON_STMT_LANGS = setOf("java", "c", "cpp", "csharp", "php", "dart")

    private val TYPE_CONTAINER_DECL = Regex(
        "\\b(?:class|interface|enum|record|object|trait|struct|impl|namespace|mod|module)\\b|@interface\\b"
    )
    private val SWITCH_HEADER = Regex("\\b(?:switch|match|when)\\b")
    private val DOUBLE_BLANK_LINE_END = Regex("\\n[ \\t]*\\n[ \\t]*\\z")
    private val NON_EXEC_CONTINUATION_END = Regex("(?:,|\\(|\\[|\\{|->|=>|:)\\z")
    private val CONT_CLAUSE_START = Regex("^(?:else|catch|finally|while)\\b")
    private val BLOCK_COMMENT_SINGLE_LINE = Regex("^/\\*.*\\*/\\s*$")
    private val RE_FOR_KEYWORD = Regex("\\bfor\\b")

    fun plan(
        doc: DocumentSnapshot,
        caretOffset: Int,
        braceCtx: BraceContext? = null,
        isComment: Boolean = false,
        isDirectCall: Boolean = false,
        mode: CompletionLengthMode = CompletionLengthMode.SMART,
        userMaxTokens: Int = 96,
        multiLineEnabled: Boolean = true,
    ): CompletionScopePlan {
        val normLang = DsConstants.normalizeLanguageId(
            doc.languageId.ifBlank { doc.fileName.substringAfterLast('.', "") }
        )
        val safeUserMax = userMaxTokens.coerceIn(16, 4096)

        if (!multiLineEnabled) {
            return CompletionScopePlan(
                granularity = CompletionGranularity.SINGLE_LINE,
                maxTokens = minOf(safeUserMax, 48).coerceAtLeast(16),
                multiLine = false,
                maxStatements = 1,
                maxNonEmptyLines = 1,
                stopOnBalancedStatement = true,
                stopOnBalancedDoubleNewline = true,
                singleMemberBlock = false,
                promptScopeHint = "Complete ONLY the current single line without emitting any newline.",
            )
        }

        if (isDirectCall || mode == CompletionLengthMode.BLOCK) {
            val maxTok = if (normLang == "java" && safeUserMax <= 96) {
                maxOf(safeUserMax, 180)
            } else {
                maxOf(safeUserMax, 120)
            }
            return CompletionScopePlan(
                granularity = CompletionGranularity.FULL_BLOCK,
                maxTokens = maxTok,
                multiLine = true,
                maxStatements = 0,
                maxNonEmptyLines = 0,
                stopOnBalancedStatement = false,
                stopOnBalancedDoubleNewline = false,
                singleMemberBlock = false,
                promptScopeHint = "",
            )
        }

        val fullText = doc.normalizedText
        val safeOffset = caretOffset.coerceIn(0, fullText.length)
        val bCtx = braceCtx ?: BraceReconciler.analyzeCursorBraceContext(doc, safeOffset)
        val pos = doc.positionAt(safeOffset)
        val curLine = doc.lineAt(pos.line)
        val charIdx = pos.character.coerceIn(0, curLine.length)
        val beforeOnLine = curLine.substring(0, charIdx)
        val afterOnLine = curLine.substring(charIdx)
        val beforeTrim = beforeOnLine.trim()
        val afterTrim = afterOnLine.trim()

        val scopeInfo = analyzeEnclosingScope(doc, safeOffset, pos.line, normLang, bCtx)

        if (mode == CompletionLengthMode.LINE) {
            val isUnfinishedInline = beforeTrim.isNotEmpty() &&
                !DsConstants.RE_ANNOTATION_LINE.matches(beforeOnLine) &&
                !beforeTrim.endsWith("{") &&
                !DsConstants.RE_PY_BLOCK_LINE.matches(beforeOnLine)
            return CompletionScopePlan(
                granularity = if (isUnfinishedInline) CompletionGranularity.INLINE_STATEMENT else CompletionGranularity.SINGLE_LINE,
                maxTokens = minOf(safeUserMax, 56).coerceAtLeast(24),
                multiLine = !isUnfinishedInline || afterTrim.startsWith(")") || beforeTrim.endsWith("(") || beforeTrim.endsWith("."),
                maxStatements = 1,
                maxNonEmptyLines = if (scopeInfo.isMemberOrTopLevel) 6 else 2,
                stopOnBalancedStatement = true,
                stopOnBalancedDoubleNewline = true,
                singleMemberBlock = scopeInfo.isMemberOrTopLevel,
                promptScopeHint = "Output ONLY 1 concise statement at <CURSOR> and stop immediately.",
            )
        }

        // SMART mode (default): distinguish inline expressions, populated blocks, empty blocks, comments, and members
        if (bCtx.isBraceLang && !bCtx.inCodeContext && !isComment) {
            return CompletionScopePlan(
                granularity = CompletionGranularity.SHORT_STATEMENT,
                maxTokens = minOf(safeUserMax, 64).coerceAtLeast(32),
                multiLine = true,
                maxStatements = 0,
                maxNonEmptyLines = 3,
                stopOnBalancedStatement = false,
                stopOnBalancedDoubleNewline = true,
                singleMemberBlock = false,
                promptScopeHint = "Complete ONLY 1-3 concise lines inside the current literal/block at <CURSOR>.",
            )
        }

        if (isComment) {
            return CompletionScopePlan(
                granularity = CompletionGranularity.SINGLE_BLOCK,
                maxTokens = minOf(maxOf(safeUserMax, 112), 160),
                multiLine = true,
                maxStatements = 0,
                maxNonEmptyLines = 0,
                stopOnBalancedStatement = false,
                stopOnBalancedDoubleNewline = true,
                singleMemberBlock = scopeInfo.isMemberOrTopLevel && !scopeInfo.enclosingBlockIsSwitch,
                promptScopeHint = if (scopeInfo.isMemberOrTopLevel) {
                    "Implement ONLY the single method or member requested at <CURSOR>; never emit extra sibling methods."
                } else {
                    "Implement ONLY the concise block requested by the comment right above <CURSOR> and stop."
                },
            )
        }

        val isAnnotationOrMemberSig = DsConstants.RE_ANNOTATION_LINE.matches(beforeOnLine) ||
            (scopeInfo.isMemberOrTopLevel &&
                beforeTrim.isNotEmpty() &&
                !beforeTrim.endsWith(";") &&
                !beforeTrim.endsWith("{") &&
                !beforeTrim.endsWith("}") &&
                '=' !in beforeTrim &&
                !PolyglotContextEngine.isCommentLine(beforeOnLine, normLang))

        if (isAnnotationOrMemberSig) {
            return CompletionScopePlan(
                granularity = CompletionGranularity.SINGLE_BLOCK,
                maxTokens = minOf(maxOf(safeUserMax, 112), 144),
                multiLine = true,
                maxStatements = 0,
                maxNonEmptyLines = 0,
                stopOnBalancedStatement = false,
                stopOnBalancedDoubleNewline = true,
                singleMemberBlock = true,
                promptScopeHint = "Complete ONLY this single annotated or declared member/method at <CURSOR> and stop immediately; do NOT generate additional methods.",
            )
        }

        val opensBlockOnCurLine = beforeTrim.endsWith("{") ||
            DsConstants.RE_PY_BLOCK_LINE.matches(beforeOnLine) ||
            beforeTrim.endsWith("->") ||
            beforeTrim.endsWith("=>")

        if (opensBlockOnCurLine) {
            if (beforeTrim.endsWith("{") && afterTrim.startsWith("}")) {
                return CompletionScopePlan(
                    granularity = CompletionGranularity.INLINE_STATEMENT,
                    maxTokens = minOf(safeUserMax, 64).coerceAtLeast(32),
                    multiLine = true,
                    maxStatements = 1,
                    maxNonEmptyLines = 3,
                    stopOnBalancedStatement = true,
                    stopOnBalancedDoubleNewline = true,
                    singleMemberBlock = false,
                    promptScopeHint = "Complete ONLY the initializer/body inside the braces on this line and stop.",
                )
            }
            return CompletionScopePlan(
                granularity = CompletionGranularity.SINGLE_BLOCK,
                maxTokens = minOf(maxOf(safeUserMax, 96), 128),
                multiLine = true,
                maxStatements = 0,
                maxNonEmptyLines = 0,
                stopOnBalancedStatement = false,
                stopOnBalancedDoubleNewline = true,
                singleMemberBlock = scopeInfo.isMemberOrTopLevel && !scopeInfo.enclosingBlockIsSwitch,
                promptScopeHint = "Complete ONLY the body of the opened block at <CURSOR> concisely and stop.",
            )
        }

        val hasDirectCommentAbove = hasDirectCommentAboveLine(doc, pos.line, normLang)

        if (beforeTrim.isNotEmpty()) {
            // Mid-line or incomplete statement at caret
            if (hasDirectCommentAbove && afterTrim.isEmpty()) {
                return CompletionScopePlan(
                    granularity = CompletionGranularity.SHORT_STATEMENT,
                    maxTokens = minOf(maxOf(safeUserMax, 80), 104),
                    multiLine = true,
                    maxStatements = 2,
                    maxNonEmptyLines = 4,
                    stopOnBalancedStatement = false,
                    stopOnBalancedDoubleNewline = true,
                    singleMemberBlock = false,
                    promptScopeHint = "Complete ONLY the current statement (and at most 1 immediate follow-up statement required by the comment right above), then stop.",
                )
            }
            return CompletionScopePlan(
                granularity = CompletionGranularity.INLINE_STATEMENT,
                maxTokens = minOf(safeUserMax, 64).coerceAtLeast(32),
                multiLine = true,
                maxStatements = 1,
                maxNonEmptyLines = 4,
                stopOnBalancedStatement = true,
                stopOnBalancedDoubleNewline = true,
                singleMemberBlock = false,
                promptScopeHint = "Complete ONLY the current unfinished expression or statement at <CURSOR> (1 statement), then stop immediately; do NOT add extra statements.",
            )
        }

        // Blank / indented line (`beforeTrim.isEmpty()`)
        if (scopeInfo.isMemberOrTopLevel) {
            return CompletionScopePlan(
                granularity = CompletionGranularity.SINGLE_BLOCK,
                maxTokens = minOf(maxOf(safeUserMax, 112), 144),
                multiLine = true,
                maxStatements = 0,
                maxNonEmptyLines = 0,
                stopOnBalancedStatement = false,
                stopOnBalancedDoubleNewline = true,
                singleMemberBlock = true,
                promptScopeHint = "Complete ONLY ONE class member or method at <CURSOR> and stop; never output multiple methods.",
            )
        }

        if (!scopeInfo.hasExecutableCodeAboveInBlock) {
            return CompletionScopePlan(
                granularity = CompletionGranularity.SINGLE_BLOCK,
                maxTokens = minOf(maxOf(safeUserMax, 96), 128),
                multiLine = true,
                maxStatements = 0,
                maxNonEmptyLines = 0,
                stopOnBalancedStatement = false,
                stopOnBalancedDoubleNewline = true,
                singleMemberBlock = false,
                promptScopeHint = "Complete ONLY the concise body of this block at <CURSOR> and stop.",
            )
        }

        return CompletionScopePlan(
            granularity = CompletionGranularity.SHORT_STATEMENT,
            maxTokens = minOf(safeUserMax, 64).coerceAtLeast(32),
            multiLine = true,
            maxStatements = 2,
            maxNonEmptyLines = 4,
            stopOnBalancedStatement = false,
            stopOnBalancedDoubleNewline = true,
            singleMemberBlock = false,
            promptScopeHint = "Output ONLY the next 1-2 concise statements (at most 4 lines) needed at <CURSOR>; do NOT generate a long multi-step block.",
        )
    }

    /**
     * Checks whether the SSE stream buffer [accumulated] has completed its planned [plan] scope
     * and returns the clean truncated text to pass to `earlyStop`, or `null` to keep streaming.
     */
    fun checkStreamScopeStop(
        accumulated: String,
        normLang: String,
        braceCtx: BraceContext?,
        plan: CompletionScopePlan,
    ): String? {
        if (accumulated.isEmpty()) return null
        if (!plan.multiLine) {
            val nl = accumulated.indexOf('\n')
            if (nl >= 0) return accumulated.substring(0, nl)
        }
        if (plan.granularity == CompletionGranularity.FULL_BLOCK) return null
        if (accumulated.trim().isEmpty()) return null

        val normAcc = if ('\r' in accumulated) accumulated.replace("\r\n", "\n").replace('\r', '\n') else accumulated
        val scan = CodeLexer.scanCodeBrackets(normAcc, normLang, braceCtx?.prefixEndState)
        if (scan.parenDelta > 0 || scan.bracketDelta > 0 || scan.braceDelta > 0 || scan.openBraceStack.isNotEmpty()) {
            return null
        }
        if (scan.unterminatedString || scan.endState.inBlockComment || scan.endState.inTextBlock) {
            return null
        }
        if (plan.granularity != CompletionGranularity.INLINE_STATEMENT &&
            braceCtx != null &&
            (scan.braceDelta + braceCtx.unclosedInnerBraces) > 0
        ) {
            return null
        }

        if (plan.stopOnBalancedDoubleNewline && DOUBLE_BLANK_LINE_END.containsMatchIn(normAcc)) {
            return DOUBLE_BLANK_LINE_END.replace(normAcc, "").trimEnd()
        }

        // Single-statement semicolon fast-stop for inline C-family statement completion
        if (plan.stopOnBalancedStatement &&
            plan.maxStatements == 1 &&
            normLang in SEMICOLON_STMT_LANGS
        ) {
            val lines = normAcc.split('\n')
            val lastIdx = lines.lastIndex
            val trimmedCode = CodeLexer.stripTrailingLineComment(lines[lastIdx], normLang).trimEnd()
            if (trimmedCode.endsWith(";") && !isInsideForHeader(trimmedCode)) {
                return normAcc.trimEnd()
            }
        }

        val cutLine = findScopeCutLineIndex(
            text = normAcc,
            normLang = normLang,
            braceCtx = braceCtx,
            plan = plan,
            forStreaming = true,
        )
        if (cutLine >= 0) {
            val lines = normAcc.split('\n')
            return lines.subList(0, cutLine + 1).joinToString("\n").trimEnd()
        }

        return null
    }

    /**
     * Post-processing deterministic truncation guard enforcing [plan] boundaries even when
     * SSE chunks arrived in batches.
     */
    fun trimPostProcessedToScope(
        text: String,
        doc: DocumentSnapshot,
        caretOffset: Int,
        braceCtx: BraceContext,
        plan: CompletionScopePlan,
    ): String {
        if (text.isEmpty() || plan.granularity == CompletionGranularity.FULL_BLOCK) return text
        if (!plan.multiLine) {
            return text.substringBefore('\n').trimEnd()
        }
        val normLang = DsConstants.normalizeLanguageId(
            doc.languageId.ifBlank { doc.fileName.substringAfterLast('.', "") }
        )
        val normText = if ('\r' in text) text.replace("\r\n", "\n").replace('\r', '\n') else text

        val safeOffset = caretOffset.coerceIn(0, doc.normalizedText.length)
        val pos = doc.positionAt(safeOffset)
        val curLine = doc.lineAt(pos.line)
        val charIdx = pos.character.coerceIn(0, curLine.length)
        val afterTrim = curLine.substring(charIdx).trim()

        // If cursor is inside an existing call/bracket suffix like `.collect(|);` or `{$CURSOR};`,
        // trim any spurious trailing lines after balanced closure once the inline argument closes.
        if (plan.granularity == CompletionGranularity.INLINE_STATEMENT &&
            afterTrim.isNotEmpty() &&
            '\n' in normText &&
            (afterTrim[0] == ')' || afterTrim[0] == ']' || afterTrim[0] == '}' || afterTrim[0] == ';')
        ) {
            val inlineCut = findInlineClosedCut(normText, normLang, braceCtx)
            if (inlineCut >= 0) {
                val lines = normText.split('\n')
                val clipped = lines.subList(0, inlineCut + 1).joinToString("\n").trimEnd()
                if (clipped.isNotEmpty()) return clipped
            }
        }

        val cutLine = findScopeCutLineIndex(
            text = normText,
            normLang = normLang,
            braceCtx = braceCtx,
            plan = plan,
            forStreaming = false,
        )
        if (cutLine >= 0) {
            val lines = normText.split('\n')
            val clipped = lines.subList(0, cutLine + 1).joinToString("\n").trimEnd()
            if (clipped.isNotEmpty()) return clipped
        }
        return normText
    }

    private fun findInlineClosedCut(
        text: String,
        normLang: String,
        braceCtx: BraceContext?,
    ): Int {
        val lines = text.split('\n')
        var state = braceCtx?.prefixEndState
        var paren = 0
        var bracket = 0
        var brace = 0
        var sawNonEmpty = false

        for (i in lines.indices) {
            val line = lines[i]
            val scan = CodeLexer.scanCodeBrackets(line, normLang, state)
            state = scan.endState
            paren += scan.parenDelta
            bracket += scan.bracketDelta
            brace += scan.braceDelta

            val code = CodeLexer.stripTrailingLineComment(line, normLang).trim()
            if (code.isNotEmpty() && !isCommentOnlyLine(line, normLang)) {
                sawNonEmpty = true
            }
            val balanced = paren <= 0 &&
                bracket <= 0 &&
                brace <= 0 &&
                !scan.unterminatedString &&
                !state.inBlockComment &&
                !state.inTextBlock
            if (sawNonEmpty && balanced && i < lines.lastIndex) {
                val nextTrim = nextNonEmptyTrim(lines, i + 1)
                if (nextTrim == null || !isContinuationStart(nextTrim, normLang)) {
                    return i
                }
            }
        }
        return -1
    }

    private fun findScopeCutLineIndex(
        text: String,
        normLang: String,
        braceCtx: BraceContext?,
        plan: CompletionScopePlan,
        forStreaming: Boolean,
    ): Int {
        val lines = text.split('\n')
        val isSemicolonLang = normLang in SEMICOLON_STMT_LANGS
        val isPython = normLang == "python"

        var state = braceCtx?.prefixEndState
        var runningParen = 0
        var runningBracket = 0
        var runningBrace = 0
        var sawBraceOpen = false
        var sawNonEmptyCode = false
        var nonEmptyCount = 0
        var completedStatements = 0
        var baseIndentCols = -1

        for (i in lines.indices) {
            val line = lines[i]
            val trim = line.trim()
            if (trim.isNotEmpty()) {
                nonEmptyCount++
            }

            val lineScan = CodeLexer.scanCodeBrackets(line, normLang, state)
            state = lineScan.endState
            runningParen += lineScan.parenDelta
            runningBracket += lineScan.bracketDelta
            runningBrace += lineScan.braceDelta
            if (lineScan.openBracesCount > 0) {
                sawBraceOpen = true
            }

            val codePart = CodeLexer.stripTrailingLineComment(line, normLang).trim()
            val commentOnly = codePart.isEmpty() ||
                BLOCK_COMMENT_SINGLE_LINE.matches(codePart) ||
                DsConstants.RE_ANNOTATION_LINE.matches(line)
            if (!commentOnly) {
                sawNonEmptyCode = true
                if (baseIndentCols < 0) {
                    baseIndentCols = DsConstants.indentWidth(CodeLexer.leadingWhitespace(line), 4)
                }
            }

            val balanced = runningParen <= 0 &&
                runningBracket <= 0 &&
                runningBrace <= 0 &&
                !lineScan.unterminatedString &&
                !state.inBlockComment &&
                !state.inTextBlock

            val innerBracesStillUnclosed = plan.granularity != CompletionGranularity.INLINE_STATEMENT &&
                braceCtx != null &&
                (runningBrace + braceCtx.unclosedInnerBraces) > 0

            val nextIdx = nextNonEmptyIndex(lines, i + 1)
            val nextTrim = if (nextIdx >= 0) lines[nextIdx].trim() else null

            // During streaming, only trust next-line continuation checks if non-empty content exists on next line
            // (so we don't chop before a fluent `.map` or `else` clause that hasn't arrived yet)
            val nextKnownNonContinuation = if (nextTrim != null) {
                !isContinuationStart(nextTrim, normLang)
            } else {
                !forStreaming
            }

            // 1. Single class member / method completion boundary
            if (plan.singleMemberBlock &&
                balanced &&
                !innerBracesStillUnclosed &&
                sawBraceOpen &&
                runningBrace == 0 &&
                (codePart.endsWith("}") || lineScan.closeBraceDeltaSatisfiesClose())
            ) {
                if (nextTrim != null && !CONT_CLAUSE_START.containsMatchIn(nextTrim) && !isContinuationStart(nextTrim, normLang)) {
                    return i
                }
                if (!forStreaming && i < lines.lastIndex) {
                    val hasLaterNonEmpty = nextTrim != null &&
                        !CONT_CLAUSE_START.containsMatchIn(nextTrim) &&
                        !isContinuationStart(nextTrim, normLang)
                    if (hasLaterNonEmpty) return i
                }
            }

            if (!balanced || innerBracesStillUnclosed || commentOnly) {
                if (plan.maxNonEmptyLines > 0 &&
                    balanced &&
                    !innerBracesStillUnclosed &&
                    sawNonEmptyCode &&
                    nonEmptyCount >= plan.maxNonEmptyLines &&
                    nextTrim != null &&
                    !isContinuationStart(nextTrim, normLang)
                ) {
                    return i
                }
                continue
            }

            val incompleteTail = DsConstants.RE_INCOMPLETE_TAIL.containsMatchIn(codePart) ||
                NON_EXEC_CONTINUATION_END.containsMatchIn(codePart) ||
                isInsideForHeader(codePart)

            val stmtCompletedOnLine = if (incompleteTail) {
                false
            } else if (isSemicolonLang) {
                (codePart.endsWith(";") || (sawBraceOpen && codePart.endsWith("}"))) &&
                    nextKnownNonContinuation
            } else if (isPython) {
                val curIndentCols = DsConstants.indentWidth(CodeLexer.leadingWhitespace(line), 4)
                val base = if (baseIndentCols >= 0) baseIndentCols else curIndentCols
                val nextIndentCols = if (nextIdx >= 0) {
                    DsConstants.indentWidth(CodeLexer.leadingWhitespace(lines[nextIdx]), 4)
                } else {
                    -1
                }
                val stillInIndentedSuite = nextIdx >= 0 && nextIndentCols > base
                !stillInIndentedSuite && curIndentCols <= base && nextKnownNonContinuation
            } else {
                sawNonEmptyCode && nextKnownNonContinuation
            }

            if (stmtCompletedOnLine) {
                completedStatements++
                if (plan.maxStatements > 0 && completedStatements >= plan.maxStatements) {
                    if (nextTrim != null && !isContinuationStart(nextTrim, normLang)) {
                        return i
                    }
                    if (!forStreaming && i < lines.lastIndex) {
                        return i
                    }
                }
            }

            if (plan.maxNonEmptyLines > 0 &&
                nonEmptyCount >= plan.maxNonEmptyLines &&
                stmtCompletedOnLine &&
                nextTrim != null &&
                !isContinuationStart(nextTrim, normLang)
            ) {
                return i
            }
        }

        return -1
    }

    private fun BraceScanResult.closeBraceDeltaSatisfiesClose(): Boolean {
        val m = lineMetrics.lastOrNull() ?: return false
        return m.closeBraceCount > 0 && braceDelta <= 0
    }

    private data class ScopeAnalysis(
        val isMemberOrTopLevel: Boolean,
        val enclosingBlockIsSwitch: Boolean,
        val hasExecutableCodeAboveInBlock: Boolean,
    )

    private fun analyzeEnclosingScope(
        doc: DocumentSnapshot,
        safeOffset: Int,
        caretLine: Int,
        normLang: String,
        braceCtx: BraceContext,
    ): ScopeAnalysis {
        if (braceCtx.isBraceLang) {
            val prefixText = doc.normalizedText.substring(0, safeOffset)
            val prefixScan = CodeLexer.scanCodeBrackets(prefixText, normLang)
            val stack = prefixScan.openBraceStack
            if (stack.isEmpty()) {
                return ScopeAnalysis(
                    isMemberOrTopLevel = true,
                    enclosingBlockIsSwitch = false,
                    hasExecutableCodeAboveInBlock = false,
                )
            }
            val innerOpen = stack.last()
            val header = collectOpenBraceHeader(doc, innerOpen.line)
            val isSwitch = SWITCH_HEADER.containsMatchIn(header)
            val isTypeContainer = !isSwitch && TYPE_CONTAINER_DECL.containsMatchIn(header)
            val hasCodeAbove = if (isTypeContainer) {
                false
            } else {
                hasExecutableLinesBetween(doc, innerOpen.line + 1, caretLine, normLang)
            }
            return ScopeAnalysis(
                isMemberOrTopLevel = isTypeContainer,
                enclosingBlockIsSwitch = isSwitch,
                hasExecutableCodeAboveInBlock = hasCodeAbove,
            )
        }

        // Indentation-based languages (e.g. Python)
        val curLine = doc.lineAt(caretLine)
        val curIndentCols = if (curLine.trim().isEmpty()) {
            DsConstants.indentWidth(CodeLexer.leadingWhitespace(curLine), 4)
        } else {
            DsConstants.indentWidth(CodeLexer.leadingWhitespace(curLine), 4)
        }
        var ln = caretLine - 1
        var sawCodeAtSameOrDeeper = false
        while (ln >= 0) {
            val tLine = doc.lineAt(ln)
            val trim = tLine.trim()
            ln--
            if (trim.isEmpty() || isCommentOnlyLine(tLine, normLang)) continue
            val cols = DsConstants.indentWidth(CodeLexer.leadingWhitespace(tLine), 4)
            if (cols < curIndentCols) {
                val isClassHeader = Regex("^class\\b").containsMatchIn(trim)
                val isSwitch = normLang == "python" && Regex("^match\\b").containsMatchIn(trim)
                return ScopeAnalysis(
                    isMemberOrTopLevel = isClassHeader,
                    enclosingBlockIsSwitch = isSwitch,
                    hasExecutableCodeAboveInBlock = sawCodeAtSameOrDeeper,
                )
            }
            if (!DsConstants.RE_ANNOTATION_LINE.matches(tLine)) {
                sawCodeAtSameOrDeeper = true
            }
        }
        return ScopeAnalysis(
            isMemberOrTopLevel = true,
            enclosingBlockIsSwitch = false,
            hasExecutableCodeAboveInBlock = sawCodeAtSameOrDeeper,
        )
    }

    private fun collectOpenBraceHeader(doc: DocumentSnapshot, openLine: Int): String {
        val sb = StringBuilder()
        val minLine = (openLine - 3).coerceAtLeast(0)
        for (ln in openLine downTo minLine) {
            val t = doc.lineAt(ln).trim()
            if (ln < openLine) {
                if (t.isEmpty() || t.endsWith(";") || t.endsWith("}") || t.endsWith("{") || t.endsWith("*/")) {
                    break
                }
            }
            if (sb.isEmpty()) sb.append(t) else sb.insert(0, "$t ")
            if (TYPE_CONTAINER_DECL.containsMatchIn(t) || SWITCH_HEADER.containsMatchIn(t)) {
                break
            }
        }
        return sb.toString()
    }

    private fun hasExecutableLinesBetween(
        doc: DocumentSnapshot,
        startLineInclusive: Int,
        endLineExclusive: Int,
        normLang: String,
    ): Boolean {
        if (startLineInclusive >= endLineExclusive) return false
        var inBlockComment = false
        for (ln in startLineInclusive until endLineExclusive) {
            val raw = doc.lineAt(ln)
            val trim = raw.trim()
            if (trim.isEmpty()) continue
            if (inBlockComment) {
                val closeIdx = trim.indexOf("*/")
                if (closeIdx < 0) continue
                inBlockComment = false
                if (trim.substring(closeIdx + 2).trim().isEmpty()) continue
            }
            if (trim.startsWith("/*")) {
                val closeIdx = trim.indexOf("*/", 2)
                if (closeIdx < 0) {
                    inBlockComment = true
                    continue
                }
                if (trim.substring(closeIdx + 2).trim().isEmpty()) continue
            }
            if (PolyglotContextEngine.isCommentLine(raw, normLang)) continue
            if (DsConstants.RE_ANNOTATION_LINE.matches(raw)) continue
            return true
        }
        return false
    }

    private fun hasDirectCommentAboveLine(
        doc: DocumentSnapshot,
        caretLine: Int,
        normLang: String,
    ): Boolean {
        if (caretLine <= 0) return false
        var idx = caretLine - 1
        while (idx > 0 && DsConstants.RE_ANNOTATION_LINE.matches(doc.lineAt(idx))) {
            idx--
        }
        val line = doc.lineAt(idx)
        val trim = line.trim()
        if (trim.isEmpty()) return false
        if (PolyglotContextEngine.isCommentLine(line, normLang)) return true
        return PolyglotContextEngine.findBlockCommentStart({ k -> doc.lineAt(k) }, idx) >= 0
    }

    private fun nextNonEmptyIndex(lines: List<String>, startIdx: Int): Int {
        for (j in startIdx until lines.size) {
            if (lines[j].trim().isNotEmpty()) return j
        }
        return -1
    }

    private fun nextNonEmptyTrim(lines: List<String>, startIdx: Int): String? {
        val idx = nextNonEmptyIndex(lines, startIdx)
        return if (idx >= 0) lines[idx].trim() else null
    }

    private fun isContinuationStart(trimmedLine: String, normLang: String): Boolean {
        if (trimmedLine.isEmpty()) return false
        if (trimmedLine.startsWith(".") || trimmedLine.startsWith("?.") || trimmedLine.startsWith("::")) return true
        val first = trimmedLine[0]
        if (first in charArrayOf(')', ']', '}', ',', ';', '?', ':')) return true
        if (trimmedLine.startsWith("&&") || trimmedLine.startsWith("||")) return true
        if (normLang !in SEMICOLON_STMT_LANGS && (first == '+' || first == '-' || first == '*' || first == '/')) {
            return true
        }
        if (CONT_CLAUSE_START.containsMatchIn(trimmedLine)) return true
        return false
    }

    private fun isInsideForHeader(codePart: String): Boolean {
        if (!codePart.contains(";")) return false
        val matches = RE_FOR_KEYWORD.findAll(codePart).toList()
        if (matches.isEmpty()) return false
        val lastFor = matches.last().range.first
        val openIdx = codePart.indexOf('(', lastFor)
        if (openIdx < 0) return false
        val tail = codePart.substring(openIdx)
        var depth = 0
        for (c in tail) {
            if (c == '(') depth++
            else if (c == ')') depth--
        }
        return depth > 0
    }

    private fun isCommentOnlyLine(line: String, normLang: String): Boolean {
        val trim = line.trim()
        if (trim.isEmpty()) return true
        if (PolyglotContextEngine.isCommentLine(line, normLang)) return true
        return BLOCK_COMMENT_SINGLE_LINE.matches(trim) || trim.startsWith("/*") || trim.startsWith("*") || trim.endsWith("*/")
    }
}
