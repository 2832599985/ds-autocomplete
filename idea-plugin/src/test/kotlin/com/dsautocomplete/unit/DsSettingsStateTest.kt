package com.dsautocomplete.unit

import com.dsautocomplete.core.context.PolyglotContextEngine
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.settings.DsSettingsState
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class DsSettingsStateTest {

    @Test
    fun wholeFileMaxCharsZeroDisablesWholeFileModeWhilePositiveSmallValuesClamp() {
        val zeroState = DsSettingsState().apply {
            wholeFileMaxChars = 0
            maxPrefixChars = 500
            maxSuffixChars = 200
        }
        val zeroOpts = zeroState.toContextOptions()
        assertEquals(0, zeroOpts.wholeFileMaxChars)

        val negativeOpts = DsSettingsState().apply { wholeFileMaxChars = -100 }.toContextOptions()
        assertEquals(0, negativeOpts.wholeFileMaxChars)

        for (smallVal in listOf(1, 500, 1999)) {
            val clampedOpts = DsSettingsState().apply { wholeFileMaxChars = smallVal }.toContextOptions()
            assertTrue(
                clampedOpts.wholeFileMaxChars >= 2000,
                "Expected positive wholeFileMaxChars=$smallVal to clamp >= 2000, got ${clampedOpts.wholeFileMaxChars}",
            )
            assertEquals(2000, clampedOpts.wholeFileMaxChars)
        }

        assertEquals(5000, DsSettingsState().apply { wholeFileMaxChars = 5000 }.toContextOptions().wholeFileMaxChars)

        val earlyMethods = (1..18).joinToString("\n") { i ->
            "    public int earlyHelper$i(int x) { return x + $i; }"
        }
        val trailingMethods = (1..12).joinToString("\n") { i ->
            "    public int trailingHelper$i(int x) { return x * $i; }"
        }
        val marker = "§"
        val markedSrc = """
            package com.acme;

            import java.util.List;

            public class BudgetCheck {
            $earlyMethods
                public int targetMethod(int v) {
                    int out = $marker
                    return out;
                }
            $trailingMethods
            }
        """.trimIndent()
        val caret = markedSrc.indexOf(marker)
        val cleanSrc = markedSrc.removeRange(caret, caret + marker.length)
        assertTrue(cleanSrc.length in 1000..4000, "Fixture length=${cleanSrc.length}")
        val doc = DocumentSnapshot("file:///BudgetCheck.java", "BudgetCheck.java", cleanSrc, "java")

        val disabledFim = PolyglotContextEngine.buildFIM(doc, caret, opts = zeroOpts)
        assertTrue(disabledFim.suffix.length <= 200, "Disabled whole-file mode must cap suffix to 200, got ${disabledFim.suffix.length}")
        assertFalse(disabledFim.prompt.contains("earlyHelper1("), "Disabled whole-file mode must window prefix:\n${disabledFim.prompt}")

        val enabledOpts = DsSettingsState().apply {
            wholeFileMaxChars = 12000
            maxPrefixChars = 500
            maxSuffixChars = 200
        }.toContextOptions()
        assertEquals(12000, enabledOpts.wholeFileMaxChars)
        val enabledFim = PolyglotContextEngine.buildFIM(doc, caret, opts = enabledOpts)
        assertTrue(enabledFim.suffix.length > 200, "Enabled whole-file mode must keep full suffix, got ${enabledFim.suffix.length}")
        assertTrue(enabledFim.prompt.contains("earlyHelper1("), "Enabled whole-file mode must keep full prefix")
    }
}
