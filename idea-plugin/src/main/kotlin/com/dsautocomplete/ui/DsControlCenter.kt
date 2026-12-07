package com.dsautocomplete.ui

import com.dsautocomplete.core.model.CompletionLengthMode
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.ThinkingLevel
import com.dsautocomplete.settings.DsCredentialStore
import com.dsautocomplete.settings.DsEditorSupport
import com.dsautocomplete.settings.DsRuntimeService
import com.dsautocomplete.settings.DsSettingsConfigurable
import com.dsautocomplete.settings.DsSettingsService
import com.intellij.notification.NotificationType
import com.intellij.openapi.actionSystem.DataContext
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.options.ShowSettingsUtil
import com.intellij.openapi.progress.ProgressIndicator
import com.intellij.openapi.progress.Task
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.Messages
import com.intellij.openapi.ui.popup.JBPopupFactory
import com.intellij.openapi.ui.popup.ListPopup
import com.intellij.openapi.ui.popup.ListSeparator
import com.intellij.openapi.ui.popup.PopupStep
import com.intellij.openapi.ui.popup.util.BaseListPopupStep
import com.intellij.ui.awt.RelativePoint
import java.awt.Component
import java.awt.Point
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
        val popup = createControlCenterPopup(project)
        when {
            editor != null -> popup.showInBestPositionFor(editor)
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

    fun createControlCenterPopup(project: Project?): ListPopup {
        val settings = DsSettingsService.getInstance().state
        val runtime = DsRuntimeService.getInstance()
        val curLengthMode = settings.effectiveCompletionLengthMode()
        val curThink = settings.effectiveThinkingLevel()
        val curModel = settings.effectiveModel()

        val items = mutableListOf<ControlItem>()

        items.add(
            ControlItem(
                text = if (settings.enabled) "暂停自动补全" else "恢复自动补全",
                action = { toggleEnabled(project) },
            ),
        )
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
                val cleanName = sanitizePlainText(m.displayName).ifEmpty { m.id }
                val isCur = m.id == curModel || curModel.endsWith("/${m.id}")
                if (isCur) matchedCurrent = true
                val meta = listOfNotNull(
                    cleanName.takeIf { it != m.id }?.let { m.id },
                    m.ownedBy.takeIf { it.isNotBlank() },
                ).joinToString(" · ")
                val suffix = if (meta.isNotEmpty()) " - $meta" else ""
                val tag = if (isCur) " [当前]" else ""
                modelChoices.add(m.id to "$cleanName$tag$suffix")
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

    fun toggleEnabled(project: Project?) {
        val state = DsSettingsService.getInstance().state
        val next = !state.enabled
        state.enabled = next
        DsRuntimeService.getInstance().notifyStatusChanged()
        DsEditorSupport.notify(
            project,
            if (next) "行内代码自动补全已恢复" else "行内代码自动补全已暂停（保留 AI 修改与生成注释）",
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
        DsRuntimeService.getInstance().notifyStatusChanged()
        DsEditorSupport.notify(project, "补全长度策略已切换为: ${mode.label}")
    }

    fun applyThinkingLevel(project: Project?, level: ThinkingLevel) {
        DsSettingsService.getInstance().state.chatThinking = level.value
        DsRuntimeService.getInstance().notifyStatusChanged()
        DsEditorSupport.notify(project, "思考强度已切换为: ${level.label}")
    }

    fun applyModelSelection(project: Project?, modelValue: String, displayHint: String = modelValue) {
        val trimmed = modelValue.trim()
        if (trimmed.isEmpty()) return
        DsSettingsService.getInstance().state.model = trimmed
        DsRuntimeService.getInstance().notifyStatusChanged()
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
        DsCredentialStore.saveApiKey(entered)
        if (entered.trim().isEmpty()) {
            DsSettingsService.getInstance().state.apiKeyFallback = ""
        }
        DsRuntimeService.getInstance().notifyStatusChanged()
        val msg = if (entered.trim().isEmpty()) {
            "已清除保存的 API Key"
        } else {
            "API Key 已保存至 JetBrains 安全凭据存储"
        }
        DsEditorSupport.notify(project, msg)
    }

    fun showStatsDialog(project: Project?) {
        val state = DsSettingsService.getInstance().state
        val summary = DsRuntimeService.getInstance().telemetry.formatStatsSummary(
            model = state.effectiveModel(),
            thinking = state.effectiveThinkingLevel(),
        )
        Messages.showInfoMessage(project, sanitizePlainText(summary), "DS Autocomplete 运行统计")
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
                    val pickItems = fetched.map { info ->
                        val cleanName = sanitizePlainText(info.displayName).ifEmpty { info.id }
                        val isCur = info.id == curModel || curModel.endsWith("/${info.id}")
                        val meta = listOfNotNull(
                            cleanName.takeIf { it != info.id }?.let { info.id },
                            info.ownedBy.takeIf { it.isNotBlank() },
                        ).joinToString(" · ")
                        val tag = if (isCur) " [当前]" else ""
                        val suffix = if (meta.isNotEmpty()) " - $meta" else ""
                        RemoteModelPickItem(info.id, "$cleanName$tag$suffix")
                    }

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
