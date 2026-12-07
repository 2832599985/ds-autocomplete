package com.dsautocomplete.unit

import com.dsautocomplete.completion.DsEditorActivityStartup
import com.dsautocomplete.completion.DsInlayTextPainter
import com.dsautocomplete.completion.DsNesService
import com.dsautocomplete.completion.DsSyntaxHighlighter
import com.dsautocomplete.completion.NesPhase
import com.dsautocomplete.completion.ProgressiveStreamHelper
import com.dsautocomplete.core.cache.AdaptiveDebounce
import com.dsautocomplete.core.cache.InFlightCompletionCoalescer
import com.dsautocomplete.core.cache.NegativeCompletionCache
import com.dsautocomplete.core.cache.NudgeRegenTracker
import com.dsautocomplete.core.cache.PrefixSlidingCache
import com.dsautocomplete.core.cache.RecentEditsTracker
import com.dsautocomplete.core.cache.RecentViewportsTracker
import com.dsautocomplete.core.context.CommentContextKind
import com.dsautocomplete.core.context.ContextOptions
import com.dsautocomplete.core.context.DsAutoImportResolver
import com.dsautocomplete.core.context.PolyglotContextEngine
import com.dsautocomplete.core.lexer.BraceReconciler
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.NeighborFileSnapshot
import com.dsautocomplete.core.model.PostProcessOptions
import com.dsautocomplete.core.postprocess.PostProcessor
import com.dsautocomplete.core.privacy.DsIgnoreFilter
import com.dsautocomplete.core.telemetry.DsSilenceGate
import com.dsautocomplete.core.telemetry.DsTelemetry
import com.dsautocomplete.core.transport.DeepSeekTransport
import com.dsautocomplete.core.transport.RequestChannel
import com.dsautocomplete.settings.DsSettingsState
import com.dsautocomplete.settings.PendingSuggestion
import com.intellij.codeInsight.inline.completion.elements.InlineCompletionGrayTextElement
import com.intellij.codeInsight.inline.completion.suggestion.InlineCompletionSingleSuggestion
import com.intellij.lang.annotation.HighlightSeverity
import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.awt.Color
import java.awt.Font
import java.awt.image.BufferedImage
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

class CursorParityFeaturesTest {

    @Test
    fun privacyAndIgnoreFilterBlocksSecretsLockfilesMinifiedAndGitignoreCursorignore() {
        val tempRoot = Files.createTempDirectory("ds-idea-ignore-test")
        try {
            Files.writeString(tempRoot.resolve(".gitignore"), "generated/**\n*.secret.kt\n!generated/keep.kt\n")
            Files.writeString(tempRoot.resolve(".cursorignore"), "internal-docs/\n")
            DsIgnoreFilter.clearCache()
            val base = tempRoot.toString()

            assertTrue(DsIgnoreFilter.isSensitiveOrIgnored(base, "$base/.env"))
            assertTrue(DsIgnoreFilter.isSensitiveOrIgnored(base, "$base/.env.production"))
            assertFalse(DsIgnoreFilter.isSensitiveOrIgnored(base, "$base/.env.example"))
            assertTrue(DsIgnoreFilter.isSensitiveOrIgnored(base, "$base/certs/server.pem"))
            assertTrue(DsIgnoreFilter.isSensitiveOrIgnored(base, "$base/package-lock.json"))
            assertTrue(DsIgnoreFilter.isSensitiveOrIgnored(base, "$base/static/vendor.min.js"))
            assertTrue(DsIgnoreFilter.isSensitiveOrIgnored(base, "$base/src/Auth.secret.kt"))
            assertTrue(DsIgnoreFilter.isSensitiveOrIgnored(base, "$base/generated/Proto.kt"))
            assertFalse(DsIgnoreFilter.isSensitiveOrIgnored(base, "$base/generated/keep.kt"))
            assertTrue(DsIgnoreFilter.isSensitiveOrIgnored(base, "$base/internal-docs/Plan.kt"))
            assertFalse(DsIgnoreFilter.isSensitiveOrIgnored(base, "$base/src/OrderService.kt"))

            // Minified single line (> 2000 chars) & Git merge conflict skip guards
            val minifiedDoc = DocumentSnapshot(
                uri = "file:///app.js",
                fileName = "app.js",
                text = "var a=1;".repeat(300),
                languageId = "javascript",
            )
            assertTrue(PolyglotContextEngine.shouldSkip(minifiedDoc, 20))

            val conflictDoc = DocumentSnapshot(
                uri = "file:///Main.kt",
                fileName = "Main.kt",
                text = "fun demo() {\n<<<<<<< HEAD\n    val x = \n=======\n    val x = 2\n>>>>>>> branch\n}\n",
                languageId = "kotlin",
            )
            val caretInConflict = conflictDoc.text.indexOf("val x = ") + 8
            assertTrue(PolyglotContextEngine.shouldSkip(conflictDoc, caretInConflict))
        } finally {
            DsIgnoreFilter.clearCache()
            tempRoot.toFile().deleteRecursively()
        }
    }

    @Test
    fun silenceGateEnforces12sEscAndUndoBlacklistTracksUndoneAfterAcceptAndScalesDebounce() {
        val telemetry = DsTelemetry()
        val gate = DsSilenceGate(telemetry)
        val t0 = 1_000_000L

        // Esc rejection blacklists exact (uri, line, linePrefix, suggestionText) for 12s
        gate.recordRejection("file:///A.kt", 10, "    return ", "a + b", reason = "escape", nowMs = t0)
        assertEquals(1L, telemetry.snapshot().rejected)
        assertTrue(gate.isBlacklisted("file:///A.kt", 10, "    return ", "a + b", nowMs = t0 + 5_000L))
        assertFalse(gate.isBlacklisted("file:///A.kt", 10, "    return ", "a + b", nowMs = t0 + 13_000L))

        // Second consecutive reject -> 1.5x debounce multiplier; third -> 2.0x
        gate.recordRejection("file:///A.kt", 11, "    val y = ", "compute()", reason = "escape", nowMs = t0 + 100L)
        assertEquals(1.5, gate.getDebounceMultiplier(nowMs = t0 + 200L))
        assertEquals(
            300L,
            AdaptiveDebounce.computeDelayMs(
                baseMs = 200L,
                lastKeystrokeGapMs = 400L,
                linePrefixBeforeCaret = "    val y",
                prevLinesBeforeCaret = emptyList(),
                silenceMultiplier = gate.getDebounceMultiplier(nowMs = t0 + 200L),
            ),
        )

        gate.recordRejection("file:///A.kt", 12, "    val z = ", "other()", reason = "escape", nowMs = t0 + 300L)
        assertEquals(2.0, gate.getDebounceMultiplier(nowMs = t0 + 400L))

        // Whitespace-only suggestion suppressed
        assertTrue(
            gate.shouldSuppressSuggestion(
                suggestionText = "   \n  ",
                lineBeforeCaret = "    ",
                lineAfterCaret = "",
                isExplicit = false,
                filterWhitespaceOnly = true,
                adaptiveGateEnabled = true,
            ),
        )
        assertEquals(1L, telemetry.snapshot().suppressedByGate)

        // Accepting resets backoff to 1.0x; Ctrl+Z Undo within 3s bumps undoneAfterAccept & blacklists!
        gate.recordAccepted("file:///A.kt", 15, "    val total = ", "price * qty", isPartial = false, nowMs = t0 + 1_000L)
        assertEquals(1.0, gate.getDebounceMultiplier(nowMs = t0 + 1_100L))
        assertEquals(1L, telemetry.snapshot().accepted)

        val reverted = gate.handleUndo("file:///A.kt", fallbackLine = 15, fallbackLinePrefix = "    val total = ", nowMs = t0 + 2_500L)
        assertTrue(reverted)
        assertEquals(1L, telemetry.snapshot().undoneAfterAccept)
        assertTrue(gate.isBlacklisted("file:///A.kt", 15, "    val total = ", "price * qty", nowMs = t0 + 3_000L))
    }

