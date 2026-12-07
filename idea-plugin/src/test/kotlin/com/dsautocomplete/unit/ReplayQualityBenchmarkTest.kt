package com.dsautocomplete.unit

import com.dsautocomplete.core.context.CompletionScopePlanner
import com.dsautocomplete.core.context.ContextOptions
import com.dsautocomplete.core.context.PolyglotContextEngine
import com.dsautocomplete.core.lexer.BraceReconciler
import com.dsautocomplete.core.lexer.CodeLexer
import com.dsautocomplete.core.model.CompletionLengthMode
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.core.model.PostProcessOptions
import com.dsautocomplete.core.postprocess.PostProcessor
import com.dsautocomplete.core.transport.MiniJson
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Assertions.fail
import org.junit.jupiter.api.Test
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.util.Locale
import kotlin.math.ceil

class ReplayQualityBenchmarkTest {

    companion object {
        private const val CURSOR_MARKER = "<CURSOR>"
        private val REQUIRED_CATEGORIES = setOf(
            "anti_dup_main",
            "brace_balance",
            "auto_pair",
            "indent_align",
            "dup_import_ann",
            "scope_boundary",
            "streaming_clean",
            "semicolon_heal",
        )
    }

    private data class ReplayCaseResult(
        val id: String,
        val category: String,
        val languageId: String,
        val mode: String,
        val passed: Boolean,
        val failures: List<String>,
        val latencyMs: Double,
        val estimatedPromptTokens: Int,
        val estimatedCompletionTokens: Int,
        val duplicateMainChecked: Boolean,
        val duplicateMainViolation: Boolean,
        val braceChecked: Boolean,
        val braceBalanced: Boolean?,
        val finalText: String,
    )

    private fun resolveCorpusPath(): Path {
        val directCandidates = listOf(
            Path.of("../bench/replay-cases.json"),
            Path.of("bench/replay-cases.json"),
            Path.of("../../bench/replay-cases.json"),
        )
        for (p in directCandidates) {
            if (Files.isRegularFile(p)) return p.toAbsolutePath().normalize()
        }
        var cur: Path? = Path.of("").toAbsolutePath().normalize()
        repeat(6) {
            val base = cur ?: return@repeat
            val probe = base.resolve("bench/replay-cases.json")
            if (Files.isRegularFile(probe)) return probe
            cur = base.parent
        }
        fail<Path>("Unable to resolve bench/replay-cases.json from ${Path.of("").toAbsolutePath()}")
        throw IllegalStateException("Unreachable")
    }

    @Suppress("UNCHECKED_CAST")
    private fun loadReplayCases(): List<Map<String, Any?>> {
        val corpusPath = resolveCorpusPath()
        val raw = Files.readString(corpusPath, StandardCharsets.UTF_8)
        val root = MiniJson.parseObject(raw)
        assertNotNull(root, "bench/replay-cases.json must parse as a JSON object")
        val rawCases = root!!["cases"] as? List<*>
        assertNotNull(rawCases, "bench/replay-cases.json must contain a 'cases' array")
        return rawCases!!.mapIndexed { idx, item ->
            val map = item as? Map<String, Any?>
            assertNotNull(map, "Case at index $idx must be a JSON object")
            map!!
        }
    }

    private fun percentile(values: List<Double>, p: Double): Double {
        if (values.isEmpty()) return 0.0
        val sorted = values.sorted()
        val idx = (ceil((p / 100.0) * sorted.size).toInt() - 1).coerceIn(0, sorted.lastIndex)
        return sorted[idx]
    }

    private fun estimateTokens(text: String): Int =
        if (text.isEmpty()) 0 else (text.length + 3) / 4

    private fun normalizeLf(text: String): String =
        if ('\r' in text) text.replace("\r\n", "\n").replace('\r', '\n') else text

