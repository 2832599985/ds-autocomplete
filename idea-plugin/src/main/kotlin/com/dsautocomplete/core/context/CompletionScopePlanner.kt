package com.dsautocomplete.core.context

import com.dsautocomplete.core.lexer.BraceReconciler
import com.dsautocomplete.core.lexer.CodeLexer
import com.dsautocomplete.core.model.BraceContext
import com.dsautocomplete.core.model.BraceOpenEntry
import com.dsautocomplete.core.model.BraceScanResult
import com.dsautocomplete.core.model.CompletionGranularity
import com.dsautocomplete.core.model.CompletionLengthMode
import com.dsautocomplete.core.model.CompletionScopePlan
import com.dsautocomplete.core.model.DocumentPosition
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.LexerState

/**
 * Classifies cursor context into a concise completion granularity scope ([CompletionScopePlan])
 * and enforces matching stream early-stop + lexical post-process truncation boundaries.
 */
object CompletionScopePlanner {

    private val SEMICOLON_STMT_LANGS = setOf("java", "c", "cpp", "csharp", "php", "dart")
    private val INDENT_SUITE_LANGS = setOf("python", "nim", "coffeescript")

    private val TYPE_CONTAINER_DECL = Regex(
        "^(?:" +
            "(?:(?:export(?:\\s+default)?|declare|pub(?:\\s*\\([^)]*\\))?|public|protected|private|internal|static|final|abstract|sealed|non-sealed|strictfp|open|data|inner|value|annotation|expect|actual|partial|readonly|ref|unsafe|new|file|case|implicit|opaque|extern(?:\\s+\"[^\"]*\")?|template\\s*<[^>]*>|typedef)\\s+)*" +
            "(?:@interface|(?:class|interface|enum(?:\\s+(?:class|struct))?|record(?:\\s+(?:class|struct))?|struct|trait|union|namespace|module|protocol|extension|actor|contract|library|mixin)\\s+[A-Za-z_\$`][\\w\$`]*|export\\s+default\\s+class\\b)" +
            "|type\\s+[A-Za-z_]\\w*(?:\\[[^\\]]*\\])?\\s+(?:struct|interface)\\b" +
            "|(?:pub(?:\\s*\\([^)]*\\))?\\s+)?(?:unsafe\\s+)?(?:impl(?:\\s*<|\\s+[A-Za-z_:])|mod\\s+[A-Za-z_]\\w*)" +
            ")"
    )
    private val KOTLIN_OBJECT_CONTAINER_DECL = Regex(
        "^(?:(?:(?:public|private|protected|internal|open|final|abstract|sealed|data|inner|value|expect|actual)\\s+)*(?:companion\\s+)?object(?:\\s+[A-Za-z_`][\\w`]*|\\s*:|\\s*$)|(?:(?:val|var)\\s+[A-Za-z_`][\\w`]*(?:\\s*:[^=]+)?\\s*=\\s*|return\\s+)object(?:\\s*:.*|\\s*$))"
    )
    private val SWITCH_HEADER = Regex(
        "^(?:switch\\b(?:\\s*\\(|\\s*$|\\s+(?!:).+)|(?:(?:val|var|let|const|return)\\b[^=]*=\\s*|return\\s+)?(?:when|match)\\b(?!\\s*[!=<>]=)(?:\\s*\\(|\\s*$|\\s+\\S.*)|select\\s*$)"
    )
    private val DOUBLE_BLANK_LINE_END = Regex("\\n[ \\t]*\\n[ \\t]*\\z")
    private val NON_EXEC_CONTINUATION_END = Regex("(?:,|\\(|\\[|\\{|->|=>|:)\\z")
    private val CONT_CLAUSE_START = Regex("^(?:else|elif|except|catch|finally|while)\\b")
    private val BLOCK_COMMENT_SINGLE_LINE = Regex("^/\\*.*\\*/\\s*$")
    private val RE_FOR_KEYWORD = Regex("\\bfor\\b")
    private val RE_DIRECTIVE_LINE = Regex(
        "^(?:package|import|from|using\\s+(?:namespace\\b|[A-Za-z_])|global\\s+using\\b|(?:pub(?:\\s*\\([^)]*\\))?\\s+)?use\\s+|extern\\s+crate\\b)|^#\\s*(?:include|define|undef|pragma|if|ifdef|ifndef|elif|else|endif|region|endregion|nullable)\\b"
    )
    private val RE_RUST_ATTR_LINE = Regex("^\\s*#!?\\s*\\[[^\\]]*]\\s*$")
    private val RE_CSHARP_ATTR_LINE = Regex("^\\s*\\[[^\\]\\n]+]\\s*$")
    private val RE_PY_MEMBER_HEAD = Regex("^\\s*(?:(?:async\\s+)?def|class)\\s+[A-Za-z_]\\w*")
    private val RE_LEADING_AT_ANN = Regex("^@[A-Za-z_]\\w*(?:\\.[A-Za-z_]\\w*)*")
    private val ENTRY_POINT_MAIN_LANGS = setOf("java", "kotlin", "csharp", "go", "rust", "c", "cpp", "python")
    private const val DUPLICATE_MAIN_SCOPE_HINT =
        "Note: this file already defines a main() entry point; do NOT generate another main() method here — suggest a field, constructor, or helper method appropriate for this class instead."
    private val RE_EXPLICIT_MAIN_INTENT = Regex(
        "\\bmain\\b|\\bvoid\\s+m\\w*|\\bfun\\s+m\\w*|\\bfunc\\s+m\\w*|\\bfn\\s+m\\w*|\\bMain\\b|(?i:\\bpsvm\\b)|__name__"
    )
    private val RE_COMMENT_MAIN_MENTION = Regex("(?i)\\bmain\\b|主方法|入口")
    private val RE_CPP_RAW_PREFIX = Regex("^R\"([^()\\s\\\\]{0,16})\\(")
    private val RE_JAVA_STATIC_MAIN = Regex(
        "^(?:(?:public|protected|private|final|strictfp|synchronized)\\s+)*static\\s+(?:(?:public|protected|private|final|strictfp|synchronized)\\s+)*void\\s+main\\s*\\("
    )
    private val RE_JAVA_INSTANCE_MAIN = Regex(
        "^(?:(?:public|protected|private|final|strictfp|synchronized)\\s+)*void\\s+main\\s*\\(\\s*(?:(?:final\\s+)?String(?:\\s*(?:\\[\\s*\\]|\\.\\.\\.)\\s*[A-Za-z_\$][\\w\$]*|\\s+[A-Za-z_\$][\\w\$]*\\s*\\[\\s*\\]))?\\s*\\)"
    )
    private val RE_KOTLIN_MAIN = Regex(
        "^(?:(?:public|private|internal)\\s+)?(?:suspend\\s+)?fun\\s+main\\s*\\("
    )
    private val RE_CSHARP_MAIN = Regex(
        "^(?:(?:public|private|internal|protected|async)\\s+)*static\\s+(?:(?:public|protected|private|internal|async)\\s+)*(?:void|int|Task(?:\\s*<\\s*int\\s*>)?)\\s+Main\\s*\\("
    )
    private val RE_GO_MAIN = Regex("^func\\s+main\\s*\\(\\s*\\)")
    private val RE_RUST_MAIN = Regex(
        "^(?:pub(?:\\s*\\([^)]*\\))?\\s+)?(?:async\\s+)?fn\\s+main\\s*\\(\\s*\\)"
    )
    private val RE_C_CPP_MAIN = Regex("^(?:int|void)\\s+main\\s*\\(")
    private val RE_PYTHON_MAIN = Regex(
        "^if\\s+(?:\\(\\s*)?__name__\\s*==\\s*['\"]__main__['\"](?:\\s*\\))?\\s*:"
    )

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
        val fullText = doc.normalizedText

