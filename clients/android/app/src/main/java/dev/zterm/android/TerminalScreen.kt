package dev.zterm.android

import android.content.ClipboardManager
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import org.connectbot.terminal.ComposeController
import org.connectbot.terminal.Terminal

/** Sticky modifier state: single-click arms (consumed by next key), double/long-press locks. */
enum class ModState { OFF, ARMED, LOCKED }

@Composable
fun TerminalScreen(
    client: ZTermClient,
    sessionId: String,
    onBack: () -> Unit,
    entries: List<ServerEntry>,
    serverName: String,
    onSwitch: (ServerEntry) -> Unit,
    onManage: () -> Unit,
    onSettings: () -> Unit,
    onConnStatus: (ConnStatus) -> Unit,
    fontSizeSp: Float,
    onFontSizeDelta: (Float) -> Unit,
    extraLayout: ExtraKeysLayout,
    onCycleExtraLayout: () -> Unit,
    sharedText: String? = null,
    onSharedTextConsumed: () -> Unit = {},
    onPickUpload: () -> Unit = {},
    cursorShape: String = "BLOCK",
    cursorBlink: Boolean = true,
    scrollbackLines: Int = 2000,
    bellMode: String = "VISUAL",
) {
    val palette = LocalPalette.current
    val context = LocalContext.current
    // ZTermClient callbacks fire on the OkHttp dispatcher thread; Toast must
    // run on the main looper (crash otherwise: "Can't toast on a thread that
    // has not called Looper.prepare()").
    val mainHandler = android.os.Handler(android.os.Looper.getMainLooper())
    fun toastOnMain(msg: String) = mainHandler.post {
        Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
    }
    var bellFlash by remember { mutableStateOf(false) }
    LaunchedEffect(bellFlash) {
        if (bellFlash) {
            kotlinx.coroutines.delay(180)
            bellFlash = false
        }
    }
    val controller = remember(sessionId) {
        TerminalController(
            client = client,
            sessionId = sessionId,
            onClipboardCopy = { data ->
                // M2 item 5: OSC 52 clipboard copy from the terminal program.
                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                cm?.setPrimaryClip(ClipData.newPlainText("z-term OSC 52", data))
                Toast.makeText(context, "OSC 52：已複製 ${data.length} 字元", Toast.LENGTH_SHORT).show()
            },
            onBellFlash = { bellFlash = true },
            cursorShape = cursorShape,
            cursorBlink = cursorBlink,
            scrollbackLines = scrollbackLines,
            bellVisual = bellMode == "VISUAL",
        )
    }
    // M2 item 5: text shared from another app (ACTION_SEND) pastes into the terminal.
    LaunchedEffect(sharedText, controller.emulator, controller.readOnly) {
        val st = sharedText
        if (st != null && !controller.readOnly) {
            val em = controller.emulator
            if (em != null) {
                em.pasteText(st)
                Toast.makeText(context, "已貼上共用內容", Toast.LENGTH_SHORT).show()
                onSharedTextConsumed()
            }
        }
    }
    DisposableEffect(sessionId) {
        controller.start()
        onDispose { controller.stop() }
    }
    LaunchedEffect(controller.connStatus) { onConnStatus(controller.connStatus) }
    LaunchedEffect(palette) {
        controller.theme = palette
        controller.applyThemeNow()
    }
    // M1 item 5: proactive reconnect on resume.
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner) {
        val obs = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) controller.proactiveReconnect()
        }
        lifecycleOwner.lifecycle.addObserver(obs)
        onDispose { lifecycleOwner.lifecycle.removeObserver(obs) }
    }

    var composeController by remember { mutableStateOf<ComposeController?>(null) }
    var composeFallback by remember { mutableStateOf(false) }
    var serverSheetOpen by remember { mutableStateOf(false) }
    var shiftState by remember { mutableStateOf(ModState.OFF) }
    var ctrlState by remember { mutableStateOf(ModState.OFF) }
    var altState by remember { mutableStateOf(ModState.OFF) }
    val emulator = controller.emulator

    LaunchedEffect(composeFallback, composeController) {
        val c = composeController ?: return@LaunchedEffect
        if (composeFallback) c.startComposeMode() else c.stopComposeMode()
    }

    fun modActive(state: ModState) = state != ModState.OFF

    fun consumeSticky() {
        shiftState = if (shiftState == ModState.ARMED) ModState.OFF else shiftState
        ctrlState = if (ctrlState == ModState.ARMED) ModState.OFF else ctrlState
        altState = if (altState == ModState.ARMED) ModState.OFF else altState
    }

    fun toggleMod(mod: ExtraKeyMod) {
        val cur = when (mod) {
            ExtraKeyMod.SHIFT -> shiftState
            ExtraKeyMod.CTRL -> ctrlState
            ExtraKeyMod.ALT -> altState
        }
        val next = if (cur == ModState.OFF) ModState.ARMED else ModState.OFF
        when (mod) {
            ExtraKeyMod.SHIFT -> shiftState = next
            ExtraKeyMod.CTRL -> ctrlState = next
            ExtraKeyMod.ALT -> altState = next
        }
    }

    fun lockMod(mod: ExtraKeyMod) {
        val cur = when (mod) {
            ExtraKeyMod.SHIFT -> shiftState
            ExtraKeyMod.CTRL -> ctrlState
            ExtraKeyMod.ALT -> altState
        }
        val next = if (cur == ModState.LOCKED) ModState.OFF else ModState.LOCKED
        when (mod) {
            ExtraKeyMod.SHIFT -> shiftState = next
            ExtraKeyMod.CTRL -> ctrlState = next
            ExtraKeyMod.ALT -> altState = next
        }
    }

    fun sendSeq(seq: String) {
        controller.sendText(
            ExtraKeys.applyModifiers(
                seq,
                modActive(shiftState),
                modActive(ctrlState),
                modActive(altState),
            ),
        )
        consumeSticky()
    }

    fun pasteClipboard() {
        if (controller.readOnly) {
            Toast.makeText(context, "唯讀預覽：無法貼上", Toast.LENGTH_SHORT).show()
            return
        }
        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        val text = cm?.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(context)
        val s = text?.toString()
        if (s.isNullOrEmpty()) {
            Toast.makeText(context, "剪貼簿是空的", Toast.LENGTH_SHORT).show()
        } else {
            // M2 item 5: queue through termlib so bracketed-paste mode is honored.
            controller.emulator?.pasteText(s)
        }
    }

    Column(modifier = Modifier.fillMaxSize().background(palette.uiBg)) {
        // ---- top bar (rust-gui topbar alignment)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(palette.uiSurface)
                .border(1.dp, palette.uiBorder)
                .padding(horizontal = 8.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                "← 清單",
                color = palette.uiText,
                fontSize = 13.sp,
                modifier = Modifier
                    .clickable(onClick = onBack)
                    .padding(4.dp),
            )
            val s = controller.sessionInfo
            if (s != null) {
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .background(palette.uiSurfaceElevated, RoundedCornerShape(10.dp))
                        .border(1.dp, palette.uiBorder, RoundedCornerShape(10.dp))
                        .padding(horizontal = 8.dp, vertical = 3.dp)
                        .pointerInput(Unit) {
                            detectTapGestures(
                                onLongPress = {
                                    composeFallback = !composeFallback
                                    Toast.makeText(
                                        context,
                                        if (composeFallback) "IME 備援：組字模式已開啟" else "IME：標準鍵盤模式",
                                        Toast.LENGTH_SHORT,
                                    ).show()
                                },
                            )
                        },
                    contentAlignment = Alignment.CenterStart,
                ) {
                    val proc = if (s.alive) s.processTitle.ifBlank { "bash" } else "已結束"
                    val managed = if (s.managed) " · z-tasks" else ""
                    Text(
                        "[${s.index}] ${displaySessionName(s)} · $proc$managed",
                        color = palette.uiText,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            } else {
                Text("session $sessionId", color = palette.uiMuted, fontSize = 12.sp)
            }
            Text(
                "🖥 $serverName",
                color = palette.uiText,
                fontSize = 11.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.widthIn(max = 90.dp).clickable { serverSheetOpen = true }.padding(2.dp),
            )
            Text(
                "●",
                color = connColor(controller.connStatus, palette),
                fontSize = 11.sp,
            )
            Text(
                "⌨",
                color = if (extraLayout != ExtraKeysLayout.HIDDEN) palette.uiAccent else palette.uiText,
                fontSize = 13.sp,
                modifier = Modifier.clickable(onClick = onCycleExtraLayout).padding(4.dp),
            )
            Text(
                "A+",
                color = palette.uiText,
                fontSize = 12.sp,
                modifier = Modifier.clickable { onFontSizeDelta(1f) }.padding(4.dp),
            )
            Text(
                "A-",
                color = palette.uiText,
                fontSize = 12.sp,
                modifier = Modifier.clickable { onFontSizeDelta(-1f) }.padding(4.dp),
            )
            Text(
                "📋",
                color = palette.uiText,
                fontSize = 12.sp,
                modifier = Modifier.clickable { pasteClipboard() }.padding(4.dp),
            )
            // M2 upload parity: in-app file/photo picker → upload → insert path.
            Text(
                "📎",
                color = palette.uiText,
                fontSize = 12.sp,
                modifier = Modifier.clickable { onPickUpload() }.padding(4.dp),
            )
            Text(
                "⚙",
                color = palette.uiText,
                fontSize = 13.sp,
                modifier = Modifier.clickable(onClick = onSettings).padding(4.dp),
            )
        }

        if (serverSheetOpen) {
            ServerSheet(
                entries = entries,
                currentName = serverName,
                onSwitch = { e -> serverSheetOpen = false; onSwitch(e) },
                onManage = { serverSheetOpen = false; onManage() },
                onSettings = { serverSheetOpen = false; onSettings() },
                onDismiss = { serverSheetOpen = false },
            )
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

        // M2 fix (user feedback 2026-12-29): exited sessions had no visible restart
        // entry on the terminal page. Banner + ↻ 重新啟動 for personal sessions;
        // managed exited stays close-only (rust-gui rule, see canRestartSession).
        controller.sessionInfo?.let { si ->
            if (!si.alive) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(Color(0xFF3D3A20))
                        .padding(horizontal = 8.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        buildString {
                            append("session 已結束")
                            si.exitCode?.let { append("（code $it）") }
                        },
                        color = Color(0xFFE5C07B),
                        fontSize = 12.sp,
                        modifier = Modifier.weight(1f),
                    )
                    if (canRestartSession(si)) {
                        Text(
                            "↻ 重新啟動",
                            color = Color(0xFF60A5FA),
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Bold,
                            modifier = Modifier
                                .clickable {
                                    client.restartSession(
                                        si.id,
                                        { toastOnMain("已重新啟動") },
                                        { _, msg -> toastOnMain("重新啟動失敗：$msg") },
                                    )
                                }
                                .padding(4.dp),
                        )
                    } else {
                        Text(
                            "（受管理 session 僅可關閉）",
                            color = Color(0xFFE5C07B).copy(alpha = 0.7f),
                            fontSize = 11.sp,
                        )
                    }
                }
            }
        }

        // M2 item 3: review strip for managed sessions (rust-gui draw_review_strip)
        controller.sessionInfo?.let { si ->
            if (si.managed && (si.reviewPending || si.review != null)) {
                ReviewStrip(
                    session = si,
                    onSubmit = { result, fb ->
                        client.postReview(
                            si.id,
                            result,
                            fb,
                            { toastOnMain("複核已送出") },
                            { code, msg ->
                                toastOnMain(
                                    if (code == 409) "複核衝突：伺服器狀態已變" else "複核失敗：$msg",
                                )
                            },
                        )
                    },
                    onError = { _, _ -> },
                )
            }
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

        // M2 fix (user feedback 2026-12-29): terminal text was flush against the
        // screen edge (first column clipped / "too far left"). The padded wrapper
        // keeps the terminal surface color under the margins; termlib measures the
        // INNER width, so cols/resize stay correct and nothing is clipped.
        Box(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .background(palette.termBg)
                .padding(horizontal = 8.dp),
        ) {
            val em = emulator
            if (em != null) {
                Terminal(
                    terminalEmulator = em,
                    modifier = Modifier.fillMaxSize(),
                    initialFontSize = fontSizeSp.sp,
                    backgroundColor = palette.termBg,
                    foregroundColor = palette.termFg,
                    keyboardEnabled = !controller.readOnly,
                    showSoftKeyboard = !controller.readOnly,
                    standardKeyboardMode = !composeFallback,
                    onComposeControllerAvailable = { c -> composeController = c },
                    onHyperlinkClick = { url ->
                        // M2 item 5: tap-to-open URLs (OSC 8 + auto-detected).
                        runCatching {
                            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                        }
                        Toast.makeText(context, "開啟連結：$url", Toast.LENGTH_SHORT).show()
                    },
                    onPasteRequest = { pasteClipboard() },
                    // M2 fix: TUI scroll — mouse tracking sends wheel events, alternate
                    // screen without mouse tracking sends page keys; plain shells keep
                    // local scrollback drags (termlib gesture routing).
                    onPageGesture = { key -> controller.sendPageKey(key) },
                    onMouseWheel = { col, row, down -> controller.sendMouseWheel(col, row, down) },
                )
            } else {
                CircularProgressIndicator(
                    modifier = Modifier.align(Alignment.Center),
                    color = palette.uiAccent,
                )
            }
            // M2 item 6: visual bell flash (rust-gui BellMode::Visual).
            if (bellFlash) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(Color.White.copy(alpha = 0.10f)),
                )
            }
        }

        if (!controller.readOnly) {
            ExtraKeysBar(
                layout = extraLayout,
                shiftState = shiftState,
                ctrlState = ctrlState,
                altState = altState,
                onSeq = ::sendSeq,
                onMod = ::toggleMod,
                onModLock = ::lockMod,
            )
        }
    }
}

