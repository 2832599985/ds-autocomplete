package com.dsautocomplete.core.model

data class ModelOption(
    val label: String,
    val description: String,
    val value: String,
)

enum class CompletionLengthMode(
    val value: String,
    val label: String,
    val shortLabel: String,
    val description: String,
) {
    SMART(
        value = "smart",
        label = "Smart (智能精简)",
        shortLabel = "Smart",
        description = "按光标位置自适应补 1~2 句或单个逻辑块，拒绝刷屏（默认）",
    ),
    LINE(
        value = "line",
        label = "Line (单句极简)",
        shortLabel = "Line",
        description = "仅补全当前行或单条完整语句，极速低干扰",
    ),
    BLOCK(
        value = "block",
        label = "Block (完整多行)",
        shortLabel = "Block",
        description = "允许连续生成完整多行方法或长代码段",
    );

    companion object {
        fun resolve(raw: String?): CompletionLengthMode = when (raw?.trim()?.lowercase()) {
            "line", "single", "single_line" -> LINE
            "block", "full", "multiline" -> BLOCK
            else -> SMART
        }
    }
}

enum class CompletionGranularity {
    SINGLE_LINE,
    INLINE_STATEMENT,
    SHORT_STATEMENT,
    SINGLE_BLOCK,
    FULL_BLOCK,
}

data class CompletionScopePlan(
    val granularity: CompletionGranularity,
    val maxTokens: Int,
    val multiLine: Boolean,
    val maxStatements: Int = 0,
    val maxNonEmptyLines: Int = 0,
    val stopOnBalancedStatement: Boolean = false,
    val stopOnBalancedDoubleNewline: Boolean = true,
    val singleMemberBlock: Boolean = false,
    val promptScopeHint: String = "",
    val suppressDuplicateMain: Boolean = false,
)

enum class ThinkingLevel(
    val value: String,
    val label: String,
    val shortLabel: String,
    val description: String,
    val thinkingType: String,
    val effort: String,
    val defaultMaxTokens: Int,
    val minTimeoutMs: Int,
) {
    FAST(
        value = "fast",
        label = "Fast (极速)",
        shortLabel = "Fast",
        description = "关闭思考 · 0 推理延迟，最省 token（默认）",
        thinkingType = "disabled",
        effort = "none",
        defaultMaxTokens = 8000,
        minTimeoutMs = 12000,
    ),
    LOW(
        value = "low",
        label = "Low (轻量)",
        shortLabel = "Low",
        description = "轻量思考 · 快速简短推理，兼顾速度与准确率",
        thinkingType = "enabled",
        effort = "low",
        defaultMaxTokens = 12000,
        minTimeoutMs = 20000,
    ),
    MEDIUM(
        value = "medium",
        label = "Medium (中等)",
        shortLabel = "Med",
        description = "中等思考 · 均衡推理，适合常规修改与生成注释",
        thinkingType = "enabled",
        effort = "medium",
        defaultMaxTokens = 14000,
        minTimeoutMs = 25000,
    ),
    HIGH(
        value = "high",
        label = "High (深度)",
        shortLabel = "High",
        description = "深度思考 · 高强度推理，适合复杂重构与找 Bug",
        thinkingType = "enabled",
        effort = "high",
        defaultMaxTokens = 16000,
        minTimeoutMs = 35000,
    ),
    MAX(
        value = "max",
        label = "Max (极限)",
        shortLabel = "Max",
        description = "极限思考 · 最高强度推理，适合疑难算法与多步逻辑",
        thinkingType = "enabled",
        effort = "max",
        defaultMaxTokens = 16000,
        minTimeoutMs = 45000,
    );

    companion object {
        private val aliases: Map<String, ThinkingLevel> = mapOf(
            "" to FAST,
            "fast" to FAST,
            "none" to FAST,
            "off" to FAST,
            "disabled" to FAST,
            "med" to FAST,
            "minimal" to LOW,
            "low" to LOW,
            "medium" to MEDIUM,
            "high" to HIGH,
            "xhigh" to HIGH,
            "max" to MAX,
        )

        fun resolve(raw: String?): ThinkingLevel {
            val key = raw?.trim()?.lowercase() ?: ""
            return aliases[key] ?: FAST
        }
    }
}

