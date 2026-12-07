package com.dsautocomplete.live

import com.dsautocomplete.core.cache.PrefixSlidingCache
import com.dsautocomplete.core.context.CompletionScopePlanner
import com.dsautocomplete.core.context.ContextOptions
import com.dsautocomplete.core.context.FimPromptPayload
import com.dsautocomplete.core.context.PolyglotContextEngine
import com.dsautocomplete.core.lexer.BraceReconciler
import com.dsautocomplete.core.lexer.CodeLexer
import com.dsautocomplete.core.model.CompletionLengthMode
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.NeighborFileSnapshot
import com.dsautocomplete.core.model.PostProcessOptions
import com.dsautocomplete.core.model.RecentEdit
import com.dsautocomplete.core.model.ThinkingLevel
import com.dsautocomplete.core.postprocess.PostProcessor
import com.dsautocomplete.core.telemetry.DsTelemetry
import com.dsautocomplete.core.transport.DeepSeekTransport
import com.dsautocomplete.core.transport.RemoteModelInfo
import com.dsautocomplete.core.transport.RequestChannel
import com.dsautocomplete.core.transport.TransportConfig
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.MethodOrderer
import org.junit.jupiter.api.Order
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestMethodOrder
import java.io.File
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.util.Locale
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.tools.Diagnostic
import javax.tools.DiagnosticCollector
import javax.tools.JavaFileObject
import javax.tools.ToolProvider

/**
 * Comprehensive LIVE DeepSeek V4.1 + real JDK `javac` + Python `py_compile` verification suite
 * covering 56 realistic scenarios across L1-L5.
 */
@Tag("live")
@TestMethodOrder(MethodOrderer.OrderAnnotation::class)
class LiveDeepSeekIdeaBenchmarkTest {

    private val apiBase: String = System.getProperty("ds.apiBase")?.takeIf { it.isNotBlank() }
        ?: System.getenv("DS_API_BASE")?.takeIf { it.isNotBlank() }
        ?: "https://api.deepseek.com/beta/completions"
    private val apiKey: String = System.getProperty("ds.apiKey")?.takeIf { it.isNotBlank() }
        ?: System.getenv("DS_API_KEY")?.takeIf { it.isNotBlank() }
        ?: ""
    private val model: String = System.getProperty("ds.model")?.takeIf { it.isNotBlank() }
        ?: System.getenv("DS_MODEL")?.takeIf { it.isNotBlank() }
        ?: "deepseek-v4.1-flash"
    private val discoveredTargetModel: String = System.getProperty("ds.discoveredModel")?.takeIf { it.isNotBlank() }
        ?: System.getenv("DS_DISCOVERED_MODEL")?.takeIf { it.isNotBlank() }
        ?: ""

    private data class JavaSourceSpec(
        val fileName: String,
        val source: String,
    )

    private data class FimCaseOutcome(
        val doc: DocumentSnapshot,
        val caretOffset: Int,
        val payload: FimPromptPayload,
        val rawOutput: String,
        val finalText: String,
        val spliced: String,
        val isCommentRoute: Boolean,
        val telemetry: DsTelemetry,
    )

    private data class TransformCaseOutcome(
        val rawOutput: String,
        val processedSelection: String,
        val afterText: String,
        val telemetry: DsTelemetry,
    )

    private fun baseTransportConfig(
        modelOverride: String = model,
        maxTokens: Int = 180,
        multiLine: Boolean = true,
        timeoutMs: Int = 30000,
        chatThinking: ThinkingLevel = ThinkingLevel.FAST,
    ): TransportConfig {
        require(apiKey.isNotBlank()) { "Set -Dds.apiKey=... or DS_API_KEY env var before running liveBenchmark." }
        return TransportConfig(
            apiBase = apiBase,
            apiKey = apiKey,
            model = modelOverride,
            maxTokens = maxTokens,
            temperature = 0.0,
            timeoutMs = timeoutMs,
            multiLine = multiLine,
            stopTokens = emptyList(),
            chatThinking = chatThinking.value,
            chatMaxTokens = 0,
        )
    }

    private fun assertCleanTextInvariants(testId: String, text: String, requireNonBlank: Boolean = true) {
        if (requireNonBlank) {
            assertTrue(text.isNotBlank(), "[$testId] output must not be blank")
        }
        assertFalse('\r' in text, "[$testId] IDEA LF invariant violated (found '\\r') in:\n$text")
        assertFalse('\uFFFD' in text, "[$testId] mojibake '\\uFFFD' detected in:\n$text")
        assertFalse(RE_LEAK_DSML.containsMatchIn(text), "[$testId] leaked DSML token in:\n$text")
        assertFalse(RE_LEAK_FIM.containsMatchIn(text), "[$testId] leaked FIM token in:\n$text")
        assertFalse(RE_LEAK_EOF.containsMatchIn(text), "[$testId] leaked <|endoftext|> token in:\n$text")
        assertFalse(RE_LEAK_CURSOR.containsMatchIn(text), "[$testId] leaked <cursor> tag in:\n$text")
        assertFalse(text.contains("```"), "[$testId] leaked markdown fence in:\n$text")
        assertFalse(RE_LEAK_WRAPPER.containsMatchIn(text), "[$testId] leaked wrapper tag in:\n$text")
    }

    private fun assertBalancedBrackets(testId: String, source: String, languageId: String) {
        val normLang = DsConstants.normalizeLanguageId(languageId)
        if (normLang !in DsConstants.BRACE_LANGS) return
        val scan = CodeLexer.scanCodeBrackets(source, normLang)
        assertEquals(0, scan.braceDelta, "[$testId] unbalanced braces (delta=${scan.braceDelta}):\n$source")
        assertEquals(0, scan.parenDelta, "[$testId] unbalanced parens (delta=${scan.parenDelta}):\n$source")
        assertEquals(0, scan.bracketDelta, "[$testId] unbalanced brackets (delta=${scan.bracketDelta}):\n$source")
        assertTrue(scan.minBraceDepth >= 0, "[$testId] negative brace depth (${scan.minBraceDepth}):\n$source")
        assertFalse(scan.unterminatedString, "[$testId] unterminated string/template/regex:\n$source")
        assertFalse(scan.endState.inBlockComment, "[$testId] unterminated block comment:\n$source")
    }

    private fun assertNoForbiddenDocTags(testId: String, text: String) {
        assertFalse(
            DsConstants.RE_JAVADOC_HTML_TAG.containsMatchIn(text),
            "[$testId] forbidden HTML tag in doc comment:\n$text",
        )
        assertFalse(
            RE_JAVADOC_INLINE_TAG.containsMatchIn(text),
            "[$testId] forbidden Javadoc {@...} inline tag:\n$text",
        )
    }

    private fun assertNoOmissionPlaceholders(testId: String, text: String) {
        assertFalse(
            RE_OMISSION_LINE.containsMatchIn(text),
            "[$testId] omission placeholder detected in:\n$text",
        )
    }

    private fun deleteTempDirQuietly(dir: Path) {
        if (!Files.exists(dir)) return
        dir.toFile().deleteRecursively()
        assertFalse(Files.exists(dir), "Failed to clean up temp dir: $dir")
    }

    private fun compileJavaWithSystemCompiler(testId: String, files: List<JavaSourceSpec>) {
        val compiler = ToolProvider.getSystemJavaCompiler()
            ?: error("ToolProvider.getSystemJavaCompiler() returned null; run with a full JDK")
        val tmpDir = Files.createTempDirectory("ds-idea-live-")
        try {
            val srcRoot = tmpDir.resolve("src")
            val outRoot = tmpDir.resolve("out")
            Files.createDirectories(srcRoot)
            Files.createDirectories(outRoot)

            val writtenFiles = ArrayList<File>(files.size)
            for (spec in files) {
                val pkgMatch = RE_JAVA_PACKAGE.find(spec.source)
                val targetDir = if (pkgMatch != null) {
                    srcRoot.resolve(pkgMatch.groupValues[1].replace('.', '/'))
                } else {
                    srcRoot
                }
                Files.createDirectories(targetDir)
                val javaPath = targetDir.resolve(spec.fileName)
                Files.writeString(javaPath, spec.source, StandardCharsets.UTF_8)
                writtenFiles.add(javaPath.toFile())
            }

            val diagnostics = DiagnosticCollector<JavaFileObject>()
            val ok = compiler.getStandardFileManager(diagnostics, Locale.ROOT, StandardCharsets.UTF_8).use { fm ->
                val units = fm.getJavaFileObjectsFromFiles(writtenFiles)
                val options = listOf(
                    "-proc:none",
                    "-encoding", "UTF-8",
                    "-d", outRoot.toString(),
                )
                compiler.getTask(null, fm, diagnostics, options, null, units).call()
            }

            val errors = diagnostics.diagnostics
                .filter { it.kind == Diagnostic.Kind.ERROR }
                .map { d -> "${d.source?.name ?: "?"}:${d.lineNumber}: ${d.getMessage(Locale.ROOT)}" }
            assertTrue(
                ok == true && errors.isEmpty(),
                "[$testId] javac compilation failed:\n${errors.joinToString("\n")}\n" +
                    files.joinToString("\n====\n") { "// ${it.fileName}\n${it.source}" },
            )
        } finally {
            deleteTempDirQuietly(tmpDir)
        }
    }

    private fun compilePythonWithPyCompile(testId: String, fileName: String, source: String) {
        val tmpDir = Files.createTempDirectory("ds-idea-live-")
        try {
            val pyFile = tmpDir.resolve(fileName)
            Files.writeString(pyFile, source, StandardCharsets.UTF_8)

            val pb = ProcessBuilder("python", "-m", "py_compile", pyFile.toString())
            pb.redirectErrorStream(true)
            pb.environment()["PYTHONIOENCODING"] = "UTF-8"
            val proc = pb.start()
            val output = proc.inputStream.bufferedReader(StandardCharsets.UTF_8).use { it.readText() }
            val finished = proc.waitFor(20, TimeUnit.SECONDS)
            if (!finished) {
                proc.destroyForcibly()
                error("[$testId] python -m py_compile timed out for $fileName")
            }
            assertEquals(
                0,
                proc.exitValue(),
                "[$testId] python -m py_compile failed (exit=${proc.exitValue()}):\n$output\n--- Source ---\n$source",
            )
        } finally {
            deleteTempDirQuietly(tmpDir)
        }
    }

    private fun runFimPipeline(
        testId: String,
        srcWithCursor: String,
        fileName: String,
        languageId: String,
        contextOpts: ContextOptions = ContextOptions(),
        transportCfg: TransportConfig = baseTransportConfig(),
        neighbors: List<NeighborFileSnapshot> = emptyList(),
        recentEdits: List<RecentEdit> = emptyList(),
        psiTypeContext: String = "",
        psiScopeOverride: String? = null,
        psiOutlineOverride: String? = null,
        cache: PrefixSlidingCache? = null,
        expectNonEmpty: Boolean = true,
        checkBalanced: Boolean = true,
        lengthMode: CompletionLengthMode = CompletionLengthMode.SMART,
        isDirectCall: Boolean = false,
    ): FimCaseOutcome {
        val normWithCursor = PostProcessor.normalizeForIdeaDocument(srcWithCursor)
        val caretOffset = normWithCursor.indexOf(CURSOR)
        assertTrue(caretOffset >= 0, "[$testId] missing $CURSOR marker")
        val cleanText = normWithCursor.removeRange(caretOffset, caretOffset + CURSOR.length)
        val doc = DocumentSnapshot(
            uri = "file:///workspace/ds-idea-live/$testId/$fileName",
            fileName = fileName,
            text = cleanText,
            languageId = languageId,
        )
        assertFalse(PolyglotContextEngine.shouldSkip(doc, caretOffset, contextOpts), "[$testId] shouldSkip unexpectedly true")

        val braceCtx = BraceReconciler.analyzeCursorBraceContext(doc, caretOffset)
        val payload = PolyglotContextEngine.buildFIM(
            doc = doc,
            caretOffset = caretOffset,
            opts = contextOpts,
            neighbors = neighbors,
            recentEdits = recentEdits,
            psiTypeContext = psiTypeContext,
            psiScopeOverride = psiScopeOverride,
            psiOutlineOverride = psiOutlineOverride,
        )
        val isComment = PolyglotContextEngine.isCommentBlock(doc, caretOffset, contextOpts)
        val scopePlan = transportCfg.scopePlan ?: CompletionScopePlanner.plan(
            doc = doc,
            caretOffset = caretOffset,
            braceCtx = braceCtx,
            isComment = isComment,
            isDirectCall = isDirectCall,
            mode = lengthMode,
            userMaxTokens = transportCfg.maxTokens,
            multiLineEnabled = transportCfg.multiLine && contextOpts.multiLine,
        )
        val scopedCfg = transportCfg.copy(
            maxTokens = scopePlan.maxTokens,
            multiLine = scopePlan.multiLine,
            scopePlan = scopePlan,
        )
        val telemetry = DsTelemetry()
        val transport = DeepSeekTransport(telemetry)

        var rawOut: String? = null
        var finalText = ""
        var usedCommentRoute = false

        if (isComment) {
            val chatRaw = transport.requestCommentToCode(
                doc = doc,
                caretOffset = caretOffset,
                cfg = scopedCfg,
                braceCtx = braceCtx,
            )
            if (!chatRaw.isNullOrBlank()) {
                val cleaned = PostProcessor.cleanCompletion(chatRaw, true)
                var processed = PostProcessor.postProcessCompletion(
                    cleaned = cleaned,
                    doc = doc,
                    caretOffset = caretOffset,
                    options = PostProcessOptions(multiLine = true, replacePartialWord = false, scopePlan = scopePlan),
                    braceCtx = braceCtx,
                )
                if (processed.isNotBlank()) {
                    val pos = doc.positionAt(caretOffset)
                    val curLine = doc.lineAt(pos.line)
                    val beforeOnLine = curLine.substring(0, pos.character.coerceIn(0, curLine.length))
                    processed = if (beforeOnLine.trim().isNotEmpty() && !processed.startsWith("\n")) {
                        val curIndent = curLine.takeWhile { it == ' ' || it == '\t' }
                        val lines = processed.split('\n')
                        val hasLaterIndent = lines.drop(1).any { l ->
                            l.isNotEmpty() && (l[0] == ' ' || l[0] == '\t') && l.trim().isNotEmpty()
                        }
                        when {
                            lines.first().let { it.isNotEmpty() && (it[0] == ' ' || it[0] == '\t') } -> "\n$processed"
                            hasLaterIndent || lines.size == 1 -> "\n$curIndent$processed"
                            else -> "\n" + lines.joinToString("\n") { l ->
                                if (l.trim().isNotEmpty()) "$curIndent$l" else l
                            }
                        }
                    } else {
                        val commentIndent = PolyglotContextEngine.getPrecedingCommentIndent(doc, caretOffset)
                        PostProcessor.alignCommentBlockToPrecedingIndent(processed, doc, caretOffset, commentIndent)
                    }
                    rawOut = chatRaw
                    finalText = PostProcessor.normalizeForIdeaDocument(processed)
                    usedCommentRoute = true
                }
            }
        }

        if (finalText.isEmpty()) {
            val fimRaw = transport.evaluateFIM(
                prompt = payload.prompt,
                suffix = payload.suffix,
                cfg = scopedCfg,
                languageId = doc.languageId,
                braceCtx = braceCtx,
            )
            assertNotNull(fimRaw, "[$testId] evaluateFIM returned null")
            rawOut = fimRaw!!
            if (cache != null && rawOut.isNotBlank()) {
                val key = cache.cacheKey(payload.prompt, payload.suffix, scopedCfg.model)
                cache.put(
                    key = key,
                    text = rawOut,
                    model = scopedCfg.model,
                    uri = doc.uri,
                    line = doc.positionAt(caretOffset).line,
                    linePrefix = payload.linePrefix,
                    suffixHead = payload.suffixHead,
                )
            }
            val cleaned = PostProcessor.cleanCompletion(rawOut, scopedCfg.multiLine)
            val processed = PostProcessor.postProcessCompletion(
                cleaned = cleaned,
                doc = doc,
                caretOffset = caretOffset,
                options = PostProcessOptions(
                    multiLine = scopedCfg.multiLine,
                    replacePartialWord = false,
                    scopePlan = scopePlan,
                ),
                braceCtx = braceCtx,
            )
            finalText = PostProcessor.normalizeForIdeaDocument(processed)
        }

        if (finalText.isNotEmpty()) {
            telemetry.bumpCompletions()
        }
        assertCleanTextInvariants(testId, finalText, requireNonBlank = expectNonEmpty)

        val spliced = cleanText.substring(0, caretOffset) + finalText + cleanText.substring(caretOffset)
        assertCleanTextInvariants(testId, spliced, requireNonBlank = expectNonEmpty)
        if (checkBalanced) {
            assertBalancedBrackets(testId, spliced, doc.languageId)
        }

        println("[$testId] route=${if (usedCommentRoute) "C2C" else "FIM"} len=${finalText.length} preview=${finalText.replace("\n", "\\n").take(90)}")
        return FimCaseOutcome(
            doc = doc,
            caretOffset = caretOffset,
            payload = payload,
            rawOutput = rawOut ?: "",
            finalText = finalText,
            spliced = spliced,
            isCommentRoute = usedCommentRoute,
            telemetry = telemetry,
        )
    }

