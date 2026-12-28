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

    val sessions = mutableStateListOf<SessionInfo>()
    var statusText by mutableStateOf("disconnected")
        private set
    var eventsLive by mutableStateOf(false)
        private set

    private val main = Handler(Looper.getMainLooper())
    private var eventsWs: WebSocket? = null
    private var stopped = false
    private var polling = false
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

    fun refresh() {
        client.fetchSessions(
            { list ->
                if (stopped) return@fetchSessions
                main.post {
                    sessions.clear()
                    sessions.addAll(list)
                    if (!eventsLive) {
                        statusText = "polling: ${list.size} sessions"
                    }
                }
            },
            { err ->
                if (stopped) return@fetchSessions
                main.post {
                    if (!eventsLive) statusText = "fetch error: $err"
                }
            },
        )
    }

    fun createSession(onDone: (String?) -> Unit) {
        client.createSession(
            { _ ->
                main.post {
                    refresh()
                    onDone(null)
                }
            },
            { err ->
                main.post { onDone(err) }
            },
        )
    }

    private fun connectEvents() {
        val url = "${client.wsBase()}/ws/events"
        eventsWs = client.http.newWebSocket(
            Request.Builder().url(url).build(),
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
                            polling = false
                            main.removeCallbacks(pollTick)
                            sessions.clear()
                            sessions.addAll(list)
                            statusText = "events: live (${list.size} sessions)"
                        }
                    } catch (_: Exception) {
                        // ignore malformed frame
                    }
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    main.post { onEventsDown(t.message ?: "failure") }
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    main.post { onEventsDown("closed $code") }
                }
            },
        )
    }

    private fun onEventsDown(reason: String) {
        if (stopped) return
        eventsLive = false
        eventsWs = null
        statusText = "events down ($reason), polling"
        if (!polling) {
            polling = true
            main.postDelayed(pollTick, 1000)
        }
    }

    private companion object {
        const val POLL_INTERVAL_MS = 3000L
    }
}
