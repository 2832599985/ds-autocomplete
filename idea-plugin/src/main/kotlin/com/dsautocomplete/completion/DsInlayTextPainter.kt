package com.dsautocomplete.completion

import com.intellij.ide.ui.UISettings
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.editor.colors.EditorFontType
import com.intellij.openapi.editor.impl.ComplementaryFontsRegistry
import com.intellij.openapi.editor.impl.FontInfo
import com.intellij.util.ui.UIUtil
import java.awt.Font
import java.awt.Graphics
import java.awt.Graphics2D
import java.awt.font.FontRenderContext

/**
 * Renders mixed Latin + CJK inlay text using IntelliJ's editor font fallback chain
 * ([ComplementaryFontsRegistry] -> [UIUtil.getFontWithFallback] -> logical composite fonts)
 * so physical monospace editor fonts (such as JetBrains Mono) never paint missing-glyph tofu boxes (`▯`).
 */
internal object DsInlayTextPainter {
    internal data class FontRun(
        val text: String,
        val font: Font,
    )

    internal fun splitFontRuns(
        text: String,
        primaryFont: Font,
        fallbackResolver: (Int) -> Font,
    ): List<FontRun> {
        if (text.isEmpty()) return emptyList()
        val runs = ArrayList<FontRun>(4)
        val buf = StringBuilder()
        var currentFont: Font? = null
        var currentIsPrimary = true
        val fallbackCache = ArrayList<Font>(2)

        var i = 0
        while (i < text.length) {
            val cp = text.codePointAt(i)
            val charCount = Character.charCount(cp)
            val targetIsPrimary: Boolean
            val targetFont: Font
            when {
                Character.isWhitespace(cp) -> {
                    targetIsPrimary = if (currentFont == null) true else currentIsPrimary
                    targetFont = currentFont ?: primaryFont
                }
                primaryFont.canDisplay(cp) -> {
                    targetIsPrimary = true
                    targetFont = primaryFont
                }
                else -> {
                    targetIsPrimary = false
                    val cached = fallbackCache.firstOrNull { it.canDisplay(cp) }
                    targetFont = if (cached != null) {
                        cached
                    } else {
                        val resolved = fallbackResolver(cp)
                        if (resolved !== primaryFont) fallbackCache.add(resolved)
                        resolved
                    }
                }
            }
            // Note: Font.equals() ignores Font2D fallback chains (e.g. Font == FontUIResource with same name/size/style),
            // so we must track primary vs fallback state and concrete Font subclass in addition to Font equality.
            val sameRun = currentFont != null &&
                targetIsPrimary == currentIsPrimary &&
                (targetFont === currentFont || (targetFont.javaClass == currentFont.javaClass && targetFont == currentFont))
            if (currentFont == null) {
                currentFont = targetFont
                currentIsPrimary = targetIsPrimary
            } else if (!sameRun) {
                runs.add(FontRun(buf.toString(), currentFont))
                buf.setLength(0)
                currentFont = targetFont
                currentIsPrimary = targetIsPrimary
            }
            buf.appendCodePoint(cp)
            i += charCount
        }
        if (buf.isNotEmpty() && currentFont != null) {
            runs.add(FontRun(buf.toString(), currentFont))
        }
        return runs
    }

    internal fun resolveDisplayableFallbackFont(
        codePoint: Int,
        primaryFont: Font,
        preferredFallback: Font? = null,
    ): Font {
        if (preferredFallback != null && preferredFallback !== primaryFont && preferredFallback.canDisplay(codePoint)) {
            return preferredFallback
        }
        val plainPrimary = if (primaryFont.style != Font.PLAIN) primaryFont.deriveFont(Font.PLAIN) else primaryFont
        val uiFallback = try {
            UIUtil.getFontWithFallback(plainPrimary)
        } catch (_: Throwable) {
            null
        }
        if (uiFallback != null && uiFallback !== primaryFont && uiFallback.canDisplay(codePoint)) {
            return uiFallback
        }
        val sizePx = primaryFont.size.coerceAtLeast(10)
        val size2D = if (primaryFont.size2D > 0f) primaryFont.size2D else sizePx.toFloat()
        val candidates = arrayOf(
            Font(Font.DIALOG, Font.PLAIN, sizePx).deriveFont(size2D),
            Font(Font.SANS_SERIF, Font.PLAIN, sizePx).deriveFont(size2D),
            Font(Font.MONOSPACED, Font.PLAIN, sizePx).deriveFont(size2D),
        )
        for (candidate in candidates) {
            if (candidate !== primaryFont && candidate.canDisplay(codePoint)) {
                return candidate
            }
        }
        return preferredFallback ?: primaryFont
    }

    private fun resolveEditorFallbackFont(
        editor: Editor,
        codePoint: Int,
        primaryFont: Font,
        frc: FontRenderContext?,
    ): Font {
        val registryFont = try {
            ComplementaryFontsRegistry.getFontAbleToDisplay(
                codePoint,
                Font.PLAIN,
                editor.colorsScheme.fontPreferences,
                frc,
            ).font
        } catch (_: Throwable) {
            null
        }
        return resolveDisplayableFallbackFont(codePoint, primaryFont, registryFont)
    }

    private fun resolveFontRenderContext(editor: Editor, g: Graphics?): FontRenderContext? {
        if (g is Graphics2D) {
            return g.fontRenderContext
        }
        return try {
            FontInfo.getFontRenderContext(editor.contentComponent)
        } catch (_: Throwable) {
            null
        }
    }

    fun measureWidth(
        editor: Editor,
        text: String,
        fontType: EditorFontType,
        g: Graphics? = null,
    ): Int {
        if (text.isEmpty()) return 0
        val primaryFont = editor.colorsScheme.getFont(fontType)
        val frc = resolveFontRenderContext(editor, g)
        val runs = splitFontRuns(text, primaryFont) { cp ->
            resolveEditorFallbackFont(editor, cp, primaryFont, frc)
        }
        var width = 0
        for (run in runs) {
            val fm = g?.getFontMetrics(run.font) ?: editor.contentComponent.getFontMetrics(run.font)
            width += fm.stringWidth(run.text)
        }
        return width
    }

    fun drawText(
        editor: Editor,
        g: Graphics,
        text: String,
        fontType: EditorFontType,
        startX: Int,
        baselineY: Int,
    ) {
        if (text.isEmpty()) return
        try {
            UISettings.setupAntialiasing(g)
        } catch (_: Throwable) {
        }
        val primaryFont = editor.colorsScheme.getFont(fontType)
        val frc = resolveFontRenderContext(editor, g)
        val runs = splitFontRuns(text, primaryFont) { cp ->
            resolveEditorFallbackFont(editor, cp, primaryFont, frc)
        }
        var curX = startX
        for (run in runs) {
            g.font = run.font
            g.drawString(run.text, curX, baselineY)
            curX += g.getFontMetrics(run.font).stringWidth(run.text)
        }
    }
}
