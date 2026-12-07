package com.dsautocomplete.completion

import com.dsautocomplete.actions.DsAcceptNesTabAction
import com.dsautocomplete.actions.DsDismissNesEscapeAction
import com.dsautocomplete.settings.DsSettingsService
import com.intellij.codeInsight.hint.ParameterInfoControllerBase
import com.intellij.codeInsight.hint.actions.NextParameterAction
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
 * Custom inline-completion trigger emitted right after the user accepts a native IDE Lookup item
 * or partial word, allowing DeepSeek to seamlessly continue completing the remainder of the statement.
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
 * Detects whether IntelliJ IDEA's own code-completion Lookup popup, Live Template session, or
 * Parameter Info hint is currently active in [editor] (or its top-level host editor).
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

    /**
     * Checks whether IDEA currently displays a visible Parameter Info popup for [editor] (or its
     * top-level host editor), rethrowing cancellation exceptions and failing closed on unavailability.
     */
    fun hasActiveParameterInfo(editor: Editor): Boolean {
        if (editor.isDisposed) return false
        return try {
            if (ParameterInfoControllerBase.existsWithVisibleHintForEditor(editor, true)) {
                return true
            }
            val topEditor = InjectedLanguageEditorUtil.getTopLevelEditor(editor)
            topEditor !== editor &&
                !topEditor.isDisposed &&
                ParameterInfoControllerBase.existsWithVisibleHintForEditor(topEditor, true)
        } catch (e: ProcessCanceledException) {
            throw e
        } catch (e: CancellationException) {
            throw e
        } catch (_: Throwable) {
            false
        }
    }

    fun isIdeLookupOrTemplateActive(editor: Editor): Boolean =
        hasActiveLookupSelection(editor) || hasActiveTemplate(editor)
}

/**
 * Coordinates `Tab` and `Esc` priority cleanly across:
 * 1. IntelliJ's native Lookup popup, Live Templates (`sout`, `psvm`, `fori`), `FinishTemplateAction`, and visible Parameter Info (`NextParameterAction`)
 * 2. Active in-place [DsNesService] Red/Green Diff / Tab-to-Jump / Cross-File Portal (`DsAcceptNesTabAction` / `DsDismissNesEscapeAction`)
 * 3. Native [InsertInlineCompletionAction] ghost-text acceptance
 */
class DsLookupActionPromoter : ActionPromoter {
    override fun promote(actions: List<AnAction>, context: DataContext): List<AnAction> {
        val editor = CommonDataKeys.EDITOR.getData(context) ?: return emptyList()
        if (editor.isDisposed || !DsNesService.hasActiveNesForEditor(editor)) return emptyList()

        val nesTab = actions.filterIsInstance<DsAcceptNesTabAction>()
        val nesEsc = actions.filterIsInstance<DsDismissNesEscapeAction>()
        if (nesTab.isEmpty() && nesEsc.isEmpty()) return emptyList()

        val stateCheck = runReadActionBlocking {
            if (editor.isDisposed) return@runReadActionBlocking -1
            if (editor.caretModel.caretCount > 1) return@runReadActionBlocking -1
            if (DsIdeCompletionConflictDetector.isIdeLookupOrTemplateActive(editor)) return@runReadActionBlocking -1
            if (nesTab.isNotEmpty() &&
                actions.any { it is NextParameterAction } &&
                DsIdeCompletionConflictDetector.hasActiveParameterInfo(editor)
            ) {
                return@runReadActionBlocking -1
            }
            val sel = editor.selectionModel
            val isMultiLineSel = if (sel.hasSelection()) {
                val doc = editor.document
                val l1 = doc.getLineNumber(sel.selectionStart.coerceIn(0, doc.textLength))
                val l2 = doc.getLineNumber(sel.selectionEnd.coerceIn(0, doc.textLength))
                l1 != l2
            } else {
                false
            }
            if (isMultiLineSel) 1 else 0
        }
        if (stateCheck < 0) return emptyList()
        if (stateCheck == 1) {
            if (nesTab.isNotEmpty()) {
                DsNesService.clearActiveNes()
                return emptyList()
            }
            return nesEsc
        }

        return nesTab + nesEsc
    }

