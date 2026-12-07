package com.dsautocomplete.actions

import com.dsautocomplete.completion.DsNesService
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.postprocess.PostProcessor
import com.dsautocomplete.settings.DsEditorSupport
import com.dsautocomplete.settings.DsRuntimeService
import com.intellij.diff.DiffContentFactory
import com.intellij.diff.DiffManager
import com.intellij.diff.requests.SimpleDiffRequest
import com.intellij.notification.NotificationType
import com.intellij.openapi.application.Application
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.editor.colors.EditorColorsManager
import com.intellij.openapi.editor.event.DocumentEvent
import com.intellij.openapi.editor.event.DocumentListener
import com.intellij.openapi.editor.markup.HighlighterLayer
import com.intellij.openapi.editor.markup.HighlighterTargetArea
import com.intellij.openapi.editor.markup.RangeHighlighter
import com.intellij.openapi.editor.markup.TextAttributes
import com.intellij.openapi.progress.ProcessCanceledException
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.popup.JBPopup
import com.intellij.openapi.ui.popup.JBPopupFactory
import com.intellij.openapi.ui.popup.JBPopupListener
import com.intellij.openapi.ui.popup.LightweightWindowEvent
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.util.TextRange
import com.intellij.psi.PsiFile
import com.intellij.ui.JBColor
import com.intellij.ui.components.JBCheckBox
import com.intellij.ui.components.JBLabel
import com.intellij.ui.components.JBScrollPane
import com.intellij.util.ui.JBUI
import com.intellij.util.ui.UIUtil
import com.intellij.util.ui.WrapLayout
import java.awt.BorderLayout
import java.awt.Color
import java.awt.Dimension
import java.awt.FlowLayout
import java.awt.Font
import java.awt.event.ActionListener
import java.awt.event.InputEvent
import java.awt.event.KeyEvent
import java.util.IdentityHashMap
import java.util.concurrent.CancellationException
import java.util.concurrent.atomic.AtomicBoolean
import javax.swing.JButton
import javax.swing.JComponent
import javax.swing.JPanel
import javax.swing.JTextPane
import javax.swing.KeyStroke
import javax.swing.text.StyleConstants

data class DiffHunk(
    val id: Int,
    val origStartLine: Int,
    val origEndLine: Int,
    val origLines: List<String>,
    val newLines: List<String>,
    val addedCount: Int,
    val removedCount: Int,
    val newStartLine: Int = 0,
    val newEndLine: Int = 0,
)

data class LineDiffResult(
    val totalAdded: Int,
    val totalRemoved: Int,
    val hunks: List<DiffHunk>,
)

data class CommentStyleStats(
    val englishWords: Int,
    val cjkChars: Int,
    val cjkRatio: Double,
    val convention: String,
)

/**
 * Scans existing comments in a source file (skipping string and regex literals) to decide
 * whether generated doc/inline comments should be English ("en") or Chinese ("zh").
 */
object CommentStyleDetector {
    private val RE_CJK_CHAR = Regex("[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF]")
    private val RE_ENGLISH_WORD = Regex("[A-Za-z]{2,}")
    private val RE_CPP_RAW_PREFIX = Regex("^R\"([^()\\s\\\\]{0,16})\\(")

    private fun isIdentChar(ch: Char): Boolean =
        ch in 'A'..'Z' || ch in 'a'..'z' || ch in '0'..'9' || ch == '_' || ch == '$'

    private fun isAsciiAlpha(ch: Char): Boolean =
        ch in 'a'..'z' || ch in 'A'..'Z'

    private fun canStartRegexToken(tokens: List<String>, lineHasNonWsBefore: Boolean): Boolean {
        if (!lineHasNonWsBefore || tokens.isEmpty()) return true
        val prev = tokens[tokens.size - 1]
        val prev2 = if (tokens.size >= 2) tokens[tokens.size - 2] else ""
        if ((prev == "+" && prev2 == "+") || (prev == "-" && prev2 == "-")) return false
        return prev in DsConstants.REGEX_PREFIX_TOKENS
    }

    private fun scanRegexLiteralEnd(text: String, startIdx: Int): Int {
        val n = text.length
        var i = startIdx + 1
        var inClass = false
        var hasBody = false
        while (i < n) {
            val ch = text[i]
            if (ch == '\n') return -1
            if (ch == '\\') {
                if (i + 1 >= n || text[i + 1] == '\n') return -1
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
                while (i < n && isAsciiAlpha(text[i])) i++
                return i
            }
            hasBody = true
            i++
        }
        return -1
    }

