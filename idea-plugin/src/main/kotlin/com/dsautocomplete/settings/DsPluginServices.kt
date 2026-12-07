package com.dsautocomplete.settings

import com.dsautocomplete.core.cache.PrefixSlidingCache
import com.dsautocomplete.core.cache.RecentEditsTracker
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.telemetry.DsTelemetry
import com.dsautocomplete.core.transport.DeepSeekTransport
import com.dsautocomplete.core.transport.RemoteModelInfo
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.Service
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.project.ProjectManager
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.openapi.wm.WindowManager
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
 * Application-wide runtime services shared across completion, actions, intentions, and status bar UI.
 */
@Service(Service.Level.APP)
class DsRuntimeService : Disposable {
    val telemetry: DsTelemetry = DsTelemetry()
    val transport: DeepSeekTransport = DeepSeekTransport(telemetry)
    val cache: PrefixSlidingCache = PrefixSlidingCache()
    val recentEdits: RecentEditsTracker = RecentEditsTracker()
    val remoteModels: CopyOnWriteArrayList<RemoteModelInfo> = CopyOnWriteArrayList()

    private val activeTransformingUris = ConcurrentHashMap<String, AtomicInteger>()
    private val lastKeystrokeAtMs = AtomicLong(0L)
    private val lastSuggestion = AtomicReference<PendingSuggestion?>(null)
    private val transientStatus = AtomicReference<String?>(null)
    private val transientGeneration = AtomicLong(0L)
    private val statusListeners = CopyOnWriteArrayList<() -> Unit>()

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

    fun getTransientStatus(): String? = transientStatus.get()

    fun showTransientStatus(text: String, autoClearMs: Long = 0L) {
        val gen = transientGeneration.incrementAndGet()
        transientStatus.set(text)
        notifyStatusChanged()
        if (autoClearMs > 0L) {
            AppExecutorUtil.getAppScheduledExecutorService().schedule(
                {
                    if (transientGeneration.get() == gen) {
                        transientStatus.set(null)
                        notifyStatusChanged()
                    }
                },
                autoClearMs,
                TimeUnit.MILLISECONDS,
            )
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
        val app = ApplicationManager.getApplication() ?: return
        val refreshTask = Runnable {
            val projects = try {
                ProjectManager.getInstance().openProjects
            } catch (_: Throwable) {
                emptyArray()
            }
            for (project in projects) {
                if (project.isDisposed) continue
                try {
                    WindowManager.getInstance().getStatusBar(project)?.updateWidget(STATUS_BAR_WIDGET_ID)
                } catch (_: Throwable) {
                }
            }
        }
        if (app.isDispatchThread) {
            refreshTask.run()
        } else {
            app.invokeLater(refreshTask)
        }
    }

    override fun dispose() {
        transport.supersedeAll()
        cache.clear()
        statusListeners.clear()
        activeTransformingUris.clear()
    }

    companion object {
        const val STATUS_BAR_WIDGET_ID = "DsAutocompleteStatusWidget"
        const val NOTIFICATION_GROUP_ID = "DS Autocomplete"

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
            app.invokeLater(runnable)
        }
    }
}
