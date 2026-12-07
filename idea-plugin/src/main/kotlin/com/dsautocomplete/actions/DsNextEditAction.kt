package com.dsautocomplete.actions

import com.dsautocomplete.core.postprocess.PostProcessor
import com.dsautocomplete.core.transport.DeepSeekTransport
import com.dsautocomplete.core.transport.RequestChannel
import com.dsautocomplete.settings.DsCredentialStore
import com.dsautocomplete.settings.DsEditorSupport
import com.dsautocomplete.settings.DsRuntimeService
import com.dsautocomplete.settings.DsSettingsService
import com.dsautocomplete.ui.DsControlCenter
import com.intellij.notification.NotificationType
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.editor.ScrollType
import com.intellij.openapi.editor.colors.EditorColorsManager
import com.intellij.openapi.editor.markup.HighlighterLayer
import com.intellij.openapi.editor.markup.HighlighterTargetArea
import com.intellij.openapi.editor.markup.RangeHighlighter
import com.intellij.openapi.editor.markup.TextAttributes
import com.intellij.openapi.progress.ProcessCanceledException
import com.intellij.openapi.progress.ProgressIndicator
import com.intellij.openapi.progress.Task
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.popup.JBPopup
import com.intellij.openapi.ui.popup.JBPopupFactory
import com.intellij.openapi.ui.popup.JBPopupListener
import com.intellij.openapi.ui.popup.LightweightWindowEvent
import com.intellij.openapi.util.Disposer
import com.intellij.ui.JBColor
import com.intellij.ui.components.JBLabel
import com.intellij.ui.components.JBScrollPane
import com.intellij.util.ui.JBUI
import java.awt.BorderLayout
import java.awt.Color
import java.awt.Dimension
import java.awt.FlowLayout
import java.awt.Font
import java.awt.KeyboardFocusManager
import java.awt.event.ActionListener
import java.awt.event.KeyEvent
import java.util.concurrent.CancellationException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import javax.swing.JButton
import javax.swing.JComponent
import javax.swing.JPanel
import javax.swing.JTextPane
import javax.swing.KeyStroke
import javax.swing.text.StyleConstants

/**
 * Alt+Shift+N action predicting the next likely edit anywhere in the active file,
 * scrolling to the predicted site, and showing a confirmation preview popup.
 */
