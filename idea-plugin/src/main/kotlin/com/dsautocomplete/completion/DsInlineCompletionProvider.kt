package com.dsautocomplete.completion

import com.dsautocomplete.actions.DsInlineDiffPreview
import com.dsautocomplete.core.cache.AdaptiveDebounce
import com.dsautocomplete.core.cache.InFlightCompletionCoalescer
import com.dsautocomplete.core.cache.NudgeRegenTracker
import com.dsautocomplete.core.context.AutoImportSpec
import com.dsautocomplete.core.context.CommentContextKind
import com.dsautocomplete.core.context.CompletionScopePlanner
import com.dsautocomplete.core.context.ContextOptions
import com.dsautocomplete.core.context.DsAutoImportResolver
import com.dsautocomplete.core.context.IdeaCrossFileBridge
import com.dsautocomplete.core.context.JavaPsiContextExtractor
import com.dsautocomplete.core.context.PhaseAResult
import com.dsautocomplete.core.context.PolyglotContextEngine
import com.dsautocomplete.core.lexer.BraceReconciler
import com.dsautocomplete.core.lexer.CodeLexer
import com.dsautocomplete.core.model.BraceContext
import com.dsautocomplete.core.model.CompletionLengthMode
import com.dsautocomplete.core.model.CompletionScopePlan
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.NeighborFileSnapshot
import com.dsautocomplete.core.model.PostProcessOptions
import com.dsautocomplete.core.model.RecentEdit
import com.dsautocomplete.core.model.SuggestInCommentsMode
import com.dsautocomplete.core.postprocess.PostProcessor
import com.dsautocomplete.core.privacy.DsIgnoreFilter
import com.dsautocomplete.settings.DsCredentialStore
import com.dsautocomplete.settings.DsEditorSupport
import com.dsautocomplete.settings.DsRuntimeService
import com.dsautocomplete.settings.DsSettingsService
import com.dsautocomplete.settings.PendingSuggestion
import com.intellij.application.options.CodeStyle
import com.intellij.codeInsight.inline.completion.DebouncedInlineCompletionProvider
import com.intellij.codeInsight.inline.completion.DefaultInlineCompletionInsertHandler
import com.intellij.codeInsight.inline.completion.InlineCompletionEvent
import com.intellij.codeInsight.inline.completion.InlineCompletionInsertEnvironment
import com.intellij.codeInsight.inline.completion.InlineCompletionInsertHandler
import com.intellij.codeInsight.inline.completion.InlineCompletionProviderID
import com.intellij.codeInsight.inline.completion.InlineCompletionProviderPresentation
import com.intellij.codeInsight.inline.completion.InlineCompletionRequest
import com.intellij.codeInsight.inline.completion.elements.InlineCompletionElement
import com.intellij.codeInsight.inline.completion.elements.InlineCompletionGrayTextElement
import com.intellij.codeInsight.inline.completion.session.InlineCompletionSession
import com.intellij.codeInsight.inline.completion.suggestion.InlineCompletionSingleSuggestion
import com.intellij.codeInsight.inline.completion.suggestion.InlineCompletionSuggestion
import com.intellij.codeInsight.inline.completion.suggestion.InlineCompletionSuggestionUpdateManager
import com.intellij.codeInsight.inline.completion.suggestion.InlineCompletionVariant
import com.intellij.codeInsight.inline.completion.tooltip.InlineCompletionTooltipFactory
import com.intellij.lang.Language
import com.intellij.notification.NotificationType
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.application.readAction
import com.intellij.openapi.application.runReadActionBlocking
import com.intellij.openapi.command.undo.UndoManager
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.editor.EditorKind
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.ide.CopyPasteManager
import com.intellij.openapi.progress.ProcessCanceledException
import com.intellij.openapi.project.DumbService
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.psi.JavaPsiFacade
import com.intellij.psi.PsiDocumentManager
import com.intellij.psi.search.GlobalSearchScope
import com.intellij.psi.search.PsiShortNamesCache
import com.intellij.psi.util.PsiModificationTracker
import com.intellij.util.concurrency.AppExecutorUtil
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import java.awt.datatransfer.DataFlavor
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import javax.swing.JComponent
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds

/**
 * Native IntelliJ IDEA 2026.3 [DebouncedInlineCompletionProvider] with Cursor Tab feature parity:
 * - Privacy & `.gitignore`/`.dsignore`/`.cursorignore` barrier + Snooze + multi-cursor / one-line / undo guards
 * - Rejection/Undo 12s cooldown blacklist + Adaptive Silence Gate (`1.5x`/`2.0x` backoff & confidence filter)
 * - Dual-slot speculative coalescer (`chainedTab` + `Backspace` + `LookupChange` 0ms cached lookahead)
 * - `suggestInComments` (`prose`/`off`/`code`) decoupled from blank-line `commentToCode`
 * - Real-time IDE diagnostics, recent viewports, Jupyter `.ipynb` cells, & Phase 4 optional env context
 * - Syntax-highlighted ghost text ([DsSyntaxHighlighter]) & single-Undo-step deterministic Tab-to-Import
 */
class DsInlineCompletionProvider : DebouncedInlineCompletionProvider() {
    override val id: InlineCompletionProviderID = InlineCompletionProviderID("ds-autocomplete")

    override val providerPresentation: InlineCompletionProviderPresentation =
        object : InlineCompletionProviderPresentation {
            override fun getTooltip(project: Project?): JComponent {
                val st = DsSettingsService.getInstanceOrNull()?.state
                val comment = if (st != null) {
                    "DS Autocomplete | ${st.effectiveModel()} | ${st.effectiveCompletionLengthMode().shortLabel}"
                } else {
                    "DS Autocomplete"
                }
                return InlineCompletionTooltipFactory.defaultProviderTooltip(
                    comment,
                    null,
                    emptyArray<AnAction>(),
                )
            }
        }

    override val suggestionUpdateManager: InlineCompletionSuggestionUpdateManager =
        object : InlineCompletionSuggestionUpdateManager.Default() {
            override fun onLookupEvent(
                event: InlineCompletionEvent.InlineLookupEvent,
                variant: InlineCompletionVariant.Snapshot,
            ): InlineCompletionSuggestionUpdateManager.UpdateResult {
                if (DsSettingsService.getInstance().state.preferIdeLookupOnTab &&
                    event is InlineCompletionEvent.LookupChange &&
                    event.event.item != null
                ) {
                    clearPendingForEditor(event.editor)
                    return InlineCompletionSuggestionUpdateManager.UpdateResult.Invalidated
                }
                return super.onLookupEvent(event, variant)
            }

            override fun onDirectCall(
                event: InlineCompletionEvent.DirectCall,
                variant: InlineCompletionVariant.Snapshot,
            ): InlineCompletionSuggestionUpdateManager.UpdateResult {
                clearPendingForEditor(event.editor)
                return InlineCompletionSuggestionUpdateManager.UpdateResult.Invalidated
            }

            override fun onDocumentChange(
                event: InlineCompletionEvent.DocumentChange,
                variant: InlineCompletionVariant.Snapshot,
            ): InlineCompletionSuggestionUpdateManager.UpdateResult {
                val result = super.onDocumentChange(event, variant)
                if (result is InlineCompletionSuggestionUpdateManager.UpdateResult.Changed && !event.editor.isDisposed) {
                    val remaining = result.snapshot.elements.joinToString("") { it.text }
                    val uri = DsEditorSupport.resolveUri(DsEditorSupport.resolveFile(event.editor))
                    if (uri.isNotEmpty()) {
                        val runtime = DsRuntimeService.getInstance()
                        if (remaining.isNotEmpty()) {
                            val doc = event.editor.document
                            val offset = event.editor.caretModel.offset.coerceIn(0, doc.textLength)
                            val line = if (doc.lineCount > 0) doc.getLineNumber(offset) else 0
                            val lineStart = if (doc.lineCount > 0) doc.getLineStartOffset(line) else 0
                            val linePrefix = doc.charsSequence.subSequence(lineStart, offset).toString()
                            runtime.setLastSuggestion(
                                PendingSuggestion(
                                    uri = uri,
                                    anchorOffset = offset,
                                    text = remaining,
                                    line = line,
                                    linePrefix = linePrefix,
                                ),
                            )
                        } else {
                            runtime.clearLastSuggestionIfUri(uri)
                        }
                    }
                }
                return result
            }

            @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
            override fun onCustomEvent(
                event: InlineCompletionEvent,
                variant: InlineCompletionVariant.Snapshot,
            ): InlineCompletionSuggestionUpdateManager.UpdateResult {
                if (event is InlineCompletionEvent.TemplateInserted) {
                    clearPendingForEditor(event.editor)
                    return InlineCompletionSuggestionUpdateManager.UpdateResult.Invalidated
                }
                return super.onCustomEvent(event, variant)
            }
        }

    private fun clearPendingForEditor(editor: Editor) {
        if (editor.isDisposed) return
        val uri = DsEditorSupport.resolveUri(DsEditorSupport.resolveFile(editor))
        if (uri.isNotEmpty()) {
            DsRuntimeService.getInstance().clearLastSuggestionIfUri(uri)
        }
    }

    override fun restartOn(event: InlineCompletionEvent): Boolean {
        val settings = DsSettingsService.getInstanceOrNull()?.state
        return event is DsPostLookupInlineEvent ||
            event is InlineCompletionEvent.DirectCall ||
            event is InlineCompletionEvent.LookupChange ||
            (settings?.chainedTab == true && event is InlineCompletionEvent.SuggestionInserted) ||
            (settings?.enableBackspaceTrigger == true && event is InlineCompletionEvent.Backspace)
    }

    override val insertHandler: InlineCompletionInsertHandler = object : DefaultInlineCompletionInsertHandler() {
        override fun afterInsertion(
            environment: InlineCompletionInsertEnvironment,
            elements: List<InlineCompletionElement>,
        ) {
            val runtime = DsRuntimeService.getInstance()
            val settings = DsSettingsService.getInstanceOrNull()?.state
            val editor = environment.editor
            val vf = DsEditorSupport.resolveFile(editor)
            val uri = DsEditorSupport.resolveUri(vf, environment.file)
            val pendingBefore = runtime.getLastSuggestion()?.takeIf { it.uri == uri }

            super.afterInsertion(environment, elements)

            val insertedText = elements.joinToString("") { it.text }.ifEmpty {
                val r = environment.insertedRange
                val t = editor.document.text
                if (r.startOffset in 0..r.endOffset && r.endOffset <= t.length) t.substring(r.startOffset, r.endOffset) else ""
            }

            val isPartialAccept = pendingBefore != null &&
                insertedText.isNotEmpty() &&
                insertedText.length < pendingBefore.text.length &&
                pendingBefore.text.startsWith(insertedText)

            val doc = editor.document
            val curOffset = editor.caretModel.offset.coerceIn(0, doc.textLength)
            val curLine = if (doc.lineCount > 0) doc.getLineNumber(curOffset) else 0
            val lineStart = if (doc.lineCount > 0) doc.getLineStartOffset(curLine) else 0
            val curLinePrefix = doc.text.substring(lineStart, curOffset)

            if (isPartialAccept) {
                val remainder = pendingBefore.text.substring(insertedText.length)
                runtime.silenceGate.recordAccepted(
                    uri = uri,
                    line = curLine,
                    linePrefix = curLinePrefix,
                    text = insertedText,
                    isPartial = true,
                )
                runtime.setLastSuggestion(
                    PendingSuggestion(
                        uri = uri,
                        anchorOffset = curOffset,
                        text = remainder,
                        line = curLine,
                        linePrefix = curLinePrefix,
                    ),
                )
                return
            }

            if (uri.isNotEmpty() && runtime.markPendingAccepted(uri)) {
                runtime.silenceGate.recordAccepted(
                    uri = uri,
                    line = curLine,
                    linePrefix = curLinePrefix,
                    text = insertedText,
                    isPartial = false,
                )
            }

            // When replacePartialWord is enabled and the inserted replacement did not share the partial word
            // prefix (e.g., `order.gt|` -> `getTotal();`), remove the replaced partial word atomically!
            if (settings?.replacePartialWord == true && !isPartialAccept && insertedText.isNotEmpty() && doc.isWritable) {
                val insRange = environment.insertedRange
                val insStart = insRange.startOffset
                if (insStart in 1..doc.textLength) {
                    val lineNum = doc.getLineNumber(insStart)
                    val lineStartOff = doc.getLineStartOffset(lineNum)
                    val beforeInsert = doc.text.substring(lineStartOff, insStart)
                    val partialMatch = Regex("[A-Za-z0-9_\$]+\\z").find(beforeInsert)
                    if (partialMatch != null && Regex("^[A-Za-z0-9_\$]").containsMatchIn(insertedText)) {
                        val partial = partialMatch.value
                        if (pendingBefore?.replacePartialWordReplacesPrefix == true) {
                            doc.deleteString(insStart - partial.length, insStart)
                        }
                    }
                }
            }

            // Tab-to-Import: deterministically insert top-of-file import inside the SAME WriteAction / Undo step!
            if (settings?.autoImport == true && insertedText.isNotBlank() && doc.isWritable) {
                applyDeterministicAutoImportInPlace(environment, vf, uri, insertedText, runtime)
            }

            triggerSpeculativePrefetch(environment, elements, runtime)
            if (settings?.cursorPrediction == true) {
                DsNesService.scheduleAutoNes(editor, triggerSource = "post_accept", delayMs = 340L)
            }
        }
    }

    private fun applyDeterministicAutoImportInPlace(
        environment: InlineCompletionInsertEnvironment,
        vf: VirtualFile?,
        uri: String,
        insertedText: String,
        runtime: DsRuntimeService,
    ) {
        val range = environment.insertedRange
        applyAutoImportForInsertedSpan(
            editor = environment.editor,
            project = environment.editor.project,
            vf = vf,
            psiFile = environment.file,
            uri = uri,
            insertedText = insertedText,
            insertStartOffset = range.startOffset,
            insertEndOffset = range.endOffset,
            runtime = runtime,
        )
    }

