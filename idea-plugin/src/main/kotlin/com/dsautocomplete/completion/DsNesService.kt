package com.dsautocomplete.completion

import com.dsautocomplete.actions.DsInlineDiffPreview
import com.dsautocomplete.core.context.AutoImportSpec
import com.dsautocomplete.core.context.DsAutoImportResolver
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.core.model.NeighborFileSnapshot
import com.dsautocomplete.core.postprocess.PostProcessor
import com.dsautocomplete.core.privacy.DsIgnoreFilter
import com.dsautocomplete.core.transport.DeepSeekTransport
import com.dsautocomplete.core.transport.RequestChannel
import com.dsautocomplete.settings.DsCredentialStore
import com.dsautocomplete.settings.DsEditorSupport
import com.dsautocomplete.settings.DsRuntimeService
import com.dsautocomplete.settings.DsSettingsService
import com.dsautocomplete.ui.DsControlCenter
import com.intellij.codeInsight.daemon.impl.HighlightInfo
import com.intellij.codeInsight.inline.completion.session.InlineCompletionSession
import com.intellij.lang.annotation.HighlightSeverity
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.command.WriteCommandAction
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.editor.EditorCustomElementRenderer
import com.intellij.openapi.editor.Inlay
import com.intellij.openapi.editor.ScrollType
import com.intellij.openapi.editor.colors.EditorColorsManager
import com.intellij.openapi.editor.colors.EditorFontType
import com.intellij.openapi.editor.impl.DocumentMarkupModel
import com.intellij.openapi.editor.markup.EffectType
import com.intellij.openapi.editor.markup.HighlighterLayer
import com.intellij.openapi.editor.markup.HighlighterTargetArea
import com.intellij.openapi.editor.markup.RangeHighlighter
import com.intellij.openapi.editor.markup.TextAttributes
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.util.TextRange
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.ui.JBColor
import com.intellij.util.concurrency.AppExecutorUtil
import java.awt.Color
import java.awt.Font
import java.awt.Graphics
import java.awt.Rectangle
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.abs

enum class NesPhase {
    IDLE,
    READY_TO_APPLY,
    READY_TO_JUMP,
    READY_TO_CROSS_FILE,
}

data class ActiveNesSession(
    @Volatile var phase: NesPhase,
    val project: Project,
    @Volatile var hostEditor: Editor,
    val targetVirtualFile: VirtualFile?,
    val targetUri: String,
    val targetFileName: String,
    val startOffset: Int,
    val endOffset: Int,
    val expectedOldText: String,
    val newText: String,
    val reason: String,
    val isDelete: Boolean,
    val docModStamp: Long,
    val autoImportSpec: AutoImportSpec? = null,
    val createdAtMs: Long = System.currentTimeMillis(),
)

/**
 * Zero-focus-stealing in-place Next-Edit Suggestion (NES), 4-state Tab-to-Jump, and Cross-File Portal
 * engine for IntelliJ IDEA.
 *
 * Uses [RangeHighlighter] (soft red strikethrough) + [Inlay] ([EditorCustomElementRenderer] green diff /
 * jump / portal badges) directly inside the active [Editor] so keyboard focus NEVER leaves the editor.
 */
object DsNesService {
    private const val JUMP_DISTANCE_THRESHOLD_LINES = 5
    private const val AUTO_NES_MAX_WINDOW_CHARS = 36_000
    private const val AUTO_NES_HALF_WINDOW_CHARS = 18_000

    private val activeSessionRef = AtomicReference<ActiveNesSession?>(null)
    private val activeHighlighters = mutableListOf<Pair<Editor, RangeHighlighter>>()
    private val activeInlays = mutableListOf<Inlay<*>>()
    private val autoNesFutureRef = AtomicReference<ScheduledFuture<*>?>(null)
    private val renderLock = Any()
    @Volatile
    private var hookedRuntime: DsRuntimeService? = null

    private fun ensureClearHookRegistered() {
        val runtime = try {
            DsRuntimeService.getInstance()
        } catch (_: Throwable) {
            return
        }
        if (hookedRuntime === runtime) return
        synchronized(renderLock) {
            if (hookedRuntime === runtime) return
            runtime.addSuggestionClearListener {
                clearActiveNes()
            }
            hookedRuntime = runtime
        }
    }

    fun disposeForPluginUnload() {
        synchronized(renderLock) {
            hookedRuntime = null
        }
        clearActiveNes(cancelScheduledTimer = true)
    }

    fun getActiveSession(): ActiveNesSession? = activeSessionRef.get()

    fun hasActiveNesForEditor(editor: Editor?): Boolean {
        if (editor == null || editor.isDisposed) return false
        val session = activeSessionRef.get() ?: return false
        if (session.phase == NesPhase.IDLE || session.project.isDisposed) return false
        if (session.hostEditor === editor) return true
        val vf = DsEditorSupport.resolveFile(editor)
        return vf != null && vf == session.targetVirtualFile
    }

    internal fun isInlineSessionCurrentlyDisplaying(
        hasSession: Boolean,
        isContextDisposed: Boolean,
        isCurrentlyDisplaying: Boolean,
    ): Boolean = hasSession && !isContextDisposed && isCurrentlyDisplaying

