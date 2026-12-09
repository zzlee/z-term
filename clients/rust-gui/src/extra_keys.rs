use crate::config::ExtraKeysLayout;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExtraKeyModifier {
    Shift,
    Ctrl,
    Alt,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExtraKeyDef {
    pub label: &'static str,
    pub seq: Option<&'static str>,
    pub modifier: Option<ExtraKeyModifier>,
}

const fn key(label: &'static str, seq: &'static str) -> ExtraKeyDef {
    ExtraKeyDef {
        label,
        seq: Some(seq),
        modifier: None,
    }
}

const fn mod_key(label: &'static str, modifier: ExtraKeyModifier) -> ExtraKeyDef {
    ExtraKeyDef {
        label,
        seq: None,
        modifier: Some(modifier),
    }
}

const DEFAULT_ROW_0: [ExtraKeyDef; 8] = [
    key("ESC", "\x1b"),
    key("/", "/"),
    key("-", "-"),
    key("|", "|"),
    key("HOME", "\x1b[H"),
    key("↑", "\x1b[A"),
    key("END", "\x1b[F"),
    key("PGUP", "\x1b[5~"),
];

const DEFAULT_ROW_1: [ExtraKeyDef; 8] = [
    key("TAB", "\t"),
    mod_key("SHIFT", ExtraKeyModifier::Shift),
    mod_key("CTRL", ExtraKeyModifier::Ctrl),
    mod_key("ALT", ExtraKeyModifier::Alt),
    key("←", "\x1b[D"),
    key("↓", "\x1b[B"),
    key("→", "\x1b[C"),
    key("PGDN", "\x1b[6~"),
];

const DEFAULT_ROWS: [&[ExtraKeyDef]; 2] = [&DEFAULT_ROW_0, &DEFAULT_ROW_1];

const CODING_ROW_0: [ExtraKeyDef; 8] = [
    key("ESC", "\x1b"),
    key("|", "|"),
    key("~", "~"),
    key("/", "/"),
    key("-", "-"),
    key("↑", "\x1b[A"),
    key("$", "$"),
    key("⏎", "\r"),
];

const CODING_ROW_1: [ExtraKeyDef; 8] = [
    key("TAB", "\t"),
    mod_key("SHIFT", ExtraKeyModifier::Shift),
    mod_key("CTRL", ExtraKeyModifier::Ctrl),
    mod_key("ALT", ExtraKeyModifier::Alt),
    key("←", "\x1b[D"),
    key("↓", "\x1b[B"),
    key("→", "\x1b[C"),
    key("PGDN", "\x1b[6~"),
];

const CODING_ROWS: [&[ExtraKeyDef]; 2] = [&CODING_ROW_0, &CODING_ROW_1];

const COMPACT_ROW_0: [ExtraKeyDef; 8] = [
    key("ESC", "\x1b"),
    key("TAB", "\t"),
    mod_key("SHIFT", ExtraKeyModifier::Shift),
    mod_key("CTRL", ExtraKeyModifier::Ctrl),
    mod_key("ALT", ExtraKeyModifier::Alt),
    key("/", "/"),
    key("↑", "\x1b[A"),
    key("↓", "\x1b[B"),
];

const COMPACT_ROWS: [&[ExtraKeyDef]; 1] = [&COMPACT_ROW_0];

pub fn layout_rows(layout: ExtraKeysLayout) -> &'static [&'static [ExtraKeyDef]] {
    match layout {
        ExtraKeysLayout::Default => &DEFAULT_ROWS,
        ExtraKeysLayout::Coding => &CODING_ROWS,
        ExtraKeysLayout::Compact => &COMPACT_ROWS,
        ExtraKeysLayout::Hidden => &[],
    }
}