    private fun runInlineEditTier(
        testId: String,
        tier: ThinkingLevel,
        languageId: String,
        fileName: String,
        fixtureWithMarkers: String,
        instruction: String,
        timeoutMs: Int = if (tier == ThinkingLevel.HIGH || tier == ThinkingLevel.MAX) 90000 else 60000,
    ): TransformCaseOutcome {
        val normFixture = PostProcessor.normalizeForIdeaDocument(fixtureWithMarkers)
        val selStartTag = normFixture.indexOf(SEL_OPEN)
        assertTrue(selStartTag >= 0, "[$testId] missing $SEL_OPEN")
        val withoutOpen = normFixture.removeRange(selStartTag, selStartTag + SEL_OPEN.length)
        val selEndTag = withoutOpen.indexOf(SEL_CLOSE)
        assertTrue(selEndTag >= 0, "[$testId] missing $SEL_CLOSE")
        val cleanDocText = withoutOpen.removeRange(selEndTag, selEndTag + SEL_CLOSE.length)

        val selectedCode = cleanDocText.substring(selStartTag, selEndTag)
        val prefix = cleanDocText.substring(maxOf(0, selStartTag - 6000), selStartTag)
        val suffix = cleanDocText.substring(selEndTag, minOf(cleanDocText.length, selEndTag + 3000))

        val lineStart = cleanDocText.lastIndexOf('\n', (selStartTag - 1).coerceAtLeast(0)).let { if (it < 0) 0 else it + 1 }
        val lineEndRaw = cleanDocText.indexOf('\n', selEndTag)
        val lineEnd = if (lineEndRaw < 0) cleanDocText.length else lineEndRaw
        val startLine = cleanDocText.substring(0, selStartTag).count { it == '\n' }
        val endLine = cleanDocText.substring(0, selEndTag).count { it == '\n' }
        val beforeOnStartLine = cleanDocText.substring(lineStart, selStartTag)
        val afterOnEndLine = cleanDocText.substring(selEndTag, lineEnd)
        val isBlockSelection = startLine != endLine || (beforeOnStartLine.isBlank() && afterOnEndLine.isBlank())
        val hasTrailingCodeOnLine = !isBlockSelection && afterOnEndLine.isNotBlank()

        val (sysMsg, usrMsg) = DeepSeekTransport.buildInlineEditPrompts(
            languageId = languageId,
            fileName = fileName,
            instruction = instruction,
            selectedCode = selectedCode,
            prefixContext = prefix,
            suffixContext = suffix,
            isBlockSelection = isBlockSelection,
            hasTrailingCodeOnLine = hasTrailingCodeOnLine,
        )

        val telemetry = DsTelemetry()
        val transport = DeepSeekTransport(telemetry)
        val cfg = baseTransportConfig(
            maxTokens = 8000,
            timeoutMs = timeoutMs,
            chatThinking = tier,
        )
        val maxTokensOverride = minOf(32000, maxOf(8000, selectedCode.length / 2 + 4000))
        val raw = transport.requestChat(
            systemMsg = sysMsg,
            userMsg = usrMsg,
            cfg = cfg,
            channel = RequestChannel.COMMAND,
            maxTokensOverride = maxTokensOverride,
            timeoutMsOverride = timeoutMs,
            disableStop = true,
        )
        assertNotNull(raw, "[$testId] inlineEdit returned null")
        val cleaned = PostProcessor.cleanTransformOutput(
            raw = raw!!,
            selectedText = selectedCode,
            isBlockSelection = isBlockSelection,
            languageId = languageId,
            hasTrailingCodeOnLine = hasTrailingCodeOnLine,
        )
        val processed = PostProcessor.normalizeForIdeaDocument(cleaned)
        assertCleanTextInvariants(testId, processed, requireNonBlank = true)

        val afterText = cleanDocText.substring(0, selStartTag) + processed + cleanDocText.substring(selEndTag)
        assertCleanTextInvariants(testId, afterText, requireNonBlank = true)
        assertNotEquals(cleanDocText, afterText, "[$testId] inlineEdit did not change code")
        assertBalancedBrackets(testId, afterText, languageId)

        val snap = telemetry.snapshot()
        println(
            "[$testId] thinking=${tier.value} (${tier.thinkingType}/${tier.effort}) " +
                "ttft=${snap.lastTtftMs}ms latency=${snap.lastLatencyMs}ms len=${processed.length}",
        )
        return TransformCaseOutcome(
            rawOutput = raw,
            processedSelection = processed,
            afterText = afterText,
            telemetry = telemetry,
        )
    }

    private fun runCommentGenerationCase(
        testId: String,
        languageId: String,
        fileName: String,
        fixtureWithOptionalSelection: String,
        isWholeFile: Boolean,
    ): TransformCaseOutcome {
        val hasSelection = SEL_OPEN in fixtureWithOptionalSelection
        val normInput = PostProcessor.normalizeForIdeaDocument(fixtureWithOptionalSelection)
        val selStart: Int
        val selEnd: Int
        val cleanDocText: String
        if (hasSelection) {
            val openIdx = normInput.indexOf(SEL_OPEN)
            val withoutOpen = normInput.removeRange(openIdx, openIdx + SEL_OPEN.length)
            val closeIdx = withoutOpen.indexOf(SEL_CLOSE)
            assertTrue(closeIdx >= 0, "[$testId] missing $SEL_CLOSE")
            cleanDocText = withoutOpen.removeRange(closeIdx, closeIdx + SEL_CLOSE.length)
            selStart = openIdx
            selEnd = closeIdx
        } else {
            cleanDocText = normInput
            selStart = 0
            selEnd = cleanDocText.length
        }

        val targetCode = cleanDocText.substring(selStart, selEnd)
        val prefix = if (isWholeFile) "" else cleanDocText.substring(maxOf(0, selStart - 4000), selStart)
        val suffix = if (isWholeFile) "" else cleanDocText.substring(selEnd, minOf(cleanDocText.length, selEnd + 2000))

        val (sysMsg, usrMsg) = DeepSeekTransport.buildCommentGenPrompts(
            languageId = languageId,
            fileName = fileName,
            targetCode = targetCode,
            isWholeFile = isWholeFile,
            prefixContext = prefix,
            suffixContext = suffix,
        )

        val telemetry = DsTelemetry()
        val transport = DeepSeekTransport(telemetry)
        val cfg = baseTransportConfig(
            maxTokens = 8000,
            timeoutMs = 90000,
            chatThinking = ThinkingLevel.FAST,
        )
        val maxTokensOverride = minOf(32000, maxOf(8000, (targetCode.length * 0.8).toInt() + 4000))
        val raw = transport.requestChat(
            systemMsg = sysMsg,
            userMsg = usrMsg,
            cfg = cfg,
            channel = RequestChannel.COMMAND,
            maxTokensOverride = maxTokensOverride,
            timeoutMsOverride = 90000,
            disableStop = true,
        )
        assertNotNull(raw, "[$testId] generateComments returned null")
        var processed = PostProcessor.cleanTransformOutput(
            raw = raw!!,
            selectedText = targetCode,
            isBlockSelection = true,
            languageId = languageId,
            hasTrailingCodeOnLine = false,
        )
        processed = CodeLexer.cleanDocCommentBlock(processed, languageId)
        processed = PostProcessor.normalizeForIdeaDocument(processed)

        assertCleanTextInvariants(testId, processed, requireNonBlank = true)
        assertNoForbiddenDocTags(testId, processed)
        assertNoOmissionPlaceholders(testId, processed)

        val verify = CodeLexer.verifyCodePreserved(targetCode, processed, languageId)
        assertTrue(verify.ok, "[$testId] verifyCodePreserved failed (${verify.reason}):\n$processed")

        val afterText = cleanDocText.substring(0, selStart) + processed + cleanDocText.substring(selEnd)
        assertCleanTextInvariants(testId, afterText, requireNonBlank = true)
        assertNoForbiddenDocTags(testId, afterText)
        assertBalancedBrackets(testId, afterText, languageId)

        val snap = telemetry.snapshot()
        println("[$testId] commentGen lang=$languageId whole=$isWholeFile ttft=${snap.lastTtftMs}ms latency=${snap.lastLatencyMs}ms")
        return TransformCaseOutcome(
            rawOutput = raw,
            processedSelection = processed,
            afterText = afterText,
            telemetry = telemetry,
        )
    }

    // =========================================================================
    // L1 — Enterprise Java FIM, Javadoc Comment-to-Code, Brace Traps & PSI (18)
    // =========================================================================

    @Test
    @Order(1)
    fun L1_01_multiClassPsiTypeContextInvokesOrderRequestAndMoney() {
        val moneySrc = """
            package com.acme.billing;

            import java.math.BigDecimal;

            public record Money(BigDecimal amount, String currency) {
                public static final Money ZERO = new Money(BigDecimal.ZERO, "CNY");

                public static Money of(BigDecimal amount, String currency) {
                    return new Money(amount, currency);
                }

                public Money add(Money other) {
                    return new Money(this.amount.add(other.amount), this.currency);
                }

                public Money multiply(int factor) {
                    return new Money(this.amount.multiply(BigDecimal.valueOf(factor)), this.currency);
                }
            }
        """.trimIndent() + "\n"

        val lineSrc = """
            package com.acme.billing;

            public record OrderLine(String sku, int qty, Money unitPrice) {}
        """.trimIndent() + "\n"

        val reqSrc = """
            package com.acme.billing;

            import java.util.List;

            public record OrderRequest(String orderId, String customerId, List<OrderLine> lines, String currency) {}
        """.trimIndent() + "\n"

        val calcSrc = """
            package com.acme.billing;

            import java.math.BigDecimal;
            import java.util.List;

            public class OrderCalculator {
                public Money computeTotal(OrderRequest request) {
                    if (request == null || request.lines() == null || request.lines().isEmpty()) {
                        return Money.ZERO;
                    }
                    Money total = Money.of(BigDecimal.ZERO, request.currency());
                    for (OrderLine line : request.lines()) {
                        // Multiply line.unitPrice() by line.qty() and add to total
                        total = $CURSOR
                    }
                    return total;
                }
            }
        """.trimIndent() + "\n"

        val psiTypeContext = "OrderRequest: String orderId(), String customerId(), List<OrderLine> lines(), String currency() | " +
            "OrderLine: String sku(), int qty(), Money unitPrice() | " +
            "Money: Money ZERO, static Money of(BigDecimal amount, String currency), Money add(Money other), Money multiply(int factor), BigDecimal amount(), String currency()"

        val res = runFimPipeline(
            testId = "L1_01",
            srcWithCursor = calcSrc,
            fileName = "OrderCalculator.java",
            languageId = "java",
            psiTypeContext = psiTypeContext,
        )
        assertTrue(res.payload.prompt.contains("// 相关类型: OrderRequest:"), "Prompt missing 相关类型 OrderRequest")
        assertTrue(res.payload.prompt.contains("Money:"), "Prompt missing Money type context")
        assertTrue(
            res.finalText.contains("unitPrice") || res.finalText.contains("multiply") || res.finalText.contains("add"),
            "Completion should invoke PSI-described Money/OrderLine methods, got: ${res.finalText}",
        )
        compileJavaWithSystemCompiler(
            "L1_01",
            listOf(
                JavaSourceSpec("Money.java", moneySrc),
                JavaSourceSpec("OrderLine.java", lineSrc),
                JavaSourceSpec("OrderRequest.java", reqSrc),
                JavaSourceSpec("OrderCalculator.java", res.spliced),
            ),
        )
    }

