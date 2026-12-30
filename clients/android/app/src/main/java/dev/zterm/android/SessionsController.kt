package dev.zterm.android

import android.os.Handler
import android.os.Looper
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject

/**
 * Owns the session list: events WebSocket first, polling fallback if the
 * events socket fails (spike requirement: note fallback in STATUS).
 */
class SessionsController(private val client: ZTermClient) {

    /** Connection status line variants (rendered via L10n). */
    private sealed interface StatusNote {
        data object Disconnected : StatusNote
        data class Polling(val count: Int) : StatusNote
        data class EventsLive(val count: Int) : StatusNote
        data class FetchError(val msg: String) : StatusNote
        data class EventsDown(val reason: String) : StatusNote
    }

    val sessions = mutableStateListOf<SessionInfo>()

    /** UI language for status line; set by MainActivity from settings. */
    var lang: String = "zh-TW"
        set(value) {
            field = value
            statusText = renderNote(note, value)
        }

    private var note: StatusNote = StatusNote.Disconnected

    var statusText by mutableStateOf(renderNote(StatusNote.Disconnected, "zh-TW"))
        private set

    private fun renderNote(n: StatusNote, lang: String): String = when (n) {
        StatusNote.Disconnected -> L10n.t("st_disconnected", lang)
        is StatusNote.Polling -> L10n.t("st_polling", lang).replace("{n}", n.count.toString())
        is StatusNote.EventsLive -> L10n.t("st_events", lang).replace("{n}", n.count.toString())
        is StatusNote.FetchError -> L10n.t("st_fetch_error", lang).replace("{msg}", n.msg)
        is StatusNote.EventsDown -> L10n.t("st_events_down", lang).replace("{reason}", n.reason)
    }

    private fun setNote(n: StatusNote) {
        note = n
        statusText = renderNote(n, lang)
    }

    var eventsLive by mutableStateOf(false)
        private set
    var connStatus by mutableStateOf(ConnStatus.RECONNECTING)
        private set
    var refreshing by mutableStateOf(false)
        private set

    private val main = Handler(Looper.getMainLooper())
    private var eventsWs: WebSocket? = null
    private var stopped = false
    private var polling = false
    private var eventsAttempt = 0
    private val pollTick = object : Runnable {
        override fun run() {
            if (stopped || !polling) return
            refresh()
            main.postDelayed(this, POLL_INTERVAL_MS)
        }
    }

    fun start() {
        stopped = false
        refresh()
        connectEvents()
    }

    fun stop() {
        stopped = true
        polling = false
        main.removeCallbacks(pollTick)
        eventsWs?.cancel()
        eventsWs = null
    }

    // M2 item 3: mock managed sessions for review-strip verification when the
    // server has no pending-review managed session (kept out of refresh()).
    val mocks = mutableStateListOf<SessionInfo>()

    fun injectMockReviewSessions() {
        val mocks = listOf(
            SessionInfo(
                id = "mock-pending",
                index = 991,
                name = "[待複核] M2 mock · codex/abc",
                oscTitle = null,
                customName = false,
                managed = true,
                alive = true,
                exitCode = null,
                cols = 80,
                rows = 24,
                processTitle = "sh",
                reviewPending = true,
            ),
            SessionInfo(
                id = "mock-reviewed",
                index = 992,
                name = "[已驗收] M2 mock · codex/def",
                oscTitle = null,
                customName = false,
                managed = true,
                alive = true,
                exitCode = null,
                cols = 80,
                rows = 24,
                processTitle = "sh",
                review = ReviewDecision("accepted", "LGTM — mock feedback"),
            ),
        )
        for (m in mocks) if (this.mocks.none { it.id == m.id }) this.mocks.add(m)
    }

    // M2 item 4: server ops (snapshot / restore); M2 fix: shutdown removed.
    fun serverAction(action: String, onDone: (String?, String?) -> Unit) {
        client.sessionAction(
            action,
            { text -> main.post { onDone(text, null) } },
            { code, msg -> main.post { onDone(null, if (code != null) "HTTP $code" else msg) } },
        )
    }

