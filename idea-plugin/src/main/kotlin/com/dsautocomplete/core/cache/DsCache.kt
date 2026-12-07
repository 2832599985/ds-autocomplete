package com.dsautocomplete.core.cache

import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.RecentEdit
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.roundToLong

data class FastCacheHit(
    val text: String,
    val isExactLine: Boolean,
)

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

    fun getFastHit(
        model: String,
        uri: String,
        line: Int,
        linePrefix: String,
        suffixHead: String,
    ): FastCacheHit? = synchronized(lock) {
        findFastHitLocked(
            model = model,
            uri = uri,
            line = line,
            linePrefix = linePrefix,
            suffixHead = suffixHead,
            allowExactLine = true,
        )
    }

    fun getSliding(
        model: String,
        uri: String,
        line: Int,
        linePrefix: String,
        suffixHead: String,
    ): String? = synchronized(lock) {
        findFastHitLocked(
            model = model,
            uri = uri,
            line = line,
            linePrefix = linePrefix,
            suffixHead = suffixHead,
            allowExactLine = false,
        )?.text
    }

    private fun findFastHitLocked(
        model: String,
        uri: String,
        line: Int,
        linePrefix: String,
        suffixHead: String,
        allowExactLine: Boolean,
    ): FastCacheHit? {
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
            if (allowExactLine && entry.linePrefix == linePrefix) {
                if (entry.text.isNotBlank()) {
                    entries.remove(key)
                    entries[key] = entry
                    return FastCacheHit(text = entry.text, isExactLine = true)
                }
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
            return FastCacheHit(text = remainder, isExactLine = false)
        }
        return null
    }

    fun clear() {
        synchronized(lock) {
            entries.clear()
        }
    }
}

