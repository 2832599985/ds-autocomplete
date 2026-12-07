package com.dsautocomplete.actions

import com.dsautocomplete.core.lexer.CodeLexer
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.postprocess.PostProcessor
import com.dsautocomplete.core.transport.DeepSeekTransport
import com.dsautocomplete.core.transport.RequestChannel
import com.dsautocomplete.core.transport.TransportConfig
import com.dsautocomplete.settings.DsCredentialStore
import com.dsautocomplete.settings.DsEditorSupport
import com.dsautocomplete.settings.DsRuntimeService
import com.dsautocomplete.settings.DsSettingsService
import com.intellij.notification.NotificationType
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.command.WriteCommandAction
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.editor.markup.HighlighterLayer
import com.intellij.openapi.editor.markup.HighlighterTargetArea
import com.intellij.openapi.editor.markup.TextAttributes
import com.intellij.openapi.progress.ProcessCanceledException
import com.intellij.openapi.progress.ProgressIndicator
import com.intellij.openapi.progress.Task
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.popup.JBPopupFactory
import com.intellij.openapi.util.TextRange
import com.intellij.psi.PsiFile
import com.intellij.ui.JBColor
import com.intellij.ui.awt.RelativePoint
import com.intellij.util.concurrency.AppExecutorUtil
import java.awt.Color
import java.awt.Font
import java.awt.Point
import java.util.concurrent.CancellationException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/**
 * Shared selection normalization, viewport-centered popup anchoring, background LLM execution,
 * and single-step undo EDT replacement helpers for inline edit, comment generation, and next-edit.
 */
object DsSelectionHelper {
    const val PRESET_OPTIMIZE =
        "优化这段代码，提升可读性与性能，保持原有外部行为和签名不变"
    const val PRESET_FIX_BUGS =
        "找出这段代码中的所有潜在 Bug 并直接修复，在关键修复处添加简明行内注释说明"

    private const val PROGRESS_THROTTLE_MS = 120L
    private const val HIGHLIGHT_FLASH_MS = 1100L

    @Volatile
    var previewBeforeApplyProvider: () -> Boolean = {
        DsSettingsService.getInstanceOrNull()?.state?.previewBeforeApply ?: true
    }

    internal fun createThrottledProgressReporter(indicator: ProgressIndicator): (Int, Long?) -> Unit {
        val lastUpdateMs = AtomicLong(0L)
        return { chars, ttftMs ->
            if (!indicator.isCanceled) {
                val now = System.currentTimeMillis()
                val prev = lastUpdateMs.get()
                if (now - prev >= PROGRESS_THROTTLE_MS && lastUpdateMs.compareAndSet(prev, now)) {
                    indicator.text2 = if (ttftMs != null) {
                        "首字 ${ttftMs}ms · 已生成 ${chars} 字符..."
                    } else {
                        "已生成 ${chars} 字符..."
                    }
                }
            }
        }
    }

    data class NormalizedSelection(
        val startOffset: Int,
        val endOffset: Int,
        val startLine: Int,
        val endLine: Int,
        val isBlockSelection: Boolean,
        val hasTrailingCodeOnLine: Boolean,
        val selectedText: String,
        val prefixContext: String,
        val suffixContext: String,
        val uri: String,
        val fileName: String,
        val languageId: String,
    )

    fun isEditorWritable(editor: Editor?): Boolean {
        if (editor == null || editor.isDisposed || editor.isViewer) return false
        return editor.document.isWritable
    }

    fun hasNonBlankSelection(editor: Editor?): Boolean {
        if (editor == null || editor.isDisposed || !editor.selectionModel.hasSelection()) return false
        return !editor.selectionModel.selectedText.isNullOrBlank()
    }

