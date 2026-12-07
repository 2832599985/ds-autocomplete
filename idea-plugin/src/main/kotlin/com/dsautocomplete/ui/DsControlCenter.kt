package com.dsautocomplete.ui

import com.dsautocomplete.core.model.CompletionLengthMode
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.SuggestInCommentsMode
import com.dsautocomplete.core.model.ThinkingLevel
import com.dsautocomplete.core.transport.RemoteModelInfo
import com.dsautocomplete.settings.DsCredentialStore
import com.dsautocomplete.settings.DsEditorSupport
import com.dsautocomplete.settings.DsRuntimeService
import com.dsautocomplete.settings.DsSettingsConfigurable
import com.dsautocomplete.settings.DsSettingsService
import com.intellij.notification.NotificationType
import com.intellij.openapi.actionSystem.DataContext
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.ide.CopyPasteManager
import com.intellij.openapi.options.ShowSettingsUtil
import com.intellij.openapi.progress.ProgressIndicator
import com.intellij.openapi.progress.Task
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.DialogWrapper
import com.intellij.openapi.ui.Messages
import com.intellij.openapi.ui.popup.JBPopupFactory
import com.intellij.openapi.ui.popup.ListPopup
import com.intellij.openapi.ui.popup.ListSeparator
import com.intellij.openapi.ui.popup.PopupStep
import com.intellij.openapi.ui.popup.util.BaseListPopupStep
import com.intellij.psi.PsiDocumentManager
import com.intellij.ui.awt.RelativePoint
import com.intellij.ui.components.JBScrollPane
import com.intellij.ui.components.JBTextArea
import com.intellij.util.ui.JBUI
import com.intellij.util.ui.UIUtil
import java.awt.Component
import java.awt.Dimension
import java.awt.Font
import java.awt.Point
import java.awt.event.ActionEvent
import javax.swing.AbstractAction
import javax.swing.Action
import javax.swing.Icon
import javax.swing.JComponent

/**
 * Shared Control Center popup and status-bar/action operations for DS Autocomplete.
 * All labels, descriptions, and notifications are plain text with zero emoji characters.
 */
object DsControlCenter {
    private val RE_EMOJI_FILTER = Regex("[\\x{1F300}-\\x{1FAFF}\\x{2600}-\\x{27BF}]")

    private data class ControlItem(
        val text: String,
        val separatorTitle: String? = null,
        val action: () -> Unit,
    )

    private data class SnoozePickItem(
        val minutes: Int,
        val label: String,
    )

    private data class RemoteModelPickItem(
        val id: String,
        val label: String,
    )

    fun sanitizePlainText(raw: String): String =
        RE_EMOJI_FILTER.replace(raw, "").trim()

    fun formatShortModelLabel(modelValue: String): String {
        val trimmed = modelValue.trim()
        if (trimmed.isEmpty()) return "V4.1 Flash"
        val builtin = DsConstants.availableModels.firstOrNull {
            it.value == trimmed || trimmed.endsWith("/${it.value}")
        }
        if (builtin != null) {
            return builtin.label.removePrefix("DeepSeek ").trim()
        }
        val tail = trimmed.substringAfterLast('/')
        return sanitizePlainText(tail.ifEmpty { trimmed })
    }

    fun showPopup(
        project: Project?,
        dataContext: DataContext? = null,
        editor: Editor? = null,
        component: Component? = null,
    ) {
        val popup = createControlCenterPopup(project, editor)
        showPopupAtBestLocation(popup, project, dataContext, editor, component)
    }

    private fun showPopupAtBestLocation(
        popup: ListPopup,
        project: Project?,
        dataContext: DataContext? = null,
        editor: Editor? = null,
        component: Component? = null,
    ) {
        when {
            editor != null && !editor.isDisposed -> popup.showInBestPositionFor(editor)
            dataContext != null -> popup.showInBestPositionFor(dataContext)
            component is JComponent -> {
                val prefHeight = popup.content.preferredSize.height.coerceAtLeast(240)
                popup.show(RelativePoint(component, Point(0, -prefHeight)))
                popup.moveToFitScreen()
            }
            project != null -> popup.showCenteredInCurrentWindow(project)
            else -> popup.showInFocusCenter()
        }
    }

