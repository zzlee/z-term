package dev.zterm.android

import android.content.res.Configuration
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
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
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Spike/test convenience: override the server via launch extra.
        val extraUrl = intent.getStringExtra("serverUrl")?.takeIf { it.isNotBlank() }
        val mockReview = intent.hasExtra("mockReview")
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

            LaunchedEffect(Unit) {
                val list0 = prefs.entries()
                if (list0.isEmpty()) {
                    // seed the default server so it shows up in recents
                    prefs.recordUsage(ServerEntry("X299 (default)", extraUrl ?: DEFAULT_SERVER_URL))
                }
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
            }

            val client = remember(currentUrl, token) { ZTermClient(currentUrl, token) }
            val serverName = entries.firstOrNull { it.url == currentUrl }?.name ?: currentUrl
            val controller = remember(client) { SessionsController(client) }
            DisposableEffect(client) {
                controller.start()
                onDispose { controller.stop() }
            }
            LaunchedEffect(controller.connStatus) { authStatus = controller.connStatus }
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
                                                ?: ServerEntry("X299 (default)", DEFAULT_SERVER_URL)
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
                                "create session failed: $err",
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