class InFlightCompletionCoalescer(
    private val orphanGraceMs: Long = 350L,
    private val scheduler: ScheduledExecutorService? = null,
) : AutoCloseable {
    data class AdoptedInFlight(
        val typedExtra: String,
        val future: CompletableFuture<String?>,
        val detach: () -> Unit,
    )

    inner class InFlightRegistration internal constructor(
        private val slot: ActiveSlot,
    ) {
        fun complete(result: String?) {
            var futureToComplete: CompletableFuture<String?>? = null
            synchronized(lock) {
                if (slot.completed) return
                slot.completed = true
                slot.graceToken++
                slot.graceFuture?.cancel(false)
                slot.graceFuture = null
                if (activeSlot?.id == slot.id) {
                    activeSlot = null
                }
                futureToComplete = slot.future
            }
            futureToComplete?.complete(result)
        }

        fun markCallerCancelled() {
            var postAction: (() -> Unit)? = null
            synchronized(lock) {
                if (slot.completed || slot.callerCancelled) return
                slot.callerCancelled = true
                if (slot.waiters == 0) {
                    postAction = scheduleOrCancelOrphanLocked(slot)
                }
            }
            postAction?.invoke()
        }
    }

    internal class ActiveSlot(
        val id: Long,
        val model: String,
        val uri: String,
        val line: Int,
        val linePrefix: String,
        val suffixHead: String,
        val future: CompletableFuture<String?>,
        val cancelRequest: () -> Unit,
        var waiters: Int = 0,
        var callerCancelled: Boolean = false,
        var completed: Boolean = false,
        var graceFuture: ScheduledFuture<*>? = null,
        var graceToken: Long = 0L,
    )

    private val lock = Any()
    private val schedulerLock = Any()
    private val closed = AtomicBoolean(false)
    @Volatile
    private var ownedScheduler: ScheduledExecutorService? = null
    private val nextId = AtomicLong(0L)
    private var activeSlot: ActiveSlot? = null

    private fun getOrCreateScheduler(): ScheduledExecutorService? {
        if (closed.get()) return null
        if (scheduler != null) return scheduler
        synchronized(schedulerLock) {
            if (closed.get()) return null
            val existing = ownedScheduler
            if (existing != null) return existing
            val created = ScheduledThreadPoolExecutor(1) { r ->
                Thread(r, "ds-inflight-coalescer").apply {
                    isDaemon = true
                }
            }.apply {
                removeOnCancelPolicy = true
            }
            ownedScheduler = created
            return created
        }
    }

    fun hasCompatibleInFlight(
        model: String,
        uri: String,
        line: Int,
        linePrefix: String,
        suffixHead: String,
    ): Boolean = synchronized(lock) {
        isCompatibleLocked(activeSlot, model, uri, line, linePrefix, suffixHead)
    }

    fun tryAdopt(
        model: String,
        uri: String,
        line: Int,
        linePrefix: String,
        suffixHead: String,
    ): AdoptedInFlight? = synchronized(lock) {
        val slot = activeSlot ?: return null
        if (!isCompatibleLocked(slot, model, uri, line, linePrefix, suffixHead)) {
            return null
        }
        slot.graceToken++
        slot.graceFuture?.cancel(false)
        slot.graceFuture = null
        slot.waiters++
        val typedExtra = linePrefix.substring(slot.linePrefix.length)
        val detached = AtomicBoolean(false)
        val detach: () -> Unit = {
            if (detached.compareAndSet(false, true)) {
                var postAction: (() -> Unit)? = null
                synchronized(lock) {
                    if (slot.waiters > 0) {
                        slot.waiters--
                    }
                    if (!slot.completed && slot.callerCancelled && slot.waiters == 0) {
                        postAction = scheduleOrCancelOrphanLocked(slot)
                    }
                }
                postAction?.invoke()
            }
        }
        AdoptedInFlight(
            typedExtra = typedExtra,
            future = slot.future,
            detach = detach,
        )
    }

    fun register(
        model: String,
        uri: String,
        line: Int,
        linePrefix: String,
        suffixHead: String,
        cancelRequest: () -> Unit,
    ): InFlightRegistration {
        val newSlot = ActiveSlot(
            id = nextId.incrementAndGet(),
            model = model,
            uri = uri,
            line = line,
            linePrefix = linePrefix,
            suffixHead = suffixHead,
            future = CompletableFuture<String?>(),
            cancelRequest = cancelRequest,
        )
        var postAction: (() -> Unit)? = null
        synchronized(lock) {
            val prev = activeSlot
            if (prev != null) {
                postAction = terminateSlotLocked(prev)
            }
            activeSlot = newSlot
        }
        postAction?.invoke()
        return InFlightRegistration(newSlot)
    }

    fun supersedeIfIncompatible(
        model: String,
        uri: String,
        line: Int,
        linePrefix: String,
        suffixHead: String,
    ) {
        var postAction: (() -> Unit)? = null
        synchronized(lock) {
            val slot = activeSlot ?: return
            if (!isCompatibleLocked(slot, model, uri, line, linePrefix, suffixHead)) {
                postAction = terminateSlotLocked(slot)
            }
        }
        postAction?.invoke()
    }

    fun cancelAll() {
        var postAction: (() -> Unit)? = null
        synchronized(lock) {
            val slot = activeSlot ?: return
            postAction = terminateSlotLocked(slot)
        }
        postAction?.invoke()
    }

    override fun close() {
        closed.set(true)
        cancelAll()
        val toShutdown = synchronized(schedulerLock) {
            val s = ownedScheduler
            ownedScheduler = null
            s
        }
        toShutdown?.shutdownNow()
    }

    private fun isCompatibleLocked(
        slot: ActiveSlot?,
        model: String,
        uri: String,
        line: Int,
        linePrefix: String,
        suffixHead: String,
    ): Boolean {
        if (slot == null || slot.completed || slot.future.isDone) return false
        if (slot.model != model || slot.uri != uri || slot.line != line || slot.suffixHead != suffixHead) {
            return false
        }
        if (!linePrefix.startsWith(slot.linePrefix)) return false
        return (linePrefix.length - slot.linePrefix.length) in 0..MAX_COALESCE_TYPED_CHARS
    }

    private fun scheduleOrCancelOrphanLocked(slot: ActiveSlot): (() -> Unit)? {
        if (orphanGraceMs <= 0L) {
            return terminateSlotLocked(slot)
        }
        slot.graceToken++
        val token = slot.graceToken
        slot.graceFuture?.cancel(false)
        val targetScheduler = getOrCreateScheduler()
        val scheduled = if (targetScheduler != null) {
            try {
                targetScheduler.schedule(
                    { onGraceTimeout(slot, token) },
                    orphanGraceMs,
                    TimeUnit.MILLISECONDS,
                )
            } catch (_: Throwable) {
                null
            }
        } else {
            null
        }
        if (scheduled == null) {
            return terminateSlotLocked(slot)
        }
        if (!slot.completed) {
            slot.graceFuture = scheduled
        } else {
            scheduled.cancel(false)
        }
        return null
    }

    private fun onGraceTimeout(slot: ActiveSlot, token: Long) {
        var postAction: (() -> Unit)? = null
        synchronized(lock) {
            if (!slot.completed &&
                slot.callerCancelled &&
                slot.waiters == 0 &&
                slot.graceToken == token
            ) {
                postAction = terminateSlotLocked(slot)
            }
        }
        postAction?.invoke()
    }

    private fun terminateSlotLocked(slot: ActiveSlot): (() -> Unit)? {
        slot.graceToken++
        slot.graceFuture?.cancel(false)
        slot.graceFuture = null
        if (activeSlot?.id == slot.id) {
            activeSlot = null
        }
        if (slot.completed) {
            return null
        }
        slot.completed = true
        return {
            if (!slot.future.isDone) {
                slot.future.complete(null)
            }
            try {
                slot.cancelRequest()
            } catch (_: Throwable) {
            }
        }
    }

    companion object {
        private const val MAX_COALESCE_TYPED_CHARS = 24
    }
}

