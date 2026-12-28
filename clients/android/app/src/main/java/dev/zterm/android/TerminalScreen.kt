package dev.zterm.android

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.connectbot.terminal.Terminal
import org.connectbot.terminal.VTermKey

/** libvterm modifier mask, matches termlib KeyboardHandler constants. */
private const val MOD_ALT = 2
private const val MOD_CTRL = 4

@Composable
fun TerminalScreen(
    client: ZTermClient,
    sessionId: String,
    onBack: () -> Unit,
) {
    val controller = remember(sessionId) { TerminalController(client, sessionId) }
    DisposableEffect(sessionId) {
        controller.start()
        onDispose { controller.stop() }
    }

    var stickyMods by remember { mutableIntStateOf(0) }
    val emulator = controller.emulator

    fun dispatchKey(key: Int) {
        val mods = stickyMods
        stickyMods = 0
        emulator?.dispatchKey(mods, key)
    }

    Column(modifier = Modifier.fillMaxSize()) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TextButton(onClick = onBack) { Text("← list") }
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    "session $sessionId",
                    style = MaterialTheme.typography.bodySmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    controller.status + (controller.seqInfo?.let { " · $it" } ?: ""),
                    style = MaterialTheme.typography.bodySmall,
                    color = Color(0xFFAAAAAA),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        controller.lastError?.let { err ->
            Text(
                err,
                style = MaterialTheme.typography.bodySmall,
                color = Color(0xFFE5C07B),
                modifier = Modifier.fillMaxWidth().padding(horizontal = 8.dp),
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }

        Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
            val em = emulator
            if (em != null) {
                Terminal(
                    terminalEmulator = em,
                    modifier = Modifier.fillMaxSize(),
                    keyboardEnabled = true,
                    showSoftKeyboard = true,
                )
            } else {
                CircularProgressIndicator(modifier = Modifier.align(Alignment.Center))
            }
        }

        ExtraKeysRow(
            stickyMods = stickyMods,
            onToggleCtrl = { stickyMods = if (stickyMods and MOD_CTRL != 0) 0 else stickyMods or MOD_CTRL },
            onToggleAlt = { stickyMods = if (stickyMods and MOD_ALT != 0) 0 else stickyMods or MOD_ALT },
            onKey = { key -> dispatchKey(key) },
        )
    }
}

@Composable
private fun ExtraKeysRow(
    stickyMods: Int,
    onToggleCtrl: () -> Unit,
    onToggleAlt: () -> Unit,
    onKey: (Int) -> Unit,
) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        KeyButton("ESC") { onKey(VTermKey.ESCAPE) }
        KeyButton("TAB") { onKey(VTermKey.TAB) }
        KeyButton("CTRL", active = stickyMods and MOD_CTRL != 0, onClick = onToggleCtrl)
        KeyButton("ALT", active = stickyMods and MOD_ALT != 0, onClick = onToggleAlt)
        KeyButton("←") { onKey(VTermKey.LEFT) }
        KeyButton("↑") { onKey(VTermKey.UP) }
        KeyButton("↓") { onKey(VTermKey.DOWN) }
        KeyButton("→") { onKey(VTermKey.RIGHT) }
    }
}

@Composable
private fun KeyButton(
    label: String,
    active: Boolean = false,
    onClick: () -> Unit,
) {
    Button(
        onClick = onClick,
        contentPadding = androidx.compose.foundation.layout.PaddingValues(
            horizontal = 10.dp,
            vertical = 6.dp,
        ),
        colors = if (active) {
            ButtonDefaults.buttonColors(containerColor = Color(0xFF3D5A80))
        } else {
            ButtonDefaults.buttonColors()
        },
    ) {
        Text(label, fontSize = 13.sp)
    }
}