    @Test
    fun autoCloseDelimiterToleranceHitsFastCacheAndBacktick1bTailDedup() {
        val cache = PrefixSlidingCache(maxEntries = 10, ttlMs = 60_000L)
        val key = cache.cacheKey("console.log", "", "m1")
        cache.put(
            key = key,
            text = "(\"hello\")",
            model = "m1",
            uri = "file:///demo.ts",
            line = 2,
            linePrefix = "console.log",
            suffixHead = "",
        )

        // User types `(` and IDE auto-inserts `)` -> suffixHead becomes `")"`, linePrefix becomes `"console.log("`
        val hit = cache.getFastHit(
            model = "m1",
            uri = "file:///demo.ts",
            line = 2,
            linePrefix = "console.log(",
            suffixHead = ")",
        )
        assertNotNull(hit)
        assertEquals("\"hello\"", hit!!.text)

        // 1b backtick & paren tail dedup
        assertEquals(
            "world",
            PostProcessor.dedupInlineAutoCloseTail("world`", "const msg = `hello ", "`", "typescript"),
        )
        assertEquals(
            "item",
            PostProcessor.dedupInlineAutoCloseTail("item)", "process(", ")", "java"),
        )

        // replacePartialWord strips repeated leading partial identifier for IntelliJ caret-anchored inline elements
        // while keeping PostProcessor.postProcessCompletion contract intact, and flags true typo replacements!
        val partialDoc = DocumentSnapshot(
            uri = "file:///User.java",
            fileName = "User.java",
            text = "class User {\n    String s = userNa\n}\n",
            languageId = "java",
        )
        val caret = partialDoc.text.indexOf("userNa") + "userNa".length
        val rawPost = PostProcessor.postProcessCompletion(
            cleaned = "userName;",
            doc = partialDoc,
            caretOffset = caret,
            options = PostProcessOptions(multiLine = false, replacePartialWord = true),
        )
        assertEquals("userName;", rawPost)
        val (dedupedElementText, needsPrefixDelete) =
            com.dsautocomplete.completion.DsInlineCompletionProvider.reconcileReplacePartialWordForInlineElement(
                processed = rawPost,
                doc = partialDoc,
                caretOffset = caret,
                replacePartialWord = true,
            )
        assertEquals("me;", dedupedElementText)
        assertFalse(needsPrefixDelete)

        val (_, typoNeedsDelete) =
            com.dsautocomplete.completion.DsInlineCompletionProvider.reconcileReplacePartialWordForInlineElement(
                processed = "userName;",
                doc = DocumentSnapshot("file:///User.java", "User.java", "String s = usrNm", "java"),
                caretOffset = "String s = usrNm".length,
                replacePartialWord = true,
            )
        assertTrue(typoNeedsDelete)
    }

    @Test
    fun dualSlotCoalescerPreservesSpeculativePrefetchAcrossInteractiveChainedTab() {
        val coalescer = InFlightCompletionCoalescer(orphanGraceMs = 50L)
        val specCancelled = AtomicBoolean(false)
        val interCancelled = AtomicBoolean(false)

        val specReg = coalescer.register(
            model = "m1",
            uri = "file:///Service.kt",
            line = 11,
            linePrefix = "        ",
            suffixHead = "",
            speculative = true,
            cancelRequest = { specCancelled.set(true) },
        )
        val interReg = coalescer.register(
            model = "m1",
            uri = "file:///Service.kt",
            line = 10,
            linePrefix = "        val x = 1",
            suffixHead = "",
            speculative = false,
            cancelRequest = { interCancelled.set(true) },
        )

        assertFalse(specCancelled.get(), "Interactive slot on line 10 must NOT cancel speculative slot on line 11")
        assertFalse(interCancelled.get())

        val adoptedSpec = coalescer.tryAdopt("m1", "file:///Service.kt", 11, "        ret", "")
        assertNotNull(adoptedSpec, "Typing on line 11 must adopt the speculative slot")
        specReg.complete("return x")
        interReg.complete(null)
        assertEquals("return x", adoptedSpec!!.future.get(1, TimeUnit.SECONDS))
    }

    @Test
    fun suggestInCommentsClassificationDecouplesInlineCommentFromAfterComment() {
        val opts = ContextOptions(commentToCode = true, multiLine = true, suggestInComments = "prose")
        val inCmtDoc = DocumentSnapshot(
            uri = "file:///Order.java",
            fileName = "Order.java",
            text = "class Order {\n    // validate discount tier\n}\n",
            languageId = "java",
        )
        val inCmtOffset = inCmtDoc.text.indexOf("tier") + 4
        assertEquals(
            CommentContextKind.IN_COMMENT,
            PolyglotContextEngine.classifyCommentContext(inCmtDoc, inCmtOffset, opts),
        )
        // Backward compatibility: isCommentBlock remains true for direct unit callers
        assertTrue(PolyglotContextEngine.isCommentBlock(inCmtDoc, inCmtOffset, opts))

        val afterCmtDoc = DocumentSnapshot(
            uri = "file:///Order.java",
            fileName = "Order.java",
            text = "class Order {\n    // validate discount tier\n    \n}\n",
            languageId = "java",
        )
        val afterCmtOffset = afterCmtDoc.text.indexOf("\n    \n") + 5
        assertEquals(
            CommentContextKind.AFTER_COMMENT,
            PolyglotContextEngine.classifyCommentContext(afterCmtDoc, afterCmtOffset, opts),
        )
    }

    @Test
    fun fineGrainedSplitNextAcceptWordSplitsCamelCaseAcronymsAndPunctuation() {
        assertEquals("compute" to "Total(a, b)", DsConstants.splitNextAcceptWord("computeTotal(a, b)"))
        assertEquals("Total" to "(a, b)", DsConstants.splitNextAcceptWord("Total(a, b)"))
        assertEquals("(" to "a, b)", DsConstants.splitNextAcceptWord("(a, b)"))
        assertEquals("HTTP" to "Client.get()", DsConstants.splitNextAcceptWord("HTTPClient.get()"))
        assertEquals("result_value " to "+ 1", DsConstants.splitNextAcceptWord("result_value + 1"))
        assertEquals("计算总和" to "(items)", DsConstants.splitNextAcceptWord("计算总和(items)"))
    }

