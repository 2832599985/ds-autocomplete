package com.dsautocomplete.ui

import com.dsautocomplete.core.model.CompletionLengthMode
import com.dsautocomplete.core.telemetry.TelemetrySnapshot
import com.dsautocomplete.core.transport.CircuitState
import com.dsautocomplete.core.transport.CircuitStatus
import com.dsautocomplete.settings.DsEditorSupport
import com.dsautocomplete.settings.DsRuntimeService
import com.dsautocomplete.settings.DsSettingsService
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.progress.ProcessCanceledException
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Computable
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.wm.StatusBar
import com.intellij.openapi.wm.StatusBarWidget
import com.intellij.openapi.wm.StatusBarWidgetFactory
import com.intellij.psi.PsiDocumentManager
import com.intellij.util.Consumer
import java.awt.Component
import java.awt.event.MouseEvent
import java.util.concurrent.CancellationException

/**
 * Status bar widget factory displaying active model, thinking tier, and pause/disabled state.
 * Clicking the widget opens the DS Autocomplete Control Center popup. Zero emojis/icons.
 */
class DsStatusBarWidgetFactory : StatusBarWidgetFactory {
    override fun getId(): String = DsRuntimeService.STATUS_BAR_WIDGET_ID

    override fun getDisplayName(): String = "DS Autocomplete"

    override fun isAvailable(project: Project): Boolean = true

    override fun createWidget(project: Project): StatusBarWidget = DsStatusBarWidget(project)

    override fun disposeWidget(widget: StatusBarWidget) {
        Disposer.dispose(widget)
    }

    override fun canBeEnabledOn(statusBar: StatusBar): Boolean = true

    override fun isEnabledByDefault(): Boolean = true

    private class DsStatusBarWidget(
        private val project: Project,
    ) : StatusBarWidget, StatusBarWidget.TextPresentation {
        @Volatile
        private var statusBar: StatusBar? = null

        private val removeListener: () -> Unit = DsRuntimeService.getInstance().addStatusListener {
            val bar = statusBar ?: return@addStatusListener
            val app = ApplicationManager.getApplication() ?: return@addStatusListener
            if (app.isDispatchThread) {
                if (!project.isDisposed) bar.updateWidget(ID())
            } else {
                app.invokeLater(
                    { if (!project.isDisposed && statusBar === bar) bar.updateWidget(ID()) },
                    ModalityState.any(),
                )
            }
        }

        override fun ID(): String = DsRuntimeService.STATUS_BAR_WIDGET_ID

        override fun getPresentation(): StatusBarWidget.WidgetPresentation = this

        override fun install(statusBar: StatusBar) {
            this.statusBar = statusBar
            statusBar.updateWidget(ID())
        }

        override fun dispose() {
            removeListener()
            statusBar = null
        }

        override fun getText(): String {
            val runtime = DsRuntimeService.getInstance()
            val transient = runtime.getTransientStatus()
            if (!transient.isNullOrBlank()) {
                return DsControlCenter.sanitizePlainText(transient)
            }

            val settings = DsSettingsService.getInstance().state
            val activeLang = activeEditorLanguageId()
            val circuit = runtime.transport.getCircuitStatus(settings.effectiveApiBase())
            return formatStatusBarText(
                enabled = settings.enabled,
                modelLabel = DsControlCenter.formatShortModelLabel(settings.effectiveModel()),
                thinkShort = settings.effectiveThinkingLevel().shortLabel,
                lengthMode = settings.effectiveCompletionLengthMode(),
                languageDisabled = activeLang.isNotEmpty() && settings.isLanguageDisabled(activeLang),
                circuit = circuit,
            )
        }

        override fun getTooltipText(): String {
            val runtime = DsRuntimeService.getInstance()
            val settings = DsSettingsService.getInstance().state
            val activeLang = activeEditorLanguageId()
            val stats = runtime.telemetry.snapshot()
            val circuit = runtime.transport.getCircuitStatus(settings.effectiveApiBase())
            return formatStatusBarTooltip(
                model = settings.effectiveModel(),
                enabled = settings.enabled,
                lengthMode = settings.effectiveCompletionLengthMode(),
                thinkingLabel = settings.effectiveThinkingLevel().label,
                activeLang = activeLang,
                languageDisabled = activeLang.isNotEmpty() && settings.isLanguageDisabled(activeLang),
                stats = stats,
                circuit = circuit,
            )
        }

        override fun getAlignment(): Float = Component.CENTER_ALIGNMENT

        override fun getClickConsumer(): Consumer<MouseEvent> = Consumer { event ->
            DsControlCenter.showPopup(project, component = event.component)
        }

        private fun activeEditorLanguageId(): String {
            if (project.isDisposed) return ""
            val editor = try {
                FileEditorManager.getInstance(project).selectedTextEditor
            } catch (e: ProcessCanceledException) {
                throw e
            } catch (e: CancellationException) {
                throw e
            } catch (_: Throwable) {
                null
            } ?: return ""
            if (editor.isDisposed) return ""
            val vf = DsEditorSupport.resolveFile(editor)
            val psiFile = try {
                ApplicationManager.getApplication()?.runReadAction(
                    Computable {
                        if (project.isDisposed) null
                        else PsiDocumentManager.getInstance(project).getCachedPsiFile(editor.document)
                    },
                )
            } catch (e: ProcessCanceledException) {
                throw e
            } catch (e: CancellationException) {
                throw e
            } catch (_: Throwable) {
                null
            }
            if (vf == null && psiFile == null) return ""
            return DsEditorSupport.resolveLanguageId(psiFile, vf)
        }
    }

