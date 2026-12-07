package com.dsautocomplete.unit

import com.dsautocomplete.core.context.CompletionScopePlanner
import com.dsautocomplete.core.lexer.BraceReconciler
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.RecentEdit
import com.dsautocomplete.core.model.ThinkingLevel
import com.dsautocomplete.core.telemetry.DsTelemetry
import com.dsautocomplete.core.transport.DeepSeekTransport
import com.dsautocomplete.core.transport.MiniJson
import com.dsautocomplete.core.transport.RemoteModelInfo
import com.dsautocomplete.core.transport.RequestChannel
import com.dsautocomplete.core.transport.TransportConfig
import com.dsautocomplete.core.transport.TransportException
import com.dsautocomplete.settings.DsSettingsState
import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.io.IOException
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

class DeepSeekTransportMockTest {

    private data class RecordedRequest(
        val method: String,
        val pathAndQuery: String,
        val rawBody: String,
        val jsonBody: Map<String, Any?>?,
    )

    private lateinit var server: HttpServer
    private lateinit var executor: ExecutorService
    private lateinit var baseUrl: String
    private val recorded = CopyOnWriteArrayList<RecordedRequest>()
    private val queue = ConcurrentLinkedQueue<(HttpExchange, RecordedRequest) -> Unit>()
    @Volatile
    private var router: ((HttpExchange, RecordedRequest) -> Unit)? = null

    @BeforeEach
    fun startMockServer() {
        recorded.clear()
        queue.clear()
        router = null
        executor = Executors.newCachedThreadPool { r ->
            Thread(r, "ds-mock-http").apply { isDaemon = true }
        }
        server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.executor = executor
        server.createContext("/") { exchange ->
            val rawBody = exchange.requestBody.readAllBytes().toString(StandardCharsets.UTF_8)
            val rec = RecordedRequest(
                method = exchange.requestMethod,
                pathAndQuery = exchange.requestURI.toString(),
                rawBody = rawBody,
                jsonBody = MiniJson.parseObject(rawBody),
            )
            recorded.add(rec)

            val handler = queue.poll() ?: router
            if (handler == null) {
                sendJson(exchange, 500, """{"error":{"message":"No handler queued"}}""")
                return@createContext
            }
            try {
                handler(exchange, rec)
            } catch (_: IOException) {
                // Client closed stream early on cancel/supersede/early-stop
            } catch (t: Throwable) {
                try {
                    sendJson(exchange, 500, """{"error":{"message":"${t.message ?: "error"}"}}""")
                } catch (_: Throwable) {
                }
            }
        }
        server.start()
        baseUrl = "http://127.0.0.1:${server.address.port}"
    }

    @AfterEach
    fun stopMockServer() {
        server.stop(0)
        executor.shutdownNow()
    }

    private fun sendJson(exchange: HttpExchange, status: Int, json: String, contentType: String = "application/json") {
        val bytes = json.toByteArray(StandardCharsets.UTF_8)
        exchange.responseHeaders.set("Content-Type", contentType)
        exchange.sendResponseHeaders(status, bytes.size.toLong())
        exchange.responseBody.use { it.write(bytes) }
    }

    private fun sseChunk(text: String, mode: String = "both"): String {
        val choice = linkedMapOf<String, Any?>()
        if (mode == "fim" || mode == "both") choice["text"] = text
        if (mode == "chat" || mode == "both") choice["delta"] = mapOf("content" to text)
        return MiniJson.toJson(mapOf("choices" to listOf(choice)))
    }

    private fun writeSse(
        exchange: HttpExchange,
        chunks: List<String>,
        mode: String = "both",
        crlf: Boolean = false,
        noSpaceAfterColon: Boolean = false,
        omitDone: Boolean = false,
        omitFinalNewlines: Boolean = false,
        chunkDelayMs: Long = 0L,
        holdLatch: CountDownLatch? = null,
    ) {
        val sep = if (crlf) "\r\n\r\n" else "\n\n"
        val prefix = if (noSpaceAfterColon) "data:" else "data: "
        exchange.responseHeaders.set("Content-Type", "text/event-stream; charset=utf-8")
        exchange.responseHeaders.set("Cache-Control", "no-cache")
        exchange.sendResponseHeaders(200, 0L)
        val out = exchange.responseBody
        try {
            for (i in chunks.indices) {
                val isLast = i == chunks.lastIndex
                val term = if (isLast && omitFinalNewlines) "" else sep
                val event = prefix + sseChunk(chunks[i], mode) + term
                out.write(event.toByteArray(StandardCharsets.UTF_8))
                out.flush()
                if (chunkDelayMs > 0L) Thread.sleep(chunkDelayMs)
            }
            if (holdLatch != null) {
                holdLatch.await(3, TimeUnit.SECONDS)
            }
            if (!omitDone && !omitFinalNewlines) {
                out.write((prefix + "[DONE]" + sep).toByteArray(StandardCharsets.UTF_8))
                out.flush()
            }
        } finally {
            try {
                out.close()
            } catch (_: Throwable) {
            }
        }
    }

    @Test
    fun urlResolutionIsChatFimBase() {
        assertFalse(DeepSeekTransport.isChatFimBase("https://api.deepseek.com/beta/completions"))
        assertFalse(DeepSeekTransport.isChatFimBase("https://api.deepseek.com/v1/completions"))
        assertFalse(DeepSeekTransport.isChatFimBase("https://api.deepseek.com/beta/completions?v=1"))
        assertFalse(DeepSeekTransport.isChatFimBase(""))
        assertTrue(DeepSeekTransport.isChatFimBase("http://127.0.0.1:8080/v1"))
        assertTrue(DeepSeekTransport.isChatFimBase("http://127.0.0.1:8080/v1/chat/completions"))
        assertTrue(DeepSeekTransport.isChatFimBase("http://127.0.0.1:8080/v1/chat/completions?foo=bar"))
        assertTrue(DeepSeekTransport.isChatFimBase("http://127.0.0.1:8080"))
    }

    @Test
    fun urlResolutionResolveChatUrl() {
        assertEquals(
            "https://api.deepseek.com/v1/chat/completions",
            DeepSeekTransport.resolveChatUrl("https://api.deepseek.com/beta/completions"),
        )
        assertEquals(
            "https://api.deepseek.com/v1/chat/completions",
            DeepSeekTransport.resolveChatUrl("https://api.deepseek.com/v1/completions"),
        )
        assertEquals(
            "http://127.0.0.1:8080/v1/chat/completions",
            DeepSeekTransport.resolveChatUrl("http://127.0.0.1:8080/v1"),
        )
        assertEquals(
            "http://127.0.0.1:8080/v1/chat/completions",
            DeepSeekTransport.resolveChatUrl("http://127.0.0.1:8080/v1/chat/completions"),
        )
        assertEquals(
            "http://127.0.0.1:8080/v1/chat/completions",
            DeepSeekTransport.resolveChatUrl("http://127.0.0.1:8080"),
        )
        assertEquals(
            "http://127.0.0.1:8080/v1/chat/completions?k=1",
            DeepSeekTransport.resolveChatUrl("http://127.0.0.1:8080/v1?k=1"),
        )
    }

