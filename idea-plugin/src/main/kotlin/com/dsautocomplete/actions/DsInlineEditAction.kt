package com.dsautocomplete.actions

import com.dsautocomplete.core.model.ThinkingLevel
import com.dsautocomplete.settings.DsEditorSupport
import com.dsautocomplete.settings.DsRuntimeService
import com.dsautocomplete.settings.DsSettingsService
import com.intellij.notification.NotificationType
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.popup.JBPopup
import com.intellij.openapi.ui.popup.JBPopupFactory
import com.intellij.psi.PsiFile
import com.intellij.ui.components.JBLabel
import com.intellij.ui.components.JBTextField
import com.intellij.util.ui.JBUI
import com.intellij.util.ui.WrapLayout
import java.awt.BorderLayout
import java.awt.Cursor
import java.awt.Dimension
import java.awt.FlowLayout
import java.awt.event.ActionListener
import java.awt.event.InputEvent
import java.awt.event.KeyEvent
import javax.swing.JButton
import javax.swing.JComponent
import javax.swing.JPanel
import javax.swing.KeyStroke

/**
 * Ctrl+Alt+K inline edit bar anchored inside the visible editor viewport around the selection.
 * Supports freeform instructions, Enter/Esc keyboard control, and four one-click preset buttons.
 */
