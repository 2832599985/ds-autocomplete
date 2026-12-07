package com.dsautocomplete.settings

import com.dsautocomplete.core.model.CompletionLengthMode
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.ThinkingLevel
import com.dsautocomplete.core.transport.RemoteModelInfo
import com.dsautocomplete.core.transport.RequestChannel
import com.dsautocomplete.core.transport.TransportConfig
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.options.SearchableConfigurable
import com.intellij.openapi.progress.ProcessCanceledException
import com.intellij.openapi.ui.ComboBox
import com.intellij.ui.components.JBCheckBox
import com.intellij.ui.components.JBLabel
import com.intellij.ui.components.JBPasswordField
import com.intellij.ui.components.JBScrollPane
import com.intellij.ui.components.JBTextField
import com.intellij.util.concurrency.AppExecutorUtil
import com.intellij.util.ui.JBUI
import java.awt.BorderLayout
import java.awt.Component
import java.awt.FlowLayout
import java.awt.GridBagConstraints
import java.awt.GridBagLayout
import java.util.concurrent.CancellationException
import java.util.concurrent.atomic.AtomicBoolean
import javax.swing.DefaultComboBoxModel
import javax.swing.DefaultListCellRenderer
import javax.swing.JButton
import javax.swing.JComponent
import javax.swing.JList
import javax.swing.JPanel
import javax.swing.JSpinner
import javax.swing.ScrollPaneConstants
import javax.swing.SpinnerNumberModel
import javax.swing.event.DocumentEvent
import javax.swing.event.DocumentListener

/**
 * Settings UI under Tools -> DS Autocomplete.
 * Uses clean plain-text Swing/GridBagLayout with zero emoji characters.
 */
class DsSettingsConfigurable : SearchableConfigurable {
    private var rootPanel: JComponent? = null

    private val enabledCheck = JBCheckBox("启用行内代码自动补全 (Ghost Text)")
    private val preferIdeLookupCheck = JBCheckBox("原生代码联想弹窗 / Live Template 激活时让出 Tab (优先 IDEA 语法补全)")
    private val multiLineCheck = JBCheckBox("启用多行代码补全")
    private val commentToCodeCheck = JBCheckBox("注释转代码 (在注释下方触发 Chat 生成)")
    private val previewBeforeApplyCheck = JBCheckBox("AI 修改与生成注释应用前显示行内 Diff 预览")
    private val negativeCacheEnabledCheck = JBCheckBox("启用空结果/拒绝位置短时负缓存（减少无效请求）")
    private val javaPsiContextCheck = JBCheckBox("启用 Java PSI 类型上下文增强")
    private val replacePartialWordCheck = JBCheckBox("补全时替换光标处残缺词缀")
    private val skipInStringCheck = JBCheckBox("跳过字符串字面量内部补全")

    private val apiKeyField = JBPasswordField()
    private val apiBaseField = JBTextField()
    private val modelCombo = ComboBox<String>()
    private val fetchModelsBtn = JButton("拉取模型 (/v1/models)")
    private val lengthModeCombo = ComboBox(CompletionLengthMode.entries.toTypedArray())
    private val thinkingCombo = ComboBox(ThinkingLevel.entries.toTypedArray())

    private val maxTokensSpinner = JSpinner(SpinnerNumberModel(96, 16, 4096, 16))
    private val temperatureSpinner = JSpinner(SpinnerNumberModel(0.0, 0.0, 2.0, 0.1))
    private val debounceSpinner = JSpinner(SpinnerNumberModel(150, 0, 2000, 25))
    private val timeoutSpinner = JSpinner(SpinnerNumberModel(20000, 1000, 120000, 1000))
    private val chatMaxTokensSpinner = JSpinner(SpinnerNumberModel(0, 0, 32000, 500))
    private val maxPrefixCharsSpinner = JSpinner(SpinnerNumberModel(8000, 1000, 32000, 500))
    private val maxSuffixCharsSpinner = JSpinner(SpinnerNumberModel(2500, 500, 16000, 500))
    private val wholeFileMaxCharsSpinner = JSpinner(SpinnerNumberModel(12000, 0, 64000, 1000))
    private val disabledLanguagesField = JBTextField()

    private val testConnectionBtn = JButton("测试连接")
    private val actionStatusLabel = JBLabel("")

