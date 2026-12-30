package dev.zterm.android

/**
 * Extra-keys layouts and modifier encoding ported from rust-gui `extra_keys.rs`.
 * Sequences are sent to the PTY exactly as the Rust GUI does.
 */

enum class ExtraKeyMod { SHIFT, CTRL, ALT }

data class ExtraKeyDef(val label: String, val seq: String?, val modifier: ExtraKeyMod?)

enum class ExtraKeysLayout { DEFAULT, CODING, COMPACT, HIDDEN }

object ExtraKeys {
    private val DEFAULT_ROWS: List<List<ExtraKeyDef>> = listOf(
        listOf(
            ExtraKeyDef("ESC", "\u001b", null),
            ExtraKeyDef("/", "/", null),
            ExtraKeyDef("-", "-", null),
            ExtraKeyDef("|", "|", null),
            ExtraKeyDef("HOME", "\u001b[H", null),
            ExtraKeyDef("↑", "\u001b[A", null),
            ExtraKeyDef("END", "\u001b[F", null),
            ExtraKeyDef("PGUP", "\u001b[5~", null),
        ),
        listOf(
            ExtraKeyDef("TAB", "\t", null),
            ExtraKeyDef("SHIFT", null, ExtraKeyMod.SHIFT),
            ExtraKeyDef("CTRL", null, ExtraKeyMod.CTRL),
            ExtraKeyDef("ALT", null, ExtraKeyMod.ALT),
            ExtraKeyDef("←", "\u001b[D", null),
            ExtraKeyDef("↓", "\u001b[B", null),
            ExtraKeyDef("→", "\u001b[C", null),
            ExtraKeyDef("PGDN", "\u001b[6~", null),
        ),
    )

    private val CODING_ROWS: List<List<ExtraKeyDef>> = listOf(
        listOf(
            ExtraKeyDef("ESC", "\u001b", null),
            ExtraKeyDef("|", "|", null),
            ExtraKeyDef("~", "~", null),
            ExtraKeyDef("/", "/", null),
            ExtraKeyDef("-", "-", null),
            ExtraKeyDef("↑", "\u001b[A", null),
            ExtraKeyDef("$", "$", null),
            ExtraKeyDef("⏎", "\r", null),
        ),
        listOf(
            ExtraKeyDef("TAB", "\t", null),
            ExtraKeyDef("SHIFT", null, ExtraKeyMod.SHIFT),
            ExtraKeyDef("CTRL", null, ExtraKeyMod.CTRL),
            ExtraKeyDef("ALT", null, ExtraKeyMod.ALT),
            ExtraKeyDef("←", "\u001b[D", null),
            ExtraKeyDef("↓", "\u001b[B", null),
            ExtraKeyDef("→", "\u001b[C", null),
            ExtraKeyDef("PGDN", "\u001b[6~", null),
        ),
    )

    private val COMPACT_ROWS: List<List<ExtraKeyDef>> = listOf(
        listOf(
            ExtraKeyDef("ESC", "\u001b", null),
            ExtraKeyDef("TAB", "\t", null),
            ExtraKeyDef("SHIFT", null, ExtraKeyMod.SHIFT),
            ExtraKeyDef("CTRL", null, ExtraKeyMod.CTRL),
            ExtraKeyDef("ALT", null, ExtraKeyMod.ALT),
            ExtraKeyDef("/", "/", null),
            ExtraKeyDef("↑", "\u001b[A", null),
            ExtraKeyDef("↓", "\u001b[B", null),
        ),
    )

    fun layoutRows(layout: ExtraKeysLayout): List<List<ExtraKeyDef>> = when (layout) {
        ExtraKeysLayout.DEFAULT -> DEFAULT_ROWS
        ExtraKeysLayout.CODING -> CODING_ROWS
        ExtraKeysLayout.COMPACT -> COMPACT_ROWS
        ExtraKeysLayout.HIDDEN -> emptyList()
    }

    private fun shiftSymbol(ch: Char): Char = when (ch) {
        '/' -> '?'
        '-' -> '_'
        '=' -> '+'
        '[' -> '{'
        ']' -> '}'
        '\\' -> '|'
        ';' -> ':'
        '\'' -> '"'
        ',' -> '<'
        '.' -> '>'
        '`' -> '~'
        '1' -> '!'
        '2' -> '@'
        '3' -> '#'
        '4' -> '$'
        '5' -> '%'
        '6' -> '^'
        '7' -> '&'
        '8' -> '*'
        '9' -> '('
        '0' -> ')'
        else -> ch
    }

    /** Port of rust-gui apply_modifiers_to_input. */
    fun applyModifiers(data: String, shift: Boolean, ctrl: Boolean, alt: Boolean): String {
        if (!shift && !ctrl && !alt) return data
        if (data == "\t" && shift && !ctrl) {
            return if (alt) "\u001b\u001b[Z" else "\u001b[Z"
        }
        var result = data
        val modCode = 1 + (if (shift) 1 else 0) + (if (alt) 2 else 0) + (if (ctrl) 4 else 0)
        if (modCode > 1) {
            if (result.startsWith("\u001b[")) {
                val rest = result.substring(2)
                if (rest.length == 1 && rest[0] in "ABCDFH") {
                    return "\u001b[1;$modCode$rest"
                }
                if (rest.endsWith("~") && rest.length > 1 && rest.dropLast(1).all { it.isDigit() }) {
                    return "\u001b[${rest.dropLast(1)};$modCode~"
                }
            }
        }
        if (data.length == 1) {
            var first = data[0]
            if (shift) {
                first = if (first.isLowerCase()) first.uppercaseChar() else shiftSymbol(first)
            }
            result = first.toString()
        }
        if (ctrl && result.length == 1) {
            val code = result[0].uppercaseChar().code
            result = when {
                code in 65..90 -> (code - 64).toChar().toString()
                result[0] == '@' || result[0] == ' ' -> "\u0000"
                result[0] == '[' -> "\u001b"
                result[0] == '\\' -> "\u001c"
                result[0] == ']' -> "\u001d"
                result[0] == '^' -> "\u001e"
                result[0] == '_' -> "\u001f"
                result[0] == '?' -> "\u007f"
                else -> result
            }
        }
        return if (alt) "\u001b$result" else result
    }
}