    private fun resolveUniqueProjectJvmClassFqn(project: Project, shortName: String): String? {
        return try {
            val scope = GlobalSearchScope.projectScope(project)
            val classes = PsiShortNamesCache.getInstance(project).getClassesByName(shortName, scope)
            val fqns = classes.mapNotNull { it.qualifiedName }.distinct()
            if (fqns.size == 1) {
                fqns[0]
            } else if (fqns.isEmpty()) {
                val allClasses = JavaPsiFacade.getInstance(project)
                    .findClasses("java.util.$shortName", GlobalSearchScope.allScope(project))
                allClasses.firstOrNull()?.qualifiedName
            } else {
                null
            }
        } catch (_: Throwable) {
            null
        }
    }

    override fun isEnabled(event: InlineCompletionEvent): Boolean {
        val settings = DsSettingsService.getInstance().state
        if (!settings.enabled) return false
        val runtime = DsRuntimeService.getInstance()
        val isManual = event is InlineCompletionEvent.DirectCall
        if (!isManual && runtime.isSnoozed()) return false

        val isSupportedEvent = event is InlineCompletionEvent.DocumentChange ||
            isManual ||
            event is InlineCompletionEvent.LookupChange ||
            (settings.preferIdeLookupOnTab && event is DsPostLookupInlineEvent) ||
            (settings.enableBackspaceTrigger && event is InlineCompletionEvent.Backspace) ||
            (settings.chainedTab && event is InlineCompletionEvent.SuggestionInserted)
        if (!isSupportedEvent) {
            return false
        }

        val editor = extractEditor(event) ?: return false
        if (editor.isDisposed || editor.isViewer || !editor.document.isWritable || editor.isOneLineMode) {
            if (isManual && !editor.isDisposed && !editor.isOneLineMode) {
                DsEditorSupport.notify(
                    editor.project,
                    "当前文档为只读或只读视图，无法触发行内补全",
                    NotificationType.INFORMATION,
                )
            }
            return false
        }
        if (editor.caretModel.caretCount > 1) return false
        if (editor.editorKind != EditorKind.MAIN_EDITOR && editor.editorKind != EditorKind.UNTYPED) {
            return false
        }
        val project = editor.project
        if (project != null && !project.isDisposed) {
            val undoInProgress = try {
                UndoManager.getInstance(project).isUndoInProgress
            } catch (_: Throwable) {
                false
            }
            if (undoInProgress) return false
        }

        val vf = DsEditorSupport.resolveFile(editor)
        if (DsEditorSupport.isSensitiveOrIgnored(project, vf)) {
            return false
        }
        val uri = DsEditorSupport.resolveUri(vf)
        if (runtime.isTransforming(uri)) {
            return false
        }
        val extOrType = vf?.extension?.takeIf { it.isNotBlank() } ?: vf?.fileType?.name.orEmpty()
        if (extOrType.isNotBlank() && settings.isLanguageDisabled(extOrType)) {
            return false
        }
        return true
    }

    override suspend fun getDebounceDelay(request: InlineCompletionRequest): Duration {
        val settings = DsSettingsService.getInstance().state
        if (!settings.enabled) return Duration.ZERO
        if (request.event is InlineCompletionEvent.DirectCall) return Duration.ZERO
        if (request.event is InlineCompletionEvent.LookupChange) return Duration.ZERO

        val runtime = DsRuntimeService.getInstance()
        if (runtime.isSnoozed()) return Duration.ZERO
        val isPostLookupOrChain = request.event is DsPostLookupInlineEvent ||
            request.event is InlineCompletionEvent.SuggestionInserted
        val model = settings.effectiveModel()
        val cacheModelKey = "$model|${settings.effectiveApiBase()}|${settings.effectiveCompletionLengthMode().value}"

        val probe = readAction {
            val editor = request.editor
            val doc = request.document
            if (editor.isDisposed ||
                editor.isViewer ||
                !doc.isWritable ||
                editor.isOneLineMode ||
                editor.caretModel.caretCount > 1 ||
                editor.selectionModel.hasSelection()
            ) {
                return@readAction DebounceProbe(skipImmediate = true)
            }
            if (settings.preferIdeLookupOnTab &&
                DsIdeCompletionConflictDetector.isIdeLookupOrTemplateActive(editor)
            ) {
                return@readAction DebounceProbe(skipImmediate = true)
            }
            val vf = DsEditorSupport.resolveFile(editor)
            if (DsEditorSupport.isSensitiveOrIgnored(editor.project, vf, request.file)) {
                return@readAction DebounceProbe(skipImmediate = true)
            }
            val chars = doc.charsSequence
            val caretOffset = request.endOffset.coerceIn(0, chars.length)
            val uri = DsEditorSupport.resolveUri(vf, request.file)
            if (runtime.isTransforming(uri)) {
                return@readAction DebounceProbe(skipImmediate = true)
            }
            val langId = DsEditorSupport.resolveLanguageId(request.file, vf)
            if (langId.isNotEmpty() && settings.isLanguageDisabled(langId)) {
                return@readAction DebounceProbe(skipImmediate = true)
            }

            val line = if (doc.lineCount > 0) doc.getLineNumber(caretOffset) else 0
            val lineStart = if (doc.lineCount > 0) doc.getLineStartOffset(line) else 0
            val linePrefix = chars.subSequence(lineStart, caretOffset).toString()
            val suffixHead = chars.subSequence(caretOffset, (caretOffset + 200).coerceAtMost(chars.length)).toString()
            val prevLines = mutableListOf<String>()
            val firstPrev = (line - 4).coerceAtLeast(0)
            for (l in firstPrev until line) {
                val s = doc.getLineStartOffset(l)
                val e = doc.getLineEndOffset(l)
                prevLines.add(chars.subSequence(s, e).toString())
            }

            DebounceProbe(
                skipImmediate = false,
                uri = uri,
                line = line,
                linePrefix = linePrefix,
                suffixHead = suffixHead,
                prevLines = prevLines,
            )
        }

        if (probe.skipImmediate) return Duration.ZERO
        val gapMs = if (isPostLookupOrChain) 200L else runtime.recordKeystrokeAndGetGapMs()

        val isNudge = runtime.nudgeTracker.hasActiveNudge(probe.uri, probe.line, probe.linePrefix)
        val isFastHit = settings.cacheEnabled &&
            !isNudge &&
            runtime.cache.getFastHit(
                model = cacheModelKey,
                uri = probe.uri,
                line = probe.line,
                linePrefix = probe.linePrefix,
                suffixHead = probe.suffixHead,
            ) != null
        val isCoalesceHit = !isNudge && runtime.coalescer.hasCompatibleInFlight(
            model = cacheModelKey,
            uri = probe.uri,
            line = probe.line,
            linePrefix = probe.linePrefix,
            suffixHead = probe.suffixHead,
        )
        if (isFastHit || isCoalesceHit) return Duration.ZERO
        if (isPostLookupOrChain) return 35.milliseconds

        val silenceMult = if (settings.adaptiveSilenceGate) runtime.silenceGate.getDebounceMultiplier() else 1.0
        val delayMs = AdaptiveDebounce.computeDelayMs(
            baseMs = settings.debounceMs.toLong(),
            lastKeystrokeGapMs = gapMs,
            linePrefixBeforeCaret = probe.linePrefix,
            prevLinesBeforeCaret = probe.prevLines,
            silenceMultiplier = silenceMult,
        )
        return delayMs.coerceAtLeast(0L).milliseconds
    }

