use alacritty_terminal::term::TermMode;
use eframe::egui::{Key, Modifiers, PointerButton};

fn xterm_modifier_param(mods: Modifiers) -> Option<u8> {
    let mut code = 1u8;
    if mods.shift {
        code += 1;
    }
    if mods.alt {
        code += 2;
    }
    if mods.ctrl {
        code += 4;
    }
    (code > 1).then_some(code)
}

fn csi_tilde(num: u8, mods: Modifiers) -> String {
    match xterm_modifier_param(mods) {
        Some(m) => format!("\x1b[{num};{m}~"),
        None => format!("\x1b[{num}~"),
    }
}

fn csi_letter(letter: char, mods: Modifiers, app_cursor: bool) -> String {
    match xterm_modifier_param(mods) {
        Some(m) => format!("\x1b[1;{m}{letter}"),
        None if app_cursor => format!("\x1bO{letter}"),
        None => format!("\x1b[{letter}"),
    }
}

fn csi_ss3_or_mod(letter: char, mods: Modifiers) -> String {
    match xterm_modifier_param(mods) {
        Some(m) => format!("\x1b[1;{m}{letter}"),
        None => format!("\x1bO{letter}"),
    }
}

pub fn encode_key(key: Key, mods: Modifiers, mode: TermMode) -> Option<String> {
    let app_cursor = mode.contains(TermMode::APP_CURSOR);

    // Ctrl+A..Z and common Ctrl symbols
    if mods.ctrl && !mods.mac_cmd {
        let ch = match key {
            Key::A => Some('\x01'),
            Key::B => Some('\x02'),
            Key::C => Some('\x03'),
            Key::D => Some('\x04'),
            Key::E => Some('\x05'),
            Key::F => Some('\x06'),
            Key::G => Some('\x07'),
            Key::H => Some('\x08'),
            Key::I => Some('\x09'),
            Key::J => Some('\x0a'),
            Key::K => Some('\x0b'),
            Key::L => Some('\x0c'),
            Key::M => Some('\x0d'),
            Key::N => Some('\x0e'),
            Key::O => Some('\x0f'),
            Key::P => Some('\x10'),
            Key::Q => Some('\x11'),
            Key::R => Some('\x12'),
            Key::S => Some('\x13'),
            Key::T => Some('\x14'),
            Key::U => Some('\x15'),
            Key::V => Some('\x16'),
            Key::W => Some('\x17'),
            Key::X => Some('\x18'),
            Key::Y => Some('\x19'),
            Key::Z => Some('\x1a'),
            Key::Space => Some('\x00'),
            Key::OpenBracket => Some('\x1b'),
            Key::Backslash => Some('\x1c'),
            Key::CloseBracket => Some('\x1d'),
            Key::Minus if !mods.shift => Some('\x1f'),
            Key::Backspace => Some('\x08'),
            _ => None,
        };
        if let Some(c) = ch {
            if mods.alt {
                return Some(format!("\x1b{c}"));
            }
            return Some(c.to_string());
        }
    }

    match key {
        Key::Enter => {
            if mods.alt {
                Some("\x1b\r".to_string())
            } else {
                Some("\r".to_string())
            }
        }
        Key::Backspace => {
            if mods.alt {
                Some("\x1b\x7f".to_string())
            } else {
                Some("\x7f".to_string())
            }
        }
        Key::Tab => {
            if mods.shift {
                Some("\x1b[Z".to_string())
            } else if mods.alt {
                Some("\x1b\t".to_string())
            } else {
                Some("\t".to_string())
            }
        }
        Key::Escape => Some("\x1b".to_string()),
        Key::ArrowUp => Some(csi_letter('A', mods, app_cursor)),
        Key::ArrowDown => Some(csi_letter('B', mods, app_cursor)),
        Key::ArrowRight => Some(csi_letter('C', mods, app_cursor)),
        Key::ArrowLeft => Some(csi_letter('D', mods, app_cursor)),
        Key::Home => Some(csi_letter('H', mods, app_cursor)),
        Key::End => Some(csi_letter('F', mods, app_cursor)),
        Key::Insert => Some(csi_tilde(2, mods)),
        Key::Delete => Some(csi_tilde(3, mods)),
        Key::PageUp => Some(csi_tilde(5, mods)),
        Key::PageDown => Some(csi_tilde(6, mods)),
        Key::F1 => Some(csi_ss3_or_mod('P', mods)),
        Key::F2 => Some(csi_ss3_or_mod('Q', mods)),
        Key::F3 => Some(csi_ss3_or_mod('R', mods)),
        Key::F4 => Some(csi_ss3_or_mod('S', mods)),
        Key::F5 => Some(csi_tilde(15, mods)),
        Key::F6 => Some(csi_tilde(17, mods)),
        Key::F7 => Some(csi_tilde(18, mods)),
        Key::F8 => Some(csi_tilde(19, mods)),
        Key::F9 => Some(csi_tilde(20, mods)),
        Key::F10 => Some(csi_tilde(21, mods)),
        Key::F11 => Some(csi_tilde(23, mods)),
        Key::F12 => Some(csi_tilde(24, mods)),
        _ => None,
    }
}

