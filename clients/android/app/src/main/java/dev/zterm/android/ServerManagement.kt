package dev.zterm.android

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

// ---------------------------------------------------------------- model

data class ServerEntry(val name: String, val url: String)

enum class ConnStatus { CONNECTED, RECONNECTING, DOWN, AUTH_REQUIRED }

/** rust-gui: connected = ui_accent, everything else = red. */
fun connColor(status: ConnStatus, palette: ThemePalette): Color = when (status) {
    ConnStatus.CONNECTED -> palette.uiAccent
    else -> Color(0xFFEF5350)
}

// ---------------------------------------------------------------- keystore vault

/** Token encrypted at rest with an AndroidKeyStore AES-GCM key; never logged. */
object TokenVault {
    private const val ALIAS = "zterm-token-key"

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getEntry(ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val spec = KeyGenParameterSpec.Builder(
            ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        ).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            .apply { init(spec) }
            .generateKey()
    }

    fun encrypt(plain: String): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(Cipher.ENCRYPT_MODE, key())
        }
        val blob = cipher.iv + cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        return Base64.encodeToString(blob, Base64.NO_WRAP)
    }

    fun decrypt(encoded: String): String? = try {
        val blob = Base64.decode(encoded, Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, blob, 0, 12))
        }
        String(cipher.doFinal(blob, 12, blob.size - 12), Charsets.UTF_8)
    } catch (_: Exception) {
        null
    }
}

// ---------------------------------------------------------------- prefs

private val Context.dataStore by preferencesDataStore("zterm_settings")

class ServerPrefs(private val context: Context) {
    private val keyEntries = stringPreferencesKey("server_entries")
    private val keyCurrent = stringPreferencesKey("current_server_url")
    private val keyTokens = stringPreferencesKey("server_tokens")

    suspend fun entries(): List<ServerEntry> = withContext(Dispatchers.IO) {
        val raw = context.dataStore.data.first()[keyEntries] ?: return@withContext emptyList()
        runCatching {
            val arr = JSONArray(raw)
            (0 until arr.length()).map {
                val o = arr.getJSONObject(it)
                ServerEntry(o.optString("name"), o.getString("url"))
            }
        }.getOrDefault(emptyList())
    }

    /** Most-recent-first list; dedup by URL; cap at 10. */
    suspend fun recordUsage(entry: ServerEntry) = withContext(Dispatchers.IO) {
        val list = entries().toMutableList()
        list.removeAll { it.url == entry.url }
        list.add(0, entry)
        while (list.size > 10) list.removeAt(list.size - 1)
        context.dataStore.edit { it[keyEntries] = JSONArray(list.map { e ->
            JSONObject().put("name", e.name).put("url", e.url)
        }).toString() }
    }

    suspend fun upsert(entry: ServerEntry) = withContext(Dispatchers.IO) {
        val list = entries().toMutableList()
        val idx = list.indexOfFirst { it.url == entry.url }
        if (idx >= 0) list[idx] = entry else list.add(entry)
        context.dataStore.edit { it[keyEntries] = JSONArray(list.map { e ->
            JSONObject().put("name", e.name).put("url", e.url)
        }).toString() }
    }

    suspend fun remove(url: String) = withContext(Dispatchers.IO) {
        val list = entries().toMutableList()
        list.removeAll { it.url == url }
        context.dataStore.edit { it[keyEntries] = JSONArray(list.map { e ->
            JSONObject().put("name", e.name).put("url", e.url)
        }).toString() }
        val tokens = tokenMap().toMutableMap()
        tokens.remove(url)
        context.dataStore.edit { it[keyTokens] = JSONObject(tokens).toString() }
    }

    suspend fun currentUrl(): String? =
        withContext(Dispatchers.IO) { context.dataStore.data.first()[keyCurrent] }

    suspend fun setCurrentUrl(url: String) =
        withContext(Dispatchers.IO) { context.dataStore.edit { it[keyCurrent] = url } }

    private suspend fun tokenMap(): Map<String, String> =
        withContext(Dispatchers.IO) {
            val raw = context.dataStore.data.first()[keyTokens] ?: return@withContext emptyMap()
            runCatching {
                val o = JSONObject(raw)
                o.keys().asSequence().associateWith { o.getString(it) }
            }.getOrDefault(emptyMap())
        }