    private val apiKeyModifiedByUser = AtomicBoolean(false)
    private val suppressedDocEvents = AtomicBoolean(false)
    private var loadedSafeKey: String = ""
    private var stagedRemoteModelsBase: String = ""
    private var stagedRemoteModels: List<RemoteModelInfo> = emptyList()
    private var syncingLengthMode: Boolean = false
    private var lastNonLineLengthMode: CompletionLengthMode = CompletionLengthMode.SMART

    internal var settingsStateProvider: () -> DsSettingsState = { DsSettingsService.getInstance().state }
    internal var runtimeProvider: () -> DsRuntimeService = { DsRuntimeService.getInstance() }

    override fun getId(): String = "com.dsautocomplete.settings"

    override fun getDisplayName(): String = "DS Autocomplete"

    override fun createComponent(): JComponent {
        rootPanel?.let { return it }

        apiKeyField.emptyText.text = "留空则尝试读取环境变量 ${DsCredentialStore.ENV_VAR_NAME}"
        apiKeyField.document.addDocumentListener(object : DocumentListener {
            override fun insertUpdate(e: DocumentEvent?) = markKeyDirty()
            override fun removeUpdate(e: DocumentEvent?) = markKeyDirty()
            override fun changedUpdate(e: DocumentEvent?) = markKeyDirty()
            private fun markKeyDirty() {
                if (!suppressedDocEvents.get()) {
                    apiKeyModifiedByUser.set(true)
                }
            }
        })

        modelCombo.isEditable = true
        lengthModeCombo.renderer = object : DefaultListCellRenderer() {
            override fun getListCellRendererComponent(
                list: JList<*>?,
                value: Any?,
                index: Int,
                isSelected: Boolean,
                cellHasFocus: Boolean,
            ): Component {
                val label = super.getListCellRendererComponent(list, value, index, isSelected, cellHasFocus)
                if (value is CompletionLengthMode) {
                    text = "${value.label} - ${value.description}"
                }
                return label
            }
        }
        thinkingCombo.renderer = object : DefaultListCellRenderer() {
            override fun getListCellRendererComponent(
                list: JList<*>?,
                value: Any?,
                index: Int,
                isSelected: Boolean,
                cellHasFocus: Boolean,
            ): Component {
                val label = super.getListCellRendererComponent(list, value, index, isSelected, cellHasFocus)
                if (value is ThinkingLevel) {
                    text = "${value.label} - ${value.description}"
                }
                return label
            }
        }
        disabledLanguagesField.emptyText.text = "逗号分隔，如 markdown,plaintext,json"

        fetchModelsBtn.addActionListener { runFetchModels() }
        testConnectionBtn.addActionListener { runTestConnection() }

        multiLineCheck.addActionListener {
            if (syncingLengthMode) return@addActionListener
            syncingLengthMode = true
            try {
                if (!multiLineCheck.isSelected) {
                    val cur = lengthModeCombo.selectedItem as? CompletionLengthMode
                    if (cur != null && cur != CompletionLengthMode.LINE) {
                        lastNonLineLengthMode = cur
                    }
                    lengthModeCombo.selectedItem = CompletionLengthMode.LINE
                } else if (lengthModeCombo.selectedItem == CompletionLengthMode.LINE) {
                    lengthModeCombo.selectedItem = lastNonLineLengthMode
                }
            } finally {
                syncingLengthMode = false
            }
        }
        lengthModeCombo.addActionListener {
            if (syncingLengthMode) return@addActionListener
            val picked = lengthModeCombo.selectedItem as? CompletionLengthMode ?: return@addActionListener
            syncingLengthMode = true
            try {
                if (picked != CompletionLengthMode.LINE) {
                    lastNonLineLengthMode = picked
                    if (!multiLineCheck.isSelected) {
                        multiLineCheck.isSelected = true
                    }
                }
            } finally {
                syncingLengthMode = false
            }
        }

        val form = JPanel(GridBagLayout())
        form.border = JBUI.Borders.empty(8)
        var row = 0

        fun addFullRow(comp: JComponent) {
            val gbc = GridBagConstraints().apply {
                gridx = 0
                gridy = row++
                gridwidth = 2
                weightx = 1.0
                fill = GridBagConstraints.HORIZONTAL
                anchor = GridBagConstraints.WEST
                insets = JBUI.insets(3, 0)
            }
            form.add(comp, gbc)
        }

        fun addLabeledRow(labelText: String, comp: JComponent) {
            val lgbc = GridBagConstraints().apply {
                gridx = 0
                gridy = row
                weightx = 0.0
                anchor = GridBagConstraints.WEST
                insets = JBUI.insets(4, 0, 4, 12)
            }
            val cgbc = GridBagConstraints().apply {
                gridx = 1
                gridy = row++
                weightx = 1.0
                fill = GridBagConstraints.HORIZONTAL
                anchor = GridBagConstraints.WEST
                insets = JBUI.insets(4, 0)
            }
            form.add(JBLabel(labelText), lgbc)
            form.add(comp, cgbc)
        }

        addFullRow(enabledCheck)
        addFullRow(preferIdeLookupCheck)
        addFullRow(multiLineCheck)
        addFullRow(commentToCodeCheck)
        addFullRow(previewBeforeApplyCheck)
        addFullRow(negativeCacheEnabledCheck)
        addFullRow(javaPsiContextCheck)
        addFullRow(replacePartialWordCheck)
        addFullRow(skipInStringCheck)

        addLabeledRow("API Key (安全存储):", apiKeyField)
        addLabeledRow("API Base URL:", apiBaseField)

        val modelRowPanel = JPanel(BorderLayout(8, 0)).apply {
            add(modelCombo, BorderLayout.CENTER)
            add(fetchModelsBtn, BorderLayout.EAST)
        }
        addLabeledRow("模型 (Model):", modelRowPanel)
        addLabeledRow("补全长度策略 (自动补全):", lengthModeCombo)
        addLabeledRow("思考强度 (Chat / 注释 / 编辑):", thinkingCombo)
        addLabeledRow("单次补全 Max Tokens:", maxTokensSpinner)
        addLabeledRow("Temperature:", temperatureSpinner)
        addLabeledRow("防抖延迟 (ms):", debounceSpinner)
        addLabeledRow("请求超时 (ms):", timeoutSpinner)
        addLabeledRow("Chat Max Tokens (0=按思考档位):", chatMaxTokensSpinner)
        addLabeledRow("Prefix 上下文上限 (字符):", maxPrefixCharsSpinner)
        addLabeledRow("Suffix 上下文上限 (字符):", maxSuffixCharsSpinner)
        addLabeledRow("整文件阈值 (字符, 0=关闭):", wholeFileMaxCharsSpinner)
        addLabeledRow("禁用语言 (disabledLanguages):", disabledLanguagesField)

        val testRow = JPanel(FlowLayout(FlowLayout.LEFT, 0, 0)).apply {
            add(testConnectionBtn)
            actionStatusLabel.border = JBUI.Borders.emptyLeft(12)
            add(actionStatusLabel)
        }
        addLabeledRow("连接诊断:", testRow)

        val wrapper = JPanel(BorderLayout())
        wrapper.add(form, BorderLayout.NORTH)
        val scrollPane = JBScrollPane(
            wrapper,
            ScrollPaneConstants.VERTICAL_SCROLLBAR_AS_NEEDED,
            ScrollPaneConstants.HORIZONTAL_SCROLLBAR_AS_NEEDED,
        ).apply {
            border = JBUI.Borders.empty()
            viewportBorder = null
            verticalScrollBar.unitIncrement = 16
        }
        rootPanel = scrollPane
        reset()
        return scrollPane
    }

