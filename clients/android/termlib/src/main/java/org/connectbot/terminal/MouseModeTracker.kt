package org.connectbot.terminal

import java.nio.ByteBuffer

/**
 * Incremental scanner for DEC private mouse tracking modes on the output byte
 * stream (libvterm consumes them internally but exposes nothing to Kotlin).
 *
 * Tracks `?1000` (normal), `?1002` (button event), `?1003` (any event) for
 * [tracking] and `?1006` (SGR coordinates) for [sgrEncoding]. The scanner is
 * chunk-safe: PTY/WS frames can split an escape sequence anywhere, so parser
 * state lives across [feed]/[feedBuffer] calls.
 *
 * Pure Kotlin — unit-testable without a device.
 */
class MouseModeTracker {

    /** True while any of 1000/1002/1003 is set (the app requested mouse events). */
    var tracking: Boolean = false
        private set

    /** True while 1006 (SGR extended coordinates) is set. */
    var sgrEncoding: Boolean = false
        private set

    private var mode1000 = false
    private var mode1002 = false
    private var mode1003 = false
    private var mode1006 = false

    private var state = State.NORMAL
    private val params = StringBuilder()

    private enum class State { NORMAL, ESC, CSI }

    fun feed(data: ByteArray, offset: Int = 0, length: Int = data.size - offset) {
        var i = offset
        val end = offset + length
        while (i < end) {
            when (state) {
                State.NORMAL -> {
                    if (data[i] == ESC) state = State.ESC
                }
                State.ESC -> {
                    if (data[i] == OPEN_BRACKET) {
                        params.setLength(0)
                        state = State.CSI
                    } else {
                        state = State.NORMAL
                    }
                }
                State.CSI -> {
                    val b = data[i].toInt()
                    if (b in 0x30..0x3F) {
                        // Parameter byte: digits, ';' or '?'.
                        params.append(b.toChar())
                    } else if (b in 0x40..0x7E) {
                        handleCsiFinal(b.toChar())
                        state = State.NORMAL
                    } else {
                        // Intermediate byte or anything unexpected: resync.
                        state = State.NORMAL
                    }
                }
            }
            i++
        }
    }

    /** Chunk-safe feed from a ByteBuffer without copying (absolute gets from [offset]). */
    fun feedBuffer(buffer: ByteBuffer, offset: Int, length: Int) {
        var i = offset
        val end = offset + length
        while (i < end) {
            when (state) {
                State.NORMAL -> {
                    if (buffer.get(i) == ESC) state = State.ESC
                }
                State.ESC -> {
                    if (buffer.get(i) == OPEN_BRACKET) {
                        params.setLength(0)
                        state = State.CSI
                    } else {
                        state = State.NORMAL
                    }
                }
                State.CSI -> {
                    val b = buffer.get(i).toInt()
                    if (b in 0x30..0x3F) {
                        params.append(b.toChar())
                    } else if (b in 0x40..0x7E) {
                        handleCsiFinal(b.toChar())
                        state = State.NORMAL
                    } else {
                        state = State.NORMAL
                    }
                }
            }
            i++
        }
    }

    private fun handleCsiFinal(final: Char) {
        if (final != 'h' && final != 'l') return
        val raw = params.toString()
        if (!raw.startsWith("?")) return
        val enable = final == 'h'
        // Possibly several modes in one CSI: ?1000;1006h
        for (token in raw.removePrefix("?").split(";")) {
            val mode = token.toIntOrNull() ?: continue
            when (mode) {
                1000 -> mode1000 = enable
                1002 -> mode1002 = enable
                1003 -> mode1003 = enable
                1006 -> mode1006 = enable
                else -> continue
            }
        }
        tracking = mode1000 || mode1002 || mode1003
        sgrEncoding = mode1006
    }

    private companion object {
        const val ESC: Byte = 0x1b
        const val OPEN_BRACKET: Byte = '['.code.toByte()
    }
}

/**
 * Mouse wheel event encodings for apps with mouse tracking enabled.
 * Coordinates are 1-based cell coordinates (1..223 for X10).
 */
object MouseWheel {

    /** SGR extended encoding (`?1006`): `CSI < 64|65 ; x ; y M`. */
    fun sgr(x: Int, y: Int, down: Boolean): ByteArray {
        val button = if (down) 65 else 64
        return ("\u001B[<$button;$x;$y" + "M").toByteArray(Charsets.US_ASCII)
    }

    /** Legacy X10 encoding: `ESC M cb x y` with cb = button | 32. */
    fun x10(x: Int, y: Int, down: Boolean): ByteArray {
        val cb = (32 + (if (down) 65 else 64)).toByte()
        return byteArrayOf(ESC, 'M'.code.toByte(), cb, x.toByte(), y.toByte())
    }

    private const val ESC: Byte = 0x1b
}