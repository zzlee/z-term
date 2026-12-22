use crate::themes::{find_theme, resolve_color, ThemePalette};
use alacritty_terminal::event::{Event, EventListener};
use alacritty_terminal::grid::{Dimensions, Scroll};
use alacritty_terminal::index::{Column, Line, Point, Side};
use alacritty_terminal::selection::{Selection, SelectionType};
use alacritty_terminal::term::cell::Flags;
use alacritty_terminal::term::{self, Config as TermConfig, Term, TermMode};
use alacritty_terminal::vte::ansi::{Handler, Processor, Rgb};
use parking_lot::Mutex;
use regex::{Regex, RegexBuilder};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Instant;
use tokio::sync::mpsc;

use crate::protocol::TermServerMsg;

#[derive(Debug, Clone, Copy)]
pub struct TerminalSize {
    pub cols: usize,
    pub rows: usize,
}

impl Dimensions for TerminalSize {
    fn total_lines(&self) -> usize {
        self.rows
    }

    fn screen_lines(&self) -> usize {
        self.rows
    }

    fn columns(&self) -> usize {
        self.cols
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SearchMatch {
    pub line: Line,
    pub start_col: usize,
    pub end_col: usize,
}

struct ProxyShared {
    replaying: AtomicBool,
    pty_tx: Mutex<Option<mpsc::UnboundedSender<String>>>,
    title: Mutex<String>,
    last_bell: Mutex<Option<Instant>>,
    pending_clipboard_copy: Mutex<Option<String>>,
    palette: Mutex<&'static ThemePalette>,
    wakeup: Arc<dyn Fn() + Send + Sync>,
}

#[derive(Clone)]
pub struct TermEventProxy {
    shared: Arc<ProxyShared>,
}

impl EventListener for TermEventProxy {
    fn send_event(&self, event: Event) {
        match event {
            Event::PtyWrite(text) => {
                if !self.shared.replaying.load(Ordering::Acquire) {
                    if let Some(tx) = self.shared.pty_tx.lock().as_ref() {
                        let _ = tx.send(text);
                    }
                }
            }
            Event::ColorRequest(index, formatter) => {
                if !self.shared.replaying.load(Ordering::Acquire) {
                    let palette = *self.shared.palette.lock();
                    let c = match index {
                        256 => palette.term_fg,
                        257 => palette.term_bg,
                        258 => palette.cursor,
                        0..=15 => palette.ansi[index],
                        _ => resolve_color(
                            alacritty_terminal::vte::ansi::Color::Indexed(index as u8),
                            palette,
                            false,
                        ),
                    };
                    let reply = formatter(Rgb {
                        r: c.r(),
                        g: c.g(),
                        b: c.b(),
                    });
                    if let Some(tx) = self.shared.pty_tx.lock().as_ref() {
                        let _ = tx.send(reply);
                    }
                }
            }
            Event::Title(title) => {
                *self.shared.title.lock() = title;
                (self.shared.wakeup)();
            }
            Event::ResetTitle => {
                self.shared.title.lock().clear();
                (self.shared.wakeup)();
            }
            Event::Bell => {
                *self.shared.last_bell.lock() = Some(Instant::now());
                (self.shared.wakeup)();
            }
            Event::ClipboardStore(_, text) => {
                if !self.shared.replaying.load(Ordering::Acquire) && !text.is_empty() {
                    *self.shared.pending_clipboard_copy.lock() = Some(text);
                    (self.shared.wakeup)();
                }
            }
            Event::Wakeup => {
                (self.shared.wakeup)();
            }
            _ => {}
        }
    }
}

pub struct TerminalInner {
    pub term: Term<TermEventProxy>,
    processor: Processor,
    pub last_seq: u64,
    pub initialized: bool,
}

#[derive(Clone)]
pub struct TerminalEngine {
    inner: Arc<Mutex<TerminalInner>>,
    shared: Arc<ProxyShared>,
}

fn slice_utf16_from(text: &str, utf16_offset: u64) -> &str {
    if utf16_offset == 0 {
        return text;
    }
    let mut seen = 0u64;
    for (byte_idx, ch) in text.char_indices() {
        if seen >= utf16_offset {
            return &text[byte_idx..];
        }
        seen += ch.len_utf16() as u64;
    }
    ""
}

fn parse_trailing_csi(bytes: &[u8], end: usize) -> Option<(usize, u8, &[u8])> {
    if end < 3 {
        return None;
    }
    let final_byte = bytes[end - 1];
    if !(0x40..=0x7e).contains(&final_byte) {
        return None;
    }
    let mut i = end - 1;
    while i > 0 && (0x20..=0x2f).contains(&bytes[i - 1]) {
        i -= 1;
    }
    let params_end = i;
    while i > 0 && (0x30..=0x3f).contains(&bytes[i - 1]) {
        i -= 1;
    }
    if i >= 2 && bytes[i - 2] == 0x1b && bytes[i - 1] == b'[' {
        Some((i - 2, final_byte, &bytes[i..params_end]))
    } else {
        None
    }
}

/// Compensate for an upstream `@xterm/addon-serialize` bug where filling the bottom-right cell
/// sets `lastCursorCol = cols` instead of `cols - 1`, emitting a `CSI <dx> D` sequence that is
/// 1 column too large.
fn advance_snapshot_with_cursor_fix(
    term: &mut Term<TermEventProxy>,
    processor: &mut Processor,
    data: &str,
) {
    let bytes = data.as_bytes();
    let mut pos = bytes.len();
    while let Some((start, final_b, _)) = parse_trailing_csi(bytes, pos) {
        match final_b {
            b'G' | b'H' => {
                processor.advance(term, bytes);
                return;
            }
            b'm' | b'h' | b'l' => {
                pos = start;
            }
            _ => break,
        }
    }
    let cub_end = pos;
    let Some((cub_start, b'D', cub_params)) = parse_trailing_csi(bytes, cub_end) else {
        processor.advance(term, bytes);
        return;
    };
    let dx = if cub_params.is_empty() {
        1usize
    } else {
        let Ok(s) = std::str::from_utf8(cub_params) else {
            processor.advance(term, bytes);
            return;
        };
        let Ok(n) = s.parse::<usize>() else {
            processor.advance(term, bytes);
            return;
        };
        if n == 0 {
            processor.advance(term, bytes);
            return;
        }
        n
    };
    let vert_move = parse_trailing_csi(bytes, cub_start)
        .filter(|(_, fb, _)| *fb == b'A' || *fb == b'B');
    let split_pos = vert_move.map_or(cub_start, |(vs, _, _)| vs);

    processor.advance(term, &bytes[..split_pos]);
    if term.grid().cursor.input_needs_wrap {
        if let Some((vs, _, _)) = vert_move {
            processor.advance(term, &bytes[vs..cub_start]);
        }
        if dx > 1 {
            let fix = format!("\x1b[{}D", dx - 1);
            processor.advance(term, fix.as_bytes());
        }
        processor.advance(term, &bytes[cub_end..]);
    } else {
        processor.advance(term, &bytes[split_pos..]);
    }
}

fn sanitize_visible_wide_chars(term: &mut Term<TermEventProxy>) {
    let screen_lines = term.screen_lines();
    let cols = term.columns();
    if cols == 0 {
        return;
    }
    let grid = term.grid_mut();
    for row in 0..screen_lines {
        let line = Line(row as i32);
        for col in 0..cols {
            let orphaned_wide = grid[line][Column(col)].flags.contains(Flags::WIDE_CHAR)
                && (col + 1 >= cols
                    || !grid[line][Column(col + 1)]
                        .flags
                        .contains(Flags::WIDE_CHAR_SPACER));
            if orphaned_wide {
                grid[line][Column(col)].clear_wide();
            }
        }
        for col in 0..cols {
            let orphaned_spacer = grid[line][Column(col)]
                .flags
                .contains(Flags::WIDE_CHAR_SPACER)
                && (col == 0
                    || !grid[line][Column(col - 1)]
                        .flags
                        .contains(Flags::WIDE_CHAR));
            if orphaned_spacer {
                let cell = &mut grid[line][Column(col)];
                cell.flags.remove(Flags::WIDE_CHAR_SPACER);
                cell.c = ' ';
            }
        }
    }
}

impl TerminalEngine {
    pub fn new(
        cols: usize,
        rows: usize,
        scrollback: usize,
        theme_key: &str,
        wakeup: Arc<dyn Fn() + Send + Sync>,
    ) -> Self {
        let shared = Arc::new(ProxyShared {
            replaying: AtomicBool::new(false),
            pty_tx: Mutex::new(None),
            title: Mutex::new(String::new()),
            last_bell: Mutex::new(None),
            pending_clipboard_copy: Mutex::new(None),
            palette: Mutex::new(find_theme(theme_key)),
            wakeup,
        });
        let proxy = TermEventProxy {
            shared: Arc::clone(&shared),
        };
        let cfg = TermConfig {
            scrolling_history: scrollback,
            ..TermConfig::default()
        };
        let dims = TerminalSize {
            cols: cols.max(2),
            rows: rows.max(1),
        };
        let term = Term::new(cfg, &dims, proxy);
        let inner = TerminalInner {
            term,
            processor: Processor::new(),
            last_seq: 0,
            initialized: false,
        };
        Self {
            inner: Arc::new(Mutex::new(inner)),
            shared,
        }
    }

    pub fn set_pty_sender(&self, tx: Option<mpsc::UnboundedSender<String>>) {
        *self.shared.pty_tx.lock() = tx;
    }

    pub fn take_pending_clipboard_copy(&self) -> Option<String> {
        self.shared.pending_clipboard_copy.lock().take()
    }

    pub fn set_theme(&self, theme_key: &str) {
        *self.shared.palette.lock() = find_theme(theme_key);
    }

    pub fn title(&self) -> String {
        self.shared.title.lock().clone()
    }

    pub fn recent_bell(&self) -> Option<Instant> {
        *self.shared.last_bell.lock()
    }

    pub fn last_seq(&self) -> Option<u64> {
        let inner = self.inner.lock();
        inner.initialized.then_some(inner.last_seq)
    }

    pub fn is_initialized(&self) -> bool {
        self.inner.lock().initialized
    }

    pub fn lock(&self) -> parking_lot::MutexGuard<'_, TerminalInner> {
        self.inner.lock()
    }

    pub fn mode(&self) -> TermMode {
        *self.inner.lock().term.mode()
    }

    pub fn dims(&self) -> (u16, u16) {
        let inner = self.inner.lock();
        (
            inner.term.columns() as u16,
            inner.term.screen_lines() as u16,
        )
    }

    pub fn resize(&self, cols: u16, rows: u16) -> bool {
        let cols = (cols as usize).clamp(2, 500);
        let rows = (rows as usize).clamp(1, 200);
        let mut inner = self.inner.lock();
        if inner.term.columns() == cols && inner.term.screen_lines() == rows {
            return false;
        }
        inner.term.resize(TerminalSize { cols, rows });
        sanitize_visible_wide_chars(&mut inner.term);
        true
    }

    pub fn apply_server_msg(&self, msg: &TermServerMsg) {
        match msg {
            TermServerMsg::Init {
                session,
                snapshot,
                scrollback,
                scrollback_prefix,
                seq,
                scrollback_start_seq,
            } => {
                let inner = &mut *self.inner.lock();
                let has_seq = seq.zip(*scrollback_start_seq);
                let needs_reset = *snapshot
                    || !inner.initialized
                    || has_seq.is_none()
                    || has_seq.is_some_and(|(s, start)| inner.last_seq < start || inner.last_seq > s);

                if needs_reset {
                    if !scrollback.is_empty() || inner.initialized {
                        self.shared.replaying.store(true, Ordering::Release);
                        let orig_dims = (inner.term.columns(), inner.term.screen_lines());
                        let snap_dims = (*snapshot && session.cols >= 2 && session.rows >= 1)
                            .then_some((session.cols as usize, session.rows as usize));
                        inner.term.reset_state();
                        inner.processor = Processor::new();
                        if let Some((scols, srows)) = snap_dims {
                            if orig_dims != (scols, srows) {
                                inner.term.resize(TerminalSize {
                                    cols: scols,
                                    rows: srows,
                                });
                            }
                        }
                        if let Some(prefix) = scrollback_prefix.as_deref() {
                            if !prefix.is_empty() {
                                inner.processor.advance(&mut inner.term, prefix.as_bytes());
                            }
                        }
                        if !scrollback.is_empty() {
                            if *snapshot {
                                advance_snapshot_with_cursor_fix(
                                    &mut inner.term,
                                    &mut inner.processor,
                                    scrollback,
                                );
                            } else {
                                inner.processor.advance(&mut inner.term, scrollback.as_bytes());
                            }
                        }
                        self.shared.replaying.store(false, Ordering::Release);
                        sanitize_visible_wide_chars(&mut inner.term);
                        if snap_dims.is_some_and(|d| d != orig_dims)
                            && orig_dims.0 >= 2
                            && orig_dims.1 >= 1
                        {
                            inner.term.resize(TerminalSize {
                                cols: orig_dims.0,
                                rows: orig_dims.1,
                            });
                            sanitize_visible_wide_chars(&mut inner.term);
                        }
                    }
                    inner.last_seq = seq.unwrap_or_else(|| scrollback.encode_utf16().count() as u64);
                } else if let Some((s, start)) = has_seq {
                    if inner.last_seq < s {
                        let tail = slice_utf16_from(scrollback, inner.last_seq - start);
                        if !tail.is_empty() {
                            self.shared.replaying.store(true, Ordering::Release);
                            inner.processor.advance(&mut inner.term, tail.as_bytes());
                            self.shared.replaying.store(false, Ordering::Release);
                            sanitize_visible_wide_chars(&mut inner.term);
                        }
                    }
                    inner.last_seq = s;
                }
                inner.initialized = true;
            }
            TermServerMsg::Output { data, seq } => {
                let inner = &mut *self.inner.lock();
                inner.processor.advance(&mut inner.term, data.as_bytes());
                sanitize_visible_wide_chars(&mut inner.term);
                inner.last_seq =
                    seq.unwrap_or_else(|| inner.last_seq + data.encode_utf16().count() as u64);
            }
            _ => {}
        }
        (self.shared.wakeup)();
    }

    pub fn feed_raw_bytes(&self, bytes: &[u8]) {
        let inner = &mut *self.inner.lock();
        inner.processor.advance(&mut inner.term, bytes);
        sanitize_visible_wide_chars(&mut inner.term);
    }

    pub fn scroll_lines(&self, lines: i32) {
        let mut inner = self.inner.lock();
        inner.term.scroll_display(Scroll::Delta(lines));
    }

    pub fn scroll_pages(&self, pages: i32) {
        let mut inner = self.inner.lock();
        let step = (inner.term.screen_lines() as i32).saturating_sub(1).max(1) * pages;
        inner.term.scroll_display(Scroll::Delta(step));
    }

    pub fn scroll_to_top(&self) {
        self.inner.lock().term.scroll_display(Scroll::Top);
    }

    pub fn scroll_to_bottom(&self) {
        self.inner.lock().term.scroll_display(Scroll::Bottom);
    }

    pub fn scroll_to_line(&self, target: Line) {
        let mut inner = self.inner.lock();
        let screen_lines = inner.term.screen_lines() as i32;
        let history = inner.term.grid().history_size() as i32;
        let desired_top = (target.0 - screen_lines / 3).clamp(-history, 0);
        let desired_offset = (-desired_top) as usize;
        let current_offset = inner.term.grid().display_offset();
        let delta = desired_offset as i32 - current_offset as i32;
        if delta != 0 {
            inner.term.scroll_display(Scroll::Delta(delta));
        }
    }

    pub fn start_selection(&self, col: usize, row: usize, side: Side, ty: SelectionType) {
        let mut inner = self.inner.lock();
        let point = term::viewport_to_point(
            inner.term.grid().display_offset(),
            Point::new(row, Column(col)),
        );
        inner.term.selection = Some(Selection::new(ty, point, side));
    }

    pub fn update_selection(&self, col: usize, row: usize, side: Side) {
        let mut inner = self.inner.lock();
        let point = term::viewport_to_point(
            inner.term.grid().display_offset(),
            Point::new(row, Column(col)),
        );
        if let Some(sel) = inner.term.selection.as_mut() {
            sel.update(point, side);
        }
    }

    pub fn clear_selection(&self) {
        self.inner.lock().term.selection = None;
    }

    pub fn has_selection(&self) -> bool {
        self.inner
            .lock()
            .term
            .selection
            .as_ref()
            .is_some_and(|s| !s.is_empty())
    }

    pub fn selection_to_string(&self) -> Option<String> {
        self.inner.lock().term.selection_to_string()
    }

    pub fn select_all(&self) {
        let mut inner = self.inner.lock();
        let history = inner.term.grid().history_size() as i32;
        let last_line = (inner.term.screen_lines() as i32) - 1;
        let last_col = inner.term.columns().saturating_sub(1);
        let mut sel = Selection::new(
            SelectionType::Simple,
            Point::new(Line(-history), Column(0)),
            Side::Left,
        );
        sel.update(Point::new(Line(last_line), Column(last_col)), Side::Right);
        inner.term.selection = Some(sel);
    }

    pub fn search(&self, query: &str, case_sensitive: bool, use_regex: bool) -> Vec<SearchMatch> {
        if query.is_empty() {
            return Vec::new();
        }
        let re = if use_regex {
            RegexBuilder::new(query)
                .case_insensitive(!case_sensitive)
                .build()
        } else {
            RegexBuilder::new(&regex::escape(query))
                .case_insensitive(!case_sensitive)
                .build()
        };
        let Ok(re) = re else {
            return Vec::new();
        };

        let inner = self.inner.lock();
        let grid = inner.term.grid();
        let cols = inner.term.columns();
        let history = grid.history_size() as i32;
        let screen_lines = inner.term.screen_lines() as i32;
        let mut matches = Vec::new();

        for line_idx in -history..screen_lines {
            let line = Line(line_idx);
            let row = &grid[line];
            let mut text = String::new();
            let mut byte_to_col: Vec<(usize, usize)> = Vec::new();

            for col_idx in 0..cols {
                let cell = &row[Column(col_idx)];
                if cell.flags.contains(Flags::WIDE_CHAR_SPACER)
                    || cell.flags.contains(Flags::LEADING_WIDE_CHAR_SPACER)
                {
                    continue;
                }
                let start_byte = text.len();
                text.push(cell.c);
                if let Some(zw) = cell.zerowidth() {
                    for &c in zw {
                        text.push(c);
                    }
                }
                byte_to_col.push((start_byte, col_idx));
            }

            let trimmed = text.trim_end_matches(' ');
            if trimmed.is_empty() {
                continue;
            }
            for m in re.find_iter(trimmed) {
                let start_idx = byte_to_col
                    .partition_point(|&(b, _)| b < m.start())
                    .min(byte_to_col.len().saturating_sub(1));
                let end_idx = byte_to_col
                    .partition_point(|&(b, _)| b < m.end());
                let start_col = byte_to_col[start_idx].1;
                let end_col = if end_idx < byte_to_col.len() {
                    byte_to_col[end_idx].1
                } else {
                    cols
                };
                if end_col > start_col {
                    matches.push(SearchMatch {
                        line,
                        start_col,
                        end_col,
                    });
                }
            }
        }
        matches
    }

    pub fn line_text(&self, line: Line) -> String {
        let inner = self.inner.lock();
        let grid = inner.term.grid();
        let cols = inner.term.columns();
        let row = &grid[line];
        let mut out = String::new();
        for c in 0..cols {
            let cell = &row[Column(c)];
            if cell.flags.contains(Flags::WIDE_CHAR_SPACER) {
                continue;
            }
            out.push(cell.c);
        }
        out.trim_end().to_string()
    }

    pub fn viewport_url_at(&self, vp_row: usize, target_col: usize) -> Option<(usize, usize, String)> {
        let inner = self.inner.lock();
        let grid = inner.term.grid();
        let cols = inner.term.columns();
        let disp_off = grid.display_offset() as i32;
        let line_idx = vp_row as i32 - disp_off;
        if line_idx < -(grid.history_size() as i32) || line_idx >= inner.term.screen_lines() as i32 {
            return None;
        }
        let row = &grid[Line(line_idx)];
        let mut text = String::new();
        let mut byte_to_col: Vec<(usize, usize)> = Vec::new();
        for c in 0..cols {
            let cell = &row[Column(c)];
            if cell.flags.contains(Flags::WIDE_CHAR_SPACER)
                || cell.flags.contains(Flags::LEADING_WIDE_CHAR_SPACER)
            {
                continue;
            }
            let b = text.len();
            text.push(cell.c);
            byte_to_col.push((b, c));
        }

        static URL_RE: OnceLock<Regex> = OnceLock::new();
        let re = URL_RE
            .get_or_init(|| Regex::new(r#"https?://[^\s<>'"`()\[\]{}]+"#).expect("valid url regex"));
        let trimmed = text.trim_end_matches(' ');
        for m in re.find_iter(trimmed) {
            let raw = m.as_str().trim_end_matches(['.', ',', ';', ':', '!', '?']);
            if raw.is_empty() {
                continue;
            }
            let start_byte = m.start();
            let end_byte = start_byte + raw.len();
            let start_idx = byte_to_col.partition_point(|&(b, _)| b < start_byte);
            let end_idx = byte_to_col.partition_point(|&(b, _)| b < end_byte);
            if start_idx >= byte_to_col.len() {
                continue;
            }
            let start_col = byte_to_col[start_idx].1;
            let end_col = if end_idx < byte_to_col.len() {
                byte_to_col[end_idx].1
            } else {
                cols
            };
            if target_col >= start_col && target_col < end_col {
                return Some((start_col, end_col, raw.to_string()));
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::SessionInfo;

    fn dummy_session() -> SessionInfo {
        SessionInfo {
            id: "d1".into(),
            index: 1,
            name: "Test".into(),
            shell: "/bin/bash".into(),
            failsafe: false,
            tmux: false,
            persistent: true,
            backend: "z-termd".into(),
            cwd: "/tmp".into(),
            cols: 80,
            rows: 24,
            created_at: String::new(),
            last_activity_at: 0,
            alive: true,
            exit_code: None,
            pid: None,
            process_title: "bash".into(),
            managed: false,
            dispatcher: None,
            review_pending: false,
            review: None,
            osc_title: None,
            custom_name: false,
            client_count: 1,
        }
    }

    #[test]
    fn suppresses_pty_query_replies_during_init_replay_only() {
        let engine = TerminalEngine::new(80, 24, 1000, "termux", Arc::new(|| {}));
        let (tx, mut rx) = mpsc::unbounded_channel();
        engine.set_pty_sender(Some(tx));

        engine.apply_server_msg(&TermServerMsg::Init {
            session: dummy_session(),
            snapshot: false,
            scrollback: "\x1b[c\x1b[6n\x1b]10;?\x07hello".into(),
            scrollback_prefix: None,
            seq: Some(20),
            scrollback_start_seq: Some(0),
        });
        assert!(rx.try_recv().is_err(), "replay queries must not echo back");
        assert_eq!(engine.line_text(Line(0)), "hello");

        engine.apply_server_msg(&TermServerMsg::Output {
            data: "\x1b[c".into(),
            seq: Some(23),
        });
        let reply = rx.try_recv().expect("live query must emit reply");
        assert!(reply.starts_with("\x1b[?"));
    }

    #[test]
    fn handles_utf16_delta_and_search() {
        let engine = TerminalEngine::new(80, 24, 1000, "termux", Arc::new(|| {}));
        engine.apply_server_msg(&TermServerMsg::Init {
            session: dummy_session(),
            snapshot: false,
            scrollback: "😀abc".into(),
            scrollback_prefix: None,
            seq: Some(5),
            scrollback_start_seq: Some(0),
        });
        // Reconnect with full buffer covering seen + new
        engine.apply_server_msg(&TermServerMsg::Init {
            session: dummy_session(),
            snapshot: false,
            scrollback: "😀abc\r\nFIND_ME".into(),
            scrollback_prefix: None,
            seq: Some(14),
            scrollback_start_seq: Some(0),
        });
        assert_eq!(engine.line_text(Line(0)), "😀abc");
        assert_eq!(engine.line_text(Line(1)), "FIND_ME");

        let hits = engine.search("find_me", false, false);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].line, Line(1));
        assert_eq!(hits[0].start_col, 0);
        assert_eq!(hits[0].end_col, 7);
    }

    #[test]
    fn detects_url_at_column_with_cjk_prefix() {
        let engine = TerminalEngine::new(80, 24, 1000, "termux", Arc::new(|| {}));
        engine.feed_raw_bytes("中文 https://example.com/path?a=1.".as_bytes());
        // "中文 " takes 5 columns (0..4 + space 4..5), URL starts at col 5
        let hit = engine.viewport_url_at(0, 10).expect("url hit");
        assert_eq!(hit.0, 5);
        assert_eq!(hit.2, "https://example.com/path?a=1");
        assert!(engine.viewport_url_at(0, 1).is_none());
    }

    #[test]
    fn queues_osc52_clipboard_copy_on_live_output_not_replay() {
        let engine = TerminalEngine::new(80, 24, 1000, "termux", Arc::new(|| {}));
        engine.apply_server_msg(&TermServerMsg::Init {
            session: dummy_session(),
            snapshot: false,
            scrollback: "\x1b]52;c;cmVwbGF5\x07".into(),
            scrollback_prefix: None,
            seq: Some(16),
            scrollback_start_seq: Some(0),
        });
        assert!(
            engine.take_pending_clipboard_copy().is_none(),
            "replay OSC 52 must be suppressed"
        );

        engine.apply_server_msg(&TermServerMsg::Output {
            data: "\x1b]52;c;aGVsbG8=\x07".into(),
            seq: Some(32),
        });
        assert_eq!(engine.take_pending_clipboard_copy().as_deref(), Some("hello"));
        assert!(engine.take_pending_clipboard_copy().is_none());
    }

    #[test]
    fn preserves_cursor_point_when_tui_hides_hardware_cursor() {
        let engine = TerminalEngine::new(80, 24, 1000, "termux", Arc::new(|| {}));
        engine.feed_raw_bytes(b"\x1b[5;10H\x1b[?25l");
        let inner = engine.lock();
        let content = inner.term.renderable_content();
        assert_eq!(
            content.cursor.shape,
            alacritty_terminal::vte::ansi::CursorShape::Hidden
        );
        assert_eq!(content.cursor.point.line, Line(4));
        assert_eq!(content.cursor.point.column, Column(9));
    }

    #[test]
    fn clears_orphaned_wide_char_after_erase_line_on_spacer() {
        let engine = TerminalEngine::new(40, 5, 100, "termux", Arc::new(|| {}));
        // '>' at col 0, '測' at col 1..2 (spacer at col 2), move to col 2 (1-based 3G),
        // erase to end of line (\x1b[K), then write '測' at col 2..3.
        engine.feed_raw_bytes(">測\x1b[3G\x1b[K測".as_bytes());
        let inner = engine.lock();
        let row = &inner.term.grid()[Line(0)];
        assert_eq!(row[Column(0)].c, '>');
        assert_eq!(row[Column(1)].c, ' ');
        assert!(!row[Column(1)].flags.contains(Flags::WIDE_CHAR));
        assert_eq!(row[Column(2)].c, '測');
        assert!(row[Column(2)].flags.contains(Flags::WIDE_CHAR));
        assert!(row[Column(3)].flags.contains(Flags::WIDE_CHAR_SPACER));
    }

    #[test]
    fn clears_orphaned_wide_char_and_spacer_after_erase_and_shift_csi() {
        fn assert_row_consistent(engine: &TerminalEngine) {
            let inner = engine.lock();
            let cols = inner.term.columns();
            let row = &inner.term.grid()[Line(0)];
            for c in 0..cols {
                let flags = row[Column(c)].flags;
                if flags.contains(Flags::WIDE_CHAR) {
                    assert!(
                        c + 1 < cols && row[Column(c + 1)].flags.contains(Flags::WIDE_CHAR_SPACER),
                        "WIDE_CHAR at col {c} missing spacer"
                    );
                }
                if flags.contains(Flags::WIDE_CHAR_SPACER) {
                    assert!(
                        c > 0 && row[Column(c - 1)].flags.contains(Flags::WIDE_CHAR),
                        "WIDE_CHAR_SPACER at col {c} missing leading WIDE_CHAR"
                    );
                }
            }
        }

        // CSI X (erase char on spacer column 2)
        let e1 = TerminalEngine::new(20, 4, 100, "termux", Arc::new(|| {}));
        e1.feed_raw_bytes("a測\x1b[3G\x1b[1X".as_bytes());
        assert_row_consistent(&e1);

        // CSI 1K (erase left ending on leading half of wide char)
        let e2 = TerminalEngine::new(20, 4, 100, "termux", Arc::new(|| {}));
        e2.feed_raw_bytes("a測b\x1b[2G\x1b[1K".as_bytes());
        assert_row_consistent(&e2);

        // CSI 1P (delete char slicing leading half of wide char)
        let e3 = TerminalEngine::new(20, 4, 100, "termux", Arc::new(|| {}));
        e3.feed_raw_bytes("a測b\x1b[2G\x1b[1P".as_bytes());
        assert_row_consistent(&e3);

        // CSI 1@ (insert blank inside spacer column of wide char)
        let e4 = TerminalEngine::new(20, 4, 100, "termux", Arc::new(|| {}));
        e4.feed_raw_bytes("a測b\x1b[3G\x1b[1@".as_bytes());
        assert_row_consistent(&e4);
    }

    #[test]
    fn fixes_serialize_addon_off_by_one_cursor_after_full_width_bottom_row() {
        let engine = TerminalEngine::new(20, 4, 100, "termux", Arc::new(|| {}));
        let mut sess = dummy_session();
        sess.cols = 20;
        sess.rows = 4;
        // Replicates SerializeAddon output when row 2 fills col 19 (wrap pending) and emits CUB(18) instead of 17.
        engine.apply_server_msg(&TermServerMsg::Init {
            session: sess,
            snapshot: true,
            scrollback: "> \r\n--------------------\r\nabcde          12345\x1b[2A\x1b[18D\x1b[0m\x1b[?2004h".into(),
            scrollback_prefix: None,
            seq: Some(100),
            scrollback_start_seq: Some(100),
        });
        let inner = engine.lock();
        let pt = inner.term.renderable_content().cursor.point;
        assert_eq!(pt.line, Line(0));
        assert_eq!(pt.column, Column(2));
    }

    #[test]
    fn does_not_shift_cursor_when_last_line_not_full_width_or_cha_present() {
        let mut sess = dummy_session();
        sess.cols = 20;
        sess.rows = 4;

        // Non-full-width last line (ends at col 18): CUB(17) stays unchanged -> col 2.
        let e1 = TerminalEngine::new(20, 4, 100, "termux", Arc::new(|| {}));
        e1.apply_server_msg(&TermServerMsg::Init {
            session: sess.clone(),
            snapshot: true,
            scrollback: "> \r\n--------------------\r\nabcde          1234\x1b[2A\x1b[17D\x1b[0m".into(),
            scrollback_prefix: None,
            seq: Some(100),
            scrollback_start_seq: Some(100),
        });
        assert_eq!(
            e1.lock().term.renderable_content().cursor.point.column,
            Column(2)
        );

        // Full-width last line when server already appended CHA (\x1b[3G): do not double-shift.
        let e2 = TerminalEngine::new(20, 4, 100, "termux", Arc::new(|| {}));
        e2.apply_server_msg(&TermServerMsg::Init {
            session: sess,
            snapshot: true,
            scrollback: "> \r\n--------------------\r\nabcde          12345\x1b[2A\x1b[18D\x1b[0m\x1b[3G\x1b[?2004h".into(),
            scrollback_prefix: None,
            seq: Some(100),
            scrollback_start_seq: Some(100),
        });
        assert_eq!(
            e2.lock().term.renderable_content().cursor.point.column,
            Column(2)
        );
    }

    #[test]
    fn applies_json_delta_init_with_camel_case_scrollback_start_seq() {
        let engine = TerminalEngine::new(80, 24, 100, "termux", Arc::new(|| {}));
        let mut sess = dummy_session();
        sess.cols = 80;
        sess.rows = 24;
        engine.apply_server_msg(&TermServerMsg::Init {
            session: sess,
            snapshot: true,
            scrollback: "hello".into(),
            scrollback_prefix: None,
            seq: Some(5),
            scrollback_start_seq: Some(0),
        });
        assert_eq!(engine.line_text(Line(0)), "hello");

        let delta_json = r#"{
            "type": "init",
            "snapshot": false,
            "scrollback": " world",
            "seq": 11,
            "scrollbackStartSeq": 5,
            "session": { "id": "s1", "index": 1, "name": "Session 1", "alive": true, "cols": 80, "rows": 24 }
        }"#;
        let msg: TermServerMsg = serde_json::from_str(delta_json).expect("deserialize delta init");
        engine.apply_server_msg(&msg);

        assert_eq!(engine.line_text(Line(0)), "hello world");
        assert_eq!(engine.last_seq(), Some(11));
    }
}
