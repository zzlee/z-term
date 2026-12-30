package dev.zterm.android

import androidx.compose.ui.graphics.Color
import org.json.JSONObject

/** Subset of z-term SessionInfo used by the app. */
data class Dispatcher(val agent: String, val sessionId: String, val label: String?)

data class ReviewDecision(val result: String, val feedback: String? = null)

data class SessionInfo(
    val id: String,
    val index: Int,
    val name: String,
    val oscTitle: String?,
    val customName: Boolean,
    val managed: Boolean,
    val alive: Boolean,
    val exitCode: Int?,
    val cols: Int,
    val rows: Int,
    val processTitle: String,
    val tmux: Boolean = false,
    val dispatcher: Dispatcher? = null,
    val review: ReviewDecision? = null,
    val reviewPending: Boolean = false,
) {
    /** Display name priority: customName's name > oscTitle > name. */
    val displayTitle: String
        get() = if (customName && name.isNotBlank()) {
            name
        } else {
            oscTitle?.takeIf { it.isNotBlank() } ?: name
        }

    companion object {
        fun fromJson(o: JSONObject): SessionInfo = SessionInfo(
            id = o.getString("id"),
            index = o.optInt("index", -1),
            name = o.optString("name", ""),
            oscTitle = o.optString("oscTitle").ifEmpty { null },
            customName = o.optBoolean("customName", false),
            managed = o.optBoolean("managed", false),
            alive = o.optBoolean("alive", false),
            exitCode = if (o.isNull("exitCode")) null else o.optInt("exitCode"),
            cols = o.optInt("cols", 80),
            rows = o.optInt("rows", 24),
            processTitle = o.optString("processTitle", ""),
            tmux = o.optBoolean("tmux", false),
            dispatcher = o.optJSONObject("dispatcher")?.let {
                Dispatcher(
                    agent = it.optString("agent", ""),
                    sessionId = it.optString("sessionId", ""),
                    label = it.optString("label").ifEmpty { null },
                )
            },
            review = o.optJSONObject("review")?.let {
                ReviewDecision(
                    result = it.optString("result", ""),
                    feedback = it.optString("feedback").ifEmpty { null },
                )
            },
            reviewPending = o.optBoolean("reviewPending", false),
        )
    }
}

// ---------------------------------------------------------------- task states (mirrors rust-gui session_indicators.rs)

enum class TaskState(val symbol: String, val color: Color, val label: String) {
    STARTING("◔", Color(0xFF22D3EE), "啟動中"),
    RUNNING("▶", Color(0xFF60A5FA), "進行中"),
    WAITING("!", Color(0xFFFBBF24), "等待操作"),
    REVIEW("◈", Color(0xFFC084FC), "待複核"),
    ACCEPTED("✓", Color(0xFF4ADE80), "已驗收"),
    NEEDS_CHANGES("↺", Color(0xFFFB923C), "需要調整"),
    INTERRUPTED("✕", Color(0xFFF87171), "中斷"),
    ;

    companion object {
        private val byLabel = entries.associateBy { it.label }

        /** Managed sessions carry a leading `[狀態]` bracket in their effective name. */
        fun parseManaged(name: String, managed: Boolean): TaskState? {
            if (!managed || !name.startsWith("[")) return null
            val bracket = name.substringAfter('[', "").substringBefore(']')
            return byLabel[bracket]
        }
    }
}

/** Priority: human rename (customName) > OSC title > name (rust-gui effective_session_name). */
fun effectiveSessionName(s: SessionInfo): String =
    if (!s.customName) s.oscTitle?.takeIf { it.isNotEmpty() } ?: s.name else s.name

fun sessionTaskState(s: SessionInfo): TaskState? {
    val state = TaskState.parseManaged(effectiveSessionName(s), s.managed) ?: return null
    if (state == TaskState.REVIEW && s.review != null) {
        return when (s.review!!.result) {
            "accepted" -> TaskState.ACCEPTED
            "needs_changes" -> TaskState.NEEDS_CHANGES
            else -> TaskState.REVIEW
        }
    }
    return state
}

/**
 * rust-gui permission rule: only personal (unmanaged) exited sessions may be
 * restarted; managed exited sessions stay close-only.
 */
fun canRestartSession(s: SessionInfo): Boolean = !s.managed && !s.alive

/** Accepted/NeedsChanges replace the bracket prefix with the decided label. */
fun displaySessionName(s: SessionInfo): String {
    val name = effectiveSessionName(s)
    return when (val state = sessionTaskState(s)) {
        TaskState.ACCEPTED, TaskState.NEEDS_CHANGES -> {
            val suffix = name.substringAfter(']', "")
            "[${state.label}]$suffix"
        }
        else -> name
    }
}

fun formatPtyMeta(s: SessionInfo): String =
    if (s.alive) {
        val tmux = if (s.tmux) "tmux · " else ""
        val proc = s.processTitle.ifBlank { "sh" }
        "$tmux$proc · ${s.cols}x${s.rows}"
    } else {
        "已結束 (${s.exitCode ?: 0})"
    }

fun formatSessionMeta(s: SessionInfo): String =
    if (s.managed) "z-tasks · ${formatPtyMeta(s)}" else formatPtyMeta(s)

// ---------------------------------------------------------------- grouping (mirrors rust-gui session_groups.rs)

const val UNGROUPED = "ungrouped"

data class SessionGroup(
    val key: String,
    val agent: String?,
    val dispatcherSessionId: String?,
    val label: String?,
    val sessions: List<SessionInfo>,
    val review: Int,
    val waiting: Int,
) {
    val title: String
        get() {
            if (agent == null) return "未分組"
            val agentName = if (agent == "codex") "Codex" else agent
            val id = dispatcherSessionId ?: ""
            val short = if (id.length > 8) "…" + id.takeLast(8) else id
            val prefix = label?.let { "$it · " } ?: ""
            return "$prefix$agentName · $short"
        }
}

fun groupKey(s: SessionInfo): String? {
    if (!s.managed) return null
    val d = s.dispatcher ?: return UNGROUPED
    return "${d.agent}:${d.sessionId}"
}

/** Personal (unmanaged) sessions first; named groups by newest index; ungrouped last. */
fun groupSessions(sessions: List<SessionInfo>): Pair<List<SessionInfo>, List<SessionGroup>> {
    val ordered = sessions.sortedBy { it.index }
    val personal = ArrayList<SessionInfo>()
    val byKey = LinkedHashMap<String, SessionGroup>()
    for (s in ordered) {
        val key = groupKey(s) ?: run {
            personal.add(s)
            continue
        }
        val g = byKey.getOrPut(key) {
            SessionGroup(key, s.dispatcher?.agent, s.dispatcher?.sessionId, null, ArrayList(), 0, 0)
        }
        (g.sessions as ArrayList).add(s)
        if (s.dispatcher?.label != null) {
            // rebuild with label since data class is immutable
            byKey[key] = g.copy(label = s.dispatcher.label)
        }
        when (sessionTaskState(s)) {
            TaskState.REVIEW -> byKey[key] = byKey.getValue(key).copy(review = byKey.getValue(key).review + 1)
            TaskState.WAITING -> byKey[key] = byKey.getValue(key).copy(waiting = byKey.getValue(key).waiting + 1)
            else -> Unit
        }
    }
    val groups = byKey.values.sortedWith(
        compareBy<SessionGroup>({
            it.key == UNGROUPED
        }, { -it.sessions.maxOf { s -> s.index }}),
    )
    return personal to groups
}