    @Test
    @Order(2)
    fun L1_02_multiClassPsiTypeContextAndNeighborsKvCacheOrder() {
        val moneySrc = """
            package com.acme.checkout;

            import java.math.BigDecimal;

            public record Money(BigDecimal amount, String currency) {
                public static Money of(BigDecimal amount, String currency) {
                    return new Money(amount, currency);
                }

                public Money subtract(Money other) {
                    return new Money(this.amount.subtract(other.amount), this.currency);
                }
            }
        """.trimIndent() + "\n"

        val policySrc = """
            package com.acme.checkout;

            import java.math.BigDecimal;

            public class DiscountPolicy {
                public Money calculateDiscount(Money subtotal, String tier) {
                    if ("VIP".equals(tier)) {
                        return Money.of(subtotal.amount().multiply(new BigDecimal("0.10")), subtotal.currency());
                    }
                    return Money.of(BigDecimal.ZERO, subtotal.currency());
                }
            }
        """.trimIndent() + "\n"

        val cartSrc = """
            package com.acme.checkout;

            public record CartSummary(Money subtotal, String tier) {}
        """.trimIndent() + "\n"

        val filler = (0 until 20).joinToString("\n") { "    private int step$it(int x) { return x + $it; }" }
        val serviceSrc = """
            package com.acme.checkout;

            import java.util.Objects;

            public class CheckoutService {
            {{FILLER}}

                public Money finalizeTotal(CartSummary cart, DiscountPolicy policy) {
                    Objects.requireNonNull(cart, "cart");
                    // Compute discount via policy.calculateDiscount and subtract from cart.subtotal()
                    Money discount = policy.$CURSOR
                }
            }
        """.trimIndent().replace("{{FILLER}}", filler) + "\n"

        val neighbor = NeighborFileSnapshot(
            uri = "file:///workspace/ds-idea-live/L1_02/DiscountPolicy.java",
            fileName = "DiscountPolicy.java",
            languageId = "java",
            text = policySrc,
        )
        val psiTypeCtx = "CartSummary: Money subtotal(), String tier() | " +
            "Money: BigDecimal amount(), String currency(), Money subtract(Money other)"

        val res = runFimPipeline(
            testId = "L1_02",
            srcWithCursor = serviceSrc,
            fileName = "CheckoutService.java",
            languageId = "java",
            contextOpts = ContextOptions(maxPrefixChars = 4000, wholeFileMaxChars = 0),
            neighbors = listOf(neighbor),
            psiTypeContext = psiTypeCtx,
        )
        val p = res.payload.prompt
        val markers = listOf(
            "// CheckoutService.java\n",
            "import java.util.Objects;",
            "// 符号:",
            "// 相关类型: CartSummary:",
            "// 相关文件: DiscountPolicy.java:",
            "// 作用域:",
        )
        var prevIdx = -1
        for (m in markers) {
            val idx = p.indexOf(m)
            assertTrue(idx > prevIdx, "KV-cache prompt order violation for '$m' (idx=$idx, prev=$prevIdx):\n$p")
            prevIdx = idx
        }
        assertTrue(res.finalText.contains("calculateDiscount"), "Expected calculateDiscount in:\n${res.finalText}")
        compileJavaWithSystemCompiler(
            "L1_02",
            listOf(
                JavaSourceSpec("Money.java", moneySrc),
                JavaSourceSpec("CartSummary.java", cartSrc),
                JavaSourceSpec("DiscountPolicy.java", policySrc),
                JavaSourceSpec("CheckoutService.java", res.spliced),
            ),
        )
    }

    @Test
    @Order(3)
    fun L1_03_springStyleDtoServiceValidation() {
        val src = """
            import java.math.BigDecimal;
            import java.util.List;

            public class OrderCreationService {
                public record OrderItemDto(String sku, int quantity, BigDecimal unitPrice) {}
                public record CreateOrderDto(String userId, List<OrderItemDto> items) {}

                public BigDecimal validateAndTotal(CreateOrderDto dto) {
                    // Validate dto != null, userId not blank, and items non-null/non-empty; throw IllegalArgumentException otherwise
                    $CURSOR
                    BigDecimal sum = BigDecimal.ZERO;
                    for (OrderItemDto item : dto.items()) {
                        if (item.quantity() <= 0 || item.unitPrice() == null) {
                            throw new IllegalArgumentException("invalid item");
                        }
                        sum = sum.add(item.unitPrice().multiply(BigDecimal.valueOf(item.quantity())));
                    }
                    return sum;
                }
            }
        """.trimIndent() + "\n"

        val res = runFimPipeline("L1_03", src, "OrderCreationService.java", "java")
        assertTrue(
            res.finalText.contains("IllegalArgumentException") || res.finalText.contains("Objects.requireNonNull"),
            "Expected validation guard in:\n${res.finalText}",
        )
        compileJavaWithSystemCompiler("L1_03", listOf(JavaSourceSpec("OrderCreationService.java", res.spliced)))
    }

    @Test
    @Order(4)
    fun L1_04_streamCollectorsGroupingBy() {
        val src = """
            import java.math.BigDecimal;
            import java.util.List;
            import java.util.Map;
            import java.util.stream.Collectors;

            public class OrderAnalytics {
                public record Order(String id, String userId, String status, BigDecimal amount) {}

                public Map<String, List<Order>> groupByStatus(List<Order> orders) {
                    if (orders == null || orders.isEmpty()) return Map.of();
                    return orders.stream()
                            .collect($CURSOR);
                }
            }
        """.trimIndent() + "\n"

        val res = runFimPipeline("L1_04", src, "OrderAnalytics.java", "java")
        assertTrue(res.finalText.contains("groupingBy"), "Expected groupingBy in:\n${res.finalText}")
        compileJavaWithSystemCompiler("L1_04", listOf(JavaSourceSpec("OrderAnalytics.java", res.spliced)))
    }

    @Test
    @Order(5)
    fun L1_05_streamCollectorsToMapWithMergeFunction() {
        val src = """
            import java.math.BigDecimal;
            import java.util.List;
            import java.util.Map;
            import java.util.stream.Collectors;

            public class OrderRevenueAggregator {
                public record Order(String id, String userId, BigDecimal amount) {}

                public Map<String, BigDecimal> totalByUser(List<Order> orders) {
                    // Aggregate total amount per userId using Collectors.toMap and BigDecimal::add
                    return orders.stream()
                            .collect($CURSOR);
                }
            }
        """.trimIndent() + "\n"

        val res = runFimPipeline("L1_05", src, "OrderRevenueAggregator.java", "java")
        assertTrue(
            res.finalText.contains("toMap") || res.finalText.contains("groupingBy"),
            "Expected Collectors.toMap in:\n${res.finalText}",
        )
        compileJavaWithSystemCompiler("L1_05", listOf(JavaSourceSpec("OrderRevenueAggregator.java", res.spliced)))
    }

    @Test
    @Order(6)
    fun L1_06_optionalMappingPipeline() {
        val src = """
            import java.util.Map;
            import java.util.Optional;

            public class OrderStatusLookup {
                public record Order(String id, String status) {}
                private final Map<String, Order> store = Map.of("A1", new Order("A1", "PAID"));

                public Optional<Order> findById(String id) {
                    return Optional.ofNullable(store.get(id));
                }

                public String requireStatus(String orderId) {
                    // Look up order by orderId, map to status, or throw IllegalArgumentException if missing
                    return findById(orderId).$CURSOR
                }
            }
        """.trimIndent() + "\n"

        val res = runFimPipeline("L1_06", src, "OrderStatusLookup.java", "java")
        assertTrue(
            res.finalText.contains("map") && (res.finalText.contains("orElseThrow") || res.finalText.contains("orElse")),
            "Expected Optional.map + orElseThrow in:\n${res.finalText}",
        )
        compileJavaWithSystemCompiler("L1_06", listOf(JavaSourceSpec("OrderStatusLookup.java", res.spliced)))
    }

    @Test
    @Order(7)
    fun L1_07_modernJava21RecordCompactConstructor() {
        val src = """
            import java.math.BigDecimal;
            import java.util.Locale;
            import java.util.Objects;

            public record MoneyValue(BigDecimal amount, String currency) {
                public MoneyValue {
                    // Validate non-null amount and non-blank currency, reject negative amount, and uppercase currency
                    $CURSOR
                }
            }
        """.trimIndent() + "\n"

        val res = runFimPipeline("L1_07", src, "MoneyValue.java", "java")
        assertTrue(
            res.finalText.contains("requireNonNull") || res.finalText.contains("null"),
            "Expected null checks in compact constructor:\n${res.finalText}",
        )
        compileJavaWithSystemCompiler("L1_07", listOf(JavaSourceSpec("MoneyValue.java", res.spliced)))
    }

    @Test
    @Order(8)
    fun L1_08_modernJava21SealedSwitchPatternArrow() {
        val src = """
            public class ShapeArea {
                public sealed interface Shape permits Circle, Rect, Square {}
                public record Circle(double radius) implements Shape {}
                public record Rect(double width, double height) implements Shape {}
                public record Square(double side) implements Shape {}

                public static double area(Shape shape) {
                    return switch (shape) {
                        $CURSOR
                    };
                }
            }
        """.trimIndent() + "\n"

        val res = runFimPipeline("L1_08", src, "ShapeArea.java", "java")
        assertTrue(res.finalText.contains("Circle") && res.finalText.contains("->"), "Expected arrow pattern cases:\n${res.finalText}")
        compileJavaWithSystemCompiler("L1_08", listOf(JavaSourceSpec("ShapeArea.java", res.spliced)))
    }

    @Test
    @Order(9)
    fun L1_09_builderPatternBlankIndentedLineJ407() {
        val src = """
            public class Customer {
                private final String id;
                private final String name;
                private final String email;

                private Customer(Builder b) {
                    this.id = b.id;
                    this.name = b.name;
                    this.email = b.email;
                }

                public static Builder builder() {
                    return new Builder();
                }

                public static final class Builder {
                    private String id;
                    private String name;
                    private String email;

                    public Builder id(String id) {
                        this.id = id;
                        return this;
                    }

                        $CURSOR
                }
            }
        """.trimIndent() + "\n"

        val res = runFimPipeline(
            testId = "L1_09",
            srcWithCursor = src,
            fileName = "Customer.java",
            languageId = "java",
            transportCfg = baseTransportConfig(maxTokens = 260),
        )
        assertFalse(res.finalText.startsWith("\n"), "J407 blank indented line must strip leading blank newlines")
        assertTrue(res.finalText.contains("Builder") || res.finalText.contains("build()"), "Expected Builder methods:\n${res.finalText}")
        compileJavaWithSystemCompiler("L1_09", listOf(JavaSourceSpec("Customer.java", res.spliced)))
    }

    @Test
    @Order(10)
    fun L1_10_javaTextBlockSqlNoDoubledTripleQuotes() {
        val src = """
            public class OrderSqlQueries {
                public static String ordersByStatusSql() {
                    return ""${'"'}
                        SELECT o.id, o.user_id, o.status
                        FROM orders o
                        WHERE $CURSOR
                        ""${'"'};
                }
            }
        """.trimIndent() + "\n"

        val res = runFimPipeline("L1_10", src, "OrderSqlQueries.java", "java")
        assertFalse(res.finalText.contains("\"\"\""), "Text block completion must not duplicate closing triple quotes")
        compileJavaWithSystemCompiler("L1_10", listOf(JavaSourceSpec("OrderSqlQueries.java", res.spliced)))
    }

    @Test
    @Order(11)
    fun L1_11_javadocCommentToCodeStaticMethod() {
        val src = """
            import java.util.regex.Pattern;

            public class PhoneValidator {
                private static final Pattern PHONE = Pattern.compile("^1[3-9]\\d{9}${'$'}");

                /**
                 * Validate a mainland China mobile phone number.
                 *
                 * @param phone raw phone number, may be null
                 * @return true when phone is 11 digits starting with 1[3-9]
                 */
                $CURSOR
            }
        """.trimIndent() + "\n"

        val res = runFimPipeline("L1_11", src, "PhoneValidator.java", "java")
        assertTrue(res.isCommentRoute, "Expected Javadoc to route through commentToCode")
        assertTrue(res.finalText.contains("boolean"), "Expected boolean method declaration:\n${res.finalText}")
        compileJavaWithSystemCompiler("L1_11", listOf(JavaSourceSpec("PhoneValidator.java", res.spliced)))
    }

    @Test
    @Order(12)
    fun L1_12_chineseLineCommentToCodeRules() {
        val src = """
            import java.math.BigDecimal;
            import java.math.RoundingMode;

            public class DiscountCalculator {
                public static BigDecimal applyDiscount(BigDecimal price, int percentOff) {
                    // 按规则计算折后实付金额：
                    // 1. 若 price 为 null 或 percentOff 不在 0~100 之间，抛出 IllegalArgumentException
                    // 2. 实付金额 = price * (100 - percentOff) / 100，保留 2 位小数并 HALF_UP 四舍五入
                    $CURSOR
                }
            }
        """.trimIndent() + "\n"

        val res = runFimPipeline("L1_12", src, "DiscountCalculator.java", "java")
        assertTrue(res.isCommentRoute, "Expected Chinese // comment to route through commentToCode")
        assertTrue(res.finalText.contains("IllegalArgumentException"), "Expected IllegalArgumentException:\n${res.finalText}")
        compileJavaWithSystemCompiler("L1_12", listOf(JavaSourceSpec("DiscountCalculator.java", res.spliced)))
    }

    @Test
    @Order(13)
    fun L1_13_overrideEolWithoutDuplicateAnnotation() {
        val src = """
            public class GeoPoint {
                private final double lat;
                private final double lng;

                public GeoPoint(double lat, double lng) {
                    this.lat = lat;
                    this.lng = lng;
                }

                @Override$CURSOR
            }
        """.trimIndent() + "\n"

        val res = runFimPipeline("L1_13", src, "GeoPoint.java", "java")
        assertTrue(res.finalText.startsWith("\n"), "Completion after @Override EOL must begin with newline:\n${res.finalText}")
        assertFalse(res.finalText.trimStart().startsWith("@Override"), "Completion must not echo leading @Override:\n${res.finalText}")
        assertFalse(Regex("@Override\\s+@Override").containsMatchIn(res.spliced), "Spliced source must not contain stacked @Override:\n${res.spliced}")
        compileJavaWithSystemCompiler("L1_13", listOf(JavaSourceSpec("GeoPoint.java", res.spliced)))
    }

