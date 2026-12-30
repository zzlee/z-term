package dev.zterm.android

import okhttp3.Call
import okhttp3.Callback
import android.net.Uri
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONObject
import java.io.IOException

/**
 * Minimal z-term HTTP client. The base URL may be changed at runtime by the
 * spike UI (creates a new ZTermClient instance instead of mutating this one).
 */
class ZTermClient(val baseUrl: String, val token: String? = null) {

    val http: OkHttpClient = OkHttpClient.Builder()
        .retryOnConnectionFailure(true)
        .build()

    /** WebSocket request builder with Bearer auth when a token is set. */
    fun wsRequest(url: String): Request.Builder =
        Request.Builder().url(url).apply {
            if (!token.isNullOrBlank()) header("Authorization", "Bearer $token")
        }

    fun normalized(): String = baseUrl.trim().trimEnd('/')

    fun httpBase(): String {
        val t = normalized()
        return if (t.contains("://")) t else "http://$t"
    }

    fun wsBase(): String {
        val t = httpBase()
        return when {
            t.startsWith("https://") -> "wss://" + t.removePrefix("https://")
            t.startsWith("http://") -> "ws://" + t.removePrefix("http://")
            else -> "ws://$t"
        }
    }

    fun fetchSessions(onResult: (List<SessionInfo>) -> Unit, onError: (Int?, String) -> Unit) {
        val request = Request.Builder().url("${httpBase()}/api/sessions").apply {
            if (!token.isNullOrBlank()) header("Authorization", "Bearer $token")
        }.get().build()
        http.newCall(request).enqueue(object : Callback {
            override fun onResponse(call: Call, response: Response) {
                response.use {
                    val body = it.body?.string()
                    if (!it.isSuccessful || body == null) {
                        onError(it.code, "HTTP ${it.code}")
                        return
                    }
                    try {
                        val arr = JSONObject(body).getJSONArray("sessions")
                        val list = ArrayList<SessionInfo>(arr.length())
                        for (i in 0 until arr.length()) {
                            list.add(SessionInfo.fromJson(arr.getJSONObject(i)))
                        }
                        onResult(list)
                    } catch (e: Exception) {
                        onError(null, "解析失敗：${e.message}")
                    }
                }
            }

            override fun onFailure(call: Call, e: IOException) {
                onError(null, e.message ?: "連線錯誤")
            }
        })
    }

    fun createSession(
        failsafe: Boolean,
        cols: Int = 80,
        rows: Int = 24,
        onResult: (SessionInfo) -> Unit,
        onError: (Int?, String) -> Unit,
    ) {
        val body = JSONObject()
            .put("failsafe", failsafe)
            .put("cols", cols)
            .put("rows", rows)
            .toString()
            .toRequestBody("application/json".toMediaType())
        val request = Request.Builder().url("${httpBase()}/api/sessions").apply {
            if (!token.isNullOrBlank()) header("Authorization", "Bearer $token")
        }.post(body).build()
        http.newCall(request).enqueue(object : Callback {
            override fun onResponse(call: Call, response: Response) {
                response.use {
                    val text = it.body?.string()
                    if (!it.isSuccessful || text == null) {
                        onError(it.code, "HTTP ${it.code}")
                        return
                    }
                    try {
                        // Response shape: {"session": {...}} (SessionEnvelope) or bare object.
                        val root = JSONObject(text)
                        val obj = root.optJSONObject("session") ?: root
                        onResult(SessionInfo.fromJson(obj))
                    } catch (e: Exception) {
                        onError(null, "解析失敗：${e.message}")
                    }
                }
            }

            override fun onFailure(call: Call, e: IOException) {
                onError(null, e.message ?: "連線錯誤")
            }
        })
    }

    fun postReview(id: String, result: String, feedback: String, onResult: () -> Unit, onError: (Int?, String) -> Unit) {
        val body = JSONObject()
            .put("result", result)
            .put("feedback", feedback)
            .toString()
            .toRequestBody("application/json".toMediaType())
        request("POST", "/api/sessions/$id/review", body, { onResult() }, onError)
    }

