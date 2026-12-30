package dev.zterm.android

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * M2 item 3: review strip for managed sessions awaiting review (rust-gui
 * draw_review_strip). Shows the decided state + feedback once reviewed, or a
 * feedback field with 驗收通過 / 需要調整 buttons while pending.
 */
@Composable
fun ReviewStrip(
    session: SessionInfo,
    onSubmit: (String, String) -> Unit,
    onError: (Int?, String) -> Unit,
) {
    val palette = LocalPalette.current
    var feedback by remember(session.id) { mutableStateOf("") }
    var inFlight by remember(session.id) { mutableStateOf(false) }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(palette.uiSurface, RoundedCornerShape(6.dp))
            .border(1.dp, palette.uiBorder, RoundedCornerShape(6.dp))
            .padding(horizontal = 8.dp, vertical = 4.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        val review = session.review
        if (review != null) {
            val state = when (review.result) {
                "accepted" -> TaskState.ACCEPTED
                "needs_changes" -> TaskState.NEEDS_CHANGES
                else -> TaskState.REVIEW
            }
            Row(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    state.label,
                    color = state.color,
                    fontWeight = androidx.compose.ui.text.font.FontWeight.Bold,
                    fontSize = 13.sp,
                )
                Text(
                    review.feedback ?: "",
                    color = palette.uiText,
                    fontSize = 12.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        } else {
            val tooLong = feedback.trim().length > 1000
            OutlinedTextField(
                value = feedback,
                onValueChange = { feedback = it },
                modifier = Modifier.fillMaxWidth(),
                enabled = !inFlight,
                singleLine = false,
                maxLines = 3,
                label = { Text("複核意見（≤1000 字）", fontSize = 11.sp) },
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (tooLong) {
                    Text(
                        "意見超過 1000 字",
                        color = androidx.compose.ui.graphics.Color(0xFFE5C07B),
                        fontSize = 11.sp,
                    )
                    Spacer(Modifier.width(8.dp))
                }
                Button(
                    onClick = {
                        inFlight = true
                        onSubmit("accepted", feedback.trim())
                    },
                    enabled = !inFlight && !tooLong,
                    colors = ButtonDefaults.buttonColors(
                        containerColor = TaskState.ACCEPTED.color.copy(alpha = 0.25f),
                        contentColor = palette.uiText,
                    ),
                ) {
                    Text("✓ 驗收通過", fontSize = 12.sp)
                }
                Spacer(Modifier.width(6.dp))
                Button(
                    onClick = {
                        inFlight = true
                        onSubmit("needs_changes", feedback.trim())
                    },
                    enabled = !inFlight && !tooLong,
                    colors = ButtonDefaults.buttonColors(
                        containerColor = TaskState.NEEDS_CHANGES.color.copy(alpha = 0.25f),
                        contentColor = palette.uiText,
                    ),
                ) {
                    Text("↺ 需要調整", fontSize = 12.sp)
                }
            }
        }
    }
    // inFlight reset happens via recomposition when the session updates
    // (refresh() replaces the session list); keep a watchdog reset here.
    androidx.compose.runtime.LaunchedEffect(inFlight) {
        if (inFlight) {
            kotlinx.coroutines.delay(8000)
            inFlight = false
        }
    }
}
