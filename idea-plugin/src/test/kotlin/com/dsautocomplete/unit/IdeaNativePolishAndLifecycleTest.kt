package com.dsautocomplete.unit

import com.dsautocomplete.completion.DsDocumentEditFastPath
import com.dsautocomplete.completion.DsIdeCompletionConflictDetector
import com.dsautocomplete.completion.DsLookupActionPromoter
import com.dsautocomplete.core.transport.RemoteModelInfo
import com.dsautocomplete.settings.DsCredentialStore
import com.dsautocomplete.settings.DsRuntimeService
import com.dsautocomplete.settings.DsSettingsConfigurable
import com.dsautocomplete.settings.DsSettingsState
import com.dsautocomplete.settings.PendingSuggestion
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.progress.ProcessCanceledException
import com.intellij.openapi.util.Key
import com.intellij.openapi.util.UserDataHolderBase
import com.intellij.ui.components.JBCheckBox
import com.intellij.ui.components.JBScrollPane
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotSame
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertSame
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.awt.Component
import java.awt.Container
import java.lang.reflect.Proxy
import java.util.concurrent.AbstractExecutorService
import java.util.concurrent.Callable
import java.util.concurrent.CancellationException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Delayed
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import javax.swing.AbstractButton
import javax.swing.JButton

class IdeaNativePolishAndLifecycleTest {

    private class TrackingCharSequence(
        private val delegate: String,
    ) : CharSequence {
        var toStringCalls: Int = 0
            private set
        var subSequenceCalls: Int = 0
            private set

        override val length: Int
            get() = delegate.length

        override fun get(index: Int): Char = delegate[index]

        override fun subSequence(startIndex: Int, endIndex: Int): CharSequence {
            subSequenceCalls++
            return delegate.subSequence(startIndex, endIndex)
        }

        override fun toString(): String {
            toStringCalls++
            return delegate
        }
    }

    private class CapturingScheduledExecutor : AbstractExecutorService(), ScheduledExecutorService {
        val scheduledFutures = mutableListOf<ManualScheduledFuture<*>>()
        val submittedRunnables = mutableListOf<Runnable>()

        class ManualScheduledFuture<V>(
            private val runnable: Runnable? = null,
            private val callable: Callable<V>? = null,
        ) : CompletableFuture<V>(), ScheduledFuture<V> {
            override fun getDelay(unit: TimeUnit): Long = 1000L

            override fun compareTo(other: Delayed): Int = 0

            fun runNow() {
                if (isDone || isCancelled) return
                try {
                    if (runnable != null) {
                        runnable.run()
                        complete(null)
                    } else if (callable != null) {
                        complete(callable.call())
                    }
                } catch (t: Throwable) {
                    completeExceptionally(t)
                }
            }
        }

        override fun schedule(command: Runnable, delay: Long, unit: TimeUnit): ScheduledFuture<*> {
            val future = ManualScheduledFuture<Any?>(runnable = command)
            scheduledFutures.add(future)
            return future
        }

        override fun <V> schedule(callable: Callable<V>, delay: Long, unit: TimeUnit): ScheduledFuture<V> {
            val future = ManualScheduledFuture(callable = callable)
            scheduledFutures.add(future)
            return future
        }

        override fun scheduleAtFixedRate(
            command: Runnable,
            initialDelay: Long,
            period: Long,
            unit: TimeUnit,
        ): ScheduledFuture<*> = schedule(command, initialDelay, unit)

        override fun scheduleWithFixedDelay(
            command: Runnable,
            initialDelay: Long,
            delay: Long,
            unit: TimeUnit,
        ): ScheduledFuture<*> = schedule(command, initialDelay, unit)

        override fun shutdown() = Unit

        override fun shutdownNow(): List<Runnable> = emptyList()

        override fun isShutdown(): Boolean = false

        override fun isTerminated(): Boolean = false

        override fun awaitTermination(timeout: Long, unit: TimeUnit): Boolean = true

        override fun execute(command: Runnable) {
            submittedRunnables.add(command)
        }
    }

