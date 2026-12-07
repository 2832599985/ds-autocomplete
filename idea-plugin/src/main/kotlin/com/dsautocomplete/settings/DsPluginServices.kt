package com.dsautocomplete.settings

import com.dsautocomplete.core.cache.InFlightCompletionCoalescer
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
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.psi.PsiFile
import com.intellij.util.concurrency.AppExecutorUtil
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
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

    val telemetry: DsTelemetry = DsTelemetry()
    val transport: DeepSeekTransport = DeepSeekTransport(telemetry)
    val cache: PrefixSlidingCache = PrefixSlidingCache()
    val coalescer: InFlightCompletionCoalescer = InFlightCompletionCoalescer()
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
        val clearer = {
            if (transientStatus.compareAndSet(state, null)) {
                notifyStatusChanged()
            }
        }
        if (autoClearMs > 0L) {
            AppExecutorUtil.getAppScheduledExecutorService().schedule(
                clearer,
                autoClearMs,
                TimeUnit.MILLISECONDS,
            )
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
        val scheduledFuture = try {
            AppExecutorUtil.getAppScheduledExecutorService().schedule(
                {
                    if (cleared.get() || transientGeneration.get() != gen) return@schedule
                    val state = TransientState(gen, text)
                    if (cleared.get() || transientGeneration.get() != gen) return@schedule
                    transientStatus.set(state)
                    notifyStatusChanged()
                    val clearFn: () -> Unit = {
                        if (transientStatus.compareAndSet(state, null)) {
                            notifyStatusChanged()
                        }
                    }
                    activeClearer.set(clearFn)
                    if (cleared.get()) {
                        clearFn()
                    } else if (autoClearMs > 0L) {
                        try {
                            AppExecutorUtil.getAppScheduledExecutorService().schedule(
                                clearFn,
                                autoClearMs,
                                TimeUnit.MILLISECONDS,
                            )
                        } catch (_: Throwable) {
                        }
                    }
                },
                delayMs,
                TimeUnit.MILLISECONDS,
            )
        } catch (_: Throwable) {
            null
        }
        return {
            if (cleared.compareAndSet(false, true)) {
                scheduledFuture?.cancel(false)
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
        try {
            AppExecutorUtil.getAppExecutorService().execute {
                val models = transport.warmUpConnection(normBase, trimmedKey, timeoutMs = 3000)
                if (models.isNotEmpty() && getRemoteModelsForBase(normBase).isEmpty()) {
                    setRemoteModels(normBase, models)
                    notifyStatusChanged()
                }
            }
        } catch (_: Throwable) {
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
            } catch (_: Throwable) {
            }
        }
    }

    override fun dispose() {
        coalescer.cancelAll()
        transport.supersedeAll()
        cache.clear()
        neighborDocCache.clear()
        javaPsiContextCache.clear()
        lastSpeculativePrefetchAtMs.set(0L)
        remoteModelsState.set(null)
        statusListeners.clear()
        activeTransformingUris.clear()
    }

    companion object {
        const val STATUS_BAR_WIDGET_ID = "DsAutocompleteStatusWidget"
        const val NOTIFICATION_GROUP_ID = "DS Autocomplete"
        const val DEFAULT_SPECULATIVE_PREFETCH_COOLDOWN_MS = 1500L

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
