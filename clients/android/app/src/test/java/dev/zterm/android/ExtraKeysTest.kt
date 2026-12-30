package dev.zterm.android

import org.junit.Assert.assertEquals
import org.junit.Test

/** M2 item 6: ported extra-key modifier logic (mirrors rust-gui extra_keys.rs). */
class ExtraKeysTest {
    @Test
    fun plainPassthrough() =
        assertEquals("a", ExtraKeys.applyModifiers("a", false, false, false))

    @Test
    fun shiftUpperCases() =
        assertEquals("A", ExtraKeys.applyModifiers("a", true, false, false))

    @Test
    fun shiftMapsSymbols() =
        assertEquals("!", ExtraKeys.applyModifiers("1", true, false, false))

    @Test
    fun ctrlLetterToControlCode() =
        assertEquals("\u0003", ExtraKeys.applyModifiers("c", false, true, false))

    @Test
    fun ctrlSpaceToNul() =
        assertEquals("\u0000", ExtraKeys.applyModifiers(" ", false, true, false))

    @Test
    fun ctrlBracketToEsc() =
        assertEquals("\u001b", ExtraKeys.applyModifiers("[", false, true, false))

    @Test
    fun altPrefixesEsc() =
        assertEquals("\u001ba", ExtraKeys.applyModifiers("a", false, false, true))

    @Test
    fun shiftArrowGetsModifierCode() =
        assertEquals("\u001b[1;2A", ExtraKeys.applyModifiers("\u001b[A", true, false, false))

    @Test
    fun ctrlTildeKeyGetsModifierCode() =
        assertEquals("\u001b[3;5~", ExtraKeys.applyModifiers("\u001b[3~", false, true, false))

    @Test
    fun shiftTabIsBacktab() =
        assertEquals("\u001b[Z", ExtraKeys.applyModifiers("\t", true, false, false))

    @Test
    fun shiftAltTabIsAltBacktab() =
        assertEquals("\u001b\u001b[Z", ExtraKeys.applyModifiers("\t", true, false, true))

    @Test
    fun layoutsMatchRustGui() {
        assertEquals(2, ExtraKeys.layoutRows(ExtraKeysLayout.DEFAULT).size)
        assertEquals(2, ExtraKeys.layoutRows(ExtraKeysLayout.CODING).size)
        assertEquals(1, ExtraKeys.layoutRows(ExtraKeysLayout.COMPACT).size)
        assertEquals(0, ExtraKeys.layoutRows(ExtraKeysLayout.HIDDEN).size)
    }
}