package com.dsautocomplete.core.cache

import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.RecentEdit
import com.dsautocomplete.core.model.ViewportSnippet
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs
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
            if (entry.model != model || entry.uri != uri || entry.line != line) {
                continue
            }
            val (suffixOk, addedCloser) = DsConstants.isAutoCloseCompatibleSuffix(entry.suffixHead, suffixHead)
            if (!suffixOk) {
                continue
            }
            if (allowExactLine && entry.linePrefix == linePrefix) {
                val exactOut = DsConstants.trimAddedAutoCloser(entry.text, addedCloser)
                if (exactOut.isNotBlank()) {
                    entries.remove(key)
                    entries[key] = entry
                    return FastCacheHit(text = exactOut, isExactLine = true)
                }
                continue
            }
            if (linePrefix.length <= entry.linePrefix.length || !linePrefix.startsWith(entry.linePrefix)) {
                continue
            }
            val typedExtra = linePrefix.substring(entry.linePrefix.length)
            if (typedExtra.isEmpty() || typedExtra.length > 40) continue
            if (!entry.text.startsWith(typedExtra)) continue
            val remainder = DsConstants.trimAddedAutoCloser(entry.text.substring(typedExtra.length), addedCloser)
            if (remainder.isBlank()) continue

            entries.remove(key)
            entries[key] = entry
            return FastCacheHit(text = remainder, isExactLine = false)
        }
        return null
    }

    fun invalidateAtPosition(
        uri: String,
        line: Int,
        linePrefix: String,
    ): Int {
        if (uri.isEmpty()) return 0
        var removed = 0
        synchronized(lock) {
            val iter = entries.entries.iterator()
            while (iter.hasNext()) {
                val entry = iter.next().value
                if (entry.uri != uri || entry.line != line) continue
                val isExactOrLonger = entry.linePrefix == linePrefix || entry.linePrefix.startsWith(linePrefix)
                val isSlidingAncestor = !isExactOrLonger &&
                    linePrefix.startsWith(entry.linePrefix) &&
                    entry.text.startsWith(linePrefix.substring(entry.linePrefix.length))
                if (isExactOrLonger || isSlidingAncestor) {
                    iter.remove()
                    removed++
                }
            }
        }
        return removed
    }

    fun clear() {
        synchronized(lock) {
            entries.clear()
        }
    }
}

