package com.dsautocomplete.completion

import com.dsautocomplete.settings.DsSettingsService
import com.intellij.codeInsight.inline.completion.InlineCompletionEvent
import com.intellij.codeInsight.inline.completion.InlineCompletionRequest
import com.intellij.codeInsight.inline.completion.InsertInlineCompletionAction
import com.intellij.codeInsight.inline.completion.session.InlineCompletionSession
import com.intellij.codeInsight.lookup.LookupManager
import com.intellij.codeInsight.lookup.impl.actions.ChooseItemAction
import com.intellij.codeInsight.template.TemplateManager
import com.intellij.codeInsight.template.impl.actions.NextVariableAction
import com.intellij.codeInsight.template.impl.editorActions.ExpandLiveTemplateByTabAction
import com.intellij.openapi.actionSystem.ActionPromoter
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.actionSystem.DataContext
import com.intellij.openapi.application.runReadActionBlocking
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.editor.actionSystem.EditorAction
import com.intellij.openapi.progress.ProcessCanceledException
import com.intellij.psi.PsiDocumentManager
import com.intellij.psi.impl.source.tree.injected.InjectedLanguageEditorUtil
import java.util.concurrent.CancellationException

/**
 * Custom inline-completion trigger emitted right after the user accepts a native IDE Lookup item,
 * allowing DeepSeek to seamlessly continue completing the remainder of the statement.
 */
class DsPostLookupInlineEvent(
    val editor: Editor,
) : InlineCompletionEvent {
    override fun toRequest(): InlineCompletionRequest? {
        return runReadActionBlocking {
            if (editor.isDisposed || editor.isViewer || !editor.document.isWritable) {
                return@runReadActionBlocking null
            }
            val project = editor.project ?: return@runReadActionBlocking null
            if (project.isDisposed) return@runReadActionBlocking null
            val psiFile = PsiDocumentManager.getInstance(project).getPsiFile(editor.document)
                ?: return@runReadActionBlocking null
            val offset = editor.caretModel.offset.coerceIn(0, editor.document.textLength)
            InlineCompletionRequest(
                event = this,
                file = psiFile,
                editor = editor,
                document = editor.document,
                startOffset = offset,
                endOffset = offset,
                lookupElement = null,
            )
        }
    }
}

/**
 * Detects whether IntelliJ IDEA's own code-completion Lookup popup or Live Template session is
 * currently active in [editor] (or its top-level host editor).
 */
object DsIdeCompletionConflictDetector {
    fun hasActiveLookupSelection(editor: Editor): Boolean {
        if (editor.isDisposed) return false
        if (LookupManager.getActiveLookup(editor)?.currentItem != null) return true
        val topEditor = InjectedLanguageEditorUtil.getTopLevelEditor(editor)
        return topEditor !== editor && !topEditor.isDisposed && LookupManager.getActiveLookup(topEditor)?.currentItem != null
    }

    fun hasActiveTemplate(editor: Editor): Boolean {
        if (editor.isDisposed) return false
        val topEditor = InjectedLanguageEditorUtil.getTopLevelEditor(editor)
        val project = editor.project ?: topEditor.takeIf { !it.isDisposed }?.project ?: return false
        if (project.isDisposed) return false
        val tm = TemplateManager.getInstance(project)
        return tm.getActiveTemplate(editor) != null ||
            (topEditor !== editor && !topEditor.isDisposed && tm.getActiveTemplate(topEditor) != null)
    }

    fun isIdeLookupOrTemplateActive(editor: Editor): Boolean =
        hasActiveLookupSelection(editor) || hasActiveTemplate(editor)
}

/**
 * Resolves the `Tab` key collision between IntelliJ Platform's built-in `InlineCompletionActionsPromoter`
 * and IntelliJ's native Java syntax Lookup popup / Live Templates (`sout`, `psvm`, `fori`, parameter hints).
 *
 * When a [DsInlineCompletionProvider] session is active and `preferIdeLookupOnTab` is enabled, any
 * competing [ChooseItemAction], [NextVariableAction], or enabled [ExpandLiveTemplateByTabAction]
 * suppresses [InsertInlineCompletionAction] so `Tab` executes IDEA's native action first.
 */
class DsLookupActionPromoter : ActionPromoter {
    override fun suppress(actions: List<AnAction>, context: DataContext): List<AnAction> {
        val settings = DsSettingsService.getInstanceOrNull()?.state ?: return emptyList()
        if (!settings.preferIdeLookupOnTab) return emptyList()

        val editor = CommonDataKeys.EDITOR.getData(context) ?: return emptyList()
        if (editor.isDisposed) return emptyList()

        val topEditor = InjectedLanguageEditorUtil.getTopLevelEditor(editor)
        val session = (if (!topEditor.isDisposed) InlineCompletionSession.getOrNull(topEditor) else null)
            ?: InlineCompletionSession.getOrNull(editor)
            ?: return emptyList()
        if (session.provider !is DsInlineCompletionProvider) return emptyList()

        val insertActions = actions.filterIsInstance<InsertInlineCompletionAction>()
        if (insertActions.isEmpty()) return emptyList()

        val chooseItemActions = actions.filterIsInstance<ChooseItemAction>()
        val nextVarActions = actions.filterIsInstance<NextVariableAction>()
        val expandTemplateActions = actions.filterIsInstance<ExpandLiveTemplateByTabAction>()
        if (chooseItemActions.isEmpty() && nextVarActions.isEmpty() && expandTemplateActions.isEmpty()) {
            return emptyList()
        }

        val caret = CommonDataKeys.CARET.getData(context) ?: editor.caretModel.currentCaret
        fun isActionHandlerEnabled(action: EditorAction): Boolean {
            return try {
                action.handler.isEnabled(editor, caret, context) ||
                    (topEditor !== editor &&
                        !topEditor.isDisposed &&
                        action.handler.isEnabled(topEditor, topEditor.caretModel.currentCaret, context))
            } catch (e: ProcessCanceledException) {
                throw e
            } catch (e: CancellationException) {
                throw e
            } catch (_: Throwable) {
                false
            }
        }

        val shouldSuppress = runReadActionBlocking {
            if (editor.isDisposed) return@runReadActionBlocking false
            if (chooseItemActions.isNotEmpty() &&
                DsIdeCompletionConflictDetector.hasActiveLookupSelection(editor) &&
                chooseItemActions.any { isActionHandlerEnabled(it) }
            ) {
                return@runReadActionBlocking true
            }
            if (nextVarActions.isNotEmpty() &&
                DsIdeCompletionConflictDetector.hasActiveTemplate(editor) &&
                nextVarActions.any { isActionHandlerEnabled(it) }
            ) {
                return@runReadActionBlocking true
            }
            expandTemplateActions.any { isActionHandlerEnabled(it) }
        }

        return if (shouldSuppress) insertActions else emptyList()
    }
}
