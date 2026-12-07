package com.dsautocomplete.settings

import com.dsautocomplete.core.cache.InFlightCompletionCoalescer
import com.dsautocomplete.core.cache.NegativeCompletionCache
import com.dsautocomplete.core.cache.PrefixSlidingCache
import com.dsautocomplete.core.cache.RecentEditsTracker
import com.dsautocomplete.core.context.JavaPsiContextExtractor
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.NeighborFileSnapshot
import com.dsautocomplete.core.telemetry.DsTelemetry
import com.dsautocomplete.core.transport.DeepSeekTransport
import com.dsautocomplete.core.transport.RemoteModelInfo
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.components.Service
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.progress.ProcessCanceledException
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.psi.PsiFile
import com.intellij.util.concurrency.AppExecutorUtil
import java.util.concurrent.CancellationException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ExecutorService
import java.util.concurrent.Future
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

data class PendingSuggestion(
    val uri: String,
    val anchorOffset: Int,
    val text: String,
    val createdAtMs: Long = System.currentTimeMillis(),
    val accepted: AtomicBoolean = AtomicBoolean(false),
)

/**
 * Project-scoped [Disposable] used to bind message-bus and editor listeners cleanly to project
 * and dynamic-plugin lifetimes.
 */
@Service(Service.Level.PROJECT)
class DsProjectLifecycleService : Disposable {
    override fun dispose() = Unit

    companion object {
        fun getInstance(project: Project): DsProjectLifecycleService =
            project.getService(DsProjectLifecycleService::class.java)
    }
}

/**
 * Application-wide runtime services shared across completion, actions, intentions, and status bar UI.
 */
@Service(Service.Level.APP)
class DsRuntimeService : Disposable {
    private data class TransientState(
        val generation: Long,
        val text: String,
    )

    private data class CachedNeighborDoc(
        val modStamp: Long,
        val snapshot: NeighborFileSnapshot,
    )

    private data class PsiCacheKey(
        val uri: String,
        val modStamp: Long,
        val caretOffset: Int,
        val psiModCount: Long,
    )

    /**
     * Thread-safe bounded LRU cache for neighbor editor tab snapshots keyed by URI and document
     * modification stamp, avoiding redundant full-document text copies on unmodified tabs.
     */
    private class NeighborDocCache(
        private val maxEntries: Int = 24,
    ) {
        private val lock = Any()
        private val entries = object : LinkedHashMap<String, CachedNeighborDoc>(maxEntries + 1, 0.75f, true) {
            override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, CachedNeighborDoc>?): Boolean =
                size > maxEntries
        }

        fun getOrCreate(
            uri: String,
            fileName: String,
            languageId: String,
            modStamp: Long,
            textProvider: () -> String,
        ): NeighborFileSnapshot {
            if (uri.isEmpty()) {
                return NeighborFileSnapshot(uri = uri, fileName = fileName, languageId = languageId, text = textProvider())
            }
            synchronized(lock) {
                val cached = entries[uri]
                if (cached != null &&
                    cached.modStamp == modStamp &&
                    cached.snapshot.fileName == fileName &&
                    cached.snapshot.languageId == languageId
                ) {
                    return cached.snapshot
                }
            }
            val created = NeighborFileSnapshot(
                uri = uri,
                fileName = fileName,
                languageId = languageId,
                text = textProvider(),
            )
            synchronized(lock) {
                val existing = entries[uri]
                if (existing != null &&
                    existing.modStamp == modStamp &&
                    existing.snapshot.fileName == fileName &&
                    existing.snapshot.languageId == languageId
                ) {
                    return existing.snapshot
                }
                entries[uri] = CachedNeighborDoc(modStamp = modStamp, snapshot = created)
                return created
            }
        }