    @Test
    fun urlResolutionResolveModelsUrl() {
        assertEquals(
            "https://api.deepseek.com/v1/models",
            DeepSeekTransport.resolveModelsUrl("https://api.deepseek.com/beta/completions"),
        )
        assertEquals(
            "https://api.deepseek.com/v1/models",
            DeepSeekTransport.resolveModelsUrl("https://api.deepseek.com/v1/completions"),
        )
        assertEquals(
            "http://127.0.0.1:8080/v1/models",
            DeepSeekTransport.resolveModelsUrl("http://127.0.0.1:8080/v1"),
        )
        assertEquals(
            "http://127.0.0.1:8080/v1/models",
            DeepSeekTransport.resolveModelsUrl("http://127.0.0.1:8080/v1/chat/completions"),
        )
        assertEquals(
            "http://127.0.0.1:8080/v1/models",
            DeepSeekTransport.resolveModelsUrl("http://127.0.0.1:8080"),
        )
        assertEquals(
            "http://127.0.0.1:8080/v1/models?org=test",
            DeepSeekTransport.resolveModelsUrl("http://127.0.0.1:8080/beta/completions?org=test"),
        )
    }

    @Test
    fun nativeFimPayloadAndStreamingResponse() {
        queue.add { ex, _ ->
            writeSse(ex, listOf("return ", "a + b;"), mode = "fim")
        }
        val transport = DeepSeekTransport()
        val cfg = TransportConfig(
            apiBase = "$baseUrl/beta/completions",
            apiKey = "test-key",
            model = "deepseek-v4.1-flash",
            maxTokens = 80,
            multiLine = true,
        )
        val res = transport.requestFIM("int sum(int a, int b) {\n    ", "\n}", cfg, languageId = "java")
        assertEquals("return a + b;", res)

        val req = recorded.single()
        assertEquals("/beta/completions", req.pathAndQuery)
        val body = req.jsonBody!!
        assertEquals("int sum(int a, int b) {\n    ", body["prompt"])
        assertEquals("\n}", body["suffix"])
        assertEquals(180L, (body["max_tokens"] as Number).toLong()) // Java multiline boosts <=80 to 180
        assertEquals(true, body["stream"])
    }

    @Test
    fun chatFimPayloadUsesCursorMarkerAntiRepeatSystemPromptAndDisabledThinking() {
        queue.add { ex, _ ->
            writeSse(ex, listOf("return 1;"), mode = "chat")
        }
        val doc = DocumentSnapshot("file:///A.java", "A.java", "class A {\n    int f() {\n        \n    }\n}", "java")
        val braceCtx = BraceReconciler.analyzeCursorBraceContext(doc, doc.text.indexOf("        \n    }") + 8)

        val transport = DeepSeekTransport()
        val cfg = TransportConfig(
            apiBase = "$baseUrl/v1/chat/completions",
            apiKey = "test-key",
            model = "vendor-ai/deepseek-v4.1-flash",
            maxTokens = 120,
            multiLine = true,
        )
        val out = transport.requestFIM("int f() {\n        ", "\n    }", cfg, languageId = "java", braceCtx = braceCtx)
        assertEquals("return 1;", out)

        val req = recorded.single()
        assertEquals("/v1/chat/completions", req.pathAndQuery)
        val body = req.jsonBody!!
        @Suppress("UNCHECKED_CAST")
        val messages = body["messages"] as List<Map<String, Any?>>
        val sysPrompt = messages[0]["content"] as String
        val userPrompt = messages[1]["content"] as String

        assertTrue(sysPrompt.contains("Never repeat lines or code that already appear before or immediately after <CURSOR>"))
        assertTrue(sysPrompt.contains("do NOT output a duplicate closing '}'"))
        assertEquals("int f() {\n        <CURSOR>\n    }", userPrompt)
        @Suppress("UNCHECKED_CAST")
        val thinking = body["thinking"] as Map<String, Any?>
        assertEquals("disabled", thinking["type"])
        assertEquals("none", body["reasoning_effort"])
    }

    @Test
    fun thinkingLevelResolveAllFiveTiersAndAliases() {
        assertEquals(ThinkingLevel.FAST, ThinkingLevel.resolve(null))
        assertEquals(ThinkingLevel.FAST, ThinkingLevel.resolve(""))
        assertEquals(ThinkingLevel.FAST, ThinkingLevel.resolve("fast"))
        assertEquals(ThinkingLevel.FAST, ThinkingLevel.resolve("none"))
        assertEquals(ThinkingLevel.FAST, ThinkingLevel.resolve("off"))
        assertEquals(ThinkingLevel.FAST, ThinkingLevel.resolve("disabled"))
        assertEquals(ThinkingLevel.FAST, ThinkingLevel.resolve("med"))
        assertEquals(ThinkingLevel.LOW, ThinkingLevel.resolve("low"))
        assertEquals(ThinkingLevel.LOW, ThinkingLevel.resolve("minimal"))
        assertEquals(ThinkingLevel.MEDIUM, ThinkingLevel.resolve("medium"))
        assertEquals(ThinkingLevel.HIGH, ThinkingLevel.resolve("high"))
        assertEquals(ThinkingLevel.HIGH, ThinkingLevel.resolve("xhigh"))
        assertEquals(ThinkingLevel.MAX, ThinkingLevel.resolve("max"))
        assertEquals(ThinkingLevel.FAST, ThinkingLevel.resolve("unknown-tier"))
    }

    @Test
    fun requestChatAllFiveThinkingTiersSerializeBodyAndScaleBudgets() {
        val transport = DeepSeekTransport()
        val cases = listOf(
            "fast" to ThinkingLevel.FAST,
            "low" to ThinkingLevel.LOW,
            "medium" to ThinkingLevel.MEDIUM,
            "high" to ThinkingLevel.HIGH,
            "max" to ThinkingLevel.MAX,
            "med" to ThinkingLevel.FAST,
            "xhigh" to ThinkingLevel.HIGH,
        )

        for ((rawTier, expected) in cases) {
            queue.add { ex, _ -> writeSse(ex, listOf("ok_$rawTier"), mode = "chat") }
            val cfg = TransportConfig(
                apiBase = "$baseUrl/v1",
                apiKey = "key",
                model = "deepseek-v4.1-flash",
                timeoutMs = 20000,
                chatThinking = rawTier,
            )
            val reply = transport.requestChat("sys", "usr", cfg, channel = RequestChannel.COMMAND)
            assertEquals("ok_$rawTier", reply)

            val body = recorded.last().jsonBody!!
            @Suppress("UNCHECKED_CAST")
            val thinking = body["thinking"] as Map<String, Any?>
            assertEquals(expected.thinkingType, thinking["type"])
            assertEquals(expected.effort, body["reasoning_effort"])
            assertEquals(expected.defaultMaxTokens.toLong(), (body["max_tokens"] as Number).toLong())
        }

        // Verify minTimeoutMs scaling expectations across all 5 tiers
        assertEquals(12000, ThinkingLevel.FAST.minTimeoutMs)
        assertEquals(20000, ThinkingLevel.LOW.minTimeoutMs)
        assertEquals(25000, ThinkingLevel.MEDIUM.minTimeoutMs)
        assertEquals(35000, ThinkingLevel.HIGH.minTimeoutMs)
        assertEquals(45000, ThinkingLevel.MAX.minTimeoutMs)

        // Verify short timeout throws retryable TransportException when server delays headers
        queue.add { ex, _ ->
            Thread.sleep(1300)
            writeSse(ex, listOf("too late"), mode = "chat")
        }
        val shortCfg = TransportConfig(
            apiBase = "$baseUrl/v1",
            apiKey = "key",
            model = "deepseek-v4.1-flash",
            timeoutMs = 550,
            chatThinking = "fast",
        )
        val ex = assertThrows(TransportException::class.java) {
            transport.requestChat("sys", "usr", shortCfg, channel = RequestChannel.COMMAND)
        }
        assertTrue(ex.retryable)
    }

