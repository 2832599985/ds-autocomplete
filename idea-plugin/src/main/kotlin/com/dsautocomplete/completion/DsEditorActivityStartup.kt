package com.dsautocomplete.completion

import com.dsautocomplete.core.postprocess.PostProcessor
import com.dsautocomplete.settings.DsCredentialStore
import com.dsautocomplete.settings.DsProjectLifecycleService
import com.dsautocomplete.settings.DsRuntimeService
import com.dsautocomplete.settings.DsSettingsService
import com.dsautocomplete.settings.PendingSuggestion
import com.intellij.codeInsight.inline.completion.InlineCompletion
import com.intellij.codeInsight.lookup.Lookup
import com.intellij.codeInsight.lookup.LookupEvent
import com.intellij.codeInsight.lookup.LookupListener
import com.intellij.codeInsight.lookup.LookupManagerListener
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.application.runReadActionBlocking
import com.intellij.openapi.editor.EditorFactory
import com.intellij.openapi.editor.event.DocumentEvent
import com.intellij.openapi.editor.event.DocumentListener
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManagerEvent
import com.intellij.openapi.fileEditor.FileEditorManagerListener
import com.intellij.openapi.progress.ProcessCanceledException
import com.intellij.openapi.project.Project
import com.intellij.openapi.startup.ProjectActivity
import com.intellij.openapi.util.Condition
import com.intellij.psi.impl.source.tree.injected.InjectedLanguageEditorUtil
import java.util.concurrent.CancellationException

/**
 * Pure EDT-friendly document edit fast-path planner.
 *
 * Avoids converting large pasted [CharSequence] fragments (> 4096 / > 8192 chars) to [String] or
 * running line-ending normalization when unnecessary, and slices at most 240 chars for recent edits.
 */
object DsDocumentEditFastPath {
    const val MAX_RECENT_EDIT_CHARS = 240
    const val MAX_NORMALIZE_FRAGMENT_CHARS = 4096
    const val MAX_ACCEPTANCE_CHECK_CHARS = 8192

    data class EditDecision(
        val isNoOp: Boolean,
        val recentEditSnippet: String?,
        val acceptanceCandidate: String?,
    )

    fun evaluate(
        uri: String,
        isTransforming: Boolean,
        isWholeTextReplaced: Boolean,
        eventOffset: Int,
        newFragment: CharSequence,
        pendingSuggestion: PendingSuggestion?,
    ): EditDecision {
        val insertedLength = newFragment.length
        if (insertedLength <= 0 || isTransforming || uri.isEmpty()) {
            return EditDecision(
                isNoOp = true,
                recentEditSnippet = null,
                acceptanceCandidate = null,
            )
        }

        val recentEditSnippet = if (!isWholeTextReplaced) {
            val sliceLen = minOf(insertedLength, MAX_RECENT_EDIT_CHARS)
            newFragment.subSequence(0, sliceLen).toString()
        } else {
            null
        }

        val acceptanceCandidate = if (shouldCheckAcceptance(uri, eventOffset, insertedLength, pendingSuggestion)) {
            val rawFragment = if (recentEditSnippet != null && insertedLength <= MAX_RECENT_EDIT_CHARS) {
                recentEditSnippet
            } else {
                newFragment.toString()
            }
            if (containsCarriageReturn(rawFragment)) {
                PostProcessor.normalizeForIdeaDocument(rawFragment)
            } else {
                rawFragment
            }
        } else {
            null
        }

        return EditDecision(
            isNoOp = false,
            recentEditSnippet = recentEditSnippet,
            acceptanceCandidate = acceptanceCandidate,
        )
    }

    private fun shouldCheckAcceptance(
        uri: String,
        eventOffset: Int,
        insertedLength: Int,
        pendingSuggestion: PendingSuggestion?,
    ): Boolean {
        if (pendingSuggestion == null) return false
        if (insertedLength > MAX_ACCEPTANCE_CHECK_CHARS) return false
        if (pendingSuggestion.uri != uri || pendingSuggestion.anchorOffset != eventOffset) return false
        if (insertedLength > MAX_NORMALIZE_FRAGMENT_CHARS) {
            val expectedLen = pendingSuggestion.text.length
            return insertedLength in (expectedLen / 2)..(expectedLen * 2)
        }
        return true
    }

    private fun containsCarriageReturn(text: CharSequence): Boolean {
        for (i in 0 until text.length) {
            if (text[i] == '\r') return true
        }
        return false
    }
}

/**
 * Registers the single application-wide [DocumentListener] for recent-edits context tracking and
 * fallback Tab acceptance telemetry, warms up credentials asynchronously, and refreshes the status
 * bar when the active editor tab changes.
 */
