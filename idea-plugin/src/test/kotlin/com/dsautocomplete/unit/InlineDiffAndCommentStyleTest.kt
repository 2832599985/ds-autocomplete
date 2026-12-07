package com.dsautocomplete.unit

import com.dsautocomplete.actions.CommentStyleDetector
import com.dsautocomplete.actions.DsInlineDiffPreview
import com.dsautocomplete.actions.DsSelectionHelper
import com.dsautocomplete.completion.DsNesService
import com.dsautocomplete.core.cache.RecentEditsTracker
import com.dsautocomplete.core.transport.CircuitState
import com.dsautocomplete.core.transport.DeepSeekTransport
import com.dsautocomplete.core.transport.MiniJson
import com.dsautocomplete.core.transport.RequestChannel
import com.dsautocomplete.core.transport.TransportConfig
import com.dsautocomplete.settings.DsRuntimeService
import com.dsautocomplete.settings.DsSettingsConfigurable
import com.dsautocomplete.settings.DsSettingsState
import com.intellij.openapi.application.Application
import com.intellij.openapi.progress.util.AbstractProgressIndicatorBase
import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.io.IOException
import java.lang.reflect.Proxy
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Paths
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

class InlineDiffAndCommentStyleTest {

    private fun sseDelta(text: String): String =
        MiniJson.toJson(mapOf("choices" to listOf(mapOf("delta" to mapOf("content" to text)))))

    private fun mockApplication(headless: Boolean, unitTestMode: Boolean): Application {
        return Proxy.newProxyInstance(
            Application::class.java.classLoader,
            arrayOf(Application::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "isHeadlessEnvironment" -> headless
                "isUnitTestMode" -> unitTestMode
                "toString" -> "MockApplication(headless=$headless, unitTest=$unitTestMode)"
                else -> null
            }
        } as Application
    }

    @Test
    fun computeLineDiffHunksHandlesIdenticalInsertDeleteAndMultiHunk() {
        val same = DsInlineDiffPreview.computeLineDiffHunks("a\r\nb\r\n", "a\nb\n")
        assertEquals(0, same.totalAdded)
        assertEquals(0, same.totalRemoved)
        assertTrue(same.hunks.isEmpty())
        assertEquals("", DsInlineDiffPreview.formatUnifiedDiffPreview("a\nb\n", "a\nb\n"))

        val mod = DsInlineDiffPreview.computeLineDiffHunks("l1\nold\nl3", "l1\nnew1\nnew2\nl3")
        assertEquals(1, mod.totalRemoved)
        assertEquals(2, mod.totalAdded)
        assertEquals(1, mod.hunks.size)
        val h0 = mod.hunks[0]
        assertEquals(0, h0.id)
        assertEquals(1, h0.origStartLine)
        assertEquals(2, h0.origEndLine)
        assertEquals(listOf("old"), h0.origLines)
        assertEquals(listOf("new1", "new2"), h0.newLines)
        assertEquals(2, h0.addedCount)
        assertEquals(1, h0.removedCount)

        val ins = DsInlineDiffPreview.computeLineDiffHunks("", "first\nsecond")
        assertEquals(2, ins.totalAdded)
        assertEquals(0, ins.totalRemoved)
        assertEquals("first\nsecond", DsInlineDiffPreview.applySelectedHunks("", "first\nsecond", listOf(0)))
        assertEquals("", DsInlineDiffPreview.applySelectedHunks("", "first\nsecond", emptyList()))

        val del = DsInlineDiffPreview.computeLineDiffHunks("one\ntwo", "")
        assertEquals(0, del.totalAdded)
        assertEquals(2, del.totalRemoved)
        assertEquals("", DsInlineDiffPreview.applySelectedHunks("one\ntwo", "", listOf(0)))
        assertEquals("one\ntwo", DsInlineDiffPreview.applySelectedHunks("one\ntwo", "", emptyList()))
    }