        if (!multiLineEnabled) {
            val suppressEarly = detectSuppressDuplicateMainForEarlyMode(
                doc = doc,
                fullText = fullText,
                caretOffset = caretOffset,
                braceCtx = braceCtx,
                isComment = isComment,
                normLang = normLang,
            )
            return withDuplicateMainGuard(
                CompletionScopePlan(
                    granularity = CompletionGranularity.SINGLE_LINE,
                    maxTokens = minOf(safeUserMax, 48).coerceAtLeast(16),
                    multiLine = false,
                    maxStatements = 1,
                    maxNonEmptyLines = 1,
                    stopOnBalancedStatement = true,
                    stopOnBalancedDoubleNewline = true,
                    singleMemberBlock = false,
                    promptScopeHint = "Complete ONLY the current single line without emitting any newline.",
                ),
                suppressEarly,
            )
        }

        if (isDirectCall || mode == CompletionLengthMode.BLOCK) {
            val suppressEarly = detectSuppressDuplicateMainForEarlyMode(
                doc = doc,
                fullText = fullText,
                caretOffset = caretOffset,
                braceCtx = braceCtx,
                isComment = isComment,
                normLang = normLang,
            )
            val maxTok = if (normLang == "java" && safeUserMax <= 96) {
                maxOf(safeUserMax, 180)
            } else {
                maxOf(safeUserMax, 120)
            }
            return withDuplicateMainGuard(
                CompletionScopePlan(
                    granularity = CompletionGranularity.FULL_BLOCK,
                    maxTokens = maxTok,
                    multiLine = true,
                    maxStatements = 0,
                    maxNonEmptyLines = 0,
                    stopOnBalancedStatement = false,
                    stopOnBalancedDoubleNewline = false,
                    singleMemberBlock = false,
                    promptScopeHint = "",
                ),
                suppressEarly,
            )
        }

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
        val suppressDuplicateMain = if (isInsideNonCommentLiteralOrBlockComment(bCtx, isComment)) {
            false
        } else {
            detectSuppressDuplicateMain(doc, fullText, pos.line, beforeOnLine, normLang, scopeInfo)
        }

