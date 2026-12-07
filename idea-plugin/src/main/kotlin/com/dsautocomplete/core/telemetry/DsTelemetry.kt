package com.dsautocomplete.core.telemetry

import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.ThinkingLevel
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import kotlin.math.ceil
import kotlin.math.roundToLong

data class DiagnosticEvent(
    val ts: Long,
    val outcome: String,
    val reason: String = "",
    val detail: String = "",
    val ttftMs: Long? = null,
    val latencyMs: Long? = null,
    val fileName: String = "",
    val line: Int? = null,
)

data class CircuitDiagnosticSnapshot(
    val apiBase: String,
    val state: String,
    val consecutiveFailures: Int,
    val remainingCooldownMs: Long,
    val lastError: String = "",
)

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
    val coalesceHits: Long = 0L,
    val negativeCacheHits: Long = 0L,
    val circuitOpenSkips: Long = 0L,
    val p50TtftMs: Long = 0L,
    val p95TtftMs: Long = 0L,
    val p50LatencyMs: Long = 0L,
    val p95LatencyMs: Long = 0L,
)

class DsTelemetry {
    private val lock = Any()

    private var requests: Long = 0L
    private var completions: Long = 0L
    private var accepted: Long = 0L
    private var cacheHits: Long = 0L
    private var slidingHits: Long = 0L
    private var coalesceHits: Long = 0L
    private var negativeCacheHits: Long = 0L
    private var circuitOpenSkips: Long = 0L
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

    private val ttftSamples = ArrayDeque<Long>(MAX_LATENCY_SAMPLES)
    private val latencySamples = ArrayDeque<Long>(MAX_LATENCY_SAMPLES)
    private val diagnosticEvents = ArrayDeque<DiagnosticEvent>(MAX_DIAGNOSTIC_EVENTS)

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

    fun bumpCoalesceHits() {
        synchronized(lock) { coalesceHits++ }
    }

    fun bumpNegativeCacheHits() {
        synchronized(lock) { negativeCacheHits++ }
    }