class NegativeCompletionCache(
    private val maxEntries: Int = MAX_ENTRIES,
    private val defaultEmptyTtlMs: Long = DEFAULT_EMPTY_TTL_MS,
    private val defaultRejectTtlMs: Long = DEFAULT_REJECT_TTL_MS,
    internal var nowProvider: () -> Long = { System.currentTimeMillis() },
) {
    private data class NegativeCacheKey(
        val model: String,
        val uri: String,
        val line: Int,
        val linePrefix: String,
        val suffixHead: String,
    )

    private data class NegativeEntry(
        val reason: String,
        val createdAtMs: Long,
        val ttlMs: Long,
    )

    private val lock = Any()
    private val entries = LinkedHashMap<NegativeCacheKey, NegativeEntry>(maxEntries + 1, 0.75f, false)

    fun record(
        model: String,
        uri: String,
        line: Int,
        linePrefix: String,
        suffixHead: String,
        reason: String,
        ttlMs: Long? = null,
    ) {
        if (maxEntries <= 0) return
        val key = NegativeCacheKey(model, uri, line, linePrefix, suffixHead)
        val normReason = reason.ifBlank { "empty" }
        val effectiveTtl = ttlMs ?: if (normReason == "rejected") defaultRejectTtlMs else defaultEmptyTtlMs
        if (effectiveTtl <= 0L) {
            synchronized(lock) { entries.remove(key) }
            return
        }
        val now = nowProvider()
        synchronized(lock) {
            entries.remove(key)
            entries[key] = NegativeEntry(
                reason = normReason,
                createdAtMs = now,
                ttlMs = effectiveTtl,
            )
            if (entries.size > maxEntries) {
                pruneExpiredLocked(now)
                while (entries.size > maxEntries) {
                    val oldest = entries.keys.firstOrNull() ?: break
                    entries.remove(oldest)
                }
            }
        }
    }

    fun getReason(
        model: String,
        uri: String,
        line: Int,
        linePrefix: String,
        suffixHead: String,
    ): String? {
        val key = NegativeCacheKey(model, uri, line, linePrefix, suffixHead)
        synchronized(lock) {
            val entry = entries[key] ?: return null
            val now = nowProvider()
            if (now - entry.createdAtMs > entry.ttlMs) {
                entries.remove(key)
                return null
            }
            entries.remove(key)
            entries[key] = entry
            return entry.reason
        }
    }

    fun clearForUri(uri: String) {
        synchronized(lock) {
            val iter = entries.entries.iterator()
            while (iter.hasNext()) {
                if (iter.next().key.uri == uri) {
                    iter.remove()
                }
            }
        }
    }

    fun clear() {
        synchronized(lock) {
            entries.clear()
        }
    }

    fun size(): Int = synchronized(lock) {
        pruneExpiredLocked(nowProvider())
        entries.size
    }

    private fun pruneExpiredLocked(now: Long) {
        if (entries.isEmpty()) return
        val iter = entries.entries.iterator()
        while (iter.hasNext()) {
            val entry = iter.next().value
            if (now - entry.createdAtMs > entry.ttlMs) {
                iter.remove()
            }
        }
    }

    companion object {
        const val MAX_ENTRIES = 64
        const val DEFAULT_EMPTY_TTL_MS = 8_000L
        const val DEFAULT_REJECT_TTL_MS = 12_000L
    }
}

object AdaptiveDebounce {
    private val RE_FAST_PUNCT_BEFORE = Regex("[{(:;.,>=]\\s*\\z")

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