    /** Store (or clear with null) the Keystore-encrypted token for a URL. */
    suspend fun putToken(url: String, plain: String?) = withContext(Dispatchers.IO) {
        val tokens = tokenMap().toMutableMap()
        if (plain == null || plain.isEmpty()) tokens.remove(url)
        else tokens[url] = TokenVault.encrypt(plain)
        context.dataStore.edit { it[keyTokens] = JSONObject(tokens).toString() }
    }

    suspend fun tokenFor(url: String): String? =
        TokenVault.decrypt(tokenMap()[url] ?: return null)

    suspend fun hasToken(url: String): Boolean = tokenMap().containsKey(url)

    // ---- session list: collapsed groups (rust-gui collapsed_groups parity)
    private val keyCollapsed = stringPreferencesKey("collapsed_groups")

    suspend fun collapsedGroups(): Set<String>? = withContext(Dispatchers.IO) {
        val raw = context.dataStore.data.first()[keyCollapsed] ?: return@withContext null
        runCatching {
            val o = JSONObject(raw)
            o.keys().asSequence().filter { o.optBoolean(it) }.toSet()
        }.getOrDefault(emptySet())
    }

    suspend fun setCollapsed(key: String, collapsed: Boolean) = withContext(Dispatchers.IO) {
        val raw = context.dataStore.data.first()[keyCollapsed] ?: "{}"
        val o = runCatching { JSONObject(raw) }.getOrDefault(JSONObject())
        o.put(key, collapsed)
        context.dataStore.edit { it[keyCollapsed] = o.toString() }
    }

    // ---- M1 item 6: basic settings (theme + font size)
    private val keyTheme = stringPreferencesKey("theme_id")
    private val keyFontSize = stringPreferencesKey("font_size_sp")

    suspend fun themeId(): String =
        withContext(Dispatchers.IO) { context.dataStore.data.first()[keyTheme] ?: "termux" }

    suspend fun setThemeId(id: String) =
        withContext(Dispatchers.IO) { context.dataStore.edit { it[keyTheme] = id } }

    suspend fun fontSizeSp(): Float =
        withContext(Dispatchers.IO) {
            context.dataStore.data.first()[keyFontSize]?.toFloatOrNull() ?: 11f
        }

    suspend fun setFontSizeSp(sp: Float) =
        withContext(Dispatchers.IO) { context.dataStore.edit { it[keyFontSize] = sp.toString() } }

    private val keyExtraLayout = stringPreferencesKey("extra_keys_layout")

    suspend fun extraLayout(): String? =
        withContext(Dispatchers.IO) { context.dataStore.data.first()[keyExtraLayout] }

    suspend fun setExtraLayout(name: String) =
        withContext(Dispatchers.IO) { context.dataStore.edit { it[keyExtraLayout] = name } }
}