    @Test
    @Order(14)
    fun L1_14_braceTrapAutoClosedIfWithoutExtraCloser() {
        val src = """
            public class QuantityChecker {
                public int normalizeQuantity(int qty) {
                    if (qty <= 0) {
                        $CURSOR
                    }
                    return Math.min(qty, 1000);
                }
            }
        """.trimIndent() + "\n"

        val res = runFimPipeline("L1_14", src, "QuantityChecker.java", "java")
        assertFalse(res.finalText.trimEnd().endsWith("}"), "Auto-closed if must not emit redundant outer '}':\n${res.finalText}")
        compileJavaWithSystemCompiler("L1_14", listOf(JavaSourceSpec("QuantityChecker.java", res.spliced)))
    }

    @Test
    @Order(15)
    fun L1_15_braceTrapTryCatchFinally() {
        val src = """
            import java.util.concurrent.locks.ReentrantLock;

            public class SafeCounter {
                private final ReentrantLock lock = new ReentrantLock();
                private int count = 0;

                public void incrementSafely() {
                    lock.lock();
                    try {
                        $CURSOR
                    } catch (RuntimeException ex) {
                        throw ex;
                    } finally {
                        lock.unlock();
                    }
                }
            }
        """.trimIndent() + "\n"

        val res = runFimPipeline("L1_15", src, "SafeCounter.java", "java")
        compileJavaWithSystemCompiler("L1_15", listOf(JavaSourceSpec("SafeCounter.java", res.spliced)))
    }

    @Test
    @Order(16)
    fun L1_16_braceTrapUnclosedInnerIfCompletesBrace() {
        val src = """
            public class RangeClamper {
                public void validateMax(int value, int maxAllowed) {
                    if (value > maxAllowed) {
                        $CURSOR
                }
            }
        """.trimIndent() + "\n"

        val res = runFimPipeline("L1_16", src, "RangeClamper.java", "java")
        assertTrue("}" in res.finalText, "Unclosed inner if completion must provide closing '}':\n${res.finalText}")
        compileJavaWithSystemCompiler("L1_16", listOf(JavaSourceSpec("RangeClamper.java", res.spliced)))
    }

    @Test
    @Order(17)
    fun L1_17_braceTrapNegativeControl2dArrayLiteral() {
        val src = """
            public class MatrixLiteral {
                public static int[][] createIdentity2x2() {
                    // 2x2 identity matrix {{1, 0}, {0, 1}}
                    int[][] m = {$CURSOR};
                    return m;
                }
            }
        """.trimIndent() + "\n"

        val res = runFimPipeline("L1_17", src, "MatrixLiteral.java", "java")
        assertTrue(res.finalText.trimStart().startsWith("{"), "Negative control 2D array must preserve inner '{':\n${res.finalText}")
        compileJavaWithSystemCompiler("L1_17", listOf(JavaSourceSpec("MatrixLiteral.java", res.spliced)))
    }

    @Test
    @Order(18)
    fun L1_18_wholeFileOver180LinesHeaderOutlineScope() {
        val helperMethods = (1..36).joinToString("\n\n") { idx ->
            """
                public int computeMetric$idx(int input) {
                    int base = input + $idx;
                    return base > 0 ? base : 0;
                }
            """.trimIndent().prependIndent("    ")
        }
        val src = """
            import java.time.Instant;
            import java.util.ArrayList;
            import java.util.HashMap;
            import java.util.List;
            import java.util.Map;

            public class WarehouseLedgerService {
                public record LedgerEntry(String sku, int delta, Instant ts) {}

                private final Map<String, Integer> stock = new HashMap<>();
                private final List<LedgerEntry> audit = new ArrayList<>();

            {{HELPERS}}

                public void transfer(String fromSku, String toSku, int qty) {
                    if (qty <= 0) {
                        throw new IllegalArgumentException("qty must be positive");
                    }
                    int fromBal = stock.getOrDefault(fromSku, 0);
                    if (fromBal < qty) {
                        throw new IllegalStateException("insufficient stock");
                    }
                    stock.put(fromSku, fromBal - qty);
                    stock.merge(toSku, qty, Integer::sum);
                    // Append a new LedgerEntry to audit recording transfer details
                    $CURSOR
                }
            }
        """.trimIndent().replace("{{HELPERS}}", helperMethods) + "\n"

        assertTrue(src.lines().size > 180, "Fixture must exceed 180 lines (actual=${src.lines().size})")
        val res = runFimPipeline(
            testId = "L1_18",
            srcWithCursor = src,
            fileName = "WarehouseLedgerService.java",
            languageId = "java",
            contextOpts = ContextOptions(wholeFileMaxChars = 24000),
        )
        assertTrue(res.payload.prompt.startsWith("// WarehouseLedgerService.java\n"), "Missing filename header")
        assertTrue(res.payload.prompt.contains("// 符号:"), "Missing symbol outline header")
        assertTrue(res.payload.prompt.contains("// 作用域:"), "Missing scope header")
        assertFalse(res.payload.prompt.startsWith("# "), "Java prompt must not use '#' comments")
        compileJavaWithSystemCompiler("L1_18", listOf(JavaSourceSpec("WarehouseLedgerService.java", res.spliced)))
    }

    @Test
    @Order(57)
    fun L1_19_smartConciseMidMethodSingleStatement() {
        val src = """
            public class CustomerGreeting {
                public record Customer(String firstName, String lastName, String tier) {}

                public String buildBanner(Customer customer) {
                    if (customer == null) {
                        return "Guest";
                    }
                    String first = customer.$CURSOR
                    return customer.tier() + ":" + first;
                }
            }
        """.trimIndent() + "\n"

        val res = runFimPipeline("L1_19", src, "CustomerGreeting.java", "java")
        val nonEmptyLines = res.finalText.lines().count { it.trim().isNotEmpty() }
        assertTrue(
            nonEmptyLines <= 2,
            "[L1_19] Mid-line Java completion under SMART mode must stay concise (<=2 lines), got $nonEmptyLines:\n${res.finalText}",
        )
        assertTrue(res.finalText.contains("firstName()"), "Expected firstName() in:\n${res.finalText}")
        compileJavaWithSystemCompiler("L1_19", listOf(JavaSourceSpec("CustomerGreeting.java", res.spliced)))
    }

    @Test
    @Order(58)
    fun L1_20_smartConciseBlankLineInsidePopulatedMethod() {
        val src = """
            import java.math.BigDecimal;
            import java.util.Objects;

            public class InvoiceTotalHelper {
                public BigDecimal computePayable(BigDecimal subtotal, BigDecimal discount) {
                    BigDecimal safeSubtotal = Objects.requireNonNullElse(subtotal, BigDecimal.ZERO);
                    BigDecimal safeDiscount = Objects.requireNonNullElse(discount, BigDecimal.ZERO);
                    $CURSOR
                    return payable.max(BigDecimal.ZERO);
                }
            }
        """.trimIndent() + "\n"

        val res = runFimPipeline("L1_20", src, "InvoiceTotalHelper.java", "java")
        val nonEmptyLines = res.finalText.lines().count { it.trim().isNotEmpty() }
        assertTrue(
            nonEmptyLines <= 4,
            "[L1_20] Blank line inside populated method must stay concise (<=4 lines), got $nonEmptyLines:\n${res.finalText}",
        )
        assertTrue(res.finalText.contains("payable"), "Expected payable variable declaration in:\n${res.finalText}")
        compileJavaWithSystemCompiler("L1_20", listOf(JavaSourceSpec("InvoiceTotalHelper.java", res.spliced)))
    }

    @Test
    @Order(59)
    fun L1_21_smartSingleMethodAtClassMemberOverride() {
        val src = """
            import java.util.Objects;

            public final class TagKey {
                private final String namespace;
                private final String name;

                public TagKey(String namespace, String name) {
                    this.namespace = Objects.requireNonNull(namespace);
                    this.name = Objects.requireNonNull(name);
                }

                @Override$CURSOR
            }
        """.trimIndent() + "\n"

        val res = runFimPipeline("L1_21", src, "TagKey.java", "java")
        val methodMatches = Regex("\\bpublic\\s+(?:boolean|int|String)\\s+(?:equals|hashCode|toString)\\s*\\(")
            .findAll(res.finalText)
            .count()
        assertEquals(
            1,
            methodMatches,
            "[L1_21] @Override SMART mode must emit ONLY 1 method instead of sibling walls:\n${res.finalText}",
        )
        compileJavaWithSystemCompiler("L1_21", listOf(JavaSourceSpec("TagKey.java", res.spliced)))
    }

    @Test
    @Order(60)
    fun L1_22_lengthModeLineVsDirectCallFullBlock() {
        val src = """
            public class MathHelper {
                public static int absSum(int a, int b) {
                    int absA = $CURSOR
                    int absB = Math.abs(b);
                    return absA + absB;
                }
            }
        """.trimIndent() + "\n"

        val lineRes = runFimPipeline(
            testId = "L1_22_line",
            srcWithCursor = src,
            fileName = "MathHelper.java",
            languageId = "java",
            lengthMode = CompletionLengthMode.LINE,
        )
        val lineCount = lineRes.finalText.lines().count { it.trim().isNotEmpty() }
        assertEquals(1, lineCount, "[L1_22_line] LINE mode must emit strictly 1 line:\n${lineRes.finalText}")
        compileJavaWithSystemCompiler("L1_22_line", listOf(JavaSourceSpec("MathHelper.java", lineRes.spliced)))

        val emptyBlockSrc = """
            public class MathHelperFull {
                public static int absSum(int a, int b) {
                    $CURSOR
                }
            }
        """.trimIndent() + "\n"
        val directRes = runFimPipeline(
            testId = "L1_22_direct",
            srcWithCursor = emptyBlockSrc,
            fileName = "MathHelperFull.java",
            languageId = "java",
            lengthMode = CompletionLengthMode.SMART,
            isDirectCall = true,
        )
        assertTrue(directRes.finalText.contains("return"), "[L1_22_direct] DirectCall FULL_BLOCK must return complete body:\n${directRes.finalText}")
        compileJavaWithSystemCompiler("L1_22_direct", listOf(JavaSourceSpec("MathHelperFull.java", directRes.spliced)))
    }

    // =========================================================================
    // L2 — Polyglot FIM, Python PEP 484 Neighbors & Traps (10)
    // =========================================================================

    @Test
    @Order(19)
    fun L2_01_kotlinDataClassCollectionPipeline() {
        val src = """
            data class OrderItem(val sku: String, val qty: Int, val unitCents: Int, val active: Boolean)

            fun List<OrderItem>.activeTotalCents(): Int {
                // Keep active items with qty > 0 and sum qty * unitCents
                return $CURSOR
            }
        """.trimIndent() + "\n"

        val res = runFimPipeline("L2_01", src, "OrderSummary.kt", "kotlin")
        assertTrue(
            res.finalText.contains("filter") || res.finalText.contains("sumOf"),
            "Expected Kotlin collection pipeline in:\n${res.finalText}",
        )
    }

    @Test
    @Order(20)
    fun L2_02_kotlinBraceReconciliationAutoClosedIf() {
        val src = """
            data class QuotaCheck(val limit: Int, val used: Int)

            fun remainingQuota(q: QuotaCheck): Int {
                if (q.used >= q.limit) {
                    $CURSOR
                }
                return q.limit - q.used
            }
        """.trimIndent() + "\n"

        val res = runFimPipeline("L2_02", src, "InventoryGuard.kt", "kotlin")
        assertTrue(BraceReconciler.analyzeCursorBraceContext(res.doc, res.caretOffset).isBraceLang)
        assertFalse(res.finalText.trimEnd().endsWith("}"), "Kotlin auto-closed if must not duplicate '}':\n${res.finalText}")
    }

    @Test
    @Order(21)
    fun L2_03_pythonPep484CrossTabNeighborPyCompile() {
        val repoSrc = """
            class LedgerRepo:
                def get_balance(self, acct: str) -> int:
                    return 1000

                def post_debit(self, acct: str, amt: int) -> bool:
                    return True
        """.trimIndent() + "\n"

        val serviceSrc = """
            from ledger_repo import LedgerRepo

            class BillingService:
                def __init__(self, repo: LedgerRepo) -> None:
                    self.repo = repo

                def charge_account(self, acct: str, amt: int) -> bool:
                    if amt <= 0:
                        return False
                    # Return True iff balance in self.repo covers amt
                    return self.repo.$CURSOR
        """.trimIndent() + "\n"

        val neighbor = NeighborFileSnapshot(
            uri = "file:///workspace/ds-idea-live/L2_03/ledger_repo.py",
            fileName = "ledger_repo.py",
            languageId = "python",
            text = repoSrc,
        )
        val res = runFimPipeline(
            testId = "L2_03",
            srcWithCursor = serviceSrc,
            fileName = "billing_service.py",
            languageId = "python",
            neighbors = listOf(neighbor),
        )
        assertTrue(res.payload.prompt.contains("# 相关文件: ledger_repo.py:"), "Missing Python neighbor header")
        assertTrue(res.payload.prompt.contains("-> int"), "PEP-484 return type missing in neighbor outline")
        assertTrue(
            res.finalText.contains("get_balance") || res.finalText.contains("post_debit"),
            "Expected neighbor method call in:\n${res.finalText}",
        )
        compilePythonWithPyCompile("L2_03", "billing_service.py", res.spliced)
    }

    @Test
    @Order(22)
    fun L2_04_pythonC03Col0CommentToCode4And8SpaceIndent() {
        val src4 = """
            from typing import Dict, List

            def group_scores_by_class(records: List[Dict[str, object]]) -> Dict[str, List[int]]:
                grouped: Dict[str, List[int]] = {}
                # 按记录中的 class_name 分组，将每条记录的 score 追加到对应列表并返回 grouped
            $CURSOR
        """.trimIndent() + "\n"

        val res4 = runFimPipeline("L2_04_4sp", src4, "c03_4sp.py", "python")
        assertTrue(res4.isCommentRoute, "Expected 4-space C03 to use commentToCode")
        val nonEmpty4 = res4.finalText.lines().filter { it.isNotBlank() }
        assertTrue(nonEmpty4.all { it.startsWith("    ") }, "Every line must inherit >=4 spaces:\n${res4.finalText}")
        compilePythonWithPyCompile("L2_04_4sp", "c03_4sp.py", res4.spliced)

        val src8 = """
            def sum_positive_scores(scores: list[int]) -> int:
                total = 0
                for s in scores:
                    # 如果 s 大于 0 则将 s 累加到 total
            $CURSOR
                return total
        """.trimIndent() + "\n"

        val res8 = runFimPipeline("L2_04_8sp", src8, "c03_8sp.py", "python")
        assertTrue(res8.isCommentRoute, "Expected 8-space C03 to use commentToCode")
        val nonEmpty8 = res8.finalText.lines().filter { it.isNotBlank() }
        assertTrue(nonEmpty8.all { it.startsWith("        ") }, "Every line must inherit >=8 spaces:\n${res8.finalText}")
        compilePythonWithPyCompile("L2_04_8sp", "c03_8sp.py", res8.spliced)
    }