    @Test
    fun corpusSchemaAndCoverageAreValid() {
        val cases = loadReplayCases()
        assertTrue(cases.size >= 24, "Expected at least 24 corpus cases, got ${cases.size}")

        val seenIds = HashSet<String>()
        val seenLangs = HashSet<String>()
        val seenCats = HashSet<String>()

        for (entry in cases) {
            val id = entry["id"] as? String ?: ""
            val category = entry["category"] as? String ?: ""
            val languageId = entry["languageId"] as? String ?: ""
            val fileName = entry["fileName"] as? String ?: ""
            val documentText = entry["documentText"] as? String ?: ""
            val mode = entry["mode"] as? String ?: ""

            assertTrue(id.isNotBlank(), "Case id must be non-blank")
            assertTrue(seenIds.add(id), "Duplicate case id: $id")
            assertTrue(category in REQUIRED_CATEGORIES, "[$id] unexpected category '$category'")
            assertTrue(languageId.isNotBlank(), "[$id] languageId must be non-blank")
            assertTrue(fileName.isNotBlank(), "[$id] fileName must be non-blank")
            assertTrue(mode in setOf("auto", "smart", "never", "always"), "[$id] invalid mode '$mode'")

            val firstIdx = documentText.indexOf(CURSOR_MARKER)
            assertTrue(firstIdx >= 0, "[$id] missing $CURSOR_MARKER")
            assertEquals(-1, documentText.indexOf(CURSOR_MARKER, firstIdx + CURSOR_MARKER.length), "[$id] multiple $CURSOR_MARKER markers")

            seenLangs.add(languageId)
            seenCats.add(category)
        }

        assertTrue(seenLangs.size >= 5, "Expected >= 5 languages, got $seenLangs")
        assertEquals(REQUIRED_CATEGORIES, seenCats, "All 8 required categories must be covered")
    }