    @Test
    fun structuredUnifiedDiffsDiagnosticsViewportsAndOptionalScrubbedEnvInjectIntoFim() {
        val tracker = RecentEditsTracker()
        val now = 2_000_000L
        tracker.recordStructuredEdit(
            uri = "file:///User.ts",
            fileName = "User.ts",
            line = 3,
            oldText = "userId: string",
            newText = "accountId: string",
            isDelete = false,
            source = "user",
            nowMs = now,
        )
        tracker.recordStructuredEdit(
            uri = "file:///User.ts",
            fileName = "User.ts",
            line = 8,
            oldText = "legacyFlag: boolean",
            newText = "",
            isDelete = true,
            source = "ai_transform",
            nowMs = now + 10L,
        )

        val crossHist = tracker.formatCrossFileDiffHistories(nowMs = now + 50L)
        assertTrue(crossHist.contains("- userId: string") && crossHist.contains("+ accountId: string"))
        assertTrue(crossHist.contains("[AI修改]") && crossHist.contains("- legacyFlag: boolean"))

        val viewports = RecentViewportsTracker()
        viewports.recordViewport(
            uri = "file:///Types.ts",
            fileName = "Types.ts",
            languageId = "typescript",
            startLine = 0,
            endLine = 4,
            snippetText = "export interface OrderDTO {\n  accountId: string;\n  totalCents: number;\n}",
            nowMs = now,
        )
        val vpStr = viewports.formatRecentViewports("file:///Consumer.ts", "typescript", 5, nowMs = now + 20L)
        assertTrue(vpStr.contains("最近浏览 (Types.ts:1-5)") && vpStr.contains("OrderDTO"))

        val scrubbed = DsIgnoreFilter.scrubSecrets(
            "apiKey='sk-abcdefghijklmnopqrstuvwxyz123456' token=ghp_1234567890abcdefghijklmnopqrstuv aws=AKIAIOSFODNN7EXAMPLE",
        )
        assertFalse(scrubbed.contains("sk-abcdefghijklmnopqrstuvwxyz123456"))
        assertFalse(scrubbed.contains("ghp_1234567890abcdefghijklmnopqrstuv"))
        assertFalse(scrubbed.contains("AKIAIOSFODNN7EXAMPLE"))
        assertTrue(scrubbed.contains("[REDACTED_SECRET]"))

        val consumerDoc = DocumentSnapshot(
            uri = "file:///Consumer.ts",
            fileName = "Consumer.ts",
            text = "export function load(o: OrderDTO) {\n  return o.\n}\n",
            languageId = "typescript",
        )
        val caret = consumerDoc.text.indexOf("o.") + 2
        val fim = PolyglotContextEngine.buildFIM(
            doc = consumerDoc,
            caretOffset = caret,
            recentEdits = tracker.getAllRecent(now + 50L),
            diagnosticsContext = "// 诊断:\n//   第2行 [ERROR] Property expected.\n",
            recentViewportsContext = vpStr,
            optionalEnvContext = "// Git变更摘要: modified: User.ts\n",
        )
        assertTrue(fim.prompt.contains("accountId: string"))
        assertTrue(fim.prompt.contains("最近浏览 (Types.ts:1-5)"))
        assertTrue(fim.prompt.contains("Property expected."))
        assertTrue(fim.prompt.contains("Git变更摘要: modified: User.ts"))
    }

    @Test
    fun deterministicTabToImportResolvesJavaKotlinTsMergeAndPythonWithoutHallucinations() {
        // 1) TypeScript named export merged into existing `import { parseCents } from './money';`
        val tsNeighbor = NeighborFileSnapshot(
            uri = "file:///workspace/src/money.ts",
            fileName = "money.ts",
            languageId = "typescript",
            text = "export function formatCurrency(c: number) { return ''; }\nexport function parseCents(s: string) { return 0; }\n",
        )
        val tsDoc = DocumentSnapshot(
            uri = "file:///workspace/src/checkout.ts",
            fileName = "checkout.ts",
            text = "import { parseCents } from './money';\n\nexport function run(v: number) {\n  return \n}\n",
            languageId = "typescript",
        )
        val tsSpec = DsAutoImportResolver.resolve(tsDoc, "formatCurrency(v);", listOf(tsNeighbor))
        assertNotNull(tsSpec)
        assertTrue(tsSpec!!.isMergeReplacement)
        assertTrue(tsSpec.insertText.contains("parseCents, formatCurrency"))

        // 2) Java class resolved from open neighbor or PSI class FQN lookup
        val javaDoc = DocumentSnapshot(
            uri = "file:///workspace/OrderService.java",
            fileName = "OrderService.java",
            text = "package com.acme.service;\n\npublic class OrderService {\n}\n",
            languageId = "java",
        )
        val javaSpec = DsAutoImportResolver.resolve(
            doc = javaDoc,
            newCode = "new MoneyFormatter()",
            neighbors = emptyList(),
            psiClassFqnLookup = { sym -> if (sym == "MoneyFormatter") "com.acme.util.MoneyFormatter" else null },
        )
        assertNotNull(javaSpec)
        assertTrue(javaSpec!!.insertText.contains("import com.acme.util.MoneyFormatter;"))

        // 3) Python symbol resolved from open module
        val pyNeighbor = NeighborFileSnapshot(
            uri = "file:///workspace/validators.py",
            fileName = "validators.py",
            languageId = "python",
            text = "def ensure_positive(val):\n    return val > 0\n",
        )
        val pyDoc = DocumentSnapshot(
            uri = "file:///workspace/app.py",
            fileName = "app.py",
            text = "import os\n\ndef handle(x):\n    return \n",
            languageId = "python",
        )
        val pySpec = DsAutoImportResolver.resolve(pyDoc, "ensure_positive(x)", listOf(pyNeighbor))
        assertNotNull(pySpec)
        assertEquals("from validators import ensure_positive\n", pySpec!!.insertText)
    }

