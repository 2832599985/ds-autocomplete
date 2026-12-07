package com.dsautocomplete.actions

import com.dsautocomplete.completion.ActiveNesSession
import com.dsautocomplete.completion.DsIdeCompletionConflictDetector
import com.dsautocomplete.completion.DsNesService
import com.dsautocomplete.core.context.DsAutoImportResolver
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.core.model.NeighborFileSnapshot
import com.dsautocomplete.core.postprocess.PostProcessor
import com.dsautocomplete.core.privacy.DsIgnoreFilter
import com.dsautocomplete.core.transport.DeepSeekTransport
import com.dsautocomplete.core.transport.RequestChannel
import com.dsautocomplete.settings.DsCredentialStore
import com.dsautocomplete.settings.DsEditorSupport
import com.dsautocomplete.settings.DsRuntimeService
import com.dsautocomplete.settings.DsSettingsService
import com.dsautocomplete.ui.DsControlCenter
import com.intellij.notification.NotificationType
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.runReadActionBlocking
import com.intellij.openapi.editor.ScrollType
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.progress.ProcessCanceledException
import com.intellij.openapi.progress.ProgressIndicator
import com.intellij.openapi.progress.Task
import com.intellij.openapi.vfs.VirtualFile
import java.util.concurrent.CancellationException

/**
 * Alt+Shift+N action predicting the next likely edit in the active file or open neighbors,
 * rendering an in-place zero-focus-stealing Red/Green Diff, Tab-to-Jump, or Cross-File Portal via [DsNesService].
 */