    override fun suppress(actions: List<AnAction>, context: DataContext): List<AnAction> {
        val settings = DsSettingsService.getInstanceOrNull()?.state ?: return emptyList()
        val editor = CommonDataKeys.EDITOR.getData(context) ?: return emptyList()
        if (editor.isDisposed) return emptyList()

        val nesTabActions = actions.filterIsInstance<DsAcceptNesTabAction>()
        val topEditor = InjectedLanguageEditorUtil.getTopLevelEditor(editor)
        val session = (if (!topEditor.isDisposed) InlineCompletionSession.getOrNull(topEditor) else null)
            ?: InlineCompletionSession.getOrNull(editor)
        val insertActions = if (settings.preferIdeLookupOnTab && session?.provider is DsInlineCompletionProvider) {
            actions.filterIsInstance<InsertInlineCompletionAction>()
        } else {
            emptyList()
        }

        if (insertActions.isEmpty() && nesTabActions.isEmpty()) return emptyList()

        val chooseItemActions = actions.filterIsInstance<ChooseItemAction>()
        val nextVarActions = actions.filterIsInstance<NextVariableAction>()
        val expandTemplateActions = actions.filterIsInstance<ExpandLiveTemplateByTabAction>()
        val nextParameterActions = actions.filterIsInstance<NextParameterAction>()
        val finishTemplateActions = actions.filterIsInstance<EditorAction>().filter {
            it.javaClass.simpleName == FINISH_TEMPLATE_ACTION_SIMPLE_NAME
        }
        if (chooseItemActions.isEmpty() &&
            nextVarActions.isEmpty() &&
            expandTemplateActions.isEmpty() &&
            nextParameterActions.isEmpty() &&
            finishTemplateActions.isEmpty()
        ) {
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
            val hasActiveLookup = chooseItemActions.isNotEmpty() &&
                DsIdeCompletionConflictDetector.hasActiveLookupSelection(editor)
            val hasEnabledChooseItem = hasActiveLookup && chooseItemActions.any { isActionHandlerEnabled(it) }
            val hasActiveTemplate = (nextVarActions.isNotEmpty() || finishTemplateActions.isNotEmpty()) &&
                DsIdeCompletionConflictDetector.hasActiveTemplate(editor)
            val hasEnabledNextVar = hasActiveTemplate && nextVarActions.any { isActionHandlerEnabled(it) }
            val hasEnabledExpandTemplate = expandTemplateActions.any { isActionHandlerEnabled(it) }
            val hasEnabledFinishTemplate = hasActiveTemplate && finishTemplateActions.any { isActionHandlerEnabled(it) }
            val hasEnabledNextParameter = nextParameterActions.isNotEmpty() &&
                DsIdeCompletionConflictDetector.hasActiveParameterInfo(editor) &&
                nextParameterActions.any { isActionHandlerEnabled(it) }

            shouldSuppressInlineInsert(
                preferIdeLookupOnTab = settings.preferIdeLookupOnTab,
                hasInsertAction = true,
                hasActiveLookup = hasActiveLookup,
                hasEnabledChooseItem = hasEnabledChooseItem,
                hasActiveTemplate = hasActiveTemplate,
                hasEnabledNextVar = hasEnabledNextVar,
                hasEnabledExpandTemplate = hasEnabledExpandTemplate,
                hasEnabledFinishTemplate = hasEnabledFinishTemplate,
                hasEnabledNextParameter = hasEnabledNextParameter,
            )
        }

        return if (shouldSuppress) (insertActions + nesTabActions) else emptyList()
    }

    companion object {
        private const val FINISH_TEMPLATE_ACTION_SIMPLE_NAME = "FinishTemplateAction"

        @JvmStatic
        fun shouldSuppressInlineInsert(
            preferIdeLookupOnTab: Boolean,
            hasInsertAction: Boolean,
            hasActiveLookup: Boolean,
            hasEnabledChooseItem: Boolean,
            hasActiveTemplate: Boolean,
            hasEnabledNextVar: Boolean,
            hasEnabledExpandTemplate: Boolean,
            hasEnabledFinishTemplate: Boolean,
            hasEnabledNextParameter: Boolean = false,
        ): Boolean {
            if (!preferIdeLookupOnTab || !hasInsertAction) return false
            if (hasActiveLookup && hasEnabledChooseItem) return true
            if (hasActiveTemplate && hasEnabledNextVar) return true
            return hasEnabledExpandTemplate || hasEnabledFinishTemplate || hasEnabledNextParameter
        }
    }
}