    override fun isModified(): Boolean {
        val state = settingsStateProvider()
        val currentModel = currentModelText()
        val currentKey = String(apiKeyField.password).trim()
        val keyChanged = apiKeyModifiedByUser.get() && currentKey != loadedSafeKey
        val selectedThinking = (thinkingCombo.selectedItem as? ThinkingLevel)?.value ?: "fast"
        val selectedLengthMode = (lengthModeCombo.selectedItem as? CompletionLengthMode)?.value ?: "smart"

        return enabledCheck.isSelected != state.enabled ||
            preferIdeLookupCheck.isSelected != state.preferIdeLookupOnTab ||
            multiLineCheck.isSelected != state.multiLine ||
            commentToCodeCheck.isSelected != state.commentToCode ||
            previewBeforeApplyCheck.isSelected != state.previewBeforeApply ||
            negativeCacheEnabledCheck.isSelected != state.negativeCacheEnabled ||
            javaPsiContextCheck.isSelected != state.enableJavaPsiContext ||
            replacePartialWordCheck.isSelected != state.replacePartialWord ||
            skipInStringCheck.isSelected != state.skipInString ||
            keyChanged ||
            apiBaseField.text.trim() != state.effectiveApiBase() ||
            currentModel != state.effectiveModel() ||
            selectedLengthMode != state.effectiveCompletionLengthMode().value ||
            selectedThinking != state.effectiveThinkingLevel().value ||
            (maxTokensSpinner.value as Number).toInt() != state.maxTokens ||
            kotlin.math.abs((temperatureSpinner.value as Number).toDouble() - state.temperature.toDouble()) > 1e-4 ||
            (debounceSpinner.value as Number).toInt() != state.debounceMs ||
            (timeoutSpinner.value as Number).toInt() != state.requestTimeoutMs ||
            (chatMaxTokensSpinner.value as Number).toInt() != state.chatMaxTokens ||
            (maxPrefixCharsSpinner.value as Number).toInt() != state.maxPrefixChars ||
            (maxSuffixCharsSpinner.value as Number).toInt() != state.maxSuffixChars ||
            (wholeFileMaxCharsSpinner.value as Number).toInt() != state.wholeFileMaxChars ||
            disabledLanguagesField.text.trim() != (state.disabledLanguages ?: "").trim()
    }