data class DocumentPosition(
    val line: Int,
    val character: Int,
) : Comparable<DocumentPosition> {
    override fun compareTo(other: DocumentPosition): Int {
        if (line != other.line) return line.compareTo(other.line)
        return character.compareTo(other.character)
    }
}

data class DocumentSnapshot(
    val uri: String,
    val fileName: String,
    val text: String,
    val languageId: String,
) {
    val normalizedText: String by lazy(LazyThreadSafetyMode.PUBLICATION) {
        if ('\r' in text) text.replace("\r\n", "\n").replace("\r", "\n") else text
    }

    val lines: List<String> by lazy(LazyThreadSafetyMode.PUBLICATION) {
        normalizedText.split('\n')
    }

    private val lineStarts: IntArray by lazy(LazyThreadSafetyMode.PUBLICATION) {
        val ls = lines
        val starts = IntArray(ls.size)
        var offset = 0
        for (i in ls.indices) {
            starts[i] = offset
            offset += ls[i].length + 1
        }
        starts
    }

    val lineCount: Int
        get() = lines.size

    fun lineAt(line: Int): String = if (line in lines.indices) lines[line] else ""

    fun offsetAt(pos: DocumentPosition): Int {
        if (pos.line < 0) return 0
        if (pos.line >= lines.size) return normalizedText.length
        val lineText = lines[pos.line]
        val col = pos.character.coerceIn(0, lineText.length)
        return lineStarts[pos.line] + col
    }

    fun positionAt(offset: Int): DocumentPosition {
        val clamped = offset.coerceIn(0, normalizedText.length)
        val starts = lineStarts
        var lo = 0
        var hi = starts.lastIndex
        while (lo <= hi) {
            val mid = (lo + hi) ushr 1
            if (starts[mid] <= clamped) {
                lo = mid + 1
            } else {
                hi = mid - 1
            }
        }
        val line = hi.coerceAtLeast(0)
        val col = (clamped - starts[line]).coerceIn(0, lines[line].length)
        return DocumentPosition(line, col)
    }
}

enum class SuggestInCommentsMode(
    val value: String,
    val label: String,
    val description: String,
) {
    PROSE(
        value = "prose",
        label = "Prose (轻量单行续写注释)",
        description = "在注释行内仅使用单行 FIM 续写注释文本，不强吐多行代码（默认）",
    ),
    OFF(
        value = "off",
        label = "Off (写注释期间静默)",
        description = "在注释行内完全抑制自动补全，仅在注释下方空行按需生成代码",
    ),
    CODE(
        value = "code",
        label = "Code (注释行尾直接生成代码)",
        description = "在注释行尾与注释下方空行均允许触发注释转代码",
    );

    companion object {
        fun resolve(raw: String?): SuggestInCommentsMode = when (raw?.trim()?.lowercase()) {
            "off", "silent", "none", "false" -> OFF
            "code", "full", "true" -> CODE
            else -> PROSE
        }
    }
}

enum class NesPromptFormat(
    val value: String,
    val label: String,
    val description: String,
) {
    JSON(
        value = "json",
        label = "JSON (DeepSeek / OpenAI 通用)",
        description = "结构化 JSON 输出，支持当前文件与跨文件联动修改（默认）",
    ),
    ZETA(
        value = "zeta",
        label = "Zeta (<|editable_region|> 专用窗口)",
        description = "适配 Zeta / Sweep 等微调 Next-Edit 模型的局部可编辑窗口协议",
    );

    companion object {
        fun resolve(raw: String?): NesPromptFormat = when (raw?.trim()?.lowercase()) {
            "zeta", "editable_region" -> ZETA
            else -> JSON
        }
    }
}

data class PostProcessOptions(
    val multiLine: Boolean = true,
    val replacePartialWord: Boolean = false,
    val scopePlan: CompletionScopePlan? = null,
)

