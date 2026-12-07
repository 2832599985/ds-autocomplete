package com.dsautocomplete.completion

import com.intellij.codeInsight.inline.completion.InlineCompletionFontUtils
import com.intellij.codeInsight.inline.completion.elements.InlineCompletionElement
import com.intellij.codeInsight.inline.completion.elements.InlineCompletionGrayTextElement
import com.intellij.codeInsight.inline.completion.elements.InlineCompletionTextElement
import com.intellij.lang.Language
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.runReadActionBlocking
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.editor.colors.EditorColorsManager
import com.intellij.openapi.editor.markup.TextAttributes
import com.intellij.openapi.fileTypes.SyntaxHighlighterFactory
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.VirtualFile
import java.awt.Color
import java.awt.Font

/**
 * Converts a multi-line or single-line ghost-text completion string into syntax-highlighted
 * [InlineCompletionElement] tokens using IntelliJ's native [SyntaxHighlighterFactory] lexer,
 * blending token foreground hues at 52% opacity over the editor background so ghost text stays
 * unmistakably translucent while preserving keyword/string/comment syntax cues like Cursor Tab.
 */
object DsSyntaxHighlighter {
    private const val MAX_HIGHLIGHT_CHARS = 2400
    private const val MAX_ELEMENTS = 180

    fun buildElements(
        text: String,
        language: Language?,
        project: Project?,
        virtualFile: VirtualFile?,
        enabled: Boolean,
    ): List<InlineCompletionElement> {
        if (text.isEmpty()) return emptyList()
        if (!enabled || language == null || text.length > MAX_HIGHLIGHT_CHARS) {
            return listOf(InlineCompletionGrayTextElement(text))
        }

        val highlighter = try {
            val app = ApplicationManager.getApplication()
            if (app != null && !app.isReadAccessAllowed) {
                runReadActionBlocking {
                    SyntaxHighlighterFactory.getSyntaxHighlighter(language, project, virtualFile)
                }
            } else {
                SyntaxHighlighterFactory.getSyntaxHighlighter(language, project, virtualFile)
            }
        } catch (_: Throwable) {
            null
        } ?: return listOf(InlineCompletionGrayTextElement(text))

        return try {
            val lexer = highlighter.highlightingLexer
            lexer.start(text)
            val elements = ArrayList<InlineCompletionElement>(32)
            while (true) {
                val tokenType = lexer.tokenType ?: break
                val start = lexer.tokenStart
                val end = lexer.tokenEnd
                if (end > start) {
                    val piece = text.substring(start, end)
                    val keys = highlighter.getTokenHighlights(tokenType)
                    if (elements.size >= MAX_ELEMENTS) {
                        val tail = text.substring(start)
                        elements.add(InlineCompletionGrayTextElement(tail))
                        break
                    }
                    if (keys.isEmpty() || piece.isBlank()) {
                        elements.add(InlineCompletionGrayTextElement(piece))
                    } else {
                        elements.add(
                            InlineCompletionTextElement(piece) { editor ->
                                resolveGhostTokenAttributes(editor, keys)
                            },
                        )
                    }
                }
                lexer.advance()
            }
            if (elements.isEmpty()) listOf(InlineCompletionGrayTextElement(text)) else elements
        } catch (_: Throwable) {
            listOf(InlineCompletionGrayTextElement(text))
        }
    }

    private fun resolveGhostTokenAttributes(
        editor: Editor,
        keys: Array<out com.intellij.openapi.editor.colors.TextAttributesKey>,
    ): TextAttributes {
        val scheme = editor.colorsScheme
        val fallbackGray = try {
            InlineCompletionFontUtils.color(editor)
        } catch (_: Throwable) {
            Color(128, 128, 128)
        }
        val bg = scheme.defaultBackground

        var tokenFg: Color? = null
        for (k in keys) {
            val attr = scheme.getAttributes(k)
            if (attr?.foregroundColor != null) {
                tokenFg = attr.foregroundColor
                break
            }
        }
        val blendedFg = if (tokenFg != null) blendColor(tokenFg, bg, 0.52) else fallbackGray
        val fontStyle = try {
            InlineCompletionFontUtils.attributes(editor).fontType
        } catch (_: Throwable) {
            Font.ITALIC
        }
        return TextAttributes(blendedFg, null, null, null, fontStyle)
    }

    internal fun blendColor(fg: Color, bg: Color, alpha: Double): Color {
        val a = alpha.coerceIn(0.15, 0.90)
        val r = (fg.red * a + bg.red * (1.0 - a)).toInt().coerceIn(0, 255)
        val g = (fg.green * a + bg.green * (1.0 - a)).toInt().coerceIn(0, 255)
        val b = (fg.blue * a + bg.blue * (1.0 - a)).toInt().coerceIn(0, 255)
        return Color(r, g, b)
    }
}
