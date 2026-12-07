package com.dsautocomplete.settings

import com.dsautocomplete.core.context.ContextOptions
import com.dsautocomplete.core.model.CompletionLengthMode
import com.dsautocomplete.core.model.DsConstants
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
    var previewBeforeApply by property(true)
    var negativeCacheEnabled by property(true)
    var replacePartialWord by property(false)
    var skipInString by property(false)
    var enableJavaPsiContext by property(true)
    var chatThinking by string("fast")
    var chatMaxTokens by property(0)
    var maxPrefixChars by property(8000)
    var maxSuffixChars by property(2500)
    var wholeFileMaxChars by property(12000)
    var disabledLanguages by string("")

    fun effectiveModel(): String =
        (model ?: "").trim().ifEmpty { DsConstants.DEFAULT_MODEL }

    fun effectiveApiBase(): String =
        (apiBase ?: "").trim().ifEmpty { DsConstants.DEFAULT_FIM_URL }

    fun effectiveThinkingLevel(): ThinkingLevel =
        ThinkingLevel.resolve(chatThinking)

    fun effectiveCompletionLengthMode(): CompletionLengthMode =
        if (!multiLine) CompletionLengthMode.LINE else CompletionLengthMode.resolve(completionLengthMode)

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

    fun toContextOptions(): ContextOptions = ContextOptions(
        maxPrefixChars = maxPrefixChars.coerceAtLeast(500),
        maxSuffixChars = maxSuffixChars.coerceAtLeast(200),
        wholeFileMaxChars = if (wholeFileMaxChars <= 0) 0 else wholeFileMaxChars.coerceAtLeast(2000),
        multiLine = multiLine,
        commentToCode = commentToCode,
        skipInString = skipInString,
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

    fun toContextOptions(): ContextOptions = state.toContextOptions()

    companion object {
        fun getInstance(): DsSettingsService =
            ApplicationManager.getApplication().getService(DsSettingsService::class.java)

        fun getInstanceOrNull(): DsSettingsService? =
            ApplicationManager.getApplication()?.getService(DsSettingsService::class.java)
    }
}
