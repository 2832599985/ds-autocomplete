package com.dsautocomplete.core.transport

import com.dsautocomplete.core.context.CompletionScopePlanner
import com.dsautocomplete.core.context.PolyglotContextEngine
import com.dsautocomplete.core.lexer.BraceReconciler
import com.dsautocomplete.core.lexer.CodeLexer
import com.dsautocomplete.core.model.BraceContext
import com.dsautocomplete.core.model.CompletionScopePlan
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.RecentEdit
import com.dsautocomplete.core.model.ThinkingLevel
import com.dsautocomplete.core.telemetry.CircuitDiagnosticSnapshot
import com.dsautocomplete.core.telemetry.DsTelemetry
import java.io.BufferedReader
import java.io.IOException
import java.io.InputStream
import java.io.InputStreamReader
import java.net.Proxy
import java.net.ProxySelector
import java.net.SocketAddress
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.net.http.HttpTimeoutException
import java.nio.charset.StandardCharsets
import java.time.Duration
import java.util.concurrent.CancellationException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CompletionException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutionException
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.ThreadLocalRandom
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.abs
import kotlin.math.roundToLong

enum class RequestChannel {
    AUTOCOMPLETE,
    COMMAND,
    NES,
}

data class TransportConfig(
    val apiBase: String,
    val apiKey: String,
    val model: String,
    val maxTokens: Int = 96,
    val temperature: Double = 0.0,
    val timeoutMs: Int = 20000,
    val multiLine: Boolean = true,
    val stopTokens: List<String> = emptyList(),
    val chatThinking: String = "fast",
    val chatMaxTokens: Int = 0,
    val scopePlan: CompletionScopePlan? = null,
)

data class PromptMessage(
    val role: String,
    val content: String,
)

data class RemoteModelInfo(
    val id: String,
    val displayName: String,
    val ownedBy: String,
)

data class NextEditPrediction(
    val oldText: String,
    val newText: String,
    val reason: String,
    val fileName: String = "",
)

class TransportException(
    message: String,
    val statusCode: Int = 0,
    val retryable: Boolean = false,
    val retryAfterMs: Long? = null,
) : RuntimeException(message)

enum class CircuitState {
    CLOSED,
    OPEN,
    HALF_OPEN,
}

data class CircuitStatus(
    val apiBase: String,
    val state: CircuitState,
    val consecutiveFailures: Int,
    val backoffStep: Int,
    val openUntilMs: Long,
    val cooldownMs: Long,
    val remainingCooldownMs: Long,
    val lastError: String = "",
    val probeInFlight: Boolean = false,
)

data class CircuitSummary(
    val openCount: Int,
    val halfOpenCount: Int,
    val endpoints: List<CircuitStatus>,
)

