package dev.zterm.android

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import android.widget.Toast
import org.connectbot.terminal.ComposeController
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
    entries: List<ServerEntry>,
    serverName: String,
    onSwitch: (ServerEntry) -> Unit,
    onManage: () -> Unit,
    onConnStatus: (ConnStatus) -> Unit,
    theme: TerminalTheme,
    fontSizeSp: Float,
) {
    val controller = remember(sessionId) { TerminalController(client, sessionId) }
    DisposableEffect(sessionId) {
        controller.start()
        onDispose { controller.stop() }
    }
    LaunchedEffect(controller.connStatus) { onConnStatus(controller.connStatus) }
    LaunchedEffect(theme) {
        controller.theme = theme
        controller.applyThemeNow()
    }
    // M1 item 5: proactively reconnect when the app returns to foreground.
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner) {
        val obs = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) controller.proactiveReconnect()
        }
        lifecycleOwner.lifecycle.addObserver(obs)
        onDispose { lifecycleOwner.lifecycle.removeObserver(obs) }
    }

    var stickyMods by remember { mutableIntStateOf(0) }
    var composeController by remember { mutableStateOf<ComposeController?>(null) }
    var composeFallback by remember { mutableStateOf(false) }
    val emulator = controller.emulator
    val context = LocalContext.current

    // M1 item 1: standard keyboard mode is the default (IME's own language switch
    // is the only CN/EN gate). Compose mode stays as a fallback toggle via
    // long-press on the top bar title (persistence arrives with item 6 settings).
    LaunchedEffect(composeFallback, composeController) {
        val c = composeController ?: return@LaunchedEffect
        if (composeFallback) c.startComposeMode() else c.stopComposeMode()
    }

    fun dispatchKey(key: Int) {
        val mods = stickyMods
        stickyMods = 0
        emulator?.dispatchKey(mods, key)
    }

    Column(modifier = Modifier.fillMaxSize()) {
        ServerBar(
            displayName = serverName,
            status = controller.connStatus,
            entries = entries,
            onSwitch = onSwitch,
            onManage = onManage,
        )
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
                    modifier = Modifier.pointerInput(Unit) {
                        detectTapGestures(
                            onLongPress = {
                                composeFallback = !composeFallback
                                Toast.makeText(
                                    context,
                                    if (composeFallback) "IME 備援：compose mode 開啟" else "IME：standard keyboard mode",
                                    Toast.LENGTH_SHORT,
                                ).show()
                            },
                        )
                    },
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

        if (controller.readOnly) {
            Text(
                "桌面尺寸 ${controller.sessionCols}×${controller.sessionRows} — 點此接管操作",
                style = MaterialTheme.typography.bodySmall,
                color = Color(0xFFE5C07B),
                modifier = Modifier
                    .fillMaxWidth()
                    .background(Color(0xFF3D3A20))
                    .clickable { controller.takeOver() }
                    .padding(horizontal = 8.dp, vertical = 6.dp),
            )
        }

        Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
            val em = emulator
            if (em != null) {
                Terminal(
                    terminalEmulator = em,
                    modifier = Modifier.fillMaxSize(),
                    initialFontSize = fontSizeSp.sp,
                    backgroundColor = theme.composeBg(),
                    foregroundColor = theme.composeFg(),
                    keyboardEnabled = !controller.readOnly,
                    showSoftKeyboard = !controller.readOnly,
                    standardKeyboardMode = !composeFallback,
                    onComposeControllerAvailable = { c -> composeController = c },
                )
            } else {
                CircularProgressIndicator(modifier = Modifier.align(Alignment.Center))
            }
        }

        if (!controller.readOnly) {
            ExtraKeysRow(
                stickyMods = stickyMods,
                onToggleCtrl = { stickyMods = if (stickyMods and MOD_CTRL != 0) 0 else stickyMods or MOD_CTRL },
                onToggleAlt = { stickyMods = if (stickyMods and MOD_ALT != 0) 0 else stickyMods or MOD_ALT },
                onKey = { key -> dispatchKey(key) },
            )
        }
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
        modifier = Modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = 4.dp, vertical = 4.dp),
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