    fun createControlCenterPopup(project: Project?, explicitEditor: Editor? = null): ListPopup {
        val settings = DsSettingsService.getInstance().state
        val runtime = DsRuntimeService.getInstance()
        val curLengthMode = settings.effectiveCompletionLengthMode()
        val curThink = settings.effectiveThinkingLevel()
        val curModel = settings.effectiveModel()
        val curSuggestInComments = settings.effectiveSuggestInCommentsMode()
        val snoozeRemMs = runtime.snoozeRemainingMs()
        val activeLang = resolveActiveLanguageId(project, explicitEditor)
        val activeLangDisabled = activeLang.isNotEmpty() && settings.isLanguageDisabled(activeLang)

        val items = mutableListOf<ControlItem>()

        items.add(
            ControlItem(
                text = if (settings.enabled) "暂停自动补全" else "恢复自动补全",
                action = { toggleEnabled(project) },
            ),
        )
        items.add(
            ControlItem(
                text = if (snoozeRemMs > 0L) {
                    val mins = ((snoozeRemMs + 59_999L) / 60_000L).coerceAtLeast(1L)
                    "取消限时静音 (剩余约 ${mins} 分钟)"
                } else {
                    "限时静音自动补全 (Snooze: 1m / 5m / 15m / 30m / 1h / 3h)..."
                },
                action = {
                    if (snoozeRemMs > 0L) {
                        applySnoozeMinutes(project, 0)
                    } else {
                        showSnoozePopup(project, editor = explicitEditor)
                    }
                },
            ),
        )
        if (activeLang.isNotEmpty()) {
            items.add(
                ControlItem(
                    text = if (activeLangDisabled) {
                        "启用当前语言 ($activeLang) 自动补全"
                    } else {
                        "禁用当前语言 ($activeLang) 自动补全"
                    },
                    action = { toggleCurrentLanguage(project, explicitEditor) },
                ),
            )
        }
        items.add(
            ControlItem(
                text = if (settings.preferIdeLookupOnTab) {
                    "Tab 优先级: 让出给 IDEA 语法联想 [当前]"
                } else {
                    "Tab 优先级: 优先采纳 AI 补全 [当前]"
                },
                action = { togglePreferIdeLookupOnTab(project) },
            ),
        )

        // Quick Cursor-parity feature toggles
        items.add(
            ControlItem(
                text = "写注释时策略: ${curSuggestInComments.label}",
                separatorTitle = "Cursor Tab 细节策略",
                action = { cycleSuggestInComments(project) },
            ),
        )
        items.add(
            ControlItem(
                text = "自动编辑预测 & Tab-to-Jump: ${if (settings.cursorPrediction) "已开启" else "已关闭"}",
                action = { toggleCursorPrediction(project) },
            ),
        )
        items.add(
            ControlItem(
                text = "Tab-to-Import 自动导包: ${if (settings.autoImport) "已开启" else "已关闭"}",
                action = { toggleAutoImport(project) },
            ),
        )
        items.add(
            ControlItem(
                text = "幽灵文语法高亮渲染: ${if (settings.syntaxHighlightGhostText) "已开启" else "已关闭"}",
                action = { toggleSyntaxHighlightGhostText(project) },
            ),
        )
        items.add(
            ControlItem(
                text = "过滤纯空白补全建议: ${if (settings.filterWhitespaceOnly) "已开启" else "已关闭"}",
                action = { toggleFilterWhitespaceOnly(project) },
            ),
        )
        items.add(
            ControlItem(
                text = "本地补全缓存: ${if (settings.cacheEnabled) "已开启" else "已关闭"}",
                action = { toggleCacheEnabled(project) },
            ),
        )

        CompletionLengthMode.entries.forEachIndexed { idx, mode ->
            val tag = if (mode == curLengthMode) " [当前]" else ""
            items.add(
                ControlItem(
                    text = "${mode.label}$tag - ${mode.description}",
                    separatorTitle = if (idx == 0) "补全长度" else null,
                    action = { applyCompletionLengthMode(project, mode) },
                ),
            )
        }

        ThinkingLevel.entries.forEachIndexed { idx, level ->
            val tag = if (level == curThink) " [当前]" else ""
            items.add(
                ControlItem(
                    text = "${level.label}$tag - ${level.description}",
                    separatorTitle = if (idx == 0) "思考强度" else null,
                    action = { applyThinkingLevel(project, level) },
                ),
            )
        }

        val remote = runtime.getRemoteModelsForBase(settings.effectiveApiBase())
        val modelChoices = mutableListOf<Pair<String, String>>()
        var matchedCurrent = false
        if (remote.isNotEmpty()) {
            for (m in remote) {
                val item = formatRemoteModelOption(m, curModel)
                if (m.id == curModel || curModel.endsWith("/${m.id}")) {
                    matchedCurrent = true
                }
                modelChoices.add(item.id to item.label)
            }
        } else {
            for (m in DsConstants.availableModels) {
                val isCur = m.value == curModel || curModel.endsWith("/${m.value}")
                if (isCur) matchedCurrent = true
                val tag = if (isCur) " [当前]" else ""
                modelChoices.add(m.value to "${m.label}$tag - ${m.description}")
            }
        }

        if (curModel.isNotBlank() && !matchedCurrent) {
            val cleanCur = sanitizePlainText(curModel)
            modelChoices.add(0, curModel to "$cleanCur [当前] - 自定义模型")
        }

        modelChoices.forEachIndexed { idx, (value, display) ->
            items.add(
                ControlItem(
                    text = display,
                    separatorTitle = if (idx == 0) "切换模型" else null,
                    action = { applyModelSelection(project, value, display) },
                ),
            )
        }

        val tools = listOf(
            "从 /v1/models 拉取模型列表" to { fetchModelsInteractive(project) },
            "设置 API Key (安全存储)" to { promptSetApiKey(project) },
            "查看运行统计与延迟" to { showStatsDialog(project) },
            "查看实时诊断与跳过原因" to { showDiagnosticsDialog(project) },
            "打开插件设置" to { openSettings(project) },
        )
        tools.forEachIndexed { idx, (label, handler) ->
            items.add(
                ControlItem(
                    text = label,
                    separatorTitle = if (idx == 0) "工具与配置" else null,
                    action = handler,
                ),
            )
        }

        val step = object : BaseListPopupStep<ControlItem>("DS Autocomplete 控制中心", items) {
            override fun getTextFor(value: ControlItem): String = value.text
            override fun getIconFor(value: ControlItem): Icon? = null
            override fun getSeparatorAbove(value: ControlItem): ListSeparator? =
                value.separatorTitle?.let { ListSeparator(it) }
            override fun isSpeedSearchEnabled(): Boolean = true
            override fun onChosen(selectedValue: ControlItem, finalChoice: Boolean): PopupStep<*>? {
                return doFinalStep {
                    selectedValue.action()
                }
            }
        }

        return JBPopupFactory.getInstance().createListPopup(step)
    }