data class RecentEdit(
    val uri: String,
    val line: Int,
    val text: String,
    val ts: Long,
    val fileName: String = "",
    val oldText: String = "",
    val isDelete: Boolean = false,
    val source: String = "user",
)

data class ViewportSnippet(
    val uri: String,
    val fileName: String,
    val languageId: String,
    val startLine: Int,
    val endLine: Int,
    val text: String,
    val ts: Long,
)

data class NeighborFileSnapshot(
    val uri: String,
    val fileName: String,
    val languageId: String,
    val text: String,
)

data class BraceLineMetric(
    val openBraceCount: Int,
    val closeBraceCount: Int,
    val braceDelta: Int,
    val openBraceCols: List<Int>,
    val firstCloseCol: Int?,
) {
    internal var endsWithCodeOpenBrace: Boolean = false
    internal var indent: String = ""
    internal var minDepth: Int = 0
}

data class BraceOpenEntry(
    val line: Int,
    val col: Int,
) {
    internal var indent: String = ""
}

class LexerState(
    val quote: Char? = null,
    val templateBacktick: Boolean = false,
    val templateExprBraceStack: MutableList<Int> = mutableListOf(),
    val inBlockComment: Boolean = false,
    val blockCommentIsDoc: Boolean = false,
    val inTextBlock: Boolean = false,
    val inRawStringDelim: String = "",
    val inCsharpVerbatim: Boolean = false,
    val prevTokens: MutableList<String> = mutableListOf(),
) {
    internal var blockCloseDelim: String = ""
    internal var inLineComment: Boolean = false
    internal var inTripleSingle: Boolean = false
    internal var textBlockEscaped: Boolean? = null
    internal var quoteMultiLine: Boolean = false
    internal var quoteEscape: Boolean? = null
    internal var inRegex: Boolean = false
    internal var regexInClass: Boolean = false
    internal var regexHasBody: Boolean = false
    internal var escapeNext: Boolean = false
    internal var lineHasNonWsBefore: Boolean = false

    fun copy(
        quote: Char? = this.quote,
        templateBacktick: Boolean = this.templateBacktick,
        templateExprBraceStack: MutableList<Int> = this.templateExprBraceStack.toMutableList(),
        inBlockComment: Boolean = this.inBlockComment,
        blockCommentIsDoc: Boolean = this.blockCommentIsDoc,
        inTextBlock: Boolean = this.inTextBlock,
        inRawStringDelim: String = this.inRawStringDelim,
        inCsharpVerbatim: Boolean = this.inCsharpVerbatim,
        prevTokens: MutableList<String> = this.prevTokens.toMutableList(),
    ): LexerState {
        return LexerState(
            quote = quote,
            templateBacktick = templateBacktick,
            templateExprBraceStack = templateExprBraceStack,
            inBlockComment = inBlockComment,
            blockCommentIsDoc = blockCommentIsDoc,
            inTextBlock = inTextBlock,
            inRawStringDelim = inRawStringDelim,
            inCsharpVerbatim = inCsharpVerbatim,
            prevTokens = prevTokens,
        ).also { cloned ->
            cloned.blockCloseDelim = this.blockCloseDelim
            cloned.inLineComment = this.inLineComment
            cloned.inTripleSingle = this.inTripleSingle
            cloned.textBlockEscaped = this.textBlockEscaped
            cloned.quoteMultiLine = this.quoteMultiLine
            cloned.quoteEscape = this.quoteEscape
            cloned.inRegex = this.inRegex
            cloned.regexInClass = this.regexInClass
            cloned.regexHasBody = this.regexHasBody
            cloned.escapeNext = this.escapeNext
            cloned.lineHasNonWsBefore = this.lineHasNonWsBefore
        }
    }

    fun deepCopy(): LexerState = copy()

    operator fun component1(): Char? = quote
    operator fun component2(): Boolean = templateBacktick
    operator fun component3(): MutableList<Int> = templateExprBraceStack
    operator fun component4(): Boolean = inBlockComment
    operator fun component5(): Boolean = blockCommentIsDoc
    operator fun component6(): Boolean = inTextBlock
    operator fun component7(): String = inRawStringDelim
    operator fun component8(): Boolean = inCsharpVerbatim
    operator fun component9(): MutableList<String> = prevTokens

    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is LexerState) return false
        return quote == other.quote &&
            templateBacktick == other.templateBacktick &&
            templateExprBraceStack == other.templateExprBraceStack &&
            inBlockComment == other.inBlockComment &&
            blockCommentIsDoc == other.blockCommentIsDoc &&
            inTextBlock == other.inTextBlock &&
            inRawStringDelim == other.inRawStringDelim &&
            inCsharpVerbatim == other.inCsharpVerbatim &&
            prevTokens == other.prevTokens &&
            blockCloseDelim == other.blockCloseDelim &&
            inLineComment == other.inLineComment &&
            inTripleSingle == other.inTripleSingle &&
            textBlockEscaped == other.textBlockEscaped &&
            quoteMultiLine == other.quoteMultiLine &&
            quoteEscape == other.quoteEscape &&
            inRegex == other.inRegex &&
            regexInClass == other.regexInClass &&
            regexHasBody == other.regexHasBody &&
            escapeNext == other.escapeNext &&
            lineHasNonWsBefore == other.lineHasNonWsBefore
    }

    override fun hashCode(): Int {
        var result = quote?.hashCode() ?: 0
        result = 31 * result + templateBacktick.hashCode()
        result = 31 * result + templateExprBraceStack.hashCode()
        result = 31 * result + inBlockComment.hashCode()
        result = 31 * result + blockCommentIsDoc.hashCode()
        result = 31 * result + inTextBlock.hashCode()
        result = 31 * result + inRawStringDelim.hashCode()
        result = 31 * result + inCsharpVerbatim.hashCode()
        result = 31 * result + prevTokens.hashCode()
        result = 31 * result + blockCloseDelim.hashCode()
        result = 31 * result + inLineComment.hashCode()
        result = 31 * result + inTripleSingle.hashCode()
        result = 31 * result + (textBlockEscaped?.hashCode() ?: 0)
        result = 31 * result + quoteMultiLine.hashCode()
        result = 31 * result + (quoteEscape?.hashCode() ?: 0)
        result = 31 * result + inRegex.hashCode()
        result = 31 * result + regexInClass.hashCode()
        result = 31 * result + regexHasBody.hashCode()
        result = 31 * result + escapeNext.hashCode()
        result = 31 * result + lineHasNonWsBefore.hashCode()
        return result
    }

    override fun toString(): String {
        return "LexerState(quote=$quote, templateBacktick=$templateBacktick, " +
            "templateExprBraceStack=$templateExprBraceStack, inBlockComment=$inBlockComment, " +
            "blockCommentIsDoc=$blockCommentIsDoc, inTextBlock=$inTextBlock, " +
            "inRawStringDelim='$inRawStringDelim', inCsharpVerbatim=$inCsharpVerbatim, " +
            "prevTokens=$prevTokens)"
    }
}