    /** M2 item 4: server ops (snapshot / restore); M2 fix: shutdown removed. */
    fun sessionAction(
        action: String,
        onResult: (String) -> Unit,
        onError: (Int?, String) -> Unit,
    ) {
        val body = JSONObject().toString().toRequestBody("application/json".toMediaType())
        request("POST", "/api/$action", body, { text -> onResult(text) }, onError)
    }

    /**
     * M2 upload parity (rust-gui `post_upload` / WebUI `uploadFileBlob` contract):
     * raw bytes body + X-Filename / X-Mime-Type headers; server answers 201
     * `{ ok, path, filename, size, mime }`. Oversized payloads come back as 413.
     */
    fun upload(
        filename: String,
        mime: String,
        bytes: ByteArray,
        onResult: (String) -> Unit,
        onError: (Int?, String) -> Unit,
    ) {
        val builder = Request.Builder()
            .url("${httpBase()}/api/upload")
            .header("Content-Type", "application/octet-stream")
            .header("X-Mime-Type", mime)
            .header("X-Filename", Uri.encode(filename))
        if (!token.isNullOrBlank()) builder.header("Authorization", "Bearer $token")
        val body = bytes.toRequestBody("application/octet-stream".toMediaType())
        http.newCall(builder.post(body).build()).enqueue(object : Callback {
            override fun onResponse(call: Call, response: Response) {
                response.use {
                    val text = it.body?.string()
                    if (it.code == 413) {
                        onError(413, "檔案過大，超過伺服器上傳上限")
                        return
                    }
                    if (!it.isSuccessful || text == null) {
                        val serverErr = runCatching { JSONObject(text ?: "").optString("error") }
                            .getOrNull()?.takeIf { e -> e.isNotBlank() }
                        onError(it.code, serverErr ?: "HTTP ${it.code}")
                        return
                    }
                    val path = runCatching { JSONObject(text).optString("path") }.getOrNull()
                    if (path.isNullOrBlank()) onError(null, "解析上傳回應失敗")
                    else onResult(path)
                }
            }

            override fun onFailure(call: Call, e: IOException) {
                onError(null, e.message ?: "連線錯誤")
            }
        })
    }

    /** M2 item 2: rename (PATCH), restart (POST …/restart), close (DELETE). */
    fun renameSession(id: String, name: String, onResult: () -> Unit, onError: (Int?, String) -> Unit) {
        val body = JSONObject().put("name", name).toString().toRequestBody("application/json".toMediaType())
        request("PATCH", "/api/sessions/$id", body, { onResult() }, onError)
    }

    fun restartSession(id: String, onResult: () -> Unit, onError: (Int?, String) -> Unit) {
        request("POST", "/api/sessions/$id/restart", null, { onResult() }, onError)
    }

    fun killSession(id: String, onResult: () -> Unit, onError: (Int?, String) -> Unit) {
        request("DELETE", "/api/sessions/$id", null, { onResult() }, onError)
    }

    private fun request(
        method: String,
        path: String,
        body: RequestBody?,
        onResult: (String) -> Unit,
        onError: (Int?, String) -> Unit,
    ) {
        val builder = Request.Builder().url("${httpBase()}$path")
        if (!token.isNullOrBlank()) builder.header("Authorization", "Bearer $token")
        when (method) {
            "PATCH" -> builder.patch(body ?: RequestBody.create(null, ByteArray(0)))
            "POST" -> builder.post(body ?: RequestBody.create(null, ByteArray(0)))
            else -> builder.delete(body)
        }
        http.newCall(builder.build()).enqueue(object : Callback {
            override fun onResponse(call: Call, response: Response) {
                response.use {
                    if (!it.isSuccessful) {
                        onError(it.code, "HTTP ${it.code}")
                        return
                    }
                    onResult(it.body?.string() ?: "")
                }
            }

            override fun onFailure(call: Call, e: IOException) {
                onError(null, e.message ?: "連線錯誤")
            }
        })
    }
}