    fun showSnoozePopup(
        project: Project?,
        dataContext: DataContext? = null,
        editor: Editor? = null,
    ) {
        val runtime = DsRuntimeService.getInstance()
        val remMs = runtime.snoozeRemainingMs()
        val options = mutableListOf<SnoozePickItem>()
        if (remMs > 0L) {
            val mins = ((remMs + 59_999L) / 60_000L).coerceAtLeast(1L)
            options.add(SnoozePickItem(0, "立即取消静音并恢复自动补全 (剩余约 ${mins} 分钟)"))
        }
        options.addAll(
            listOf(
                SnoozePickItem(1, "静音 1 分钟 (1m) - 短暂手写思考，到期自动恢复"),
                SnoozePickItem(5, "静音 5 分钟 (5m) - 5 分钟后自动恢复"),
                SnoozePickItem(15, "静音 15 分钟 (15m) - 录屏 / 演示常用档位"),
                SnoozePickItem(30, "静音 30 分钟 (30m) - 结对编程常用档位"),
                SnoozePickItem(60, "静音 1 小时 (1h) - 深度手写编码"),
                SnoozePickItem(180, "静音 3 小时 (3h) - 长时段静音"),
            ),
        )
        val step = object : BaseListPopupStep<SnoozePickItem>("选择限时静音时长 (Snooze)", options) {
            override fun getTextFor(value: SnoozePickItem): String = value.label
            override fun getIconFor(value: SnoozePickItem): Icon? = null
            override fun onChosen(selectedValue: SnoozePickItem, finalChoice: Boolean): PopupStep<*>? {
                return doFinalStep {
                    applySnoozeMinutes(project, selectedValue.minutes)
                }
            }
        }
        val popup = JBPopupFactory.getInstance().createListPopup(step)
        showPopupAtBestLocation(popup, project, dataContext, editor)
    }

