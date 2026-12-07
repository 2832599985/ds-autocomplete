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

    fun bumpRequests() {
        synchronized(lock) { requests++ }
    }

    fun bumpCompletions() {
        synchronized(lock) { completions++ }
    }

    fun bumpAccepted() {
        synchronized(lock) { accepted++ }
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
        )
    }

    fun formatStatsSummary(model: String, thinking: ThinkingLevel): String {
        val s = snapshot()
        val acceptRate = if (s.completions > 0L) {
            (s.accepted * 100.0 / s.completions).roundToLong()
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
            .append(" (").append(acceptRate).append("%) · 缓存命中 ").append(totalCacheHits)
            .append(" (").append(cacheRate).append("%, 滑窗 ").append(s.slidingHits).append(")\n")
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
        }
    }
}
