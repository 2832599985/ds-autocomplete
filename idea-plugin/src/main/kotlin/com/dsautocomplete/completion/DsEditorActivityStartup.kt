package com.dsautocomplete.completion

import com.dsautocomplete.core.postprocess.PostProcessor
import com.dsautocomplete.settings.DsCredentialStore
import com.dsautocomplete.settings.DsProjectLifecycleService
import com.dsautocomplete.settings.DsRuntimeService
import com.dsautocomplete.settings.DsSettingsService
import com.intellij.codeInsight.inline.completion.InlineCompletion
import com.intellij.codeInsight.lookup.Lookup
import com.intellij.codeInsight.lookup.LookupEvent
import com.intellij.codeInsight.lookup.LookupListener
import com.intellij.codeInsight.lookup.LookupManagerListener
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.runReadActionBlocking
import com.intellij.openapi.editor.EditorFactory
import com.intellij.openapi.editor.event.DocumentEvent
import com.intellij.openapi.editor.event.DocumentListener
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManagerEvent
import com.intellij.openapi.fileEditor.FileEditorManagerListener
import com.intellij.openapi.project.Project
import com.intellij.openapi.startup.ProjectActivity
import com.intellij.psi.impl.source.tree.injected.InjectedLanguageEditorUtil
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Registers the single application-wide [DocumentListener] for recent-edits context tracking and
 * fallback Tab acceptance telemetry, warms up credentials asynchronously, and refreshes the status
 * bar when the active editor tab changes.
 */
class DsEditorActivityStartup : ProjectActivity {
    override suspend fun execute(project: Project) {
        val runtime = DsRuntimeService.getInstance()
        DsCredentialStore.warmUpAsync {
            runtime.notifyStatusChanged()
        }

        if (listenerInstalled.compareAndSet(false, true)) {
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
                    runtime.notifyStatusChanged()
                }
            },
        )

        connection.subscribe(
            LookupManagerListener.TOPIC,
            object : LookupManagerListener {
                override fun activeLookupChanged(oldLookup: Lookup?, newLookup: Lookup?) {
                    val lookup = newLookup ?: return
                    lookup.addLookupListener(
                        object : LookupListener {
                            override fun itemSelected(event: LookupEvent) {
                                val settings = DsSettingsService.getInstanceOrNull()?.state ?: return
                                if (!settings.enabled || !settings.preferIdeLookupOnTab) return
                                val editor = event.lookup.editor
                                val lookupProject = event.lookup.project
                                ApplicationManager.getApplication()?.invokeLater {
                                    if (lookupProject.isDisposed || editor.isDisposed) return@invokeLater
                                    val conflict = runReadActionBlocking {
                                        DsIdeCompletionConflictDetector.isIdeLookupOrTemplateActive(editor)
                                    }
                                    if (conflict) {
                                        return@invokeLater
                                    }
                                    val topEditor = InjectedLanguageEditorUtil.getTopLevelEditor(editor)
                                    val targetEditor = if (InlineCompletion.getHandlerOrNull(topEditor) != null) {
                                        topEditor
                                    } else {
                                        editor
                                    }
                                    InlineCompletion.getHandlerOrNull(targetEditor)
                                        ?.invokeEvent(DsPostLookupInlineEvent(targetEditor))
                                }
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

            if (runtime.isTransforming(uri)) {
                return
            }

            if (!event.isWholeTextReplaced && uri.isNotEmpty() && event.newLength > 0) {
                val safeOffset = event.offset.coerceIn(0, document.textLength)
                val line = if (document.lineCount > 0) document.getLineNumber(safeOffset) else 0
                runtime.recentEdits.recordEdit(uri, line, event.newFragment.toString())
            }

            val insertedRaw = event.newFragment.toString()
            if (insertedRaw.isNotEmpty() && uri.isNotEmpty()) {
                val normalized = PostProcessor.normalizeForIdeaDocument(insertedRaw)
                if (runtime.markPendingAccepted(uri, expectedText = normalized, expectedOffset = event.offset)) {
                    runtime.telemetry.bumpAccepted()
                }
            }
        }
    }

    companion object {
        private val listenerInstalled = AtomicBoolean(false)
    }
}