    @Test
    fun requestChatJsonModeAndDisableStop() {
        queue.add { ex, _ ->
            writeSse(ex, listOf("part1\n\n\npart2"), mode = "chat")
        }
        queue.add { ex, _ ->
            writeSse(ex, listOf("{\"old\":\"a\",\"new\":\"b\",\"reason\":\"ok\"}"), mode = "chat")
        }
        val transport = DeepSeekTransport()
        val cfg = TransportConfig(apiBase = "$baseUrl/v1", apiKey = "k", model = "m")

        val stoppedEarly = transport.requestChat("s", "u", cfg, disableStop = false)
        assertEquals("part1", stoppedEarly)

        val fullJson = transport.requestChat("s", "u", cfg, disableStop = true, jsonMode = true)
        assertEquals("{\"old\":\"a\",\"new\":\"b\",\"reason\":\"ok\"}", fullJson)

        val req1Body = recorded[0].jsonBody!!
        assertEquals(listOf("\n\n\n"), req1Body["stop"])
        assertNull(req1Body["response_format"])

        val req2Body = recorded[1].jsonBody!!
        assertNull(req2Body["stop"])
        assertEquals(mapOf("type" to "json_object"), req2Body["response_format"])
    }

    @Test
    fun nonJavaEarlyStopCutsOnSemicolonAndPythonColon() {
        val tsRelease = CountDownLatch(1)
        queue.add { ex, _ ->
            writeSse(
                ex,
                listOf("const", " sum", " =", " a", " +", " b", " +", " c", ";", "\nconst extra = 1;"),
                mode = "fim",
                chunkDelayMs = 2L,
                holdLatch = tsRelease,
            )
        }
        val transport = DeepSeekTransport()
        val cfg = TransportConfig(apiBase = "$baseUrl/beta/completions", apiKey = "k", model = "m", multiLine = true)
        val tsRes = transport.requestFIM("function add(a: number, b: number, c: number) {\n  ", "\n}", cfg, "typescript")
        tsRelease.countDown()
        assertEquals("const sum = a + b + c;", tsRes)

        val pyRelease = CountDownLatch(1)
        queue.add { ex, _ ->
            writeSse(
                ex,
                listOf("\n    ", "if", " x", " >", " 0", " and", " y", " >", " 0", ":", "\n        return x"),
                mode = "fim",
                chunkDelayMs = 2L,
                holdLatch = pyRelease,
            )
        }
        val pyRes = transport.requestFIM("def p(x, y):", "", cfg, "python")
        pyRelease.countDown()
        assertEquals("\n    if x > 0 and y > 0:", pyRes)
    }

    @Test
    fun nonJavaEarlyStopDoesNotCutOnTs05IncompleteTokensOrTemplate() {
        val transport = DeepSeekTransport()
        val cfg = TransportConfig(apiBase = "$baseUrl/beta/completions", apiKey = "k", model = "m", multiLine = true)

        // 1. Ternary '?' + space after >=8 chunks must NOT early-cut
        queue.add { ex, _ ->
            writeSse(
                ex,
                listOf("const", " label", " =", " count", " >", " 0", " ?", " ", "1", " :", " ", "2", ";"),
                mode = "fim",
                chunkDelayMs = 2L,
            )
        }
        assertEquals(
            "const label = count > 0 ? 1 : 2;",
            transport.requestFIM("function f(count: number) {\n  ", "\n}", cfg, "typescript"),
        )

        // 2. Ternary ':' + space after >=8 chunks must NOT early-cut
        queue.add { ex, _ ->
            writeSse(
                ex,
                listOf("const", " val", " =", " ok", " ?", " 10", " :", " ", "20", ";"),
                mode = "fim",
                chunkDelayMs = 2L,
            )
        }
        assertEquals(
            "const val = ok ? 10 : 20;",
            transport.requestFIM("function g(ok: boolean) {\n  ", "\n}", cfg, "typescript"),
        )

        // 3. 'return ' trailing space after >=8 chunks (with unclosed=false) must NOT early-cut
        queue.add { ex, _ ->
            writeSse(
                ex,
                listOf("const", " sum", " =", " a", " +", " b", "\n  return", " ", "sum", ";"),
                mode = "fim",
                chunkDelayMs = 2L,
            )
        }
        assertEquals(
            "const sum = a + b\n  return sum;",
            transport.requestFIM("function h(a: number, b: number) {\n  ", "\n}", cfg, "typescript"),
        )

        // 4. Inside template ${ { a: 1 } } or open string literal must NOT early-cut
        val tplDocText = "function tpl(ok: boolean): string {\n  if (ok) {\n    \n  }\n}\n"
        val tplCaret = tplDocText.indexOf("    \n  }") + 4
        val tplDoc = DocumentSnapshot("file:///tpl.ts", "tpl.ts", tplDocText, "typescript")
        val tplBraceCtx = BraceReconciler.analyzeCursorBraceContext(tplDoc, tplCaret)
        queue.add { ex, _ ->
            writeSse(
                ex,
                listOf("return", " `", "\${", "ok", " ?", " ", "{", " a:", " 1", " }", " :", " ", "{", " a:", " 0", " }", "}", "`", ";"),
                mode = "fim",
                chunkDelayMs = 2L,
            )
        }
        assertEquals(
            "return `${'$'}{ok ? { a: 1 } : { a: 0 }}`;",
            transport.requestFIM(
                tplDocText.substring(0, tplCaret),
                tplDocText.substring(tplCaret),
                cfg,
                "typescript",
                braceCtx = tplBraceCtx,
            ),
        )
    }

    @Test
    fun singleLineModeTruncatesOnFirstNewline() {
        val release = CountDownLatch(1)
        queue.add { ex, _ ->
            writeSse(
                ex,
                listOf("int ", "x = 1;\n", "int y = 2;"),
                mode = "fim",
                holdLatch = release,
            )
        }
        val transport = DeepSeekTransport()
        val cfg = TransportConfig(apiBase = "$baseUrl/beta/completions", apiKey = "k", model = "m", multiLine = false)
        val out = transport.requestFIM("void f() {\n    ", "\n}", cfg, "java")
        release.countDown()
        assertEquals("int x = 1;", out)
    }