    fun applySnoozeMinutes(project: Project?, minutes: Int) {
        val runtime = DsRuntimeService.getInstance()
        if (minutes <= 0) {
            runtime.setSnooze(0L)
            DsEditorSupport.notify(project, "已取消限时静音并恢复自动补全")
        } else {
            runtime.setSnooze(minutes * 60_000L)
            DsEditorSupport.notify(project, "行内代码自动补全已限时静音 $minutes 分钟（到期自动恢复）")
        }
    }

    fun toggleCurrentLanguage(project: Project?, explicitEditor: Editor? = null) {
        val lang = resolveActiveLanguageId(project, explicitEditor)
        if (lang.isEmpty()) {
            DsEditorSupport.notify(project, "当前无活动代码编辑器，无法切换语言开关")
            return
        }
        val state = DsSettingsService.getInstance().state
        val nowDisabled = state.toggleLanguageDisabled(lang)
        val runtime = DsRuntimeService.getInstance()
        runtime.clearActiveSuggestions()
        runtime.notifyStatusChanged()
        DsEditorSupport.notify(
            project,
            if (nowDisabled) "已对当前语言 ($lang) 禁用自动补全" else "已对当前语言 ($lang) 重新启用自动补全",
        )
    }

    private fun resolveActiveLanguageId(project: Project?, explicitEditor: Editor?): String {
        val editor = explicitEditor?.takeIf { !it.isDisposed }
            ?: project?.takeIf { !it.isDisposed }?.let {
                try {
                    FileEditorManager.getInstance(it).selectedTextEditor
                } catch (_: Throwable) {
                    null
                }
            }?.takeIf { !it.isDisposed }
            ?: return ""
        val vf = DsEditorSupport.resolveFile(editor)
        val psiFile = project?.takeIf { !it.isDisposed }?.let { proj ->
            try {
                PsiDocumentManager.getInstance(proj).getCachedPsiFile(editor.document)
            } catch (_: Throwable) {
                null
            }
        }
        return DsEditorSupport.resolveLanguageId(psiFile, vf)
    }

    private fun cycleSuggestInComments(project: Project?) {
        val state = DsSettingsService.getInstance().state
        val entries = SuggestInCommentsMode.entries
        val cur = state.effectiveSuggestInCommentsMode()
        val next = entries[(entries.indexOf(cur) + 1) % entries.size]
        state.suggestInComments = next.value
        val runtime = DsRuntimeService.getInstance()
        runtime.clearActiveSuggestions()
        runtime.notifyStatusChanged()
        DsEditorSupport.notify(project, "写注释时策略已切换为: ${next.label}")
    }

    private fun toggleCursorPrediction(project: Project?) {
        val state = DsSettingsService.getInstance().state
        state.cursorPrediction = !state.cursorPrediction
        val runtime = DsRuntimeService.getInstance()
        runtime.clearActiveSuggestions()
        runtime.notifyStatusChanged()
        DsEditorSupport.notify(
            project,
            "自动编辑预测 & Tab-to-Jump: ${if (state.cursorPrediction) "已开启" else "已关闭"}",
        )
    }

