package com.dsautocomplete.unit

import com.dsautocomplete.completion.SpeculativePrefetchPlanner
import com.dsautocomplete.core.cache.AdaptiveDebounce
import com.dsautocomplete.core.cache.FastCacheHit
import com.dsautocomplete.core.cache.InFlightCompletionCoalescer
import com.dsautocomplete.core.cache.PrefixSlidingCache
import com.dsautocomplete.core.cache.RecentEditsTracker
import com.dsautocomplete.core.model.DsConstants
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.ThreadFactory
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class CacheAndDebounceTest {

    @Test
    fun prefixSlidingCacheExactHitAndMiss() {
        val cache = PrefixSlidingCache(maxEntries = 10, ttlMs = 60_000L)
        val keyA = cache.cacheKey("int sum = ", ";", "deepseek-v4.1-flash")
        val keyB = cache.cacheKey("int sum = ", ";", "deepseek-v4-pro")
        assertNotEquals(keyA, keyB)

        cache.put(
            key = keyA,
            text = "a + b",
            model = "deepseek-v4.1-flash",
            uri = "file:///A.java",
            line = 5,
            linePrefix = "    int sum = ",
            suffixHead = ";",
        )

        assertEquals("a + b", cache.getExact(keyA))
        assertNull(cache.getExact(keyB))

        cache.clear()
        assertNull(cache.getExact(keyA))
    }

    @Test
    fun prefixSlidingCacheTtlEvictionExactAndSliding() {
        var now = 1_000_000L
        val cache = PrefixSlidingCache(maxEntries = 10, ttlMs = 5_000L).apply {
            nowProvider = { now }
        }
        val key = cache.cacheKey("return ", "", "deepseek-v4.1-flash")
        cache.put(
            key = key,
            text = "total + tax;",
            model = "deepseek-v4.1-flash",
            uri = "file:///Order.java",
            line = 12,
            linePrefix = "    return ",
            suffixHead = "",
        )

        now += 5_000L // boundary inclusive (now - timeMs == ttlMs -> still valid)
        assertEquals("total + tax;", cache.getExact(key))
        assertEquals("al + tax;", cache.getSliding("deepseek-v4.1-flash", "file:///Order.java", 12, "    return tot", ""))

        now += 1L // expired (now - timeMs > ttlMs)
        assertNull(cache.getSliding("deepseek-v4.1-flash", "file:///Order.java", 12, "    return tot", ""))
        assertNull(cache.getExact(key))
    }

    @Test
    fun prefixSlidingCacheLruRefreshOnHitAndMaxEntriesEviction() {
        var now = 10_000L
        val cache = PrefixSlidingCache(maxEntries = 3, ttlMs = 60_000L).apply {
            nowProvider = { now }
        }
        fun putItem(id: String) {
            cache.put(
                key = id,
                text = "val_$id",
                model = "m",
                uri = "file:///X.java",
                line = 1,
                linePrefix = "int $id = ",
                suffixHead = "",
            )
        }

        putItem("k1")
        putItem("k2")
        putItem("k3")

        // Touch k1 so k2 becomes the least-recently-used entry
        assertEquals("val_k1", cache.getExact("k1"))

        putItem("k4")

        assertEquals("val_k1", cache.getExact("k1"))
        assertNull(cache.getExact("k2"))
        assertEquals("val_k3", cache.getExact("k3"))
        assertEquals("val_k4", cache.getExact("k4"))
    }

    @Test
    fun prefixSlidingCacheSlidingHit1To40CharsReturnsRemainder() {
        val cache = PrefixSlidingCache()
        val cachedCompletion = "computeTotalAmountWithDiscountAndTaxesInCents(order, promoCode);"
        val key = cache.cacheKey("return ", "", "deepseek-v4.1-flash")
        cache.put(
            key = key,
            text = cachedCompletion,
            model = "deepseek-v4.1-flash",
            uri = "file:///Bill.java",
            line = 20,
            linePrefix = "    return ",
            suffixHead = "",
        )

        // 1-char typing
        assertEquals(
            cachedCompletion.substring(1),
            cache.getSliding("deepseek-v4.1-flash", "file:///Bill.java", 20, "    return c", ""),
        )
        // 7-char typing
        assertEquals(
            cachedCompletion.substring(7),
            cache.getSliding("deepseek-v4.1-flash", "file:///Bill.java", 20, "    return compute", ""),
        )
        // Exactly 40-char typing (max sliding prefix boundary)
        val extra40 = cachedCompletion.substring(0, 40)
        assertEquals(40, extra40.length)
        assertEquals(
            cachedCompletion.substring(40),
            cache.getSliding("deepseek-v4.1-flash", "file:///Bill.java", 20, "    return $extra40", ""),
        )
    }

    @Test
    fun prefixSlidingCacheSlidingMissOver40Chars() {
        val cache = PrefixSlidingCache()
        val cachedCompletion = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJK;"
        cache.put(
            key = "k41",
            text = cachedCompletion,
            model = "m",
            uri = "file:///Long.java",
            line = 3,
            linePrefix = "var x = ",
            suffixHead = "",
        )

        val extra41 = cachedCompletion.substring(0, 41)
        assertNull(cache.getSliding("m", "file:///Long.java", 3, "var x = $extra41", ""))
    }

    @Test
    fun prefixSlidingCacheSlidingMissWhenDiverging() {
        val cache = PrefixSlidingCache()
        cache.put(
            key = "div",
            text = "order.getTotal()",
            model = "m",
            uri = "file:///Div.java",
            line = 8,
            linePrefix = "return ",
            suffixHead = ";",
        )

        assertNull(cache.getSliding("m", "file:///Div.java", 8, "return order.getDiscount", ";"))
        assertNull(cache.getSliding("m", "file:///Div.java", 8, "return ", ";")) // zero extra chars
    }

    @Test
    fun prefixSlidingCacheSlidingMissWhenLineUriModelOrSuffixHeadDiffers() {
        val cache = PrefixSlidingCache()
        cache.put(
            key = "ctx",
            text = "user.getName()",
            model = "deepseek-v4.1-flash",
            uri = "file:///User.java",
            line = 10,
            linePrefix = "String name = ",
            suffixHead = ";\n}",
        )

        assertNull(cache.getSliding("deepseek-v4-pro", "file:///User.java", 10, "String name = user.", ";\n}"))
        assertNull(cache.getSliding("deepseek-v4.1-flash", "file:///Other.java", 10, "String name = user.", ";\n}"))
        assertNull(cache.getSliding("deepseek-v4.1-flash", "file:///User.java", 11, "String name = user.", ";\n}"))
        assertNull(cache.getSliding("deepseek-v4.1-flash", "file:///User.java", 10, "String name = user.", ";\n// changed"))
    }

    @Test
    fun prefixSlidingCacheSlidingSkipsBlankRemainderAndUpdatesLru() {
        val cache = PrefixSlidingCache(maxEntries = 2, ttlMs = 60_000L)
        cache.put(
            key = "k1",
            text = "return 1;   ",
            model = "m",
            uri = "file:///A.java",
            line = 1,
            linePrefix = "  ",
            suffixHead = "",
        )
        // Fully typed (only whitespace left -> blank remainder -> must return null)
        assertNull(cache.getSliding("m", "file:///A.java", 1, "  return 1;", ""))

        cache.put(
            key = "k2",
            text = "alphaBeta",
            model = "m",
            uri = "file:///B.java",
            line = 2,
            linePrefix = "x = ",
            suffixHead = "",
        )
        // Touch k1 via sliding hit so k2 becomes oldest and gets evicted on k3 insert
        assertEquals("turn 1;   ", cache.getSliding("m", "file:///A.java", 1, "  re", ""))
        cache.put("k3", "gamma", "m", "file:///C.java", 3, "z = ", "")

        assertEquals("return 1;   ", cache.getExact("k1"))
        assertNull(cache.getExact("k2"))
        assertEquals("gamma", cache.getExact("k3"))
    }

    @Test
    fun adaptiveDebouncePreservesSub150msBaseVerbatim() {
        assertEquals(0L, AdaptiveDebounce.computeDelayMs(0L, 10L, "if (ok) {", emptyList()))
        assertEquals(80L, AdaptiveDebounce.computeDelayMs(80L, 20L, "return ", listOf("if (ok) {")))
        assertEquals(149L, AdaptiveDebounce.computeDelayMs(149L, 5L, "foo.", emptyList()))
    }

    @Test
    fun adaptiveDebounceBurstTypingSlowdownCappedAt300ms() {
        assertEquals(270L, AdaptiveDebounce.computeDelayMs(200L, 30L, "const total = sub", emptyList()))
        assertEquals(300L, AdaptiveDebounce.computeDelayMs(260L, 0L, "const total = sub", emptyList()))
        assertEquals(300L, AdaptiveDebounce.computeDelayMs(300L, 54L, "const total = sub", emptyList()))

        // >= 55ms or negative sentinel does not apply burst slowdown
        assertEquals(200L, AdaptiveDebounce.computeDelayMs(200L, 55L, "const total = sub", emptyList()))
        assertEquals(200L, AdaptiveDebounce.computeDelayMs(200L, -1L, "const total = sub", emptyList()))

        // When configured baseMs > 300ms, burst typing must still slow down by +70ms rather than clamping down to 300ms
        assertEquals(570L, AdaptiveDebounce.computeDelayMs(500L, 20L, "const total = sub", emptyList()))
    }

    @Test
    fun prefixSlidingCacheKeyAvoidsDjb2Collision() {
        val cache = PrefixSlidingCache()
        // "aA" and "b " share the same 32-bit DJB2 hash (5381*33+97)*33+65 == (5381*33+98)*33+32
        assertNotEquals(
            cache.cacheKey("aA", "", "m"),
            cache.cacheKey("b ", "", "m"),
        )
    }

    @Test
    fun incompleteTailRegexHandlesPostfixIncDecAndJsxTags() {
        assertTrue(DsConstants.RE_INCOMPLETE_TAIL.containsMatchIn("return x +"))
        assertTrue(DsConstants.RE_INCOMPLETE_TAIL.containsMatchIn("return x -"))
        assertTrue(DsConstants.RE_INCOMPLETE_TAIL.containsMatchIn("val fn = x ->"))
        assertTrue(DsConstants.RE_INCOMPLETE_TAIL.containsMatchIn("const fn = x =>"))
        assertTrue(DsConstants.RE_INCOMPLETE_TAIL.containsMatchIn("if (count >"))
        assertTrue(DsConstants.RE_INCOMPLETE_TAIL.containsMatchIn("if (a < b && c >"))

        assertFalse(DsConstants.RE_INCOMPLETE_TAIL.containsMatchIn("i++"))
        assertFalse(DsConstants.RE_INCOMPLETE_TAIL.containsMatchIn("i--"))
        assertFalse(DsConstants.RE_INCOMPLETE_TAIL.containsMatchIn("</div>"))
        assertFalse(DsConstants.RE_INCOMPLETE_TAIL.containsMatchIn("</>"))
        assertFalse(DsConstants.RE_INCOMPLETE_TAIL.containsMatchIn("<Button />"))
        assertFalse(DsConstants.RE_INCOMPLETE_TAIL.containsMatchIn("<div className=\"box\">"))
    }

    @Test
    fun adaptiveDebounceStructuralPunctuation045x() {
        val punctSamples = listOf("if (ok) {", "call(", "case 1: ", "int x = 1;", "list.", "fn(a,", "Optional<String>")
        for (prefix in punctSamples) {
            assertEquals(
                90L,
                AdaptiveDebounce.computeDelayMs(200L, 120L, prefix, emptyList()),
                "Expected 0.45x (90ms) for prefix '$prefix'",
            )
        }
    }

    @Test
    fun adaptiveDebounceBlankLineBelowBlockHeader045x() {
        assertEquals(
            90L,
            AdaptiveDebounce.computeDelayMs(200L, 100L, "    ", listOf("if (ok) {", "")),
        )
        assertEquals(
            90L,
            AdaptiveDebounce.computeDelayMs(200L, 100L, "    ", listOf("def solve(n):")),
        )
        assertEquals(
            90L,
            AdaptiveDebounce.computeDelayMs(200L, 100L, "        ", listOf("items.stream().map(x ->")),
        )
        // Non-block preceding line keeps normal base debounce
        assertEquals(
            200L,
            AdaptiveDebounce.computeDelayMs(200L, 100L, "    ", listOf("int x = 1;")),
        )
    }

    @Test
    fun adaptiveDebounceEnforces70msMinimumFloor() {
        // 150 * 0.45 = 67.5 -> rounded 68 -> clamped to 70ms floor
        assertEquals(70L, AdaptiveDebounce.computeDelayMs(150L, 100L, "user.", emptyList()))
        assertEquals(70L, AdaptiveDebounce.computeDelayMs(150L, 100L, "    ", listOf("for item in items:")))
        // Negative baseMs falls back to 200ms default
        assertEquals(200L, AdaptiveDebounce.computeDelayMs(-10L, 100L, "val x = 1", emptyList()))
    }

    @Test
    fun recentEditsTrackerRecordsCoalescesSameLineAndIgnoresBlank() {
        val tracker = RecentEditsTracker()
        tracker.recordEdit("file:///A.java", 4, "   \t  ", nowMs = 1_000L)
        assertTrue(tracker.getAllRecent(nowMs = 1_000L).isEmpty())

        tracker.recordEdit("file:///A.java", 4, "  int x = 1; ", nowMs = 1_000L)
        tracker.recordEdit("file:///A.java", 4, "  int x = 10; ", nowMs = 2_000L)
        tracker.recordEdit("file:///A.java", 7, "  int y = 20; ", nowMs = 3_000L)
        tracker.recordEdit("file:///B.java", 1, "  return true; ", nowMs = 4_000L)

        val fileA = tracker.getRecentForFile("file:///A.java", nowMs = 5_000L)
        assertEquals(2, fileA.size)
        assertEquals(4, fileA[0].line)
        assertEquals("int x = 10;", fileA[0].text)
        assertEquals(2_000L, fileA[0].ts)
        assertEquals(7, fileA[1].line)

        assertEquals(3, tracker.getAllRecent(nowMs = 5_000L).size)
    }

    @Test
    fun recentEditsTrackerEnforcesMaxEntriesCap() {
        val tracker = RecentEditsTracker()
        val total = DsConstants.RECENT_EDITS_MAX + 5
        for (i in 0 until total) {
            tracker.recordEdit("file:///Cap.java", i, "line_$i", nowMs = 10_000L + i)
        }
        val all = tracker.getAllRecent(nowMs = 20_000L)
        assertEquals(DsConstants.RECENT_EDITS_MAX, all.size)
        assertEquals(5, all.first().line)
        assertEquals(total - 1, all.last().line)
    }

    @Test
    fun recentEditsTrackerFiltersExpiredEditsAndClearWorks() {
        val tracker = RecentEditsTracker()
        tracker.recordEdit("file:///Ttl.java", 1, "old_edit", nowMs = 1_000L)
        tracker.recordEdit("file:///Ttl.java", 2, "fresh_edit", nowMs = 50_000L)

        val checkTime = 1_000L + DsConstants.RECENT_EDITS_TTL_MS // old_edit expired (== TTL), fresh_edit valid
        val forFile = tracker.getRecentForFile("file:///Ttl.java", nowMs = checkTime)
        assertEquals(1, forFile.size)
        assertEquals("fresh_edit", forFile[0].text)

        val all = tracker.getAllRecent(nowMs = checkTime)
        assertEquals(1, all.size)

        tracker.clear()
        assertTrue(tracker.getAllRecent(nowMs = checkTime).isEmpty())
    }

    @Test
    fun prefixSlidingCacheGetFastHitExactSlidingBackspaceAndTtlExpiry() {
        var now = 50_000L
        val cache = PrefixSlidingCache(maxEntries = 3, ttlMs = 5_000L).apply {
            nowProvider = { now }
        }
        cache.put(
            key = "k_old",
            text = "total + tax;",
            model = "deepseek-v4.1-flash",
            uri = "file:///Order.java",
            line = 12,
            linePrefix = "    return ",
            suffixHead = "",
        )
        cache.put(
            key = "k_other1",
            text = "alpha",
            model = "deepseek-v4.1-flash",
            uri = "file:///Other1.java",
            line = 1,
            linePrefix = "int a = ",
            suffixHead = "",
        )
        cache.put(
            key = "k_other2",
            text = "beta",
            model = "deepseek-v4.1-flash",
            uri = "file:///Other2.java",
            line = 2,
            linePrefix = "int b = ",
            suffixHead = "",
        )

        // Exact-line hit (e.g. cursor at original anchor) refreshes LRU
        assertEquals(
            FastCacheHit("total + tax;", isExactLine = true),
            cache.getFastHit("deepseek-v4.1-flash", "file:///Order.java", 12, "    return ", ""),
        )
        // Sliding hit while typing forward
        assertEquals(
            FastCacheHit("al + tax;", isExactLine = false),
            cache.getFastHit("deepseek-v4.1-flash", "file:///Order.java", 12, "    return tot", ""),
        )
        // Backspace back to original anchor resolves via exact-line hit at 0ms
        assertEquals(
            FastCacheHit("total + tax;", isExactLine = true),
            cache.getFastHit("deepseek-v4.1-flash", "file:///Order.java", 12, "    return ", ""),
        )

        // Evict least-recently-used k_other1, verifying getFastHit kept k_old fresh
        cache.put("k_new", "gamma", "deepseek-v4.1-flash", "file:///New.java", 3, "int c = ", "")
        assertNull(cache.getExact("k_other1"))
        assertNotNull(cache.getFastHit("deepseek-v4.1-flash", "file:///Order.java", 12, "    return ", ""))

        // Diverging prefix misses
        assertNull(cache.getFastHit("deepseek-v4.1-flash", "file:///Order.java", 12, "    return other", ""))

        // Boundary TTL valid, +1ms expired & pruned
        now += 5_000L
        assertEquals(
            FastCacheHit("al + tax;", isExactLine = false),
            cache.getFastHit("deepseek-v4.1-flash", "file:///Order.java", 12, "    return tot", ""),
        )
        now += 1L
        assertNull(cache.getFastHit("deepseek-v4.1-flash", "file:///Order.java", 12, "    return ", ""))
        assertNull(cache.getFastHit("deepseek-v4.1-flash", "file:///Order.java", 12, "    return tot", ""))
        assertNull(cache.getExact("k_old"))
    }

    @Test
    fun adaptiveDebounceFastOnEqualsOperator() {
        assertEquals(90L, AdaptiveDebounce.computeDelayMs(200L, 120L, "int total =", emptyList()))
        assertEquals(90L, AdaptiveDebounce.computeDelayMs(200L, 120L, "    val result = ", emptyList()))
        // Burst typing still slows down even after '='
        assertEquals(270L, AdaptiveDebounce.computeDelayMs(200L, 25L, "int total = ", emptyList()))
    }

    private class RecordingScheduler : ScheduledThreadPoolExecutor(
        1,
        ThreadFactory { r -> Thread(r, "test-coalescer-sched").apply { isDaemon = true } },
    ) {
        data class RecordedTask(
            val delayMs: Long,
            val future: ScheduledFuture<*>,
        )

        val tasks = CopyOnWriteArrayList<RecordedTask>()

        override fun schedule(command: Runnable, delay: Long, unit: TimeUnit): ScheduledFuture<*> {
            val f = super.schedule(command, delay, unit)
            tasks.add(RecordedTask(delayMs = unit.toMillis(delay), future = f))
            return f
        }
    }

    @Test
    fun inFlightCompletionCoalescerCompatibleAdoptionAndTypedExtra() {
        val coalescer = InFlightCompletionCoalescer(orphanGraceMs = 350L)
        val cancelCalls = AtomicInteger(0)
        try {
            val reg = coalescer.register(
                model = "deepseek-v4.1-flash",
                uri = "file:///Calc.java",
                line = 10,
                linePrefix = "    return ",
                suffixHead = ";",
                cancelRequest = { cancelCalls.incrementAndGet() },
            )

            assertTrue(coalescer.hasCompatibleInFlight("deepseek-v4.1-flash", "file:///Calc.java", 10, "    return ", ";"))
            assertTrue(coalescer.hasCompatibleInFlight("deepseek-v4.1-flash", "file:///Calc.java", 10, "    return compute", ";"))
            val extra24 = "a".repeat(24)
            assertTrue(coalescer.hasCompatibleInFlight("deepseek-v4.1-flash", "file:///Calc.java", 10, "    return $extra24", ";"))
            val extra25 = "a".repeat(25)
            assertFalse(coalescer.hasCompatibleInFlight("deepseek-v4.1-flash", "file:///Calc.java", 10, "    return $extra25", ";"))
            assertFalse(coalescer.hasCompatibleInFlight("deepseek-v4.1-flash", "file:///Calc.java", 11, "    return ", ";"))
            assertFalse(coalescer.hasCompatibleInFlight("deepseek-v4-pro", "file:///Calc.java", 10, "    return ", ";"))

            val adopted = coalescer.tryAdopt("deepseek-v4.1-flash", "file:///Calc.java", 10, "    return foo", ";")
            assertNotNull(adopted)
            assertEquals("foo", adopted!!.typedExtra)
            assertFalse(adopted.future.isDone)

            reg.complete("fooBar()")
            assertEquals("fooBar()", adopted.future.get(1, TimeUnit.SECONDS))
            assertEquals(0, cancelCalls.get())
            assertFalse(coalescer.hasCompatibleInFlight("deepseek-v4.1-flash", "file:///Calc.java", 10, "    return ", ";"))
            assertNull(coalescer.tryAdopt("deepseek-v4.1-flash", "file:///Calc.java", 10, "    return foo", ";"))
        } finally {
            coalescer.cancelAll()
        }
    }

    @Test
    fun inFlightCompletionCoalescerIncompatibleCancelsExistingSlot() {
        val coalescer = InFlightCompletionCoalescer(orphanGraceMs = 350L)
        val cancel1 = AtomicInteger(0)
        val cancel2 = AtomicInteger(0)
        try {
            val reg1 = coalescer.register("m", "file:///A.java", 5, "int x = ", ";") {
                cancel1.incrementAndGet()
            }
            val adopted = coalescer.tryAdopt("m", "file:///A.java", 5, "int x = val", ";")!!
            reg1.markCallerCancelled()

            // Compatible check must not cancel active slot
            coalescer.supersedeIfIncompatible("m", "file:///A.java", 5, "int x = value", ";")
            assertEquals(0, cancel1.get())
            assertFalse(adopted.future.isDone)

            // Incompatible context cancels slot 1 immediately and completes adopted future with null
            coalescer.supersedeIfIncompatible("m", "file:///A.java", 6, "int y = ", ";")
            assertEquals(1, cancel1.get())
            assertTrue(adopted.future.isDone)
            assertNull(adopted.future.get(1, TimeUnit.SECONDS))

            // Registering a new slot also cancels any previous incomplete slot cleanly
            coalescer.register("m", "file:///A.java", 7, "return ", ";") {
                cancel2.incrementAndGet()
            }
            val adopted2 = coalescer.tryAdopt("m", "file:///A.java", 7, "return 1", ";")!!
            coalescer.register("m", "file:///B.java", 1, "void f() ", "") {}
            assertEquals(1, cancel2.get())
            assertTrue(adopted2.future.isDone)
            assertNull(adopted2.future.get(1, TimeUnit.SECONDS))
        } finally {
            coalescer.cancelAll()
        }
    }

    @Test
    fun inFlightCompletionCoalescerOrphanGraceExpiration() {
        val coalescer = InFlightCompletionCoalescer(orphanGraceMs = 40L)
        val cancelLatch = CountDownLatch(1)
        val cancelCount = AtomicInteger(0)
        try {
            val reg = coalescer.register("m", "file:///Grace.java", 3, "return ", ";") {
                cancelCount.incrementAndGet()
                cancelLatch.countDown()
            }
            // Adopt then detach before primary cancels so we retain future reference while waiters == 0
            val probe = coalescer.tryAdopt("m", "file:///Grace.java", 3, "return x", ";")!!
            probe.detach()

            reg.markCallerCancelled()
            assertTrue(cancelLatch.await(3, TimeUnit.SECONDS), "Orphan grace timer must cancel request after expiry")
            assertEquals(1, cancelCount.get())
            assertTrue(probe.future.isDone)
            assertNull(probe.future.get(1, TimeUnit.SECONDS))
            assertFalse(coalescer.hasCompatibleInFlight("m", "file:///Grace.java", 3, "return ", ";"))

            // Zero-grace configuration cancels immediately on orphan markCallerCancelled
            val zeroCancelCount = AtomicInteger(0)
            val zeroCoalescer = InFlightCompletionCoalescer(orphanGraceMs = 0L)
            val zeroReg = zeroCoalescer.register("m", "file:///Zero.java", 1, "a", "") {
                zeroCancelCount.incrementAndGet()
            }
            zeroReg.markCallerCancelled()
            assertEquals(1, zeroCancelCount.get())
            zeroCoalescer.cancelAll()
        } finally {
            coalescer.cancelAll()
        }
    }

    @Test
    fun inFlightCompletionCoalescerAdoptionCancelsGraceAndDetachRestartsWhenWaitersZero() {
        val scheduler = RecordingScheduler()
        val coalescer = InFlightCompletionCoalescer(orphanGraceMs = 5_000L, scheduler = scheduler)
        val cancelCount = AtomicInteger(0)
        try {
            val reg = coalescer.register("m", "file:///Adopt.java", 8, "return ", ";") {
                cancelCount.incrementAndGet()
            }
            reg.markCallerCancelled()
            assertEquals(1, scheduler.tasks.size)
            assertEquals(5_000L, scheduler.tasks[0].delayMs)
            assertFalse(scheduler.tasks[0].future.isCancelled)

            // Waiter 1 adopts -> cancels grace timer #1
            val waiter1 = coalescer.tryAdopt("m", "file:///Adopt.java", 8, "return a", ";")!!
            assertTrue(scheduler.tasks[0].future.isCancelled)
            assertEquals(0, cancelCount.get())

            // Waiter 2 adopts too -> waiters == 2
            val waiter2 = coalescer.tryAdopt("m", "file:///Adopt.java", 8, "return ab", ";")!!
            assertEquals("ab", waiter2.typedExtra)

            // Waiter 1 detaches -> waiters == 1 -> no grace timer restarted yet
            waiter1.detach()
            waiter1.detach() // idempotent extra detach must not drop waiter2's count
            assertEquals(1, scheduler.tasks.size)
            assertEquals(0, cancelCount.get())

            // Waiter 2 detaches -> waiters == 0 -> restarts grace timer #2
            waiter2.detach()
            assertEquals(2, scheduler.tasks.size)
            assertEquals(5_000L, scheduler.tasks[1].delayMs)
            assertFalse(scheduler.tasks[1].future.isCancelled)

            // Verify cancelAll cancels pending grace timer #2 and active slot cleanly
            coalescer.cancelAll()
            assertTrue(scheduler.tasks[1].future.isCancelled)
            assertEquals(1, cancelCount.get())
            assertTrue(waiter1.future.isDone)
            assertNull(waiter1.future.get(1, TimeUnit.SECONDS))
        } finally {
            scheduler.shutdownNow()
        }

        // Also verify restarted grace timer actually fires and cancels when short orphanGraceMs elapses
        val fastCoalescer = InFlightCompletionCoalescer(orphanGraceMs = 45L)
        val firedLatch = CountDownLatch(1)
        try {
            val reg = fastCoalescer.register("m", "file:///Fast.java", 2, "x = ", ";") {
                firedLatch.countDown()
            }
            reg.markCallerCancelled()
            val adopted = fastCoalescer.tryAdopt("m", "file:///Fast.java", 2, "x = 1", ";")!!
            adopted.detach()
            assertTrue(firedLatch.await(3, TimeUnit.SECONDS), "Restarted grace timer must fire when waiters reach 0")
            assertNull(adopted.future.get(1, TimeUnit.SECONDS))
        } finally {
            fastCoalescer.cancelAll()
        }
    }

    @Test
    fun speculativePrefetchPlannerPlansEligibleStatementAndAlignsWithCacheAndCoalescer() {
        val doc = """
            public class OrderService {
                public int calculate(int a, int b) {
                    int total = a + b;
                    return total;
                }
            }
        """.trimIndent()
        val inserted = "int total = a + b;"
        val caret = doc.indexOf(inserted) + inserted.length

        val plan = SpeculativePrefetchPlanner.planAfterInsertion(
            documentText = doc,
            caretOffsetAfterInsert = caret,
            insertedText = inserted,
            languageId = "java",
            indentSize = 4,
            useTabs = false,
        )
        assertNotNull(plan)
        plan!!
        assertEquals(3, plan.virtualLine)
        assertEquals(plan.virtualLine, plan.line)
        assertEquals("        ", plan.virtualLinePrefix)
        assertEquals(plan.virtualLinePrefix, plan.linePrefix)
        assertTrue(plan.virtualSuffixHead.startsWith("\n        return total;"), plan.virtualSuffixHead)
        assertFalse(plan.alreadyOnNewLine)

        // Round-trip alignment against PrefixSlidingCache after simulated Enter key
        val cache = PrefixSlidingCache()
        val modelKey = "deepseek-v4.1-flash|${DsConstants.DEFAULT_FIM_URL}|smart"
        val uri = "file:///OrderService.java"
        val cacheKey = cache.cacheKey(plan.virtualPrefixText, plan.virtualSuffixText, modelKey)
        cache.put(
            key = cacheKey,
            text = "return total * 2;",
            model = modelKey,
            uri = uri,
            line = plan.line,
            linePrefix = plan.linePrefix,
            suffixHead = plan.suffixHead,
        )

        val afterEnterDoc = doc.substring(0, caret) + "\n        " + doc.substring(caret)
        val enterLine = 3
        val enterLinePrefix = "        "
        val enterSuffixHead = afterEnterDoc.substring(caret + "\n        ".length).take(200)

        assertEquals(
            FastCacheHit("return total * 2;", isExactLine = true),
            cache.getFastHit(modelKey, uri, enterLine, enterLinePrefix, enterSuffixHead),
        )
        assertEquals(
            FastCacheHit("urn total * 2;", isExactLine = false),
            cache.getFastHit(modelKey, uri, enterLine, "        ret", enterSuffixHead),
        )

        // Round-trip alignment against InFlightCompletionCoalescer
        val coalescer = InFlightCompletionCoalescer(orphanGraceMs = 350L)
        try {
            val reg = coalescer.register(
                model = modelKey,
                uri = uri,
                line = plan.line,
                linePrefix = plan.linePrefix,
                suffixHead = plan.suffixHead,
                cancelRequest = {},
            )
            assertTrue(coalescer.hasCompatibleInFlight(modelKey, uri, enterLine, enterLinePrefix, enterSuffixHead))
            val adopted = coalescer.tryAdopt(modelKey, uri, enterLine, "        ret", enterSuffixHead)
            assertNotNull(adopted)
            assertEquals("ret", adopted!!.typedExtra)
            reg.complete("return total * 2;")
            assertEquals("return total * 2;", adopted.future.get(1, TimeUnit.SECONDS))
        } finally {
            coalescer.cancelAll()
        }
    }

    @Test
    fun speculativePrefetchPlannerExpandsIndentAfterOpeningBraceAndTabIndents() {
        val doc = """
            class Handler {
                void handle(String order) {
                    if (order != null) {
                }
            }
        """.trimIndent()
        val inserted = "if (order != null) {"
        val caret = doc.indexOf(inserted) + inserted.length

        val spacePlan = SpeculativePrefetchPlanner.planAfterInsertion(
            documentText = doc,
            caretOffsetAfterInsert = caret,
            insertedText = inserted,
            languageId = "java",
            indentSize = 4,
            useTabs = false,
        )
        assertNotNull(spacePlan)
        assertEquals(3, spacePlan!!.virtualLine)
        assertEquals("            ", spacePlan.virtualLinePrefix)
        assertTrue(spacePlan.virtualSuffixHead.startsWith("\n    }"), spacePlan.virtualSuffixHead)

        val tabDoc = "class H {\n\tvoid f(String item) {\n\t\tif (item != null) {\n\t}\n}"
        val tabInserted = "if (item != null) {"
        val tabCaret = tabDoc.indexOf(tabInserted) + tabInserted.length
        val tabPlan = SpeculativePrefetchPlanner.planAfterInsertion(
            documentText = tabDoc,
            caretOffsetAfterInsert = tabCaret,
            insertedText = tabInserted,
            languageId = "java",
            indentSize = 4,
            useTabs = true,
        )
        assertNotNull(tabPlan)
        assertEquals(3, tabPlan!!.virtualLine)
        assertEquals("\t\t\t", tabPlan.virtualLinePrefix)

        // Auto-closed brace pair on same line `{<CARET>}` splits closing brace onto next line
        val autoBraceDoc = "class H {\n    void f(String item) {\n        if (item != null) {}\n    }\n}"
        val autoCaret = autoBraceDoc.indexOf("{}") + 1
        val autoPlan = SpeculativePrefetchPlanner.planAfterInsertion(
            documentText = autoBraceDoc,
            caretOffsetAfterInsert = autoCaret,
            insertedText = "if (item != null) {",
            languageId = "java",
            indentSize = 4,
            useTabs = false,
        )
        assertNotNull(autoPlan)
        assertEquals(3, autoPlan!!.virtualLine)
        assertEquals("            ", autoPlan.virtualLinePrefix)
        assertTrue(autoPlan.virtualSuffixHead.startsWith("\n        }"), autoPlan.virtualSuffixHead)
    }

    @Test
    fun speculativePrefetchPlannerHandlesMultilineTailsAndSkipsInvalidContexts() {
        // Multiline ending with \n<indent> stays on current line without bumping line number
        val tailNewlineDoc = "class A {\n    void m() {\n        int first = computeFirst();\n        \n    }\n}"
        val tailInserted = "int first = computeFirst();\n        "
        val tailCaret = tailNewlineDoc.indexOf(tailInserted) + tailInserted.length
        val tailPlan = SpeculativePrefetchPlanner.planAfterInsertion(
            documentText = tailNewlineDoc,
            caretOffsetAfterInsert = tailCaret,
            insertedText = tailInserted,
            languageId = "java",
            indentSize = 4,
            useTabs = false,
        )
        assertNotNull(tailPlan)
        assertTrue(tailPlan!!.alreadyOnNewLine)
        assertEquals(3, tailPlan.virtualLine)
        assertEquals("        ", tailPlan.virtualLinePrefix)
        assertTrue(tailPlan.virtualSuffixHead.startsWith("\n    }"), tailPlan.virtualSuffixHead)

        // Multiline ending with \n<indent> right after opening brace stays on current indented line
        val braceTailDoc = "class A {\n    void m(boolean ok) {\n        if (ok) {\n            \n    }\n}"
        val braceTailIns = "if (ok) {\n            "
        val braceTailPlan = SpeculativePrefetchPlanner.planAfterInsertion(
            documentText = braceTailDoc,
            caretOffsetAfterInsert = braceTailDoc.indexOf(braceTailIns) + braceTailIns.length,
            insertedText = braceTailIns,
            languageId = "java",
            indentSize = 4,
            useTabs = false,
        )
        assertNotNull(braceTailPlan)
        assertTrue(braceTailPlan!!.alreadyOnNewLine)
        assertEquals(3, braceTailPlan.virtualLine)
        assertEquals("            ", braceTailPlan.virtualLinePrefix)

        // Multiline ending cleanly with a second complete statement advances to next line using tail indent
        val multiStmtDoc = "class A {\n    void m() {\n        int first = computeFirst();\n        int second = computeSecond();\n    }\n}"
        val multiInserted = "int first = computeFirst();\n        int second = computeSecond();"
        val multiCaret = multiStmtDoc.indexOf(multiInserted) + multiInserted.length
        val multiPlan = SpeculativePrefetchPlanner.planAfterInsertion(
            documentText = multiStmtDoc,
            caretOffsetAfterInsert = multiCaret,
            insertedText = multiInserted,
            languageId = "java",
            indentSize = 4,
            useTabs = false,
        )
        assertNotNull(multiPlan)
        assertFalse(multiPlan!!.alreadyOnNewLine)
        assertEquals(4, multiPlan.virtualLine)
        assertEquals("        ", multiPlan.virtualLinePrefix)

        // Multiline ending inside an unclosed block returns null
        val insideBlockDoc = "class A {\n    void m(boolean ok) {\n        if (ok) {\n            doSomething();\n    }\n}"
        val insideBlockIns = "if (ok) {\n            doSomething();"
        assertNull(
            SpeculativePrefetchPlanner.planAfterInsertion(
                insideBlockDoc,
                insideBlockDoc.indexOf(insideBlockIns) + insideBlockIns.length,
                insideBlockIns,
                "java",
            ),
        )

        // Trivial, out-of-bounds, closing brace, line-comment-only, and unbalanced parens return null
        assertNull(SpeculativePrefetchPlanner.planAfterInsertion("int a = 1;", -1, "int a = 1;", "java"))
        assertNull(SpeculativePrefetchPlanner.planAfterInsertion("int a = 1;", 999, "int a = 1;", "java"))
        assertNull(SpeculativePrefetchPlanner.planAfterInsertion("    }", 5, "}", "java"))
        assertNull(SpeculativePrefetchPlanner.planAfterInsertion("    foo();", 10, ");", "java"))
        assertNull(SpeculativePrefetchPlanner.planAfterInsertion("    foo();", 10, "foo();", "java"))
        assertNull(SpeculativePrefetchPlanner.planAfterInsertion("    return value;\n    }", 23, "return value;\n    }", "java"))
        assertNull(SpeculativePrefetchPlanner.planAfterInsertion("    if (ok) { return; }", 23, "if (ok) { return; }", "java"))
        assertNull(SpeculativePrefetchPlanner.planAfterInsertion("    // calculate total amount", 29, "// calculate total amount", "java"))
        assertNull(SpeculativePrefetchPlanner.planAfterInsertion("    int computedValue = ", 24, "int computedValue = ", "java"))
        assertNull(SpeculativePrefetchPlanner.planAfterInsertion("    orderService.findById.", 26, "orderService.findById.", "java"))
        assertNull(SpeculativePrefetchPlanner.planAfterInsertion("    service.compute(alpha, beta", 31, "compute(alpha, beta", "java"))
        assertNull(SpeculativePrefetchPlanner.planAfterInsertion("    service.call(alpha, beta);", 23, "call(alpha", "java"))
    }
}