    fun analyze(fullText: String, languageId: String): CommentStyleStats {
        val text = PostProcessor.normalizeForIdeaDocument(fullText)
        val lang = DsConstants.normalizeLanguageId(languageId)
        val isPython = lang == "python"
        val isRust = lang == "rust"
        val isGo = lang == "go"
        val isJava = lang == "java"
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
        val isHtmlLang = lang == "html" || lang == "xml" || lang == "svg" || lang == "vue" || lang == "svelte"
        val isSingleLineStringLang = isJava || isJsTs || isPython || isGo || isRust || isCpp || isCsharp || lang == "kotlin"

        val commentChunks = StringBuilder()
        val tokens = ArrayDeque<String>(2)
        val templateBraceStack = ArrayDeque<Int>()
        val n = text.length
        var i = 0
        var parenDepth = 0
        var lineHasNonWsBefore = false

        fun pushToken(tok: String) {
            if (tokens.size >= 2) tokens.removeFirst()
            tokens.addLast(tok)
        }

        fun scanTemplateString() {
            while (i < n) {
                val ch = text[i]
                if (ch == '\\') {
                    i += 2
                    continue
                }
                if (ch == '$' && text.getOrNull(i + 1) == '{') {
                    i += 2
                    templateBraceStack.addLast(0)
                    pushToken("\${")
                    lineHasNonWsBefore = true
                    return
                }
                if (ch == '`') {
                    i++
                    pushToken("`")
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
            if (c == ' ' || c == '\t') {
                i++
                continue
            }

            if (isSlashLine && c == '/' && text.getOrNull(i + 1) == '/') {
                val start = i + 2
                i += 2
                while (i < n && text[i] != '\n') i++
                commentChunks.append(text, start, i).append('\n')
                continue
            }

            if (isSlashBlock && c == '/' && text.getOrNull(i + 1) == '*') {
                val start = i + 2
                i += 2
                while (i < n && !(text[i] == '*' && text.getOrNull(i + 1) == '/')) i++
                commentChunks.append(text, start, i).append('\n')
                if (i < n) i += 2
                continue
            }

            if (isHashLang && c == '#') {
                val start = i + 1
                i++
                while (i < n && text[i] != '\n') i++
                commentChunks.append(text, start, i).append('\n')
                continue
            }

            if (isDashLang && c == '-' && text.getOrNull(i + 1) == '-') {
                if (lang == "lua" && text.startsWith("--[[", i)) {
                    val start = i + 4
                    i += 4
                    val endIdx = text.indexOf("]]", i)
                    val end = if (endIdx >= 0) endIdx else n
                    commentChunks.append(text, start, end).append('\n')
                    i = if (endIdx >= 0) endIdx + 2 else n
                    continue
                }
                val start = i + 2
                i += 2
                while (i < n && text[i] != '\n') i++
                commentChunks.append(text, start, i).append('\n')
                continue
            }

            if (isHtmlLang && c == '<' && text.startsWith("<!--", i)) {
                val start = i + 4
                val endIdx = text.indexOf("-->", start)
                val end = if (endIdx >= 0) endIdx else n
                commentChunks.append(text, start, end).append('\n')
                i = if (endIdx >= 0) endIdx + 3 else n
                continue
            }

            if (isJsTs &&
                c == '/' &&
                text.getOrNull(i + 1) != '/' &&
                text.getOrNull(i + 1) != '*' &&
                canStartRegexToken(tokens, lineHasNonWsBefore)
            ) {
                val regexEnd = scanRegexLiteralEnd(text, i)
                if (regexEnd > i) {
                    pushToken(text.substring(i, regexEnd))
                    lineHasNonWsBefore = true
                    i = regexEnd
                    continue
                }
            }

            // Python standalone docstrings at statement position
            if (isPython && parenDepth == 0 && !lineHasNonWsBefore) {
                var qStart = i
                if ((c == 'r' || c == 'R' || c == 'u' || c == 'U') &&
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
                    val bodyStart = qStart + 3
                    var j = bodyStart
                    while (j < n) {
                        if (text[j] == '\\') {
                            j += 2
                            continue
                        }
                        if (text.startsWith(delim, j)) break
                        j++
                    }
                    val bodyEnd = j
                    if (j < n && text.startsWith(delim, j)) j += 3
                    var k = j
                    while (k < n && (text[k] == ' ' || text[k] == '\t')) k++
                    if (k >= n || text[k] == '\n' || text[k] == '#') {
                        commentChunks.append(text, bodyStart, bodyEnd).append('\n')
                        if (k < n && text[k] == '#') {
                            val hashStart = k + 1
                            while (k < n && text[k] != '\n') k++
                            commentChunks.append(text, hashStart, k).append('\n')
                        }
                        i = k
                        continue
                    }
                }
            }

            if ((isTripleEscaped || isTripleRaw) &&
                (text.startsWith("\"\"\"", i) || (isPython && text.startsWith("'''", i)))
            ) {
                val delim = text.substring(i, i + 3)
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
                pushToken("\"\"")
                lineHasNonWsBefore = true
                continue
            }

            if (isRust &&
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
                    val closing = "\"" + "#".repeat(hashes)
                    val endIdx = text.indexOf(closing, j + 1)
                    i = if (endIdx >= 0) endIdx + closing.length else n
                    pushToken("\"\"")
                    lineHasNonWsBefore = true
                    continue
                }
            }

            if (isCpp && c == 'R' && text.getOrNull(i + 1) == '"' && (i == 0 || !isIdentChar(text[i - 1]))) {
                val m = RE_CPP_RAW_PREFIX.find(text.substring(i, minOf(n, i + 32)))
                if (m != null) {
                    val closing = ")" + m.groupValues[1] + "\""
                    val endIdx = text.indexOf(closing, i + m.value.length)
                    i = if (endIdx >= 0) endIdx + closing.length else n
                    pushToken("\"\"")
                    lineHasNonWsBefore = true
                    continue
                }
            }

            if (isCsharp &&
                ((c == '@' && text.getOrNull(i + 1) == '"') ||
                    ((c == '$' || c == '@') &&
                        (text.getOrNull(i + 1) == '@' || text.getOrNull(i + 1) == '$') &&
                        text.getOrNull(i + 2) == '"'))
            ) {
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
                pushToken("\"\"")
                lineHasNonWsBefore = true
                continue
            }

            if (isJsTs && c == '`') {
                i++
                scanTemplateString()
                continue
            }

            if (c == '"' ||
                (c == '`' && isGo) ||
                (c == '\'' && lang != "json" && (!isRust || text.getOrNull(i + 1) == '\\' || text.getOrNull(i + 2) == '\''))
            ) {
                val quote = c
                i++
                val allowEscape = !(isGo && quote == '`')
                val multiLine = isPhp || (isGo && quote == '`')
                while (i < n) {
                    if (allowEscape && text[i] == '\\') {
                        i += 2
                        continue
                    }
                    if (text[i] == '\n' && !multiLine && isSingleLineStringLang) break
                    if (text[i] == quote) {
                        i++
                        break
                    }
                    i++
                }
                pushToken("$quote$quote")
                lineHasNonWsBefore = true
                continue
            }

            if (isIdentChar(c)) {
                val start = i
                i++
                while (i < n && isIdentChar(text[i])) i++
                pushToken(text.substring(start, i))
                lineHasNonWsBefore = true
                continue
            }

            if (isJsTs && templateBraceStack.isNotEmpty()) {
                if (c == '{') {
                    templateBraceStack[templateBraceStack.lastIndex]++
                } else if (c == '}') {
                    if (templateBraceStack.last() == 0) {
                        templateBraceStack.removeLast()
                        i++
                        scanTemplateString()
                        continue
                    }
                    templateBraceStack[templateBraceStack.lastIndex]--
                }
            }

            when (c) {
                '(', '[', '{' -> parenDepth++
                ')', ']', '}' -> parenDepth = (parenDepth - 1).coerceAtLeast(0)
            }
            pushToken(c.toString())
            lineHasNonWsBefore = true
            i++
        }

        val combined = commentChunks.toString()
        val cjkChars = RE_CJK_CHAR.findAll(combined).count()
        val englishWords = RE_ENGLISH_WORD.findAll(combined).count()
        val totalUnits = cjkChars + englishWords
        val cjkRatio = if (totalUnits > 0) cjkChars.toDouble() / totalUnits.toDouble() else 0.0
        val convention = if (englishWords >= 12 && cjkRatio < 0.15) "en" else "zh"
        return CommentStyleStats(
            englishWords = englishWords,
            cjkChars = cjkChars,
            cjkRatio = cjkRatio,
            convention = convention,
        )
    }

    fun detect(fullText: String, languageId: String): String =
        analyze(fullText, languageId).convention
}

/**
 * Pure line-diff & per-hunk engine plus IntelliJ IDEA interactive in-editor diff preview popup.
 */
object DsInlineDiffPreview {
    private const val MAX_LCS_CELLS = 400_000L