class DsNextEditAction : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        val editor = e.getData(CommonDataKeys.EDITOR)
        e.presentation.isEnabled = e.project != null && DsSelectionHelper.isEditorWritable(editor)
    }

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        val editor = e.getData(CommonDataKeys.EDITOR) ?: return
        val psiFile = e.getData(CommonDataKeys.PSI_FILE)
        if (!DsSelectionHelper.isEditorWritable(editor)) {
            DsEditorSupport.notify(project, "当前文档为只读，无法预测修改", NotificationType.INFORMATION)
            return
        }

        val doc = editor.document
        val fullText = doc.text
        if (fullText.isBlank()) {
            DsEditorSupport.notify(project, "当前文件为空，暂无可预测编辑", NotificationType.INFORMATION)
            return
        }

        val vf = DsEditorSupport.resolveFile(editor)
        val uri = DsEditorSupport.resolveUri(vf, psiFile)
        val fileName = DsEditorSupport.resolveFileName(vf, psiFile)
        val caretOffset = editor.caretModel.offset.coerceIn(0, fullText.length)

        val baseOffset = if (fullText.length > MAX_WINDOW_CHARS) {
            (caretOffset - WINDOW_HALF_CHARS).coerceAtLeast(0)
        } else {
            0
        }
        val endOffset = if (fullText.length > MAX_WINDOW_CHARS) {
            (caretOffset + WINDOW_HALF_CHARS).coerceAtMost(fullText.length)
        } else {
            fullText.length
        }
        val windowText = fullText.substring(baseOffset, endOffset)
        val runtime = DsRuntimeService.getInstance()
        val recentEdits = runtime.recentEdits.getRecentForFile(uri)
        val settings = DsSettingsService.getInstance().state
        val thinking = settings.effectiveThinkingLevel()
        val timeoutMs = maxOf(settings.requestTimeoutMs, thinking.minTimeoutMs, 30000)

        val clearStatus = runtime.showTransientStatus("DS: 预测下一处编辑...")

        object : Task.Backgroundable(project, "DS: 正在预测下一处编辑...", true) {
            override fun run(indicator: ProgressIndicator) {
                indicator.isIndeterminate = true
                indicator.text = "DS: 正在预测下一处编辑..."
                indicator.text2 = "正在分析上下文并预测下一处编辑..."
                try {
                    val apiKey = DsCredentialStore.resolveApiKey(settings.apiKeyFallback)
                    if (apiKey.isEmpty()) {
                        DsEditorSupport.notify(
                            project,
                            "未配置 DeepSeek API Key，请先在设置或控制中心配置。",
                            NotificationType.WARNING,
                        )
                        return
                    }

                    val cfg = settings.toTransportConfig(apiKey)
                    val (systemMsg, userMsg) = DeepSeekTransport.buildNextEditPrompts(
                        fileName = fileName,
                        windowText = windowText,
                        recentEdits = recentEdits,
                    )
                    val raw = runtime.transport.requestChat(
                        systemMsg = systemMsg,
                        userMsg = userMsg,
                        cfg = cfg,
                        channel = RequestChannel.COMMAND,
                        timeoutMsOverride = timeoutMs,
                        disableStop = true,
                        jsonMode = true,
                        isCancelled = { indicator.isCanceled },
                        onProgress = DsSelectionHelper.createThrottledProgressReporter(indicator),
                    )
                    if (raw == null || indicator.isCanceled) return

                    val pred = DeepSeekTransport.parseNextEditJson(raw)
                    if (pred == null || pred.oldText.isBlank()) {
                        DsEditorSupport.notify(project, "暂无可预测的下一步编辑", NotificationType.INFORMATION)
                        return
                    }

                    val localRange = DeepSeekTransport.locateOldText(
                        fullText = windowText,
                        oldText = pred.oldText,
                        anchorOffset = (caretOffset - baseOffset).coerceIn(0, windowText.length),
                    )
                    if (localRange == null) {
                        DsEditorSupport.notify(
                            project,
                            "预测原文未在当前文件中精确定位（已拒绝展示以防幻觉）",
                            NotificationType.WARNING,
                        )
                        return
                    }

                    // locateOldText returns IntRange(start, endExclusive): first is inclusive, last is exclusive.
                    val absStart = (baseOffset + localRange.first).coerceIn(0, fullText.length)
                    val absEnd = (baseOffset + localRange.last).coerceIn(absStart, fullText.length)
                    if (absStart >= absEnd) {
                        DsEditorSupport.notify(project, "预测范围无效，已跳过", NotificationType.WARNING)
                        return
                    }

                    val actualOldText = fullText.substring(absStart, absEnd)
                    val normalizedNew = PostProcessor.normalizeForIdeaDocument(pred.newText)
                    val cleanReason = DsControlCenter.sanitizePlainText(pred.reason).ifEmpty { "预测下一处编辑" }

                    ApplicationManager.getApplication()?.invokeLater {
                        if (project.isDisposed || editor.isDisposed || !editor.contentComponent.isShowing) {
                            return@invokeLater
                        }
                        showConfirmationPopup(
                            project = project,
                            editor = editor,
                            uri = uri,
                            absStart = absStart,
                            absEnd = absEnd,
                            actualOldText = actualOldText,
                            normalizedNewText = normalizedNew,
                            reason = cleanReason,
                        )
                    }
                } catch (e: ProcessCanceledException) {
                    throw e
                } catch (e: CancellationException) {
                    throw e
                } catch (t: Throwable) {
                    if (!indicator.isCanceled) {
                        runtime.telemetry.bumpErrors()
                        val msg = (t.message ?: t.javaClass.simpleName).replace('\n', ' ').take(80)
                        DsEditorSupport.notify(project, "下一处编辑预测失败: $msg", NotificationType.ERROR)
                    }
                } finally {
                    clearStatus()
                }
            }
        }.queue()
    }

    private fun showConfirmationPopup(
        project: Project,
        editor: Editor,
        uri: String,
        absStart: Int,
        absEnd: Int,
        actualOldText: String,
        normalizedNewText: String,
        reason: String,
    ) {
        val doc = editor.document
        if (absStart < 0 || absStart >= absEnd || absEnd > doc.textLength ||
            doc.text.substring(absStart, absEnd) != actualOldText
        ) {
            DsEditorSupport.notify(project, "文档已发生变更，预测位置已失效", NotificationType.WARNING)
            return
        }

        val startLine = doc.getLineNumber(absStart) + 1
        val endLine = doc.getLineNumber((absEnd - 1).coerceAtLeast(absStart)) + 1
        editor.caretModel.moveToOffset(absStart)
        editor.scrollingModel.scrollToCaret(ScrollType.CENTER)

        val rangeHighlighterRef = AtomicReference<RangeHighlighter?>(null)
        val highlighterRemoved = AtomicBoolean(false)
        fun removeRangeHighlighter() {
            if (!highlighterRemoved.compareAndSet(false, true)) return
            val hl = rangeHighlighterRef.getAndSet(null) ?: return
            val app = ApplicationManager.getApplication()
            val doRemove = Runnable {
                if (!project.isDisposed && !editor.isDisposed && hl.isValid) {
                    editor.markupModel.removeHighlighter(hl)
                }
            }
            if (app == null || app.isDispatchThread) {
                doRemove.run()
            } else {
                app.invokeLater(doRemove, ModalityState.any())
            }
        }

        val headerText = "DS 预测修改: $reason"
        val header = JBLabel(headerText).apply {
            border = JBUI.Borders.emptyBottom(4)
            toolTipText = headerText
            val pref = preferredSize
            val maxW = JBUI.scale(580)
            if (pref.width > maxW) {
                preferredSize = Dimension(maxW, pref.height)
            }
            maximumSize = Dimension(maxW, pref.height)
        }

        val scheme = EditorColorsManager.getInstance().globalScheme
        val editorFont = Font(
            scheme.editorFontName,
            Font.PLAIN,
            JBUI.scale(scheme.editorFontSize).coerceIn(11, 18),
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
        val headerStyle = styledDoc.addStyle("header", null).apply {
            StyleConstants.setForeground(this, JBColor.GRAY)
            StyleConstants.setBold(this, true)
        }
        val oldStyle = styledDoc.addStyle("old", null).apply {
            StyleConstants.setBackground(this, JBColor(Color(0xFF, 0xEC, 0xEC), Color(0x3F, 0x24, 0x24)))
            StyleConstants.setForeground(this, scheme.defaultForeground)
        }
        val newStyle = styledDoc.addStyle("new", null).apply {
            StyleConstants.setBackground(this, JBColor(Color(0xEB, 0xFB, 0xEC), Color(0x22, 0x3A, 0x28)))
            StyleConstants.setForeground(this, scheme.defaultForeground)
        }
        styledDoc.insertString(styledDoc.length, "--- 原代码 (第 $startLine-$endLine 行) ---\n", headerStyle)
        styledDoc.insertString(styledDoc.length, "$actualOldText\n", oldStyle)
        if (normalizedNewText.isEmpty()) {
            styledDoc.insertString(styledDoc.length, "+++ 建议删除 +++", headerStyle)
        } else {
            styledDoc.insertString(styledDoc.length, "+++ 建议修改 +++\n", headerStyle)
            styledDoc.insertString(styledDoc.length, normalizedNewText, newStyle)
        }
        previewArea.caretPosition = 0

        val scrollPane = JBScrollPane(previewArea).apply {
            preferredSize = JBUI.size(600, 220)
        }

        val applied = AtomicBoolean(false)
        var popupRef: JBPopup? = null
        fun applyAction() {
            if (!applied.compareAndSet(false, true)) return
            removeRangeHighlighter()
            popupRef?.closeOk(null)
            val releaseTransform = DsRuntimeService.getInstance().acquireTransform(uri)
            DsSelectionHelper.applyReplacementOnEdt(
                project = project,
                editor = editor,
                startOffset = absStart,
                endOffset = absEnd,
                expectedOriginalText = actualOldText,
                replacementText = normalizedNewText,
                commandTitle = "DS: 应用下一处编辑预测",
                successMessage = "DS: 已应用预测编辑 (Ctrl+Z 可撤销)",
                conflictMessage = "DS: 文档在确认期间已发生修改，已取消应用",
                uri = uri,
                onEdtComplete = releaseTransform,
            )
        }

        val applyBtn = JButton("应用修改 (Enter / Tab)").apply {
            setFocusTraversalKeys(KeyboardFocusManager.FORWARD_TRAVERSAL_KEYS, emptySet())
            addActionListener { applyAction() }
        }
        val cancelBtn = JButton("取消 (Esc)").apply {
            addActionListener { popupRef?.cancel() }
        }
        val btnPanel = JPanel(FlowLayout(FlowLayout.RIGHT, JBUI.scale(8), 0)).apply {
            add(cancelBtn)
            add(applyBtn)
        }

        val root = JPanel(BorderLayout(0, JBUI.scale(8))).apply {
            border = JBUI.Borders.empty(10, 12)
            add(header, BorderLayout.NORTH)
            add(scrollPane, BorderLayout.CENTER)
            add(btnPanel, BorderLayout.SOUTH)
        }

        val enterKey = KeyStroke.getKeyStroke(KeyEvent.VK_ENTER, 0)
        val tabKey = KeyStroke.getKeyStroke(KeyEvent.VK_TAB, 0)
        applyBtn.registerKeyboardAction(
            ActionListener { applyAction() },
            enterKey,
            JComponent.WHEN_FOCUSED,
        )
        applyBtn.registerKeyboardAction(
            ActionListener { applyAction() },
            tabKey,
            JComponent.WHEN_FOCUSED,
        )
        cancelBtn.registerKeyboardAction(
            ActionListener { popupRef?.cancel() },
            enterKey,
            JComponent.WHEN_FOCUSED,
        )
        previewArea.registerKeyboardAction(
            ActionListener { applyAction() },
            enterKey,
            JComponent.WHEN_FOCUSED,
        )
        previewArea.registerKeyboardAction(
            ActionListener { applyAction() },
            tabKey,
            JComponent.WHEN_FOCUSED,
        )
        root.addHierarchyListener {
            root.rootPane?.let { it.defaultButton = applyBtn }
        }
        root.registerKeyboardAction(
            ActionListener {
                if (!cancelBtn.isFocusOwner) {
                    applyAction()
                }
            },
            tabKey,
            JComponent.WHEN_ANCESTOR_OF_FOCUSED_COMPONENT,
        )
        root.registerKeyboardAction(
            ActionListener { popupRef?.cancel() },
            KeyStroke.getKeyStroke(KeyEvent.VK_ESCAPE, 0),
            JComponent.WHEN_ANCESTOR_OF_FOCUSED_COMPONENT,
        )

        val popup = JBPopupFactory.getInstance()
            .createComponentPopupBuilder(root, applyBtn)
            .setTitle("DS Autocomplete - 编辑预测确认")
            .setRequestFocus(true)
            .setFocusable(true)
            .setMovable(true)
            .setResizable(true)
            .setCancelOnClickOutside(true)
            .setCancelKeyEnabled(true)
            .setProject(project)
            .createPopup()
        popupRef = popup
        popup.addListener(object : JBPopupListener {
            override fun onClosed(event: LightweightWindowEvent) {
                removeRangeHighlighter()
            }
        })
        Disposer.register(popup) { removeRangeHighlighter() }

        editor.scrollingModel.runActionOnScrollingFinished {
            if (!project.isDisposed && !editor.isDisposed && editor.contentComponent.isShowing && !popup.isDisposed) {
                val hl = try {
                    val highlightBg = JBColor(Color(0xFF, 0xF3, 0xCD), Color(0x3B, 0x33, 0x1E))
                    val highlightAttrs = TextAttributes(null, highlightBg, null, null, Font.PLAIN)
                    editor.markupModel.addRangeHighlighter(
                        absStart,
                        absEnd,
                        HighlighterLayer.SELECTION - 1,
                        highlightAttrs,
                        HighlighterTargetArea.EXACT_RANGE,
                    )
                } catch (_: Throwable) {
                    null
                }
                if (hl != null && !highlighterRemoved.get()) {
                    rangeHighlighterRef.set(hl)
                } else if (hl != null && hl.isValid) {
                    editor.markupModel.removeHighlighter(hl)
                }
                try {
                    val anchor = DsSelectionHelper.computeViewportAnchoredPoint(editor, absStart, absEnd)
                    popup.show(anchor)
                    popup.moveToFitScreen()
                } catch (e: ProcessCanceledException) {
                    removeRangeHighlighter()
                    if (!popup.isDisposed) Disposer.dispose(popup)
                    throw e
                } catch (e: CancellationException) {
                    removeRangeHighlighter()
                    if (!popup.isDisposed) Disposer.dispose(popup)
                    throw e
                } catch (_: Throwable) {
                    removeRangeHighlighter()
                    if (!popup.isDisposed) Disposer.dispose(popup)
                }
            } else {
                removeRangeHighlighter()
                if (!popup.isDisposed) {
                    Disposer.dispose(popup)
                }
            }
        }
    }

    companion object {
        private const val MAX_WINDOW_CHARS = 60000
        private const val WINDOW_HALF_CHARS = 30000
    }
}