    override fun apply() {
        val state = settingsStateProvider()
        val oldApiBase = state.effectiveApiBase()
        val oldModel = state.effectiveModel()
        val oldTemperature = state.temperature
        val oldMaxTokens = state.maxTokens
        val oldLengthMode = state.effectiveCompletionLengthMode()

        val selectedLengthMode = (lengthModeCombo.selectedItem as? CompletionLengthMode) ?: CompletionLengthMode.SMART
        val finalMultiLine = if (selectedLengthMode != CompletionLengthMode.LINE) true else multiLineCheck.isSelected
        val normalizedApiBase = apiBaseField.text.trim().ifEmpty { DsConstants.DEFAULT_FIM_URL }
        val normalizedModel = currentModelText().ifEmpty { DsConstants.DEFAULT_MODEL }
        val normalizedDisabledLangs = disabledLanguagesField.text.trim()

        state.enabled = enabledCheck.isSelected
        state.preferIdeLookupOnTab = preferIdeLookupCheck.isSelected
        state.multiLine = finalMultiLine
        state.commentToCode = commentToCodeCheck.isSelected
        state.previewBeforeApply = previewBeforeApplyCheck.isSelected
        state.negativeCacheEnabled = negativeCacheEnabledCheck.isSelected
        state.enableJavaPsiContext = javaPsiContextCheck.isSelected
        state.replacePartialWord = replacePartialWordCheck.isSelected
        state.skipInString = skipInStringCheck.isSelected

        state.apiBase = normalizedApiBase
        state.model = normalizedModel
        state.completionLengthMode = selectedLengthMode.value
        state.chatThinking = (thinkingCombo.selectedItem as? ThinkingLevel)?.value ?: "fast"
        state.maxTokens = (maxTokensSpinner.value as Number).toInt()
        state.temperature = (temperatureSpinner.value as Number).toFloat()
        state.debounceMs = (debounceSpinner.value as Number).toInt()
        state.requestTimeoutMs = (timeoutSpinner.value as Number).toInt()
        state.chatMaxTokens = (chatMaxTokensSpinner.value as Number).toInt()
        state.maxPrefixChars = (maxPrefixCharsSpinner.value as Number).toInt()
        state.maxSuffixChars = (maxSuffixCharsSpinner.value as Number).toInt()
        val rawWholeFileMaxChars = (wholeFileMaxCharsSpinner.value as Number).toInt()
        val normalizedWholeFileMaxChars = if (rawWholeFileMaxChars <= 0) {
            0
        } else {
            rawWholeFileMaxChars.coerceIn(2000, 64000)
        }
        state.wholeFileMaxChars = normalizedWholeFileMaxChars
        if (rawWholeFileMaxChars != normalizedWholeFileMaxChars) {
            wholeFileMaxCharsSpinner.value = normalizedWholeFileMaxChars
        }
        state.disabledLanguages = normalizedDisabledLangs

        // Normalize blank/untrimmed inputs back into UI controls so isModified() becomes false immediately.
        if (multiLineCheck.isSelected != finalMultiLine) {
            syncingLengthMode = true
            try {
                multiLineCheck.isSelected = finalMultiLine
            } finally {
                syncingLengthMode = false
            }
        }
        if (apiBaseField.text != normalizedApiBase) {
            apiBaseField.text = normalizedApiBase
        }
        if (disabledLanguagesField.text != normalizedDisabledLangs) {
            disabledLanguagesField.text = normalizedDisabledLangs
        }

        var keyChanged = false
        if (apiKeyModifiedByUser.get()) {
            val enteredKey = String(apiKeyField.password).trim()
            keyChanged = enteredKey != loadedSafeKey
            DsCredentialStore.saveApiKey(enteredKey)
            if (enteredKey.isEmpty()) {
                state.apiKeyFallback = ""
            }
            setPasswordTextSilently(enteredKey)
            apiKeyModifiedByUser.set(false)
        }

        val runtime = runtimeProvider()
        if (stagedRemoteModelsBase == normalizedApiBase && stagedRemoteModels.isNotEmpty()) {
            runtime.setRemoteModels(normalizedApiBase, stagedRemoteModels)
        } else if (normalizedApiBase != oldApiBase && runtime.getRemoteModelsForBase(normalizedApiBase).isEmpty()) {
            runtime.clearRemoteModels()
        }
        if (currentModelText() != normalizedModel || normalizedApiBase != oldApiBase) {
            populateModelCombo(normalizedModel, normalizedApiBase)
        }

        if (normalizedApiBase != oldApiBase) {
            runtime.transport.resetCircuitBreaker()
        }
        if (!state.negativeCacheEnabled) {
            runtime.negativeCache.clear()
        }

        if (normalizedApiBase != oldApiBase ||
            normalizedModel != oldModel ||
            kotlin.math.abs(state.temperature - oldTemperature) > 1e-4f ||
            state.maxTokens != oldMaxTokens ||
            state.effectiveCompletionLengthMode() != oldLengthMode
        ) {
            runtime.cache.clear()
            runtime.negativeCache.clear()
        }

        val resolvedKey = String(apiKeyField.password).trim().ifEmpty {
            DsCredentialStore.resolveApiKeySafe(state.apiKeyFallback)
        }
        if ((normalizedApiBase != oldApiBase || keyChanged) && resolvedKey.isNotEmpty()) {
            runtime.warmUpTransportAsync(normalizedApiBase, resolvedKey)
        }

        runtime.notifyStatusChanged()
    }