    @Test
    fun offlineReplayCorpusPasses100PercentInKotlinPipeline() {
        val cases = loadReplayCases()
        val results = mutableListOf<ReplayCaseResult>()

        for (entry in cases) {
            val id = entry["id"] as String
            val category = entry["category"] as String
            val languageId = entry["languageId"] as String
            val fileName = entry["fileName"] as String
            val rawDoc = entry["documentText"] as String
            val rawMode = (entry["mode"] as String).trim().lowercase(Locale.ROOT)
            val mockRawCompletion = entry["mockRawCompletion"] as String
            @Suppress("UNCHECKED_CAST")
            val assertions = (entry["assertions"] as? Map<String, Any?>) ?: emptyMap()

            val markerIdx = rawDoc.indexOf(CURSOR_MARKER)
            assertTrue(markerIdx >= 0, "[$id] missing $CURSOR_MARKER")
            val cleanText = rawDoc.substring(0, markerIdx) + rawDoc.substring(markerIdx + CURSOR_MARKER.length)
            val doc = DocumentSnapshot(
                uri = "file:///replay/$id/$fileName",
                fileName = fileName,
                text = cleanText,
                languageId = languageId,
            )

            val multiLineEnabled = rawMode != "never"
            val lengthMode = when (rawMode) {
                "never" -> CompletionLengthMode.LINE
                "always", "block" -> CompletionLengthMode.BLOCK
                "line" -> CompletionLengthMode.LINE
                else -> CompletionLengthMode.SMART
            }
            val ctxOpts = ContextOptions(
                maxPrefixChars = 8000,
                maxSuffixChars = 2500,
                wholeFileMaxChars = 12000,
                multiLine = multiLineEnabled,
                commentToCode = true,
                skipInString = false,
            )

            val t0 = System.nanoTime()
            val fimPayload = PolyglotContextEngine.buildFIM(doc, markerIdx, ctxOpts)
            val braceCtx = BraceReconciler.analyzeCursorBraceContext(doc, markerIdx)
            val isComment = PolyglotContextEngine.isCommentBlock(doc, markerIdx, ctxOpts)
            val scopePlan = CompletionScopePlanner.plan(
                doc = doc,
                caretOffset = markerIdx,
                braceCtx = braceCtx,
                isComment = isComment,
                isDirectCall = false,
                mode = lengthMode,
                userMaxTokens = 96,
                multiLineEnabled = multiLineEnabled,
            )
            val cleaned = PostProcessor.cleanCompletion(mockRawCompletion, scopePlan.multiLine)
            var finalText = PostProcessor.postProcessCompletion(
                cleaned = cleaned,
                doc = doc,
                caretOffset = markerIdx,
                options = PostProcessOptions(
                    multiLine = scopePlan.multiLine,
                    replacePartialWord = false,
                    scopePlan = scopePlan,
                ),
                braceCtx = braceCtx,
            )
            if (finalText.isNotEmpty()) {
                finalText = CompletionScopePlanner.trimPostProcessedToScope(
                    text = finalText,
                    doc = doc,
                    caretOffset = markerIdx,
                    braceCtx = braceCtx,
                    plan = scopePlan,
                )
            }
            finalText = PostProcessor.normalizeForIdeaDocument(finalText)
            val t1 = System.nanoTime()
            val latencyMs = (t1 - t0) / 1_000_000.0

            val failures = mutableListOf<String>()
            val pos = doc.positionAt(markerIdx)
            val curLine = doc.lineAt(pos.line)
            val lineBeforeCursor = curLine.substring(0, pos.character.coerceIn(0, curLine.length))

            if (assertions["expectEmpty"] == true && finalText.trim().isNotEmpty()) {
                failures.add("expectEmpty violated: got '$finalText'")
            }
            if (assertions["expectNonEmpty"] == true && finalText.trim().isEmpty()) {
                failures.add("expectNonEmpty violated: output was empty")
            }
            val mustContain = (assertions["mustContain"] as? List<*>)?.mapNotNull { it as? String } ?: emptyList()
            for (needle in mustContain) {
                if (needle !in finalText) {
                    failures.add("mustContain missing '$needle' in '$finalText'")
                }
            }
            val mustNotContain = (assertions["mustNotContain"] as? List<*>)?.mapNotNull { it as? String } ?: emptyList()
            for (needle in mustNotContain) {
                if (needle in finalText) {
                    failures.add("mustNotContain matched '$needle' in '$finalText'")
                }
            }

            var dupChecked = false
            var dupViolation = false
            if (assertions["forbidDuplicateMain"] == true) {
                dupChecked = true
                dupViolation = CompletionScopePlanner.containsEntryPointMainDecl(
                    lineBeforeCursor + finalText,
                    languageId,
                )
                if (dupViolation) {
                    failures.add("forbidDuplicateMain violated: completion introduced entry-point main()")
                }
            }

            var braceChecked = false
            var braceBalanced: Boolean? = null
            if (assertions["requireBalancedBraces"] == true) {
                braceChecked = true
                val normClean = normalizeLf(cleanText)
                val normCaret = normalizeLf(cleanText.substring(0, markerIdx)).length
                val spliced = normClean.substring(0, normCaret) + finalText + normClean.substring(normCaret)
                val scan = CodeLexer.scanCodeBrackets(spliced, languageId)
                val balanced = scan.braceDelta == 0 &&
                    scan.minBraceDepth >= 0 &&
                    scan.parenDelta == 0 &&
                    scan.bracketDelta == 0 &&
                    !scan.unterminatedString
                braceBalanced = balanced
                if (!balanced) {
                    failures.add(
                        "requireBalancedBraces violated: braceDelta=${scan.braceDelta}, minBraceDepth=${scan.minBraceDepth}, parenDelta=${scan.parenDelta}, bracketDelta=${scan.bracketDelta}, unterminatedString=${scan.unterminatedString}"
                    )
                }
            }

            val outputLines = if (finalText.isEmpty()) 0 else finalText.split('\n').size
            val maxLines = (assertions["maxLines"] as? Number)?.toInt()
            if (maxLines != null && outputLines > maxLines) {
                failures.add("maxLines=$maxLines violated: got $outputLines lines")
            }

            assertFalse(fimPayload.prompt.isEmpty() && fimPayload.suffix.isEmpty(), "[$id] FIM payload must not be empty")

            results.add(
                ReplayCaseResult(
                    id = id,
                    category = category,
                    languageId = languageId,
                    mode = rawMode,
                    passed = failures.isEmpty(),
                    failures = failures,
                    latencyMs = latencyMs,
                    estimatedPromptTokens = estimateTokens(fimPayload.prompt) + estimateTokens(fimPayload.suffix),
                    estimatedCompletionTokens = estimateTokens(finalText),
                    duplicateMainChecked = dupChecked,
                    duplicateMainViolation = dupViolation,
                    braceChecked = braceChecked,
                    braceBalanced = braceBalanced,
                    finalText = finalText,
                ),
            )
        }

        val total = results.size
        val passed = results.count { it.passed }
        val failed = total - passed
        val passRatePct = if (total > 0) (passed * 100.0) / total else 0.0
        val dupChecked = results.count { it.duplicateMainChecked }
        val dupViolations = results.count { it.duplicateMainViolation }
        val dupRatePct = if (dupChecked > 0) (dupViolations * 100.0) / dupChecked else 0.0
        val braceChecked = results.count { it.braceChecked }
        val bracePassed = results.count { it.braceChecked && it.braceBalanced == true }
        val braceRatePct = if (braceChecked > 0) (bracePassed * 100.0) / braceChecked else 100.0
        val latencies = results.map { it.latencyMs }
        val p50Ms = percentile(latencies, 50.0)
        val p95Ms = percentile(latencies, 95.0)
        val promptTokens = results.sumOf { it.estimatedPromptTokens }
        val completionTokens = results.sumOf { it.estimatedCompletionTokens }

        val sb = StringBuilder()
        sb.appendLine("========================================================================")
        sb.appendLine("DS AUTOCOMPLETE IDEA/KOTLIN REPLAY BENCHMARK (OFFLINE)")
        sb.appendLine("========================================================================")
        sb.appendLine(String.format(Locale.ROOT, "Cases: %d/%d passed (%.2f%%)", passed, total, passRatePct))
        sb.appendLine(String.format(Locale.ROOT, "Dup-Main Violation Rate: %d/%d (%.2f%%)", dupViolations, dupChecked, dupRatePct))
        sb.appendLine(String.format(Locale.ROOT, "Brace-Balance Pass Rate: %d/%d (%.2f%%)", bracePassed, braceChecked, braceRatePct))
        sb.appendLine(String.format(Locale.ROOT, "Pipeline Latency: P50=%.3fms, P95=%.3fms", p50Ms, p95Ms))
        sb.appendLine("Estimated Tokens: Prompt=$promptTokens, Completion=$completionTokens")
        for ((cat, catResults) in results.groupBy { it.category }.toSortedMap()) {
            val cp = catResults.count { it.passed }
            val ct = catResults.size
            val clat = catResults.map { it.latencyMs }
            sb.appendLine(
                String.format(
                    Locale.ROOT,
                    "  %-18s %2d/%2d (%.1f%%) P50=%.3fms P95=%.3fms",
                    cat,
                    cp,
                    ct,
                    (cp * 100.0) / ct,
                    percentile(clat, 50.0),
                    percentile(clat, 95.0),
                ),
            )
        }
        for (r in results.filter { !it.passed }) {
            sb.appendLine("[FAIL] ${r.id} (${r.category} | ${r.languageId} | ${r.mode}): ${r.failures.joinToString("; ")}")
        }
        sb.appendLine("========================================================================")
        print(sb.toString())

        assertEquals(0, failed, "Expected 0 failed replay cases in Kotlin pipeline, got:\n$sb")
        assertEquals(0, dupViolations, "Expected 0 duplicate-main violations in Kotlin pipeline")
        assertEquals(braceChecked, bracePassed, "Expected 100% brace-balance pass rate in Kotlin pipeline")
    }
}
