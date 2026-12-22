use crate::i18n::Strings;
use crate::protocol::{ReviewResult, SessionInfo};
use crate::themes::ThemePalette;
use eframe::egui::{self, Color32, CornerRadius, Pos2, Shape, Stroke, StrokeKind};
use std::f32::consts::TAU;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionOwner {
    Personal,
    Managed,
}

impl SessionOwner {
    pub fn from_managed(managed: bool) -> Self {
        if managed {
            SessionOwner::Managed
        } else {
            SessionOwner::Personal
        }
    }

    pub fn label(self, tr: &Strings) -> &'static str {
        match self {
            SessionOwner::Personal => tr.owner_personal,
            SessionOwner::Managed => tr.managed_session,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskState {
    Starting,
    Running,
    Waiting,
    Review,
    Accepted,
    NeedsChanges,
    Interrupted,
}

impl TaskState {
    pub const ALL: [TaskState; 7] = [
        TaskState::Starting,
        TaskState::Running,
        TaskState::Waiting,
        TaskState::Review,
        TaskState::Accepted,
        TaskState::NeedsChanges,
        TaskState::Interrupted,
    ];

    pub fn status_text(self) -> &'static str {
        match self {
            TaskState::Starting => "啟動中",
            TaskState::Running => "進行中",
            TaskState::Waiting => "等待操作",
            TaskState::Review => "待複核",
            TaskState::Accepted => "已驗收",
            TaskState::NeedsChanges => "需要調整",
            TaskState::Interrupted => "中斷",
        }
    }

    pub fn symbol(self) -> &'static str {
        match self {
            TaskState::Starting => "◔",
            TaskState::Running => "▶",
            TaskState::Waiting => "!",
            TaskState::Review => "◈",
            TaskState::Accepted => "✓",
            TaskState::NeedsChanges => "↺",
            TaskState::Interrupted => "✕",
        }
    }

    pub fn color(self) -> Color32 {
        match self {
            TaskState::Starting => Color32::from_rgb(0x22, 0xd3, 0xee),
            TaskState::Running => Color32::from_rgb(0x60, 0xa5, 0xfa),
            TaskState::Waiting => Color32::from_rgb(0xfb, 0xbf, 0x24),
            TaskState::Review => Color32::from_rgb(0xc0, 0x84, 0xfc),
            TaskState::Accepted => Color32::from_rgb(0x4a, 0xde, 0x80),
            TaskState::NeedsChanges => Color32::from_rgb(0xfb, 0x92, 0x3c),
            TaskState::Interrupted => Color32::from_rgb(0xf8, 0x71, 0x71),
        }
    }

    pub fn label(self, tr: &Strings) -> &'static str {
        match self {
            TaskState::Starting => tr.task_starting,
            TaskState::Running => tr.task_running,
            TaskState::Waiting => tr.task_waiting,
            TaskState::Review => tr.task_review,
            TaskState::Accepted => tr.task_accepted,
            TaskState::NeedsChanges => tr.task_needs_changes,
            TaskState::Interrupted => tr.task_interrupted,
        }
    }

    pub fn localized_label(self, tr: &Strings) -> String {
        let localized = self.label(tr);
        let raw = self.status_text();
        if localized == raw {
            raw.to_string()
        } else {
            format!("{localized} ({raw})")
        }
    }

    pub fn tooltip(self, tr: &Strings) -> String {
        format!("{}{}", tr.task_status_prefix, self.localized_label(tr))
    }
}

impl From<ReviewResult> for TaskState {
    fn from(result: ReviewResult) -> Self {
        match result {
            ReviewResult::Accepted => Self::Accepted,
            ReviewResult::NeedsChanges => Self::NeedsChanges,
        }
    }
}

pub fn parse_managed_task_state(name: &str, managed: bool) -> Option<TaskState> {
    if !managed {
        return None;
    }
    let rest = name.strip_prefix('[')?;
    let (bracket, _) = rest.split_once(']')?;
    match bracket {
        "啟動中" => Some(TaskState::Starting),
        "進行中" => Some(TaskState::Running),
        "等待操作" => Some(TaskState::Waiting),
        "待複核" => Some(TaskState::Review),
        "已驗收" => Some(TaskState::Accepted),
        "需要調整" => Some(TaskState::NeedsChanges),
        "中斷" => Some(TaskState::Interrupted),
        _ => None,
    }
}

/// Sidebar title priority: human rename (custom_name) > OSC title > name.
pub fn effective_session_name(session: &SessionInfo) -> &str {
    if !session.custom_name {
        if let Some(title) = session.osc_title.as_deref() {
            if !title.is_empty() {
                return title;
            }
        }
    }
    &session.name
}