    fun extractTrimmedSelection(
        editor: Editor,
        psiFile: PsiFile?,
        forceFullLines: Boolean = false,
        prefixLimit: Int = 6000,
        suffixLimit: Int = 3000,
    ): NormalizedSelection? {
        val sel = editor.selectionModel
        if (!sel.hasSelection()) return null
        val rawStart = sel.selectionStart
        val rawEnd = sel.selectionEnd
        if (rawStart >= rawEnd) return null

        val doc = editor.document
        val text = doc.text
        if (text.isEmpty()) return null

        val clampedStart = rawStart.coerceIn(0, text.length)
        val clampedEnd = rawEnd.coerceIn(0, text.length)
        val startLine = doc.getLineNumber(clampedStart)
        var endLine = doc.getLineNumber(clampedEnd)
        var trimmedEnd = clampedEnd

        if (clampedEnd > clampedStart && clampedEnd == doc.getLineStartOffset(endLine) && endLine > startLine) {
            endLine -= 1
            trimmedEnd = doc.getLineEndOffset(endLine)
        }

        val startLineStart = doc.getLineStartOffset(startLine)
        val endLineEnd = doc.getLineEndOffset(endLine)
        val startLineBefore = text.substring(startLineStart, clampedStart)
        val endLineAfter = text.substring(trimmedEnd, endLineEnd)

        val isBlockSelection = forceFullLines ||
            startLine != endLine ||
            (startLineBefore.isBlank() && endLineAfter.isBlank())

        val effectiveStart = if (isBlockSelection) startLineStart else clampedStart
        val effectiveEnd = if (isBlockSelection) endLineEnd else trimmedEnd
        if (effectiveStart >= effectiveEnd) return null

        val selectedText = text.substring(effectiveStart, effectiveEnd)
        if (selectedText.isBlank()) return null

        val vf = DsEditorSupport.resolveFile(editor)
        return NormalizedSelection(
            startOffset = effectiveStart,
            endOffset = effectiveEnd,
            startLine = startLine,
            endLine = endLine,
            isBlockSelection = isBlockSelection,
            hasTrailingCodeOnLine = !isBlockSelection && endLineAfter.isNotBlank(),
            selectedText = selectedText,
            prefixContext = text.substring((effectiveStart - prefixLimit).coerceAtLeast(0), effectiveStart),
            suffixContext = text.substring(effectiveEnd, (effectiveEnd + suffixLimit).coerceAtMost(text.length)),
            uri = DsEditorSupport.resolveUri(vf, psiFile),
            fileName = DsEditorSupport.resolveFileName(vf, psiFile),
            languageId = DsEditorSupport.resolveLanguageId(psiFile, vf),
        )
    }

    fun extractWholeFileTarget(editor: Editor, psiFile: PsiFile?): NormalizedSelection? {
        val doc = editor.document
        val text = doc.text
        if (text.isBlank()) return null

        val vf = DsEditorSupport.resolveFile(editor)
        val lastLine = (doc.lineCount - 1).coerceAtLeast(0)
        return NormalizedSelection(
            startOffset = 0,
            endOffset = text.length,
            startLine = 0,
            endLine = lastLine,
            isBlockSelection = true,
            hasTrailingCodeOnLine = false,
            selectedText = text,
            prefixContext = "",
            suffixContext = "",
            uri = DsEditorSupport.resolveUri(vf, psiFile),
            fileName = DsEditorSupport.resolveFileName(vf, psiFile),
            languageId = DsEditorSupport.resolveLanguageId(psiFile, vf),
        )
    }

    /**
     * Anchors popups at the vertical center of the selection's intersection with the visible editor
     * viewport so even 500-line selections keep the popup comfortably inside the viewport.
     */
    fun computeViewportAnchoredPoint(editor: Editor, startOffset: Int, endOffset: Int): RelativePoint {
        val comp = editor.contentComponent
        val visible = editor.scrollingModel.visibleArea
        if (visible.width <= 0 || visible.height <= 0) {
            return JBPopupFactory.getInstance().guessBestPopupLocation(editor)
        }

        val maxOffset = editor.document.textLength
        val startPt = editor.offsetToXY(startOffset.coerceIn(0, maxOffset))
        val endPt = editor.offsetToXY(endOffset.coerceIn(0, maxOffset))
        val selTop = minOf(startPt.y, endPt.y)
        val selBottom = maxOf(startPt.y, endPt.y) + editor.lineHeight.coerceAtLeast(16)

        val visTop = visible.y
        val visBottom = visible.y + visible.height
        val ovTop = maxOf(selTop, visTop)
        val ovBottom = minOf(selBottom, visBottom)
        val minY = visTop + 24
        val maxY = (visBottom - 24).coerceAtLeast(minY)
        val anchorY = if (ovTop < ovBottom) {
            ((ovTop + ovBottom) / 2).coerceIn(minY, maxY)
        } else {
            (visTop + visible.height / 2).coerceIn(minY, maxY)
        }
        val anchorX = (visible.x + (visible.width * 0.25).toInt())
            .coerceIn(visible.x + 16, (visible.x + visible.width - 16).coerceAtLeast(visible.x + 16))
        return RelativePoint(comp, Point(anchorX, anchorY))
    }

