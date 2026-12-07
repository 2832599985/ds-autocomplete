package com.dsautocomplete.actions

import com.dsautocomplete.settings.DsEditorSupport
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
import java.awt.BorderLayout
import java.awt.Dimension
import java.awt.FlowLayout
import java.awt.event.ActionListener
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
            editor?.selectionModel?.hasSelection() == true
    }

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        val editor = e.getData(CommonDataKeys.EDITOR) ?: return
        val psiFile = e.getData(CommonDataKeys.PSI_FILE)
        showInlineEditPopup(project, editor, psiFile)
    }

    companion object {
        private val PRESETS = listOf(
            "优化代码" to DsSelectionHelper.PRESET_OPTIMIZE,
            "找 Bug 并修复" to DsSelectionHelper.PRESET_FIX_BUGS,
            "补充校验与异常处理" to "补充边界校验、空值保护与异常处理，保持原有外部接口签名不变",
            "精简重构" to "精简并重构这段代码，减少冗余与嵌套，保持外部行为不变",
        )

        fun showInlineEditPopup(project: Project, editor: Editor, psiFile: PsiFile?) {
            if (!DsSelectionHelper.isEditorWritable(editor)) {
                DsEditorSupport.notify(project, "当前文档为只读，无法修改代码", NotificationType.INFORMATION)
                return
            }
            val selection = DsSelectionHelper.extractTrimmedSelection(editor, psiFile)
            if (selection == null) {
                DsEditorSupport.notify(project, "请先选中需要修改的代码片段", NotificationType.INFORMATION)
                return
            }

            val thinking = DsSettingsService.getInstance().state.effectiveThinkingLevel()
            val inputField = JBTextField(38).apply {
                emptyText.text = "输入修改要求 (Enter 提交, Esc 取消)"
            }

            val headerPanel = JPanel(BorderLayout(12, 0)).apply {
                add(JBLabel("DS: AI 修改选中代码 (${selection.endLine - selection.startLine + 1} 行)"), BorderLayout.WEST)
                add(JBLabel("思考: ${thinking.label}"), BorderLayout.EAST)
            }

            var popupRef: JBPopup? = null
            fun submitInstruction(rawText: String) {
                val trimmed = rawText.trim()
                if (trimmed.isEmpty()) return
                popupRef?.closeOk(null)
                DsSelectionHelper.runInlineEdit(project, editor, psiFile, trimmed)
            }

            val presetPanel = JPanel(FlowLayout(FlowLayout.LEFT, 6, 0)).apply {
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
            val footerPanel = JPanel(BorderLayout()).apply {
                add(presetPanel, BorderLayout.WEST)
                val rightBtns = JPanel(FlowLayout(FlowLayout.RIGHT, 6, 0)).apply {
                    add(cancelBtn)
                    add(submitBtn)
                }
                add(rightBtns, BorderLayout.EAST)
            }

            val root = JPanel(BorderLayout(0, 8)).apply {
                border = JBUI.Borders.empty(10, 12)
                preferredSize = Dimension(620, 126)
                add(headerPanel, BorderLayout.NORTH)
                add(inputField, BorderLayout.CENTER)
                add(footerPanel, BorderLayout.SOUTH)
            }

            inputField.addActionListener { submitInstruction(inputField.text) }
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