    @Test
    fun credentialStoreLazilyCreatesExecutorShutsDownOnDisposeAndRecreatesOnReuse() {
        val originalFactory = DsCredentialStore.executorFactory
        val createdCount = AtomicInteger(0)
        try {
            DsCredentialStore.shutdownForDispose()
            assertFalse(DsCredentialStore.hasActiveWriteExecutor(), "Executor should start uninitialized")

            DsCredentialStore.executorFactory = {
                val id = createdCount.incrementAndGet()
                Executors.newSingleThreadExecutor { r ->
                    Thread(r, "test-cred-write-$id").apply { isDaemon = true }
                }
            }

            assertFalse(DsCredentialStore.hasActiveWriteExecutor(), "Setting factory must remain lazy")
            val first = DsCredentialStore.getOrCreateWriteExecutor()
            val second = DsCredentialStore.getOrCreateWriteExecutor()
            assertSame(first, second)
            assertTrue(DsCredentialStore.hasActiveWriteExecutor())
            assertEquals(1, createdCount.get())

            DsCredentialStore.shutdownForDispose()
            assertTrue(first.isShutdown, "shutdownForDispose must invoke shutdownNow()")
            assertFalse(DsCredentialStore.hasActiveWriteExecutor())

            val recreated = DsCredentialStore.getOrCreateWriteExecutor()
            assertNotSame(first, recreated, "Subsequent write after dispose must recreate a fresh executor")
            assertFalse(recreated.isShutdown)
            assertEquals(2, createdCount.get())

            val ran = CountDownLatch(1)
            recreated.execute { ran.countDown() }
            assertTrue(ran.await(2, TimeUnit.SECONDS))
        } finally {
            DsCredentialStore.shutdownForDispose()
            DsCredentialStore.executorFactory = originalFactory
        }
    }