    fun executePresetInlineEdit(e: AnActionEvent, presetInstruction: String) {
        val project = e.project ?: return
        val editor = e.getData(CommonDataKeys.EDITOR) ?: return
        val psiFile = e.getData(CommonDataKeys.PSI_FILE)
        DsInlineDiffPreview.dismissPreviewForEditor(editor)
        runInlineEdit(project, editor, psiFile, presetInstruction)
    }

    private fun commentStyleForEnglish(languageId: String): String {
        val lang = DsConstants.normalizeLanguageId(languageId)
        val plainDocRuleEn =
            "Write concise, idiomatic plain-English documentation comments (1-3 lines for simple types/methods; include @param / @return / @throws ONLY when parameters, non-void return values, or thrown exceptions exist)." +
                "STRICTLY FORBID any HTML tags (<p>, </p>, <br>, <ul>, <li>, <code>) or Javadoc inline tags ({@link}, {@code}, {@literal}) — mention type or method names directly in plain English prose (e.g., \"Fly interface\", \"fly()\", never \"{@link Fly}\" or \"{@code fly()}\")." +
                "Skip declarations that already have clear, adequate documentation instead of stacking duplicate comments; if a brief redundant // comment sits immediately above a declaration, merge it cleanly into a single /** ... */ doc comment."
        return when {
            lang == "java" ->
                "Java style: Use /** ... */ English Javadoc on classes/interfaces/enums/methods/constructors/key fields, and concise // English inline comments in complex branches.$plainDocRuleEn"
            lang in setOf("javascript", "typescript", "javascriptreact", "typescriptreact") ->
                "JS/TS style: Use /** ... */ English JSDoc on functions/classes/methods/exported interfaces, and concise // English inline comments on key logic.$plainDocRuleEn"
            lang == "python" ->
                "Python style: For whole-file comments place a module \"\"\"...\"\"\" docstring at the very top before imports (right after shebang/encoding declaration if present, per PEP 257); use \"\"\"...\"\"\" English docstrings on classes/functions/methods (documenting parameters and return values) and concise # English inline comments in complex branches. Do NOT duplicate existing docstrings."
            lang == "go" ->
                "Go style: Use standard // IdentifierName ... English doc comments above types/functions/methods, and concise // English inline comments on key logic. Do NOT duplicate existing doc comments."
            lang == "rust" ->
                "Rust style: Use /// English doc comments above structs/enums/traits/functions/methods, and concise // English inline comments on key logic. Do NOT duplicate existing doc comments."
            lang == "csharp" ->
                "C# style: Use /// <summary>...</summary> English XML doc comments above types/methods, and concise // English inline comments on key logic. Do NOT duplicate existing doc comments."
            lang in DsConstants.C_FAMILY_LANGS ->
                "Style: Use /** ... */ or /// English doc comments above types/functions/methods, and concise // English inline comments in complex branches.$plainDocRuleEn"
            lang in DsConstants.DASH_COMMENT_LANGS ->
                "Style: Use -- English comments to explain modules, functions, and key logic without duplicating existing comments."
            lang in setOf("html", "xml", "svg", "vue") ->
                "Style: Use <!-- ... --> English comments to explain main structures and sections without duplicating existing comments."
            else ->
                "Style: Use ${DsConstants.commentPrefix(lang)} English comments to explain main definitions and key logic without duplicating existing comments."
        }
    }