    /**
     * Checks whether an [InlineCompletionSession] on [editor] is actively rendering visible ghost-text elements.
     * Note: IntelliJ attaches an empty [InlineCompletionSession] to `editor` userData *before* debounce/HTTP finishes,
     * so checking `InlineCompletionSession.getOrNull(editor) != null` alone would falsely block Auto-NES (`post_accept`,
     * `Backspace`, `daemonFinished`, `caret_diagnostic`) when zero ghost text is actually shown.
     */
    fun isInlineGhostDisplaying(editor: Editor?): Boolean {
        if (editor == null || editor.isDisposed) return false
        return try {
            val session = InlineCompletionSession.getOrNull(editor) ?: return false
            val ctx = session.context
            isInlineSessionCurrentlyDisplaying(
                hasSession = true,
                isContextDisposed = ctx.isDisposed,
                isCurrentlyDisplaying = ctx.isCurrentlyDisplaying(),
            )
        } catch (_: Throwable) {
            false
        }
    }

    /**
     * Evaluates pure phase transition logic (exposed for deterministic unit tests as well as EDT runtime).
     */
    fun computeInitialPhase(
        isCrossFile: Boolean,
        caretLine: Int,
        targetLine: Int,
    ): NesPhase = when {
        isCrossFile -> NesPhase.READY_TO_CROSS_FILE
        abs(targetLine - caretLine) > JUMP_DISTANCE_THRESHOLD_LINES -> NesPhase.READY_TO_JUMP
        else -> NesPhase.READY_TO_APPLY
    }

    fun clearActiveNes(cancelScheduledTimer: Boolean = false) {
        if (cancelScheduledTimer) {
            autoNesFutureRef.getAndSet(null)?.cancel(false)
        }
        activeSessionRef.set(null)
        val app = ApplicationManager.getApplication()
        val cleanup = Runnable {
            synchronized(renderLock) {
                for (inlay in activeInlays) {
                    try {
                        if (inlay.isValid) Disposer.dispose(inlay)
                    } catch (_: Throwable) {
                    }
                }
                activeInlays.clear()
                for ((ed, hl) in activeHighlighters) {
                    try {
                        if (!ed.isDisposed && hl.isValid) {
                            ed.markupModel.removeHighlighter(hl)
                        }
                    } catch (_: Throwable) {
                    }
                }
                activeHighlighters.clear()
            }
        }
        if (app == null || app.isDispatchThread) {
            cleanup.run()
        } else {
            app.invokeLater(cleanup, ModalityState.any())
        }
    }

    fun activateSessionOnEdt(session: ActiveNesSession) {
        ensureClearHookRegistered()
        DsInlineDiffPreview.dismissPreviewForEditor(session.hostEditor)
        clearActiveNes(cancelScheduledTimer = false)
        if (session.project.isDisposed || session.hostEditor.isDisposed) return
        activeSessionRef.set(session)
        DsRuntimeService.getInstance().telemetry.bumpNesShown()
        renderSessionOnEdt(session)
    }

    /**
     * Handles `Esc` when an NES session is active: dismisses decorations without moving cursor
     * and blacklists the rejected prediction for 12s.
     */
    fun dismissActiveNes(editor: Editor?): Boolean {
        val session = activeSessionRef.get() ?: return false
        if (editor != null && !hasActiveNesForEditor(editor)) return false
        val line = try {
            val doc = session.hostEditor.document
            if (doc.lineCount > 0) doc.getLineNumber(session.startOffset.coerceIn(0, doc.textLength)) else 0
        } catch (_: Throwable) {
            0
        }
        DsRuntimeService.getInstance().silenceGate.recordRejection(
            uri = session.targetUri,
            line = line,
            linePrefix = session.expectedOldText.lineSequence().firstOrNull().orEmpty(),
            suggestionText = session.newText.ifEmpty { "[DELETE]" },
            reason = "escape",
        )
        clearActiveNes()
        DsRuntimeService.getInstance().showTransientStatus("DS: 已忽略预测编辑", autoClearMs = 2000L)
        return true
    }