class DsInlineEditAction : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        val editor = e.getData(CommonDataKeys.EDITOR)
        e.presentation.isEnabled = e.project != null &&
            DsSelectionHelper.isEditorWritable(editor) &&
            DsSelectionHelper.hasNonBlankSelection(editor)
    }

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        val editor = e.getData(CommonDataKeys.EDITOR) ?: return
        val psiFile = e.getData(CommonDataKeys.PSI_FILE)
        showInlineEditPopup(project, editor, psiFile)
    }

    companion object {
        private const val MAX_HISTORY = 20
        private val historyLock = Any()
        private val promptHistory = ArrayDeque<String>(MAX_HISTORY)

        private val PRESETS = listOf(
            "优化代码" to DsSelectionHelper.PRESET_OPTIMIZE,
            "找 Bug 并修复" to DsSelectionHelper.PRESET_FIX_BUGS,
            "补充校验与异常处理" to "补充边界校验、空值保护与异常处理，保持原有外部接口签名不变",
            "精简重构" to "精简并重构这段代码，减少冗余与嵌套，保持外部行为不变",
        )

        private fun recordPromptHistory(rawPrompt: String) {
            val trimmed = rawPrompt.trim()
            if (trimmed.isEmpty()) return
            synchronized(historyLock) {
                promptHistory.remove(trimmed)
                while (promptHistory.size >= MAX_HISTORY) {
                    promptHistory.removeFirst()
                }
                promptHistory.addLast(trimmed)
            }
        }

        private fun snapshotPromptHistory(): List<String> = synchronized(historyLock) {
            promptHistory.toList()
        }

        private fun formatThinkingText(level: ThinkingLevel): String =
            "思考: ${level.label} (Alt+T)"

        private fun formatThinkingTooltip(level: ThinkingLevel): String =
            "点击或按 Alt+T 切换思考强度 · 当前: ${level.label} - ${level.description}"

        fun showInlineEditPopup(project: Project, editor: Editor, psiFile: PsiFile?) {
            if (!DsSelectionHelper.isEditorWritable(editor)) {
                DsEditorSupport.notify(project, "当前文档为只读，无法修改代码", NotificationType.INFORMATION)
                return
            }
            DsInlineDiffPreview.dismissPreviewForEditor(editor)
            val selection = DsSelectionHelper.extractTrimmedSelection(editor, psiFile)
            if (selection == null) {
                DsEditorSupport.notify(project, "请先选中需要修改的代码片段", NotificationType.INFORMATION)
                return
            }

            val history = snapshotPromptHistory()
            var historyIndex = history.size
            var draftText = ""

            val thinking = DsSettingsService.getInstance().state.effectiveThinkingLevel()
            val inputField = JBTextField(38).apply {
                emptyText.text = "输入修改要求 (Enter 提交, Up/Down 历史, Esc 取消)"
            }

            val thinkingBtn = JButton(formatThinkingText(thinking)).apply {
                isFocusable = false
                isBorderPainted = false
                isContentAreaFilled = false
                isOpaque = false
                margin = JBUI.insets(2, 4)
                cursor = Cursor.getPredefinedCursor(Cursor.HAND_CURSOR)
                foreground = JBUI.CurrentTheme.Link.Foreground.ENABLED
                toolTipText = formatThinkingTooltip(thinking)
            }
            fun cycleThinkingTier() {
                val state = DsSettingsService.getInstance().state
                val cur = state.effectiveThinkingLevel()
                val levels = ThinkingLevel.entries
                val next = levels[(cur.ordinal + 1) % levels.size]
                state.chatThinking = next.value
                DsRuntimeService.getInstance().notifyStatusChanged()
                thinkingBtn.text = formatThinkingText(next)
                thinkingBtn.toolTipText = formatThinkingTooltip(next)
            }
            thinkingBtn.addActionListener { cycleThinkingTier() }

            val headerPanel = JPanel(BorderLayout(JBUI.scale(12), 0)).apply {
                add(JBLabel("DS: AI 修改选中代码 (${selection.endLine - selection.startLine + 1} 行)"), BorderLayout.WEST)
                add(thinkingBtn, BorderLayout.EAST)
            }

            var popupRef: JBPopup? = null
            fun submitInstruction(rawText: String) {
                val trimmed = rawText.trim()
                if (trimmed.isEmpty()) return
                recordPromptHistory(trimmed)
                popupRef?.closeOk(null)
                DsSelectionHelper.runInlineEdit(project, editor, psiFile, trimmed)
            }

            val presetPanel = JPanel(WrapLayout(FlowLayout.LEFT, JBUI.scale(6), JBUI.scale(4))).apply {
                for ((label, prompt) in PRESETS) {
                    add(
                        JButton(label).apply {
                            isFocusable = false
                            addActionListener { submitInstruction(prompt) }
                        },
                    )
                }
            }

            val submitBtn = JButton("执行修改 (Enter)").apply {
                addActionListener { submitInstruction(inputField.text) }
            }
            val cancelBtn = JButton("取消 (Esc)").apply {
                addActionListener { popupRef?.cancel() }
            }
            val rightBtns = JPanel(FlowLayout(FlowLayout.RIGHT, JBUI.scale(6), 0)).apply {
                add(cancelBtn)
                add(submitBtn)
            }
            val footerPanel = JPanel(BorderLayout(0, JBUI.scale(6))).apply {
                add(presetPanel, BorderLayout.NORTH)
                add(rightBtns, BorderLayout.SOUTH)
            }

            val root = JPanel(BorderLayout(0, JBUI.scale(8))).apply {
                border = JBUI.Borders.empty(10, 12)
                add(headerPanel, BorderLayout.NORTH)
                add(inputField, BorderLayout.CENTER)
                add(footerPanel, BorderLayout.SOUTH)
            }
            val naturalPref = root.preferredSize
            val minWidth = JBUI.scale(640)
            root.preferredSize = Dimension(maxOf(naturalPref.width, minWidth), naturalPref.height)
            root.minimumSize = JBUI.size(480, naturalPref.height)

            inputField.addActionListener { submitInstruction(inputField.text) }
            inputField.registerKeyboardAction(
                ActionListener {
                    if (history.isEmpty()) return@ActionListener
                    if (historyIndex == history.size) {
                        draftText = inputField.text
                    }
                    if (historyIndex > 0) {
                        historyIndex--
                        inputField.text = history[historyIndex]
                    }
                    inputField.caretPosition = inputField.text.length
                },
                KeyStroke.getKeyStroke(KeyEvent.VK_UP, 0),
                JComponent.WHEN_FOCUSED,
            )
            inputField.registerKeyboardAction(
                ActionListener {
                    if (historyIndex >= history.size) return@ActionListener
                    historyIndex++
                    if (historyIndex >= history.size) {
                        historyIndex = history.size
                        inputField.text = draftText
                    } else {
                        inputField.text = history[historyIndex]
                    }
                    inputField.caretPosition = inputField.text.length
                },
                KeyStroke.getKeyStroke(KeyEvent.VK_DOWN, 0),
                JComponent.WHEN_FOCUSED,
            )
            submitBtn.registerKeyboardAction(
                ActionListener { submitInstruction(inputField.text) },
                KeyStroke.getKeyStroke(KeyEvent.VK_ENTER, 0),
                JComponent.WHEN_FOCUSED,
            )
            cancelBtn.registerKeyboardAction(
                ActionListener { popupRef?.cancel() },
                KeyStroke.getKeyStroke(KeyEvent.VK_ENTER, 0),
                JComponent.WHEN_FOCUSED,
            )
            root.addHierarchyListener {
                root.rootPane?.let { it.defaultButton = submitBtn }
            }
            root.registerKeyboardAction(
                ActionListener { cycleThinkingTier() },
                KeyStroke.getKeyStroke(KeyEvent.VK_T, InputEvent.ALT_DOWN_MASK),
                JComponent.WHEN_ANCESTOR_OF_FOCUSED_COMPONENT,
            )
            root.registerKeyboardAction(
                ActionListener { popupRef?.cancel() },
                KeyStroke.getKeyStroke(KeyEvent.VK_ESCAPE, 0),
                JComponent.WHEN_ANCESTOR_OF_FOCUSED_COMPONENT,
            )

            val popup = JBPopupFactory.getInstance()
                .createComponentPopupBuilder(root, inputField)
                .setRequestFocus(true)
                .setFocusable(true)
                .setMovable(true)
                .setResizable(true)
                .setCancelOnClickOutside(true)
                .setCancelKeyEnabled(true)
                .setProject(project)
                .createPopup()
            popupRef = popup

            val anchor = DsSelectionHelper.computeViewportAnchoredPoint(
                editor,
                selection.startOffset,
                selection.endOffset,
            )
            popup.show(anchor)
            popup.moveToFitScreen()
        }
    }
}