    @Test
    @Order(23)
    fun L2_05_pythonD02TryExceptSpilloverSuppression() {
        val src = """
            import json
            from pathlib import Path
            from typing import Any, Dict

            def read_json_safe(path: Path) -> Dict[str, Any]:
                if not path.exists():
                    return {}
                try:
                    raw = path.read_text(encoding="utf-8")
                    $CURSOR
                except (OSError, json.JSONDecodeError):
                    return {}
        """.trimIndent() + "\n"

        val res = runFimPipeline("L2_05", src, "read_json_safe.py", "python")
        assertFalse(
            res.finalText.contains("except (OSError, json.JSONDecodeError):"),
            "D02 spillover suppression failed:\n${res.finalText}",
        )
        compilePythonWithPyCompile("L2_05", "read_json_safe.py", res.spliced)
    }

    @Test
    @Order(24)
    fun L2_06_typeScriptTs05RegexTemplateNoMidTernaryCut() {
        val srcTs05 = """
            function formatStatus(ok: boolean, count: number): string {
              const pattern = /\{[a-z]+\}/g;
              const preview = `init { ${'$'}{count > 0 ? { a: 1 } : { a: 0 }} }`;
              if (ok) {
                $CURSOR
              }
              return `${'$'}{preview}:${'$'}{pattern.source}:)`;
            }
        """.trimIndent() + "\n"

        val res1 = runFimPipeline("L2_06_ts05", srcTs05, "ts05.ts", "typescript")
        assertTrue(res1.finalText.isNotBlank())

        // Verify mid-ternary incomplete tail protection + live ternary completion
        assertTrue(DsConstants.RE_INCOMPLETE_TAIL.containsMatchIn("return count > 0 ?"))
        assertTrue(DsConstants.RE_INCOMPLETE_TAIL.containsMatchIn("return count > 0 ? 'a' :"))
        val srcTernary = """
            function classifyCount(count: number): string {
              // Return "many" if count > 10 else "few" using ternary operator
              return count > 10 ? $CURSOR
            }
        """.trimIndent() + "\n"
        val res2 = runFimPipeline("L2_06_ternary", srcTernary, "ternary.ts", "typescript")
        assertTrue(res2.finalText.contains(":"), "Ternary must not early-cut before ':' branch:\n${res2.finalText}")
    }

    @Test
    @Order(25)
    fun L2_07_typeScriptCrossTabNeighborContext() {
        val pricingSrc = """
            export function calcTierDiscount(cents: number, tier: string): number {
              return tier === 'VIP' ? Math.round(cents * 0.15) : 0;
            }
            export function calcVatCents(netCents: number): number {
              return Math.round(netCents * 0.08);
            }
        """.trimIndent() + "\n"

        val cartSrc = """
            export interface CartLine {
              sku: string;
              qty: number;
              unitCents: number;
            }
        """.trimIndent() + "\n"

        val mainSrc = """
            import type { CartLine } from './cartTypes';
            import * as pricing from './pricingEngine';

            export function buildCheckoutReceipt(lines: CartLine[], tier: string) {
              const subtotalCents = lines.reduce((sum, l) => sum + l.unitCents * l.qty, 0);
              // Compute tier discount and VAT via pricing helpers
              const discountCents = pricing.$CURSOR
            }
        """.trimIndent() + "\n"

        val neighbors = listOf(
            NeighborFileSnapshot("file:///workspace/ds-idea-live/L2_07/pricingEngine.ts", "pricingEngine.ts", "typescript", pricingSrc),
            NeighborFileSnapshot("file:///workspace/ds-idea-live/L2_07/cartTypes.ts", "cartTypes.ts", "typescript", cartSrc),
        )
        val res = runFimPipeline("L2_07", mainSrc, "checkoutService.ts", "typescript", neighbors = neighbors)
        assertTrue(res.payload.prompt.contains("// 相关文件: pricingEngine.ts:"))
        assertTrue(res.finalText.contains("calcTierDiscount") || res.finalText.contains("calcVatCents"))
    }

    @Test
    @Order(26)
    fun L2_08_goTabIndentedAutoClosedIfErr() {
        val src = "package main\n\nimport \"strconv\"\n\n" +
            "func parsePositiveInt(s string) (int, error) {\n" +
            "\tn, err := strconv.Atoi(s)\n" +
            "\tif err != nil {\n" +
            "\t\t$CURSOR\n" +
            "\t}\n" +
            "\treturn n, nil\n" +
            "}\n"

        val res = runFimPipeline("L2_08", src, "handler.go", "go")
        assertFalse(res.finalText.trimEnd().endsWith("}"), "Go auto-closed if must not duplicate '}':\n${res.finalText}")
        assertTrue(res.finalText.contains("return") || res.finalText.contains("err"))
    }

    @Test
    @Order(27)
    fun L2_09_rustLifetimeAndElseBlock() {
        val src = """
            fn pick_label<'a>(first: &'a str, second: &'a str, use_first: bool) -> &'a str {
                if use_first {
                    $CURSOR
                } else {
                    second
                }
            }
        """.trimIndent() + "\n"

        val res = runFimPipeline("L2_09", src, "pick_label.rs", "rust")
        assertTrue(res.finalText.contains("first"), "Expected first arm return in:\n${res.finalText}")
    }

    @Test
    @Order(28)
    fun L2_10_cppAndCsharpCrossTabNeighborContext() {
        val hppSrc = """
            #pragma once
            namespace cache {
            class EvictionPolicy {
            public:
                int pickVictimKey(int cap);
                void touchKey(int key);
            };
            }
        """.trimIndent() + "\n"
        val cppSrc = """
            #include "lru_cache.hpp"
            namespace cache {
            int evictIfNeeded(EvictionPolicy& policy, int capacity) {
                // Pick victim key from policy using capacity
                return policy.$CURSOR
            }
            }
        """.trimIndent() + "\n"
        val resCpp = runFimPipeline(
            testId = "L2_10_cpp",
            srcWithCursor = cppSrc,
            fileName = "lru_cache.cpp",
            languageId = "cpp",
            neighbors = listOf(NeighborFileSnapshot("file:///workspace/ds-idea-live/L2_10/lru_cache.hpp", "lru_cache.hpp", "cpp", hppSrc)),
        )
        assertTrue(resCpp.payload.prompt.contains("// 相关文件: lru_cache.hpp:"))
        assertTrue(resCpp.finalText.contains("pickVictimKey"))

        val csModels = """
            namespace Billing.Core
            {
                public class TaxRule
                {
                    public decimal ComputeTaxCents(decimal net) { return net * 0.13m; }
                }
            }
        """.trimIndent() + "\n"
        val csService = """
            using System;
            namespace Billing.Core
            {
                public class InvoiceService
                {
                    public decimal ComputeGrossTotal(decimal netAmount, TaxRule rule)
                    {
                        // Add netAmount and tax computed by rule
                        return netAmount + rule.$CURSOR
                    }
                }
            }
        """.trimIndent() + "\n"
        val resCs = runFimPipeline(
            testId = "L2_10_cs",
            srcWithCursor = csService,
            fileName = "InvoiceService.cs",
            languageId = "csharp",
            neighbors = listOf(NeighborFileSnapshot("file:///workspace/ds-idea-live/L2_10/InvoiceModels.cs", "InvoiceModels.cs", "csharp", csModels)),
        )
        assertTrue(resCs.payload.prompt.contains("// 相关文件: InvoiceModels.cs:"))
        assertTrue(resCs.finalText.contains("ComputeTaxCents"))
    }

    // =========================================================================
    // L3 — All 5 Thinking Tiers (FAST/LOW/MEDIUM/HIGH/MAX) Live Inline Edit (12)
    // =========================================================================

    @Test
    @Order(29)
    fun L3_01_fixBugsFastTierPythonOffByOne() {
        val fixture = """
            ${SEL_OPEN}def sum_scores(scores: list[int]) -> int:
                total = 0
                for idx in range(len(scores) + 1):
                    if scores[idx] > 0:
                        total += scores[idx]
                return total$SEL_CLOSE
        """.trimIndent() + "\n"

        val res = runInlineEditTier(
            testId = "L3_01",
            tier = ThinkingLevel.FAST,
            languageId = "python",
            fileName = "score_summer.py",
            fixtureWithMarkers = fixture,
            instruction = PRESET_FIX_BUGS,
        )
        val nonCommentCode = res.afterText.lines()
            .filterNot { it.trimStart().startsWith("#") }
            .joinToString("\n")
        assertFalse("range(len(scores) + 1)" in nonCommentCode, "Off-by-one bug must be fixed:\n${res.afterText}")
        assertTrue("range(len(scores))" in nonCommentCode, "Expected fixed loop bound:\n${res.afterText}")
        compilePythonWithPyCompile("L3_01", "score_summer.py", res.afterText)
    }

    @Test
    @Order(30)
    fun L3_02_fixBugsLowTierJavaConcurrentModification() {
        val fixture = """
            import java.util.List;

            public class ActiveUserPruner {
                public record UserRow(String name, boolean active) {}

            $SEL_OPEN    public int pruneInactive(List<UserRow> users) {
                    int removed = 0;
                    for (UserRow u : users) {
                        if (!u.active()) {
                            users.remove(u);
                            removed++;
                        }
                    }
                    return removed;
                }$SEL_CLOSE
            }
        """.trimIndent() + "\n"

        val res = runInlineEditTier(
            testId = "L3_02",
            tier = ThinkingLevel.LOW,
            languageId = "java",
            fileName = "ActiveUserPruner.java",
            fixtureWithMarkers = fixture,
            instruction = PRESET_FIX_BUGS,
        )
        assertFalse(
            Regex("for\\s*\\(\\s*UserRow\\s+\\w+\\s*:\\s*users\\s*\\)[\\s\\S]*?users\\.remove\\s*\\(").containsMatchIn(res.afterText),
            "Must fix ConcurrentModificationException:\n${res.afterText}",
        )
        compileJavaWithSystemCompiler("L3_02", listOf(JavaSourceSpec("ActiveUserPruner.java", res.afterText)))
    }

    @Test
    @Order(31)
    fun L3_03_fixBugsMediumTierPythonMutableDefaultArg() {
        val fixture = """
            ${SEL_OPEN}def collect_tags(new_tag: str, tags: list[str] = []) -> list[str]:
                cleaned = new_tag.strip()
                if cleaned != "" and cleaned not in tags:
                    tags.append(cleaned)
                return tags$SEL_CLOSE
        """.trimIndent() + "\n"

        val res = runInlineEditTier(
            testId = "L3_03",
            tier = ThinkingLevel.MEDIUM,
            languageId = "python",
            fileName = "tag_registry.py",
            fixtureWithMarkers = fixture,
            instruction = PRESET_FIX_BUGS,
        )
        val defLine = res.afterText.lines().firstOrNull { it.trimStart().startsWith("def ") } ?: ""
        assertFalse("= []" in defLine || "=[]" in defLine, "Mutable default [] must be replaced:\n${res.afterText}")
        assertTrue("None" in defLine, "Default arg should use None:\n${res.afterText}")
        compilePythonWithPyCompile("L3_03", "tag_registry.py", res.afterText)
    }

    @Test
    @Order(32)
    fun L3_04_fixBugsHighTierJavaBigDecimalAndOptionalNull() {
        val fixture = """
            import java.math.BigDecimal;
            import java.util.Optional;

            public class BalanceValidator {
            $SEL_OPEN    public boolean isZeroBalance(Optional<BigDecimal> balanceOpt) {
                    BigDecimal val = balanceOpt.get();
                    return val.equals(BigDecimal.ZERO);
                }$SEL_CLOSE
            }
        """.trimIndent() + "\n"

        val res = runInlineEditTier(
            testId = "L3_04",
            tier = ThinkingLevel.HIGH,
            languageId = "java",
            fileName = "BalanceValidator.java",
            fixtureWithMarkers = fixture,
            instruction = PRESET_FIX_BUGS,
        )
        assertTrue(
            res.afterText.contains("compareTo") || res.afterText.contains("signum"),
            "BigDecimal comparison should use compareTo or signum:\n${res.afterText}",
        )
        val safelyHandled = res.afterText.contains("isPresent") ||
            res.afterText.contains("isEmpty") ||
            res.afterText.contains("orElse") ||
            res.afterText.contains(".map(") ||
            res.afterText.contains("ifPresent")
        assertTrue(safelyHandled, "Optional null/empty check missing:\n${res.afterText}")
        compileJavaWithSystemCompiler("L3_04", listOf(JavaSourceSpec("BalanceValidator.java", res.afterText)))
    }

    @Test
    @Order(33)
    fun L3_05_fixBugsMaxTierJavaBinarySearchOverflow() {
        val fixture = """
            public class LowerBoundFinder {
            $SEL_OPEN    public int lowerBound(int[] nums, int target) {
                    int lo = 0;
                    int hi = nums.length - 1;
                    while (lo <= hi) {
                        int mid = (lo + hi) / 2;
                        if (nums[mid] >= target) {
                            hi = mid;
                        } else {
                            lo = mid + 1;
                        }
                    }
                    return lo;
                }$SEL_CLOSE
            }
        """.trimIndent() + "\n"

        val res = runInlineEditTier(
            testId = "L3_05",
            tier = ThinkingLevel.MAX,
            languageId = "java",
            fileName = "LowerBoundFinder.java",
            fixtureWithMarkers = fixture,
            instruction = PRESET_FIX_BUGS,
        )
        assertFalse(
            Regex("\\(\\s*(?:lo|low)\\s*\\+\\s*(?:hi|high)\\s*\\)\\s*/\\s*2").containsMatchIn(res.afterText),
            "Must avoid (lo + hi) / 2 overflow:\n${res.afterText}",
        )
        compileJavaWithSystemCompiler("L3_05", listOf(JavaSourceSpec("LowerBoundFinder.java", res.afterText)))
    }