    @Test
    fun runtimeServiceTracksBoundsAutoRemovesAndCancelsAllPendingFuturesAndListenersOnDispose() {
        val runtime = DsRuntimeService()
        val capturingScheduler = CapturingScheduledExecutor()
        val warmUpExecutor = Executors.newSingleThreadExecutor { r ->
            Thread(r, "test-runtime-warmup").apply { isDaemon = true }
        }
        val originalCredFactory = DsCredentialStore.executorFactory
        try {
            DsCredentialStore.executorFactory = {
                Executors.newSingleThreadExecutor { r ->
                    Thread(r, "test-cred-for-runtime").apply { isDaemon = true }
                }
            }
            val credExec = DsCredentialStore.getOrCreateWriteExecutor()
            assertTrue(DsCredentialStore.hasActiveWriteExecutor())

            runtime.scheduledExecutorProvider = { capturingScheduler }
            runtime.backgroundExecutorProvider = { warmUpExecutor }

            // 1. Thread-safe single DocumentListener registration + reset on dispose
            val threadCount = 12
            val startGate = CountDownLatch(1)
            val doneGate = CountDownLatch(threadCount)
            val wins = AtomicInteger(0)
            repeat(threadCount) {
                Thread {
                    startGate.await()
                    if (runtime.tryMarkDocumentListenerInstalled()) {
                        wins.incrementAndGet()
                    }
                    doneGate.countDown()
                }.start()
            }
            startGate.countDown()
            assertTrue(doneGate.await(5, TimeUnit.SECONDS))
            assertEquals(1, wins.get())
            assertFalse(runtime.tryMarkDocumentListenerInstalled())

            // 2. showTransientStatus tracks future, auto-removes on completion, and cancels on manual clear
            val clear1 = runtime.showTransientStatus("status-1", autoClearMs = 2000L)
            assertEquals(1, runtime.pendingScheduledFutureCount())
            clear1()
            assertEquals(0, runtime.pendingScheduledFutureCount())
            assertTrue(capturingScheduler.scheduledFutures[0].isCancelled)

            runtime.showTransientStatus("status-2", autoClearMs = 2000L)
            assertEquals(1, runtime.pendingScheduledFutureCount())
            capturingScheduler.scheduledFutures[1].runNow()
            assertEquals(0, runtime.pendingScheduledFutureCount(), "Completed scheduled future must auto-remove")
            assertNull(runtime.getTransientStatus())

            // 3. showDelayedTransientStatus tracks outer and nested autoClear futures and cancels cleanly
            val cancelDelayed = runtime.showDelayedTransientStatus("delayed", delayMs = 250L, autoClearMs = 3000L)
            assertEquals(1, runtime.pendingScheduledFutureCount())
            capturingScheduler.scheduledFutures[2].runNow()
            // Outer completed & removed; nested autoClear scheduled
            assertEquals("delayed", runtime.getTransientStatus())
            assertEquals(1, runtime.pendingScheduledFutureCount())
            cancelDelayed()
            assertEquals(0, runtime.pendingScheduledFutureCount())
            assertTrue(capturingScheduler.scheduledFutures[3].isCancelled)
            assertNull(runtime.getTransientStatus())

            // 4. Leave pending delayed + transient futures + active warm-up future, then dispose()
            runtime.showTransientStatus("pending-1", autoClearMs = 5000L)
            runtime.showDelayedTransientStatus("pending-delayed", delayMs = 400L, autoClearMs = 1000L)
            assertEquals(2, runtime.pendingScheduledFutureCount())

            // Test bounded cap (> MAX_TRACKED_FUTURES)
            repeat(DsRuntimeService.MAX_TRACKED_FUTURES + 16) { idx ->
                runtime.showTransientStatus("burst-$idx", autoClearMs = 5000L)
            }
            assertTrue(
                runtime.pendingScheduledFutureCount() <= DsRuntimeService.MAX_TRACKED_FUTURES,
                "Pending scheduled futures must stay bounded <= ${DsRuntimeService.MAX_TRACKED_FUTURES}",
            )

            // Queue a blocked task first on warmUpExecutor so the warm-up task sits pending in queue
            val blockerStart = CountDownLatch(1)
            val blockerRelease = CountDownLatch(1)
            warmUpExecutor.execute {
                blockerStart.countDown()
                try {
                    blockerRelease.await(5, TimeUnit.SECONDS)
                } catch (_: InterruptedException) {
                }
            }
            assertTrue(blockerStart.await(2, TimeUnit.SECONDS))
            runtime.warmUpTransportAsync("https://api.deepseek.com/beta/completions", "test-key")
            assertEquals(1, runtime.pendingWarmUpFutureCount())

            runtime.dispose()

            assertEquals(0, runtime.pendingScheduledFutureCount())
            assertEquals(0, runtime.pendingWarmUpFutureCount())
            assertTrue(capturingScheduler.scheduledFutures.all { it.isDone || it.isCancelled })
            assertTrue(credExec.isShutdown, "dispose() must call DsCredentialStore.shutdownForDispose()")
            assertFalse(DsCredentialStore.hasActiveWriteExecutor())
            assertTrue(
                runtime.tryMarkDocumentListenerInstalled(),
                "dispose() must reset documentListenerInstalled for dynamic reload",
            )
            blockerRelease.countDown()
        } finally {
            runtime.dispose()
            warmUpExecutor.shutdownNow()
            DsCredentialStore.shutdownForDispose()
            DsCredentialStore.executorFactory = originalCredFactory
        }
    }