    private fun toggleAutoImport(project: Project?) {
        val state = DsSettingsService.getInstance().state
        state.autoImport = !state.autoImport
        DsRuntimeService.getInstance().notifyStatusChanged()
        DsEditorSupport.notify(
            project,
            "Tab-to-Import 自动导包: ${if (state.autoImport) "已开启" else "已关闭"}",
        )
    }

    private fun toggleSyntaxHighlightGhostText(project: Project?) {
        val state = DsSettingsService.getInstance().state
        state.syntaxHighlightGhostText = !state.syntaxHighlightGhostText
        DsRuntimeService.getInstance().notifyStatusChanged()
        DsEditorSupport.notify(
            project,
            "幽灵文语法高亮渲染: ${if (state.syntaxHighlightGhostText) "已开启" else "已关闭"}",
        )
    }

    private fun toggleFilterWhitespaceOnly(project: Project?) {
        val state = DsSettingsService.getInstance().state
        state.filterWhitespaceOnly = !state.filterWhitespaceOnly
        DsRuntimeService.getInstance().notifyStatusChanged()
        DsEditorSupport.notify(
            project,
            "过滤纯空白补全建议: ${if (state.filterWhitespaceOnly) "已开启" else "已关闭"}",
        )
    }

    private fun toggleCacheEnabled(project: Project?) {
        val state = DsSettingsService.getInstance().state
        state.cacheEnabled = !state.cacheEnabled
        val runtime = DsRuntimeService.getInstance()
        if (!state.cacheEnabled) {
            runtime.cache.clear()
            runtime.negativeCache.clear()
            runtime.clearActiveSuggestions()
        }
        runtime.notifyStatusChanged()
        DsEditorSupport.notify(
            project,
            "本地补全缓存: ${if (state.cacheEnabled) "已开启" else "已关闭"}",
        )
    }

    private fun formatRemoteModelOption(info: RemoteModelInfo, currentModel: String): RemoteModelPickItem {
        val cleanName = sanitizePlainText(info.displayName).ifEmpty { info.id }
        val isCur = info.id == currentModel || currentModel.endsWith("/${info.id}")
        val meta = listOfNotNull(
            cleanName.takeIf { it != info.id }?.let { info.id },
            info.ownedBy.takeIf { it.isNotBlank() },
        ).joinToString(" · ")
        val tag = if (isCur) " [当前]" else ""
        val suffix = if (meta.isNotEmpty()) " - $meta" else ""
        return RemoteModelPickItem(info.id, "$cleanName$tag$suffix")
    }

    fun toggleEnabled(project: Project?) {
        val state = DsSettingsService.getInstance().state
        val next = !state.enabled
        state.enabled = next
        val runtime = DsRuntimeService.getInstance()
        runtime.clearActiveSuggestions()
        runtime.notifyStatusChanged()
        DsEditorSupport.notify(
            project,
            if (next) "行内代码自动补全已恢复" else "行内代码自动补全已暂停（保留 AI 修改、注释与编辑预测）",
        )
    }

    fun togglePreferIdeLookupOnTab(project: Project?) {
        val state = DsSettingsService.getInstance().state
        val next = !state.preferIdeLookupOnTab
        state.preferIdeLookupOnTab = next
        DsRuntimeService.getInstance().notifyStatusChanged()
        DsEditorSupport.notify(
            project,
            if (next) {
                "Tab 优先级已切换: 代码联想弹窗 / Live Template 激活时让出给 IDEA"
            } else {
                "Tab 优先级已切换: 优先采纳 AI 行内补全"
            },
        )
    }