    override suspend fun getSuggestionDebounced(request: InlineCompletionRequest): InlineCompletionSuggestion {
        val settings = DsSettingsService.getInstance().state
        if (!settings.enabled) return InlineCompletionSuggestion.Empty

        val runtime = DsRuntimeService.getInstance()
        val isDirectManualCall = request.event is InlineCompletionEvent.DirectCall
        if (!isDirectManualCall && runtime.isSnoozed()) return InlineCompletionSuggestion.Empty

        val contextOpts = settings.toContextOptions()
        val effectiveModel = settings.effectiveModel()
        val configuredLengthMode = settings.effectiveCompletionLengthMode()

        if (DsInlineDiffPreview.hasActivePreview(request.editor)) {
            return InlineCompletionSuggestion.Empty
        }

        // Clear any stale in-place NES decoration when inline ghost text takes over
        if (DsNesService.hasActiveNesForEditor(request.editor)) {
            DsNesService.clearActiveNes()
        }

        val initial = readAction {
            val editor = request.editor
            if (editor.isDisposed ||
                editor.isViewer ||
                !editor.document.isWritable ||
                editor.isOneLineMode ||
                editor.caretModel.caretCount > 1 ||
                editor.selectionModel.hasSelection()
            ) {
                return@readAction null
            }
            val project = editor.project
            if (project != null && !project.isDisposed) {
                val undoNow = try {
                    UndoManager.getInstance(project).isUndoInProgress
                } catch (_: Throwable) {
                    false
                }
                if (undoNow) return@readAction null
            }
            val isLookupLookaheadEvent = request.event is InlineCompletionEvent.LookupChange
            if (!isDirectManualCall && settings.preferIdeLookupOnTab) {
                val blockedByIde = if (isLookupLookaheadEvent) {
                    DsIdeCompletionConflictDetector.hasActiveTemplate(editor)
                } else {
                    DsIdeCompletionConflictDetector.isIdeLookupOrTemplateActive(editor)
                }
                if (blockedByIde) {
                    return@readAction null
                }
            }
            val vf = DsEditorSupport.resolveFile(editor)
            val psiFile = request.file
            if (DsEditorSupport.isSensitiveOrIgnored(project, vf, psiFile)) {
                return@readAction null
            }
            val uri = DsEditorSupport.resolveUri(vf, psiFile)
            if (runtime.isTransforming(uri) || DsInlineDiffPreview.hasActivePreview(editor)) {
                return@readAction null
            }

            val languageId = DsEditorSupport.resolveLanguageId(psiFile, vf)
            if (languageId.isNotEmpty() && settings.isLanguageDisabled(languageId)) {
                return@readAction null
            }

            val doc = request.document
            val docText = doc.text
            val docModStamp = doc.modificationStamp
            val caretOffset = request.endOffset.coerceIn(0, docText.length)
            val fileName = DsEditorSupport.resolveFileName(vf, psiFile)
            val lineNumber = if (doc.lineCount > 0) doc.getLineNumber(caretOffset) else 0
            val lineStart = if (doc.lineCount > 0) doc.getLineStartOffset(lineNumber) else 0
            val lineEnd = if (doc.lineCount > 0) doc.getLineEndOffset(lineNumber) else docText.length
            val curLineText = docText.substring(lineStart, lineEnd)
            val beforeOnLine = docText.substring(lineStart, caretOffset)
            val afterOnLine = docText.substring(caretOffset, lineEnd)
            val linePrefix = if ('\r' in beforeOnLine) beforeOnLine.replace("\r\n", "\n").replace('\r', '\n') else beforeOnLine
            val rawSuffixHead = docText.substring(caretOffset, minOf(docText.length, caretOffset + 200))
            val suffixHead = if ('\r' in rawSuffixHead) rawSuffixHead.replace("\r\n", "\n").replace('\r', '\n') else rawSuffixHead
            val neighborPhaseA = IdeaCrossFileBridge.discoverPhaseA(
                project = project,
                currentFile = vf,
                currentUri = uri,
                currentFileName = fileName,
                currentLanguageId = languageId,
                currentText = docText,
                caretOffset = caretOffset,
                runtime = runtime,
            )
            val cmtPrefix = DsConstants.commentPrefix(languageId)
            val diagnosticsContext = DsNesService.extractDocumentDiagnostics(
                project = project,
                document = doc,
                caretLine = lineNumber,
                radiusLines = 30,
                commentPrefix = cmtPrefix,
            )
            val lookupItemString = request.lookupElement?.lookupString

            InitialReadSnapshot(
                snapshot = DocumentSnapshot(uri = uri, fileName = fileName, text = docText, languageId = languageId),
                project = project,
                virtualFile = vf,
                language = psiFile.language,
                docModStamp = docModStamp,
                caretOffset = caretOffset,
                lineNumber = lineNumber,
                curLineText = curLineText,
                beforeOnLine = beforeOnLine,
                afterOnLine = afterOnLine,
                linePrefix = linePrefix,
                suffixHead = suffixHead,
                neighborPhaseA = neighborPhaseA,
                diagnosticsContext = diagnosticsContext,
                lookupItemString = lookupItemString,
            )
        } ?: return InlineCompletionSuggestion.Empty

        // 0ms cached LookupChange lookahead splicing when Lookup item is highlighted (`!preferIdeLookupOnTab`)
        if (request.event is InlineCompletionEvent.LookupChange) {
            if (!settings.cacheEnabled) return InlineCompletionSuggestion.Empty
            val lookupText = initial.lookupItemString.orEmpty()
            if (lookupText.isEmpty()) return InlineCompletionSuggestion.Empty
            val wordTail = Regex("[A-Za-z0-9_\$]*\\z").find(initial.linePrefix)?.value.orEmpty()
            if (!lookupText.startsWith(wordTail) || lookupText.length <= wordTail.length) {
                return InlineCompletionSuggestion.Empty
            }
            val virtualPrefix = initial.linePrefix.dropLast(wordTail.length) + lookupText
            val cacheModelKeyNow = "$effectiveModel|${settings.effectiveApiBase()}|${configuredLengthMode.value}"
            val lookahead = runtime.cache.getFastHit(
                model = cacheModelKeyNow,
                uri = initial.snapshot.uri,
                line = initial.lineNumber,
                linePrefix = virtualPrefix,
                suffixHead = initial.suffixHead,
            ) ?: return InlineCompletionSuggestion.Empty
            val remLookup = lookupText.substring(wordTail.length)
            val spliced = remLookup + PostProcessor.dedupInlineAutoCloseTail(
                lookahead.text,
                virtualPrefix,
                initial.afterOnLine,
                initial.snapshot.languageId,
            )
            return emitSuggestion(
                runtime = runtime,
                initial = initial,
                finalText = spliced,
                syntaxHighlight = settings.syntaxHighlightGhostText,
            )
        }

        val isNudgePeek = runtime.nudgeTracker.hasActiveNudge(
            uri = initial.snapshot.uri,
            line = initial.lineNumber,
            linePrefix = initial.linePrefix,
        )
        val bypassLocalCache = !settings.cacheEnabled || isDirectManualCall || isNudgePeek
        val effectiveExplicit = isDirectManualCall || isNudgePeek

        // Serve immediate partial-accept remainder if present at exact caret anchor
        val existingPending = runtime.getLastSuggestion()
        if (!effectiveExplicit &&
            existingPending != null &&
            existingPending.uri == initial.snapshot.uri &&
            existingPending.anchorOffset == initial.caretOffset &&
            existingPending.line == initial.lineNumber &&
            existingPending.linePrefix == initial.linePrefix &&
            existingPending.text.isNotEmpty()
        ) {
            val dedupedPending = PostProcessor.dedupInlineAutoCloseTail(
                existingPending.text,
                initial.beforeOnLine,
                initial.afterOnLine,
                initial.snapshot.languageId,
            )
            if (dedupedPending.isNotEmpty() &&
                !runtime.silenceGate.isBlacklisted(
                    initial.snapshot.uri,
                    initial.lineNumber,
                    initial.linePrefix,
                    dedupedPending,
                )
            ) {
                return emitSuggestion(
                    runtime = runtime,
                    initial = initial,
                    finalText = dedupedPending,
                    syntaxHighlight = settings.syntaxHighlightGhostText,
                    bumpShownStat = false,
                )
            }
        }

        if (PolyglotContextEngine.shouldSkip(initial.snapshot, initial.caretOffset, contextOpts)) {
            runtime.telemetry.recordDiagnosticEvent(
                outcome = "skipped",
                reason = "should_skip",
                fileName = initial.snapshot.fileName,
                line = initial.lineNumber,
            )
            return InlineCompletionSuggestion.Empty
        }

        // Decouple typing ON a comment line (`suggestInComments`) from blank line BELOW a comment (`commentToCode`)
        val commentCtx = PolyglotContextEngine.classifyCommentContext(initial.snapshot, initial.caretOffset, contextOpts)
        var forceSingleLineCommentProse = false
        val isComment: Boolean
        when (commentCtx) {
            CommentContextKind.IN_COMMENT -> {
                when (settings.effectiveSuggestInCommentsMode()) {
                    SuggestInCommentsMode.OFF -> {
                        if (!isDirectManualCall) return InlineCompletionSuggestion.Empty
                        forceSingleLineCommentProse = true
                        isComment = false
                    }
                    SuggestInCommentsMode.CODE -> {
                        isComment = PolyglotContextEngine.isCommentBlock(initial.snapshot, initial.caretOffset, contextOpts)
                    }
                    SuggestInCommentsMode.PROSE -> {
                        forceSingleLineCommentProse = true
                        isComment = false
                    }
                }
            }
            CommentContextKind.AFTER_COMMENT -> {
                isComment = true
            }
            CommentContextKind.NONE -> {
                isComment = false
            }
        }

        val lengthMode = if (forceSingleLineCommentProse) CompletionLengthMode.LINE else configuredLengthMode
        val effectiveMultiLineSetting = if (forceSingleLineCommentProse) false else settings.multiLine
        val effectiveContextOpts = if (forceSingleLineCommentProse) contextOpts.copy(multiLine = false) else contextOpts
        val cacheModelKey = "$effectiveModel|${settings.effectiveApiBase()}|${lengthMode.value}"

        val braceCtx = BraceReconciler.analyzeCursorBraceContext(initial.snapshot, initial.caretOffset)
        val precedingCommentIndent = if (isComment) {
            PolyglotContextEngine.getPrecedingCommentIndent(initial.snapshot, initial.caretOffset)
        } else {
            ""
        }
        val scopePlan = CompletionScopePlanner.plan(
            doc = initial.snapshot,
            caretOffset = initial.caretOffset,
            braceCtx = braceCtx,
            isComment = isComment,
            isDirectCall = isDirectManualCall && !forceSingleLineCommentProse,
            mode = lengthMode,
            userMaxTokens = settings.maxTokens,
            multiLineEnabled = effectiveMultiLineSetting,
        )
        val postProcessOpts = PostProcessOptions(
            multiLine = if (forceSingleLineCommentProse) false else scopePlan.multiLine,
            replacePartialWord = settings.replacePartialWord,
            scopePlan = scopePlan,
        )

        fun passesBlacklistAndGate(candidateText: String): Boolean {
            if (!effectiveExplicit &&
                runtime.silenceGate.isBlacklisted(
                    uri = initial.snapshot.uri,
                    line = initial.lineNumber,
                    linePrefix = initial.linePrefix,
                    suggestionText = candidateText,
                )
            ) {
                return false
            }
            return !runtime.silenceGate.shouldSuppressSuggestion(
                suggestionText = candidateText,
                lineBeforeCaret = initial.beforeOnLine,
                lineAfterCaret = initial.afterOnLine,
                isExplicit = effectiveExplicit,
                filterWhitespaceOnly = settings.filterWhitespaceOnly,
                adaptiveGateEnabled = settings.adaptiveSilenceGate,
            )
        }

        if (!isComment && !effectiveExplicit) {
            if (!bypassLocalCache) {
                val fastHit = runtime.cache.getFastHit(
                    model = cacheModelKey,
                    uri = initial.snapshot.uri,
                    line = initial.lineNumber,
                    linePrefix = initial.linePrefix,
                    suffixHead = initial.suffixHead,
                )
                if (fastHit != null) {
                    val finalText = formatFimSuggestion(
                        rawText = fastHit.text,
                        snapshot = initial.snapshot,
                        caretOffset = initial.caretOffset,
                        braceCtx = braceCtx,
                        postProcessOpts = postProcessOpts,
                    )
                    if (finalText.isNotEmpty() && passesBlacklistAndGate(finalText)) {
                        runtime.coalescer.supersedeIfIncompatible(
                            model = cacheModelKey,
                            uri = initial.snapshot.uri,
                            line = initial.lineNumber,
                            linePrefix = initial.linePrefix,
                            suffixHead = initial.suffixHead,
                        )
                        if (fastHit.isExactLine) {
                            runtime.telemetry.bumpCacheHits()
                        } else {
                            runtime.telemetry.bumpSlidingHits()
                        }
                        runtime.telemetry.recordDiagnosticEvent(
                            outcome = "shown",
                            reason = if (fastHit.isExactLine) "fast_cache" else "sliding_cache",
                            fileName = initial.snapshot.fileName,
                            line = initial.lineNumber,
                        )
                        return emitSuggestion(
                            runtime = runtime,
                            initial = initial,
                            finalText = finalText,
                            syntaxHighlight = settings.syntaxHighlightGhostText,
                        )
                    }
                }
            }

            val adopted = runtime.coalescer.tryAdopt(
                model = cacheModelKey,
                uri = initial.snapshot.uri,
                line = initial.lineNumber,
                linePrefix = initial.linePrefix,
                suffixHead = initial.suffixHead,
            )
            if (adopted != null) {
                val clearAdoptedStatus = runtime.showDelayedTransientStatus("DS: 补全生成中...", delayMs = 280L)
                val adoptedRaw = try {
                    awaitAdoptedResult(adopted)
                } finally {
                    clearAdoptedStatus()
                }
                if (!currentCoroutineContext().isActive) {
                    return InlineCompletionSuggestion.Empty
                }
                if (adoptedRaw != null && adoptedRaw.startsWith(adopted.typedExtra)) {
                    val rem = adoptedRaw.substring(adopted.typedExtra.length)
                    if (rem.isNotBlank()) {
                        val finalText = formatFimSuggestion(
                            rawText = rem,
                            snapshot = initial.snapshot,
                            caretOffset = initial.caretOffset,
                            braceCtx = braceCtx,
                            postProcessOpts = postProcessOpts,
                        )
                        if (finalText.isNotEmpty() && passesBlacklistAndGate(finalText)) {
                            if (shouldSuppressAfterFetch(request.editor, isDirectManualCall, settings.preferIdeLookupOnTab)) {
                                runtime.telemetry.recordDiagnosticEvent(
                                    outcome = "skipped",
                                    reason = "suppressed_by_ide",
                                    fileName = initial.snapshot.fileName,
                                    line = initial.lineNumber,
                                )
                                return InlineCompletionSuggestion.Empty
                            }
                            runtime.telemetry.bumpCoalesceHits()
                            runtime.telemetry.recordDiagnosticEvent(
                                outcome = "shown",
                                reason = "coalesce",
                                fileName = initial.snapshot.fileName,
                                line = initial.lineNumber,
                            )
                            return emitSuggestion(
                                runtime = runtime,
                                initial = initial,
                                finalText = finalText,
                                syntaxHighlight = settings.syntaxHighlightGhostText,
                            )
                        }
                    }
                }
            }

            if (settings.cacheEnabled && settings.negativeCacheEnabled) {
                val negReason = runtime.negativeCache.getReason(
                    model = cacheModelKey,
                    uri = initial.snapshot.uri,
                    line = initial.lineNumber,
                    linePrefix = initial.linePrefix,
                    suffixHead = initial.suffixHead,
                )
                if (negReason != null) {
                    runtime.telemetry.bumpNegativeCacheHits()
                    runtime.telemetry.recordDiagnosticEvent(
                        outcome = "skipped",
                        reason = "negative_cache",
                        detail = negReason,
                        fileName = initial.snapshot.fileName,
                        line = initial.lineNumber,
                    )
                    return InlineCompletionSuggestion.Empty
                }
            }
        }

        val psiCtx = if (settings.enableJavaPsiContext && initial.snapshot.languageId == "java") {
            readAction {
                val editor = request.editor
                val doc = request.document
                val project = editor.project
                val psiFile = request.file
                if (editor.isDisposed || doc.modificationStamp != initial.docModStamp) {
                    null
                } else {
                    val validProject = project?.takeIf { !it.isDisposed }
                    val psiModCount = validProject?.let {
                        PsiModificationTracker.getInstance(it).modificationCount
                    } ?: -1L
                    val canCache = validProject != null &&
                        !DumbService.isDumb(validProject) &&
                        PsiDocumentManager.getInstance(validProject).isCommitted(doc)
                    val cached = if (!isDirectManualCall && canCache) {
                        runtime.getCachedPsiContext(
                            uri = initial.snapshot.uri,
                            modStamp = initial.docModStamp,
                            caretOffset = initial.caretOffset,
                            psiModCount = psiModCount,
                        )
                    } else {
                        null
                    }
                    if (cached != null) {
                        cached
                    } else {
                        val extracted = JavaPsiContextExtractor.extract(psiFile, initial.caretOffset)
                        if (canCache) {
                            runtime.putCachedPsiContext(
                                uri = initial.snapshot.uri,
                                modStamp = initial.docModStamp,
                                caretOffset = initial.caretOffset,
                                psiModCount = psiModCount,
                                ctx = extracted,
                            )
                        }
                        extracted
                    }
                }
            } ?: JavaPsiContextExtractor.JavaPsiContext()
        } else {
            JavaPsiContextExtractor.JavaPsiContext()
        }

        val callerCtx = currentCoroutineContext()
        val isCancelled: () -> Boolean = { !callerCtx.isActive }
        if (isCancelled()) return InlineCompletionSuggestion.Empty

        val neighbors = withContext(Dispatchers.IO) {
            IdeaCrossFileBridge.loadPhaseB(
                phaseA = initial.neighborPhaseA,
                runtime = runtime,
                isCancelled = isCancelled,
            )
        }
        if (isCancelled()) return InlineCompletionSuggestion.Empty

        refreshOptionalEnvIfEnabled(settings, initial.project, runtime)
        val recentEdits = runtime.recentEdits.getAllRecent()
        val recentViewportsCtx = runtime.recentViewports.formatRecentViewports(
            currentUri = initial.snapshot.uri,
            currentLangId = initial.snapshot.languageId,
            currentLine = initial.lineNumber,
            isIgnored = { u -> DsIgnoreFilter.isSensitiveOrIgnored(initial.project?.basePath, u) },
        )
        val optionalEnvCtx = runtime.buildOptionalEnvContext(
            languageId = initial.snapshot.languageId,
            includeClipboard = settings.contextIncludeClipboard,
            includeTerminalErrors = settings.contextIncludeTerminalErrors,
            includeGitDiff = settings.contextIncludeGitDiff,
        )

        val fimPayload = PolyglotContextEngine.buildFIM(
            doc = initial.snapshot,
            caretOffset = initial.caretOffset,
            opts = effectiveContextOpts,
            neighbors = neighbors,
            recentEdits = recentEdits,
            psiTypeContext = psiCtx.relatedTypesLine,
            psiScopeOverride = psiCtx.scopeChain.ifBlank { null },
            psiOutlineOverride = psiCtx.classOutline.ifBlank { null },
            diagnosticsContext = initial.diagnosticsContext,
            recentViewportsContext = recentViewportsCtx,
            optionalEnvContext = optionalEnvCtx,
        )

        val cacheKey = runtime.cache.cacheKey(
            fimPayload.prompt,
            fimPayload.suffix,
            cacheModelKey,
        )

        if (!isComment && !bypassLocalCache) {
            val exact = runtime.cache.getExact(cacheKey)
            if (!exact.isNullOrEmpty()) {
                val finalText = formatFimSuggestion(
                    rawText = exact,
                    snapshot = initial.snapshot,
                    caretOffset = initial.caretOffset,
                    braceCtx = braceCtx,
                    postProcessOpts = postProcessOpts,
                )
                if (finalText.isNotEmpty() && passesBlacklistAndGate(finalText)) {
                    runtime.telemetry.bumpCacheHits()
                    runtime.telemetry.recordDiagnosticEvent(
                        outcome = "shown",
                        reason = "exact_cache",
                        fileName = initial.snapshot.fileName,
                        line = initial.lineNumber,
                    )
                    return emitSuggestion(
                        runtime = runtime,
                        initial = initial,
                        finalText = finalText,
                        syntaxHighlight = settings.syntaxHighlightGhostText,
                    )
                }
            }
        }

        val snap = CompletionReadSnapshot(
            snapshot = initial.snapshot,
            caretOffset = initial.caretOffset,
            lineNumber = initial.lineNumber,
            curLineText = initial.curLineText,
            beforeOnLine = initial.beforeOnLine,
            braceCtx = braceCtx,
            fimPayload = fimPayload,
            isComment = isComment,
            precedingCommentIndent = precedingCommentIndent,
            scopePlan = scopePlan,
        )

        try {
            val apiKey = withContext(Dispatchers.IO) {
                DsCredentialStore.resolveApiKey(settings.apiKeyFallback)
            }
            if (apiKey.isEmpty()) {
                if (isDirectManualCall) {
                    runtime.showTransientStatus("DS: 未配置 API Key", autoClearMs = 4500L)
                    DsEditorSupport.notify(
                        request.editor.project,
                        "未配置 DeepSeek API Key，请先在设置 (Tools -> DS Autocomplete) 或控制中心配置。",
                        NotificationType.WARNING,
                    )
                }
                return InlineCompletionSuggestion.Empty
            }
            if (isCancelled()) return InlineCompletionSuggestion.Empty

            val consumedNudge = runtime.nudgeTracker.consumeNudge(
                uri = initial.snapshot.uri,
                line = initial.lineNumber,
                linePrefix = initial.linePrefix,
            )
            val isExplicitRegen = isDirectManualCall && runtime.nudgeTracker.matchesLastShown(
                uri = initial.snapshot.uri,
                line = initial.lineNumber,
                linePrefix = initial.linePrefix,
            )
            val effectiveTemperature = if (consumedNudge || isExplicitRegen) {
                maxOf(settings.temperature.toDouble(), NudgeRegenTracker.NUDGE_REGEN_MIN_TEMPERATURE)
            } else {
                settings.temperature.toDouble()
            }
            if (consumedNudge || isDirectManualCall) {
                runtime.coalescer.cancelAll()
            }

            val clearStatus = runtime.showDelayedTransientStatus(
                text = "DS: 补全生成中...",
                delayMs = if (isDirectManualCall) 0L else 280L,
            )
            val useProgressiveStream = settings.progressiveStreamEmit &&
                !snap.isComment &&
                !isDirectManualCall &&
                postProcessOpts.multiLine &&
                !settings.replacePartialWord

            if (useProgressiveStream) {
                val cancelRequested = AtomicBoolean(false)
                val streamCancelRef = AtomicReference<(() -> Unit)?>(null)
                val firstLineDecided = AtomicBoolean(false)
                val firstLineFuture = CompletableFuture<String?>()
                val resultFuture = CompletableFuture<String?>()
                resultFuture.whenComplete { _, _ -> clearStatus() }

                val registration = runtime.coalescer.register(
                    model = cacheModelKey,
                    uri = snap.snapshot.uri,
                    line = snap.lineNumber,
                    linePrefix = initial.linePrefix,
                    suffixHead = initial.suffixHead,
                    speculative = false,
                    cancelRequest = {
                        cancelRequested.set(true)
                        streamCancelRef.getAndSet(null)?.invoke()
                    },
                )
                val registerHook: (() -> Unit) -> () -> Unit = { fn ->
                    streamCancelRef.set(fn)
                    if (cancelRequested.get()) {
                        fn()
                    }
                    val unregister: () -> Unit = { streamCancelRef.compareAndSet(fn, null) }
                    unregister
                }
                val transportCfg = settings.toTransportConfig(apiKey).copy(
                    maxTokens = snap.scopePlan.maxTokens,
                    multiLine = snap.scopePlan.multiLine,
                    temperature = effectiveTemperature,
                    scopePlan = snap.scopePlan,
                )

                try {
                    AppExecutorUtil.getAppExecutorService().execute {
                        try {
                            val raw = if (cancelRequested.get()) {
                                null
                            } else {
                                runtime.transport.evaluateFIM(
                                    prompt = snap.fimPayload.prompt,
                                    suffix = snap.fimPayload.suffix,
                                    cfg = transportCfg,
                                    languageId = snap.snapshot.languageId,
                                    braceCtx = snap.braceCtx,
                                    isCancelled = { cancelRequested.get() },
                                    registerCancelHook = registerHook,
                                    supersedePrevious = false,
                                    onStreamChunk = { accSoFar ->
                                        if (!cancelRequested.get() &&
                                            !firstLineDecided.get() &&
                                            ProgressiveStreamHelper.hasCompleteFirstCodeLine(accSoFar) &&
                                            firstLineDecided.compareAndSet(false, true)
                                        ) {
                                            val preview = ProgressiveStreamHelper.extractFirstLinePreview(
                                                rawAccumulated = accSoFar,
                                                snapshot = snap.snapshot,
                                                caretOffset = snap.caretOffset,
                                                curLineText = initial.curLineText,
                                                beforeOnLine = initial.beforeOnLine,
                                                afterOnLine = initial.afterOnLine,
                                                braceCtx = snap.braceCtx,
                                                postProcessOpts = postProcessOpts,
                                                progressiveEnabled = true,
                                            )
                                            if (preview != null && passesBlacklistAndGate(preview)) {
                                                firstLineFuture.complete(preview)
                                            } else {
                                                firstLineFuture.complete(null)
                                            }
                                        }
                                    },
                                )
                            }
                            val processed = if (!cancelRequested.get() && !raw.isNullOrBlank()) {
                                formatFimSuggestion(
                                    rawText = raw,
                                    snapshot = snap.snapshot,
                                    caretOffset = snap.caretOffset,
                                    braceCtx = snap.braceCtx,
                                    postProcessOpts = postProcessOpts,
                                ).ifEmpty { null }
                            } else {
                                null
                            }
                            if (!firstLineFuture.isDone) {
                                firstLineFuture.complete(null)
                            }
                            if (!processed.isNullOrBlank() && !cancelRequested.get()) {
                                if (settings.cacheEnabled) {
                                    runtime.cache.put(
                                        key = cacheKey,
                                        text = processed,
                                        model = cacheModelKey,
                                        uri = snap.snapshot.uri,
                                        line = snap.lineNumber,
                                        linePrefix = initial.linePrefix,
                                        suffixHead = initial.suffixHead,
                                    )
                                }
                                runtime.telemetry.addTokensUsed(((processed.length + 3) / 4).toLong())
                            }
                            val slotResult = if (cancelRequested.get()) null else processed
                            registration.complete(slotResult)
                            resultFuture.complete(slotResult)
                        } catch (t: Throwable) {
                            if (!firstLineFuture.isDone) {
                                firstLineFuture.complete(null)
                            }
                            registration.complete(null)
                            resultFuture.completeExceptionally(t)
                        }
                    }
                } catch (t: Throwable) {
                    firstLineFuture.complete(null)
                    registration.complete(null)
                    resultFuture.completeExceptionally(t)
                }

                val earlyFirst = awaitFutureWithCoalescerCancel(firstLineFuture, registration)
                if (!earlyFirst.isNullOrEmpty() &&
                    !isCancelled() &&
                    !shouldSuppressAfterFetch(request.editor, false, settings.preferIdeLookupOnTab)
                ) {
                    clearStatus()
                    runtime.telemetry.bumpCompletions()
                    runtime.setLastSuggestion(
                        PendingSuggestion(
                            uri = initial.snapshot.uri,
                            anchorOffset = initial.caretOffset,
                            text = earlyFirst,
                            line = initial.lineNumber,
                            linePrefix = initial.linePrefix,
                            replacePartialWordReplacesPrefix = false,
                        ),
                    )
                    runtime.nudgeTracker.recordShown(
                        uri = initial.snapshot.uri,
                        line = initial.lineNumber,
                        linePrefix = initial.linePrefix,
                        text = earlyFirst,
                    )
                    val firstElements = DsSyntaxHighlighter.buildElements(
                        text = earlyFirst,
                        language = initial.language,
                        project = initial.project,
                        virtualFile = initial.virtualFile,
                        enabled = settings.syntaxHighlightGhostText,
                    )
                    return InlineCompletionSingleSuggestion.build {
                        val flowCtx = currentCoroutineContext()
                        try {
                            if (!flowCtx.isActive) return@build
                            if (firstElements.isEmpty()) {
                                emit(InlineCompletionGrayTextElement(earlyFirst))
                            } else {
                                for (el in firstElements) {
                                    emit(el)
                                }
                            }

                            val fullProcessed = awaitFutureWithCoalescerCancel(resultFuture, registration)
                            if (!flowCtx.isActive) return@build

                            val reconciled = ProgressiveStreamHelper.reconcileAfterFullStream(earlyFirst, fullProcessed)
                            if (fullProcessed.isNullOrBlank() && reconciled.textToCache.isNotEmpty() && !cancelRequested.get()) {
                                if (settings.cacheEnabled) {
                                    runtime.cache.put(
                                        key = cacheKey,
                                        text = reconciled.textToCache,
                                        model = cacheModelKey,
                                        uri = snap.snapshot.uri,
                                        line = snap.lineNumber,
                                        linePrefix = initial.linePrefix,
                                        suffixHead = initial.suffixHead,
                                    )
                                }
                            }
                            val tail = reconciled.tailToEmit
                            if (!tail.isNullOrEmpty() &&
                                passesBlacklistAndGate(reconciled.effectiveVisibleText) &&
                                !shouldSuppressAfterFetch(request.editor, false, settings.preferIdeLookupOnTab)
                            ) {
                                data class LiveTailProbe(
                                    val liveOffset: Int,
                                    val typedSinceInitial: String?,
                                    val liveLine: Int,
                                    val liveLinePrefix: String,
                                    val isSessionDisposed: Boolean,
                                )
                                val liveProbe = readAction {
                                    val ed = request.editor
                                    if (ed.isDisposed) {
                                        return@readAction LiveTailProbe(0, null, 0, "", true)
                                    }
                                    val sess = InlineCompletionSession.getOrNull(ed)
                                    val sessDisposed = sess != null && sess.context.isDisposed
                                    val doc = ed.document
                                    val chars = doc.charsSequence
                                    val curOff = ed.caretModel.offset.coerceIn(0, chars.length)
                                    val deltaLen = chars.length - initial.snapshot.text.length
                                    val typedSpan = if (curOff >= initial.caretOffset &&
                                        initial.caretOffset <= chars.length &&
                                        curOff - initial.caretOffset == deltaLen
                                    ) {
                                        val rawTyped = chars.subSequence(initial.caretOffset, curOff).toString()
                                        PostProcessor.normalizeForIdeaDocument(rawTyped)
                                    } else {
                                        null
                                    }
                                    val ln = if (doc.lineCount > 0) doc.getLineNumber(curOff) else 0
                                    val lnStart = if (doc.lineCount > 0) doc.getLineStartOffset(ln) else 0
                                    val lnPrefix = PostProcessor.normalizeForIdeaDocument(
                                        chars.subSequence(lnStart, curOff).toString(),
                                    )
                                    LiveTailProbe(curOff, typedSpan, ln, lnPrefix, sessDisposed)
                                }

                                val decision = ProgressiveStreamHelper.reconcilePendingAfterStreamTail(
                                    uri = initial.snapshot.uri,
                                    firstEmitted = earlyFirst,
                                    tail = tail,
                                    curPending = runtime.getLastSuggestion(),
                                    initialCaretOffset = initial.caretOffset,
                                    liveCaretOffset = liveProbe.liveOffset,
                                    typedSinceInitialCaret = liveProbe.typedSinceInitial,
                                    liveLine = liveProbe.liveLine,
                                    liveLinePrefix = liveProbe.liveLinePrefix,
                                    isSessionDisposed = liveProbe.isSessionDisposed,
                                )
                                if (decision.shouldEmitTail && decision.updatedPending != null) {
                                    runtime.setLastSuggestion(decision.updatedPending)
                                    val tailElements = DsSyntaxHighlighter.buildElements(
                                        text = tail,
                                        language = initial.language,
                                        project = initial.project,
                                        virtualFile = initial.virtualFile,
                                        enabled = settings.syntaxHighlightGhostText,
                                    )
                                    if (tailElements.isEmpty()) {
                                        emit(InlineCompletionGrayTextElement(tail))
                                    } else {
                                        for (el in tailElements) {
                                            emit(el)
                                        }
                                    }
                                }
                            }
                        } catch (ce: CancellationException) {
                            throw ce
                        } catch (t: Throwable) {
                            if (flowCtx.isActive) {
                                runtime.telemetry.bumpErrors()
                                val shortErr = (t.message ?: t.javaClass.simpleName).replace('\n', ' ').take(40)
                                runtime.showTransientStatus("DS: $shortErr", autoClearMs = 4500L)
                            }
                        } finally {
                            clearStatus()
                        }
                    }
                }

                val fullProcessed = try {
                    awaitFutureWithCoalescerCancel(resultFuture, registration)
                } finally {
                    clearStatus()
                }
                if (fullProcessed.isNullOrEmpty() ||
                    !callerCtx.isActive ||
                    !passesBlacklistAndGate(fullProcessed) ||
                    shouldSuppressAfterFetch(request.editor, false, settings.preferIdeLookupOnTab)
                ) {
                    return InlineCompletionSuggestion.Empty
                }
                return emitSuggestion(
                    runtime = runtime,
                    initial = initial,
                    finalText = fullProcessed,
                    syntaxHighlight = settings.syntaxHighlightGhostText,
                )
            }

            val finalText = try {
                val transportCfg = settings.toTransportConfig(apiKey).copy(
                    maxTokens = snap.scopePlan.maxTokens,
                    multiLine = if (forceSingleLineCommentProse) false else snap.scopePlan.multiLine,
                    temperature = effectiveTemperature,
                    scopePlan = snap.scopePlan,
                )

                if (snap.isComment || isDirectManualCall) {
                    if (isDirectManualCall) runtime.coalescer.cancelAll()
                    var completedText = ""
                    if (snap.isComment) {
                        val chatRaw = try {
                            runInterruptibleTransport { cancelFlag, hook ->
                                runtime.transport.requestCommentToCode(
                                    doc = snap.snapshot,
                                    caretOffset = snap.caretOffset,
                                    cfg = transportCfg,
                                    braceCtx = snap.braceCtx,
                                    isCancelled = cancelFlag,
                                    registerCancelHook = hook,
                                )
                            }
                        } catch (ce: CancellationException) {
                            throw ce
                        } catch (_: Throwable) {
                            null
                        }
                        if (isCancelled()) return InlineCompletionSuggestion.Empty
                        if (!chatRaw.isNullOrBlank()) {
                            runtime.telemetry.addTokensUsed(((chatRaw.length + 3) / 4).toLong())
                            val cleaned = PostProcessor.cleanCompletion(chatRaw, true)
                            var final = PostProcessor.postProcessCompletion(
                                cleaned = cleaned,
                                doc = snap.snapshot,
                                caretOffset = snap.caretOffset,
                                options = PostProcessOptions(
                                    multiLine = true,
                                    replacePartialWord = false,
                                    scopePlan = snap.scopePlan,
                                ),
                                braceCtx = snap.braceCtx,
                            )
                            if (final.isNotBlank()) {
                                final = adjustCommentToCodeAlignment(final, snap)
                                completedText = PostProcessor.normalizeForIdeaDocument(final)
                            }
                        }
                    }

                    if (completedText.isEmpty()) {
                        val fimRaw = runInterruptibleTransport { cancelFlag, hook ->
                            runtime.transport.evaluateFIM(
                                prompt = snap.fimPayload.prompt,
                                suffix = snap.fimPayload.suffix,
                                cfg = transportCfg,
                                languageId = snap.snapshot.languageId,
                                braceCtx = snap.braceCtx,
                                isCancelled = cancelFlag,
                                registerCancelHook = hook,
                                supersedePrevious = true,
                            )
                        }
                        if (!isCancelled() && !fimRaw.isNullOrBlank()) {
                            completedText = formatFimSuggestion(
                                rawText = fimRaw,
                                snapshot = snap.snapshot,
                                caretOffset = snap.caretOffset,
                                braceCtx = snap.braceCtx,
                                postProcessOpts = postProcessOpts,
                            )
                            if (completedText.isNotEmpty()) {
                                if (!isDirectManualCall && settings.cacheEnabled) {
                                    runtime.cache.put(
                                        key = cacheKey,
                                        text = completedText,
                                        model = cacheModelKey,
                                        uri = snap.snapshot.uri,
                                        line = snap.lineNumber,
                                        linePrefix = snap.fimPayload.linePrefix,
                                        suffixHead = snap.fimPayload.suffixHead,
                                    )
                                }
                                runtime.telemetry.addTokensUsed(((completedText.length + 3) / 4).toLong())
                            }
                        }
                    }
                    completedText
                } else {
                    val cancelRequested = AtomicBoolean(false)
                    val streamCancelRef = AtomicReference<(() -> Unit)?>(null)
                    val rawWasBlank = AtomicBoolean(false)
                    val postProcessDropped = AtomicBoolean(false)
                    val rawDropLen = AtomicInteger(0)
                    val resultFuture = CompletableFuture<String?>()
                    val registration = runtime.coalescer.register(
                        model = cacheModelKey,
                        uri = snap.snapshot.uri,
                        line = snap.lineNumber,
                        linePrefix = initial.linePrefix,
                        suffixHead = initial.suffixHead,
                        speculative = false,
                        cancelRequest = {
                            cancelRequested.set(true)
                            streamCancelRef.getAndSet(null)?.invoke()
                        },
                    )
                    val registerHook: (() -> Unit) -> () -> Unit = { fn ->
                        streamCancelRef.set(fn)
                        if (cancelRequested.get()) {
                            fn()
                        }
                        val unregister: () -> Unit = { streamCancelRef.compareAndSet(fn, null) }
                        unregister
                    }

                    try {
                        AppExecutorUtil.getAppExecutorService().execute {
                            try {
                                val raw = if (cancelRequested.get()) {
                                    null
                                } else {
                                    runtime.transport.evaluateFIM(
                                        prompt = snap.fimPayload.prompt,
                                        suffix = snap.fimPayload.suffix,
                                        cfg = transportCfg,
                                        languageId = snap.snapshot.languageId,
                                        braceCtx = snap.braceCtx,
                                        isCancelled = { cancelRequested.get() },
                                        registerCancelHook = registerHook,
                                        supersedePrevious = false,
                                    )
                                }
                                val processed = if (!cancelRequested.get() && !raw.isNullOrBlank()) {
                                    formatFimSuggestion(
                                        rawText = raw,
                                        snapshot = snap.snapshot,
                                        caretOffset = snap.caretOffset,
                                        braceCtx = snap.braceCtx,
                                        postProcessOpts = postProcessOpts,
                                    ).ifEmpty { null }
                                } else {
                                    null
                                }
                                if (!cancelRequested.get() && processed == null && raw != null) {
                                    if (raw.isBlank()) {
                                        rawWasBlank.set(true)
                                    } else {
                                        rawDropLen.set(raw.length)
                                        postProcessDropped.set(true)
                                    }
                                }
                                if (!processed.isNullOrBlank() && !cancelRequested.get()) {
                                    if (settings.cacheEnabled) {
                                        runtime.cache.put(
                                            key = cacheKey,
                                            text = processed,
                                            model = cacheModelKey,
                                            uri = snap.snapshot.uri,
                                            line = snap.lineNumber,
                                            linePrefix = initial.linePrefix,
                                            suffixHead = initial.suffixHead,
                                        )
                                    }
                                    runtime.telemetry.addTokensUsed(((processed.length + 3) / 4).toLong())
                                }
                                val slotResult = if (cancelRequested.get()) null else processed
                                registration.complete(slotResult)
                                resultFuture.complete(slotResult)
                            } catch (t: Throwable) {
                                registration.complete(null)
                                resultFuture.completeExceptionally(t)
                            }
                        }
                    } catch (t: Throwable) {
                        registration.complete(null)
                        resultFuture.completeExceptionally(t)
                    }

                    val fimProcessed = awaitFutureWithCoalescerCancel(resultFuture, registration)
                    if (isCancelled() || fimProcessed.isNullOrBlank()) {
                        if (!isCancelled()) {
                            if (rawWasBlank.get()) {
                                if (settings.cacheEnabled && !isDirectManualCall && !consumedNudge && !snap.isComment && settings.negativeCacheEnabled) {
                                    runtime.negativeCache.record(
                                        model = cacheModelKey,
                                        uri = snap.snapshot.uri,
                                        line = snap.lineNumber,
                                        linePrefix = initial.linePrefix,
                                        suffixHead = initial.suffixHead,
                                        reason = "empty",
                                    )
                                }
                                runtime.telemetry.recordDiagnosticEvent(
                                    outcome = "skipped",
                                    reason = "empty_response",
                                    fileName = snap.snapshot.fileName,
                                    line = snap.lineNumber,
                                )
                            } else if (postProcessDropped.get()) {
                                if (settings.cacheEnabled && !isDirectManualCall && !consumedNudge && !snap.isComment && settings.negativeCacheEnabled) {
                                    runtime.negativeCache.record(
                                        model = cacheModelKey,
                                        uri = snap.snapshot.uri,
                                        line = snap.lineNumber,
                                        linePrefix = initial.linePrefix,
                                        suffixHead = initial.suffixHead,
                                        reason = "postprocess_drop",
                                    )
                                }
                                runtime.telemetry.recordDiagnosticEvent(
                                    outcome = "skipped",
                                    reason = "postprocess_filtered",
                                    detail = "raw=${rawDropLen.get()}c",
                                    fileName = snap.snapshot.fileName,
                                    line = snap.lineNumber,
                                )
                            }
                        }
                        ""
                    } else {
                        fimProcessed
                    }
                }
            } finally {
                clearStatus()
            }

            if (finalText.isEmpty() || !callerCtx.isActive || !passesBlacklistAndGate(finalText)) {
                return InlineCompletionSuggestion.Empty
            }
            if (shouldSuppressAfterFetch(request.editor, isDirectManualCall, settings.preferIdeLookupOnTab)) {
                runtime.telemetry.recordDiagnosticEvent(
                    outcome = "skipped",
                    reason = "suppressed_by_ide",
                    fileName = snap.snapshot.fileName,
                    line = snap.lineNumber,
                )
                return InlineCompletionSuggestion.Empty
            }
            val telemetrySnap = runtime.telemetry.snapshot()
            runtime.telemetry.recordDiagnosticEvent(
                outcome = "shown",
                reason = if (snap.isComment) "comment_to_code" else "api",
                ttftMs = if (telemetrySnap.hasTtftSample) telemetrySnap.lastTtftMs else null,
                latencyMs = if (telemetrySnap.hasLatencySample) telemetrySnap.lastLatencyMs else null,
                fileName = snap.snapshot.fileName,
                line = snap.lineNumber,
            )
            return emitSuggestion(
                runtime = runtime,
                initial = initial,
                finalText = finalText,
                syntaxHighlight = settings.syntaxHighlightGhostText,
            )
        } catch (ce: CancellationException) {
            throw ce
        } catch (t: Throwable) {
            if (!isCancelled()) {
                runtime.telemetry.bumpErrors()
                val shortErr = (t.message ?: t.javaClass.simpleName).replace('\n', ' ').take(40)
                runtime.telemetry.recordDiagnosticEvent(
                    outcome = "skipped",
                    reason = "error",
                    detail = shortErr,
                    fileName = snap.snapshot.fileName,
                    line = snap.lineNumber,
                )
                runtime.showTransientStatus("DS: $shortErr", autoClearMs = 4500L)
            }
            return InlineCompletionSuggestion.Empty
        }
    }