    @Test
    fun dualChannelIsolationCommandSurvivesRapidAutocompleteBursts() {
        val cmdStarted = CountDownLatch(1)
        val cmdRelease = CountDownLatch(1)
        val fimHold1 = CountDownLatch(1)
        val fimHold2 = CountDownLatch(1)
        val fimEntered1 = CountDownLatch(1)
        val fimEntered2 = CountDownLatch(1)
        val fimSeq = java.util.concurrent.atomic.AtomicInteger(0)

        router = { ex, _ ->
            if (ex.requestURI.path == "/v1/chat/completions") {
                ex.responseHeaders.set("Content-Type", "text/event-stream; charset=utf-8")
                ex.sendResponseHeaders(200, 0L)
                val out = ex.responseBody
                try {
                    out.write(("data: ${sseChunk("/** Slow doc */\n", "chat")}\n\n").toByteArray(StandardCharsets.UTF_8))
                    out.flush()
                    cmdStarted.countDown()
                    cmdRelease.await(4, TimeUnit.SECONDS)
                    out.write(("data: ${sseChunk("public class Done {}", "chat")}\n\n").toByteArray(StandardCharsets.UTF_8))
                    out.write("data: [DONE]\n\n".toByteArray(StandardCharsets.UTF_8))
                    out.flush()
                } finally {
                    try { out.close() } catch (_: Throwable) {}
                }
            } else {
                val n = fimSeq.incrementAndGet()
                when (n) {
                    1 -> {
                        ex.responseHeaders.set("Content-Type", "text/event-stream; charset=utf-8")
                        ex.sendResponseHeaders(200, 0L)
                        ex.responseBody.write(("data: ${sseChunk("first", "fim")}\n\n").toByteArray(StandardCharsets.UTF_8))
                        ex.responseBody.flush()
                        fimEntered1.countDown()
                        fimHold1.await(3, TimeUnit.SECONDS)
                    }
                    2 -> {
                        ex.responseHeaders.set("Content-Type", "text/event-stream; charset=utf-8")
                        ex.sendResponseHeaders(200, 0L)
                        ex.responseBody.write(("data: ${sseChunk("second", "fim")}\n\n").toByteArray(StandardCharsets.UTF_8))
                        ex.responseBody.flush()
                        fimEntered2.countDown()
                        fimHold2.await(3, TimeUnit.SECONDS)
                    }
                    else -> writeSse(ex, listOf("final_fim();"), mode = "fim")
                }
            }
        }

        val transport = DeepSeekTransport()
        val cfg = TransportConfig(apiBase = "$baseUrl/beta/completions", apiKey = "k", model = "m")
        val pool = Executors.newFixedThreadPool(4)
        try {
            val cmdFuture = pool.submit<String?> {
                transport.requestChat("sys", "usr", cfg, channel = RequestChannel.COMMAND, disableStop = true)
            }
            assertTrue(cmdStarted.await(3, TimeUnit.SECONDS), "COMMAND stream should start")

            val fim1 = pool.submit<String?> { transport.requestFIM("p1", "s", cfg, "java") }
            assertTrue(fimEntered1.await(3, TimeUnit.SECONDS))

            val fim2 = pool.submit<String?> { transport.requestFIM("p2", "s", cfg, "java") }
            assertTrue(fimEntered2.await(3, TimeUnit.SECONDS))

            val fim3 = pool.submit<String?> { transport.requestFIM("p3", "s", cfg, "java") }
            assertEquals("final_fim();", fim3.get(4, TimeUnit.SECONDS))

            fimHold1.countDown()
            fimHold2.countDown()
            assertNull(fim1.get(3, TimeUnit.SECONDS))
            assertNull(fim2.get(3, TimeUnit.SECONDS))

            cmdRelease.countDown()
            val cmdRes = cmdFuture.get(4, TimeUnit.SECONDS)
            assertEquals("/** Slow doc */\npublic class Done {}", cmdRes)
        } finally {
            cmdRelease.countDown()
            fimHold1.countDown()
            fimHold2.countDown()
            pool.shutdownNow()
        }
    }

    @Test
    fun cancellationCallbackAbortsStreamCleanly() {
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        queue.add { ex, _ ->
            ex.responseHeaders.set("Content-Type", "text/event-stream; charset=utf-8")
            ex.sendResponseHeaders(200, 0L)
            ex.responseBody.write(("data: ${sseChunk("partial", "fim")}\n\n").toByteArray(StandardCharsets.UTF_8))
            ex.responseBody.flush()
            started.countDown()
            release.await(3, TimeUnit.SECONDS)
        }

        val cancelled = AtomicBoolean(false)
        val transport = DeepSeekTransport()
        val cfg = TransportConfig(apiBase = "$baseUrl/beta/completions", apiKey = "k", model = "m")
        val pool = Executors.newSingleThreadExecutor()
        try {
            val future = pool.submit<String?> {
                transport.evaluateFIM("p", "s", cfg, "java", isCancelled = { cancelled.get() })
            }
            assertTrue(started.await(3, TimeUnit.SECONDS))
            cancelled.set(true)
            val result = future.get(3, TimeUnit.SECONDS)
            assertNull(result)
        } finally {
            release.countDown()
            pool.shutdownNow()
        }
    }

    @Test
    fun utf8MultiByteChineseSplitAcrossTcpChunksDecodesWithoutMojibake() {
        val chineseText = "返回订单总金额与折扣信息"
        val fullEvent = ("data: ${sseChunk(chineseText, "chat")}\n\ndata: [DONE]\n\n").toByteArray(StandardCharsets.UTF_8)
        val firstMultiByteIdx = fullEvent.indexOfFirst { (it.toInt() and 0x80) != 0 }
        assertTrue(firstMultiByteIdx > 0)
        // Split right inside a 3-byte UTF-8 sequence (byte index + 1)
        val splitPoint = firstMultiByteIdx + 1

        queue.add { ex, _ ->
            ex.responseHeaders.set("Content-Type", "text/event-stream; charset=utf-8")
            ex.sendResponseHeaders(200, 0L)
            val out = ex.responseBody
            out.write(fullEvent, 0, splitPoint)
            out.flush()
            Thread.sleep(15)
            out.write(fullEvent, splitPoint, fullEvent.size - splitPoint)
            out.flush()
            out.close()
        }

        val transport = DeepSeekTransport()
        val cfg = TransportConfig(apiBase = "$baseUrl/v1/chat/completions", apiKey = "k", model = "m")
        val res = transport.requestFIM("// ", "\n", cfg, "java")
        assertNotNull(res)
        assertFalse(res!!.contains('\uFFFD'), "Must contain zero replacement mojibake chars")
        assertEquals(chineseText, res)
    }

    @Test
    fun sseCrlfDelimitersNoSpacePrefixCommentsAndTrailingUndelimitedEvent() {
        queue.add { ex, _ ->
            ex.responseHeaders.set("Content-Type", "text/event-stream; charset=utf-8")
            ex.sendResponseHeaders(200, 0L)
            val raw =
                ": keep-alive\r\n\r\n" +
                    "event: ping\r\n\r\n" +
                    "data:{broken_json\r\n\r\n" +
                    "data:${sseChunk("int a = 1;", "fim")}\r\n\r\n" +
                    "data:${sseChunk("\nint b = 2;", "fim")}" // trailing undelimited event without [DONE]
            ex.responseBody.use { it.write(raw.toByteArray(StandardCharsets.UTF_8)) }
        }

        val transport = DeepSeekTransport()
        val cfg = TransportConfig(apiBase = "$baseUrl/beta/completions", apiKey = "k", model = "m")
        val out = transport.requestFIM("void f() {\n", "\n}", cfg, "java")
        assertEquals("int a = 1;\nint b = 2;", out)
    }

    @Test
    fun evaluateFimRetriesOnceOn429AndBumpsTelemetry() {
        queue.add { ex, _ ->
            sendJson(ex, 429, """{"error":{"message":"rate limited"}}""")
        }
        queue.add { ex, _ ->
            writeSse(ex, listOf("return 42;"), mode = "fim")
        }

        val transport = DeepSeekTransport()
        val cfg = TransportConfig(apiBase = "$baseUrl/beta/completions", apiKey = "k", model = "m")
        val out = transport.evaluateFIM("int f() {\n    ", "\n}", cfg, "java")
        assertEquals("return 42;", out)

        val snap = transport.telemetry.snapshot()
        assertEquals(1L, snap.retries)
        assertEquals(2L, snap.requests)
    }

