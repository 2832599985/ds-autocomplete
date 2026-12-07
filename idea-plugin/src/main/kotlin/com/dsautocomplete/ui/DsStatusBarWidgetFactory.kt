package com.dsautocomplete.ui

import com.dsautocomplete.core.model.CompletionLengthMode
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
 * Status bar widget factory displaying active model, thinking tier, snooze timer, and pause/disabled state.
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
            val thinkShort = settings.effectiveThinkingLevel().shortLabel
            if (!settings.enabled) {
                return "DS: 已暂停 · $thinkShort"
            }

            val snoozeRemMs = runtime.snoozeRemainingMs()
            if (snoozeRemMs > 0L) {
                val mins = ((snoozeRemMs + 59_999L) / 60_000L).coerceAtLeast(1L)
                return "DS: 静音 ${mins}m · $thinkShort"
            }

            val modelLabel = DsControlCenter.formatShortModelLabel(settings.effectiveModel())
            val activeLang = activeEditorLanguageId()
            if (activeLang.isNotEmpty() && settings.isLanguageDisabled(activeLang)) {
                return "DS: $modelLabel (已禁用) · $thinkShort"
            }
            val lengthMode = settings.effectiveCompletionLengthMode()
            val modePart = if (lengthMode != CompletionLengthMode.SMART) " · ${lengthMode.shortLabel}" else ""
            return "DS: $modelLabel$modePart · $thinkShort"
        }

        override fun getTooltipText(): String {
            val runtime = DsRuntimeService.getInstance()
            val settings = DsSettingsService.getInstance().state
            val model = settings.effectiveModel()
            val lengthMode = settings.effectiveCompletionLengthMode()
            val thinking = settings.effectiveThinkingLevel()
            val activeLang = activeEditorLanguageId()
            val stats = runtime.telemetry.snapshot()
            val ttftPart = if (stats.hasTtftSample) {
                " · 首字 ${stats.lastTtftMs}ms (均值 ${stats.avgTtftMs}ms)"
            } else {
                ""
            }
            val snoozeRemMs = runtime.snoozeRemainingMs()
            val langPart = if (activeLang.isNotEmpty()) " ($activeLang)" else ""
            val statusPart = when {
                !settings.enabled -> " · 已暂停自动补全"
                snoozeRemMs > 0L -> " · 限时静音剩余约 ${((snoozeRemMs + 59_999L) / 60_000L).coerceAtLeast(1L)} 分钟"
                activeLang.isNotEmpty() && settings.isLanguageDisabled(activeLang) -> " · 当前语言已禁用"
                else -> ""
            }
            val nesPart = if (settings.cursorPrediction) " · NES: 开启" else " · NES: 关闭"
            return "DeepSeek: $model$statusPart · 粒度: ${lengthMode.shortLabel} · 思考: ${thinking.label}$nesPart$langPart$ttftPart (点击打开控制中心)"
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
}
