package com.dsautocomplete.settings

import com.dsautocomplete.core.context.ContextOptions
import com.dsautocomplete.core.model.CompletionLengthMode
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.NesPromptFormat
import com.dsautocomplete.core.model.SuggestInCommentsMode
import com.dsautocomplete.core.model.ThinkingLevel
import com.dsautocomplete.core.transport.TransportConfig
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.BaseState
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.SimplePersistentStateComponent
import com.intellij.openapi.components.State
import com.intellij.openapi.components.Storage

/**
 * Persistent settings state for DS Autocomplete stored in `dsAutocomplete.xml`.
 */
class DsSettingsState : BaseState() {
    var enabled by property(true)
    var preferIdeLookupOnTab by property(true)
    var model by string(DsConstants.DEFAULT_MODEL)
    var apiBase by string(DsConstants.DEFAULT_FIM_URL)
    var apiKeyFallback by string("")
    var completionLengthMode by string("smart")
    var maxTokens by property(96)
    var temperature by property(0.0f)
    var debounceMs by property(150)
    var requestTimeoutMs by property(20000)
    var multiLine by property(true)
    var commentToCode by property(true)
    var suggestInComments by string("prose")
    var filterWhitespaceOnly by property(true)
    var syntaxHighlightGhostText by property(true)
    var cursorPrediction by property(true)
    var autoImport by property(true)
    var enableBackspaceTrigger by property(true)
    var chainedTab by property(true)
    var adaptiveSilenceGate by property(true)
    var previewBeforeApply by property(true)
    var negativeCacheEnabled by property(true)
    var cacheEnabled by property(true)
    var replacePartialWord by property(false)
    var skipInString by property(false)
    var enableJavaPsiContext by property(true)
    var chatThinking by string("fast")
    var chatMaxTokens by property(0)
    var maxPrefixChars by property(8000)
    var maxSuffixChars by property(2500)
    var wholeFileMaxChars by property(12000)
    var disabledLanguages by string("")

    // Phase 4: Dual-Track Independent Next-Edit (NES) Routing & Privacy-Gated Env Context
    var nesModel by string("")
    var nesApiBase by string("")
    var nesApiKeyFallback by string("")
    var nesPromptFormat by string("json")
    var progressiveStreamEmit by property(true)
    var contextIncludeClipboard by property(false)
    var contextIncludeTerminalErrors by property(false)
    var contextIncludeGitDiff by property(false)

    fun effectiveModel(): String =
        (model ?: "").trim().ifEmpty { DsConstants.DEFAULT_MODEL }

    fun effectiveApiBase(): String =
        (apiBase ?: "").trim().ifEmpty { DsConstants.DEFAULT_FIM_URL }

    fun effectiveThinkingLevel(): ThinkingLevel =
        ThinkingLevel.resolve(chatThinking)

    fun effectiveCompletionLengthMode(): CompletionLengthMode =
        if (!multiLine) CompletionLengthMode.LINE else CompletionLengthMode.resolve(completionLengthMode)

    fun effectiveSuggestInCommentsMode(): SuggestInCommentsMode =
        SuggestInCommentsMode.resolve(suggestInComments)

    fun effectiveNesPromptFormat(): NesPromptFormat =
        NesPromptFormat.resolve(nesPromptFormat)

    fun effectiveNesModel(): String =
        (nesModel ?: "").trim().ifEmpty { effectiveModel() }

    fun effectiveNesApiBase(): String =
        (nesApiBase ?: "").trim().ifEmpty { effectiveApiBase() }

    fun disabledLanguageSet(): Set<String> {
        val raw = (disabledLanguages ?: "").trim()
        if (raw.isEmpty()) return emptySet()
        val result = linkedSetOf<String>()
        for (token in raw.split(',')) {
            val cleaned = token.trim()
            if (cleaned.isEmpty()) continue
            result.add(cleaned.lowercase())
            result.add(DsConstants.normalizeLanguageId(cleaned))
        }
        return result
    }