    private fun refreshOptionalEnvIfEnabled(
        settings: com.dsautocomplete.settings.DsSettingsState,
        project: Project?,
        runtime: DsRuntimeService,
    ) {
        if (settings.contextIncludeClipboard) {
            try {
                val contents = CopyPasteManager.getInstance().contents
                if (contents != null && contents.isDataFlavorSupported(DataFlavor.stringFlavor)) {
                    val str = contents.getTransferData(DataFlavor.stringFlavor) as? String
                    if (!str.isNullOrBlank()) {
                        runtime.recordClipboardSnapshot(str)
                    }
                }
            } catch (_: Throwable) {
            }
        }
        if (settings.contextIncludeGitDiff && project != null && !project.isDisposed) {
            try {
                val docMgr = FileDocumentManager.getInstance()
                val modifiedNames = FileEditorManager.getInstance(project).openFiles
                    .asSequence()
                    .filter { it.isValid && !DsEditorSupport.isSensitiveOrIgnored(project, it) && docMgr.isFileModified(it) }
                    .map { it.name }
                    .distinct()
                    .take(6)
                    .toList()
                if (modifiedNames.isNotEmpty()) {
                    runtime.updateGitDiffSummary("modified: ${modifiedNames.joinToString(", ")}")
                }
            } catch (_: Throwable) {
            }
        }
    }