    @Test
    fun documentEditFastPathAvoidsHugeToStringAndUnnecessaryNormalization() {
        val emptyFrag = TrackingCharSequence("")
        val emptyDecision = DsDocumentEditFastPath.evaluate(
            uri = "file:///App.java",
            isTransforming = false,
            isWholeTextReplaced = false,
            eventOffset = 10,
            newFragment = emptyFrag,
            pendingSuggestion = PendingSuggestion("file:///App.java", 10, "x"),
        )
        assertTrue(emptyDecision.isNoOp)
        assertNull(emptyDecision.recentEditSnippet)
        assertNull(emptyDecision.acceptanceCandidate)
        assertEquals(0, emptyFrag.toStringCalls)
        assertEquals(0, emptyFrag.subSequenceCalls)

        // Large paste (> 4096 chars) without pending suggestion must slice <= 240 chars and never call toString()
        val paste6k = TrackingCharSequence("abcde".repeat(1200)) // 6000 chars
        val noPendingDecision = DsDocumentEditFastPath.evaluate(
            uri = "file:///App.java",
            isTransforming = false,
            isWholeTextReplaced = false,
            eventOffset = 42,
            newFragment = paste6k,
            pendingSuggestion = null,
        )
        assertFalse(noPendingDecision.isNoOp)
        assertEquals(240, noPendingDecision.recentEditSnippet?.length)
        assertNull(noPendingDecision.acceptanceCandidate)
        assertEquals(0, paste6k.toStringCalls)
        assertEquals(1, paste6k.subSequenceCalls)

        // Large paste (> 4096 chars) with a short pending suggestion at same offset must also avoid full toString()
        val paste6kMismatch = TrackingCharSequence("xyz".repeat(2000)) // 6000 chars
        val shortPendingDecision = DsDocumentEditFastPath.evaluate(
            uri = "file:///App.java",
            isTransforming = false,
            isWholeTextReplaced = false,
            eventOffset = 42,
            newFragment = paste6kMismatch,
            pendingSuggestion = PendingSuggestion("file:///App.java", 42, "return x;"),
        )
        assertEquals(240, shortPendingDecision.recentEditSnippet?.length)
        assertNull(shortPendingDecision.acceptanceCandidate)
        assertEquals(0, paste6kMismatch.toStringCalls)

        // Huge paste (> 8192 chars) even with matching-length suggestion must never check acceptance
        val paste9kText = "a".repeat(9000)
        val paste9k = TrackingCharSequence(paste9kText)
        val hugeDecision = DsDocumentEditFastPath.evaluate(
            uri = "file:///App.java",
            isTransforming = false,
            isWholeTextReplaced = false,
            eventOffset = 10,
            newFragment = paste9k,
            pendingSuggestion = PendingSuggestion("file:///App.java", 10, paste9kText),
        )
        assertEquals(240, hugeDecision.recentEditSnippet?.length)
        assertNull(hugeDecision.acceptanceCandidate)
        assertEquals(0, paste9k.toStringCalls)

        // Whole-text replace without pending suggestion does neither slice nor toString()
        val wholeReplace = TrackingCharSequence("line\n".repeat(1000))
        val wholeDecision = DsDocumentEditFastPath.evaluate(
            uri = "file:///App.java",
            isTransforming = false,
            isWholeTextReplaced = true,
            eventOffset = 0,
            newFragment = wholeReplace,
            pendingSuggestion = null,
        )
        assertFalse(wholeDecision.isNoOp)
        assertNull(wholeDecision.recentEditSnippet)
        assertNull(wholeDecision.acceptanceCandidate)
        assertEquals(0, wholeReplace.toStringCalls)
        assertEquals(0, wholeReplace.subSequenceCalls)

        // Normal acceptance <= 240 reuses sliced string and normalizes CRLF only when CR exists
        val smallCrlf = TrackingCharSequence("int a = 1;\r\nreturn a;")
        val acceptSmall = DsDocumentEditFastPath.evaluate(
            uri = "file:///App.java",
            isTransforming = false,
            isWholeTextReplaced = false,
            eventOffset = 100,
            newFragment = smallCrlf,
            pendingSuggestion = PendingSuggestion("file:///App.java", 100, "int a = 1;\nreturn a;"),
        )
        assertEquals("int a = 1;\r\nreturn a;", acceptSmall.recentEditSnippet)
        assertEquals("int a = 1;\nreturn a;", acceptSmall.acceptanceCandidate)
        assertEquals(0, smallCrlf.toStringCalls)

        // Medium matching suggestion (5000 chars <= 8192) still supports acceptance check
        val mediumText = "v".repeat(5000)
        val mediumFrag = TrackingCharSequence(mediumText)
        val acceptMedium = DsDocumentEditFastPath.evaluate(
            uri = "file:///App.java",
            isTransforming = false,
            isWholeTextReplaced = false,
            eventOffset = 200,
            newFragment = mediumFrag,
            pendingSuggestion = PendingSuggestion("file:///App.java", 200, mediumText),
        )
        assertEquals(240, acceptMedium.recentEditSnippet?.length)
        assertEquals(mediumText, acceptMedium.acceptanceCandidate)
        assertEquals(1, mediumFrag.toStringCalls)
    }