pub fn session_task_state(session: &SessionInfo) -> Option<TaskState> {
    let state = parse_managed_task_state(effective_session_name(session), session.managed)?;
    if state == TaskState::Review {
        if let Some(review) = &session.review {
            return Some(review.result.into());
        }
    }
    Some(state)
}

pub fn display_session_name(session: &SessionInfo, tr: &Strings) -> String {
    let name = effective_session_name(session);
    match session_task_state(session) {
        Some(state @ (TaskState::Accepted | TaskState::NeedsChanges)) => {
            let suffix = name.split_once(']').map_or("", |(_, suffix)| suffix);
            format!("[{}]{suffix}", state.label(tr))
        }
        _ => name.to_string(),
    }
}

pub fn format_pty_meta(session: &SessionInfo, tr: &Strings) -> String {
    if session.alive {
        let tmux_prefix = if session.tmux { "tmux · " } else { "" };
        let proc = if session.process_title.is_empty() {
            "sh"
        } else {
            session.process_title.as_str()
        };
        format!("{tmux_prefix}{proc} · {}x{}", session.cols, session.rows)
    } else {
        format!("{} ({})", tr.exited, session.exit_code.unwrap_or(0))
    }
}

pub fn format_session_meta(session: &SessionInfo, tr: &Strings) -> String {
    let pty = format_pty_meta(session, tr);
    if session.managed {
        format!("{} · {pty}", tr.owner_managed_short)
    } else {
        pty
    }
}

pub fn format_session_tooltip(session: &SessionInfo, tr: &Strings) -> String {
    let owner = SessionOwner::from_managed(session.managed);
    let mut lines = vec![
        format!("[{}] {}", session.index, display_session_name(session, tr)),
        owner.label(tr).to_string(),
    ];
    if let Some(state) = session_task_state(session) {
        lines.push(state.tooltip(tr));
    }
    lines.push(format_pty_meta(session, tr));
    lines.join("\n")
}

pub fn paint_owner_icon(
    ui: &mut egui::Ui,
    owner: SessionOwner,
    active: bool,
    palette: &ThemePalette,
    tooltip: &str,
) -> egui::Response {
    let (rect, resp) = ui.allocate_exact_size(egui::vec2(20.0, 20.0), egui::Sense::click());
    let painter = ui.painter();

    let (fg, bg, border) = match owner {
        SessionOwner::Personal => {
            let fg = if active { palette.ui_text } else { palette.ui_muted };
            let bg = Color32::from_rgba_unmultiplied(
                palette.ui_muted.r(),
                palette.ui_muted.g(),
                palette.ui_muted.b(),
                30,
            );
            let border = Color32::from_rgba_unmultiplied(
                palette.ui_muted.r(),
                palette.ui_muted.g(),
                palette.ui_muted.b(),
                64,
            );
            (fg, bg, border)
        }
        SessionOwner::Managed => {
            let fg = Color32::from_rgb(0x38, 0xbd, 0xf8);
            let bg = Color32::from_rgba_unmultiplied(0x38, 0xbd, 0xf8, 32);
            let border = Color32::from_rgba_unmultiplied(0x38, 0xbd, 0xf8, 92);
            (fg, bg, border)
        }
    };

    painter.rect_filled(rect, CornerRadius::same(5), bg);
    painter.rect_stroke(rect, CornerRadius::same(5), Stroke::new(1.0, border), StrokeKind::Inside);

    let cx = rect.center().x;
    let cy = rect.center().y;
    match owner {
        SessionOwner::Personal => {
            painter.circle_stroke(Pos2::new(cx, cy - 3.0), 2.8, Stroke::new(1.4, fg));
            let pts: Vec<Pos2> = (0..=8)
                .map(|i| {
                    let t = i as f32 / 8.0;
                    let angle = std::f32::consts::PI + t * std::f32::consts::PI;
                    Pos2::new(cx + angle.cos() * 4.8, cy + 5.8 + angle.sin() * 3.8)
                })
                .collect();
            painter.add(Shape::line(pts, Stroke::new(1.4, fg)));
        }
        SessionOwner::Managed => {
            painter.line_segment(
                [Pos2::new(cx, rect.top() + 2.6), Pos2::new(cx, rect.top() + 5.0)],
                Stroke::new(1.3, fg),
            );
            painter.circle_filled(Pos2::new(cx, rect.top() + 2.4), 1.1, fg);
            let head = egui::Rect::from_min_max(
                Pos2::new(rect.left() + 3.4, rect.top() + 5.2),
                Pos2::new(rect.right() - 3.4, rect.bottom() - 3.0),
            );
            painter.rect_stroke(
                head,
                CornerRadius::same(3),
                Stroke::new(1.3, fg),
                StrokeKind::Inside,
            );
            painter.circle_filled(Pos2::new(cx - 2.6, cy + 0.8), 1.1, fg);
            painter.circle_filled(Pos2::new(cx + 2.6, cy + 0.8), 1.1, fg);
            painter.line_segment(
                [Pos2::new(cx - 2.2, rect.bottom() - 5.2), Pos2::new(cx + 2.2, rect.bottom() - 5.2)],
                Stroke::new(1.2, fg),
            );
        }
    }

    resp.on_hover_cursor(egui::CursorIcon::PointingHand)
        .on_hover_text(tooltip)
}