    private suspend fun <T> runInterruptibleTransport(
        block: (isCancelled: () -> Boolean, registerCancelHook: ((() -> Unit) -> () -> Unit)) -> T,
    ): T = suspendCancellableCoroutine { cont ->
        val cancelled = AtomicBoolean(false)
        val activeCancelRef = AtomicReference<(() -> Unit)?>(null)
        val settled = AtomicBoolean(false)

        cont.invokeOnCancellation {
            cancelled.set(true)
            activeCancelRef.getAndSet(null)?.invoke()
        }

        val hook: (() -> Unit) -> () -> Unit = { cancelFn ->
            activeCancelRef.set(cancelFn)
            if (cancelled.get() || !cont.isActive) {
                cancelFn()
            }
            val unregister: () -> Unit = { activeCancelRef.compareAndSet(cancelFn, null) }
            unregister
        }

        try {
            AppExecutorUtil.getAppExecutorService().execute {
                if (cancelled.get() || !cont.isActive) {
                    settled.compareAndSet(false, true)
                    return@execute
                }
                try {
                    val res = block({ cancelled.get() || !cont.isActive }, hook)
                    if (settled.compareAndSet(false, true) && cont.isActive) {
                        cont.resume(res)
                    }
                } catch (ce: CancellationException) {
                    if (settled.compareAndSet(false, true) && cont.isActive) {
                        cont.resumeWithException(ce)
                    }
                } catch (t: Throwable) {
                    if (settled.compareAndSet(false, true) && cont.isActive) {
                        cont.resumeWithException(t)
                    }
                }
            }
        } catch (t: Throwable) {
            if (settled.compareAndSet(false, true) && cont.isActive) {
                cont.resumeWithException(t)
            }
        }
    }

    private suspend fun awaitFutureWithCoalescerCancel(
        future: CompletableFuture<String?>,
        registration: InFlightCompletionCoalescer.InFlightRegistration,
    ): String? {
        if (future.isDone) {
            return try {
                future.getNow(null)
            } catch (ce: CompletionException) {
                throw (ce.cause ?: ce)
            }
        }
        return suspendCancellableCoroutine { cont ->
            val settled = AtomicBoolean(false)
            cont.invokeOnCancellation {
                if (settled.compareAndSet(false, true)) {
                    registration.markCallerCancelled()
                }
            }
            future.whenComplete { res, err ->
                if (settled.compareAndSet(false, true) && cont.isActive) {
                    if (err != null) {
                        val cause = (err as? CompletionException)?.cause ?: err
                        cont.resumeWithException(cause)
                    } else {
                        cont.resume(res)
                    }
                }
            }
        }
    }