data class BraceScanResult(
    val parenDelta: Int,
    val bracketDelta: Int,
    val braceDelta: Int,
    val minParenDepth: Int,
    val minBracketDepth: Int,
    val minBraceDepth: Int,
    val openBraceStack: List<BraceOpenEntry>,
    val unmatchedCloseBraces: Int,
    val lineMetrics: List<BraceLineMetric>,
    val unterminatedString: Boolean,
    val endState: LexerState,
) {
    internal var openBracesCount: Int = 0
    internal var closeBracesCount: Int = 0
    internal var unmatchedCloseEntries: List<BraceOpenEntry> = emptyList()
}

data class BraceContext(
    val isBraceLang: Boolean,
    val inCodeContext: Boolean,
    val prefixEndState: LexerState?,
    val unclosedInnerBraces: Int,
    val innerUnclosedIndent: String,
    val docNetBefore: Int,
    val immediateSuffixStartsClose: Boolean,
    val suffixHasOuterCloseOnly: Boolean,
) {
    internal var computedByAnalyzer: Boolean = false
    internal var localImmediateCloseMatchesPrefix: Boolean = false
    internal var sufLeadingCloses: List<String> = emptyList()
    internal var insideForHeaderBeforeCaret: Boolean = false
    internal var forHeaderParenDepthBeforeCaret: Int = 0
    internal var openBraceCountBeforeCaret: Int = 0
}