    @Test
    fun http500AndHttp200TextHtmlThrowTransportException() {
        queue.add { ex, _ ->
            sendJson(ex, 500, """{"error":{"message":"backend boom"}}""")
        }
        queue.add { ex, _ ->
            sendJson(ex, 200, "<html><body>Captive Portal</body></html>", contentType = "text/html; charset=utf-8")
        }

        val transport = DeepSeekTransport()
        val cfg = TransportConfig(apiBase = "$baseUrl/beta/completions", apiKey = "k", model = "m")

        val err500 = assertThrows(TransportException::class.java) {
            transport.requestFIM("p", "s", cfg, "java")
        }
        assertEquals(500, err500.statusCode)
        assertTrue(err500.retryable)
        assertEquals("backend boom", err500.message)

        val errHtml = assertThrows(TransportException::class.java) {
            transport.requestFIM("p", "s", cfg, "java")
        }
        assertEquals(200, errHtml.statusCode)
        assertFalse(errHtml.retryable)
        assertTrue(errHtml.message!!.contains("text/html"))
    }

    @Test
    fun emptyApiKeyThrowsNonRetryableTransportException() {
        val transport = DeepSeekTransport()
        val cfg = TransportConfig(apiBase = "$baseUrl/beta/completions", apiKey = "   ", model = "m")
        val err = assertThrows(TransportException::class.java) {
            transport.requestFIM("p", "s", cfg, "java")
        }
        assertEquals(0, err.statusCode)
        assertFalse(err.retryable)
        assertTrue(recorded.isEmpty())
    }

    @Test
    fun fetchRemoteModelsParsesSortsDeduplicatesAndHandlesErrors() {
        queue.add { ex, _ ->
            sendJson(
                ex,
                200,
                """
                {
                  "data": [
                    {"id": "z-model", "display_name": "Z Model", "owned_by": "orgA"},
                    {"id": "a-model", "owned_by": "orgB"},
                    {"id": "a-model", "display_name": "Duplicate", "owned_by": "orgB"}
                  ]
                }
                """.trimIndent(),
            )
        }
        queue.add { ex, _ -> sendJson(ex, 500, """{"error":"down"}""") }
        queue.add { ex, _ -> sendJson(ex, 200, "{not-valid-json") }

        val transport = DeepSeekTransport()
        val models = transport.fetchRemoteModels("$baseUrl/beta/completions", "key")
        assertEquals(
            listOf(
                RemoteModelInfo(id = "a-model", displayName = "a-model", ownedBy = "orgB"),
                RemoteModelInfo(id = "z-model", displayName = "Z Model", ownedBy = "orgA"),
            ),
            models,
        )
        assertEquals("/v1/models", recorded.single().pathAndQuery)

        assertTrue(transport.fetchRemoteModels("$baseUrl/v1", "key").isEmpty())
        assertTrue(transport.fetchRemoteModels("$baseUrl/v1", "key").isEmpty())
    }

    @Test
    fun requestCommentToCodeAssemblesPromptWithAnnotationAndBraceHint() {
        queue.add { ex, _ ->
            writeSse(ex, listOf("public String toString() {\n        return \"ok\";\n    }"), mode = "chat")
        }
        val text = """
            class Item {
                /** 格式化输出对象文本 */
                @Override
                
            }
        """.trimIndent()
        val caret = text.indexOf("    \n}") + 4
        val doc = DocumentSnapshot("file:///Item.java", "Item.java", text, "java")
        val transport = DeepSeekTransport()
        val cfg = TransportConfig(apiBase = "$baseUrl/beta/completions", apiKey = "k", model = "m")

        val out = transport.requestCommentToCode(doc, caret, cfg)
        assertNotNull(out)

        val req = recorded.single()
        assertEquals("/v1/chat/completions", req.pathAndQuery)
        @Suppress("UNCHECKED_CAST")
        val msgs = req.jsonBody!!["messages"] as List<Map<String, Any?>>
        val userMsg = msgs[1]["content"] as String
        assertTrue(userMsg.contains("格式化输出对象文本"))
        assertTrue(userMsg.contains("@Override"))
        assertTrue(userMsg.contains("不要重复输出外层 '}'"))
    }

    @Test
    fun nextEditPromptParsingAndLocateOldText() {
        val prompts = DeepSeekTransport.buildNextEditPrompts(
            fileName = "Calc.java",
            windowText = "int a = 1;\nint b = 2;\n",
            recentEdits = listOf(RecentEdit("file:///Calc.java", 0, "int a = 10;", 1000L)),
        )
        assertTrue(prompts.first.contains("JSON"))
        assertTrue(prompts.second.contains("Calc.java"))
        assertTrue(prompts.second.contains("[第1行] int a = 10;"))

        val parsedProse = DeepSeekTransport.parseNextEditJson(
            "Here is the prediction:\n{\"old\": \"int b = 2;\", \"new\": \"int b = 20;\", \"reason\": \"同步翻倍\"}\nThanks",
        )
        assertNotNull(parsedProse)
        assertEquals("int b = 2;", parsedProse!!.oldText)
        assertEquals("int b = 20;", parsedProse.newText)
        assertEquals("同步翻倍", parsedProse.reason)

        assertNull(DeepSeekTransport.parseNextEditJson("{\"old\": \"\", \"new\": \"\", \"reason\": \"无\"}"))
        assertNull(DeepSeekTransport.parseNextEditJson("not json"))

        val crlfDoc = "class A {\r\n    int x = 1;\r\n    int y = 2;\r\n    int x = 1;\r\n}\r\n"
        val rangeNearEnd = DeepSeekTransport.locateOldText(crlfDoc, "int x = 1;", anchorOffset = crlfDoc.length - 5)
        assertNotNull(rangeNearEnd)
        assertTrue(rangeNearEnd!!.first > crlfDoc.indexOf("int y = 2;"))

        val trimmedMultiline = DeepSeekTransport.locateOldText(crlfDoc, "int y = 2;\nint x = 1;", anchorOffset = 0)
        assertNotNull(trimmedMultiline)
        assertTrue(crlfDoc.substring(trimmedMultiline!!.first, trimmedMultiline.last).contains("int y = 2;"))
    }

    @Test
    fun miniJsonRoundTripAndEdgeCases() {
        val original = linkedMapOf<String, Any?>(
            "str" to "hello\n\"world\"\\\t\u4E2D\u6587",
            "num" to 42L,
            "flt" to 3.25,
            "bool" to true,
            "nil" to null,
            "arr" to listOf(1L, "two", mapOf("nested" to false)),
            "nan" to Double.NaN,
        )
        val encoded = MiniJson.toJson(original)
        val decoded = MiniJson.parseObject(encoded)!!
        assertEquals("hello\n\"world\"\\\t中文", decoded["str"])
        assertEquals(42L, decoded["num"])
        assertEquals(3.25, decoded["flt"])
        assertEquals(true, decoded["bool"])
        assertNull(decoded["nil"])
        assertNull(decoded["nan"])
        @Suppress("UNCHECKED_CAST")
        val arr = decoded["arr"] as List<Any?>
        assertEquals(3, arr.size)

        assertNull(MiniJson.parseObject(""))
        assertNull(MiniJson.parseObject("{bad"))
        assertThrows(IllegalArgumentException::class.java) { MiniJson.parseValue("{\"a\":1} trailing") }
    }