    private suspend fun awaitAdoptedResult(
        adopted: InFlightCompletionCoalescer.AdoptedInFlight,
    ): String? {
        if (adopted.future.isDone) {
            return try {
                adopted.future.getNow(null)
            } catch (_: Throwable) {
                null
            } finally {
                adopted.detach()
            }
        }
        return suspendCancellableCoroutine { cont ->
            val settled = AtomicBoolean(false)
            cont.invokeOnCancellation {
                if (settled.compareAndSet(false, true)) {
                    adopted.detach()
                }
            }
            adopted.future.whenComplete { res, _ ->
                if (settled.compareAndSet(false, true)) {
                    adopted.detach()
                    if (cont.isActive) {
                        cont.resume(res)
                    }
                }
            }
        }
    }

    private suspend fun shouldSuppressAfterFetch(
        editor: Editor,
        isDirectManualCall: Boolean,
        preferIdeLookupOnTab: Boolean,
    ): Boolean {
        if (isDirectManualCall || !preferIdeLookupOnTab) return false
        return readAction {
            editor.isDisposed || DsIdeCompletionConflictDetector.isIdeLookupOrTemplateActive(editor)
        }
    }

    private fun formatFimSuggestion(
        rawText: String,
        snapshot: DocumentSnapshot,
        caretOffset: Int,
        braceCtx: BraceContext,
        postProcessOpts: PostProcessOptions,
    ): String {
        val cleaned = PostProcessor.cleanCompletion(rawText, postProcessOpts.multiLine)
        val processed = PostProcessor.postProcessCompletion(
            cleaned = cleaned,
            doc = snapshot,
            caretOffset = caretOffset,
            options = postProcessOpts,
            braceCtx = braceCtx,
        )
        val normalized = PostProcessor.normalizeForIdeaDocument(processed)
        return reconcileReplacePartialWordForInlineElement(
            processed = normalized,
            doc = snapshot,
            caretOffset = caretOffset,
            replacePartialWord = postProcessOpts.replacePartialWord,
        ).first
    }

    private fun adjustCommentToCodeAlignment(
        processed: String,
        snap: CompletionReadSnapshot,
    ): String {
        if (snap.beforeOnLine.trim().isNotEmpty() && !processed.startsWith("\n")) {
            val curIndent = snap.curLineText.takeWhile { it == ' ' || it == '\t' }
            val lines = processed.split('\n')
            val hasLaterIndent = lines.drop(1).any { line ->
                line.isNotEmpty() && (line[0] == ' ' || line[0] == '\t') && line.trim().isNotEmpty()
            }
            return when {
                lines.first().let { it.isNotEmpty() && (it[0] == ' ' || it[0] == '\t') } -> "\n$processed"
                hasLaterIndent || lines.size == 1 -> "\n$curIndent$processed"
                else -> "\n" + lines.joinToString("\n") { line ->
                    if (line.trim().isNotEmpty()) "$curIndent$line" else line
                }
            }
        }
        return PostProcessor.alignCommentBlockToPrecedingIndent(
            finalText = processed,
            doc = snap.snapshot,
            caretOffset = snap.caretOffset,
            precedingCommentIndent = snap.precedingCommentIndent,
        )
    }

    private fun emitSuggestion(
        runtime: DsRuntimeService,
        initial: InitialReadSnapshot,
        finalText: String,
        syntaxHighlight: Boolean,
        bumpShownStat: Boolean = true,
    ): InlineCompletionSuggestion {
        val normalized = PostProcessor.normalizeForIdeaDocument(finalText)
        if (normalized.isEmpty()) return InlineCompletionSuggestion.Empty
        if (bumpShownStat) {
            runtime.telemetry.bumpCompletions()
        }
        val settings = DsSettingsService.getInstanceOrNull()?.state
        val rawBeforePrefixCheck = if (settings?.replacePartialWord == true) {
            reconcileReplacePartialWordForInlineElement(
                processed = normalized,
                doc = initial.snapshot,
                caretOffset = initial.caretOffset,
                replacePartialWord = true,
            ).second
        } else {
            false
        }
        runtime.setLastSuggestion(
            PendingSuggestion(
                uri = initial.snapshot.uri,
                anchorOffset = initial.caretOffset,
                text = normalized,
                line = initial.lineNumber,
                linePrefix = initial.linePrefix,
                replacePartialWordReplacesPrefix = rawBeforePrefixCheck,
            ),
        )
        runtime.nudgeTracker.recordShown(
            uri = initial.snapshot.uri,
            line = initial.lineNumber,
            linePrefix = initial.linePrefix,
            text = normalized,
        )
        val elements = DsSyntaxHighlighter.buildElements(
            text = normalized,
            language = initial.language,
            project = initial.project,
            virtualFile = initial.virtualFile,
            enabled = syntaxHighlight,
        )
        return InlineCompletionSingleSuggestion.build {
            if (elements.isEmpty()) {
                emit(InlineCompletionGrayTextElement(normalized))
            } else {
                for (el in elements) {
                    emit(el)
                }
            }
        }
    }

    private fun triggerSpeculativePrefetch(
        environment: InlineCompletionInsertEnvironment,
        elements: List<InlineCompletionElement>,
        runtime: DsRuntimeService,
    ) {
        val settings = DsSettingsService.getInstanceOrNull()?.state ?: return
        if (!settings.enabled || !settings.cacheEnabled || runtime.isSnoozed()) return

        val editor = environment.editor
        if (editor.isDisposed || editor.isViewer || !editor.document.isWritable || editor.selectionModel.hasSelection()) {
            return
        }

        val fallbackKey = settings.apiKeyFallback.orEmpty()
        if (DsCredentialStore.isSafeLoaded() && DsCredentialStore.resolveApiKeySafe(fallbackKey).isEmpty()) {
            return
        }

        val insertedFromElements = elements.joinToString("") { it.text }
        val taskSnapshot = runReadActionBlocking {
            if (editor.isDisposed || editor.isViewer || !editor.document.isWritable || editor.selectionModel.hasSelection()) {
                return@runReadActionBlocking null
            }
            if (settings.preferIdeLookupOnTab &&
                DsIdeCompletionConflictDetector.isIdeLookupOrTemplateActive(editor)
            ) {
                return@runReadActionBlocking null
            }

            val vf = DsEditorSupport.resolveFile(editor)
            val psiFile = environment.file
            if (DsEditorSupport.isSensitiveOrIgnored(editor.project, vf, psiFile)) {
                return@runReadActionBlocking null
            }
            val uri = DsEditorSupport.resolveUri(vf, psiFile)
            if (uri.isEmpty() || runtime.isTransforming(uri)) {
                return@runReadActionBlocking null
            }

            val languageId = DsEditorSupport.resolveLanguageId(psiFile, vf)
            if (languageId.isNotEmpty() && settings.isLanguageDisabled(languageId)) {
                return@runReadActionBlocking null
            }

            val doc = editor.document
            val docText = doc.text
            val insertedText = insertedFromElements.ifEmpty {
                val range = environment.insertedRange
                if (range.startOffset in 0..range.endOffset && range.endOffset <= docText.length) {
                    docText.substring(range.startOffset, range.endOffset)
                } else {
                    ""
                }
            }
            if (insertedText.isBlank()) return@runReadActionBlocking null

            val caretOffset = editor.caretModel.offset.coerceIn(0, docText.length)
            val project = editor.project
            val indentOpts = if (psiFile.isValid) {
                try {
                    CodeStyle.getIndentOptions(psiFile)
                } catch (e: ProcessCanceledException) {
                    throw e
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Throwable) {
                    null
                }
            } else {
                null
            }
            val indentSize = indentOpts?.INDENT_SIZE?.takeIf { it > 0 }
                ?: editor.settings.getTabSize(project).coerceAtLeast(1)
            val useTabs = indentOpts?.USE_TAB_CHARACTER
                ?: editor.settings.isUseTabCharacter(project)

            val plan = SpeculativePrefetchPlanner.planAfterInsertion(
                documentText = docText,
                caretOffsetAfterInsert = caretOffset,
                insertedText = insertedText,
                languageId = languageId,
                indentSize = indentSize,
                useTabs = useTabs,
            ) ?: return@runReadActionBlocking null

            val effectiveModel = settings.effectiveModel()
            val lengthMode = settings.effectiveCompletionLengthMode()
            val cacheModelKey = "$effectiveModel|${settings.effectiveApiBase()}|${lengthMode.value}"

            if (runtime.cache.getFastHit(cacheModelKey, uri, plan.line, plan.linePrefix, plan.suffixHead) != null) {
                return@runReadActionBlocking null
            }
            if (runtime.coalescer.hasCompatibleInFlight(cacheModelKey, uri, plan.line, plan.linePrefix, plan.suffixHead)) {
                return@runReadActionBlocking null
            }

            val psiCtx = if (settings.enableJavaPsiContext && languageId == "java") {
                runtime.getLatestPsiContextForUri(uri) ?: JavaPsiContextExtractor.JavaPsiContext()
            } else {
                JavaPsiContextExtractor.JavaPsiContext()
            }

            SpeculativePrefetchSnapshot(
                uri = uri,
                fileName = DsEditorSupport.resolveFileName(vf, psiFile),
                languageId = languageId,
                project = project,
                virtualFile = vf,
                plan = plan,
                cacheModelKey = cacheModelKey,
                lengthMode = lengthMode,
                contextOpts = settings.toContextOptions(),
                baseTransportConfig = settings.toTransportConfig(apiKey = ""),
                userMaxTokens = settings.maxTokens,
                multiLine = settings.multiLine,
                apiKeyFallback = fallbackKey,
                recentEdits = runtime.recentEdits.getAllRecent(),
                psiCtx = psiCtx,
            )
        } ?: return

        if (!runtime.tryAcquireSpeculativePrefetchSlot()) {
            return
        }

        val cancelRequested = AtomicBoolean(false)
        val streamCancelRef = AtomicReference<(() -> Unit)?>(null)
        val registration = runtime.coalescer.register(
            model = taskSnapshot.cacheModelKey,
            uri = taskSnapshot.uri,
            line = taskSnapshot.plan.line,
            linePrefix = taskSnapshot.plan.linePrefix,
            suffixHead = taskSnapshot.plan.suffixHead,
            speculative = true,
            cancelRequest = {
                cancelRequested.set(true)
                streamCancelRef.getAndSet(null)?.invoke()
            },
        )
        val registerHook: (() -> Unit) -> () -> Unit = { fn ->
            streamCancelRef.set(fn)
            if (cancelRequested.get()) {
                fn()
            }
            val unregister: () -> Unit = { streamCancelRef.compareAndSet(fn, null) }
            unregister
        }

        try {
            AppExecutorUtil.getAppExecutorService().execute {
                var finalRaw: String? = null
                try {
                    if (cancelRequested.get() || runtime.isTransforming(taskSnapshot.uri)) {
                        return@execute
                    }
                    val apiKey = DsCredentialStore.resolveApiKey(taskSnapshot.apiKeyFallback)
                    if (apiKey.isEmpty() || cancelRequested.get()) {
                        return@execute
                    }

                    val virtualSnapshot = DocumentSnapshot(
                        uri = taskSnapshot.uri,
                        fileName = taskSnapshot.fileName,
                        text = taskSnapshot.plan.virtualDocumentText,
                        languageId = taskSnapshot.languageId,
                    )
                    val virtualOffset = taskSnapshot.plan.virtualCaretOffset
                    if (PolyglotContextEngine.shouldSkip(virtualSnapshot, virtualOffset, taskSnapshot.contextOpts)) {
                        return@execute
                    }
                    if (PolyglotContextEngine.isCommentBlock(virtualSnapshot, virtualOffset, taskSnapshot.contextOpts)) {
                        return@execute
                    }

                    val braceCtx = BraceReconciler.analyzeCursorBraceContext(virtualSnapshot, virtualOffset)
                    val scopePlan = CompletionScopePlanner.plan(
                        doc = virtualSnapshot,
                        caretOffset = virtualOffset,
                        braceCtx = braceCtx,
                        isComment = false,
                        isDirectCall = false,
                        mode = taskSnapshot.lengthMode,
                        userMaxTokens = taskSnapshot.userMaxTokens,
                        multiLineEnabled = taskSnapshot.multiLine,
                    )
                    val phaseA = taskSnapshot.project?.let { proj ->
                        runReadActionBlocking {
                            if (cancelRequested.get() || proj.isDisposed) {
                                null
                            } else {
                                val safeVf = taskSnapshot.virtualFile?.takeIf { it.isValid }
                                IdeaCrossFileBridge.discoverPhaseA(
                                    project = proj,
                                    currentFile = safeVf,
                                    currentUri = taskSnapshot.uri,
                                    currentFileName = taskSnapshot.fileName,
                                    currentLanguageId = taskSnapshot.languageId,
                                    currentText = virtualSnapshot.text,
                                    caretOffset = virtualOffset,
                                    runtime = runtime,
                                )
                            }
                        }
                    }
                    if (cancelRequested.get()) return@execute
                    val neighbors = if (phaseA != null) {
                        IdeaCrossFileBridge.loadPhaseB(
                            phaseA = phaseA,
                            runtime = runtime,
                            isCancelled = { cancelRequested.get() },
                        )
                    } else {
                        emptyList()
                    }
                    if (cancelRequested.get()) return@execute

                    val fimPayload = PolyglotContextEngine.buildFIM(
                        doc = virtualSnapshot,
                        caretOffset = virtualOffset,
                        opts = taskSnapshot.contextOpts,
                        neighbors = neighbors,
                        recentEdits = taskSnapshot.recentEdits,
                        psiTypeContext = taskSnapshot.psiCtx.relatedTypesLine,
                        psiScopeOverride = taskSnapshot.psiCtx.scopeChain.ifBlank { null },
                        psiOutlineOverride = taskSnapshot.psiCtx.classOutline.ifBlank { null },
                    )
                    val cacheKey = runtime.cache.cacheKey(
                        fimPayload.prompt,
                        fimPayload.suffix,
                        taskSnapshot.cacheModelKey,
                    )
                    val existing = runtime.cache.getExact(cacheKey)
                    if (!existing.isNullOrBlank()) {
                        finalRaw = existing
                        return@execute
                    }
                    if (cancelRequested.get()) return@execute

                    val transportCfg = taskSnapshot.baseTransportConfig.copy(
                        apiKey = apiKey,
                        maxTokens = scopePlan.maxTokens,
                        multiLine = scopePlan.multiLine,
                        timeoutMs = minOf(taskSnapshot.baseTransportConfig.timeoutMs, 10_000),
                        scopePlan = scopePlan,
                    )
                    val raw = runtime.transport.evaluateFIM(
                        prompt = fimPayload.prompt,
                        suffix = fimPayload.suffix,
                        cfg = transportCfg,
                        languageId = taskSnapshot.languageId,
                        braceCtx = braceCtx,
                        isCancelled = { cancelRequested.get() },
                        registerCancelHook = registerHook,
                        supersedePrevious = false,
                    )
                    if (!cancelRequested.get() && !raw.isNullOrBlank()) {
                        val processed = formatFimSuggestion(
                            rawText = raw,
                            snapshot = virtualSnapshot,
                            caretOffset = virtualOffset,
                            braceCtx = braceCtx,
                            postProcessOpts = PostProcessOptions(
                                multiLine = scopePlan.multiLine,
                                replacePartialWord = false,
                                scopePlan = scopePlan,
                            ),
                        )
                        if (processed.isNotEmpty() && !cancelRequested.get()) {
                            runtime.cache.put(
                                key = cacheKey,
                                text = processed,
                                model = taskSnapshot.cacheModelKey,
                                uri = taskSnapshot.uri,
                                line = taskSnapshot.plan.line,
                                linePrefix = taskSnapshot.plan.linePrefix,
                                suffixHead = taskSnapshot.plan.suffixHead,
                            )
                            runtime.telemetry.addTokensUsed(((processed.length + 3) / 4).toLong())
                            finalRaw = processed
                        }
                    }
                } catch (e: ProcessCanceledException) {
                    throw e
                } catch (ce: CancellationException) {
                    throw ce
                } catch (_: Throwable) {
                } finally {
                    registration.complete(if (cancelRequested.get()) null else finalRaw)
                }
            }
        } catch (t: Throwable) {
            registration.complete(null)
            if (t is ProcessCanceledException || t is CancellationException) {
                throw t
            }
        }
    }

