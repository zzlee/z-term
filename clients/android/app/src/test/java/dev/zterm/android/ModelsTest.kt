package dev.zterm.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** M2 item 6: session model semantics mirrored from rust-gui. */
class ModelsTest {
    private fun sess(
        id: String = "s",
        index: Int = 1,
        name: String = "n",
        oscTitle: String? = null,
        customName: Boolean = false,
        managed: Boolean = false,
        alive: Boolean = true,
        exitCode: Int? = null,
        cols: Int = 80,
        rows: Int = 24,
        processTitle: String = "sh",
        tmux: Boolean = false,
        dispatcher: Dispatcher? = null,
        review: ReviewDecision? = null,
    ) = SessionInfo(
        id, index, name, oscTitle, customName, managed, alive,
        exitCode, cols, rows, processTitle, tmux, dispatcher, review, false,
    )

    @Test
    fun effectiveNamePriority() {
        assertEquals("osc", effectiveSessionName(sess(name = "raw", oscTitle = "osc")))
        assertEquals(
            "raw",
            effectiveSessionName(sess(name = "raw", oscTitle = "osc", customName = true)),
        )
    }

    @Test
    fun taskStateOnlyForManaged() {
        assertEquals(TaskState.RUNNING, sessionTaskState(sess(managed = true, name = "[進行中] x")))
        assertNull(sessionTaskState(sess(managed = false, name = "[進行中] x")))
        assertNull(sessionTaskState(sess(managed = true, name = "plain")))
    }

    @Test
    fun reviewDecisionOverridesBracket() {
        val s = sess(managed = true, name = "[待複核] x", review = ReviewDecision("accepted"))
        assertEquals(TaskState.ACCEPTED, sessionTaskState(s))
        assertEquals("[已驗收] x", displaySessionName(s))
        val n = sess(managed = true, name = "[待複核] x", review = ReviewDecision("needs_changes"))
        assertEquals("[需要調整] x", displaySessionName(n))
    }

    @Test
    fun groupKeys() {
        assertNull(groupKey(sess()))
        assertEquals(UNGROUPED, groupKey(sess(managed = true)))
        assertEquals(
            "codex:s1",
            groupKey(sess(managed = true, dispatcher = Dispatcher("codex", "s1", null))),
        )
    }

    @Test
    fun groupingSplitsPersonalAndGroups() {
        val d = Dispatcher("codex", "s1", "label")
        val (personal, groups) = groupSessions(
            listOf(
                sess(id = "a", index = 1),
                sess(id = "b", index = 2, managed = true, dispatcher = d),
                sess(id = "c", index = 3, managed = true, dispatcher = d),
                sess(id = "e", index = 4, managed = true),
            ),
        )
        assertEquals(1, personal.size)
        assertEquals(2, groups.size)
        val named = groups.first { it.key == "codex:s1" }
        assertEquals(2, named.sessions.size)
        assertEquals("label", named.label)
    }

    @Test
    fun metaFormatting() {
        assertEquals(
            "tmux · sh · 80x24",
            formatPtyMeta(sess(alive = true, tmux = true, processTitle = "")),
        )
        assertEquals("已結束 (137)", formatPtyMeta(sess(alive = false, exitCode = 137)))
        assertEquals("z-tasks · sh · 80x24", formatSessionMeta(sess(managed = true)))
    }

    @Test
    fun canRestartOnlyPersonalExited() {
        assertEquals(true, canRestartSession(sess(alive = false)))
        assertEquals(false, canRestartSession(sess(alive = true)))
        assertEquals(false, canRestartSession(sess(alive = false, managed = true)))
        assertEquals(false, canRestartSession(sess(alive = true, managed = true)))
    }
}