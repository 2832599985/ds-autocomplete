package com.dsautocomplete.completion

import com.dsautocomplete.core.cache.AdaptiveDebounce
import com.dsautocomplete.core.context.CompletionScopePlanner
import com.dsautocomplete.core.context.ContextOptions
import com.dsautocomplete.core.context.JavaPsiContextExtractor
import com.dsautocomplete.core.context.PolyglotContextEngine
import com.dsautocomplete.core.lexer.BraceReconciler
import com.dsautocomplete.core.model.BraceContext
import com.dsautocomplete.core.model.CompletionScopePlan
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.NeighborFileSnapshot
import com.dsautocomplete.core.model.PostProcessOptions
import com.dsautocomplete.core.postprocess.PostProcessor
import com.dsautocomplete.settings.DsCredentialStore
import com.dsautocomplete.settings.DsEditorSupport
import com.dsautocomplete.settings.DsRuntimeService
import com.dsautocomplete.settings.DsSettingsService
import com.dsautocomplete.settings.PendingSuggestion
import com.intellij.codeInsight.inline.completion.DebouncedInlineCompletionProvider
import com.intellij.codeInsight.inline.completion.DefaultInlineCompletionInsertHandler
import com.intellij.codeInsight.inline.completion.InlineCompletionEvent
import com.intellij.codeInsight.inline.completion.InlineCompletionInsertEnvironment
import com.intellij.codeInsight.inline.completion.InlineCompletionInsertHandler
import com.intellij.codeInsight.inline.completion.InlineCompletionProviderID
import com.intellij.codeInsight.inline.completion.InlineCompletionRequest
import com.intellij.codeInsight.inline.completion.elements.InlineCompletionElement
import com.intellij.codeInsight.inline.completion.elements.InlineCompletionGrayTextElement
import com.intellij.codeInsight.inline.completion.suggestion.InlineCompletionSingleSuggestion
import com.intellij.codeInsight.inline.completion.suggestion.InlineCompletionSuggestion
import com.intellij.codeInsight.inline.completion.suggestion.InlineCompletionSuggestionUpdateManager
import com.intellij.codeInsight.inline.completion.suggestion.InlineCompletionVariant
import com.intellij.notification.NotificationType
import com.intellij.openapi.application.readAction
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.VirtualFile
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds

/**
 * Native IntelliJ IDEA 2026.3 [DebouncedInlineCompletionProvider] backed by DeepSeek FIM / Chat-FIM,
 * Java PSI type context enrichment, adaptive syntax-aware debouncing, and prefix-sliding caching.
 */
class DsInlineCompletionProvider : DebouncedInlineCompletionProvider() {
    override val id: InlineCompletionProviderID = InlineCompletionProviderID("ds-autocomplete")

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

    override fun restartOn(event: InlineCompletionEvent): Boolean =
        event is DsPostLookupInlineEvent

    override val insertHandler: InlineCompletionInsertHandler = object : DefaultInlineCompletionInsertHandler() {
        override fun afterInsertion(
            environment: InlineCompletionInsertEnvironment,
            elements: List<InlineCompletionElement>,
        ) {
            super.afterInsertion(environment, elements)
            val runtime = DsRuntimeService.getInstance()
            val vf = DsEditorSupport.resolveFile(environment.editor)
            val uri = vf?.url ?: ""
            if (uri.isNotEmpty() && runtime.markPendingAccepted(uri)) {
                runtime.telemetry.bumpAccepted()
            }
        }
    }