    private class ActiveSession(
        val editor: Editor,
        val documentListener: DocumentListener,
        val highlighters: MutableList<RangeHighlighter>,
        var popup: JBPopup?,
    ) {
        val dismissed = AtomicBoolean(false)
        val applyingEdit = AtomicBoolean(false)

        fun dismiss() {
            if (!dismissed.compareAndSet(false, true)) return
            synchronized(sessionsLock) {
                if (activeSessions[editor] === this) {
                    activeSessions.remove(editor)
                }
            }
            val app = ApplicationManager.getApplication()
            val cleanup = Runnable {
                for (hl in highlighters) {
                    try {
                        if (!editor.isDisposed && hl.isValid) {
                            editor.markupModel.removeHighlighter(hl)
                        }
                    } catch (_: Throwable) {
                    }
                }
                highlighters.clear()
                try {
                    editor.document.removeDocumentListener(documentListener)
                } catch (_: Throwable) {
                }
                val p = popup
                popup = null
                if (p != null && !p.isDisposed) {
                    try {
                        p.cancel()
                    } catch (_: Throwable) {
                    }
                    try {
                        Disposer.dispose(p)
                    } catch (_: Throwable) {
                    }
                }
            }
            if (app == null || app.isDispatchThread) {
                cleanup.run()
            } else {
                app.invokeLater(cleanup, ModalityState.any())
            }
        }
    }

    private val sessionsLock = Any()
    private val activeSessions = IdentityHashMap<Editor, ActiveSession>()

    private fun splitLinesPreserve(normText: String): List<String> =
        if (normText.isEmpty()) emptyList() else normText.split('\n')