class DsNextEditAction : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(e: AnActionEvent) {
        val editor = e.getData(CommonDataKeys.EDITOR)
        e.presentation.isEnabled = e.project != null && DsSelectionHelper.isEditorWritable(editor)
    }

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        val editor = e.getData(CommonDataKeys.EDITOR) ?: return
        val psiFile = e.getData(CommonDataKeys.PSI_FILE)
        if (!DsSelectionHelper.isEditorWritable(editor)) {
            DsEditorSupport.notify(project, "当前文档为只读，无法预测修改", NotificationType.INFORMATION)
            return
        }

        val vf = DsEditorSupport.resolveFile(editor)
        if (DsEditorSupport.isSensitiveOrIgnored(project, vf, psiFile)) {
            DsEditorSupport.notify(project, "当前文件受隐私或忽略规则保护，已跳过编辑预测", NotificationType.INFORMATION)
            return
        }

        val doc = editor.document
        val fullText = doc.text
        if (fullText.isBlank()) {
            DsEditorSupport.notify(project, "当前文件为空，暂无可预测编辑", NotificationType.INFORMATION)
            return
        }

        val uri = DsEditorSupport.resolveUri(vf, psiFile)
        val fileName = DsEditorSupport.resolveFileName(vf, psiFile)
        val languageId = DsEditorSupport.resolveLanguageId(psiFile, vf)
        val caretOffset = editor.caretModel.offset.coerceIn(0, fullText.length)
        val caretLine = if (doc.lineCount > 0) doc.getLineNumber(caretOffset) else 0
        val initialModStamp = doc.modificationStamp

        val baseOffset = if (fullText.length > MAX_WINDOW_CHARS) {
            (caretOffset - WINDOW_HALF_CHARS).coerceAtLeast(0)
        } else {
            0
        }
        val endOffset = if (fullText.length > MAX_WINDOW_CHARS) {
            (caretOffset + WINDOW_HALF_CHARS).coerceAtMost(fullText.length)
        } else {
            fullText.length
        }
        val windowText = fullText.substring(baseOffset, endOffset)
        val runtime = DsRuntimeService.getInstance()
        val diagnosticsText = DsNesService.extractDocumentDiagnostics(project, doc, caretLine, radiusLines = 40)

        val openNeighbors = mutableListOf<Pair<VirtualFile, NeighborFileSnapshot>>()
        val docMgr = FileDocumentManager.getInstance()
        for (nvf in FileEditorManager.getInstance(project).openFiles) {
            if (nvf == vf || !nvf.isValid || nvf.isDirectory || nvf.length > 180_000L) continue
            if (DsEditorSupport.isSensitiveOrIgnored(project, nvf)) continue
            val ndoc = docMgr.getCachedDocument(nvf) ?: continue
            if (!ndoc.isWritable) continue
            openNeighbors.add(
                nvf to runtime.getOrCreateNeighborSnapshot(
                    uri = nvf.url,
                    fileName = nvf.name,
                    languageId = DsEditorSupport.resolveLanguageId(null, nvf),
                    modStamp = ndoc.modificationStamp,
                ) { ndoc.text },
            )
            if (openNeighbors.size >= 3) break
        }

        val settings = DsSettingsService.getInstance().state
        val thinking = settings.effectiveThinkingLevel()
        val timeoutMs = maxOf(settings.requestTimeoutMs, thinking.minTimeoutMs, 30000)
        val clearStatus = runtime.showTransientStatus("DS: 预测下一处编辑...")

        object : Task.Backgroundable(project, "DS: 正在预测下一处编辑...", true) {
            override fun run(indicator: ProgressIndicator) {
                indicator.isIndeterminate = true
                indicator.text = "DS: 正在预测下一处编辑..."
                indicator.text2 = "正在分析编辑轨迹与诊断信息..."
                try {
                    val apiKey = DsCredentialStore.resolveNesApiKey(settings.nesApiKeyFallback, settings.apiKeyFallback)
                    if (apiKey.isEmpty()) {
                        DsEditorSupport.notify(
                            project,
                            "未配置 DeepSeek API Key，请先在设置或控制中心配置。",
                            NotificationType.WARNING,
                        )
                        return
                    }

                    val cfg = settings.toNesTransportConfig(apiKey)
                    val diffHistories = runtime.recentEdits.formatCrossFileDiffHistories(
                        maxEntries = 10,
                        maxChars = 1400,
                        isIgnored = { u -> DsIgnoreFilter.isSensitiveOrIgnored(project.basePath, u) },
                    )
                    val promptFormat = settings.effectiveNesPromptFormat().value
                    val promptBundle = DeepSeekTransport.buildAutoNesPrompts(
                        fileName = fileName,
                        documentText = windowText,
                        caretLine = caretLine,
                        diffHistories = diffHistories,
                        diagnosticsText = diagnosticsText,
                        crossFileSummaries = openNeighbors.take(2).map { (_, ns) -> ns.fileName to ns.text.take(900) },
                        promptFormat = promptFormat,
                        triggerSource = "manual_command",
                    )

                    val raw = runtime.transport.requestChat(
                        systemMsg = promptBundle.systemMsg,
                        userMsg = promptBundle.userMsg,
                        cfg = cfg,
                        channel = RequestChannel.COMMAND,
                        timeoutMsOverride = timeoutMs,
                        disableStop = true,
                        jsonMode = !promptFormat.equals("zeta", ignoreCase = true),
                        isCancelled = { indicator.isCanceled },
                        onProgress = DsSelectionHelper.createThrottledProgressReporter(indicator),
                    )
                    if (raw == null || indicator.isCanceled) return

                    val pred = DeepSeekTransport.parseAutoNesResponse(raw, promptBundle.editableRegionOld)
                    if (pred == null || pred.oldText.isBlank()) {
                        DsEditorSupport.notify(project, "暂无可预测的下一步编辑", NotificationType.INFORMATION)
                        return
                    }

                    var targetVf = vf
                    var targetUri = uri
                    var targetFileName = fileName
                    var targetLang = languageId
                    var targetFullText = fullText
                    var targetBaseOffset = baseOffset
                    var targetWindowText = windowText
                    var isCrossFile = false

                    if (pred.fileName.isNotEmpty() && !pred.fileName.equals(fileName, ignoreCase = true)) {
                        val hit = openNeighbors.firstOrNull { (_, ns) -> ns.fileName.equals(pred.fileName, ignoreCase = true) }
                        if (hit != null) {
                            targetVf = hit.first
                            targetUri = hit.second.uri
                            targetFileName = hit.second.fileName
                            targetLang = hit.second.languageId
                            targetFullText = hit.second.text
                            targetBaseOffset = 0
                            targetWindowText = hit.second.text
                            isCrossFile = true
                        }
                    }

                    val anchorInWindow = if (isCrossFile) 0 else (caretOffset - targetBaseOffset).coerceIn(0, targetWindowText.length)
                    val localRange = DeepSeekTransport.locateOldText(
                        fullText = targetWindowText,
                        oldText = pred.oldText,
                        anchorOffset = anchorInWindow,
                    )
                    if (localRange == null) {
                        DsEditorSupport.notify(
                            project,
                            "预测原文未在目标文件中精确定位（已拒绝展示以防幻觉）",
                            NotificationType.WARNING,
                        )
                        return
                    }

                    val absStart = (targetBaseOffset + localRange.first).coerceIn(0, targetFullText.length)
                    val absEnd = (targetBaseOffset + localRange.last).coerceIn(absStart, targetFullText.length)
                    if (absStart >= absEnd) {
                        DsEditorSupport.notify(project, "预测范围无效，已跳过", NotificationType.WARNING)
                        return
                    }

                    val actualOldText = targetFullText.substring(absStart, absEnd)
                    val normalizedNew = PostProcessor.normalizeForIdeaDocument(pred.newText)
                    val isDelete = normalizedNew.trim().isEmpty()
                    val cleanReason = DsControlCenter.sanitizePlainText(pred.reason).ifEmpty {
                        if (isDelete) "删除冗余代码" else "预测下一处编辑"
                    }

                    val targetDocSnap = DocumentSnapshot(
                        uri = targetUri,
                        fileName = targetFileName,
                        text = targetFullText,
                        languageId = targetLang,
                    )
                    val autoImportSpec = if (!isDelete && settings.autoImport) {
                        DsAutoImportResolver.resolve(targetDocSnap, normalizedNew, openNeighbors.map { it.second })
                    } else {
                        null
                    }

                    ApplicationManager.getApplication()?.invokeLater {
                        if (project.isDisposed || editor.isDisposed || !editor.contentComponent.isShowing) {
                            return@invokeLater
                        }
                        if (!isCrossFile && editor.document.modificationStamp != initialModStamp) {
                            DsEditorSupport.notify(project, "文档已发生变更，预测位置已失效", NotificationType.WARNING)
                            return@invokeLater
                        }
                        if (!isCrossFile) {
                            editor.caretModel.moveToOffset(absStart)
                            editor.scrollingModel.scrollToCaret(ScrollType.CENTER)
                        }
                        val phase = if (isCrossFile) {
                            com.dsautocomplete.completion.NesPhase.READY_TO_CROSS_FILE
                        } else {
                            com.dsautocomplete.completion.NesPhase.READY_TO_APPLY
                        }
                        DsNesService.activateSessionOnEdt(
                            ActiveNesSession(
                                phase = phase,
                                project = project,
                                hostEditor = editor,
                                targetVirtualFile = targetVf,
                                targetUri = targetUri,
                                targetFileName = targetFileName,
                                startOffset = absStart,
                                endOffset = absEnd,
                                expectedOldText = actualOldText,
                                newText = normalizedNew,
                                reason = cleanReason,
                                isDelete = isDelete,
                                docModStamp = editor.document.modificationStamp,
                                autoImportSpec = autoImportSpec,
                            ),
                        )
                    }
                } catch (e: ProcessCanceledException) {
                    throw e
                } catch (e: CancellationException) {
                    throw e
                } catch (t: Throwable) {
                    if (!indicator.isCanceled) {
                        runtime.telemetry.bumpErrors()
                        val msg = (t.message ?: t.javaClass.simpleName).replace('\n', ' ').take(80)
                        DsEditorSupport.notify(project, "下一处编辑预测失败: $msg", NotificationType.ERROR)
                    }
                } finally {
                    clearStatus()
                }
            }
        }.queue()
    }

    companion object {
        private const val MAX_WINDOW_CHARS = 60000
        private const val WINDOW_HALF_CHARS = 30000
    }
}

