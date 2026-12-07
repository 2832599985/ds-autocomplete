package com.dsautocomplete.settings

import com.dsautocomplete.core.model.CompletionLengthMode
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.ThinkingLevel
import com.dsautocomplete.core.transport.DeepSeekTransport
import com.dsautocomplete.core.transport.RequestChannel
import com.dsautocomplete.core.transport.TransportConfig
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.options.SearchableConfigurable
import com.intellij.openapi.ui.ComboBox
import com.intellij.ui.components.JBCheckBox
import com.intellij.ui.components.JBLabel
import com.intellij.ui.components.JBPasswordField
import com.intellij.ui.components.JBTextField
import com.intellij.util.concurrency.AppExecutorUtil
import com.intellij.util.ui.JBUI
import java.awt.BorderLayout
import java.awt.Component
import java.awt.FlowLayout
import java.awt.GridBagConstraints
import java.awt.GridBagLayout
import java.util.concurrent.atomic.AtomicBoolean
import javax.swing.DefaultComboBoxModel
import javax.swing.DefaultListCellRenderer
import javax.swing.JButton
import javax.swing.JComponent
import javax.swing.JList
import javax.swing.JPanel
import javax.swing.JSpinner
import javax.swing.SpinnerNumberModel
import javax.swing.event.DocumentEvent
import javax.swing.event.DocumentListener

/**
 * Settings UI under Tools -> DS Autocomplete.
 * Uses clean plain-text Swing/GridBagLayout with zero emoji characters.
 */
class DsSettingsConfigurable : SearchableConfigurable {
    private var rootPanel: JPanel? = null

    private val enabledCheck = JBCheckBox("启用行内代码自动补全 (Ghost Text)")
    private val preferIdeLookupCheck = JBCheckBox("原生代码联想弹窗 / Live Template 激活时让出 Tab (优先 IDEA 语法补全)")
    private val multiLineCheck = JBCheckBox("启用多行代码补全")
    private val commentToCodeCheck = JBCheckBox("注释转代码 (在注释下方触发 Chat 生成)")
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
    private val debounceSpinner = JSpinner(SpinnerNumberModel(200, 0, 2000, 20))
    private val timeoutSpinner = JSpinner(SpinnerNumberModel(20000, 1000, 120000, 1000))
    private val chatMaxTokensSpinner = JSpinner(SpinnerNumberModel(0, 0, 32000, 500))
    private val maxPrefixCharsSpinner = JSpinner(SpinnerNumberModel(8000, 1000, 32000, 500))
    private val maxSuffixCharsSpinner = JSpinner(SpinnerNumberModel(4000, 500, 16000, 500))
    private val wholeFileMaxCharsSpinner = JSpinner(SpinnerNumberModel(24000, 4000, 64000, 1000))
    private val disabledLanguagesField = JBTextField()

    private val testConnectionBtn = JButton("测试连接")
    private val actionStatusLabel = JBLabel("")

    private val apiKeyModifiedByUser = AtomicBoolean(false)
    private val suppressedDocEvents = AtomicBoolean(false)
    private var loadedSafeKey: String = ""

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
        addLabeledRow("整文件阈值 (字符):", wholeFileMaxCharsSpinner)
        addLabeledRow("禁用语言 (disabledLanguages):", disabledLanguagesField)

        val testRow = JPanel(FlowLayout(FlowLayout.LEFT, 0, 0)).apply {
            add(testConnectionBtn)
            actionStatusLabel.border = JBUI.Borders.emptyLeft(12)
            add(actionStatusLabel)
        }
        addLabeledRow("连接诊断:", testRow)