    @Test
    fun nes4StateInitialPhaseZetaProtocolAndIsolated3ChannelDualTrackRouting() {
        // 4-state phase transitions
        assertEquals(NesPhase.READY_TO_APPLY, DsNesService.computeInitialPhase(isCrossFile = false, caretLine = 10, targetLine = 13))
        assertEquals(NesPhase.READY_TO_JUMP, DsNesService.computeInitialPhase(isCrossFile = false, caretLine = 10, targetLine = 25))
        assertEquals(NesPhase.READY_TO_CROSS_FILE, DsNesService.computeInitialPhase(isCrossFile = true, caretLine = 10, targetLine = 11))

        // Zeta `<|editable_region_start|>` prompt builder & parser
        val bundle = DeepSeekTransport.buildAutoNesPrompts(
            fileName = "User.kt",
            documentText = "data class User(\n    val accountId: String,\n)",
            caretLine = 1,
            diffHistories = "- val userId: String\n+ val accountId: String",
            promptFormat = "zeta",
        )
        assertTrue(bundle.userMsg.contains("<|editable_region_start|>") && bundle.userMsg.contains("<|user_cursor_is_here|>"))
        val zetaParsed = DeepSeekTransport.parseAutoNesResponse(
            "<|editable_region_start|>\ndata class User(\n    val accountId: String,\n    val active: Boolean = true,\n)\n<|editable_region_end|>",
            bundle.editableRegionOld,
        )
        assertNotNull(zetaParsed)
        assertTrue(zetaParsed!!.newText.contains("val active: Boolean = true"))

        // Dual-track settings config resolution
        val st = DsSettingsState().apply {
            model = "deepseek-v4.1-flash"
            apiBase = "https://api.deepseek.com/beta/completions"
            nesModel = "zeta-edit-7b"
            nesApiBase = "http://127.0.0.1:18080/v1"
        }
        val nesCfg = st.toNesTransportConfig(apiKey = "nes-secret")
        assertEquals("zeta-edit-7b", nesCfg.model)
        assertEquals("http://127.0.0.1:18080/v1", nesCfg.apiBase)
        assertEquals("nes-secret", nesCfg.apiKey)

        // 3-channel isolation: RequestChannel.NES supersede never aborts RequestChannel.COMMAND!
        val cmdEntered = CountDownLatch(1)
        val allowCmdFinish = CountDownLatch(1)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val pool = Executors.newCachedThreadPool()
        server.executor = pool
        server.createContext("/v1/chat/completions") { exchange ->
            val reqBody = String(exchange.requestBody.readAllBytes(), StandardCharsets.UTF_8)
            exchange.responseHeaders.add("Content-Type", "text/event-stream; charset=utf-8")
            exchange.sendResponseHeaders(200, 0)
            exchange.responseBody.use { os ->
                if (reqBody.contains("SLOW_COMMAND")) {
                    cmdEntered.countDown()
                    allowCmdFinish.await(3, TimeUnit.SECONDS)
                    os.write("data: {\"choices\":[{\"delta\":{\"content\":\"CMD_OK\"}}]}\n\n".toByteArray())
                } else {
                    os.write("data: {\"choices\":[{\"delta\":{\"content\":\"{\\\"old\\\":\\\"a\\\",\\\"new\\\":\\\"b\\\"}\"}}]}\n\n".toByteArray())
                }
                os.write("data: [DONE]\n\n".toByteArray())
                os.flush()
            }
        }
        server.start()
        try {
            val port = server.address.port
            val transport = DeepSeekTransport()
            val cfg = st.toTransportConfig("k1").copy(apiBase = "http://127.0.0.1:$port/v1")

            val cmdFuture = pool.submit<String?> {
                transport.requestChat("sys", "SLOW_COMMAND", cfg, channel = RequestChannel.COMMAND)
            }
            assertTrue(cmdEntered.await(2, TimeUnit.SECONDS))

            // Concurrent NES request & NES channel supersede must leave COMMAND completely unharmed!
            val nesRes = transport.requestChat("sys", "NES_FAST", cfg, channel = RequestChannel.NES, jsonMode = true)
            transport.supersedeChannel(RequestChannel.NES)
            allowCmdFinish.countDown()

            assertNotNull(nesRes)
            assertEquals("CMD_OK", cmdFuture.get(3, TimeUnit.SECONDS))
        } finally {
            server.stop(0)
            pool.shutdownNow()
        }
    }

    @Test
    fun settingsToggleLanguageDisabledAndSyntaxHighlighterColorBlend() {
        val state = DsSettingsState()
        assertFalse(state.isLanguageDisabled("python"))
        assertTrue(state.toggleLanguageDisabled("python"))
        assertTrue(state.isLanguageDisabled("python"))
        assertFalse(state.toggleLanguageDisabled("py"))
        assertFalse(state.isLanguageDisabled("python"))

        val blended = DsSyntaxHighlighter.blendColor(Color(200, 100, 50), Color(30, 30, 30), 0.5)
        assertEquals(115, blended.red)
        assertEquals(65, blended.green)
        assertEquals(40, blended.blue)
    }

    @Test
    fun monorepoNestedGitignoreBusinessPackagesAndMarkdownSetextConflictImmunity() {
        val tempRoot = Files.createTempDirectory("ds-idea-monorepo-test")
        try {
            val pkgDir = tempRoot.resolve("packages/billing")
            Files.createDirectories(pkgDir.resolve("src"))
            Files.createDirectories(pkgDir.resolve("local-cache"))
            Files.writeString(tempRoot.resolve(".gitignore"), "*.log\n")
            Files.writeString(pkgDir.resolve(".gitignore"), "local-cache/\n*.gen.kt\n!important.gen.kt\n")
            DsIgnoreFilter.clearCache()
            val base = tempRoot.toString()

            // Nested package .gitignore rules + !negation work hierarchically
            assertTrue(DsIgnoreFilter.isSensitiveOrIgnored(base, "$base/packages/billing/local-cache/Dump.kt"))
            assertTrue(DsIgnoreFilter.isSensitiveOrIgnored(base, "$base/packages/billing/src/Schema.gen.kt"))
            assertFalse(DsIgnoreFilter.isSensitiveOrIgnored(base, "$base/packages/billing/src/important.gen.kt"))

            // Legitimate business packages (`vendor`, `target`, `out`) and source files (`secret_manager.py`, `api-key.service.tsx`) are NOT falsely blocked
            assertFalse(DsIgnoreFilter.isSensitiveOrIgnored(base, "$base/src/main/java/com/shop/vendor/VendorService.java"))
            assertFalse(DsIgnoreFilter.isSensitiveOrIgnored(base, "$base/src/main/kotlin/com/compiler/target/JvmTarget.kt"))
            assertFalse(DsIgnoreFilter.isSensitiveOrIgnored(base, "$base/src/app/out/page.tsx"))
            assertFalse(DsIgnoreFilter.isSensitiveOrIgnored(base, "$base/src/secret_manager.py"))
            assertFalse(DsIgnoreFilter.isSensitiveOrIgnored(base, "$base/src/api-key.service.tsx"))

            // Unambiguous dot/tool dirs & explicit *.secret.* / secret data files remain blocked
            assertTrue(DsIgnoreFilter.isSensitiveOrIgnored(base, "$base/node_modules/pkg/index.js"))
            assertTrue(DsIgnoreFilter.isSensitiveOrIgnored(base, "$base/.ssh/config"))
            assertTrue(DsIgnoreFilter.isSensitiveOrIgnored(base, "$base/config/api_key.json"))
            assertTrue(DsIgnoreFilter.isSensitiveOrIgnored(base, "$base/src/auth.secret.tsx"))

            // Markdown Setext `=======` headings without `<<<<<<<` and `>>>>>>>` must NOT falsely trigger Git conflict skip
            val mdDoc = DocumentSnapshot(
                uri = "file:///README.md",
                fileName = "README.md",
                text = "Title One\n=======\n\nHello world \n\nTitle Two\n=======\n",
                languageId = "markdown",
            )
            assertFalse(PolyglotContextEngine.shouldSkip(mdDoc, mdDoc.text.indexOf("world ") + 6))
        } finally {
            DsIgnoreFilter.clearCache()
            tempRoot.toFile().deleteRecursively()
        }
    }