    @Test
    fun telemetryCountersEwmaAndFormatStatsSummary() {
        val tel = DsTelemetry()
        tel.bumpRequests()
        tel.bumpRequests()
        tel.bumpCompletions()
        tel.bumpAccepted()
        tel.bumpCacheHits()
        tel.bumpSlidingHits()
        tel.bumpRetries()
        tel.bumpErrors()
        tel.addTokensUsed(120L)
        tel.addTokensUsed(-5L)
        tel.recordTtft(100L)
        tel.recordTtft(200L) // 100 * 0.8 + 200 * 0.2 = 120
        tel.recordLatency(300L)
        tel.recordLatency(500L) // 300 * 0.8 + 500 * 0.2 = 340

        val snap = tel.snapshot()
        assertEquals(2L, snap.requests)
        assertEquals(1L, snap.completions)
        assertEquals(1L, snap.accepted)
        assertEquals(1L, snap.cacheHits)
        assertEquals(1L, snap.slidingHits)
        assertEquals(1L, snap.retries)
        assertEquals(1L, snap.errors)
        assertEquals(120L, snap.tokensUsed)
        assertEquals(200L, snap.lastTtftMs)
        assertEquals(120L, snap.avgTtftMs)
        assertEquals(500L, snap.lastLatencyMs)
        assertEquals(340L, snap.avgLatencyMs)

        val summary = tel.formatStatsSummary(DsConstants.DEFAULT_MODEL, ThinkingLevel.MEDIUM)
        assertTrue(summary.contains(DsConstants.DEFAULT_MODEL))
        assertTrue(summary.contains("120ms"))
        assertTrue(summary.contains("340ms"))

        tel.reset()
        assertEquals(0L, tel.snapshot().requests)
        assertEquals(0L, tel.snapshot().avgTtftMs)
        assertFalse(tel.snapshot().hasTtftSample)
        assertFalse(tel.snapshot().hasLatencySample)

        // Unset 0ms samples stay hidden, whereas explicitly recorded 0ms samples render
        val emptySummary = tel.formatStatsSummary(DsConstants.DEFAULT_MODEL, ThinkingLevel.FAST)
        assertFalse(emptySummary.contains("首字延迟"))
        assertFalse(emptySummary.contains("总耗时"))

        tel.recordTtft(0L)
        tel.recordLatency(0L)
        val zeroSnap = tel.snapshot()
        assertTrue(zeroSnap.hasTtftSample)
        assertTrue(zeroSnap.hasLatencySample)
        val zeroSummary = tel.formatStatsSummary(DsConstants.DEFAULT_MODEL, ThinkingLevel.FAST)
        assertTrue(zeroSummary.contains("首字延迟 0ms"), zeroSummary)
        assertTrue(zeroSummary.contains("总耗时 0ms"), zeroSummary)
    }

    @Test
    fun http200JsonAndSseErrorPayloadsThrowTransportExceptionAndFlushBeforeDone() {
        val transport = DeepSeekTransport()
        val cfg = TransportConfig(apiBase = "$baseUrl/beta/completions", apiKey = "k", model = "m")

        // 1. HTTP 200 application/json {"error": ...}
        queue.add { ex, _ ->
            sendJson(ex, 200, """{"error":{"message":"invalid api key"}}""")
        }
        val errJson = assertThrows(TransportException::class.java) {
            transport.requestFIM("p", "s", cfg, "java")
        }
        assertEquals("invalid api key", errJson.message)

        // 2. HTTP 200 SSE data: {"error": ...}
        queue.add { ex, _ ->
            ex.responseHeaders.set("Content-Type", "text/event-stream; charset=utf-8")
            ex.sendResponseHeaders(200, 0L)
            ex.responseBody.use {
                it.write("data: {\"error\":{\"message\":\"quota exceeded\"}}\n\n".toByteArray(StandardCharsets.UTF_8))
            }
        }
        val errSse = assertThrows(TransportException::class.java) {
            transport.requestFIM("p", "s", cfg, "java")
        }
        assertEquals("quota exceeded", errSse.message)

        // 3. Buffered multi-line dataLines flushed cleanly right before [DONE] (without blank line)
        queue.add { ex, _ ->
            ex.responseHeaders.set("Content-Type", "text/event-stream; charset=utf-8")
            ex.sendResponseHeaders(200, 0L)
            val raw = "data: {\"choices\":[\n" +
                "data: {\"text\":\"return 7;\"}\n" +
                "data: ]}\n" +
                "data: [DONE]\n\n"
            ex.responseBody.use { it.write(raw.toByteArray(StandardCharsets.UTF_8)) }
        }
        assertEquals("return 7;", transport.requestFIM("int f() {\n    ", "\n}", cfg, "java"))
    }

    @Test
    fun requestCommentToCodeSkipsRustAndCsharpAttributes() {
        queue.add { ex, _ -> writeSse(ex, listOf("pub fn sq(x: i32) -> i32 { x * x }"), mode = "chat") }
        queue.add { ex, _ -> writeSse(ex, listOf("public void Ok() {}"), mode = "chat") }

        val transport = DeepSeekTransport()
        val cfg = TransportConfig(apiBase = "$baseUrl/beta/completions", apiKey = "k", model = "m")

        val rustSrc = "impl S {\n    /// 计算平方值\n    #[inline]\n    \n}"
        val rustCaret = rustSrc.indexOf("    \n}") + 4
        transport.requestCommentToCode(DocumentSnapshot("file:///s.rs", "s.rs", rustSrc, "rust"), rustCaret, cfg)
        @Suppress("UNCHECKED_CAST")
        val rustMsgs = recorded[0].jsonBody!!["messages"] as List<Map<String, Any?>>
        val rustUser = rustMsgs[1]["content"] as String
        assertTrue(rustUser.contains("计算平方值"), rustUser)
        assertTrue(rustUser.contains("#[inline]"), rustUser)

        val csSrc = "class Tests {\n    /// <summary>验证通过</summary>\n    [Fact]\n    \n}"
        val csCaret = csSrc.indexOf("    \n}") + 4
        transport.requestCommentToCode(DocumentSnapshot("file:///T.cs", "T.cs", csSrc, "csharp"), csCaret, cfg)
        @Suppress("UNCHECKED_CAST")
        val csMsgs = recorded[1].jsonBody!!["messages"] as List<Map<String, Any?>>
        val csUser = csMsgs[1]["content"] as String
        assertTrue(csUser.contains("验证通过"), csUser)
        assertTrue(csUser.contains("[Fact]"), csUser)
    }

    @Test
    fun parseNextEditJsonExtractsBalancedObjectWithTrailingBraceProse() {
        val raw = "For {target}:\n{\"old\": \"a}\", \"new\": \"b{\", \"reason\": \"修复括号\"}\nTrailing {ignore} note"
        val parsed = DeepSeekTransport.parseNextEditJson(raw)
        assertNotNull(parsed)
        assertEquals("a}", parsed!!.oldText)
        assertEquals("b{", parsed.newText)
        assertEquals("修复括号", parsed.reason)
    }

    private fun resolveIdeaPluginRoot(): Path {
        var cur: Path? = Paths.get("").toAbsolutePath().normalize()
        while (cur != null) {
            if (Files.exists(cur.resolve("src/main/resources/META-INF/plugin.xml"))) {
                return cur
            }
            val nested = cur.resolve("idea-plugin")
            if (Files.exists(nested.resolve("src/main/resources/META-INF/plugin.xml"))) {
                return nested
            }
            cur = cur.parent
        }
        error("Could not locate idea-plugin root from ${Paths.get("").toAbsolutePath()}")
    }