    /**
     * Handles `Tab` when an NES session is active. Returns `true` if `Tab` was consumed by NES.
     */
    fun acceptActiveNes(editor: Editor): Boolean {
        val session = activeSessionRef.get() ?: return false
        if (!hasActiveNesForEditor(editor)) return false
        if (session.project.isDisposed || editor.isDisposed) {
            clearActiveNes()
            return false
        }

        // Single-line selection adopts NES directly; multi-line selection yields to native indent Tab.
        val sel = editor.selectionModel
        if (sel.hasSelection()) {
            val doc = editor.document
            val startLn = doc.getLineNumber(sel.selectionStart.coerceIn(0, doc.textLength))
            val endLn = doc.getLineNumber(sel.selectionEnd.coerceIn(0, doc.textLength))
            if (startLn != endLn) {
                clearActiveNes()
                return false
            }
        }

        when (session.phase) {
            NesPhase.IDLE -> {
                clearActiveNes()
                return false
            }
            NesPhase.READY_TO_CROSS_FILE -> {
                val targetVf = session.targetVirtualFile
                if (targetVf == null || !targetVf.isValid) {
                    clearActiveNes()
                    return false
                }
                val targetDoc = FileDocumentManager.getInstance().getDocument(targetVf)
                if (targetDoc == null ||
                    session.startOffset < 0 ||
                    session.endOffset > targetDoc.textLength ||
                    targetDoc.getText(TextRange(session.startOffset, session.endOffset)) != session.expectedOldText
                ) {
                    clearActiveNes()
                    return false
                }
                val targetLine = targetDoc.getLineNumber(session.startOffset)
                OpenFileDescriptor(session.project, targetVf, targetLine, 0).navigate(true)
                val targetEditor = FileEditorManager.getInstance(session.project).selectedTextEditor
                if (targetEditor == null || targetEditor.isDisposed) {
                    clearActiveNes()
                    return false
                }
                session.hostEditor = targetEditor
                session.phase = NesPhase.READY_TO_APPLY
                targetEditor.caretModel.moveToOffset(session.startOffset)
                targetEditor.scrollingModel.scrollToCaret(ScrollType.CENTER)
                renderSessionOnEdt(session)
                return true
            }
            NesPhase.READY_TO_JUMP -> {
                val doc = editor.document
                if (session.startOffset < 0 ||
                    session.endOffset > doc.textLength ||
                    doc.getText(TextRange(session.startOffset, session.endOffset)) != session.expectedOldText
                ) {
                    clearActiveNes()
                    return false
                }
                editor.selectionModel.removeSelection()
                editor.caretModel.moveToOffset(session.startOffset)
                editor.scrollingModel.scrollToCaret(ScrollType.CENTER)
                session.phase = NesPhase.READY_TO_APPLY
                renderSessionOnEdt(session)
                return true
            }
            NesPhase.READY_TO_APPLY -> {
                val doc = editor.document
                if (!doc.isWritable ||
                    session.startOffset < 0 ||
                    session.endOffset > doc.textLength ||
                    doc.getText(TextRange(session.startOffset, session.endOffset)) != session.expectedOldText
                ) {
                    clearActiveNes()
                    return false
                }
                val runtime = DsRuntimeService.getInstance()
                val releaseTransform = runtime.acquireTransform(session.targetUri)
                clearActiveNes()
                try {
                    val (delStart, delEnd) = if (session.isDelete) {
                        computeFullLineDeleteOffsets(doc.text, session.startOffset, session.endOffset)
                    } else {
                        session.startOffset to session.endOffset
                    }
                    val rawReplacement = if (session.isDelete) "" else session.newText
                    val imp = session.autoImportSpec
                    val impStart = imp?.let { it.replaceStartOffset ?: it.insertOffset } ?: -1
                    val impEnd = imp?.let { it.replaceEndOffset ?: it.insertOffset } ?: -1
                    val overlapsEditSpan = imp != null && impEnd >= delStart && impStart <= delEnd &&
                        !(impStart == delStart && impEnd == delStart && !imp.isMergeReplacement)
                    val replacement = if (overlapsEditSpan) {
                        DsAutoImportResolver.mergeOverlappingImportIntoReplacement(
                            docText = doc.text,
                            delStart = delStart,
                            delEnd = delEnd,
                            replacementText = rawReplacement,
                            imp = imp,
                        )
                    } else {
                        rawReplacement
                    }

                    // Single WriteCommandAction = 1 atomic Ctrl+Z Undo step for both edit & auto-import!
                    WriteCommandAction.runWriteCommandAction(
                        session.project,
                        "DS: 采纳下一处编辑预测",
                        "com.dsautocomplete.nes",
                        Runnable {
                            var shift = 0
                            if (!overlapsEditSpan && imp != null && impEnd <= delStart) {
                                if (imp.isMergeReplacement) {
                                    val rs = imp.replaceStartOffset!!
                                    val re = imp.replaceEndOffset!!
                                    doc.replaceString(rs, re, imp.insertText)
                                    shift = imp.insertText.length - (re - rs)
                                } else {
                                    doc.insertString(imp.insertOffset, imp.insertText)
                                    shift = imp.insertText.length
                                }
                            }

                            val adjStart = (delStart + shift).coerceIn(0, doc.textLength)
                            val adjEnd = (delEnd + shift).coerceIn(adjStart, doc.textLength)
                            doc.replaceString(adjStart, adjEnd, replacement)

                            if (!overlapsEditSpan && imp != null && impStart >= delEnd && impEnd > delStart) {
                                val deltaMain = replacement.length - (delEnd - delStart)
                                if (imp.isMergeReplacement) {
                                    val rs = (imp.replaceStartOffset!! + deltaMain).coerceIn(0, doc.textLength)
                                    val re = (imp.replaceEndOffset!! + deltaMain).coerceIn(rs, doc.textLength)
                                    doc.replaceString(rs, re, imp.insertText)
                                } else {
                                    val io = (imp.insertOffset + deltaMain).coerceIn(0, doc.textLength)
                                    doc.insertString(io, imp.insertText)
                                }
                            }

                            editor.selectionModel.removeSelection()
                            val newCaret = (adjStart + replacement.length).coerceIn(0, doc.textLength)
                            editor.caretModel.moveToOffset(newCaret)
                        },
                    )

                    val editLine = if (doc.lineCount > 0) doc.getLineNumber(delStart.coerceIn(0, doc.textLength)) else 0
                    runtime.recentEdits.recordStructuredEdit(
                        uri = session.targetUri,
                        fileName = session.targetFileName,
                        line = editLine,
                        oldText = session.expectedOldText,
                        newText = replacement,
                        isDelete = session.isDelete,
                        source = "ai_transform",
                    )
                    runtime.telemetry.bumpNesAccepted()
                    runtime.silenceGate.recordAccepted(
                        uri = session.targetUri,
                        line = editLine,
                        linePrefix = "",
                        text = replacement.ifEmpty { "[DELETE]" },
                    )
                    val impNotice = if (imp != null) " + 自动导入 ${imp.symbol}" else ""
                    runtime.showTransientStatus("DS: 已采纳预测修改$impNotice", autoClearMs = 2400L)

                    // Speculative next-jump chaining!
                    scheduleAutoNes(editor, triggerSource = "post_accept", delayMs = 280L)
                    return true
                } finally {
                    releaseTransform()
                }
            }
        }
    }

