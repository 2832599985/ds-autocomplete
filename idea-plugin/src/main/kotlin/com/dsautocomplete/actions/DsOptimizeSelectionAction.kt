package com.dsautocomplete.actions

import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys

/**
 * One-click action to optimize the currently selected code while preserving signatures and behavior.
 */
class DsOptimizeSelectionAction : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        val editor = e.getData(CommonDataKeys.EDITOR)
        e.presentation.isEnabled = e.project != null &&
            DsSelectionHelper.isEditorWritable(editor) &&
            DsSelectionHelper.hasNonBlankSelection(editor)
    }

    override fun actionPerformed(e: AnActionEvent) {
        val editor = e.getData(CommonDataKeys.EDITOR)
        DsInlineDiffPreview.dismissPreviewForEditor(editor)
        DsSelectionHelper.executePresetInlineEdit(e, DsSelectionHelper.PRESET_OPTIMIZE)
    }
}