// ---------------------------------------------------------------- top bar + sheets

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ServerBar(
    displayName: String,
    status: ConnStatus,
    entries: List<ServerEntry>,
    onSwitch: (ServerEntry) -> Unit,
    onManage: () -> Unit,
    onSettings: () -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val palette = LocalPalette.current
    var sheetOpen by remember { mutableStateOf(false) }
    Row(
        modifier = modifier
            .fillMaxWidth()
            .background(palette.uiSurface, RoundedCornerShape(6.dp))
            .border(1.dp, palette.uiBorder, RoundedCornerShape(6.dp))
            .clickable { sheetOpen = true }
            .padding(horizontal = 8.dp, vertical = 5.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text("🖥 $displayName", color = palette.uiText, style = MaterialTheme.typography.bodySmall, maxLines = 1)
        Spacer(Modifier.weight(1f))
        Text("●", color = connColor(status, palette), style = MaterialTheme.typography.bodySmall)
        Text("▾", style = MaterialTheme.typography.bodySmall, color = palette.uiMuted)
    }
    if (sheetOpen) {
        ServerSheet(
            entries = entries,
            currentName = displayName,
            onSwitch = { sheetOpen = false; onSwitch(it) },
            onManage = { sheetOpen = false; onManage() },
            onSettings = { sheetOpen = false; onSettings() },
            onDismiss = { sheetOpen = false },
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ServerSheet(
    entries: List<ServerEntry>,
    currentName: String,
    onSwitch: (ServerEntry) -> Unit,
    onManage: () -> Unit,
    onSettings: () -> Unit,
    onDismiss: () -> Unit,
) {
    val palette = LocalPalette.current
    ModalBottomSheet(onDismissRequest = onDismiss) {
        Column(Modifier.padding(bottom = 24.dp)) {
            Text(
                "最近伺服器",
                style = MaterialTheme.typography.titleSmall,
                color = palette.uiText,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
            )
            if (entries.isEmpty()) {
                Text(
                    "（沒有伺服器）",
                    style = MaterialTheme.typography.bodySmall,
                    color = palette.uiMuted,
                    modifier = Modifier.padding(horizontal = 16.dp),
                )
            }
            entries.forEach { e ->
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable { onSwitch(e) }
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(e.name, style = MaterialTheme.typography.bodyMedium, color = palette.uiText)
                        Text(
                            e.url,
                            style = MaterialTheme.typography.bodySmall,
                            color = palette.uiMuted,
                            maxLines = 1,
                        )
                    }
                    if (e.name == currentName) {
                        Text("✓", color = connColor(ConnStatus.CONNECTED, palette))
                    }
                }
            }
            HorizontalDivider(color = palette.uiBorder)
            TextButton(
                onClick = onManage,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text("管理伺服器…", color = palette.uiText)
            }
            TextButton(
                onClick = onSettings,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text("設定…", color = palette.uiText)
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ServerManageSheet(
    entries: List<ServerEntry>,
    onClose: () -> Unit,
    onUpsert: (ServerEntry) -> Unit,
    onDelete: (ServerEntry) -> Unit,
    onSetToken: (ServerEntry, String?) -> Unit,
    hasToken: (ServerEntry) -> Boolean,
) {
    var editing by remember { mutableStateOf<ServerEntry?>(null) }
    var adding by remember { mutableStateOf(false) }
    var tokenFor by remember { mutableStateOf<ServerEntry?>(null) }

    ModalBottomSheet(onDismissRequest = onClose) {
        Column(Modifier.padding(bottom = 24.dp)) {
            Text(
                "管理伺服器",
                style = MaterialTheme.typography.titleSmall,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
            )
            LazyColumn {
                items(entries) { e ->
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text(e.name, style = MaterialTheme.typography.bodyMedium)
                            Text(
                                e.url + if (hasToken(e)) "  · token 已存" else "",
                                style = MaterialTheme.typography.bodySmall,
                                color = Color(0xFFAAAAAA),
                                maxLines = 1,
                            )
                        }
                        TextButton(
                            onClick = {
                                if (hasToken(e)) onSetToken(e, null) else tokenFor = e
                            },
                        ) {
                            Text(if (hasToken(e)) "清 token" else "Token")
                        }
                        TextButton(onClick = { editing = e }) { Text("編輯") }
                        TextButton(onClick = { onDelete(e) }) { Text("刪除") }
                    }
                }
            }
            TextButton(onClick = { adding = true }, modifier = Modifier.fillMaxWidth()) {
                Text("＋ 新增伺服器")
            }
        }
    }

    if (editing != null || adding) {
        val initial = editing
        ServerEditDialog(
            initial = initial,
            onDismiss = { editing = null; adding = false },
            onSave = { e ->
                onUpsert(e)
                editing = null; adding = false
            },
        )
    }
    /** Clearing (null) removes the stored token. */
    if (tokenFor != null) {
        TokenDialog(
            entry = tokenFor!!,
            clearing = false,
            onDismiss = { tokenFor = null },
            onSave = { plain ->
                onSetToken(tokenFor!!, plain)
                tokenFor = null
            },
        )
    }
}

@Composable
private fun ServerEditDialog(
    initial: ServerEntry?,
    onDismiss: () -> Unit,
    onSave: (ServerEntry) -> Unit,
) {
    var name by remember { mutableStateOf(initial?.name ?: "") }
    var url by remember { mutableStateOf(initial?.url ?: "") }
    val plaintext = url.startsWith("http://") || url.startsWith("ws://")
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(if (initial == null) "新增伺服器" else "編輯伺服器") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(value = name, onValueChange = { name = it }, label = { Text("名稱") }, singleLine = true)
                OutlinedTextField(value = url, onValueChange = { url = it }, label = { Text("URL") }, singleLine = true)
                if (plaintext) {
                    Text(
                        "⚠ 明文 http/ws：伺服器與用戶間未加密，僅建議 LAN/tailnet 除錯使用。",
                        color = Color(0xFFE5C07B),
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            }
        },
        confirmButton = {
            Button(
                onClick = { onSave(ServerEntry(name.ifBlank { url }, url.trim())) },
                enabled = url.isNotBlank(),
            ) { Text("儲存") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } },
    )
}

@Composable
private fun TokenDialog(
    entry: ServerEntry,
    clearing: Boolean,
    onDismiss: () -> Unit,
    onSave: (String?) -> Unit,
) {
    var token by remember { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(if (clearing) "清除 token" else "輸入 token") },
        text = {
            if (clearing) {
                Text("將移除此伺服器已儲存的 token（Keystore 加密）。")
            } else {
                Column {
                    Text("${entry.url} 的 ZTERM_TOKEN：")
                    OutlinedTextField(
                        value = token,
                        onValueChange = { token = it },
                        label = { Text("token") },
                        singleLine = true,
                        visualTransformation = PasswordVisualTransformation(),
                    )
                }
            }
        },
        confirmButton = {
            Button(onClick = { onSave(if (clearing) null else token) }) { Text(if (clearing) "清除" else "儲存") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } },
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsSheet(
    palette: ThemePalette,
    fontSizeSp: Float,
    onClose: () -> Unit,
    onPalette: (ThemePalette) -> Unit,
    onFontSize: (Float) -> Unit,
) {
    ModalBottomSheet(onDismissRequest = onClose) {
        Column(
            Modifier
                .verticalScroll(rememberScrollState())
                .padding(bottom = 24.dp),
        ) {
            Text(
                "設定",
                style = MaterialTheme.typography.titleSmall,
                color = palette.uiText,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
            )
            Text(
                "主題",
                style = MaterialTheme.typography.bodySmall,
                color = palette.uiMuted,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
            )
            Themes.all.forEach { t ->
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable { onPalette(t) }
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(
                        Modifier
                            .size(14.dp)
                            .background(t.termBg, RoundedCornerShape(3.dp))
                            .border(1.dp, palette.uiBorder, RoundedCornerShape(3.dp))
                    )
                    Text(t.label, modifier = Modifier.weight(1f).padding(start = 8.dp), color = palette.uiText)
                    if (t.key == palette.key) Text("✓", color = palette.uiAccent)
                }
            }
            Text(
                "字級 ${fontSizeSp.toInt()} sp",
                style = MaterialTheme.typography.bodySmall,
                color = palette.uiMuted,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
            )
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(onClick = { onFontSize((fontSizeSp - 1).coerceAtLeast(8f)) }) {
                    Text("−", color = palette.uiText)
                }
                Text("${fontSizeSp.toInt()} sp", color = palette.uiText)
                TextButton(onClick = { onFontSize((fontSizeSp + 1).coerceAtMost(20f)) }) {
                    Text("＋", color = palette.uiText)
                }
                Text(
                    "（字級於下次開啟 terminal 生效）",
                    style = MaterialTheme.typography.bodySmall,
                    color = palette.uiMuted,
                )
            }
        }
    }
}

/** Shown when the server answers 401: enter token to unlock (stored in Keystore vault). */
@Composable
fun TokenUnlockDialog(
    url: String,
    onDismiss: () -> Unit,
    onSave: (String) -> Unit,
) {
    var token by remember { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("需要解鎖") },
        text = {
            Column {
                Text("伺服器回 401：請輸入 ZTERM_TOKEN（以 Keystore AES-GCM 加密儲存）。")
                OutlinedTextField(
                    value = token,
                    onValueChange = { token = it },
                    label = { Text("token") },
                    singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                )
            }
        },
        confirmButton = { Button(onClick = { onSave(token) }, enabled = token.isNotBlank()) { Text("解鎖") } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("稍後") } },
    )
}