        val wrapper = JPanel(BorderLayout())
        wrapper.add(form, BorderLayout.NORTH)
        rootPanel = wrapper
        reset()
        return wrapper
    }

    override fun isModified(): Boolean {
        val state = DsSettingsService.getInstance().state
        val currentModel = currentModelText()
        val currentKey = String(apiKeyField.password).trim()
        val keyChanged = apiKeyModifiedByUser.get() && currentKey != loadedSafeKey
        val selectedThinking = (thinkingCombo.selectedItem as? ThinkingLevel)?.value ?: "fast"
        val selectedLengthMode = (lengthModeCombo.selectedItem as? CompletionLengthMode)?.value ?: "smart"

        return enabledCheck.isSelected != state.enabled ||
            preferIdeLookupCheck.isSelected != state.preferIdeLookupOnTab ||
            multiLineCheck.isSelected != state.multiLine ||
            commentToCodeCheck.isSelected != state.commentToCode ||
            javaPsiContextCheck.isSelected != state.enableJavaPsiContext ||
            replacePartialWordCheck.isSelected != state.replacePartialWord ||
            skipInStringCheck.isSelected != state.skipInString ||
            keyChanged ||
            apiBaseField.text.trim() != state.effectiveApiBase() ||
            currentModel != state.effectiveModel() ||
            selectedLengthMode != CompletionLengthMode.resolve(state.completionLengthMode).value ||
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
        val service = DsSettingsService.getInstance()
        val state = service.state
        state.enabled = enabledCheck.isSelected
        state.preferIdeLookupOnTab = preferIdeLookupCheck.isSelected
        state.multiLine = multiLineCheck.isSelected
        state.commentToCode = commentToCodeCheck.isSelected
        state.enableJavaPsiContext = javaPsiContextCheck.isSelected
        state.replacePartialWord = replacePartialWordCheck.isSelected
        state.skipInString = skipInStringCheck.isSelected

        state.apiBase = apiBaseField.text.trim().ifEmpty { DsConstants.DEFAULT_FIM_URL }
        state.model = currentModelText().ifEmpty { DsConstants.DEFAULT_MODEL }
        state.completionLengthMode = (lengthModeCombo.selectedItem as? CompletionLengthMode)?.value ?: "smart"
        state.chatThinking = (thinkingCombo.selectedItem as? ThinkingLevel)?.value ?: "fast"
        state.maxTokens = (maxTokensSpinner.value as Number).toInt()
        state.temperature = (temperatureSpinner.value as Number).toFloat()
        state.debounceMs = (debounceSpinner.value as Number).toInt()
        state.requestTimeoutMs = (timeoutSpinner.value as Number).toInt()
        state.chatMaxTokens = (chatMaxTokensSpinner.value as Number).toInt()
        state.maxPrefixChars = (maxPrefixCharsSpinner.value as Number).toInt()
        state.maxSuffixChars = (maxSuffixCharsSpinner.value as Number).toInt()
        state.wholeFileMaxChars = (wholeFileMaxCharsSpinner.value as Number).toInt()
        state.disabledLanguages = disabledLanguagesField.text.trim()

        if (apiKeyModifiedByUser.get()) {
            val enteredKey = String(apiKeyField.password).trim()
            DsCredentialStore.saveApiKey(enteredKey)
            loadedSafeKey = enteredKey
            apiKeyModifiedByUser.set(false)
        }

        DsRuntimeService.getInstance().notifyStatusChanged()
    }

    override fun reset() {
        val state = DsSettingsService.getInstance().state
        enabledCheck.isSelected = state.enabled
        preferIdeLookupCheck.isSelected = state.preferIdeLookupOnTab
        multiLineCheck.isSelected = state.multiLine
        commentToCodeCheck.isSelected = state.commentToCode
        javaPsiContextCheck.isSelected = state.enableJavaPsiContext
        replacePartialWordCheck.isSelected = state.replacePartialWord
        skipInStringCheck.isSelected = state.skipInString

        apiBaseField.text = state.effectiveApiBase()
        populateModelCombo(state.effectiveModel())
        lengthModeCombo.selectedItem = CompletionLengthMode.resolve(state.completionLengthMode)
        thinkingCombo.selectedItem = state.effectiveThinkingLevel()

        maxTokensSpinner.value = state.maxTokens.coerceIn(16, 4096)
        temperatureSpinner.value = state.temperature.toDouble().coerceIn(0.0, 2.0)
        debounceSpinner.value = state.debounceMs.coerceIn(0, 2000)
        timeoutSpinner.value = state.requestTimeoutMs.coerceIn(1000, 120000)
        chatMaxTokensSpinner.value = state.chatMaxTokens.coerceIn(0, 32000)
        maxPrefixCharsSpinner.value = state.maxPrefixChars.coerceIn(1000, 32000)
        maxSuffixCharsSpinner.value = state.maxSuffixChars.coerceIn(500, 16000)
        wholeFileMaxCharsSpinner.value = state.wholeFileMaxChars.coerceIn(4000, 64000)
        disabledLanguagesField.text = state.disabledLanguages ?: ""

        setPasswordTextSilently(DsCredentialStore.getCachedSafeKey() ?: state.apiKeyFallback ?: "")
        apiKeyModifiedByUser.set(false)
        actionStatusLabel.text = ""

        if (!DsCredentialStore.isSafeLoaded()) {
            DsCredentialStore.warmUpAsync {
                val safeVal = DsCredentialStore.getCachedSafeKey().orEmpty()
                ApplicationManager.getApplication()?.invokeLater {
                    if (!apiKeyModifiedByUser.get() && rootPanel != null) {
                        setPasswordTextSilently(safeVal)
                    }
                }
            }
        }
    }

    override fun disposeUIResources() {
        rootPanel = null
    }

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

    private fun populateModelCombo(selectedModel: String) {
        val ids = linkedSetOf<String>()
        for (opt in DsConstants.availableModels) {
            ids.add(opt.value)
        }
        for (remote in DsRuntimeService.getInstance().remoteModels) {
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
        return DsCredentialStore.resolveApiKey(DsSettingsService.getInstance().state.apiKeyFallback)
    }

    private fun runFetchModels() {
        val apiBase = apiBaseField.text.trim().ifEmpty { DsConstants.DEFAULT_FIM_URL }
        fetchModelsBtn.isEnabled = false
        actionStatusLabel.text = "正在从 /v1/models 拉取可用模型..."

        AppExecutorUtil.getAppExecutorService().execute {
            val apiKey = resolveEffectiveUiApiKey()
            val runtime = DsRuntimeService.getInstance()
            val fetched = runtime.transport.fetchRemoteModels(apiBase, apiKey)
            ApplicationManager.getApplication()?.invokeLater {
                fetchModelsBtn.isEnabled = true
                if (fetched.isEmpty()) {
                    actionStatusLabel.text = "未拉取到模型，请检查 API Base 与 API Key"
                } else {
                    runtime.remoteModels.clear()
                    runtime.remoteModels.addAll(fetched)
                    val cur = currentModelText().ifEmpty { DsConstants.DEFAULT_MODEL }
                    populateModelCombo(cur)
                    actionStatusLabel.text = "已拉取 ${fetched.size} 个可用模型"
                }
            }
        }
    }

    private fun runTestConnection() {
        val apiBase = apiBaseField.text.trim().ifEmpty { DsConstants.DEFAULT_FIM_URL }
        val model = currentModelText().ifEmpty { DsConstants.DEFAULT_MODEL }
        val timeoutMs = (timeoutSpinner.value as Number).toInt().coerceIn(2000, 30000)

        testConnectionBtn.isEnabled = false
        actionStatusLabel.text = "正在测试连接..."

        AppExecutorUtil.getAppExecutorService().execute {
            val apiKey = resolveEffectiveUiApiKey()
            if (apiKey.isEmpty()) {
                ApplicationManager.getApplication()?.invokeLater {
                    testConnectionBtn.isEnabled = true
                    actionStatusLabel.text = "测试失败: 未配置 API Key"
                }
                return@execute
            }

            val startMs = System.currentTimeMillis()
            val testTransport = DeepSeekTransport()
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
                val ttft = testTransport.telemetry.snapshot().lastTtftMs
                if (reply == null) {
                    "连接已取消"
                } else if (ttft > 0L) {
                    "连接成功 (首字 ${ttft}ms, 总耗时 ${elapsed}ms)"
                } else {
                    "连接成功 (耗时 ${elapsed}ms)"
                }
            } catch (t: Throwable) {
                val msg = (t.message ?: t.javaClass.simpleName).replace('\n', ' ').take(72)
                "连接失败: $msg"
            }

            ApplicationManager.getApplication()?.invokeLater {
                testConnectionBtn.isEnabled = true
                actionStatusLabel.text = statusMessage
            }
        }
    }
}
