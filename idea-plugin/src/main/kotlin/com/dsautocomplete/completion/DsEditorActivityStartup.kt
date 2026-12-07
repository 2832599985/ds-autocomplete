package com.dsautocomplete.completion

import com.dsautocomplete.core.postprocess.PostProcessor
import com.dsautocomplete.settings.DsCredentialStore
import com.dsautocomplete.settings.DsRuntimeService
import com.intellij.openapi.editor.EditorFactory
import com.intellij.openapi.editor.event.DocumentEvent
import com.intellij.openapi.editor.event.DocumentListener
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManagerEvent
import com.intellij.openapi.fileEditor.FileEditorManagerListener
import com.intellij.openapi.project.Project
import com.intellij.openapi.startup.ProjectActivity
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

        project.messageBus.simpleConnect().subscribe(
            FileEditorManagerListener.FILE_EDITOR_MANAGER,
            object : FileEditorManagerListener {
                override fun selectionChanged(event: FileEditorManagerEvent) {
                    runtime.notifyStatusChanged()
                }
            },
        )
    }

    private class DsDocumentTrackingListener(
        private val runtime: DsRuntimeService,
    ) : DocumentListener {
        override fun documentChanged(event: DocumentEvent) {
            val document = event.document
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