    override fun isEnabled(event: InlineCompletionEvent): Boolean {
        val settings = DsSettingsService.getInstance().state
        if (!settings.enabled) return false
        val isSupportedEvent = event is InlineCompletionEvent.DocumentChange ||
            event is InlineCompletionEvent.DirectCall ||
            (settings.preferIdeLookupOnTab && event is DsPostLookupInlineEvent)
        if (!isSupportedEvent) {
            return false
        }
        val editor = extractEditor(event) ?: return false
        if (editor.isDisposed || editor.isViewer || !editor.document.isWritable) {
            if (event is InlineCompletionEvent.DirectCall && !editor.isDisposed) {
                DsEditorSupport.notify(
                    editor.project,
                    "当前文档为只读或只读视图，无法触发行内补全",
                    NotificationType.INFORMATION,
                )
            }
            return false
        }
        val vf = DsEditorSupport.resolveFile(editor)
        val uri = DsEditorSupport.resolveUri(vf)
        if (DsRuntimeService.getInstance().isTransforming(uri)) {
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

        val runtime = DsRuntimeService.getInstance()
        val isPostLookup = request.event is DsPostLookupInlineEvent
        val model = settings.effectiveModel()
        val cacheModelKey = "$model|${settings.effectiveApiBase()}|${settings.effectiveCompletionLengthMode().value}"

        val probe = readAction {
            val editor = request.editor
            val doc = request.document
            if (editor.isDisposed || editor.isViewer || !doc.isWritable || editor.selectionModel.hasSelection()) {
                return@readAction DebounceProbe(skipImmediate = true)
            }
            if (settings.preferIdeLookupOnTab &&
                DsIdeCompletionConflictDetector.isIdeLookupOrTemplateActive(editor)
            ) {
                return@readAction DebounceProbe(skipImmediate = true)
            }
            val chars = doc.charsSequence
            val caretOffset = request.endOffset.coerceIn(0, chars.length)
            val vf = DsEditorSupport.resolveFile(editor)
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
        val gapMs = if (isPostLookup) 200L else runtime.recordKeystrokeAndGetGapMs()

        val slidingHit = runtime.cache.getSliding(
            model = cacheModelKey,
            uri = probe.uri,
            line = probe.line,
            linePrefix = probe.linePrefix,
            suffixHead = probe.suffixHead,
        )
        if (slidingHit != null) return Duration.ZERO
        if (isPostLookup) return 80.milliseconds

        val delayMs = AdaptiveDebounce.computeDelayMs(
            baseMs = settings.debounceMs.toLong(),
            lastKeystrokeGapMs = gapMs,
            linePrefixBeforeCaret = probe.linePrefix,
            prevLinesBeforeCaret = probe.prevLines,
        )
        return delayMs.coerceAtLeast(0L).milliseconds
    }

    override suspend fun getSuggestionDebounced(request: InlineCompletionRequest): InlineCompletionSuggestion {
        val settings = DsSettingsService.getInstance().state
        if (!settings.enabled) return InlineCompletionSuggestion.Empty

        val runtime = DsRuntimeService.getInstance()
        val contextOpts = settings.toContextOptions()
        val effectiveModel = settings.effectiveModel()
        val lengthMode = settings.effectiveCompletionLengthMode()
        val cacheModelKey = "$effectiveModel|${settings.effectiveApiBase()}|${lengthMode.value}"

        val isDirectManualCall = request.event is InlineCompletionEvent.DirectCall
        val snap = readAction {
            val editor = request.editor
            if (editor.isDisposed || editor.isViewer || !editor.document.isWritable || editor.selectionModel.hasSelection()) {
                return@readAction null
            }
            if (!isDirectManualCall && settings.preferIdeLookupOnTab &&
                DsIdeCompletionConflictDetector.isIdeLookupOrTemplateActive(editor)
            ) {
                return@readAction null
            }
            val vf = DsEditorSupport.resolveFile(editor)
            val psiFile = request.file
            val uri = DsEditorSupport.resolveUri(vf, psiFile)
            if (runtime.isTransforming(uri)) {
                return@readAction null
            }

            val languageId = DsEditorSupport.resolveLanguageId(psiFile, vf)
            if (languageId.isNotEmpty() && settings.isLanguageDisabled(languageId)) {
                return@readAction null
            }

            val doc = request.document
            val docText = doc.text
            val caretOffset = request.endOffset.coerceIn(0, docText.length)
            val fileName = DsEditorSupport.resolveFileName(vf, psiFile)
            val snapshot = DocumentSnapshot(uri = uri, fileName = fileName, text = docText, languageId = languageId)

            if (PolyglotContextEngine.shouldSkip(snapshot, caretOffset, contextOpts)) {
                return@readAction null
            }

            val braceCtx = BraceReconciler.analyzeCursorBraceContext(snapshot, caretOffset)
            val neighbors = collectNeighborSnapshots(editor.project, vf)
            val recentEdits = runtime.recentEdits.getRecentForFile(uri)

            val psiCtx = if (settings.enableJavaPsiContext && languageId == "java") {
                JavaPsiContextExtractor.extract(psiFile, caretOffset)
            } else {
                JavaPsiContextExtractor.JavaPsiContext()
            }

            val fimPayload = PolyglotContextEngine.buildFIM(
                doc = snapshot,
                caretOffset = caretOffset,
                opts = contextOpts,
                neighbors = neighbors,
                recentEdits = recentEdits,
                psiTypeContext = psiCtx.relatedTypesLine,
                psiScopeOverride = psiCtx.scopeChain.ifBlank { null },
                psiOutlineOverride = psiCtx.classOutline.ifBlank { null },
            )

            val isComment = PolyglotContextEngine.isCommentBlock(snapshot, caretOffset, contextOpts)
            val precedingCommentIndent = if (isComment) {
                PolyglotContextEngine.getPrecedingCommentIndent(snapshot, caretOffset)
            } else {
                ""
            }
            val scopePlan = CompletionScopePlanner.plan(
                doc = snapshot,
                caretOffset = caretOffset,
                braceCtx = braceCtx,
                isComment = isComment,
                isDirectCall = isDirectManualCall,
                mode = lengthMode,
                userMaxTokens = settings.maxTokens,
                multiLineEnabled = settings.multiLine,
            )
            val lineNumber = if (doc.lineCount > 0) doc.getLineNumber(caretOffset) else 0
            val lineStart = if (doc.lineCount > 0) doc.getLineStartOffset(lineNumber) else 0
            val lineEnd = if (doc.lineCount > 0) doc.getLineEndOffset(lineNumber) else docText.length
            val curLineText = docText.substring(lineStart, lineEnd)
            val beforeOnLine = docText.substring(lineStart, caretOffset)

            CompletionReadSnapshot(
                snapshot = snapshot,
                caretOffset = caretOffset,
                lineNumber = lineNumber,
                curLineText = curLineText,
                beforeOnLine = beforeOnLine,
                braceCtx = braceCtx,
                fimPayload = fimPayload,
                isComment = isComment,
                precedingCommentIndent = precedingCommentIndent,
                scopePlan = scopePlan,
            )
        } ?: return InlineCompletionSuggestion.Empty

        val postProcessOpts = PostProcessOptions(
            multiLine = snap.scopePlan.multiLine,
            replacePartialWord = settings.replacePartialWord,
            scopePlan = snap.scopePlan,
        )

        val cacheKey = runtime.cache.cacheKey(
            snap.fimPayload.prompt,
            snap.fimPayload.suffix,
            cacheModelKey,
        )

        if (!snap.isComment && !isDirectManualCall) {
            val exact = runtime.cache.getExact(cacheKey)
            val sliding = if (exact == null) {
                runtime.cache.getSliding(
                    model = cacheModelKey,
                    uri = snap.snapshot.uri,
                    line = snap.lineNumber,
                    linePrefix = snap.fimPayload.linePrefix,
                    suffixHead = snap.fimPayload.suffixHead,
                )
            } else {
                null
            }
            val cachedRaw = exact ?: sliding
            if (!cachedRaw.isNullOrEmpty()) {
                if (exact != null) runtime.telemetry.bumpCacheHits() else runtime.telemetry.bumpSlidingHits()
                val cleaned = PostProcessor.cleanCompletion(cachedRaw, snap.scopePlan.multiLine)
                val processed = PostProcessor.postProcessCompletion(
                    cleaned = cleaned,
                    doc = snap.snapshot,
                    caretOffset = snap.caretOffset,
                    options = postProcessOpts,
                    braceCtx = snap.braceCtx,
                )
                val finalText = PostProcessor.normalizeForIdeaDocument(processed)
                if (finalText.isNotEmpty()) {
                    return emitSuggestion(runtime, snap.snapshot.uri, snap.caretOffset, finalText)
                }
            }
        }

        val callerCtx = currentCoroutineContext()
        val isCancelled: () -> Boolean = { !callerCtx.isActive }

        try {
            val finalText = withContext(Dispatchers.IO) {
                val apiKey = DsCredentialStore.resolveApiKey(settings.apiKeyFallback)
                if (apiKey.isEmpty()) {
                    if (isDirectManualCall) {
                        runtime.showTransientStatus("DS: 未配置 API Key", autoClearMs = 4500L)
                        DsEditorSupport.notify(
                            request.editor.project,
                            "未配置 DeepSeek API Key，请先在设置 (Tools -> DS Autocomplete) 或控制中心配置。",
                            NotificationType.WARNING,
                        )
                    }
                    return@withContext ""
                }
                if (isCancelled()) return@withContext ""

                val clearStatus = runtime.showTransientStatus("DS: 补全生成中...")
                try {
                    val transportCfg = settings.toTransportConfig(apiKey).copy(
                        maxTokens = snap.scopePlan.maxTokens,
                        multiLine = snap.scopePlan.multiLine,
                        scopePlan = snap.scopePlan,
                    )

                    if (snap.isComment) {
                        val chatRaw = try {
                            runtime.transport.requestCommentToCode(
                                doc = snap.snapshot,
                                caretOffset = snap.caretOffset,
                                cfg = transportCfg,
                                braceCtx = snap.braceCtx,
                                isCancelled = isCancelled,
                            )
                        } catch (ce: CancellationException) {
                            throw ce
                        } catch (_: Throwable) {
                            null
                        }
                        if (isCancelled()) return@withContext ""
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
                                return@withContext PostProcessor.normalizeForIdeaDocument(final)
                            }
                        }
                    }

                    val fimRaw = runtime.transport.evaluateFIM(
                        prompt = snap.fimPayload.prompt,
                        suffix = snap.fimPayload.suffix,
                        cfg = transportCfg,
                        languageId = snap.snapshot.languageId,
                        braceCtx = snap.braceCtx,
                        isCancelled = isCancelled,
                    )
                    if (isCancelled() || fimRaw.isNullOrBlank()) {
                        return@withContext ""
                    }

                    if (!isDirectManualCall) {
                        runtime.cache.put(
                            key = cacheKey,
                            text = fimRaw,
                            model = cacheModelKey,
                            uri = snap.snapshot.uri,
                            line = snap.lineNumber,
                            linePrefix = snap.fimPayload.linePrefix,
                            suffixHead = snap.fimPayload.suffixHead,
                        )
                    }
                    runtime.telemetry.addTokensUsed(((fimRaw.length + 3) / 4).toLong())

                    val cleaned = PostProcessor.cleanCompletion(fimRaw, snap.scopePlan.multiLine)
                    val processed = PostProcessor.postProcessCompletion(
                        cleaned = cleaned,
                        doc = snap.snapshot,
                        caretOffset = snap.caretOffset,
                        options = postProcessOpts,
                        braceCtx = snap.braceCtx,
                    )
                    PostProcessor.normalizeForIdeaDocument(processed)
                } finally {
                    clearStatus()
                }
            }

            if (finalText.isEmpty() || !callerCtx.isActive) {
                return InlineCompletionSuggestion.Empty
            }
            if (!isDirectManualCall && settings.preferIdeLookupOnTab) {
                val suppressedAfterFetch = readAction {
                    request.editor.isDisposed || DsIdeCompletionConflictDetector.isIdeLookupOrTemplateActive(request.editor)
                }
                if (suppressedAfterFetch) {
                    return InlineCompletionSuggestion.Empty
                }
            }
            return emitSuggestion(runtime, snap.snapshot.uri, snap.caretOffset, finalText)
        } catch (ce: CancellationException) {
            throw ce
        } catch (t: Throwable) {
            if (!isCancelled()) {
                runtime.telemetry.bumpErrors()
                val shortErr = (t.message ?: t.javaClass.simpleName).replace('\n', ' ').take(40)
                runtime.showTransientStatus("DS: $shortErr", autoClearMs = 4500L)
            }
            return InlineCompletionSuggestion.Empty
        }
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
        uri: String,
        caretOffset: Int,
        finalText: String,
    ): InlineCompletionSuggestion {
        val normalized = PostProcessor.normalizeForIdeaDocument(finalText)
        if (normalized.isEmpty()) return InlineCompletionSuggestion.Empty
        runtime.telemetry.bumpCompletions()
        runtime.setLastSuggestion(
            PendingSuggestion(
                uri = uri,
                anchorOffset = caretOffset,
                text = normalized,
            ),
        )
        return InlineCompletionSingleSuggestion.build {
            emit(InlineCompletionGrayTextElement(normalized))
        }
    }

    private fun collectNeighborSnapshots(project: Project?, currentFile: VirtualFile?): List<NeighborFileSnapshot> {
        if (project == null || project.isDisposed) return emptyList()
        val openFiles = FileEditorManager.getInstance(project).openFiles
        if (openFiles.isEmpty()) return emptyList()

        val docManager = FileDocumentManager.getInstance()
        val result = ArrayList<NeighborFileSnapshot>(4)
        for (vf in openFiles) {
            if (vf == currentFile || !vf.isValid || vf.isDirectory) continue
            if (vf.length > 200_000L) continue
            val doc = docManager.getCachedDocument(vf) ?: continue
            val langId = DsEditorSupport.resolveLanguageId(null, vf)
            result.add(
                NeighborFileSnapshot(
                    uri = vf.url,
                    fileName = vf.name,
                    languageId = langId,
                    text = doc.text,
                ),
            )
            if (result.size >= 6) break
        }
        return result
    }

    private fun extractEditor(event: InlineCompletionEvent): Editor? = when (event) {
        is InlineCompletionEvent.DocumentChange -> event.editor
        is InlineCompletionEvent.DirectCall -> event.editor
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
}