    @Test
    fun autoImportSkipsLocalDeclarationsAndAtomicallyMergesOverlappingZetaNesEdits() {
        val tsNeighbor = NeighborFileSnapshot(
            uri = "file:///workspace/src/money.ts",
            fileName = "money.ts",
            languageId = "typescript",
            text = "export function formatCurrency(c: number) { return ''; }\nexport function parseCents(s: string) { return 0; }\n",
        )
        val tsDoc = DocumentSnapshot(
            uri = "file:///workspace/src/checkout.ts",
            fileName = "checkout.ts",
            text = "import { parseCents } from './money';\nexport function run(v: string) {\n  return parseCents(v);\n}\n",
            languageId = "typescript",
        )

        // 1) Local declaration with colliding name must NOT trigger false auto-import
        assertNull(
            DsAutoImportResolver.resolve(
                tsDoc,
                "const formatCurrency = (n: number) => String(n);",
                listOf(tsNeighbor),
            ),
        )

        // 2) Overlapping Zeta top-of-file NES span `[0, doc.length)` + line-0 named-import merge splices cleanly
        val newZetaRegion =
            "import { parseCents } from './money';\nexport function run(v: string) {\n  return formatCurrency(parseCents(v));\n}\n"
        val spec = DsAutoImportResolver.resolve(tsDoc, newZetaRegion, listOf(tsNeighbor))
        assertNotNull(spec)
        val merged = DsAutoImportResolver.mergeOverlappingImportIntoReplacement(
            docText = tsDoc.normalizedText,
            delStart = 0,
            delEnd = tsDoc.normalizedText.length,
            replacementText = newZetaRegion,
            imp = spec!!,
        )
        assertTrue(merged.contains("import { parseCents, formatCurrency } from './money';"), "Expected merged import in:\n$merged")
        assertTrue(merged.contains("return formatCurrency(parseCents(v));"))
    }

    @Test
    fun multiProjectWindowEditorResolutionAndCaretDiagnosticLineProximity() {
        data class StubEditor(val id: String, val docId: String, val disposed: Boolean = false)
        data class StubProject(val name: String, val disposed: Boolean, val selectedEditor: StubEditor?)

        val projDisposed = StubProject("closed-proj", disposed = true, selectedEditor = StubEditor("ed0", "docB"))
        val projWindow1 = StubProject("window-1", disposed = false, selectedEditor = StubEditor("ed1", "docA"))
        val projWindow2 = StubProject("window-2", disposed = false, selectedEditor = StubEditor("ed2", "docB"))

        // Previously `openProjects.firstOrNull { !it.isDisposed }` stopped at window-1 ("docA") and missed window-2 ("docB")!
        val matched = DsEditorActivityStartup.findMatchingSelectedEditor(
            openProjects = listOf(projDisposed, projWindow1, projWindow2),
            isProjectDisposed = { it.disposed },
            selectedEditorOf = { it.selectedEditor },
            isEditorMatchingDocument = { !it.disposed && it.docId == "docB" },
        )
        assertNotNull(matched)
        assertEquals("ed2", matched!!.id)

        val noMatch = DsEditorActivityStartup.findMatchingSelectedEditor(
            openProjects = listOf(projDisposed, projWindow1, projWindow2),
            isProjectDisposed = { it.disposed },
            selectedEditorOf = { it.selectedEditor },
            isEditorMatchingDocument = { !it.disposed && it.docId == "docC" },
        )
        assertNull(noMatch)

        // Caret diagnostic proximity (+-1 line for ERROR & WARNING; ignores INFORMATION; errorsOnly=true rejects WARNING)
        val errVal = HighlightSeverity.ERROR.myVal
        val warnVal = HighlightSeverity.WARNING.myVal
        val infoVal = HighlightSeverity.INFORMATION.myVal

        assertTrue(
            DsNesService.isCaretNearDiagnosticSpan(
                caretLine = 10,
                startLine = 10,
                endLine = 10,
                radiusLines = 1,
                severityVal = errVal,
                minSeverityVal = warnVal,
            ),
        )
        assertTrue(
            DsNesService.isCaretNearDiagnosticSpan(
                caretLine = 9,
                startLine = 10,
                endLine = 11,
                radiusLines = 1,
                severityVal = warnVal,
                minSeverityVal = warnVal,
            ),
        )
        assertTrue(
            DsNesService.isCaretNearDiagnosticSpan(
                caretLine = 12,
                startLine = 10,
                endLine = 11,
                radiusLines = 1,
                severityVal = errVal,
                minSeverityVal = warnVal,
            ),
        )
        assertFalse(
            DsNesService.isCaretNearDiagnosticSpan(
                caretLine = 8,
                startLine = 10,
                endLine = 11,
                radiusLines = 1,
                severityVal = errVal,
                minSeverityVal = warnVal,
            ),
        )
        assertFalse(
            DsNesService.isCaretNearDiagnosticSpan(
                caretLine = 10,
                startLine = 10,
                endLine = 10,
                radiusLines = 1,
                severityVal = infoVal,
                minSeverityVal = warnVal,
            ),
        )
        assertFalse(
            DsNesService.isCaretNearDiagnosticSpan(
                caretLine = 10,
                startLine = 10,
                endLine = 10,
                radiusLines = 1,
                severityVal = warnVal,
                minSeverityVal = errVal,
            ),
        )
    }