pub fn encode_alt_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len() * 2);
    for ch in text.chars() {
        out.push('\x1b');
        out.push(ch);
    }
    out
}

pub fn encode_paste(text: &str, mode: TermMode) -> String {
    let normalized = text.replace("\r\n", "\r").replace('\n', "\r");
    if mode.contains(TermMode::BRACKETED_PASTE) {
        let sanitized = normalized.replace("\x1b[201~", "").replace("\x1b[200~", "");
        format!("\x1b[200~{sanitized}\x1b[201~")
    } else {
        normalized
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MouseAction {
    Press(PointerButton),
    Release(PointerButton),
    Move(Option<PointerButton>),
    WheelUp,
    WheelDown,
}

pub fn encode_mouse(
    action: MouseAction,
    col: usize,
    row: usize,
    mods: Modifiers,
    mode: TermMode,
) -> Option<String> {
    if !mode.intersects(TermMode::MOUSE_MODE) {
        return None;
    }

    let mut cb = match action {
        MouseAction::Press(b) | MouseAction::Release(b) => match b {
            PointerButton::Primary => 0u8,
            PointerButton::Middle => 1u8,
            PointerButton::Secondary => 2u8,
            _ => return None,
        },
        MouseAction::Move(btn) => {
            if !mode.contains(TermMode::MOUSE_MOTION)
                && !(mode.contains(TermMode::MOUSE_DRAG) && btn.is_some())
            {
                return None;
            }
            let base = match btn {
                Some(PointerButton::Primary) => 0u8,
                Some(PointerButton::Middle) => 1u8,
                Some(PointerButton::Secondary) => 2u8,
                _ => 3u8,
            };
            base | 32
        }
        MouseAction::WheelUp => 64u8,
        MouseAction::WheelDown => 65u8,
    };

    if mods.shift {
        cb |= 4;
    }
    if mods.alt {
        cb |= 8;
    }
    if mods.ctrl {
        cb |= 16;
    }

    let cx = col + 1;
    let cy = row + 1;

    if mode.contains(TermMode::SGR_MOUSE) {
        let suffix = match action {
            MouseAction::Release(_) => 'm',
            _ => 'M',
        };
        return Some(format!("\x1b[<{cb};{cx};{cy}{suffix}"));
    }

    if let MouseAction::Release(_) = action {
        cb = (cb & !3) | 3;
    }
    if cx > 223 || cy > 223 {
        return None;
    }
    let b = (cb + 32) as char;
    let x = ((cx as u8).saturating_add(32)) as char;
    let y = ((cy as u8).saturating_add(32)) as char;
    Some(format!("\x1b[M{b}{x}{y}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_ctrl_arrows_and_bracketed_paste() {
        assert_eq!(
            encode_key(Key::C, Modifiers::CTRL, TermMode::NONE).as_deref(),
            Some("\x03")
        );
        assert_eq!(
            encode_key(Key::ArrowUp, Modifiers::NONE, TermMode::APP_CURSOR).as_deref(),
            Some("\x1bOA")
        );
        assert_eq!(
            encode_key(Key::ArrowUp, Modifiers::CTRL, TermMode::APP_CURSOR).as_deref(),
            Some("\x1b[1;5A")
        );
        assert_eq!(
            encode_paste("echo hi\n", TermMode::BRACKETED_PASTE),
            "\x1b[200~echo hi\r\x1b[201~"
        );
    }

    #[test]
    fn encodes_sgr_mouse_events() {
        let mode = TermMode::MOUSE_REPORT_CLICK | TermMode::SGR_MOUSE;
        assert_eq!(
            encode_mouse(
                MouseAction::Press(PointerButton::Primary),
                4,
                9,
                Modifiers::NONE,
                mode
            )
            .as_deref(),
            Some("\x1b[<0;5;10M")
        );
        assert_eq!(
            encode_mouse(
                MouseAction::Release(PointerButton::Primary),
                4,
                9,
                Modifiers::NONE,
                mode
            )
            .as_deref(),
            Some("\x1b[<0;5;10m")
        );
    }

    #[test]
    fn encodes_ctrl_keys_with_linux_command_modifier() {
        let linux_ctrl = Modifiers::CTRL | Modifiers::COMMAND;
        for (key, expected) in [
            (Key::D, "\x04"),
            (Key::U, "\x15"),
            (Key::F, "\x06"),
            (Key::R, "\x12"),
            (Key::W, "\x17"),
            (Key::L, "\x0c"),
            (Key::OpenBracket, "\x1b"),
            (Key::Space, "\x00"),
        ] {
            assert_eq!(
                encode_key(key, linux_ctrl, TermMode::NONE).as_deref(),
                Some(expected),
                "key {key:?} with CTRL|COMMAND must encode control byte"
            );
        }

        assert!(encode_key(Key::D, Modifiers::MAC_CMD, TermMode::NONE).is_none());
    }
}
