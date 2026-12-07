package com.dsautocomplete.core.telemetry

import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.ThinkingLevel
import kotlin.math.roundToLong

data class TelemetrySnapshot(
    val requests: Long,
    val completions: Long,
    val accepted: Long,
    val cacheHits: Long,
    val slidingHits: Long,
    val retries: Long,
    val errors: Long,
    val tokensUsed: Long,
    val lastLatencyMs: Long,
    val avgLatencyMs: Long,
    val lastTtftMs: Long,
    val avgTtftMs: Long,
    val hasLatencySample: Boolean = false,
    val hasTtftSample: Boolean = false,
    val rejected: Long = 0L,
    val partialAccepted: Long = 0L,
    val undoneAfterAccept: Long = 0L,
    val nesShown: Long = 0L,
    val nesAccepted: Long = 0L,
    val suppressedByGate: Long = 0L,
)

class DsTelemetry {
    private val lock = Any()

    private var requests: Long = 0L
    private var completions: Long = 0L
    private var accepted: Long = 0L
    private var cacheHits: Long = 0L
    private var slidingHits: Long = 0L
    private var retries: Long = 0L
    private var errors: Long = 0L
    private var tokensUsed: Long = 0L
    private var lastLatencyMs: Long = 0L
    private var avgLatencyMs: Long = 0L
    private var lastTtftMs: Long = 0L
    private var avgTtftMs: Long = 0L
    private var hasLatencySample: Boolean = false
    private var hasTtftSample: Boolean = false
    private var rejected: Long = 0L
    private var partialAccepted: Long = 0L
    private var undoneAfterAccept: Long = 0L
    private var nesShown: Long = 0L
    private var nesAccepted: Long = 0L
    private var suppressedByGate: Long = 0L

    fun bumpRequests() {
        synchronized(lock) { requests++ }
    }

    fun bumpCompletions() {
        synchronized(lock) { completions++ }
    }

    fun bumpAccepted() {
        synchronized(lock) { accepted++ }
    }

    fun bumpRejected() {
        synchronized(lock) { rejected++ }
    }

    fun bumpPartialAccepted() {
        synchronized(lock) { partialAccepted++ }
    }

    fun bumpUndoneAfterAccept() {
        synchronized(lock) { undoneAfterAccept++ }
    }

    fun bumpNesShown() {
        synchronized(lock) { nesShown++ }
    }

    fun bumpNesAccepted() {
        synchronized(lock) { nesAccepted++ }
    }

    fun bumpSuppressedByGate() {
        synchronized(lock) { suppressedByGate++ }
    }

    fun bumpCacheHits() {
        synchronized(lock) { cacheHits++ }
    }

    fun bumpSlidingHits() {
        synchronized(lock) { slidingHits++ }
    }

    fun bumpRetries() {
        synchronized(lock) { retries++ }
    }

    fun bumpErrors() {
        synchronized(lock) { errors++ }
    }

    fun addTokensUsed(n: Long) {
        if (n <= 0L) return
        synchronized(lock) { tokensUsed += n }
    }

    fun recordLatency(ms: Long) {
        if (ms < 0L) return
        synchronized(lock) {
            lastLatencyMs = ms
            avgLatencyMs = if (hasLatencySample) {
                (avgLatencyMs * 0.8 + ms * 0.2).roundToLong()
            } else {
                ms
            }
            hasLatencySample = true
        }
    }

    fun recordTtft(ms: Long) {
        if (ms < 0L) return
        synchronized(lock) {
            lastTtftMs = ms
            avgTtftMs = if (hasTtftSample) {
                (avgTtftMs * 0.8 + ms * 0.2).roundToLong()
            } else {
                ms
            }
            hasTtftSample = true
        }
    }

