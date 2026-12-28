package dev.zterm.android

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue

class MainActivity : ComponentActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Spike convenience: allow overriding the server via launch extra.
        // `adb shell am start -n dev.zterm.android/.MainActivity --es serverUrl http://127.0.0.1:7681`
        val extraUrl = intent.getStringExtra("serverUrl")?.takeIf { it.isNotBlank() }
        setContent {
            MaterialTheme(colorScheme = darkColorScheme()) {
                var draftUrl by rememberSaveable { mutableStateOf(extraUrl ?: DEFAULT_SERVER_URL) }
                var appliedUrl by rememberSaveable { mutableStateOf(extraUrl ?: DEFAULT_SERVER_URL) }
                var openSessionId by rememberSaveable { mutableStateOf<String?>(null) }
                var createError by rememberSaveable { mutableStateOf<String?>(null) }

                val client = remember(appliedUrl) { ZTermClient(appliedUrl) }

                if (openSessionId == null) {
                    val controller = remember(client) { SessionsController(client) }
                    DisposableEffect(client) {
                        controller.start()
                        onDispose { controller.stop() }
                    }
                    SessionListScreen(
                        controller = controller,
                        draftUrl = draftUrl,
                        onDraftChange = { draftUrl = it },
                        onConnect = {
                            createError = null
                            appliedUrl = draftUrl
                        },
                        onCreateError = { createError = it },
                        onOpenSession = { openSessionId = it },
                    )
                } else {
                    TerminalScreen(
                        client = client,
                        sessionId = openSessionId!!,
                        onBack = { openSessionId = null },
                    )
                }

                createError?.let { err ->
                    androidx.compose.material3.Text(
                        "create session failed: $err",
                        color = androidx.compose.ui.graphics.Color(0xFFE57373),
                    )
                }
            }
        }
    }

    private companion object {
        /** Tailscale serve endpoint (phone joins the tailnet directly; no adb reverse needed). */
        const val DEFAULT_SERVER_URL = "https://zzlee-x299-ud4-pro.taila06758.ts.net:7681"
    }
}