    private fun computeFullLineDeleteOffsets(fullText: String, startOffset: Int, endOffset: Int): Pair<Int, Int> {
        var lineStart = startOffset
        while (lineStart > 0 && fullText[lineStart - 1] != '\n') lineStart--
        val nlIdx = fullText.indexOf('\n', endOffset)
        val before = fullText.substring(lineStart, startOffset)
        val after = fullText.substring(endOffset, if (nlIdx >= 0) nlIdx else fullText.length)
        if (before.isBlank() && after.isBlank() && nlIdx >= 0) {
            return lineStart to (nlIdx + 1)
        }
        return startOffset to endOffset
    }

    private fun renderSessionOnEdt(session: ActiveNesSession) {
        synchronized(renderLock) {
            for (inlay in activeInlays) {
                try {
                    if (inlay.isValid) Disposer.dispose(inlay)
                } catch (_: Throwable) {
                }
            }
            activeInlays.clear()
            for ((ed, hl) in activeHighlighters) {
                try {
                    if (!ed.isDisposed && hl.isValid) ed.markupModel.removeHighlighter(hl)
                } catch (_: Throwable) {
                }
            }
            activeHighlighters.clear()

            val editor = session.hostEditor
            if (editor.isDisposed || session.project.isDisposed) return
            val doc = editor.document
            val runtime = DsRuntimeService.getInstance()

            when (session.phase) {
                NesPhase.IDLE -> return
                NesPhase.READY_TO_CROSS_FILE -> {
                    val anchorOff = editor.caretModel.offset.coerceIn(0, doc.textLength)
                    val lineEnd = if (doc.lineCount > 0) doc.getLineEndOffset(doc.getLineNumber(anchorOff)) else 0
                    val targetDoc = session.targetVirtualFile?.let { FileDocumentManager.getInstance().getDocument(it) }
                    val targetLine = if (targetDoc != null && targetDoc.lineCount > 0) {
                        targetDoc.getLineNumber(session.startOffset.coerceIn(0, targetDoc.textLength)) + 1
                    } else {
                        1
                    }
                    val badgeText = "  [Portal -> ${session.targetFileName}:$targetLine] ${session.reason} (Tab 传送 · Esc 关闭)"
                    addInlineBadgeInlay(editor, lineEnd, badgeText, BadgeKind.PORTAL)
                    runtime.showTransientStatus("DS: Portal -> ${session.targetFileName}:$targetLine (Tab 跳转)")
                }
                NesPhase.READY_TO_JUMP -> {
                    val safeOff = session.startOffset.coerceIn(0, doc.textLength)
                    val targetLine = if (doc.lineCount > 0) doc.getLineNumber(safeOff) else 0
                    val targetLineEnd = if (doc.lineCount > 0) doc.getLineEndOffset(targetLine) else 0
                    addInlineBadgeInlay(
                        editor,
                        targetLineEnd,
                        "  <- [Tab 跳至此处修改: ${session.reason}]",
                        BadgeKind.JUMP,
                    )
                    val caretLine = if (doc.lineCount > 0) doc.getLineNumber(editor.caretModel.offset.coerceIn(0, doc.textLength)) else 0
                    val caretLineEnd = if (doc.lineCount > 0) doc.getLineEndOffset(caretLine) else 0
                    val dir = if (targetLine < caretLine) "上方" else "下方"
                    addInlineBadgeInlay(
                        editor,
                        caretLineEnd,
                        "  [Tab 跳转至${dir}第 ${targetLine + 1} 行: ${session.reason}]",
                        BadgeKind.JUMP,
                    )
                    runtime.showTransientStatus("DS: 第 ${targetLine + 1} 行有预测修改 (Tab 跳转)")
                }
                NesPhase.READY_TO_APPLY -> {
                    val sOff = session.startOffset.coerceIn(0, doc.textLength)
                    val eOff = session.endOffset.coerceIn(sOff, doc.textLength)
                    if (eOff > sOff) {
                        val delBg = JBColor(Color(0xFF, 0xE3, 0xE3), Color(0x4A, 0x22, 0x25))
                        val strikeColor = JBColor(Color(0xB3, 0x26, 0x1E), Color(0xF2, 0x8B, 0x82))
                        val delAttrs = TextAttributes(
                            null,
                            delBg,
                            strikeColor,
                            EffectType.STRIKEOUT,
                            Font.PLAIN,
                        )
                        try {
                            val hl = editor.markupModel.addRangeHighlighter(
                                sOff,
                                eOff,
                                HighlighterLayer.SELECTION - 1,
                                delAttrs,
                                HighlighterTargetArea.EXACT_RANGE,
                            )
                            activeHighlighters.add(editor to hl)
                        } catch (_: Throwable) {
                        }
                    }

                    val anchorLine = if (doc.lineCount > 0) doc.getLineNumber(eOff) else 0
                    val anchorLineEnd = if (doc.lineCount > 0) doc.getLineEndOffset(anchorLine) else 0
                    if (session.isDelete) {
                        addInlineBadgeInlay(
                            editor,
                            anchorLineEnd,
                            "  [Tab 确认删除 · Esc 取消] (${session.reason})",
                            BadgeKind.DELETE,
                        )
                    } else {
                        val newLines = session.newText.split('\n')
                        val importSuffix = session.autoImportSpec?.let { " [+import ${it.symbol}]" }.orEmpty()
                        if (newLines.size == 1) {
                            addInlineBadgeInlay(
                                editor,
                                anchorLineEnd,
                                "  + ${newLines[0].trim()}$importSuffix  [Tab 采纳 · Esc 取消]",
                                BadgeKind.ADD,
                            )
                        } else {
                            addInlineBadgeInlay(
                                editor,
                                anchorLineEnd,
                                "  [+${newLines.size} 行修改$importSuffix · Tab 采纳 · Esc 取消] (${session.reason})",
                                BadgeKind.ADD,
                            )
                            addBlockDiffInlay(editor, anchorLineEnd, newLines.take(12))
                        }
                    }

                    session.autoImportSpec?.let { imp ->
                        val impLine = imp.line.coerceIn(0, (doc.lineCount - 1).coerceAtLeast(0))
                        val impEnd = if (doc.lineCount > 0) doc.getLineEndOffset(impLine) else 0
                        addInlineBadgeInlay(
                            editor,
                            impEnd,
                            "  + ${imp.previewText} (Tab 同步导入)",
                            BadgeKind.IMPORT,
                        )
                    }
                    runtime.showTransientStatus("DS: ${session.reason} (Tab 采纳 · Esc 取消)")
                }
            }
        }
    }

