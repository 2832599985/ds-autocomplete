package com.dsautocomplete.unit

import com.dsautocomplete.core.cache.AdaptiveDebounce
import com.dsautocomplete.core.cache.InFlightCompletionCoalescer
import com.dsautocomplete.core.cache.PrefixSlidingCache
import com.dsautocomplete.core.cache.RecentEditsTracker
import com.dsautocomplete.core.context.CompletionScopePlanner
import com.dsautocomplete.core.context.ContextOptions
import com.dsautocomplete.core.context.JavaPsiContextExtractor
import com.dsautocomplete.core.context.PolyglotContextEngine
import com.dsautocomplete.core.lexer.BraceReconciler
import com.dsautocomplete.core.lexer.CodeLexer
import com.dsautocomplete.core.model.CompletionLengthMode
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.NeighborFileSnapshot
import com.dsautocomplete.core.model.PostProcessOptions
import com.dsautocomplete.core.model.RecentEdit
import com.dsautocomplete.core.postprocess.PostProcessor
import com.dsautocomplete.settings.DsRuntimeService
import com.dsautocomplete.settings.DsSettingsState
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.util.Locale
import java.util.Random
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class ChaosConcurrencyAndPerfTest {

    @Test
    fun versionAndEmpiricalHybridTtftWindowDefaultsMatchSpec() {
        assertEquals("1.12.0", DsConstants.EXTENSION_VERSION)

        val defaultOpts = ContextOptions()
        assertEquals(8000, defaultOpts.maxPrefixChars)
        assertEquals(2500, defaultOpts.maxSuffixChars)
        assertEquals(12000, defaultOpts.wholeFileMaxChars)

        val settingsState = DsSettingsState()
        assertEquals(8000, settingsState.maxPrefixChars)
        assertEquals(2500, settingsState.maxSuffixChars)
        assertEquals(12000, settingsState.wholeFileMaxChars)

        val fromSettings = settingsState.toContextOptions()
        assertEquals(8000, fromSettings.maxPrefixChars)
        assertEquals(2500, fromSettings.maxSuffixChars)
        assertEquals(12000, fromSettings.wholeFileMaxChars)

        // <= 12,000 chars fits in whole-file mode
        val smallJava = buildJavaFileOfApproxSize(targetChars = 9_500, className = "SmallWholeFile")
        val smallCaret = smallJava.indexOf("§")
        val smallClean = smallJava.removeRange(smallCaret, smallCaret + 1)
        assertTrue(smallClean.length <= 12000, "Expected <= 12000 chars, got ${smallClean.length}")
        val smallDoc = DocumentSnapshot("file:///SmallWholeFile.java", "SmallWholeFile.java", smallClean, "java")
        val smallPayload = PolyglotContextEngine.buildFIM(smallDoc, smallCaret)
        assertTrue(smallPayload.prompt.contains("SmallWholeFile"), "Whole-file prompt should retain class head")

        // > 12,000 chars triggers Hybrid TTFT sliding window (<= 8000 prefix, <= 2500 suffix)
        val largeJava = buildJavaFileOfApproxSize(targetChars = 16_000, className = "LargeSlidingWindow")
        val largeCaret = largeJava.indexOf("§")
        val largeClean = largeJava.removeRange(largeCaret, largeCaret + 1)
        assertTrue(largeClean.length > 12000, "Expected > 12000 chars, got ${largeClean.length}")
        val largeDoc = DocumentSnapshot("file:///LargeSlidingWindow.java", "LargeSlidingWindow.java", largeClean, "java")
        val largePayload = PolyglotContextEngine.buildFIM(largeDoc, largeCaret)
        assertTrue(
            largePayload.prompt.length <= 8000,
            "Sliding-window prompt exceeded 8000 chars: ${largePayload.prompt.length}",
        )
        assertTrue(
            largePayload.suffix.length <= 2500,
            "Sliding-window suffix exceeded 2500 chars: ${largePayload.suffix.length}",
        )
    }

    @Test
    fun hundredThreadChaosHammerZeroExceptionsZeroDeadlocksZeroLeakedSlots() {
        val threadCount = 100
        val opsPerThread = 160
        val cache = PrefixSlidingCache(maxEntries = 64, ttlMs = 30_000L)
        val coalescer = InFlightCompletionCoalescer(orphanGraceMs = 25L)
        val recentEdits = RecentEditsTracker()
        val runtime = DsRuntimeService()

        val uris = (0 until 8).map { "file:///chaos/Service$it.java" }
        val models = listOf("deepseek-v4.1-flash", "deepseek-v4-pro")
        val baseLinePrefix = "        BigDecimal total = "
        val suffixHead = ";\n        return total;\n    }"
        val typedExtras = listOf("", "o", "or", "ord", "order", "order.", "order.get")

        val sampleDoc = DocumentSnapshot(
            uri = uris[0],
            fileName = "Service0.java",
            text = "public class Service0 {\n    public int run(int x) {\n        return x;\n    }\n}\n",
            languageId = "java",
        )
        val sampleNeighbors = (0 until 4).map { idx ->
            NeighborFileSnapshot(
                uri = "file:///chaos/Neighbor$idx.java",
                fileName = "Neighbor$idx.java",
                languageId = "java",
                text = "public class Neighbor$idx { public int value$idx() { return $idx; } }",
            )
        }

        val startGate = CountDownLatch(1)
        val doneGate = CountDownLatch(threadCount)
        val errors = ConcurrentLinkedQueue<Throwable>()
        val registrations = ConcurrentLinkedQueue<InFlightCompletionCoalescer.InFlightRegistration>()
        val adoptions = ConcurrentLinkedQueue<InFlightCompletionCoalescer.AdoptedInFlight>()
        val activeCancelCallbacks = AtomicInteger(0)
        val threads = ArrayList<Thread>(threadCount)

        try {
            for (t in 0 until threadCount) {
                val worker = Thread(
                    {
                        val rng = Random(0xC4A05L + t.toLong() * 31L)
                        val localRegs = ArrayList<InFlightCompletionCoalescer.InFlightRegistration>(8)
                        val localAdopted = ArrayList<InFlightCompletionCoalescer.AdoptedInFlight>(8)
                        val localReleaseTransforms = ArrayList<() -> Unit>(4)
                        try {
                            assertTrue(startGate.await(10, TimeUnit.SECONDS), "Start gate timeout")
                            for (step in 0 until opsPerThread) {
                                val uri = uris[rng.nextInt(uris.size)]
                                val model = models[rng.nextInt(models.size)]
                                val line = rng.nextInt(4) + 1
                                val extra = typedExtras[rng.nextInt(typedExtras.size)]
                                val linePrefix = baseLinePrefix + extra
                                val now = System.currentTimeMillis()

                                when (rng.nextInt(12)) {
                                    0, 1 -> {
                                        val key = cache.cacheKey("prefix-$uri-$line", suffixHead, model)
                                        cache.put(
                                            key = key,
                                            text = "order.getTotalAmount().add(tax);",
                                            model = model,
                                            uri = uri,
                                            line = line,
                                            linePrefix = baseLinePrefix,
                                            suffixHead = suffixHead,
                                        )
                                        cache.getExact(key)
                                    }

                                    2, 3 -> {
                                        val hit = cache.getFastHit(model, uri, line, linePrefix, suffixHead)
                                        if (hit != null) {
                                            assertTrue(hit.text.isNotBlank())
                                        }
                                        cache.getSliding(model, uri, line, linePrefix, suffixHead)
                                    }

                                    4 -> {
                                        val cancelled = AtomicBoolean(false)
                                        activeCancelCallbacks.incrementAndGet()
                                        val reg = coalescer.register(
                                            model = model,
                                            uri = uri,
                                            line = line,
                                            linePrefix = baseLinePrefix,
                                            suffixHead = suffixHead,
                                            cancelRequest = {
                                                if (cancelled.compareAndSet(false, true)) {
                                                    activeCancelCallbacks.decrementAndGet()
                                                }
                                            },
                                        )
                                        registrations.add(reg)
                                        localRegs.add(reg)
                                    }

                                    5 -> {
                                        coalescer.hasCompatibleInFlight(model, uri, line, linePrefix, suffixHead)
                                        val adopted = coalescer.tryAdopt(model, uri, line, linePrefix, suffixHead)
                                        if (adopted != null) {
                                            adoptions.add(adopted)
                                            localAdopted.add(adopted)
                                            if (rng.nextBoolean()) {
                                                adopted.detach()
                                            }
                                        }
                                    }

                                    6 -> {
                                        if (localRegs.isNotEmpty()) {
                                            val reg = localRegs.removeAt(localRegs.lastIndex)
                                            if (rng.nextBoolean()) {
                                                reg.complete("order.getTotalAmount()")
                                            } else {
                                                reg.markCallerCancelled()
                                            }
                                        }
                                        if (localAdopted.isNotEmpty()) {
                                            localAdopted.removeAt(localAdopted.lastIndex).detach()
                                        }
                                    }

                                    7 -> {
                                        if (rng.nextInt(4) == 0) {
                                            coalescer.supersedeIfIncompatible(
                                                model = model,
                                                uri = uri,
                                                line = line + 10,
                                                linePrefix = "different()",
                                                suffixHead = "",
                                            )
                                        }
                                        if (rng.nextInt(15) == 0) {
                                            coalescer.cancelAll()
                                            cache.clear()
                                        }
                                    }

                                    8 -> {
                                        val gap = runtime.recordKeystrokeAndGetGapMs(now)
                                        val delay = AdaptiveDebounce.computeDelayMs(
                                            baseMs = 150L,
                                            lastKeystrokeGapMs = gap,
                                            linePrefixBeforeCaret = linePrefix,
                                            prevLinesBeforeCaret = listOf("if (ok) {", "    val x = 1"),
                                        )
                                        assertTrue(delay >= 0L)
                                        recentEdits.recordEdit(uri, line, "val x$step = $step;", nowMs = now)
                                        recentEdits.getRecentForFile(uri, nowMs = now)
                                        if (rng.nextInt(20) == 0) {
                                            recentEdits.clear()
                                        }
                                    }

                                    9 -> {
                                        val snap = runtime.getOrCreateNeighborSnapshot(
                                            uri = uri,
                                            fileName = "Service.java",
                                            languageId = "java",
                                            modStamp = (step / 5).toLong(),
                                            textProvider = { "public class Service { public int m$step() { return $step; } }" },
                                        )
                                        assertTrue(snap.text.isNotEmpty())
                                        val psiCtx = JavaPsiContextExtractor.JavaPsiContext(
                                            scopeChain = "Service > run",
                                            classOutline = "class Service",
                                            relatedTypesLine = "BigDecimal: add(BigDecimal)",
                                        )
                                        runtime.putCachedPsiContext(uri, (step / 4).toLong(), line * 10, 1L, psiCtx)
                                        runtime.getCachedPsiContext(uri, (step / 4).toLong(), line * 10, 1L)
                                        runtime.getLatestPsiContextForUri(uri)
                                        if (rng.nextInt(25) == 0) {
                                            runtime.clearPsiContextCache()
                                        }
                                    }

                                    10 -> {
                                        runtime.tryAcquireSpeculativePrefetchSlot(cooldownMs = 5L, nowMs = now)
                                        val rel = runtime.acquireTransform(uri)
                                        localReleaseTransforms.add(rel)
                                        if (localReleaseTransforms.size > 2 || rng.nextBoolean()) {
                                            localReleaseTransforms.removeAt(0).invoke()
                                        }
                                    }

                                    else -> {
                                        val editsSnapshot = recentEdits.getRecentForFile(uri, nowMs = now)
                                        val payload = PolyglotContextEngine.buildFIM(
                                            doc = sampleDoc,
                                            caretOffset = 48,
                                            neighbors = sampleNeighbors,
                                            recentEdits = editsSnapshot,
                                        )
                                        assertTrue(payload.prompt.isNotEmpty())
                                    }
                                }
                            }
                        } catch (t: Throwable) {
                            errors.add(t)
                        } finally {
                            for (rel in localReleaseTransforms) {
                                try {
                                    rel()
                                } catch (t: Throwable) {
                                    errors.add(t)
                                }
                            }
                            for (a in localAdopted) {
                                try {
                                    a.detach()
                                } catch (t: Throwable) {
                                    errors.add(t)
                                }
                            }
                            for (r in localRegs) {
                                try {
                                    r.markCallerCancelled()
                                } catch (t: Throwable) {
                                    errors.add(t)
                                }
                            }
                            doneGate.countDown()
                        }
                    },
                    "ds-chaos-$t",
                ).apply { isDaemon = true }
                threads.add(worker)
                worker.start()
            }

            startGate.countDown()
            assertTrue(
                doneGate.await(30, TimeUnit.SECONDS),
                "100-thread chaos test timed out (possible deadlock)",
            )
            for (w in threads) {
                w.join(2_000L)
                assertFalse(w.isAlive, "Worker thread ${w.name} did not terminate cleanly")
            }

            if (errors.isNotEmpty()) {
                val summary = errors.take(5).joinToString("\n") { "${it.javaClass.name}: ${it.message}\n${it.stackTraceToString()}" }
                throw AssertionError("Expected 0 uncaught exceptions in 100-thread chaos, got ${errors.size}:\n$summary")
            }

            // Settle remaining slots via orphan-grace + explicit cancelAll
            for (reg in registrations) {
                reg.markCallerCancelled()
            }
            for (adopted in adoptions) {
                adopted.detach()
            }

            val settleDeadline = System.currentTimeMillis() + 3_000L
            while (System.currentTimeMillis() < settleDeadline) {
                val allFuturesDone = adoptions.all { it.future.isDone }
                val anyCompatible = uris.any { u ->
                    models.any { m ->
                        (1..4).any { l ->
                            coalescer.hasCompatibleInFlight(m, u, l, baseLinePrefix, suffixHead)
                        }
                    }
                }
                if (allFuturesDone && !anyCompatible) break
                Thread.sleep(20L)
            }

            // Verify orphan grace cleanup on one fresh final probe slot (zero leaked active slot)
            val graceCancelLatch = CountDownLatch(1)
            val probeReg = coalescer.register("m", "file:///chaos/Probe.java", 1, "return ", ";") {
                graceCancelLatch.countDown()
            }
            val probeAdopted = coalescer.tryAdopt("m", "file:///chaos/Probe.java", 1, "return x", ";")
            assertNotNull(probeAdopted)
            probeReg.markCallerCancelled()
            probeAdopted!!.detach()
            assertTrue(graceCancelLatch.await(3, TimeUnit.SECONDS), "Orphan grace timer did not settle final slot")
            assertTrue(probeAdopted.future.isDone)
            assertNull(probeAdopted.future.get(1, TimeUnit.SECONDS))
            assertFalse(coalescer.hasCompatibleInFlight("m", "file:///chaos/Probe.java", 1, "return ", ";"))

            coalescer.cancelAll()

            for (adopted in adoptions) {
                assertTrue(adopted.future.isDone, "Adopted future remained incomplete after settle")
            }
            for (u in uris) {
                assertFalse(runtime.isTransforming(u), "Transform lock leaked for $u")
                for (m in models) {
                    for (l in 1..4) {
                        assertFalse(
                            coalescer.hasCompatibleInFlight(m, u, l, baseLinePrefix, suffixHead),
                            "Leaked active slot for $m $u:$l",
                        )
                        assertNull(coalescer.tryAdopt(m, u, l, baseLinePrefix, suffixHead))
                    }
                }
            }
        } finally {
            coalescer.cancelAll()
            cache.clear()
            recentEdits.clear()
            runtime.dispose()
        }
    }

    @Test
    fun pathological100KbDeeplyNestedAndMinifiedFilesStressAcrossPolyglot() {
        val cases = listOf(
            buildPathologicalJava100Kb(),
            buildPathologicalTypeScript100Kb(),
            buildPathologicalPython100Kb(),
            buildPathologicalRust100Kb(),
        )

        for (c in cases) {
            assertTrue(
                c.doc.text.length >= 100_000,
                "[${c.name}] fixture must be >= 100KB, was ${c.doc.text.length} chars",
            )
            val startNs = System.nanoTime()

            val scan = CodeLexer.scanCodeBrackets(c.doc.text, c.doc.languageId)
            val braceCtx = BraceReconciler.analyzeCursorBraceContext(c.doc, c.caretOffset)
            val fim = PolyglotContextEngine.buildFIM(c.doc, c.caretOffset)
            val plan = CompletionScopePlanner.plan(
                doc = c.doc,
                caretOffset = c.caretOffset,
                braceCtx = braceCtx,
                isComment = false,
                isDirectCall = false,
                mode = CompletionLengthMode.SMART,
                userMaxTokens = 96,
                multiLineEnabled = true,
            )
            val cleaned = PostProcessor.cleanCompletion(c.sampleRawCompletion, plan.multiLine)
            val processed = PostProcessor.postProcessCompletion(
                cleaned = cleaned,
                doc = c.doc,
                caretOffset = c.caretOffset,
                options = PostProcessOptions(multiLine = plan.multiLine, scopePlan = plan),
                braceCtx = braceCtx,
            )

            val elapsedMs = (System.nanoTime() - startNs) / 1_000_000.0
            println(
                String.format(
                    Locale.ROOT,
                    "[100KB-stress] %-18s size=%dB elapsed=%.2fms prompt=%d suffix=%d out=%d",
                    c.name,
                    c.doc.text.length,
                    elapsedMs,
                    fim.prompt.length,
                    fim.suffix.length,
                    processed.length,
                ),
            )

            assertNotNull(scan)
            assertTrue(fim.prompt.isNotBlank(), "[${c.name}] prompt must not be blank")
            assertTrue(fim.prompt.length <= 8000, "[${c.name}] prompt exceeded 8000: ${fim.prompt.length}")
            assertTrue(fim.suffix.length <= 2500, "[${c.name}] suffix exceeded 2500: ${fim.suffix.length}")
            assertTrue(processed.isNotBlank(), "[${c.name}] processed completion must not be blank")
            assertTrue(
                elapsedMs < 3000.0,
                "[${c.name}] 100KB stress pipeline exceeded 3000ms budget: ${elapsedMs}ms",
            )
        }
    }

    @Test
    fun pureLocalP99LatencyMicroBenchmarksMeetConservativeBudgets() {
        var blackhole = 0

        // 1. PrefixSlidingCache.getFastHit (P99 < 2ms)
        val cache = PrefixSlidingCache(maxEntries = 120, ttlMs = 300_000L)
        for (i in 0 until 100) {
            cache.put(
                key = "k-$i",
                text = "computeOrderSubtotal(cart, discountPolicy);",
                model = "deepseek-v4.1-flash",
                uri = "file:///bench/File$i.java",
                line = 24,
                linePrefix = "        BigDecimal total = ",
                suffixHead = ";\n        return total;",
            )
        }
        val fastHitTimesNs = LongArray(1000)
        for (i in 0 until 1000) {
            val idx = i % 10
            val hit = cache.getFastHit(
                model = "deepseek-v4.1-flash",
                uri = "file:///bench/File$idx.java",
                line = 24,
                linePrefix = "        BigDecimal total = compute",
                suffixHead = ";\n        return total;",
            )
            blackhole = blackhole xor (hit?.text?.length ?: 0)
        }
        for (i in fastHitTimesNs.indices) {
            val idx = i % 10
            val t0 = System.nanoTime()
            val hit = cache.getFastHit(
                model = "deepseek-v4.1-flash",
                uri = "file:///bench/File$idx.java",
                line = 24,
                linePrefix = "        BigDecimal total = compute",
                suffixHead = ";\n        return total;",
            )
            fastHitTimesNs[i] = System.nanoTime() - t0
            blackhole = blackhole xor (hit?.text?.length ?: 0)
        }
        val fastHitP50Ms = percentileMs(fastHitTimesNs, 0.50)
        val fastHitP99Ms = percentileMs(fastHitTimesNs, 0.99)
        println(String.format(Locale.ROOT, "[P99-bench] PrefixSlidingCache.getFastHit: P50=%.4fms P99=%.4fms", fastHitP50Ms, fastHitP99Ms))
        assertTrue(fastHitP99Ms < 2.0, "PrefixSlidingCache.getFastHit P99=${fastHitP99Ms}ms exceeded 2.0ms")

        // 2. CodeLexer.scanCodeBrackets on 5KB Java (P99 < 5ms)
        val java5KbMarked = buildJavaFileOfApproxSize(targetChars = 5_200, className = "BenchLexer5Kb")
        val java5KbCaret = java5KbMarked.indexOf("§")
        val java5Kb = java5KbMarked.removeRange(java5KbCaret, java5KbCaret + 1)
        val lexerTimesNs = LongArray(400)
        for (i in 0 until 400) {
            val res = CodeLexer.scanCodeBrackets(java5Kb, "java")
            blackhole = blackhole xor res.braceDelta
        }
        for (i in lexerTimesNs.indices) {
            val t0 = System.nanoTime()
            val res = CodeLexer.scanCodeBrackets(java5Kb, "java")
            lexerTimesNs[i] = System.nanoTime() - t0
            blackhole = blackhole xor res.braceDelta
        }
        val lexerP50Ms = percentileMs(lexerTimesNs, 0.50)
        val lexerP99Ms = percentileMs(lexerTimesNs, 0.99)
        println(String.format(Locale.ROOT, "[P99-bench] CodeLexer.scanCodeBrackets(5KB): P50=%.4fms P99=%.4fms", lexerP50Ms, lexerP99Ms))
        assertTrue(lexerP99Ms < 5.0, "CodeLexer.scanCodeBrackets(5KB) P99=${lexerP99Ms}ms exceeded 5.0ms")

        // 3. PostProcessor.postProcessCompletion (P99 < 5ms)
        val postDoc = DocumentSnapshot("file:///bench/PostBench.java", "PostBench.java", java5Kb, "java")
        val postBraceCtx = BraceReconciler.analyzeCursorBraceContext(postDoc, java5KbCaret)
        val postPlan = CompletionScopePlanner.plan(
            doc = postDoc,
            caretOffset = java5KbCaret,
            braceCtx = postBraceCtx,
            isComment = false,
            isDirectCall = false,
            mode = CompletionLengthMode.SMART,
            userMaxTokens = 96,
            multiLineEnabled = true,
        )
        val postOpts = PostProcessOptions(multiLine = postPlan.multiLine, scopePlan = postPlan)
        val rawCompletion = "if (seed > 0) {\n    return seed * 2;\n}\nreturn 0;\n"
        val postTimesNs = LongArray(400)
        for (i in 0 until 400) {
            val out = PostProcessor.postProcessCompletion(rawCompletion, postDoc, java5KbCaret, postOpts, postBraceCtx)
            blackhole = blackhole xor out.length
        }
        for (i in postTimesNs.indices) {
            val t0 = System.nanoTime()
            val out = PostProcessor.postProcessCompletion(rawCompletion, postDoc, java5KbCaret, postOpts, postBraceCtx)
            postTimesNs[i] = System.nanoTime() - t0
            blackhole = blackhole xor out.length
        }
        val postP50Ms = percentileMs(postTimesNs, 0.50)
        val postP99Ms = percentileMs(postTimesNs, 0.99)
        println(String.format(Locale.ROOT, "[P99-bench] PostProcessor.postProcessCompletion: P50=%.4fms P99=%.4fms", postP50Ms, postP99Ms))
        assertTrue(postP99Ms < 5.0, "PostProcessor.postProcessCompletion P99=${postP99Ms}ms exceeded 5.0ms")

        // 4. PolyglotContextEngine.buildFIM on ~12.5KB file with rotating docs (P99 < 25ms)
        val benchDocs = (0 until 8).map { idx ->
            val marked = buildJavaFileOfApproxSize(targetChars = 12_500, className = "BuildFimBench$idx")
            val cPos = marked.indexOf("§")
            val clean = marked.removeRange(cPos, cPos + 1)
            DocumentSnapshot("file:///bench/BuildFimBench$idx.java", "BuildFimBench$idx.java", clean, "java") to cPos
        }
        val benchNeighbors = listOf(
            NeighborFileSnapshot(
                uri = "file:///bench/PricingHelper.java",
                fileName = "PricingHelper.java",
                languageId = "java",
                text = "public class PricingHelper { public long applyTax(long cents, int bps) { return cents + cents * bps / 10000L; } }",
            ),
        )
        val benchEdits = listOf(
            RecentEdit("file:///bench/PricingHelper.java", 0, "public long applyTax(long cents, int bps)", System.currentTimeMillis()),
        )
        val buildFimTimesNs = LongArray(200)
        for (i in 0 until 80) {
            val (doc, cPos) = benchDocs[i % benchDocs.size]
            val p = PolyglotContextEngine.buildFIM(
                doc = doc,
                caretOffset = cPos,
                neighbors = benchNeighbors,
                recentEdits = benchEdits,
                psiTypeContext = "PricingHelper: long applyTax(long cents, int bps)",
            )
            blackhole = blackhole xor p.prompt.length
        }
        for (i in buildFimTimesNs.indices) {
            val (doc, cPos) = benchDocs[i % benchDocs.size]
            val t0 = System.nanoTime()
            val p = PolyglotContextEngine.buildFIM(
                doc = doc,
                caretOffset = cPos,
                neighbors = benchNeighbors,
                recentEdits = benchEdits,
                psiTypeContext = "PricingHelper: long applyTax(long cents, int bps)",
            )
            buildFimTimesNs[i] = System.nanoTime() - t0
            blackhole = blackhole xor p.prompt.length
        }
        val buildFimP50Ms = percentileMs(buildFimTimesNs, 0.50)
        val buildFimP99Ms = percentileMs(buildFimTimesNs, 0.99)
        println(String.format(Locale.ROOT, "[P99-bench] PolyglotContextEngine.buildFIM(12KB): P50=%.4fms P99=%.4fms (bh=%d)", buildFimP50Ms, buildFimP99Ms, blackhole))
        assertTrue(buildFimP99Ms < 25.0, "PolyglotContextEngine.buildFIM(12KB) P99=${buildFimP99Ms}ms exceeded 25.0ms")
    }

    private data class PathologicalCase(
        val name: String,
        val doc: DocumentSnapshot,
        val caretOffset: Int,
        val sampleRawCompletion: String,
    )

    private fun percentileMs(samplesNs: LongArray, p: Double): Double {
        val sorted = samplesNs.copyOf()
        sorted.sort()
        val idx = ((sorted.size - 1) * p).toInt().coerceIn(0, sorted.lastIndex)
        return sorted[idx] / 1_000_000.0
    }

    private fun buildJavaFileOfApproxSize(targetChars: Int, className: String): String {
        val sb = StringBuilder(targetChars + 1024)
        sb.append("package com.acme.enterprise;\n\n")
        sb.append("import java.math.BigDecimal;\n")
        sb.append("import java.util.List;\n")
        sb.append("import java.util.Map;\n\n")
        sb.append("public class ").append(className).append(" {\n")
        var idx = 0
        while (sb.length < targetChars - 600) {
            sb.append("    public int computeStep").append(idx).append("(int input, boolean flag) {\n")
            sb.append("        int acc = input + ").append(idx).append(";\n")
            sb.append("        if (flag && acc > 0) {\n")
            sb.append("            acc = (acc * 3) ^ 0x1F;\n")
            sb.append("        }\n")
            sb.append("        return acc;\n")
            sb.append("    }\n\n")
            idx++
        }
        sb.append("    public int targetMethod(int seed) {\n")
        sb.append("        int result = seed;\n")
        sb.append("        §\n")
        sb.append("        return result;\n")
        sb.append("    }\n")
        sb.append("}\n")
        return sb.toString()
    }

    private fun buildPathologicalJava100Kb(): PathologicalCase {
        val depth = 64
        val sb = StringBuilder(112_000)
        sb.append("package com.stress.java;\nimport java.util.*;\npublic class PathologicalJava {\n")
        var m = 0
        while (sb.length < 101_000) {
            sb.append("    public int helper").append(m).append("(int x) { int v = x + ").append(m).append("; return v > 0 ? v : 0; }\n")
            m++
        }
        sb.append("    public int deeplyNested(int seed, boolean ok) {\n")
        sb.append("        int acc = seed;\n")
        for (d in 0 until depth) {
            sb.append("        ".repeat(1)).append("if (ok && acc >= ").append(d).append(") {\n")
        }
        sb.append("        acc += 1;\n")
        sb.append("        ")
        val caret = sb.length
        sb.append('\n')
        for (d in 0 until depth) {
            sb.append("        }\n")
        }
        sb.append("        return acc;\n    }\n}\n")
        return PathologicalCase(
            name = "java-100kb",
            doc = DocumentSnapshot("file:///stress/PathologicalJava.java", "PathologicalJava.java", sb.toString(), "java"),
            caretOffset = caret,
            sampleRawCompletion = "acc += seed * 2;\n",
        )
    }

    private fun buildPathologicalTypeScript100Kb(): PathologicalCase {
        val sb = StringBuilder(112_000)
        // Minified bundle + regexes + nested template strings
        sb.append("export const rx=/[a-z0-9_]+\\/gi;")
        var idx = 0
        while (sb.length < 101_000) {
            sb.append("export const fn").append(idx).append("=(a:number,b:number)=>{const s=`v:${'$'}{a>0?{x:a}:{x:b}}`;return s.length+").append(idx).append(";};")
            idx++
        }
        sb.append("\nexport function deepClosure(n: number): number {\n")
        val depth = 56
        for (d in 0 until depth) {
            sb.append("  if (n > ").append(d).append(") {\n")
        }
        sb.append("    const localVal = n + 1;\n")
        sb.append("    ")
        val caret = sb.length
        sb.append('\n')
        for (d in 0 until depth) {
            sb.append("  }\n")
        }
        sb.append("  return n;\n}\n")
        return PathologicalCase(
            name = "typescript-100kb",
            doc = DocumentSnapshot("file:///stress/pathological.ts", "pathological.ts", sb.toString(), "typescript"),
            caretOffset = caret,
            sampleRawCompletion = "return localVal * 2;\n",
        )
    }

    private fun buildPathologicalPython100Kb(): PathologicalCase {
        val sb = StringBuilder(112_000)
        sb.append("\"\"\"100KB pathological Python module\"\"\"\nfrom typing import Dict, List\n\n")
        var idx = 0
        while (sb.length < 101_000) {
            sb.append("def compute_").append(idx).append("(items: List[int]) -> int:\n    total = 0\n    for x in items:\n        if x > ").append(idx % 10).append(":\n            total += x\n    return total\n\n")
            idx++
        }
        sb.append("def deeply_nested_py(seed: int) -> int:\n")
        val depth = 48
        for (d in 0 until depth) {
            sb.append("    ".repeat(d + 1)).append("if seed >= ").append(d).append(":\n")
        }
        sb.append("    ".repeat(depth + 1)).append("val = seed + 1\n")
        val indentAtCaret = "    ".repeat(depth + 1)
        sb.append(indentAtCaret)
        val caret = sb.length
        sb.append("\n")
        sb.append("    return seed\n")
        return PathologicalCase(
            name = "python-100kb",
            doc = DocumentSnapshot("file:///stress/pathological.py", "pathological.py", sb.toString(), "python"),
            caretOffset = caret,
            sampleRawCompletion = "return val * 2\n",
        )
    }

    private fun buildPathologicalRust100Kb(): PathologicalCase {
        val sb = StringBuilder(112_000)
        sb.append("pub struct StressEngine<'a> { label: &'a str }\n")
        var idx = 0
        while (sb.length < 101_000) {
            sb.append("pub fn helper_").append(idx).append("(x: i64) -> i64 { let raw = r##\"brace { [ ( \"##; (x + ").append(idx).append(") ^ (raw.len() as i64) }\n")
            idx++
        }
        sb.append("impl<'a> StressEngine<'a> {\n    pub fn deep_match(&self, v: Option<i64>) -> i64 {\n")
        val depth = 48
        for (d in 0 until depth) {
            sb.append("        if let Some(x) = v {\n")
        }
        sb.append("        let base = x + 1;\n")
        sb.append("        ")
        val caret = sb.length
        sb.append('\n')
        for (d in 0 until depth) {
            sb.append("        }\n")
        }
        sb.append("        0\n    }\n}\n")
        return PathologicalCase(
            name = "rust-100kb",
            doc = DocumentSnapshot("file:///stress/pathological.rs", "pathological.rs", sb.toString(), "rust"),
            caretOffset = caret,
            sampleRawCompletion = "return base;\n",
        )
    }
}