    fun applyCompletionLengthMode(project: Project?, mode: CompletionLengthMode) {
        val state = DsSettingsService.getInstance().state
        state.completionLengthMode = mode.value
        if (!state.multiLine && mode != CompletionLengthMode.LINE) {
            state.multiLine = true
        }
        val runtime = DsRuntimeService.getInstance()
        runtime.clearActiveSuggestions()
        runtime.notifyStatusChanged()
        DsEditorSupport.notify(project, "补全长度策略已切换为: ${mode.label}")
    }

    fun applyThinkingLevel(project: Project?, level: ThinkingLevel) {
        DsSettingsService.getInstance().state.chatThinking = level.value
        val runtime = DsRuntimeService.getInstance()
        runtime.clearActiveSuggestions()
        runtime.notifyStatusChanged()
        DsEditorSupport.notify(project, "思考强度已切换为: ${level.label}")
    }

    fun applyModelSelection(project: Project?, modelValue: String, displayHint: String = modelValue) {
        val trimmed = modelValue.trim()
        if (trimmed.isEmpty()) return
        DsSettingsService.getInstance().state.model = trimmed
        val runtime = DsRuntimeService.getInstance()
        runtime.clearActiveSuggestions()
        runtime.notifyStatusChanged()
        val cleanHint = sanitizePlainText(displayHint).substringBefore(" [当前]").substringBefore(" - ").trim()
        DsEditorSupport.notify(project, "补全模型已切换为: ${cleanHint.ifEmpty { trimmed }}")
    }

    fun promptSetApiKey(project: Project?) {
        val entered = Messages.showPasswordDialog(
            project,
            "请输入 DeepSeek API Key (将加密存入 JetBrains PasswordSafe，留空确定可清除):",
            "设置 DeepSeek API Key",
            null,
        ) ?: return
        val trimmed = entered.trim()
        DsCredentialStore.saveApiKey(trimmed)
        val state = DsSettingsService.getInstance().state
        val runtime = DsRuntimeService.getInstance()
        if (trimmed.isEmpty()) {
            state.apiKeyFallback = ""
        } else {
            runtime.warmUpTransportAsync(state.effectiveApiBase(), trimmed)
        }
        runtime.notifyStatusChanged()
        val msg = if (trimmed.isEmpty()) {
            "已清除保存的 API Key"
        } else {
            "API Key 已保存至 JetBrains 安全凭据存储"
        }
        DsEditorSupport.notify(project, msg)
    }

    fun showStatsDialog(project: Project?) {
        val state = DsSettingsService.getInstance().state
        val runtime = DsRuntimeService.getInstance()
        val circuit = runtime.transport.getCircuitStatus(state.effectiveApiBase())
        val circuitLine = when (circuit.state) {
            com.dsautocomplete.core.transport.CircuitState.OPEN ->
                "\n链路状态: OPEN (剩余冷却 ${((circuit.remainingCooldownMs + 999L) / 1000L).coerceAtLeast(1L)}s)"
            com.dsautocomplete.core.transport.CircuitState.HALF_OPEN ->
                "\n链路状态: HALF_OPEN (探测中)"
            com.dsautocomplete.core.transport.CircuitState.CLOSED ->
                "\n链路状态: CLOSED"
        }
        val summary = runtime.telemetry.formatStatsSummary(
            model = state.effectiveModel(),
            thinking = state.effectiveThinkingLevel(),
        ) + circuitLine
        Messages.showInfoMessage(project, sanitizePlainText(summary), "DS Autocomplete 运行统计")
    }

    fun buildDiagnosticsReportText(): String {
        val state = DsSettingsService.getInstance().state
        val runtime = DsRuntimeService.getInstance()
        val rawReport = runtime.telemetry.formatDiagnosticsReport(
            model = state.effectiveModel(),
            thinking = state.effectiveThinkingLevel(),
            apiBase = state.effectiveApiBase(),
            circuitEndpoints = runtime.transport.getCircuitDiagnosticSnapshots(),
            negativeCacheSize = runtime.negativeCache.size(),
        )
        return sanitizePlainText(rawReport)
    }

    fun showDiagnosticsDialog(project: Project?) {
        val dialog = DsDiagnosticsDialog(project)
        dialog.show()
    }