    private enum class BadgeKind {
        ADD,
        DELETE,
        JUMP,
        PORTAL,
        IMPORT,
    }

    private fun addInlineBadgeInlay(editor: Editor, offset: Int, text: String, kind: BadgeKind) {
        try {
            val inlay = editor.inlayModel.addAfterLineEndElement(
                offset,
                true,
                NesBadgeRenderer(text, kind),
            )
            if (inlay != null) activeInlays.add(inlay)
        } catch (_: Throwable) {
        }
    }

    private fun addBlockDiffInlay(editor: Editor, offset: Int, lines: List<String>) {
        try {
            val inlay = editor.inlayModel.addBlockElement(
                offset,
                true,
                false,
                0,
                NesMultiLineBlockRenderer(lines),
            )
            if (inlay != null) activeInlays.add(inlay)
        } catch (_: Throwable) {
        }
    }

    private class NesBadgeRenderer(
        private val label: String,
        private val kind: BadgeKind,
    ) : EditorCustomElementRenderer {
        override fun calcWidthInPixels(inlay: Inlay<*>): Int {
            val font = inlay.editor.colorsScheme.getFont(EditorFontType.PLAIN)
            val fm = inlay.editor.contentComponent.getFontMetrics(font)
            return (fm.stringWidth(label) + 16).coerceAtLeast(32)
        }

        override fun paint(inlay: Inlay<*>, g: Graphics, targetRegion: Rectangle, textAttributes: TextAttributes) {
            val editor = inlay.editor
            val font = editor.colorsScheme.getFont(EditorFontType.ITALIC)
            val fm = g.getFontMetrics(font)
            val (bg, fg) = when (kind) {
                BadgeKind.ADD, BadgeKind.IMPORT ->
                    JBColor(Color(0xE2, 0xF7, 0xE5), Color(0x1E, 0x3D, 0x26)) to
                        JBColor(Color(0x13, 0x6C, 0x2E), Color(0x81, 0xC9, 0x95))
                BadgeKind.DELETE ->
                    JBColor(Color(0xFD, 0xE7, 0xE9), Color(0x49, 0x22, 0x25)) to
                        JBColor(Color(0xB3, 0x26, 0x1E), Color(0xF2, 0x8B, 0x82))
                BadgeKind.JUMP, BadgeKind.PORTAL ->
                    JBColor(Color(0xE8, 0xF0, 0xFE), Color(0x1F, 0x32, 0x4D)) to
                        JBColor(Color(0x19, 0x67, 0xD2), Color(0x8A, 0xB4, 0xF8))
            }
            val oldColor = g.color
            val oldFont = g.font
            try {
                g.color = bg
                g.fillRoundRect(
                    targetRegion.x + 4,
                    targetRegion.y + 1,
                    (targetRegion.width - 8).coerceAtLeast(16),
                    (targetRegion.height - 2).coerceAtLeast(12),
                    6,
                    6,
                )
                g.font = font
                g.color = fg
                val baseline = targetRegion.y + ((targetRegion.height - fm.height) / 2) + fm.ascent
                g.drawString(label, targetRegion.x + 8, baseline)
            } finally {
                g.color = oldColor
                g.font = oldFont
            }
        }
    }

    private class NesMultiLineBlockRenderer(
        private val lines: List<String>,
    ) : EditorCustomElementRenderer {
        override fun calcWidthInPixels(inlay: Inlay<*>): Int {
            val editor = inlay.editor
            val font = editor.colorsScheme.getFont(EditorFontType.PLAIN)
            val fm = editor.contentComponent.getFontMetrics(font)
            val maxW = lines.maxOfOrNull { fm.stringWidth("+ $it") } ?: 80
            return maxW + 24
        }

        override fun calcHeightInPixels(inlay: Inlay<*>): Int {
            return (inlay.editor.lineHeight * lines.size).coerceAtLeast(inlay.editor.lineHeight)
        }

        override fun paint(inlay: Inlay<*>, g: Graphics, targetRegion: Rectangle, textAttributes: TextAttributes) {
            val editor = inlay.editor
            val scheme = editor.colorsScheme
            val font = scheme.getFont(EditorFontType.PLAIN)
            val fm = g.getFontMetrics(font)
            val lineH = editor.lineHeight
            val bg = JBColor(Color(0xE8, 0xF8, 0xEA), Color(0x1D, 0x36, 0x23))
            val fg = JBColor(Color(0x14, 0x6C, 0x2E), Color(0x85, 0xD0, 0x99))

            val oldColor = g.color
            val oldFont = g.font
            try {
                g.color = bg
                g.fillRect(targetRegion.x, targetRegion.y, targetRegion.width, targetRegion.height)
                g.font = font
                g.color = fg
                for (i in lines.indices) {
                    val y = targetRegion.y + i * lineH + ((lineH - fm.height) / 2) + fm.ascent
                    g.drawString("+ ${lines[i]}", targetRegion.x + 12, y)
                }
            } finally {
                g.color = oldColor
                g.font = oldFont
            }
        }
    }

