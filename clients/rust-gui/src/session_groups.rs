use crate::protocol::{Dispatcher, SessionInfo};
use crate::session_indicators::{session_task_state, TaskState};
use std::collections::{BTreeMap, HashMap};

const UNGROUPED: &str = "ungrouped";

pub(crate) fn group_key(session: &SessionInfo) -> Option<String> {
    session.managed.then(|| {
        session.dispatcher.as_ref().map_or_else(
            || UNGROUPED.to_owned(),
            |dispatcher| format!("{}:{}", dispatcher.agent, dispatcher.session_id),
        )
    })
}

pub(crate) fn is_collapsed(preferences: &BTreeMap<String, bool>, key: &str) -> bool {
    preferences.get(key).copied().unwrap_or(key == UNGROUPED)
}

pub(crate) struct SessionGroup<'a> {
    pub key: String,
    pub dispatcher: Option<&'a Dispatcher>,
    pub label: Option<&'a str>,
    pub sessions: Vec<&'a SessionInfo>,
    pub review: usize,
    pub waiting: usize,
}

impl SessionGroup<'_> {
    pub fn title(&self, ungrouped: &str) -> String {
        let Some(dispatcher) = self.dispatcher else {
            return ungrouped.to_owned();
        };
        let agent = match dispatcher.agent.as_str() {
            "codex" => "Codex",
            other => other,
        };
        let id = &dispatcher.session_id;
        let mut chars = id.char_indices().rev();
        let start = chars.nth(7).map_or(0, |(index, _)| index);
        let prefix = if start > 0 { "…" } else { "" };
        let short_id = format!("{prefix}{}", &id[start..]);
        match self.label {
            Some(label) => format!("{label} · {agent} · {short_id}"),
            None => format!("{agent} · {short_id}"),
        }
    }
}

pub(crate) fn group_sessions(
    sessions: &[SessionInfo],
) -> (Vec<&SessionInfo>, Vec<SessionGroup<'_>>) {
    let mut ordered: Vec<_> = sessions.iter().collect();
    ordered.sort_by_key(|session| session.index);
    let mut personal = Vec::new();
    let mut by_key = HashMap::new();
    for session in ordered {
        let Some(key) = group_key(session) else {
            personal.push(session);
            continue;
        };
        let group = by_key.entry(key.clone()).or_insert_with(|| SessionGroup {
            key,
            dispatcher: session.dispatcher.as_ref(),
            label: None,
            sessions: Vec::new(),
            review: 0,
            waiting: 0,
        });
        group.sessions.push(session);
        if let Some(label) = session.dispatcher.as_ref().and_then(|d| d.label.as_deref()) {
            group.label = Some(label);
        }
        match session_task_state(session) {
            Some(TaskState::Review) => group.review += 1,
            Some(TaskState::Waiting) => group.waiting += 1,
            _ => {}
        }
    }
    let mut groups: Vec<_> = by_key.into_values().collect();
    groups.sort_by_key(|group| {
        (
            group.key == UNGROUPED,
            std::cmp::Reverse(group.sessions.last().unwrap().index),
        )
    });
    (personal, groups)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::GuiConfig;

    #[test]
    fn groups_by_agent_and_conversation_and_keeps_personal_sessions_at_the_top() {
        let sessions: Vec<SessionInfo> =
            serde_json::from_str(include_str!("../../../tests/fixtures/session-groups.json"))
                .unwrap();
        let (personal, groups) = group_sessions(&sessions);
        assert_eq!(personal[0].id, "personal");
        assert_eq!(personal.len(), 1);
        assert_eq!(
            groups.iter().map(|g| g.key.as_str()).collect::<Vec<_>>(),
            [
                "agy:conversation-1",
                "codex:conversation-1",
                "codex:conversation-2",
                UNGROUPED,
            ]
        );
        let ids = |i: usize| {
            groups[i]
                .sessions
                .iter()
                .map(|s| s.id.as_str())
                .collect::<Vec<_>>()
        };
        assert_eq!(ids(0), ["other-agent"]);
        assert_eq!(ids(1), ["review", "reviewed", "resumed"]);
        assert_eq!(ids(2), ["different"]);
        assert_eq!(ids(3), ["legacy"]);
        assert_eq!(
            groups
                .iter()
                .map(|g| (g.review, g.waiting))
                .collect::<Vec<_>>(),
            [(0, 0), (1, 0), (0, 1), (0, 1)]
        );
        assert_eq!(
            groups[1].title("Ungrouped"),
            "Latest label · Codex · …sation-1"
        );
        assert_eq!(groups[0].title("Ungrouped"), "agy · …sation-1");
    }

    #[test]
    fn reads_old_preferences_and_preserves_explicit_group_states() {
        let old: GuiConfig = serde_json::from_str(r#"{"language":"en"}"#).unwrap();
        assert_eq!(old.language, "en");
        assert!(is_collapsed(&old.collapsed_groups, UNGROUPED));
        assert!(!is_collapsed(&old.collapsed_groups, "codex:conversation-1"));
        let mut config = old;
        config.collapsed_groups.insert(UNGROUPED.to_owned(), false);
        config
            .collapsed_groups
            .insert("codex:conversation-1".into(), true);
        let restored: GuiConfig =
            serde_json::from_str(&serde_json::to_string(&config).unwrap()).unwrap();
        assert_eq!(restored.collapsed_groups, config.collapsed_groups);
    }
}