data class VerifyResult(
    val ok: Boolean,
    val reason: String = "",
)

object DsConstants {
    const val EXTENSION_VERSION = "1.13.0"
    const val DEFAULT_MODEL = "deepseek-v4.1-flash"
    const val DEFAULT_FIM_URL = "https://api.deepseek.com/beta/completions"

    const val RECENT_EDITS_MAX = 20
    const val RECENT_EDITS_TTL_MS = 120_000L
    const val RECENT_EDITS_BUDGET = 300
    const val STRUCTURED_DIFF_BUDGET = 750

    val AUTO_CLOSE_CLOSERS: Set<Char> = setOf(')', ']', '}', '"', '\'', '`')

    val availableModels: List<ModelOption> = listOf(
        ModelOption(
            label = "DeepSeek V4.1 Flash",
            description = "v4.1 · fast · cheap · default",
            value = "deepseek-v4.1-flash",
        ),
        ModelOption(
            label = "DeepSeek V4 Flash",
            description = "fast · cheap",
            value = "deepseek-v4-flash",
        ),
        ModelOption(
            label = "DeepSeek V4 Pro",
            description = "smart · slower · higher quality",
            value = "deepseek-v4-pro",
        ),
        ModelOption(
            label = "DeepSeek Coder",
            description = "code-specialized · FIM-native",
            value = "deepseek-coder",
        ),
    )

    val C_FAMILY_LANGS: Set<String> = setOf(
        "java", "javascript", "typescript", "javascriptreact", "typescriptreact",
        "go", "rust", "c", "cpp", "csharp", "kotlin", "scala", "swift", "dart",
        "php", "groovy",
    )

    val BRACE_LANGS: Set<String> = C_FAMILY_LANGS + setOf(
        "css", "scss", "less", "json", "jsonc", "proto", "solidity", "zig",
    )

    val HASH_COMMENT_LANGS: Set<String> = setOf(
        "python", "ruby", "shellscript", "bash", "sh", "zsh", "powershell",
        "yaml", "toml", "perl", "r", "dockerfile", "makefile", "php",
        "elixir", "nim", "julia", "coffeescript",
    )

    val SLASH_LINE_EXTRA_LANGS: Set<String> = setOf(
        "scss", "less", "jsonc", "proto", "solidity", "zig",
    )

    val SLASH_BLOCK_EXTRA_LANGS: Set<String> = setOf(
        "css", "scss", "less", "jsonc", "proto", "solidity", "zig",
    )

    val DASH_COMMENT_LANGS: Set<String> = setOf(
        "sql", "lua", "haskell",
    )

    val IMPORT_AT_TOP_BRACE_LANGS: Set<String> = setOf(
        "java", "kotlin", "csharp", "typescript", "javascript", "typescriptreact", "javascriptreact", "go",
    )

    val REGEX_PREFIX_TOKENS: Set<String> = setOf(
        "=", "(", "[", "{", ",", ":", ";", "!", "&", "|", "?", "+", "-", "*", "%", "~", "^", "<", ">",
        "return", "case", "throw", "typeof", "yield", "await", "delete", "void", "in", "instanceof", "new",
        "else", "do", "export", "default", "of",
    )

