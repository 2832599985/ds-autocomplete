package com.dsautocomplete.actions

import com.dsautocomplete.completion.DsInlineCompletionProvider
import com.dsautocomplete.completion.DsNesService
import com.dsautocomplete.completion.DsPostLookupInlineEvent
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.settings.DsEditorSupport
import com.dsautocomplete.settings.DsRuntimeService
import com.dsautocomplete.settings.DsSettingsService
import com.dsautocomplete.settings.PendingSuggestion
import com.dsautocomplete.ui.DsControlCenter
import com.intellij.codeInsight.inline.completion.InlineCompletion
import com.intellij.codeInsight.inline.completion.session.InlineCompletionSession
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.command.WriteCommandAction
import com.intellij.psi.PsiDocumentManager

/**
 * Ctrl+Alt+Shift+M action opening the DS Autocomplete Control Center popup.
 */
class DsSwitchModelAction : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        e.presentation.isEnabled = true
    }

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project
        val editor = e.getData(CommonDataKeys.EDITOR)
        DsControlCenter.showPopup(project = project, dataContext = e.dataContext, editor = editor)
    }
}

/**
 * Tools menu / action to toggle inline completion enabled/paused state.
 */
class DsToggleEnabledAction : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        e.presentation.isEnabled = true
    }

    override fun actionPerformed(e: AnActionEvent) {
        DsControlCenter.toggleEnabled(e.project)
    }
}

/**
 * Tools menu action opening the Snooze duration picker (5m / 15m / 30m / 1h / 3h / cancel).
 */
class DsSnoozeAction : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        e.presentation.isEnabled = true
    }

    override fun actionPerformed(e: AnActionEvent) {
        DsControlCenter.showSnoozePopup(e.project, e.dataContext, e.getData(CommonDataKeys.EDITOR))
    }
}

/**
 * Tools menu action toggling autocomplete for the active editor's language.
 */
class DsToggleCurrentLanguageAction : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        e.presentation.isEnabled = e.project != null
    }

    override fun actionPerformed(e: AnActionEvent) {
        DsControlCenter.toggleCurrentLanguage(e.project, e.getData(CommonDataKeys.EDITOR))
    }
}

/**
 * Fine-grained sub-word partial acceptance (`Ctrl+Alt+Right`), splitting camelCase, PascalCase,
 * and punctuation via [DsConstants.splitNextAcceptWord] and retaining the remainder suggestion.
 */
class DsAcceptNextWordAction : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.EDT

    override fun update(e: AnActionEvent) {
        val editor = e.getData(CommonDataKeys.EDITOR)
        val runtime = DsRuntimeService.getInstance()
        val hasPending = if (editor != null && !editor.isDisposed && editor.document.isWritable) {
            val uri = DsEditorSupport.resolveUri(DsEditorSupport.resolveFile(editor))
            val pending = runtime.getLastSuggestion()
            pending != null && pending.uri == uri && pending.text.isNotEmpty()
        } else {
            false
        }
        e.presentation.isEnabled = hasPending && InlineCompletionSession.getOrNull(editor!!) != null
    }

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        val editor = e.getData(CommonDataKeys.EDITOR) ?: return
        if (editor.isDisposed || !editor.document.isWritable) return
        val runtime = DsRuntimeService.getInstance()
        val uri = DsEditorSupport.resolveUri(DsEditorSupport.resolveFile(editor))
        val pending = runtime.getLastSuggestion() ?: return
        if (pending.uri != uri || pending.text.isEmpty()) return

        val (unit, remainder) = DsConstants.splitNextAcceptWord(pending.text)
        if (unit.isEmpty()) return

        val settings = DsSettingsService.getInstanceOrNull()?.state
        val vf = DsEditorSupport.resolveFile(editor)
        val psiFile = PsiDocumentManager.getInstance(project).getCachedPsiFile(editor.document)
        val doc = editor.document
        val offset = editor.caretModel.offset.coerceIn(0, doc.textLength)
        WriteCommandAction.runWriteCommandAction(
            project,
            "DS: 逐词采纳补全",
            "com.dsautocomplete.partial",
            Runnable {
                doc.insertString(offset, unit)
                val endAfterUnit = (offset + unit.length).coerceIn(0, doc.textLength)
                editor.caretModel.moveToOffset(endAfterUnit)
                if (remainder.isEmpty() && settings?.autoImport == true) {
                    val lineStartForIdent = doc.getLineStartOffset(doc.getLineNumber(offset))
                    val fullInsertedToken = doc.text.substring(lineStartForIdent, endAfterUnit)
                    DsInlineCompletionProvider.applyAutoImportForInsertedSpan(
                        editor = editor,
                        project = project,
                        vf = vf,
                        psiFile = psiFile,
                        uri = uri,
                        insertedText = fullInsertedToken,
                        insertStartOffset = lineStartForIdent,
                        insertEndOffset = endAfterUnit,
                        runtime = runtime,
                    )
                }
            },
        )
        val newOffset = editor.caretModel.offset.coerceIn(0, doc.textLength)
        val line = if (doc.lineCount > 0) doc.getLineNumber(newOffset) else 0
        val lineStart = if (doc.lineCount > 0) doc.getLineStartOffset(line) else 0
        val linePrefix = doc.text.substring(lineStart, newOffset)

        if (remainder.isNotEmpty()) {
            runtime.silenceGate.recordAccepted(
                uri = uri,
                line = line,
                linePrefix = linePrefix,
                text = unit,
                isPartial = true,
            )
            runtime.setLastSuggestion(
                PendingSuggestion(
                    uri = uri,
                    anchorOffset = newOffset,
                    text = remainder,
                    line = line,
                    linePrefix = linePrefix,
                ),
            )
            // Only re-trigger via DsPostLookupInlineEvent if IntelliJ's active session was dismissed
            // (prevents 35ms invalidation flicker when super.onDocumentChange already shrank in-place at 0ms!)
            if (InlineCompletionSession.getOrNull(editor) == null) {
                InlineCompletion.getHandlerOrNull(editor)
                    ?.invokeEvent(DsPostLookupInlineEvent(editor))
            }
        } else {
            runtime.markPendingAccepted(uri)
            runtime.silenceGate.recordAccepted(
                uri = uri,
                line = line,
                linePrefix = linePrefix,
                text = unit,
                isPartial = false,
            )
            runtime.clearLastSuggestionIfUri(uri)
            if (settings?.chainedTab == true) {
                InlineCompletion.getHandlerOrNull(editor)
                    ?.invokeEvent(DsPostLookupInlineEvent(editor))
            }
            if (settings?.cursorPrediction == true) {
                DsNesService.scheduleAutoNes(editor, triggerSource = "post_accept", delayMs = 340L)
            }
        }
    }
}

/**
 * Tools menu action opening the DS Autocomplete settings configurable.
 */
class DsOpenSettingsAction : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        e.presentation.isEnabled = true
    }

    override fun actionPerformed(e: AnActionEvent) {
        DsControlCenter.openSettings(e.project)
    }
}