    private fun extractEditor(event: InlineCompletionEvent): Editor? = when (event) {
        is InlineCompletionEvent.DocumentChange -> event.editor
        is InlineCompletionEvent.DirectCall -> event.editor
        is InlineCompletionEvent.Backspace -> event.editor
        is InlineCompletionEvent.SuggestionInserted -> event.editor
        is InlineCompletionEvent.LookupChange -> event.editor
        is DsPostLookupInlineEvent -> event.editor
        else -> null
    }

    private data class DebounceProbe(
        val skipImmediate: Boolean,
        val uri: String = "",
        val line: Int = 0,
        val linePrefix: String = "",
        val suffixHead: String = "",
        val prevLines: List<String> = emptyList(),
    )

    private data class InitialReadSnapshot(
        val snapshot: DocumentSnapshot,
        val project: Project?,
        val virtualFile: VirtualFile?,
        val language: Language?,
        val docModStamp: Long,
        val caretOffset: Int,
        val lineNumber: Int,
        val curLineText: String,
        val beforeOnLine: String,
        val afterOnLine: String,
        val linePrefix: String,
        val suffixHead: String,
        val neighborPhaseA: PhaseAResult,
        val diagnosticsContext: String,
        val lookupItemString: String?,
    )

    private data class CompletionReadSnapshot(
        val snapshot: DocumentSnapshot,
        val caretOffset: Int,
        val lineNumber: Int,
        val curLineText: String,
        val beforeOnLine: String,
        val braceCtx: BraceContext,
        val fimPayload: com.dsautocomplete.core.context.FimPromptPayload,
        val isComment: Boolean,
        val precedingCommentIndent: String,
        val scopePlan: CompletionScopePlan,
    )

    private data class SpeculativePrefetchSnapshot(
        val uri: String,
        val fileName: String,
        val languageId: String,
        val project: Project?,
        val virtualFile: VirtualFile?,
        val plan: SpeculativePrefetchPlan,
        val cacheModelKey: String,
        val lengthMode: CompletionLengthMode,
        val contextOpts: ContextOptions,
        val baseTransportConfig: com.dsautocomplete.core.transport.TransportConfig,
        val userMaxTokens: Int,
        val multiLine: Boolean,
        val apiKeyFallback: String,
        val recentEdits: List<RecentEdit>,
        val psiCtx: JavaPsiContextExtractor.JavaPsiContext,
    )

    companion object {
        internal fun applyAutoImportForInsertedSpan(
            editor: Editor,
            project: Project?,
            vf: VirtualFile?,
            psiFile: com.intellij.psi.PsiFile?,
            uri: String,
            insertedText: String,
            insertStartOffset: Int,
            insertEndOffset: Int,
            runtime: DsRuntimeService,
        ) {
            try {
                val doc = editor.document
                if (!doc.isWritable || insertedText.isBlank()) return
                val languageId = DsEditorSupport.resolveLanguageId(psiFile, vf)
                val fullNow = doc.text
                val textWithoutInsert = if (insertStartOffset in 0..insertEndOffset && insertEndOffset <= fullNow.length) {
                    fullNow.substring(0, insertStartOffset) + fullNow.substring(insertEndOffset)
                } else {
                    fullNow
                }
                val baseSnap = DocumentSnapshot(
                    uri = uri,
                    fileName = DsEditorSupport.resolveFileName(vf, psiFile),
                    text = textWithoutInsert,
                    languageId = languageId,
                )
                val neighbors = collectOpenNeighborSnapshotsStatic(project, vf, runtime)
                val psiClassLookup: ((String) -> String?)? = if (project != null && !project.isDisposed && !DumbService.isDumb(project)) {
                    { sym -> resolveUniqueProjectJvmClassFqnStatic(project, sym) }
                } else {
                    null
                }
                val spec: AutoImportSpec = DsAutoImportResolver.resolve(
                    doc = baseSnap,
                    newCode = insertedText,
                    neighbors = neighbors,
                    psiClassFqnLookup = psiClassLookup,
                ) ?: return

                if (spec.insertOffset > insertStartOffset) return
                if (spec.isMergeReplacement) {
                    val rs = spec.replaceStartOffset!!
                    val re = spec.replaceEndOffset!!
                    if (re <= insertStartOffset && re <= doc.textLength) {
                        doc.replaceString(rs, re, spec.insertText)
                    }
                } else if (spec.insertOffset <= doc.textLength) {
                    doc.insertString(spec.insertOffset, spec.insertText)
                }
                runtime.showTransientStatus("DS: 已自动导入 ${spec.symbol}", autoClearMs = 2200L)
            } catch (_: Throwable) {
            }
        }

        private fun collectOpenNeighborSnapshotsStatic(
            project: Project?,
            currentFile: VirtualFile?,
            runtime: DsRuntimeService,
        ): List<NeighborFileSnapshot> {
            if (project == null || project.isDisposed) return emptyList()
            val openFiles = FileEditorManager.getInstance(project).openFiles
            if (openFiles.isEmpty()) return emptyList()
            val docManager = FileDocumentManager.getInstance()
            val result = ArrayList<NeighborFileSnapshot>(4)
            for (vf in openFiles) {
                if (vf == currentFile || !vf.isValid || vf.isDirectory || vf.length > 200_000L) continue
                if (DsEditorSupport.isSensitiveOrIgnored(project, vf)) continue
                val doc = docManager.getCachedDocument(vf) ?: continue
                val langId = DsEditorSupport.resolveLanguageId(null, vf)
                result.add(
                    runtime.getOrCreateNeighborSnapshot(
                        uri = vf.url,
                        fileName = vf.name,
                        languageId = langId,
                        modStamp = doc.modificationStamp,
                        textProvider = { doc.text },
                    ),
                )
                if (result.size >= 6) break
            }
            return result
        }

        private fun resolveUniqueProjectJvmClassFqnStatic(project: Project, shortName: String): String? {
            return try {
                val scope = GlobalSearchScope.projectScope(project)
                val classes = PsiShortNamesCache.getInstance(project).getClassesByName(shortName, scope)
                val fqns = classes.mapNotNull { it.qualifiedName }.distinct()
                if (fqns.size == 1) {
                    fqns[0]
                } else if (fqns.isEmpty()) {
                    JavaPsiFacade.getInstance(project)
                        .findClasses("java.util.$shortName", GlobalSearchScope.allScope(project))
                        .firstOrNull()?.qualifiedName
                } else {
                    null
                }
            } catch (_: Throwable) {
                null
            }
        }

        fun reconcileReplacePartialWordForInlineElement(
            processed: String,
            doc: DocumentSnapshot,
            caretOffset: Int,
            replacePartialWord: Boolean,
        ): Pair<String, Boolean> {
            if (!replacePartialWord || processed.isEmpty()) return processed to false
            val safeOffset = caretOffset.coerceIn(0, doc.normalizedText.length)
            val pos = doc.positionAt(safeOffset)
            val line = doc.lineAt(pos.line)
            val before = line.substring(0, pos.character.coerceIn(0, line.length))
            val wordMatch = Regex("[A-Za-z0-9_\$]+\\z").find(before) ?: return processed to false
            val partialWord = wordMatch.value
            if (processed.startsWith(partialWord) && processed.length > partialWord.length) {
                return processed.substring(partialWord.length) to false
            }
            val replacesWithIdent = Regex("^[A-Za-z0-9_\$]").containsMatchIn(processed)
            return processed to replacesWithIdent
        }
    }
}

data class SpeculativePrefetchPlan(
    val virtualLine: Int,
    val virtualLinePrefix: String,
    val virtualSuffixHead: String,
    val virtualPrefixText: String,
    val virtualSuffixText: String,
    val virtualDocumentText: String,
    val virtualCaretOffset: Int,
    val alreadyOnNewLine: Boolean = false,
) {
    val line: Int get() = virtualLine
    val linePrefix: String get() = virtualLinePrefix
    val suffixHead: String get() = virtualSuffixHead
}

object SpeculativePrefetchPlanner {
    private const val MIN_MEANINGFUL_CHARS = 6
    private const val MAX_VIRTUAL_PREFIX_CHARS = 4000
    private const val MAX_VIRTUAL_SUFFIX_CHARS = 1500
    private val INDENT_SUITE_LANGS = setOf("python", "nim", "coffeescript")

