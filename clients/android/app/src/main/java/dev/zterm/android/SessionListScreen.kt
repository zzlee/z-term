package dev.zterm.android

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import android.widget.Toast
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver

private sealed interface ListRow {
    class Personal(val session: SessionInfo) : ListRow
    class Header(val group: SessionGroup, val collapsed: Boolean) : ListRow
    class Member(val session: SessionInfo) : ListRow
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SessionListScreen(
    controller: SessionsController,
    entries: List<ServerEntry>,
    serverName: String,
    onSwitch: (ServerEntry) -> Unit,
    onManage: () -> Unit,
    onSettings: () -> Unit,
    onCreateError: (String) -> Unit,
    onOpenSession: (String) -> Unit,
    onCreateFailsafe: () -> Unit,
    collapsedGroups: Set<String>,
    onToggleCollapse: (String) -> Unit,
    activeSessionId: String?,
) {
    val palette = LocalPalette.current
    val pullState = rememberPullToRefreshState()
    var menuSession by androidx.compose.runtime.remember { androidx.compose.runtime.mutableStateOf<SessionInfo?>(null) }
    var renameTarget by androidx.compose.runtime.remember { androidx.compose.runtime.mutableStateOf<SessionInfo?>(null) }
    var confirmClose by androidx.compose.runtime.remember { androidx.compose.runtime.mutableStateOf<SessionInfo?>(null) }
    var shutdownConfirm by androidx.compose.runtime.remember { androidx.compose.runtime.mutableStateOf(false) }
    val context = LocalContext.current
    // M1 item 5: proactive reconnect on resume.
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner) {
        val obs = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) controller.proactiveReconnect()
        }
        lifecycleOwner.lifecycle.addObserver(obs)
        onDispose { lifecycleOwner.lifecycle.removeObserver(obs) }
    }

    Column(
        modifier = Modifier.fillMaxSize().background(palette.uiBg).padding(8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        // sidebar header (rust-gui draw_sidebar_contents top row)
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                "z-term",
                style = MaterialTheme.typography.titleMedium,
                color = palette.uiAccent,
                fontWeight = FontWeight.Bold,
            )
            Text(
                "● ${if (controller.connStatus == ConnStatus.CONNECTED) "已連線" else "重連中"}",
                style = MaterialTheme.typography.bodySmall,
                fontSize = 10.5.sp,
                color = connColor(controller.connStatus, palette),
            )
            Spacer(Modifier.weight(1f))
            Text(
                "${controller.sessions.size}",
                style = MaterialTheme.typography.bodySmall,
                color = palette.uiMuted,
            )
            Text(
                "⚙",
                style = MaterialTheme.typography.bodyMedium,
                color = palette.uiText,
                modifier = Modifier.clickable(onClick = onSettings).padding(4.dp),
            )
        }
        Text(
            controller.statusText,
            style = MaterialTheme.typography.bodySmall,
            fontSize = 10.5.sp,
            color = palette.uiMuted,
        )

        ServerBar(
            displayName = serverName,
            status = controller.connStatus,
            entries = entries,
            onSwitch = onSwitch,
            onManage = onManage,
            onSettings = onSettings,
        )

        // footer-style action row: new session (accent) + failsafe
        Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            Box(
                modifier = Modifier
                    .weight(1f)
                    .background(palette.uiAccent, RoundedCornerShape(4.dp))
                    .clickable { controller.createSession(false) { err -> err?.let(onCreateError) } }
                    .padding(vertical = 7.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text("新增 session", color = Color.Black, fontSize = 13.sp)
            }
            Box(
                modifier = Modifier
                    .weight(1f)
                    .background(palette.uiSurfaceElevated, RoundedCornerShape(4.dp))
                    .border(1.dp, palette.uiBorder, RoundedCornerShape(4.dp))
                    .clickable(onClick = onCreateFailsafe)
                    .padding(vertical = 7.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text("failsafe", color = palette.uiText, fontSize = 13.sp)
            }
        }

        // M2 item 4: server ops row (snapshot / restore / shutdown)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OpsButton("📸 快照") {
                controller.serverAction("snapshot") { body, err ->
                    if (err != null) toastMsg(context, "快照失敗：$err")
                    else toastMsg(context, "快照已存：${jsonInt(body, "count")} 個 session")
                }
            }
            OpsButton("♻ 還原") {
                controller.serverAction("restore") { body, err ->
                    if (err != null) toastMsg(context, "還原失敗：$err")
                    else toastMsg(
                        context,
                        "還原：restored ${jsonArr(body, "restored")} · skipped ${jsonArr(body, "skipped")}",
                    )
                }
            }
            OpsButton("⏻ 關閉全部", danger = true) { shutdownConfirm = true }
        }

        val (personal, groups) = groupSessions(controller.sessions + controller.mocks)
        val rows = buildList {
            personal.forEach { add(ListRow.Personal(it)) }
            groups.forEach { g ->
                val isCollapsed = collapsedGroups.contains(g.key)
                add(ListRow.Header(g, isCollapsed))
                if (!isCollapsed) g.sessions.forEach { add(ListRow.Member(it)) }
            }
        }

        PullToRefreshBox(
            isRefreshing = controller.refreshing,
            onRefresh = { controller.refresh() },
            state = pullState,
            modifier = Modifier.fillMaxWidth().weight(1f),
        ) {
            LazyColumn(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                items(rows) { row ->
                    when (row) {
                        is ListRow.Personal -> Column {
                            SessionCard(
                                row.session,
                                active = row.session.id == activeSessionId,
                                onClick = { onOpenSession(row.session.id) },
                                onLongClick = { menuSession = row.session },
                            )
                            ReviewStripFor(row.session, controller)
                        }
                        is ListRow.Member -> Column {
                            SessionCard(
                                row.session,
                                active = row.session.id == activeSessionId,
                                onClick = { onOpenSession(row.session.id) },
                                onLongClick = { menuSession = row.session },
                            )
                            ReviewStripFor(row.session, controller)
                        }
                        is ListRow.Header -> GroupHeader(row) { onToggleCollapse(row.group.key) }
                    }
                }
            }
        }
    }

    // M2 item 2: long-press action menu (rust-gui permission rules)
    menuSession?.let { ms ->
        androidx.compose.material3.AlertDialog(
            onDismissRequest = { menuSession = null },
            title = { Text("[${ms.index}] ${displaySessionName(ms)}") },
            text = {
                Column {
                    if (!ms.managed) {
                        TextButton(onClick = {
                            menuSession = null
                            renameTarget = ms
                        }) { Text("✎ 重新命名") }
                        if (!ms.alive) {
                            TextButton(onClick = {
                                menuSession = null
                                controller.restartSession(ms.id) { err -> err?.let(onCreateError) }
                            }) { Text("↻ 重新啟動") }
                        }
                    }
                    if (!ms.managed || !ms.alive) {
                        TextButton(onClick = {
                            menuSession = null
                            confirmClose = ms
                        }) { Text("✕ 關閉", color = Color(0xFFEF5350)) }
                    }
                    if (ms.managed && ms.alive) {
                        Text(
                            "live managed session 不可關閉（由 dispatcher 管理）",
                            style = MaterialTheme.typography.bodySmall,
                            color = palette.uiMuted,
                        )
                    }
                }
            },
            confirmButton = {},
            dismissButton = {
                TextButton(onClick = { menuSession = null }) { Text("取消") }
            },
        )
    }

    renameTarget?.let { rt ->
        var name by androidx.compose.runtime.remember { androidx.compose.runtime.mutableStateOf(displaySessionName(rt)) }
        androidx.compose.material3.AlertDialog(
            onDismissRequest = { renameTarget = null },
            title = { Text("重新命名") },
            text = {
                androidx.compose.material3.OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    singleLine = true,
                    label = { Text("名稱") },
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    renameTarget = null
                    controller.renameSession(rt.id, name) { err -> err?.let(onCreateError) }
                }) { Text("儲存") }
            },
            dismissButton = {
                TextButton(onClick = { renameTarget = null }) { Text("取消") }
            },
        )
    }

    if (shutdownConfirm) {
        androidx.compose.material3.AlertDialog(
            onDismissRequest = { shutdownConfirm = false },
            title = { Text("關閉全部 session？") },
            text = {
                Text("將儲存快照並終止所有 managed session；server process 是否退出依 server 設定。")
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        shutdownConfirm = false
                        controller.serverAction("shutdown") { body, err ->
                            if (err != null) toastMsg(context, "關閉失敗：$err")
                            else toastMsg(
                                context,
                                "已關閉：快照已存（${jsonInt(body, "count")} 個 session）",
                            )
                        }
                    },
                ) { Text("關閉", color = Color(0xFFFF6B6B)) }
            },
            dismissButton = {
                TextButton(onClick = { shutdownConfirm = false }) { Text("取消") }
            },
        )
    }

    confirmClose?.let { cc ->
        androidx.compose.material3.AlertDialog(
            onDismissRequest = { confirmClose = null },
            title = { Text("關閉 session？") },
            text = { Text("[${cc.index}] ${displaySessionName(cc)} 將被終止／清除，無法復原。") },
            confirmButton = {
                TextButton(onClick = {
                    confirmClose = null
                    controller.killSession(cc.id) { err -> err?.let(onCreateError) }
                }) { Text("關閉", color = Color(0xFFEF5350)) }
            },
            dismissButton = {
                TextButton(onClick = { confirmClose = null }) { Text("取消") }
            },
        )
    }
}