    fun computeLineDiffHunks(originalText: String, proposedText: String): LineDiffResult {
        val origNorm = PostProcessor.normalizeForIdeaDocument(originalText)
        val newNorm = PostProcessor.normalizeForIdeaDocument(proposedText)
        if (origNorm == newNorm) {
            return LineDiffResult(totalAdded = 0, totalRemoved = 0, hunks = emptyList())
        }

        val origLines = splitLinesPreserve(origNorm)
        val newLines = splitLinesPreserve(newNorm)
        val n = origLines.size
        val m = newLines.size

        var prefix = 0
        while (prefix < n && prefix < m && origLines[prefix] == newLines[prefix]) {
            prefix++
        }

        var suffix = 0
        while (suffix < n - prefix && suffix < m - prefix &&
            origLines[n - 1 - suffix] == newLines[m - 1 - suffix]
        ) {
            suffix++
        }

        val aLen = n - prefix - suffix
        val bLen = m - prefix - suffix
        if (aLen == 0 && bLen == 0) {
            return LineDiffResult(totalAdded = 0, totalRemoved = 0, hunks = emptyList())
        }

        if (aLen == 0 || bLen == 0 || n.toLong() * m.toLong() > MAX_LCS_CELLS) {
            val hunkOrig = origLines.subList(prefix, n - suffix).toList()
            val hunkNew = newLines.subList(prefix, m - suffix).toList()
            val hunk = DiffHunk(
                id = 0,
                origStartLine = prefix,
                origEndLine = prefix + hunkOrig.size,
                origLines = hunkOrig,
                newLines = hunkNew,
                addedCount = hunkNew.size,
                removedCount = hunkOrig.size,
                newStartLine = prefix,
                newEndLine = prefix + hunkNew.size,
            )
            return LineDiffResult(
                totalAdded = hunk.addedCount,
                totalRemoved = hunk.removedCount,
                hunks = listOf(hunk),
            )
        }

        val cols = bLen + 1
        val dp = IntArray((aLen + 1) * cols)
        for (i in aLen - 1 downTo 0) {
            val rowOff = i * cols
            val nextRowOff = (i + 1) * cols
            val aLine = origLines[prefix + i]
            for (j in bLen - 1 downTo 0) {
                dp[rowOff + j] = if (aLine == newLines[prefix + j]) {
                    dp[nextRowOff + j + 1] + 1
                } else {
                    maxOf(dp[nextRowOff + j], dp[rowOff + j + 1])
                }
            }
        }

        val hunks = mutableListOf<DiffHunk>()
        var i = 0
        var j = 0
        var pendingOrigStart = -1
        var pendingNewStart = -1
        val pendingOrig = mutableListOf<String>()
        val pendingNew = mutableListOf<String>()

        fun flushHunk() {
            if (pendingOrigStart < 0) return
            hunks.add(
                DiffHunk(
                    id = hunks.size,
                    origStartLine = pendingOrigStart,
                    origEndLine = pendingOrigStart + pendingOrig.size,
                    origLines = pendingOrig.toList(),
                    newLines = pendingNew.toList(),
                    addedCount = pendingNew.size,
                    removedCount = pendingOrig.size,
                    newStartLine = pendingNewStart,
                    newEndLine = pendingNewStart + pendingNew.size,
                ),
            )
            pendingOrigStart = -1
            pendingNewStart = -1
            pendingOrig.clear()
            pendingNew.clear()
        }

        while (i < aLen || j < bLen) {
            if (i < aLen && j < bLen && origLines[prefix + i] == newLines[prefix + j]) {
                flushHunk()
                i++
                j++
            } else if (i < aLen && (j == bLen || dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)])) {
                if (pendingOrigStart < 0) {
                    pendingOrigStart = prefix + i
                    pendingNewStart = prefix + j
                }
                pendingOrig.add(origLines[prefix + i])
                i++
            } else {
                if (pendingOrigStart < 0) {
                    pendingOrigStart = prefix + i
                    pendingNewStart = prefix + j
                }
                pendingNew.add(newLines[prefix + j])
                j++
            }
        }
        flushHunk()