    // ── Event-Driven Low-Frequency Background Auto-NES Pipeline ──────────

    fun scheduleAutoNes(editor: Editor, triggerSource: String, delayMs: Long = 340L) {
        val settings = DsSettingsService.getInstanceOrNull()?.state ?: return
        val runtime = DsRuntimeService.getInstance()
        if (!settings.enabled || !settings.cursorPrediction || runtime.isSnoozed()) return
        if (editor.isDisposed || editor.isViewer || !editor.document.isWritable || editor.isOneLineMode) return
        if (editor.caretModel.caretCount > 1) return

        autoNesFutureRef.getAndSet(null)?.cancel(false)
        val safeDelay = (delayMs * runtime.silenceGate.getDebounceMultiplier()).toLong().coerceAtLeast(120L)
        try {
            val scheduled = AppExecutorUtil.getAppScheduledExecutorService().schedule(
                { runAutoNesFromSchedule(editor, triggerSource) },
                safeDelay,
                TimeUnit.MILLISECONDS,
            )
            autoNesFutureRef.set(scheduled)
        } catch (_: Throwable) {
        }
    }

    private fun runAutoNesFromSchedule(editor: Editor, triggerSource: String) {
        val app = ApplicationManager.getApplication() ?: return
        val settings = DsSettingsService.getInstanceOrNull()?.state ?: return
        val runtime = DsRuntimeService.getInstance()
        if (!settings.enabled || !settings.cursorPrediction || runtime.isSnoozed()) return

        data class AutoNesSnapshot(
            val project: Project,
            val vf: VirtualFile?,
            val uri: String,
            val fileName: String,
            val languageId: String,
            val fullText: String,
            val baseOffset: Int,
            val windowText: String,
            val caretOffset: Int,
            val caretLine: Int,
            val modStamp: Long,
            val diagnosticsText: String,
            val openNeighbors: List<Pair<VirtualFile, NeighborFileSnapshot>>,
        )

        var snap: AutoNesSnapshot? = null
        app.runReadAction {
            if (editor.isDisposed || editor.isViewer || !editor.document.isWritable) return@runReadAction
            val project = DsEditorActivityStartup.resolveProjectForEditor(editor) ?: return@runReadAction
            if (project.isDisposed) return@runReadAction
            // Do not compete with actively displayed inline ghost text or IDE lookup/template
            if (isInlineGhostDisplaying(editor)) return@runReadAction
            if (DsInlineDiffPreview.hasActivePreview(editor)) return@runReadAction
            if (DsIdeCompletionConflictDetector.isIdeLookupOrTemplateActive(editor)) return@runReadAction

            val vf = DsEditorSupport.resolveFile(editor)
            if (DsEditorSupport.isSensitiveOrIgnored(project, vf)) return@runReadAction
            val uri = DsEditorSupport.resolveUri(vf)
            if (uri.isEmpty() || runtime.isTransforming(uri)) return@runReadAction
            val langId = DsEditorSupport.resolveLanguageId(null, vf)
            if (langId.isNotEmpty() && settings.isLanguageDisabled(langId)) return@runReadAction

            val doc = editor.document
            val fullText = doc.text
            if (fullText.isBlank()) return@runReadAction
            val caretOffset = editor.caretModel.offset.coerceIn(0, fullText.length)
            val caretLine = if (doc.lineCount > 0) doc.getLineNumber(caretOffset) else 0
            val baseOffset = if (fullText.length > AUTO_NES_MAX_WINDOW_CHARS) {
                (caretOffset - AUTO_NES_HALF_WINDOW_CHARS).coerceAtLeast(0)
            } else {
                0
            }
            val endOffset = if (fullText.length > AUTO_NES_MAX_WINDOW_CHARS) {
                (caretOffset + AUTO_NES_HALF_WINDOW_CHARS).coerceAtMost(fullText.length)
            } else {
                fullText.length
            }
            val diags = extractDocumentDiagnostics(project, doc, caretLine, radiusLines = 40)

            val neighbors = mutableListOf<Pair<VirtualFile, NeighborFileSnapshot>>()
            val docMgr = FileDocumentManager.getInstance()
            for (nvf in FileEditorManager.getInstance(project).openFiles) {
                if (nvf == vf || !nvf.isValid || nvf.isDirectory || nvf.length > 180_000L) continue
                if (DsEditorSupport.isSensitiveOrIgnored(project, nvf)) continue
                val ndoc = docMgr.getCachedDocument(nvf) ?: continue
                if (!ndoc.isWritable) continue
                val nLang = DsEditorSupport.resolveLanguageId(null, nvf)
                neighbors.add(
                    nvf to runtime.getOrCreateNeighborSnapshot(
                        uri = nvf.url,
                        fileName = nvf.name,
                        languageId = nLang,
                        modStamp = ndoc.modificationStamp,
                    ) { ndoc.text },
                )
                if (neighbors.size >= 3) break
            }

            snap = AutoNesSnapshot(
                project = project,
                vf = vf,
                uri = uri,
                fileName = DsEditorSupport.resolveFileName(vf),
                languageId = langId,
                fullText = fullText,
                baseOffset = baseOffset,
                windowText = fullText.substring(baseOffset, endOffset),
                caretOffset = caretOffset,
                caretLine = caretLine,
                modStamp = doc.modificationStamp,
                diagnosticsText = diags,
                openNeighbors = neighbors,
            )
        }

        val captured = snap ?: return
        val diffHistories = runtime.recentEdits.formatCrossFileDiffHistories(
            maxEntries = 8,
            maxChars = 1200,
            isIgnored = { u -> DsIgnoreFilter.isSensitiveOrIgnored(captured.project.basePath, u) },
        )
        if (diffHistories.isBlank() && captured.diagnosticsText.isBlank()) return

        val nesApiKey = DsCredentialStore.resolveNesApiKey(settings.nesApiKeyFallback, settings.apiKeyFallback)
        if (nesApiKey.isEmpty()) return

        val nesCfg = settings.toNesTransportConfig(nesApiKey)
        val promptFormat = settings.effectiveNesPromptFormat().value
        val neighborPromptPairs = captured.openNeighbors.take(2).map { (_, ns) ->
            ns.fileName to ns.text.take(900)
        }
        val promptBundle = DeepSeekTransport.buildAutoNesPrompts(
            fileName = captured.fileName,
            documentText = captured.windowText,
            caretLine = captured.caretLine,
            diffHistories = diffHistories,
            diagnosticsText = captured.diagnosticsText,
            crossFileSummaries = neighborPromptPairs,
            promptFormat = promptFormat,
            triggerSource = triggerSource,
        )

        val raw = try {
            runtime.transport.requestChat(
                systemMsg = promptBundle.systemMsg,
                userMsg = promptBundle.userMsg,
                cfg = nesCfg,
                channel = RequestChannel.NES,
                maxTokensOverride = 600,
                timeoutMsOverride = minOf(nesCfg.timeoutMs, 15_000),
                disableStop = true,
                jsonMode = !promptFormat.equals("zeta", ignoreCase = true),
            )
        } catch (_: Throwable) {
            null
        } ?: return

        val pred = DeepSeekTransport.parseAutoNesResponse(raw, promptBundle.editableRegionOld) ?: return
        if (pred.oldText.isBlank()) return

        var targetVf: VirtualFile? = captured.vf
        var targetUri = captured.uri
        var targetFileName = captured.fileName
        var targetLanguageId = captured.languageId
        var targetFullText = captured.fullText
        var targetBaseOffset = captured.baseOffset
        var targetWindowText = captured.windowText
        var isCrossFile = false

        if (pred.fileName.isNotEmpty() && !pred.fileName.equals(captured.fileName, ignoreCase = true)) {
            val matchedNeighbor = captured.openNeighbors.firstOrNull { (_, ns) ->
                ns.fileName.equals(pred.fileName, ignoreCase = true)
            }
            if (matchedNeighbor != null) {
                targetVf = matchedNeighbor.first
                targetUri = matchedNeighbor.second.uri
                targetFileName = matchedNeighbor.second.fileName
                targetLanguageId = matchedNeighbor.second.languageId
                targetFullText = matchedNeighbor.second.text
                targetBaseOffset = 0
                targetWindowText = matchedNeighbor.second.text
                isCrossFile = true
            } else {
                return
            }
        }

        val anchorInWindow = if (isCrossFile) 0 else (captured.caretOffset - targetBaseOffset).coerceIn(0, targetWindowText.length)
        val localRange = DeepSeekTransport.locateOldText(targetWindowText, pred.oldText, anchorInWindow) ?: return
        val absStart = (targetBaseOffset + localRange.first).coerceIn(0, targetFullText.length)
        val absEnd = (targetBaseOffset + localRange.last).coerceIn(absStart, targetFullText.length)
        if (absStart >= absEnd) return

        val actualOld = targetFullText.substring(absStart, absEnd)
        val normalizedNew = PostProcessor.normalizeForIdeaDocument(pred.newText)
        if (actualOld == normalizedNew) return
        val isDelete = normalizedNew.trim().isEmpty()

        val targetDocSnap = DocumentSnapshot(
            uri = targetUri,
            fileName = targetFileName,
            text = targetFullText,
            languageId = targetLanguageId,
        )
        val targetLine = targetDocSnap.positionAt(absStart).line
        if (runtime.silenceGate.isBlacklisted(
                uri = targetUri,
                line = targetLine,
                linePrefix = actualOld.lineSequence().firstOrNull().orEmpty(),
                suggestionText = normalizedNew.ifEmpty { "[DELETE]" },
            )
        ) {
            return
        }

        val autoImportSpec = if (!isDelete && settings.autoImport) {
            val allNeighbors = captured.openNeighbors.map { it.second }
            DsAutoImportResolver.resolve(targetDocSnap, normalizedNew, allNeighbors)
        } else {
            null
        }
        val cleanReason = DsControlCenter.sanitizePlainText(pred.reason).ifEmpty {
            if (isDelete) "删除冗余代码" else "预测联动修改"
        }

        app.invokeLater {
            if (captured.project.isDisposed || editor.isDisposed || !editor.contentComponent.isShowing) {
                return@invokeLater
            }
            if (!isCrossFile && editor.document.modificationStamp != captured.modStamp) {
                return@invokeLater
            }
            if (isInlineGhostDisplaying(editor) || DsInlineDiffPreview.hasActivePreview(editor)) {
                return@invokeLater
            }
            val liveCaretLine = if (editor.document.lineCount > 0) {
                editor.document.getLineNumber(editor.caretModel.offset.coerceIn(0, editor.document.textLength))
            } else {
                0
            }
            val phase = computeInitialPhase(
                isCrossFile = isCrossFile,
                caretLine = liveCaretLine,
                targetLine = targetLine,
            )
            activateSessionOnEdt(
                ActiveNesSession(
                    phase = phase,
                    project = captured.project,
                    hostEditor = editor,
                    targetVirtualFile = targetVf,
                    targetUri = targetUri,
                    targetFileName = targetFileName,
                    startOffset = absStart,
                    endOffset = absEnd,
                    expectedOldText = actualOld,
                    newText = normalizedNew,
                    reason = cleanReason,
                    isDelete = isDelete,
                    docModStamp = editor.document.modificationStamp,
                    autoImportSpec = autoImportSpec,
                ),
            )
        }
    }