@Composable
private fun ReviewStripFor(session: SessionInfo, controller: SessionsController) {
    if (!(session.managed && (session.reviewPending || session.review != null))) return
    val context = LocalContext.current
    ReviewStrip(
        session = session,
        onSubmit = { result, fb ->
            controller.submitReview(session.id, result, fb) { code, msg ->
                Toast.makeText(
                    context,
                    when {
                        code == 409 -> "複核衝突：伺服器狀態已變，已重新整理"
                        msg != null -> "複核失敗：$msg"
                        else -> "複核已送出"
                    },
                    Toast.LENGTH_SHORT,
                ).show()
            }
        },
        onError = { _, _ -> },
    )
}

@Composable
private fun GroupHeader(row: ListRow.Header, onClick: () -> Unit) {
    val palette = LocalPalette.current
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(vertical = 4.dp, horizontal = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(
            "${if (row.collapsed) "▸" else "▾"} ${row.group.title}",
            style = MaterialTheme.typography.bodyMedium,
            fontWeight = FontWeight.Bold,
            color = palette.uiText,
            modifier = Modifier.weight(1f),
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Text(
            "${row.group.sessions.size}  ◈ ${row.group.review}  ! ${row.group.waiting}",
            style = MaterialTheme.typography.bodySmall,
            fontSize = 11.sp,
            color = palette.uiMuted,
        )
    }
}

@Composable
private fun SessionCard(
    session: SessionInfo,
    active: Boolean,
    onClick: () -> Unit,
    onLongClick: () -> Unit,
) {
    val palette = LocalPalette.current
    val state = sessionTaskState(session)
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .background(
                if (active) palette.uiSurfaceElevated else Color.Transparent,
                RoundedCornerShape(6.dp),
            )
            .border(
                1.dp,
                if (active) palette.uiAccent else Color.Transparent,
                RoundedCornerShape(6.dp),
            )
            .pointerInput(session.id) {
                detectTapGestures(onTap = { onClick() }, onLongPress = { onLongClick() })
            }
            .padding(horizontal = 8.dp, vertical = 6.dp),
    ) {
        Row(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            OwnerIcon(managed = session.managed, active = active)
            Column(modifier = Modifier.weight(1f)) {
                Row(
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (state != null) TaskGlyph(state)
                    Text(
                        "[${session.index}] ${displaySessionName(session)}",
                        fontWeight = FontWeight.Bold,
                        fontSize = 14.sp,
                        color = palette.uiText,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Text(
                    formatSessionMeta(session),
                    fontSize = 11.sp,
                    color = palette.uiMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

/** rust-gui paint_owner_icon: person glyph (personal) / robot glyph (managed). */
@Composable
private fun OwnerIcon(managed: Boolean, active: Boolean) {
    val palette = LocalPalette.current
    val fg = when {
        managed -> Color(0xFF38BDF8)
        active -> palette.uiText
        else -> palette.uiMuted
    }
    val bg = if (managed) Color(0xFF38BDF8).copy(alpha = 0.13f) else palette.uiMuted.copy(alpha = 0.12f)
    val border = if (managed) Color(0xFF38BDF8).copy(alpha = 0.36f) else palette.uiMuted.copy(alpha = 0.25f)
    Canvas(
        Modifier
            .size(20.dp)
            .background(bg, RoundedCornerShape(5.dp))
            .border(1.dp, border, RoundedCornerShape(5.dp)),
    ) {
        val w = size.width
        val h = size.height
        val stroke = Stroke(width = 1.4.dp.toPx(), cap = StrokeCap.Round)
        if (managed) {
            drawLine(fg, Offset(w / 2, h * 0.13f), Offset(w / 2, h * 0.26f), 1.3.dp.toPx())
            drawCircle(fg, 1.1.dp.toPx(), Offset(w / 2, h * 0.12f))
            drawRoundRect(
                fg,
                topLeft = Offset(w * 0.17f, h * 0.26f),
                size = Size(w * 0.66f, h * 0.48f),
                cornerRadius = CornerRadius(3.dp.toPx()),
                style = stroke,
            )
            drawCircle(fg, 1.1.dp.toPx(), Offset(w * 0.35f, h * 0.5f))
            drawCircle(fg, 1.1.dp.toPx(), Offset(w * 0.65f, h * 0.5f))
            drawLine(fg, Offset(w * 0.3f, h * 0.82f), Offset(w * 0.7f, h * 0.82f), 1.2.dp.toPx())
        } else {
            drawCircle(fg, 2.6.dp.toPx(), Offset(w / 2, h * 0.34f), style = stroke)
            drawArc(
                fg,
                startAngle = 180f,
                sweepAngle = 180f,
                useCenter = false,
                topLeft = Offset(w / 2 - 4.6.dp.toPx(), h * 0.52f),
                size = Size(9.2.dp.toPx(), 8.0.dp.toPx()),
                style = stroke,
            )
        }
    }
}

/** Colored glyph chip matching rust-gui paint_task_state_glyph. */
@Composable
private fun TaskGlyph(state: TaskState) {
    Box(
        modifier = Modifier
            .size(18.dp)
            .background(state.color.copy(alpha = 0.15f), RoundedCornerShape(4.dp))
            .border(1.dp, state.color.copy(alpha = 0.42f), RoundedCornerShape(4.dp)),
        contentAlignment = Alignment.Center,
    ) {
        Text(state.symbol, color = state.color, fontSize = 11.sp)
    }
}

// ---- M2 item 4 helpers ----

private fun toastMsg(c: android.content.Context, msg: String) =
    Toast.makeText(c, msg, Toast.LENGTH_SHORT).show()

private fun jsonInt(body: String?, key: String): Int =
    runCatching { org.json.JSONObject(body ?: "{}").optInt(key) }.getOrDefault(0)

private fun jsonArr(body: String?, key: String): Int =
    runCatching { org.json.JSONObject(body ?: "{}").optJSONArray(key)?.length() ?: 0 }
        .getOrDefault(0)

@Composable
private fun OpsButton(label: String, danger: Boolean = false, onClick: () -> Unit) {
    val palette = LocalPalette.current
    Box(
        modifier = Modifier
            .background(palette.uiSurfaceElevated, RoundedCornerShape(4.dp))
            .border(1.dp, if (danger) Color(0xFFFF6B6B) else palette.uiBorder, RoundedCornerShape(4.dp))
            .clickable(onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 6.dp),
    ) {
        Text(label, color = if (danger) Color(0xFFFF6B6B) else palette.uiText, fontSize = 12.sp)
    }
}