    val RE_FIM_END: Regex = Regex("<\uFF5Cfim\u2581end\uFF5C>")
    val RE_FIM_BEGIN: Regex = Regex("<\uFF5Cfim\u2581begin\uFF5C>")
    val RE_FIM_HOLE: Regex = Regex("<\uFF5Cfim\u2581hole\uFF5C>")
    val RE_EOS: Regex = Regex("<\uFF5Cend\u2581of\u2581sentence\uFF5C>")
    val RE_EOF: Regex = Regex("<\\|endoftext\\|>")
    val RE_DSML_TAIL: Regex = Regex("</?[\uFF5C|]+DSML[\uFF5C|]+[\\s\\S]*\\z", RegexOption.IGNORE_CASE)
    val RE_CURSOR_TAG: Regex = Regex("</?cursor>", RegexOption.IGNORE_CASE)
    val RE_THINK_CLOSED: Regex = Regex("<think>[\\s\\S]*?</think>", RegexOption.IGNORE_CASE)
    val RE_THINK_UNCLOSED: Regex = Regex("<think>[\\s\\S]*\\z", RegexOption.IGNORE_CASE)
    val RE_THINKING_CLOSED: Regex = Regex("<thinking>[\\s\\S]*?</thinking>", RegexOption.IGNORE_CASE)
    val RE_THINKING_UNCLOSED: Regex = Regex("<thinking>[\\s\\S]*\\z", RegexOption.IGNORE_CASE)
    val RE_GATEWAY_TOKENS: Regex = Regex("<\\|(?:fim_prefix|fim_suffix|fim_middle|file_sep|im_end|EOT)\\|>")
    val RE_MARKDOWN_FENCE: Regex = Regex("```[^\\r\\n]*\\r?\\n?")
    val RE_MULTIBLANK: Regex = Regex("\\n{3,}")
    val RE_EARLY_BOUNDARY: Regex = Regex("[)\\]}'\"\\s,;]\\z")
    val RE_DOUBLENEWLINE_END: Regex = Regex("\\n\\n\\z")
    val RE_ANNOTATION_LINE: Regex = Regex(
        "^\\s*@[A-Za-z_]\\w*(?:\\.[A-Za-z_]\\w*)*(?:\\s*\\([^()\\n]*(?:\\([^()\\n]*\\)[^()\\n]*)*\\))?\\s*$"
    )
    val RE_PY_BLOCK_LINE: Regex = Regex(
        "^\\s*(?:(?:async\\s+)?(?:def|for|with)|class|if|elif|else|while|try|except|finally|match|case)\\b.*:\\s*$"
    )
    val RE_CODE_STATEMENT_START: Regex = Regex(
        "^(?:(?:return|import|from|def|class|const|let|var|function|if|for|while|async|await|print|func|fn|pub|package|try|with|raise|throw|yield|export|public|private|static|protected|final|switch)\\b|[A-Za-z_\$][\\w\$.<>\\[\\]?, ]*\\s+[A-Za-z_\$][\\w\$]*\\s*(?:=|;)|[A-Za-z_\$][\\w\$.]*\\s*(?:[-+*/]?=(?!=)|\\())"
    )
    val RE_INCOMPLETE_TAIL: Regex = Regex(
        "(?:[=*/%<!&|^~?.\\\\:]|(?<!\\+)\\+|(?<!-)-|(?<!<\\/[A-Za-z0-9_.:-]{0,64}|<[A-Za-z_][A-Za-z0-9_.:-]{0,64}(?:\\s[^<>|&\\n]{0,64})?|/)>|=>|->|\\b(?:return|await|throw|typeof|yield|new|case|delete|void|in|instanceof|of|else|and|or|not|const|let|var|val|mut|func|fn|def|class|struct|enum|trait|impl|type|interface|import|from|export|async|if|elif|for|while|with|match|switch|catch))\\z"
    )
    val RE_EARLY_COLON_CASE: Regex = Regex(
        "(?:^|\\n)[ \\t]*(?:case\\b[^:\\n]*|default):\\z"
    )
    val RE_JAVADOC_INLINE_CODE: Regex = Regex(
        "\\{@(?:code|literal)(\\s+)((?:[^{}]|\\{[^{}]*\\})*)\\}"
    )
    val RE_JAVADOC_LINK: Regex = Regex(
        "\\{@link(?:plain)?\\s+(?:[^#}\\s(<]*#)?([^}\\s(<]+(?:<[^>\\n]*>)?(?:\\([^)\\n]*\\))?)(?:\\s+([^}]*?))?\\s*\\}"
    )
    val RE_JAVADOC_HTML_TAG: Regex = Regex(
        "</?(?:p|br|ul|ol|li|pre|code|em|strong|b|i)\\s*/?>",
        RegexOption.IGNORE_CASE,
    )