    @Test
    fun progressiveStreamEmitDeliversFirstLineAtTtftAndAppendsReconciledMultiLineTail() {
        val docText = "public class Calculator {\n    public int doublePositive(int amount) {\n        \n    }\n}\n"
        val caretOffset = docText.indexOf("        \n") + 8
        val snap = DocumentSnapshot(
            uri = "file:///Calculator.java",
            fileName = "Calculator.java",
            text = docText,
            languageId = "java",
        )
        val braceCtx = BraceReconciler.analyzeCursorBraceContext(snap, caretOffset)
        val postOpts = PostProcessOptions(multiLine = true, replacePartialWord = false)

        val firstChunkObserved = CountDownLatch(1)
        val releaseTailChunks = CountDownLatch(1)
        val earlyFirstLineRef = AtomicReference<String?>(null)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val pool = Executors.newCachedThreadPool()
        server.executor = pool
        server.createContext("/beta/completions") { exchange ->
            exchange.requestBody.readAllBytes()
            exchange.responseHeaders.add("Content-Type", "text/event-stream; charset=utf-8")
            exchange.sendResponseHeaders(200, 0)
            exchange.responseBody.use { os ->
                // Chunk 1: complete first line + '\n' arrives at TTFT
                os.write("data: {\"choices\":[{\"text\":\"if (amount > 0) {\\n\"}]}\n\n".toByteArray())
                os.flush()
                // Block until client confirms progressive first-line preview was extracted BEFORE tail arrives!
                releaseTailChunks.await(3, TimeUnit.SECONDS)
                os.write("data: {\"choices\":[{\"text\":\"            return amount * 2;\\n        }\\n        return 0;\"}]}\n\n".toByteArray())
                os.write("data: [DONE]\n\n".toByteArray())
                os.flush()
            }
        }
        server.start()
        try {
            val port = server.address.port
            val st = DsSettingsState().apply {
                apiBase = "http://127.0.0.1:$port/beta/completions"
            }
            val transport = DeepSeekTransport()
            val cfg = st.toTransportConfig("test-key").copy(multiLine = true, maxTokens = 160)

            val firstLineFuture = CompletableFuture<String?>()
            val fullResultFuture = CompletableFuture<String?>()
            val firstDecided = AtomicBoolean(false)

            pool.execute {
                val raw = transport.evaluateFIM(
                    prompt = docText.substring(0, caretOffset),
                    suffix = docText.substring(caretOffset),
                    cfg = cfg,
                    languageId = "java",
                    braceCtx = braceCtx,
                    supersedePrevious = false,
                    onStreamChunk = { acc ->
                        if (!firstDecided.get() &&
                            ProgressiveStreamHelper.hasCompleteFirstCodeLine(acc) &&
                            firstDecided.compareAndSet(false, true)
                        ) {
                            val preview = ProgressiveStreamHelper.extractFirstLinePreview(
                                rawAccumulated = acc,
                                snapshot = snap,
                                caretOffset = caretOffset,
                                curLineText = "        ",
                                beforeOnLine = "        ",
                                afterOnLine = "",
                                braceCtx = braceCtx,
                                postProcessOpts = postOpts,
                            )
                            earlyFirstLineRef.set(preview)
                            firstLineFuture.complete(preview)
                            firstChunkObserved.countDown()
                        }
                    },
                )
                val fullProcessed = PostProcessor.postProcessCompletion(
                    cleaned = PostProcessor.cleanCompletion(raw, true),
                    doc = snap,
                    caretOffset = caretOffset,
                    options = postOpts,
                    braceCtx = braceCtx,
                )
                fullResultFuture.complete(fullProcessed)
            }

            // Prove first line is ready at TTFT BEFORE tail chunks are even released by the SSE server!
            assertTrue(firstChunkObserved.await(2, TimeUnit.SECONDS), "First line must be extracted at TTFT before stream completes")
            assertEquals("if (amount > 0) {", earlyFirstLineRef.get())

            // Drive InlineCompletionSingleSuggestion.build progressive coroutine flow end-to-end
            val suggestion = InlineCompletionSingleSuggestion.build {
                val first = firstLineFuture.get(2, TimeUnit.SECONDS)
                assertNotNull(first)
                emit(InlineCompletionGrayTextElement(first!!))
                // Now allow server to stream lines 2..4
                releaseTailChunks.countDown()
                val full = fullResultFuture.get(3, TimeUnit.SECONDS)
                val rec = ProgressiveStreamHelper.reconcileAfterFullStream(first, full)
                assertFalse(rec.fellBackToFirstLine)
                assertNotNull(rec.tailToEmit)
                emit(InlineCompletionGrayTextElement(rec.tailToEmit!!))
            }

            val emittedElements = runBlocking {
                suggestion.getVariant().elements.toList()
            }
            assertEquals(2, emittedElements.size, "Expected 1st progressive element at TTFT + 2nd reconciled tail element")
            assertEquals("if (amount > 0) {", emittedElements[0].text)
            assertTrue(emittedElements[1].text.startsWith("\n"))
            assertEquals(fullResultFuture.get(1, TimeUnit.SECONDS), emittedElements.joinToString("") { it.text })
        } finally {
            releaseTailChunks.countDown()
            server.stop(0)
            pool.shutdownNow()
        }

        // Leading-newline / right-after-'{' multi-line stream: chunk 1 is bare "\n" (not yet complete code line), chunk 2 completes line 1
        val afterBraceDoc = DocumentSnapshot(
            uri = "file:///Adder.java",
            fileName = "Adder.java",
            text = "class Adder {\n    int add(int a, int b) {\n    }\n}\n",
            languageId = "java",
        )
        val braceCaret = afterBraceDoc.text.indexOf("int b) {") + "int b) {".length
        val afterBraceCtx = BraceReconciler.analyzeCursorBraceContext(afterBraceDoc, braceCaret)
        assertFalse(ProgressiveStreamHelper.hasCompleteFirstCodeLine("\n   "))
        assertTrue(ProgressiveStreamHelper.hasCompleteFirstCodeLine("\n        int sum = a + b;\n"))
        val afterBraceFirst = ProgressiveStreamHelper.extractFirstLinePreview(
            rawAccumulated = "int sum = a + b;\n",
            snapshot = afterBraceDoc,
            caretOffset = braceCaret,
            curLineText = "    int add(int a, int b) {",
            beforeOnLine = "    int add(int a, int b) {",
            afterOnLine = "",
            braceCtx = afterBraceCtx,
            postProcessOpts = postOpts,
        )
        assertEquals("\n        int sum = a + b;", afterBraceFirst)
    }

    @Test
    fun progressiveStreamEmitSafetyFallbackOnModifiedFirstLineAndGuardConditions() {
        val defaultSettings = DsSettingsState()
        assertTrue(defaultSettings.progressiveStreamEmit, "progressiveStreamEmit must default to true")

        val docText = "class Demo {\n    void run() {\n        \n    }\n}\n"
        val caret = docText.indexOf("        \n") + 8
        val snap = DocumentSnapshot("file:///Demo.java", "Demo.java", docText, "java")
        val bCtx = BraceReconciler.analyzeCursorBraceContext(snap, caret)
        val baseOpts = PostProcessOptions(multiLine = true, replacePartialWord = false)

        // 1) Guard: disabled progressiveStreamEmit, replacePartialWord=true, non-empty afterOnLine, or unclosed '(' on line 0 -> null
        assertNull(
            ProgressiveStreamHelper.extractFirstLinePreview(
                rawAccumulated = "int x = 1;\n",
                snapshot = snap,
                caretOffset = caret,
                curLineText = "        ",
                beforeOnLine = "        ",
                afterOnLine = "",
                braceCtx = bCtx,
                postProcessOpts = baseOpts,
                progressiveEnabled = false,
            ),
        )
        assertNull(
            ProgressiveStreamHelper.extractFirstLinePreview(
                rawAccumulated = "int x = 1;\n",
                snapshot = snap,
                caretOffset = caret,
                curLineText = "        ",
                beforeOnLine = "        ",
                afterOnLine = "",
                braceCtx = bCtx,
                postProcessOpts = baseOpts.copy(replacePartialWord = true),
            ),
        )
        assertNull(
            ProgressiveStreamHelper.extractFirstLinePreview(
                rawAccumulated = "int x = 1;\n",
                snapshot = snap,
                caretOffset = caret,
                curLineText = "        )",
                beforeOnLine = "        ",
                afterOnLine = ")",
                braceCtx = bCtx,
                postProcessOpts = baseOpts,
            ),
        )
        assertNull(
            ProgressiveStreamHelper.extractFirstLinePreview(
                rawAccumulated = "callWithUnclosedParen(\n",
                snapshot = snap,
                caretOffset = caret,
                curLineText = "        ",
                beforeOnLine = "        ",
                afterOnLine = "",
                braceCtx = bCtx,
                postProcessOpts = baseOpts,
            ),
        )

        // 2) Safety fallback: if full multi-line post-processing rewrote line 0, keep legal first line without garbled tail
        val fallback = ProgressiveStreamHelper.reconcileAfterFullStream(
            emittedFirstLine = "int count = items.size();",
            fullProcessedText = "final int count = items.size();\nreturn count;",
        )
        assertTrue(fallback.fellBackToFirstLine)
        assertNull(fallback.tailToEmit)
        assertEquals("int count = items.size();", fallback.effectiveVisibleText)
        assertEquals("final int count = items.size();\nreturn count;", fallback.textToCache)
    }