    fun planAfterInsertion(
        documentText: String,
        caretOffsetAfterInsert: Int,
        insertedText: String,
        languageId: String,
        indentSize: Int = 4,
        useTabs: Boolean = false,
    ): SpeculativePrefetchPlan? {
        if (documentText.isEmpty() || caretOffsetAfterInsert !in 0..documentText.length) {
            return null
        }
        val insertedNorm = if ('\r' in insertedText) {
            insertedText.replace("\r\n", "\n").replace('\r', '\n')
        } else {
            insertedText
        }
        if (insertedNorm.isBlank()) return null

        val normLang = DsConstants.normalizeLanguageId(languageId)
        val trimmedInsertedCode = CodeLexer.stripTrailingLineComment(insertedNorm, normLang).trimEnd()
        val opensBlockTail = trimmedInsertedCode.endsWith("{") ||
            (normLang in INDENT_SUITE_LANGS && DsConstants.RE_PY_BLOCK_LINE.matches(trimmedInsertedCode))
        val minMeaningful = if (opensBlockTail) 3 else MIN_MEANINGFUL_CHARS
        val meaningfulCount = insertedNorm.count { it.isLetterOrDigit() || it == '_' || it == '$' }
        if (meaningfulCount < minMeaningful) return null

        val rawBefore = documentText.substring(0, caretOffsetAfterInsert)
        val rawAfter = documentText.substring(caretOffsetAfterInsert)
        val beforeCaret = if ('\r' in rawBefore) rawBefore.replace("\r\n", "\n").replace('\r', '\n') else rawBefore
        val afterCaret = if ('\r' in rawAfter) rawAfter.replace("\r\n", "\n").replace('\r', '\n') else rawAfter
        if (beforeCaret.isBlank()) return null

        val beforeLines = beforeCaret.split('\n')
        val curLineIdx = beforeLines.lastIndex
        val curLineBeforeCaret = beforeLines.last()
        val afterCaretOnLine = afterCaret.substringBefore('\n')

        val isMultilineInsert = '\n' in insertedNorm
        val insTailLine = insertedNorm.substringAfterLast('\n')
        val alreadyOnNewLine = isMultilineInsert && curLineBeforeCaret.isBlank() && insTailLine.isBlank()

        val insScan = CodeLexer.scanCodeBrackets(insertedNorm, normLang)
        if (insScan.unterminatedString || insScan.endState.inBlockComment || insScan.endState.inTextBlock) {
            return null
        }
        if (insScan.parenDelta > 0 || insScan.bracketDelta > 0) {
            return null
        }

        val beforeScan = CodeLexer.scanCodeBrackets(beforeCaret, normLang)
        if (beforeScan.unterminatedString ||
            beforeScan.endState.inBlockComment ||
            beforeScan.endState.inTextBlock ||
            beforeScan.endState.quote != null ||
            beforeScan.endState.templateBacktick
        ) {
            return null
        }
        if (beforeScan.parenDelta != 0 || beforeScan.bracketDelta != 0) {
            return null
        }

        val completedStatementLine = if (alreadyOnNewLine) {
            val insLines = insertedNorm.split('\n')
            insLines.dropLast(1).lastOrNull { it.isNotBlank() }
                ?: beforeLines.dropLast(1).lastOrNull { it.isNotBlank() }
                ?: return null
        } else {
            curLineBeforeCaret
        }

        if (isCommentOnlyLine(completedStatementLine, normLang)) {
            return null
        }
        val codeTail = CodeLexer.stripTrailingLineComment(completedStatementLine, normLang).trimEnd()
        if (codeTail.isBlank()) {
            return null
        }

        val insertedHasExecutableCode = insertedNorm.split('\n').any { line ->
            !isCommentOnlyLine(line, normLang) &&
                CodeLexer.stripTrailingLineComment(line, normLang).isNotBlank()
        }
        if (!insertedHasExecutableCode) {
            return null
        }

        if (codeTail.endsWith("}")) {
            return null
        }

        if (isMultilineInsert) {
            if (alreadyOnNewLine) {
                val nonBlankInsLines = insertedNorm.split('\n').count { it.isNotBlank() }
                if (nonBlankInsLines >= 2 && insScan.braceDelta > 0) {
                    return null
                }
            } else if (insScan.braceDelta > 0) {
                return null
            }
        }

        val opensBlock = codeTail.endsWith("{") ||
            (normLang in INDENT_SUITE_LANGS && DsConstants.RE_PY_BLOCK_LINE.matches(codeTail))

        if (!opensBlock && !codeTail.endsWith(";")) {
            if (DsConstants.RE_INCOMPLETE_TAIL.containsMatchIn(codeTail)) {
                val looksLikeGenericClose = codeTail.endsWith(">") &&
                    !codeTail.endsWith("->") &&
                    !codeTail.endsWith("=>") &&
                    codeTail.length >= 2 &&
                    !codeTail[codeTail.length - 2].isWhitespace() &&
                    '<' in codeTail
                if (!looksLikeGenericClose) {
                    return null
                }
            }
        }

        val afterTrim = afterCaretOnLine.trim()
        val isAutoClosedBracePair = !alreadyOnNewLine && codeTail.endsWith("{") && afterTrim == "}"
        if (afterTrim.isNotEmpty() && !isAutoClosedBracePair) {
            return null
        }

        if (alreadyOnNewLine) {
            val cleanAfter = cleanAfterNewlineTail(afterCaret, afterCaretOnLine)
            val virtualDoc = beforeCaret + cleanAfter
            val prefixWindow = boundedTail(beforeCaret, MAX_VIRTUAL_PREFIX_CHARS)
            val suffixWindow = boundedHead(cleanAfter, MAX_VIRTUAL_SUFFIX_CHARS)
            return SpeculativePrefetchPlan(
                virtualLine = curLineIdx,
                virtualLinePrefix = curLineBeforeCaret,
                virtualSuffixHead = suffixWindow.take(200),
                virtualPrefixText = prefixWindow,
                virtualSuffixText = suffixWindow,
                virtualDocumentText = virtualDoc,
                virtualCaretOffset = beforeCaret.length,
                alreadyOnNewLine = true,
            )
        }

        val baseIndent = completedStatementLine.takeWhile { it == ' ' || it == '\t' }
        val indentUnit = if (useTabs) "\t" else " ".repeat(indentSize.coerceIn(1, 8))
        val nextIndent = if (opensBlock) baseIndent + indentUnit else baseIndent
        val syntheticBefore = "$beforeCaret\n$nextIndent"
        val syntheticAfter = if (isAutoClosedBracePair) {
            val restAfterLine = if ('\n' in afterCaret) "\n" + afterCaret.substringAfter('\n') else ""
            "\n$baseIndent}$restAfterLine"
        } else {
            cleanAfterNewlineTail(afterCaret, afterCaretOnLine)
        }

        val virtualDoc = syntheticBefore + syntheticAfter
        val prefixWindow = boundedTail(syntheticBefore, MAX_VIRTUAL_PREFIX_CHARS)
        val suffixWindow = boundedHead(syntheticAfter, MAX_VIRTUAL_SUFFIX_CHARS)

        return SpeculativePrefetchPlan(
            virtualLine = curLineIdx + 1,
            virtualLinePrefix = nextIndent,
            virtualSuffixHead = suffixWindow.take(200),
            virtualPrefixText = prefixWindow,
            virtualSuffixText = suffixWindow,
            virtualDocumentText = virtualDoc,
            virtualCaretOffset = syntheticBefore.length,
            alreadyOnNewLine = false,
        )
    }

    private fun isCommentOnlyLine(line: String, normLang: String): Boolean {
        if (CodeLexer.isCommentLine(line, normLang)) return true
        val t = line.trim()
        if (t.isEmpty()) return false
        return t.startsWith("/*") && t.endsWith("*/")
    }

    private fun cleanAfterNewlineTail(afterCaret: String, afterCaretOnLine: String): String {
        if (afterCaretOnLine.isEmpty()) return afterCaret
        return if ('\n' in afterCaret) "\n" + afterCaret.substringAfter('\n') else ""
    }

    private fun boundedTail(text: String, maxChars: Int): String =
        if (text.length > maxChars) text.substring(text.length - maxChars) else text

    private fun boundedHead(text: String, maxChars: Int): String =
        if (text.length > maxChars) text.substring(0, maxChars) else text
}

/**
 * Pure helper for Phase 4 Progressive Streaming Emit:
 * Extracts & validates a syntax-safe first line at TTFT (`\n` boundary) via a balanced 2-line sentinel probe
 * through [PostProcessor.postProcessCompletion], and reconciles the remaining tail when the full multi-line
 * stream completes (falling back cleanly to the legal first line if post-processing altered line 0).
 */
object ProgressiveStreamHelper {
    private const val PROBE_SENTINEL = "__DS_PROG_SENTINEL__"

    data class ProgressiveReconcileResult(
        val tailToEmit: String?,
        val effectiveVisibleText: String,
        val textToCache: String,
        val fellBackToFirstLine: Boolean,
    )

    private fun cleanStreamingTagsPreserveTrailingNewline(rawText: String): String {
        return PostProcessor.normalizeForIdeaDocument(rawText)
            .replace(DsConstants.RE_DSML_TAIL, "")
            .replace(DsConstants.RE_CURSOR_TAG, "")
            .replace(DsConstants.RE_FIM_END, "")
            .replace(DsConstants.RE_FIM_BEGIN, "")
            .replace(DsConstants.RE_FIM_HOLE, "")
            .replace(DsConstants.RE_EOS, "")
            .replace(DsConstants.RE_EOF, "")
    }

    fun hasCompleteFirstCodeLine(rawAccumulated: String): Boolean {
        if (rawAccumulated.isEmpty()) return false
        val cleaned = cleanStreamingTagsPreserveTrailingNewline(rawAccumulated)
        val firstNonWs = cleaned.indexOfFirst { !it.isWhitespace() }
        if (firstNonWs < 0) return false
        return cleaned.indexOf('\n', firstNonWs) >= 0
    }

    fun extractFirstLinePreview(
        rawAccumulated: String,
        snapshot: DocumentSnapshot,
        caretOffset: Int,
        curLineText: String,
        beforeOnLine: String,
        afterOnLine: String,
        braceCtx: BraceContext,
        postProcessOpts: PostProcessOptions,
        progressiveEnabled: Boolean = true,
    ): String? {
        if (!progressiveEnabled || !postProcessOpts.multiLine || postProcessOpts.replacePartialWord) {
            return null
        }
        if (afterOnLine.trim().isNotEmpty()) {
            return null
        }
        if (rawAccumulated.trimStart().startsWith("```")) {
            return null
        }

        val cleaned = cleanStreamingTagsPreserveTrailingNewline(rawAccumulated)
        val firstNonWs = cleaned.indexOfFirst { !it.isWhitespace() }
        if (firstNonWs < 0) return null
        val nlAfterFirst = cleaned.indexOf('\n', firstNonWs)
        if (nlAfterFirst < 0) return null

        val rawFirstSegment = cleaned.substring(0, nlAfterFirst).trimEnd { it == ' ' || it == '\t' }
        if (rawFirstSegment.isBlank()) return null

        // Avoid 1d single-line vs multi-line leading-space dedup divergence
        if (beforeOnLine.trim().isNotEmpty() && beforeOnLine.endsWith(" ") && rawFirstSegment.startsWith(" ")) {
            return null
        }

        val normLang = DsConstants.normalizeLanguageId(
            snapshot.languageId.ifBlank { snapshot.fileName.substringAfterLast('.', "") },
        )
        val firstCodeLine = rawFirstSegment.substringAfterLast('\n')
        if (CodeLexer.isCommentLine(firstCodeLine, normLang) || DsConstants.RE_ANNOTATION_LINE.matches(firstCodeLine)) {
            return null
        }

        val lineScan = CodeLexer.scanCodeBrackets(firstCodeLine, normLang, braceCtx.prefixEndState)
        if (lineScan.unterminatedString || lineScan.endState.inBlockComment || lineScan.endState.inTextBlock) {
            return null
        }
        if (lineScan.parenDelta != 0 || lineScan.bracketDelta != 0 || lineScan.braceDelta < 0) {
            return null
        }
        if (braceCtx.isBraceLang && braceCtx.inCodeContext) {
            val initTplDepth = braceCtx.prefixEndState?.templateExprBraceStack?.size ?: 0
            if (lineScan.endState.templateExprBraceStack.size > initTplDepth) {
                return null
            }
        }

        val baseIndent = curLineText.takeWhile { it == ' ' || it == '\t' }
        val innerIndent = if (lineScan.braceDelta > 0) "$baseIndent    " else baseIndent
        val closers = if (lineScan.braceDelta > 0) "\n$baseIndent" + "}".repeat(lineScan.braceDelta) else ""
        val probeInput = "$rawFirstSegment\n$innerIndent$PROBE_SENTINEL;$closers"

        val probeProcessed = PostProcessor.postProcessCompletion(
            cleaned = probeInput,
            doc = snapshot,
            caretOffset = caretOffset,
            options = postProcessOpts.copy(
                multiLine = true,
                replacePartialWord = false,
                scopePlan = null,
            ),
            braceCtx = braceCtx,
        )
        val sentinelIdx = probeProcessed.indexOf(PROBE_SENTINEL)
        if (sentinelIdx <= 0) return null
        val nlBeforeSentinel = probeProcessed.lastIndexOf('\n', sentinelIdx)
        if (nlBeforeSentinel <= 0) return null

        val formattedFirstLine = PostProcessor.normalizeForIdeaDocument(
            probeProcessed.substring(0, nlBeforeSentinel),
        )
        if (formattedFirstLine.isBlank()) return null

        val scopePlan = postProcessOpts.scopePlan
        if (scopePlan != null) {
            val scopeTrimmed = CompletionScopePlanner.trimPostProcessedToScope(
                probeProcessed,
                snapshot,
                caretOffset,
                braceCtx,
                scopePlan,
            )
            if (!scopeTrimmed.startsWith(formattedFirstLine)) {
                return null
            }
        }
        return formattedFirstLine
    }

    data class TailPendingDecision(
        val shouldEmitTail: Boolean,
        val updatedPending: PendingSuggestion?,
    )

    fun reconcilePendingAfterStreamTail(
        uri: String,
        firstEmitted: String,
        tail: String,
        curPending: PendingSuggestion?,
        initialCaretOffset: Int,
        liveCaretOffset: Int,
        typedSinceInitialCaret: String?,
        liveLine: Int,
        liveLinePrefix: String,
        isSessionDisposed: Boolean = false,
    ): TailPendingDecision {
        if (tail.isEmpty() || isSessionDisposed) {
            return TailPendingDecision(shouldEmitTail = false, updatedPending = null)
        }
        if (curPending != null &&
            curPending.uri == uri &&
            curPending.text.isNotEmpty() &&
            firstEmitted.endsWith(curPending.text)
        ) {
            val expectedOffset = initialCaretOffset + (firstEmitted.length - curPending.text.length)
            if (typedSinceInitialCaret != null &&
                (liveCaretOffset != expectedOffset || !firstEmitted.startsWith(typedSinceInitialCaret))
            ) {
                return TailPendingDecision(shouldEmitTail = false, updatedPending = null)
            }
            return TailPendingDecision(
                shouldEmitTail = true,
                updatedPending = curPending.copy(text = curPending.text + tail),
            )
        }
        if (curPending == null &&
            typedSinceInitialCaret != null &&
            liveCaretOffset - initialCaretOffset == firstEmitted.length &&
            typedSinceInitialCaret == firstEmitted
        ) {
            return TailPendingDecision(
                shouldEmitTail = true,
                updatedPending = PendingSuggestion(
                    uri = uri,
                    anchorOffset = liveCaretOffset,
                    text = tail,
                    line = liveLine,
                    linePrefix = liveLinePrefix,
                    replacePartialWordReplacesPrefix = false,
                ),
            )
        }
        return TailPendingDecision(shouldEmitTail = false, updatedPending = null)
    }

    fun reconcileAfterFullStream(
        emittedFirstLine: String,
        fullProcessedText: String?,
    ): ProgressiveReconcileResult {
        val normFull = PostProcessor.normalizeForIdeaDocument(fullProcessedText.orEmpty())
        return when {
            normFull.length > emittedFirstLine.length && normFull.startsWith(emittedFirstLine) ->
                ProgressiveReconcileResult(
                    tailToEmit = normFull.substring(emittedFirstLine.length),
                    effectiveVisibleText = normFull,
                    textToCache = normFull,
                    fellBackToFirstLine = false,
                )
            normFull == emittedFirstLine ->
                ProgressiveReconcileResult(
                    tailToEmit = null,
                    effectiveVisibleText = emittedFirstLine,
                    textToCache = normFull,
                    fellBackToFirstLine = false,
                )
            else ->
                ProgressiveReconcileResult(
                    tailToEmit = null,
                    effectiveVisibleText = emittedFirstLine,
                    textToCache = normFull.ifEmpty { emittedFirstLine },
                    fellBackToFirstLine = true,
                )
        }
    }
}