    @Test
    fun ideConflictDetectorParameterInfoFailsClosedAndPropagatesCancellation() {
        val disposedEditor = createEditorProxy(disposed = true)
        assertFalse(DsIdeCompletionConflictDetector.hasActiveParameterInfo(disposedEditor))

        val backingHolder = UserDataHolderBase()
        val normalEditor = createEditorProxy(disposed = false, userDataDelegate = backingHolder)
        assertFalse(DsIdeCompletionConflictDetector.hasActiveParameterInfo(normalEditor))

        val brokenEditor = createEditorProxy(disposed = false, throwOnUserData = IllegalStateException("unavailable"))
        assertFalse(DsIdeCompletionConflictDetector.hasActiveParameterInfo(brokenEditor))

        val pceEditor = createEditorProxy(disposed = false, throwOnUserData = ProcessCanceledException())
        assertThrows(ProcessCanceledException::class.java) {
            DsIdeCompletionConflictDetector.hasActiveParameterInfo(pceEditor)
        }

        val ceEditor = createEditorProxy(disposed = false, throwOnUserData = CancellationException("cancelled"))
        assertThrows(CancellationException::class.java) {
            DsIdeCompletionConflictDetector.hasActiveParameterInfo(ceEditor)
        }
    }

    @Test
    fun lookupActionPromoterPureDecisionMatrixCoversAllNativeConflicts() {
        assertFalse(
            DsLookupActionPromoter.shouldSuppressInlineInsert(
                preferIdeLookupOnTab = false,
                hasInsertAction = true,
                hasActiveLookup = true,
                hasEnabledChooseItem = true,
                hasActiveTemplate = true,
                hasEnabledNextVar = true,
                hasEnabledExpandTemplate = true,
                hasEnabledFinishTemplate = true,
                hasEnabledNextParameter = true,
            ),
        )
        assertFalse(
            DsLookupActionPromoter.shouldSuppressInlineInsert(
                preferIdeLookupOnTab = true,
                hasInsertAction = false,
                hasActiveLookup = true,
                hasEnabledChooseItem = true,
                hasActiveTemplate = true,
                hasEnabledNextVar = true,
                hasEnabledExpandTemplate = true,
                hasEnabledFinishTemplate = true,
            ),
        )
        assertTrue(
            DsLookupActionPromoter.shouldSuppressInlineInsert(
                preferIdeLookupOnTab = true,
                hasInsertAction = true,
                hasActiveLookup = true,
                hasEnabledChooseItem = true,
                hasActiveTemplate = false,
                hasEnabledNextVar = false,
                hasEnabledExpandTemplate = false,
                hasEnabledFinishTemplate = false,
            ),
        )
        assertFalse(
            DsLookupActionPromoter.shouldSuppressInlineInsert(
                preferIdeLookupOnTab = true,
                hasInsertAction = true,
                hasActiveLookup = false,
                hasEnabledChooseItem = true,
                hasActiveTemplate = false,
                hasEnabledNextVar = false,
                hasEnabledExpandTemplate = false,
                hasEnabledFinishTemplate = false,
            ),
        )
        assertTrue(
            DsLookupActionPromoter.shouldSuppressInlineInsert(
                preferIdeLookupOnTab = true,
                hasInsertAction = true,
                hasActiveLookup = false,
                hasEnabledChooseItem = false,
                hasActiveTemplate = true,
                hasEnabledNextVar = true,
                hasEnabledExpandTemplate = false,
                hasEnabledFinishTemplate = false,
            ),
        )
        assertFalse(
            DsLookupActionPromoter.shouldSuppressInlineInsert(
                preferIdeLookupOnTab = true,
                hasInsertAction = true,
                hasActiveLookup = false,
                hasEnabledChooseItem = false,
                hasActiveTemplate = false,
                hasEnabledNextVar = true,
                hasEnabledExpandTemplate = false,
                hasEnabledFinishTemplate = false,
            ),
        )
        assertTrue(
            DsLookupActionPromoter.shouldSuppressInlineInsert(
                preferIdeLookupOnTab = true,
                hasInsertAction = true,
                hasActiveLookup = false,
                hasEnabledChooseItem = false,
                hasActiveTemplate = false,
                hasEnabledNextVar = false,
                hasEnabledExpandTemplate = true,
                hasEnabledFinishTemplate = false,
            ),
        )
        assertTrue(
            DsLookupActionPromoter.shouldSuppressInlineInsert(
                preferIdeLookupOnTab = true,
                hasInsertAction = true,
                hasActiveLookup = false,
                hasEnabledChooseItem = false,
                hasActiveTemplate = true,
                hasEnabledNextVar = false,
                hasEnabledExpandTemplate = false,
                hasEnabledFinishTemplate = true,
            ),
        )
        assertTrue(
            DsLookupActionPromoter.shouldSuppressInlineInsert(
                preferIdeLookupOnTab = true,
                hasInsertAction = true,
                hasActiveLookup = false,
                hasEnabledChooseItem = false,
                hasActiveTemplate = false,
                hasEnabledNextVar = false,
                hasEnabledExpandTemplate = false,
                hasEnabledFinishTemplate = false,
                hasEnabledNextParameter = true,
            ),
        )
        assertFalse(
            DsLookupActionPromoter.shouldSuppressInlineInsert(
                preferIdeLookupOnTab = true,
                hasInsertAction = true,
                hasActiveLookup = false,
                hasEnabledChooseItem = false,
                hasActiveTemplate = false,
                hasEnabledNextVar = false,
                hasEnabledExpandTemplate = false,
                hasEnabledFinishTemplate = false,
                hasEnabledNextParameter = false,
            ),
        )
    }

