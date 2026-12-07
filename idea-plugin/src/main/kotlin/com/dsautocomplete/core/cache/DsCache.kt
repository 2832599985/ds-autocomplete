package com.dsautocomplete.core.cache

import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.RecentEdit
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import kotlin.math.roundToLong

class PrefixSlidingCache(
    private val maxEntries: Int = 120,
    private val ttlMs: Long = 5 * 60_000L,
) {
    private data class CacheEntry(
        val text: String,
        val timeMs: Long,
        val model: String,
        val uri: String,
        val line: Int,
        val linePrefix: String,
        val suffixHead: String,
    )

    private val lock = Any()
    private val entries = LinkedHashMap<String, CacheEntry>()
    internal var nowProvider: () -> Long = { System.currentTimeMillis() }

    private fun hashStr(s: String): String {
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(s.toByteArray(StandardCharsets.UTF_8))
        val sb = StringBuilder(24)
        for (idx in 0 until 12) {
            val v = digest[idx].toInt() and 0xFF
            if (v < 0x10) sb.append('0')
            sb.append(v.toString(16))
        }
        return sb.toString()
    }

    fun cacheKey(prefix: String, suffix: String, model: String): String {
        val prefixTail = if (prefix.length > 1500) prefix.substring(prefix.length - 1500) else prefix
        val suffixHead = if (suffix.length > 400) suffix.substring(0, 400) else suffix
        return "$model|${prefixTail.length}:${hashStr(prefixTail)}|${suffixHead.length}:${hashStr(suffixHead)}"
    }

    fun getExact(key: String): String? {
        synchronized(lock) {
            val hit = entries[key] ?: return null
            if (nowProvider() - hit.timeMs > ttlMs) {
                entries.remove(key)
                return null
            }
            entries.remove(key)
            entries[key] = hit
            return hit.text
        }
    }

    fun put(
        key: String,
        text: String,
        model: String,
        uri: String,
        line: Int,
        linePrefix: String,
        suffixHead: String,
    ) {
        if (text.isEmpty() || maxEntries <= 0) return
        val entry = CacheEntry(
            text = text,
            timeMs = nowProvider(),
            model = model,
            uri = uri,
            line = line,
            linePrefix = linePrefix,
            suffixHead = suffixHead,
        )
        synchronized(lock) {
            entries.remove(key)
            entries[key] = entry
            while (entries.size > maxEntries) {
                val oldestKey = entries.keys.firstOrNull() ?: break
                entries.remove(oldestKey)
            }
        }
    }

    fun getSliding(
        model: String,
        uri: String,
        line: Int,
        linePrefix: String,
        suffixHead: String,
    ): String? {
        synchronized(lock) {
            if (entries.isEmpty()) return null
            val now = nowProvider()
            val snapshot = entries.entries.toList()
            for (i in snapshot.lastIndex downTo 0) {
                val (key, entry) = snapshot[i]
                if (now - entry.timeMs > ttlMs) {
                    entries.remove(key)
                    continue
                }
                if (
                    entry.model != model ||
                    entry.uri != uri ||
                    entry.line != line ||
                    entry.suffixHead != suffixHead
                ) {
                    continue
                }
                if (linePrefix.length <= entry.linePrefix.length || !linePrefix.startsWith(entry.linePrefix)) {
                    continue
                }
                val typedExtra = linePrefix.substring(entry.linePrefix.length)
                if (typedExtra.isEmpty() || typedExtra.length > 40) continue
                if (!entry.text.startsWith(typedExtra)) continue
                val remainder = entry.text.substring(typedExtra.length)
                if (remainder.isBlank()) continue

                entries.remove(key)
                entries[key] = entry
                return remainder
            }
            return null
        }
    }

    fun clear() {
        synchronized(lock) {
            entries.clear()
        }
    }
}

object AdaptiveDebounce {
    private val RE_FAST_PUNCT_BEFORE = Regex("[{(:;.,>]\\s*\\z")

    fun computeDelayMs(
        baseMs: Long,
        lastKeystrokeGapMs: Long,
        linePrefixBeforeCaret: String,
        prevLinesBeforeCaret: List<String>,
    ): Long {
        val base = if (baseMs >= 0L) baseMs else 200L
        if (base < 150L) return base
        if (lastKeystrokeGapMs in 0L until 55L) {
            return if (base <= 300L) minOf(base + 70L, 300L) else base + 70L
        }

        if (RE_FAST_PUNCT_BEFORE.containsMatchIn(linePrefixBeforeCaret)) {
            return maxOf(70L, (base * 0.45).roundToLong())
        }
        if (linePrefixBeforeCaret.isBlank() && prevLinesBeforeCaret.isNotEmpty()) {
            for (i in prevLinesBeforeCaret.lastIndex downTo 0) {
                val prevTrim = prevLinesBeforeCaret[i].trim()
                if (prevTrim.isEmpty()) continue
                if (prevTrim.endsWith("{") || prevTrim.endsWith(":") || prevTrim.endsWith("->")) {
                    return maxOf(70L, (base * 0.45).roundToLong())
                }
                break
            }
        }
        return base
    }
}

class RecentEditsTracker {
    private val lock = Any()
    private val edits = mutableListOf<RecentEdit>()

    fun recordEdit(
        uri: String,
        line: Int,
        newText: String,
        nowMs: Long = System.currentTimeMillis(),
    ) {
        val lineText = newText.trim()
        if (lineText.isEmpty()) return
        synchronized(lock) {
            val last = edits.lastOrNull()
            if (last != null && last.uri == uri && last.line == line) {
                edits[edits.lastIndex] = RecentEdit(uri = uri, line = line, text = lineText, ts = nowMs)
            } else {
                edits.add(RecentEdit(uri = uri, line = line, text = lineText, ts = nowMs))
                while (edits.size > DsConstants.RECENT_EDITS_MAX) {
                    edits.removeAt(0)
                }
            }
        }
    }

    fun getRecentForFile(
        uri: String,
        nowMs: Long = System.currentTimeMillis(),
    ): List<RecentEdit> {
        synchronized(lock) {
            return edits.filter { it.uri == uri && (nowMs - it.ts) < DsConstants.RECENT_EDITS_TTL_MS }
        }
    }

    fun getAllRecent(nowMs: Long = System.currentTimeMillis()): List<RecentEdit> {
        synchronized(lock) {
            return edits.filter { (nowMs - it.ts) < DsConstants.RECENT_EDITS_TTL_MS }
        }
    }

    fun clear() {
        synchronized(lock) {
            edits.clear()
        }
    }
}