    /**
     * Extracts real-time IDE compiler / inspection errors & warnings (`HighlightSeverity.ERROR` / `WARNING`)
     * within [radiusLines] of [caretLine] from IntelliJ's [DocumentMarkupModel].
     */
    fun extractDocumentDiagnostics(
        project: Project?,
        document: com.intellij.openapi.editor.Document,
        caretLine: Int,
        radiusLines: Int = 30,
        commentPrefix: String = "",
    ): String {
        if (project == null || project.isDisposed || document.lineCount <= 0) return ""
        return try {
            val markup = DocumentMarkupModel.forDocument(document, project, false) ?: return ""
            val entries = ArrayList<Pair<Int, String>>(4)
            val seen = HashSet<String>()
            for (hl in markup.allHighlighters) {
                if (!hl.isValid) continue
                val info = HighlightInfo.fromRangeHighlighter(hl) ?: continue
                val sev = info.severity
                val isError = sev.myVal >= HighlightSeverity.ERROR.myVal
                val isWarn = !isError && sev.myVal >= HighlightSeverity.WARNING.myVal
                if (!isError && !isWarn) continue
                val desc = info.description?.trim()?.takeIf { it.isNotEmpty() } ?: continue
                val ln = document.getLineNumber(hl.startOffset.coerceIn(0, document.textLength))
                if (abs(ln - caretLine) > radiusLines) continue
                val tag = if (isError) "ERROR" else "WARN"
                val key = "$ln|$tag|$desc"
                if (!seen.add(key)) continue
                val cleanedDesc = desc.replace(Regex("\\s+"), " ").take(140)
                val lineEntry = if (commentPrefix.isNotEmpty()) {
                    "$commentPrefix   第${ln + 1}行 [$tag] $cleanedDesc"
                } else {
                    "- 第${ln + 1}行 [$tag]: $cleanedDesc"
                }
                entries.add((if (isError) 0 else 1) * 1000 + abs(ln - caretLine) to lineEntry)
            }
            if (entries.isEmpty()) return ""
            entries.sortBy { it.first }
            val lines = entries.take(4).joinToString("\n") { it.second }
            if (commentPrefix.isNotEmpty()) "$commentPrefix 诊断:\n$lines\n" else lines
        } catch (_: Throwable) {
            ""
        }
    }

