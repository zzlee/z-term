package dev.zterm.android

import java.io.ByteArrayOutputStream
import java.io.InputStream

/**
 * M2 upload parity (rust-gui `ClipboardContent` handling): classify an
 * ACTION_SEND / picker payload into terminal-paste text vs server upload.
 *
 * Decision (see M2-STATUS.md): small plain-text payloads keep the M2 item 5
 * paste-content behavior (instant, no server round-trip); photos / binary /
 * oversized payloads upload via POST /api/upload and the returned server-side
 * path is inserted into the current session, matching rust-gui.
 */
sealed interface SharedContent {
    data class PasteText(val text: String) : SharedContent

    data class Upload(val filename: String, val mime: String, val bytes: ByteArray) : SharedContent

    /** Payload present but unusable (unreadable stream / over the size cap). */
    data class Rejected(val message: String) : SharedContent

    data object None : SharedContent
}

/** Plain-text payloads up to this size paste as content instead of uploading. */
const val TEXT_PASTE_MAX_BYTES = 256 * 1024

/** Client-side pre-check; the server limit (ZTERM_MAX_UPLOAD_MB, default 100) is authoritative. */
const val UPLOAD_MAX_BYTES = 100 * 1024 * 1024

sealed interface StreamRead {
    data class Ok(val bytes: ByteArray) : StreamRead
    data object TooLarge : StreamRead
    data object Failed : StreamRead
}

/** Read a stream capped at `limit`; never buffers more than limit+1 bytes. */
fun readStreamCapped(input: InputStream, limit: Int): StreamRead {
    val out = ByteArrayOutputStream()
    val buf = ByteArray(64 * 1024)
    return try {
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            out.write(buf, 0, n)
            if (out.size() > limit) return StreamRead.TooLarge
        }
        StreamRead.Ok(out.toByteArray())
    } catch (_: Exception) {
        StreamRead.Failed
    }
}

/**
 * Open a shared stream defensively: content URIs can throw (EACCES on
 * foreign paths, SecurityException, FileNotFoundException) and a throw must
 * never take down the activity — callers surface a toast instead. Kept free of
 * android.util.Log so this file stays pure-JVM unit-testable.
 */
private inline fun safeOpen(open: () -> InputStream?): InputStream? =
    runCatching { open() }.getOrNull()

/**
 * @param extraText raw ACTION_SEND EXTRA_TEXT, if any
 * @param declaredMime intent type or ContentResolver mime, if any
 * @param fallbackName display name for uploads (blank → "upload")
 * @param pasteTextAllowed false forces upload even for small text (in-app picker)
 * @param openStream opens a FRESH stream per call (probe read + upload read)
 */
fun classifyShared(
    extraText: String?,
    declaredMime: String?,
    fallbackName: String,
    pasteTextAllowed: Boolean = true,
    uploadMaxBytes: Int = UPLOAD_MAX_BYTES,
    openStream: (() -> InputStream?)?,
): SharedContent {
    if (!extraText.isNullOrBlank()) return SharedContent.PasteText(extraText)
    if (openStream == null) return SharedContent.None
    val mime = (declaredMime ?: "application/octet-stream")
        .substringBefore(';').trim().lowercase()
        .ifBlank { "application/octet-stream" }
    if (pasteTextAllowed && mime.startsWith("text/")) {
        val probe = safeOpen(openStream)?.use { readStreamCapped(it, TEXT_PASTE_MAX_BYTES) }
        when (probe) {
            is StreamRead.Ok ->
                if (probe.bytes.none { it == 0.toByte() }) {
                    return SharedContent.PasteText(String(probe.bytes, Charsets.UTF_8))
                }
            else -> Unit // too large or unreadable → fall through to upload
        }
    }
    val first = safeOpen(openStream) ?: return SharedContent.Rejected("無法讀取分享內容")
    return when (val read = first.use { readStreamCapped(it, uploadMaxBytes) }) {
        is StreamRead.Ok -> SharedContent.Upload(fallbackName.ifBlank { "upload" }, mime, read.bytes)
        StreamRead.TooLarge ->
            SharedContent.Rejected("檔案過大（超過 ${uploadMaxBytes / 1024 / 1024} MB 上限）")
        StreamRead.Failed -> SharedContent.Rejected("無法讀取分享內容")
    }
}