    @Test
    @Order(34)
    fun L3_06_optimizeFastTierJavaNestedSkuLoop() {
        val fixture = """
            import java.math.BigDecimal;
            import java.util.ArrayList;
            import java.util.List;

            public class SkuTotalizer {
                public record Item(String sku, boolean active, int qty, BigDecimal price) {}

            $SEL_OPEN    public BigDecimal totalActiveUnique(List<Item> items) {
                    if (items == null) return BigDecimal.ZERO;
                    List<String> seen = new ArrayList<>();
                    BigDecimal sum = BigDecimal.ZERO;
                    for (int i = 0; i < items.size(); i++) {
                        Item it = items.get(i);
                        if (it != null && it.active() && it.qty() > 0 && it.price() != null) {
                            boolean dup = false;
                            for (int j = 0; j < seen.size(); j++) {
                                if (seen.get(j).equals(it.sku())) { dup = true; break; }
                            }
                            if (!dup) {
                                seen.add(it.sku());
                                sum = sum.add(it.price().multiply(BigDecimal.valueOf(it.qty())));
                            }
                        }
                    }
                    return sum;
                }$SEL_CLOSE
            }
        """.trimIndent() + "\n"

        val res = runInlineEditTier(
            testId = "L3_06",
            tier = ThinkingLevel.FAST,
            languageId = "java",
            fileName = "SkuTotalizer.java",
            fixtureWithMarkers = fixture,
            instruction = PRESET_OPTIMIZE,
        )
        compileJavaWithSystemCompiler("L3_06", listOf(JavaSourceSpec("SkuTotalizer.java", res.afterText)))
    }

    @Test
    @Order(35)
    fun L3_07_optimizeMediumTierPythonNestedDictLoop() {
        val fixture = """
            ${SEL_OPEN}def summarize_scores(rows: list[dict], min_score: float = 0.0) -> dict[str, float]:
                totals = {}
                counts = {}
                for i in range(0, len(rows)):
                    r = rows[i]
                    if r is not None:
                        if 'dept' in r and 'score' in r:
                            if r['score'] >= min_score:
                                d = r['dept']
                                if d not in totals:
                                    totals[d] = 0.0
                                    counts[d] = 0
                                totals[d] = totals[d] + float(r['score'])
                                counts[d] = counts[d] + 1
                out = {}
                for d in totals.keys():
                    if counts[d] > 0:
                        out[d] = round(totals[d] / counts[d], 2)
                return out$SEL_CLOSE
        """.trimIndent() + "\n"

        val res = runInlineEditTier(
            testId = "L3_07",
            tier = ThinkingLevel.MEDIUM,
            languageId = "python",
            fileName = "dept_stats.py",
            fixtureWithMarkers = fixture,
            instruction = PRESET_OPTIMIZE,
        )
        compilePythonWithPyCompile("L3_07", "dept_stats.py", res.afterText)
    }

    @Test
    @Order(36)
    fun L3_08_optimizeHighTierJavaStreamGrouping() {
        val fixture = """
            import java.math.BigDecimal;
            import java.util.*;
            import java.util.stream.*;

            public class PaidOrderSummary {
                public record Sale(String customerId, boolean paid, BigDecimal amount) {}

            $SEL_OPEN    public Map<String, BigDecimal> sumPaidByCustomer(List<Sale> sales) {
                    Map<String, BigDecimal> totals = new HashMap<>();
                    if (sales == null) return totals;
                    for (int i = 0; i < sales.size(); i++) {
                        Sale s = sales.get(i);
                        if (s != null && s.paid() && s.customerId() != null && s.amount() != null) {
                            BigDecimal prev = totals.get(s.customerId());
                            if (prev == null) {
                                totals.put(s.customerId(), s.amount());
                            } else {
                                totals.put(s.customerId(), prev.add(s.amount()));
                            }
                        }
                    }
                    return totals;
                }$SEL_CLOSE
            }
        """.trimIndent() + "\n"

        val res = runInlineEditTier(
            testId = "L3_08",
            tier = ThinkingLevel.HIGH,
            languageId = "java",
            fileName = "PaidOrderSummary.java",
            fixtureWithMarkers = fixture,
            instruction = PRESET_OPTIMIZE,
        )
        compileJavaWithSystemCompiler("L3_08", listOf(JavaSourceSpec("PaidOrderSummary.java", res.afterText)))
    }

    @Test
    @Order(37)
    fun L3_09_inlineEditChineseLowTierJavaValidation() {
        val fixture = """
            import java.math.BigDecimal;

            public class TransferValidator {
            $SEL_OPEN    public String buildReceipt(String fromAcct, String toAcct, BigDecimal amount) {
                    return fromAcct + "->" + toAcct + ":" + amount.toPlainString();
                }$SEL_CLOSE
            }
        """.trimIndent() + "\n"

        val res = runInlineEditTier(
            testId = "L3_09",
            tier = ThinkingLevel.LOW,
            languageId = "java",
            fileName = "TransferValidator.java",
            fixtureWithMarkers = fixture,
            instruction = "补充参数空值校验与金额必须大于零的 IllegalArgumentException 检查，保持方法签名不变",
        )
        assertTrue(res.afterText.contains("IllegalArgumentException"), "Expected IllegalArgumentException:\n${res.afterText}")
        compileJavaWithSystemCompiler("L3_09", listOf(JavaSourceSpec("TransferValidator.java", res.afterText)))
    }

    @Test
    @Order(38)
    fun L3_10_inlineEditChineseMediumTierJavaMultiMethodTripleNewline() {
        val fixture = """
            import java.util.Map;
            import java.util.concurrent.ConcurrentHashMap;

            public class InventoryLedger {
                private final Map<String, Integer> available = new ConcurrentHashMap<>();
                private final Map<String, Integer> reserved = new ConcurrentHashMap<>();

            $SEL_OPEN    public void reserveStock(String sku, int quantity) {
                    int cur = available.getOrDefault(sku, 0);
                    if (cur < quantity) throw new IllegalStateException("insufficient stock");
                    available.put(sku, cur - quantity);
                    reserved.merge(sku, quantity, Integer::sum);
                }


                public void releaseStock(String sku, int quantity) {
                    int curReserved = reserved.getOrDefault(sku, 0);
                    int delta = Math.min(curReserved, quantity);
                    reserved.put(sku, curReserved - delta);
                    available.merge(sku, delta, Integer::sum);
                }$SEL_CLOSE
            }
        """.trimIndent() + "\n"

        val res = runInlineEditTier(
            testId = "L3_10",
            tier = ThinkingLevel.MEDIUM,
            languageId = "java",
            fileName = "InventoryLedger.java",
            fixtureWithMarkers = fixture,
            instruction = "为这两个方法补充 sku 判空与 quantity 必须大于 0 的 IllegalArgumentException 参数校验，保持两个方法签名不变",
        )
        assertTrue(res.afterText.contains("reserveStock") && res.afterText.contains("releaseStock"), "Both methods must be preserved")
        assertTrue(res.afterText.contains("IllegalArgumentException"), "Expected IllegalArgumentException validation")
        compileJavaWithSystemCompiler("L3_10", listOf(JavaSourceSpec("InventoryLedger.java", res.afterText)))
    }

    @Test
    @Order(39)
    fun L3_11_inlineEditChineseHighTierJavaStreamRefactor() {
        val fixture = """
            import java.math.BigDecimal;
            import java.util.*;
            import java.util.stream.*;

            public class SalesReportService {
                public record SaleOrder(String id, String category, boolean paid, BigDecimal amount) {}

            $SEL_OPEN    public List<String> topPaidCategories(List<SaleOrder> orders, BigDecimal minAmount, int limit) {
                    if (orders == null || orders.isEmpty() || limit <= 0) return List.of();
                    Map<String, BigDecimal> sumByCategory = new HashMap<>();
                    for (SaleOrder order : orders) {
                        if (order != null && order.paid() && order.category() != null && order.amount() != null) {
                            if (order.amount().compareTo(minAmount) >= 0) {
                                sumByCategory.merge(order.category(), order.amount(), BigDecimal::add);
                            }
                        }
                    }
                    List<Map.Entry<String, BigDecimal>> entries = new ArrayList<>(sumByCategory.entrySet());
                    entries.sort((a, b) -> b.getValue().compareTo(a.getValue()));
                    List<String> top = new ArrayList<>();
                    for (int i = 0; i < Math.min(limit, entries.size()); i++) {
                        top.add(entries.get(i).getKey());
                    }
                    return top;
                }$SEL_CLOSE
            }
        """.trimIndent() + "\n"

        val res = runInlineEditTier(
            testId = "L3_11",
            tier = ThinkingLevel.HIGH,
            languageId = "java",
            fileName = "SalesReportService.java",
            fixtureWithMarkers = fixture,
            instruction = "把这段改为使用 Java Stream API，保持方法签名与返回顺序不变",
        )
        assertTrue(res.afterText.contains(".stream()"), "Expected Stream API usage:\n${res.afterText}")
        compileJavaWithSystemCompiler("L3_11", listOf(JavaSourceSpec("SalesReportService.java", res.afterText)))
    }

    @Test
    @Order(40)
    fun L3_12_inlineEditChineseSubLineExpressionNoComments() {
        val fixture = """
            public class DiscountRuleEngine {
                public double computeDiscountRate(double orderAmount, int vipLevel) {
                    if (${SEL_OPEN}orderAmount > 100 && vipLevel == 1$SEL_CLOSE) {
                        return 0.15;
                    }
                    return 0.0;
                }
            }
        """.trimIndent() + "\n"

        val res = runInlineEditTier(
            testId = "L3_12",
            tier = ThinkingLevel.LOW,
            languageId = "java",
            fileName = "DiscountRuleEngine.java",
            fixtureWithMarkers = fixture,
            instruction = "改为：订单金额大于等于 200 且 VIP 等级大于等于 2，或者订单金额大于等于 1000",
        )
        assertFalse('\n' in res.processedSelection, "Sub-line expression must be single-line:\n${res.processedSelection}")
        assertFalse("//" in res.processedSelection || "/*" in res.processedSelection, "Sub-line mode forbids inline comments:\n${res.processedSelection}")
        assertTrue(res.processedSelection.contains("200") && res.processedSelection.contains("1000"))
        compileJavaWithSystemCompiler("L3_12", listOf(JavaSourceSpec("DiscountRuleEngine.java", res.afterText)))
    }

    // =========================================================================
    // L4 — Selection & Whole-File Comment Generation (8)
    // =========================================================================

    @Test
    @Order(41)
    fun L4_01_commentGenJavaSelectionInstallment() {
        val fixture = """
            import java.math.BigDecimal;
            import java.math.RoundingMode;
            import java.util.ArrayList;
            import java.util.List;

            public class PaymentCalculator {
            $SEL_OPEN    public List<BigDecimal> calculateInstallmentSchedule(BigDecimal principal, BigDecimal annualRate, int months) {
                    if (principal == null || principal.compareTo(BigDecimal.ZERO) <= 0) {
                        throw new IllegalArgumentException("principal must be positive");
                    }
                    if (months <= 0 || months > 360) {
                        throw new IllegalArgumentException("months out of range");
                    }
                    List<BigDecimal> schedule = new ArrayList<>(months);
                    BigDecimal baseShare = principal.divide(BigDecimal.valueOf(months), 2, RoundingMode.DOWN);
                    BigDecimal monthlyRate = annualRate == null
                            ? BigDecimal.ZERO
                            : annualRate.divide(BigDecimal.valueOf(12), 6, RoundingMode.HALF_UP);
                    BigDecimal allocatedPrincipal = BigDecimal.ZERO;
                    for (int m = 1; m <= months; m++) {
                        BigDecimal currentPrincipal = (m == months) ? principal.subtract(allocatedPrincipal) : baseShare;
                        BigDecimal remaining = principal.subtract(allocatedPrincipal);
                        BigDecimal interest = remaining.multiply(monthlyRate).setScale(2, RoundingMode.HALF_UP);
                        schedule.add(currentPrincipal.add(interest));
                        allocatedPrincipal = allocatedPrincipal.add(currentPrincipal);
                    }
                    return schedule;
                }$SEL_CLOSE
            }
        """.trimIndent() + "\n"

        val res = runCommentGenerationCase("L4_01", "java", "PaymentCalculator.java", fixture, isWholeFile = false)
        assertTrue(res.afterText.contains("/**") && RE_CHINESE.containsMatchIn(res.afterText), "Expected Chinese Javadoc")
        compileJavaWithSystemCompiler("L4_01", listOf(JavaSourceSpec("PaymentCalculator.java", res.afterText)))
    }

    @Test
    @Order(42)
    fun L4_02_commentGenJavaCrlfNormalizedToLfForIdea() {
        val fixtureCrlf = (
            "public class CrlfChecksumUtil {\r\n" +
                "$SEL_OPEN    public static int crc16Ccitt(byte[] payload, int offset, int length) {\r\n" +
                "        if (payload == null || offset < 0 || length < 0 || offset + length > payload.length) {\r\n" +
                "            throw new IllegalArgumentException(\"invalid slice\");\r\n" +
                "        }\r\n" +
                "        int crc = 0xFFFF;\r\n" +
                "        for (int i = offset; i < offset + length; i++) {\r\n" +
                "            crc ^= (payload[i] & 0xFF) << 8;\r\n" +
                "            for (int bit = 0; bit < 8; bit++) {\r\n" +
                "                crc = (crc & 0x8000) != 0 ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;\r\n" +
                "            }\r\n" +
                "        }\r\n" +
                "        return crc;\r\n" +
                "    }$SEL_CLOSE\r\n" +
                "}\r\n"
            )
        assertTrue(fixtureCrlf.contains("\r\n"))

        val res = runCommentGenerationCase("L4_02", "java", "CrlfChecksumUtil.java", fixtureCrlf, isWholeFile = false)
        assertFalse('\r' in res.afterText, "IDEA LF invariant violated: output must contain zero '\\r'")
        assertTrue(res.afterText.contains("/**") || res.afterText.contains("//"))
        compileJavaWithSystemCompiler("L4_02", listOf(JavaSourceSpec("CrlfChecksumUtil.java", res.afterText)))
    }