        fun clear() {
            synchronized(lock) {
                entries.clear()
            }
        }
    }

    /**
     * Thread-safe bounded LRU cache for extracted Java PSI context keyed by
     * `(uri, modificationStamp, caretOffset, psiModCount)`.
     */
    private class JavaPsiContextCache(
        private val maxEntries: Int = 16,
    ) {
        private val lock = Any()
        private val entries = object : LinkedHashMap<PsiCacheKey, JavaPsiContextExtractor.JavaPsiContext>(
            maxEntries + 1,
            0.75f,
            true,
        ) {
            override fun removeEldestEntry(
                eldest: MutableMap.MutableEntry<PsiCacheKey, JavaPsiContextExtractor.JavaPsiContext>?,
            ): Boolean = size > maxEntries
        }

        fun get(
            uri: String,
            modStamp: Long,
            caretOffset: Int,
            psiModCount: Long,
        ): JavaPsiContextExtractor.JavaPsiContext? {
            if (uri.isEmpty()) return null
            val key = PsiCacheKey(
                uri = uri,
                modStamp = modStamp,
                caretOffset = caretOffset,
                psiModCount = psiModCount,
            )
            synchronized(lock) {
                return entries[key]
            }
        }

        fun put(
            uri: String,
            modStamp: Long,
            caretOffset: Int,
            psiModCount: Long,
            ctx: JavaPsiContextExtractor.JavaPsiContext,
        ) {
            if (uri.isEmpty()) return
            val key = PsiCacheKey(
                uri = uri,
                modStamp = modStamp,
                caretOffset = caretOffset,
                psiModCount = psiModCount,
            )
            synchronized(lock) {
                entries[key] = ctx
            }
        }

        fun getLatestForUri(uri: String): JavaPsiContextExtractor.JavaPsiContext? {
            if (uri.isEmpty()) return null
            synchronized(lock) {
                val list = entries.entries.toList()
                for (i in list.lastIndex downTo 0) {
                    if (list[i].key.uri == uri) {
                        return list[i].value
                    }
                }
                return null
            }
        }

        fun clear() {
            synchronized(lock) {
                entries.clear()
            }
        }
    }

    private val sharedAppScheduler: ScheduledExecutorService? = try {
        if (ApplicationManager.getApplication() != null) {
            AppExecutorUtil.getAppScheduledExecutorService()
        } else {
            null
        }
    } catch (e: ProcessCanceledException) {
        throw e
    } catch (e: CancellationException) {
        throw e
    } catch (_: Throwable) {
        null
    }

    val telemetry: DsTelemetry = DsTelemetry()
    val transport: DeepSeekTransport = DeepSeekTransport(telemetry, cancelWatcherScheduler = sharedAppScheduler)
    val cache: PrefixSlidingCache = PrefixSlidingCache()
    val negativeCache: NegativeCompletionCache = NegativeCompletionCache()
    val coalescer: InFlightCompletionCoalescer = InFlightCompletionCoalescer(scheduler = sharedAppScheduler)
    val recentEdits: RecentEditsTracker = RecentEditsTracker()

    private val neighborDocCache = NeighborDocCache(maxEntries = 24)
    private val javaPsiContextCache = JavaPsiContextCache(maxEntries = 16)
    private val remoteModelsState = AtomicReference<Pair<String, List<RemoteModelInfo>>?>(null)
    private val activeTransformingUris = ConcurrentHashMap<String, AtomicInteger>()
    private val lastKeystrokeAtMs = AtomicLong(0L)
    private val lastSpeculativePrefetchAtMs = AtomicLong(0L)
    private val lastSuggestion = AtomicReference<PendingSuggestion?>(null)
    private val transientStatus = AtomicReference<TransientState?>(null)
    private val transientGeneration = AtomicLong(0L)
    private val statusListeners = CopyOnWriteArrayList<() -> Unit>()
    private val documentListenerInstalled = AtomicBoolean(false)
    private val disposeEpoch = AtomicLong(0L)
    private val pendingScheduledFutures: MutableSet<ScheduledFuture<*>> = ConcurrentHashMap.newKeySet()
    private val pendingWarmUpFutures: MutableSet<Future<*>> = ConcurrentHashMap.newKeySet()

    internal var scheduledExecutorProvider: () -> ScheduledExecutorService = {
        AppExecutorUtil.getAppScheduledExecutorService()
    }
    internal var backgroundExecutorProvider: () -> ExecutorService = {
        AppExecutorUtil.getAppExecutorService()
    }

    /**
     * Marks the application-wide editor [com.intellij.openapi.editor.event.DocumentListener] as
     * installed exactly once per runtime lifecycle (reset on [dispose] for dynamic plugin reload).
     */
    fun tryMarkDocumentListenerInstalled(): Boolean =
        documentListenerInstalled.compareAndSet(false, true)

    internal fun isDocumentListenerInstalled(): Boolean = documentListenerInstalled.get()

    internal fun pendingScheduledFutureCount(): Int = pendingScheduledFutures.size

    internal fun pendingWarmUpFutureCount(): Int = pendingWarmUpFutures.size

    fun setRemoteModels(apiBase: String, models: List<RemoteModelInfo>) {
        val normBase = apiBase.trim().ifEmpty { DsConstants.DEFAULT_FIM_URL }
        remoteModelsState.set(normBase to models.toList())
    }

    fun getRemoteModelsForBase(apiBase: String): List<RemoteModelInfo> {
        val normBase = apiBase.trim().ifEmpty { DsConstants.DEFAULT_FIM_URL }
        val current = remoteModelsState.get() ?: return emptyList()
        return if (current.first == normBase) current.second else emptyList()
    }

    fun clearRemoteModels() {
        remoteModelsState.set(null)
    }

    /**
     * Marks [uri] as undergoing an inline transform so background ghost-text autocomplete stays quiet.
     * Returns an idempotent release callback.
     */
    fun acquireTransform(uri: String): () -> Unit {
        if (uri.isEmpty()) return {}
        activeTransformingUris.computeIfAbsent(uri) { AtomicInteger(0) }.incrementAndGet()
        val released = AtomicBoolean(false)
        return {
            if (released.compareAndSet(false, true)) {
                activeTransformingUris.computeIfPresent(uri) { _, counter ->
                    if (counter.decrementAndGet() <= 0) null else counter
                }
            }
        }
    }

    fun isTransforming(uri: String): Boolean {
        if (uri.isEmpty()) return false
        return (activeTransformingUris[uri]?.get() ?: 0) > 0
    }

    fun recordKeystrokeAndGetGapMs(nowMs: Long = System.currentTimeMillis()): Long {
        val prev = lastKeystrokeAtMs.getAndSet(nowMs)
        return if (prev <= 0L) 9999L else (nowMs - prev).coerceAtLeast(0L)
    }

    fun tryAcquireSpeculativePrefetchSlot(
        cooldownMs: Long = DEFAULT_SPECULATIVE_PREFETCH_COOLDOWN_MS,
        nowMs: Long = System.currentTimeMillis(),
    ): Boolean {
        while (true) {
            val prev = lastSpeculativePrefetchAtMs.get()
            if (prev > 0L && (nowMs - prev) < cooldownMs) {
                return false
            }
            if (lastSpeculativePrefetchAtMs.compareAndSet(prev, nowMs)) {
                return true
            }
        }
    }

    fun setLastSuggestion(suggestion: PendingSuggestion?) {
        lastSuggestion.set(suggestion)
    }

    fun getLastSuggestion(): PendingSuggestion? = lastSuggestion.get()

    fun clearLastSuggestionIfUri(uri: String) {
        val cur = lastSuggestion.get() ?: return
        if (cur.uri == uri) {
            lastSuggestion.compareAndSet(cur, null)
        }
    }

    /**
     * Atomically marks the current pending suggestion as accepted once, preventing duplicate
     * telemetry counting between [InlineCompletionInsertHandler] and [DocumentListener].
     */
    fun markPendingAccepted(uri: String, expectedText: String? = null, expectedOffset: Int? = null): Boolean {
        val cur = lastSuggestion.get() ?: return false
        if (cur.uri != uri) return false
        if (expectedText != null && cur.text != expectedText) return false
        if (expectedOffset != null && cur.anchorOffset != expectedOffset) return false
        if (!cur.accepted.compareAndSet(false, true)) return false
        lastSuggestion.compareAndSet(cur, null)
        return true
    }

    fun getTransientStatus(): String? = transientStatus.get()?.text

    fun showTransientStatus(text: String, autoClearMs: Long = 0L): () -> Unit {
        val gen = transientGeneration.incrementAndGet()
        val state = TransientState(gen, text)
        transientStatus.set(state)
        notifyStatusChanged()
        val futureRef = AtomicReference<ScheduledFuture<*>?>(null)
        val clearer = {
            cancelTrackedScheduledFuture(futureRef.getAndSet(null))
            if (transientStatus.compareAndSet(state, null)) {
                notifyStatusChanged()
            }
        }
        if (autoClearMs > 0L) {
            val scheduled = scheduleTracked(autoClearMs) {
                futureRef.set(null)
                if (transientStatus.compareAndSet(state, null)) {
                    notifyStatusChanged()
                }
            }
            futureRef.set(scheduled)
        }
        return clearer
    }

    fun getOrCreateNeighborSnapshot(
        uri: String,
        fileName: String,
        languageId: String,
        modStamp: Long,
        textProvider: () -> String,
    ): NeighborFileSnapshot = neighborDocCache.getOrCreate(
        uri = uri,
        fileName = fileName,
        languageId = languageId,
        modStamp = modStamp,
        textProvider = textProvider,
    )

    fun getCachedPsiContext(
        uri: String,
        modStamp: Long,
        caretOffset: Int,
        psiModCount: Long,
    ): JavaPsiContextExtractor.JavaPsiContext? =
        javaPsiContextCache.get(uri, modStamp, caretOffset, psiModCount)

    fun putCachedPsiContext(
        uri: String,
        modStamp: Long,
        caretOffset: Int,
        psiModCount: Long,
        ctx: JavaPsiContextExtractor.JavaPsiContext,
    ) {
        javaPsiContextCache.put(uri, modStamp, caretOffset, psiModCount, ctx)
    }

    fun getLatestPsiContextForUri(uri: String): JavaPsiContextExtractor.JavaPsiContext? =
        javaPsiContextCache.getLatestForUri(uri)

    fun clearPsiContextCache() {
        javaPsiContextCache.clear()
    }

    /**
     * Schedules a transient status update after [delayMs], returning an idempotent cancellation
     * callback. If cancelled before [delayMs] elapses, no status bar update or listener notification
     * occurs, eliminating status bar flicker on fast completions.
     */
    fun showDelayedTransientStatus(
        text: String,
        delayMs: Long = 280L,
        autoClearMs: Long = 0L,
    ): () -> Unit {
        if (delayMs <= 0L) {
            return showTransientStatus(text, autoClearMs)
        }
        val gen = transientGeneration.incrementAndGet()
        val cleared = AtomicBoolean(false)
        val activeClearer = AtomicReference<(() -> Unit)?>(null)
        val innerFutureRef = AtomicReference<ScheduledFuture<*>?>(null)
        val scheduledFuture = scheduleTracked(delayMs) {
            if (cleared.get() || transientGeneration.get() != gen) return@scheduleTracked
            val state = TransientState(gen, text)
            if (cleared.get() || transientGeneration.get() != gen) return@scheduleTracked
            transientStatus.set(state)
            notifyStatusChanged()
            val clearFn: () -> Unit = {
                cancelTrackedScheduledFuture(innerFutureRef.getAndSet(null))
                if (transientStatus.compareAndSet(state, null)) {
                    notifyStatusChanged()
                }
            }
            activeClearer.set(clearFn)
            if (cleared.get()) {
                clearFn()
            } else if (autoClearMs > 0L) {
                val inner = scheduleTracked(autoClearMs) {
                    innerFutureRef.set(null)
                    if (transientStatus.compareAndSet(state, null)) {
                        notifyStatusChanged()
                    }
                }
                innerFutureRef.set(inner)
                if (cleared.get()) {
                    cancelTrackedScheduledFuture(innerFutureRef.getAndSet(null))
                }
            }
        }
        return {
            if (cleared.compareAndSet(false, true)) {
                cancelTrackedScheduledFuture(scheduledFuture)
                cancelTrackedScheduledFuture(innerFutureRef.getAndSet(null))
                activeClearer.get()?.invoke()
            }
        }
    }

    /**
     * Asynchronously warms the HTTP connection pool against [apiBase] and pre-populates remote
     * models if none are cached for that endpoint yet.
     */
    fun warmUpTransportAsync(apiBase: String, apiKey: String) {
        val trimmedKey = apiKey.trim()
        if (trimmedKey.isEmpty()) return
        val normBase = apiBase.trim().ifEmpty { DsConstants.DEFAULT_FIM_URL }
        val epoch = disposeEpoch.get()
        val futureRef = AtomicReference<Future<*>?>(null)
        val completed = AtomicBoolean(false)
        val submitted = try {
            backgroundExecutorProvider().submit {
                try {
                    if (disposeEpoch.get() != epoch) return@submit
                    val models = transport.warmUpConnection(normBase, trimmedKey, timeoutMs = 3000)
                    if (disposeEpoch.get() == epoch &&
                        models.isNotEmpty() &&
                        getRemoteModelsForBase(normBase).isEmpty()
                    ) {
                        setRemoteModels(normBase, models)
                        notifyStatusChanged()
                    }
                } finally {
                    completed.set(true)
                    futureRef.get()?.let { pendingWarmUpFutures.remove(it) }
                }
            }
        } catch (e: ProcessCanceledException) {
            throw e
        } catch (e: CancellationException) {
            throw e
        } catch (_: Throwable) {
            null
        } ?: return

        trimAndTrackFuture(pendingWarmUpFutures, submitted, epoch, mayInterruptOnCancel = true)
        futureRef.set(submitted)
        if (completed.get() || submitted.isDone || disposeEpoch.get() != epoch) {
            pendingWarmUpFutures.remove(submitted)
            if (disposeEpoch.get() != epoch && !submitted.isDone) {
                try {
                    submitted.cancel(true)
                } catch (e: ProcessCanceledException) {
                    throw e
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Throwable) {
                }
            }
        }
    }

    fun clearTransientStatus() {
        transientGeneration.incrementAndGet()
        if (transientStatus.getAndSet(null) != null) {
            notifyStatusChanged()
        }
    }

    fun addStatusListener(listener: () -> Unit): () -> Unit {
        statusListeners.add(listener)
        return { statusListeners.remove(listener) }
    }

    fun notifyStatusChanged() {
        for (listener in statusListeners) {
            try {
                listener()
            } catch (e: ProcessCanceledException) {
                throw e
            } catch (e: CancellationException) {
                throw e
            } catch (_: Throwable) {
            }
        }
    }

    override fun dispose() {
        disposeEpoch.incrementAndGet()
        cancelAndClearPendingFutures(pendingScheduledFutures, mayInterrupt = false)
        cancelAndClearPendingFutures(pendingWarmUpFutures, mayInterrupt = true)
        coalescer.close()
        transport.close()
        cache.clear()
        negativeCache.clear()
        neighborDocCache.clear()
        javaPsiContextCache.clear()
        recentEdits.clear()
        lastSpeculativePrefetchAtMs.set(0L)
        lastKeystrokeAtMs.set(0L)
        lastSuggestion.set(null)
        transientGeneration.incrementAndGet()
        transientStatus.set(null)
        remoteModelsState.set(null)
        statusListeners.clear()
        activeTransformingUris.clear()
        documentListenerInstalled.set(false)
        DsCredentialStore.shutdownForDispose()
    }

    private fun scheduleTracked(delayMs: Long, task: () -> Unit): ScheduledFuture<*>? {
        val epoch = disposeEpoch.get()
        val futureRef = AtomicReference<ScheduledFuture<*>?>(null)
        val completed = AtomicBoolean(false)
        val scheduled = try {
            scheduledExecutorProvider().schedule(
                {
                    try {
                        if (disposeEpoch.get() == epoch) {
                            task()
                        }
                    } finally {
                        completed.set(true)
                        futureRef.get()?.let { pendingScheduledFutures.remove(it) }
                    }
                },
                delayMs,
                TimeUnit.MILLISECONDS,
            )
        } catch (e: ProcessCanceledException) {
            throw e
        } catch (e: CancellationException) {
            throw e
        } catch (_: Throwable) {
            null
        } ?: return null

        trimAndTrackFuture(pendingScheduledFutures, scheduled, epoch, mayInterruptOnCancel = false)
        futureRef.set(scheduled)
        if (completed.get() || scheduled.isDone || disposeEpoch.get() != epoch) {
            pendingScheduledFutures.remove(scheduled)
            if (disposeEpoch.get() != epoch && !scheduled.isDone) {
                try {
                    scheduled.cancel(false)
                } catch (e: ProcessCanceledException) {
                    throw e
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Throwable) {
                }
            }
        }
        return scheduled
    }

    private fun <F : Future<*>> trimAndTrackFuture(
        set: MutableSet<F>,
        future: F,
        epoch: Long,
        mayInterruptOnCancel: Boolean,
    ) {
        set.add(future)
        if (future.isDone || disposeEpoch.get() != epoch) {
            set.remove(future)
            if (disposeEpoch.get() != epoch && !future.isDone) {
                try {
                    future.cancel(mayInterruptOnCancel)
                } catch (e: ProcessCanceledException) {
                    throw e
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Throwable) {
                }
            }
            return
        }
        if (set.size > MAX_TRACKED_FUTURES) {
            set.removeIf { it.isDone || it.isCancelled }
            if (set.size > MAX_TRACKED_FUTURES) {
                val iterator = set.iterator()
                while (set.size > MAX_TRACKED_FUTURES && iterator.hasNext()) {
                    val oldest = iterator.next()
                    if (oldest !== future) {
                        iterator.remove()
                        try {
                            oldest.cancel(mayInterruptOnCancel)
                        } catch (e: ProcessCanceledException) {
                            throw e
                        } catch (e: CancellationException) {
                            throw e
                        } catch (_: Throwable) {
                        }
                    }
                }
            }
        }
    }

    private fun cancelTrackedScheduledFuture(future: ScheduledFuture<*>?) {
        if (future == null) return
        pendingScheduledFutures.remove(future)
        try {
            future.cancel(false)
        } catch (e: ProcessCanceledException) {
            throw e
        } catch (e: CancellationException) {
            throw e
        } catch (_: Throwable) {
        }
    }

    private fun <F : Future<*>> cancelAndClearPendingFutures(
        set: MutableSet<F>,
        mayInterrupt: Boolean,
    ) {
        val snapshot = set.toList()
        set.clear()
        for (future in snapshot) {
            try {
                future.cancel(mayInterrupt)
            } catch (e: ProcessCanceledException) {
                throw e
            } catch (e: CancellationException) {
                throw e
            } catch (_: Throwable) {
            }
        }
    }

    companion object {
        const val STATUS_BAR_WIDGET_ID = "DsAutocompleteStatusWidget"
        const val NOTIFICATION_GROUP_ID = "DS Autocomplete"
        const val DEFAULT_SPECULATIVE_PREFETCH_COOLDOWN_MS = 1500L
        const val MAX_TRACKED_FUTURES = 128

        fun getInstance(): DsRuntimeService =
            ApplicationManager.getApplication().getService(DsRuntimeService::class.java)
    }
}