    fun buildAdaptiveCommentPrompts(
        fullDocumentText: String,
        languageId: String,
        fileName: String,
        targetCode: String,
        isWholeFile: Boolean,
        prefixContext: String,
        suffixContext: String,
    ): Pair<String, String> {
        val sampleForDetect = fullDocumentText.ifEmpty { targetCode }
        val convention = CommentStyleDetector.detect(sampleForDetect, languageId)
        if (convention != "en") {
            val (baseSys, baseUser) = DeepSeekTransport.buildCommentGenPrompts(
                languageId = languageId,
                fileName = fileName,
                targetCode = targetCode,
                isWholeFile = isWholeFile,
                prefixContext = prefixContext,
                suffixContext = suffixContext,
            )
            val enhancedSys = baseSys.replace(
                "1. ONLY add, enrich, or consolidate comments (",
                "1. ONLY add, enrich, or consolidate comments (skip declarations that already have clear, adequate doc comments rather than adding duplicate stacked comments; ",
            )
            return enhancedSys to baseUser
        }

        val lang = DsConstants.normalizeLanguageId(languageId).ifEmpty { languageId }
        val styleDesc = commentStyleForEnglish(lang)
        val targetNorm = targetCode.replace("\r\n", "\n").replace('\r', '\n')
        val prefixNorm = if (!isWholeFile) prefixContext.replace("\r\n", "\n").replace('\r', '\n') else ""
        val suffixNorm = if (!isWholeFile) suffixContext.replace("\r\n", "\n").replace('\r', '\n') else ""

        val systemMsg =
            "You are an automated code documentation & commenting tool (NOT a chat assistant or refactorer).\n" +
                "Your ONLY job is to add clear, concise English doc comments and inline comments to <TARGET_CODE> matching the existing English codebase style.\n" +
                "STRICT INVARIANTS:\n" +
                "1. ONLY add, enrich, or consolidate comments (skip declarations that already have clear, adequate documentation instead of adding duplicate comments; you may merge a brief redundant `//` comment immediately above a declaration into a single clean doc comment rather than leaving stacked `//` + `/** ... */` clutter). NEVER delete, modify, rename, reorder, simplify, or abbreviate ANY existing executable code, imports, packages, annotations/decorators, signatures, literals, or statements.\n" +
                "2. NEVER output omission placeholders such as `...`, `// ... rest of code`, `// ... existing code`, `/* ... */`, `# ... omitted`. Output the COMPLETE <TARGET_CODE> with comments added.\n" +
                "3. Output ONLY the resulting code — NO markdown code fences (```), NO explanations, NO XML tags.\n" +
                "4. Write concise plain-English `/** ... */` doc comments (1-3 lines for simple types/methods; include @param/@return/@throws ONLY when applicable). STRICTLY FORBID HTML tags (`<p>`, `</p>`, `<br>`, `<ul>`, `<li>`, `<code>`) and Javadoc inline tags (`{@link}`, `{@code}`, `{@literal}`) inside `/** ... */` doc comments — write plain type/method names directly in prose.\n" +
                "5. Preserve the original indentation and code lines faithfully."

        val userMsg = buildString {
            append("Language: ").append(lang).append('\n')
            append("File: ").append(fileName).append('\n')
            append("Scope: ").append(if (isWholeFile) "whole file" else "selected code block").append('\n')
            append("Comment style: ").append(styleDesc).append("\n\n")
            if (prefixNorm.isNotEmpty()) {
                append("Preceding context (reference only, do not repeat):\n").append(prefixNorm).append("\n\n")
            }
            append("<TARGET_CODE>\n").append(targetNorm).append("\n</TARGET_CODE>\n\n")
            if (suffixNorm.isNotEmpty()) {
                append("Following context (reference only, do not repeat):\n").append(suffixNorm).append("\n\n")
            }
            append("Add idiomatic English doc comments and concise inline comments to <TARGET_CODE> without duplicating existing doc comments, outputting all original code and executable statements intact:")
        }
        return systemMsg to userMsg
    }