    override fun reset() {
        val state = settingsStateProvider()
        stagedRemoteModelsBase = ""
        stagedRemoteModels = emptyList()
        fetchModelsBtn.isEnabled = true
        testConnectionBtn.isEnabled = true

        enabledCheck.isSelected = state.enabled
        preferIdeLookupCheck.isSelected = state.preferIdeLookupOnTab
        commentToCodeCheck.isSelected = state.commentToCode
        previewBeforeApplyCheck.isSelected = state.previewBeforeApply
        negativeCacheEnabledCheck.isSelected = state.negativeCacheEnabled
        javaPsiContextCheck.isSelected = state.enableJavaPsiContext
        replacePartialWordCheck.isSelected = state.replacePartialWord
        skipInStringCheck.isSelected = state.skipInString

        val effectiveApiBase = state.effectiveApiBase()
        apiBaseField.text = effectiveApiBase
        populateModelCombo(state.effectiveModel(), effectiveApiBase)

        val effectiveLengthMode = state.effectiveCompletionLengthMode()
        lastNonLineLengthMode = CompletionLengthMode.resolve(state.completionLengthMode)
            .takeIf { it != CompletionLengthMode.LINE } ?: CompletionLengthMode.SMART
        syncingLengthMode = true
        try {
            multiLineCheck.isSelected = state.multiLine
            lengthModeCombo.selectedItem = effectiveLengthMode
        } finally {
            syncingLengthMode = false
        }
        thinkingCombo.selectedItem = state.effectiveThinkingLevel()

        maxTokensSpinner.value = state.maxTokens.coerceIn(16, 4096)
        temperatureSpinner.value = state.temperature.toDouble().coerceIn(0.0, 2.0)
        debounceSpinner.value = state.debounceMs.coerceIn(0, 2000)
        timeoutSpinner.value = state.requestTimeoutMs.coerceIn(1000, 120000)
        chatMaxTokensSpinner.value = state.chatMaxTokens.coerceIn(0, 32000)
        maxPrefixCharsSpinner.value = (if (state.maxPrefixChars > 0) state.maxPrefixChars else 8000).coerceIn(1000, 32000)
        maxSuffixCharsSpinner.value = (if (state.maxSuffixChars > 0) state.maxSuffixChars else 2500).coerceIn(500, 16000)
        wholeFileMaxCharsSpinner.value = if (state.wholeFileMaxChars <= 0) 0 else state.wholeFileMaxChars.coerceIn(2000, 64000)
        disabledLanguagesField.text = state.disabledLanguages ?: ""

        val cachedKey = DsCredentialStore.getCachedSafeKey()?.takeIf { it.isNotEmpty() }
            ?: state.apiKeyFallback.orEmpty()
        setPasswordTextSilently(cachedKey)
        apiKeyModifiedByUser.set(false)
        actionStatusLabel.text = ""

        if (!DsCredentialStore.isSafeLoaded()) {
            val expectedPanel = rootPanel
            val modality = currentUiModality()
            DsCredentialStore.warmUpAsync {
                val safeVal = DsCredentialStore.getCachedSafeKey()?.takeIf { it.isNotEmpty() }
                    ?: DsSettingsService.getInstanceOrNull()?.state?.apiKeyFallback.orEmpty()
                ApplicationManager.getApplication()?.invokeLater(
                    {
                        if (rootPanel == null || rootPanel !== expectedPanel) return@invokeLater
                        if (!apiKeyModifiedByUser.get()) {
                            setPasswordTextSilently(safeVal)
                        }
                    },
                    modality,
                )
            }
        }
    }