class DeepSeekTransport(
    val telemetry: DsTelemetry = DsTelemetry(),
    private val cancelWatcherScheduler: ScheduledExecutorService? = null,
    internal val nowProvider: () -> Long = { System.currentTimeMillis() },
) : AutoCloseable {
    private class InFlightHandle {
        val cancelled = AtomicBoolean(false)
        val superseded = AtomicBoolean(false)
        val futureRef = AtomicReference<CompletableFuture<HttpResponse<InputStream>>?>(null)
        val streamRef = AtomicReference<InputStream?>(null)

        fun cancel(isSupersede: Boolean) {
            if (isSupersede) superseded.set(true)
            cancelled.set(true)
            val stream = streamRef.getAndSet(null)
            if (stream != null) {
                try {
                    stream.close()
                } catch (_: Throwable) {
                }
            }
            futureRef.get()?.cancel(true)
        }
    }

    private val autocompleteHandle = AtomicReference<InFlightHandle?>(null)
    private val commandHandle = AtomicReference<InFlightHandle?>(null)
    private val nesHandle = AtomicReference<InFlightHandle?>(null)
    private val autocompleteHandles = ConcurrentHashMap.newKeySet<InFlightHandle>()
    private val commandHandles = ConcurrentHashMap.newKeySet<InFlightHandle>()
    private val nesHandles = ConcurrentHashMap.newKeySet<InFlightHandle>()

    private data class BreakerEntry(
        val apiBase: String,
        var state: CircuitState = CircuitState.CLOSED,
        var consecutiveFailures: Int = 0,
        var backoffStep: Int = 0,
        var openUntilMs: Long = 0L,
        var cooldownMs: Long = 0L,
        var lastError: String = "",
        var probeInFlight: Boolean = false,
    )

    private data class RequestGuard(
        val allowed: Boolean,
        val isHalfOpenProbe: Boolean,
        val normBase: String,
    )

    private val circuitLock = Any()
    private val circuitBreakers = linkedMapOf<String, BreakerEntry>()
    private val closed = AtomicBoolean(false)
    private val schedulerLock = Any()
    @Volatile
    private var ownedCancelWatcherScheduler: ScheduledExecutorService? = null

    private fun getOrCreateCancelWatcherScheduler(): ScheduledExecutorService? {
        if (closed.get()) return null
        if (cancelWatcherScheduler != null) return cancelWatcherScheduler
        synchronized(schedulerLock) {
            if (closed.get()) return null
            val existing = ownedCancelWatcherScheduler
            if (existing != null) return existing
            val created = ScheduledThreadPoolExecutor(1) { r ->
                Thread(r, "ds-transport-cancel-watcher").apply {
                    isDaemon = true
                }
            }.apply {
                removeOnCancelPolicy = true
            }
            ownedCancelWatcherScheduler = created
            return created
        }
    }

    fun isCircuitOpen(apiBase: String): Boolean {
        val normBase = normalizeApiBase(apiBase)
        val now = nowProvider()
        synchronized(circuitLock) {
            val entry = circuitBreakers[normBase] ?: return false
            return entry.state == CircuitState.OPEN && now < entry.openUntilMs
        }
    }

    fun getCircuitStatus(apiBase: String): CircuitStatus {
        val normBase = normalizeApiBase(apiBase)
        val now = nowProvider()
        synchronized(circuitLock) {
            return formatCircuitStatus(circuitBreakers[normBase], normBase, now)
        }
    }

    fun getCircuitSummary(): CircuitSummary {
        val now = nowProvider()
        synchronized(circuitLock) {
            var openCount = 0
            var halfOpenCount = 0
            val list = ArrayList<CircuitStatus>(circuitBreakers.size)
            for ((normBase, entry) in circuitBreakers) {
                val status = formatCircuitStatus(entry, normBase, now)
                when (status.state) {
                    CircuitState.OPEN -> openCount++
                    CircuitState.HALF_OPEN -> halfOpenCount++
                    CircuitState.CLOSED -> {}
                }
                list.add(status)
            }
            return CircuitSummary(openCount = openCount, halfOpenCount = halfOpenCount, endpoints = list)
        }
    }

    fun circuitStateSummary(): CircuitSummary = getCircuitSummary()

    fun getCircuitDiagnosticSnapshots(): List<CircuitDiagnosticSnapshot> =
        getCircuitSummary().endpoints.map {
            CircuitDiagnosticSnapshot(
                apiBase = it.apiBase,
                state = it.state.name,
                consecutiveFailures = it.consecutiveFailures,
                remainingCooldownMs = it.remainingCooldownMs,
                lastError = it.lastError,
            )
        }

    fun resetCircuitBreaker(apiBase: String? = null) {
        synchronized(circuitLock) {
            if (!apiBase.isNullOrBlank()) {
                circuitBreakers.remove(normalizeApiBase(apiBase))
            } else {
                circuitBreakers.clear()
            }
        }
    }

    private fun formatCircuitStatus(entry: BreakerEntry?, normBase: String, now: Long): CircuitStatus {
        if (entry == null) {
            return CircuitStatus(
                apiBase = normBase,
                state = CircuitState.CLOSED,
                consecutiveFailures = 0,
                backoffStep = 0,
                openUntilMs = 0L,
                cooldownMs = 0L,
                remainingCooldownMs = 0L,
            )
        }
        val effState: CircuitState
        val rem: Long
        if (entry.state == CircuitState.OPEN) {
            if (now < entry.openUntilMs) {
                effState = CircuitState.OPEN
                rem = entry.openUntilMs - now
            } else {
                effState = CircuitState.HALF_OPEN
                rem = 0L
            }
        } else {
            effState = entry.state
            rem = 0L
        }
        return CircuitStatus(
            apiBase = entry.apiBase,
            state = effState,
            consecutiveFailures = entry.consecutiveFailures,
            backoffStep = entry.backoffStep,
            openUntilMs = entry.openUntilMs,
            cooldownMs = entry.cooldownMs,
            remainingCooldownMs = rem,
            lastError = entry.lastError,
            probeInFlight = entry.probeInFlight,
        )
    }

    private fun beforeTransportRequest(apiBase: String, channel: RequestChannel): RequestGuard {
        val normBase = normalizeApiBase(apiBase)
        val now = nowProvider()
        var skippedReason: String? = null
        var skippedDetail = ""
        val guard = synchronized(circuitLock) {
            val entry = circuitBreakers[normBase]
            if (entry == null) {
                RequestGuard(allowed = true, isHalfOpenProbe = false, normBase = normBase)
            } else if (entry.state == CircuitState.OPEN) {
                if (now < entry.openUntilMs) {
                    if (channel == RequestChannel.COMMAND) {
                        RequestGuard(allowed = true, isHalfOpenProbe = false, normBase = normBase)
                    } else {
                        skippedReason = "circuit_open"
                        skippedDetail = "$normBase remaining=${entry.openUntilMs - now}ms"
                        RequestGuard(allowed = false, isHalfOpenProbe = false, normBase = normBase)
                    }
                } else {
                    entry.state = CircuitState.HALF_OPEN
                    if (channel != RequestChannel.COMMAND) {
                        entry.probeInFlight = true
                        RequestGuard(allowed = true, isHalfOpenProbe = true, normBase = normBase)
                    } else {
                        RequestGuard(allowed = true, isHalfOpenProbe = false, normBase = normBase)
                    }
                }
            } else if (entry.state == CircuitState.HALF_OPEN) {
                if (channel != RequestChannel.COMMAND) {
                    if (entry.probeInFlight) {
                        skippedReason = "circuit_half_open_busy"
                        skippedDetail = normBase
                        RequestGuard(allowed = false, isHalfOpenProbe = false, normBase = normBase)
                    } else {
                        entry.probeInFlight = true
                        RequestGuard(allowed = true, isHalfOpenProbe = true, normBase = normBase)
                    }
                } else {
                    RequestGuard(allowed = true, isHalfOpenProbe = false, normBase = normBase)
                }
            } else {
                RequestGuard(allowed = true, isHalfOpenProbe = false, normBase = normBase)
            }
        }
        val reason = skippedReason
        if (!guard.allowed && reason != null) {
            telemetry.bumpCircuitOpenSkips()
            telemetry.recordDiagnosticEvent(
                outcome = "skipped",
                reason = reason,
                detail = skippedDetail,
                ts = now,
            )
        }
        return guard
    }

    private fun isTransientCircuitError(err: TransportException): Boolean {
        if (err.statusCode == 401 || err.statusCode == 403) return false
        if (err.statusCode == 429 || err.statusCode in 500..599) return true
        return err.retryable
    }

    private fun recordCircuitOutcome(
        normBase: String,
        isHalfOpenProbe: Boolean,
        succeeded: Boolean,
        cancelled: Boolean,
        error: TransportException? = null,
    ) {
        if (cancelled) {
            synchronized(circuitLock) {
                if (isHalfOpenProbe) {
                    circuitBreakers[normBase]?.probeInFlight = false
                }
            }
            return
        }
        if (succeeded) {
            synchronized(circuitLock) {
                circuitBreakers[normBase]?.apply {
                    state = CircuitState.CLOSED
                    consecutiveFailures = 0
                    backoffStep = 0
                    openUntilMs = 0L
                    cooldownMs = 0L
                    lastError = ""
                    probeInFlight = false
                }
            }
            return
        }
        if (error == null || !isTransientCircuitError(error)) {
            synchronized(circuitLock) {
                if (isHalfOpenProbe) {
                    circuitBreakers[normBase]?.probeInFlight = false
                }
            }
            return
        }
        val now = nowProvider()
        var openedCooldownMs: Long? = null
        var openedReason = ""
        var openedErr = ""
        synchronized(circuitLock) {
            val entry = circuitBreakers.getOrPut(normBase) { BreakerEntry(apiBase = normBase) }
            entry.probeInFlight = false
            entry.consecutiveFailures += 1
            entry.lastError = (error.message ?: "HTTP ${error.statusCode}").take(120)

            val retryAfterMs = error.retryAfterMs
            val has429RetryAfter = error.statusCode == 429 && retryAfterMs != null && retryAfterMs > 0L
            val fromHalfOpen = entry.state == CircuitState.HALF_OPEN || isHalfOpenProbe
            val wasOpen = entry.state == CircuitState.OPEN
            val shouldOpen = fromHalfOpen ||
                wasOpen ||
                has429RetryAfter ||
                entry.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD

            if (shouldOpen) {
                val stepIdx = entry.backoffStep.coerceAtMost(CIRCUIT_COOLDOWN_STEPS_MS.lastIndex)
                val stepCooldown = CIRCUIT_COOLDOWN_STEPS_MS[stepIdx]
                val cooldown = if (!fromHalfOpen && !wasOpen && error.statusCode == 429 && retryAfterMs != null && retryAfterMs > 0L) {
                    retryAfterMs.coerceAtMost(RETRY_AFTER_OPEN_MAX_MS)
                } else {
                    stepCooldown
                }
                entry.state = CircuitState.OPEN
                entry.cooldownMs = cooldown
                entry.openUntilMs = now + cooldown
                entry.backoffStep = (entry.backoffStep + 1).coerceAtMost(CIRCUIT_COOLDOWN_STEPS_MS.lastIndex)
                openedCooldownMs = cooldown
                openedReason = if (error.statusCode == 429) "http_429" else "transient_failure"
                openedErr = entry.lastError
            }
        }
        openedCooldownMs?.let { cd ->
            telemetry.recordDiagnosticEvent(
                outcome = "circuit_open",
                reason = openedReason,
                detail = "$normBase cooldown=${cd}ms err=$openedErr",
                ts = now,
            )
        }
    }

    private val proxySelector: ProxySelector = object : ProxySelector() {
        override fun select(uri: URI?): List<Proxy> {
            val host = uri?.host?.lowercase()?.trim('[', ']') ?: ""
            if (isLoopbackHost(host)) {
                return listOf(Proxy.NO_PROXY)
            }
            val def = getDefault()
            if (def != null) {
                val selected = def.select(uri)
                if (!selected.isNullOrEmpty()) return selected
            }
            return listOf(Proxy.NO_PROXY)
        }

        override fun connectFailed(uri: URI?, sa: SocketAddress?, ioe: IOException?) {
            val host = uri?.host?.lowercase()?.trim('[', ']') ?: ""
            if (!isLoopbackHost(host)) {
                getDefault()?.connectFailed(uri, sa, ioe)
            }
        }
    }

    private val httpClient: HttpClient = HttpClient.newBuilder()
        .version(HttpClient.Version.HTTP_1_1)
        .connectTimeout(Duration.ofSeconds(10))
        .followRedirects(HttpClient.Redirect.NORMAL)
        .proxy(proxySelector)
        .build()

    private fun handleRef(channel: RequestChannel): AtomicReference<InFlightHandle?> = when (channel) {
        RequestChannel.AUTOCOMPLETE -> autocompleteHandle
        RequestChannel.COMMAND -> commandHandle
        RequestChannel.NES -> nesHandle
    }

    private fun handleSet(channel: RequestChannel): MutableSet<InFlightHandle> = when (channel) {
        RequestChannel.AUTOCOMPLETE -> autocompleteHandles
        RequestChannel.COMMAND -> commandHandles
        RequestChannel.NES -> nesHandles
    }

    fun supersedeChannel(channel: RequestChannel) {
        handleRef(channel).getAndSet(null)?.cancel(isSupersede = true)
        val activeSet = handleSet(channel)
        for (h in activeSet) {
            h.cancel(isSupersede = true)
        }
    }

    fun supersedeAll() {
        supersedeChannel(RequestChannel.AUTOCOMPLETE)
        supersedeChannel(RequestChannel.COMMAND)
        supersedeChannel(RequestChannel.NES)
    }

    override fun close() {
        closed.set(true)
        supersedeAll()
        val toShutdown = synchronized(schedulerLock) {
            val s = ownedCancelWatcherScheduler
            ownedCancelWatcherScheduler = null
            s
        }
        toShutdown?.shutdownNow()
    }

    fun isStreamBracketsUnclosed(
        accumulated: String,
        languageId: String,
        multiLine: Boolean,
        braceCtx: BraceContext?,
    ): Boolean {
        val lang = DsConstants.normalizeLanguageId(languageId)
        val s = CodeLexer.scanCodeBrackets(accumulated, lang, braceCtx?.prefixEndState)
        if (s.parenDelta > 0 || s.bracketDelta > 0 || s.braceDelta > 0 || s.openBraceStack.isNotEmpty()) {
            return true
        }
        if (braceCtx != null && braceCtx.isBraceLang && braceCtx.inCodeContext &&
            (s.unterminatedString || s.endState.inBlockComment)
        ) {
            return true
        }
        if (multiLine && braceCtx != null && s.braceDelta + braceCtx.unclosedInnerBraces > 0) {
            return true
        }
        return false
    }

    fun requestFIM(
        prompt: String,
        suffix: String,
        cfg: TransportConfig,
        languageId: String = "",
        braceCtx: BraceContext? = null,
        isCancelled: () -> Boolean = { false },
        registerCancelHook: ((() -> Unit) -> () -> Unit)? = null,
        supersedePrevious: Boolean = true,
        onStreamChunk: ((accumulated: String) -> Unit)? = null,
    ): String? {
        return executeFIM(
            prompt = prompt,
            suffix = suffix,
            cfg = cfg,
            languageId = languageId,
            braceCtx = braceCtx,
            isCancelled = isCancelled,
            registerCancelHook = registerCancelHook,
            supersedePrevious = supersedePrevious,
            onStreamChunk = onStreamChunk,
            manageCircuit = true,
        )
    }

    fun evaluateFIM(
        prompt: String,
        suffix: String,
        cfg: TransportConfig,
        languageId: String = "",
        braceCtx: BraceContext? = null,
        isCancelled: () -> Boolean = { false },
        registerCancelHook: ((() -> Unit) -> () -> Unit)? = null,
        supersedePrevious: Boolean = true,
        onStreamChunk: ((accumulated: String) -> Unit)? = null,
    ): String? {
        if (isCancelled()) return null
        val guard = beforeTransportRequest(cfg.apiBase, RequestChannel.AUTOCOMPLETE)
        if (!guard.allowed) return null
        val maxRetry = if (guard.isHalfOpenProbe) 0 else 1
        var attempt = 0
        while (true) {
            if (isCancelled()) {
                recordCircuitOutcome(guard.normBase, guard.isHalfOpenProbe, succeeded = false, cancelled = true)
                return null
            }
            try {
                val res = executeFIM(
                    prompt = prompt,
                    suffix = suffix,
                    cfg = cfg,
                    languageId = languageId,
                    braceCtx = braceCtx,
                    isCancelled = isCancelled,
                    registerCancelHook = registerCancelHook,
                    supersedePrevious = supersedePrevious,
                    onStreamChunk = onStreamChunk,
                    manageCircuit = false,
                )
                val cancelled = res == null || isCancelled()
                recordCircuitOutcome(guard.normBase, guard.isHalfOpenProbe, succeeded = !cancelled, cancelled = cancelled)
                return res
            } catch (err: TransportException) {
                if (isCancelled()) {
                    recordCircuitOutcome(guard.normBase, guard.isHalfOpenProbe, succeeded = false, cancelled = true)
                    return null
                }
                if (attempt < maxRetry && err.retryable) {
                    attempt++
                    telemetry.bumpRetries()
                    val delayMs = computeRetryDelayMs(err)
                    if (!cancellableSleep(delayMs, isCancelled)) {
                        recordCircuitOutcome(guard.normBase, guard.isHalfOpenProbe, succeeded = false, cancelled = true)
                        return null
                    }
                    continue
                }
                recordCircuitOutcome(
                    guard.normBase,
                    guard.isHalfOpenProbe,
                    succeeded = false,
                    cancelled = false,
                    error = err,
                )
                throw err
            }
        }
    }

    fun requestChat(
        systemMsg: String,
        userMsg: String,
        cfg: TransportConfig,
        channel: RequestChannel = RequestChannel.AUTOCOMPLETE,
        maxTokensOverride: Int? = null,
        timeoutMsOverride: Int? = null,
        disableStop: Boolean = false,
        jsonMode: Boolean = false,
        isCancelled: () -> Boolean = { false },
        registerCancelHook: ((() -> Unit) -> () -> Unit)? = null,
        onProgress: ((charsReceived: Int, ttftMs: Long?) -> Unit)? = null,
    ): String? {
        if (isCancelled()) return null
        val key = cfg.apiKey.trim()
        if (key.isEmpty()) throw TransportException("No API key", statusCode = 0, retryable = false)

        val guard = beforeTransportRequest(cfg.apiBase, channel)
        if (!guard.allowed) return null

        val thinkCfg = ThinkingLevel.resolve(cfg.chatThinking)
        val chatBudget = if (cfg.chatMaxTokens > 0) cfg.chatMaxTokens else thinkCfg.defaultMaxTokens
        val maxTokens = if (maxTokensOverride != null && maxTokensOverride > 0) maxTokensOverride else chatBudget
        val rawTimeout = if (cfg.timeoutMs > 0) cfg.timeoutMs else 20000
        val timeoutMs = when {
            timeoutMsOverride != null && timeoutMsOverride > 0 -> timeoutMsOverride
            thinkCfg.thinkingType == "enabled" && rawTimeout >= 10000 -> maxOf(rawTimeout, thinkCfg.minTimeoutMs)
            else -> rawTimeout
        }

        val bodyMap = linkedMapOf<String, Any?>(
            "model" to cfg.model,
            "messages" to listOf(
                mapOf("role" to "system", "content" to systemMsg),
                mapOf("role" to "user", "content" to userMsg),
            ),
            "stream" to true,
            "max_tokens" to maxTokens,
            "temperature" to 0,
            "thinking" to mapOf("type" to thinkCfg.thinkingType),
            "reasoning_effort" to thinkCfg.effort,
        )
        if (!disableStop) {
            bodyMap["stop"] = listOf("\n\n\n")
        }
        if (jsonMode) {
            bodyMap["response_format"] = mapOf("type" to "json_object")
        }

        val bodyJson = MiniJson.toJson(bodyMap)
        val chatUrl = resolveChatUrl(cfg.apiBase)
        telemetry.bumpRequests()

        val reqStart = System.currentTimeMillis()
        var currentTtftMs: Long? = null
        val accumulated = StringBuilder()

        return try {
            val raw = sendSseStream(
                url = chatUrl,
                apiKey = key,
                bodyJson = bodyJson,
                timeoutMs = timeoutMs,
                channel = channel,
                isCancelled = isCancelled,
                getAccumulated = { accumulated.toString() },
                onJson = { j, earlyStop ->
                    val delta = extractChatDelta(j)
                    if (delta.isNotEmpty()) {
                        if (currentTtftMs == null) {
                            val ttft = (System.currentTimeMillis() - reqStart).coerceAtLeast(0L)
                            currentTtftMs = ttft
                            telemetry.recordTtft(ttft)
                        }
                        accumulated.append(delta)
                        onProgress?.let { callback ->
                            try {
                                callback(accumulated.length, currentTtftMs)
                            } catch (_: Throwable) {
                            }
                        }
                        if (!disableStop) {
                            val acc = accumulated.toString()
                            val stopIdx = acc.indexOf("\n\n\n")
                            if (stopIdx >= 0) {
                                earlyStop(acc.substring(0, stopIdx))
                                return@sendSseStream true
                            }
                        }
                    }
                    false
                },
                registerCancelHook = registerCancelHook,
            )
            if (raw == null) {
                recordCircuitOutcome(guard.normBase, guard.isHalfOpenProbe, succeeded = false, cancelled = true)
                return null
            }

            val cleaned = raw.replace(DsConstants.RE_DSML_TAIL, "")
            telemetry.recordLatency(System.currentTimeMillis() - reqStart)
            recordCircuitOutcome(guard.normBase, guard.isHalfOpenProbe, succeeded = true, cancelled = false)
            cleaned
        } catch (t: TransportException) {
            recordCircuitOutcome(
                guard.normBase,
                guard.isHalfOpenProbe,
                succeeded = false,
                cancelled = isCancelled(),
                error = t,
            )
            throw t
        }
    }

    fun requestCommentToCode(
        doc: DocumentSnapshot,
        caretOffset: Int,
        cfg: TransportConfig,
        braceCtx: BraceContext? = null,
        isCancelled: () -> Boolean = { false },
        registerCancelHook: ((() -> Unit) -> () -> Unit)? = null,
    ): String? {
        if (isCancelled()) return null
        if (cfg.apiKey.trim().isEmpty()) throw TransportException("No API key", statusCode = 0, retryable = false)

        val full = doc.normalizedText
        val safeOffset = caretOffset.coerceIn(0, full.length)
        val lines = full.substring(0, safeOffset).split('\n')

        var end = lines.lastIndex
        while (end >= 0 && lines[end].trim().isEmpty()) end--

        val normLang = DsConstants.normalizeLanguageId(
            doc.languageId.ifBlank { doc.fileName.substringAfterLast('.', "") }
        )
        var annStart = end
        val annotations = mutableListOf<String>()
        while (annStart >= 0 && isAttrOrAnnotationLine(lines[annStart], normLang)) {
            annotations.add(0, lines[annStart].trim())
            annStart--
        }
        var commentStart = annStart + 1
        var commentParts: List<String> = emptyList()
        if (annStart >= 0 && PolyglotContextEngine.isCommentLine(lines[annStart], normLang)) {
            var cs = annStart
            while (cs >= 0 && PolyglotContextEngine.isCommentLine(lines[cs], normLang)) cs--
            cs++
            commentStart = cs
            commentParts = lines.subList(cs, annStart + 1)
        } else if (annStart >= 0) {
            val blockStart = PolyglotContextEngine.findBlockCommentStart({ k -> lines.getOrElse(k) { "" } }, annStart)
            if (blockStart >= 0) {
                commentStart = blockStart
                val rawBlock = lines.subList(blockStart, annStart + 1)
                val cleanedBlock = rawBlock.map { l ->
                    l.trim()
                        .replace(Regex("^/\\*\\*?"), "")
                        .replace(Regex("\\*/$"), "")
                        .replace(Regex("^\\*\\s?"), "")
                        .trim()
                }.filter { it.isNotEmpty() }
                commentParts = cleanedBlock.ifEmpty { rawBlock }
            }
        }

        var instruction = commentParts.joinToString("\n").trim()
        if (annotations.isNotEmpty()) {
            instruction = if (instruction.isNotEmpty()) {
                "$instruction\n${annotations.joinToString("\n")}"
            } else {
                annotations.joinToString("\n")
            }
        }
        if (instruction.isEmpty() && end >= 0) {
            commentStart = end
            instruction = lines[end].trim()
        }

        val rawAnnLines = if (annotations.isNotEmpty() && commentStart <= annStart) {
            lines.subList(annStart + 1, end + 1)
        } else {
            emptyList()
        }
        val precedingLines = lines.subList(0, maxOf(0, commentStart)) + rawAnnLines
        val preceding = precedingLines.joinToString("\n").takeLast(6000)
        val suffixBrief = full.substring(safeOffset, minOf(full.length, safeOffset + 600))

        val bCtx = braceCtx ?: BraceReconciler.analyzeCursorBraceContext(doc, safeOffset)
        var braceHint = ""
        if (bCtx.isBraceLang && bCtx.inCodeContext) {
            if (bCtx.immediateSuffixStartsClose && bCtx.docNetBefore <= 0) {
                braceHint = "注意: 光标后已有匹配的闭合 '}'，不要重复输出外层 '}'。\n\n"
            } else if (bCtx.suffixHasOuterCloseOnly || bCtx.unclosedInnerBraces > 0) {
                braceHint = "注意: 光标前有未闭合的 '{' 块，请用匹配的 '}' 闭合所写代码块。\n\n"
            }
        }

        val systemMsg =
            "你是一个代码生成器。根据注释描述的任务，直接输出在光标处插入的实现代码。" +
                "仅实现该注释直接描述的当前逻辑（单步注释只输出对应的 1~3 行语句，方法注释只实现当前这一个方法），严禁顺带续写未提及的后续代码或多个并列方法；" +
                "严禁重复文件中已有的 import、光标前已存在的注解(@Override/@Transactional等)、函数/类定义或光标前后的周边代码；" +
                "不要输出 markdown 代码块标记，不要解释——只要代码。"
        val userMsg = buildString {
            append("语言: ").append(normLang.ifEmpty { doc.languageId }).append('\n')
            append("文件上下文(光标前):\n").append(preceding).append("\n\n")
            append("任务（根据注释）:\n").append(instruction).append("\n\n")
            if (braceHint.isNotEmpty()) append(braceHint)
            if (suffixBrief.trim().isNotEmpty()) {
                append("光标后的代码(仅供参考, 不要重复):\n").append(suffixBrief).append("\n\n")
            }
            append("只输出要插入的新代码（不要重复已有 import/注解/定义/周边代码）:")
        }

        val c2cMaxTokens = cfg.scopePlan?.maxTokens?.let { maxOf(it * 3, 384) } ?: 512
        val effectiveCfg = cfg.copy(chatThinking = ThinkingLevel.FAST.value)
        return requestChat(
            systemMsg = systemMsg,
            userMsg = userMsg,
            cfg = effectiveCfg,
            channel = RequestChannel.AUTOCOMPLETE,
            maxTokensOverride = c2cMaxTokens,
            isCancelled = isCancelled,
            registerCancelHook = registerCancelHook,
        )
    }

    fun warmUpConnection(apiBase: String, apiKey: String, timeoutMs: Int = 3000): List<RemoteModelInfo> {
        return try {
            fetchRemoteModels(apiBase, apiKey, timeoutMs)
        } catch (_: Throwable) {
            emptyList()
        }
    }

    fun fetchRemoteModels(apiBase: String, apiKey: String, timeoutMs: Int = 4000): List<RemoteModelInfo> {
        return try {
            val url = resolveModelsUrl(apiBase)
            val effectiveTimeout = if (timeoutMs > 0) timeoutMs else 4000
            val builder = HttpRequest.newBuilder()
                .uri(URI.create(url))
                .timeout(Duration.ofMillis(effectiveTimeout.toLong()))
                .header("Accept", "application/json")
                .GET()
            val key = apiKey.trim()
            if (key.isNotEmpty()) {
                builder.header("Authorization", "Bearer $key")
            }

            val resp = httpClient.send(builder.build(), HttpResponse.BodyHandlers.ofInputStream())
            if (resp.statusCode() != 200) {
                try { resp.body().close() } catch (_: Throwable) {}
                return emptyList()
            }

            val raw = resp.body().use { stream ->
                val maxBytes = 2 * 1024 * 1024
                val buf = ByteArray(8192)
                val out = java.io.ByteArrayOutputStream()
                var total = 0
                while (true) {
                    val n = stream.read(buf)
                    if (n < 0) break
                    total += n
                    if (total > maxBytes) return emptyList()
                    out.write(buf, 0, n)
                }
                out.toString(StandardCharsets.UTF_8)
            }

            val parsed = MiniJson.parseObject(raw) ?: return emptyList()
            val data = parsed["data"] as? List<*> ?: return emptyList()
            val seen = HashSet<String>()
            val result = ArrayList<RemoteModelInfo>()
            for (item in data) {
                val obj = item as? Map<*, *> ?: continue
                val id = (obj["id"] as? String)?.trim().orEmpty()
                if (id.isEmpty() || !seen.add(id)) continue
                val rawDisplay = (obj["display_name"] as? String)?.trim().orEmpty()
                val displayName = rawDisplay.ifEmpty { id }
                val ownedBy = (obj["owned_by"] as? String)?.trim().orEmpty()
                result.add(RemoteModelInfo(id = id, displayName = displayName, ownedBy = ownedBy))
            }
            result.sortBy { it.id }
            result
        } catch (_: Throwable) {
            emptyList()
        }
    }

    private fun executeFIM(
        prompt: String,
        suffix: String,
        cfg: TransportConfig,
        languageId: String,
        braceCtx: BraceContext?,
        isCancelled: () -> Boolean,
        registerCancelHook: ((() -> Unit) -> () -> Unit)? = null,
        supersedePrevious: Boolean = true,
        onStreamChunk: ((accumulated: String) -> Unit)? = null,
        manageCircuit: Boolean = true,
    ): String? {
        if (isCancelled()) return null
        val key = cfg.apiKey.trim()
        if (key.isEmpty()) throw TransportException("No API key", statusCode = 0, retryable = false)

        val guard = if (manageCircuit) {
            beforeTransportRequest(cfg.apiBase, RequestChannel.AUTOCOMPLETE).also {
                if (!it.allowed) return null
            }
        } else {
            null
        }

        val normLang = DsConstants.normalizeLanguageId(languageId)
        val plan = cfg.scopePlan
        val multiLine = plan?.multiLine ?: cfg.multiLine
        val rawMaxTokens = if (cfg.maxTokens > 0) cfg.maxTokens else 80
        val effectiveMaxTokens = if (plan != null) {
            plan.maxTokens.coerceAtLeast(16)
        } else if (normLang == "java" && multiLine && rawMaxTokens <= 80) {
            maxOf(rawMaxTokens, 180)
        } else {
            rawMaxTokens
        }

        val stops = (if (multiLine) listOf("\n\n\n") else listOf("\n")) + cfg.stopTokens
        val isChatFim = isChatFimBase(cfg.apiBase)
        val targetUrl = if (isChatFim) {
            resolveChatUrl(cfg.apiBase)
        } else {
            cfg.apiBase.trim().ifEmpty { DsConstants.DEFAULT_FIM_URL }
        }

        val chatFimSystemPrompt = buildString {
            append(
                "You are a code completion engine. Given code with a <CURSOR> marker, output ONLY the exact new code to insert at <CURSOR>. " +
                    "Preserve leading newlines and indentation if the completion starts on a new line. " +
                    "Never repeat lines or code that already appear before or immediately after <CURSOR>, do not wrap in markdown fences, and do not add explanations." +
                    " Respect the full file context (existing classes, methods, fields, and imports); avoid duplicating existing entry-point methods or boilerplate that conflicts with surrounding code."
            )
            if (isChatFim && plan != null && plan.promptScopeHint.isNotEmpty()) {
                append(' ').append(plan.promptScopeHint)
            }
            if (isChatFim && braceCtx != null && braceCtx.isBraceLang && braceCtx.inCodeContext) {
                if (braceCtx.immediateSuffixStartsClose && braceCtx.docNetBefore <= 0) {
                    append(" Note: closing '}' already exists after <CURSOR>, so do NOT output a duplicate closing '}'.")
                } else if (braceCtx.unclosedInnerBraces > 0) {
                    append(
                        " Note: there are ${braceCtx.unclosedInnerBraces} unclosed '{' block(s) before <CURSOR>; " +
                            "close every block you complete or open with matching '}'."
                    )
                }
            }
        }

        val bodyMap: Map<String, Any?> = if (isChatFim) {
            linkedMapOf(
                "model" to cfg.model,
                "messages" to listOf(
                    mapOf("role" to "system", "content" to chatFimSystemPrompt),
                    mapOf("role" to "user", "content" to "$prompt<CURSOR>$suffix"),
                ),
                "max_tokens" to effectiveMaxTokens,
                "temperature" to cfg.temperature,
                "stream" to true,
                "stop" to stops,
                "thinking" to mapOf("type" to "disabled"),
                "reasoning_effort" to "none",
            )
        } else {
            linkedMapOf(
                "model" to cfg.model,
                "prompt" to prompt,
                "suffix" to suffix,
                "max_tokens" to effectiveMaxTokens,
                "temperature" to cfg.temperature,
                "stream" to true,
                "stop" to stops,
            )
        }

        val bodyJson = MiniJson.toJson(bodyMap)
        val timeoutMs = if (cfg.timeoutMs > 0) cfg.timeoutMs else 20000
        telemetry.bumpRequests()

        val reqStart = System.currentTimeMillis()
        var ttftRecorded = false
        val accumulated = StringBuilder()
        var tokenCount = 0

        return try {
            val result = sendSseStream(
                url = targetUrl,
                apiKey = key,
                bodyJson = bodyJson,
                timeoutMs = timeoutMs,
                channel = RequestChannel.AUTOCOMPLETE,
                isCancelled = isCancelled,
                getAccumulated = { accumulated.toString() },
                onJson = { j, earlyStop ->
                    val delta = if (isChatFim) extractChatDelta(j) else extractFimDelta(j)
                    if (delta.isNotEmpty()) {
                        if (!ttftRecorded) {
                            ttftRecorded = true
                            telemetry.recordTtft(System.currentTimeMillis() - reqStart)
                        }
                        accumulated.append(delta)
                        tokenCount++
                        val accStr = accumulated.toString()

                        if (plan != null) {
                            if (!multiLine && accStr.contains('\n')) {
                                earlyStop(accStr.substringBefore('\n'))
                                return@sendSseStream true
                            }
                            val scopedStop = CompletionScopePlanner.checkStreamScopeStop(accStr, normLang, braceCtx, plan)
                            if (scopedStop != null) {
                                earlyStop(scopedStop)
                                return@sendSseStream true
                            }
                        } else {
                            if (normLang != "java") {
                                val minTokens = if (multiLine) 8 else 5
                                if (tokenCount >= minTokens && accStr.trim().isNotEmpty()) {
                                    val unclosed = isStreamBracketsUnclosed(accStr, normLang, multiLine, braceCtx)
                                    val trimmed = accStr.trimEnd()
                                    val canEarlyColon = trimmed.endsWith(":") &&
                                        (normLang !in DsConstants.BRACE_LANGS || DsConstants.RE_EARLY_COLON_CASE.containsMatchIn(trimmed))
                                    val canEarlySpace = accStr.endsWith(" ") &&
                                        !DsConstants.RE_INCOMPLETE_TAIL.containsMatchIn(trimmed)
                                    if (!unclosed && (DsConstants.RE_EARLY_BOUNDARY.containsMatchIn(trimmed) || canEarlyColon || canEarlySpace)) {
                                        earlyStop(trimmed)
                                        return@sendSseStream true
                                    }
                                }
                            }

                            if (normLang != "java" && multiLine && accStr.endsWith("\n\n") && accStr.trim().isNotEmpty()) {
                                val unclosed = isStreamBracketsUnclosed(accStr, normLang, true, braceCtx)
                                if (!unclosed) {
                                    earlyStop(accStr.replace(DsConstants.RE_DOUBLENEWLINE_END, "\n"))
                                    return@sendSseStream true
                                }
                            }

                            if (!multiLine && accStr.contains('\n')) {
                                earlyStop(accStr.substringBefore('\n'))
                                return@sendSseStream true
                            }
                        }
                        if (onStreamChunk != null && !isCancelled()) {
                            try {
                                onStreamChunk(accStr)
                            } catch (_: Throwable) {
                            }
                        }
                    }
                    false
                },
                registerCancelHook = registerCancelHook,
                supersedePrevious = supersedePrevious,
            )
            if (result == null) {
                guard?.let {
                    recordCircuitOutcome(it.normBase, it.isHalfOpenProbe, succeeded = false, cancelled = true)
                }
                return null
            }

            telemetry.recordLatency(System.currentTimeMillis() - reqStart)
            guard?.let {
                recordCircuitOutcome(it.normBase, it.isHalfOpenProbe, succeeded = true, cancelled = false)
            }
            result
        } catch (err: TransportException) {
            guard?.let {
                recordCircuitOutcome(
                    it.normBase,
                    it.isHalfOpenProbe,
                    succeeded = false,
                    cancelled = isCancelled(),
                    error = err,
                )
            }
            throw err
        }
    }

    private fun sendSseStream(
        url: String,
        apiKey: String,
        bodyJson: String,
        timeoutMs: Int,
        channel: RequestChannel,
        isCancelled: () -> Boolean,
        getAccumulated: () -> String,
        onJson: (Map<String, Any?>, (String) -> Unit) -> Boolean,
        registerCancelHook: ((() -> Unit) -> () -> Unit)? = null,
        supersedePrevious: Boolean = true,
    ): String? {
        if (isCancelled()) return null

        val ref = handleRef(channel)
        val activeSet = handleSet(channel)
        val handle = InFlightHandle()
        activeSet.add(handle)
        if (supersedePrevious) {
            val prev = ref.getAndSet(handle)
            prev?.cancel(isSupersede = true)
            for (other in activeSet) {
                if (other !== handle) {
                    other.cancel(isSupersede = true)
                }
            }
        } else {
            ref.compareAndSet(null, handle)
        }

        var watcherFuture: ScheduledFuture<*>? = null
        var unregisterCancelHook: (() -> Unit)? = null
        try {
            if (isCancelled() || handle.cancelled.get()) return null

            val request = HttpRequest.newBuilder()
                .uri(URI.create(url))
                .timeout(Duration.ofMillis(timeoutMs.toLong().coerceAtLeast(500L)))
                .header("Authorization", "Bearer $apiKey")
                .header("Content-Type", "application/json; charset=utf-8")
                .header("Accept", "text/event-stream")
                .POST(HttpRequest.BodyPublishers.ofString(bodyJson, StandardCharsets.UTF_8))
                .build()

            val future = httpClient.sendAsync(request, HttpResponse.BodyHandlers.ofInputStream())
            handle.futureRef.set(future)

            if (registerCancelHook != null) {
                unregisterCancelHook = registerCancelHook {
                    if (!handle.cancelled.get()) {
                        handle.cancel(isSupersede = false)
                    }
                }
            } else {
                val scheduler = getOrCreateCancelWatcherScheduler()
                if (scheduler != null) {
                    watcherFuture = try {
                        scheduler.scheduleAtFixedRate(
                            {
                                if (isCancelled() && !handle.cancelled.get()) {
                                    handle.cancel(isSupersede = false)
                                }
                            },
                            30L,
                            50L,
                            TimeUnit.MILLISECONDS,
                        )
                    } catch (_: Throwable) {
                        null
                    }
                }
            }

            if (isCancelled() || handle.cancelled.get()) {
                handle.cancel(isSupersede = false)
                return null
            }

            val response = try {
                future.get()
            } catch (e: Throwable) {
                val root = unwrapAsyncException(e)
                if (handle.superseded.get() || handle.cancelled.get() || isCancelled() || root is CancellationException) {
                    return null
                }
                if (e is InterruptedException) {
                    Thread.currentThread().interrupt()
                    return null
                }
                throw toTransportException(root)
            }

            val stream = response.body()
            handle.streamRef.set(stream)
            if (handle.cancelled.get() || isCancelled()) {
                try { stream.close() } catch (_: Throwable) {}
                return null
            }

            val status = response.statusCode()
            val ctype = response.headers().firstValue("content-type").orElse("").lowercase()
            if (status != 200 || ctype.contains("text/html")) {
                val errBody = try {
                    readBoundedUtf8(stream, 64 * 1024)
                } catch (e: IOException) {
                    if (handle.superseded.get() || handle.cancelled.get() || isCancelled()) return null
                    throw toTransportException(e)
                } finally {
                    try { stream.close() } catch (_: Throwable) {}
                }
                if (handle.superseded.get() || handle.cancelled.get() || isCancelled()) return null
                val fallbackMsg = if (status == 200) {
                    "HTTP 200 text/html (proxy/portal page?)"
                } else {
                    "HTTP $status"
                }
                val parsedMsg = MiniJson.parseObject(errBody)?.let { extractErrorMessage(it) }
                val retryAfterMs = parseRetryAfterMs(response.headers().firstValue("retry-after").orElse(null))
                val retryable = status == 429 || status in 500..599
                throw TransportException(
                    parsedMsg ?: fallbackMsg,
                    statusCode = status,
                    retryable = retryable,
                    retryAfterMs = retryAfterMs,
                )
            }

            var earlyResult: String? = null
            val earlyStop: (String) -> Unit = { value ->
                earlyResult = value
                handle.cancel(isSupersede = false)
            }

            fun processSseStream(reader: BufferedReader): String? {
                val dataLines = mutableListOf<String>()
                fun dispatchJson(obj: Map<String, Any?>): Boolean {
                    extractErrorMessage(obj)?.let { errMsg ->
                        throw TransportException(errMsg, statusCode = 200, retryable = false)
                    }
                    return onJson(obj, earlyStop)
                }
                fun flushBufferedDataLines(): Boolean {
                    if (dataLines.isEmpty()) return false
                    val joined = dataLines.joinToString("\n")
                    dataLines.clear()
                    val obj = MiniJson.parseObject(joined) ?: return false
                    return dispatchJson(obj)
                }
                while (true) {
                    if (handle.cancelled.get() || isCancelled()) break
                    val line = reader.readLine() ?: break
                    if (line.isEmpty()) {
                        if (flushBufferedDataLines()) break
                        continue
                    }
                    if (line.startsWith("data:")) {
                        val payload = line.substring(5).trim()
                        if (payload == "[DONE]") {
                            flushBufferedDataLines()
                            if (handle.superseded.get() || isCancelled() || (handle.cancelled.get() && earlyResult == null)) {
                                return null
                            }
                            return earlyResult ?: getAccumulated()
                        }
                        if (dataLines.isNotEmpty()) {
                            if (payload.isNotEmpty()) {
                                val combined = dataLines.joinToString("\n") + "\n" + payload
                                val combinedObj = MiniJson.parseObject(combined)
                                if (combinedObj != null) {
                                    dataLines.clear()
                                    if (dispatchJson(combinedObj)) break
                                    continue
                                }
                                val standaloneObj = MiniJson.parseObject(payload)
                                if (standaloneObj != null && ("choices" in standaloneObj || "error" in standaloneObj)) {
                                    dataLines.clear()
                                    if (dispatchJson(standaloneObj)) break
                                    continue
                                }
                                if (payload.startsWith("{\"choices\":") ||
                                    payload.startsWith("{\"error\":") ||
                                    payload.startsWith("{\"id\":")
                                ) {
                                    dataLines.clear()
                                }
                                dataLines.add(payload)
                            }
                        } else {
                            val obj = MiniJson.parseObject(payload)
                            if (obj != null) {
                                if (dispatchJson(obj)) break
                            } else if (payload.isNotEmpty()) {
                                dataLines.add(payload)
                            }
                        }
                    } else if (dataLines.isEmpty() && line.trimStart().startsWith("{")) {
                        val rawObj = MiniJson.parseObject(line.trim())
                        if (rawObj != null) {
                            extractErrorMessage(rawObj)?.let { errMsg ->
                                throw TransportException(errMsg, statusCode = 200, retryable = false)
                            }
                        }
                    }
                }
                if (earlyResult == null && !handle.cancelled.get() && !isCancelled()) {
                    flushBufferedDataLines()
                }
                return null
            }

            if (ctype.contains("application/json") && !ctype.contains("text/event-stream")) {
                val jsonBody = try {
                    readBoundedUtf8(stream, 512 * 1024)
                } catch (e: IOException) {
                    if (handle.superseded.get() || isCancelled()) return null
                    if (earlyResult != null) return earlyResult
                    if (handle.cancelled.get()) return null
                    throw toTransportException(e)
                } finally {
                    try { stream.close() } catch (_: Throwable) {}
                }
                if (handle.superseded.get() || handle.cancelled.get() || isCancelled()) return null
                val parsedObj = MiniJson.parseObject(jsonBody)
                if (parsedObj != null) {
                    extractErrorMessage(parsedObj)?.let { errMsg ->
                        throw TransportException(errMsg, statusCode = 200, retryable = false)
                    }
                    onJson(parsedObj, earlyStop)
                    if (handle.superseded.get() || isCancelled()) return null
                    if (earlyResult != null) return earlyResult
                    if (handle.cancelled.get()) return null
                    return getAccumulated()
                }
                val doneVal = BufferedReader(java.io.StringReader(jsonBody)).use { processSseStream(it) }
                if (doneVal != null) {
                    return if (handle.superseded.get() || isCancelled()) null else doneVal
                }
                if (handle.superseded.get() || isCancelled()) return null
                if (earlyResult != null) return earlyResult
                if (handle.cancelled.get()) return null
                return getAccumulated()
            }

            try {
                BufferedReader(InputStreamReader(stream, StandardCharsets.UTF_8)).use { reader ->
                    val doneVal = processSseStream(reader)
                    if (doneVal != null) {
                        return if (handle.superseded.get() || isCancelled()) null else doneVal
                    }
                    if (handle.superseded.get() || isCancelled()) return null
                }
            } catch (e: IOException) {
                if (handle.superseded.get() || isCancelled()) return null
                if (earlyResult != null) return earlyResult
                if (handle.cancelled.get()) return null
                throw toTransportException(e)
            }

            if (handle.superseded.get() || isCancelled()) return null
            if (earlyResult != null) return earlyResult
            if (handle.cancelled.get()) return null
            return getAccumulated()
        } finally {
            try {
                unregisterCancelHook?.invoke()
            } catch (_: Throwable) {
            }
            watcherFuture?.cancel(false)
            handle.streamRef.getAndSet(null)?.let {
                try { it.close() } catch (_: Throwable) {}
            }
            activeSet.remove(handle)
            ref.compareAndSet(handle, null)
        }
    }

    private fun readBoundedUtf8(stream: InputStream, maxBytes: Int): String {
        val buf = ByteArray(4096)
        val out = java.io.ByteArrayOutputStream()
        var total = 0
        while (total < maxBytes) {
            val toRead = minOf(buf.size, maxBytes - total)
            val n = stream.read(buf, 0, toRead)
            if (n < 0) break
            out.write(buf, 0, n)
            total += n
        }
        return out.toString(StandardCharsets.UTF_8)
    }

    private fun extractErrorMessage(json: Map<String, Any?>): String? {
        val err = json["error"] ?: return null
        return when (err) {
            is Map<*, *> -> (err["message"] as? String)?.takeIf { it.isNotBlank() }
                ?: (err["error"] as? String)?.takeIf { it.isNotBlank() }
                ?: (err["type"] as? String)?.takeIf { it.isNotBlank() }
                ?: "API error"
            is String -> err.takeIf { it.isNotBlank() } ?: "API error"
            else -> err.toString().takeIf { it.isNotBlank() }
        }
    }

    private fun extractChatDelta(json: Map<String, Any?>): String {
        val choices = json["choices"] as? List<*> ?: return ""
        val first = choices.firstOrNull() as? Map<*, *> ?: return ""
        val delta = (first["delta"] as? Map<*, *>) ?: (first["message"] as? Map<*, *>) ?: return ""
        return delta["content"] as? String ?: ""
    }

    private fun extractFimDelta(json: Map<String, Any?>): String {
        val choices = json["choices"] as? List<*> ?: return ""
        val first = choices.firstOrNull() as? Map<*, *> ?: return ""
        return first["text"] as? String ?: ""
    }

    private fun unwrapAsyncException(t: Throwable): Throwable {
        var cur = t
        while ((cur is ExecutionException || cur is CompletionException) && cur.cause != null) {
            cur = cur.cause!!
        }
        return cur
    }

    private fun toTransportException(t: Throwable): TransportException {
        if (t is TransportException) return t
        val retryable = when (t) {
            is HttpTimeoutException, is TimeoutException -> true
            is IOException -> true
            else -> {
                val msg = (t.message ?: "").lowercase()
                listOf("econnreset", "etimedout", "timeout", "socket hang up", "aborted", "connection reset", "closed")
                    .any { msg.contains(it) }
            }
        }
        val msg = t.message?.takeIf { it.isNotBlank() } ?: t.javaClass.simpleName
        return TransportException(msg, statusCode = 0, retryable = retryable)
    }

    private fun cancellableSleep(totalMs: Long, isCancelled: () -> Boolean): Boolean {
        val deadline = System.currentTimeMillis() + totalMs
        while (true) {
            if (isCancelled()) return false
            val rem = deadline - System.currentTimeMillis()
            if (rem <= 0L) return true
            try {
                Thread.sleep(minOf(25L, rem))
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                return false
            }
        }
    }

    companion object {
        const val CIRCUIT_FAILURE_THRESHOLD = 3
        val CIRCUIT_COOLDOWN_STEPS_MS = longArrayOf(3_000L, 6_000L, 12_000L, 20_000L)
        const val RETRY_AFTER_OPEN_MAX_MS = 15_000L
        const val RETRY_DELAY_MIN_MS = 200L
        const val RETRY_DELAY_MAX_MS = 3_000L
        const val JITTER_RETRY_MIN_MS = 600L
        const val JITTER_RETRY_MAX_MS = 900L

        private val RE_NUMERIC_SECONDS = Regex("^\\d+(?:\\.\\d+)?$")
        private val RE_QUERY_OR_HASH = Regex("[?#]")
        private val RE_CHAT_COMP_SUFFIX = Regex("(?:(?:/beta|/v1)?/completions)$")
        private val RE_MODELS_CHAT_SUFFIX = Regex("(?:(?:/v1)?/chat/completions)$")
        private val RE_MODELS_V1_SUFFIX = Regex("/v1(?:/.*)?$")
        private val RE_MODELS_COMP_SUFFIX = Regex("(?:(?:/beta)?/completions)$")
        private val RE_RUST_ATTR_LINE = Regex("^\\s*#!?\\s*\\[[^\\]]*]\\s*$")
        private val RE_CSHARP_ATTR_LINE = Regex("^\\s*\\[[^\\]\\n]+]\\s*$")

        @JvmStatic
        fun normalizeApiBase(apiBase: String): String {
            val raw = apiBase.trim().ifEmpty { DsConstants.DEFAULT_FIM_URL }
            return try {
                val u = URI.create(raw)
                val scheme = u.scheme?.lowercase()
                val authority = u.rawAuthority?.lowercase()
                if (scheme != null && authority != null) {
                    val path = (u.rawPath ?: "").trimEnd('/')
                    val query = u.rawQuery?.let { "?$it" }.orEmpty()
                    "$scheme://$authority$path$query"
                } else {
                    raw.trimEnd('/')
                }
            } catch (_: Throwable) {
                raw.trimEnd('/')
            }
        }

        @JvmStatic
        fun parseRetryAfterMs(headerVal: String?): Long? {
            val trimmed = headerVal?.trim() ?: return null
            if (!RE_NUMERIC_SECONDS.matches(trimmed)) return null
            val sec = trimmed.toDoubleOrNull() ?: return null
            if (!sec.isFinite() || sec < 0.0) return null
            return (sec * 1000.0).roundToLong()
        }

        @JvmStatic
        fun computeRetryDelayMs(err: TransportException?): Long {
            val ra = err?.retryAfterMs
            if (ra != null && ra >= 0L) {
                return ra.coerceIn(RETRY_DELAY_MIN_MS, RETRY_DELAY_MAX_MS)
            }
            return ThreadLocalRandom.current().nextLong(JITTER_RETRY_MIN_MS, JITTER_RETRY_MAX_MS + 1L)
        }

        private fun isAttrOrAnnotationLine(line: String, normLang: String): Boolean {
            if (DsConstants.RE_ANNOTATION_LINE.containsMatchIn(line)) return true
            if (normLang == "rust" && RE_RUST_ATTR_LINE.matches(line)) return true
            if (normLang == "csharp" && RE_CSHARP_ATTR_LINE.matches(line)) return true
            return false
        }

        private fun extractBalancedJsonObject(text: String, fromIndex: Int): Pair<String, Int>? {
            val start = text.indexOf('{', fromIndex)
            if (start < 0) return null
            var depth = 0
            var inString = false
            var escape = false
            for (i in start until text.length) {
                val c = text[i]
                if (inString) {
                    if (escape) {
                        escape = false
                    } else if (c == '\\') {
                        escape = true
                    } else if (c == '"') {
                        inString = false
                    }
                    continue
                }
                when (c) {
                    '"' -> inString = true
                    '{' -> depth++
                    '}' -> {
                        depth--
                        if (depth == 0) {
                            return text.substring(start, i + 1) to (i + 1)
                        }
                    }
                }
            }
            return null
        }

        private fun isLoopbackHost(host: String): Boolean {
            if (host.isEmpty()) return false
            return host == "127.0.0.1" || host == "localhost" || host == "::1" || host.startsWith("127.")
        }

        @JvmStatic
        fun isChatFimBase(apiBase: String): Boolean {
            val baseOnly = apiBase.trim().split(RE_QUERY_OR_HASH, limit = 2)[0].trimEnd('/')
            if (baseOnly.isEmpty()) return false
            return baseOnly.endsWith("/chat/completions") || !baseOnly.endsWith("/completions")
        }

        @JvmStatic
        fun resolveChatUrl(apiBase: String): String {
            val raw = apiBase.trim().ifEmpty { DsConstants.DEFAULT_FIM_URL }
            val qMatch = RE_QUERY_OR_HASH.find(raw)
            val qIdx = qMatch?.range?.first ?: -1
            val query = if (qIdx >= 0) raw.substring(qIdx) else ""
            val b = (if (qIdx >= 0) raw.substring(0, qIdx) else raw).trimEnd('/')
            val url = when {
                b.endsWith("/chat/completions") -> b
                RE_CHAT_COMP_SUFFIX.containsMatchIn(b) -> b.replace(RE_CHAT_COMP_SUFFIX, "/v1/chat/completions")
                b.endsWith("/v1") -> "$b/chat/completions"
                else -> "$b/v1/chat/completions"
            }
            return url + query
        }

        @JvmStatic
        fun resolveModelsUrl(apiBase: String): String {
            val raw = apiBase.trim().ifEmpty { DsConstants.DEFAULT_FIM_URL }
            val qMatch = RE_QUERY_OR_HASH.find(raw)
            val qIdx = qMatch?.range?.first ?: -1
            val query = if (qIdx >= 0) raw.substring(qIdx) else ""
            val b = (if (qIdx >= 0) raw.substring(0, qIdx) else raw).trimEnd('/')
            val url = when {
                b.endsWith("/v1/models") -> b
                b.endsWith("/chat/completions") -> b.replace(RE_MODELS_CHAT_SUFFIX, "/v1/models")
                RE_MODELS_V1_SUFFIX.containsMatchIn(b) -> b.replace(RE_MODELS_V1_SUFFIX, "/v1/models")
                RE_MODELS_COMP_SUFFIX.containsMatchIn(b) -> b.replace(RE_MODELS_COMP_SUFFIX, "/v1/models")
                else -> "$b/v1/models"
            }
            return url + query
        }

        @JvmStatic
        fun buildInlineEditPrompts(
            languageId: String,
            fileName: String,
            instruction: String,
            selectedCode: String,
            prefixContext: String,
            suffixContext: String,
            isBlockSelection: Boolean = true,
            hasTrailingCodeOnLine: Boolean = false,
        ): Pair<String, String> {
            val lang = DsConstants.normalizeLanguageId(languageId).ifEmpty { languageId }
            val effectiveInstruction = if (!isBlockSelection) {
                instruction.replace(Regex("[，,]?\\s*在关键修复处添加简明行内注释说明"), "")
            } else {
                instruction
            }
            val selectedNorm = selectedCode.replace("\r\n", "\n").replace('\r', '\n')
            val prefixNorm = prefixContext.replace("\r\n", "\n").replace('\r', '\n')
            val suffixNorm = suffixContext.replace("\r\n", "\n").replace('\r', '\n')

            val rule4 = if (isBlockSelection) {
                "4. If asked to optimize or fix bugs, apply all fixes directly in code and add concise inline comments explaining key fixes.\n"
            } else {
                "4. SUB-LINE / EXPRESSION MODE: Output ONLY a valid inline expression/fragment matching the selection boundaries. " +
                    "STRICTLY FORBID adding any `//`, `/*`, or `#` comments (even if asked to explain/comment)" +
                    (if (hasTrailingCodeOnLine) {
                        " — there is code after the selection on the same line, so any line comment would comment out the rest of the line!"
                    } else {
                        "."
                    }) + "\n"
            }

            val systemMsg =
                "You are an in-place code editor (NOT a chat assistant). " +
                    "Replace ONLY the code inside <SELECTED_CODE>...</SELECTED_CODE> according to the user's instruction.\n" +
                    "Rules:\n" +
                    "1. Output ONLY the replacement code for <SELECTED_CODE> — NO markdown code fences (```), NO explanations, NO preamble or trailing chatter, NO XML tags.\n" +
                    "2. Preserve the original outer/base indentation and surrounding code conventions.\n" +
                    "3. Do NOT repeat prefix or suffix code outside <SELECTED_CODE>.\n" +
                    rule4 +
                    "5. If <SELECTED_CODE> does not include the file's import section, do NOT introduce unqualified external types, classes, or symbols (such as Java Set/HashSet/Collectors) that are not already imported in the preceding context — either reuse existing imported types or use fully-qualified names (e.g. java.util.HashSet)."

            val userMsg = buildString {
                append("语言: ").append(lang).append('\n')
                append("文件: ").append(fileName).append('\n')
                append("模式: ").append(
                    if (isBlockSelection) "代码块替换（保持原有外层缩进）" else "行内片段替换（只输出替换该片段的表达式/文本）"
                ).append("\n\n")
                if (prefixNorm.isNotEmpty()) {
                    append("上文代码(仅供参考，不要重复输出):\n").append(prefixNorm).append("\n\n")
                }
                append("<SELECTED_CODE>\n").append(selectedNorm).append("\n</SELECTED_CODE>\n\n")
                if (suffixNorm.isNotEmpty()) {
                    append("下文代码(仅供参考，不要重复输出):\n").append(suffixNorm).append("\n\n")
                }
                append("修改要求:\n").append(effectiveInstruction).append("\n\n")
                append("只输出替换 <SELECTED_CODE> 的最终代码:")
            }
            return systemMsg to userMsg
        }

        private fun commentStyleFor(languageId: String): String {
            val lang = DsConstants.normalizeLanguageId(languageId)
            val plainDocRule =
                "使用简洁自然的纯文本中文说明(简单类/方法 1-3 行即可; 仅在确实存在参数、非 void 返回值或抛出异常时才写 @param / @return / @throws)。" +
                    "严禁使用任何 HTML 标签(<p>、</p>、<br>、<ul>、<li>、<code>)或 Javadoc 内联标签({@link}、{@code}、{@literal}), 直接在中文叙述中写出类型或方法名(如“Fly 接口”、“fly()”, 不要写“{@link Fly}”、“{@code fly()}”)。" +
                    "若方法/字段/类型上方紧邻已有简短 // 注释(如“// 抽象方法”), 请将其语义合并进单个 /** ... */ 文档注释中, 不要保留冗余的 // + /** ... */ 堆叠注释。"
            return when {
                lang == "java" ->
                    "Java 规范: 类/接口/枚举/方法/构造器/关键字段使用 /** ... */ 中文 Javadoc, 复杂分支内使用简明 // 中文行内注释。$plainDocRule"
                lang in setOf("javascript", "typescript", "javascriptreact", "typescriptreact") ->
                    "JS/TS 规范: 函数/类/方法/导出接口使用 /** ... */ 中文 JSDoc, 关键逻辑处使用简明 // 中文行内注释。$plainDocRule"
                lang == "python" ->
                    "Python 规范: 全文件注释时将模块 \"\"\"...\"\"\" docstring 放在文件最顶部 import 语句之前(如有 shebang/编码声明则紧跟其后，符合 PEP 257); 类/函数/方法使用 \"\"\"...\"\"\" 中文 docstring(写清参数与返回值), 复杂分支内使用简明 # 中文行内注释"
                lang == "go" ->
                    "Go 规范: 类型/函数/方法上方使用标准 // 标识符名称 ... 中文文档注释, 关键逻辑处使用简明 // 中文行内注释"
                lang == "rust" ->
                    "Rust 规范: 结构体/枚举/Trait/函数/方法上方使用 /// 中文文档注释, 关键逻辑处使用简明 // 中文行内注释"
                lang == "csharp" ->
                    "C# 规范: 类型/方法上方使用 /// <summary>...</summary> 中文 XML 文档注释, 关键逻辑处使用简明 // 中文行内注释"
                lang in DsConstants.C_FAMILY_LANGS ->
                    "规范: 类型/函数/方法上方使用 /** ... */ 或 /// 中文文档注释, 复杂分支内使用简明 // 中文行内注释。$plainDocRule"
                lang in DsConstants.DASH_COMMENT_LANGS ->
                    "规范: 使用 -- 中文注释说明模块、函数与关键逻辑"
                lang in setOf("html", "xml", "svg", "vue") ->
                    "规范: 使用 <!-- ... --> 中文注释说明主要结构与模块"
                else ->
                    "规范: 使用 ${DsConstants.commentPrefix(lang)} 中文注释说明主要定义与关键逻辑"
            }
        }

        @JvmStatic
        fun buildCommentGenPrompts(
            languageId: String,
            fileName: String,
            targetCode: String,
            isWholeFile: Boolean,
            prefixContext: String,
            suffixContext: String,
        ): Pair<String, String> {
            val lang = DsConstants.normalizeLanguageId(languageId).ifEmpty { languageId }
            val styleDesc = commentStyleFor(lang)
            val targetNorm = targetCode.replace("\r\n", "\n").replace('\r', '\n')
            val prefixNorm = if (!isWholeFile) prefixContext.replace("\r\n", "\n").replace('\r', '\n') else ""
            val suffixNorm = if (!isWholeFile) suffixContext.replace("\r\n", "\n").replace('\r', '\n') else ""

            val systemMsg =
                "You are an automated code documentation & commenting tool (NOT a chat assistant or refactorer).\n" +
                    "Your ONLY job is to add clear, concise Chinese doc comments and inline comments to <TARGET_CODE>.\n" +
                    "STRICT INVARIANTS:\n" +
                    "1. ONLY add, enrich, or consolidate comments (you may merge a brief redundant `//` comment immediately above a declaration into a single clean doc comment rather than leaving stacked `//` + `/** ... */` clutter). NEVER delete, modify, rename, reorder, simplify, or abbreviate ANY existing executable code, imports, packages, annotations/decorators, signatures, literals, or statements.\n" +
                    "2. NEVER output omission placeholders such as `...`, `// ... 其余代码`, `// ... existing code`, `/* ... */`, `# ... 省略`. Output the COMPLETE <TARGET_CODE> with comments added.\n" +
                    "3. Output ONLY the resulting code — NO markdown code fences (```), NO explanations, NO XML tags.\n" +
                    "4. Write concise plain-Chinese `/** ... */` doc comments (1-3 lines for simple types/methods; include @param/@return/@throws ONLY when applicable). STRICTLY FORBID HTML tags (`<p>`, `</p>`, `<br>`, `<ul>`, `<li>`, `<code>`) and Javadoc inline tags (`{@link}`, `{@code}`, `{@literal}`) inside `/** ... */` doc comments — write plain type/method names directly in prose.\n" +
                    "5. Preserve the original indentation and code lines faithfully."

            val userMsg = buildString {
                append("语言: ").append(lang).append('\n')
                append("文件: ").append(fileName).append('\n')
                append("范围: ").append(if (isWholeFile) "整个文件" else "选中代码块").append('\n')
                append("注释风格: ").append(styleDesc).append("\n\n")
                if (prefixNorm.isNotEmpty()) {
                    append("上文代码(仅供参考，不要重复输出):\n").append(prefixNorm).append("\n\n")
                }
                append("<TARGET_CODE>\n").append(targetNorm).append("\n</TARGET_CODE>\n\n")
                if (suffixNorm.isNotEmpty()) {
                    append("下文代码(仅供参考，不要重复输出):\n").append(suffixNorm).append("\n\n")
                }
                append("请为 <TARGET_CODE> 添加符合语言规范的中文文档注释与关键逻辑行内注释，完整输出所有原有代码并保留全部可执行语句:")
            }
            return systemMsg to userMsg
        }

        @JvmStatic
        fun buildNextEditPrompts(
            fileName: String,
            windowText: String,
            recentEdits: List<RecentEdit>,
        ): Pair<String, String> {
            val editsText = if (recentEdits.isNotEmpty()) {
                recentEdits.mapIndexed { i, e -> "${i + 1}. [第${e.line + 1}行] ${e.text}" }.joinToString("\n")
            } else {
                "(无记录——按文件现状直接预测)"
            }
            val systemMsg =
                "你是代码编辑预测器。根据用户最近的编辑和文件内容,预测用户下一步最可能要做的修改。只输出 JSON,不要解释。"
            val userMsg = """
文件: $fileName

最近编辑(按时间顺序):
$editsText

文件全文:
$windowText

预测下一步最可能的修改,严格输出 JSON(不要 markdown 代码块):
{"old": "要被替换的现有代码原文,必须在文件全文里逐字出现", "new": "替换后的新代码", "reason": "一句话中文原因"}
old 必须逐字存在于文件(含缩进),可以跨行;没有值得预测的修改就输出 {"old": "", "new": "", "reason": "无"}。
            """.trimIndent()
            return systemMsg to userMsg
        }

        @JvmStatic
        fun parseNextEditJson(raw: String): NextEditPrediction? {
            return parseAutoNesResponse(raw, editableRegionOld = "")
        }

        data class AutoNesPromptBundle(
            val systemMsg: String,
            val userMsg: String,
            val editableRegionOld: String = "",
        )

        @JvmStatic
        fun buildAutoNesPrompts(
            fileName: String,
            documentText: String,
            caretLine: Int,
            diffHistories: String,
            diagnosticsText: String = "",
            crossFileSummaries: List<Pair<String, String>> = emptyList(),
            promptFormat: String = "json",
            triggerSource: String = "edit_pause",
        ): AutoNesPromptBundle {
            val normDoc = documentText.replace("\r\n", "\n").replace('\r', '\n')
            if (promptFormat.trim().equals("zeta", ignoreCase = true)) {
                val lines = normDoc.split('\n')
                val safeCursor = caretLine.coerceIn(0, (lines.size - 1).coerceAtLeast(0))
                val editStart = (safeCursor - 15).coerceAtLeast(0)
                val editEnd = (safeCursor + 20).coerceAtMost((lines.size - 1).coerceAtLeast(0))
                val beforeStart = (editStart - 30).coerceAtLeast(0)
                val afterEnd = (editEnd + 25).coerceAtMost((lines.size - 1).coerceAtLeast(0))

                val beforeBlock = if (beforeStart < editStart) lines.subList(beforeStart, editStart).joinToString("\n") else ""
                val rawOldLines = mutableListOf<String>()
                val cursorTaggedLines = mutableListOf<String>()
                for (i in editStart..editEnd) {
                    val l = lines.getOrElse(i) { "" }
                    rawOldLines.add(l)
                    cursorTaggedLines.add(if (i == safeCursor) "$l<|user_cursor_is_here|>" else l)
                }
                val afterBlock = if (editEnd + 1 <= afterEnd) lines.subList(editEnd + 1, afterEnd + 1).joinToString("\n") else ""
                val editableOld = rawOldLines.joinToString("\n")

                val sys =
                    "You are a next-edit prediction engine. Rewrite ONLY the region inside <|editable_region_start|>...<|editable_region_end|> if a high-confidence follow-up edit or fix is clearly needed. If no edit is needed, output {\"old\":\"\",\"new\":\"\"}."
                val usr = buildString {
                    append("File: ").append(fileName).append("\n\n")
                    append("Recent Diff History:\n").append(diffHistories.ifBlank { "(none)" }).append("\n\n")
                    if (diagnosticsText.isNotBlank()) {
                        append("Diagnostics:\n").append(diagnosticsText.trim()).append("\n\n")
                    }
                    if (beforeBlock.isNotEmpty()) append(beforeBlock).append('\n')
                    append("<|editable_region_start|>\n")
                    append(cursorTaggedLines.joinToString("\n")).append('\n')
                    append("<|editable_region_end|>")
                    if (afterBlock.isNotEmpty()) append('\n').append(afterBlock)
                }
                return AutoNesPromptBundle(systemMsg = sys, userMsg = usr, editableRegionOld = editableOld)
            }

            val neighborBlock = if (crossFileSummaries.isNotEmpty()) {
                "\n\n其他已打开相关文件:\n" + crossFileSummaries.joinToString("\n\n") { (name, snippet) ->
                    "=== $name ===\n$snippet"
                }
            } else {
                ""
            }
            val sys =
                "你是低打扰的下一处代码编辑预测器(Cursor Tab NES)。仅在存在高置信度的联动修改(如签名变更同步、重命名联动、编译报错修复、冗余清理)时才输出修改；不确定或无需修改时必须返回空 old，保持沉默不打扰用户。只输出 JSON。"
            val usr = buildString {
                append("当前文件: ").append(fileName)
                    .append(" (光标第 ").append(caretLine + 1).append(" 行, 触发源: ").append(triggerSource).append(")\n\n")
                append("跨文件最近编辑轨迹:\n").append(diffHistories.ifBlank { "(无)" }).append("\n\n")
                if (diagnosticsText.isNotBlank()) {
                    append("实时编译器/Linter 诊断:\n").append(diagnosticsText.trim()).append("\n\n")
                }
                append("当前文件代码:\n").append(normDoc).append(neighborBlock).append("\n\n")
                append("严格输出 JSON: {\"file\": \"").append(fileName)
                    .append(" 或上述其他相关文件名\", \"old\": \"目标文件中逐字存在的待替换原代码\", \"new\": \"替换后的新代码(纯删除则为空串)\", \"reason\": \"简短中文原因\"}\n")
                append("若无把握或无需修改，严格输出 {\"file\": \"\", \"old\": \"\", \"new\": \"\", \"reason\": \"\"}。")
            }
            return AutoNesPromptBundle(systemMsg = sys, userMsg = usr, editableRegionOld = "")
        }

        @JvmStatic
        fun parseAutoNesResponse(raw: String, editableRegionOld: String = ""): NextEditPrediction? {
            val cleaned = raw.replace(DsConstants.RE_DSML_TAIL, "").trim()
            if (cleaned.isEmpty()) return null

            if (editableRegionOld.isNotEmpty()) {
                val zetaRegex = Regex("<\\|editable_region_start\\|>\\r?\\n?([\\s\\S]*?)\\r?\\n?<\\|editable_region_end\\|>")
                val zetaMatch = zetaRegex.find(cleaned)
                if (zetaMatch != null) {
                    val newRegion = zetaMatch.groupValues[1].replace("<|user_cursor_is_here|>", "")
                    if (newRegion.replace("\r\n", "\n") == editableRegionOld.replace("\r\n", "\n")) {
                        return null
                    }
                    return NextEditPrediction(
                        oldText = editableRegionOld,
                        newText = newRegion,
                        reason = "局部窗口改写",
                        fileName = "",
                    )
                }
            }

            val fenceMatch = Regex("```(?:json)?\\s*\\r?\\n?([\\s\\S]*?)\\r?\\n?```", RegexOption.IGNORE_CASE).find(cleaned)
            val candidateStr = fenceMatch?.groupValues?.get(1)?.trim() ?: cleaned

            var obj = MiniJson.parseObject(candidateStr)
            if (obj == null) {
                var searchFrom = 0
                while (searchFrom < candidateStr.length) {
                    val braceIdx = candidateStr.indexOf('{', searchFrom)
                    if (braceIdx < 0) break
                    val balanced = extractBalancedJsonObject(candidateStr, braceIdx)
                    if (balanced == null) {
                        searchFrom = braceIdx + 1
                        continue
                    }
                    val (candidate, nextIdx) = balanced
                    val parsed = MiniJson.parseObject(candidate)
                    if (parsed != null && ("old" in parsed || "new" in parsed || "edits" in parsed)) {
                        obj = parsed
                        break
                    }
                    searchFrom = if (parsed != null) nextIdx else braceIdx + 1
                }
            }
            if (obj == null) return null

            val editsList = obj["edits"] as? List<*>
            val targetMap: Map<*, *> = if (!editsList.isNullOrEmpty() && editsList[0] is Map<*, *>) {
                editsList[0] as Map<*, *>
            } else {
                obj
            }
            val oldText = targetMap["old"] as? String ?: return null
            if (oldText.isEmpty()) return null
            val newText = (targetMap["new"] as? String) ?: (targetMap["newCode"] as? String) ?: ""
            if (oldText == newText) return null
            val reason = targetMap["reason"] as? String ?: ""
            val fileName = (targetMap["file"] as? String)?.trim().orEmpty()
            return NextEditPrediction(
                oldText = oldText,
                newText = newText,
                reason = reason,
                fileName = fileName,
            )
        }

        @JvmStatic
        fun locateOldText(fullText: String, oldText: String, anchorOffset: Int): IntRange? {
            val hits = mutableListOf<IntRange>()

            fun pushExact(needle: String) {
                if (needle.isEmpty()) return
                var idx = fullText.indexOf(needle)
                while (idx >= 0) {
                    hits.add(IntRange(idx, idx + needle.length))
                    idx = fullText.indexOf(needle, idx + 1)
                }
            }

            pushExact(oldText)
            if (hits.isEmpty() && fullText.contains("\r\n") && oldText.contains('\n')) {
                pushExact(oldText.replace(Regex("\\r?\\n"), "\r\n"))
            }

            if (hits.isEmpty()) {
                val rawOldLines = oldText.replace("\r", "").split('\n').map { it.trim() }.toMutableList()
                while (rawOldLines.isNotEmpty() && rawOldLines.first().isEmpty()) rawOldLines.removeAt(0)
                while (rawOldLines.isNotEmpty() && rawOldLines.last().isEmpty()) rawOldLines.removeAt(rawOldLines.lastIndex)
                if (rawOldLines.isEmpty()) return null

                val docLines = fullText.split('\n')
                val offsets = IntArray(docLines.size + 1)
                for (r in docLines.indices) {
                    offsets[r + 1] = offsets[r] + docLines[r].length + 1
                }
                fun bare(s: String): String = s.trimEnd('\r')

                for (s in 0..(docLines.size - rawOldLines.size)) {
                    var match = true
                    for (j in rawOldLines.indices) {
                        if (bare(docLines[s + j]).trim() != rawOldLines[j]) {
                            match = false
                            break
                        }
                    }
                    if (match) {
                        val last = s + rawOldLines.size - 1
                        hits.add(IntRange(offsets[s], offsets[last] + bare(docLines[last]).length))
                    }
                }
            }

            if (hits.isEmpty()) return null
            hits.sortBy { abs(it.first - anchorOffset) }
            return hits.first()
        }
    }
}
