package com.dsautocomplete.completion

import com.dsautocomplete.core.postprocess.PostProcessor
import com.dsautocomplete.core.privacy.DsIgnoreFilter
import com.dsautocomplete.settings.DsCredentialStore
import com.dsautocomplete.settings.DsEditorSupport
import com.dsautocomplete.settings.DsProjectLifecycleService
import com.dsautocomplete.settings.DsRuntimeService
import com.dsautocomplete.settings.DsSettingsService
import com.intellij.codeInsight.daemon.DaemonCodeAnalyzer
import com.intellij.codeInsight.inline.completion.InlineCompletion
import com.intellij.codeInsight.inline.completion.InlineCompletionEventAdapter
import com.intellij.codeInsight.inline.completion.InlineCompletionEventType
import com.intellij.codeInsight.inline.completion.InlineCompletionHandler
import com.intellij.codeInsight.inline.completion.InlineCompletionInstallListener
import com.intellij.codeInsight.inline.completion.logs.InlineCompletionUsageTracker
import com.intellij.openapi.wm.IdeFocusManager
import com.intellij.codeInsight.lookup.Lookup
import com.intellij.codeInsight.lookup.LookupEvent
import com.intellij.codeInsight.lookup.LookupListener
import com.intellij.codeInsight.lookup.LookupManagerListener
import com.intellij.execution.ExecutionListener
import com.intellij.execution.ExecutionManager
import com.intellij.execution.process.ProcessEvent
import com.intellij.execution.process.ProcessHandler
import com.intellij.execution.process.ProcessListener
import com.intellij.execution.process.ProcessOutputTypes
import com.intellij.execution.runners.ExecutionEnvironment
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.util.Key
import com.intellij.openapi.application.runReadActionBlocking
import com.intellij.openapi.command.undo.UndoManager
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.editor.EditorFactory
import com.intellij.openapi.editor.EditorKind
import com.intellij.openapi.editor.event.CaretEvent
import com.intellij.openapi.editor.event.CaretListener
import com.intellij.openapi.editor.event.DocumentEvent
import com.intellij.openapi.editor.event.DocumentListener
import com.intellij.openapi.editor.event.EditorFactoryEvent
import com.intellij.openapi.editor.event.EditorFactoryListener
import com.intellij.openapi.editor.event.VisibleAreaListener
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditor
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.FileEditorManagerEvent
import com.intellij.openapi.fileEditor.FileEditorManagerListener
import com.intellij.openapi.fileEditor.TextEditor
import com.intellij.openapi.project.Project
import com.intellij.openapi.project.ProjectManager
import com.intellij.openapi.startup.ProjectActivity
import com.intellij.openapi.util.TextRange
import com.intellij.psi.impl.source.tree.injected.InjectedLanguageEditorUtil
import com.intellij.util.concurrency.AppExecutorUtil
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Registers application-wide document/undo/escape/viewport listeners, warms up credentials,
 * coordinates post-lookup inline triggers, and schedules background Auto-NES predictions.
 */