    @Test
    fun settingsStateAndConfigurableScrollableUiApplyResetAndDisposeWipeWorkCleanly() {
        val state = DsSettingsState()
        assertTrue(state.previewBeforeApply)
        assertTrue(state.negativeCacheEnabled)

        val runtime = DsRuntimeService()
        val originalCredFactory = DsCredentialStore.executorFactory
        val credWriteDone = AtomicBoolean(false)
        DsCredentialStore.executorFactory = {
            Executors.newSingleThreadExecutor { r ->
                Thread({
                    credWriteDone.set(true)
                    r.run()
                }, "test-settings-cred").apply { isDaemon = true }
            }
        }

        val configurable = DsSettingsConfigurable().apply {
            settingsStateProvider = { state }
            runtimeProvider = { runtime }
        }
        try {
            val root = configurable.createComponent()
            assertTrue(root is JBScrollPane, "Settings component must be wrapped in JBScrollPane")
            val scroll = root as JBScrollPane
            assertNull(scroll.viewportBorder, "JBScrollPane viewportBorder should be borderless")
            val borderInsets = scroll.border?.getBorderInsets(scroll)
            if (borderInsets != null) {
                assertEquals(0, borderInsets.top)
                assertEquals(0, borderInsets.left)
                assertEquals(0, borderInsets.bottom)
                assertEquals(0, borderInsets.right)
            }

            val previewCheck = findButton<JBCheckBox>(root, "AI 修改与生成注释应用前显示行内 Diff 预览")
            val negCacheCheck = findButton<JBCheckBox>(root, "启用空结果/拒绝位置短时负缓存（减少无效请求）")
            val testConnBtn = findButton<JButton>(root, "测试连接")
            assertTrue(previewCheck.isSelected)
            assertTrue(negCacheCheck.isSelected)
            assertEquals("测试连接", testConnBtn.text)
            assertFalse(configurable.isModified)

            previewCheck.isSelected = false
            assertTrue(configurable.isModified)
            configurable.apply()
            assertFalse(state.previewBeforeApply)
            assertTrue(state.negativeCacheEnabled)
            assertFalse(configurable.isModified)

            negCacheCheck.isSelected = false
            assertTrue(configurable.isModified)
            configurable.apply()
            assertFalse(state.negativeCacheEnabled)
            assertFalse(configurable.isModified)

            // Reset restores persisted values
            state.previewBeforeApply = true
            state.negativeCacheEnabled = true
            configurable.reset()
            assertTrue(previewCheck.isSelected)
            assertTrue(negCacheCheck.isSelected)
            assertFalse(configurable.isModified)

            // Verify disposeUIResources wipes sensitive cached key and staged remote models
            configurable.seedTransientUiStateForTest(
                safeKey = "sk-transient-secret-value",
                modelsBase = "https://api.deepseek.com/beta/completions",
                models = listOf(RemoteModelInfo("deepseek-v4.1-flash", "DeepSeek V4.1 Flash", "deepseek")),
            )
            assertEquals("sk-transient-secret-value", configurable.loadedSafeKeyForTest())
            assertEquals(1, configurable.stagedRemoteModelsForTest().size)

            configurable.disposeUIResources()
            assertNull(configurable.rootPanelForTest())
            assertEquals("", configurable.loadedSafeKeyForTest())
            assertEquals("", configurable.stagedRemoteModelsBaseForTest())
            assertTrue(configurable.stagedRemoteModelsForTest().isEmpty())
        } finally {
            configurable.disposeUIResources()
            runtime.dispose()
            DsCredentialStore.shutdownForDispose()
            DsCredentialStore.executorFactory = originalCredFactory
        }
    }

