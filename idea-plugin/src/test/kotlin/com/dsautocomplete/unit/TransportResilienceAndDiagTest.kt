package com.dsautocomplete.unit

import com.dsautocomplete.core.cache.InFlightCompletionCoalescer
import com.dsautocomplete.core.cache.NegativeCompletionCache
import com.dsautocomplete.core.model.CompletionLengthMode
import com.dsautocomplete.core.model.ThinkingLevel
import com.dsautocomplete.core.telemetry.CircuitDiagnosticSnapshot
import com.dsautocomplete.core.telemetry.DiagnosticEvent
import com.dsautocomplete.core.telemetry.DsTelemetry
import com.dsautocomplete.core.transport.CircuitState
import com.dsautocomplete.core.transport.CircuitStatus
import com.dsautocomplete.core.transport.DeepSeekTransport
import com.dsautocomplete.core.transport.RequestChannel
import com.dsautocomplete.core.transport.TransportConfig
import com.dsautocomplete.core.transport.TransportException
import com.dsautocomplete.ui.DsStatusBarWidgetFactory
import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class TransportResilienceAndDiagTest {

    private var server: HttpServer? = null

    @AfterEach
    fun tearDown() {
        server?.stop(0)
        server = null
    }

    private fun startMockServer(handler: (HttpExchange, Int) -> Unit): Pair<String, AtomicInteger> {
        val hits = AtomicInteger(0)
        val srv = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        srv.executor = Executors.newCachedThreadPool { r ->
            Thread(r, "mock-http-worker").apply { isDaemon = true }
        }
        srv.createContext("/") { ex ->
            val seq = hits.incrementAndGet()
            try {
                handler(ex, seq)
            } finally {
                ex.close()
            }
        }
        srv.start()
        server = srv
        val base = "http://127.0.0.1:${srv.address.port}"
        return base to hits
    }

    private fun writeSseDelta(ex: HttpExchange, content: String, field: String = "content") {
        val escaped = content
            .replace("\\", "\\\\")
            .replace("\"", "\\\"")
            .replace("\n", "\\n")
        val body = buildString {
            if (field == "text") {
                append("data: {\"choices\":[{\"text\":\"$escaped\"}]}\n\n")
            } else {
                append("data: {\"choices\":[{\"delta\":{\"content\":\"$escaped\"}}]}\n\n")
            }
            append("data: [DONE]\n\n")
        }.toByteArray(StandardCharsets.UTF_8)
        ex.responseHeaders.set("Content-Type", "text/event-stream; charset=utf-8")
        ex.sendResponseHeaders(200, body.size.toLong())
        ex.responseBody.use { it.write(body) }
    }

    private fun writeJsonError(ex: HttpExchange, status: Int, bodyText: String, retryAfter: String? = null) {
        val bytes = bodyText.toByteArray(StandardCharsets.UTF_8)
        ex.responseHeaders.set("Content-Type", "application/json")
        if (retryAfter != null) {
            ex.responseHeaders.set("Retry-After", retryAfter)
        }
        ex.sendResponseHeaders(status, bytes.size.toLong())
        ex.responseBody.use { it.write(bytes) }
    }

    private fun baseConfig(apiBase: String): TransportConfig {
        return TransportConfig(
            apiBase = apiBase,
            apiKey = "test-key",
            model = "deepseek-chat"
        )
    }

    private fun containsForbiddenEmoji(text: String): Boolean {
        var i = 0
        while (i < text.length) {
            val cp = Character.codePointAt(text, i)
            if ((cp in 0x1F300..0x1FAFF) || (cp in 0x2600..0x27BF)) {
                return true
            }
            i += Character.charCount(cp)
        }
        return false
    }

    @Test
    fun `normalizeApiBase, parseRetryAfterMs and computeRetryDelayMs enforce clamping and jitter bounds`() {
        assertEquals(
            DeepSeekTransport.normalizeApiBase("https://api.example.com/v1///"),
            DeepSeekTransport.normalizeApiBase("  https://API.EXAMPLE.COM/v1 ")
        )
        assertEquals(2000L, DeepSeekTransport.parseRetryAfterMs("2"))
        assertEquals(500L, DeepSeekTransport.parseRetryAfterMs("0.5"))
        assertNull(DeepSeekTransport.parseRetryAfterMs(null))
        assertNull(DeepSeekTransport.parseRetryAfterMs("invalid"))

        val clampedLow = DeepSeekTransport.computeRetryDelayMs(
            TransportException("429", statusCode = 429, retryable = true, retryAfterMs = 20L)
        )
        val clampedHigh = DeepSeekTransport.computeRetryDelayMs(
            TransportException("429", statusCode = 429, retryable = true, retryAfterMs = 99_000L)
        )
        val inRange = DeepSeekTransport.computeRetryDelayMs(
            TransportException("429", statusCode = 429, retryable = true, retryAfterMs = 1_500L)
        )
        assertEquals(200L, clampedLow)
        assertEquals(3000L, clampedHigh)
        assertEquals(1500L, inRange)

        repeat(20) {
            val jitter = DeepSeekTransport.computeRetryDelayMs(null)
            assertTrue(jitter in 600L..900L, "Expected jitter in 600..900ms, got $jitter")
        }
    }

    @Test
    fun `single transient failure retries cleanly without tripping circuit breaker`() {
        val (apiBase, hits) = startMockServer { ex, seq ->
            if (seq == 1) {
                writeJsonError(ex, 500, """{"error":"transient"}""", retryAfter = "0")
            } else {
                writeSseDelta(ex, "val x = 1")
            }
        }
        val telemetry = DsTelemetry()
        val transport = DeepSeekTransport(telemetry = telemetry)
        try {
            val result = transport.evaluateFIM("val a = 0\n", "", baseConfig(apiBase))
            assertEquals("val x = 1", result)
            assertEquals(2, hits.get())
            val status = transport.getCircuitStatus(apiBase)
            assertEquals(CircuitState.CLOSED, status.state)
            assertEquals(0, status.consecutiveFailures)
            assertFalse(transport.isCircuitOpen(apiBase))
        } finally {
            transport.close()
        }
    }

    @Test
    fun `three consecutive transient failures open circuit with escalating cooldown, HALF_OPEN single probe, and COMMAND recovery`() {
        val clock = AtomicLong(10_000L)
        val mode = AtomicInteger(0) // 0=500, 1=block then 200, 2=200 immediate
        val probeStarted = CountDownLatch(1)
        val releaseProbe = CountDownLatch(1)
        val (apiBase, hits) = startMockServer { ex, _ ->
            when (mode.get()) {
                0 -> writeJsonError(ex, 503, """{"error":"down"}""", retryAfter = "0")
                1 -> {
                    probeStarted.countDown()
                    releaseProbe.await(5, TimeUnit.SECONDS)
                    writeSseDelta(ex, "recovered()")
                }
                else -> writeSseDelta(ex, """{"ok":true}""", field = "content")
            }
        }
        val telemetry = DsTelemetry()
        val transport = DeepSeekTransport(telemetry = telemetry, nowProvider = { clock.get() })
        try {
            val cfg = baseConfig(apiBase)
            // Failures 1 and 2 leave breaker CLOSED
            repeat(2) { idx ->
                var threw = false
                try {
                    transport.evaluateFIM("fun a()", "", cfg)
                } catch (_: TransportException) {
                    threw = true
                }
                assertTrue(threw)
                assertEquals(CircuitState.CLOSED, transport.getCircuitStatus(apiBase).state)
                assertEquals(idx + 1, transport.getCircuitStatus(apiBase).consecutiveFailures)
            }

            // Failure 3 opens circuit with step 0 cooldown = 3000ms
            var thirdThrew = false
            try {
                transport.evaluateFIM("fun a()", "", cfg)
            } catch (_: TransportException) {
                thirdThrew = true
            }
            assertTrue(thirdThrew)
            assertTrue(transport.isCircuitOpen(apiBase))
            val openStatus = transport.getCircuitStatus(apiBase)
            assertEquals(CircuitState.OPEN, openStatus.state)
            assertEquals(3_000L, openStatus.cooldownMs)

            // Autocomplete fast-fails when OPEN and increments circuitOpenSkips
            val hitsBeforeSkip = hits.get()
            val skipped = transport.evaluateFIM("fun a()", "", cfg)
            assertNull(skipped)
            assertEquals(hitsBeforeSkip, hits.get())
            assertEquals(1L, telemetry.snapshot().circuitOpenSkips)

            // Advance past 3s -> HALF_OPEN; failing probe re-opens at step 1 (6s), step 2 (12s), step 3 (20s), capped at 20s
            val expectedCooldowns = listOf(6_000L, 12_000L, 20_000L, 20_000L)
            var currentCooldown = 3_000L
            for (nextCooldown in expectedCooldowns) {
                clock.addAndGet(currentCooldown)
                assertEquals(CircuitState.HALF_OPEN, transport.getCircuitStatus(apiBase).state)
                var probeFailed = false
                try {
                    transport.evaluateFIM("fun probe()", "", cfg)
                } catch (_: TransportException) {
                    probeFailed = true
                }
                assertTrue(probeFailed)
                val reOpened = transport.getCircuitStatus(apiBase)
                assertEquals(CircuitState.OPEN, reOpened.state)
                assertEquals(nextCooldown, reOpened.cooldownMs)
                currentCooldown = nextCooldown
            }

            // COMMAND channel bypasses OPEN circuit and closes circuit on success
            mode.set(2)
            val cmdOut = transport.requestChat("sys", "usr", cfg, channel = RequestChannel.COMMAND)
            assertEquals("""{"ok":true}""", cmdOut)
            assertEquals(CircuitState.CLOSED, transport.getCircuitStatus(apiBase).state)
            assertEquals(0, transport.getCircuitStatus(apiBase).consecutiveFailures)

            // Re-open with 3 failures, then test HALF_OPEN concurrency (only 1 probe in flight)
            mode.set(0)
            repeat(3) {
                try {
                    transport.evaluateFIM("fun fail()", "", cfg)
                } catch (_: TransportException) {
                    // expected
                }
            }
            assertEquals(CircuitState.OPEN, transport.getCircuitStatus(apiBase).state)
            clock.addAndGet(3_000L)
            assertEquals(CircuitState.HALF_OPEN, transport.getCircuitStatus(apiBase).state)

            mode.set(1)
            val hitsBeforeHalfOpen = hits.get()
            val exec = Executors.newSingleThreadExecutor()
            try {
                val future = exec.submit<String?> {
                    transport.evaluateFIM("fun halfOpenProbe()", "", cfg)
                }
                assertTrue(probeStarted.await(5, TimeUnit.SECONDS))
                // While first HALF_OPEN probe is running, a second autocomplete call fast-fails cleanly
                val secondDuringProbe = transport.evaluateFIM("fun concurrent()", "", cfg)
                assertNull(secondDuringProbe)
                assertEquals(hitsBeforeHalfOpen + 1, hits.get())
                releaseProbe.countDown()
                assertEquals("recovered()", future.get(5, TimeUnit.SECONDS))
            } finally {
                exec.shutdownNow()
            }
            assertEquals(CircuitState.CLOSED, transport.getCircuitStatus(apiBase).state)
        } finally {
            transport.close()
        }
    }

    @Test
    fun `429 Retry-After opens circuit immediately clamped to 15000ms while auth and cancel errors do not trip breaker`() {
        val clock = AtomicLong(1_000L)
        val statusCode = AtomicInteger(401)
        val retryAfterHeader = AtomicInteger(-1)
        val (apiBase, _) = startMockServer { ex, _ ->
            val ra = retryAfterHeader.get()
            writeJsonError(
                ex,
                statusCode.get(),
                """{"error":"err"}""",
                retryAfter = if (ra >= 0) ra.toString() else null
            )
        }
        val transport = DeepSeekTransport(nowProvider = { clock.get() })
        try {
            val cfg = baseConfig(apiBase)
            // 401 and 403 auth errors do not count against circuit breaker
            for (authStatus in listOf(401, 403, 401, 403)) {
                statusCode.set(authStatus)
                var threw = false
                try {
                    transport.evaluateFIM("val x = ", "", cfg)
                } catch (_: TransportException) {
                    threw = true
                }
                assertTrue(threw)
                assertEquals(0, transport.getCircuitStatus(apiBase).consecutiveFailures)
                assertEquals(CircuitState.CLOSED, transport.getCircuitStatus(apiBase).state)
            }

            // Pre-cancelled call never increments failures
            val canceledOut = transport.evaluateFIM("val x = ", "", cfg, isCancelled = { true })
            assertNull(canceledOut)
            assertEquals(0, transport.getCircuitStatus(apiBase).consecutiveFailures)

            // 429 with numeric Retry-After=30s opens immediately clamped to 15000ms
            statusCode.set(429)
            retryAfterHeader.set(30)
            var rateLimited = false
            try {
                transport.evaluateFIM("val x = ", "", cfg)
            } catch (_: TransportException) {
                rateLimited = true
            }
            assertTrue(rateLimited)
            val open = transport.getCircuitStatus(apiBase)
            assertEquals(CircuitState.OPEN, open.state)
            assertEquals(15_000L, open.cooldownMs)
            assertEquals(1, transport.getCircuitSummary().openCount)
            assertEquals(1, transport.circuitStateSummary().openCount)

            transport.resetCircuitBreaker(apiBase)
            assertEquals(CircuitState.CLOSED, transport.getCircuitStatus(apiBase).state)
            assertEquals(0, transport.getCircuitSummary().openCount)
        } finally {
            transport.close()
        }
    }

    @Test
    fun `close shuts down owned daemon schedulers cleanly without leaking threads or killing injected schedulers`() {
        val requestStarted = CountDownLatch(1)
        val allowFinish = CountDownLatch(1)
        val (apiBase, _) = startMockServer { ex, seq ->
            if (seq == 1) {
                requestStarted.countDown()
                allowFinish.await(5, TimeUnit.SECONDS)
            }
            writeSseDelta(ex, "ok")
        }

        // Custom injected scheduler must remain alive after DeepSeekTransport.close()
        val injectedTransportExec: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r ->
            Thread(r, "injected-transport-sched").apply { isDaemon = true }
        }
        val tWithInjected = DeepSeekTransport(cancelWatcherScheduler = injectedTransportExec)
        tWithInjected.close()
        assertFalse(injectedTransportExec.isShutdown)
        injectedTransportExec.shutdownNow()

        // Default owned cancel-watcher scheduler shuts down on close() without thread accumulation
        val baselineTransportThreads = Thread.getAllStackTraces().keys
            .filter { it.name.contains("ds-transport-cancel-watcher") }
            .toHashSet()
        repeat(4) { idx ->
            val t = DeepSeekTransport()
            val cfg = baseConfig(apiBase)
            val worker = Executors.newSingleThreadExecutor()
            try {
                val fut = worker.submit<String?> {
                    // registerCancelHook = null forces fallback polling on lazy cancelWatcherExecutor
                    t.evaluateFIM("a", "b", cfg, registerCancelHook = null)
                }
                if (idx == 0) {
                    assertTrue(requestStarted.await(5, TimeUnit.SECONDS))
                    allowFinish.countDown()
                }
                assertEquals("ok", fut.get(5, TimeUnit.SECONDS))
            } finally {
                worker.shutdownNow()
                t.close()
            }
        }
        // Poll briefly for daemon executor threads to exit after shutdownNow()
        var aliveTransportThreads = 0
        for (attempt in 0 until 40) {
            aliveTransportThreads = Thread.getAllStackTraces().keys.count {
                it.isAlive && it.name.contains("ds-transport-cancel-watcher") && it !in baselineTransportThreads
            }
            if (aliveTransportThreads == 0) break
            Thread.sleep(25)
        }
        assertEquals(0, aliveTransportThreads, "Owned transport cancel-watcher threads should exit on close()")

        // Coalescer: injected scheduler stays alive on close()
        val injectedCoalesceExec: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r ->
            Thread(r, "injected-coalesce-sched").apply { isDaemon = true }
        }
        val cWithInjected = InFlightCompletionCoalescer(orphanGraceMs = 5_000L, scheduler = injectedCoalesceExec)
        val regInjected = cWithInjected.register("m1", "file:///A.kt", 1, "p", "s") {}
        regInjected.markCallerCancelled()
        cWithInjected.close()
        assertFalse(injectedCoalesceExec.isShutdown)
        injectedCoalesceExec.shutdownNow()

        // Coalescer: owned scheduler shuts down cleanly on close()
        val baselineCoalescerThreads = Thread.getAllStackTraces().keys
            .filter { it.name.contains("ds-inflight-coalescer") }
            .toHashSet()
        repeat(4) { idx ->
            val coalescer = InFlightCompletionCoalescer(orphanGraceMs = 5_000L)
            val reg = coalescer.register("m1", "file:///A.kt", idx, "p$idx", "s") {}
            reg.markCallerCancelled() // schedules orphan grace task on lazy owned scheduler
            coalescer.close()
        }
        var aliveCoalescerThreads = 0
        for (attempt in 0 until 40) {
            aliveCoalescerThreads = Thread.getAllStackTraces().keys.count {
                it.isAlive && it.name.contains("ds-inflight-coalescer") && it !in baselineCoalescerThreads
            }
            if (aliveCoalescerThreads == 0) break
            Thread.sleep(25)
        }
        assertEquals(0, aliveCoalescerThreads, "Owned coalescer scheduler threads should exit on close()")
    }

    @Test
    fun `NegativeCompletionCache keys strictly, enforces TTLs, and evicts LRU above 64`() {
        val clock = AtomicLong(1_000L)
        val cache = NegativeCompletionCache(nowProvider = { clock.get() })

        cache.record("m1", "file:///A.kt", 10, "val a = ", ";", "empty")
        assertEquals("empty", cache.getReason("m1", "file:///A.kt", 10, "val a = ", ";"))
        // Typing 1 char or changing any key part misses immediately
        assertNull(cache.getReason("m1", "file:///A.kt", 10, "val a = 1", ";"))
        assertNull(cache.getReason("m1", "file:///B.kt", 10, "val a = ", ";"))
        assertNull(cache.getReason("m2", "file:///A.kt", 10, "val a = ", ";"))
        assertNull(cache.getReason("m1", "file:///A.kt", 11, "val a = ", ";"))
        assertNull(cache.getReason("m1", "file:///A.kt", 10, "val a = ", "}"))

        // 8000ms TTL for empty / postprocess_drop
        clock.addAndGet(7_500L)
        assertEquals("empty", cache.getReason("m1", "file:///A.kt", 10, "val a = ", ";"))
        clock.addAndGet(600L)
        assertNull(cache.getReason("m1", "file:///A.kt", 10, "val a = ", ";"))

        // 12000ms TTL for rejected
        cache.record("m1", "file:///A.kt", 10, "val b = ", "", "rejected")
        clock.addAndGet(11_500L)
        assertEquals("rejected", cache.getReason("m1", "file:///A.kt", 10, "val b = ", ""))
        clock.addAndGet(600L)
        assertNull(cache.getReason("m1", "file:///A.kt", 10, "val b = ", ""))

        // Bounded LRU max 64 + recency refresh on getReason
        cache.clear()
        for (i in 0 until NegativeCompletionCache.MAX_ENTRIES) {
            cache.record("m1", "file:///Lru.kt", i, "p$i", "s", "postprocess_drop")
        }
        assertEquals(64, cache.size())
        // Touch entry 0 so entry 1 becomes least recently used
        assertEquals("postprocess_drop", cache.getReason("m1", "file:///Lru.kt", 0, "p0", "s"))
        cache.record("m1", "file:///Lru.kt", 999, "p999", "s", "empty")
        assertEquals(64, cache.size())
        assertNotNull(cache.getReason("m1", "file:///Lru.kt", 0, "p0", "s"))
        assertNull(cache.getReason("m1", "file:///Lru.kt", 1, "p1", "s"))

        cache.record("m1", "file:///Other.kt", 1, "x", "y", "empty")
        cache.clearForUri("file:///Lru.kt")
        assertEquals(1, cache.size())
        cache.clear()
        assertEquals(0, cache.size())
    }

    @Test
    fun `DsTelemetry percentiles, skip counters, diagnostic events, and StatusBar formatting work with zero emojis`() {
        val telemetry = DsTelemetry()
        for (v in 1L..100L) {
            telemetry.recordTtft(v)
            telemetry.recordLatency(v * 2L)
        }
        telemetry.bumpCoalesceHits()
        telemetry.bumpCoalesceHits()
        telemetry.bumpNegativeCacheHits()
        telemetry.bumpCircuitOpenSkips()
        telemetry.bumpCircuitOpenSkips()
        telemetry.bumpCircuitOpenSkips()

        for (i in 1..25) {
            telemetry.recordDiagnosticEvent(
                DiagnosticEvent(
                    ts = 1_000L + i,
                    outcome = if (i % 2 == 0) "shown" else "skip",
                    reason = "r$i",
                    detail = "d$i",
                    ttftMs = i * 10L,
                    latencyMs = i * 20L,
                    fileName = "File$i.kt",
                    line = i
                )
            )
        }

        val snap = telemetry.snapshot()
        // Last 64 values of 1..100 are 37..100 -> median is around 68-69, p95 around 97
        assertTrue(snap.hasTtftSample)
        assertTrue(snap.hasLatencySample)
        assertTrue(snap.p50TtftMs in 68L..69L, "Unexpected P50 TTFT: ${snap.p50TtftMs}")
        assertTrue(snap.p95TtftMs in 96L..98L, "Unexpected P95 TTFT: ${snap.p95TtftMs}")
        assertTrue(snap.p50LatencyMs in 136L..138L, "Unexpected P50 Latency: ${snap.p50LatencyMs}")
        assertTrue(snap.p95LatencyMs in 192L..196L, "Unexpected P95 Latency: ${snap.p95LatencyMs}")
        assertEquals(2L, snap.coalesceHits)
        assertEquals(1L, snap.negativeCacheHits)
        assertEquals(3L, snap.circuitOpenSkips)

        val events = telemetry.recentDiagnosticEvents()
        assertEquals(DsTelemetry.MAX_DIAGNOSTIC_EVENTS, events.size)
        assertEquals("r6", events.first().reason)
        assertEquals("r25", events.last().reason)

        val thinking = ThinkingLevel.entries.first()
        val statsText = telemetry.formatStatsSummary("deepseek-chat", thinking = thinking)
        assertFalse(containsForbiddenEmoji(statsText))
        assertTrue(statsText.contains("P50"))
        assertTrue(statsText.contains("P95"))

        val openCircuit = CircuitStatus(
            apiBase = "https://api.example.com",
            state = CircuitState.OPEN,
            consecutiveFailures = 3,
            backoffStep = 0,
            openUntilMs = 4_000L,
            cooldownMs = 3_000L,
            remainingCooldownMs = 2_400L,
            lastError = "HTTP 503"
        )
        val report = telemetry.formatDiagnosticsReport(
            model = "deepseek-chat",
            thinking = thinking,
            apiBase = "https://api.example.com",
            circuitEndpoints = listOf(
                CircuitDiagnosticSnapshot(
                    apiBase = openCircuit.apiBase,
                    state = openCircuit.state.name,
                    consecutiveFailures = openCircuit.consecutiveFailures,
                    remainingCooldownMs = openCircuit.remainingCooldownMs,
                    lastError = openCircuit.lastError
                )
            ),
            negativeCacheSize = 4
        )
        assertFalse(containsForbiddenEmoji(report))
        assertTrue(report.contains("https://api.example.com"))
        assertTrue(report.contains("File25.kt"))
        assertTrue(report.contains("3"))

        val mode = CompletionLengthMode.entries.first()
        val barOpen = DsStatusBarWidgetFactory.formatStatusBarText(
            enabled = true,
            modelLabel = "chat",
            thinkShort = "",
            lengthMode = mode,
            languageDisabled = false,
            circuit = openCircuit
        )
        val halfOpen = openCircuit.copy(
            state = CircuitState.HALF_OPEN,
            remainingCooldownMs = 0L
        )
        val barHalf = DsStatusBarWidgetFactory.formatStatusBarText(
            enabled = true,
            modelLabel = "chat",
            thinkShort = "",
            lengthMode = mode,
            languageDisabled = false,
            circuit = halfOpen
        )
        val tooltip = DsStatusBarWidgetFactory.formatStatusBarTooltip(
            model = "deepseek-chat",
            enabled = true,
            lengthMode = mode,
            thinkingLabel = "关闭",
            activeLang = "Kotlin",
            languageDisabled = false,
            stats = snap,
            circuit = openCircuit
        )
        assertTrue(barOpen.contains("熔断"))
        assertTrue(barHalf.contains("探测中"))
        assertTrue(tooltip.contains("P50"))
        assertTrue(tooltip.contains("P95"))
        assertTrue(tooltip.contains("熔断"))
        assertFalse(containsForbiddenEmoji(barOpen))
        assertFalse(containsForbiddenEmoji(barHalf))
        assertFalse(containsForbiddenEmoji(tooltip))

        telemetry.reset()
        val afterReset = telemetry.snapshot()
        assertEquals(0L, afterReset.coalesceHits)
        assertEquals(0L, afterReset.negativeCacheHits)
        assertEquals(0L, afterReset.circuitOpenSkips)
        assertEquals(0L, afterReset.p50TtftMs)
        assertTrue(telemetry.recentDiagnosticEvents().isEmpty())
    }
}