class DsEditorActivityStartup : ProjectActivity {
    override suspend fun execute(project: Project) {
        val runtime = DsRuntimeService.getInstance()
        DsCredentialStore.warmUpAsync {
            runtime.notifyStatusChanged()
            val settings = DsSettingsService.getInstanceOrNull()?.state
            if (settings != null && settings.enabled) {
                val apiKey = DsCredentialStore.resolveApiKeySafe(settings.apiKeyFallback.orEmpty())
                if (apiKey.isNotEmpty()) {
                    runtime.warmUpTransportAsync(settings.effectiveApiBase(), apiKey)
                }
            }
        }

        if (listenerInstalled.compareAndSet(false, true)) {
            val factory = EditorFactory.getInstance()
            factory.eventMulticaster.addDocumentListener(
                DsDocumentTrackingListener(runtime),
                runtime,
            )
            factory.eventMulticaster.addCaretListener(
                DsCaretDiagnosticListener(runtime),
                runtime,
            )
            factory.addEditorFactoryListener(
                object : EditorFactoryListener {
                    override fun editorCreated(event: EditorFactoryEvent) {
                        installViewportListener(event.editor, runtime)
                    }
                },
                runtime,
            )
            for (existingEditor in factory.allEditors) {
                installViewportListener(existingEditor, runtime)
                InlineCompletion.getHandlerOrNull(existingEditor)?.let { handler ->
                    attachEscapeRejectionListener(existingEditor, handler, runtime)
                }
            }
            ApplicationManager.getApplication()?.messageBus?.connect(runtime)?.subscribe(
                InlineCompletionInstallListener.TOPIC,
                object : InlineCompletionInstallListener {
                    override fun handlerInstalled(editor: Editor, handler: InlineCompletionHandler) {
                        attachEscapeRejectionListener(editor, handler, runtime)
                    }
                },
            )
        }

        val projectDisposable = DsProjectLifecycleService.getInstance(project)
        val connection = project.messageBus.connect(projectDisposable)
        connection.subscribe(
            FileEditorManagerListener.FILE_EDITOR_MANAGER,
            object : FileEditorManagerListener {
                override fun selectionChanged(event: FileEditorManagerEvent) {
                    runtime.notifyStatusChanged()
                    FileEditorManager.getInstance(project).selectedTextEditor?.let { ed ->
                        recordEditorViewport(ed, runtime)
                    }
                }
            },
        )

        connection.subscribe(
            DaemonCodeAnalyzer.DAEMON_EVENT_TOPIC,
            object : DaemonCodeAnalyzer.DaemonListener {
                override fun daemonFinished(fileEditors: Collection<FileEditor>) {
                    handleDaemonFinishedForProject(project, runtime, fileEditors)
                }

                override fun daemonFinished() {
                    handleDaemonFinishedForProject(project, runtime, null)
                }
            },
        )

        connection.subscribe(
            ExecutionManager.EXECUTION_TOPIC,
            object : ExecutionListener {
                override fun processStarted(
                    executorId: String,
                    env: ExecutionEnvironment,
                    handler: ProcessHandler,
                ) {
                    val tailBuffer = StringBuilder()
                    val bufLock = Any()
                    handler.addProcessListener(
                        object : ProcessListener {
                            override fun onTextAvailable(event: ProcessEvent, outputType: Key<*>) {
                                val settings = DsSettingsService.getInstanceOrNull()?.state ?: return
                                if (!settings.contextIncludeTerminalErrors) return
                                if (outputType === ProcessOutputTypes.SYSTEM) return
                                val chunk = event.text ?: return
                                if (chunk.isEmpty()) return
                                synchronized(bufLock) {
                                    tailBuffer.append(chunk)
                                    if (tailBuffer.length > 2000) {
                                        tailBuffer.delete(0, tailBuffer.length - 1400)
                                    }
                                }
                            }

                            override fun processTerminated(event: ProcessEvent) {
                                if (event.exitCode == 0) return
                                val settings = DsSettingsService.getInstanceOrNull()?.state ?: return
                                if (!settings.contextIncludeTerminalErrors) return
                                val captured = synchronized(bufLock) { tailBuffer.toString().trim() }
                                if (captured.isNotEmpty()) {
                                    runtime.recordTerminalError(captured)
                                }
                            }
                        },
                        projectDisposable,
                    )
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
                                if (!settings.enabled || runtime.isSnoozed() || !settings.preferIdeLookupOnTab) return
                                val editor = event.lookup.editor
                                val lookupProject = event.lookup.project
                                ApplicationManager.getApplication()?.invokeLater {
                                    if (lookupProject.isDisposed || editor.isDisposed) return@invokeLater
                                    val skipPostLookup = runReadActionBlocking {
                                        if (editor.isDisposed || editor.isViewer || !editor.document.isWritable || editor.isOneLineMode) {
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
                                    if (skipPostLookup) {
                                        return@invokeLater
                                    }
                                    val topEditor = InjectedLanguageEditorUtil.getTopLevelEditor(editor)
                                    if (topEditor.isDisposed) return@invokeLater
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

    private fun attachEscapeRejectionListener(
        editor: Editor,
        handler: InlineCompletionHandler,
        runtime: DsRuntimeService,
    ) {
        try {
            handler.addEventListener(
                object : InlineCompletionEventAdapter {
                    override fun onHide(event: InlineCompletionEventType.Hide) {
                        if (event.finishType != InlineCompletionUsageTracker.ShownEvents.FinishType.ESCAPE_PRESSED) {
                            return
                        }
                        if (editor.isDisposed) return
                        val uri = DsEditorSupport.resolveUri(DsEditorSupport.resolveFile(editor))
                        val pending = runtime.getLastSuggestion()
                        if (uri.isNotEmpty() && pending != null && pending.uri == uri) {
                            runtime.silenceGate.recordRejection(
                                uri = uri,
                                line = pending.line,
                                linePrefix = pending.linePrefix,
                                suggestionText = pending.text,
                                reason = "escape",
                            )
                            runtime.clearLastSuggestionIfUri(uri)
                        }
                    }
                },
            )
        } catch (_: Throwable) {
        }
    }

    private fun installViewportListener(editor: Editor, runtime: DsRuntimeService) {
        if (editor.isDisposed || editor.isOneLineMode) return
        if (editor.editorKind != EditorKind.MAIN_EDITOR && editor.editorKind != EditorKind.UNTYPED) return
        val debounceRef = AtomicReference<ScheduledFuture<*>?>(null)
        editor.scrollingModel.addVisibleAreaListener(
            VisibleAreaListener {
                if (editor.isDisposed) return@VisibleAreaListener
                debounceRef.getAndSet(null)?.cancel(false)
                try {
                    val f = AppExecutorUtil.getAppScheduledExecutorService().schedule(
                        {
                            ApplicationManager.getApplication()?.invokeLater {
                                if (!editor.isDisposed) recordEditorViewport(editor, runtime)
                            }
                        },
                        450L,
                        TimeUnit.MILLISECONDS,
                    )
                    debounceRef.set(f)
                } catch (_: Throwable) {
                }
            },
            runtime,
        )
    }

    private fun recordEditorViewport(editor: Editor, runtime: DsRuntimeService) {
        if (editor.isDisposed || editor.isOneLineMode) return
        val project = editor.project
        val vf = DsEditorSupport.resolveFile(editor) ?: return
        if (DsEditorSupport.isSensitiveOrIgnored(project, vf)) return
        val doc = editor.document
        if (doc.lineCount < 2) return
        val visArea = editor.scrollingModel.visibleArea
        val topLine = if (visArea.height > 0) {
            editor.xyToLogicalPosition(java.awt.Point(0, visArea.y)).line.coerceIn(0, doc.lineCount - 1)
        } else {
            0
        }
        val bottomLine = if (visArea.height > 0) {
            editor.xyToLogicalPosition(java.awt.Point(0, visArea.y + visArea.height)).line.coerceIn(topLine, doc.lineCount - 1)
        } else {
            minOf(doc.lineCount - 1, 24)
        }
        val mid = (topLine + bottomLine) / 2
        val startLine = (mid - 12).coerceAtLeast(0)
        val endLine = (startLine + 24).coerceAtMost(doc.lineCount - 1)
        val startOff = doc.getLineStartOffset(startLine)
        val endOff = doc.getLineEndOffset(endLine)
        val snippet = doc.getText(TextRange(startOff, endOff))
        if (snippet.lineSequence().any { DsIgnoreFilter.isMinifiedLine(it) }) return
        runtime.recentViewports.recordViewport(
            uri = vf.url,
            fileName = vf.name,
            languageId = DsEditorSupport.resolveLanguageId(null, vf),
            startLine = startLine,
            endLine = endLine,
            snippetText = snippet,
        )
    }

    private class DsDocumentTrackingListener(
        private val runtime: DsRuntimeService,
    ) : DocumentListener {
        override fun documentChanged(event: DocumentEvent) {
            val document = event.document
            if (!document.isWritable || event.isWholeTextReplaced) {
                return
            }
            val virtualFile = FileDocumentManager.getInstance().getFile(document)
            val uri = virtualFile?.url.orEmpty()
            val fileName = virtualFile?.name.orEmpty()
            if (uri.isEmpty() || runtime.isTransforming(uri)) {
                return
            }
            if (DsIgnoreFilter.isBuiltinSensitiveOrNoise(uri, fileName)) {
                return
            }

            val safeOffset = event.offset.coerceIn(0, document.textLength)
            val line = if (document.lineCount > 0) document.getLineNumber(safeOffset) else 0
            val lineStart = if (document.lineCount > 0) document.getLineStartOffset(line) else 0
            val lineEnd = if (document.lineCount > 0) document.getLineEndOffset(line) else document.textLength
            val currentLineText = document.getText(TextRange(lineStart, lineEnd))
            val linePrefix = document.getText(TextRange(lineStart, safeOffset))

            // Detect Ctrl+Z Undo -> 12s blacklist & 3s undoneAfterAccept counter!
            val isUndo = try {
                ProjectManager.getInstanceIfCreated()?.openProjects?.any { p ->
                    !p.isDisposed && UndoManager.getInstance(p).isUndoInProgress
                } == true
            } catch (_: Throwable) {
                false
            }
            if (isUndo) {
                runtime.silenceGate.handleUndo(uri, line, linePrefix)
                runtime.clearLastSuggestionIfUri(uri)
                DsNesService.clearActiveNes(cancelScheduledTimer = true)
                return
            }

            val oldRaw = event.oldFragment.toString()
            val insertedRaw = event.newFragment.toString()
            if (oldRaw.isEmpty() && insertedRaw.isEmpty()) {
                return
            }

            // Direct user edit immediately dismisses stale NES / Portal inlays so Tab is never hijacked
            if (DsNesService.getActiveSession() != null) {
                DsNesService.clearActiveNes()
            }

            val isPureDelete = insertedRaw.isBlank() && oldRaw.isNotBlank()
            val newForRecord = if (isPureDelete) "" else currentLineText.ifBlank { insertedRaw }
            runtime.recentEdits.recordStructuredEdit(
                uri = uri,
                fileName = fileName,
                line = line,
                oldText = oldRaw,
                newText = newForRecord,
                isDelete = isPureDelete,
                source = "user",
            )

            if (insertedRaw.isNotEmpty()) {
                val normalized = PostProcessor.normalizeForIdeaDocument(insertedRaw)
                if (runtime.markPendingAccepted(uri, expectedText = normalized, expectedOffset = event.offset)) {
                    runtime.silenceGate.recordAccepted(uri, line, linePrefix, normalized, isPartial = false)
                }
            }

            // Schedule low-frequency Auto-NES after meaningful structural edits (deletion, replacement, or newline)
            if (isPureDelete || oldRaw.isNotBlank() || '\n' in insertedRaw) {
                val activeEditor = resolveActiveEditorForDocument(document)
                if (activeEditor != null && !DsNesService.hasActiveNesForEditor(activeEditor)) {
                    DsNesService.scheduleAutoNes(activeEditor, triggerSource = "edit_pause", delayMs = 460L)
                }
            }
        }
    }

    private class DsCaretDiagnosticListener(
        private val runtime: DsRuntimeService,
    ) : CaretListener {
        override fun caretPositionChanged(event: CaretEvent) {
            val editor = event.editor
            val settings = DsSettingsService.getInstanceOrNull()?.state ?: return
            if (!settings.enabled || !settings.cursorPrediction || runtime.isSnoozed()) return
            if (editor.isDisposed || editor.isViewer || !editor.document.isWritable || editor.isOneLineMode) return
            if (editor.editorKind != EditorKind.MAIN_EDITOR && editor.editorKind != EditorKind.UNTYPED) return
            if (editor.caretModel.caretCount > 1 || editor.selectionModel.hasSelection()) return
            if (DsNesService.hasActiveNesForEditor(editor)) return
            if (DsNesService.isInlineGhostDisplaying(editor)) return

            val project = resolveProjectForEditor(editor) ?: return
            if (isBackgroundProjectWindow(project)) return
            if (FileEditorManager.getInstance(project).selectedTextEditor !== editor) return
            val vf = DsEditorSupport.resolveFile(editor)
            if (DsEditorSupport.isSensitiveOrIgnored(project, vf)) return
            val uri = DsEditorSupport.resolveUri(vf)
            if (uri.isEmpty() || runtime.isTransforming(uri)) return
            val langId = DsEditorSupport.resolveLanguageId(null, vf)
            if (langId.isNotEmpty() && settings.isLanguageDisabled(langId)) return

            val latestEditTs = runtime.recentEdits.getAllRecent()
                .filter { edit -> !DsIgnoreFilter.isSensitiveOrIgnored(project.basePath, edit.uri) }
                .maxOfOrNull { it.ts }
                ?: return

            val doc = editor.document
            if (doc.lineCount <= 0) return
            val caretOffset = event.caret.offset.coerceIn(0, doc.textLength)
            val caretLine = doc.getLineNumber(caretOffset)
            if (DsNesService.hasDiagnosticNearLine(project, doc, caretLine, radiusLines = 1, errorsOnly = false)) {
                val now = System.currentTimeMillis()
                val probeKey = "$uri|$caretLine|${doc.modificationStamp}|$latestEditTs"
                val prev = lastCaretDiagProbeRef.get()
                if (prev != null && prev.first == probeKey && now - prev.second < 3500L) {
                    return
                }
                lastCaretDiagProbeRef.set(probeKey to now)
                DsNesService.scheduleAutoNes(editor, triggerSource = "caret_diagnostic", delayMs = 420L)
            }
        }
    }

    private fun handleDaemonFinishedForProject(
        project: Project,
        runtime: DsRuntimeService,
        fileEditors: Collection<FileEditor>?,
    ) {
        if (project.isDisposed) return
        lastCaretDiagProbeRef.set(null)
        val settings = DsSettingsService.getInstanceOrNull()?.state ?: return
        if (!settings.enabled || !settings.cursorPrediction || runtime.isSnoozed()) return
        if (isBackgroundProjectWindow(project)) return

        val activeEditor = FileEditorManager.getInstance(project).selectedTextEditor ?: return
        if (fileEditors != null &&
            fileEditors.isNotEmpty() &&
            fileEditors.none { (it as? TextEditor)?.editor === activeEditor }
        ) {
            return
        }
        if (activeEditor.isDisposed ||
            activeEditor.isViewer ||
            !activeEditor.document.isWritable ||
            activeEditor.isOneLineMode
        ) {
            return
        }
        if (activeEditor.editorKind != EditorKind.MAIN_EDITOR && activeEditor.editorKind != EditorKind.UNTYPED) {
            return
        }
        if (activeEditor.caretModel.caretCount > 1 || DsNesService.hasActiveNesForEditor(activeEditor)) {
            return
        }
        if (DsNesService.isInlineGhostDisplaying(activeEditor)) {
            return
        }

        val vf = DsEditorSupport.resolveFile(activeEditor)
        if (DsEditorSupport.isSensitiveOrIgnored(project, vf)) return
        val uri = DsEditorSupport.resolveUri(vf)
        if (uri.isEmpty() || runtime.isTransforming(uri)) return
        val langId = DsEditorSupport.resolveLanguageId(null, vf)
        if (langId.isNotEmpty() && settings.isLanguageDisabled(langId)) return

        val hasFreshEdits = runtime.recentEdits.getAllRecent().any { edit ->
            !DsIgnoreFilter.isSensitiveOrIgnored(project.basePath, edit.uri)
        }
        if (!hasFreshEdits) return

        if (DsNesService.hasDocumentErrorDiagnostic(project, activeEditor.document)) {
            DsNesService.scheduleAutoNes(activeEditor, triggerSource = "diagnostic_error", delayMs = 420L)
        }
    }

    companion object {
        private val listenerInstalled = AtomicBoolean(false)
        private val lastCaretDiagProbeRef = AtomicReference<Pair<String, Long>?>(null)

        internal fun <P> isProjectOvershadowedByFocusedProject(
            targetProject: P,
            lastFocusedProject: P?,
            isProjectDisposed: (P) -> Boolean,
        ): Boolean {
            if (lastFocusedProject == null || isProjectDisposed(lastFocusedProject)) return false
            return lastFocusedProject != targetProject
        }

        internal fun resolveLastFocusedProject(): Project? {
            return try {
                IdeFocusManager.getGlobalInstance().lastFocusedFrame?.project?.takeIf { !it.isDisposed }
            } catch (_: Throwable) {
                null
            }
        }

        internal fun isBackgroundProjectWindow(project: Project): Boolean {
            val focusedProj = resolveLastFocusedProject() ?: return false
            return isProjectOvershadowedByFocusedProject(
                targetProject = project,
                lastFocusedProject = focusedProj,
                isProjectDisposed = { it.isDisposed },
            )
        }

        internal fun resolveProjectForEditor(editor: Editor): Project? {
            editor.project?.takeIf { !it.isDisposed }?.let { return it }
            val projects = ProjectManager.getInstanceIfCreated()?.openProjects ?: return null
            val preferred = resolveLastFocusedProject()
            if (preferred != null && !preferred.isDisposed &&
                FileEditorManager.getInstance(preferred).selectedTextEditor === editor
            ) {
                return preferred
            }
            return projects.firstOrNull { p ->
                !p.isDisposed && FileEditorManager.getInstance(p).selectedTextEditor === editor
            }
        }

        internal fun <P, E> findMatchingSelectedEditor(
            openProjects: Iterable<P>,
            isProjectDisposed: (P) -> Boolean,
            selectedEditorOf: (P) -> E?,
            isEditorMatchingDocument: (E) -> Boolean,
            preferredProject: P? = null,
        ): E? {
            if (preferredProject != null && !isProjectDisposed(preferredProject)) {
                val prefEd = selectedEditorOf(preferredProject)
                if (prefEd != null && isEditorMatchingDocument(prefEd)) {
                    return prefEd
                }
            }
            for (proj in openProjects) {
                if (isProjectDisposed(proj)) continue
                val ed = selectedEditorOf(proj) ?: continue
                if (isEditorMatchingDocument(ed)) {
                    return ed
                }
            }
            return null
        }

        internal fun resolveActiveEditorForDocument(document: com.intellij.openapi.editor.Document): Editor? {
            val projects = ProjectManager.getInstanceIfCreated()?.openProjects?.asIterable() ?: return null
            return findMatchingSelectedEditor(
                openProjects = projects,
                isProjectDisposed = { it.isDisposed },
                selectedEditorOf = { FileEditorManager.getInstance(it).selectedTextEditor },
                isEditorMatchingDocument = { !it.isDisposed && it.document === document },
                preferredProject = resolveLastFocusedProject(),
            )
        }
    }
}
