use crate::config::CursorShape as GuiCursorShape;
use crate::i18n::Strings;
use crate::input::{encode_key, encode_mouse, encode_paste, MouseAction};
use crate::terminal::{SearchMatch, TerminalEngine};
use crate::themes::{resolve_color, ThemePalette};
use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::index::{Column, Side};
use alacritty_terminal::selection::SelectionType;
use alacritty_terminal::term::cell::Flags;
use alacritty_terminal::term::TermMode;
use alacritty_terminal::vte::ansi::CursorShape as AlacrittyCursorShape;
use eframe::egui::{
    self, Align2, Color32, CornerRadius, CursorIcon, FontFamily, FontId, Key, Modifiers, Painter,
    PointerButton, Pos2, Rect, Sense, Stroke, StrokeKind, Vec2,
};
use std::process::Command;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContextAction {
    Copy,
    Paste,
    UploadFiles,
    SelectAll,
    ClearSelection,
    Search,
}

#[derive(Default)]
pub struct RendererState {
    last_click_time: Option<Instant>,
    last_click_pos: Option<(usize, usize)>,
    click_streak: u8,
    selecting: bool,
    last_mouse_cell: Option<(usize, usize)>,
    pressed_button: Option<PointerButton>,
    scroll_accum_y: f32,
    dragging_scrollbar: bool,
}