    fun snapshot(): TelemetrySnapshot = synchronized(lock) {
        TelemetrySnapshot(
            requests = requests,
            completions = completions,
            accepted = accepted,
            cacheHits = cacheHits,
            slidingHits = slidingHits,
            retries = retries,
            errors = errors,
            tokensUsed = tokensUsed,
            lastLatencyMs = lastLatencyMs,
            avgLatencyMs = avgLatencyMs,
            lastTtftMs = lastTtftMs,
            avgTtftMs = avgTtftMs,
            hasLatencySample = hasLatencySample,
            hasTtftSample = hasTtftSample,
            rejected = rejected,
            partialAccepted = partialAccepted,
            undoneAfterAccept = undoneAfterAccept,
            nesShown = nesShown,
            nesAccepted = nesAccepted,
            suppressedByGate = suppressedByGate,
        )
    }

    fun formatStatsSummary(model: String, thinking: ThinkingLevel): String {
        val s = snapshot()
        val totalPositive = s.accepted + s.partialAccepted
        val acceptRate = if (s.completions > 0L) {
            (totalPositive * 100.0 / s.completions).roundToLong()
        } else {
            0L
        }
        val totalCacheHits = s.cacheHits + s.slidingHits
        val cacheDenom = s.requests + totalCacheHits
        val cacheRate = if (cacheDenom > 0L) {
            (totalCacheHits * 100.0 / cacheDenom).roundToLong()
        } else {
            0L
        }

        val sb = StringBuilder()
        sb.append("DS Autocomplete v").append(DsConstants.EXTENSION_VERSION)
            .append(" · ").append(model.ifBlank { DsConstants.DEFAULT_MODEL })
            .append(" · 思考: ").append(thinking.label).append('\n')
        sb.append("补全 ").append(s.completions).append(" 次 · 接受 ").append(s.accepted)
            .append(" (部分 ").append(s.partialAccepted).append(", ").append(acceptRate).append("%)")
            .append(" · 拒绝 ").append(s.rejected)
            .append(" · 采纳后撤销 ").append(s.undoneAfterAccept).append('\n')
        sb.append("缓存命中 ").append(totalCacheHits)
            .append(" (").append(cacheRate).append("%, 滑窗 ").append(s.slidingHits).append(")")
            .append(" · NES 展示 ").append(s.nesShown).append(" / 采纳 ").append(s.nesAccepted)
            .append(" · 静默门控抑制 ").append(s.suppressedByGate).append('\n')
        sb.append("API 请求 ").append(s.requests).append(" 次 · 重试 ").append(s.retries)
            .append(" 次 · 错误 ").append(s.errors).append(" 次 · 约 ").append(s.tokensUsed).append(" tokens")
        if (s.hasTtftSample || s.hasLatencySample) {
            sb.append('\n')
            if (s.hasTtftSample) {
                sb.append("首字延迟 ").append(s.lastTtftMs).append("ms (均值 ").append(s.avgTtftMs).append("ms)")
            }
            if (s.hasLatencySample) {
                if (s.hasTtftSample) sb.append(" · ")
                sb.append("总耗时 ").append(s.lastLatencyMs).append("ms (均值 ").append(s.avgLatencyMs).append("ms)")
            }
        }
        return sb.toString()
    }

    fun reset() {
        synchronized(lock) {
            requests = 0L
            completions = 0L
            accepted = 0L
            cacheHits = 0L
            slidingHits = 0L
            retries = 0L
            errors = 0L
            tokensUsed = 0L
            lastLatencyMs = 0L
            avgLatencyMs = 0L
            lastTtftMs = 0L
            avgTtftMs = 0L
            hasLatencySample = false
            hasTtftSample = false
            rejected = 0L
            partialAccepted = 0L
            undoneAfterAccept = 0L
            nesShown = 0L
            nesAccepted = 0L
            suppressedByGate = 0L
        }
    }
}

/**
 * Thread-safe rejection/undo cooldown blacklist (12s TTL) and Online-RL-inspired adaptive silence
 * gate controlling debounce backoff (`1.0x` -> `1.5x` -> `2.0x`) and low-confidence suppression.
 */