    @Test
    fun checkNoUiEmojis() {
        val pluginRoot = resolveIdeaPluginRoot()
        val filesToScan = mutableListOf<Path>()
        filesToScan.add(pluginRoot.resolve("src/main/resources/META-INF/plugin.xml"))
        Files.walk(pluginRoot.resolve("src/main/kotlin")).use { stream ->
            stream.filter { Files.isRegularFile(it) && it.toString().endsWith(".kt") }
                .forEach { filesToScan.add(it) }
        }
        assertTrue(filesToScan.size >= 20, "Expected at least 20 source/metadata files, got ${filesToScan.size}")

        val violations = mutableListOf<String>()
        for (file in filesToScan) {
            val content = Files.readString(file, StandardCharsets.UTF_8)
            var idx = 0
            while (idx < content.length) {
                val cp = content.codePointAt(idx)
                if (cp in 0x1F300..0x1FAFF || cp in 0x2600..0x27BF) {
                    violations.add("${pluginRoot.relativize(file)}: U+${cp.toString(16).uppercase()}")
                }
                idx += Character.charCount(cp)
            }
        }
        assertTrue(violations.isEmpty(), "Emoji codepoints found in UI/plugin metadata: $violations")
    }

    @Test
    fun lookupTabConflictResolutionDefaultsAndPluginXmlRegistration() {
        val defaults = DsSettingsState()
        assertTrue(defaults.enabled)
        assertTrue(defaults.preferIdeLookupOnTab)

        defaults.preferIdeLookupOnTab = false
        assertFalse(defaults.preferIdeLookupOnTab)

        val pluginRoot = resolveIdeaPluginRoot()
        val pluginXml = Files.readString(pluginRoot.resolve("src/main/resources/META-INF/plugin.xml"), StandardCharsets.UTF_8)
        assertTrue(
            pluginXml.contains("com.dsautocomplete.completion.DsLookupActionPromoter"),
            "plugin.xml must register DsLookupActionPromoter",
        )
        assertTrue(
            pluginXml.contains("<actionPromoter"),
            "plugin.xml must declare <actionPromoter> extension",
        )
    }

    @Test
    fun registerCancelHookAbortsStalledStreamImmediatelyAndUnregistersInFinally() {
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        queue.add { ex, _ ->
            ex.responseHeaders.set("Content-Type", "text/event-stream; charset=utf-8")
            ex.sendResponseHeaders(200, 0L)
            ex.responseBody.write(("data: ${sseChunk("partial", "fim")}\n\n").toByteArray(StandardCharsets.UTF_8))
            ex.responseBody.flush()
            started.countDown()
            release.await(4, TimeUnit.SECONDS)
        }
        queue.add { ex, _ ->
            writeSse(ex, listOf("chat_ok"), mode = "chat")
        }
        queue.add { ex, _ ->
            writeSse(ex, listOf("return 1;"), mode = "chat")
        }

        val transport = DeepSeekTransport()
        val cfg = TransportConfig(
            apiBase = "$baseUrl/beta/completions",
            apiKey = "test-api-key",
            model = "vendor-ai/deepseek-v4.1-flash",
        )
        val pool = Executors.newSingleThreadExecutor()
        try {
            val hookRegistered = CountDownLatch(1)
            val cancelHookRef = AtomicReference<(() -> Unit)?>(null)
            val hookUnregistered = AtomicBoolean(false)

            val future = pool.submit<String?> {
                // Keep isCancelled = { false } to prove registerCancelHook aborts without 50ms polling
                transport.evaluateFIM(
                    prompt = "p",
                    suffix = "s",
                    cfg = cfg,
                    languageId = "java",
                    isCancelled = { false },
                    registerCancelHook = { onCancel ->
                        cancelHookRef.set(onCancel)
                        hookRegistered.countDown()
                        val unregister: () -> Unit = { hookUnregistered.set(true) }
                        unregister
                    },
                )
            }

            assertTrue(started.await(3, TimeUnit.SECONDS), "Stream should start")
            assertTrue(hookRegistered.await(3, TimeUnit.SECONDS), "Cancel hook should be registered")
            assertFalse(hookUnregistered.get(), "Hook must remain registered while stream is active")

            cancelHookRef.get()!!.invoke()
            val result = future.get(1500, TimeUnit.MILLISECONDS)
            assertNull(result)
            assertTrue(hookUnregistered.get(), "Unregister callback must run in finally")

            // Verify requestChat & requestCommentToCode forward registerCancelHook and always unregister
            val chatUnregistered = AtomicBoolean(false)
            val chatOut = transport.requestChat(
                systemMsg = "sys",
                userMsg = "usr",
                cfg = cfg,
                registerCancelHook = { _ -> { chatUnregistered.set(true) } },
            )
            assertEquals("chat_ok", chatOut)
            assertTrue(chatUnregistered.get())

            val c2cUnregistered = AtomicBoolean(false)
            val c2cOut = transport.requestCommentToCode(
                doc = DocumentSnapshot("file:///C.java", "C.java", "// return 1\n", "java"),
                caretOffset = 12,
                cfg = cfg,
                registerCancelHook = { _ -> { c2cUnregistered.set(true) } },
            )
            assertEquals("return 1;", c2cOut)
            assertTrue(c2cUnregistered.get())
        } finally {
            release.countDown()
            pool.shutdownNow()
        }
    }

    @Test
    fun requestChatOnProgressReportsTtftAndGrowingCharCounts() {
        queue.add { ex, _ ->
            writeSse(ex, listOf("hello", " world", "!"), mode = "chat", chunkDelayMs = 15L)
        }
        queue.add { ex, _ ->
            writeSse(ex, listOf("ok", "!"), mode = "chat")
        }

        val transport = DeepSeekTransport()
        val cfg = TransportConfig(
            apiBase = "$baseUrl/v1",
            apiKey = "test-api-key",
            model = "vendor-ai/deepseek-v4.1-flash",
        )
        val updates = CopyOnWriteArrayList<Pair<Int, Long?>>()
        val out = transport.requestChat(
            systemMsg = "sys",
            userMsg = "usr",
            cfg = cfg,
            onProgress = { charsReceived, ttftMs ->
                updates.add(charsReceived to ttftMs)
            },
        )
        assertEquals("hello world!", out)
        assertEquals(listOf(5, 11, 12), updates.map { it.first })
        val firstTtft = updates.first().second
        assertNotNull(firstTtft)
        assertTrue(firstTtft!! >= 0L)
        assertTrue(updates.all { it.second == firstTtft }, "TTFT must stay consistent across deltas in one stream")

        val snap = transport.telemetry.snapshot()
        assertTrue(snap.hasTtftSample)
        assertEquals(firstTtft, snap.lastTtftMs)

        // Throwing onProgress callback must not break streaming
        val resilientOut = transport.requestChat(
            systemMsg = "sys",
            userMsg = "usr",
            cfg = cfg,
            onProgress = { _, _ -> throw IllegalStateException("callback failure") },
        )
        assertEquals("ok!", resilientOut)
    }