    fun runInlineEdit(
        project: Project,
        editor: Editor,
        psiFile: PsiFile?,
        rawInstruction: String,
    ) {
        if (!isEditorWritable(editor)) {
            DsEditorSupport.notify(project, "当前文档为只读，无法修改代码", NotificationType.INFORMATION)
            return
        }
        DsInlineDiffPreview.dismissPreviewForEditor(editor)
        val selection = extractTrimmedSelection(editor, psiFile)
        if (selection == null) {
            DsEditorSupport.notify(project, "请先选中需要修改的代码片段", NotificationType.INFORMATION)
            return
        }
        val instruction = rawInstruction.trim()
        if (instruction.isEmpty()) return

        val settings = DsSettingsService.getInstance().state
        val thinking = settings.effectiveThinkingLevel()
        val configuredBudget = if (settings.chatMaxTokens > 0) settings.chatMaxTokens else thinking.defaultMaxTokens
        val sizeFloor = selection.selectedText.length / 2 + 4000
        val maxTokens = minOf(32000, maxOf(configuredBudget, sizeFloor))
        val timeoutMs = maxOf(settings.requestTimeoutMs, thinking.minTimeoutMs, 45000)

        runTransformTask(
            project = project,
            editor = editor,
            psiFile = psiFile,
            selection = selection,
            taskTitle = "DS: AI 正在修改选中代码...",
            transientText = "DS: AI 修改中...",
            commandTitle = "DS: AI 修改选中代码",
            successMessage = "DS: 已完成代码修改 (Ctrl+Z 可撤销)",
            conflictMessage = "DS: 选中代码在生成期间已发生修改，已取消替换以免覆盖新编辑",
            timeoutMsOverride = timeoutMs,
            maxTokensOverride = maxTokens,
            buildPrompt = {
                DeepSeekTransport.buildInlineEditPrompts(
                    languageId = selection.languageId,
                    fileName = selection.fileName,
                    instruction = instruction,
                    selectedCode = selection.selectedText,
                    prefixContext = selection.prefixContext,
                    suffixContext = selection.suffixContext,
                    isBlockSelection = selection.isBlockSelection,
                    hasTrailingCodeOnLine = selection.hasTrailingCodeOnLine,
                )
            },
            postProcess = { raw ->
                val cleaned = PostProcessor.cleanTransformOutput(
                    raw = raw,
                    selectedText = selection.selectedText,
                    isBlockSelection = selection.isBlockSelection,
                    languageId = selection.languageId,
                    hasTrailingCodeOnLine = selection.hasTrailingCodeOnLine,
                )
                PostProcessor.normalizeForIdeaDocument(cleaned)
            },
            onRetry = {
                if (project.isDisposed || editor.isDisposed) return@runTransformTask
                val doc = editor.document
                if (selection.startOffset >= 0 &&
                    selection.endOffset <= doc.textLength &&
                    doc.getText(TextRange(selection.startOffset, selection.endOffset)) == selection.selectedText
                ) {
                    editor.selectionModel.setSelection(selection.startOffset, selection.endOffset)
                    runInlineEdit(project, editor, psiFile, instruction)
                } else {
                    DsEditorSupport.notify(
                        project,
                        "DS: 选中代码在预览期间已发生修改，已取消重试以免覆盖新编辑",
                        NotificationType.WARNING,
                    )
                }
            },
        )
    }