    private class DsDiagnosticsDialog(
        private val project: Project?,
    ) : DialogWrapper(project, true) {
        private val reportArea = JBTextArea().apply {
            isEditable = false
            lineWrap = false
            font = UIUtil.getFontWithFallback(Font(Font.MONOSPACED, Font.PLAIN, JBUI.scale(12)))
            text = buildDiagnosticsReportText()
            caretPosition = 0
        }

        init {
            title = "DS Autocomplete 实时诊断与跳过原因"
            setOKButtonText("关闭")
            init()
        }

        override fun createCenterPanel(): JComponent {
            return JBScrollPane(reportArea).apply {
                preferredSize = Dimension(760, 440)
            }
        }

        override fun createActions(): Array<Action> = arrayOf(okAction)

        override fun createLeftSideActions(): Array<Action> {
            val copyAction = object : AbstractAction("复制报告") {
                override fun actionPerformed(e: ActionEvent?) {
                    try {
                        CopyPasteManager.copyTextToClipboard(reportArea.text)
                    } catch (_: Throwable) {
                    }
                    DsEditorSupport.notify(project, "已复制实时诊断报告到剪贴板")
                }
            }
            val resetAction = object : AbstractAction("重置统计") {
                override fun actionPerformed(e: ActionEvent?) {
                    val runtime = DsRuntimeService.getInstance()
                    runtime.telemetry.reset()
                    runtime.negativeCache.clear()
                    runtime.notifyStatusChanged()
                    reportArea.text = buildDiagnosticsReportText()
                    reportArea.caretPosition = 0
                    DsEditorSupport.notify(project, "已重置 DS Autocomplete 运行统计与诊断事件")
                }
            }
            return arrayOf(copyAction, resetAction)
        }
    }

    fun openSettings(project: Project?) {
        ShowSettingsUtil.getInstance().showSettingsDialog(project, DsSettingsConfigurable::class.java)
    }

    fun fetchModelsInteractive(project: Project?) {
        val state = DsSettingsService.getInstance().state
        val apiBase = state.effectiveApiBase()
        val runtime = DsRuntimeService.getInstance()

        object : Task.Backgroundable(project, "DS: 正在从 /v1/models 拉取可用模型...", false) {
            override fun run(indicator: ProgressIndicator) {
                indicator.isIndeterminate = true
                val apiKey = DsCredentialStore.resolveApiKey(state.apiKeyFallback)
                val fetched = runtime.transport.fetchRemoteModels(apiBase, apiKey)
                ApplicationManager.getApplication()?.invokeLater {
                    if (project != null && project.isDisposed) return@invokeLater
                    if (fetched.isEmpty()) {
                        DsEditorSupport.notify(
                            project,
                            "未从 $apiBase 拉取到可用模型，请检查 API Base 或 API Key 配置。",
                            NotificationType.WARNING,
                        )
                        return@invokeLater
                    }

                    runtime.setRemoteModels(apiBase, fetched)
                    runtime.notifyStatusChanged()

                    val curModel = state.effectiveModel()
                    val pickItems = fetched.map { formatRemoteModelOption(it, curModel) }

                    val step = object : BaseListPopupStep<RemoteModelPickItem>(
                        "选择模型 (${pickItems.size} 个可用)",
                        pickItems,
                    ) {
                        override fun getTextFor(value: RemoteModelPickItem): String = value.label
                        override fun getIconFor(value: RemoteModelPickItem): Icon? = null
                        override fun isSpeedSearchEnabled(): Boolean = true
                        override fun onChosen(selectedValue: RemoteModelPickItem, finalChoice: Boolean): PopupStep<*>? {
                            return doFinalStep {
                                applyModelSelection(project, selectedValue.id, selectedValue.label)
                            }
                        }
                    }

                    val popup = JBPopupFactory.getInstance().createListPopup(step)
                    if (project != null) {
                        popup.showCenteredInCurrentWindow(project)
                    } else {
                        popup.showInFocusCenter()
                    }
                }
            }
        }.queue()
    }
}