    // M2 item 3: review submit (refresh after success; errors surfaced to caller)
    fun submitReview(id: String, result: String, feedback: String, onDone: (Int?, String?) -> Unit) {
        client.postReview(
            id,
            result,
            feedback,
            { main.post { refresh(); onDone(null, null) } },
            { code, msg -> main.post { onDone(code, msg) } },
        )
    }

    // M2 item 2: session management actions (refresh after each).
    fun renameSession(id: String, name: String, onDone: (String?) -> Unit) {
        client.renameSession(
            id,
            name,
            { main.post { refresh(); onDone(null) } },
            { _, msg -> main.post { onDone(msg) } },
        )
    }

    fun restartSession(id: String, onDone: (String?) -> Unit) {
        client.restartSession(
            id,
            { main.post { refresh(); onDone(null) } },
            { _, msg -> main.post { onDone(msg) } },
        )
    }

    fun killSession(id: String, onDone: (String?) -> Unit) {
        client.killSession(
            id,
            { main.post { refresh(); onDone(null) } },
            { _, msg -> main.post { onDone(msg) } },
        )
    }

    /** M1 item 5: resume from background without waiting for the events retry. */
    fun proactiveReconnect() {
        if (stopped) return
        if (!eventsLive && eventsWs == null) connectEvents()
        refresh()
    }

    fun refresh() {
        refreshing = true
        client.fetchSessions(
            { list ->
                if (stopped) return@fetchSessions
                main.post {
                    refreshing = false
                    sessions.clear()
                    sessions.addAll(list)
                    if (!eventsLive) {
                        setNote(StatusNote.Polling(list.size))
                    }
                }
            },
            { code, msg ->
                if (stopped) return@fetchSessions
                main.post {
                    refreshing = false
                    connStatus = if (code == 401) ConnStatus.AUTH_REQUIRED else ConnStatus.DOWN
                    if (!eventsLive) setNote(StatusNote.FetchError(msg))
                }
            },
        )
    }

    fun createSession(failsafe: Boolean = false, onDone: (String?) -> Unit) {
        client.createSession(
            failsafe = failsafe,
            onResult = { _ ->
                main.post {
                    refresh()
                    onDone(null)
                }
            },
            onError = { _, msg ->
                main.post { onDone(msg) }
            },
        )
    }

    private fun connectEvents() {
        if (eventsWs != null) return
        val url = "${client.wsBase()}/ws/events"
        eventsWs = client.http.newWebSocket(
            client.wsRequest(url).build(),
            object : WebSocketListener() {
                override fun onMessage(webSocket: WebSocket, text: String) {
                    try {
                        val o = JSONObject(text)
                        if (o.optString("type") != "sessions") return
                        val arr = o.getJSONArray("sessions")
                        val list = ArrayList<SessionInfo>(arr.length())
                        for (i in 0 until arr.length()) {
                            list.add(SessionInfo.fromJson(arr.getJSONObject(i)))
                        }
                        main.post {
                            if (stopped) return@post
                            eventsLive = true
                            connStatus = ConnStatus.CONNECTED
                            eventsAttempt = 0
                            polling = false
                            main.removeCallbacks(pollTick)
                            sessions.clear()
                            sessions.addAll(list)
                            setNote(StatusNote.EventsLive(list.size))
                        }
                    } catch (_: Exception) {
                        // ignore malformed frame
                    }
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    main.post { onEventsDown(t.message ?: L10n.t("st_ws_failure", lang)) }
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    main.post { onEventsDown(L10n.t("st_ws_closed", lang).replace("{code}", code.toString())) }
                }
            },
        )
    }

    private fun onEventsDown(reason: String) {
        if (stopped) return
        eventsLive = false
        connStatus = ConnStatus.RECONNECTING
        eventsWs = null
        setNote(StatusNote.EventsDown(reason))
        if (!polling) {
            polling = true
            main.postDelayed(pollTick, 1000)
        }
        // M1 item 5: backoff reconnect for the events socket itself.
        val delay = minOf(15_000L, 1_000L * (1 shl minOf(eventsAttempt, 4)))
        eventsAttempt++
        main.postDelayed({
            if (!stopped && !eventsLive && eventsWs == null) connectEvents()
        }, delay)
    }

    private companion object {
        const val POLL_INTERVAL_MS = 3000L
    }
}