    @Test
    fun applySelectedHunksSupportsPartialAllAndEmptySelections() {
        val orig = listOf(
            "class Service {",
            "    int a = 1;",
            "    int keep1 = 10;",
            "    int b = 2;",
            "    int keep2 = 20;",
            "    int c = 3;",
            "}",
        ).joinToString("\n")
        val prop = listOf(
            "class Service {",
            "    // doc a",
            "    int a = 100;",
            "    int keep1 = 10;",
            "    int b = 200;",
            "    int keep2 = 20;",
            "    // doc c",
            "    int c = 300;",
            "}",
        ).joinToString("\n")

        val diff = DsInlineDiffPreview.computeLineDiffHunks(orig, prop)
        assertEquals(3, diff.hunks.size)
        assertEquals(listOf(0, 1, 2), diff.hunks.map { it.id })
        assertEquals(5, diff.totalAdded)
        assertEquals(3, diff.totalRemoved)

        assertEquals(prop, DsInlineDiffPreview.applySelectedHunks(orig, prop, listOf(0, 1, 2)))
        assertEquals(orig, DsInlineDiffPreview.applySelectedHunks(orig, prop, emptyList()))

        val partial = DsInlineDiffPreview.applySelectedHunks(orig, prop, setOf(0, 2))
        assertTrue(partial.contains("    // doc a\n    int a = 100;"))
        assertTrue(partial.contains("    int b = 2;\n"))
        assertFalse(partial.contains("int b = 200;"))
        assertTrue(partial.contains("    // doc c\n    int c = 300;"))
    }

    @Test
    fun largeMatrixFallbackProducesSingleHunkAndUnifiedDiffGroupsContext() {
        val origLines = (0 until 650).map { "int v$it = $it;" }
        val newLines = (0 until 650).map { i ->
            if (i == 10 || i == 640) "int v$i = ${i * 10};" else "int v$i = $i;"
        }
        val orig = origLines.joinToString("\n")
        val prop = newLines.joinToString("\n")

        val t0 = System.nanoTime()
        val diff = DsInlineDiffPreview.computeLineDiffHunks(orig, prop)
        val elapsedMs = (System.nanoTime() - t0) / 1_000_000L

        assertTrue(elapsedMs < 300L, "Fallback diff took ${elapsedMs}ms")
        assertEquals(1, diff.hunks.size, "650*650 > 400000 must fall back to 1 hunk")
        assertEquals(10, diff.hunks[0].origStartLine)
        assertEquals(641, diff.hunks[0].origEndLine)
        assertEquals(prop, DsInlineDiffPreview.applySelectedHunks(orig, prop, listOf(0)))
        assertEquals(orig, DsInlineDiffPreview.applySelectedHunks(orig, prop, emptyList()))

        val distantOrig = listOf("l1", "l2", "oldA", "l4", "l5", "l6", "l7", "l8", "l9", "oldB", "l11").joinToString("\n")
        val distantProp = listOf("l1", "l2", "newA", "l4", "l5", "l6", "l7", "l8", "l9", "newB", "l11").joinToString("\n")
        val unified = DsInlineDiffPreview.formatUnifiedDiffPreview(distantOrig, distantProp, 2)
        assertTrue(unified.startsWith("--- original\n+++ proposed\n"))
        assertEquals(2, unified.lines().count { it.startsWith("@@ ") })
        assertTrue(unified.contains("-oldA\n+newA"))
        assertTrue(unified.contains("-oldB\n+newB"))

        val closeUnified = DsInlineDiffPreview.formatUnifiedDiffPreview(
            listOf("a", "old1", "mid", "old2", "z").joinToString("\n"),
            listOf("a", "new1", "mid", "new2", "z").joinToString("\n"),
            2,
        )
        assertEquals(1, closeUnified.lines().count { it.startsWith("@@ ") })
    }

