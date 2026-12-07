package com.dsautocomplete.intentions

import com.dsautocomplete.actions.DsGenerateCommentsAction
import com.dsautocomplete.actions.DsInlineDiffPreview
import com.dsautocomplete.actions.DsInlineEditAction
import com.dsautocomplete.actions.DsSelectionHelper
import com.intellij.codeInsight.intention.IntentionAction
import com.intellij.codeInsight.intention.preview.IntentionPreviewInfo
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.psi.PsiFile

/**
 * Base Alt+Enter intention action for DS Autocomplete selection transforms.
 * Zero icons, [startInWriteAction] = false, and [IntentionPreviewInfo.EMPTY] so IDEA never
 * executes LLM calls during intention preview rendering.
 */
abstract class DsBaseSelectionIntention(
    private val actionText: String,
) : IntentionAction, DumbAware {
    override fun getFamilyName(): String = actionText

    override fun getText(): String = actionText

    override fun startInWriteAction(): Boolean = false

    override fun isAvailable(project: Project, editor: Editor?, file: PsiFile?): Boolean {
        return editor != null &&
            DsSelectionHelper.isEditorWritable(editor) &&
            DsSelectionHelper.hasNonBlankSelection(editor)
    }

    override fun generatePreview(project: Project, editor: Editor, file: PsiFile): IntentionPreviewInfo =
        IntentionPreviewInfo.EMPTY
}

class DsInlineEditIntention : DsBaseSelectionIntention("DS: AI 修改选中代码") {
    override fun invoke(project: Project, editor: Editor?, file: PsiFile?) {
        if (editor == null) return
        DsInlineDiffPreview.dismissPreviewForEditor(editor)
        DsInlineEditAction.showInlineEditPopup(project, editor, file)
    }
}

class DsOptimizeSelectionIntention : DsBaseSelectionIntention("DS: 优化选中代码") {
    override fun invoke(project: Project, editor: Editor?, file: PsiFile?) {
        if (editor == null) return
        DsInlineDiffPreview.dismissPreviewForEditor(editor)
        DsSelectionHelper.runInlineEdit(project, editor, file, DsSelectionHelper.PRESET_OPTIMIZE)
    }
}

class DsFixBugsSelectionIntention : DsBaseSelectionIntention("DS: 找出并修复选中代码 Bug") {
    override fun invoke(project: Project, editor: Editor?, file: PsiFile?) {
        if (editor == null) return
        DsInlineDiffPreview.dismissPreviewForEditor(editor)
        DsSelectionHelper.runInlineEdit(project, editor, file, DsSelectionHelper.PRESET_FIX_BUGS)
    }
}

class DsGenerateCommentsIntention : DsBaseSelectionIntention("DS: 生成代码注释") {
    override fun invoke(project: Project, editor: Editor?, file: PsiFile?) {
        if (editor == null) return
        DsInlineDiffPreview.dismissPreviewForEditor(editor)
        DsGenerateCommentsAction.generateComments(project, editor, file)
    }
}