pub struct RenderOutput {
    pub dims: (u16, u16),
    pub cursor_rect: Option<Rect>,
    pub wants_paste: bool,
    pub copy_selection: bool,
    pub scroll_to_bottom_clicked: bool,
    pub opened_url: Option<String>,
    pub context_action: Option<ContextAction>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct BgSpan {
    start_col: usize,
    end_col: usize,
    color: Color32,
}

pub fn render_terminal(
    ui: &mut egui::Ui,
    engine: &TerminalEngine,
    palette: &ThemePalette,
    font_size: f32,
    cursor_shape: GuiCursorShape,
    cursor_blink: bool,
    bell_visual: bool,
    copy_on_select: bool,
    mouse_mode: bool,
    has_focus: bool,
    modal_open: bool,
    search_matches: &[SearchMatch],
    active_match_idx: Option<usize>,
    ime_preedit: &str,
    strings: &Strings,
    state: &mut RendererState,
    send_pty: &mut impl FnMut(String),
) -> RenderOutput {
    let available = ui.available_rect_before_wrap();
    let (resp, painter) = ui.allocate_painter(available.size(), Sense::CLICK | Sense::DRAG);
    let rect = resp.rect;

    painter.rect_filled(rect, 0.0, palette.term_bg);

    let font_id = FontId::monospace(font_size);
    let bold_font_id = FontId::new(font_size, FontFamily::Name("mono-bold".into()));
    let (cell_w, cell_h, uniform_mono) = ui.fonts(|f| {
        let galley = f.layout_no_wrap("MMMMMMMMMM".to_string(), font_id.clone(), Color32::WHITE);
        let w = (galley.size().x / 10.0).max(4.0);
        let wm = f.glyph_width(&font_id, 'M');
        let wi = f.glyph_width(&font_id, 'i');
        let h = f.row_height(&font_id).ceil().max(8.0);
        (w, h, (wm - wi).abs() < 0.25)
    });

    let pad_left = 8.0;
    let pad_top = 4.0;
    let scrollbar_w = 10.0;
    let pad_bottom = 4.0;

    let usable_w = (rect.width() - pad_left - scrollbar_w - 4.0).max(cell_w * 2.0);
    let usable_h = (rect.height() - pad_top - pad_bottom).max(cell_h);
    let cols = (usable_w / cell_w).floor().clamp(2.0, 500.0) as usize;
    let rows = (usable_h / cell_h).floor().clamp(1.0, 200.0) as usize;

    let origin = Pos2::new(rect.left() + pad_left, rect.top() + pad_top);
    let grid_rect = Rect::from_min_size(
        origin,
        Vec2::new(cols as f32 * cell_w, rows as f32 * cell_h),
    );

    let mut wants_paste = false;
    let mut copy_selection = false;
    let mut scroll_to_bottom_clicked = false;
    let mut opened_url: Option<String> = None;
    let mut context_action: Option<ContextAction> = None;

    // Collect search highlights for quick per-row lookup
    let active_match = active_match_idx.and_then(|i| search_matches.get(i).copied());

    let mode_snapshot = engine.mode();
    let (display_offset, history_size) = {
        let inner = engine.lock();
        (
            inner.term.grid().display_offset(),
            inner.term.grid().history_size(),
        )
    };

    // Interactive scrollbar rect & handling
    let sb_rect = Rect::from_min_max(
        Pos2::new(rect.right() - scrollbar_w - 2.0, rect.top() + 4.0),
        Pos2::new(rect.right() - 2.0, rect.bottom() - 4.0),
    );

    let pointer_pos = ui.input(|i| i.pointer.hover_pos().or(i.pointer.interact_pos()));
    let mods = ui.input(|i| i.modifiers);
    if modal_open {
        state.selecting = false;
        state.dragging_scrollbar = false;
        state.pressed_button = None;
    }
    let can_interact = !modal_open && !ui.ctx().memory(|m| m.any_popup_open());

    // Handle scrollbar drag
    if history_size > 0 {
        if can_interact && resp.hovered() && resp.drag_started_by(PointerButton::Primary) {
            if let Some(pos) = pointer_pos {
                if sb_rect.expand(4.0).contains(pos) {
                    state.dragging_scrollbar = true;
                }
            }
        }
        if state.dragging_scrollbar {
            if ui.input(|i| i.pointer.primary_down()) {
                if let Some(pos) = pointer_pos {
                    let frac = ((pos.y - sb_rect.top()) / sb_rect.height().max(1.0)).clamp(0.0, 1.0);
                    let target_offset = ((1.0 - frac) * history_size as f32).round() as usize;
                    let delta = target_offset as i32 - display_offset as i32;
                    if delta != 0 {
                        engine.scroll_lines(delta);
                    }
                }
            } else {
                state.dragging_scrollbar = false;
            }
        }
    } else {
        state.dragging_scrollbar = false;
    }

    // Hover cursor & mouse / selection interactions inside grid (blocked when modal/popup is open)
    let in_grid_ptr = pointer_pos
        .filter(|p| can_interact && resp.hovered() && grid_rect.contains(*p) && !state.dragging_scrollbar);
    let mouse_tracking = mouse_mode && mode_snapshot.intersects(TermMode::MOUSE_MODE) && !mods.shift;

    let pos_to_cell = |pos: Pos2| -> (usize, usize, Side) {
        let rx = ((pos.x - grid_rect.left()) / cell_w).max(0.0);
        let ry = ((pos.y - grid_rect.top()) / cell_h).max(0.0);
        let col = (rx.floor() as usize).min(cols.saturating_sub(1));
        let row = (ry.floor() as usize).min(rows.saturating_sub(1));
        let side = if rx.fract() < 0.5 { Side::Left } else { Side::Right };
        (col, row, side)
    };

    let hovered_url = if mods.ctrl {
        in_grid_ptr.and_then(|pos| {
            let (col, row, _) = pos_to_cell(pos);
            engine
                .viewport_url_at(row, col)
                .map(|(sc, ec, u)| (row, sc, ec, u))
        })
    } else {
        None
    };

    if in_grid_ptr.is_some() {
        let icon = if hovered_url.is_some() {
            CursorIcon::PointingHand
        } else if mouse_tracking {
            CursorIcon::Default
        } else {
            CursorIcon::Text
        };
        ui.ctx().set_cursor_icon(icon);
        if ui.input(|i| i.pointer.any_pressed()) {
            if let Some(focused) = ui.ctx().memory(|m| m.focused()) {
                ui.ctx().memory_mut(|m| m.surrender_focus(focused));
            }
        }
    }

    if !state.dragging_scrollbar {
        // Mouse wheel scrolling
        if can_interact && resp.hovered() {
            let scroll_y = ui.input(|i| i.smooth_scroll_delta.y);
            if scroll_y.abs() > 0.1 {
                state.scroll_accum_y += scroll_y;
                let line_step = (cell_h * 1.1).max(12.0);
                let steps = (state.scroll_accum_y / line_step).trunc() as i32;
                if steps != 0 {
                    state.scroll_accum_y -= steps as f32 * line_step;
                    let cell = in_grid_ptr.map(pos_to_cell).unwrap_or((0, 0, Side::Left));
                    if mouse_tracking {
                        let action = if steps > 0 {
                            MouseAction::WheelUp
                        } else {
                            MouseAction::WheelDown
                        };
                        for _ in 0..steps.abs() {
                            if let Some(seq) = encode_mouse(action, cell.0, cell.1, mods, mode_snapshot)
                            {
                                send_pty(seq);
                            }
                        }
                    } else if mode_snapshot.contains(TermMode::ALT_SCREEN)
                        && mode_snapshot.contains(TermMode::ALTERNATE_SCROLL)
                    {
                        let key = if steps > 0 { Key::ArrowUp } else { Key::ArrowDown };
                        if let Some(seq) = encode_key(key, Modifiers::NONE, mode_snapshot) {
                            for _ in 0..steps.abs() {
                                send_pty(seq.clone());
                            }
                        }
                    } else {
                        engine.scroll_lines(steps);
                    }
                }
            }
        }

        // Pointer button press / move / release
        let mut started_selection = false;
        if let Some(pos) = in_grid_ptr {
            let (col, row, side) = pos_to_cell(pos);
            let primary_pressed = ui.input(|i| i.pointer.button_pressed(PointerButton::Primary));
            let middle_pressed = ui.input(|i| i.pointer.button_pressed(PointerButton::Middle));
            let secondary_pressed = ui.input(|i| i.pointer.button_pressed(PointerButton::Secondary));

            if mouse_tracking {
                for (btn, pressed) in [
                    (PointerButton::Primary, primary_pressed),
                    (PointerButton::Middle, middle_pressed),
                    (PointerButton::Secondary, secondary_pressed),
                ] {
                    if pressed {
                        state.pressed_button = Some(btn);
                        state.last_mouse_cell = Some((col, row));
                        if let Some(seq) =
                            encode_mouse(MouseAction::Press(btn), col, row, mods, mode_snapshot)
                        {
                            send_pty(seq);
                        }
                    }
                }
                if state.last_mouse_cell != Some((col, row)) {
                    state.last_mouse_cell = Some((col, row));
                    if let Some(seq) = encode_mouse(
                        MouseAction::Move(state.pressed_button),
                        col,
                        row,
                        mods,
                        mode_snapshot,
                    ) {
                        send_pty(seq);
                    }
                }
            } else {
                if middle_pressed {
                    wants_paste = true;
                }
                if primary_pressed {
                    if let Some((_, _, _, ref url)) = hovered_url {
                        open_external_url(url);
                        opened_url = Some(url.clone());
                    } else {
                        let now = Instant::now();
                        let is_repeat = state
                            .last_click_time
                            .is_some_and(|t| now.duration_since(t) < Duration::from_millis(400))
                            && state.last_click_pos == Some((col, row));
                        state.click_streak = if is_repeat {
                            (state.click_streak % 3) + 1
                        } else {
                            1
                        };
                        state.last_click_time = Some(now);
                        state.last_click_pos = Some((col, row));
                        let sel_ty = match state.click_streak {
                            2 => SelectionType::Semantic,
                            3 => SelectionType::Lines,
                            _ => SelectionType::Simple,
                        };
                        engine.start_selection(col, row, side, sel_ty);
                        state.selecting = true;
                        started_selection = true;
                    }
                }
            }
        }

        // Continue an active drag selection smoothly even near grid edges
        if !mouse_tracking
            && !started_selection
            && !modal_open
            && state.selecting
            && ui.input(|i| i.pointer.primary_down())
        {
            if let Some(pos) = pointer_pos {
                let clamped = grid_rect.clamp(pos);
                let (col, row, side) = pos_to_cell(clamped);
                engine.update_selection(col, row, side);
            }
        }

        if let Some(btn) = state.pressed_button {
            if ui.input(|i| i.pointer.button_released(btn)) {
                let cell = pointer_pos.map(pos_to_cell).unwrap_or((0, 0, Side::Left));
                if let Some(seq) = encode_mouse(
                    MouseAction::Release(btn),
                    cell.0,
                    cell.1,
                    mods,
                    mode_snapshot,
                ) {
                    send_pty(seq);
                }
                state.pressed_button = None;
            }
        }

        if state.selecting && ui.input(|i| i.pointer.button_released(PointerButton::Primary)) {
            state.selecting = false;
            if copy_on_select && engine.has_selection() {
                copy_selection = true;
            }
        }
    }

    // Lock terminal and render cells using batched background & text spans
    let cursor_rect: Option<Rect>;
    {
        let inner = engine.lock();
        let content = inner.term.renderable_content();
        let disp_off = content.display_offset;
        let grid_cols = inner.term.columns();

        let mut row_bg_spans: Vec<Vec<BgSpan>> = vec![Vec::new(); rows];
        let mut row_chars: Vec<Vec<(usize, char, Color32, Flags)>> = vec![Vec::new(); rows];

        for indexed in content.display_iter {
            let line = indexed.point.line;
            let col = indexed.point.column.0;
            let vp_row_i = line.0 + disp_off as i32;
            if vp_row_i < 0 || vp_row_i >= rows as i32 || col >= cols {
                continue;
            }
            let vp_row = vp_row_i as usize;
            let cell = *indexed;

            let is_selected = content
                .selection
                .as_ref()
                .is_some_and(|s| s.contains_cell(&indexed, content.cursor.point, content.cursor.shape));

            let match_hit = search_matches
                .iter()
                .find(|m| m.line == line && col >= m.start_col && col < m.end_col);
            let is_active_match = active_match
                .is_some_and(|m| m.line == line && col >= m.start_col && col < m.end_col);

            let is_dim = cell.flags.contains(Flags::DIM);
            let mut fg = resolve_color(cell.fg, palette, is_dim);
            let mut bg = resolve_color(cell.bg, palette, false);
            if cell.flags.contains(Flags::INVERSE) {
                std::mem::swap(&mut fg, &mut bg);
            }
            if is_selected {
                bg = palette.selection_bg;
            } else if is_active_match {
                bg = Color32::from_rgb(0xff, 0x98, 0x00);
                fg = Color32::BLACK;
            } else if match_hit.is_some() {
                bg = Color32::from_rgba_premultiplied(0x88, 0x6b, 0x10, 140);
            }

            if bg != palette.term_bg {
                let spans = &mut row_bg_spans[vp_row];
                if let Some(last) = spans.last_mut() {
                    if last.color == bg && last.end_col == col {
                        last.end_col = col + 1;
                    } else {
                        spans.push(BgSpan {
                            start_col: col,
                            end_col: col + 1,
                            color: bg,
                        });
                    }
                } else {
                    spans.push(BgSpan {
                        start_col: col,
                        end_col: col + 1,
                        color: bg,
                    });
                }
            }

            let is_orphaned_wide = cell.flags.contains(Flags::WIDE_CHAR)
                && (col + 1 >= grid_cols
                    || !inner.term.grid()[line][Column(col + 1)]
                        .flags
                        .contains(Flags::WIDE_CHAR_SPACER));

            if !is_orphaned_wide
                && !cell.flags.contains(Flags::WIDE_CHAR_SPACER)
                && !cell.flags.contains(Flags::LEADING_WIDE_CHAR_SPACER)
                && !cell.flags.contains(Flags::HIDDEN)
                && cell.c != '\0'
            {
                row_chars[vp_row].push((col, cell.c, fg, cell.flags));
            }
        }

        // Paint batched backgrounds
        for (vp_row, spans) in row_bg_spans.iter().enumerate() {
            let y = origin.y + vp_row as f32 * cell_h;
            for span in spans {
                let r = Rect::from_min_max(
                    Pos2::new(origin.x + span.start_col as f32 * cell_w, y),
                    Pos2::new(origin.x + span.end_col as f32 * cell_w, y + cell_h),
                );
                painter.rect_filled(r, 0.0, span.color);
            }
        }

        // Paint batched text runs (ASCII runs coalesced; wide/non-ASCII placed cleanly at exact col)
        let mut run_text = String::new();
        for (vp_row, chars) in row_chars.iter().enumerate() {
            let y = origin.y + vp_row as f32 * cell_h;
            let mut idx = 0;
            while idx < chars.len() {
                let (col, ch, fg, flags) = chars[idx];
                if ch == ' '
                    && !flags.intersects(Flags::UNDERLINE | Flags::STRIKEOUT | Flags::DOUBLE_UNDERLINE | Flags::UNDERCURL)
                {
                    idx += 1;
                    continue;
                }

                // Wide / non-ASCII glyphs (or non-uniform fallback) are drawn at exact column coordinates
                let cell_font = if flags.contains(Flags::BOLD) {
                    &bold_font_id
                } else {
                    &font_id
                };
                if !uniform_mono || !ch.is_ascii() || flags.contains(Flags::WIDE_CHAR) {
                    let pos = Pos2::new(origin.x + col as f32 * cell_w, y);
                    let mut buf = [0u8; 4];
                    let s = ch.encode_utf8(&mut buf);
                    painter.text(pos, Align2::LEFT_TOP, s, cell_font.clone(), fg);
                    draw_decorations(&painter, pos, cell_w * if flags.contains(Flags::WIDE_CHAR) { 2.0 } else { 1.0 }, cell_h, fg, flags);
                    idx += 1;
                    continue;
                }

                // Coalesce contiguous ASCII cells with identical color and decoration flags
                run_text.clear();
                run_text.push(ch);
                let start_col = col;
                let mut end_col = col + 1;
                idx += 1;
                while idx < chars.len() {
                    let (ncol, nch, nfg, nflags) = chars[idx];
                    if ncol == end_col
                        && nfg == fg
                        && nflags == flags
                        && nch.is_ascii()
                        && !nflags.contains(Flags::WIDE_CHAR)
                    {
                        run_text.push(nch);
                        end_col += 1;
                        idx += 1;
                    } else {
                        break;
                    }
                }
                let trimmed = run_text.trim_end_matches(' ');
                if !trimmed.is_empty() {
                    let pos = Pos2::new(origin.x + start_col as f32 * cell_w, y);
                    painter.text(pos, Align2::LEFT_TOP, trimmed, cell_font.clone(), fg);
                    draw_decorations(
                        &painter,
                        pos,
                        (end_col - start_col) as f32 * cell_w,
                        cell_h,
                        fg,
                        flags,
                    );
                }
            }
        }

        // Compute IME anchor rect from cursor point even when the TUI hides the hardware cursor (\x1b[?25l)
        // or the viewport is scrolled away, so Wayland/X11 IME stays enabled inside TUIs like `pi`.
        let cursor_vp_row = content.cursor.point.line.0 + disp_off as i32;
        let cur_col = content.cursor.point.column.0.min(cols.saturating_sub(1));
        let ime_row = cursor_vp_row.clamp(0, rows.saturating_sub(1) as i32);
        let ime_pos = Pos2::new(
            origin.x + cur_col as f32 * cell_w,
            origin.y + ime_row as f32 * cell_h,
        );
        cursor_rect = Some(Rect::from_min_size(ime_pos, Vec2::new(cell_w, cell_h)));

        // Paint visible hardware cursor
        if cursor_vp_row >= 0
            && cursor_vp_row < rows as i32
            && content.cursor.shape != AlacrittyCursorShape::Hidden
        {
            let cur_pos = Pos2::new(
                origin.x + cur_col as f32 * cell_w,
                origin.y + cursor_vp_row as f32 * cell_h,
            );
            let cur_cell = &inner.term.grid()[content.cursor.point];
            let cur_w = if cur_cell.flags.contains(Flags::WIDE_CHAR) {
                cell_w * 2.0
            } else {
                cell_w
            };
            let cell_rect = Rect::from_min_size(cur_pos, Vec2::new(cur_w, cell_h));

            let blink_on = if !has_focus || !cursor_blink {
                true
            } else {
                let elapsed_ms = ui.input(|i| (i.time * 1000.0) as u64);
                ui.ctx().request_repaint_after(Duration::from_millis(530));
                (elapsed_ms / 530) % 2 == 0
            };

            let effective_shape = match content.cursor.shape {
                AlacrittyCursorShape::Underline => GuiCursorShape::Underline,
                AlacrittyCursorShape::Beam => GuiCursorShape::Bar,
                _ => cursor_shape,
            };

            if !has_focus {
                painter.rect_stroke(
                    cell_rect.shrink(0.5),
                    0.0,
                    Stroke::new(1.0, palette.cursor),
                    StrokeKind::Inside,
                );
            } else if blink_on {
                match effective_shape {
                    GuiCursorShape::Block => {
                        painter.rect_filled(cell_rect, 0.0, palette.cursor);
                        if !cur_cell.flags.intersects(
                            Flags::WIDE_CHAR_SPACER
                                | Flags::LEADING_WIDE_CHAR_SPACER
                                | Flags::HIDDEN,
                        ) && cur_cell.c != ' '
                            && cur_cell.c != '\0'
                        {
                            let mut buf = [0u8; 4];
                            painter.text(
                                cur_pos,
                                Align2::LEFT_TOP,
                                cur_cell.c.encode_utf8(&mut buf),
                                font_id.clone(),
                                palette.cursor_text,
                            );
                        }
                    }
                    GuiCursorShape::Underline => {
                        let r = Rect::from_min_max(
                            Pos2::new(cell_rect.left(), cell_rect.bottom() - 2.0),
                            cell_rect.right_bottom(),
                        );
                        painter.rect_filled(r, 0.0, palette.cursor);
                    }
                    GuiCursorShape::Bar => {
                        let r = Rect::from_min_max(
                            cell_rect.left_top(),
                            Pos2::new(cell_rect.left() + 2.0, cell_rect.bottom()),
                        );
                        painter.rect_filled(r, 0.0, palette.cursor);
                    }
                }
            }
        }
    }

    // Draw IME preedit overlay at cursor if composing
    if !ime_preedit.is_empty() {
        if let Some(crect) = cursor_rect {
            let galley = painter.layout_no_wrap(
                ime_preedit.to_string(),
                font_id.clone(),
                palette.ui_text,
            );
            let box_w = (galley.size().x + 8.0).max(cell_w * 2.0);
            let box_h = galley.size().y.max(cell_h) + 2.0;
            let max_x = (rect.right() - box_w - 4.0).max(rect.left() + 4.0);
            let x = crect.left().min(max_x);
            let pre_rect = Rect::from_min_size(Pos2::new(x, crect.top()), Vec2::new(box_w, box_h));
            painter.rect_filled(pre_rect, 3.0, palette.ui_surface_elevated);
            painter.rect_stroke(
                pre_rect,
                3.0,
                Stroke::new(1.0, palette.ui_accent),
                StrokeKind::Inside,
            );
            painter.galley(
                Pos2::new(pre_rect.left() + 4.0, pre_rect.top() + 1.0),
                galley,
                palette.ui_text,
            );
        }
    }

    // Visual bell flash
    if bell_visual {
        if let Some(bell_at) = engine.recent_bell() {
            let age = bell_at.elapsed();
            if age < Duration::from_millis(120) {
                let alpha = ((1.0 - age.as_secs_f32() / 0.12) * 32.0) as u8;
                painter.rect_filled(rect, 0.0, Color32::from_white_alpha(alpha));
                ui.ctx().request_repaint();
            }
        }
    }

    // Interactive scrollbar thumb
    if history_size > 0 {
        let total = (history_size + rows) as f32;
        let thumb_h = ((rows as f32 / total) * sb_rect.height()).max(24.0);
        let frac = 1.0 - (display_offset as f32 / history_size as f32).clamp(0.0, 1.0);
        let thumb_y = sb_rect.top() + frac * (sb_rect.height() - thumb_h);
        let thumb_rect = Rect::from_min_size(
            Pos2::new(sb_rect.left() + 2.0, thumb_y),
            Vec2::new(6.0, thumb_h),
        );
        let thumb_color = if state.dragging_scrollbar {
            palette.ui_accent
        } else {
            Color32::from_white_alpha(70)
        };
        painter.rect_filled(thumb_rect, CornerRadius::same(3), thumb_color);
    }

    // Highlight hovered Ctrl+Click URL
    if let Some((urow, sc, ec, _)) = hovered_url {
        let y = origin.y + (urow + 1) as f32 * cell_h - 1.5;
        painter.line_segment(
            [
                Pos2::new(origin.x + sc as f32 * cell_w, y),
                Pos2::new(origin.x + ec as f32 * cell_w, y),
            ],
            Stroke::new(1.5, palette.ui_accent),
        );
    }

    // Floating "↓ 回到底部" pill when scrolled up
    if display_offset > 0 {
        let pill_size = Vec2::new(98.0, 26.0);
        let pill_rect = Rect::from_min_size(
            Pos2::new(
                rect.right() - pill_size.x - scrollbar_w - 12.0,
                rect.bottom() - pill_size.y - 12.0,
            ),
            pill_size,
        );
        let pill_resp = ui.interact(pill_rect, ui.id().with("scroll-bottom"), Sense::CLICK);
        let bg = if pill_resp.hovered() {
            palette.ui_surface_elevated
        } else {
            palette.ui_surface
        };
        painter.rect_filled(pill_rect, CornerRadius::same(13), bg);
        painter.rect_stroke(
            pill_rect,
            CornerRadius::same(13),
            Stroke::new(1.0, palette.ui_border),
            StrokeKind::Inside,
        );
        painter.text(
            pill_rect.center(),
            Align2::CENTER_CENTER,
            strings.scroll_bottom,
            FontId::proportional(12.0),
            palette.ui_accent,
        );
        if pill_resp.clicked() {
            scroll_to_bottom_clicked = true;
        }
    }

    // Right-click context menu when TUI mouse tracking is not capturing clicks
    if !mouse_tracking && !modal_open {
        let has_sel = engine.has_selection();
        resp.context_menu(|ui| {
            if ui
                .add_enabled(has_sel, egui::Button::new(strings.ctx_copy))
                .clicked()
            {
                context_action = Some(ContextAction::Copy);
                ui.close_menu();
            }
            if ui.button(strings.ctx_paste).clicked() {
                context_action = Some(ContextAction::Paste);
                ui.close_menu();
            }
            if ui.button(strings.ctx_upload).clicked() {
                context_action = Some(ContextAction::UploadFiles);
                ui.close_menu();
            }
            ui.separator();
            if ui.button(strings.ctx_select_all).clicked() {
                context_action = Some(ContextAction::SelectAll);
                ui.close_menu();
            }
            if ui
                .add_enabled(has_sel, egui::Button::new(strings.ctx_clear_sel))
                .clicked()
            {
                context_action = Some(ContextAction::ClearSelection);
                ui.close_menu();
            }
            ui.separator();
            if ui.button(strings.ctx_search).clicked() {
                context_action = Some(ContextAction::Search);
                ui.close_menu();
            }
        });
    }

    // Expose paste helper reference to silence unused warnings cleanly if needed
    let _ = encode_paste;

    RenderOutput {
        dims: (cols as u16, rows as u16),
        cursor_rect,
        wants_paste,
        copy_selection,
        scroll_to_bottom_clicked,
        opened_url,
        context_action,
    }
}

fn open_external_url(url: &str) {
    #[cfg(target_os = "macos")]
    let _ = Command::new("open").arg(url).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let _ = Command::new("xdg-open").arg(url).spawn();
}

fn draw_decorations(
    painter: &Painter,
    pos: Pos2,
    width: f32,
    cell_h: f32,
    fg: Color32,
    flags: Flags,
) {
    if flags.intersects(Flags::UNDERLINE | Flags::DOUBLE_UNDERLINE | Flags::UNDERCURL) {
        let y = pos.y + cell_h - 1.5;
        painter.line_segment([Pos2::new(pos.x, y), Pos2::new(pos.x + width, y)], Stroke::new(1.0, fg));
    }
    if flags.contains(Flags::STRIKEOUT) {
        let y = pos.y + cell_h * 0.52;
        painter.line_segment([Pos2::new(pos.x, y), Pos2::new(pos.x + width, y)], Stroke::new(1.0, fg));
    }
}
