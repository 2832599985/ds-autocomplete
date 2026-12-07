package com.dsautocomplete.unit

import com.dsautocomplete.core.cache.AdaptiveDebounce
import com.dsautocomplete.core.cache.PrefixSlidingCache
import com.dsautocomplete.core.cache.RecentEditsTracker
import com.dsautocomplete.core.model.DsConstants
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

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
}
