package dev.zterm.android

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

@Composable
fun SessionListScreen(
    controller: SessionsController,
    draftUrl: String,
    onDraftChange: (String) -> Unit,
    onConnect: () -> Unit,
    onCreateError: (String) -> Unit,
    onOpenSession: (String) -> Unit,
) {
    Column(
        modifier = Modifier.fillMaxSize().padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text("z-term Android spike", style = MaterialTheme.typography.titleMedium)

        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(
                value = draftUrl,
                onValueChange = onDraftChange,
                modifier = Modifier.weight(1f),
                singleLine = true,
                label = { Text("Server") },
            )
            Button(onClick = onConnect) { Text("Connect") }
        }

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

        LazyColumn(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            items(controller.sessions, key = { it.id }) { s ->
                SessionRow(s) { onOpenSession(s.id) }
            }
        }
    }
}

@Composable
private fun SessionRow(session: SessionInfo, onClick: () -> Unit) {
    Button(
        onClick = onClick,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text("${session.index}", modifier = Modifier.padding(end = 4.dp))
            Text(
                session.displayTitle,
                modifier = Modifier.weight(1f),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (session.managed) {
                Text("M", color = Color(0xFF66BBFF))
            }
            if (session.alive) {
                Text("alive", color = Color(0xFF81C784))
            } else {
                Text("exited(${session.exitCode ?: "?"})", color = Color(0xFFE57373))
            }
        }
    }
}