    fun isLanguageDisabled(languageId: String): Boolean {
        val norm = DsConstants.normalizeLanguageId(languageId)
        val set = disabledLanguageSet()
        return set.contains(norm) || set.contains(languageId.trim().lowercase())
    }

    /**
     * Toggles [languageId] in [disabledLanguages]. Returns `true` if the language is now disabled.
     */
    fun toggleLanguageDisabled(languageId: String): Boolean {
        val norm = DsConstants.normalizeLanguageId(languageId).ifEmpty { languageId.trim().lowercase() }
        if (norm.isEmpty()) return false
        val tokens = (disabledLanguages ?: "")
            .split(',')
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .toMutableList()
        val wasDisabled = tokens.any {
            it.equals(norm, ignoreCase = true) ||
                DsConstants.normalizeLanguageId(it).equals(norm, ignoreCase = true)
        }
        if (wasDisabled) {
            tokens.removeAll {
                it.equals(norm, ignoreCase = true) ||
                    DsConstants.normalizeLanguageId(it).equals(norm, ignoreCase = true)
            }
        } else {
            tokens.add(norm)
        }
        disabledLanguages = tokens.joinToString(",")
        return !wasDisabled
    }

    fun toTransportConfig(
        apiKey: String = DsCredentialStore.resolveApiKeySafe(apiKeyFallback ?: ""),
    ): TransportConfig = TransportConfig(
        apiBase = effectiveApiBase(),
        apiKey = apiKey,
        model = effectiveModel(),
        maxTokens = maxTokens.coerceIn(16, 4096),
        temperature = temperature.toDouble().coerceIn(0.0, 2.0),
        timeoutMs = requestTimeoutMs.coerceIn(1000, 300000),
        multiLine = multiLine,
        stopTokens = emptyList(),
        chatThinking = effectiveThinkingLevel().value,
        chatMaxTokens = chatMaxTokens.coerceAtLeast(0),
    )

    fun toNesTransportConfig(
        apiKey: String = DsCredentialStore.resolveNesApiKeySafe(nesApiKeyFallback ?: "", apiKeyFallback ?: ""),
    ): TransportConfig = TransportConfig(
        apiBase = effectiveNesApiBase(),
        apiKey = apiKey,
        model = effectiveNesModel(),
        maxTokens = 600,
        temperature = 0.0,
        timeoutMs = requestTimeoutMs.coerceIn(3000, 45000),
        multiLine = true,
        stopTokens = emptyList(),
        chatThinking = ThinkingLevel.FAST.value,
        chatMaxTokens = 1200,
    )

    fun toContextOptions(): ContextOptions = ContextOptions(
        maxPrefixChars = maxPrefixChars.coerceAtLeast(500),
        maxSuffixChars = maxSuffixChars.coerceAtLeast(200),
        wholeFileMaxChars = if (wholeFileMaxChars <= 0) 0 else wholeFileMaxChars.coerceAtLeast(2000),
        multiLine = multiLine,
        commentToCode = commentToCode,
        skipInString = skipInString,
        suggestInComments = effectiveSuggestInCommentsMode().value,
    )
}

@Service(Service.Level.APP)
@State(
    name = "DsAutocompleteSettings",
    storages = [Storage("dsAutocomplete.xml")],
)
class DsSettingsService : SimplePersistentStateComponent<DsSettingsState>(DsSettingsState()) {
    fun toTransportConfig(
        apiKey: String = DsCredentialStore.resolveApiKeySafe(state.apiKeyFallback ?: ""),
    ): TransportConfig = state.toTransportConfig(apiKey)

    fun toNesTransportConfig(
        apiKey: String = DsCredentialStore.resolveNesApiKeySafe(state.nesApiKeyFallback ?: "", state.apiKeyFallback ?: ""),
    ): TransportConfig = state.toNesTransportConfig(apiKey)

    fun toContextOptions(): ContextOptions = state.toContextOptions()

    companion object {
        fun getInstance(): DsSettingsService =
            ApplicationManager.getApplication().getService(DsSettingsService::class.java)

        fun getInstanceOrNull(): DsSettingsService? =
            ApplicationManager.getApplication()?.getService(DsSettingsService::class.java)
    }
}