    @Test
    fun commentStyleDetectorMatchesJsParityAcrossLanguagesAndIgnoresStrings() {
        assertEquals("zh", CommentStyleDetector.detect("class A {\n  int run(int x) { return x + 1; }\n}\n", "java"))
        assertEquals("zh", CommentStyleDetector.detect("// 计算订单总价并校验优惠券折扣与运费\nint total = 0;", "java"))
        assertEquals("zh", CommentStyleDetector.detect("// Returns sum of two integers.\nint add(int a, int b) { return a + b; }", "java"))

        val mixedZh = """
            // 使用 SpringBoot Controller 接收 HttpServletRequest 参数并校验 userId、orderId、tenantId 和 sessionToken 的有效性
            // 同时通过 ConcurrentHashMap 缓存计算结果并返回 ResponseEntity 响应对象
            class Demo {}
        """.trimIndent()
        assertEquals("zh", CommentStyleDetector.detect(mixedZh, "java"))

        val stringsOnly = """
            const msg = "Validate incoming customer request payload and compute total order price before checkout";
            const err = "Unexpected authentication failure occurred while verifying remote session token signature";
            export function ok() { return msg + err; }
        """.trimIndent()
        assertEquals("zh", CommentStyleDetector.detect(stringsOnly, "typescript"))

        val enJava = """
            /**
             * Computes the discounted order subtotal and applies regional tax rules
             * before returning the final payable amount to the caller.
             */
            public class BillingCalculator {
                // Ensure negative quantities are rejected early
                public double total(double price) { return price; }
            }
        """.trimIndent()
        val enStats = CommentStyleDetector.analyze(enJava, "java")
        assertTrue(enStats.englishWords >= 12)
        assertTrue(enStats.cjkRatio < 0.15)
        assertEquals("en", enStats.convention)

        val enPython = """
            ${"\"\"\""}Compute normalized billing metrics across active tenant accounts and export daily summary reports.${"\"\"\""}
            def summarize(rows):
                ${"\"\"\""}Aggregate positive line items while ignoring cancelled transactions.${"\"\"\""}
                return len(rows)
        """.trimIndent()
        assertEquals("en", CommentStyleDetector.detect(enPython, "python"))

        val pyStringOnly = """
            def render():
                template = ${"\"\"\""}This is a very long assigned string literal with many English words inside code rather than comments.${"\"\"\""}
                return template
        """.trimIndent()
        assertEquals("zh", CommentStyleDetector.detect(pyStringOnly, "python"))

        val enLua = """
            --[[
              Validate incoming session identifiers and compute sliding rate limits
              before allowing downstream database mutations.
            ]]
            local function allow() return true end
        """.trimIndent()
        assertEquals("en", CommentStyleDetector.detect(enLua, "lua"))
    }

    @Test
    fun adaptiveCommentPromptsAdaptToEnglishAndPreserveChineseDefaultsAndTagRules() {
        val enJava = """
            /**
             * Validates incoming payment payloads and dispatches settlement events
             * to downstream ledger workers without blocking caller threads.
             */
            public class PaymentService {
                public int settle(int amount) { return amount * 2; }
            }
        """.trimIndent()
        val (enSys, enUser) = DsSelectionHelper.buildAdaptiveCommentPrompts(
            fullDocumentText = enJava,
            languageId = "java",
            fileName = "PaymentService.java",
            targetCode = "    public int settle(int amount) { return amount * 2; }",
            isWholeFile = false,
            prefixContext = "public class PaymentService {",
            suffixContext = "}",
        )
        assertTrue(enSys.contains("English doc comments"))
        assertTrue(enSys.contains("skip declarations that already have clear"))
        assertTrue(enSys.contains("{@link}") && enSys.contains("<p>"))
        assertTrue(enUser.contains("English Javadoc"))
        assertTrue(enUser.contains("Language: java"))

        val zhJava = """
            // 计算订单总价并校验优惠券折扣
            public class OrderService {
                public int calc(int a) { return a; }
            }
        """.trimIndent()
        val (zhSys, zhUser) = DsSelectionHelper.buildAdaptiveCommentPrompts(
            fullDocumentText = zhJava,
            languageId = "java",
            fileName = "OrderService.java",
            targetCode = zhJava,
            isWholeFile = true,
            prefixContext = "",
            suffixContext = "",
        )
        assertTrue(zhSys.contains("Chinese doc comments"))
        assertTrue(zhSys.contains("skip declarations that already have clear"))
        assertTrue(zhUser.contains("Javadoc"))
        assertTrue(zhUser.contains("中文文档注释"))
    }

