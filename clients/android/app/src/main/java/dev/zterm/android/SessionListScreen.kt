package dev.zterm.android

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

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
    onCreateError: (String) -> Unit,
    onOpenSession: (String) -> Unit,
    collapsedGroups: Set<String>,
    onToggleCollapse: (String) -> Unit,
    onSettings: () -> Unit,
) {
    val pullState = rememberPullToRefreshState()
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
        modifier = Modifier.fillMaxSize().padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text("z-term Android", style = MaterialTheme.typography.titleMedium)

        ServerBar(
            displayName = serverName,
            status = controller.connStatus,
            entries = entries,
            onSwitch = onSwitch,
            onManage = onManage,
            onSettings = onSettings,
        )

        Text(
            controller.statusText,
            style = MaterialTheme.typography.bodySmall,
            color = Color(0xFFAAAAAA),
        )

        Button(
            onClick = { controller.createSession { err -> err?.let(onCreateError) } },
            modifier = Modifier.fillMaxWidth(),
        ) {
            Text("新增 session")
        }

        val (personal, groups) = groupSessions(controller.sessions)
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
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                items(rows) { row ->
                    when (row) {
                        is ListRow.Personal -> SessionCard(row.session) { onOpenSession(row.session.id) }
                        is ListRow.Member -> SessionCard(row.session) { onOpenSession(row.session.id) }
                        is ListRow.Header -> GroupHeader(row) { onToggleCollapse(row.group.key) }
                    }
                }
            }
        }
    }
}

@Composable
private fun GroupHeader(row: ListRow.Header, onClick: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(vertical = 6.dp, horizontal = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(
            row.group.title,
            style = MaterialTheme.typography.bodyMedium,
            color = Color(0xFFCCCCCC),
            modifier = Modifier.weight(1f),
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (row.group.review > 0) {
            Text(
                "複核 ${row.group.review}",
                style = MaterialTheme.typography.bodySmall,
                color = TaskState.REVIEW.color,
            )
        }
        if (row.group.waiting > 0) {
            Text(
                "等待 ${row.group.waiting}",
                style = MaterialTheme.typography.bodySmall,
                color = TaskState.WAITING.color,
            )
        }
        Text(
            if (row.collapsed) "▸" else "▾",
            style = MaterialTheme.typography.bodySmall,
            color = Color(0xFFAAAAAA),
        )
    }
}

@Composable
private fun SessionCard(session: SessionInfo, onClick: () -> Unit) {
    val state = sessionTaskState(session)
    Button(
        onClick = onClick,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (state != null) {
                TaskGlyph(state)
            } else if (session.managed) {
                Text("M", color = Color(0xFF38BDF8))
            }
            Text("${session.index}", modifier = Modifier.padding(end = 2.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    displaySessionName(session),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    style = MaterialTheme.typography.bodyMedium,
                )
                Text(
                    formatSessionMeta(session),
                    style = MaterialTheme.typography.bodySmall,
                    color = Color(0xFFAAAAAA),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (!session.alive) {
                Text(
                    " exited(${session.exitCode ?: "?"})",
                    color = Color(0xFFE57373),
                    style = MaterialTheme.typography.bodySmall,
                )
            }
        }
    }
}

/** Colored glyph chip matching rust-gui paint_task_state_glyph. */
@Composable
private fun TaskGlyph(state: TaskState) {
    Box(
        modifier = Modifier
            .size(18.dp)
            .background(state.color.copy(alpha = 0.15f), MaterialTheme.shapes.extraSmall)
            .border(1.dp, state.color.copy(alpha = 0.42f), MaterialTheme.shapes.extraSmall),
        contentAlignment = Alignment.Center,
    ) {
        Text(state.symbol, color = state.color, fontSize = 11.sp)
    }
}