    private val LANGUAGE_ALIASES: Map<String, String> = mapOf(
        "java" to "java",
        "kotlin" to "kotlin",
        "kt" to "kotlin",
        "kts" to "kotlin",
        "python" to "python",
        "py" to "python",
        "pyi" to "python",
        "pyw" to "python",
        "typescript" to "typescript",
        "ts" to "typescript",
        "mts" to "typescript",
        "cts" to "typescript",
        "typescript jsx" to "typescriptreact",
        "typescriptreact" to "typescriptreact",
        "tsx" to "typescriptreact",
        "javascript" to "javascript",
        "ecmascript 6" to "javascript",
        "es6" to "javascript",
        "js" to "javascript",
        "mjs" to "javascript",
        "cjs" to "javascript",
        "javascript jsx" to "javascriptreact",
        "jsx harmony" to "javascriptreact",
        "javascriptreact" to "javascriptreact",
        "jsx" to "javascriptreact",
        "go" to "go",
        "golang" to "go",
        "rust" to "rust",
        "rs" to "rust",
        "c++" to "cpp",
        "cpp" to "cpp",
        "cc" to "cpp",
        "cxx" to "cpp",
        "hpp" to "cpp",
        "hxx" to "cpp",
        "hh" to "cpp",
        "objectivec" to "cpp",
        "objective-c" to "cpp",
        "objectivec++" to "cpp",
        "objc" to "cpp",
        "c" to "c",
        "h" to "c",
        "c#" to "csharp",
        "csharp" to "csharp",
        "cs" to "csharp",
        "scala" to "scala",
        "sc" to "scala",
        "groovy" to "groovy",
        "gradle" to "groovy",
        "swift" to "swift",
        "dart" to "dart",
        "php" to "php",
        "ruby" to "ruby",
        "rb" to "ruby",
        "json" to "json",
        "json5" to "jsonc",
        "jsonc" to "jsonc",
        "yaml" to "yaml",
        "yml" to "yaml",
        "toml" to "toml",
        "sql" to "sql",
        "mysql" to "sql",
        "postgresql" to "sql",
        "sqlite" to "sql",
        "tsql" to "sql",
        "pl/sql" to "sql",
        "oracle" to "sql",
        "shell script" to "shellscript",
        "shellscript" to "shellscript",
        "bash" to "shellscript",
        "sh" to "shellscript",
        "zsh" to "shellscript",
        "powershell" to "powershell",
        "ps1" to "powershell",
        "psm1" to "powershell",
        "xml" to "xml",
        "xhtml" to "xml",
        "html" to "html",
        "htm" to "html",
        "svg" to "svg",
        "vue" to "vue",
        "svelte" to "svelte",
        "css" to "css",
        "scss" to "scss",
        "less" to "less",
        "markdown" to "markdown",
        "md" to "markdown",
        "dockerfile" to "dockerfile",
        "makefile" to "makefile",
        "gnu makefile" to "makefile",
        "lua" to "lua",
        "haskell" to "haskell",
        "hs" to "haskell",
        "perl" to "perl",
        "pl" to "perl",
        "r" to "r",
        "proto" to "proto",
        "protobuf" to "proto",
        "solidity" to "solidity",
        "sol" to "solidity",
        "zig" to "zig",
        "elixir" to "elixir",
        "ex" to "elixir",
        "exs" to "elixir",
        "nim" to "nim",
        "julia" to "julia",
        "jl" to "julia",
        "coffeescript" to "coffeescript",
        "coffee" to "coffeescript",
        "plain_text" to "plaintext",
        "text" to "plaintext",
        "txt" to "plaintext",
    )

    fun commentPrefix(languageId: String): String {
        val lang = normalizeLanguageId(languageId)
        if (lang in C_FAMILY_LANGS) return "//"
        if (lang in DASH_COMMENT_LANGS) return "--"
        return "#"
    }

    fun indentWidth(ws: String, tabCols: Int = 4): Int {
        var w = 0
        for (ch in ws) {
            w += if (ch == '\t') tabCols else 1
        }
        return w
    }