/**
 * Shared editor metadata & notification helpers so completion, actions, and UI never duplicate
 * language resolution or balloon dispatch logic.
 */
object DsEditorSupport {
    fun resolveFile(editor: Editor): VirtualFile? =
        editor.virtualFile ?: FileDocumentManager.getInstance().getFile(editor.document)

    fun resolveLanguageId(psiFile: PsiFile?, virtualFile: VirtualFile?): String {
        val rawLang = psiFile?.language?.id?.trim().orEmpty()
        val ext = virtualFile?.extension?.trim().orEmpty()
        val fileTypeName = virtualFile?.fileType?.name?.trim().orEmpty()

        if (rawLang.equals("TypeScript", ignoreCase = true) && ext.equals("tsx", ignoreCase = true)) {
            return "typescriptreact"
        }
        if ((rawLang.equals("JavaScript", ignoreCase = true) || rawLang.equals("ECMAScript 6", ignoreCase = true)) &&
            ext.equals("jsx", ignoreCase = true)
        ) {
            return "javascriptreact"
        }

        val normalizedLang = if (rawLang.isNotEmpty()) DsConstants.normalizeLanguageId(rawLang) else ""
        if (normalizedLang.isNotEmpty() && normalizedLang != "plaintext") {
            return normalizedLang
        }
        if (ext.isNotEmpty()) {
            return DsConstants.normalizeLanguageId(ext)
        }
        if (fileTypeName.isNotEmpty()) {
            return DsConstants.normalizeLanguageId(fileTypeName)
        }
        return ""
    }

    fun resolveUri(virtualFile: VirtualFile?, psiFile: PsiFile? = null): String =
        (virtualFile ?: psiFile?.virtualFile)?.url.orEmpty()

    fun resolveFileName(virtualFile: VirtualFile?, psiFile: PsiFile? = null): String =
        (virtualFile ?: psiFile?.virtualFile)?.name ?: psiFile?.name ?: "untitled"

    fun notify(
        project: Project?,
        message: String,
        type: NotificationType = NotificationType.INFORMATION,
        title: String = "DS Autocomplete",
    ) {
        val app = ApplicationManager.getApplication() ?: return
        val runnable = Runnable {
            try {
                NotificationGroupManager.getInstance()
                    .getNotificationGroup(DsRuntimeService.NOTIFICATION_GROUP_ID)
                    .createNotification(title, message, type)
                    .notify(project)
            } catch (e: ProcessCanceledException) {
                throw e
            } catch (e: CancellationException) {
                throw e
            } catch (_: Throwable) {
            }
        }
        if (app.isDispatchThread) {
            runnable.run()
        } else {
            app.invokeLater(runnable, ModalityState.any())
        }
    }
}
