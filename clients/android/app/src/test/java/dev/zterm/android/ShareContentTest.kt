package dev.zterm.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream

/** M2 upload parity: share/picker payload classification (paste vs upload vs rejected). */
class ShareContentTest {

    private fun stream(bytes: ByteArray) = ByteArrayInputStream(bytes)

    @Test
    fun extraTextWins() {
        val r = classifyShared("hello", "text/plain", "f.txt") { stream("ignored".toByteArray()) }
        assertEquals(SharedContent.PasteText("hello"), r)
    }

    @Test
    fun noStreamNoTextIsNone() {
        val r = classifyShared(null, null, "f", openStream = null)
        assertEquals(SharedContent.None, r)
    }

    @Test
    fun smallTextMimePastes() {
        val r = classifyShared(null, "text/plain", "note.txt") { stream("你好 z-term".toByteArray()) }
        assertEquals(SharedContent.PasteText("你好 z-term"), r)
    }

    @Test
    fun textMimeWithNulUploads() {
        val bytes = byteArrayOf('a'.code.toByte(), 0, 'b'.code.toByte())
        val r = classifyShared(null, "text/plain", "x.txt") { stream(bytes) }
        assertTrue(r is SharedContent.Upload)
        assertEquals("x.txt", (r as SharedContent.Upload).filename)
    }

    @Test
    fun oversizedTextUploadsInsteadOfPasting() {
        val big = ByteArray(TEXT_PASTE_MAX_BYTES + 1) { 'x'.code.toByte() }
        val r = classifyShared(null, "text/plain; charset=utf-8", "big.txt") { stream(big) }
        assertTrue(r is SharedContent.Upload)
        assertEquals(TEXT_PASTE_MAX_BYTES + 1, (r as SharedContent.Upload).bytes.size)
    }

    @Test
    fun imageAlwaysUploads() {
        val r = classifyShared(null, "image/jpeg", "photo.jpg") { stream(byteArrayOf(1, 2, 3)) }
        assertTrue(r is SharedContent.Upload)
        assertEquals("image/jpeg", (r as SharedContent.Upload).mime)
    }

    @Test
    fun pickerForcesUploadEvenForText() {
        val r = classifyShared(
            null, "text/plain", "note.txt",
            pasteTextAllowed = false,
        ) { stream("small".toByteArray()) }
        assertTrue(r is SharedContent.Upload)
    }

    @Test
    fun overUploadCapIsRejectedWithSizeToast() {
        val big = ByteArray(10) { 'y'.code.toByte() }
        val r = classifyShared(null, "image/png", "p.png", uploadMaxBytes = 8) { stream(big) }
        assertTrue(r is SharedContent.Rejected)
        assertTrue((r as SharedContent.Rejected).message.contains("過大"))
    }

    @Test
    fun unreadableStreamIsRejected() {
        val r = classifyShared(null, "image/png", "p.png") { null }
        assertEquals(SharedContent.Rejected("無法讀取分享內容"), r)
    }

    @Test
    fun throwingOpenStreamIsRejectedNotCrash() {
        val r = classifyShared(null, "image/png", "p.png") {
            throw java.io.FileNotFoundException("EACCES")
        }
        assertEquals(SharedContent.Rejected("無法讀取分享內容"), r)
    }

    @Test
    fun throwingOpenStreamOnTextMimeIsRejectedNotCrash() {
        val r = classifyShared(null, "text/plain", "t.txt") {
            throw java.io.FileNotFoundException("EACCES")
        }
        assertEquals(SharedContent.Rejected("無法讀取分享內容"), r)
    }

    @Test
    fun nullMimeDefaultsToOctetStream() {
        val r = classifyShared(null, null, "f") { stream(byteArrayOf(1)) }
        assertEquals("application/octet-stream", (r as SharedContent.Upload).mime)
    }

    @Test
    fun cappedReadBoundary() {
        val ok = readStreamCapped(stream(ByteArray(8)), 8)
        assertTrue(ok is StreamRead.Ok)
        assertEquals(8, (ok as StreamRead.Ok).bytes.size)
        assertEquals(StreamRead.TooLarge, readStreamCapped(stream(ByteArray(9)), 8))
    }
}