    companion object {
        internal fun formatStatusBarText(
            enabled: Boolean,
            modelLabel: String,
            thinkShort: String,
            lengthMode: CompletionLengthMode,
            languageDisabled: Boolean,
            circuit: CircuitStatus?,
        ): String {
            if (!enabled) {
                return "DS: 已暂停 · $thinkShort"
            }
            if (languageDisabled) {
                return "DS: $modelLabel (已禁用) · $thinkShort"
            }
            val modePart = if (lengthMode != CompletionLengthMode.SMART) " · ${lengthMode.shortLabel}" else ""
            val circuitPart = when (circuit?.state) {
                CircuitState.OPEN -> {
                    val sec = ((circuit.remainingCooldownMs + 999L) / 1000L).coerceAtLeast(1L)
                    " [熔断 ${sec}s]"
                }
                CircuitState.HALF_OPEN -> " [探测中]"
                else -> ""
            }
            return "DS: $modelLabel$modePart$circuitPart · $thinkShort"
        }

        internal fun formatStatusBarTooltip(
            model: String,
            enabled: Boolean,
            lengthMode: CompletionLengthMode,
            thinkingLabel: String,
            activeLang: String,
            languageDisabled: Boolean,
            stats: TelemetrySnapshot,
            circuit: CircuitStatus?,
        ): String {
            val ttftPart = if (stats.hasTtftSample) {
                val pctPart = if (stats.p50TtftMs > 0L || stats.p95TtftMs > 0L) {
                    " · P50 ${stats.p50TtftMs}ms / P95 ${stats.p95TtftMs}ms"
                } else {
                    ""
                }
                " · 首字 ${stats.lastTtftMs}ms (均值 ${stats.avgTtftMs}ms)$pctPart"
            } else {
                ""
            }
            val circuitPart = when (circuit?.state) {
                CircuitState.OPEN -> {
                    val sec = ((circuit.remainingCooldownMs + 999L) / 1000L).coerceAtLeast(1L)
                    " · 熔断冷却 ${sec}s"
                }
                CircuitState.HALF_OPEN -> " · 熔断探测中"
                else -> " · 链路: CLOSED"
            }
            val langPart = if (activeLang.isNotEmpty()) " ($activeLang)" else ""
            val statusPart = when {
                !enabled -> " · 已暂停自动补全"
                languageDisabled -> " · 当前语言已禁用"
                else -> ""
            }
            return "DeepSeek: $model$statusPart · 粒度: ${lengthMode.shortLabel} · 思考: $thinkingLabel$langPart$ttftPart$circuitPart (点击打开控制中心)"
        }
    }
}