    override fun disposeUIResources() {
        rootPanel = null
        loadedSafeKey = ""
        stagedRemoteModels = emptyList()
        stagedRemoteModelsBase = ""
        apiKeyModifiedByUser.set(false)
        setPasswordTextSilently("")
        actionStatusLabel.text = ""
    }

    private fun currentUiModality(): ModalityState {
        if (ApplicationManager.getApplication() == null) return ModalityState.nonModal()
        val panel = rootPanel
        return if (panel != null && panel.isShowing) {
            ModalityState.stateForComponent(panel)
        } else {
            ModalityState.any()
        }
    }

    internal fun seedTransientUiStateForTest(
        safeKey: String,
        modelsBase: String,
        models: List<RemoteModelInfo>,
    ) {
        setPasswordTextSilently(safeKey)
        stagedRemoteModelsBase = modelsBase
        stagedRemoteModels = models
    }

    internal fun loadedSafeKeyForTest(): String = loadedSafeKey
    internal fun stagedRemoteModelsBaseForTest(): String = stagedRemoteModelsBase
    internal fun stagedRemoteModelsForTest(): List<RemoteModelInfo> = stagedRemoteModels
    internal fun rootPanelForTest(): JComponent? = rootPanel

    private fun setPasswordTextSilently(value: String) {
        loadedSafeKey = value
        suppressedDocEvents.set(true)
        try {
            apiKeyField.text = value
        } finally {
            suppressedDocEvents.set(false)
        }
    }

    private fun currentModelText(): String {
        val editorItem = modelCombo.editor?.item?.toString()?.trim().orEmpty()
        if (editorItem.isNotEmpty()) return editorItem
        return (modelCombo.selectedItem?.toString() ?: "").trim()
    }

    private fun populateModelCombo(selectedModel: String, apiBase: String) {
        val ids = linkedSetOf<String>()
        for (opt in DsConstants.availableModels) {
            ids.add(opt.value)
        }
        val remoteList = if (stagedRemoteModelsBase == apiBase && stagedRemoteModels.isNotEmpty()) {
            stagedRemoteModels
        } else {
            runtimeProvider().getRemoteModelsForBase(apiBase)
        }
        for (remote in remoteList) {
            if (remote.id.isNotBlank()) ids.add(remote.id)
        }
        if (selectedModel.isNotBlank()) {
            ids.add(selectedModel)
        }
        modelCombo.model = DefaultComboBoxModel(ids.toTypedArray())
        modelCombo.selectedItem = selectedModel
        modelCombo.editor?.item = selectedModel
    }