class DsSilenceGate(
    private val telemetry: DsTelemetry? = null,
) {
    private data class BlacklistEntry(
        val uri: String,
        val line: Int,
        val linePrefix: String,
        val suggestionText: String,
        val reason: String,
        val ts: Long,
    )

    private data class AcceptedRecord(
        val uri: String,
        val line: Int,
        val linePrefix: String,
        val text: String,
        val ts: Long,
    )

    private val lock = Any()
    private val blacklist = ArrayDeque<BlacklistEntry>()
    private val recentOutcomes = ArrayDeque<Int>()
    private var consecutiveRejects: Int = 0
    private var lastRejectAtMs: Long = 0L
    private var lastAccepted: AcceptedRecord? = null

    fun recordAccepted(
        uri: String,
        line: Int,
        linePrefix: String,
        text: String,
        isPartial: Boolean = false,
        nowMs: Long = System.currentTimeMillis(),
    ) {
        synchronized(lock) {
            lastAccepted = AcceptedRecord(
                uri = uri,
                line = line,
                linePrefix = linePrefix,
                text = text.trim(),
                ts = nowMs,
            )
            consecutiveRejects = 0
            pushOutcomeLocked(1)
        }
        if (isPartial) {
            telemetry?.bumpPartialAccepted()
        } else {
            telemetry?.bumpAccepted()
        }
    }

    fun recordRejection(
        uri: String,
        line: Int,
        linePrefix: String,
        suggestionText: String,
        reason: String = "escape",
        nowMs: Long = System.currentTimeMillis(),
    ) {
        if (uri.isEmpty()) return
        synchronized(lock) {
            pruneBlacklistLocked(nowMs)
            blacklist.addLast(
                BlacklistEntry(
                    uri = uri,
                    line = line,
                    linePrefix = linePrefix,
                    suggestionText = suggestionText.trim(),
                    reason = reason,
                    ts = nowMs,
                ),
            )
            while (blacklist.size > MAX_BLACKLIST_ENTRIES) {
                blacklist.removeFirst()
            }
            if (reason == "escape" || reason == "undo") {
                if (lastRejectAtMs > 0L && nowMs - lastRejectAtMs > BACKOFF_DECAY_MS) {
                    consecutiveRejects = 0
                }
                consecutiveRejects++
                lastRejectAtMs = nowMs
                pushOutcomeLocked(0)
            }
        }
        if (reason == "undo") {
            telemetry?.bumpUndoneAfterAccept()
        } else if (reason == "escape") {
            telemetry?.bumpRejected()
        }
    }

    /**
     * Handles a document change triggered while `UndoManager.isUndoInProgress` is true.
     * Returns `true` if the undo reverted an acceptance within the 3-second `undoneAfterAccept` window.
     */
    fun handleUndo(
        uri: String,
        fallbackLine: Int,
        fallbackLinePrefix: String,
        nowMs: Long = System.currentTimeMillis(),
    ): Boolean {
        if (uri.isEmpty()) return false
        var revertedRecentAccept: AcceptedRecord? = null
        synchronized(lock) {
            val prev = lastAccepted
            if (prev != null && prev.uri == uri && nowMs - prev.ts <= UNDO_AFTER_ACCEPT_WINDOW_MS) {
                revertedRecentAccept = prev
                lastAccepted = null
            }
        }
        val reverted = revertedRecentAccept
        if (reverted != null) {
            recordRejection(
                uri = uri,
                line = reverted.line,
                linePrefix = reverted.linePrefix,
                suggestionText = reverted.text,
                reason = "undo",
                nowMs = nowMs,
            )
            return true
        }
        recordRejection(
            uri = uri,
            line = fallbackLine,
            linePrefix = fallbackLinePrefix,
            suggestionText = "",
            reason = "undo_edit",
            nowMs = nowMs,
        )
        return false
    }

    fun isBlacklisted(
        uri: String,
        line: Int,
        linePrefix: String,
        suggestionText: String = "",
        nowMs: Long = System.currentTimeMillis(),
    ): Boolean = synchronized(lock) {
        pruneBlacklistLocked(nowMs)
        val normSug = suggestionText.trim()
        for (i in blacklist.indices.reversed()) {
            val e = blacklist[i]
            if (e.uri != uri || e.line != line) continue
            if (e.linePrefix == linePrefix) {
                if (normSug.isEmpty() || e.suggestionText.isEmpty() || e.suggestionText == normSug) {
                    return@synchronized true
                }
            }
            if (normSug.isNotEmpty() && e.suggestionText.isNotEmpty() && e.suggestionText == normSug) {
                return@synchronized true
            }
        }
        false
    }

    fun getDebounceMultiplier(nowMs: Long = System.currentTimeMillis()): Double = synchronized(lock) {
        if (consecutiveRejects < 2) return@synchronized 1.0
        if (lastRejectAtMs > 0L && nowMs - lastRejectAtMs > BACKOFF_DECAY_MS) {
            consecutiveRejects = 0
            return@synchronized 1.0
        }
        if (consecutiveRejects >= 3) 2.0 else 1.5
    }

    fun computeConfidenceScore(
        suggestionText: String,
        lineBeforeCaret: String,
        lineAfterCaret: String,
    ): Double = synchronized(lock) {
        val trimmed = suggestionText.trim()
        if (trimmed.isEmpty()) return@synchronized 0.0

        var score = 0.65
        if (RE_MID_IDENT_BEFORE.containsMatchIn(lineBeforeCaret) &&
            RE_MID_IDENT_AFTER.containsMatchIn(lineAfterCaret)
        ) {
            score -= 0.30
        }
        if (RE_STRUCTURAL_TRIGGER.containsMatchIn(lineBeforeCaret) || lineBeforeCaret.isBlank()) {
            score += 0.15
        }
        if (trimmed.length == 1 && trimmed[0] !in charArrayOf(')', ']', '}', '\'', '"', '`', ';')) {
            score -= 0.25
        }
        if (consecutiveRejects >= 3) {
            score -= 0.28
        } else if (consecutiveRejects == 2) {
            score -= 0.15
        }
        if (recentOutcomes.size >= 6) {
            val acceptRate = recentOutcomes.sum().toDouble() / recentOutcomes.size.toDouble()
            if (acceptRate < 0.18) score -= 0.18
            else if (acceptRate > 0.5) score += 0.10
        }
        score.coerceIn(0.0, 1.0)
    }

    fun shouldSuppressSuggestion(
        suggestionText: String,
        lineBeforeCaret: String,
        lineAfterCaret: String,
        isExplicit: Boolean = false,
        filterWhitespaceOnly: Boolean = true,
        adaptiveGateEnabled: Boolean = true,
    ): Boolean {
        if (filterWhitespaceOnly && suggestionText.isBlank()) {
            telemetry?.bumpSuppressedByGate()
            return true
        }
        if (isExplicit || !adaptiveGateEnabled) return false
        val score = computeConfidenceScore(suggestionText, lineBeforeCaret, lineAfterCaret)
        if (score < 0.25) {
            telemetry?.bumpSuppressedByGate()
            return true
        }
        return false
    }

    fun clear() {
        synchronized(lock) {
            blacklist.clear()
            recentOutcomes.clear()
            consecutiveRejects = 0
            lastRejectAtMs = 0L
            lastAccepted = null
        }
    }

    private fun pruneBlacklistLocked(nowMs: Long) {
        while (blacklist.isNotEmpty() && nowMs - blacklist.first().ts >= REJECTION_COOLDOWN_MS) {
            blacklist.removeFirst()
        }
    }

    private fun pushOutcomeLocked(value: Int) {
        recentOutcomes.addLast(value)
        while (recentOutcomes.size > OUTCOME_WINDOW_MAX) {
            recentOutcomes.removeFirst()
        }
    }

    companion object {
        const val REJECTION_COOLDOWN_MS = 12_000L
        const val UNDO_AFTER_ACCEPT_WINDOW_MS = 3_000L
        const val BACKOFF_DECAY_MS = 45_000L
        private const val MAX_BLACKLIST_ENTRIES = 32
        private const val OUTCOME_WINDOW_MAX = 16

        private val RE_MID_IDENT_BEFORE = Regex("[A-Za-z0-9_\$]\\z")
        private val RE_MID_IDENT_AFTER = Regex("^[A-Za-z0-9_\$]")
        private val RE_STRUCTURAL_TRIGGER = Regex("[{(:=.,>]\\s*\\z")
    }
}