        val totalAdded = hunks.sumOf { it.addedCount }
        val totalRemoved = hunks.sumOf { it.removedCount }
        return LineDiffResult(totalAdded = totalAdded, totalRemoved = totalRemoved, hunks = hunks)
    }

    fun applySelectedHunks(
        originalText: String,
        proposedText: String,
        selectedHunkIds: Collection<Int>,
    ): String {
        val selected = selectedHunkIds as? Set<Int> ?: selectedHunkIds.toHashSet()
        val origNorm = PostProcessor.normalizeForIdeaDocument(originalText)
        if (selected.isEmpty()) return origNorm

        val diff = computeLineDiffHunks(origNorm, proposedText)
        if (diff.hunks.isEmpty()) return origNorm

        val origLines = splitLinesPreserve(origNorm)
        val out = ArrayList<String>(origLines.size + diff.totalAdded)
        var cursor = 0

        for (hunk in diff.hunks) {
            for (k in cursor until hunk.origStartLine) {
                out.add(origLines[k])
            }
            val chosen = if (hunk.id in selected) hunk.newLines else hunk.origLines
            out.addAll(chosen)
            cursor = hunk.origEndLine
        }
        for (k in cursor until origLines.size) {
            out.add(origLines[k])
        }
        return out.joinToString("\n")
    }

    fun formatUnifiedDiffPreview(
        originalText: String,
        proposedText: String,
        contextLines: Int = 2,
    ): String {
        val ctx = contextLines.coerceAtLeast(0)
        val origNorm = PostProcessor.normalizeForIdeaDocument(originalText)
        val newNorm = PostProcessor.normalizeForIdeaDocument(proposedText)
        val diff = computeLineDiffHunks(origNorm, newNorm)
        if (diff.hunks.isEmpty()) return ""

        val origLines = splitLinesPreserve(origNorm)
        val groups = mutableListOf<MutableList<DiffHunk>>()
        groups.add(mutableListOf(diff.hunks[0]))
        for (k in 1 until diff.hunks.size) {
            val prev = groups.last().last()
            val next = diff.hunks[k]
            if (next.origStartLine - ctx <= prev.origEndLine + ctx) {
                groups.last().add(next)
            } else {
                groups.add(mutableListOf(next))
            }
        }

        val out = mutableListOf("--- original", "+++ proposed")
        var runningDelta = 0
        for (group in groups) {
            val first = group.first()
            val last = group.last()
            val ctxStartOrig = (first.origStartLine - ctx).coerceAtLeast(0)
            val ctxEndOrig = (last.origEndLine + ctx).coerceAtMost(origLines.size)
            val ctxStartNew = (ctxStartOrig + runningDelta).coerceAtLeast(0)

            val body = mutableListOf<String>()
            var cursor = ctxStartOrig
            for (hunk in group) {
                while (cursor < hunk.origStartLine) {
                    body.add(" " + origLines[cursor])
                    cursor++
                }
                for (l in hunk.origLines) body.add("-$l")
                for (l in hunk.newLines) body.add("+$l")
                cursor = hunk.origEndLine
                runningDelta += hunk.addedCount - hunk.removedCount
            }
            while (cursor < ctxEndOrig) {
                body.add(" " + origLines[cursor])
                cursor++
            }

            var origCount = 0
            var newCount = 0
            for (row in body) {
                when (row.firstOrNull()) {
                    ' ' -> {
                        origCount++
                        newCount++
                    }
                    '-' -> origCount++
                    '+' -> newCount++
                }
            }
            val origHeaderStart = if (origCount == 0) ctxStartOrig else ctxStartOrig + 1
            val newHeaderStart = if (newCount == 0) ctxStartNew else ctxStartNew + 1
            out.add("@@ -$origHeaderStart,$origCount +$newHeaderStart,$newCount @@")
            out.addAll(body)
        }
        return out.joinToString("\n")
    }

    fun shouldShowInteractivePreview(
        previewEnabled: Boolean,
        app: Application? = ApplicationManager.getApplication(),
    ): Boolean {
        if (!previewEnabled) return false
        if (app == null || app.isHeadlessEnvironment || app.isUnitTestMode) return false
        return true
    }

    fun hasActivePreview(editor: Editor?): Boolean {
        if (editor == null) return false
        return synchronized(sessionsLock) { activeSessions[editor]?.dismissed?.get() == false }
    }

    fun dismissPreviewForEditor(editor: Editor?) {
        if (editor == null) return
        val session = synchronized(sessionsLock) { activeSessions.remove(editor) }
        session?.dismiss()
    }

    fun dismissAllPreviews() {
        val list = synchronized(sessionsLock) {
            val copy = activeSessions.values.toList()
            activeSessions.clear()
            copy
        }
        for (s in list) {
            s.dismiss()
        }
    }

    fun showPreview(
        project: Project,
        editor: Editor,
        psiFile: PsiFile?,
        selection: DsSelectionHelper.NormalizedSelection,
        proposedText: String,
        commandTitle: String,
        successMessage: String,
        conflictMessage: String,
        onRetry: () -> Unit,
    ) {
        if (project.isDisposed || editor.isDisposed) return
        val doc = editor.document
        if (!doc.isWritable) {
            DsEditorSupport.notify(project, "当前文档为只读，无法应用修改", NotificationType.WARNING)
            return
        }
        if (selection.startOffset < 0 ||
            selection.endOffset > doc.textLength ||
            selection.startOffset > selection.endOffset
        ) {
            DsEditorSupport.notify(project, conflictMessage, NotificationType.WARNING)
            return
        }
        val currentText = doc.getText(TextRange(selection.startOffset, selection.endOffset))
        if (currentText != selection.selectedText) {
            DsEditorSupport.notify(project, conflictMessage, NotificationType.WARNING)
            return
        }

        val normalizedProposed = PostProcessor.normalizeForIdeaDocument(proposedText)
        if (normalizedProposed == selection.selectedText) {
            if (selection.uri.isNotEmpty()) {
                DsRuntimeService.getInstance().clearLastSuggestionIfUri(selection.uri)
            }
            DsEditorSupport.notify(project, "DS: 代码无需修改（输出与原文一致）", NotificationType.INFORMATION)
            return
        }

        val diff = computeLineDiffHunks(selection.selectedText, normalizedProposed)
        if (diff.hunks.isEmpty()) {
            DsEditorSupport.notify(project, "DS: 代码无需修改（输出与原文一致）", NotificationType.INFORMATION)
            return
        }

        dismissPreviewForEditor(editor)
        DsNesService.clearActiveNes(cancelScheduledTimer = true)

        val baseLine = doc.getLineNumber(selection.startOffset)
        val endLine = doc.getLineNumber((selection.endOffset - 1).coerceAtLeast(selection.startOffset))
        val origAllLines = splitLinesPreserve(PostProcessor.normalizeForIdeaDocument(selection.selectedText))
        val highlighters = mutableListOf<RangeHighlighter>()
        val removedAttrs = TextAttributes(
            null,
            JBColor(Color(0xFF, 0xE6, 0xE6), Color(0x47, 0x26, 0x26)),
            null,
            null,
            Font.PLAIN,
        )
        val addedAnchorAttrs = TextAttributes(
            null,
            JBColor(Color(0xE8, 0xF5, 0xE9), Color(0x23, 0x3D, 0x28)),
            null,
            null,
            Font.PLAIN,
        )

        for (hunk in diff.hunks) {
            try {
                if (hunk.removedCount > 0) {
                    val sLine = (baseLine + hunk.origStartLine).coerceIn(0, (doc.lineCount - 1).coerceAtLeast(0))
                    val eLine = (baseLine + hunk.origEndLine - 1).coerceIn(sLine, (doc.lineCount - 1).coerceAtLeast(sLine))
                    val hlStart = maxOf(selection.startOffset, doc.getLineStartOffset(sLine))
                    val hlEnd = minOf(selection.endOffset, doc.getLineEndOffset(eLine))
                    if (hlEnd >= hlStart) {
                        val area = if (selection.isBlockSelection) {
                            HighlighterTargetArea.LINES_IN_RANGE
                        } else {
                            HighlighterTargetArea.EXACT_RANGE
                        }
                        highlighters.add(
                            editor.markupModel.addRangeHighlighter(
                                hlStart,
                                hlEnd,
                                HighlighterLayer.SELECTION - 1,
                                removedAttrs,
                                area,
                            ),
                        )
                    }
                } else {
                    val anchorLine = (baseLine + hunk.origStartLine).coerceIn(baseLine, endLine)
                    highlighters.add(
                        editor.markupModel.addLineHighlighter(
                            anchorLine,
                            HighlighterLayer.SELECTION - 1,
                            addedAnchorAttrs,
                        ),
                    )
                }
            } catch (_: Throwable) {
            }
        }

        val selectedIds = linkedSetOf<Int>().apply {
            for (h in diff.hunks) add(h.id)
        }

        val scheme = EditorColorsManager.getInstance().globalScheme
        val editorFont = UIUtil.getFontWithFallback(
            Font(
                scheme.editorFontName,
                Font.PLAIN,
                JBUI.scale(scheme.editorFontSize).coerceIn(11, 18),
            ),
        )
        val previewArea = JTextPane().apply {
            isEditable = false
            font = editorFont
            foreground = scheme.defaultForeground
            background = scheme.defaultBackground
            border = JBUI.Borders.empty(6, 8)
            focusTraversalKeysEnabled = false
        }
        val styledDoc = previewArea.styledDocument
        val headerStyle = styledDoc.addStyle("hunkHeader", null).apply {
            StyleConstants.setForeground(this, JBColor.GRAY)
            StyleConstants.setBold(this, true)
        }
        val contextStyle = styledDoc.addStyle("context", null).apply {
            StyleConstants.setForeground(this, scheme.defaultForeground)
        }
        val mutedStyle = styledDoc.addStyle("muted", null).apply {
            StyleConstants.setForeground(this, JBColor.GRAY)
        }
        val oldStyle = styledDoc.addStyle("old", null).apply {
            StyleConstants.setBackground(this, JBColor(Color(0xFF, 0xEC, 0xEC), Color(0x3F, 0x24, 0x24)))
            StyleConstants.setForeground(this, scheme.defaultForeground)
        }
        val newStyle = styledDoc.addStyle("new", null).apply {
            StyleConstants.setBackground(this, JBColor(Color(0xEB, 0xFB, 0xEC), Color(0x22, 0x3A, 0x28)))
            StyleConstants.setForeground(this, scheme.defaultForeground)
        }

        fun renderDiffPreview() {
            val savedCaret = previewArea.caretPosition
            styledDoc.remove(0, styledDoc.length)
            for (hunk in diff.hunks) {
                val checked = hunk.id in selectedIds
                val lineNum = baseLine + hunk.origStartLine + 1
                val stateLabel = if (diff.hunks.size > 1 && !checked) " [未选]" else ""
                styledDoc.insertString(
                    styledDoc.length,
                    "@@ 块 #${hunk.id + 1} (第 $lineNum 行: +${hunk.addedCount} / -${hunk.removedCount})$stateLabel @@\n",
                    headerStyle,
                )
                val ctxBeforeStart = (hunk.origStartLine - 1).coerceAtLeast(0)
                for (cIdx in ctxBeforeStart until hunk.origStartLine) {
                    styledDoc.insertString(styledDoc.length, "  ${origAllLines[cIdx]}\n", contextStyle)
                }
                for (l in hunk.origLines) {
                    styledDoc.insertString(styledDoc.length, "- $l\n", if (checked) oldStyle else mutedStyle)
                }
                for (l in hunk.newLines) {
                    styledDoc.insertString(styledDoc.length, "+ $l\n", if (checked) newStyle else mutedStyle)
                }
                val ctxAfterEnd = (hunk.origEndLine + 1).coerceAtMost(origAllLines.size)
                for (cIdx in hunk.origEndLine until ctxAfterEnd) {
                    styledDoc.insertString(styledDoc.length, "  ${origAllLines[cIdx]}\n", contextStyle)
                }
            }
            previewArea.caretPosition = savedCaret.coerceIn(0, styledDoc.length)
        }
        renderDiffPreview()

        val diffScroll = JBScrollPane(previewArea).apply {
            preferredSize = JBUI.size(660, 260)
            minimumSize = JBUI.size(440, 140)
        }

        val summaryText = "+${diff.totalAdded} / -${diff.totalRemoved} 行, ${diff.hunks.size} 处变更"
        val headerPanel = JPanel(BorderLayout(JBUI.scale(10), 0)).apply {
            add(JBLabel(summaryText).apply { font = font.deriveFont(Font.BOLD) }, BorderLayout.WEST)
            add(
                JBLabel(selection.fileName).apply {
                    foreground = JBColor.GRAY
                },
                BorderLayout.EAST,
            )
        }

        lateinit var sessionRef: ActiveSession
        val docListener = object : DocumentListener {
            override fun documentChanged(event: DocumentEvent) {
                if (sessionRef.applyingEdit.get() || sessionRef.dismissed.get()) return
                sessionRef.dismiss()
                DsEditorSupport.notify(
                    project,
                    "DS: 文档已发生修改，差异预览已自动失效",
                    NotificationType.INFORMATION,
                )
            }
        }
        sessionRef = ActiveSession(
            editor = editor,
            documentListener = docListener,
            highlighters = highlighters,
            popup = null,
        )
        synchronized(sessionsLock) {
            activeSessions[editor] = sessionRef
        }

        val acceptBtn = JButton("接受 (Ctrl+Enter)")
        val sideDiffBtn = JButton("并排对比 (Alt+D)")
        val retryBtn = JButton("重试 (Alt+R)")
        val rejectBtn = JButton("拒绝 (Esc)")

        fun updateAcceptButtonLabel() {
            acceptBtn.text = if (diff.hunks.size > 1 && selectedIds.size != diff.hunks.size) {
                "接受选中 (${selectedIds.size}/${diff.hunks.size}) (Ctrl+Enter)"
            } else {
                "接受 (Ctrl+Enter)"
            }
        }

        fun acceptAction() {
            if (sessionRef.dismissed.get()) return
            if (selectedIds.isEmpty()) {
                sessionRef.dismiss()
                DsEditorSupport.notify(project, "DS: 未选中任何变更块，已取消修改", NotificationType.INFORMATION)
                return
            }
            val replacement = applySelectedHunks(selection.selectedText, normalizedProposed, selectedIds)
            val chosenMsg = if (diff.hunks.size > 1 && selectedIds.size != diff.hunks.size) {
                "DS: 已采纳 ${selectedIds.size}/${diff.hunks.size} 个变更块 (Ctrl+Z 可撤销)"
            } else {
                successMessage
            }
            sessionRef.applyingEdit.set(true)
            sessionRef.dismiss()
            val release = DsRuntimeService.getInstance().acquireTransform(selection.uri)
            DsSelectionHelper.applyReplacementOnEdt(
                project = project,
                editor = editor,
                startOffset = selection.startOffset,
                endOffset = selection.endOffset,
                expectedOriginalText = selection.selectedText,
                replacementText = replacement,
                commandTitle = commandTitle,
                successMessage = chosenMsg,
                conflictMessage = conflictMessage,
                uri = selection.uri,
                onEdtComplete = release,
            )
        }

        fun openSideBySideDiff() {
            if (project.isDisposed || editor.isDisposed) return
            val fullDocText = doc.text
            if (selection.startOffset < 0 || selection.endOffset > fullDocText.length) {
                sessionRef.dismiss()
                DsEditorSupport.notify(project, conflictMessage, NotificationType.WARNING)
                return
            }
            val selectedReplacement = if (selectedIds.isEmpty()) {
                selection.selectedText
            } else {
                applySelectedHunks(selection.selectedText, normalizedProposed, selectedIds)
            }
            val proposedFull = fullDocText.substring(0, selection.startOffset) +
                selectedReplacement +
                fullDocText.substring(selection.endOffset)
            val vf = DsEditorSupport.resolveFile(editor) ?: psiFile?.virtualFile
            val dcf = DiffContentFactory.getInstance()
            val left = if (vf != null) dcf.create(project, fullDocText, vf) else dcf.create(project, fullDocText)
            val right = if (vf != null) dcf.create(project, proposedFull, vf) else dcf.create(project, proposedFull)
            val request = SimpleDiffRequest(
                "DS Diff 对比: ${selection.fileName} (+${diff.totalAdded} / -${diff.totalRemoved})",
                left,
                right,
                "修改前",
                "AI 建议修改",
            )
            DiffManager.getInstance().showDiff(project, request)
        }

        fun retryAction() {
            if (sessionRef.dismissed.get()) return
            sessionRef.dismiss()
            onRetry()
        }

        fun rejectAction() {
            sessionRef.dismiss()
        }

        acceptBtn.addActionListener { acceptAction() }
        sideDiffBtn.addActionListener { openSideBySideDiff() }
        retryBtn.addActionListener { retryAction() }
        rejectBtn.addActionListener { rejectAction() }

        val centerPanel = JPanel(BorderLayout(0, JBUI.scale(6))).apply {
            add(diffScroll, BorderLayout.CENTER)
            if (diff.hunks.size > 1) {
                val hunkChecksPanel = JPanel(WrapLayout(FlowLayout.LEFT, JBUI.scale(8), JBUI.scale(2)))
                for (hunk in diff.hunks) {
                    val lineNum = baseLine + hunk.origStartLine + 1
                    val cb = JBCheckBox("块 #${hunk.id + 1} (第 ${lineNum} 行: +${hunk.addedCount}/-${hunk.removedCount})", true)
                    cb.addActionListener {
                        if (cb.isSelected) selectedIds.add(hunk.id) else selectedIds.remove(hunk.id)
                        updateAcceptButtonLabel()
                        renderDiffPreview()
                    }
                    hunkChecksPanel.add(cb)
                }
                val checksScroll = JBScrollPane(hunkChecksPanel).apply {
                    border = JBUI.Borders.empty()
                    val prefH = hunkChecksPanel.preferredSize.height.coerceAtMost(JBUI.scale(92))
                    preferredSize = Dimension(JBUI.scale(640), prefH.coerceAtLeast(JBUI.scale(32)))
                }
                add(checksScroll, BorderLayout.SOUTH)
            }
        }

        val btnPanel = JPanel(FlowLayout(FlowLayout.RIGHT, JBUI.scale(6), 0)).apply {
            add(rejectBtn)
            add(retryBtn)
            add(sideDiffBtn)
            add(acceptBtn)
        }

        val root = JPanel(BorderLayout(0, JBUI.scale(8))).apply {
            border = JBUI.Borders.empty(10, 12)
            add(headerPanel, BorderLayout.NORTH)
            add(centerPanel, BorderLayout.CENTER)
            add(btnPanel, BorderLayout.SOUTH)
        }

        val enterKey = KeyStroke.getKeyStroke(KeyEvent.VK_ENTER, 0)
        acceptBtn.registerKeyboardAction(ActionListener { acceptAction() }, enterKey, JComponent.WHEN_FOCUSED)
        sideDiffBtn.registerKeyboardAction(ActionListener { openSideBySideDiff() }, enterKey, JComponent.WHEN_FOCUSED)
        retryBtn.registerKeyboardAction(ActionListener { retryAction() }, enterKey, JComponent.WHEN_FOCUSED)
        rejectBtn.registerKeyboardAction(ActionListener { rejectAction() }, enterKey, JComponent.WHEN_FOCUSED)

        root.registerKeyboardAction(
            ActionListener { acceptAction() },
            KeyStroke.getKeyStroke(KeyEvent.VK_ENTER, InputEvent.CTRL_DOWN_MASK),
            JComponent.WHEN_ANCESTOR_OF_FOCUSED_COMPONENT,
        )
        root.registerKeyboardAction(
            ActionListener { acceptAction() },
            KeyStroke.getKeyStroke(KeyEvent.VK_ENTER, InputEvent.META_DOWN_MASK),
            JComponent.WHEN_ANCESTOR_OF_FOCUSED_COMPONENT,
        )
        root.registerKeyboardAction(
            ActionListener { openSideBySideDiff() },
            KeyStroke.getKeyStroke(KeyEvent.VK_D, InputEvent.ALT_DOWN_MASK),
            JComponent.WHEN_ANCESTOR_OF_FOCUSED_COMPONENT,
        )
        root.registerKeyboardAction(
            ActionListener { retryAction() },
            KeyStroke.getKeyStroke(KeyEvent.VK_R, InputEvent.ALT_DOWN_MASK),
            JComponent.WHEN_ANCESTOR_OF_FOCUSED_COMPONENT,
        )
        root.registerKeyboardAction(
            ActionListener { rejectAction() },
            KeyStroke.getKeyStroke(KeyEvent.VK_ESCAPE, 0),
            JComponent.WHEN_ANCESTOR_OF_FOCUSED_COMPONENT,
        )

        val popup = JBPopupFactory.getInstance()
            .createComponentPopupBuilder(root, acceptBtn)
            .setTitle("DS Autocomplete - 修改预览")
            .setRequestFocus(true)
            .setFocusable(true)
            .setMovable(true)
            .setResizable(true)
            .setCancelOnClickOutside(false)
            .setCancelOnWindowDeactivation(false)
            .setCancelOnOtherWindowOpen(false)
            .setCancelKeyEnabled(true)
            .setProject(project)
            .createPopup()
        sessionRef.popup = popup

        doc.addDocumentListener(docListener, popup)
        popup.addListener(object : JBPopupListener {
            override fun onClosed(event: LightweightWindowEvent) {
                sessionRef.dismiss()
            }
        })
        Disposer.register(popup) { sessionRef.dismiss() }

        try {
            val anchor = DsSelectionHelper.computeViewportAnchoredPoint(
                editor,
                selection.startOffset,
                selection.endOffset,
            )
            popup.show(anchor)
            popup.moveToFitScreen()
        } catch (e: ProcessCanceledException) {
            sessionRef.dismiss()
            throw e
        } catch (e: CancellationException) {
            sessionRef.dismiss()
            throw e
        } catch (_: Throwable) {
            sessionRef.dismiss()
        }
    }
}