    @Test
    fun inlineSessionDisplayingGuardAndMultiWindowFocusedProjectIsolation() {
        // 1) An allocated-but-empty InlineCompletionSession (pre-debounce / awaiting HTTP) must NOT block Auto-NES!
        assertFalse(
            DsNesService.isInlineSessionCurrentlyDisplaying(
                hasSession = false,
                isContextDisposed = false,
                isCurrentlyDisplaying = false,
            ),
        )
        assertFalse(
            DsNesService.isInlineSessionCurrentlyDisplaying(
                hasSession = true,
                isContextDisposed = false,
                isCurrentlyDisplaying = false,
            ),
            "IN_PROGRESS_EMPTY session with zero rendered elements must not suppress Auto-NES",
        )
        assertFalse(
            DsNesService.isInlineSessionCurrentlyDisplaying(
                hasSession = true,
                isContextDisposed = true,
                isCurrentlyDisplaying = true,
            ),
        )
        assertTrue(
            DsNesService.isInlineSessionCurrentlyDisplaying(
                hasSession = true,
                isContextDisposed = false,
                isCurrentlyDisplaying = true,
            ),
        )

        // 2) Multi-project window focus isolation: unfocused Window #1 must yield when Window #2 owns focus
        data class StubEditor(val id: String, val docId: String, val disposed: Boolean = false)
        data class StubProject(val name: String, val disposed: Boolean, val selectedEditor: StubEditor?)

        val window1 = StubProject("window-1", disposed = false, selectedEditor = StubEditor("ed-win1", "sharedDoc"))
        val window2 = StubProject("window-2", disposed = false, selectedEditor = StubEditor("ed-win2", "sharedDoc"))
        val closedWindow = StubProject("closed", disposed = true, selectedEditor = null)

        assertTrue(
            DsEditorActivityStartup.isProjectOvershadowedByFocusedProject(
                targetProject = window1,
                lastFocusedProject = window2,
                isProjectDisposed = { it.disposed },
            ),
            "Unfocused Window #1 must be overshadowed while Window #2 is focused",
        )
        assertFalse(
            DsEditorActivityStartup.isProjectOvershadowedByFocusedProject(
                targetProject = window2,
                lastFocusedProject = window2,
                isProjectDisposed = { it.disposed },
            ),
        )
        assertFalse(
            DsEditorActivityStartup.isProjectOvershadowedByFocusedProject(
                targetProject = window1,
                lastFocusedProject = closedWindow,
                isProjectDisposed = { it.disposed },
            ),
        )

        // When both project windows have the same shared document open, preferredProject (focused Window #2) wins!
        val matchedShared = DsEditorActivityStartup.findMatchingSelectedEditor(
            openProjects = listOf(window1, window2),
            isProjectDisposed = { it.disposed },
            selectedEditorOf = { it.selectedEditor },
            isEditorMatchingDocument = { !it.disposed && it.docId == "sharedDoc" },
            preferredProject = window2,
        )
        assertNotNull(matchedShared)
        assertEquals("ed-win2", matchedShared!!.id)
    }

    @Test
    fun progressiveStreamTailPendingReconciliationCoversShrinkConsumeAllEscapeAndDivergence() {
        val uri = "file:///Calculator.java"
        val first = "if (amount > 0) {"
        val tail = "\n            return amount * 2;\n        }"

        // 1) Untouched first line (0 chars typed during stream)
        val untouched = ProgressiveStreamHelper.reconcilePendingAfterStreamTail(
            uri = uri,
            firstEmitted = first,
            tail = tail,
            curPending = PendingSuggestion(uri, anchorOffset = 50, text = first, line = 2, linePrefix = "        "),
            initialCaretOffset = 50,
            liveCaretOffset = 50,
            typedSinceInitialCaret = "",
            liveLine = 2,
            liveLinePrefix = "        ",
        )
        assertTrue(untouched.shouldEmitTail)
        assertEquals(first + tail, untouched.updatedPending!!.text)
        assertEquals(50, untouched.updatedPending.anchorOffset)

        // 2) Mid-stream shrink-on-type ("if (" typed -> remaining "amount > 0) {")
        val shrunk = ProgressiveStreamHelper.reconcilePendingAfterStreamTail(
            uri = uri,
            firstEmitted = first,
            tail = tail,
            curPending = PendingSuggestion(
                uri,
                anchorOffset = 54,
                text = "amount > 0) {",
                line = 2,
                linePrefix = "        if (",
            ),
            initialCaretOffset = 50,
            liveCaretOffset = 54,
            typedSinceInitialCaret = "if (",
            liveLine = 2,
            liveLinePrefix = "        if (",
        )
        assertTrue(shrunk.shouldEmitTail)
        assertEquals("amount > 0) {$tail", shrunk.updatedPending!!.text)
        assertEquals(54, shrunk.updatedPending.anchorOffset)

        // 3) User typed 100% of firstEmitted right before tail arrived (onDocumentChange cleared curPending to null)
        val consumedAllFirst = ProgressiveStreamHelper.reconcilePendingAfterStreamTail(
            uri = uri,
            firstEmitted = first,
            tail = tail,
            curPending = null,
            initialCaretOffset = 50,
            liveCaretOffset = 50 + first.length,
            typedSinceInitialCaret = first,
            liveLine = 2,
            liveLinePrefix = "        $first",
        )
        assertTrue(consumedAllFirst.shouldEmitTail)
        assertEquals(tail, consumedAllFirst.updatedPending!!.text)
        assertEquals(50 + first.length, consumedAllFirst.updatedPending.anchorOffset)

        // 4) User pressed Esc mid-stream (curPending cleared to null while liveCaretOffset == initialCaretOffset) -> MUST NOT resurrect!
        val escaped = ProgressiveStreamHelper.reconcilePendingAfterStreamTail(
            uri = uri,
            firstEmitted = first,
            tail = tail,
            curPending = null,
            initialCaretOffset = 50,
            liveCaretOffset = 50,
            typedSinceInitialCaret = "",
            liveLine = 2,
            liveLinePrefix = "        ",
        )
        assertFalse(escaped.shouldEmitTail, "Esc-dismissed progressive stream must never resurrect PendingSuggestion or emit tail")
        assertNull(escaped.updatedPending)

        // 5) Diverged document edit or disposed session -> MUST NOT emit tail
        val diverged = ProgressiveStreamHelper.reconcilePendingAfterStreamTail(
            uri = uri,
            firstEmitted = first,
            tail = tail,
            curPending = PendingSuggestion(uri, anchorOffset = 50, text = first, line = 2, linePrefix = "        "),
            initialCaretOffset = 50,
            liveCaretOffset = 53,
            typedSinceInitialCaret = "whi",
            liveLine = 2,
            liveLinePrefix = "        whi",
        )
        assertFalse(diverged.shouldEmitTail)
        assertNull(diverged.updatedPending)
    }

    @Test
    fun inlayTextPainterResolvesCjkFallbackRunsAndDrawsWithoutMissingGlyphs() {
        val latinOnlyFont = object : Font(Font.MONOSPACED, Font.PLAIN, 13) {
            override fun canDisplay(codePoint: Int): Boolean = codePoint < 0x80 && super.canDisplay(codePoint)
        }
        val cjkSamples = listOf('采', '纳', '取', '消', '确', '认', '删', '除', '，', '·')
        for (ch in cjkSamples) {
            val resolved = DsInlayTextPainter.resolveDisplayableFallbackFont(ch.code, latinOnlyFont)
            assertTrue(resolved.canDisplay(ch.code), "Fallback font must display '$ch' (U+${ch.code.toString(16)})")
        }

        val labels = listOf(
            "  [Tab 确认删除 · Esc 取消] (删除无用的 javax.xml.crypto.Data 导入，避免与业务类 Data 冲突)",
            "  + TestClass1 testClass1 = new TestClass1();  [Tab 采纳 · Esc 取消]",
        )
        val img = BufferedImage(1200, 64, BufferedImage.TYPE_INT_ARGB)
        val g = img.createGraphics()
        try {
            for (label in labels) {
                val runs = DsInlayTextPainter.splitFontRuns(label, latinOnlyFont) { cp ->
                    DsInlayTextPainter.resolveDisplayableFallbackFont(cp, latinOnlyFont)
                }
                assertEquals(label, runs.joinToString("") { it.text })
                assertTrue(runs.any { it.font === latinOnlyFont }, "Expected primary font runs for ASCII segments")
                assertTrue(runs.any { it.font !== latinOnlyFont }, "Expected fallback font runs for CJK segments")
                assertTrue(runs.none { it.text.isBlank() }, "Spaces should coalesce into adjacent runs: $runs")

                var curX = 8
                for (run in runs) {
                    val cp = run.text.codePointAt(0)
                    if (!Character.isWhitespace(cp)) {
                        assertTrue(run.font.canDisplay(cp), "Run font must display '${run.text}'")
                    }
                    g.font = run.font
                    g.drawString(run.text, curX, 32)
                    curX += g.getFontMetrics(run.font).stringWidth(run.text)
                }
                assertTrue(curX > 8, "Measured rendered width must be positive")
            }
        } finally {
            g.dispose()
        }
    }