    fun runCommentGeneration(
        project: Project,
        editor: Editor,
        psiFile: PsiFile?,
        selection: NormalizedSelection,
        isWholeFile: Boolean,
    ) {
        DsInlineDiffPreview.dismissPreviewForEditor(editor)
        val settings = DsSettingsService.getInstance().state
        val thinking = settings.effectiveThinkingLevel()
        val configuredBudget = if (settings.chatMaxTokens > 0) settings.chatMaxTokens else thinking.defaultMaxTokens
        val sizeFloor = (selection.selectedText.length * 0.8).toInt() + 4000
        val maxTokens = minOf(32000, maxOf(configuredBudget, sizeFloor))
        val timeoutMs = maxOf(settings.requestTimeoutMs, thinking.minTimeoutMs, 60000)
        val fullDocText = editor.document.text

        runTransformTask(
            project = project,
            editor = editor,
            psiFile = psiFile,
            selection = selection,
            taskTitle = if (isWholeFile) "DS: 正在为当前文件生成注释..." else "DS: 正在为选中代码生成注释...",
            transientText = "DS: AI 生成注释中...",
            commandTitle = "DS: 生成代码注释",
            successMessage = "DS: 已生成注释 (Ctrl+Z 可撤销)",
            conflictMessage = "DS: 文档在生成注释期间已修改，已取消替换以免覆盖新编辑",
            timeoutMsOverride = timeoutMs,
            maxTokensOverride = maxTokens,
            buildPrompt = {
                buildAdaptiveCommentPrompts(
                    fullDocumentText = fullDocText,
                    languageId = selection.languageId,
                    fileName = selection.fileName,
                    targetCode = selection.selectedText,
                    isWholeFile = isWholeFile,
                    prefixContext = selection.prefixContext,
                    suffixContext = selection.suffixContext,
                )
            },
            postProcess = { raw ->
                var code = PostProcessor.cleanTransformOutput(
                    raw = raw,
                    selectedText = selection.selectedText,
                    isBlockSelection = true,
                    languageId = selection.languageId,
                    hasTrailingCodeOnLine = false,
                )
                code = CodeLexer.cleanDocCommentBlock(code, selection.languageId)
                code = PostProcessor.normalizeForIdeaDocument(code)

                val check = CodeLexer.verifyCodePreserved(
                    origText = selection.selectedText,
                    newText = code,
                    languageId = selection.languageId,
                )
                if (!check.ok) {
                    DsEditorSupport.notify(
                        project,
                        "为保护代码安全已取消替换（模型输出疑似删改或截断了原有代码: ${check.reason}）",
                        NotificationType.WARNING,
                    )
                    return@runTransformTask null
                }
                code
            },
            onRetry = {
                if (project.isDisposed || editor.isDisposed) return@runTransformTask
                if (isWholeFile) {
                    val latest = extractWholeFileTarget(editor, psiFile)
                    if (latest != null) {
                        runCommentGeneration(project, editor, psiFile, latest, true)
                    }
                } else {
                    val doc = editor.document
                    if (selection.startOffset >= 0 &&
                        selection.endOffset <= doc.textLength &&
                        doc.getText(TextRange(selection.startOffset, selection.endOffset)) == selection.selectedText
                    ) {
                        runCommentGeneration(project, editor, psiFile, selection, false)
                    } else {
                        DsEditorSupport.notify(
                            project,
                            "DS: 文档在预览期间已修改，已取消重试以免覆盖新编辑",
                            NotificationType.WARNING,
                        )
                    }
                }
            },
        )
    }

    internal fun executeTransformBackground(
        uri: String,
        transientText: String,
        taskTitle: String,
        indicator: ProgressIndicator,
        runtime: DsRuntimeService,
        cfg: TransportConfig,
        maxTokensOverride: Int,
        timeoutMsOverride: Int,
        buildPrompt: () -> Pair<String, String>,
        postProcess: (String) -> String?,
        onResultReady: (finalCode: String, onEdtComplete: () -> Unit) -> Unit,
        notifyWarning: (String) -> Unit,
        notifyError: (String) -> Unit,
    ) {
        val releaseTransform = runtime.acquireTransform(uri)
        val clearStatus = runtime.showTransientStatus(transientText)
        indicator.isIndeterminate = true
        indicator.text = taskTitle
        indicator.text2 = "等待模型首字响应..."
        var handedOffToEdt = false
        try {
            val (systemMsg, userMsg) = buildPrompt()
            val raw = runtime.transport.requestChat(
                systemMsg = systemMsg,
                userMsg = userMsg,
                cfg = cfg,
                channel = RequestChannel.COMMAND,
                maxTokensOverride = maxTokensOverride,
                timeoutMsOverride = timeoutMsOverride,
                disableStop = true,
                isCancelled = { indicator.isCanceled },
                onProgress = createThrottledProgressReporter(indicator),
            )
            if (raw == null || indicator.isCanceled) return
            if (raw.isBlank()) {
                notifyWarning("模型返回为空，未进行修改")
                return
            }

            val finalCode = postProcess(raw) ?: return
            if (indicator.isCanceled) return
            if (finalCode.isBlank()) {
                notifyWarning("处理后输出为空，未进行修改")
                return
            }

            handedOffToEdt = true
            try {
                onResultReady(finalCode, releaseTransform)
            } catch (t: Throwable) {
                handedOffToEdt = false
                throw t
            }
        } catch (e: ProcessCanceledException) {
            throw e
        } catch (e: CancellationException) {
            throw e
        } catch (t: Throwable) {
            if (!indicator.isCanceled) {
                runtime.telemetry.bumpErrors()
                val msg = (t.message ?: t.javaClass.simpleName).replace('\n', ' ').take(80)
                notifyError("执行失败: $msg")
            }
        } finally {
            if (!handedOffToEdt) {
                releaseTransform()
            }
            clearStatus()
        }
    }