    @Test
    fun interactivePreviewGuardRespectsProviderAndHeadlessOrUnitTestEnvironment() {
        val prevProvider = DsSelectionHelper.previewBeforeApplyProvider
        try {
            assertTrue(prevProvider())

            assertFalse(DsInlineDiffPreview.shouldShowInteractivePreview(false, mockApplication(headless = false, unitTestMode = false)))
            assertFalse(DsInlineDiffPreview.shouldShowInteractivePreview(true, mockApplication(headless = true, unitTestMode = false)))
            assertFalse(DsInlineDiffPreview.shouldShowInteractivePreview(true, mockApplication(headless = false, unitTestMode = true)))
            assertFalse(DsInlineDiffPreview.shouldShowInteractivePreview(true, null))
            assertTrue(DsInlineDiffPreview.shouldShowInteractivePreview(true, mockApplication(headless = false, unitTestMode = false)))
        } finally {
            DsSelectionHelper.previewBeforeApplyProvider = prevProvider
        }
    }

    @Test
    fun cancellingBackgroundLlmStreamAbortsZeroEditsAndReleasesLockAndTransientStatus() {
        val streamStarted = CountDownLatch(1)
        val releaseStream = CountDownLatch(1)
        val executor = Executors.newCachedThreadPool { r ->
            Thread(r, "ds-cancel-test").apply { isDaemon = true }
        }
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.executor = executor
        val mode = AtomicInteger(0)
        server.createContext("/") { ex: HttpExchange ->
            ex.responseHeaders.set("Content-Type", "text/event-stream; charset=utf-8")
            ex.sendResponseHeaders(200, 0L)
            val out = ex.responseBody
            try {
                if (mode.get() == 0) {
                    out.write(("data: ${sseDelta("int x = 99;")}\n\n").toByteArray(StandardCharsets.UTF_8))
                    out.flush()
                    streamStarted.countDown()
                    releaseStream.await(4, TimeUnit.SECONDS)
                } else {
                    out.write(("data: ${sseDelta("int x = 42;")}\n\n").toByteArray(StandardCharsets.UTF_8))
                    out.write("data: [DONE]\n\n".toByteArray(StandardCharsets.UTF_8))
                    out.flush()
                }
            } catch (_: IOException) {
            } finally {
                try {
                    out.close()
                } catch (_: Throwable) {
                }
            }
        }
        server.start()

        val runtime = DsRuntimeService()
        val uri = "file:///workspace/CancelTest.java"
        try {
            val baseUrl = "http://127.0.0.1:${server.address.port}"
            val cfg = TransportConfig(apiBase = "$baseUrl/v1", apiKey = "k", model = "deepseek-v4.1-flash", timeoutMs = 5000)

            // 1. Cancel mid-stream via ProgressIndicator
            val cancelIndicator = object : AbstractProgressIndicatorBase() {}
            val appliedOnCancel = AtomicBoolean(false)
            val warnOnCancel = AtomicReference<String?>(null)
            val errOnCancel = AtomicReference<String?>(null)
            val doneLatch = CountDownLatch(1)

            val future = executor.submit {
                try {
                    DsSelectionHelper.executeTransformBackground(
                        uri = uri,
                        transientText = "DS: AI 修改中...",
                        taskTitle = "DS: AI 正在修改选中代码...",
                        indicator = cancelIndicator,
                        runtime = runtime,
                        cfg = cfg,
                        maxTokensOverride = 1000,
                        timeoutMsOverride = 5000,
                        buildPrompt = { "sys" to "usr" },
                        postProcess = { it },
                        onResultReady = { _, onComplete ->
                            appliedOnCancel.set(true)
                            onComplete()
                        },
                        notifyWarning = { warnOnCancel.set(it) },
                        notifyError = { errOnCancel.set(it) },
                    )
                } finally {
                    doneLatch.countDown()
                }
            }

            assertTrue(streamStarted.await(3, TimeUnit.SECONDS))
            assertTrue(runtime.isTransforming(uri), "Transform lock must be held while streaming")
            assertEquals("DS: AI 修改中...", runtime.getTransientStatus())

            cancelIndicator.cancel()
            assertTrue(doneLatch.await(3, TimeUnit.SECONDS))
            future.get(1, TimeUnit.SECONDS)

            assertFalse(appliedOnCancel.get(), "Cancelled stream must produce ZERO partial edits")
            assertNull(warnOnCancel.get())
            assertNull(errOnCancel.get())
            assertFalse(runtime.isTransforming(uri), "Transform lock must be released on cancel")
            assertNull(runtime.getTransientStatus(), "Transient status must be cleared on cancel")
            assertEquals(0L, runtime.telemetry.snapshot().errors)

            // 2. Normal completion hands off and releases lock when onEdtComplete runs
            mode.set(1)
            val okIndicator = object : AbstractProgressIndicatorBase() {}
            val receivedCode = AtomicReference<String?>(null)
            DsSelectionHelper.executeTransformBackground(
                uri = uri,
                transientText = "DS: AI 修改中...",
                taskTitle = "DS: AI 正在修改选中代码...",
                indicator = okIndicator,
                runtime = runtime,
                cfg = cfg,
                maxTokensOverride = 1000,
                timeoutMsOverride = 5000,
                buildPrompt = { "sys" to "usr" },
                postProcess = { it },
                onResultReady = { finalCode, onComplete ->
                    receivedCode.set(finalCode)
                    assertTrue(runtime.isTransforming(uri))
                    onComplete()
                },
                notifyWarning = { warnOnCancel.set(it) },
                notifyError = { errOnCancel.set(it) },
            )
            assertEquals("int x = 42;", receivedCode.get())
            assertFalse(runtime.isTransforming(uri))
            assertNull(runtime.getTransientStatus())
        } finally {
            releaseStream.countDown()
            server.stop(0)
            executor.shutdownNow()
            runtime.dispose()
        }
    }