    @Test
    fun prefixSlidingCacheAndNegativeCacheInvalidateAtPositionPreservesOtherLines() {
        val cache = PrefixSlidingCache()
        val negCache = NegativeCompletionCache()
        val uri = "file:///src/Demo.java"
        val model = "deepseek-chat"

        // Target line 10: sliding ancestor ("  return "), exact ("  return foo"), and longer ("  return fooBar")
        cache.put(
            key = "k-ancestor",
            text = "fooOld();",
            model = model,
            uri = uri,
            line = 10,
            linePrefix = "  return ",
            suffixHead = "\n}",
        )
        cache.put(
            key = "k-exact",
            text = "Bar();",
            model = model,
            uri = uri,
            line = 10,
            linePrefix = "  return foo",
            suffixHead = "\n}",
        )
        cache.put(
            key = "k-longer",
            text = "Baz();",
            model = model,
            uri = uri,
            line = 10,
            linePrefix = "  return fooBar",
            suffixHead = "\n}",
        )
        // Target line 10 non-matching sibling branch ("  return other") & unrelated line 20 must survive
        cache.put(
            key = "k-sibling",
            text = "Value();",
            model = model,
            uri = uri,
            line = 10,
            linePrefix = "  return other",
            suffixHead = "\n}",
        )
        cache.put(
            key = "k-other-line",
            text = "100;",
            model = model,
            uri = uri,
            line = 20,
            linePrefix = "int x = ",
            suffixHead = "\n}",
        )

        negCache.record(model = model, uri = uri, line = 10, linePrefix = "  return foo", suffixHead = "\n}", reason = "empty")
        negCache.record(model = model, uri = uri, line = 20, linePrefix = "int x = ", suffixHead = "\n}", reason = "empty")

        val removed = cache.invalidateAtPosition(uri = uri, line = 10, linePrefix = "  return foo")
        val negRemoved = negCache.invalidateAtPosition(uri = uri, line = 10, linePrefix = "  return foo")
        assertEquals(3, removed, "Must invalidate exact, longer, and matching sliding ancestor on line 10")
        assertEquals(1, negRemoved, "Must invalidate matching negative cache entry on line 10")

        assertNull(cache.getFastHit(model, uri, 10, "  return foo", "\n}"))
        assertNull(cache.getExact("k-ancestor"))
        assertNull(cache.getExact("k-exact"))
        assertNull(cache.getExact("k-longer"))
        assertEquals("Value();", cache.getExact("k-sibling"))
        assertEquals("100;", cache.getExact("k-other-line"))
        assertNull(negCache.getReason(model, uri, 10, "  return foo", "\n}"))
        assertEquals("empty", negCache.getReason(model, uri, 20, "int x = ", "\n}"))
    }

    @Test
    fun nudgeRegenTrackerSpaceBackspaceDetectionTtlAndRepeatNudge() {
        var fakeNow = 10_000L
        val tracker = NudgeRegenTracker(nowProvider = { fakeNow })
        val uri = "file:///src/Order.java"
        val origPrefix = "  return "

        tracker.recordShown(uri = uri, line = 5, linePrefix = origPrefix, text = "firstSuggestion();")
        assertTrue(tracker.matchesLastShown(uri, 5, origPrefix))

        // Insert whitespace -> candidate armed
        assertTrue(tracker.onWhitespaceInsert(uri, line = 5, origPrefix = origPrefix, insertedWs = " "))
        // Even if completion momentarily renders at `origPrefix + " "`, candidate for `origPrefix` stays intact
        tracker.recordShown(uri = uri, line = 5, linePrefix = "$origPrefix ", text = "wsSuggestion();")

        // Backspace back to `origPrefix` within TTL -> arms nudge, one-shot consume works
        fakeNow += 500L
        assertTrue(tracker.onDelete(uri, line = 5, postDeleteLinePrefix = origPrefix, deletedText = " "))
        assertTrue(tracker.hasActiveNudge(uri, 5, origPrefix))
        assertTrue(tracker.consumeNudge(uri, 5, origPrefix))
        assertFalse(tracker.consumeNudge(uri, 5, origPrefix), "Nudge must be one-shot")

        // Repeat nudge after new suggestion shown at same site
        tracker.recordShown(uri = uri, line = 5, linePrefix = origPrefix, text = "secondSuggestion();")
        assertTrue(tracker.onWhitespaceInsert(uri, 5, origPrefix, " "))
        assertTrue(tracker.onDelete(uri, 5, origPrefix, " "))
        assertTrue(tracker.consumeNudge(uri, 5, origPrefix))

        // Expired candidate (> 4000ms) must NOT arm nudge
        tracker.recordShown(uri = uri, line = 5, linePrefix = origPrefix, text = "thirdSuggestion();")
        assertTrue(tracker.onWhitespaceInsert(uri, 5, origPrefix, "\t"))
        fakeNow += NudgeRegenTracker.NUDGE_CANDIDATE_TTL_MS + 100L
        assertFalse(tracker.onDelete(uri, 5, origPrefix, "\t"))
        assertFalse(tracker.hasActiveNudge(uri, 5, origPrefix))

        // Non-whitespace insert & normal edit clear candidate/nudge
        assertFalse(tracker.onWhitespaceInsert(uri, 5, origPrefix, "a"))
        assertTrue(tracker.onWhitespaceInsert(uri, 5, origPrefix, " "))
        tracker.onNormalEdit(uri)
        assertFalse(tracker.onDelete(uri, 5, origPrefix, " "))
    }

    @Test
    fun cacheEnabledSettingDefaultsAndToggleAndBoostedTemperature() {
        val state = DsSettingsState()
        assertTrue(state.cacheEnabled, "cacheEnabled must default to true")
        state.cacheEnabled = false
        assertFalse(state.cacheEnabled)

        val defaultBoost = maxOf(state.temperature.toDouble(), NudgeRegenTracker.NUDGE_REGEN_MIN_TEMPERATURE)
        assertEquals(0.4, defaultBoost, 1e-6)

        state.temperature = 0.7f
        val preservedHighTemp = maxOf(state.temperature.toDouble(), NudgeRegenTracker.NUDGE_REGEN_MIN_TEMPERATURE)
        assertEquals(0.7, preservedHighTemp, 1e-6)
    }
}
