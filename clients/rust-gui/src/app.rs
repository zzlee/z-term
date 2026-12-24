use crate::clipboard::{ClipboardContent, ClipboardManager};
use crate::config::{
    format_egui_shortcut, matches_shortcut, BellMode, CursorShape, ExtraKeysLayout, FontPreset,
    GuiConfig, ShortcutConfig,
};
use crate::extra_keys::{apply_modifiers_to_input, layout_rows, ExtraKeyModifier};
use crate::fonts::build_font_definitions;
use crate::i18n::{strings, Lang, Strings};
use crate::input::{encode_alt_text, encode_key, encode_paste};
use crate::network::{BackendClient, BackendEvent, ReviewSubmitError};
use crate::protocol::{ReviewBody, ReviewResult, SessionInfo};
use crate::renderer::{render_terminal, ContextAction, RendererState};
use crate::session_groups::{group_key, group_sessions, is_collapsed};
use crate::session_indicators::{
    display_session_name, format_session_meta, format_session_tooltip, paint_owner_icon,
    paint_task_state_glyph, session_task_state, SessionOwner, TaskState,
};
use crate::terminal::{SearchMatch, TerminalEngine};
use crate::themes::{find_theme, THEMES};
use eframe::egui::{
    self, Align, Color32, Context, CornerRadius, Event, ImeEvent, Key, Layout, Modifiers,
    RichText, Stroke, StrokeKind, UiBuilder, ViewportCommand,
};
use raw_window_handle::HasDisplayHandle;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

const BACKGROUND_IDLE_DISCONNECT: Duration = Duration::from_secs(60);
const REVIEW_FEEDBACK_ID: &str = "review_feedback";
const SIDEBAR_OVERLAY_WIDTH: f32 = 258.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SettingsTab {
    General,
    Shortcuts,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ShortcutAction {
    NewSession,
    PrevSession,
    NextSession,
    Copy,
    Paste,
    Search,
    ToggleSidebar,
    ToggleMinimal,
    ToggleExtraKeys,
    ZoomIn,
    ZoomOut,
    ZoomReset,
    PageUp,
    PageDown,
    ScrollTop,
    ScrollBottom,
}

impl ShortcutAction {
    const ALL: [ShortcutAction; 16] = [
        ShortcutAction::NewSession,
        ShortcutAction::PrevSession,
        ShortcutAction::NextSession,
        ShortcutAction::Copy,
        ShortcutAction::Paste,
        ShortcutAction::Search,
        ShortcutAction::ToggleSidebar,
        ShortcutAction::ToggleMinimal,
        ShortcutAction::ToggleExtraKeys,
        ShortcutAction::ZoomIn,
        ShortcutAction::ZoomOut,
        ShortcutAction::ZoomReset,
        ShortcutAction::PageUp,
        ShortcutAction::PageDown,
        ShortcutAction::ScrollTop,
        ShortcutAction::ScrollBottom,
    ];

    fn label(self, tr: &Strings) -> &'static str {
        match self {
            ShortcutAction::NewSession => tr.sc_new_session,
            ShortcutAction::PrevSession => tr.sc_prev_session,
            ShortcutAction::NextSession => tr.sc_next_session,
            ShortcutAction::Copy => tr.sc_copy,
            ShortcutAction::Paste => tr.sc_paste,
            ShortcutAction::Search => tr.sc_search,
            ShortcutAction::ToggleSidebar => tr.sc_toggle_sidebar,
            ShortcutAction::ToggleMinimal => tr.sc_toggle_minimal,
            ShortcutAction::ToggleExtraKeys => tr.sc_toggle_extra_keys,
            ShortcutAction::ZoomIn => tr.sc_zoom_in,
            ShortcutAction::ZoomOut => tr.sc_zoom_out,
            ShortcutAction::ZoomReset => tr.sc_zoom_reset,
            ShortcutAction::PageUp => tr.sc_page_up,
            ShortcutAction::PageDown => tr.sc_page_down,
            ShortcutAction::ScrollTop => tr.sc_scroll_top,
            ShortcutAction::ScrollBottom => tr.sc_scroll_bottom,
        }
    }

    fn slot(self, sc: &mut ShortcutConfig) -> &mut String {
        match self {
            ShortcutAction::NewSession => &mut sc.new_session,
            ShortcutAction::PrevSession => &mut sc.prev_session,
            ShortcutAction::NextSession => &mut sc.next_session,
            ShortcutAction::Copy => &mut sc.copy,
            ShortcutAction::Paste => &mut sc.paste,
            ShortcutAction::Search => &mut sc.search,
            ShortcutAction::ToggleSidebar => &mut sc.toggle_sidebar,
            ShortcutAction::ToggleMinimal => &mut sc.toggle_minimal,
            ShortcutAction::ToggleExtraKeys => &mut sc.toggle_extra_keys,
            ShortcutAction::ZoomIn => &mut sc.zoom_in,
            ShortcutAction::ZoomOut => &mut sc.zoom_out,
            ShortcutAction::ZoomReset => &mut sc.zoom_reset,
            ShortcutAction::PageUp => &mut sc.page_up,
            ShortcutAction::PageDown => &mut sc.page_down,
            ShortcutAction::ScrollTop => &mut sc.scroll_top,
            ShortcutAction::ScrollBottom => &mut sc.scroll_bottom,
        }
    }
}

fn font_preset_label(tr: &Strings, preset: FontPreset) -> &'static str {
    match preset {
        FontPreset::Auto => tr.font_auto,
        FontPreset::FiraCode => tr.font_fira,
        FontPreset::UbuntuMono => tr.font_ubuntu,
        FontPreset::DejaVuMono => tr.font_dejavu,
        FontPreset::SystemMono => tr.font_system,
    }
}

fn cursor_shape_label(tr: &Strings, shape: CursorShape) -> &'static str {
    match shape {
        CursorShape::Block => tr.cursor_block,
        CursorShape::Underline => tr.cursor_underline,
        CursorShape::Bar => tr.cursor_bar,
    }
}

fn extra_keys_layout_label(tr: &Strings, layout: ExtraKeysLayout) -> &'static str {
    match layout {
        ExtraKeysLayout::Default => tr.layout_default,
        ExtraKeysLayout::Coding => tr.layout_coding,
        ExtraKeysLayout::Compact => tr.layout_compact,
        ExtraKeysLayout::Hidden => tr.layout_hidden,
    }
}

fn bell_mode_label(tr: &Strings, bell: BellMode) -> &'static str {
    match bell {
        BellMode::Visual => tr.bell_visual,
        BellMode::Off => tr.bell_off,
    }
}

struct SessionRuntime {
    engine: TerminalEngine,
    renderer_state: RendererState,
    inactive_since: Option<Instant>,
}

pub struct ZTermGuiApp {
    config: GuiConfig,
    client: BackendClient,
    event_rx: mpsc::UnboundedReceiver<BackendEvent>,
    repaint: Arc<dyn Fn() + Send + Sync>,

    sessions: Vec<SessionInfo>,
    active_session_id: Option<String>,
    review_feedback: String,
    review_requests: HashSet<String>,
    runtimes: HashMap<String, SessionRuntime>,
    events_connected: bool,
    bootstrapped: bool,

    // UI states
    search_open: bool,
    search_query: String,
    search_case: bool,
    search_regex: bool,
    search_matches: Vec<SearchMatch>,
    search_idx: Option<usize>,
    search_focus_requested: bool,

    settings_open: bool,
    shutdown_confirm_open: bool,
    settings_tab: SettingsTab,
    settings_draft: GuiConfig,

    auth_open: bool,
    auth_token_input: String,
    auth_error: bool,

    rename_target: Option<String>,
    rename_input: String,
    rename_focus_requested: bool,

    ime_preedit: String,
    clipboard: ClipboardManager,
    file_picker_tx: mpsc::UnboundedSender<(String, Result<Vec<PathBuf>, String>)>,
    file_picker_rx: mpsc::UnboundedReceiver<(String, Result<Vec<PathBuf>, String>)>,
    sticky_shift: bool,
    sticky_ctrl: bool,
    sticky_alt: bool,
    recording_shortcut: Option<ShortcutAction>,
    v_key_pressed_unintercepted: bool,
    paste_handled_for_press: bool,
    last_ctrl_held_at: Option<Instant>,
    toast: Option<(String, Instant)>,
    last_dims: (u16, u16),
    viewport_measured: bool,
    sidebar_hover_open: bool,
    sidebar_leave_at: Option<Instant>,
    sidebar_overlay_rect: Option<egui::Rect>,
    topbar_bottom_y: f32,
}