    @Test
    fun diffPreviewAndSelectionHelperContainZeroUiEmojis() {
        val emojiRe = Regex("[\\x{1F300}-\\x{1FAFF}\\x{2600}-\\x{27BF}]")
        val candidates = listOf(
            Paths.get("src/main/kotlin/com/dsautocomplete/actions/DsInlineDiffPreview.kt"),
            Paths.get("src/main/kotlin/com/dsautocomplete/actions/DsSelectionHelper.kt"),
            Paths.get("idea-plugin/src/main/kotlin/com/dsautocomplete/actions/DsInlineDiffPreview.kt"),
            Paths.get("idea-plugin/src/main/kotlin/com/dsautocomplete/actions/DsSelectionHelper.kt"),
        )
        val existing = candidates.filter { Files.exists(it) }
        assertTrue(existing.isNotEmpty())
        for (p in existing) {
            val content = Files.readString(p, StandardCharsets.UTF_8)
            assertFalse(emojiRe.containsMatchIn(content), "Unexpected emoji in $p")
        }
    }

    @Test
    fun partialHunkAcceptRecordsExactChangedHunkTrajectoryForAutoNes() {
        val orig = listOf(
            "public class OrderService {",
            "    private final Repo repo;",
            "    public OrderService(Repo repo) { this.repo = repo; }",
            "    public void first() {",
            "        int alpha = 1;",
            "    }",
            "    public void second() {",
            "        int beta = 2;",
            "    }",
            "}",
        ).joinToString("\n")
        val proposed = listOf(
            "public class OrderService {",
            "    private final Repo repo;",
            "    public OrderService(Repo repo) { this.repo = repo; }",
            "    public void first() {",
            "        int alpha = 100;",
            "    }",
            "    public void second() {",
            "        int beta = 200;",
            "    }",
            "}",
        ).joinToString("\n")

        val diff = DsInlineDiffPreview.computeLineDiffHunks(orig, proposed)
        assertEquals(2, diff.hunks.size)

        // Accept ONLY hunk #1 (line 7: int beta = 2 -> int beta = 200), keeping lines 0..6 unchanged
        val partialReplacement = DsInlineDiffPreview.applySelectedHunks(orig, proposed, setOf(diff.hunks[1].id))
        val tracker = RecentEditsTracker()
        tracker.recordStructuredEdit(
            uri = "file:///workspace/OrderService.java",
            fileName = "OrderService.java",
            line = 0,
            oldText = orig,
            newText = partialReplacement,
            isDelete = false,
            source = "ai_transform",
            nowMs = 1_000L,
        )

        val recorded = tracker.getAllRecent(nowMs = 1_500L)
        assertEquals(1, recorded.size)
        assertEquals(7, recorded[0].line)
        assertEquals("int beta = 2;", recorded[0].oldText)
        assertEquals("int beta = 200;", recorded[0].text)
        assertFalse(recorded[0].isDelete)

        val diffHistories = tracker.formatCrossFileDiffHistories(nowMs = 1_500L)
        assertTrue(diffHistories.contains("OrderService.java:第8行 [AI修改]"), diffHistories)
        assertTrue(diffHistories.contains("- int beta = 2;"), diffHistories)
        assertTrue(diffHistories.contains("+ int beta = 200;"), diffHistories)
        assertFalse(diffHistories.contains("alpha = 100"), diffHistories)

        val prompt = DeepSeekTransport.buildAutoNesPrompts(
            fileName = "OrderService.java",
            documentText = partialReplacement,
            caretLine = 7,
            diffHistories = diffHistories,
            promptFormat = "json",
            triggerSource = "edit_pause",
        )
        assertTrue(prompt.userMsg.contains("- int beta = 2;"))
        assertTrue(prompt.userMsg.contains("+ int beta = 200;"))

        // Pure middle-line deletion hunk inside a multi-line selection marks effectiveDelete=true at exact deleted line
        val withMiddleDeleted = orig.lines().filterIndexed { idx, _ -> idx != 7 }.joinToString("\n")
        tracker.recordStructuredEdit(
            uri = "file:///workspace/OrderService.java",
            fileName = "OrderService.java",
            line = 0,
            oldText = orig,
            newText = withMiddleDeleted,
            isDelete = false,
            source = "ai_transform",
            nowMs = 2_000L,
        )
        val latest = tracker.getAllRecent(nowMs = 2_500L).last()
        assertEquals(7, latest.line)
        assertTrue(latest.isDelete)
        assertEquals("int beta = 2;", latest.oldText)
    }