        val basePlan = planLineOrSmart(
            doc = doc,
            pos = pos,
            normLang = normLang,
            safeUserMax = safeUserMax,
            mode = mode,
            bCtx = bCtx,
            isComment = isComment,
            beforeOnLine = beforeOnLine,
            beforeTrim = beforeTrim,
            afterTrim = afterTrim,
            scopeInfo = scopeInfo,
        )
        return withDuplicateMainGuard(basePlan, suppressDuplicateMain)
    }

    private fun planLineOrSmart(
        doc: DocumentSnapshot,
        pos: DocumentPosition,
        normLang: String,
        safeUserMax: Int,
        mode: CompletionLengthMode,
        bCtx: BraceContext,
        isComment: Boolean,
        beforeOnLine: String,
        beforeTrim: String,
        afterTrim: String,
        scopeInfo: ScopeAnalysis,
    ): CompletionScopePlan {

        if (mode == CompletionLengthMode.LINE) {
            val isParenOrDotContinuation = beforeTrim.endsWith("(") ||
                beforeTrim.endsWith("[") ||
                beforeTrim.endsWith(".") ||
                beforeTrim.endsWith("?.") ||
                afterTrim.startsWith(")") ||
                afterTrim.startsWith("]")
            val isUnfinishedInline = beforeTrim.isNotEmpty() &&
                !DsConstants.RE_ANNOTATION_LINE.matches(beforeOnLine) &&
                !beforeTrim.endsWith("{") &&
                !DsConstants.RE_PY_BLOCK_LINE.matches(beforeOnLine)
            val stmtTerminatorNote = if (normLang in SEMICOLON_STMT_LANGS && afterTrim.isEmpty()) {
                " including its terminating ';'"
            } else {
                ""
            }
            return CompletionScopePlan(
                granularity = if (isUnfinishedInline) CompletionGranularity.INLINE_STATEMENT else CompletionGranularity.SINGLE_LINE,
                maxTokens = minOf(safeUserMax, 56).coerceAtLeast(24),
                multiLine = isParenOrDotContinuation,
                maxStatements = 1,
                maxNonEmptyLines = if (isParenOrDotContinuation) 2 else 1,
                stopOnBalancedStatement = true,
                stopOnBalancedDoubleNewline = true,
                singleMemberBlock = false,
                promptScopeHint = "Output ONLY 1 concise statement at <CURSOR>$stmtTerminatorNote and stop immediately.",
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

        val isAnnotationOrMemberSig = isMemberHeaderOrAnnotation(
            beforeOnLine = beforeOnLine,
            beforeTrim = beforeTrim,
            normLang = normLang,
            scopeInfo = scopeInfo,
            bCtx = bCtx,
        )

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
            val stmtTerminatorNote = if (normLang in SEMICOLON_STMT_LANGS && afterTrim.isEmpty()) {
                ", including its terminating ';' (since none follows on this line)"
            } else {
                ""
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
                promptScopeHint = "Complete ONLY the current unfinished expression or statement at <CURSOR> (1 statement$stmtTerminatorNote), then stop immediately; do NOT add extra statements.",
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

        if (plan.stopOnBalancedDoubleNewline &&
            DOUBLE_BLANK_LINE_END.containsMatchIn(normAcc) &&
            hasExecutableCodeInAccumulated(normAcc, normLang, braceCtx?.prefixEndState)
        ) {
            return DOUBLE_BLANK_LINE_END.replace(normAcc, "").trimEnd()
        }

        val cutLine = findScopeCutLineIndex(
            text = normAcc,
            normLang = normLang,
            braceCtx = braceCtx,
            plan = plan,
            forStreaming = true,
            cursorIndentCols = 0,
        )
        if (cutLine >= 0) {
            val lines = normAcc.split('\n')
            return lines.subList(0, cutLine + 1).joinToString("\n").trimEnd()
        }

        // Single-statement semicolon fast-stop for inline C-family statement completion
        if (plan.stopOnBalancedStatement &&
            plan.maxStatements == 1 &&
            normLang in SEMICOLON_STMT_LANGS
        ) {
            val lines = normAcc.split('\n')
            val lastIdx = lines.lastIndex
            val trimmedCode = CodeLexer.stripTrailingLineComment(lines[lastIdx], normLang).trimEnd()
            if (trimmedCode.endsWith(";")) {
                val accCode = collectAccumulatedCodeForHeaderCheck(lines, lastIdx, normLang, braceCtx)
                if (!isInsideForHeader(accCode, braceCtx?.forHeaderParenDepthBeforeCaret ?: 0)) {
                    return normAcc.trimEnd()
                }
            }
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

        val cursorIndentCols = if (curLine.trim().isEmpty()) {
            DsConstants.indentWidth(curLine.substring(0, charIdx), 4)
        } else {
            0
        }
        val cutLine = findScopeCutLineIndex(
            text = normText,
            normLang = normLang,
            braceCtx = braceCtx,
            plan = plan,
            forStreaming = false,
            cursorIndentCols = cursorIndentCols,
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
        cursorIndentCols: Int = 0,
    ): Int {
        val lines = text.split('\n')
        val isSemicolonLang = normLang in SEMICOLON_STMT_LANGS
        val isPython = normLang in INDENT_SUITE_LANGS

        var state = braceCtx?.prefixEndState
        var runningParen = 0
        var runningBracket = 0
        var runningBrace = 0
        var sawBraceOpen = false
        var sawNonEmptyCode = false
        var nonEmptyCount = 0
        var completedStatements = 0
        var baseIndentCols = -1
        var lastCodeLineIncomplete = false
        var lastCompleteCodeLineIdx = -1
        var sawPyMemberHeader = false
        var pyMemberIndentCols = -1
        var pyBodyIndentCols = -1
        var sawPyMemberBody = false
        val accCode = StringBuilder()

        for (i in lines.indices) {
            val line = lines[i]
            val trim = line.trim()
            if (trim.isNotEmpty()) {
                nonEmptyCount++
            }

            val prevState = state
            val lineScan = CodeLexer.scanCodeBrackets(line, normLang, state)
            state = lineScan.endState
            runningParen += lineScan.parenDelta
            runningBracket += lineScan.bracketDelta
            runningBrace += lineScan.braceDelta
            if (lineScan.openBracesCount > 0) {
                sawBraceOpen = true
            }

            val codePart = stripCommentsOnLineWithState(line, normLang, prevState).trim()
            val insideMultiLineCommentOrDoc = (prevState?.inBlockComment == true && codePart.isEmpty()) ||
                (state.inBlockComment && codePart.isEmpty()) ||
                (isPython && (prevState?.inTextBlock == true || prevState?.inTripleSingle == true || state.inTextBlock || state.inTripleSingle || isStandalonePythonTripleDocstring(codePart)))
            val commentOnly = codePart.isEmpty() ||
                insideMultiLineCommentOrDoc ||
                BLOCK_COMMENT_SINGLE_LINE.matches(codePart) ||
                isAttrOrAnnotation(line, normLang)
            if (!commentOnly) {
                sawNonEmptyCode = true
                if (accCode.isNotEmpty()) accCode.append('\n')
                accCode.append(codePart)
                val curIndentCols = DsConstants.indentWidth(CodeLexer.leadingWhitespace(line), 4)
                if (baseIndentCols < 0) {
                    baseIndentCols = curIndentCols
                }
                if (isPython && plan.singleMemberBlock) {
                    if (!sawPyMemberHeader && RE_PY_MEMBER_HEAD.containsMatchIn(codePart)) {
                        sawPyMemberHeader = true
                        pyMemberIndentCols = if (i == 0 && curIndentCols == 0 && cursorIndentCols > 0) {
                            cursorIndentCols
                        } else {
                            curIndentCols
                        }
                    } else if (sawPyMemberHeader && curIndentCols > pyMemberIndentCols) {
                        sawPyMemberBody = true
                        if (pyBodyIndentCols < 0 || curIndentCols < pyBodyIndentCols) {
                            pyBodyIndentCols = curIndentCols
                        }
                    }
                }
            }

            val balanced = runningParen <= 0 &&
                runningBracket <= 0 &&
                runningBrace <= 0 &&
                !lineScan.unterminatedString &&
                !state.inBlockComment &&
                !state.inTextBlock &&
                !state.inTripleSingle

            val innerBracesStillUnclosed = plan.granularity != CompletionGranularity.INLINE_STATEMENT &&
                braceCtx != null &&
                (runningBrace + braceCtx.unclosedInnerBraces) > 0

            val nextIdx = nextNonEmptyIndex(lines, i + 1)
            val nextTrim = if (nextIdx >= 0) lines[nextIdx].trim() else null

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

            if (isPython &&
                plan.singleMemberBlock &&
                balanced &&
                sawNonEmptyCode &&
                nextIdx >= 0 &&
                nextTrim != null &&
                !isContinuationStart(nextTrim, normLang)
            ) {
                val nextCols = DsConstants.indentWidth(CodeLexer.leadingWhitespace(lines[nextIdx]), 4)
                val nextStartsMemberOrDecorator = RE_PY_MEMBER_HEAD.containsMatchIn(nextTrim) ||
                    DsConstants.RE_ANNOTATION_LINE.matches(lines[nextIdx])
                if (!sawPyMemberHeader && nextStartsMemberOrDecorator && nextCols <= maxOf(0, baseIndentCols)) {
                    return if (!commentOnly) i else if (lastCompleteCodeLineIdx >= 0) lastCompleteCodeLineIdx else i
                }
                if (sawPyMemberHeader) {
                    val headerHasInlineSuite = Regex(":\\s*\\S").containsMatchIn(codePart) &&
                        !codePart.endsWith(":")
                    val outdentedToSibling = nextCols <= pyMemberIndentCols ||
                        (sawPyMemberBody && nextStartsMemberOrDecorator && pyBodyIndentCols > 0 && nextCols < pyBodyIndentCols)
                    if (outdentedToSibling &&
                        (sawPyMemberBody || headerHasInlineSuite) &&
                        !CONT_CLAUSE_START.containsMatchIn(nextTrim)
                    ) {
                        return if (!commentOnly) i else if (lastCompleteCodeLineIdx >= 0) lastCompleteCodeLineIdx else i
                    }
                }
            }

            if (!balanced || innerBracesStillUnclosed || commentOnly) {
                if (commentOnly &&
                    !lastCodeLineIncomplete &&
                    lastCompleteCodeLineIdx >= 0 &&
                    plan.maxNonEmptyLines > 0 &&
                    balanced &&
                    !innerBracesStillUnclosed &&
                    sawNonEmptyCode &&
                    nonEmptyCount >= plan.maxNonEmptyLines &&
                    nextTrim != null &&
                    !isContinuationStart(nextTrim, normLang)
                ) {
                    return lastCompleteCodeLineIdx
                }
                continue
            }

            val incompleteTail = DsConstants.RE_INCOMPLETE_TAIL.containsMatchIn(codePart) ||
                NON_EXEC_CONTINUATION_END.containsMatchIn(codePart) ||
                isInsideForHeader(accCode.toString(), braceCtx?.forHeaderParenDepthBeforeCaret ?: 0)
            lastCodeLineIncomplete = incompleteTail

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

            if (!incompleteTail && !isInsideForHeader(accCode.toString(), braceCtx?.forHeaderParenDepthBeforeCaret ?: 0)) {
                lastCompleteCodeLineIdx = i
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
            val header = collectOpenBraceHeader(doc, innerOpen, normLang)
            val isSwitch = SWITCH_HEADER.containsMatchIn(header)
            val isCpp = normLang == "c" || normLang == "cpp"
            val hasTopLevelAssignInCpp = isCpp && hasTopLevelEqualsOutsideAngles(header)
            val isTypeContainer = !isSwitch &&
                !hasTopLevelAssignInCpp &&
                (TYPE_CONTAINER_DECL.containsMatchIn(header) ||
                    ((normLang == "kotlin" || normLang == "scala") && KOTLIN_OBJECT_CONTAINER_DECL.containsMatchIn(header)))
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

        if (normLang !in INDENT_SUITE_LANGS) {
            return ScopeAnalysis(
                isMemberOrTopLevel = false,
                enclosingBlockIsSwitch = false,
                hasExecutableCodeAboveInBlock = true,
            )
        }

        // Indentation-based suite languages (e.g. Python)
        val curLine = doc.lineAt(caretLine)
        val curIndentCols = DsConstants.indentWidth(CodeLexer.leadingWhitespace(curLine), 4)
        val pyLines = analyzePythonLinesBeforeCaret(doc, caretLine)
        val caretStateTriple = pyLines.lastOrNull()?.endInTriple ?: false
        if (caretStateTriple) {
            return ScopeAnalysis(
                isMemberOrTopLevel = false,
                enclosingBlockIsSwitch = false,
                hasExecutableCodeAboveInBlock = true,
            )
        }

        var ln = caretLine - 1
        var sawCodeAtSameOrDeeper = false
        while (ln >= 0) {
            val info = pyLines[ln]
            val tLine = doc.lineAt(ln)
            val trim = info.codeTrim
            ln--
            if (trim.isEmpty() || info.isDocOrCommentOnly) continue
            val cols = DsConstants.indentWidth(CodeLexer.leadingWhitespace(tLine), 4)
            if (cols < curIndentCols) {
                var headerTrim = trim
                if (headerTrim.startsWith(")") || headerTrim.startsWith("]")) {
                    var k = ln
                    while (k >= 0) {
                        val prevInfo = pyLines[k]
                        val prevCols = DsConstants.indentWidth(CodeLexer.leadingWhitespace(doc.lineAt(k)), 4)
                        if (!prevInfo.isDocOrCommentOnly && prevInfo.codeTrim.isNotEmpty() && prevCols <= cols) {
                            headerTrim = prevInfo.codeTrim
                            if (Regex("^(?:class|def|async\\s+def|match|if|elif|else|for|while|try|except|finally|with)\\b")
                                    .containsMatchIn(headerTrim)
                            ) {
                                break
                            }
                        }
                        if (k < ln - 10) break
                        k--
                    }
                }
                val isClassHeader = Regex("^class\\b").containsMatchIn(headerTrim)
                val isSwitch = normLang == "python" && Regex("^match\\b").containsMatchIn(headerTrim)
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

    private data class PythonLineMeta(
        val codeTrim: String,
        val isDocOrCommentOnly: Boolean,
        val endInTriple: Boolean,
    )

    private fun analyzePythonLinesBeforeCaret(doc: DocumentSnapshot, caretLine: Int): List<PythonLineMeta> {
        val count = caretLine.coerceIn(0, doc.lineCount)
        val result = ArrayList<PythonLineMeta>(count)
        var tripleDelim = ""
        for (ln in 0 until count) {
            val raw = doc.lineAt(ln)
            val wasInTriple = tripleDelim.isNotEmpty()
            val sb = StringBuilder(raw.length)
            var quote = '\u0000'
            var startedStandaloneTriple = false
            var endedStandaloneTriple = false
            var i = 0
            while (i < raw.length) {
                val c = raw[i]
                if (tripleDelim.isNotEmpty()) {
                    if (c == '\\') {
                        i += 2
                        continue
                    }
                    if (raw.startsWith(tripleDelim, i)) {
                        tripleDelim = ""
                        endedStandaloneTriple = true
                        i += 3
                        continue
                    }
                    i++
                    continue
                }
                if (quote != '\u0000') {
                    sb.append(c)
                    if (c == '\\') {
                        if (i + 1 < raw.length) sb.append(raw[i + 1])
                        i += 2
                        continue
                    }
                    if (c == quote) quote = '\u0000'
                    i++
                    continue
                }
                if (c == '#') break
                if ((c == 'r' || c == 'R' || c == 'u' || c == 'U' || c == 'f' || c == 'F') &&
                    i + 3 < raw.length &&
                    (raw.startsWith("\"\"\"", i + 1) || raw.startsWith("'''", i + 1)) &&
                    sb.toString().isBlank()
                ) {
                    tripleDelim = raw.substring(i + 1, i + 4)
                    startedStandaloneTriple = true
                    i += 4
                    continue
                }
                if ((c == '"' || c == '\'') && raw.startsWith("$c$c$c", i)) {
                    tripleDelim = "$c$c$c"
                    if (sb.toString().isBlank()) {
                        startedStandaloneTriple = true
                    } else {
                        sb.append(c).append(c)
                    }
                    i += 3
                    continue
                }
                if (c == '"' || c == '\'') {
                    quote = c
                    sb.append(c)
                    i++
                    continue
                }
                sb.append(c)
                i++
            }
            val codeTrim = sb.toString().trim()
            val docOrCommentOnly = codeTrim.isEmpty() && (wasInTriple || startedStandaloneTriple || endedStandaloneTriple || raw.trim().isEmpty() || raw.trim().startsWith("#"))
            result.add(PythonLineMeta(codeTrim = codeTrim, isDocOrCommentOnly = docOrCommentOnly, endInTriple = tripleDelim.isNotEmpty()))
        }
        return result
    }

    private fun collectOpenBraceHeader(doc: DocumentSnapshot, innerOpen: BraceOpenEntry, normLang: String): String {
        val openLine = innerOpen.line.coerceIn(0, (doc.lineCount - 1).coerceAtLeast(0))
        val openLineText = doc.lineAt(openLine)
        val openCol = innerOpen.col.coerceIn(0, openLineText.length)
        val openOffset = doc.offsetAt(DocumentPosition(openLine, openCol))
        val minLine = (openLine - 7).coerceAtLeast(0)
        val minOffset = doc.offsetAt(DocumentPosition(minLine, 0))
        val full = doc.normalizedText.substring(0, openOffset.coerceIn(0, doc.normalizedText.length))

        val isRust = normLang == "rust"
        val isCpp = normLang == "c" || normLang == "cpp"
        val isCsharp = normLang == "csharp"
        val isGo = normLang == "go"
        val isJsTs = normLang in setOf("javascript", "typescript", "javascriptreact", "typescriptreact")
        val isTripleRaw = normLang == "kotlin" || normLang == "scala" || isCsharp
        val isTripleEscaped = normLang == "java" || normLang == "groovy" || normLang == "swift" || normLang == "dart"
        val isSlashLine = normLang in DsConstants.C_FAMILY_LANGS || normLang in DsConstants.SLASH_LINE_EXTRA_LANGS || normLang.isEmpty()
        val isSlashBlock = normLang in DsConstants.C_FAMILY_LANGS || normLang in DsConstants.SLASH_BLOCK_EXTRA_LANGS || normLang.isEmpty()
        val isHashLang = normLang in DsConstants.HASH_COMMENT_LANGS

        val sb = StringBuilder()
        var inBlockComment = false
        var inLineComment = false
        var inTextBlock = false
        var rawCloseDelim = ""
        var inCsharpVerbatim = false
        var inTemplate = false
        val templateBraceStack = mutableListOf<Int>()
        var inQuote: Char? = null
        var escapeNext = false
        var parenDepth = 0

        fun emitChar(ch: Char, idx: Int) {
            if (idx >= minOffset) sb.append(ch)
        }

        val n = full.length
        var i = 0
        while (i < n) {
            val c = full[i]
            if (inLineComment) {
                if (c == '\n') {
                    inLineComment = false
                    emitChar(' ', i)
                }
                i++
                continue
            }
            if (inBlockComment) {
                if (c == '*' && i + 1 < n && full[i + 1] == '/') {
                    inBlockComment = false
                    emitChar(' ', i)
                    i += 2
                } else {
                    i++
                }
                continue
            }
            if (inTextBlock) {
                if (escapeNext) {
                    escapeNext = false
                    i++
                    continue
                }
                if (isTripleEscaped && c == '\\') {
                    escapeNext = true
                    i++
                    continue
                }
                if (full.startsWith("\"\"\"", i)) {
                    inTextBlock = false
                    if (i >= minOffset) sb.append("\"\"")
                    i += 3
                    continue
                }
                i++
                continue
            }
            if (rawCloseDelim.isNotEmpty()) {
                if (full.startsWith(rawCloseDelim, i)) {
                    val dLen = rawCloseDelim.length
                    rawCloseDelim = ""
                    if (i >= minOffset) sb.append("\"\"")
                    i += dLen
                    continue
                }
                i++
                continue
            }
            if (inCsharpVerbatim) {
                if (c == '"') {
                    if (i + 1 < n && full[i + 1] == '"') {
                        i += 2
                        continue
                    }
                    inCsharpVerbatim = false
                    if (i >= minOffset) sb.append("\"\"")
                }
                i++
                continue
            }
            if (inTemplate) {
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
                if (c == '$' && i + 1 < n && full[i + 1] == '{') {
                    inTemplate = false
                    templateBraceStack.add(0)
                    emitChar(' ', i)
                    i += 2
                    continue
                }
                if (c == '`') {
                    inTemplate = false
                    if (i >= minOffset) sb.append("\"\"")
                }
                i++
                continue
            }
            if (inQuote != null) {
                if (c == '\n' && !(isGo && inQuote == '`')) {
                    if (!escapeNext) inQuote = null
                    escapeNext = false
                    emitChar(' ', i)
                    i++
                    continue
                }
                if (escapeNext) {
                    escapeNext = false
                    i++
                    continue
                }
                if (!(isGo && inQuote == '`') && c == '\\') {
                    escapeNext = true
                    i++
                    continue
                }
                if (c == inQuote) {
                    inQuote = null
                    if (i >= minOffset) sb.append("\"\"")
                }
                i++
                continue
            }

            if (isSlashLine && c == '/' && i + 1 < n && full[i + 1] == '/') {
                inLineComment = true
                i += 2
                continue
            }
            if (isSlashBlock && c == '/' && i + 1 < n && full[i + 1] == '*') {
                inBlockComment = true
                i += 2
                continue
            }
            if (isHashLang && c == '#') {
                inLineComment = true
                i++
                continue
            }
            if ((isTripleEscaped || isTripleRaw) && full.startsWith("\"\"\"", i)) {
                inTextBlock = true
                i += 3
                continue
            }
            if (isRust && (c == 'r' || ((c == 'b' || c == 'c') && i + 1 < n && full[i + 1] == 'r')) &&
                (i == 0 || !(full[i - 1].isLetterOrDigit() || full[i - 1] == '_'))
            ) {
                var j = if (c == 'r') i + 1 else i + 2
                var hashes = 0
                while (j < n && full[j] == '#') {
                    hashes++
                    j++
                }
                if (j < n && full[j] == '"') {
                    rawCloseDelim = "\"" + "#".repeat(hashes)
                    i = j + 1
                    continue
                }
            }
            if (isCpp && c == 'R' && i + 1 < n && full[i + 1] == '"' &&
                (i == 0 || !(full[i - 1].isLetterOrDigit() || full[i - 1] == '_'))
            ) {
                val m = Regex("^R\"([^()\\s\\\\]{0,16})\\(").find(full.substring(i, minOf(n, i + 32)))
                if (m != null) {
                    rawCloseDelim = ")" + m.groupValues[1] + "\""
                    i += m.value.length
                    continue
                }
            }
            if (isCsharp && ((c == '@' && i + 1 < n && full[i + 1] == '"') ||
                    ((c == '$' || c == '@') && i + 2 < n && (full[i + 1] == '@' || full[i + 1] == '$') && full[i + 2] == '"'))
            ) {
                inCsharpVerbatim = true
                i += if (c == '@' && full[i + 1] == '"') 2 else 3
                continue
            }
            if (isJsTs && c == '`') {
                inTemplate = true
                i++
                continue
            }
            if (c == '"' || (isGo && c == '`') || (c == '\'' && !(isRust && !isRustCharLiteral(full, i)))) {
                inQuote = c
                i++
                continue
            }

            if (c == '(') parenDepth++
            else if (c == ')' && parenDepth > 0) parenDepth--

            if (isJsTs && templateBraceStack.isNotEmpty()) {
                if (c == '{') {
                    templateBraceStack[templateBraceStack.lastIndex]++
                } else if (c == '}') {
                    if (templateBraceStack[templateBraceStack.lastIndex] == 0) {
                        templateBraceStack.removeAt(templateBraceStack.lastIndex)
                        inTemplate = true
                        i++
                        continue
                    }
                    templateBraceStack[templateBraceStack.lastIndex]--
                }
            }

            if ((c == ';' || c == '{' || c == '}') && parenDepth == 0) {
                if (i >= minOffset) {
                    sb.clear()
                }
                i++
                continue
            }

            if (c == '\n' || c == '\r' || c == '\t' || c == ' ') {
                emitChar(' ', i)
            } else {
                emitChar(c, i)
            }
            i++
        }

        val collapsed = sb.toString().replace(Regex("\\s+"), " ").trim()
        return stripLeadingDecoratorsForHeader(collapsed, normLang)
    }

    private fun isRustCharLiteral(s: String, quoteIdx: Int): Boolean {
        val next1 = s.getOrNull(quoteIdx + 1) ?: return false
        val next2 = s.getOrNull(quoteIdx + 2)
        return next1 == '\\' || (next2 == '\'' && next1 != '\'' && next1 != '\n')
    }

    private fun stripLeadingDecoratorsForHeader(s: String, normLang: String): String {
        var cur = s.trimStart()
        while (cur.isNotEmpty()) {
            if (cur.startsWith("@")) {
                val m = RE_LEADING_AT_ANN.find(cur) ?: break
                if (m.value == "@interface") break
                var i = m.value.length
                while (i < cur.length && cur[i].isWhitespace()) i++
                if (i < cur.length && cur[i] == '(') {
                    var depth = 0
                    var q = '\u0000'
                    while (i < cur.length) {
                        val ch = cur[i]
                        if (q != '\u0000') {
                            if (ch == '\\') {
                                i += 2
                                continue
                            }
                            if (ch == q) q = '\u0000'
                        } else {
                            if (ch == '"' || ch == '\'') q = ch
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
                cur = cur.substring(minOf(i, cur.length)).trimStart()
                continue
            }
            if ((normLang == "rust" && cur.startsWith("#[")) || (normLang == "csharp" && cur.startsWith("["))) {
                val close = cur.indexOf(']')
                if (close < 0) break
                cur = cur.substring(close + 1).trimStart()
                continue
            }
            break
        }
        return cur
    }

    private fun hasTopLevelEqualsOutsideAngles(header: String): Boolean {
        var angle = 0
        var paren = 0
        for (c in header) {
            when (c) {
                '<' -> angle++
                '>' -> if (angle > 0) angle--
                '(' -> paren++
                ')' -> if (paren > 0) paren--
                '=' -> if (angle == 0 && paren == 0) return true
            }
        }
        return false
    }

    private fun isMemberHeaderOrAnnotation(
        beforeOnLine: String,
        beforeTrim: String,
        normLang: String,
        scopeInfo: ScopeAnalysis,
        bCtx: BraceContext,
    ): Boolean {
        if (!scopeInfo.isMemberOrTopLevel) return false
        if (bCtx.isBraceLang && !bCtx.inCodeContext) return false
        if (beforeTrim.isEmpty()) return false
        if (isAttrOrAnnotation(beforeOnLine, normLang)) return true
        if (beforeTrim.endsWith(";") || beforeTrim.endsWith("{") || beforeTrim.endsWith("}") || '=' in beforeTrim) return false
        if (PolyglotContextEngine.isCommentLine(beforeOnLine, normLang)) return false
        if (beforeTrim.startsWith("/*") ||
            beforeTrim.startsWith("*") ||
            beforeTrim.startsWith("\"\"\"") ||
            beforeTrim.startsWith("'''") ||
            beforeTrim.startsWith("<!--")
        ) {
            return false
        }
        if (RE_DIRECTIVE_LINE.containsMatchIn(beforeTrim)) return false

        val cleaned = stripLeadingDecoratorsForHeader(beforeTrim, normLang)
        if (cleaned.isEmpty()) return false

        if (normLang in INDENT_SUITE_LANGS) {
            return Regex("^(?:(?:async\\s+)?def|class)\\b").containsMatchIn(cleaned)
        }
        if (normLang == "go") {
            return Regex("^(?:func\\b|type\\s+[A-Za-z_]\\w*(?:\\[[^\\]]*\\])?\\s+(?:struct|interface)\\b)").containsMatchIn(cleaned)
        }
        if (normLang == "rust") {
            return Regex("^(?:pub(?:\\s*\\([^)]*\\))?\\s+)?(?:default\\s+|const\\s+|async\\s+|unsafe\\s+|extern(?:\\s+\"[^\"]*\")?\\s+)*(?:fn|struct|enum|trait|impl|mod)\\b")
                .containsMatchIn(cleaned)
        }
        if (normLang == "kotlin") {
            return Regex(
                "^(?:(?:public|private|protected|internal|open|final|abstract|sealed|data|inner|value|enum|annotation|expect|actual|override|suspend|inline|noinline|crossinline|tailrec|operator|infix|external)\\s+)*(?:fun|class|interface|object|companion\\s+object)\\b"
            ).containsMatchIn(cleaned)
        }
        if (normLang in setOf("javascript", "typescript", "javascriptreact", "typescriptreact")) {
            if (Regex("^(?:export(?:\\s+default)?\\s+)?(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?(?:function|class|interface|enum|namespace|module)\\b")
                    .containsMatchIn(cleaned)
            ) {
                return true
            }
            val parenIdx = findTopLevelParenIndex(cleaned)
            if (parenIdx <= 0) return false
            val beforeParen = cleaned.substring(0, parenIdx).trim()
            if ('.' in beforeParen) return false
            return Regex("^(?:(?:public|private|protected|static|readonly|override|abstract|declare|async|get|set)\\s+)+\\*?[A-Za-z_\$#][\\w\$]*\\s*(?:<[^>]*>)?$")
                .matches(beforeParen)
        }

        // Java, C#, C, C++, Scala, etc.
        if (Regex(
                "^(?:(?:public|protected|private|internal|static|final|abstract|sealed|non-sealed|strictfp|partial|readonly|ref|unsafe|new|file|case|implicit|open|opaque|template\\s*<[^>]*>)\\s+)*(?:@interface|(?:class|interface|enum|record|struct|union|namespace|trait|protocol|extension|actor)\\b)"
            ).containsMatchIn(cleaned)
        ) {
            return true
        }
        if (Regex("^(?:(?:public|protected|private|internal|static|final|abstract|synchronized|override|virtual|async|inline|constexpr)\\s+)*void\\b")
                .containsMatchIn(cleaned)
        ) {
            return true
        }

        val parenIdx = findTopLevelParenIndex(cleaned)
        if (parenIdx <= 0) return false
        val beforeParen = cleaned.substring(0, parenIdx).trim()
        if (beforeParen.isEmpty() || beforeParen.endsWith("!")) return false
        if (Regex("^(?:if|else|for|while|do|switch|catch|synchronized|lock|using|fixed|return|throw|new|await|yield|assert|sizeof|typeof|decltype|print|println)\\b")
                .containsMatchIn(beforeParen)
        ) {
            return false
        }
        val dotOutsideAngles = hasDotOutsideAngles(beforeParen)
        if (dotOutsideAngles) return false
        // Require either whitespace-separated return-type/modifiers + method name, or modifier + ctor, or UpperCamelCase ctor
        val hasSpaceOutsideAngles = hasWhitespaceOutsideAngles(beforeParen)
        if (hasSpaceOutsideAngles) return true
        return Regex("^[A-Z][A-Za-z0-9_\$]*(?:<[^>]*>)?$").matches(beforeParen)
    }

    private fun findTopLevelParenIndex(s: String): Int {
        var angle = 0
        for (i in s.indices) {
            when (s[i]) {
                '<' -> angle++
                '>' -> if (angle > 0) angle--
                '(' -> if (angle == 0) return i
            }
        }
        return -1
    }

    private fun hasDotOutsideAngles(s: String): Boolean {
        var angle = 0
        for (c in s) {
            when (c) {
                '<' -> angle++
                '>' -> if (angle > 0) angle--
                '.' -> if (angle == 0) return true
            }
        }
        return false
    }

    private fun hasWhitespaceOutsideAngles(s: String): Boolean {
        var angle = 0
        for (c in s) {
            when {
                c == '<' -> angle++
                c == '>' && angle > 0 -> angle--
                c.isWhitespace() && angle == 0 -> return true
            }
        }
        return false
    }

    private fun isAttrOrAnnotation(line: String, normLang: String): Boolean {
        if (DsConstants.RE_ANNOTATION_LINE.matches(line)) return true
        if (normLang == "rust" && RE_RUST_ATTR_LINE.matches(line)) return true
        if (normLang == "csharp" && RE_CSHARP_ATTR_LINE.matches(line)) return true
        return false
    }

    private fun isStandalonePythonTripleDocstring(codePart: String): Boolean {
        val t = codePart.trim()
        return t == "\"\"" || t == "\"\"\"\"\"\"" || t == "''''''" ||
            (t.startsWith("\"\"\"") && t.endsWith("\"\"\"")) ||
            (t.startsWith("'''") && t.endsWith("'''"))
    }

    private fun stripCommentsOnLineWithState(line: String, normLang: String, prevState: LexerState?): String {
        val isHash = normLang in DsConstants.HASH_COMMENT_LANGS
        val isDash = normLang in DsConstants.DASH_COMMENT_LANGS
        val isSlashLine = normLang in DsConstants.C_FAMILY_LANGS || normLang in DsConstants.SLASH_LINE_EXTRA_LANGS || normLang.isEmpty()
        val isSlashBlock = normLang in DsConstants.C_FAMILY_LANGS || normLang in DsConstants.SLASH_BLOCK_EXTRA_LANGS || normLang.isEmpty()

        var inBlock = prevState?.inBlockComment ?: false
        var blockClose = prevState?.blockCloseDelim?.ifEmpty { "*/" } ?: "*/"
        if (prevState?.inTextBlock == true || prevState?.inTripleSingle == true ||
            prevState?.inRawStringDelim?.isNotEmpty() == true || prevState?.inCsharpVerbatim == true ||
            prevState?.templateBacktick == true
        ) {
            return line
        }

        val sb = StringBuilder(line.length)
        val n = line.length
        var i = 0
        var quote: Char? = prevState?.quote
        var escape = prevState?.escapeNext ?: false
        while (i < n) {
            val c = line[i]
            if (inBlock) {
                if (line.startsWith(blockClose, i)) {
                    val closeLen = blockClose.length
                    inBlock = false
                    blockClose = "*/"
                    sb.append(' ')
                    i += closeLen
                } else {
                    i++
                }
                continue
            }
            if (quote != null) {
                sb.append(c)
                if (escape) {
                    escape = false
                    i++
                    continue
                }
                if (c == '\\') {
                    escape = true
                    i++
                    continue
                }
                if (c == quote) quote = null
                i++
                continue
            }
            if (isSlashLine && c == '/' && i + 1 < n && line[i + 1] == '/') break
            if (isSlashBlock && c == '/' && i + 1 < n && line[i + 1] == '*') {
                inBlock = true
                blockClose = "*/"
                i += 2
                continue
            }
            if (isHash && c == '#') break
            if (isDash && c == '-' && i + 1 < n && line[i + 1] == '-') {
                if (normLang == "lua" && line.startsWith("--[[", i)) {
                    inBlock = true
                    blockClose = "]]"
                    i += 4
                    continue
                }
                break
            }
            if (c == '"' || c == '\'' || c == '`') {
                quote = c
            }
            sb.append(c)
            i++
        }
        return sb.toString()
    }

    private fun hasExecutableCodeInAccumulated(
        normAcc: String,
        normLang: String,
        initState: LexerState?,
    ): Boolean {
        val lines = normAcc.split('\n')
        var state = initState
        val isPython = normLang in INDENT_SUITE_LANGS
        for (line in lines) {
            val prevState = state
            val scan = CodeLexer.scanCodeBrackets(line, normLang, state)
            state = scan.endState
            val codePart = stripCommentsOnLineWithState(line, normLang, prevState).trim()
            val insideMulti = (prevState?.inBlockComment == true && codePart.isEmpty()) ||
                (state.inBlockComment && codePart.isEmpty()) ||
                (isPython && (prevState?.inTextBlock == true || prevState?.inTripleSingle == true || state.inTextBlock || state.inTripleSingle || isStandalonePythonTripleDocstring(codePart)))
            val commentOnly = codePart.isEmpty() ||
                insideMulti ||
                BLOCK_COMMENT_SINGLE_LINE.matches(codePart) ||
                isAttrOrAnnotation(line, normLang)
            if (!commentOnly) return true
        }
        return false
    }

    private fun collectAccumulatedCodeForHeaderCheck(
        lines: List<String>,
        endIdx: Int,
        normLang: String,
        braceCtx: BraceContext?,
    ): String {
        val sb = StringBuilder()
        var state = braceCtx?.prefixEndState
        for (k in 0..minOf(endIdx, lines.lastIndex)) {
            val prev = state
            state = CodeLexer.scanCodeBrackets(lines[k], normLang, state).endState
            val codePart = stripCommentsOnLineWithState(lines[k], normLang, prev).trim()
            if (codePart.isNotEmpty()) {
                if (sb.isNotEmpty()) sb.append(' ')
                sb.append(codePart)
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
        if (trimmedLine.startsWith("//") ||
            trimmedLine.startsWith("/*") ||
            trimmedLine.startsWith("*/") ||
            trimmedLine.startsWith("--")
        ) {
            return false
        }
        if (trimmedLine.startsWith(".") || trimmedLine.startsWith("?.") || trimmedLine.startsWith("::")) return true
        val first = trimmedLine[0]
        if (first in charArrayOf(')', ']', '}', ',', ';', '?', ':')) return true
        if (trimmedLine.startsWith("&&") || trimmedLine.startsWith("||")) return true
        if (normLang !in SEMICOLON_STMT_LANGS) {
            if (first == '+' && !trimmedLine.startsWith("++")) return true
            if (first == '-' && !trimmedLine.startsWith("--") && !trimmedLine.startsWith("->")) return true
            if (first == '*' &&
                !(normLang in setOf("go", "rust") && trimmedLine.length > 1 && (trimmedLine[1].isLetter() || trimmedLine[1] == '_'))
            ) {
                return true
            }
            if (first == '/') return true
        }
        if (CONT_CLAUSE_START.containsMatchIn(trimmedLine)) return true
        return false
    }

    private fun isInsideForHeader(codePart: String, initialForParenDepth: Int = 0): Boolean {
        if (!codePart.contains(";")) return false
        if (initialForParenDepth > 0) {
            // Check whether accumulated code closed all parens opened by the `for (` before caret
            var depth = initialForParenDepth
            var q = '\u0000'
            var i = 0
            while (i < codePart.length) {
                val c = codePart[i]
                if (q != '\u0000') {
                    if (c == '\\') {
                        i += 2
                        continue
                    }
                    if (c == q) q = '\u0000'
                    i++
                    continue
                }
                when (c) {
                    '"', '\'' -> q = c
                    '(' -> depth++
                    ')' -> {
                        depth--
                        if (depth <= 0) break
                    }
                }
                i++
            }
            if (depth > 0) return true
        }
        val matches = RE_FOR_KEYWORD.findAll(codePart).toList()
        if (matches.isEmpty()) return false
        val lastFor = matches.last().range.first
        val openIdx = codePart.indexOf('(', lastFor)
        if (openIdx < 0) return false
        if (codePart.substring(lastFor + 3, openIdx).any { !it.isWhitespace() }) return false
        val tail = codePart.substring(openIdx)
        var depth = 0
        var q = '\u0000'
        var i = 0
        while (i < tail.length) {
            val c = tail[i]
            if (q != '\u0000') {
                if (c == '\\') {
                    i += 2
                    continue
                }
                if (c == q) q = '\u0000'
                i++
                continue
            }
            when (c) {
                '"', '\'' -> q = c
                '(' -> depth++
                ')' -> {
                    depth--
                    if (depth == 0) return false
                }
            }
            i++
        }
        return depth > 0
    }

    private fun isCommentOnlyLine(line: String, normLang: String): Boolean {
        val trim = line.trim()
        if (trim.isEmpty()) return true
        if (PolyglotContextEngine.isCommentLine(line, normLang)) return true
        return BLOCK_COMMENT_SINGLE_LINE.matches(trim) || trim.startsWith("/*") || trim.startsWith("*") || trim.endsWith("*/")
    }

    private fun hasPotentialMainMarker(text: String): Boolean =
        text.contains("main") || text.contains("Main") || text.contains("__main__")

    private fun withDuplicateMainGuard(
        plan: CompletionScopePlan,
        suppressDuplicateMain: Boolean,
    ): CompletionScopePlan {
        if (!suppressDuplicateMain) return plan
        val updatedHint = if (plan.promptScopeHint.isBlank()) {
            DUPLICATE_MAIN_SCOPE_HINT
        } else {
            "${plan.promptScopeHint} $DUPLICATE_MAIN_SCOPE_HINT"
        }
        return plan.copy(
            suppressDuplicateMain = true,
            promptScopeHint = updatedHint,
        )
    }

    private fun isInsideNonCommentLiteralOrBlockComment(bCtx: BraceContext, isComment: Boolean): Boolean {
        if (!bCtx.isBraceLang) return false
        if (!bCtx.inCodeContext && !isComment) return true
        val st = bCtx.prefixEndState ?: return false
        return st.inBlockComment ||
            st.quote != null ||
            st.inTextBlock ||
            st.inTripleSingle ||
            st.inRawStringDelim.isNotEmpty() ||
            st.inCsharpVerbatim ||
            st.templateBacktick
    }

    private fun detectSuppressDuplicateMainForEarlyMode(
        doc: DocumentSnapshot,
        fullText: String,
        caretOffset: Int,
        braceCtx: BraceContext?,
        isComment: Boolean,
        normLang: String,
    ): Boolean {
        if (normLang !in ENTRY_POINT_MAIN_LANGS || !hasPotentialMainMarker(fullText)) return false
        val safeOffset = caretOffset.coerceIn(0, fullText.length)
        val bCtx = braceCtx ?: BraceReconciler.analyzeCursorBraceContext(doc, safeOffset)
        if (isInsideNonCommentLiteralOrBlockComment(bCtx, isComment)) return false
        val pos = doc.positionAt(safeOffset)
        val curLine = doc.lineAt(pos.line)
        val charIdx = pos.character.coerceIn(0, curLine.length)
        val beforeOnLine = curLine.substring(0, charIdx)
        val scopeInfo = analyzeEnclosingScope(doc, safeOffset, pos.line, normLang, bCtx)
        return detectSuppressDuplicateMain(doc, fullText, pos.line, beforeOnLine, normLang, scopeInfo)
    }

    private fun detectSuppressDuplicateMain(
        doc: DocumentSnapshot,
        fullText: String,
        caretLine: Int,
        beforeOnLine: String,
        normLang: String,
        scopeInfo: ScopeAnalysis,
    ): Boolean {
        if (normLang !in ENTRY_POINT_MAIN_LANGS) return false
        if (!hasPotentialMainMarker(fullText)) return false
        if (!scopeInfo.isMemberOrTopLevel) return false
        if (RE_EXPLICIT_MAIN_INTENT.containsMatchIn(beforeOnLine)) return false
        if (isCommentOnlyLine(beforeOnLine, normLang) && RE_COMMENT_MAIN_MENTION.containsMatchIn(beforeOnLine)) {
            return false
        }
        if (hasCommentAboveMentioningMain(doc, caretLine, normLang)) return false
        return hasEntryPointMainOutsideLine(fullText, normLang, skipLineIndex = caretLine)
    }

    private fun hasCommentAboveMentioningMain(
        doc: DocumentSnapshot,
        caretLine: Int,
        normLang: String,
    ): Boolean {
        if (caretLine <= 0) return false
        var checkedNonBlank = 0
        var ln = caretLine - 1
        var blockStartLine = -1
        while (ln >= 0 && checkedNonBlank < 3) {
            val line = doc.lineAt(ln)
            val trim = line.trim()
            if (trim.isEmpty()) {
                ln--
                continue
            }
            if (blockStartLine >= 0) {
                checkedNonBlank++
                if (RE_COMMENT_MAIN_MENTION.containsMatchIn(line)) return true
                if (ln <= blockStartLine) blockStartLine = -1
                ln--
                continue
            }
            if (trim.endsWith("*/")) {
                val foundStart = PolyglotContextEngine.findBlockCommentStart({ k -> doc.lineAt(k) }, ln)
                if (foundStart >= 0) {
                    checkedNonBlank++
                    if (RE_COMMENT_MAIN_MENTION.containsMatchIn(line)) return true
                    if (foundStart < ln) {
                        blockStartLine = foundStart
                    }
                    ln--
                    continue
                }
            }
            if (isCommentOnlyLine(line, normLang) && !trim.endsWith("*/")) {
                checkedNonBlank++
                if (RE_COMMENT_MAIN_MENTION.containsMatchIn(line)) return true
                ln--
                continue
            }
            if (isAttrOrAnnotation(line, normLang)) {
                ln--
                continue
            }
            break
        }
        return false
    }

    fun containsEntryPointMainDecl(text: String, normLang: String): Boolean {
        val lang = DsConstants.normalizeLanguageId(normLang)
        if (lang !in ENTRY_POINT_MAIN_LANGS || !hasPotentialMainMarker(text)) return false
        return hasEntryPointMainOutsideLine(text, lang, skipLineIndex = -1)
    }

    private fun hasEntryPointMainOutsideLine(
        text: String,
        normLang: String,
        skipLineIndex: Int,
    ): Boolean {
        val normText = if ('\r' in text) text.replace("\r\n", "\n").replace('\r', '\n') else text
        val isPython = normLang == "python"
        val isRust = normLang == "rust"
        val isCpp = normLang == "c" || normLang == "cpp"
        val isCsharp = normLang == "csharp"
        val isGo = normLang == "go"
        val isTripleRaw = normLang == "kotlin" || isCsharp
        val isTripleEscaped = normLang == "java" || isPython
        val isSlashLine = !isPython
        val isSlashBlock = !isPython
        val isHashLang = isPython

        var inBlockComment = false
        var inLineComment = false
        var inTextBlock = false
        var inTripleSingle = false
        var rawCloseDelim = ""
        var inCsharpVerbatim = false
        var inQuote: Char? = null
        var escapeNext = false
        var lineIdx = 0
        val lineBuf = StringBuilder()

        fun flushAndCheckLine(): Boolean {
            val matched = if (lineIdx != skipLineIndex && lineBuf.isNotEmpty()) {
                lineContainsEntryPointMainDecl(lineBuf.toString(), normLang)
            } else {
                false
            }
            lineBuf.setLength(0)
            lineIdx++
            return matched
        }

        val n = normText.length
        var i = 0
        while (i < n) {
            val c = normText[i]
            if (c == '\n') {
                inLineComment = false
                escapeNext = false
                if (!(isGo && inQuote == '`')) {
                    inQuote = null
                }
                if (flushAndCheckLine()) return true
                i++
                continue
            }

            if (inLineComment) {
                i++
                continue
            }
            if (inBlockComment) {
                if (c == '*' && i + 1 < n && normText[i + 1] == '/') {
                    inBlockComment = false
                    lineBuf.append(' ')
                    i += 2
                } else {
                    i++
                }
                continue
            }
            if (inTextBlock || inTripleSingle) {
                val delim = if (inTextBlock) "\"\"\"" else "'''"
                if (escapeNext) {
                    escapeNext = false
                    i++
                    continue
                }
                if (isTripleEscaped && c == '\\') {
                    escapeNext = true
                    i++
                    continue
                }
                if (normText.startsWith(delim, i)) {
                    inTextBlock = false
                    inTripleSingle = false
                    lineBuf.append(' ')
                    i += 3
                    continue
                }
                i++
                continue
            }
            if (rawCloseDelim.isNotEmpty()) {
                if (normText.startsWith(rawCloseDelim, i)) {
                    val dLen = rawCloseDelim.length
                    rawCloseDelim = ""
                    lineBuf.append(' ')
                    i += dLen
                    continue
                }
                i++
                continue
            }
            if (inCsharpVerbatim) {
                if (c == '"') {
                    if (i + 1 < n && normText[i + 1] == '"') {
                        i += 2
                        continue
                    }
                    inCsharpVerbatim = false
                    lineBuf.append(' ')
                }
                i++
                continue
            }
            if (inQuote != null) {
                if (!(isGo && inQuote == '`')) {
                    lineBuf.append(c)
                }
                if (escapeNext) {
                    escapeNext = false
                    i++
                    continue
                }
                if (!(isGo && inQuote == '`') && c == '\\') {
                    escapeNext = true
                    i++
                    continue
                }
                if (c == inQuote) {
                    inQuote = null
                    if (isGo && c == '`') {
                        lineBuf.append(' ')
                    }
                }
                i++
                continue
            }

            if (isSlashLine && c == '/' && i + 1 < n && normText[i + 1] == '/') {
                inLineComment = true
                i += 2
                continue
            }
            if (isSlashBlock && c == '/' && i + 1 < n && normText[i + 1] == '*') {
                inBlockComment = true
                i += 2
                continue
            }
            if (isHashLang && c == '#') {
                inLineComment = true
                i++
                continue
            }
            if ((isTripleEscaped || isTripleRaw) && normText.startsWith("\"\"\"", i)) {
                inTextBlock = true
                i += 3
                continue
            }
            if (isPython && normText.startsWith("'''", i)) {
                inTripleSingle = true
                i += 3
                continue
            }
            if (isRust && (c == 'r' || ((c == 'b' || c == 'c') && i + 1 < n && normText[i + 1] == 'r')) &&
                (i == 0 || !(normText[i - 1].isLetterOrDigit() || normText[i - 1] == '_'))
            ) {
                var j = if (c == 'r') i + 1 else i + 2
                var hashes = 0
                while (j < n && normText[j] == '#') {
                    hashes++
                    j++
                }
                if (j < n && normText[j] == '"') {
                    rawCloseDelim = "\"" + "#".repeat(hashes)
                    i = j + 1
                    continue
                }
            }
            if (isCpp && c == 'R' && i + 1 < n && normText[i + 1] == '"' &&
                (i == 0 || !(normText[i - 1].isLetterOrDigit() || normText[i - 1] == '_'))
            ) {
                val m = RE_CPP_RAW_PREFIX.find(normText.substring(i, minOf(n, i + 32)))
                if (m != null) {
                    rawCloseDelim = ")" + m.groupValues[1] + "\""
                    i += m.value.length
                    continue
                }
            }
            if (isCsharp && ((c == '@' && i + 1 < n && normText[i + 1] == '"') ||
                    ((c == '$' || c == '@') && i + 2 < n && (normText[i + 1] == '@' || normText[i + 1] == '$') && normText[i + 2] == '"'))
            ) {
                inCsharpVerbatim = true
                i += if (c == '@' && normText[i + 1] == '"') 2 else 3
                continue
            }
            if (c == '"' || (isGo && c == '`') ||
                (c == '\'' && !(isRust && !isRustCharLiteral(normText, i)) && !(isCpp && isCppDigitSeparator(normText, i)))
            ) {
                inQuote = c
                if (!(isGo && c == '`')) {
                    lineBuf.append(c)
                }
                i++
                continue
            }

            lineBuf.append(c)
            i++
        }

        return flushAndCheckLine()
    }

    private fun isCppDigitSeparator(s: String, quoteIdx: Int): Boolean {
        val prev = s.getOrNull(quoteIdx - 1) ?: return false
        val next = s.getOrNull(quoteIdx + 1) ?: return false
        if (s.getOrNull(quoteIdx + 2) == '\'') return false
        val prevHex = prev.isDigit() || prev in 'a'..'f' || prev in 'A'..'F'
        val nextHex = next.isDigit() || next in 'a'..'f' || next in 'A'..'F'
        return prevHex && nextHex
    }

    private fun lineContainsEntryPointMainDecl(line: String, normLang: String): Boolean {
        val trimmed = line.trim()
        if (trimmed.isEmpty()) return false
        if (!hasPotentialMainMarker(trimmed)) return false
        if (matchesEntryPointMainSegment(trimmed, normLang)) return true
        if (normLang == "python" || ('{' !in trimmed && ';' !in trimmed)) return false

        var quote: Char? = null
        var escape = false
        var segStart = 0
        for (i in trimmed.indices) {
            val c = trimmed[i]
            if (quote != null) {
                if (escape) {
                    escape = false
                    continue
                }
                if (c == '\\') {
                    escape = true
                    continue
                }
                if (c == quote) {
                    quote = null
                }
                continue
            }
            if (c == '"' || c == '\'') {
                quote = c
                continue
            }
            if (c == '{' || c == ';') {
                if (i > segStart) {
                    val seg = trimmed.substring(segStart, i).trim()
                    if (seg.isNotEmpty() && matchesEntryPointMainSegment(seg, normLang)) return true
                }
                segStart = i + 1
            }
        }
        if (segStart < trimmed.length) {
            val tail = trimmed.substring(segStart).trim()
            if (tail.isNotEmpty() && matchesEntryPointMainSegment(tail, normLang)) return true
        }
        return false
    }

    private fun matchesEntryPointMainSegment(seg: String, normLang: String): Boolean {
        val cleaned = if (seg.startsWith("@") || seg.startsWith("#[") || seg.startsWith("[")) {
            stripLeadingDecoratorsForHeader(seg, normLang)
        } else {
            seg
        }
        if (cleaned.isEmpty()) return false
        return when (normLang) {
            "java" -> RE_JAVA_STATIC_MAIN.containsMatchIn(cleaned) || RE_JAVA_INSTANCE_MAIN.containsMatchIn(cleaned)
            "kotlin" -> RE_KOTLIN_MAIN.containsMatchIn(cleaned)
            "csharp" -> RE_CSHARP_MAIN.containsMatchIn(cleaned)
            "go" -> RE_GO_MAIN.containsMatchIn(cleaned)
            "rust" -> RE_RUST_MAIN.containsMatchIn(cleaned)
            "c", "cpp" -> RE_C_CPP_MAIN.containsMatchIn(cleaned)
            "python" -> RE_PYTHON_MAIN.containsMatchIn(cleaned)
            else -> false
        }
    }
}