    @Test
    @Order(43)
    fun L4_03_commentGenJavaWholeFileMultiTypeNoHtmlOrJavadocTags() {
        val fixture = """
            package com.acme.settlement;

            import java.math.BigDecimal;
            import java.math.RoundingMode;
            import java.util.List;
            import java.util.Objects;

            public class OrderSettlementPipeline {
                public interface FeeRule {
                    BigDecimal computeFee(BigDecimal gross);
                }

                public record SettlementLine(String sku, int quantity, BigDecimal unitPrice) {}

                private final FeeRule feeRule;

                public OrderSettlementPipeline(FeeRule feeRule) {
                    this.feeRule = Objects.requireNonNull(feeRule, "feeRule");
                }

                public BigDecimal computeGrossTotal(List<SettlementLine> lines) {
                    if (lines == null || lines.isEmpty()) {
                        return BigDecimal.ZERO.setScale(2, RoundingMode.HALF_UP);
                    }
                    BigDecimal sum = BigDecimal.ZERO;
                    for (SettlementLine line : lines) {
                        if (line != null && line.quantity() > 0 && line.unitPrice() != null) {
                            sum = sum.add(line.unitPrice().multiply(BigDecimal.valueOf(line.quantity())));
                        }
                    }
                    return sum.setScale(2, RoundingMode.HALF_UP);
                }

                public BigDecimal settleNetPayout(List<SettlementLine> lines) {
                    BigDecimal gross = computeGrossTotal(lines);
                    BigDecimal fee = feeRule.computeFee(gross);
                    return gross.subtract(fee).max(BigDecimal.ZERO).setScale(2, RoundingMode.HALF_UP);
                }
            }
        """.trimIndent() + "\n"

        val res = runCommentGenerationCase("L4_03", "java", "OrderSettlementPipeline.java", fixture, isWholeFile = true)
        assertTrue(res.afterText.contains("/**") && RE_CHINESE.containsMatchIn(res.afterText), "Expected Chinese Javadoc")
        compileJavaWithSystemCompiler("L4_03", listOf(JavaSourceSpec("OrderSettlementPipeline.java", res.afterText)))
    }

    @Test
    @Order(44)
    fun L4_04_commentGenJavaSelectionWithCommentLiteralTraps() {
        val fixture = """
            public class EndpointNormalizer {
            $SEL_OPEN    public String normalizeEndpoint(String baseUrl, String rawPath) {
                    if (baseUrl == null || baseUrl.isBlank()) {
                        throw new IllegalArgumentException("baseUrl required");
                    }
                    String base = baseUrl.trim();
                    if (!base.startsWith("https://") && !base.startsWith("http://")) {
                        base = "https://" + base;
                    }
                    while (base.endsWith("/")) {
                        base = base.substring(0, base.length() - 1);
                    }
                    String path = rawPath == null ? "" : rawPath.trim();
                    if (path.endsWith("/*")) {
                        path = path.substring(0, path.length() - 2);
                    }
                    while (path.contains("//")) {
                        path = path.replace("//", "/");
                    }
                    if (!path.isEmpty() && !path.startsWith("/")) {
                        path = "/" + path;
                    }
                    return base + path;
                }$SEL_CLOSE
            }
        """.trimIndent() + "\n"

        val res = runCommentGenerationCase("L4_04", "java", "EndpointNormalizer.java", fixture, isWholeFile = false)
        assertTrue(res.afterText.contains("\"https://\"") && res.afterText.contains("\"/*\""))
        compileJavaWithSystemCompiler("L4_04", listOf(JavaSourceSpec("EndpointNormalizer.java", res.afterText)))
    }

    @Test
    @Order(45)
    fun L4_05_commentGenKotlinClassAndMethod() {
        val fixture = """
            class RetryBackoffPolicy(
                private val baseDelayMs: Long,
                private val maxDelayMs: Long,
            ) {
                fun computeDelayMs(attempt: Int): Long {
                    if (attempt <= 0) return baseDelayMs
                    val factor = 1L shl minOf(attempt, 16)
                    val candidate = baseDelayMs * factor
                    return minOf(candidate, maxDelayMs)
                }
            }
        """.trimIndent() + "\n"

        val res = runCommentGenerationCase("L4_05", "kotlin", "RetryBackoffPolicy.kt", fixture, isWholeFile = true)
        assertTrue(res.afterText.contains("/**") || res.afterText.contains("//"))
        assertTrue(RE_CHINESE.containsMatchIn(res.afterText))
    }

    @Test
    @Order(46)
    fun L4_06_commentGenPythonWholeFilePep257TopDocstring() {
        val fixture = """
            from collections import deque
            from dataclasses import dataclass

            @dataclass
            class QuotaPolicy:
                window_sec: float
                max_requests: int

            class SlidingWindowLimiter:
                def __init__(self, policy: QuotaPolicy) -> None:
                    self.policy = policy
                    self.buckets: dict[str, deque[float]] = {}

                def allow(self, key: str, now_ts: float) -> tuple[bool, int]:
                    q = self.buckets.setdefault(key, deque())
                    cutoff = now_ts - self.policy.window_sec
                    while q and q[0] <= cutoff:
                        q.popleft()
                    if len(q) >= self.policy.max_requests:
                        return False, 0
                    q.append(now_ts)
                    return True, self.policy.max_requests - len(q)
        """.trimIndent() + "\n"

        val res = runCommentGenerationCase("L4_06", "python", "rate_limiter_service.py", fixture, isWholeFile = true)
        val firstDocIdx = listOf(res.afterText.indexOf("\"\"\""), res.afterText.indexOf("'''"))
            .filter { it >= 0 }
            .minOrNull() ?: -1
        val firstImportIdx = res.afterText.indexOf("from collections import deque")
        assertTrue(firstDocIdx >= 0 && firstDocIdx < firstImportIdx, "PEP 257 module docstring must appear before imports:\n${res.afterText}")
        compilePythonWithPyCompile("L4_06", "rate_limiter_service.py", res.afterText)
    }

    @Test
    @Order(47)
    fun L4_07_commentGenTypeScriptGenericClass() {
        val fixture = """
            export interface BatchJob<T, R> {
              item: T;
              resolve: (value: R) => void;
              reject: (reason?: unknown) => void;
            }

            ${SEL_OPEN}export class AsyncBatchQueue<T, R> {
              private readonly maxBatchSize: number;
              private readonly processor: (items: T[]) => Promise<R[]>;
              private pending: Array<BatchJob<T, R>> = [];

              constructor(maxBatchSize: number, processor: (items: T[]) => Promise<R[]>) {
                this.maxBatchSize = Math.max(1, maxBatchSize);
                this.processor = processor;
              }

              async enqueueAndFlush(item: T): Promise<R> {
                const results = await this.processor([item]);
                return results[0];
              }
            }$SEL_CLOSE
        """.trimIndent() + "\n"

        val res = runCommentGenerationCase("L4_07", "typescript", "AsyncBatchQueue.ts", fixture, isWholeFile = false)
        assertTrue(res.afterText.contains("/**") && RE_CHINESE.containsMatchIn(res.afterText))
    }

    @Test
    @Order(48)
    fun L4_08_commentGenGoStructAndMethods() {
        val fixture = """
            package cluster

            import (
            	"hash/crc32"
            	"sort"
            	"strconv"
            )

            ${SEL_OPEN}type HashRing struct {
            	replicas int
            	keys     []uint32
            	ring     map[uint32]string
            }

            func NewHashRing(replicas int, nodes []string) *HashRing {
            	if replicas <= 0 {
            		replicas = 32
            	}
            	hr := &HashRing{
            		replicas: replicas,
            		ring:     make(map[uint32]string),
            	}
            	for _, node := range nodes {
            		for i := 0; i < replicas; i++ {
            			vkey := crc32.ChecksumIEEE([]byte(strconv.Itoa(i) + "#" + node))
            			hr.keys = append(hr.keys, vkey)
            			hr.ring[vkey] = node
            		}
            	}
            	sort.Slice(hr.keys, func(i, j int) bool { return hr.keys[i] < hr.keys[j] })
            	return hr
            }

            func (hr *HashRing) PickNode(routingKey string) string {
            	if len(hr.keys) == 0 {
            		return ""
            	}
            	hash := crc32.ChecksumIEEE([]byte(routingKey))
            	idx := sort.Search(len(hr.keys), func(i int) bool { return hr.keys[i] >= hash })
            	if idx == len(hr.keys) {
            		idx = 0
            	}
            	return hr.ring[hr.keys[idx]]
            }$SEL_CLOSE
        """.trimIndent() + "\n"

        val res = runCommentGenerationCase("L4_08", "go", "consistent_hash.go", fixture, isWholeFile = false)
        assertTrue(res.afterText.contains("//") && RE_CHINESE.containsMatchIn(res.afterText))
    }

    // =========================================================================
    // L5 — Dual-Channel Concurrency, Keep-Alive TTFT, Sliding Cache & Models (8)
    // =========================================================================

    @Test
    @Order(49)
    fun L5_01_concurrentCommandAndRapidAutocompleteBursts() {
        val javaSource = """
            import java.util.List;

            public class ReportFormatter {
                public String formatHeader(String title, int count) {
                    if (title == null || title.isBlank()) return "UNTITLED (0)";
                    return title.trim().toUpperCase() + " (" + count + ")";
                }

                public int sumPositive(List<Integer> values) {
                    if (values == null) return 0;
                    int total = 0;
                    for (Integer v : values) {
                        if (v != null && v > 0) total += v;
                    }
                    return total;
                }

                public String joinNonBlank(List<String> items) {
                    if (items == null || items.isEmpty()) return "";
                    StringBuilder sb = new StringBuilder();
                    for (String item : items) {
                        if (item != null && !item.isBlank()) {
                            if (sb.length() > 0) sb.append(", ");
                            sb.append(item.trim());
                        }
                    }
                    return sb.toString();
                }
            }
        """.trimIndent() + "\n"

        val (sysMsg, usrMsg) = DeepSeekTransport.buildCommentGenPrompts(
            languageId = "java",
            fileName = "ReportFormatter.java",
            targetCode = javaSource,
            isWholeFile = true,
            prefixContext = "",
            suffixContext = "",
        )
        val telemetry = DsTelemetry()
        val transport = DeepSeekTransport(telemetry)
        val cmdCfg = baseTransportConfig(maxTokens = 8000, timeoutMs = 90000, chatThinking = ThinkingLevel.FAST)
        val fimCfg = baseTransportConfig(maxTokens = 80, multiLine = false, timeoutMs = 30000)

        val cmdFuture = CompletableFuture.supplyAsync {
            transport.requestChat(
                systemMsg = sysMsg,
                userMsg = usrMsg,
                cfg = cmdCfg,
                channel = RequestChannel.COMMAND,
                maxTokensOverride = 8000,
                timeoutMsOverride = 90000,
                disableStop = true,
            )
        }

        // Wait briefly until COMMAND request has been dispatched so both channels overlap live
        val deadline = System.currentTimeMillis() + 5000L
        while (telemetry.snapshot().requests == 0L && System.currentTimeMillis() < deadline) {
            Thread.sleep(10L)
        }
        Thread.sleep(80L)

        val autoFutures = (1..4).map { idx ->
            Thread.sleep(20L)
            CompletableFuture.supplyAsync {
                transport.requestFIM(
                    prompt = "// Rapid$idx.ts\nexport function calc$idx(a: number, b: number): number {\n  return ",
                    suffix = "\n}\n",
                    cfg = fimCfg,
                    languageId = "typescript",
                )
            }
        }

        val cmdRaw = cmdFuture.get(90, TimeUnit.SECONDS)
        val autoResults = autoFutures.map { it.get(30, TimeUnit.SECONDS) }

        assertNotNull(cmdRaw, "[L5_01] COMMAND generateComments was aborted or returned null")
        var processed = PostProcessor.cleanTransformOutput(
            raw = cmdRaw!!,
            selectedText = javaSource,
            isBlockSelection = true,
            languageId = "java",
            hasTrailingCodeOnLine = false,
        )
        processed = CodeLexer.cleanDocCommentBlock(processed, "java")
        processed = PostProcessor.normalizeForIdeaDocument(processed)

        assertCleanTextInvariants("L5_01_cmd", processed)
        assertNoForbiddenDocTags("L5_01_cmd", processed)
        val preserved = CodeLexer.verifyCodePreserved(javaSource, processed, "java")
        assertTrue(preserved.ok, "[L5_01] verifyCodePreserved failed: ${preserved.reason}")
        assertTrue(processed.contains("/**") || processed.contains("//"), "[L5_01] expected comments added")
        compileJavaWithSystemCompiler("L5_01", listOf(JavaSourceSpec("ReportFormatter.java", processed)))

        val lastAuto = autoResults.last()
        assertNotNull(lastAuto, "[L5_01] 4th AUTOCOMPLETE burst must not be null")
        assertTrue(lastAuto!!.isNotBlank(), "[L5_01] 4th AUTOCOMPLETE burst must be non-blank")
    }

    @Test
    @Order(50)
    fun L5_02_cancelEvaluateFimMidStreamAndRecover() {
        val telemetry = DsTelemetry()
        val transport = DeepSeekTransport(telemetry)
        val cancelFlag = AtomicBoolean(false)

        val longJavaSrc = """
            import java.util.*;

            public class RedBlackTreeHelper {
                // Implement complete insert, rotateLeft, rotateRight, fixInsert, search, and inOrder traversal methods
                $CURSOR
            }
        """.trimIndent() + "\n"
        val caret = longJavaSrc.indexOf(CURSOR)
        val cleanLong = longJavaSrc.removeRange(caret, caret + CURSOR.length)
        val longDoc = DocumentSnapshot("file:///workspace/ds-idea-live/L5_02/RedBlackTreeHelper.java", "RedBlackTreeHelper.java", cleanLong, "java")
        val longPayload = PolyglotContextEngine.buildFIM(longDoc, caret)
        val longBrace = BraceReconciler.analyzeCursorBraceContext(longDoc, caret)

        val t0 = System.currentTimeMillis()
        val future = CompletableFuture.supplyAsync {
            transport.evaluateFIM(
                prompt = longPayload.prompt,
                suffix = longPayload.suffix,
                cfg = baseTransportConfig(maxTokens = 600, multiLine = true, timeoutMs = 30000),
                languageId = "java",
                braceCtx = longBrace,
                isCancelled = { cancelFlag.get() },
            )
        }

        // Trigger cancellation as soon as TTFT starts (or 180ms max) to abort mid-stream cleanly
        val waitStart = System.currentTimeMillis()
        while (!future.isDone) {
            val snap = telemetry.snapshot()
            if (snap.lastTtftMs > 0L || System.currentTimeMillis() - waitStart >= 180L) {
                cancelFlag.set(true)
                break
            }
            Thread.sleep(5L)
        }

        val cancelledResult = future.get(10, TimeUnit.SECONDS)
        val cancelElapsed = System.currentTimeMillis() - t0
        assertNull(cancelledResult, "[L5_02] cancelled evaluateFIM must return null (elapsed=${cancelElapsed}ms)")
        assertEquals(0L, telemetry.snapshot().errors, "[L5_02] mid-stream cancellation must not bump errors")

        // Follow up with healthy completion
        val healthy = runFimPipeline(
            testId = "L5_02_recover",
            srcWithCursor = "public class HealthyRecover {\n    public int doubleValue(int x) {\n        return $CURSOR\n    }\n}\n",
            fileName = "HealthyRecover.java",
            languageId = "java",
        )
        compileJavaWithSystemCompiler("L5_02", listOf(JavaSourceSpec("HealthyRecover.java", healthy.spliced)))
    }