    private fun runTransformTask(
        project: Project,
        editor: Editor,
        psiFile: PsiFile?,
        selection: NormalizedSelection,
        taskTitle: String,
        transientText: String,
        commandTitle: String,
        successMessage: String,
        conflictMessage: String,
        timeoutMsOverride: Int,
        maxTokensOverride: Int,
        buildPrompt: () -> Pair<String, String>,
        postProcess: (String) -> String?,
        onRetry: () -> Unit,
    ) {
        val runtime = DsRuntimeService.getInstance()
        val settings = DsSettingsService.getInstance().state
        val apiKey = DsCredentialStore.resolveApiKey(settings.apiKeyFallback)
        if (apiKey.isEmpty()) {
            DsEditorSupport.notify(
                project,
                "未配置 DeepSeek API Key，请先在设置或右下角控制中心配置。",
                NotificationType.WARNING,
            )
            return
        }
        val cfg = settings.toTransportConfig(apiKey)

        object : Task.Backgroundable(project, taskTitle, true) {
            override fun run(indicator: ProgressIndicator) {
                executeTransformBackground(
                    uri = selection.uri,
                    transientText = transientText,
                    taskTitle = taskTitle,
                    indicator = indicator,
                    runtime = runtime,
                    cfg = cfg,
                    maxTokensOverride = maxTokensOverride,
                    timeoutMsOverride = timeoutMsOverride,
                    buildPrompt = buildPrompt,
                    postProcess = postProcess,
                    onResultReady = { finalCode, onEdtComplete ->
                        val showPreview = DsInlineDiffPreview.shouldShowInteractivePreview(previewBeforeApplyProvider())
                        if (showPreview) {
                            val app = ApplicationManager.getApplication()
                            if (app == null) {
                                onEdtComplete()
                                return@executeTransformBackground
                            }
                            app.invokeLater {
                                try {
                                    if (indicator.isCanceled || project.isDisposed || editor.isDisposed) {
                                        return@invokeLater
                                    }
                                    DsInlineDiffPreview.showPreview(
                                        project = project,
                                        editor = editor,
                                        psiFile = psiFile,
                                        selection = selection,
                                        proposedText = finalCode,
                                        commandTitle = commandTitle,
                                        successMessage = successMessage,
                                        conflictMessage = conflictMessage,
                                        onRetry = onRetry,
                                    )
                                } finally {
                                    onEdtComplete()
                                }
                            }
                        } else {
                            applyReplacementOnEdt(
                                project = project,
                                editor = editor,
                                startOffset = selection.startOffset,
                                endOffset = selection.endOffset,
                                expectedOriginalText = selection.selectedText,
                                replacementText = finalCode,
                                commandTitle = commandTitle,
                                successMessage = successMessage,
                                conflictMessage = conflictMessage,
                                uri = selection.uri,
                                isCancelled = { indicator.isCanceled },
                                onEdtComplete = onEdtComplete,
                            )
                        }
                    },
                    notifyWarning = { msg -> DsEditorSupport.notify(project, msg, NotificationType.WARNING) },
                    notifyError = { msg -> DsEditorSupport.notify(project, msg, NotificationType.ERROR) },
                )
            }
        }.queue()
    }