    private fun resolveEffectiveUiApiKey(): String {
        val typed = String(apiKeyField.password).trim()
        if (typed.isNotEmpty()) return typed
        return DsCredentialStore.resolveApiKey(settingsStateProvider().apiKeyFallback)
    }

    private fun runFetchModels() {
        val expectedPanel = rootPanel ?: return
        val modality = currentUiModality()
        val apiBase = apiBaseField.text.trim().ifEmpty { DsConstants.DEFAULT_FIM_URL }
        fetchModelsBtn.isEnabled = false
        actionStatusLabel.text = "正在从 /v1/models 拉取可用模型..."

        AppExecutorUtil.getAppExecutorService().execute {
            val apiKey = resolveEffectiveUiApiKey()
            val runtime = runtimeProvider()
            val fetched = runtime.transport.fetchRemoteModels(apiBase, apiKey)
            ApplicationManager.getApplication()?.invokeLater(
                {
                    if (rootPanel == null || rootPanel !== expectedPanel) return@invokeLater
                    fetchModelsBtn.isEnabled = true
                    if (fetched.isEmpty()) {
                        actionStatusLabel.text = "未拉取到模型，请检查 API Base 与 API Key"
                    } else {
                        stagedRemoteModelsBase = apiBase
                        stagedRemoteModels = fetched
                        val cur = currentModelText().ifEmpty { DsConstants.DEFAULT_MODEL }
                        populateModelCombo(cur, apiBase)
                        actionStatusLabel.text = "已拉取 ${fetched.size} 个可用模型 (点击 Apply/OK 生效)"
                    }
                },
                modality,
            )
        }
    }

    private fun runTestConnection() {
        val expectedPanel = rootPanel ?: return
        val modality = currentUiModality()
        val apiBase = apiBaseField.text.trim().ifEmpty { DsConstants.DEFAULT_FIM_URL }
        val model = currentModelText().ifEmpty { DsConstants.DEFAULT_MODEL }
        val timeoutMs = (timeoutSpinner.value as Number).toInt().coerceIn(2000, 30000)

        testConnectionBtn.isEnabled = false
        actionStatusLabel.text = "正在测试连接..."

        AppExecutorUtil.getAppExecutorService().execute {
            val apiKey = resolveEffectiveUiApiKey()
            if (apiKey.isEmpty()) {
                ApplicationManager.getApplication()?.invokeLater(
                    {
                        if (rootPanel == null || rootPanel !== expectedPanel) return@invokeLater
                        testConnectionBtn.isEnabled = true
                        actionStatusLabel.text = "测试失败: 未配置 API Key"
                    },
                    modality,
                )
                return@execute
            }

            val startMs = System.currentTimeMillis()
            val testTransport = runtimeProvider().transport
            val cfg = TransportConfig(
                apiBase = apiBase,
                apiKey = apiKey,
                model = model,
                maxTokens = 16,
                temperature = 0.0,
                timeoutMs = timeoutMs,
                multiLine = false,
                chatThinking = "fast",
            )
            val statusMessage = try {
                val reply = testTransport.requestChat(
                    systemMsg = "Reply with OK only.",
                    userMsg = "ping",
                    cfg = cfg,
                    channel = RequestChannel.COMMAND,
                    maxTokensOverride = 16,
                    timeoutMsOverride = timeoutMs,
                    disableStop = true,
                )
                val elapsed = (System.currentTimeMillis() - startMs).coerceAtLeast(1L)
                val snap = testTransport.telemetry.snapshot()
                if (reply == null) {
                    "连接已取消"
                } else if (snap.hasTtftSample && reply.isNotEmpty()) {
                    "连接成功 (首字 ${snap.lastTtftMs}ms, 总耗时 ${elapsed}ms)"
                } else {
                    "连接成功 (耗时 ${elapsed}ms)"
                }
            } catch (e: ProcessCanceledException) {
                throw e
            } catch (e: CancellationException) {
                throw e
            } catch (t: Throwable) {
                val msg = (t.message ?: t.javaClass.simpleName).replace('\n', ' ').take(72)
                "连接失败: $msg"
            }

            ApplicationManager.getApplication()?.invokeLater(
                {
                    if (rootPanel == null || rootPanel !== expectedPanel) return@invokeLater
                    testConnectionBtn.isEnabled = true
                    actionStatusLabel.text = statusMessage
                },
                modality,
            )
        }
    }
}
