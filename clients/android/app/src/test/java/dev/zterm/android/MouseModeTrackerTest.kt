package dev.zterm.android

import org.connectbot.terminal.MouseModeTracker
import org.connectbot.terminal.MouseWheel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer

/**
 * M2 fix (TUI scroll): the mouse-mode scanner sits on the output byte stream,
 * so PTY/WS frame splits must not lose state. Pure JVM — no device needed.
 */
class MouseModeTrackerTest {

    private fun trackerWith(vararg chunks: String): MouseModeTracker {
        val t = MouseModeTracker()
        for (c in chunks) t.feed(c.toByteArray(Charsets.US_ASCII))
        return t
    }

    @Test
    fun `plain shell stays untracked`() {
        val t = trackerWith("hello\r\nworld\r\n\u001b[2J\u001b[H")
        assertFalse(t.tracking)
        assertFalse(t.sgrEncoding)
    }

    @Test
    fun `mouse normal tracking sets tracking only`() {
        val t = trackerWith("\u001b[?1000h")
        assertTrue(t.tracking)
        assertFalse(t.sgrEncoding)
    }

    @Test
    fun `sgr alone does not enable tracking`() {
        val t = trackerWith("\u001b[?1006h")
        assertFalse(t.tracking)
        assertTrue(t.sgrEncoding)
    }

    @Test
    fun `button tracking plus sgr`() {
        val t = trackerWith("\u001b[?1002h\u001b[?1006h")
        assertTrue(t.tracking)
        assertTrue(t.sgrEncoding)
    }

    @Test
    fun `clearing one of two tracking modes keeps tracking`() {
        val t = trackerWith("\u001b[?1000h\u001b[?1002h\u001b[?1002l")
        assertTrue(t.tracking)
    }

    @Test
    fun `clearing all modes resets flags`() {
        val t = trackerWith("\u001b[?1000h\u001b[?1006h\u001b[?1000l\u001b[?1006l")
        assertFalse(t.tracking)
        assertFalse(t.sgrEncoding)
    }

    @Test
    fun `sequence split across chunks still parses`() {
        val t = trackerWith("\u001b[?10", "06h")
        assertTrue(t.sgrEncoding)
    }

    @Test
    fun `escape split across chunks still parses`() {
        val t = trackerWith("\u001b", "[?1000h")
        assertTrue(t.tracking)
    }

    @Test
    fun `multiple modes in one csi`() {
        val t = trackerWith("\u001b[?1002;1006h")
        assertTrue(t.tracking)
        assertTrue(t.sgrEncoding)
    }

    @Test
    fun `unknown private modes ignored`() {
        val t = trackerWith("\u001b[?25h\u001b[?1049h")
        assertFalse(t.tracking)
    }

    @Test
    fun `resyncs after non-csi escape`() {
        val t = trackerWith("\u001bM\u001b(B\u001b[?1000h")
        assertTrue(t.tracking)
    }

    @Test
    fun `feedbuffer honors buffer position offset`() {
        val payload = "xx\u001b[?1000h".toByteArray(Charsets.US_ASCII)
        val buf = ByteBuffer.allocate(payload.size)
        buf.put(payload)
        buf.position(2)
        val t = MouseModeTracker()
        t.feedBuffer(buf, buf.position(), payload.size - 2)
        assertTrue(t.tracking)
    }

    @Test
    fun `sgr wheel encoding`() {
        assertEquals("\u001b[<65;3;4M", String(MouseWheel.sgr(3, 4, true), Charsets.US_ASCII))
        assertEquals("\u001b[<64;3;4M", String(MouseWheel.sgr(3, 4, false), Charsets.US_ASCII))
    }

    @Test
    fun `x10 wheel encoding`() {
        // cb = button | 32: wheel-down 65 -> 97, wheel-up 64 -> 96.
        assertArrayEqualsBytes(byteArrayOf(0x1b, 'M'.code.toByte(), 97, 3, 4), MouseWheel.x10(3, 4, true))
        assertArrayEqualsBytes(byteArrayOf(0x1b, 'M'.code.toByte(), 96, 3, 4), MouseWheel.x10(3, 4, false))
    }

    private fun assertArrayEqualsBytes(expected: ByteArray, actual: ByteArray) {
        assertTrue(
            "expected ${expected.joinToString()} got ${actual.joinToString()}",
            expected.contentEquals(actual),
        )
    }
}