    fun applyReplacementOnEdt(
        project: Project,
        editor: Editor,
        startOffset: Int,
        endOffset: Int,
        expectedOriginalText: String,
        replacementText: String,
        commandTitle: String,
        successMessage: String,
        conflictMessage: String,
        uri: String = "",
        isCancelled: () -> Boolean = { false },
        onEdtComplete: (() -> Unit)? = null,
    ) {
        val normalized = PostProcessor.normalizeForIdeaDocument(replacementText)
        val app = ApplicationManager.getApplication()
        if (app == null) {
            onEdtComplete?.invoke()
            return
        }
        app.invokeLater {
            try {
                if (isCancelled() || project.isDisposed || editor.isDisposed) return@invokeLater
                val doc = editor.document
                if (!doc.isWritable) {
                    DsEditorSupport.notify(project, "当前文档为只读，无法应用修改", NotificationType.WARNING)
                    return@invokeLater
                }
                if (startOffset < 0 || endOffset > doc.textLength || startOffset > endOffset) {
                    DsEditorSupport.notify(project, conflictMessage, NotificationType.WARNING)
                    return@invokeLater
                }
                val currentText = doc.getText(TextRange(startOffset, endOffset))
                if (currentText != expectedOriginalText) {
                    DsEditorSupport.notify(project, conflictMessage, NotificationType.WARNING)
                    return@invokeLater
                }
                if (normalized == expectedOriginalText) {
                    if (uri.isNotEmpty()) {
                        DsRuntimeService.getInstance().clearLastSuggestionIfUri(uri)
                    }
                    DsEditorSupport.notify(
                        project,
                        "DS: 代码无需修改（输出与原文一致）",
                        NotificationType.INFORMATION,
                    )
                    return@invokeLater
                }

                WriteCommandAction.runWriteCommandAction(
                    project,
                    commandTitle,
                    "com.dsautocomplete",
                    Runnable {
                        doc.replaceString(startOffset, endOffset, normalized)
                        if (!editor.isDisposed) {
                            editor.selectionModel.removeSelection()
                            val newCaret = (startOffset + normalized.length).coerceIn(0, doc.textLength)
                            editor.caretModel.moveToOffset(newCaret)
                        }
                    },
                )
                if (uri.isNotEmpty()) {
                    val editLine = if (doc.lineCount > 0) doc.getLineNumber(startOffset.coerceIn(0, doc.textLength)) else 0
                    val fileName = DsEditorSupport.resolveFileName(DsEditorSupport.resolveFile(editor))
                    DsRuntimeService.getInstance().recentEdits.recordStructuredEdit(
                        uri = uri,
                        fileName = fileName,
                        line = editLine,
                        oldText = expectedOriginalText,
                        newText = normalized,
                        isDelete = normalized.isBlank(),
                        source = "ai_transform",
                    )
                }
                if (!project.isDisposed && !editor.isDisposed && normalized.isNotEmpty()) {
                    val safeStart = startOffset.coerceIn(0, doc.textLength)
                    val endOffsetNew = (safeStart + normalized.length).coerceIn(safeStart, doc.textLength)
                    if (endOffsetNew > safeStart) {
                        val bgColor = JBColor(Color(0xD6, 0xF5, 0xD6), Color(0x23, 0x3F, 0x29))
                        val attrs = TextAttributes(null, bgColor, null, null, Font.PLAIN)
                        val highlighter = editor.markupModel.addRangeHighlighter(
                            safeStart,
                            endOffsetNew,
                            HighlighterLayer.SELECTION - 1,
                            attrs,
                            HighlighterTargetArea.EXACT_RANGE,
                        )
                        AppExecutorUtil.getAppScheduledExecutorService().schedule(
                            {
                                app.invokeLater(
                                    {
                                        if (!project.isDisposed && !editor.isDisposed && highlighter.isValid) {
                                            editor.markupModel.removeHighlighter(highlighter)
                                        }
                                    },
                                    ModalityState.any(),
                                )
                            },
                            HIGHLIGHT_FLASH_MS,
                            TimeUnit.MILLISECONDS,
                        )
                    }
                }
                if (uri.isNotEmpty()) {
                    DsRuntimeService.getInstance().clearLastSuggestionIfUri(uri)
                }
                DsEditorSupport.notify(project, successMessage, NotificationType.INFORMATION)
            } finally {
                onEdtComplete?.invoke()
            }
        }
    }
}