@Composable
private fun ExtraKeysBar(
    layout: ExtraKeysLayout,
    shiftState: ModState,
    ctrlState: ModState,
    altState: ModState,
    onSeq: (String) -> Unit,
    onMod: (ExtraKeyMod) -> Unit,
    onModLock: (ExtraKeyMod) -> Unit,
) {
    val palette = LocalPalette.current
    val rows = ExtraKeys.layoutRows(layout)
    if (rows.isEmpty()) return
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(palette.uiSurface)
            .border(1.dp, palette.uiBorder),
    ) {
        rows.forEach { row ->
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                row.forEach { def ->
                    val modState = when (def.modifier) {
                        ExtraKeyMod.SHIFT -> shiftState
                        ExtraKeyMod.CTRL -> ctrlState
                        ExtraKeyMod.ALT -> altState
                        null -> ModState.OFF
                    }
                    val active = modState != ModState.OFF
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .padding(vertical = 4.dp)
                            .background(
                                if (active) palette.uiAccent else palette.uiSurfaceElevated,
                                RoundedCornerShape(4.dp),
                            )
                            .border(1.dp, palette.uiBorder, RoundedCornerShape(4.dp))
                            .pointerInput(def) {
                                detectTapGestures(
                                    onTap = {
                                        if (def.modifier != null) onMod(def.modifier)
                                        else def.seq?.let(onSeq)
                                    },
                                    onLongPress = { def.modifier?.let(onModLock) },
                                    onDoubleTap = { def.modifier?.let(onModLock) },
                                )
                            },
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            def.label,
                            fontSize = 11.5.sp,
                            color = if (active) Color.Black else palette.uiText,
                        )
                    }
                }
            }
        }
    }
}