fn shift_symbol(ch: char) -> char {
    match ch {
        '/' => '?',
        '-' => '_',
        '=' => '+',
        '[' => '{',
        ']' => '}',
        '\\' => '|',
        ';' => ':',
        '\'' => '"',
        ',' => '<',
        '.' => '>',
        '`' => '~',
        '1' => '!',
        '2' => '@',
        '3' => '#',
        '4' => '$',
        '5' => '%',
        '6' => '^',
        '7' => '&',
        '8' => '*',
        '9' => '(',
        '0' => ')',
        other => other,
    }
}

pub fn apply_modifiers_to_input(data: &str, shift: bool, ctrl: bool, alt: bool) -> String {
    if !shift && !ctrl && !alt {
        return data.to_string();
    }

    if data == "\t" && shift && !ctrl {
        return if alt {
            "\x1b\x1b[Z".to_string()
        } else {
            "\x1b[Z".to_string()
        };
    }

    let mod_code = 1 + usize::from(shift) + usize::from(alt) * 2 + usize::from(ctrl) * 4;
    if mod_code > 1 {
        if let Some(rest) = data.strip_prefix("\x1b[") {
            let bytes = rest.as_bytes();
            if bytes.len() == 1 && matches!(bytes[0], b'A' | b'B' | b'C' | b'D' | b'H' | b'F') {
                return format!("\x1b[1;{mod_code}{rest}");
            }
            if let Some(num) = rest.strip_suffix('~') {
                if !num.is_empty() && num.bytes().all(|b| b.is_ascii_digit()) {
                    return format!("\x1b[{num};{mod_code}~");
                }
            }
        }
    }

    let mut result = data.to_string();
    let mut chars = result.chars();
    if let (Some(first), None) = (chars.next(), chars.next()) {
        if shift {
            let mapped = if first.is_ascii_lowercase() {
                first.to_ascii_uppercase()
            } else {
                shift_symbol(first)
            };
            result = mapped.to_string();
        }
    }

    if ctrl {
        let mut chars = result.chars();
        if let (Some(ch), None) = (chars.next(), chars.next()) {
            let code = ch.to_ascii_uppercase() as u32;
            if (65..=90).contains(&code) {
                if let Some(c) = char::from_u32(code - 64) {
                    result = c.to_string();
                }
            } else if ch == '@' || ch == ' ' {
                result = "\x00".to_string();
            } else if ch == '[' {
                result = "\x1b".to_string();
            } else if ch == '\\' {
                result = "\x1c".to_string();
            } else if ch == ']' {
                result = "\x1d".to_string();
            } else if ch == '^' {
                result = "\x1e".to_string();
            } else if ch == '_' {
                result = "\x1f".to_string();
            } else if ch == '?' {
                result = "\x7f".to_string();
            }
        }
    }

    if alt {
        format!("\x1b{result}")
    } else {
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exposes_all_layouts_matching_web_app() {
        assert_eq!(layout_rows(ExtraKeysLayout::Default).len(), 2);
        assert_eq!(layout_rows(ExtraKeysLayout::Default)[0].len(), 8);
        assert_eq!(layout_rows(ExtraKeysLayout::Coding).len(), 2);
        assert_eq!(layout_rows(ExtraKeysLayout::Compact).len(), 1);
        assert!(layout_rows(ExtraKeysLayout::Hidden).is_empty());
    }

    #[test]
    fn encodes_modifiers_like_termux_and_web_app() {
        assert_eq!(apply_modifiers_to_input("\t", true, false, false), "\x1b[Z");
        assert_eq!(
            apply_modifiers_to_input("\x1b[A", false, true, false),
            "\x1b[1;5A"
        );
        assert_eq!(
            apply_modifiers_to_input("\x1b[5~", true, true, false),
            "\x1b[5;6~"
        );
        assert_eq!(apply_modifiers_to_input("c", false, true, false), "\x03");
        assert_eq!(apply_modifiers_to_input("f", false, false, true), "\x1bf");
        assert_eq!(apply_modifiers_to_input("/", true, false, false), "?");
        assert_eq!(
            apply_modifiers_to_input("d", false, true, true),
            "\x1b\x04"
        );
    }
}