    @Test
    fun runtimeDisposeCleansNesAndConfigurableResetsCircuitBreakerOnNesApiBaseChange() {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/v1/chat/completions") { ex ->
            ex.sendResponseHeaders(503, -1)
            ex.close()
        }
        server.start()
        val nesEndpoint = "http://127.0.0.1:${server.address.port}"
        val runtime = DsRuntimeService()
        try {
            val badCfg = TransportConfig(
                apiBase = nesEndpoint,
                apiKey = "test-key",
                model = "deepseek-v4.1-flash",
                timeoutMs = 3000,
            )
            repeat(3) {
                try {
                    runtime.transport.requestChat("s", "u", badCfg, channel = RequestChannel.NES)
                } catch (_: Throwable) {
                }
            }
            assertEquals(CircuitState.OPEN, runtime.transport.getCircuitStatus(nesEndpoint).state)

            val settingsState = DsSettingsState().apply {
                nesApiBase = nesEndpoint
            }
            val configurable = DsSettingsConfigurable().apply {
                settingsStateProvider = { settingsState }
                runtimeProvider = { runtime }
            }
            configurable.createComponent()
            settingsState.nesApiBase = "http://127.0.0.1:18080"
            configurable.reset()
            // Simulate user editing nesApiBase in Settings UI -> Apply resets tripped circuit breaker
            settingsState.nesApiBase = nesEndpoint
            configurable.apply()
            assertEquals(CircuitState.CLOSED, runtime.transport.getCircuitStatus(nesEndpoint).state)

            // Dispose cleans up NES & inline previews safely without throwing in headless mode
            runtime.dispose()
            assertNull(DsNesService.getActiveSession())
        } finally {
            server.stop(0)
            runtime.dispose()
        }
    }
}