    fun normalizeLanguageId(langOrExtension: String): String {
        val raw = langOrExtension.trim().lowercase()
        if (raw.isEmpty()) return ""
        LANGUAGE_ALIASES[raw]?.let { return it }
        val dotIdx = raw.lastIndexOf('.')
        if (dotIdx >= 0 && dotIdx + 1 < raw.length) {
            val ext = raw.substring(dotIdx + 1)
            LANGUAGE_ALIASES[ext]?.let { return it }
        }
        return raw
    }

    /**
     * Checks whether [querySuffix] matches [entrySuffix] either identically or after the IDE
     * automatically inserted 1..2 closing delimiters (`)`, `]`, `}`, `"`, `'`, `` ` ``).
     */
    fun isAutoCloseCompatibleSuffix(entrySuffix: String, querySuffix: String): Pair<Boolean, String> {
        if (entrySuffix == querySuffix) return true to ""
        if (querySuffix.length > entrySuffix.length && querySuffix.length - entrySuffix.length <= 2) {
            val added = querySuffix.substring(0, querySuffix.length - entrySuffix.length)
            if (querySuffix.substring(added.length) == entrySuffix &&
                added.all { it in AUTO_CLOSE_CLOSERS }
            ) {
                return true to added
            }
        }
        return false to ""
    }

    fun trimAddedAutoCloser(text: String, addedCloser: String): String {
        if (addedCloser.isEmpty() || text.isEmpty()) return text
        if ('\n' !in text && text.endsWith(addedCloser)) {
            return text.substring(0, text.length - addedCloser.length)
        }
        return text
    }

    /**
     * Fine-grained sub-word splitter for `acceptWord` (`Ctrl+Right`), splitting camelCase,
     * PascalCase, acronyms (`HTTPClient` -> `HTTP` + `Client`), and punctuation while keeping
     * `snake_case` and CJK words intact.
     */
    fun splitNextAcceptWord(full: String): Pair<String, String> {
        if (full.isEmpty()) return "" to ""
        var wsEnd = 0
        while (wsEnd < full.length && full[wsEnd].isWhitespace()) wsEnd++
        val leadWs = full.substring(0, wsEnd)
        val rest = full.substring(wsEnd)
        if (rest.isEmpty()) return full to ""

        val c0 = rest[0]
        var token: String
        if (c0 in 'A'..'Z' || c0 in 'a'..'z' || c0 in '0'..'9' || c0 == '_' || c0 == '$') {
            var end = 1
            while (end < rest.length) {
                val prev = rest[end - 1]
                val cur = rest[end]
                val isIdent = cur in 'A'..'Z' || cur in 'a'..'z' || cur in '0'..'9' || cur == '_' || cur == '$'
                if (!isIdent) break
                // camelCase boundary: lower/digit -> Upper (`computeTotal` -> `compute` | `Total`)
                if ((prev in 'a'..'z' || prev in '0'..'9') && cur in 'A'..'Z') break
                // Acronym boundary: Upper -> Upper followed by lower (`HTTPClient` -> `HTTP` | `Client`)
                if (prev in 'A'..'Z' && cur in 'A'..'Z' && end + 1 < rest.length && rest[end + 1] in 'a'..'z') {
                    break
                }
                end++
            }
            token = rest.substring(0, end)
        } else if (c0.code > 0x7F && Character.isLetterOrDigit(c0)) {
            var end = 1
            while (end < rest.length && rest[end].code > 0x7F && Character.isLetterOrDigit(rest[end])) {
                end++
            }
            token = rest.substring(0, end)
        } else {
            val two = if (rest.length >= 2) rest.substring(0, 2) else ""
            token = if (two in setOf("->", "=>", "::", "==", "!=", "<=", ">=", "&&", "||", "?.", "?:")) {
                two
            } else {
                rest.substring(0, 1)
            }
        }

        val consumed = leadWs.length + token.length
        val after = full.substring(consumed)
        val trailingSpace = if (after.startsWith(" ")) " " else ""
        return (leadWs + token + trailingSpace) to after.substring(trailingSpace.length)
    }
}