/**
 * Dual-slot in-flight completion coalescer (`interactiveSlot` + `speculativeSlot`) so an
 * interactive `chainedTab` call on line `N` never aborts a speculative prefetch on line `N+1`.
 */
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
                if (interactiveSlot?.id == slot.id) {
                    interactiveSlot = null
                }
                if (speculativeSlot?.id == slot.id) {
                    speculativeSlot = null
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
        val speculative: Boolean,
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
    private var interactiveSlot: ActiveSlot? = null
    private var speculativeSlot: ActiveSlot? = null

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
        isCompatibleLocked(interactiveSlot, model, uri, line, linePrefix, suffixHead) ||
            isCompatibleLocked(speculativeSlot, model, uri, line, linePrefix, suffixHead)
    }

    fun tryAdopt(
        model: String,
        uri: String,
        line: Int,
        linePrefix: String,
        suffixHead: String,
    ): AdoptedInFlight? = synchronized(lock) {
        val slot = when {
            isCompatibleLocked(interactiveSlot, model, uri, line, linePrefix, suffixHead) -> interactiveSlot
            isCompatibleLocked(speculativeSlot, model, uri, line, linePrefix, suffixHead) -> speculativeSlot
            else -> null
        } ?: return null

        slot.graceToken++
        slot.graceFuture?.cancel(false)
        slot.graceFuture = null
        slot.waiters++
        val typedExtra = linePrefix.substring(slot.linePrefix.length)
        val (_, addedCloser) = DsConstants.isAutoCloseCompatibleSuffix(slot.suffixHead, suffixHead)
        val adaptedFuture: CompletableFuture<String?> = if (addedCloser.isEmpty()) {
            slot.future
        } else {
            slot.future.thenApply { raw ->
                if (raw != null) DsConstants.trimAddedAutoCloser(raw, addedCloser) else null
            }
        }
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
            future = adaptedFuture,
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
    ): InFlightRegistration = register(
        model = model,
        uri = uri,
        line = line,
        linePrefix = linePrefix,
        suffixHead = suffixHead,
        speculative = false,
        cancelRequest = cancelRequest,
    )

    fun register(
        model: String,
        uri: String,
        line: Int,
        linePrefix: String,
        suffixHead: String,
        speculative: Boolean,
        cancelRequest: () -> Unit,
    ): InFlightRegistration {
        val newSlot = ActiveSlot(
            id = nextId.incrementAndGet(),
            speculative = speculative,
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
            if (speculative) {
                val prev = speculativeSlot
                if (prev != null) {
                    postAction = terminateSlotLocked(prev)
                }
                speculativeSlot = newSlot
            } else {
                val prev = interactiveSlot
                if (prev != null) {
                    postAction = terminateSlotLocked(prev)
                }
                interactiveSlot = newSlot
            }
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
            val slot = interactiveSlot ?: return
            if (!isCompatibleLocked(slot, model, uri, line, linePrefix, suffixHead)) {
                postAction = terminateSlotLocked(slot)
            }
        }
        postAction?.invoke()
    }

    fun cancelAll() {
        var postA: (() -> Unit)? = null
        var postB: (() -> Unit)? = null
        synchronized(lock) {
            interactiveSlot?.let { postA = terminateSlotLocked(it) }
            speculativeSlot?.let { postB = terminateSlotLocked(it) }
        }
        postA?.invoke()
        postB?.invoke()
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
        if (slot.model != model || slot.uri != uri || slot.line != line) {
            return false
        }
        if (!DsConstants.isAutoCloseCompatibleSuffix(slot.suffixHead, suffixHead).first) {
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
        if (interactiveSlot?.id == slot.id) {
            interactiveSlot = null
        }
        if (speculativeSlot?.id == slot.id) {
            speculativeSlot = null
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

    fun invalidateAtPosition(
        uri: String,
        line: Int,
        linePrefix: String,
    ): Int {
        if (uri.isEmpty()) return 0
        var removed = 0
        synchronized(lock) {
            val iter = entries.entries.iterator()
            while (iter.hasNext()) {
                val key = iter.next().key
                if (key.uri == uri &&
                    key.line == line &&
                    (key.linePrefix == linePrefix || key.linePrefix.startsWith(linePrefix))
                ) {
                    iter.remove()
                    removed++
                }
            }
        }
        return removed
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

/**
 * Tracks the most recently displayed suggestion site and detects Space -> Backspace nudge
 * gestures so the next completion request bypasses stale local caches and gets a one-shot
 * temperature bump to escape deterministic `temperature = 0` repetition.
 */
class NudgeRegenTracker(
    internal var nowProvider: () -> Long = { System.currentTimeMillis() },
) {
    private data class ShownSite(
        val uri: String,
        val line: Int,
        val linePrefix: String,
        val text: String,
        val tsMs: Long,
    )

    private data class NudgeCandidate(
        val uri: String,
        val line: Int,
        val origPrefix: String,
        val insertedWs: String,
        val previousText: String,
        val tsMs: Long,
    )

    private data class ArmedNudge(
        val uri: String,
        val line: Int,
        val linePrefix: String,
        val previousText: String,
        val tsMs: Long,
    )

    private val lock = Any()
    private var lastShownSite: ShownSite? = null
    private var nudgeCandidate: NudgeCandidate? = null
    private var armedNudge: ArmedNudge? = null

    fun recordShown(
        uri: String,
        line: Int,
        linePrefix: String,
        text: String,
    ) {
        if (uri.isEmpty() || text.isEmpty()) return
        val now = nowProvider()
        synchronized(lock) {
            lastShownSite = ShownSite(uri = uri, line = line, linePrefix = linePrefix, text = text, tsMs = now)
            val cand = nudgeCandidate
            if (cand != null && (cand.uri != uri || cand.line != line || cand.origPrefix == linePrefix)) {
                nudgeCandidate = null
            }
        }
    }

    fun onWhitespaceInsert(
        uri: String,
        line: Int,
        origPrefix: String,
        insertedWs: String,
    ): Boolean {
        if (uri.isEmpty() || insertedWs.length !in 1..4 || !insertedWs.all { it == ' ' || it == '\t' }) {
            return false
        }
        val now = nowProvider()
        synchronized(lock) {
            val shown = lastShownSite ?: return false
            if (shown.uri == uri &&
                shown.line == line &&
                shown.linePrefix == origPrefix &&
                (now - shown.tsMs) <= LAST_SHOWN_SITE_TTL_MS
            ) {
                nudgeCandidate = NudgeCandidate(
                    uri = uri,
                    line = line,
                    origPrefix = origPrefix,
                    insertedWs = insertedWs,
                    previousText = shown.text,
                    tsMs = now,
                )
                return true
            }
            return false
        }
    }

    fun onDelete(
        uri: String,
        line: Int,
        postDeleteLinePrefix: String,
        @Suppress("UNUSED_PARAMETER") deletedText: String = "",
    ): Boolean {
        if (uri.isEmpty()) return false
        val now = nowProvider()
        synchronized(lock) {
            val cand = nudgeCandidate
            if (cand != null &&
                cand.uri == uri &&
                cand.line == line &&
                cand.origPrefix == postDeleteLinePrefix &&
                (now - cand.tsMs) <= NUDGE_CANDIDATE_TTL_MS
            ) {
                armedNudge = ArmedNudge(
                    uri = uri,
                    line = line,
                    linePrefix = postDeleteLinePrefix,
                    previousText = cand.previousText,
                    tsMs = now,
                )
                nudgeCandidate = null
                return true
            }
            if (cand != null && cand.uri == uri) {
                nudgeCandidate = null
            }
            return false
        }
    }

    fun onNormalEdit(uri: String) {
        if (uri.isEmpty()) return
        synchronized(lock) {
            if (nudgeCandidate?.uri == uri) nudgeCandidate = null
            if (armedNudge?.uri == uri) armedNudge = null
        }
    }

    fun hasActiveNudge(
        uri: String,
        line: Int,
        linePrefix: String,
    ): Boolean {
        if (uri.isEmpty()) return false
        val now = nowProvider()
        synchronized(lock) {
            val nudge = armedNudge ?: return false
            if (now - nudge.tsMs > NUDGE_REGEN_TTL_MS) {
                armedNudge = null
                return false
            }
            return nudge.uri == uri && nudge.line == line && nudge.linePrefix == linePrefix
        }
    }

    fun consumeNudge(
        uri: String,
        line: Int,
        linePrefix: String,
    ): Boolean {
        if (uri.isEmpty()) return false
        val now = nowProvider()
        synchronized(lock) {
            val nudge = armedNudge ?: return false
            if (now - nudge.tsMs > NUDGE_REGEN_TTL_MS) {
                armedNudge = null
                return false
            }
            if (nudge.uri == uri && nudge.line == line && nudge.linePrefix == linePrefix) {
                armedNudge = null
                return true
            }
            return false
        }
    }

    fun matchesLastShown(
        uri: String,
        line: Int,
        linePrefix: String,
    ): Boolean {
        if (uri.isEmpty()) return false
        val now = nowProvider()
        synchronized(lock) {
            val shown = lastShownSite ?: return false
            return shown.uri == uri &&
                shown.line == line &&
                shown.linePrefix == linePrefix &&
                (now - shown.tsMs) <= LAST_SHOWN_SITE_TTL_MS
        }
    }

    fun clear() {
        synchronized(lock) {
            lastShownSite = null
            nudgeCandidate = null
            armedNudge = null
        }
    }

    companion object {
        const val NUDGE_REGEN_MIN_TEMPERATURE = 0.4
        const val NUDGE_CANDIDATE_TTL_MS = 4_000L
        const val NUDGE_REGEN_TTL_MS = 5_000L
        const val LAST_SHOWN_SITE_TTL_MS = 15_000L
    }
}

object AdaptiveDebounce {
    private val RE_FAST_PUNCT_BEFORE = Regex("[{(:;.,>=]\\s*\\z")

    fun computeDelayMs(
        baseMs: Long,
        lastKeystrokeGapMs: Long,
        linePrefixBeforeCaret: String,
        prevLinesBeforeCaret: List<String>,
        silenceMultiplier: Double = 1.0,
    ): Long {
        val base = if (baseMs >= 0L) baseMs else 200L
        val rawDelay = if (base < 150L) {
            base
        } else if (lastKeystrokeGapMs in 0L until 55L) {
            if (base <= 300L) minOf(base + 70L, 300L) else base + 70L
        } else if (RE_FAST_PUNCT_BEFORE.containsMatchIn(linePrefixBeforeCaret)) {
            maxOf(70L, (base * 0.45).roundToLong())
        } else if (linePrefixBeforeCaret.isBlank() && prevLinesBeforeCaret.isNotEmpty()) {
            var blockDelay = base
            for (i in prevLinesBeforeCaret.lastIndex downTo 0) {
                val prevTrim = prevLinesBeforeCaret[i].trim()
                if (prevTrim.isEmpty()) continue
                if (prevTrim.endsWith("{") || prevTrim.endsWith(":") || prevTrim.endsWith("->")) {
                    blockDelay = maxOf(70L, (base * 0.45).roundToLong())
                }
                break
            }
            blockDelay
        } else {
            base
        }
        return if (silenceMultiplier > 1.0) {
            (rawDelay * silenceMultiplier).roundToLong()
        } else {
            rawDelay
        }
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
        val fileName = uri.substringAfterLast('/').substringAfterLast('\\').substringBefore('?')
        synchronized(lock) {
            val last = edits.lastOrNull()
            if (last != null && last.uri == uri && last.line == line && !last.isDelete && last.source == "user") {
                edits[edits.lastIndex] = last.copy(
                    text = lineText,
                    ts = nowMs,
                )
            } else {
                edits.add(
                    RecentEdit(
                        uri = uri,
                        line = line,
                        text = lineText,
                        ts = nowMs,
                        fileName = fileName,
                    ),
                )
                while (edits.size > DsConstants.RECENT_EDITS_MAX) {
                    edits.removeAt(0)
                }
            }
        }
    }

    private data class ChangedDiffSlice(
        val effectiveLine: Int,
        val oldSlice: String,
        val newSlice: String,
    )

    private fun extractChangedDiffSlice(line: Int, oldText: String, newText: String): ChangedDiffSlice {
        val oldNorm = oldText.replace("\r\n", "\n").replace('\r', '\n')
        val newNorm = newText.replace("\r\n", "\n").replace('\r', '\n')
        if (oldNorm.isEmpty() || newNorm.isEmpty() || oldNorm == newNorm) {
            return ChangedDiffSlice(effectiveLine = line, oldSlice = oldNorm, newSlice = newNorm)
        }
        val oldLines = oldNorm.split('\n')
        val newLines = newNorm.split('\n')
        var prefix = 0
        val maxPrefix = minOf(oldLines.size, newLines.size)
        while (prefix < maxPrefix && oldLines[prefix] == newLines[prefix]) {
            prefix++
        }
        var suffix = 0
        val maxSuffix = minOf(oldLines.size - prefix, newLines.size - prefix)
        while (
            suffix < maxSuffix &&
            oldLines[oldLines.size - 1 - suffix] == newLines[newLines.size - 1 - suffix]
        ) {
            suffix++
        }
        return ChangedDiffSlice(
            effectiveLine = line + prefix,
            oldSlice = oldLines.subList(prefix, oldLines.size - suffix).joinToString("\n"),
            newSlice = newLines.subList(prefix, newLines.size - suffix).joinToString("\n"),
        )
    }

    fun recordStructuredEdit(
        uri: String,
        fileName: String,
        line: Int,
        oldText: String,
        newText: String,
        isDelete: Boolean = false,
        source: String = "user",
        nowMs: Long = System.currentTimeMillis(),
    ) {
        val diffSlice = extractChangedDiffSlice(line, oldText, newText)
        val effectiveLine = diffSlice.effectiveLine
        val cleanOld = compactDiffSnippet(diffSlice.oldSlice)
        val cleanNew = compactDiffSnippet(diffSlice.newSlice)
        if (cleanOld.isEmpty() && cleanNew.isEmpty()) return
        val effectiveDelete = isDelete || (cleanNew.isEmpty() && cleanOld.isNotEmpty())
        val resolvedName = fileName.ifBlank {
            uri.substringAfterLast('/').substringAfterLast('\\').substringBefore('?').ifBlank { "untitled" }
        }
        synchronized(lock) {
            val last = edits.lastOrNull()
            if (last != null &&
                last.uri == uri &&
                last.line == effectiveLine &&
                !last.isDelete &&
                !effectiveDelete &&
                last.source == source
            ) {
                val mergedOld = last.oldText.ifEmpty { cleanOld }
                edits[edits.lastIndex] = RecentEdit(
                    uri = uri,
                    line = effectiveLine,
                    text = cleanNew,
                    ts = nowMs,
                    fileName = resolvedName,
                    oldText = if (mergedOld != cleanNew) mergedOld else "",
                    isDelete = false,
                    source = source,
                )
            } else {
                edits.add(
                    RecentEdit(
                        uri = uri,
                        line = effectiveLine,
                        text = if (effectiveDelete) "- ${cleanOld.ifEmpty { "[deleted]" }}" else cleanNew,
                        ts = nowMs,
                        fileName = resolvedName,
                        oldText = if (effectiveDelete || cleanOld != cleanNew) cleanOld else "",
                        isDelete = effectiveDelete,
                        source = source,
                    ),
                )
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

    fun formatCrossFileDiffHistories(
        maxEntries: Int = 10,
        maxChars: Int = 1400,
        nowMs: Long = System.currentTimeMillis(),
        isIgnored: (String) -> Boolean = { false },
    ): String {
        val fresh = synchronized(lock) {
            edits.filter { (nowMs - it.ts) < DsConstants.RECENT_EDITS_TTL_MS && !isIgnored(it.uri) }
        }
        if (fresh.isEmpty()) return ""
        val items = ArrayList<String>(minOf(fresh.size, maxEntries))
        var used = 0
        for (i in fresh.lastIndex downTo 0) {
            if (items.size >= maxEntries) break
            val e = fresh[i]
            val fname = e.fileName.ifBlank {
                e.uri.substringAfterLast('/').substringAfterLast('\\').substringBefore('?').ifBlank { "file" }
            }
            val aiTag = if (e.source == "ai_transform") " [AI修改]" else ""
            val body = when {
                e.isDelete -> "--- $fname:第${e.line + 1}行$aiTag\n- ${e.oldText.ifEmpty { "(已删除行)" }}"
                e.oldText.isNotEmpty() && e.oldText != e.text ->
                    "@@ $fname:第${e.line + 1}行$aiTag @@\n- ${e.oldText}\n+ ${e.text}"
                else -> "@@ $fname:第${e.line + 1}行$aiTag @@\n+ ${e.text}"
            }
            if (used + body.length > maxChars) break
            items.add(0, body)
            used += body.length + 1
        }
        return items.joinToString("\n")
    }

    fun clear() {
        synchronized(lock) {
            edits.clear()
        }
    }

    private fun compactDiffSnippet(raw: String): String =
        raw.replace("\r\n", "\n")
            .replace('\r', '\n')
            .split('\n')
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .take(3)
            .joinToString(" / ")
            .take(150)
}

/**
 * Bounded LRU tracker for recently viewed code chunks across tabs and scroll positions.
 */
class RecentViewportsTracker(
    private val maxItems: Int = 6,
    private val ttlMs: Long = 180_000L,
    private val budgetChars: Int = 460,
) {
    private val lock = Any()
    private val items = ArrayList<ViewportSnippet>()

    fun recordViewport(
        uri: String,
        fileName: String,
        languageId: String,
        startLine: Int,
        endLine: Int,
        snippetText: String,
        nowMs: Long = System.currentTimeMillis(),
    ) {
        val clean = snippetText
            .lineSequence()
            .map { it.trimEnd() }
            .filter { it.isNotBlank() }
            .take(20)
            .joinToString("\n")
            .take(600)
        if (clean.lines().size < 2) return
        synchronized(lock) {
            items.removeAll { it.uri == uri && abs(it.startLine - startLine) <= 15 }
            items.add(
                ViewportSnippet(
                    uri = uri,
                    fileName = fileName,
                    languageId = languageId,
                    startLine = startLine,
                    endLine = endLine,
                    text = clean,
                    ts = nowMs,
                ),
            )
            while (items.size > maxItems) {
                items.removeAt(0)
            }
        }
    }

    fun formatRecentViewports(
        currentUri: String,
        currentLangId: String,
        currentLine: Int,
        nowMs: Long = System.currentTimeMillis(),
        isIgnored: (String) -> Boolean = { false },
    ): String {
        val snapshot = synchronized(lock) { items.toList() }
        if (snapshot.isEmpty()) return ""
        val cmt = DsConstants.commentPrefix(currentLangId)
        val picked = ArrayList<String>(2)
        var used = 0
        for (i in snapshot.lastIndex downTo 0) {
            if (picked.size >= 2) break
            val vp = snapshot[i]
            if (nowMs - vp.ts > ttlMs) continue
            if (isIgnored(vp.uri)) continue
            if (vp.uri == currentUri && abs(vp.startLine - currentLine) < 80) continue
            val compact = vp.text
                .lineSequence()
                .map { "$cmt   ${it.trim()}" }
                .take(8)
                .joinToString("\n")
            val block = "$cmt 最近浏览 (${vp.fileName}:${vp.startLine + 1}-${vp.endLine + 1}):\n$compact"
            if (used + block.length > budgetChars) continue
            picked.add(0, block)
            used += block.length + 1
        }
        return if (picked.isNotEmpty()) picked.joinToString("\n") + "\n" else ""
    }

    fun clear() {
        synchronized(lock) {
            items.clear()
        }
    }
}