class DsEditorActivityStartup : ProjectActivity {
    override suspend fun execute(project: Project) {
        if (project.isDisposed) return
        val runtime = DsRuntimeService.getInstance()
        DsCredentialStore.warmUpAsync {
            if (project.isDisposed) return@warmUpAsync
            runtime.notifyStatusChanged()
            val settings = DsSettingsService.getInstanceOrNull()?.state
            if (settings != null && settings.enabled) {
                val apiKey = DsCredentialStore.resolveApiKeySafe(settings.apiKeyFallback.orEmpty())
                if (apiKey.isNotEmpty()) {
                    runtime.warmUpTransportAsync(settings.effectiveApiBase(), apiKey)
                }
            }
        }

        if (project.isDisposed) return
        if (runtime.tryMarkDocumentListenerInstalled()) {
            EditorFactory.getInstance().eventMulticaster.addDocumentListener(
                DsDocumentTrackingListener(runtime),
                runtime,
            )
        }

        val projectDisposable = DsProjectLifecycleService.getInstance(project)
        val connection = project.messageBus.connect(projectDisposable)
        connection.subscribe(
            FileEditorManagerListener.FILE_EDITOR_MANAGER,
            object : FileEditorManagerListener {
                override fun selectionChanged(event: FileEditorManagerEvent) {
                    if (project.isDisposed || event.manager.project.isDisposed) return
                    runtime.notifyStatusChanged()
                }
            },
        )

        connection.subscribe(
            LookupManagerListener.TOPIC,
            object : LookupManagerListener {
                override fun activeLookupChanged(oldLookup: Lookup?, newLookup: Lookup?) {
                    if (project.isDisposed) return
                    val lookup = newLookup ?: return
                    val lookupProject = lookup.project
                    if (lookupProject.isDisposed || lookup.editor.isDisposed) return
                    lookup.addLookupListener(
                        object : LookupListener {
                            override fun lookupCanceled(event: LookupEvent) {
                                lookup.removeLookupListener(this)
                            }

                            override fun itemSelected(event: LookupEvent) {
                                lookup.removeLookupListener(this)
                                if (project.isDisposed || lookupProject.isDisposed) return
                                val settings = DsSettingsService.getInstanceOrNull()?.state ?: return
                                if (!settings.enabled || !settings.preferIdeLookupOnTab) return
                                val editor = event.lookup.editor
                                if (editor.isDisposed) return
                                val app = ApplicationManager.getApplication() ?: return
                                app.invokeLater(
                                    {
                                        if (project.isDisposed || lookupProject.isDisposed || editor.isDisposed) {
                                            return@invokeLater
                                        }
                                        val skipPostLookup = runReadActionBlocking {
                                            if (project.isDisposed ||
                                                lookupProject.isDisposed ||
                                                editor.isDisposed ||
                                                editor.isViewer ||
                                                !editor.document.isWritable
                                            ) {
                                                return@runReadActionBlocking true
                                            }
                                            if (DsIdeCompletionConflictDetector.isIdeLookupOrTemplateActive(editor)) {
                                                return@runReadActionBlocking true
                                            }
                                            val doc = editor.document
                                            val chars = doc.charsSequence
                                            val offset = editor.caretModel.offset.coerceIn(0, chars.length)
                                            val line = if (doc.lineCount > 0) doc.getLineNumber(offset) else 0
                                            val lineStart = if (doc.lineCount > 0) doc.getLineStartOffset(line) else 0
                                            val lineEnd = if (doc.lineCount > 0) doc.getLineEndOffset(line) else chars.length
                                            val afterCaretBlank = chars.subSequence(offset, lineEnd).isBlank()
                                            val beforeCaret = chars.subSequence(lineStart, offset).toString().trimEnd()
                                            afterCaretBlank && (beforeCaret.endsWith(";") || beforeCaret.endsWith("}"))
                                        }
                                        if (skipPostLookup || project.isDisposed || lookupProject.isDisposed || editor.isDisposed) {
                                            return@invokeLater
                                        }
                                        val topEditor = InjectedLanguageEditorUtil.getTopLevelEditor(editor)
                                        if (topEditor.isDisposed) return@invokeLater
                                        val targetEditor = if (InlineCompletion.getHandlerOrNull(topEditor) != null) {
                                            topEditor
                                        } else {
                                            editor
                                        }
                                        if (targetEditor.isDisposed) return@invokeLater
                                        InlineCompletion.getHandlerOrNull(targetEditor)
                                            ?.invokeEvent(DsPostLookupInlineEvent(targetEditor))
                                    },
                                    ModalityState.defaultModalityState(),
                                    Condition<Any?> { project.isDisposed || lookupProject.isDisposed || editor.isDisposed },
                                )
                            }
                        },
                    )
                }
            },
        )
    }

    private class DsDocumentTrackingListener(
        private val runtime: DsRuntimeService,
    ) : DocumentListener {
        override fun documentChanged(event: DocumentEvent) {
            val document = event.document
            if (!document.isWritable) {
                return
            }
            val virtualFile = FileDocumentManager.getInstance().getFile(document)
            val uri = virtualFile?.url ?: ""
            val decision = DsDocumentEditFastPath.evaluate(
                uri = uri,
                isTransforming = runtime.isTransforming(uri),
                isWholeTextReplaced = event.isWholeTextReplaced,
                eventOffset = event.offset,
                newFragment = event.newFragment,
                pendingSuggestion = runtime.getLastSuggestion(),
            )
            if (decision.isNoOp) {
                return
            }

            if (decision.recentEditSnippet != null) {
                val safeOffset = event.offset.coerceIn(0, document.textLength)
                val line = if (document.lineCount > 0) document.getLineNumber(safeOffset) else 0
                runtime.recentEdits.recordEdit(uri, line, decision.recentEditSnippet)
            }

            if (decision.acceptanceCandidate != null &&
                runtime.markPendingAccepted(
                    uri,
                    expectedText = decision.acceptanceCandidate,
                    expectedOffset = event.offset,
                )
            ) {
                runtime.telemetry.bumpAccepted()
            }
        }
    }
}