/**
 * `Tab` handler active ONLY while an in-place [DsNesService] session is active on the current editor
 * and no IDE Lookup / Live Template is open (and selection is empty or single-line).
 */
class DsAcceptNesTabAction : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.EDT

    override fun update(e: AnActionEvent) {
        val editor = e.getData(CommonDataKeys.EDITOR)
        val enabled = editor != null &&
            !editor.isDisposed &&
            DsNesService.hasActiveNesForEditor(editor) &&
            !runReadActionBlocking {
                if (editor.caretModel.caretCount > 1) return@runReadActionBlocking true
                val sel = editor.selectionModel
                val multiLineSel = if (sel.hasSelection()) {
                    val doc = editor.document
                    val l1 = doc.getLineNumber(sel.selectionStart.coerceIn(0, doc.textLength))
                    val l2 = doc.getLineNumber(sel.selectionEnd.coerceIn(0, doc.textLength))
                    l1 != l2
                } else {
                    false
                }
                multiLineSel ||
                    DsIdeCompletionConflictDetector.isIdeLookupOrTemplateActive(editor) ||
                    DsIdeCompletionConflictDetector.hasActiveParameterInfo(editor)
            }
        e.presentation.isEnabled = enabled
        e.presentation.isVisible = enabled
    }

    override fun actionPerformed(e: AnActionEvent) {
        val editor = e.getData(CommonDataKeys.EDITOR) ?: return
        DsNesService.acceptActiveNes(editor)
    }
}

/**
 * `Esc` handler active ONLY while an in-place [DsNesService] session is active on the current editor.
 */
class DsDismissNesEscapeAction : AnAction() {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.EDT

    override fun update(e: AnActionEvent) {
        val editor = e.getData(CommonDataKeys.EDITOR)
        val enabled = editor != null &&
            !editor.isDisposed &&
            DsNesService.hasActiveNesForEditor(editor) &&
            !runReadActionBlocking {
                editor.caretModel.caretCount > 1 ||
                    DsIdeCompletionConflictDetector.isIdeLookupOrTemplateActive(editor) ||
                    DsIdeCompletionConflictDetector.hasActiveParameterInfo(editor)
            }
        e.presentation.isEnabled = enabled
        e.presentation.isVisible = enabled
    }

    override fun actionPerformed(e: AnActionEvent) {
        val editor = e.getData(CommonDataKeys.EDITOR)
        DsNesService.dismissActiveNes(editor)
    }
}
