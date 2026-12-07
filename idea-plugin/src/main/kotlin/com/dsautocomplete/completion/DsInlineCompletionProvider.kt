package com.dsautocomplete.completion

import com.dsautocomplete.core.cache.AdaptiveDebounce
import com.dsautocomplete.core.cache.InFlightCompletionCoalescer
import com.dsautocomplete.core.context.CompletionScopePlanner
import com.dsautocomplete.core.context.ContextOptions
import com.dsautocomplete.core.context.JavaPsiContextExtractor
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
import com.dsautocomplete.core.postprocess.PostProcessor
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
import com.intellij.codeInsight.inline.completion.suggestion.InlineCompletionSingleSuggestion
import com.intellij.codeInsight.inline.completion.suggestion.InlineCompletionSuggestion
import com.intellij.codeInsight.inline.completion.suggestion.InlineCompletionSuggestionUpdateManager
import com.intellij.codeInsight.inline.completion.suggestion.InlineCompletionVariant
import com.intellij.codeInsight.inline.completion.tooltip.InlineCompletionTooltipFactory
import com.intellij.notification.NotificationType
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.application.readAction
import com.intellij.openapi.application.runReadActionBlocking
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.progress.ProcessCanceledException
import com.intellij.openapi.project.DumbService
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.psi.PsiDocumentManager
import com.intellij.psi.util.PsiModificationTracker
import com.intellij.util.concurrency.AppExecutorUtil
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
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
 * Native IntelliJ IDEA 2026.3 [DebouncedInlineCompletionProvider] backed by DeepSeek FIM / Chat-FIM,
 * Java PSI type context enrichment, adaptive syntax-aware debouncing, and prefix-sliding caching.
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
                            runtime.setLastSuggestion(
                                PendingSuggestion(
                                    uri = uri,
                                    anchorOffset = event.editor.caretModel.offset,
                                    text = remaining,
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

    override fun restartOn(event: InlineCompletionEvent): Boolean =
        event is DsPostLookupInlineEvent || event is InlineCompletionEvent.DirectCall

    override val insertHandler: InlineCompletionInsertHandler = object : DefaultInlineCompletionInsertHandler() {
        override fun afterInsertion(
            environment: InlineCompletionInsertEnvironment,
            elements: List<InlineCompletionElement>,
        ) {
            super.afterInsertion(environment, elements)
            val runtime = DsRuntimeService.getInstance()
            val vf = DsEditorSupport.resolveFile(environment.editor)
            val uri = DsEditorSupport.resolveUri(vf, environment.file)
            if (uri.isNotEmpty() && runtime.markPendingAccepted(uri)) {
                runtime.telemetry.bumpAccepted()
            }
            triggerSpeculativePrefetch(environment, elements, runtime)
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

        val isFastHit = runtime.cache.getFastHit(
            model = cacheModelKey,
            uri = probe.uri,
            line = probe.line,
            linePrefix = probe.linePrefix,
            suffixHead = probe.suffixHead,
        ) != null
        val isCoalesceHit = runtime.coalescer.hasCompatibleInFlight(
            model = cacheModelKey,
            uri = probe.uri,
            line = probe.line,
            linePrefix = probe.linePrefix,
            suffixHead = probe.suffixHead,
        )
        if (isFastHit || isCoalesceHit) return Duration.ZERO
        if (isPostLookup) return 35.milliseconds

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
        val initial = readAction {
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
            val docModStamp = doc.modificationStamp
            val caretOffset = request.endOffset.coerceIn(0, docText.length)
            val fileName = DsEditorSupport.resolveFileName(vf, psiFile)
            val lineNumber = if (doc.lineCount > 0) doc.getLineNumber(caretOffset) else 0
            val lineStart = if (doc.lineCount > 0) doc.getLineStartOffset(lineNumber) else 0
            val lineEnd = if (doc.lineCount > 0) doc.getLineEndOffset(lineNumber) else docText.length
            val curLineText = docText.substring(lineStart, lineEnd)
            val beforeOnLine = docText.substring(lineStart, caretOffset)
            val linePrefix = if ('\r' in beforeOnLine) beforeOnLine.replace("\r\n", "\n").replace('\r', '\n') else beforeOnLine
            val rawSuffixHead = docText.substring(caretOffset, minOf(docText.length, caretOffset + 200))
            val suffixHead = if ('\r' in rawSuffixHead) rawSuffixHead.replace("\r\n", "\n").replace('\r', '\n') else rawSuffixHead
            val neighbors = collectNeighborSnapshots(editor.project, vf, runtime)

            InitialReadSnapshot(
                snapshot = DocumentSnapshot(uri = uri, fileName = fileName, text = docText, languageId = languageId),
                docModStamp = docModStamp,
                caretOffset = caretOffset,
                lineNumber = lineNumber,
                curLineText = curLineText,
                beforeOnLine = beforeOnLine,
                linePrefix = linePrefix,
                suffixHead = suffixHead,
                neighbors = neighbors,
            )
        } ?: return InlineCompletionSuggestion.Empty

        if (PolyglotContextEngine.shouldSkip(initial.snapshot, initial.caretOffset, contextOpts)) {
            runtime.telemetry.recordDiagnosticEvent(
                outcome = "skipped",
                reason = "should_skip",
                fileName = initial.snapshot.fileName,
                line = initial.lineNumber,
            )
            return InlineCompletionSuggestion.Empty
        }

        val braceCtx = BraceReconciler.analyzeCursorBraceContext(initial.snapshot, initial.caretOffset)
        val isComment = PolyglotContextEngine.isCommentBlock(initial.snapshot, initial.caretOffset, contextOpts)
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
            isDirectCall = isDirectManualCall,
            mode = lengthMode,
            userMaxTokens = settings.maxTokens,
            multiLineEnabled = settings.multiLine,
        )
        val postProcessOpts = PostProcessOptions(
            multiLine = scopePlan.multiLine,
            replacePartialWord = settings.replacePartialWord,
            scopePlan = scopePlan,
        )

        if (!isComment && !isDirectManualCall) {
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
                if (finalText.isNotEmpty()) {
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
                    return emitSuggestion(runtime, initial.snapshot.uri, initial.caretOffset, finalText)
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
                        if (finalText.isNotEmpty()) {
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
                            return emitSuggestion(runtime, initial.snapshot.uri, initial.caretOffset, finalText)
                        }
                    }
                }
            }

            if (settings.negativeCacheEnabled) {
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

        val recentEdits = runtime.recentEdits.getRecentForFile(initial.snapshot.uri)
        val fimPayload = PolyglotContextEngine.buildFIM(
            doc = initial.snapshot,
            caretOffset = initial.caretOffset,
            opts = contextOpts,
            neighbors = initial.neighbors,
            recentEdits = recentEdits,
            psiTypeContext = psiCtx.relatedTypesLine,
            psiScopeOverride = psiCtx.scopeChain.ifBlank { null },
            psiOutlineOverride = psiCtx.classOutline.ifBlank { null },
        )

        val cacheKey = runtime.cache.cacheKey(
            fimPayload.prompt,
            fimPayload.suffix,
            cacheModelKey,
        )

        if (!isComment && !isDirectManualCall) {
            val exact = runtime.cache.getExact(cacheKey)
            if (!exact.isNullOrEmpty()) {
                val finalText = formatFimSuggestion(
                    rawText = exact,
                    snapshot = initial.snapshot,
                    caretOffset = initial.caretOffset,
                    braceCtx = braceCtx,
                    postProcessOpts = postProcessOpts,
                )
                if (finalText.isNotEmpty()) {
                    runtime.telemetry.bumpCacheHits()
                    runtime.telemetry.recordDiagnosticEvent(
                        outcome = "shown",
                        reason = "exact_cache",
                        fileName = initial.snapshot.fileName,
                        line = initial.lineNumber,
                    )
                    return emitSuggestion(runtime, initial.snapshot.uri, initial.caretOffset, finalText)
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

        val callerCtx = currentCoroutineContext()
        val isCancelled: () -> Boolean = { !callerCtx.isActive }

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

            val clearStatus = runtime.showDelayedTransientStatus(
                text = "DS: 补全生成中...",
                delayMs = if (isDirectManualCall) 0L else 280L,
            )
            val finalText = try {
                val transportCfg = settings.toTransportConfig(apiKey).copy(
                    maxTokens = snap.scopePlan.maxTokens,
                    multiLine = snap.scopePlan.multiLine,
                    scopePlan = snap.scopePlan,
                )

                if (snap.isComment || isDirectManualCall) {
                    runtime.coalescer.cancelAll()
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
                                if (!isDirectManualCall) {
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
                                    runtime.cache.put(
                                        key = cacheKey,
                                        text = processed,
                                        model = cacheModelKey,
                                        uri = snap.snapshot.uri,
                                        line = snap.lineNumber,
                                        linePrefix = initial.linePrefix,
                                        suffixHead = initial.suffixHead,
                                    )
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
                                if (!isDirectManualCall && !snap.isComment && settings.negativeCacheEnabled) {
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
                                if (!isDirectManualCall && !snap.isComment && settings.negativeCacheEnabled) {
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

            if (finalText.isEmpty() || !callerCtx.isActive) {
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
            return emitSuggestion(runtime, snap.snapshot.uri, snap.caretOffset, finalText)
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
        return PostProcessor.normalizeForIdeaDocument(processed)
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

    private fun collectNeighborSnapshots(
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
            if (vf == currentFile || !vf.isValid || vf.isDirectory) continue
            if (vf.length > 200_000L) continue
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

    private fun triggerSpeculativePrefetch(
        environment: InlineCompletionInsertEnvironment,
        elements: List<InlineCompletionElement>,
        runtime: DsRuntimeService,
    ) {
        val settings = DsSettingsService.getInstanceOrNull()?.state ?: return
        if (!settings.enabled) return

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
                plan = plan,
                cacheModelKey = cacheModelKey,
                lengthMode = lengthMode,
                contextOpts = settings.toContextOptions(),
                baseTransportConfig = settings.toTransportConfig(apiKey = ""),
                userMaxTokens = settings.maxTokens,
                multiLine = settings.multiLine,
                apiKeyFallback = fallbackKey,
                neighbors = collectNeighborSnapshots(project, vf, runtime),
                recentEdits = runtime.recentEdits.getRecentForFile(uri),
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
                    val fimPayload = PolyglotContextEngine.buildFIM(
                        doc = virtualSnapshot,
                        caretOffset = virtualOffset,
                        opts = taskSnapshot.contextOpts,
                        neighbors = taskSnapshot.neighbors,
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
                    // Speculative prefetch never surfaces errors or notifications.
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
        val docModStamp: Long,
        val caretOffset: Int,
        val lineNumber: Int,
        val curLineText: String,
        val beforeOnLine: String,
        val linePrefix: String,
        val suffixHead: String,
        val neighbors: List<NeighborFileSnapshot>,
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
        val plan: SpeculativePrefetchPlan,
        val cacheModelKey: String,
        val lengthMode: CompletionLengthMode,
        val contextOpts: ContextOptions,
        val baseTransportConfig: com.dsautocomplete.core.transport.TransportConfig,
        val userMaxTokens: Int,
        val multiLine: Boolean,
        val apiKeyFallback: String,
        val neighbors: List<NeighborFileSnapshot>,
        val recentEdits: List<RecentEdit>,
        val psiCtx: JavaPsiContextExtractor.JavaPsiContext,
    )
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

/**
 * Pure, fixture-free planner computing virtual post-Enter continuation state after accepting
 * a non-trivial inline completion via Tab, enabling 0ms cache hits or coalescer adoption.
 */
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