    fun bumpCircuitOpenSkips() {
        synchronized(lock) { circuitOpenSkips++ }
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
            pushRingSample(latencySamples, ms)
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
            pushRingSample(ttftSamples, ms)
        }
    }

    fun recordDiagnosticEvent(event: DiagnosticEvent) {
        val cleanedDetail = event.detail.replace('\r', ' ').replace('\n', ' ').trim().take(160)
        val normalized = event.copy(detail = cleanedDetail)
        synchronized(lock) {
            diagnosticEvents.addLast(normalized)
            while (diagnosticEvents.size > MAX_DIAGNOSTIC_EVENTS) {
                diagnosticEvents.removeFirst()
            }
        }
    }

    fun recordDiagnosticEvent(
        outcome: String,
        reason: String = "",
        detail: String = "",
        ttftMs: Long? = null,
        latencyMs: Long? = null,
        fileName: String = "",
        line: Int? = null,
        ts: Long = System.currentTimeMillis(),
    ) {
        recordDiagnosticEvent(
            DiagnosticEvent(
                ts = ts,
                outcome = outcome,
                reason = reason,
                detail = detail,
                ttftMs = ttftMs,
                latencyMs = latencyMs,
                fileName = fileName,
                line = line,
            ),
        )
    }

    fun recentDiagnosticEvents(): List<DiagnosticEvent> = synchronized(lock) {
        diagnosticEvents.toList()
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
            coalesceHits = coalesceHits,
            negativeCacheHits = negativeCacheHits,
            circuitOpenSkips = circuitOpenSkips,
            p50TtftMs = computePercentileLocked(ttftSamples, 0.50),
            p95TtftMs = computePercentileLocked(ttftSamples, 0.95),
            p50LatencyMs = computePercentileLocked(latencySamples, 0.50),
            p95LatencyMs = computePercentileLocked(latencySamples, 0.95),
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
            .append(" (").append(cacheRate).append("%, 滑窗 ").append(s.slidingHits)
            .append(", 合并 ").append(s.coalesceHits).append(")")
            .append(" · NES 展示 ").append(s.nesShown).append(" / 采纳 ").append(s.nesAccepted)
            .append(" · 静默门控抑制 ").append(s.suppressedByGate).append('\n')
        sb.append("API 请求 ").append(s.requests).append(" 次 · 重试 ").append(s.retries)
            .append(" 次 · 错误 ").append(s.errors).append(" 次 · 约 ").append(s.tokensUsed).append(" tokens\n")
        sb.append("负缓存跳过 ").append(s.negativeCacheHits).append(" 次 · 熔断跳过 ").append(s.circuitOpenSkips).append(" 次")
        if (s.hasTtftSample || s.hasLatencySample) {
            sb.append('\n')
            if (s.hasTtftSample) {
                sb.append("首字延迟 ").append(s.lastTtftMs).append("ms (均值 ").append(s.avgTtftMs)
                    .append("ms, P50 ").append(s.p50TtftMs).append("ms / P95 ").append(s.p95TtftMs).append("ms)")
            }
            if (s.hasLatencySample) {
                if (s.hasTtftSample) sb.append(" · ")
                sb.append("总耗时 ").append(s.lastLatencyMs).append("ms (均值 ").append(s.avgLatencyMs)
                    .append("ms, P50 ").append(s.p50LatencyMs).append("ms / P95 ").append(s.p95LatencyMs).append("ms)")
            }
        }
        return sb.toString()
    }

    fun formatDiagnosticsReport(
        model: String,
        thinking: ThinkingLevel,
        apiBase: String = "",
        circuitEndpoints: List<CircuitDiagnosticSnapshot> = emptyList(),
        negativeCacheSize: Int = 0,
    ): String {
        val s: TelemetrySnapshot
        val ttftCount: Int
        val latCount: Int
        val events: List<DiagnosticEvent>
        synchronized(lock) {
            s = TelemetrySnapshot(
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
                coalesceHits = coalesceHits,
                negativeCacheHits = negativeCacheHits,
                circuitOpenSkips = circuitOpenSkips,
                p50TtftMs = computePercentileLocked(ttftSamples, 0.50),
                p95TtftMs = computePercentileLocked(ttftSamples, 0.95),
                p50LatencyMs = computePercentileLocked(latencySamples, 0.50),
                p95LatencyMs = computePercentileLocked(latencySamples, 0.95),
            )
            ttftCount = ttftSamples.size
            latCount = latencySamples.size
            events = diagnosticEvents.toList()
        }

        val acceptRate = if (s.completions > 0L) (s.accepted * 100.0 / s.completions).roundToLong() else 0L
        val totalCacheHits = s.cacheHits + s.slidingHits
        val cacheDenom = s.requests + totalCacheHits
        val cacheRate = if (cacheDenom > 0L) (totalCacheHits * 100.0 / cacheDenom).roundToLong() else 0L

        val sb = StringBuilder()
        sb.append("=== DS Autocomplete 实时诊断报告 ===\n")
        sb.append("版本: v").append(DsConstants.EXTENSION_VERSION)
            .append(" | 模型: ").append(model.ifBlank { DsConstants.DEFAULT_MODEL })
            .append(" | 思考: ").append(thinking.label)
            .append(" | 接口: ").append(apiBase.ifBlank { DsConstants.DEFAULT_FIM_URL }).append('\n')
        sb.append("首字延迟 (TTFT, 样本 ").append(ttftCount).append('/').append(MAX_LATENCY_SAMPLES)
            .append("): 最近 ").append(s.lastTtftMs).append("ms | 均值 ").append(s.avgTtftMs)
            .append("ms | P50 ").append(s.p50TtftMs).append("ms | P95 ").append(s.p95TtftMs).append("ms\n")
        sb.append("请求总耗时 (样本 ").append(latCount).append('/').append(MAX_LATENCY_SAMPLES)
            .append("): 最近 ").append(s.lastLatencyMs).append("ms | 均值 ").append(s.avgLatencyMs)
            .append("ms | P50 ").append(s.p50LatencyMs).append("ms | P95 ").append(s.p95LatencyMs).append("ms\n")
        sb.append("补全与接受: 展示 ").append(s.completions).append(" | 接受 ").append(s.accepted)
            .append(" (").append(acceptRate).append("%)\n")
        sb.append("缓存与跳过: 缓存命中 ").append(totalCacheHits).append(" (").append(cacheRate)
            .append("%, 滑窗 ").append(s.slidingHits).append(") | 请求合并命中 ").append(s.coalesceHits)
            .append(" | 负缓存跳过 ").append(s.negativeCacheHits).append(" (当前 ").append(negativeCacheSize)
            .append(" 条) | 熔断跳过 ").append(s.circuitOpenSkips).append('\n')
        sb.append("网络与报错: API 请求 ").append(s.requests).append(" | 重试 ").append(s.retries)
            .append(" | 错误 ").append(s.errors).append(" | 约 ").append(s.tokensUsed).append(" tokens\n")

        sb.append("--- 熔断器状态 ---\n")
        if (circuitEndpoints.isEmpty()) {
            sb.append("- ").append(apiBase.ifBlank { DsConstants.DEFAULT_FIM_URL })
                .append(": CLOSED (连续失败 0 次)\n")
        } else {
            for (ep in circuitEndpoints) {
                sb.append("- ").append(ep.apiBase).append(": ").append(ep.state)
                    .append(" (连续失败 ").append(ep.consecutiveFailures).append(" 次")
                if (ep.remainingCooldownMs > 0L) {
                    sb.append(", 剩余冷却 ").append(ep.remainingCooldownMs).append("ms")
                }
                if (ep.lastError.isNotBlank()) {
                    sb.append(", 最近错误: ").append(ep.lastError)
                }
                sb.append(")\n")
            }
        }

        sb.append("--- 最近事件追踪 (最多 ").append(MAX_DIAGNOSTIC_EVENTS).append(" 条) ---\n")
        if (events.isEmpty()) {
            sb.append("(暂无事件记录)\n")
        } else {
            for (i in events.lastIndex downTo 0) {
                val ev = events[i]
                val idx = events.size - i
                sb.append(idx).append(". [").append(formatEventTs(ev.ts)).append("] ").append(ev.outcome)
                if (ev.reason.isNotBlank()) sb.append('/').append(ev.reason)
                if (ev.fileName.isNotBlank()) {
                    sb.append(" @ ").append(ev.fileName)
                    if (ev.line != null) sb.append(':').append(ev.line + 1)
                } else if (ev.line != null) {
                    sb.append(" @ line ").append(ev.line + 1)
                }
                val timings = buildList {
                    ev.ttftMs?.let { add("ttft=${it}ms") }
                    ev.latencyMs?.let { add("lat=${it}ms") }
                }
                if (timings.isNotEmpty()) {
                    sb.append(" (").append(timings.joinToString(", ")).append(')')
                }
                if (ev.detail.isNotBlank()) {
                    sb.append(" - ").append(ev.detail)
                }
                sb.append('\n')
            }
        }
        return sb.toString().trimEnd('\n')
    }

    fun reset() {
        synchronized(lock) {
            requests = 0L
            completions = 0L
            accepted = 0L
            cacheHits = 0L
            slidingHits = 0L
            coalesceHits = 0L
            negativeCacheHits = 0L
            circuitOpenSkips = 0L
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
            ttftSamples.clear()
            latencySamples.clear()
            diagnosticEvents.clear()
        }
    }

    private fun pushRingSample(ring: ArrayDeque<Long>, value: Long) {
        ring.addLast(value)
        while (ring.size > MAX_LATENCY_SAMPLES) {
            ring.removeFirst()
        }
    }

    private fun computePercentileLocked(ring: ArrayDeque<Long>, p: Double): Long {
        if (ring.isEmpty()) return 0L
        val sorted = LongArray(ring.size)
        var i = 0
        for (v in ring) {
            sorted[i++] = v
        }
        sorted.sort()
        val idx = (ceil(sorted.size * p).toInt() - 1).coerceIn(0, sorted.lastIndex)
        return sorted[idx]
    }

    private fun formatEventTs(ts: Long): String = try {
        EVENT_TIME_FMT.format(Instant.ofEpochMilli(ts))
    } catch (_: Throwable) {
        "--:--:--.---"
    }

    companion object {
        const val MAX_LATENCY_SAMPLES = 64
        const val MAX_DIAGNOSTIC_EVENTS = 20
        private val EVENT_TIME_FMT: DateTimeFormatter =
            DateTimeFormatter.ofPattern("HH:mm:ss.SSS").withZone(ZoneOffset.UTC)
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