    @Test
    fun warmUpConnectionDelegatesWithoutThrowingOrBumpingErrors() {
        queue.add { ex, _ ->
            sendJson(
                ex,
                200,
                """
                {
                  "data": [
                    {"id": "vendor-ai/deepseek-v4.1-flash", "display_name": "DeepSeek V4.1 Flash", "owned_by": "vendor-ai"}
                  ]
                }
                """.trimIndent(),
            )
        }
        queue.add { ex, _ ->
            sendJson(ex, 500, """{"error":{"message":"unavailable"}}""")
        }

        val transport = DeepSeekTransport()
        val models = transport.warmUpConnection("$baseUrl/beta/completions", "test-api-key")
        assertEquals(
            listOf(
                RemoteModelInfo(
                    id = "vendor-ai/deepseek-v4.1-flash",
                    displayName = "DeepSeek V4.1 Flash",
                    ownedBy = "vendor-ai",
                ),
            ),
            models,
        )
        assertEquals("/v1/models", recorded.single().pathAndQuery)

        assertTrue(transport.warmUpConnection("$baseUrl/v1", "test-api-key").isEmpty())
        assertTrue(transport.warmUpConnection("http://127.0.0.1:1/v1", "test-api-key", timeoutMs = 200).isEmpty())
        assertTrue(transport.warmUpConnection("://invalid-url", "test-api-key", timeoutMs = 200).isEmpty())

        val snap = transport.telemetry.snapshot()
        assertEquals(0L, snap.errors)
        assertEquals(0L, snap.requests)
    }

    @Test
    fun supersedePreviousFalsePreservesPriorInFlightFimAndRespectsSupersedeAll() {
        val started1 = CountDownLatch(1)
        val release1 = CountDownLatch(1)
        val started3 = CountDownLatch(1)
        val release3 = CountDownLatch(1)

        queue.add { ex, _ ->
            ex.responseHeaders.set("Content-Type", "text/event-stream; charset=utf-8")
            ex.sendResponseHeaders(200, 0L)
            val out = ex.responseBody
            out.write(("data: ${sseChunk("first ", "fim")}\n\n").toByteArray(StandardCharsets.UTF_8))
            out.flush()
            started1.countDown()
            release1.await(4, TimeUnit.SECONDS)
            out.write(("data: ${sseChunk("done;", "fim")}\n\ndata: [DONE]\n\n").toByteArray(StandardCharsets.UTF_8))
            out.flush()
            out.close()
        }
        queue.add { ex, _ ->
            writeSse(ex, listOf("second;"), mode = "fim")
        }
        queue.add { ex, _ ->
            ex.responseHeaders.set("Content-Type", "text/event-stream; charset=utf-8")
            ex.sendResponseHeaders(200, 0L)
            ex.responseBody.write(("data: ${sseChunk("third", "fim")}\n\n").toByteArray(StandardCharsets.UTF_8))
            ex.responseBody.flush()
            started3.countDown()
            release3.await(4, TimeUnit.SECONDS)
        }

        val transport = DeepSeekTransport()
        val cfg = TransportConfig(
            apiBase = "$baseUrl/beta/completions",
            apiKey = "test-api-key",
            model = "vendor-ai/deepseek-v4.1-flash",
        )
        val pool = Executors.newFixedThreadPool(2)
        try {
            val f1 = pool.submit<String?> {
                transport.requestFIM("p1", "s", cfg, "java")
            }
            assertTrue(started1.await(3, TimeUnit.SECONDS))

            // Non-superseding request completes without cancelling f1
            val out2 = transport.requestFIM("p2", "s", cfg, "java", supersedePrevious = false)
            assertEquals("second;", out2)

            release1.countDown()
            assertEquals("first done;", f1.get(3, TimeUnit.SECONDS))

            // Non-superseding handles remain tracked for supersedeAll()
            val f3 = pool.submit<String?> {
                transport.requestFIM("p3", "s", cfg, "java", supersedePrevious = false)
            }
            assertTrue(started3.await(3, TimeUnit.SECONDS))
            transport.supersedeAll()
            assertNull(f3.get(3, TimeUnit.SECONDS))
        } finally {
            release1.countDown()
            release3.countDown()
            pool.shutdownNow()
        }
    }

    @Test
    fun chatFimSystemPromptIncludesSuppressMainHintOnlyWhenScopePlanSuppressesDuplicateMain() {
        val suppressMainHint =
            "Note: this file already defines a main() entry point; do NOT generate another main() method here — suggest a field, constructor, or helper method appropriate for this class instead."

        queue.add { ex, _ -> writeSse(ex, listOf("public void helper() {}"), mode = "chat") }
        queue.add { ex, _ -> writeSse(ex, listOf("public static void main(String[] args) {}"), mode = "chat") }

        val transport = DeepSeekTransport()

        val withMainText = """
            public class MainHost {
                public static void main(String[] args) {
                    System.out.println("ok");
                }
            }
            class Worker {
                
            }
        """.trimIndent()
        val withMainCaret = withMainText.indexOf("    \n}") + 4
        val withMainDoc = DocumentSnapshot("file:///MainHost.java", "MainHost.java", withMainText, "java")
        val withMainBraceCtx = BraceReconciler.analyzeCursorBraceContext(withMainDoc, withMainCaret)
        val suppressPlan = CompletionScopePlanner.plan(withMainDoc, withMainCaret, withMainBraceCtx)
        assertTrue(suppressPlan.suppressDuplicateMain)

        val out1 = transport.requestFIM(
            prompt = withMainText.substring(0, withMainCaret),
            suffix = withMainText.substring(withMainCaret),
            cfg = TransportConfig(
                apiBase = "$baseUrl/v1/chat/completions",
                apiKey = "test-key",
                model = "deepseek-v4.1-flash",
                maxTokens = suppressPlan.maxTokens,
                multiLine = suppressPlan.multiLine,
                scopePlan = suppressPlan,
            ),
            languageId = "java",
            braceCtx = withMainBraceCtx,
        )
        assertEquals("public void helper() {}", out1)

        val withoutMainText = """
            class FreshApp {
                
            }
        """.trimIndent()
        val withoutMainCaret = withoutMainText.indexOf("    \n}") + 4
        val withoutMainDoc = DocumentSnapshot("file:///FreshApp.java", "FreshApp.java", withoutMainText, "java")
        val withoutMainBraceCtx = BraceReconciler.analyzeCursorBraceContext(withoutMainDoc, withoutMainCaret)
        val allowPlan = CompletionScopePlanner.plan(withoutMainDoc, withoutMainCaret, withoutMainBraceCtx)
        assertFalse(allowPlan.suppressDuplicateMain)

        val out2 = transport.requestFIM(
            prompt = withoutMainText.substring(0, withoutMainCaret),
            suffix = withoutMainText.substring(withoutMainCaret),
            cfg = TransportConfig(
                apiBase = "$baseUrl/v1/chat/completions",
                apiKey = "test-key",
                model = "deepseek-v4.1-flash",
                maxTokens = allowPlan.maxTokens,
                multiLine = allowPlan.multiLine,
                scopePlan = allowPlan,
            ),
            languageId = "java",
            braceCtx = withoutMainBraceCtx,
        )
        assertEquals("public static void main(String[] args) {}", out2)

        assertEquals(2, recorded.size)
        @Suppress("UNCHECKED_CAST")
        val msgsWithMain = recorded[0].jsonBody!!["messages"] as List<Map<String, Any?>>
        val sysWithMain = msgsWithMain[0]["content"] as String
        assertTrue(sysWithMain.contains(suppressMainHint), "Expected suppressMainHint in system prompt:\n$sysWithMain")

        @Suppress("UNCHECKED_CAST")
        val msgsWithoutMain = recorded[1].jsonBody!!["messages"] as List<Map<String, Any?>>
        val sysWithoutMain = msgsWithoutMain[0]["content"] as String
        assertFalse(sysWithoutMain.contains(suppressMainHint), "Did not expect suppressMainHint in system prompt:\n$sysWithoutMain")
    }
}