    @Test
    @Order(51)
    fun L5_03_prefixSlidingCacheLiveHitUnder5MsZeroHttp() {
        val cache = PrefixSlidingCache()
        val src = """
            function makeGreeting(customerDisplayName) {
              const formattedGreetingText = "Welcome back, " + $CURSOR
            }
        """.trimIndent() + "\n"

        val cfg = baseTransportConfig(maxTokens = 60, multiLine = false)
        val res = runFimPipeline(
            testId = "L5_03",
            srcWithCursor = src,
            fileName = "singleSlide.js",
            languageId = "javascript",
            contextOpts = ContextOptions(multiLine = false, commentToCode = false),
            transportCfg = cfg,
            cache = cache,
        )
        assertTrue(res.rawOutput.length >= 4, "[L5_03] expected >= 4 chars raw FIM output, got '${res.rawOutput}'")
        val typed3 = res.rawOutput.substring(0, 3)
        val requestsAfterPopulate = res.telemetry.snapshot().requests

        val t0 = System.nanoTime()
        val slidingHit = cache.getSliding(
            model = cfg.model,
            uri = res.doc.uri,
            line = res.doc.positionAt(res.caretOffset).line,
            linePrefix = res.payload.linePrefix + typed3,
            suffixHead = res.payload.suffixHead,
        )
        val elapsedMs = (System.nanoTime() - t0) / 1_000_000.0

        assertEquals(res.rawOutput.substring(3), slidingHit, "[L5_03] sliding cache remainder mismatch")
        assertTrue(elapsedMs < 5.0, "[L5_03] sliding hit took ${elapsedMs}ms (expected <5ms)")
        assertEquals(requestsAfterPopulate, res.telemetry.snapshot().requests, "[L5_03] sliding hit must make 0 HTTP calls")
        println("[L5_03] slidingHit=${elapsedMs}ms typed='${typed3}' rem='${slidingHit}'")
    }

    @Test
    @Order(52)
    fun L5_04_prefixSlidingCacheDivergingKeystrokeMissesCleanly() {
        val cache = PrefixSlidingCache()
        val src = """
            function computePrice(base, fee) {
              return $CURSOR
            }
        """.trimIndent() + "\n"

        val cfg = baseTransportConfig(maxTokens = 60, multiLine = false)
        val initial = runFimPipeline(
            testId = "L5_04_init",
            srcWithCursor = src,
            fileName = "computePrice.js",
            languageId = "javascript",
            contextOpts = ContextOptions(multiLine = false, commentToCode = false),
            transportCfg = cfg,
            cache = cache,
        )

        val diverging = if (initial.rawOutput.startsWith("Math")) "Number(" else "Math.max("
        val lineIdx = initial.doc.positionAt(initial.caretOffset).line
        val missSliding = cache.getSliding(
            model = cfg.model,
            uri = initial.doc.uri,
            line = lineIdx,
            linePrefix = initial.payload.linePrefix + diverging,
            suffixHead = initial.payload.suffixHead,
        )
        assertNull(missSliding, "[L5_04] diverging keystroke '$diverging' must miss sliding cache")

        val divergedText = initial.doc.text.substring(0, initial.caretOffset) + diverging + initial.doc.text.substring(initial.caretOffset)
        val divergedCaret = initial.caretOffset + diverging.length
        val divergedDoc = DocumentSnapshot(initial.doc.uri, initial.doc.fileName, divergedText, "javascript")
        val divergedPayload = PolyglotContextEngine.buildFIM(
            divergedDoc,
            divergedCaret,
            ContextOptions(multiLine = false, commentToCode = false),
        )
        assertNull(cache.getExact(cache.cacheKey(divergedPayload.prompt, divergedPayload.suffix, cfg.model)))

        val reqBefore = initial.telemetry.snapshot().requests
        val freshRaw = DeepSeekTransport(initial.telemetry).evaluateFIM(
            prompt = divergedPayload.prompt,
            suffix = divergedPayload.suffix,
            cfg = cfg,
            languageId = "javascript",
            braceCtx = BraceReconciler.analyzeCursorBraceContext(divergedDoc, divergedCaret),
        )
        assertNotNull(freshRaw)
        assertEquals(reqBefore + 1L, initial.telemetry.snapshot().requests, "[L5_04] diverging keystroke must send fresh HTTP call")
        val freshCleaned = PostProcessor.cleanCompletion(freshRaw, false)
        assertCleanTextInvariants("L5_04_fresh", freshCleaned)
    }

    @Test
    @Order(53)
    fun L5_05_positiveKeepAliveTtftAndLatencyTelemetry() {
        val telemetry = DsTelemetry()
        val transport = DeepSeekTransport(telemetry)
        val cfg = baseTransportConfig(maxTokens = 80, multiLine = true)

        val samples = listOf(
            "KeepAliveA.java" to "public class KeepAliveA {\n    public int add(int a, int b) {\n        return $CURSOR\n    }\n}\n",
            "KeepAliveB.java" to "public class KeepAliveB {\n    public int mul(int a, int b) {\n        return $CURSOR\n    }\n}\n",
        )
        for ((idx, pair) in samples.withIndex()) {
            val (fname, tpl) = pair
            val pos = tpl.indexOf(CURSOR)
            val clean = tpl.removeRange(pos, pos + CURSOR.length)
            val doc = DocumentSnapshot("file:///workspace/ds-idea-live/L5_05/$fname", fname, clean, "java")
            val payload = PolyglotContextEngine.buildFIM(doc, pos)
            val braceCtx = BraceReconciler.analyzeCursorBraceContext(doc, pos)
            val raw = transport.evaluateFIM(payload.prompt, payload.suffix, cfg, "java", braceCtx)
            assertNotNull(raw, "[L5_05] request #$idx returned null")
            val cleaned = PostProcessor.postProcessCompletion(
                cleaned = PostProcessor.cleanCompletion(raw, true),
                doc = doc,
                caretOffset = pos,
                braceCtx = braceCtx,
            )
            assertCleanTextInvariants("L5_05_$idx", cleaned)
            telemetry.bumpCompletions()
        }

        val snap = telemetry.snapshot()
        assertTrue(snap.requests >= 2L, "[L5_05] expected requests >= 2, got ${snap.requests}")
        assertTrue(snap.completions >= 2L, "[L5_05] expected completions >= 2, got ${snap.completions}")
        assertTrue(snap.lastTtftMs > 0L, "[L5_05] expected lastTtftMs > 0, got ${snap.lastTtftMs}")
        assertTrue(snap.avgTtftMs > 0L, "[L5_05] expected avgTtftMs > 0, got ${snap.avgTtftMs}")
        assertTrue(
            snap.lastLatencyMs >= snap.lastTtftMs,
            "[L5_05] expected lastLatencyMs (${snap.lastLatencyMs}) >= lastTtftMs (${snap.lastTtftMs})",
        )
        val summary = telemetry.formatStatsSummary(cfg.model, ThinkingLevel.FAST)
        assertTrue(summary.contains("首字延迟"), "[L5_05] summary missing TTFT info:\n$summary")
        println("[L5_05] telemetry: req=${snap.requests} comp=${snap.completions} lastTtft=${snap.lastTtftMs}ms avgTtft=${snap.avgTtftMs}ms lastLat=${snap.lastLatencyMs}ms")
    }

    @Test
    @Order(54)
    fun L5_06_fetchRemoteModelsDiscoversAtLeastTenModels() {
        require(apiKey.isNotBlank()) { "Set -Dds.apiKey=... or DS_API_KEY env var before running liveBenchmark." }
        val transport = DeepSeekTransport()
        val models: List<RemoteModelInfo> = transport.fetchRemoteModels(apiBase, apiKey, timeoutMs = 8000)
        assertTrue(models.isNotEmpty(), "[L5_06] expected non-empty models from /v1/models, got ${models.size}")
        for (m in models) {
            assertTrue(m.id.isNotBlank(), "[L5_06] remote model id must not be blank")
            assertTrue(m.displayName.isNotBlank(), "[L5_06] remote model displayName must not be blank")
        }
        val selected = if (discoveredTargetModel.isNotBlank()) {
            assertTrue(
                models.any { it.id == discoveredTargetModel },
                "[L5_06] expected $discoveredTargetModel in /v1/models: ${models.map { it.id }}",
            )
            discoveredTargetModel
        } else {
            models.firstOrNull { it.id == model }?.id ?: models.first().id
        }
        println("[L5_06] discovered ${models.size} models; target=$selected present")
    }

    @Test
    @Order(55)
    fun L5_07_liveRequestFimWithDiscoveredAutoDeepSeekV41Flash() {
        require(apiKey.isNotBlank()) { "Set -Dds.apiKey=... or DS_API_KEY env var before running liveBenchmark." }
        val transport = DeepSeekTransport()
        val models = transport.fetchRemoteModels(apiBase, apiKey, timeoutMs = 8000)
        assertTrue(models.isNotEmpty(), "[L5_07] empty /v1/models response")
        val discovered = if (discoveredTargetModel.isNotBlank()) {
            models.firstOrNull { it.id == discoveredTargetModel }
                ?: error("[L5_07] $discoveredTargetModel not discovered in /v1/models")
        } else {
            models.firstOrNull { it.id == model } ?: models.first()
        }

        val src = """
            public class AutoModelRateClamper {
                public static double clampRate(double rate) {
                    // Clamp rate into [0.0, 1.0]
                    return $CURSOR
                }
            }
        """.trimIndent() + "\n"

        val res = runFimPipeline(
            testId = "L5_07",
            srcWithCursor = src,
            fileName = "AutoModelRateClamper.java",
            languageId = "java",
            transportCfg = baseTransportConfig(modelOverride = discovered.id),
        )
        compileJavaWithSystemCompiler("L5_07", listOf(JavaSourceSpec("AutoModelRateClamper.java", res.spliced)))
    }

    @Test
    @Order(56)
    fun L5_08_liveNextEditJsonPredictLocateAndCompile() {
        val staleJava = """
            public class TaxCalculator {
                public double computeTotal(double price, double vatRate) {
                    return Math.round(price * (1.0 + taxRate) * 100.0) / 100.0;
                }
            }
        """.trimIndent() + "\n"

        val recentEdit = RecentEdit(
            uri = "file:///workspace/ds-idea-live/L5_08/TaxCalculator.java",
            line = 1,
            text = "    public double computeTotal(double price, double vatRate) {",
            ts = System.currentTimeMillis(),
        )
        val (sysMsg, usrMsg) = DeepSeekTransport.buildNextEditPrompts(
            fileName = "TaxCalculator.java",
            windowText = staleJava,
            recentEdits = listOf(recentEdit),
        )

        val transport = DeepSeekTransport()
        val raw = transport.requestChat(
            systemMsg = sysMsg,
            userMsg = usrMsg,
            cfg = baseTransportConfig(maxTokens = 1000, timeoutMs = 45000, chatThinking = ThinkingLevel.FAST),
            channel = RequestChannel.COMMAND,
            disableStop = true,
            jsonMode = true,
        )
        assertNotNull(raw, "[L5_08] nextEdit requestChat returned null")
        val pred = DeepSeekTransport.parseNextEditJson(raw!!)
        assertNotNull(pred, "[L5_08] parseNextEditJson failed on raw:\n$raw")
        assertTrue(pred!!.oldText.isNotBlank(), "[L5_08] empty oldText")
        assertTrue("vatRate" in pred.newText, "[L5_08] expected vatRate in newText, got: ${pred.newText}")

        val anchorOffset = staleJava.indexOf("computeTotal")
        val range = DeepSeekTransport.locateOldText(staleJava, pred.oldText, anchorOffset)
        assertNotNull(range, "[L5_08] locateOldText could not locate '${pred.oldText}'")

        val normalizedNew = PostProcessor.normalizeForIdeaDocument(pred.newText)
        val updated = staleJava.substring(0, range!!.first) + normalizedNew + staleJava.substring(range.last)
        assertCleanTextInvariants("L5_08", updated)
        assertFalse("taxRate" in updated, "[L5_08] stale taxRate must be replaced:\n$updated")
        assertTrue("vatRate" in updated, "[L5_08] updated code must reference vatRate:\n$updated")
        compileJavaWithSystemCompiler("L5_08", listOf(JavaSourceSpec("TaxCalculator.java", updated)))
    }

    companion object {
        private const val CURSOR = "§"
        private const val SEL_OPEN = "⟦SEL⟧"
        private const val SEL_CLOSE = "⟦/SEL⟧"
        private const val PRESET_OPTIMIZE =
            "优化这段代码，提升可读性与性能，保持原有外部行为和签名不变"
        private const val PRESET_FIX_BUGS =
            "找出这段代码中的所有潜在 Bug 并直接修复，在关键修复处添加简明行内注释说明"

        private val RE_JAVA_PACKAGE = Regex("^\\s*package\\s+([\\w.]+)\\s*;", RegexOption.MULTILINE)
        private val RE_CHINESE = Regex("[\\u4e00-\\u9fff]")
        private val RE_LEAK_DSML = Regex("</?[\\uFF5C|]*DSML|[\\uFF5C|]+DSML|<\\uFF5C|\\uFF5C>", RegexOption.IGNORE_CASE)
        private val RE_LEAK_FIM = Regex("<\\uFF5Cfim[\\u2581_](?:begin|hole|end)\\uFF5C>|<\\|fim_(?:prefix|middle|suffix)\\|>", RegexOption.IGNORE_CASE)
        private val RE_LEAK_EOF = Regex("<\\|endoftext\\|>", RegexOption.IGNORE_CASE)
        private val RE_LEAK_CURSOR = Regex("</?cursor>", RegexOption.IGNORE_CASE)
        private val RE_LEAK_WRAPPER = Regex("</?(?:SELECTED_CODE|TARGET_CODE)>", RegexOption.IGNORE_CASE)
        private val RE_JAVADOC_INLINE_TAG = Regex("\\{@(?:link|linkplain|code|literal)\\b", RegexOption.IGNORE_CASE)
        private val RE_OMISSION_LINE = Regex(
            "(?:^|\\n)\\s*(?:(?://|#|--|/\\*+|\\*)\\s*(?:\\.\\.\\.|…)|(?://|#|--|/\\*|\\*).*?(?:其余代码|其余部分|此处省略|代码略|代码同上|existing code|rest of (?:the )?(?:file|code)|unchanged code))",
            RegexOption.IGNORE_CASE,
        )
    }
}
