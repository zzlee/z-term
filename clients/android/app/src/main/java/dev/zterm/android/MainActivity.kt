package dev.zterm.android

import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.OpenableColumns
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.ui.unit.dp
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {

    /** Raw ACTION_SEND payload captured on the activity thread. */
    private data class SharePayload(
        val extraText: String?,
        val streamUri: Uri?,
        val mime: String?,
        val name: String?,
    )

    /** Shares delivered while the app is already running (singleTask + onNewIntent). */
    private val newShares = MutableStateFlow<SharePayload?>(null)

    private fun extractSharePayload(intent: Intent): SharePayload {
        val uri = extractSharedStreamUri(intent)
        return SharePayload(
            extraText = intent.getStringExtra(Intent.EXTRA_TEXT),
            streamUri = uri,
            mime = intent.type,
            name = uri?.let { queryDisplayName(this, it) },
        )
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val payload = extractSharePayload(intent)
        android.util.Log.d(
            "zterm",
            "onNewIntent share: action=${intent.action} mime=${intent.type} uri=${payload.streamUri}",
        )
        newShares.value = payload
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Spike/test convenience: override the server via launch extra.
        val extraUrl = intent.getStringExtra("serverUrl")?.takeIf { it.isNotBlank() }
        val mockReview = intent.hasExtra("mockReview")
        // M2 upload parity: capture the share payload; classification happens in
        // composition where the client + toast context exist.
        val initialShare = extractSharePayload(intent)
        setContent {
            val context = LocalContext.current
            val scope = rememberCoroutineScope()
            val prefs = remember { ServerPrefs(context) }

            var entries by remember { mutableStateOf<List<ServerEntry>>(emptyList()) }
            var currentUrl by remember { mutableStateOf(extraUrl ?: DEFAULT_SERVER_URL) }
            var token by remember { mutableStateOf<String?>(null) }
            var tokenSetUrls by remember { mutableStateOf<Set<String>>(emptySet()) }
            var collapsedGroups by remember { mutableStateOf<Set<String>>(emptySet()) }
            var palette by remember { mutableStateOf(Themes.all[0]) }
            var fontSizeSp by remember { mutableStateOf(11f) }
            var extraLayout by remember { mutableStateOf(ExtraKeysLayout.DEFAULT) }
            var manageOpen by remember { mutableStateOf(false) }
            var settingsOpen by remember { mutableStateOf(false) }
            var authStatus by remember { mutableStateOf<ConnStatus?>(null) }
            var unlockDismissedFor by remember { mutableStateOf<String?>(null) }
            var openSessionId by rememberSaveable { mutableStateOf<String?>(null) }
            var createError by rememberSaveable { mutableStateOf<String?>(null) }
            var sharedPaste by remember { mutableStateOf<String?>(null) }
            var cursorShape by remember { mutableStateOf("BLOCK") }
            var cursorBlink by remember { mutableStateOf(true) }
            var bellMode by remember { mutableStateOf("VISUAL") }
            var scrollbackLines by remember { mutableStateOf(2000) }
            var lang by remember { mutableStateOf("zh-TW") }
            var immersive by remember { mutableStateOf(false) }

            LaunchedEffect(Unit) {
                val list0 = prefs.entries()
                if (list0.isEmpty()) {
                    // seed the default server so it shows up in recents
                    prefs.recordUsage(ServerEntry("X299（預設）", extraUrl ?: DEFAULT_SERVER_URL))
                }
                // M2 fix: migrate the old English seed name to Chinese (tokens are keyed by URL, safe).
                prefs.entries().filter { it.name == "X299 (default)" }
                    .forEach { prefs.upsert(ServerEntry("X299（預設）", it.url)) }
                val list = prefs.entries()
                entries = list
                val cur = extraUrl ?: prefs.currentUrl() ?: DEFAULT_SERVER_URL
                currentUrl = cur
                token = prefs.tokenFor(cur)
                tokenSetUrls = list.filter { prefs.hasToken(it.url) }.map { it.url }.toSet()
                val col = prefs.collapsedGroups()
                collapsedGroups = col ?: setOf(UNGROUPED)
                palette = Themes.byId(prefs.themeId())
                fontSizeSp = prefs.fontSizeSp()
                extraLayout = when (prefs.extraLayout()) {
                    "CODING" -> ExtraKeysLayout.CODING
                    "COMPACT" -> ExtraKeysLayout.COMPACT
                    "HIDDEN" -> ExtraKeysLayout.HIDDEN
                    else -> ExtraKeysLayout.DEFAULT
                }
                cursorShape = prefs.cursorShape()
                cursorBlink = prefs.cursorBlink()
                bellMode = prefs.bellMode()
                scrollbackLines = prefs.scrollbackLines()
                lang = prefs.lang()
                immersive = prefs.immersive()
            }

            val client = remember(currentUrl, token) { ZTermClient(currentUrl, token) }
            // M2 item 6: immersive mode hides system bars.
            val view = LocalView.current
            LaunchedEffect(immersive) {
                val w = (view.context as? ComponentActivity)?.window ?: return@LaunchedEffect
                if (immersive) {
                    WindowCompat.setDecorFitsSystemWindows(w, false)
                    WindowCompat.getInsetsController(w, view).hide(WindowInsetsCompat.Type.systemBars())
                } else {
                    WindowCompat.setDecorFitsSystemWindows(w, true)
                    WindowCompat.getInsetsController(w, view).show(WindowInsetsCompat.Type.systemBars())
                }
            }
            val serverName = entries.firstOrNull { it.url == currentUrl }?.name ?: currentUrl
            val controller = remember(client) { SessionsController(client) }
            DisposableEffect(client) {
                controller.start()
                onDispose { controller.stop() }
            }
            LaunchedEffect(controller.connStatus) { authStatus = controller.connStatus }
            // M2 fix: keep the list status line in sync with the settings language.
            LaunchedEffect(controller, lang) { controller.lang = lang }
            LaunchedEffect(Unit) {
                if (mockReview) controller.injectMockReviewSessions()
            }

            fun reloadTokens() {
                scope.launch {
                    tokenSetUrls = prefs.entries().filter { prefs.hasToken(it.url) }.map { it.url }.toSet()
                }
            }

            fun switchTo(entry: ServerEntry) {
                scope.launch {
                    prefs.recordUsage(entry)
                    prefs.setCurrentUrl(entry.url)
                    currentUrl = entry.url
                    token = prefs.tokenFor(entry.url)
                    openSessionId = null
                    entries = prefs.entries()
                }
            }

            fun toggleCollapse(key: String) {
                scope.launch {
                    val collapsed = !collapsedGroups.contains(key)
                    collapsedGroups = if (collapsed) collapsedGroups + key else collapsedGroups - key
                    prefs.setCollapsed(key, collapsed)
                }
            }

            fun cycleExtraLayout() {
                val next = when (extraLayout) {
                    ExtraKeysLayout.DEFAULT -> ExtraKeysLayout.CODING
                    ExtraKeysLayout.CODING -> ExtraKeysLayout.COMPACT
                    ExtraKeysLayout.COMPACT -> ExtraKeysLayout.HIDDEN
                    ExtraKeysLayout.HIDDEN -> ExtraKeysLayout.DEFAULT
                }
                extraLayout = next
                scope.launch { prefs.setExtraLayout(next.name) }
            }

            fun adjustFontSize(delta: Float) {
                val next = (fontSizeSp + delta).coerceIn(8f, 20f)
                fontSizeSp = next
                scope.launch { prefs.setFontSizeSp(next) }
            }

            // M2 upload parity: toast + share/picker upload pipeline.
            fun toastMsg(m: String) =
                Toast.makeText(context, m, Toast.LENGTH_SHORT).show()

            fun handleShared(content: SharedContent) {
                android.util.Log.d("zterm", "handleShared: ${content::class.simpleName}")
                when (content) {
                    is SharedContent.PasteText -> sharedPaste = content.text
                    is SharedContent.Rejected -> toastMsg(content.message)
                    is SharedContent.Upload -> {
                        android.util.Log.d(
                            "zterm",
                            "upload start: ${content.filename} ${content.bytes.size}B mime=${content.mime}",
                        )
                        toastMsg("上傳中：${content.filename}")
                        client.upload(
                            content.filename,
                            content.mime,
                            content.bytes,
                            onResult = { path ->
                                android.util.Log.d("zterm", "upload ok: $path")
                                scope.launch {
                                    // rust-gui parity: insert path with a trailing space so
                                    // consecutive inserts do not run together.
                                    sharedPaste = "$path "
                                    toastMsg("已上傳：${content.filename}")
                                }
                            },
                            onError = { code, err ->
                                android.util.Log.w("zterm", "upload fail: code=$code err=$err")
                                scope.launch { toastMsg("上傳失敗：$err") }
                            },
                        )
                    }
                    SharedContent.None -> Unit
                }
            }

            // M2 upload parity: ACTION_SEND payload (small text pastes; photos /
            // binary / oversized upload and insert the returned server path).
            // Fresh launch intent + shares delivered via onNewIntent (singleTask).
            fun classifyPayload(p: SharePayload) = classifyShared(
                extraText = p.extraText,
                declaredMime = p.mime,
                fallbackName = p.name ?: "upload",
                openStream = p.streamUri?.let { uri ->
                    {
                        try {
                            contentResolver.openInputStream(uri)
                        } catch (e: Exception) {
                            android.util.Log.w(
                                "zterm",
                                "share open failed: ${e.javaClass.simpleName}: ${e.message}",
                            )
                            null
                        }
                    }
                },
            )

            LaunchedEffect(Unit) {
                handleShared(classifyPayload(initialShare))
            }
            LaunchedEffect(Unit) {
                newShares.collect { p -> p?.let { handleShared(classifyPayload(it)) } }
            }

            // M2 upload parity: in-app file/photo picker entry (terminal top bar 📎).
            val pickUploadLauncher = rememberLauncherForActivityResult(
                ActivityResultContracts.OpenDocument()
            ) { uri ->
                if (uri != null) {
                    handleShared(
                        classifyShared(
                            extraText = null,
                            declaredMime = contentResolver.getType(uri)
                                ?: "application/octet-stream",
                            fallbackName = queryDisplayName(context, uri) ?: "upload",
                            pasteTextAllowed = false, // picker always uploads
                            openStream = {
                                try {
                                    contentResolver.openInputStream(uri)
                                } catch (e: Exception) {
                                    android.util.Log.w(
                                        "zterm",
                                        "pick open failed: ${e.javaClass.simpleName}: ${e.message}",
                                    )
                                    null
                                }
                            },
                        ),
                    )
                }
            }

            val configuration = LocalConfiguration.current
            val landscape = configuration.screenWidthDp > configuration.screenHeightDp

            MaterialTheme(colorScheme = paletteColorScheme(palette)) {
                CompositionLocalProvider(LocalPalette provides palette) {
                    Box(Modifier.fillMaxSize().background(palette.uiBg)) {
                        if (landscape) {
                            // rust-gui layout: session list left, terminal right
                            Row(Modifier.fillMaxSize()) {
                                Box(Modifier.weight(0.9f)) {
                                    SessionListScreen(
                                        controller = controller,
                                        entries = entries,
                                        serverName = serverName,
                                        onSwitch = ::switchTo,
                                        onManage = { manageOpen = true },
                                        onSettings = { settingsOpen = true },
                                        onCreateError = { createError = it },
                                        onOpenSession = { openSessionId = it },
                                        onCreateFailsafe = { controller.createSession(true) { err -> err?.let { createError = it } } },
                                        collapsedGroups = collapsedGroups,
                                        onToggleCollapse = ::toggleCollapse,
                                        activeSessionId = openSessionId,
                                    )
                                }
                                Box(Modifier.weight(1.1f)) {
                                    val sid = openSessionId
                                    if (sid != null) {
                                        TerminalScreen(
                                            client = client,
                                            sessionId = sid,
                                            onBack = { openSessionId = null },
                                            entries = entries,
                                            serverName = serverName,
                                            onSwitch = ::switchTo,
                                            onManage = { manageOpen = true },
                                            onSettings = { settingsOpen = true },
                                            onConnStatus = { authStatus = it },
                                            fontSizeSp = fontSizeSp,
                                            onFontSizeDelta = ::adjustFontSize,
                                            extraLayout = extraLayout,
                                            onCycleExtraLayout = ::cycleExtraLayout,
                                            sharedText = sharedPaste,
                                            onSharedTextConsumed = { sharedPaste = null },
                                            onPickUpload = { pickUploadLauncher.launch(arrayOf("*/*")) },
                                            cursorShape = cursorShape,
                                            cursorBlink = cursorBlink,
                                            scrollbackLines = scrollbackLines,
                                            bellMode = bellMode,
                                        )
                                    } else {
                                        Box(
                                            Modifier.fillMaxSize(),
                                            contentAlignment = Alignment.Center,
                                        ) {
                                            Text("選取左側 session", color = palette.uiMuted)
                                        }
                                    }
                                }
                            }
                        } else if (openSessionId == null) {
                            SessionListScreen(
                                controller = controller,
                                entries = entries,
                                serverName = serverName,
                                onSwitch = ::switchTo,
                                onManage = { manageOpen = true },
                                onSettings = { settingsOpen = true },
                                onCreateError = { createError = it },
                                onOpenSession = { openSessionId = it },
                                onCreateFailsafe = { controller.createSession(true) { err -> err?.let { createError = it } } },
                                collapsedGroups = collapsedGroups,
                                onToggleCollapse = ::toggleCollapse,
                                activeSessionId = openSessionId,
                            )
                        } else {
                            TerminalScreen(
                                client = client,
                                sessionId = openSessionId!!,
                                onBack = { openSessionId = null },
                                entries = entries,
                                serverName = serverName,
                                onSwitch = ::switchTo,
                                onManage = { manageOpen = true },
                                onSettings = { settingsOpen = true },
                                onConnStatus = { authStatus = it },
                                fontSizeSp = fontSizeSp,
                                onFontSizeDelta = ::adjustFontSize,
                                extraLayout = extraLayout,
                                onCycleExtraLayout = ::cycleExtraLayout,
                                sharedText = sharedPaste,
                                onSharedTextConsumed = { sharedPaste = null },
                                onPickUpload = { pickUploadLauncher.launch(arrayOf("*/*")) },
                                cursorShape = cursorShape,
                                cursorBlink = cursorBlink,
                                scrollbackLines = scrollbackLines,
                                bellMode = bellMode,
                            )
                        }

                        if (authStatus == ConnStatus.AUTH_REQUIRED && unlockDismissedFor != currentUrl) {
                            TokenUnlockDialog(
                                url = currentUrl,
                                onDismiss = { unlockDismissedFor = currentUrl },
                                onSave = { plain ->
                                    scope.launch {
                                        prefs.putToken(currentUrl, plain)
                                        token = plain
                                        unlockDismissedFor = null
                                    }
                                },
                            )
                        }

                        if (settingsOpen) {
                            SettingsSheet(
                                palette = palette,
                                fontSizeSp = fontSizeSp,
                                onClose = { settingsOpen = false },
                                onPalette = { t ->
                                    scope.launch {
                                        prefs.setThemeId(t.key)
                                        palette = t
                                    }
                                },
                                onFontSize = { sp ->
                                    scope.launch {
                                        prefs.setFontSizeSp(sp)
                                        fontSizeSp = sp
                                    }
                                },
                                cursorShape = cursorShape,
                                cursorBlink = cursorBlink,
                                bellMode = bellMode,
                                scrollbackLines = scrollbackLines,
                                lang = lang,
                                immersive = immersive,
                                onCursorShape = { v ->
                                    scope.launch { prefs.setCursorShape(v); cursorShape = v }
                                },
                                onCursorBlink = { v ->
                                    scope.launch { prefs.setCursorBlink(v); cursorBlink = v }
                                },
                                onBellMode = { v ->
                                    scope.launch { prefs.setBellMode(v); bellMode = v }
                                },
                                onScrollback = { v ->
                                    scope.launch { prefs.setScrollbackLines(v); scrollbackLines = v }
                                },
                                onLang = { v ->
                                    scope.launch { prefs.setLang(v); lang = v }
                                },
                                onImmersive = { v ->
                                    scope.launch { prefs.setImmersive(v); immersive = v }
                                },
                            )
                        }

                        if (manageOpen) {
                            ServerManageSheet(
                                entries = entries,
                                onClose = { manageOpen = false },
                                onUpsert = { e ->
                                    scope.launch {
                                        prefs.upsert(e)
                                        entries = prefs.entries()
                                        reloadTokens()
                                        if (e.url == currentUrl) token = prefs.tokenFor(e.url)
                                    }
                                },
                                onDelete = { e ->
                                    scope.launch {
                                        prefs.remove(e.url)
                                        entries = prefs.entries()
                                        reloadTokens()
                                        if (e.url == currentUrl) {
                                            val next = entries.firstOrNull()
                                                ?: ServerEntry("X299（預設）", DEFAULT_SERVER_URL)
                                            currentUrl = next.url
                                            token = prefs.tokenFor(next.url)
                                            openSessionId = null
                                        }
                                    }
                                },
                                onSetToken = { e, plain ->
                                    scope.launch {
                                        prefs.putToken(e.url, plain)
                                        reloadTokens()
                                        if (e.url == currentUrl) token = plain
                                    }
                                },
                                hasToken = { e -> tokenSetUrls.contains(e.url) },
                            )
                        }

                        createError?.let { err ->
                            Text(
                                "建立 session 失敗：$err",
                                color = androidx.compose.ui.graphics.Color(0xFFE57373),
                                modifier = Modifier
                                    .align(Alignment.BottomCenter)
                                    .padding(8.dp),
                            )
                        }
                    }
                }
            }
        }
    }

    private companion object {
        /** Tailscale serve endpoint (phone joins the tailnet directly; no adb reverse needed). */
        const val DEFAULT_SERVER_URL = "https://zzlee-x299-ud4-pro.taila06758.ts.net:7681"
    }
}

// M2 upload parity: ACTION_SEND EXTRA_STREAM uri, if present (typed on SDK 33+).
private fun extractSharedStreamUri(intent: Intent): Uri? =
    if (intent.action == Intent.ACTION_SEND) {
        if (Build.VERSION.SDK_INT >= 33) {
            intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra(Intent.EXTRA_STREAM)
        }
    } else {
        null
    }

/** Best-effort display name for a shared/picked content uri. */
private fun queryDisplayName(ctx: Context, uri: Uri): String? = runCatching {
    ctx.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
        ?.use { c -> if (c.moveToFirst()) c.getString(0) else null }
}.getOrNull()