pub fn paint_task_state_glyph(ui: &mut egui::Ui, state: TaskState) {
    let (rect, _resp) = ui.allocate_exact_size(egui::vec2(15.0, 15.0), egui::Sense::hover());
    let painter = ui.painter();
    let color = state.color();
    let bg = Color32::from_rgba_unmultiplied(color.r(), color.g(), color.b(), 38);
    let border = Color32::from_rgba_unmultiplied(color.r(), color.g(), color.b(), 108);

    painter.rect_filled(rect, CornerRadius::same(4), bg);
    painter.rect_stroke(rect, CornerRadius::same(4), Stroke::new(1.0, border), StrokeKind::Inside);

    let c = rect.center();
    match state {
        TaskState::Starting => {
            let r = 4.2;
            let start = -std::f32::consts::FRAC_PI_2;
            let span = 0.75 * TAU;
            let pts: Vec<Pos2> = (0..=12)
                .map(|i| {
                    let a = start + span * (i as f32 / 12.0);
                    Pos2::new(c.x + a.cos() * r, c.y + a.sin() * r)
                })
                .collect();
            painter.add(Shape::line(pts, Stroke::new(1.6, color)));
            painter.circle_filled(Pos2::new(c.x, c.y - r), 1.2, color);
        }
        TaskState::Running => {
            painter.add(Shape::convex_polygon(
                vec![
                    Pos2::new(c.x - 2.7, c.y - 3.8),
                    Pos2::new(c.x + 3.8, c.y),
                    Pos2::new(c.x - 2.7, c.y + 3.8),
                ],
                color,
                Stroke::NONE,
            ));
        }
        TaskState::Waiting => {
            painter.line_segment(
                [Pos2::new(c.x, c.y - 4.0), Pos2::new(c.x, c.y + 1.0)],
                Stroke::new(2.0, color),
            );
            painter.circle_filled(Pos2::new(c.x, c.y + 3.4), 1.25, color);
        }
        TaskState::Review => {
            painter.add(Shape::closed_line(
                vec![
                    Pos2::new(c.x, c.y - 4.4),
                    Pos2::new(c.x + 4.4, c.y),
                    Pos2::new(c.x, c.y + 4.4),
                    Pos2::new(c.x - 4.4, c.y),
                ],
                Stroke::new(1.5, color),
            ));
            painter.circle_filled(c, 1.35, color);
        }
        TaskState::Accepted => {
            painter.add(Shape::line(
                vec![
                    Pos2::new(c.x - 3.8, c.y + 0.2),
                    Pos2::new(c.x - 1.1, c.y + 3.1),
                    Pos2::new(c.x + 4.0, c.y - 2.9),
                ],
                Stroke::new(1.8, color),
            ));
        }
        TaskState::NeedsChanges => {
            painter.text(c, egui::Align2::CENTER_CENTER, state.symbol(), egui::FontId::proportional(12.0), color);
        }
        TaskState::Interrupted => {
            painter.line_segment(
                [Pos2::new(c.x - 3.2, c.y - 3.2), Pos2::new(c.x + 3.2, c.y + 3.2)],
                Stroke::new(1.8, color),
            );
            painter.line_segment(
                [Pos2::new(c.x + 3.2, c.y - 3.2), Pos2::new(c.x - 3.2, c.y + 3.2)],
                Stroke::new(1.8, color),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::i18n::{strings, Lang};
    use std::collections::HashSet;

    fn sample_session(name: &str, managed: bool, alive: bool) -> SessionInfo {
        SessionInfo {
            id: "s1".to_string(),
            index: 1,
            name: name.to_string(),
            osc_title: None,
            custom_name: false,
            managed,
            dispatcher: None,
            review_pending: false,
            review: None,
            shell: "bash".to_string(),
            failsafe: false,
            tmux: false,
            persistent: false,
            backend: "pty".to_string(),
            cwd: "/tmp".to_string(),
            cols: 80,
            rows: 24,
            created_at: String::new(),
            last_activity_at: 0,
            alive,
            exit_code: if alive { None } else { Some(130) },
            pid: None,
            process_title: "bash".to_string(),
            client_count: 1,
        }
    }

    #[test]
    fn recognizes_all_managed_leading_bracket_statuses_uniquely() {
        let mut colors = HashSet::new();
        let mut symbols = HashSet::new();
        for state in TaskState::ALL {
            let title = format!("[{}] task alpha", state.status_text());
            assert_eq!(parse_managed_task_state(&title, true), Some(state));
            assert_eq!(
                parse_managed_task_state(&format!("[{}]", state.status_text()), true),
                Some(state)
            );
            assert_eq!(
                parse_managed_task_state(&format!("[{}]compact", state.status_text()), true),
                Some(state)
            );
            colors.insert(state.color());
            symbols.insert(state.symbol());

            let zh_tip = state.tooltip(strings(Lang::ZhTw));
            let en_tip = state.tooltip(strings(Lang::En));
            assert!(zh_tip.contains(state.status_text()));
            assert!(en_tip.contains(state.status_text()));
        }
        assert_eq!(colors.len(), TaskState::ALL.len());
        assert_eq!(symbols.len(), TaskState::ALL.len());
    }

    #[test]
    fn review_decision_updates_both_localized_titles_and_survives_stale_metadata() {
        let pending = r#"{"id":"managed","index":1,"name":"[待複核] ZT-42 · codex/bill","managed":true,"reviewPending":true}"#;
        let mut stale: SessionInfo = serde_json::from_str(pending).unwrap();
        for (result, state, zh, en) in [
            ("accepted", TaskState::Accepted, "已驗收", "Accepted"),
            ("needs_changes", TaskState::NeedsChanges, "需要調整", "Needs Changes"),
        ] {
            let message = serde_json::json!({
                "type": "sessions",
                "sessions": [{
                    "id": "managed",
                    "index": 1,
                    "name": stale.name,
                    "managed": true,
                    "reviewPending": false,
                    "review": {"id":"decision", "result":result, "feedback":"review note"}
                }]
            });
            let crate::protocol::EventsServerMsg::Sessions { sessions } =
                serde_json::from_value(message).unwrap()
            else {
                panic!("expected sessions message");
            };
            stale.preserve_review(&sessions[0]);
            assert!(!stale.review_pending);
            assert_eq!(session_task_state(&stale), Some(state));
            assert_eq!(display_session_name(&stale, strings(Lang::ZhTw)), format!("[{zh}] ZT-42 · codex/bill"));
            assert_eq!(display_session_name(&stale, strings(Lang::En)), format!("[{en}] ZT-42 · codex/bill"));
            assert_eq!(stale.name, "[待複核] ZT-42 · codex/bill");
        }
    }

    #[test]
    fn rejects_unknown_or_non_leading_prefixes_and_never_marks_personal_as_task() {
        for bad in [
            "[未知] Worker",
            "Worker [進行中]",
            " [進行中] Worker",
            "[進行中 ] Worker",
            "[ 進行中] Worker",
            "進行中 Worker",
            "【進行中】 Worker",
            "plain worker",
        ] {
            assert_eq!(parse_managed_task_state(bad, true), None, "for {bad}");
        }

        // Personal session with status-like title must stay personal with no task state
        let personal_fake = sample_session("[進行中] my shell", false, true);
        assert_eq!(SessionOwner::from_managed(personal_fake.managed), SessionOwner::Personal);
        assert_eq!(parse_managed_task_state(&personal_fake.name, personal_fake.managed), None);
    }

    #[test]
    fn formats_owner_and_pty_alive_exited_meta_and_tooltips_in_both_languages() {
        let zh = strings(Lang::ZhTw);
        let en = strings(Lang::En);

        let mut managed_unknown = sample_session("[未知] Worker", true, true);
        managed_unknown.tmux = true;
        managed_unknown.process_title = "claude".to_string();
        assert_eq!(format_session_meta(&managed_unknown, en), "z-tasks · tmux · claude · 80x24");
        assert_eq!(format_session_meta(&managed_unknown, zh), "z-tasks · tmux · claude · 80x24");

        let managed_exited = sample_session("[中斷] Failed build", true, false);
        assert_eq!(format_session_meta(&managed_exited, en), "z-tasks · Exited (130)");
        assert_eq!(format_session_meta(&managed_exited, zh), "z-tasks · 已結束 (130)");
        let tip_en = format_session_tooltip(&managed_exited, en);
        assert!(tip_en.contains("[1] [中斷] Failed build"));
        assert!(tip_en.contains(en.managed_session));
        assert!(tip_en.contains("Interrupted (中斷)"));
        assert!(tip_en.contains("Exited (130)"));

        let personal_exited = sample_session("[進行中] personal", false, false);
        assert_eq!(format_session_meta(&personal_exited, en), "Exited (130)");
        let tip_zh = format_session_tooltip(&personal_exited, zh);
        assert!(tip_zh.contains("個人工作階段"));
        assert!(!tip_zh.contains("任務狀態"));
        assert!(tip_zh.contains("已結束 (130)"));
    }
}
