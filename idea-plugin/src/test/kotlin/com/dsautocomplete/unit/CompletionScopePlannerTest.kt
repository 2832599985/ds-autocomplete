package com.dsautocomplete.unit

import com.dsautocomplete.core.context.CompletionScopePlanner
import com.dsautocomplete.core.lexer.BraceReconciler
import com.dsautocomplete.core.model.CompletionGranularity
import com.dsautocomplete.core.model.CompletionLengthMode
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.core.model.PostProcessOptions
import com.dsautocomplete.core.postprocess.PostProcessor
import com.dsautocomplete.core.transport.DeepSeekTransport
import com.dsautocomplete.core.transport.MiniJson
import com.dsautocomplete.core.transport.TransportConfig
import com.dsautocomplete.settings.DsSettingsState
import com.sun.net.httpserver.HttpServer
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.io.IOException
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class CompletionScopePlannerTest {

    private fun docWithCursor(srcWithCursor: String, fileName: String = "Test.java", lang: String = "java"): Pair<DocumentSnapshot, Int> {
        val marker = "§"
        val offset = srcWithCursor.indexOf(marker)
        assertTrue(offset >= 0, "Missing cursor marker")
        val clean = srcWithCursor.removeRange(offset, offset + marker.length)
        return DocumentSnapshot("file:///test/$fileName", fileName, clean, lang) to offset
    }

    @Test
    fun settingsStateAndLengthModeDefaults() {
        val state = DsSettingsState()
        assertEquals(96, state.maxTokens)
        assertEquals("smart", state.completionLengthMode)
        assertEquals(CompletionLengthMode.SMART, state.effectiveCompletionLengthMode())

        state.completionLengthMode = "line"
        assertEquals(CompletionLengthMode.LINE, state.effectiveCompletionLengthMode())

        state.completionLengthMode = "block"
        assertEquals(CompletionLengthMode.BLOCK, state.effectiveCompletionLengthMode())

        state.multiLine = false
        assertEquals(CompletionLengthMode.LINE, state.effectiveCompletionLengthMode())

        assertEquals(CompletionLengthMode.SMART, CompletionLengthMode.resolve("unknown"))
    }

    @Test
    fun smartModeClassifiesMidLinePopulatedBlockEmptyBlockAndMemberPositions() {
        // 1. Mid-line Java statement without comment above -> INLINE_STATEMENT (1 stmt, small budget)
        val (midDoc, midCaret) = docWithCursor(
            """
            public class OrderSvc {
                public String readUser(Order order) {
                    if (order == null) return "";
                    String id = order.§
                }
            }
            """.trimIndent(),
        )
        val midPlan = CompletionScopePlanner.plan(midDoc, midCaret)
        assertEquals(CompletionGranularity.INLINE_STATEMENT, midPlan.granularity)
        assertEquals(1, midPlan.maxStatements)
        assertTrue(midPlan.stopOnBalancedStatement)
        assertTrue(midPlan.maxTokens <= 64)

        // 2. Mid-line expression right below instructional comment -> SHORT_STATEMENT (allows 2 statements like Money discount + return)
        val (cmtBelowDoc, cmtBelowCaret) = docWithCursor(
            """
            public class CheckoutSvc {
                public int finalizeTotal(int subtotal, int rate) {
                    // Compute discount and return subtotal minus discount
                    int discount = §
                }
            }
            """.trimIndent(),
        )
        val cmtBelowPlan = CompletionScopePlanner.plan(cmtBelowDoc, cmtBelowCaret)
        assertEquals(CompletionGranularity.SHORT_STATEMENT, cmtBelowPlan.granularity)
        assertEquals(2, cmtBelowPlan.maxStatements)
        assertFalse(cmtBelowPlan.stopOnBalancedStatement)

        // 3. Blank line inside populated method without comment -> SHORT_STATEMENT (max 2 stmts / 4 lines)
        val (popDoc, popCaret) = docWithCursor(
            """
            public class OrderSvc {
                public int calc(int a, int b) {
                    int sum = a + b;
                    §
                    return sum;
                }
            }
            """.trimIndent(),
        )
        val popPlan = CompletionScopePlanner.plan(popDoc, popCaret)
        assertEquals(CompletionGranularity.SHORT_STATEMENT, popPlan.granularity)
        assertEquals(2, popPlan.maxStatements)
        assertEquals(4, popPlan.maxNonEmptyLines)

        // 4. Empty block / switch body -> SINGLE_BLOCK (singleMemberBlock = false)
        val (emptyBlkDoc, emptyBlkCaret) = docWithCursor(
            """
            public class Area {
                public double compute(int kind) {
                    switch (kind) {
                        §
                    }
                }
            }
            """.trimIndent(),
        )
        val emptyBlkPlan = CompletionScopePlanner.plan(emptyBlkDoc, emptyBlkCaret)
        assertEquals(CompletionGranularity.SINGLE_BLOCK, emptyBlkPlan.granularity)
        assertFalse(emptyBlkPlan.singleMemberBlock)

        // 5. @Override EOL at class member level -> SINGLE_BLOCK (singleMemberBlock = true)
        val (ovrDoc, ovrCaret) = docWithCursor(
            """
            public class GeoPoint {
                private final double lat;
                public GeoPoint(double lat) { this.lat = lat; }
                @Override§
            }
            """.trimIndent(),
        )
        val ovrPlan = CompletionScopePlanner.plan(ovrDoc, ovrCaret)
        assertEquals(CompletionGranularity.SINGLE_BLOCK, ovrPlan.granularity)
        assertTrue(ovrPlan.singleMemberBlock)

        // 6. Direct manual trigger (Alt+\) always promotes to FULL_BLOCK
        val manualPlan = CompletionScopePlanner.plan(popDoc, popCaret, isDirectCall = true)
        assertEquals(CompletionGranularity.FULL_BLOCK, manualPlan.granularity)
        assertEquals(0, manualPlan.maxStatements)
    }

    @Test
    fun postProcessorSmartScopePreservesFluentChainAndCutsTrailingStatements() {
        val (doc, caret) = docWithCursor(
            """
            public class OrderLookup {
                public String requireStatus(String id) {
                    return findById(id).§
                }
            }
            """.trimIndent(),
        )
        val bCtx = BraceReconciler.analyzeCursorBraceContext(doc, caret)
        val plan = CompletionScopePlanner.plan(doc, caret, bCtx)

        val overlong = """
            map(Order::status)
                    .orElseThrow(() -> new IllegalArgumentException("missing"));
                log.info("done");
                extraCall();
        """.trimIndent()

        val processed = PostProcessor.postProcessCompletion(
            cleaned = PostProcessor.cleanCompletion(overlong, plan.multiLine),
            doc = doc,
            caretOffset = caret,
            options = PostProcessOptions(multiLine = plan.multiLine, replacePartialWord = false, scopePlan = plan),
            braceCtx = bCtx,
        )
        assertTrue(processed.contains(".orElseThrow"), "Fluent chain must stay intact:\n$processed")
        assertFalse(processed.contains("log.info"), "Trailing unrelated statement must be truncated:\n$processed")
    }

    @Test
    fun postProcessorSmartScopeCutsExtraSiblingMethodAfterOverride() {
        val (doc, caret) = docWithCursor(
            """
            public class GeoPoint {
                private final double lat;
                public GeoPoint(double lat) { this.lat = lat; }

                @Override§
            }
            """.trimIndent(),
        )
        val bCtx = BraceReconciler.analyzeCursorBraceContext(doc, caret)
        val plan = CompletionScopePlanner.plan(doc, caret, bCtx)
        assertTrue(plan.singleMemberBlock)

        val multiMethod = """
            public boolean equals(Object o) {
                    return o instanceof GeoPoint g && g.lat == lat;
                }

                @Override
                public int hashCode() {
                    return Double.hashCode(lat);
                }

                @Override
                public String toString() {
                    return String.valueOf(lat);
                }
        """.trimIndent()

        val processed = PostProcessor.postProcessCompletion(
            cleaned = PostProcessor.cleanCompletion(multiMethod, plan.multiLine),
            doc = doc,
            caretOffset = caret,
            options = PostProcessOptions(multiLine = plan.multiLine, replacePartialWord = false, scopePlan = plan),
            braceCtx = bCtx,
        )
        assertTrue(processed.startsWith("\n"), "Must keep leading newline after @Override:\n$processed")
        assertTrue(processed.contains("equals("), "First method must remain:\n$processed")
        assertFalse(processed.contains("hashCode"), "Second sibling method hashCode must be truncated:\n$processed")
        assertFalse(processed.contains("toString"), "Third sibling method toString must be truncated:\n$processed")
    }

    @Test
    fun streamScopeEarlyStopCutsJavaStatementAndSingleMemberOverSse() {
        val pool = Executors.newCachedThreadPool()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.executor = pool
        val queue = java.util.concurrent.ConcurrentLinkedQueue<(com.sun.net.httpserver.HttpExchange) -> Unit>()
        server.createContext("/") { ex ->
            val h = queue.poll()
            try {
                h?.invoke(ex)
            } catch (_: IOException) {
                // early-stop closes stream
            }
        }
        server.start()
        val baseUrl = "http://127.0.0.1:${server.address.port}"

        try {
            val transport = DeepSeekTransport()

            // Case A: Mid-method Java statement early-stops on balanced ';' without generating next lines
            val (midDoc, midCaret) = docWithCursor(
                """
                public class UserPrinter {
                    public void printName(User user) {
                        if (user == null) return;
                        String name = user.§
                    }
                }
                """.trimIndent(),
            )
            val midCtx = BraceReconciler.analyzeCursorBraceContext(midDoc, midCaret)
            val midPlan = CompletionScopePlanner.plan(midDoc, midCaret, midCtx)
            val holdMid = CountDownLatch(1)
            queue.add { ex ->
                ex.responseHeaders.set("Content-Type", "text/event-stream; charset=utf-8")
                ex.sendResponseHeaders(200, 0L)
                val out = ex.responseBody
                val chunks = listOf("getName()", ";", "\n        System.out.println(name);", "\n        return;")
                for (c in chunks) {
                    val payload = "data: " + MiniJson.toJson(mapOf("choices" to listOf(mapOf("text" to c)))) + "\n\n"
                    out.write(payload.toByteArray(StandardCharsets.UTF_8))
                    out.flush()
                    Thread.sleep(3L)
                }
                holdMid.await(2, TimeUnit.SECONDS)
                try { out.close() } catch (_: Throwable) {}
            }
            val midRes = transport.requestFIM(
                prompt = midDoc.text.substring(0, midCaret),
                suffix = midDoc.text.substring(midCaret),
                cfg = TransportConfig(
                    apiBase = "$baseUrl/beta/completions",
                    apiKey = "k",
                    model = "m",
                    maxTokens = midPlan.maxTokens,
                    multiLine = midPlan.multiLine,
                    scopePlan = midPlan,
                ),
                languageId = "java",
                braceCtx = midCtx,
            )
            holdMid.countDown()
            assertEquals("getName();", midRes)

            // Case B: @Override member early-stops right after first method + blank line instead of 2nd method
            val (ovrDoc, ovrCaret) = docWithCursor(
                """
                public class Point {
                    private final int x;
                    public Point(int x) { this.x = x; }
                    @Override§
                }
                """.trimIndent(),
            )
            val ovrCtx = BraceReconciler.analyzeCursorBraceContext(ovrDoc, ovrCaret)
            val ovrPlan = CompletionScopePlanner.plan(ovrDoc, ovrCaret, ovrCtx)
            val holdOvr = CountDownLatch(1)
            queue.add { ex ->
                ex.responseHeaders.set("Content-Type", "text/event-stream; charset=utf-8")
                ex.sendResponseHeaders(200, 0L)
                val out = ex.responseBody
                val chunks = listOf(
                    "\n    public String toString() {\n",
                    "        return \"Point(\" + x + \")\";\n",
                    "    }\n    \n",
                    "    @Override\n    public int hashCode() { return x; }",
                )
                for (c in chunks) {
                    val payload = "data: " + MiniJson.toJson(mapOf("choices" to listOf(mapOf("text" to c)))) + "\n\n"
                    out.write(payload.toByteArray(StandardCharsets.UTF_8))
                    out.flush()
                    Thread.sleep(3L)
                }
                holdOvr.await(2, TimeUnit.SECONDS)
                try { out.close() } catch (_: Throwable) {}
            }
            val ovrRes = transport.requestFIM(
                prompt = ovrDoc.text.substring(0, ovrCaret),
                suffix = ovrDoc.text.substring(ovrCaret),
                cfg = TransportConfig(
                    apiBase = "$baseUrl/beta/completions",
                    apiKey = "k",
                    model = "m",
                    maxTokens = ovrPlan.maxTokens,
                    multiLine = ovrPlan.multiLine,
                    scopePlan = ovrPlan,
                ),
                languageId = "java",
                braceCtx = ovrCtx,
            )
            holdOvr.countDown()
            assertNotNull(ovrRes)
            assertTrue(ovrRes!!.contains("toString()"), "Expected toString() in:\n$ovrRes")
            assertFalse(ovrRes.contains("hashCode"), "Stream must early-stop before hashCode:\n$ovrRes")
        } finally {
            server.stop(0)
            pool.shutdownNow()
        }
    }

    @Test
    fun unclosedInnerIfBraceNotCutPrematurelyByScopeStop() {
        val (doc, caret) = docWithCursor(
            """
            public class Guard {
                public void check(int v, int max) {
                    if (v > max) {
                        §
                }
            }
            """.trimIndent(),
        )
        val bCtx = BraceReconciler.analyzeCursorBraceContext(doc, caret)
        val plan = CompletionScopePlanner.plan(doc, caret, bCtx)
        assertEquals(CompletionGranularity.SINGLE_BLOCK, plan.granularity)
        assertEquals(1, bCtx.unclosedInnerBraces)

        // While inside unclosed inner `if`, stop check must NOT abort before closing `}`
        assertNull(
            CompletionScopePlanner.checkStreamScopeStop(
                accumulated = "throw new IllegalArgumentException(\"too large\");\n\n",
                normLang = "java",
                braceCtx = bCtx,
                plan = plan,
            ),
        )

        // Once closing `}` arrives and `\n\n` appears, it may cleanly stop
        val stopped = CompletionScopePlanner.checkStreamScopeStop(
            accumulated = "throw new IllegalArgumentException(\"too large\");\n        }\n\n",
            normLang = "java",
            braceCtx = bCtx,
            plan = plan,
        )
        assertNotNull(stopped)
        assertTrue(stopped!!.contains("}"))
    }
}