    private fun createEditorProxy(
        disposed: Boolean,
        userDataDelegate: UserDataHolderBase? = null,
        throwOnUserData: Throwable? = null,
    ): Editor {
        val loader = Editor::class.java.classLoader
        return Proxy.newProxyInstance(loader, arrayOf(Editor::class.java)) { _, method, args ->
            when (method.name) {
                "isDisposed" -> disposed
                "getUserData" -> {
                    if (throwOnUserData != null) throw throwOnUserData
                    @Suppress("UNCHECKED_CAST")
                    userDataDelegate?.getUserData(args[0] as Key<Any?>)
                }
                "putUserData" -> {
                    if (throwOnUserData != null) throw throwOnUserData
                    @Suppress("UNCHECKED_CAST")
                    userDataDelegate?.putUserData(args[0] as Key<Any?>, args[1])
                    null
                }
                "putUserDataIfAbsent" -> {
                    if (throwOnUserData != null) throw throwOnUserData
                    @Suppress("UNCHECKED_CAST")
                    userDataDelegate?.putUserDataIfAbsent(args[0] as Key<Any?>, args[1])
                }
                "toString" -> "MockEditorProxy(disposed=$disposed)"
                "hashCode" -> System.identityHashCode(this)
                "equals" -> false
                else -> when (method.returnType) {
                    java.lang.Boolean.TYPE -> false
                    Integer.TYPE -> 0
                    java.lang.Long.TYPE -> 0L
                    else -> null
                }
            }
        } as Editor
    }

    private inline fun <reified T : AbstractButton> findButton(root: Component, text: String): T {
        val matches = collectComponentsOfType(root, T::class.java).filter { it.text == text }
        assertEquals(1, matches.size, "Expected exactly 1 ${T::class.java.simpleName} with text '$text', found ${matches.size}")
        return matches[0]
    }

    private fun <T : Component> collectComponentsOfType(root: Component, clazz: Class<T>): List<T> {
        val matches = mutableListOf<T>()
        fun walk(c: Component) {
            if (clazz.isInstance(c)) {
                matches.add(clazz.cast(c))
            }
            if (c is Container) {
                for (child in c.components) {
                    walk(child)
                }
            }
        }
        walk(root)
        return matches
    }
}