impl ZTermGuiApp {
    pub fn new(
        cc: &eframe::CreationContext<'_>,
        rt_handle: tokio::runtime::Handle,
        mut config: GuiConfig,
        cli_url: Option<String>,
        cli_token: Option<String>,
    ) -> Self {
        let has_cli_url = cli_url.is_some();
        if let Some(u) = cli_url {
            config.server_url = u;
        }
        if let Some(t) = cli_token {
            config.token = t;
        }
        config.server_url = GuiConfig::normalize_url(&config.server_url);
        if config.server_url.is_empty() {
            config.server_url = "http://127.0.0.1:7681".to_string();
        }
        let recent_changed = config.record_server(&config.server_url.clone());
        if has_cli_url
            || (recent_changed && GuiConfig::config_path().is_some_and(|p| p.exists()))
        {
            let _ = config.save();
        }

        cc.egui_ctx.set_fonts(build_font_definitions(config.font_family));

        let ctx_clone = cc.egui_ctx.clone();
        let repaint: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            ctx_clone.request_repaint();
        });

        let (event_tx, event_rx) = mpsc::unbounded_channel();
        let (file_picker_tx, file_picker_rx) = mpsc::unbounded_channel();
        let client = BackendClient::new(
            rt_handle,
            config.server_url.clone(),
            config.token.clone(),
            event_tx,
            Arc::clone(&repaint),
        );
        client.set_x11_forward(config.x11_forward);
        client.fetch_sessions();
        client.start_events_loop();

        let clipboard = ClipboardManager::new(cc.display_handle().ok().map(|h| h.as_raw()));
        let settings_draft = config.clone();
        let app = Self {
            config,
            client,
            event_rx,
            repaint,
            sessions: Vec::new(),
            active_session_id: None,
            review_feedback: String::new(),
            review_requests: HashSet::new(),
            runtimes: HashMap::new(),
            events_connected: false,
            bootstrapped: false,
            search_open: false,
            search_query: String::new(),
            search_case: false,
            search_regex: false,
            search_matches: Vec::new(),
            search_idx: None,
            search_focus_requested: false,
            settings_open: false,
            shutdown_confirm_open: false,
            settings_tab: SettingsTab::General,
            settings_draft,
            auth_open: false,
            auth_token_input: String::new(),
            auth_error: false,
            rename_target: None,
            rename_input: String::new(),
            rename_focus_requested: false,
            ime_preedit: String::new(),
            clipboard,
            file_picker_tx,
            file_picker_rx,
            sticky_shift: false,
            sticky_ctrl: false,
            sticky_alt: false,
            recording_shortcut: None,
            v_key_pressed_unintercepted: false,
            paste_handled_for_press: false,
            last_ctrl_held_at: None,
            toast: None,
            last_dims: (80, 24),
            viewport_measured: false,
            sidebar_hover_open: false,
            sidebar_leave_at: None,
            sidebar_overlay_rect: None,
            topbar_bottom_y: 0.0,
        };
        app.apply_egui_visuals(&cc.egui_ctx);
        app
    }

    fn tr(&self) -> &'static crate::i18n::Strings {
        strings(Lang::from_code(&self.config.language))
    }

    fn apply_egui_visuals(&self, ctx: &Context) {
        let p = find_theme(&self.config.theme);
        let mut visuals = egui::Visuals::dark();
        visuals.panel_fill = p.ui_surface;
        visuals.window_fill = p.ui_surface;
        visuals.extreme_bg_color = p.ui_bg;
        visuals.faint_bg_color = p.ui_surface_elevated;
        visuals.widgets.noninteractive.bg_fill = p.ui_surface;
        visuals.widgets.noninteractive.fg_stroke = Stroke::new(1.0, p.ui_text);
        visuals.widgets.noninteractive.bg_stroke = Stroke::new(1.0, p.ui_border);
        visuals.widgets.inactive.bg_fill = p.ui_surface_elevated;
        visuals.widgets.inactive.fg_stroke = Stroke::new(1.0, p.ui_text);
        visuals.widgets.hovered.bg_fill = p.ui_surface_elevated;
        visuals.widgets.hovered.bg_stroke = Stroke::new(1.0, p.ui_accent);
        visuals.widgets.active.bg_fill = p.ui_accent;
        visuals.selection.bg_fill = p.selection_bg;
        visuals.selection.stroke = Stroke::new(1.0, p.ui_accent);
        ctx.set_visuals(visuals);
    }

    fn show_toast(&mut self, msg: impl Into<String>) {
        self.toast = Some((msg.into(), Instant::now()));
    }

    fn ensure_runtime(&mut self, session_id: &str) -> &mut SessionRuntime {
        if !self.runtimes.contains_key(session_id) {
            let (cols, rows) = if self.viewport_measured {
                self.last_dims
            } else {
                self.sessions
                    .iter()
                    .find(|s| s.id == session_id)
                    .map(|s| (s.cols.max(2), s.rows.max(1)))
                    .unwrap_or(self.last_dims)
            };
            let engine = TerminalEngine::new(
                cols as usize,
                rows as usize,
                self.config.scrollback_lines,
                &self.config.theme,
                Arc::clone(&self.repaint),
            );
            self.runtimes.insert(
                session_id.to_string(),
                SessionRuntime {
                    engine,
                    renderer_state: RendererState::default(),
                    inactive_since: None,
                },
            );
        }
        self.runtimes.get_mut(session_id).expect("runtime inserted")
    }

    fn switch_session(&mut self, ctx: &Context, session_id: String) {
        if let Some(group) = self
            .sessions
            .iter()
            .find(|s| s.id == session_id)
            .and_then(group_key)
        {
            if is_collapsed(&self.config.collapsed_groups, &group) {
                self.set_group_collapsed(group, false);
            }
        }
        if self.active_session_id.as_deref() == Some(session_id.as_str()) {
            return;
        }
        if let Some(prev_id) = self.active_session_id.take() {
            if self.session_is_managed(&prev_id) {
                self.client.clear_resize_target(&prev_id);
            }
            if let Some(prev) = self.runtimes.get_mut(&prev_id) {
                prev.inactive_since = Some(Instant::now());
            }
        }
        self.active_session_id = Some(session_id.clone());
        self.review_feedback.clear();
        let scrollback_lines = self.config.scrollback_lines.min(2000);
        let engine = {
            let rt = self.ensure_runtime(&session_id);
            rt.inactive_since = None;
            rt.engine.clone()
        };
        // Managed sessions measure after layout (the review strip can change height).
        let initial_size = (self.viewport_measured && !self.session_is_managed(&session_id))
            .then_some(self.last_dims);
        self.client.ensure_term_connected(
            &session_id,
            engine.clone(),
            scrollback_lines,
            initial_size,
        );
        if let Some((cols, rows)) = initial_size {
            engine.resize(cols, rows);
            self.client.send_resize(&session_id, cols, rows);
        }
        self.update_window_title(ctx);
        if self.search_open {
            self.run_search(false);
        }
    }

    fn set_group_collapsed(&mut self, group: String, collapsed: bool) {
        self.config.collapsed_groups.insert(group, collapsed);
        let _ = self.config.save();
    }

    fn cycle_session(&mut self, ctx: &Context, delta: isize) {
        if self.sessions.len() < 2 {
            return;
        }
        let cur = self
            .active_session_id
            .as_deref()
            .and_then(|id| self.sessions.iter().position(|s| s.id == id))
            .unwrap_or(0);
        let len = self.sessions.len() as isize;
        let next_idx = ((cur as isize + delta).rem_euclid(len)) as usize;
        let next_id = self.sessions[next_idx].id.clone();
        let next_name = self.sessions[next_idx].name.clone();
        self.switch_session(ctx, next_id);
        self.show_toast(next_name);
    }

    fn switch_session_number(&mut self, ctx: &Context, num: u32) {
        if let Some(s) = self.sessions.iter().find(|s| s.index == num) {
            let id = s.id.clone();
            let name = s.name.clone();
            self.switch_session(ctx, id);
            self.show_toast(format!("[{}] {}", num, name));
        }
    }

    fn update_window_title(&self, ctx: &Context) {
        let title = if let Some(id) = self.active_session_id.as_deref() {
            let rt_title = self
                .runtimes
                .get(id)
                .map(|r| r.engine.title())
                .unwrap_or_default();
            if !rt_title.is_empty() {
                format!("{rt_title} — z-term")
            } else if let Some(s) = self.sessions.iter().find(|s| s.id == id) {
                format!("[{}] {} — z-term", s.index, display_session_name(s, self.tr()))
            } else {
                "z-term".to_string()
            }
        } else {
            "z-term".to_string()
        };
        ctx.send_viewport_cmd(ViewportCommand::Title(title));
    }

    fn process_backend_events(&mut self, ctx: &Context) {
        while let Ok(ev) = self.event_rx.try_recv() {
            match ev {
                BackendEvent::EventsStatus(ok) => {
                    self.events_connected = ok;
                    if ok {
                        let cur_url = self.config.server_url.clone();
                        self.config.record_server(&cur_url);
                        if let Some(id) = self.active_session_id.clone() {
                            if let Some(rt) = self.runtimes.get(&id) {
                                self.client.ensure_term_connected(
                                    &id,
                                    rt.engine.clone(),
                                    self.config.scrollback_lines.min(2000),
                                    self.viewport_measured.then_some(self.last_dims),
                                );
                            }
                        }
                    }
                }
                BackendEvent::SessionsUpdated(mut next) => {
                    self.auth_open = false;
                    self.auth_error = false;
                    for session in &mut next {
                        if let Some(previous) = self.sessions.iter().find(|s| s.id == session.id) {
                            session.preserve_review(previous);
                        }
                    }
                    self.sessions = next;
                    self.bootstrapped = true;

                    let valid_ids: std::collections::HashSet<&str> =
                        self.sessions.iter().map(|s| s.id.as_str()).collect();
                    let stale: Vec<String> = self
                        .runtimes
                        .keys()
                        .filter(|id| !valid_ids.contains(id.as_str()))
                        .cloned()
                        .collect();
                    for id in stale {
                        self.client.disconnect_term(&id);
                        self.runtimes.remove(&id);
                    }

                    if self.sessions.is_empty() {
                        self.active_session_id = None;
                    } else if self
                        .active_session_id
                        .as_deref()
                        .is_none_or(|id| !valid_ids.contains(id))
                    {
                        let first_id = self.sessions[0].id.clone();
                        self.switch_session(ctx, first_id);
                    }
                    self.update_window_title(ctx);
                }
                BackendEvent::SessionCreated(session) => {
                    let id = session.id.clone();
                    let name = session.name.clone();
                    if !self.sessions.iter().any(|s| s.id == id) {
                        self.sessions.push(session);
                    }
                    self.switch_session(ctx, id);
                    self.show_toast(name);
                }
                BackendEvent::SessionUpdated(mut session) => {
                    if let Some(slot) = self.sessions.iter_mut().find(|s| s.id == session.id) {
                        session.preserve_review(slot);
                        *slot = session;
                    }
                    self.update_window_title(ctx);
                }
                BackendEvent::ReviewSubmitted { session_id, outcome } => {
                    if !self.review_requests.remove(&session_id) {
                        continue;
                    }
                    match outcome {
                        Ok(review) => {
                            if let Some(session) = self.sessions.iter_mut().find(|s| s.id == session_id) {
                                session.review = Some(review);
                                session.review_pending = false;
                            }
                            self.update_window_title(ctx);
                        }
                        Err(ReviewSubmitError::Changed) => {
                            self.client.fetch_sessions();
                            self.show_toast(self.tr().review_conflict);
                        }
                        Err(ReviewSubmitError::Unavailable) => {
                            self.show_toast(self.tr().review_failed);
                        }
                    }
                }
                BackendEvent::SessionRemoved(id) => {
                    self.client.disconnect_term(&id);
                    self.runtimes.remove(&id);
                    self.sessions.retain(|s| s.id != id);
                    if self.active_session_id.as_deref() == Some(id.as_str()) {
                        if let Some(first) = self.sessions.first() {
                            let next_id = first.id.clone();
                            self.switch_session(ctx, next_id);
                        } else {
                            self.active_session_id = None;
                        }
                    }
                }
                BackendEvent::AuthRequired => {
                    if self.auth_open {
                        self.auth_error = true;
                    }
                    self.auth_open = true;
                    self.auth_token_input = self.config.token.clone();
                }
                BackendEvent::Toast(msg) => {
                    self.show_toast(msg);
                }
                BackendEvent::TermInputError(message) => {
                    let label = self.tr().terminal_input_failed;
                    self.show_toast(format!("{label}: {message}"));
                }
                BackendEvent::TermExit {
                    session_id,
                    exit_code,
                    auto_closed,
                } => {
                    if let Some(s) = self.sessions.iter_mut().find(|s| s.id == session_id) {
                        s.alive = false;
                        s.exit_code = exit_code;
                    }
                    if !auto_closed {
                        let exited = self.tr().exited;
                        self.show_toast(format!("{exited} (code {})", exit_code.unwrap_or(0)));
                    }
                }
                BackendEvent::TermMeta {
                    session_id,
                    mut session,
                } => {
                    if let Some(slot) = self.sessions.iter_mut().find(|s| s.id == session_id) {
                        session.preserve_review(slot);
                        *slot = session;
                    }
                    self.update_window_title(ctx);
                }
                BackendEvent::UploadedPaths { session_id, paths } => {
                    if !paths.is_empty() {
                        let count = paths.len();
                        let joined = format!("{} ", paths.join(" "));
                        self.client.send_input(&session_id, joined);
                        self.show_toast(format!("↑ {count}"));
                    }
                }
            }
        }

        // Disconnect background sessions after idle threshold
        let active = self.active_session_id.as_deref();
        let to_pause: Vec<String> = self
            .runtimes
            .iter()
            .filter_map(|(id, rt)| {
                if Some(id.as_str()) == active {
                    return None;
                }
                rt.inactive_since
                    .filter(|t| t.elapsed() >= BACKGROUND_IDLE_DISCONNECT)
                    .map(|_| id.clone())
            })
            .collect();
        for id in to_pause {
            self.client.disconnect_term(&id);
            if let Some(rt) = self.runtimes.get_mut(&id) {
                rt.inactive_since = None;
            }
        }
    }

    fn copy_selection(&mut self, ctx: &Context) {
        let Some(id) = self.active_session_id.as_deref() else {
            return;
        };
        let Some(rt) = self.runtimes.get(id) else {
            return;
        };
        if let Some(text) = rt.engine.selection_to_string() {
            if !text.is_empty() {
                ctx.copy_text(text);
                self.show_toast(self.tr().toast_copied);
            }
        }
    }

    fn session_is_managed(&self, id: &str) -> bool {
        self.sessions.iter().any(|session| session.id == id && session.managed)
    }

    fn paste_clipboard(&mut self) {
        self.paste_clipboard_with_text_fallback(None);
    }

    fn paste_clipboard_with_text_fallback(&mut self, fallback_text: Option<String>) {
        let Some(id) = self.active_session_id.clone() else {
            return;
        };
        let Some(mode) = self.runtimes.get(&id).map(|rt| rt.engine.mode()) else {
            return;
        };

        let content = if let Some(text) = fallback_text {
            if let Some(media) = self.clipboard.read_image_or_files() {
                media
            } else if !text.is_empty() {
                ClipboardContent::Text(text)
            } else {
                ClipboardContent::Empty
            }
        } else {
            match self.clipboard.read() {
                Ok(c) => c,
                Err(err) => {
                    self.show_toast(format!("Clipboard: {err}"));
                    return;
                }
            }
        };

        match content {
            ClipboardContent::Image {
                filename,
                mime,
                bytes,
            } => {
                if let Some(rt) = self.runtimes.get(&id) {
                    rt.engine.scroll_to_bottom();
                }
                self.show_toast(self.tr().toast_uploading);
                self.client.upload_bytes(id, filename, mime, bytes);
            }
            ClipboardContent::Files(paths) => {
                if let Some(rt) = self.runtimes.get(&id) {
                    rt.engine.scroll_to_bottom();
                }
                self.show_toast(self.tr().toast_uploading);
                self.client.upload_files(id, paths);
            }
            ClipboardContent::Text(text) => {
                if let Some(rt) = self.runtimes.get(&id) {
                    rt.engine.scroll_to_bottom();
                }
                let encoded = encode_paste(&text, mode);
                self.client.send_input(&id, encoded);
            }
            ClipboardContent::Empty => {}
        }
    }

    fn adjust_font_size(&mut self, delta: f32, reset: bool) {
        let next = if reset {
            15.0
        } else {
            (self.config.font_size + delta).clamp(10.0, 28.0)
        };
        if (next - self.config.font_size).abs() > 0.05 {
            self.config.font_size = next;
            let _ = self.config.save();
            self.show_toast(format!("{}px", next as i32));
        }
    }

    fn toggle_extra_keys(&mut self) {
        if self.config.extra_keys_layout == ExtraKeysLayout::Hidden {
            let restore = match self.config.last_extra_keys_layout {
                ExtraKeysLayout::Hidden => ExtraKeysLayout::Default,
                other => other,
            };
            self.config.extra_keys_layout = restore;
        } else {
            self.config.last_extra_keys_layout = self.config.extra_keys_layout;
            self.config.extra_keys_layout = ExtraKeysLayout::Hidden;
        }
        let _ = self.config.save();
    }

    fn open_file_picker(&mut self) {
        let Some(sid) = self.active_session_id.clone() else {
            return;
        };
        let tx = self.file_picker_tx.clone();
        let repaint = Arc::clone(&self.repaint);
        let missing_msg = self.tr().toast_picker_missing.to_string();
        std::thread::spawn(move || {
            let parse_lines = |stdout: &[u8]| -> Vec<PathBuf> {
                String::from_utf8_lossy(stdout)
                    .lines()
                    .map(str::trim)
                    .filter(|l| !l.is_empty())
                    .map(PathBuf::from)
                    .filter(|p| p.is_file())
                    .collect()
            };

            let result = match std::process::Command::new("zenity")
                .args([
                    "--file-selection",
                    "--multiple",
                    "--separator=\n",
                    "--title=Upload files",
                ])
                .output()
            {
                Ok(out) => {
                    if out.status.success() {
                        Ok(parse_lines(&out.stdout))
                    } else {
                        Ok(Vec::new())
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    match std::process::Command::new("kdialog")
                        .args(["--getopenfilename", "--multiple", "--separate-output"])
                        .output()
                    {
                        Ok(out) => {
                            if out.status.success() {
                                Ok(parse_lines(&out.stdout))
                            } else {
                                Ok(Vec::new())
                            }
                        }
                        Err(_) => Err(missing_msg),
                    }
                }
                Err(e) => Err(format!("{e}")),
            };
            let _ = tx.send((sid, result));
            (repaint)();
        });
    }

    fn run_search(&mut self, jump_to_last: bool) {
        let Some(id) = self.active_session_id.as_deref() else {
            self.search_matches.clear();
            self.search_idx = None;
            return;
        };
        let Some(rt) = self.runtimes.get(id) else {
            return;
        };
        self.search_matches = rt
            .engine
            .search(&self.search_query, self.search_case, self.search_regex);
        if self.search_matches.is_empty() {
            self.search_idx = None;
        } else {
            let idx = if jump_to_last {
                self.search_matches.len() - 1
            } else {
                0
            };
            self.search_idx = Some(idx);
            rt.engine.scroll_to_line(self.search_matches[idx].line);
        }
    }

    fn step_search(&mut self, delta: isize) {
        if self.search_matches.is_empty() {
            self.run_search(delta < 0);
            return;
        }
        let len = self.search_matches.len() as isize;
        let cur = self.search_idx.unwrap_or(0) as isize;
        let next = ((cur + delta).rem_euclid(len)) as usize;
        self.search_idx = Some(next);
        if let Some(id) = self.active_session_id.as_deref() {
            if let Some(rt) = self.runtimes.get(id) {
                rt.engine.scroll_to_line(self.search_matches[next].line);
            }
        }
    }

    fn handle_terminal_input(&mut self, ctx: &Context) {
        let modal_open = self.settings_open || self.auth_open || self.rename_target.is_some() || self.shutdown_confirm_open;
        if modal_open || ctx.memory(|m| m.has_focus(egui::Id::new(REVIEW_FEEDBACK_ID))) {
            return;
        }

        if ctx.input(|i| i.modifiers.ctrl || i.modifiers.command) {
            self.last_ctrl_held_at = Some(Instant::now());
        }

        // Check dropped files
        let dropped: Vec<PathBuf> = ctx.input(|i| {
            i.raw
                .dropped_files
                .iter()
                .filter_map(|f| f.path.clone())
                .collect()
        });
        if !dropped.is_empty() {
            if let Some(sid) = self.active_session_id.clone() {
                self.show_toast(self.tr().toast_uploading);
                self.client.upload_files(sid, dropped);
            }
        }

        let events = ctx.input(|i| i.events.clone());
        let sc = self.config.shortcuts.clone();

        let mut consumed_indices = Vec::new();
        for (idx, ev) in events.iter().enumerate() {
            if let Event::Key {
                key,
                pressed: true,
                modifiers,
                ..
            } = ev
            {
                let ctrl_shift = modifiers.ctrl && modifiers.shift && !modifiers.alt;
                let ctrl_only = modifiers.ctrl && !modifiers.shift && !modifiers.alt;
                let alt_only = modifiers.alt && !modifiers.ctrl && !modifiers.shift;

                if matches_shortcut(&sc.new_session, *key, *modifiers) {
                    self.client
                        .create_session(false, self.last_dims.0, self.last_dims.1);
                    consumed_indices.push(idx);
                    continue;
                }
                if matches_shortcut(&sc.prev_session, *key, *modifiers) {
                    self.cycle_session(ctx, -1);
                    consumed_indices.push(idx);
                    continue;
                }
                if matches_shortcut(&sc.next_session, *key, *modifiers) {
                    self.cycle_session(ctx, 1);
                    consumed_indices.push(idx);
                    continue;
                }
                if modifiers.ctrl && !modifiers.alt && *key == Key::Tab {
                    self.cycle_session(ctx, if modifiers.shift { -1 } else { 1 });
                    consumed_indices.push(idx);
                    continue;
                }
                if ctrl_shift || alt_only {
                    if let Some(num) = key_digit(*key) {
                        self.switch_session_number(ctx, num);
                        consumed_indices.push(idx);
                        // On X11, Alt+digit can also emit the digit as a text event.
                        if matches!(events.get(idx + 1), Some(Event::Text(text)) if text == key.name()) {
                            consumed_indices.push(idx + 1);
                        }
                        continue;
                    }
                }
                if matches_shortcut(&sc.search, *key, *modifiers) {
                    self.search_open = true;
                    self.search_focus_requested = true;
                    consumed_indices.push(idx);
                    continue;
                }
                if matches_shortcut(&sc.toggle_sidebar, *key, *modifiers) {
                    self.toggle_sidebar();
                    consumed_indices.push(idx);
                    continue;
                }
                if matches_shortcut(&sc.toggle_minimal, *key, *modifiers) {
                    self.config.minimal_bar = !self.config.minimal_bar;
                    let _ = self.config.save();
                    consumed_indices.push(idx);
                    continue;
                }
                if matches_shortcut(&sc.toggle_extra_keys, *key, *modifiers) {
                    self.toggle_extra_keys();
                    consumed_indices.push(idx);
                    continue;
                }
                if matches_shortcut(&sc.zoom_in, *key, *modifiers) {
                    self.adjust_font_size(1.0, false);
                    consumed_indices.push(idx);
                    continue;
                }
                if matches_shortcut(&sc.zoom_out, *key, *modifiers) {
                    self.adjust_font_size(-1.0, false);
                    consumed_indices.push(idx);
                    continue;
                }
                if matches_shortcut(&sc.zoom_reset, *key, *modifiers) {
                    self.adjust_font_size(0.0, true);
                    consumed_indices.push(idx);
                    continue;
                }
                if matches_shortcut(&sc.page_up, *key, *modifiers) {
                    if let Some(rt) = self.active_session_id.as_deref().and_then(|id| self.runtimes.get(id)) {
                        rt.engine.scroll_pages(1);
                    }
                    consumed_indices.push(idx);
                    continue;
                }
                if matches_shortcut(&sc.page_down, *key, *modifiers) {
                    if let Some(rt) = self.active_session_id.as_deref().and_then(|id| self.runtimes.get(id)) {
                        rt.engine.scroll_pages(-1);
                    }
                    consumed_indices.push(idx);
                    continue;
                }
                if matches_shortcut(&sc.scroll_top, *key, *modifiers) {
                    if let Some(rt) = self.active_session_id.as_deref().and_then(|id| self.runtimes.get(id)) {
                        rt.engine.scroll_to_top();
                    }
                    consumed_indices.push(idx);
                    continue;
                }
                if matches_shortcut(&sc.scroll_bottom, *key, *modifiers) {
                    if let Some(rt) = self.active_session_id.as_deref().and_then(|id| self.runtimes.get(id)) {
                        rt.engine.scroll_to_bottom();
                    }
                    consumed_indices.push(idx);
                    continue;
                }
                if matches_shortcut(&sc.copy, *key, *modifiers) {
                    self.copy_selection(ctx);
                    consumed_indices.push(idx);
                    continue;
                }
                if matches_shortcut(&sc.paste, *key, *modifiers) {
                    self.paste_clipboard();
                    self.paste_handled_for_press = true;
                    consumed_indices.push(idx);
                    continue;
                }
                if ctrl_only && *key == Key::C {
                    let has_sel = self
                        .active_session_id
                        .as_deref()
                        .and_then(|id| self.runtimes.get(id))
                        .is_some_and(|rt| rt.engine.has_selection());
                    if has_sel {
                        self.copy_selection(ctx);
                        consumed_indices.push(idx);
                        continue;
                    }
                }
                if *key == Key::V {
                    self.v_key_pressed_unintercepted = true;
                }
            }
        }

        if self.search_open && ctx.memory(|m| m.focused().is_some()) {
            for ev in &events {
                if let Event::Key {
                    key: Key::V,
                    pressed: false,
                    ..
                } = ev
                {
                    self.v_key_pressed_unintercepted = false;
                    self.paste_handled_for_press = false;
                }
            }
            return;
        }

        let Some(sid) = self.active_session_id.clone() else {
            return;
        };
        let active_alive = self
            .sessions
            .iter()
            .find(|s| s.id == sid)
            .is_none_or(|s| s.alive);
        let mode = self
            .runtimes
            .get(&sid)
            .map(|rt| rt.engine.mode())
            .unwrap_or_default();

        let mut sent_ctrl_c = false;
        let mut sent_ctrl_x = false;
        for (idx, ev) in events.iter().enumerate() {
            if consumed_indices.contains(&idx) {
                continue;
            }
            match ev {
                Event::Key {
                    key,
                    pressed: true,
                    modifiers,
                    ..
                } => {
                    if !active_alive && *key == Key::Enter && modifiers.is_none() {
                        if !self.session_is_managed(&sid) {
                            self.client.restart_session(sid.clone());
                        }
                        continue;
                    }

                    let sticky_active =
                        self.sticky_shift || self.sticky_ctrl || self.sticky_alt;
                    let effective_mods = Modifiers {
                        alt: modifiers.alt || self.sticky_alt,
                        ctrl: modifiers.ctrl || self.sticky_ctrl,
                        shift: modifiers.shift || self.sticky_shift,
                        mac_cmd: modifiers.mac_cmd,
                        command: modifiers.command || self.sticky_ctrl,
                    };
                    let force_key_encode = effective_mods.ctrl
                        || matches!(
                            key,
                            Key::Enter
                                | Key::Backspace
                                | Key::Tab
                                | Key::Escape
                                | Key::ArrowUp
                                | Key::ArrowDown
                                | Key::ArrowLeft
                                | Key::ArrowRight
                                | Key::Home
                                | Key::End
                                | Key::Insert
                                | Key::Delete
                                | Key::PageUp
                                | Key::PageDown
                                | Key::F1
                                | Key::F2
                                | Key::F3
                                | Key::F4
                                | Key::F5
                                | Key::F6
                                | Key::F7
                                | Key::F8
                                | Key::F9
                                | Key::F10
                                | Key::F11
                                | Key::F12
                        );
                    if force_key_encode {
                        if let Some(seq) = encode_key(*key, effective_mods, mode) {
                            if seq == "\x03" {
                                sent_ctrl_c = true;
                            } else if seq == "\x18" {
                                sent_ctrl_x = true;
                            }
                            if sticky_active {
                                self.sticky_shift = false;
                                self.sticky_ctrl = false;
                                self.sticky_alt = false;
                            }
                            if let Some(rt) = self.runtimes.get(&sid) {
                                rt.engine.scroll_to_bottom();
                            }
                            self.client.send_input(&sid, seq);
                        }
                    }
                }
                Event::Text(text) => {
                    let mods = ctx.input(|i| i.modifiers);
                    if mods.ctrl || mods.command || text.chars().all(|c| c < ' ' || c == '\x7f') {
                        continue;
                    }
                    let sticky_active =
                        self.sticky_shift || self.sticky_ctrl || self.sticky_alt;
                    let out = if sticky_active {
                        let applied = apply_modifiers_to_input(
                            text,
                            self.sticky_shift || mods.shift,
                            self.sticky_ctrl || mods.ctrl,
                            self.sticky_alt || mods.alt,
                        );
                        self.sticky_shift = false;
                        self.sticky_ctrl = false;
                        self.sticky_alt = false;
                        applied
                    } else if mods.alt {
                        encode_alt_text(text)
                    } else {
                        text.clone()
                    };
                    if let Some(rt) = self.runtimes.get(&sid) {
                        rt.engine.scroll_to_bottom();
                    }
                    self.client.send_input(&sid, out);
                }
                Event::Ime(ime) => match ime {
                    ImeEvent::Preedit(text) => {
                        self.ime_preedit = text.clone();
                    }
                    ImeEvent::Commit(text) => {
                        self.ime_preedit.clear();
                        if !text.is_empty() {
                            if let Some(rt) = self.runtimes.get(&sid) {
                                rt.engine.scroll_to_bottom();
                            }
                            self.client.send_input(&sid, text.clone());
                        }
                    }
                    ImeEvent::Disabled => {
                        self.ime_preedit.clear();
                    }
                    ImeEvent::Enabled => {}
                },
                Event::Key {
                    key: Key::V,
                    pressed: false,
                    modifiers,
                    ..
                } => {
                    let was_unintercepted = std::mem::take(&mut self.v_key_pressed_unintercepted);
                    let was_paste_handled = std::mem::take(&mut self.paste_handled_for_press);
                    let ctrl_recent = modifiers.ctrl
                        || modifiers.command
                        || self
                            .last_ctrl_held_at
                            .is_some_and(|t| t.elapsed() < Duration::from_millis(400));
                    if !was_unintercepted && !was_paste_handled && ctrl_recent {
                        self.paste_clipboard();
                    }
                }
                Event::Copy => {
                    let mods = ctx.input(|i| i.modifiers);
                    let has_sel = self
                        .runtimes
                        .get(&sid)
                        .is_some_and(|rt| rt.engine.has_selection());
                    if mods.shift || has_sel {
                        self.copy_selection(ctx);
                    } else if !sent_ctrl_c {
                        if let Some(rt) = self.runtimes.get(&sid) {
                            rt.engine.scroll_to_bottom();
                        }
                        self.client.send_input(&sid, "\x03".to_string());
                    }
                }
                Event::Cut => {
                    if !sent_ctrl_x {
                        if let Some(rt) = self.runtimes.get(&sid) {
                            rt.engine.scroll_to_bottom();
                        }
                        self.client.send_input(&sid, "\x18".to_string());
                    }
                }
                Event::Paste(text) => {
                    self.paste_handled_for_press = true;
                    self.paste_clipboard_with_text_fallback(Some(text.clone()));
                }
                _ => {}
            }
        }
    }

    fn reset_and_reconnect_backend(&mut self) {
        self.events_connected = false;
        self.client.shutdown_all();
        self.runtimes.clear();
        self.sessions.clear();
        self.bootstrapped = false;
        self.active_session_id = None;
        self.review_feedback.clear();
        self.review_requests.clear();
        self.search_matches.clear();
        self.search_idx = None;
        self.client
            .update_credentials(self.config.server_url.clone(), self.config.token.clone());
        self.client.fetch_sessions();
        self.client.start_events_loop();
    }

    fn switch_server(&mut self, new_url: String) {
        let normalized = GuiConfig::normalize_url(&new_url);
        if normalized.is_empty() || normalized == self.config.server_url {
            return;
        }
        self.config.server_url = normalized.clone();
        self.config.record_server(&normalized);
        let _ = self.config.save();
        self.reset_and_reconnect_backend();
        let msg = format!("{}: {}", self.tr().toast_switching_server, normalized);
        self.show_toast(msg);
    }

    fn is_sidebar_visible(&self) -> bool {
        if self.config.sidebar_pinned {
            self.config.sidebar_open
        } else {
            self.sidebar_hover_open
        }
    }

    fn toggle_sidebar(&mut self) {
        if self.config.sidebar_pinned {
            self.config.sidebar_open = !self.config.sidebar_open;
            let _ = self.config.save();
        } else {
            self.sidebar_hover_open = !self.sidebar_hover_open;
            self.sidebar_leave_at = None;
        }
    }

    fn toggle_sidebar_pinned(&mut self) {
        self.config.sidebar_pinned = !self.config.sidebar_pinned;
        if self.config.sidebar_pinned {
            self.config.sidebar_open = true;
            self.sidebar_hover_open = false;
            self.sidebar_leave_at = None;
            self.sidebar_overlay_rect = None;
            let msg = self.tr().toast_sidebar_pinned;
            self.show_toast(msg);
        } else {
            self.sidebar_hover_open = true;
            self.sidebar_leave_at = None;
            let msg = self.tr().toast_sidebar_auto_collapse;
            self.show_toast(msg);
        }
        let _ = self.config.save();
    }

    fn update_sidebar_auto_collapse(&mut self, ctx: &Context) {
        if self.config.sidebar_pinned {
            self.sidebar_hover_open = false;
            self.sidebar_leave_at = None;
            self.sidebar_overlay_rect = None;
            return;
        }
        let modal_open = self.settings_open || self.auth_open || self.rename_target.is_some() || self.shutdown_confirm_open;
        if modal_open {
            self.sidebar_hover_open = false;
            self.sidebar_leave_at = None;
            return;
        }
        if ctx.memory(|m| m.any_popup_open()) {
            return;
        }

        let screen_rect = ctx.screen_rect();
        let pointer_pos = ctx.input(|i| i.pointer.hover_pos());
        let any_pressed = ctx.input(|i| i.pointer.any_pressed());
        let primary_down = ctx.input(|i| i.pointer.primary_down());

        if !self.sidebar_hover_open {
            if !primary_down
                && pointer_pos.is_some_and(|pos| {
                    pos.x <= screen_rect.left() + 8.0
                        && pos.y >= self.topbar_bottom_y
                        && pos.y <= screen_rect.bottom()
                })
            {
                self.sidebar_hover_open = true;
                self.sidebar_leave_at = None;
            }
            return;
        }

        let overlay_rect = self.sidebar_overlay_rect.unwrap_or_else(|| {
            egui::Rect::from_min_max(
                egui::Pos2::new(screen_rect.left(), self.topbar_bottom_y),
                egui::Pos2::new(
                    screen_rect.left() + screen_rect.width().min(SIDEBAR_OVERLAY_WIDTH),
                    screen_rect.bottom(),
                ),
            )
        });
        let in_keep_zone = pointer_pos.is_some_and(|p| {
            overlay_rect.expand(6.0).contains(p)
                || (p.y < self.topbar_bottom_y && p.x <= overlay_rect.right() + 6.0)
        });
        if in_keep_zone {
            self.sidebar_leave_at = None;
        } else if any_pressed
            && pointer_pos.is_some_and(|p| p.y >= self.topbar_bottom_y && !overlay_rect.contains(p))
        {
            self.sidebar_hover_open = false;
            self.sidebar_leave_at = None;
        } else {
            let now = Instant::now();
            match self.sidebar_leave_at {
                None => {
                    self.sidebar_leave_at = Some(now);
                    ctx.request_repaint_after(Duration::from_millis(50));
                }
                Some(at) if now.duration_since(at) >= Duration::from_millis(220) => {
                    self.sidebar_hover_open = false;
                    self.sidebar_leave_at = None;
                }
                Some(_) => {
                    ctx.request_repaint_after(Duration::from_millis(50));
                }
            }
        }
    }

    fn draw_review_strip(&mut self, ui: &mut egui::Ui, session: Option<&SessionInfo>) {
        let Some(session) =
            session.filter(|s| s.managed && (s.review_pending || s.review.is_some()))
        else {
            self.review_feedback.clear();
            return;
        };
        let tr = self.tr();
        let p = find_theme(&self.config.theme);
        let in_flight = self.review_requests.contains(&session.id);
        let mut result = None;
        egui::Frame::new()
            .fill(p.ui_surface)
            .stroke(Stroke::new(1.0, p.ui_border))
            .inner_margin(egui::Margin::symmetric(8, 4))
            .show(ui, |ui| {
                ui.set_width(ui.available_width());
                if let Some(review) = &session.review {
                    self.review_feedback.clear();
                    let state = TaskState::from(review.result);
                    ui.horizontal(|ui| {
                        ui.label(RichText::new(state.label(tr)).strong().color(state.color()));
                        if let Some(feedback) = &review.feedback {
                            ui.add(egui::Label::new(feedback).truncate())
                                .on_hover_text(feedback);
                        }
                    });
                } else {
                    ui.add_enabled_ui(!in_flight, |ui| {
                        ui.horizontal_wrapped(|ui| {
                            let width = (ui.available_width() - 200.0).clamp(75.0, 320.0);
                            ui.add(
                                egui::TextEdit::singleline(&mut self.review_feedback)
                                    .id(egui::Id::new(REVIEW_FEEDBACK_ID))
                                    .hint_text(tr.review_feedback)
                                    .desired_width(width),
                            );
                            if ui.button(tr.review_accept).clicked() {
                                result = Some(ReviewResult::Accepted);
                            }
                            if ui.button(tr.task_needs_changes).clicked() {
                                result = Some(ReviewResult::NeedsChanges);
                            }
                        });
                    });
                }
            });
        if let Some(result) = result {
            let feedback = self.review_feedback.trim();
            if feedback.chars().count() > 1000 {
                self.show_toast(tr.review_feedback_too_long);
                return;
            }
            self.review_requests.insert(session.id.clone());
            self.client.submit_review(
                session.id.clone(),
                ReviewBody { result, feedback: feedback.into() },
            );
        }
    }

    fn chrome_allows_focus(&self, ctx: &Context) -> bool {
        self.settings_open
            || self.auth_open
            || self.rename_target.is_some()
            || self.search_open
            || self.sessions.iter().any(|s| {
                self.active_session_id.as_deref() == Some(s.id.as_str())
                    && s.managed
                    && s.review_pending
                    && s.review.is_none()
            })
            || ctx.memory(|m| m.any_popup_open())
    }

    fn draw_topbar(&mut self, ctx: &Context) {
        if self.config.minimal_bar {
            self.topbar_bottom_y = ctx.screen_rect().top();
            return;
        }
        let p = find_theme(&self.config.theme);
        let tr = self.tr();
        let frame = egui::Frame::new()
            .fill(p.ui_surface)
            .inner_margin(egui::Margin::symmetric(8, 5))
            .stroke(Stroke::new(1.0, p.ui_border));

        let resp = egui::TopBottomPanel::top("topbar")
            .frame(frame)
            .exact_height(38.0)
            .show(ctx, |ui| {
                ui.horizontal(|ui| {
                    if chrome_button(ui, RichText::new("☰").size(15.0))
                        .on_hover_text(format!(
                            "{} ({})",
                            tr.toggle_sidebar_tip, self.config.shortcuts.toggle_sidebar
                        ))
                        .clicked()
                    {
                        self.toggle_sidebar();
                    }

                    if let Some(active) = self
                        .active_session_id
                        .as_deref()
                        .and_then(|id| self.sessions.iter().find(|s| s.id == id))
                    {
                        let title = format!("[{}] {}", active.index, display_session_name(active, tr));
                        let badge = if active.alive {
                            if active.process_title.is_empty() {
                                "bash"
                            } else {
                                active.process_title.as_str()
                            }
                        } else {
                            tr.exited
                        };
                        let pill_resp = egui::Frame::new()
                            .fill(p.ui_surface_elevated)
                            .stroke(Stroke::new(1.0, p.ui_border))
                            .corner_radius(10)
                            .inner_margin(egui::Margin::symmetric(8, 3))
                            .show(ui, |ui| {
                                ui.horizontal(|ui| {
                                    ui.label(RichText::new(title).strong().color(p.ui_text));
                                    ui.label(RichText::new(badge).size(11.0).color(p.ui_accent));
                                    if active.managed {
                                        ui.label(RichText::new(tr.managed_session).size(11.0).color(p.ui_muted));
                                    }
                                });
                            })
                            .response
                            .interact(egui::Sense::CLICK)
                            .on_hover_text(tr.toggle_sidebar_tip);
                        if pill_resp.clicked() {
                            self.toggle_sidebar();
                        }
                    } else {
                        ui.label(RichText::new(tr.no_sessions).color(p.ui_muted));
                    }

                    let current_norm = GuiConfig::normalize_url(&self.config.server_url);
                    let active_server_label = GuiConfig::compact_server_label(&self.config.server_url);
                    let mut switch_server_to: Option<String> = None;
                    let mut open_server_settings = false;
                    let cb_resp = egui::ComboBox::from_id_salt("topbar_server_select")
                        .width(190.0)
                        .height(260.0)
                        .truncate()
                        .selected_text(
                            RichText::new(format!("🖥 {active_server_label}"))
                                .size(11.5)
                                .color(p.ui_text),
                        )
                        .show_ui(ui, |ui| {
                            for url in &self.config.recent_servers {
                                let is_cur = GuiConfig::normalize_url(url) == current_norm;
                                if ui.selectable_label(is_cur, url).clicked() && !is_cur {
                                    switch_server_to = Some(url.clone());
                                }
                            }
                            ui.separator();
                            if ui.button(tr.manage_servers).clicked() {
                                open_server_settings = true;
                            }
                        });
                    cb_resp.response.on_hover_text(format!(
                        "{}\n{}",
                        tr.server_switch_tip, self.config.server_url
                    ));

                    let (dot_color, status_text) = if self.events_connected {
                        (p.ui_accent, tr.connected)
                    } else {
                        (Color32::from_rgb(0xef, 0x53, 0x50), tr.reconnecting)
                    };
                    ui.label(RichText::new(format!("● {status_text}")).size(11.0).color(dot_color));

                    if let Some(url) = switch_server_to {
                        self.switch_server(url);
                    }
                    if open_server_settings {
                        self.settings_draft = self.config.clone();
                        self.settings_tab = SettingsTab::General;
                        self.recording_shortcut = None;
                        self.settings_open = true;
                    }

                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if chrome_button(ui, "⚙").on_hover_text(tr.settings).clicked() {
                            self.settings_draft = self.config.clone();
                            self.settings_tab = SettingsTab::General;
                            self.recording_shortcut = None;
                            self.settings_open = true;
                        }
                        let extra_active = self.config.extra_keys_layout != ExtraKeysLayout::Hidden;
                        if chrome_toggle(ui, extra_active, "⌨")
                            .on_hover_text(format!(
                                "{} ({})",
                                tr.extra_keys_tip, self.config.shortcuts.toggle_extra_keys
                            ))
                            .clicked()
                        {
                            self.toggle_extra_keys();
                        }
                        if chrome_button(ui, "A+")
                            .on_hover_text(format!("{} ({})", tr.zoom_in_tip, self.config.shortcuts.zoom_in))
                            .clicked()
                        {
                            self.adjust_font_size(1.0, false);
                        }
                        if chrome_button(ui, "A-")
                            .on_hover_text(format!("{} ({})", tr.zoom_out_tip, self.config.shortcuts.zoom_out))
                            .clicked()
                        {
                            self.adjust_font_size(-1.0, false);
                        }
                        if chrome_button(ui, tr.upload)
                            .on_hover_text(tr.upload_tip)
                            .clicked()
                        {
                            self.open_file_picker();
                        }
                        if chrome_button(ui, tr.paste)
                            .on_hover_text(self.config.shortcuts.paste.as_str())
                            .clicked()
                        {
                            self.paste_clipboard();
                        }
                        if chrome_toggle(ui, self.search_open, tr.search)
                            .on_hover_text(self.config.shortcuts.search.as_str())
                            .clicked()
                        {
                            self.search_open = !self.search_open;
                            if self.search_open {
                                self.search_focus_requested = true;
                            } else {
                                self.search_matches.clear();
                                self.search_idx = None;
                            }
                        }
                    });
                });
            });
        self.topbar_bottom_y = resp.response.rect.bottom();
    }

    fn draw_sidebar_contents(&mut self, ctx: &Context, ui: &mut egui::Ui) {
        let p = find_theme(&self.config.theme);
        let tr = self.tr();
        let mut pin_toggled = false;
        let mut collapse_if_auto = false;

        ui.horizontal(|ui| {
            ui.vertical(|ui| {
                ui.label(RichText::new("$_ z-term").strong().size(15.0).color(p.ui_accent));
                let (dot_color, status_text) = if self.events_connected {
                    (p.ui_accent, tr.connected)
                } else {
                    (Color32::from_rgb(0xef, 0x53, 0x50), tr.reconnecting)
                };
                ui.label(RichText::new(format!("● {status_text}")).size(10.5).color(dot_color));
            });
            ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                if self.config.minimal_bar
                    && chrome_small_button(ui, "⚙")
                        .on_hover_text(tr.settings)
                        .clicked()
                {
                    self.settings_draft = self.config.clone();
                    self.settings_tab = SettingsTab::General;
                    self.recording_shortcut = None;
                    self.settings_open = true;
                    collapse_if_auto = true;
                }
                let is_pinned = self.config.sidebar_pinned;
                let pin_label = if is_pinned {
                    tr.sidebar_pin_on
                } else {
                    tr.sidebar_pin_off
                };
                let pin_tip = if is_pinned {
                    tr.sidebar_pin_tip_unpin
                } else {
                    tr.sidebar_pin_tip_pin
                };
                let pin_text = if is_pinned {
                    RichText::new(pin_label).size(10.5).color(p.ui_accent)
                } else {
                    RichText::new(pin_label).size(10.5).color(p.ui_muted)
                };
                if chrome_toggle(ui, is_pinned, pin_text)
                    .on_hover_text(pin_tip)
                    .clicked()
                {
                    pin_toggled = true;
                }
                ui.label(
                    RichText::new(format!("{}", self.sessions.len()))
                        .size(11.0)
                        .color(p.ui_muted),
                );
            });
        });
        ui.add_space(6.0);
        ui.separator();
        ui.add_space(4.0);

        let mut switch_to: Option<String> = None;
        let mut rename_req: Option<(String, String)> = None;
        let mut restart_req: Option<String> = None;
        let mut kill_req: Option<String> = None;

        // Lay out the footer first so the list scrolls within the space left above it.
        let mut footer = ui.new_child(
            UiBuilder::new()
                .id_salt("sidebar_footer")
                .layout(Layout::bottom_up(Align::LEFT)),
        );
        let (new_session, failsafe) = sidebar_button_row(
            &mut footer,
            32.0,
            egui::Button::new(RichText::new(tr.new_session).color(Color32::BLACK))
                .fill(p.ui_accent),
            egui::Button::new(tr.failsafe),
        );
        if new_session.clicked() || failsafe.clicked() {
            self.client
                .create_session(failsafe.clicked(), self.last_dims.0, self.last_dims.1);
            collapse_if_auto = true;
        }

        footer.add_space(4.0);
        let (snapshot, restore) = sidebar_button_row(
            &mut footer,
            28.0,
            egui::Button::new(tr.snapshot),
            egui::Button::new(tr.restore),
        );
        if snapshot.clicked() {
            self.client.session_action("snapshot");
        }
        if restore.clicked() {
            self.client.session_action("restore");
        }
        footer.add_space(4.0);
        let shutdown_btn = egui::Button::new(
            RichText::new(tr.shutdown).color(Color32::from_rgb(0xff, 0x8a, 0x80)),
        )
        .stroke(Stroke::new(1.0, Color32::from_rgba_unmultiplied(0xff, 0x52, 0x52, 0x73)));
        let shutdown_resp = footer.add_sized([footer.available_width(), 28.0], shutdown_btn);
        if shutdown_resp.clicked() {
            self.shutdown_confirm_open = true;
        }

        footer.add_space(4.0);
        let extra_btn = if self.config.extra_keys_layout != ExtraKeysLayout::Hidden {
            egui::Button::new(RichText::new(tr.extra_keys).color(p.ui_accent))
                .stroke(Stroke::new(1.0, p.ui_accent))
        } else {
            egui::Button::new(tr.extra_keys)
        };
        let (extra, settings) =
            sidebar_button_row(&mut footer, 28.0, extra_btn, egui::Button::new(tr.settings));
        if extra.on_hover_text(tr.extra_keys_tip).clicked() {
            self.toggle_extra_keys();
        }
        if settings.clicked() {
            self.settings_draft = self.config.clone();
            self.settings_tab = SettingsTab::General;
            self.recording_shortcut = None;
            self.settings_open = true;
            collapse_if_auto = true;
        }

        let mut group_toggle = None;
        egui::ScrollArea::vertical()
            .id_salt("session_list_scroll")
            .max_height((footer.available_height() - 4.0).max(0.0))
            .auto_shrink([false, false])
            .min_scrolled_height(0.0)
            .show(ui, |ui| {
                let mut draw_row = |ui: &mut egui::Ui, s: &SessionInfo| {
                    let is_active = self.active_session_id.as_deref() == Some(s.id.as_str());
                    let card_fill = if is_active {
                        p.ui_surface_elevated
                    } else {
                        Color32::TRANSPARENT
                    };
                    let border = if is_active {
                        Stroke::new(1.0, p.ui_accent)
                    } else {
                        Stroke::NONE
                    };

                    let owner = SessionOwner::from_managed(s.managed);
                    let task_state = session_task_state(s);
                    let owner_tip = owner.label(tr);
                    let meta = format_session_meta(s, tr);
                    let row_tooltip = format_session_tooltip(s, tr);

                    ui.push_id(&s.id, |ui| {
                        egui::Frame::new()
                            .fill(card_fill)
                            .stroke(border)
                            .corner_radius(6)
                            .inner_margin(egui::Margin::symmetric(8, 6))
                            .show(ui, |ui| {
                                ui.set_width(ui.available_width());
                                ui.horizontal(|ui| {
                                    ui.spacing_mut().item_spacing.x = 6.0;
                                    let owner_resp = paint_owner_icon(ui, owner, is_active, p, owner_tip);
                                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                        // Exited managed sessions are leftover placeholders a
                                        // human may clean up; live managed stay controlled.
                                        if s.managed && !s.alive {
                                            if chrome_small_button(ui, "✕")
                                                .on_hover_text(tr.close)
                                                .clicked()
                                            {
                                                kill_req = Some(s.id.clone());
                                            }
                                        }
                                        if !s.managed {
                                            if chrome_small_button(ui, "✕")
                                                .on_hover_text(tr.close)
                                                .clicked()
                                            {
                                                kill_req = Some(s.id.clone());
                                            }
                                            if chrome_small_button(ui, "✎")
                                                .on_hover_text(tr.rename)
                                                .clicked()
                                            {
                                                rename_req = Some((s.id.clone(), display_session_name(s, tr)));
                                            }
                                            if !s.alive
                                                && chrome_small_button(ui, "↻")
                                                    .on_hover_text(tr.restart)
                                                    .clicked()
                                            {
                                                restart_req = Some(s.id.clone());
                                            }
                                        }
                                        let info_resp = ui
                                            .vertical(|ui| {
                                                ui.set_width(ui.available_width());
                                                ui.horizontal(|ui| {
                                                    ui.spacing_mut().item_spacing.x = 5.0;
                                                    if let Some(state) = task_state {
                                                        paint_task_state_glyph(ui, state);
                                                    }
                                                    ui.add(
                                                        egui::Label::new(
                                                            RichText::new(format!("[{}] {}", s.index, display_session_name(s, tr)))
                                                                .strong()
                                                                .color(p.ui_text),
                                                        )
                                                        .truncate(),
                                                    );
                                                });
                                                ui.add(
                                                    egui::Label::new(
                                                        RichText::new(meta).size(11.0).color(p.ui_muted),
                                                    )
                                                    .truncate(),
                                                );
                                            })
                                            .response;

                                        let click_resp = ui
                                            .interact(
                                                info_resp.rect,
                                                ui.id().with("select_session"),
                                                egui::Sense::CLICK,
                                            )
                                            .on_hover_cursor(egui::CursorIcon::PointingHand)
                                            .on_hover_text(row_tooltip);

                                        if click_resp.clicked() || owner_resp.clicked() {
                                            switch_to = Some(s.id.clone());
                                        }
                                    });
                                });
                            });
                    });
                    ui.add_space(3.0);
                };
                let (personal, groups) = group_sessions(&self.sessions);
                for session in personal {
                    draw_row(ui, session);
                }
                for group in groups {
                    let collapsed = is_collapsed(&self.config.collapsed_groups, &group.key);
                    let title = group.title(tr.ungrouped_sessions);
                    let conversation = group.dispatcher.map_or("", |d| d.session_id.as_str());
                    let tooltip = format!(
                        "{title}\n{conversation}\n{} {} · {} {} · {} {}",
                        tr.group_total,
                        group.sessions.len(),
                        tr.task_review,
                        group.review,
                        tr.task_waiting,
                        group.waiting
                    );
                    let header = ui
                        .push_id(&group.key, |ui| {
                            ui.horizontal(|ui| {
                                ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                    let counts = format!(
                                        "{}  ◈ {}  ! {}",
                                        group.sessions.len(),
                                        group.review,
                                        group.waiting,
                                    );
                                    ui.label(RichText::new(counts).size(11.0).color(p.ui_muted))
                                        .on_hover_text(&tooltip);
                                    ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                                        let marker = if collapsed { "▸" } else { "▾" };
                                        let button = egui::Button::new(
                                            RichText::new(format!("{marker} {title}")).strong(),
                                        )
                                        .truncate()
                                        .min_size(egui::vec2(ui.available_width(), 22.0));
                                        ui.add(button)
                                            .on_hover_cursor(egui::CursorIcon::PointingHand)
                                            .on_hover_text(tooltip)
                                    })
                                    .inner
                                })
                                .inner
                            })
                            .inner
                        })
                        .inner;
                    if header.clicked() {
                        group_toggle = Some((group.key, !collapsed));
                    }
                    if !collapsed {
                        for session in group.sessions {
                            draw_row(ui, session);
                        }
                    }
                    ui.add_space(3.0);
                }
            });

        if let Some((group, collapsed)) = group_toggle {
            self.set_group_collapsed(group, collapsed);
        }
        if let Some(id) = switch_to {
            self.switch_session(ctx, id);
            collapse_if_auto = true;
        }
        if let Some((id, name)) = rename_req {
            self.rename_target = Some(id);
            self.rename_input = name;
            self.rename_focus_requested = true;
            collapse_if_auto = true;
        }
        if let Some(id) = restart_req {
            self.client.restart_session(id);
        }
        if let Some(id) = kill_req {
            self.client.kill_session(id);
        }
        if pin_toggled {
            self.toggle_sidebar_pinned();
        } else if collapse_if_auto && !self.config.sidebar_pinned {
            self.sidebar_hover_open = false;
            self.sidebar_leave_at = None;
        }
    }

    fn draw_sidebar_docked(&mut self, ctx: &Context) {
        if !self.config.sidebar_pinned || !self.config.sidebar_open {
            return;
        }
        let p = find_theme(&self.config.theme);
        let frame = egui::Frame::new()
            .fill(p.ui_surface)
            .inner_margin(egui::Margin::same(11));

        egui::SidePanel::left("sidebar")
            .frame(frame)
            .default_width(250.0)
            .width_range(190.0..=340.0)
            .show(ctx, |ui| {
                // Keep the border inside the resizable panel's width.
                ui.painter().rect_stroke(
                    ui.clip_rect(),
                    CornerRadius::ZERO,
                    Stroke::new(1.0, p.ui_border),
                    StrokeKind::Inside,
                );
                ui.set_width(ui.available_width());
                self.draw_sidebar_contents(ctx, ui);
            });
    }

    fn draw_sidebar_overlay(&mut self, ctx: &Context) {
        if self.config.sidebar_pinned {
            return;
        }
        let p = find_theme(&self.config.theme);
        let screen_rect = ctx.screen_rect();
        if self.sidebar_hover_open {
            let frame = egui::Frame::new()
                .fill(p.ui_surface)
                .inner_margin(egui::Margin::same(10))
                .stroke(Stroke::new(1.0, p.ui_border))
                .shadow(egui::Shadow {
                    offset: [4, 0],
                    blur: 12,
                    spread: 0,
                    color: Color32::from_black_alpha(120),
                });
            let area_resp = egui::Area::new(egui::Id::new("sidebar_overlay"))
                .order(egui::Order::Middle)
                .fixed_pos(egui::Pos2::new(screen_rect.left(), self.topbar_bottom_y))
                .show(ctx, |ui| {
                    frame.show(ui, |ui| {
                        let margins = frame.total_margin().sum();
                        let width = screen_rect.width().min(SIDEBAR_OVERLAY_WIDTH);
                        let height = screen_rect.bottom() - self.topbar_bottom_y;
                        ui.set_width((width - margins.x).max(0.0));
                        ui.set_height((height - margins.y).max(0.0));
                        self.draw_sidebar_contents(ctx, ui);
                    });
                });
            self.sidebar_overlay_rect = Some(area_resp.response.rect);
        } else {
            self.sidebar_overlay_rect = None;
            let modal_open = self.settings_open || self.auth_open || self.rename_target.is_some() || self.shutdown_confirm_open;
            if !modal_open {
                let mid_y = ((self.topbar_bottom_y + screen_rect.bottom()) * 0.5)
                    .max(self.topbar_bottom_y + 36.0);
                egui::Area::new(egui::Id::new("sidebar_edge_hint"))
                    .order(egui::Order::Middle)
                    .interactable(false)
                    .fixed_pos(egui::Pos2::new(screen_rect.left() + 1.0, mid_y - 28.0))
                    .show(ctx, |ui| {
                        let (rect, _) =
                            ui.allocate_exact_size(egui::vec2(3.0, 56.0), egui::Sense::hover());
                        ui.painter().rect_filled(
                            rect,
                            CornerRadius::same(2),
                            Color32::from_rgba_unmultiplied(
                                p.ui_accent.r(),
                                p.ui_accent.g(),
                                p.ui_accent.b(),
                                140,
                            ),
                        );
                    });
            }
        }
    }

    fn draw_search_bar(&mut self, ctx: &Context) {
        if !self.search_open {
            return;
        }
        let p = find_theme(&self.config.theme);
        let tr = self.tr();
        let frame = egui::Frame::new()
            .fill(p.ui_surface)
            .inner_margin(egui::Margin::symmetric(8, 5))
            .stroke(Stroke::new(1.0, p.ui_border));

        egui::TopBottomPanel::top("search_bar").frame(frame).show(ctx, |ui| {
            ui.horizontal(|ui| {
                let edit = egui::TextEdit::singleline(&mut self.search_query)
                    .hint_text(tr.search_placeholder)
                    .desired_width((ui.available_width() - 210.0).max(120.0));
                let resp = ui.add(edit);
                if self.search_focus_requested {
                    resp.request_focus();
                    self.search_focus_requested = false;
                }
                if resp.changed() {
                    self.run_search(false);
                }
                if resp.lost_focus() && ui.input(|i| i.key_pressed(Key::Enter)) {
                    let shift = ui.input(|i| i.modifiers.shift);
                    self.step_search(if shift { -1 } else { 1 });
                    resp.request_focus();
                }
                let modal_open =
                    self.settings_open || self.auth_open || self.rename_target.is_some();
                if !modal_open && ui.input(|i| i.key_pressed(Key::Escape)) {
                    self.search_open = false;
                    self.search_matches.clear();
                    self.search_idx = None;
                }

                let count_label = match self.search_idx {
                    Some(i) => format!("{}/{}", i + 1, self.search_matches.len()),
                    None => format!("0/{}", self.search_matches.len()),
                };
                ui.label(RichText::new(count_label).size(11.0).color(p.ui_muted));

                if ui.selectable_label(self.search_case, "Aa").clicked() {
                    self.search_case = !self.search_case;
                    self.run_search(false);
                }
                if ui.selectable_label(self.search_regex, ".*").clicked() {
                    self.search_regex = !self.search_regex;
                    self.run_search(false);
                }
                if ui.button("↑").clicked() {
                    self.step_search(-1);
                }
                if ui.button("↓").clicked() {
                    self.step_search(1);
                }
                if ui.button("✕").clicked() {
                    self.search_open = false;
                    self.search_matches.clear();
                    self.search_idx = None;
                }
            });
        });
    }

    fn draw_modals(&mut self, ctx: &Context) {
        let tr = self.tr();
        let p = find_theme(&self.config.theme);

        if self.auth_open {
            let mut close = ctx.input(|i| i.key_pressed(Key::Escape));
            egui::Window::new(tr.auth_title)
                .collapsible(false)
                .resizable(false)
                .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
                .show(ctx, |ui| {
                    ui.label(tr.auth_desc);
                    let resp = ui.add(
                        egui::TextEdit::singleline(&mut self.auth_token_input)
                            .password(true)
                            .desired_width(240.0),
                    );
                    if self.auth_error {
                        ui.colored_label(Color32::from_rgb(0xef, 0x53, 0x50), tr.auth_invalid);
                    }
                    let mut submit = resp.lost_focus() && ui.input(|i| i.key_pressed(Key::Enter));
                    ui.horizontal(|ui| {
                        if ui.button(tr.cancel).clicked() {
                            close = true;
                        }
                        if ui.button(tr.auth_unlock).clicked() {
                            submit = true;
                        }
                    });
                    if submit {
                        self.config.token = self.auth_token_input.trim().to_string();
                        let _ = self.config.save();
                        self.client.update_credentials(
                            self.config.server_url.clone(),
                            self.config.token.clone(),
                        );
                        self.auth_error = false;
                        self.client.fetch_sessions();
                        self.client.start_events_loop();
                    }
                });
            if close {
                self.auth_open = false;
                self.auth_error = false;
            }
        }

        if let Some(target_id) = self.rename_target.clone() {
            let mut close = ctx.input(|i| i.key_pressed(Key::Escape));
            let mut save = false;
            egui::Window::new(tr.rename_title)
                .collapsible(false)
                .resizable(false)
                .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
                .show(ctx, |ui| {
                    let resp = ui.add(
                        egui::TextEdit::singleline(&mut self.rename_input).desired_width(240.0),
                    );
                    if self.rename_focus_requested {
                        resp.request_focus();
                        self.rename_focus_requested = false;
                    }
                    if resp.lost_focus() && ui.input(|i| i.key_pressed(Key::Enter)) {
                        save = true;
                    }
                    ui.horizontal(|ui| {
                        if ui.button(tr.cancel).clicked() {
                            close = true;
                        }
                        if ui.button(tr.save).clicked() {
                            save = true;
                        }
                    });
                });
            if save {
                let name = self.rename_input.trim().to_string();
                if !name.is_empty() {
                    self.client.rename_session(target_id, name);
                }
                self.rename_target = None;
            } else if close {
                self.rename_target = None;
            }
        }

        if self.shutdown_confirm_open {
            let mut close = ctx.input(|i| i.key_pressed(Key::Escape));
            let mut confirm = false;
            egui::Window::new(tr.shutdown_confirm_title)
                .collapsible(false)
                .resizable(false)
                .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
                .show(ctx, |ui| {
                    ui.set_max_width(320.0);
                    ui.label(tr.shutdown_confirm_body);
                    ui.add_space(8.0);
                    ui.horizontal(|ui| {
                        if ui.button(tr.cancel).clicked() {
                            close = true;
                        }
                        if ui
                            .button(
                                RichText::new(tr.shutdown)
                                    .color(Color32::from_rgb(0xff, 0x8a, 0x80)),
                            )
                            .clicked()
                        {
                            confirm = true;
                        }
                    });
                });
            if confirm {
                self.shutdown_confirm_open = false;
                self.client.session_action("shutdown");
            } else if close {
                self.shutdown_confirm_open = false;
            }
        }

        if self.settings_open {
            let was_recording = self.recording_shortcut.is_some();
            let had_popup = ctx.memory(|m| m.any_popup_open());
            let mut close = !was_recording && !had_popup && ctx.input(|i| i.key_pressed(Key::Escape));
            let mut apply = false;
            egui::Window::new(tr.settings_title)
                .collapsible(false)
                .resizable(false)
                .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
                .show(ctx, |ui| {
                    ui.horizontal(|ui| {
                    let tab_general = ui.selectable_value(
                        &mut self.settings_tab,
                        SettingsTab::General,
                        tr.tab_general,
                    );
                    let tab_shortcuts = ui.selectable_value(
                        &mut self.settings_tab,
                        SettingsTab::Shortcuts,
                        tr.tab_shortcuts,
                    );
                    if tab_general.clicked() || tab_shortcuts.clicked() {
                        self.recording_shortcut = None;
                    }
                });
                ui.separator();

                match self.settings_tab {
                    SettingsTab::General => {
                        egui::Grid::new("settings_grid")
                            .num_columns(2)
                            .spacing([12.0, 8.0])
                            .show(ui, |ui| {
                                ui.label(tr.language_label);
                                let lang_cur = Lang::from_code(&self.settings_draft.language);
                                egui::ComboBox::from_id_salt("lang_select")
                                    .selected_text(lang_cur.label())
                                    .show_ui(ui, |ui| {
                                        for l in [Lang::ZhTw, Lang::En] {
                                            ui.selectable_value(
                                                &mut self.settings_draft.language,
                                                l.code().to_string(),
                                                l.label(),
                                            );
                                        }
                                    });
                                ui.end_row();

                                ui.label(tr.server_url_label);
                                ui.add(
                                    egui::TextEdit::singleline(
                                        &mut self.settings_draft.server_url,
                                    )
                                    .desired_width(320.0),
                                );
                                ui.end_row();

                                if !self.settings_draft.recent_servers.is_empty() {
                                    ui.label(tr.recent_servers_label);
                                    let active_norm =
                                        GuiConfig::normalize_url(&self.settings_draft.server_url);
                                    let mut picked_url: Option<String> = None;
                                    let mut remove_url: Option<String> = None;
                                    ui.vertical(|ui| {
                                        ui.set_min_width(320.0);
                                        ui.set_max_width(320.0);
                                        egui::Frame::new()
                                            .fill(p.ui_bg)
                                            .stroke(Stroke::new(1.0, p.ui_border))
                                            .corner_radius(4)
                                            .inner_margin(egui::Margin::same(4))
                                            .show(ui, |ui| {
                                                egui::ScrollArea::vertical()
                                                    .id_salt("recent_servers_scroll")
                                                    .max_height(104.0)
                                                    .min_scrolled_height(72.0)
                                                    .max_width(312.0)
                                                    .auto_shrink([false, true])
                                                    .scroll_bar_visibility(
                                                        egui::scroll_area::ScrollBarVisibility::AlwaysVisible,
                                                    )
                                                    .show(ui, |ui| {
                                                        ui.vertical(|ui| {
                                                            ui.set_min_width(296.0);
                                                            for url in
                                                                &self.settings_draft.recent_servers
                                                            {
                                                                let selected =
                                                                    GuiConfig::normalize_url(url)
                                                                        == active_norm;
                                                                ui.push_id(url, |ui| {
                                                                    ui.horizontal(|ui| {
                                                                        let url_w = 266.0;
                                                                        let mut btn =
                                                                            egui::Button::new(
                                                                                RichText::new(url)
                                                                                    .size(11.5)
                                                                                    .color(
                                                                                        if selected {
                                                                                            p.ui_accent
                                                                                        } else {
                                                                                            p.ui_text
                                                                                        },
                                                                                    ),
                                                                            )
                                                                            .truncate();
                                                                        btn = if selected {
                                                                            btn.fill(
                                                                                p.ui_surface_elevated,
                                                                            )
                                                                            .stroke(Stroke::new(
                                                                                1.0,
                                                                                p.ui_accent,
                                                                            ))
                                                                        } else {
                                                                            btn.frame(false)
                                                                        };
                                                                        if ui
                                                                            .add_sized(
                                                                                [url_w, 22.0],
                                                                                btn,
                                                                            )
                                                                            .on_hover_text(url)
                                                                            .clicked()
                                                                        {
                                                                            picked_url =
                                                                                Some(url.clone());
                                                                        }
                                                                        if ui
                                                                            .small_button("✕")
                                                                            .clicked()
                                                                        {
                                                                            remove_url =
                                                                                Some(url.clone());
                                                                        }
                                                                    });
                                                                });
                                                            }
                                                        });
                                                    });
                                            });
                                    });
                                    if let Some(u) = picked_url {
                                        self.settings_draft.server_url = u;
                                    }
                                    if let Some(u) = remove_url {
                                        self.settings_draft.remove_recent_server(&u);
                                    }
                                    ui.end_row();
                                }

                                ui.label(tr.token_label);
                                ui.add(
                                    egui::TextEdit::singleline(&mut self.settings_draft.token)
                                        .password(true)
                                        .desired_width(320.0),
                                );
                                ui.end_row();

                                ui.label(tr.theme_label);
                                let cur_label = find_theme(&self.settings_draft.theme).label;
                                egui::ComboBox::from_id_salt("theme_select")
                                    .selected_text(cur_label)
                                    .show_ui(ui, |ui| {
                                        for t in THEMES {
                                            ui.selectable_value(
                                                &mut self.settings_draft.theme,
                                                t.key.to_string(),
                                                t.label,
                                            );
                                        }
                                    });
                                ui.end_row();

                                ui.label(tr.font_size_label);
                                ui.add(
                                    egui::Slider::new(
                                        &mut self.settings_draft.font_size,
                                        10.0..=28.0,
                                    )
                                    .step_by(1.0)
                                    .suffix(" px"),
                                );
                                ui.end_row();

                                ui.label(tr.font_family_label);
                                egui::ComboBox::from_id_salt("font_preset_select")
                                    .selected_text(font_preset_label(tr, self.settings_draft.font_family))
                                    .show_ui(ui, |ui| {
                                        for preset in FontPreset::ALL {
                                            ui.selectable_value(
                                                &mut self.settings_draft.font_family,
                                                preset,
                                                font_preset_label(tr, preset),
                                            );
                                        }
                                    });
                                ui.end_row();

                                ui.label(tr.cursor_style_label);
                                egui::ComboBox::from_id_salt("cursor_select")
                                    .selected_text(cursor_shape_label(tr, self.settings_draft.cursor_style))
                                    .show_ui(ui, |ui| {
                                        for shape in CursorShape::ALL {
                                            ui.selectable_value(
                                                &mut self.settings_draft.cursor_style,
                                                shape,
                                                cursor_shape_label(tr, shape),
                                            );
                                        }
                                    });
                                ui.end_row();

                                ui.label(tr.cursor_blink_label);
                                ui.checkbox(&mut self.settings_draft.cursor_blink, "");
                                ui.end_row();

                                ui.label(tr.extra_keys_layout_label);
                                egui::ComboBox::from_id_salt("extra_keys_select")
                                    .selected_text(extra_keys_layout_label(
                                        tr,
                                        self.settings_draft.extra_keys_layout,
                                    ))
                                    .show_ui(ui, |ui| {
                                        for layout in ExtraKeysLayout::ALL {
                                            ui.selectable_value(
                                                &mut self.settings_draft.extra_keys_layout,
                                                layout,
                                                extra_keys_layout_label(tr, layout),
                                            );
                                        }
                                    });
                                ui.end_row();

                                ui.label(tr.bell_label);
                                egui::ComboBox::from_id_salt("bell_select")
                                    .selected_text(bell_mode_label(tr, self.settings_draft.bell))
                                    .show_ui(ui, |ui| {
                                        for bell in BellMode::ALL {
                                            ui.selectable_value(
                                                &mut self.settings_draft.bell,
                                                bell,
                                                bell_mode_label(tr, bell),
                                            );
                                        }
                                    });
                                ui.end_row();

                                ui.label(tr.copy_on_select_label);
                                ui.checkbox(&mut self.settings_draft.copy_on_select, "");
                                ui.end_row();

                                ui.label(tr.mouse_mode_label);
                                ui.checkbox(&mut self.settings_draft.mouse_mode, "");
                                ui.end_row();

                                ui.label(tr.x11_forward_label);
                                ui.checkbox(&mut self.settings_draft.x11_forward, "");
                                ui.end_row();

                                ui.label(tr.minimal_bar_label);
                                ui.checkbox(&mut self.settings_draft.minimal_bar, "");
                                ui.end_row();

                                ui.label(tr.sidebar_pinned_label);
                                ui.checkbox(&mut self.settings_draft.sidebar_pinned, "");
                                ui.end_row();
                            });
                    }
                    SettingsTab::Shortcuts => {
                        if let Some(target_action) = self.recording_shortcut {
                            let events = ctx.input(|i| i.events.clone());
                            let current_mods = ctx.input(|i| i.modifiers);
                            for ev in &events {
                                match ev {
                                    Event::Key {
                                        key: Key::Escape,
                                        pressed: true,
                                        modifiers,
                                        ..
                                    } if modifiers.is_none() => {
                                        self.recording_shortcut = None;
                                        break;
                                    }
                                    Event::Key {
                                        key,
                                        pressed: true,
                                        modifiers,
                                        ..
                                    } => {
                                        if let Some(formatted) = format_egui_shortcut(*key, *modifiers) {
                                            *target_action.slot(&mut self.settings_draft.shortcuts) =
                                                formatted;
                                            self.recording_shortcut = None;
                                            break;
                                        }
                                    }
                                    Event::Copy => {
                                        if let Some(formatted) =
                                            format_egui_shortcut(Key::C, current_mods)
                                        {
                                            *target_action.slot(&mut self.settings_draft.shortcuts) =
                                                formatted;
                                            self.recording_shortcut = None;
                                            break;
                                        }
                                    }
                                    Event::Cut => {
                                        if let Some(formatted) =
                                            format_egui_shortcut(Key::X, current_mods)
                                        {
                                            *target_action.slot(&mut self.settings_draft.shortcuts) =
                                                formatted;
                                            self.recording_shortcut = None;
                                            break;
                                        }
                                    }
                                    Event::Paste(_) => {
                                        if let Some(formatted) =
                                            format_egui_shortcut(Key::V, current_mods)
                                        {
                                            *target_action.slot(&mut self.settings_draft.shortcuts) =
                                                formatted;
                                            self.recording_shortcut = None;
                                            break;
                                        }
                                    }
                                    Event::Key {
                                        key: Key::V,
                                        pressed: false,
                                        modifiers,
                                        ..
                                    } => {
                                        let ctrl_recent = modifiers.ctrl
                                            || modifiers.command
                                            || self
                                                .last_ctrl_held_at
                                                .is_some_and(|t| t.elapsed() < Duration::from_millis(400));
                                        if ctrl_recent {
                                            let synth = Modifiers {
                                                ctrl: true,
                                                shift: modifiers.shift,
                                                alt: modifiers.alt,
                                                mac_cmd: modifiers.mac_cmd,
                                                command: true,
                                            };
                                            if let Some(formatted) =
                                                format_egui_shortcut(Key::V, synth)
                                            {
                                                *target_action.slot(&mut self.settings_draft.shortcuts) =
                                                    formatted;
                                                self.recording_shortcut = None;
                                                break;
                                            }
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        }

                        ui.label(RichText::new(tr.shortcuts_hint).size(11.0).color(p.ui_muted));
                        ui.add_space(4.0);
                        egui::ScrollArea::vertical()
                            .max_height(280.0)
                            .show(ui, |ui| {
                                egui::Grid::new("shortcuts_grid")
                                    .num_columns(3)
                                    .spacing([10.0, 6.0])
                                    .show(ui, |ui| {
                                        for action in ShortcutAction::ALL {
                                            ui.label(action.label(tr));
                                            let is_recording = self.recording_shortcut == Some(action);
                                            let current_val = action.slot(&mut self.settings_draft.shortcuts);
                                            let display = if is_recording {
                                                tr.shortcut_recording.to_string()
                                            } else if current_val.trim().is_empty() {
                                                tr.shortcut_disabled.to_string()
                                            } else {
                                                current_val.clone()
                                            };
                                            let btn = if is_recording {
                                                egui::Button::new(RichText::new(display).color(p.ui_accent))
                                                    .stroke(Stroke::new(1.0, p.ui_accent))
                                            } else {
                                                egui::Button::new(display)
                                            };
                                            if ui.add_sized([155.0, 24.0], btn).clicked() {
                                                self.recording_shortcut = Some(action);
                                            }
                                            if ui
                                                .small_button("✕")
                                                .on_hover_text(tr.shortcut_clear)
                                                .clicked()
                                            {
                                                current_val.clear();
                                                if is_recording {
                                                    self.recording_shortcut = None;
                                                }
                                            }
                                            ui.end_row();
                                        }
                                    });
                            });
                        ui.add_space(4.0);
                        if ui.button(tr.reset_defaults).clicked() {
                            self.settings_draft.shortcuts = ShortcutConfig::default();
                            self.recording_shortcut = None;
                        }
                    }
                }

                ui.add_space(8.0);
                ui.horizontal(|ui| {
                    if ui.button(tr.cancel).clicked() {
                        close = true;
                    }
                    if ui.button(tr.apply_and_save).clicked() {
                        apply = true;
                    }
                });
            });

        if apply {
            let server_changed = self.settings_draft.server_url != self.config.server_url
                || self.settings_draft.token != self.config.token;
            let theme_changed = self.settings_draft.theme != self.config.theme;
            let x11_changed = self.settings_draft.x11_forward != self.config.x11_forward;
            let font_changed = self.settings_draft.font_family != self.config.font_family;
            let prev_pinned = self.config.sidebar_pinned;
            self.settings_draft
                .collapsed_groups
                .clone_from(&self.config.collapsed_groups);
            self.config = self.settings_draft.clone();
            if self.config.sidebar_pinned != prev_pinned {
                if self.config.sidebar_pinned {
                    self.config.sidebar_open = true;
                }
                self.sidebar_hover_open = false;
                self.sidebar_leave_at = None;
                self.sidebar_overlay_rect = None;
            }
            self.config.server_url = GuiConfig::normalize_url(&self.config.server_url);
            if self.config.server_url.is_empty() {
                self.config.server_url = "http://127.0.0.1:7681".to_string();
            }
            if self.config.extra_keys_layout != ExtraKeysLayout::Hidden {
                self.config.last_extra_keys_layout = self.config.extra_keys_layout;
            }
            let cur_url = self.config.server_url.clone();
            self.config.record_server(&cur_url);
            let _ = self.config.save();
            if font_changed {
                ctx.set_fonts(build_font_definitions(self.config.font_family));
            }
            if theme_changed {
                for rt in self.runtimes.values() {
                    rt.engine.set_theme(&self.config.theme);
                }
                self.apply_egui_visuals(ctx);
            }
            if x11_changed {
                self.client.set_x11_forward(self.config.x11_forward);
                if !server_changed {
                    // Reconnect events so the server sees the new registration.
                    self.client.start_events_loop();
                }
            }
            if server_changed {
                self.reset_and_reconnect_backend();
            }
            self.recording_shortcut = None;
            self.settings_open = false;
            let saved_msg = self.tr().toast_saved;
            self.show_toast(saved_msg);
        } else if close {
            self.recording_shortcut = None;
            self.settings_open = false;
        }
    }
}

    fn draw_extra_keys(&mut self, ctx: &Context) {
        if self.config.extra_keys_layout == ExtraKeysLayout::Hidden || self.active_session_id.is_none() {
            return;
        }
        let rows = layout_rows(self.config.extra_keys_layout);
        if rows.is_empty() {
            return;
        }
        let p = find_theme(&self.config.theme);
        let frame = egui::Frame::new()
            .fill(p.ui_surface)
            .inner_margin(egui::Margin::symmetric(6, 5))
            .stroke(Stroke::new(1.0, p.ui_border));

        let mut clicked_seq: Option<&'static str> = None;
        let mut clicked_mod: Option<ExtraKeyModifier> = None;

        egui::TopBottomPanel::bottom("extra_keys_bar")
            .frame(frame)
            .show(ctx, |ui| {
                ui.spacing_mut().item_spacing = egui::vec2(4.0, 4.0);
                for row in rows {
                    ui.columns(row.len(), |cols| {
                        for (col_ui, key_def) in cols.iter_mut().zip(row.iter()) {
                            let is_active = match key_def.modifier {
                                Some(ExtraKeyModifier::Shift) => self.sticky_shift,
                                Some(ExtraKeyModifier::Ctrl) => self.sticky_ctrl,
                                Some(ExtraKeyModifier::Alt) => self.sticky_alt,
                                None => false,
                            };
                            let text_color = if is_active {
                                Color32::BLACK
                            } else {
                                p.ui_text
                            };
                            let fill = if is_active {
                                p.ui_accent
                            } else {
                                p.ui_surface_elevated
                            };
                            let btn = egui::Button::new(
                                RichText::new(key_def.label).size(11.5).color(text_color),
                            )
                            .fill(fill)
                            .stroke(Stroke::new(1.0, p.ui_border))
                            .corner_radius(4)
                            .sense(egui::Sense::CLICK);
                            let resp = col_ui.add_sized([col_ui.available_width(), 26.0], btn);
                            if resp.clicked() {
                                if let Some(m) = key_def.modifier {
                                    clicked_mod = Some(m);
                                } else if let Some(seq) = key_def.seq {
                                    clicked_seq = Some(seq);
                                }
                            }
                        }
                    });
                }
            });

        if clicked_mod.is_some() || clicked_seq.is_some() {
            if let Some(fid) = ctx.memory(|m| m.focused()) {
                ctx.memory_mut(|m| m.surrender_focus(fid));
            }
        }
        if let Some(m) = clicked_mod {
            match m {
                ExtraKeyModifier::Shift => self.sticky_shift = !self.sticky_shift,
                ExtraKeyModifier::Ctrl => self.sticky_ctrl = !self.sticky_ctrl,
                ExtraKeyModifier::Alt => self.sticky_alt = !self.sticky_alt,
            }
        }
        if let Some(seq) = clicked_seq {
            let encoded = apply_modifiers_to_input(
                seq,
                self.sticky_shift,
                self.sticky_ctrl,
                self.sticky_alt,
            );
            self.sticky_shift = false;
            self.sticky_ctrl = false;
            self.sticky_alt = false;
            if let Some(sid) = self.active_session_id.clone() {
                if let Some(rt) = self.runtimes.get(&sid) {
                    rt.engine.scroll_to_bottom();
                }
                self.client.send_input(&sid, encoded);
            }
        }
    }
}

impl eframe::App for ZTermGuiApp {
    fn update(&mut self, ctx: &Context, _frame: &mut eframe::Frame) {
        if ctx.input(|i| i.modifiers.ctrl || i.modifiers.command) {
            self.last_ctrl_held_at = Some(Instant::now());
        }
        while let Ok((sid, res)) = self.file_picker_rx.try_recv() {
            match res {
                Ok(paths) if !paths.is_empty() => {
                    self.show_toast(self.tr().toast_uploading);
                    self.client.upload_files(sid, paths);
                }
                Ok(_) => {}
                Err(msg) => self.show_toast(msg),
            }
        }
        let mut osc52_text: Option<String> = None;
        for (id, rt) in &self.runtimes {
            if let Some(t) = rt.engine.take_pending_clipboard_copy() {
                if !self.session_is_managed(id) {
                    osc52_text = Some(t);
                }
            }
        }
        if let Some(text) = osc52_text {
            ctx.copy_text(text);
            self.show_toast(self.tr().toast_osc52_copied);
        }

        self.process_backend_events(ctx);
        if !self.chrome_allows_focus(ctx) {
            if let Some(fid) = ctx.memory(|m| m.focused()) {
                ctx.memory_mut(|m| m.surrender_focus(fid));
            }
        }
        self.handle_terminal_input(ctx);

        self.draw_topbar(ctx);
        self.update_sidebar_auto_collapse(ctx);
        self.draw_sidebar_docked(ctx);
        self.draw_search_bar(ctx);
        self.draw_extra_keys(ctx);

        let p = find_theme(&self.config.theme);
        let tr = self.tr();
        let center_frame = egui::Frame::new().fill(p.term_bg);

        let mut want_paste = false;
        let mut want_copy = false;
        let mut scroll_bottom = false;
        let mut restart_sid: Option<String> = None;
        let mut kill_sid: Option<String> = None;
        let mut want_new_session = false;
        let mut ctx_action: Option<ContextAction> = None;

        egui::CentralPanel::default()
            .frame(center_frame)
            .show(ctx, |ui| {
                let Some(sid) = self.active_session_id.clone() else {
                    if self.bootstrapped && self.sessions.is_empty() {
                        ui.centered_and_justified(|ui| {
                            ui.vertical_centered(|ui| {
                                ui.label(
                                    RichText::new(tr.no_sessions_hint)
                                        .size(15.0)
                                        .color(p.ui_muted),
                                );
                                ui.add_space(12.0);
                                if chrome_button(ui, tr.new_session).clicked() {
                                    want_new_session = true;
                                }
                            });
                        });
                    } else {
                        ui.centered_and_justified(|ui| {
                            ui.label(RichText::new(tr.connecting_backend).color(p.ui_muted));
                        });
                    }
                    return;
                };

                let active_meta = self.sessions.iter().find(|s| s.id == sid).cloned();
                self.draw_review_strip(ui, active_meta.as_ref());
                let theme = find_theme(&self.config.theme);
                let font_size = self.config.font_size;
                let cursor_style = self.config.cursor_style;
                let cursor_blink = self.config.cursor_blink;
                let bell_visual = self.config.bell == BellMode::Visual;
                let copy_on_select = self.config.copy_on_select;
                let mouse_mode = self.config.mouse_mode;
                let modal_open =
                    self.settings_open || self.auth_open || self.rename_target.is_some();
                let pointer_over_sidebar_overlay = !self.config.sidebar_pinned
                    && self.sidebar_hover_open
                    && ctx
                        .input(|i| i.pointer.hover_pos().or(i.pointer.interact_pos()))
                        .is_some_and(|pos| {
                            self.sidebar_overlay_rect.is_some_and(|r| r.contains(pos))
                        });
                let has_focus = !modal_open
                    && !(self.search_open && ctx.memory(|m| m.focused().is_some()));

                let mut pending_pty: Vec<String> = Vec::new();
                let mut resized_dims: Option<(u16, u16)> = None;
                let mut ime_cursor_rect = None;

                if let Some(rt) = self.runtimes.get_mut(&sid) {
                    let mut send_fn = |data: String| pending_pty.push(data);
                    let out = render_terminal(
                        ui,
                        &rt.engine,
                        theme,
                        font_size,
                        cursor_style,
                        cursor_blink,
                        bell_visual,
                        copy_on_select,
                        mouse_mode,
                        has_focus,
                        modal_open || pointer_over_sidebar_overlay,
                        &self.search_matches,
                        self.search_idx,
                        &self.ime_preedit,
                        tr,
                        &mut rt.renderer_state,
                        &mut send_fn,
                    );
                    self.last_dims = out.dims;
                    self.viewport_measured = true;
                    rt.engine.resize(out.dims.0, out.dims.1);
                    resized_dims = Some(out.dims);
                    ime_cursor_rect = out.cursor_rect;
                    want_paste = out.wants_paste;
                    want_copy = out.copy_selection;
                    scroll_bottom = out.scroll_to_bottom_clicked;
                    ctx_action = out.context_action;
                }

                if let Some((cols, rows)) = resized_dims {
                    self.client.send_resize(&sid, cols, rows);
                }
                for msg in pending_pty {
                    self.client.send_input(&sid, msg);
                }
                if scroll_bottom {
                    if let Some(rt) = self.runtimes.get(&sid) {
                        rt.engine.scroll_to_bottom();
                    }
                }
                if has_focus {
                    let crect = ime_cursor_rect.unwrap_or_else(|| {
                        egui::Rect::from_min_size(
                            ui.max_rect().left_top() + egui::vec2(8.0, 4.0),
                            egui::vec2(10.0, 18.0),
                        )
                    });
                    ctx.output_mut(|o| {
                        o.ime = Some(egui::output::IMEOutput {
                            rect: crect,
                            cursor_rect: crect,
                        });
                    });
                }

                // Floating sidebar toggle button in Pure Mode when sidebar is hidden
                if self.config.minimal_bar && !self.is_sidebar_visible() {
                    let btn_rect = egui::Rect::from_min_size(
                        egui::Pos2::new(ui.max_rect().left() + 8.0, ui.max_rect().top() + 8.0),
                        egui::Vec2::new(30.0, 30.0),
                    );
                    ui.scope_builder(UiBuilder::new().max_rect(btn_rect), |ui| {
                        if ui
                            .add_sized(
                                [30.0, 30.0],
                                egui::Button::new("☰").sense(egui::Sense::CLICK),
                            )
                            .on_hover_text(tr.toggle_sidebar_tip)
                            .clicked()
                        {
                            self.toggle_sidebar();
                        }
                    });
                }

                // Drag-and-drop file upload overlay
                let hovering_files = ctx.input(|i| !i.raw.hovered_files.is_empty());
                if hovering_files {
                    let drop_rect = ui.max_rect().shrink(10.0);
                    let painter = ui.painter();
                    painter.rect_filled(
                        drop_rect,
                        CornerRadius::same(12),
                        Color32::from_black_alpha(190),
                    );
                    painter.rect_stroke(
                        drop_rect,
                        CornerRadius::same(12),
                        Stroke::new(2.0, p.ui_accent),
                        StrokeKind::Inside,
                    );
                    painter.text(
                        drop_rect.center(),
                        egui::Align2::CENTER_CENTER,
                        tr.drop_hint,
                        egui::FontId::proportional(15.0),
                        p.ui_accent,
                    );
                }

                // Exited session overlay pill
                if let Some(meta) = active_meta {
                    if !meta.alive {
                        let banner_rect = egui::Rect::from_center_size(
                            egui::Pos2::new(ui.max_rect().center().x, ui.max_rect().bottom() - 28.0),
                            egui::Vec2::new(340.0, 34.0),
                        );
                        ui.scope_builder(UiBuilder::new().max_rect(banner_rect), |ui| {
                            egui::Frame::new()
                                .fill(p.ui_surface)
                                .stroke(Stroke::new(1.0, p.ui_border))
                                .corner_radius(16)
                                .inner_margin(egui::Margin::symmetric(12, 6))
                                .show(ui, |ui| {
                                    ui.horizontal(|ui| {
                                        ui.label(
                                            RichText::new(format!(
                                                "{} (code {})",
                                                tr.exited,
                                                meta.exit_code.unwrap_or(0)
                                            ))
                                            .size(12.0)
                                            .color(p.ui_muted),
                                        );
                                        if !meta.managed {
                                            if chrome_button(ui, format!("↻ {}", tr.restart)).clicked() {
                                                restart_sid = Some(meta.id.clone());
                                            }
                                            if chrome_button(ui, format!("✕ {}", tr.close)).clicked() {
                                                kill_sid = Some(meta.id.clone());
                                            }
                                        }
                                    });
                                });
                        });
                    }
                }
            });

        if let Some(action) = ctx_action {
            match action {
                ContextAction::Copy => want_copy = true,
                ContextAction::Paste => want_paste = true,
                ContextAction::UploadFiles => self.open_file_picker(),
                ContextAction::SelectAll => {
                    if let Some(id) = self.active_session_id.as_deref() {
                        if let Some(rt) = self.runtimes.get(id) {
                            rt.engine.select_all();
                        }
                    }
                }
                ContextAction::ClearSelection => {
                    if let Some(id) = self.active_session_id.as_deref() {
                        if let Some(rt) = self.runtimes.get(id) {
                            rt.engine.clear_selection();
                        }
                    }
                }
                ContextAction::Search => {
                    self.search_open = true;
                    self.search_focus_requested = true;
                }
            }
        }

        if want_copy {
            self.copy_selection(ctx);
        }
        if want_paste {
            self.paste_clipboard();
        }
        if let Some(id) = restart_sid {
            self.client.restart_session(id);
        }
        if let Some(id) = kill_sid {
            self.client.kill_session(id);
        }
        if want_new_session {
            self.client
                .create_session(false, self.last_dims.0, self.last_dims.1);
        }

        // Toast HUD pill
        if let Some((msg, at)) = &self.toast {
            if at.elapsed() < Duration::from_secs(2) {
                egui::Area::new(egui::Id::new("toast_hud"))
                    .order(egui::Order::Foreground)
                    .anchor(egui::Align2::CENTER_BOTTOM, [0.0, -48.0])
                    .interactable(false)
                    .show(ctx, |ui| {
                        egui::Frame::new()
                            .fill(p.ui_surface_elevated)
                            .stroke(Stroke::new(1.0, p.ui_border))
                            .corner_radius(16)
                            .inner_margin(egui::Margin::symmetric(14, 6))
                            .show(ui, |ui| {
                                ui.add(
                                    egui::Label::new(
                                        RichText::new(msg).size(12.0).color(p.ui_text),
                                    )
                                    .wrap_mode(egui::TextWrapMode::Extend),
                                );
                            });
                    });
                ctx.request_repaint_after(Duration::from_millis(250));
            } else {
                self.toast = None;
            }
        }

        self.draw_sidebar_overlay(ctx);
        self.draw_modals(ctx);
        if !self.chrome_allows_focus(ctx) {
            if let Some(fid) = ctx.memory(|m| m.focused()) {
                ctx.memory_mut(|m| m.surrender_focus(fid));
            }
        }
        if self.active_session_id.is_some() && self.events_connected {
            ctx.request_repaint_after(Duration::from_millis(500));
        }
    }

    fn on_exit(&mut self, _gl: Option<&eframe::glow::Context>) {
        self.clipboard.shutdown();
        self.client.shutdown_all();
    }
}

fn key_digit(key: Key) -> Option<u32> {
    match key {
        Key::Num1 => Some(1),
        Key::Num2 => Some(2),
        Key::Num3 => Some(3),
        Key::Num4 => Some(4),
        Key::Num5 => Some(5),
        Key::Num6 => Some(6),
        Key::Num7 => Some(7),
        Key::Num8 => Some(8),
        Key::Num9 => Some(9),
        _ => None,
    }
}

fn sidebar_button_row(
    ui: &mut egui::Ui,
    height: f32,
    left: egui::Button<'_>,
    right: egui::Button<'_>,
) -> (egui::Response, egui::Response) {
    ui.allocate_ui_with_layout(
        egui::vec2(ui.available_width(), height),
        Layout::left_to_right(Align::Center),
        |ui| {
            let half = ((ui.available_width() - ui.spacing().item_spacing.x) / 2.0).max(0.0);
            let left = ui.add_sized([half, height], left.truncate());
            let right = ui.add_sized([ui.available_width(), height], right.truncate());
            (left, right)
        },
    )
    .inner
}

fn chrome_button(ui: &mut egui::Ui, text: impl Into<egui::WidgetText>) -> egui::Response {
    ui.add(egui::Button::new(text).sense(egui::Sense::CLICK))
}

fn chrome_small_button(ui: &mut egui::Ui, text: impl Into<egui::WidgetText>) -> egui::Response {
    ui.add(egui::Button::new(text).small().sense(egui::Sense::CLICK))
}

fn chrome_toggle(
    ui: &mut egui::Ui,
    selected: bool,
    text: impl Into<egui::WidgetText>,
) -> egui::Response {
    ui.add(
        egui::Button::new(text)
            .selected(selected)
            .frame(selected)
            .sense(egui::Sense::CLICK),
    )
}