    internal fun isCaretNearDiagnosticSpan(
        caretLine: Int,
        startLine: Int,
        endLine: Int,
        radiusLines: Int = 1,
        severityVal: Int,
        minSeverityVal: Int,
    ): Boolean {
        if (severityVal < minSeverityVal) return false
        val lo = minOf(startLine, endLine) - radiusLines.coerceAtLeast(0)
        val hi = maxOf(startLine, endLine) + radiusLines.coerceAtLeast(0)
        return caretLine in lo..hi
    }

    /**
     * Checks whether [caretLine] sits on (or within [radiusLines] of) any real-time
     * [HighlightSeverity.ERROR] or [HighlightSeverity.WARNING] (when `!errorsOnly`) diagnostic.
     */
    fun hasDiagnosticNearLine(
        project: Project?,
        document: com.intellij.openapi.editor.Document,
        caretLine: Int,
        radiusLines: Int = 1,
        errorsOnly: Boolean = false,
    ): Boolean {
        if (project == null || project.isDisposed || document.lineCount <= 0) return false
        return try {
            val markup = DocumentMarkupModel.forDocument(document, project, false) ?: return false
            val minSeverity = if (errorsOnly) HighlightSeverity.ERROR.myVal else HighlightSeverity.WARNING.myVal
            for (hl in markup.allHighlighters) {
                if (!hl.isValid) continue
                val info = HighlightInfo.fromRangeHighlighter(hl) ?: continue
                if (info.description.isNullOrBlank()) continue
                val startLn = document.getLineNumber(hl.startOffset.coerceIn(0, document.textLength))
                val endLn = document.getLineNumber(hl.endOffset.coerceIn(0, document.textLength))
                if (isCaretNearDiagnosticSpan(
                        caretLine = caretLine,
                        startLine = startLn,
                        endLine = endLn,
                        radiusLines = radiusLines,
                        severityVal = info.severity.myVal,
                        minSeverityVal = minSeverity,
                    )
                ) {
                    return true
                }
            }
            false
        } catch (_: Throwable) {
            false
        }
    }

    /**
     * Checks whether [document] currently contains at least one active [HighlightSeverity.ERROR] diagnostic.
     */
    fun hasDocumentErrorDiagnostic(
        project: Project?,
        document: com.intellij.openapi.editor.Document,
    ): Boolean {
        if (project == null || project.isDisposed || document.lineCount <= 0) return false
        return try {
            val markup = DocumentMarkupModel.forDocument(document, project, false) ?: return false
            val minSeverity = HighlightSeverity.ERROR.myVal
            for (hl in markup.allHighlighters) {
                if (!hl.isValid) continue
                val info = HighlightInfo.fromRangeHighlighter(hl) ?: continue
                if (info.severity.myVal >= minSeverity && !info.description.isNullOrBlank()) {
                    return true
                }
            }
            false
        } catch (_: Throwable) {
            false
        }
    }
}
