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

    @Test
    fun typeContainerAndSwitchHeaderRejectFalsePositivesAndSupportMultiline() {
        val falsePositiveCases = listOf(
            Triple("class A {\n    void f() {\n        if (x.getClass() == Foo.class) {\n            §\n        }\n    }\n}", "A.java", "java"),
            Triple("class A {\n    fun f(x: Any) {\n        if (x::class == String::class) {\n            §\n        }\n    }\n}", "A.kt", "kotlin"),
            Triple("class A {\n    void f(User record) {\n        if (record != null) {\n            §\n        }\n    }\n}", "A.java", "java"),
            Triple("fn f(mod_v: i32) {\n    if x % mod == 0 {\n        §\n    }\n}", "a.rs", "rust"),
            Triple("fn f(mod: &str) {\n    §\n}", "a.rs", "rust"),
            Triple("class A {\n    void f(Object object) {\n        synchronized (object) {\n            §\n        }\n    }\n}", "A.java", "java"),
            Triple("function render() {\n    const props = { class: \"btn\",§ };\n}", "a.ts", "typescript"),
            Triple("class A {\n    void f(boolean ok) {\n        if (ok) { // object check\n            §\n        }\n    }\n}", "A.java", "java"),
            Triple("class Foo { void bar() { § } }", "Foo.java", "java"),
            Triple("fun f(when: Int?) {\n    if (when != null) {\n        §\n    }\n}", "a.kt", "kotlin"),
            Triple("fn f(match: i32) {\n    if (match > 0) {\n        §\n    }\n}", "a.rs", "rust"),
        )
        for ((src, fname, lang) in falsePositiveCases) {
            val (doc, caret) = docWithCursor(src, fname, lang)
            val plan = CompletionScopePlanner.plan(doc, caret)
            assertFalse(
                plan.singleMemberBlock,
                "False positive singleMemberBlock for $fname:\n$src",
            )
        }

        // Multi-line (>3 lines) class header must still be detected as member container
        val (multiDoc, multiCaret) = docWithCursor(
            """
            @Deprecated
            public class MultiLineService
                extends BaseService<String>
                implements InterfaceA,
                           InterfaceB,
                           InterfaceC {
                §
            }
            """.trimIndent(),
            "MultiLineService.java",
            "java",
        )
        val multiPlan = CompletionScopePlanner.plan(multiDoc, multiCaret)
        assertEquals(CompletionGranularity.SINGLE_BLOCK, multiPlan.granularity)
        assertTrue(multiPlan.singleMemberBlock)
    }

    @Test
    fun isAnnotationOrMemberSigHandlesDirectivesFieldsCallsAndLocalAnnotations() {
        val directiveAndCallCases = listOf(
            Triple("import java.util.§", "A.java", "java"),
            Triple("package com.acme.§", "A.java", "java"),
            Triple("from typing import §", "a.py", "python"),
            Triple("use std::collections::§", "a.rs", "rust"),
            Triple("using System.Text.§", "A.cs", "csharp"),
            Triple("#include <vec§", "a.cpp", "cpp"),
            Triple("class A {\n    private final List<String> §\n}", "A.java", "java"),
            Triple("class A {\n    val items: List<§\n}", "A.kt", "kotlin"),
            Triple("print(x.§", "a.py", "python"),
            Triple("console.log(§", "a.ts", "typescript"),
            Triple("class A {\n    void f() {\n        @SuppressWarnings(\"all\")§\n    }\n}", "A.java", "java"),
            Triple("class A {\n    /* unfinished comment §\n}", "A.java", "java"),
            Triple("class A {\n    * doc bullet §\n}", "A.java", "java"),
            Triple("\"\"\"docstring §", "a.py", "python"),
        )
        for ((src, fname, lang) in directiveAndCallCases) {
            val (doc, caret) = docWithCursor(src, fname, lang)
            val plan = CompletionScopePlanner.plan(doc, caret)
            assertFalse(
                plan.singleMemberBlock,
                "Expected non-SINGLE_BLOCK for $fname:\n$src",
            )
        }

        val (methodSigDoc, methodSigCaret) = docWithCursor(
            "public class Svc {\n    public String findById(§\n}",
            "Svc.java",
            "java",
        )
        val methodPlan = CompletionScopePlanner.plan(methodSigDoc, methodSigCaret)
        assertEquals(CompletionGranularity.SINGLE_BLOCK, methodPlan.granularity)
        assertTrue(methodPlan.singleMemberBlock)
    }

    @Test
    fun lineModeTightensBlankAndMemberLinesAndAllowsTwoLinesOnlyForContinuations() {
        val (blankMethodDoc, blankMethodCaret) = docWithCursor(
            "class A {\n    void f() {\n        §\n    }\n}",
            "A.java",
            "java",
        )
        val blankMethodPlan = CompletionScopePlanner.plan(blankMethodDoc, blankMethodCaret, mode = CompletionLengthMode.LINE)
        assertFalse(blankMethodPlan.multiLine)
        assertEquals(1, blankMethodPlan.maxNonEmptyLines)
        assertEquals(1, blankMethodPlan.maxStatements)
        assertFalse(blankMethodPlan.singleMemberBlock)

        val (memberDoc, memberCaret) = docWithCursor(
            "class A {\n    §\n}",
            "A.java",
            "java",
        )
        val memberPlan = CompletionScopePlanner.plan(memberDoc, memberCaret, mode = CompletionLengthMode.LINE)
        assertFalse(memberPlan.multiLine)
        assertEquals(1, memberPlan.maxNonEmptyLines)
        assertEquals(1, memberPlan.maxStatements)
        assertFalse(memberPlan.singleMemberBlock)

        val (contDoc, contCaret) = docWithCursor(
            "class A {\n    void f(List<String> xs) {\n        xs.§\n    }\n}",
            "A.java",
            "java",
        )
        val contPlan = CompletionScopePlanner.plan(contDoc, contCaret, mode = CompletionLengthMode.LINE)
        assertTrue(contPlan.multiLine)
        assertEquals(2, contPlan.maxNonEmptyLines)
        assertEquals(1, contPlan.maxStatements)
        assertFalse(contPlan.singleMemberBlock)
    }

    @Test
    fun streamAndPostProcessCuttingFixesAcrossCommentsForHeadersAndPython() {
        // 1. Batched "a();\nb();" in inline mode cuts at first statement in checkStreamScopeStop
        val (inlineDoc, inlineCaret) = docWithCursor(
            "class A {\n    void f() {\n        int y = §\n    }\n}",
            "A.java",
            "java",
        )
        val inlineCtx = BraceReconciler.analyzeCursorBraceContext(inlineDoc, inlineCaret)
        val inlinePlan = CompletionScopePlanner.plan(inlineDoc, inlineCaret, inlineCtx)
        assertEquals(
            "a();",
            CompletionScopePlanner.checkStreamScopeStop("a();\nb();", "java", inlineCtx, inlinePlan),
        )

        // 2. For-header across prefix+stream does NOT prematurely fast-stop at ';'
        val (forDoc, forCaret) = docWithCursor(
            "class A {\n    void f(int n) {\n        for (int i = 0; §\n    }\n}",
            "A.java",
            "java",
        )
        val forCtx = BraceReconciler.analyzeCursorBraceContext(forDoc, forCaret)
        val forPlan = CompletionScopePlanner.plan(forDoc, forCaret, forCtx)
        assertNull(CompletionScopePlanner.checkStreamScopeStop("i < n;", "java", forCtx, forPlan))

        // 3. DOUBLE_BLANK_LINE_END does NOT abort on comment/annotation-only buffer
        val (ovrDoc, ovrCaret) = docWithCursor("class A {\n    §\n}", "A.java", "java")
        val ovrCtx = BraceReconciler.analyzeCursorBraceContext(ovrDoc, ovrCaret)
        val ovrPlan = CompletionScopePlanner.plan(ovrDoc, ovrCaret, ovrCtx)
        assertNull(CompletionScopePlanner.checkStreamScopeStop("@Override\n\n", "java", ovrCtx, ovrPlan))

        // 4. Multi-line JSDoc does NOT count ' */' as completed statement, and '// note' cuts cleanly
        val (tsDoc, tsCaret) = docWithCursor(
            "export class Api {\n  §\n}",
            "api.ts",
            "typescript",
        )
        val tsCtx = BraceReconciler.analyzeCursorBraceContext(tsDoc, tsCaret)
        val tsPlan = CompletionScopePlanner.plan(tsDoc, tsCaret, tsCtx)
        val tsTrimmed = CompletionScopePlanner.trimPostProcessedToScope(
            "/**\n * Compute sum.\n */\n  add(a: number, b: number): number {\n    return a + b;\n  }\n  // next method\n  sub(a: number, b: number): number {\n    return a - b;\n  }",
            tsDoc,
            tsCaret,
            tsCtx,
            tsPlan,
        )
        assertTrue(tsTrimmed.contains("add("), tsTrimmed)
        assertFalse(tsTrimmed.contains("sub("), tsTrimmed)

        // 5. Incomplete expression followed by // comment does NOT cut at comment
        val (tsMidDoc, tsMidCaret) = docWithCursor(
            "function f(a: number, b: number) {\n  const x = a + 1;\n  §\n}",
            "f.ts",
            "typescript",
        )
        val tsMidCtx = BraceReconciler.analyzeCursorBraceContext(tsMidDoc, tsMidCaret)
        val tsMidPlan = CompletionScopePlanner.plan(tsMidDoc, tsMidCaret, tsMidCtx)
        val incompleteCommentTrimmed = CompletionScopePlanner.trimPostProcessedToScope(
            "const y = a +\n  // adjust\n  b;\n  return x + y;",
            tsMidDoc,
            tsMidCaret,
            tsMidCtx,
            tsMidPlan,
        )
        assertTrue(incompleteCommentTrimmed.contains("b;"), incompleteCommentTrimmed)

        // 6. Python docstring in empty def keeps SINGLE_BLOCK; Python singleMemberBlock cuts second def; SQL is not indent-suite
        val (pyEmptyDoc, pyEmptyCaret) = docWithCursor(
            "def solve(x: int) -> int:\n    \"\"\"\n    Docstring.\n    \"\"\"\n    §\n",
            "solve.py",
            "python",
        )
        val pyEmptyPlan = CompletionScopePlanner.plan(pyEmptyDoc, pyEmptyCaret)
        assertEquals(CompletionGranularity.SINGLE_BLOCK, pyEmptyPlan.granularity)

        val (pyClassDoc, pyClassCaret) = docWithCursor(
            "class Calc:\n    @staticmethod\n    §\n",
            "calc.py",
            "python",
        )
        val pyClassCtx = BraceReconciler.analyzeCursorBraceContext(pyClassDoc, pyClassCaret)
        val pyClassPlan = CompletionScopePlanner.plan(pyClassDoc, pyClassCaret, pyClassCtx)
        assertTrue(pyClassPlan.singleMemberBlock)
        val pyCut = CompletionScopePlanner.trimPostProcessedToScope(
            "def add(a: int, b: int) -> int:\n        return a + b\n\n    @staticmethod\n    def sub(a: int, b: int) -> int:\n        return a - b",
            pyClassDoc,
            pyClassCaret,
            pyClassCtx,
            pyClassPlan,
        )
        assertTrue(pyCut.contains("def add("), pyCut)
        assertFalse(pyCut.contains("def sub("), pyCut)

        val (sqlDoc, sqlCaret) = docWithCursor("SELECT id\nFROM users\n§", "q.sql", "sql")
        val sqlPlan = CompletionScopePlanner.plan(sqlDoc, sqlCaret)
        assertFalse(sqlPlan.singleMemberBlock)
    }

    @Test
    fun duplicateMainProtectionGuardsSiblingClassesAcrossModesAndHonorsEscapeHatches() {
        val template = """
            import java.util.ArrayList;

            public class ArrayListDemo2 {
                public static void main(String[] args) {
                    ArrayList<String> list = new ArrayList<>();
                    list.add("a");
                }
            }

            class mod2 {
                §
            }
        """.trimIndent()

        // 1. Blank line inside sibling class mod2 across SMART, BLOCK, direct-call, LINE, and multiLineEnabled=false
        val (blankDoc, blankCaret) = docWithCursor(template, "ArrayListDemo2.java", "java")
        val smartBlankPlan = CompletionScopePlanner.plan(blankDoc, blankCaret)
        assertTrue(smartBlankPlan.suppressDuplicateMain)
        assertTrue(smartBlankPlan.promptScopeHint.contains("do NOT generate another main()"), smartBlankPlan.promptScopeHint)

        val blockPlan = CompletionScopePlanner.plan(blankDoc, blankCaret, mode = CompletionLengthMode.BLOCK)
        assertTrue(blockPlan.suppressDuplicateMain)
        assertTrue(blockPlan.promptScopeHint.contains("do NOT generate another main()"), blockPlan.promptScopeHint)

        val directPlan = CompletionScopePlanner.plan(blankDoc, blankCaret, isDirectCall = true)
        assertTrue(directPlan.suppressDuplicateMain)
        assertTrue(directPlan.promptScopeHint.contains("do NOT generate another main()"), directPlan.promptScopeHint)

        val linePlan = CompletionScopePlanner.plan(blankDoc, blankCaret, mode = CompletionLengthMode.LINE)
        assertTrue(linePlan.suppressDuplicateMain)
        assertTrue(linePlan.promptScopeHint.contains("do NOT generate another main()"), linePlan.promptScopeHint)

        val singleLineSettingPlan = CompletionScopePlanner.plan(blankDoc, blankCaret, multiLineEnabled = false)
        assertTrue(singleLineSettingPlan.suppressDuplicateMain)
        assertTrue(singleLineSettingPlan.promptScopeHint.contains("do NOT generate another main()"), singleLineSettingPlan.promptScopeHint)

        // 2. Partial modifier / prefix inside mod2 ("public ", "p", "private ") still suppresses duplicate main
        for (prefix in listOf("public §", "p§", "private §")) {
            val (prefDoc, prefCaret) = docWithCursor(template.replace("    §", "    $prefix"), "ArrayListDemo2.java", "java")
            val prefPlan = CompletionScopePlanner.plan(prefDoc, prefCaret)
            assertTrue(prefPlan.suppressDuplicateMain, "Expected suppressDuplicateMain=true for prefix '$prefix'")
        }

        // 3. Explicit intent escape hatches in prefix or nearby comments allow main()
        val escapePrefixes = listOf(
            "void ma§",
            "public static void m§",
            "main§",
            "psvm§",
            "// main\n    §",
            "// 添加主方法\n\n    §",
            "/* 程序入口 */\n    §",
        )
        for (esc in escapePrefixes) {
            val (escDoc, escCaret) = docWithCursor(template.replace("    §", "    $esc"), "ArrayListDemo2.java", "java")
            val escPlan = CompletionScopePlanner.plan(escDoc, escCaret)
            assertFalse(escPlan.suppressDuplicateMain, "Expected escape hatch for '$esc'")
        }

        // 4. Inside main() method body -> false
        val (insideBodyDoc, insideBodyCaret) = docWithCursor(
            """
            public class ArrayListDemo2 {
                public static void main(String[] args) {
                    §
                }
            }
            """.trimIndent(),
            "ArrayListDemo2.java",
            "java",
        )
        assertFalse(CompletionScopePlanner.plan(insideBodyDoc, insideBodyCaret).suppressDuplicateMain)

        // 5. File with NO main() or main only inside comments/text blocks -> false
        val (noMainDoc, noMainCaret) = docWithCursor(
            """
            public class ArrayListDemo2 {
                /*
                 * public static void main(String[] args) {}
                 */
                String doc = ""${'"'}
                    public static void main(String[] args) {}
                    ""${'"'};
            }
            class mod2 {
                §
            }
            """.trimIndent(),
            "ArrayListDemo2.java",
            "java",
        )
        assertFalse(CompletionScopePlanner.plan(noMainDoc, noMainCaret).suppressDuplicateMain)
    }

    @Test
    fun containsEntryPointMainDeclDetectsPolyglotEntryPointsAndIgnoresComments() {
        // Java (static variants + Java 21 instance main)
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("public static void main(String[] args) {}", "java"))
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("static public final synchronized void main(String... args) {", "java"))
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("void main() {}", "java"))
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("void main(String[] args) {}", "java"))
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("void main(String... args) {}", "java"))
        assertFalse(CompletionScopePlanner.containsEntryPointMainDecl("// public static void main(String[] args) {}", "java"))
        assertFalse(CompletionScopePlanner.containsEntryPointMainDecl("/* void main() {} */", "java"))
        assertFalse(CompletionScopePlanner.containsEntryPointMainDecl("public void mainHelper() {}", "java"))
        assertFalse(CompletionScopePlanner.containsEntryPointMainDecl("void main(int count) {}", "java"))

        // Kotlin
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("fun main() {}", "kotlin"))
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("private suspend fun main(args: Array<String>) {}", "kotlin"))
        assertFalse(CompletionScopePlanner.containsEntryPointMainDecl("fun mainLoop() {}", "kotlin"))

        // C#
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("public static void Main(string[] args) {}", "csharp"))
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("static async Task<int> Main() {", "csharp"))
        assertFalse(CompletionScopePlanner.containsEntryPointMainDecl("public void Main() {}", "csharp"))

        // Go
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("func main() {", "go"))
        assertFalse(CompletionScopePlanner.containsEntryPointMainDecl("func (s *App) main() {", "go"))

        // Rust
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("pub async fn main() {", "rust"))
        assertFalse(CompletionScopePlanner.containsEntryPointMainDecl("fn main_worker() {}", "rust"))

        // C / C++
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("int main(int argc, char** argv) {", "cpp"))
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("void main() {", "c"))

        // Python
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("if __name__ == '__main__':\n    run()", "python"))
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("if __name__ == \"__main__\":\n    run()", "python"))
        assertFalse(CompletionScopePlanner.containsEntryPointMainDecl("def main():\n    pass", "python"))
        assertFalse(CompletionScopePlanner.containsEntryPointMainDecl("# if __name__ == '__main__':", "python"))
        assertFalse(CompletionScopePlanner.containsEntryPointMainDecl("\"\"\"\nif __name__ == '__main__':\n\"\"\"", "python"))
    }

    @Test
    fun polyglotContainsEntryPointMainDeclAcrossAllEightLanguagesAndMultiSegmentLines() {
        // 8 ENTRY_POINT_MAIN_LANGS positive + negative cases
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("public static void main(String[] args) {}", "java"))
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("public final void main() {}", "java"))
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("class A { int x = 1; public static void main(String[] args) {} }", "java"))
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("void helper() {} public static void main(String[] args) {}", "java"))
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("} public static void main(String[] args)", "java"))
        assertFalse(CompletionScopePlanner.containsEntryPointMainDecl("void main(int count) {}", "java"))
        assertFalse(CompletionScopePlanner.containsEntryPointMainDecl("/* public static void main(String[] args) {} */", "java"))

        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("fun main(args: Array<String>) {}", "kotlin"))
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("suspend fun main() {}", "kotlin"))
        assertFalse(CompletionScopePlanner.containsEntryPointMainDecl("\"\"\"\nfun main() {}\n\"\"\"", "kotlin"))

        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("public static async Task<int> Main(string[] args) {}", "csharp"))
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("protected static void Main(string[] args) {}", "csharp"))
        assertFalse(CompletionScopePlanner.containsEntryPointMainDecl("public void Main() {}", "csharp"))

        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("func main() {}", "go"))
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("package main; func main() {}", "go"))
        assertFalse(CompletionScopePlanner.containsEntryPointMainDecl("func (s *Srv) main() {}", "go"))

        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("pub async fn main() {}", "rust"))
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("fn foo<'a>() {} fn main() {}", "rust"))
        assertFalse(CompletionScopePlanner.containsEntryPointMainDecl("let s = r#\"fn main() {}\"#;", "rust"))

        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("int main(void) { return 0; }", "c"))
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("int main(int argc, char** argv) { return 0; }", "cpp"))
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("int x = 1'000; int main() {}", "cpp"))
        assertFalse(CompletionScopePlanner.containsEntryPointMainDecl("const char* s = R\"(int main() {})\";", "cpp"))

        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("if __name__ == \"__main__\":\n    pass", "python"))
        assertTrue(CompletionScopePlanner.containsEntryPointMainDecl("if (__name__ == '__main__'):\n    pass", "python"))
        assertFalse(CompletionScopePlanner.containsEntryPointMainDecl("\"\"\"\nif __name__ == \"__main__\":\n\"\"\"", "python"))
    }

    @Test
    fun detectSuppressDuplicateMainHandlesWholeFileLargeFileInsideMainAndBlankLineCommentEscapes() {
        val siblingTemplate: (List<String>) -> String = { modLines ->
            (listOf(
                "import java.util.List;",
                "",
                "public class EntryHost {",
                "    public static void main(String[] args) {",
                "        System.out.println(args.length);",
                "    }",
                "}",
                "",
                "class SiblingWorker {",
            ) + modLines + listOf("}", "")).joinToString("\n")
        }

        // 1. Whole-file sibling class triggers suppressDuplicateMain across SMART / LINE / BLOCK / single-line
        val (sibDoc, sibCaret) = docWithCursor(siblingTemplate(listOf("    §")), "EntryHost.java", "java")
        for (mode in listOf(CompletionLengthMode.SMART, CompletionLengthMode.LINE, CompletionLengthMode.BLOCK)) {
            val plan = CompletionScopePlanner.plan(sibDoc, sibCaret, mode = mode)
            assertTrue(plan.suppressDuplicateMain, "Expected suppressDuplicateMain=true in mode=$mode")
            assertTrue(plan.promptScopeHint.contains("already defines a main() entry point"), plan.promptScopeHint)
        }
        val singlePlan = CompletionScopePlanner.plan(sibDoc, sibCaret, multiLineEnabled = false)
        assertTrue(singlePlan.suppressDuplicateMain)
        assertTrue(singlePlan.promptScopeHint.contains("already defines a main() entry point"))

        // 2. Large-file (>12k chars) still scans full text and suppresses duplicate main
        val padding = (1..450).joinToString("\n") { i -> "    private int field$i = $i;" }
        val (largeDoc, largeCaret) = docWithCursor(
            """
            public class LargeEntry {
                public static void main(String[] args) {
                    System.out.println("ok");
                }
            }
            class LargeSibling {
            $padding
                §
            }
            """.trimIndent(),
            "LargeEntry.java",
            "java",
        )
        assertTrue(largeDoc.text.length > 12000)
        assertTrue(CompletionScopePlanner.plan(largeDoc, largeCaret).suppressDuplicateMain)

        // 3. Inside existing main() scope -> false
        val (insideMainDoc, insideMainCaret) = docWithCursor(
            """
            public class EntryHost {
                public static void main(String[] args) {
                    System.out.println("start");
                    §
                }
            }
            """.trimIndent(),
            "EntryHost.java",
            "java",
        )
        assertFalse(CompletionScopePlanner.plan(insideMainDoc, insideMainCaret).suppressDuplicateMain)

        // 4. 0..3 blank lines between comment mentioning main and cursor allow main; 4+ blank lines suppress
        val (zeroBlankDoc, zeroBlankCaret) = docWithCursor(
            siblingTemplate(listOf("    // 添加 main 方法", "    §")),
            "EntryHost.java",
            "java",
        )
        assertFalse(CompletionScopePlanner.plan(zeroBlankDoc, zeroBlankCaret).suppressDuplicateMain)

        val (threeBlankDoc, threeBlankCaret) = docWithCursor(
            siblingTemplate(listOf("    // 添加 main 方法", "", "", "", "    §")),
            "EntryHost.java",
            "java",
        )
        assertFalse(
            CompletionScopePlanner.plan(threeBlankDoc, threeBlankCaret).suppressDuplicateMain,
            "3 blank lines between comment and cursor must still allow main",
        )

        val (fourBlankDoc, fourBlankCaret) = docWithCursor(
            siblingTemplate(listOf("    // 添加 main 方法", "", "", "", "", "    §")),
            "EntryHost.java",
            "java",
        )
        assertTrue(
            CompletionScopePlanner.plan(fourBlankDoc, fourBlankCaret).suppressDuplicateMain,
            "4+ blank lines between comment and cursor must disconnect and suppress duplicate main",
        )

        // 5. >3-line Javadoc mentioning main above @JvmStatic in Kotlin still escapes suppression
        val (ktDoc, ktCaret) = docWithCursor(
            """
            object PrimaryApp {
                @JvmStatic
                fun main(args: Array<String>) {
                    println("primary")
                }
            }

            object SecondaryApp {
                /**
                 * Creates a dedicated main entry point for SecondaryApp.
                 * Line 2 of doc comment.
                 * Line 3 of doc comment.
                 * Line 4 of doc comment.
                 */
                @JvmStatic
                §
            }
            """.trimIndent(),
            "Apps.kt",
            "kotlin",
        )
        assertFalse(
            CompletionScopePlanner.plan(ktDoc, ktCaret).suppressDuplicateMain,
            ">3-line Javadoc mentioning main above @JvmStatic must allow main",
        )
    }
}
