package dev.zterm.android

import android.os.Handler
import android.os.Looper
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.connectbot.terminal.CursorShape
import org.connectbot.terminal.CursorStyle
import org.connectbot.terminal.TerminalDimensions
import org.connectbot.terminal.TerminalEmulator
import org.connectbot.terminal.TerminalEmulatorFactory
import org.connectbot.terminal.MouseWheel
import org.connectbot.terminal.VTermKey
import org.json.JSONObject

/**
 * Drives one terminal session: WebSocket to /ws/term/{id}, termlib emulator
 * lifecycle, seq accounting (UTF-16 code units), snapshot replay with query
 * reply suppression, and auto-reconnect with `since`.
 *
 * All emulator mutations are marshalled onto the main thread because the
 * replay-suppression flag relies on OkHttp callback -> Handler ordering:
 * libvterm query replies (DA/OSC) are posted to this same Handler during
 * writeInput, so keeping `replaying = true` until a Handler turn after the
 * replay guarantees those replies are dropped while live output replies pass.
 */
class TerminalController(
    private val client: ZTermClient,
    val sessionId: String,
    private val onClipboardCopy: (String) -> Unit = {},
    private val onBellFlash: () -> Unit = {},
    private val cursorShape: String = "BLOCK",
    private val cursorBlink: Boolean = true,
    private val scrollbackLines: Int = SCROLLBACK_LINES,
    private val bellVisual: Boolean = true,
) {

    var emulator by mutableStateOf<TerminalEmulator?>(null)
        private set
    var status by mutableStateOf("connecting")
        private set
    var lastError by mutableStateOf<String?>(null)
        private set
    var seqInfo by mutableStateOf<String?>(null)
        private set
    var connStatus by mutableStateOf(ConnStatus.RECONNECTING)
        private set

    // M1 item 4: takeover guard. Desktop-sized sessions open read-only
    // (no keyboard, no input, no resize) until the user taps to take over.
    var readOnly by mutableStateOf(false)
        private set
    var sessionCols by mutableStateOf(80)
        private set
    var sessionRows by mutableStateOf(24)
        private set
    private var takenOver = false

    /** M1 item 6: applied at emulator creation and via applyThemeNow(). */
    var theme: ThemePalette? = null

    fun applyThemeNow() {
        val t = theme ?: return
        emulator?.applyColorScheme(t.ansi, t.termFgInt(), t.termBgInt())
    }

    /** Session metadata from the init message (top-bar pill). */
    var sessionInfo by mutableStateOf<SessionInfo?>(null)
        private set

    /** M1 item 5: proactively reconnect when the app returns to foreground. */
    fun proactiveReconnect() {
        if (closed) return
        // Never race a live socket or a connect already in flight; the normal
        // retry loop covers those.
        if (ws != null || connectScheduled) return
        status = "proactive reconnect"
        connect()
    }

    fun takeOver() {
        takenOver = true
        readOnly = false
    }

    private val main = Handler(Looper.getMainLooper())
    private var ws: WebSocket? = null
    private var closed = false
    private var lastSeq: Long? = null
    private var replaying = false
    private var reconnectAttempt = 0
    private var connectScheduled = false
    private var lastMessageAt = 0L
    private var pingTask: Runnable? = null
    private var initialCols = 80
    private var initialRows = 24

    fun start() {
        closed = false
        connect()
    }

    fun stop() {
        closed = true
        stopPing()
        ws?.cancel()
        ws = null
        emulator?.close()
        emulator = null
        main.removeCallbacksAndMessages(null)
    }

    private fun connect() {
        if (closed) return
        connectScheduled = false
        val since = lastSeq
        val url = buildString {
            append(client.wsBase())
            append("/ws/term/").append(sessionId)
            append("?snapshot=1&scrollbackLines=2000")
            if (since != null) append("&since=").append(since)
        }
        status = if (since == null) "connecting" else "reconnecting (since=$since)"
        lastMessageAt = System.currentTimeMillis()
        ws = client.http.newWebSocket(
            client.wsRequest(url).build(),
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    main.post {
                        if (closed) return@post
                        reconnectAttempt = 0
                        connStatus = ConnStatus.CONNECTED
                        lastError = null
                        status = "connected"
                        startPing()
                        emulator?.let { sendResize(it.dimensions) }
                    }
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    main.post { handleMessage(text) }
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    main.post {
                        if (response?.code == 401) connStatus = ConnStatus.AUTH_REQUIRED
                        onDrop("連線失敗：${t.message}")
                    }
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    main.post {
                        onDrop(
                            buildString {
                                append("連線已關閉（$code）")
                                if (reason.isNotBlank()) append("：$reason")
                            },
                        )
                    }
                }
            },
        )
    }

    private fun onDrop(reason: String) {
        stopPing()
        if (closed) return
        if (connStatus != ConnStatus.AUTH_REQUIRED) connStatus = ConnStatus.RECONNECTING
        ws = null
        lastError = reason
        val delay = minOf(5000L, 500L * (1 shl minOf(reconnectAttempt, 3)))
        reconnectAttempt++
        status = "disconnected ($reason), retry in ${delay}ms"
        connectScheduled = true
        main.postDelayed({ connect() }, delay)
    }

    /** Full-snapshot resync after a seq gap: drop `since` so the server replays everything. */
    private fun reconnectFull(cause: String) {
        stopPing()
        ws?.cancel()
        ws = null
        lastSeq = null
        lastError = cause
        status = "resync ($cause)"
        connectScheduled = true
        main.postDelayed({ connect() }, 200)
    }

    private fun startPing() {
        stopPing()
        val task = object : Runnable {
            override fun run() {
                if (closed) return
                if (System.currentTimeMillis() - lastMessageAt > WATCHDOG_MS) {
                    // Assume the connection is dead; cancel to trigger reconnect.
                    ws?.cancel()
                    return
                }
                ws?.send("""{"type":"ping"}""")
                main.postDelayed(this, PING_INTERVAL_MS)
            }
        }
        pingTask = task
        main.postDelayed(task, PING_INTERVAL_MS)
    }

    private fun stopPing() {
        pingTask?.let { main.removeCallbacks(it) }
        pingTask = null
    }

    private fun handleMessage(text: String) {
        if (closed) return
        lastMessageAt = System.currentTimeMillis()
        val o = try {
            JSONObject(text)
        } catch (_: Exception) {
            return
        }
        when (o.optString("type")) {
            "init" -> handleInit(o)
            "output" -> handleOutput(o)
            "exit" -> {
                val code = if (o.isNull("exitCode")) null else o.optInt("exitCode")
                status = "exited(code=$code)"
            }
            "inputError" -> lastError = "輸入錯誤：${o.optString("message")}"
            // M2 fix: server broadcasts meta on restart/exit-state changes; keep
            // sessionInfo fresh so the exited banner / restart entry track reality.
            "meta" -> o.optJSONObject("session")?.let { sess ->
                sessionInfo = SessionInfo.fromJson(sess)
            }
            "pong" -> Unit
        }
    }

    private fun handleInit(o: JSONObject) {
        val snapshot = o.optBoolean("snapshot", false)
        val scrollback = o.opt("scrollback") as? String ?: ""
        val prefix = o.opt("scrollbackPrefix") as? String
        val seq = if (o.has("seq") && !o.isNull("seq")) o.getLong("seq") else null
        val startSeq =
            if (o.has("scrollbackStartSeq") && !o.isNull("scrollbackStartSeq")) o.getLong("scrollbackStartSeq") else null

        o.optJSONObject("session")?.let { sess ->
            sessionInfo = SessionInfo.fromJson(sess)
            if (sess.optInt("cols", 0) > 0) initialCols = sess.getInt("cols")
            if (sess.optInt("rows", 0) > 0) initialRows = sess.getInt("rows")
            sessionCols = initialCols
            sessionRows = initialRows
            if (initialCols >= DESKTOP_COLS && !takenOver) readOnly = true
        }

        val prev = lastSeq
        val seqGap = seq != null && prev != null && startSeq != null && (prev < startSeq || prev > seq)
        val needReset = snapshot || seq == null || seqGap || emulator == null

        if (needReset) {
            recreateEmulator()
            replaying = true
            try {
                if (!prefix.isNullOrEmpty()) {
                    emulator?.writeInput(prefix.toByteArray(Charsets.UTF_8))
                }
                if (scrollback.isNotEmpty()) {
                    emulator?.writeInput(scrollback.toByteArray(Charsets.UTF_8))
                }
            } finally {
                // Query replies generated during replay are posted to this
                // Handler while writeInput runs; clear the flag only after them.
                main.post { replaying = false }
            }
            lastSeq = seq ?: ((prefix?.length ?: 0) + scrollback.length).toLong()
            status = "connected (snapshot replay, seq=$lastSeq)"
        } else if (seq != null && prev != null && startSeq != null && prev < seq) {
            // Incremental tail from `since`: feed only the missing part.
            val from = (prev - startSeq).coerceAtLeast(0L).toInt()
            if (from < scrollback.length) {
                emulator?.writeInput(scrollback.substring(from).toByteArray(Charsets.UTF_8))
            }
            lastSeq = seq
        } else if (seq != null) {
            lastSeq = seq
        }
        seqInfo = "seq=$lastSeq" + if (seqGap) " (was gap)" else ""
    }

    private fun handleOutput(o: JSONObject) {
        val data = o.opt("data") as? String ?: return
        val em = emulator
        if (em == null) {
            lastError = "初始化前收到輸出資料"
            return
        }
        val seq = if (o.has("seq") && !o.isNull("seq")) o.getLong("seq") else null
        if (seq != null) {
            val prev = lastSeq
            // seq counts UTF-16 code units; Kotlin String.length is exactly that.
            if (prev != null && seq != prev + data.length) {
                reconnectFull("序號跳躍：已有 $prev、收到 $seq")
                return
            }
            lastSeq = seq
        } else {
            lastSeq = (lastSeq ?: 0L) + data.length
        }
        seqInfo = "seq=$lastSeq"
        em.writeInput(data.toByteArray(Charsets.UTF_8))
    }

    private fun recreateEmulator() {
        val old = emulator
        val rows = old?.dimensions?.rows ?: initialRows
        val cols = old?.dimensions?.columns ?: initialCols
        val em = TerminalEmulatorFactory.create(
            looper = Looper.getMainLooper(),
            initialRows = rows,
            initialCols = cols,
            onKeyboardInput = { bytes -> if (!replaying) sendInput(bytes) },
            onResize = { dims -> sendResize(dims) },
            onClipboardCopy = onClipboardCopy,
            onBell = { if (bellVisual) onBellFlash() },
            autoDetectUrls = true,
            maxScrollbackLines = scrollbackLines,
            cursorStyle = CursorStyle(
                shape = when (cursorShape) {
                    "UNDERLINE" -> CursorShape.UNDERLINE
                    "BAR_LEFT" -> CursorShape.BAR_LEFT
                    else -> CursorShape.BLOCK
                },
                blink = cursorBlink,
            ),
        )
        emulator = em
        theme?.let { em.applyColorScheme(it.ansi, it.termFgInt(), it.termBgInt()) }
        old?.close()
    }

    private fun sendInput(bytes: ByteArray) {
        if (readOnly) return
        val text = String(bytes, Charsets.UTF_8)
        sendRaw(text)
    }

    /** Send raw text to the PTY (extra keys, paste). Gated in read-only mode. */
    fun sendText(text: String) {
        if (readOnly) return
        sendRaw(text)
    }

    /** M2 fix: TUI scroll — page keys for alternate-screen sessions without mouse tracking. */
    fun sendPageKey(key: Int) {
        if (readOnly) return
        val seq = when (key) {
            VTermKey.PAGEUP -> "\u001B[5~"
            VTermKey.PAGEDOWN -> "\u001B[6~"
            else -> return
        }
        sendRaw(seq)
    }

    /** M2 fix: TUI scroll — mouse wheel at the touched cell, SGR or X10 per session mouse mode. */
    fun sendMouseWheel(col: Int, row: Int, down: Boolean) {
        if (readOnly) return
        val em = emulator ?: return
        val x = (col + 1).coerceIn(1, 223)
        val y = (row + 1).coerceIn(1, 223)
        val bytes = if (em.mouseSgrEncoding) MouseWheel.sgr(x, y, down) else MouseWheel.x10(x, y, down)
        sendRaw(String(bytes, Charsets.US_ASCII))
    }

    private fun sendRaw(text: String) {
        val msg = JSONObject().put("type", "input").put("data", text)
        ws?.send(msg.toString())
    }

    private fun sendResize(dims: TerminalDimensions) {
        if (readOnly) return
        val msg = JSONObject()
            .put("type", "resize")
            .put("cols", dims.columns)
            .put("rows", dims.rows)
        ws?.send(msg.toString())
    }

    private companion object {
        const val SCROLLBACK_LINES = 2000
        const val PING_INTERVAL_MS = 20_000L
        const val WATCHDOG_MS = 60_000L

        /** Sessions at least this many columns wide are treated as desktop-sized. */
        const val DESKTOP_COLS = 100
    }
}
