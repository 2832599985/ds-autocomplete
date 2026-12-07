package com.dsautocomplete.actions

import com.dsautocomplete.settings.DsEditorSupport
import com.intellij.notification.NotificationType
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.Messages
import com.intellij.psi.PsiFile

/**
 * Generates English or Chinese doc and inline comments matching the file's existing comment
 * convention for the current trimmed selection or whole file (with large-file confirmation
 * and strict lexer verification via [CodeLexer.verifyCodePreserved]).
 */
class DsGenerateCommentsAction : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        val editor = e.getData(CommonDataKeys.EDITOR)
        e.presentation.isEnabled = e.project != null && DsSelectionHelper.isEditorWritable(editor)
    }

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        val editor = e.getData(CommonDataKeys.EDITOR) ?: return
        val psiFile = e.getData(CommonDataKeys.PSI_FILE)
        generateComments(project, editor, psiFile)
    }

    companion object {
        private const val LARGE_FILE_CONFIRM_THRESHOLD = 30000

        fun generateComments(project: Project, editor: Editor, psiFile: PsiFile?) {
            if (!DsSelectionHelper.isEditorWritable(editor)) {
                DsEditorSupport.notify(project, "当前文档为只读，无法生成注释", NotificationType.INFORMATION)
                return
            }
            DsInlineDiffPreview.dismissPreviewForEditor(editor)

            if (editor.selectionModel.hasSelection()) {
                val selection = DsSelectionHelper.extractTrimmedSelection(
                    editor = editor,
                    psiFile = psiFile,
                    forceFullLines = true,
                    prefixLimit = 4000,
                    suffixLimit = 2000,
                )
                if (selection == null) {
                    DsEditorSupport.notify(
                        project,
                        "当前选区仅包含空白字符，请选中有效代码（或取消选区后再为整文件生成注释）",
                        NotificationType.INFORMATION,
                    )
                    return
                }
                DsSelectionHelper.runCommentGeneration(
                    project = project,
                    editor = editor,
                    psiFile = psiFile,
                    selection = selection,
                    isWholeFile = false,
                )
                return
            }

            val wholeFile = DsSelectionHelper.extractWholeFileTarget(editor, psiFile)
            if (wholeFile == null) {
                DsEditorSupport.notify(project, "当前文件为空，无需生成注释", NotificationType.INFORMATION)
                return
            }

            if (wholeFile.selectedText.length > LARGE_FILE_CONFIRM_THRESHOLD) {
                val answer = Messages.showOkCancelDialog(
                    project,
                    "当前文件较大（${wholeFile.selectedText.length} 字符），生成全文件注释耗时较长且消耗较多 token，是否继续？",
                    "DS Autocomplete - 全文件生成注释",
                    "继续生成",
                    "取消",
                    Messages.getQuestionIcon(),
                )
                if (answer != Messages.OK) return
            }

            DsSelectionHelper.runCommentGeneration(
                project = project,
                editor = editor,
                psiFile = psiFile,
                selection = wholeFile,
                isWholeFile = true,
            )
        }
    }
}
