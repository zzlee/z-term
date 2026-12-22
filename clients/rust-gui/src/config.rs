use eframe::egui::{Key, Modifiers};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum CursorShape {
    #[default]
    Block,
    Underline,
    Bar,
}

impl CursorShape {
    pub const ALL: [CursorShape; 3] = [CursorShape::Block, CursorShape::Underline, CursorShape::Bar];

    pub fn label(self) -> &'static str {
        match self {
            CursorShape::Block => "方塊 (Block)",
            CursorShape::Underline => "底線 (Underline)",
            CursorShape::Bar => "直線 (Bar)",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum FontPreset {
    #[default]
    Auto,
    FiraCode,
    UbuntuMono,
    DejaVuMono,
    SystemMono,
}

impl FontPreset {
    pub const ALL: [FontPreset; 5] = [
        FontPreset::Auto,
        FontPreset::FiraCode,
        FontPreset::UbuntuMono,
        FontPreset::DejaVuMono,
        FontPreset::SystemMono,
    ];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum BellMode {
    #[default]
    Visual,
    Off,
}

impl BellMode {
    pub const ALL: [BellMode; 2] = [BellMode::Visual, BellMode::Off];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ExtraKeysLayout {
    Default,
    Coding,
    Compact,
    #[default]
    Hidden,
}

impl ExtraKeysLayout {
    pub const ALL: [ExtraKeysLayout; 4] = [
        ExtraKeysLayout::Default,
        ExtraKeysLayout::Coding,
        ExtraKeysLayout::Compact,
        ExtraKeysLayout::Hidden,
    ];
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ShortcutConfig {
    pub new_session: String,
    pub prev_session: String,
    pub next_session: String,
    pub copy: String,
    pub paste: String,
    pub search: String,
    pub toggle_sidebar: String,
    pub toggle_minimal: String,
    pub toggle_extra_keys: String,
    pub zoom_in: String,
    pub zoom_out: String,
    pub zoom_reset: String,
    pub page_up: String,
    pub page_down: String,
    pub scroll_top: String,
    pub scroll_bottom: String,
}

impl Default for ShortcutConfig {
    fn default() -> Self {
        Self {
            new_session: "Ctrl+Shift+T".into(),
            prev_session: "Ctrl+Shift+Left".into(),
            next_session: "Ctrl+Shift+Right".into(),
            copy: "Ctrl+Shift+C".into(),
            paste: "Ctrl+Shift+V".into(),
            search: "Ctrl+Shift+F".into(),
            toggle_sidebar: "Ctrl+B".into(),
            toggle_minimal: "Ctrl+Shift+M".into(),
            toggle_extra_keys: "Ctrl+Shift+K".into(),
            zoom_in: "Ctrl+=".into(),
            zoom_out: "Ctrl+-".into(),
            zoom_reset: "Ctrl+0".into(),
            page_up: "Shift+PageUp".into(),
            page_down: "Shift+PageDown".into(),
            scroll_top: "Shift+Home".into(),
            scroll_bottom: "Shift+End".into(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ParsedShortcut {
    pub ctrl: bool,
    pub shift: bool,
    pub alt: bool,
    pub key: Key,
}

pub fn parse_shortcut(spec: &str) -> Option<ParsedShortcut> {
    let trimmed = spec.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut ctrl = false;
    let mut shift = false;
    let mut alt = false;
    let mut key_part: Option<&str> = None;

    for token in trimmed.split('+').map(str::trim).filter(|s| !s.is_empty()) {
        if token.eq_ignore_ascii_case("ctrl") || token.eq_ignore_ascii_case("control") {
            ctrl = true;
        } else if token.eq_ignore_ascii_case("shift") {
            shift = true;
        } else if token.eq_ignore_ascii_case("alt") {
            alt = true;
        } else {
            key_part = Some(token);
        }
    }

    let key = parse_key_name(key_part?)?;
    Some(ParsedShortcut {
        ctrl,
        shift,
        alt,
        key,
    })
}

pub fn matches_shortcut(spec: &str, key: Key, mods: Modifiers) -> bool {
    let Some(parsed) = parse_shortcut(spec) else {
        return false;
    };
    let key_match = parsed.key == key
        || (parsed.key == Key::Equals && key == Key::Plus);
    key_match && parsed.ctrl == mods.ctrl && parsed.shift == mods.shift && parsed.alt == mods.alt
}

fn parse_key_name(name: &str) -> Option<Key> {
    let upper = name.to_ascii_uppercase();
    Some(match upper.as_str() {
        "A" => Key::A,
        "B" => Key::B,
        "C" => Key::C,
        "D" => Key::D,
        "E" => Key::E,
        "F" => Key::F,
        "G" => Key::G,
        "H" => Key::H,
        "I" => Key::I,
        "J" => Key::J,
        "K" => Key::K,
        "L" => Key::L,
        "M" => Key::M,
        "N" => Key::N,
        "O" => Key::O,
        "P" => Key::P,
        "Q" => Key::Q,
        "R" => Key::R,
        "S" => Key::S,
        "T" => Key::T,
        "U" => Key::U,
        "V" => Key::V,
        "W" => Key::W,
        "X" => Key::X,
        "Y" => Key::Y,
        "Z" => Key::Z,
        "0" => Key::Num0,
        "1" => Key::Num1,
        "2" => Key::Num2,
        "3" => Key::Num3,
        "4" => Key::Num4,
        "5" => Key::Num5,
        "6" => Key::Num6,
        "7" => Key::Num7,
        "8" => Key::Num8,
        "9" => Key::Num9,
        "LEFT" | "ARROWLEFT" => Key::ArrowLeft,
        "RIGHT" | "ARROWRIGHT" => Key::ArrowRight,
        "UP" | "ARROWUP" => Key::ArrowUp,
        "DOWN" | "ARROWDOWN" => Key::ArrowDown,
        "PAGEUP" | "PGUP" => Key::PageUp,
        "PAGEDOWN" | "PGDN" => Key::PageDown,
        "HOME" => Key::Home,
        "END" => Key::End,
        "INSERT" | "INS" => Key::Insert,
        "DELETE" | "DEL" => Key::Delete,
        "BACKSPACE" => Key::Backspace,
        "TAB" => Key::Tab,
        "ENTER" | "RETURN" => Key::Enter,
        "ESC" | "ESCAPE" => Key::Escape,
        "SPACE" => Key::Space,
        "=" | "EQUAL" | "EQUALS" | "+" | "PLUS" => Key::Equals,
        "-" | "MINUS" => Key::Minus,
        "[" | "BRACKETLEFT" => Key::OpenBracket,
        "]" | "BRACKETRIGHT" => Key::CloseBracket,
        "\\" | "BACKSLASH" => Key::Backslash,
        "/" | "SLASH" => Key::Slash,
        "," | "COMMA" => Key::Comma,
        "." | "PERIOD" => Key::Period,
        ";" | "SEMICOLON" => Key::Semicolon,
        "F1" => Key::F1,
        "F2" => Key::F2,
        "F3" => Key::F3,
        "F4" => Key::F4,
        "F5" => Key::F5,
        "F6" => Key::F6,
        "F7" => Key::F7,
        "F8" => Key::F8,
        "F9" => Key::F9,
        "F10" => Key::F10,
        "F11" => Key::F11,
        "F12" => Key::F12,
        _ => return None,
    })
}

pub fn format_egui_shortcut(key: Key, mods: Modifiers) -> Option<String> {
    let key_name = match key {
        Key::A => "A",
        Key::B => "B",
        Key::C => "C",
        Key::D => "D",
        Key::E => "E",
        Key::F => "F",
        Key::G => "G",
        Key::H => "H",
        Key::I => "I",
        Key::J => "J",
        Key::K => "K",
        Key::L => "L",
        Key::M => "M",
        Key::N => "N",
        Key::O => "O",
        Key::P => "P",
        Key::Q => "Q",
        Key::R => "R",
        Key::S => "S",
        Key::T => "T",
        Key::U => "U",
        Key::V => "V",
        Key::W => "W",
        Key::X => "X",
        Key::Y => "Y",
        Key::Z => "Z",
        Key::Num0 => "0",
        Key::Num1 => "1",
        Key::Num2 => "2",
        Key::Num3 => "3",
        Key::Num4 => "4",
        Key::Num5 => "5",
        Key::Num6 => "6",
        Key::Num7 => "7",
        Key::Num8 => "8",
        Key::Num9 => "9",
        Key::ArrowLeft => "Left",
        Key::ArrowRight => "Right",
        Key::ArrowUp => "Up",
        Key::ArrowDown => "Down",
        Key::PageUp => "PageUp",
        Key::PageDown => "PageDown",
        Key::Home => "Home",
        Key::End => "End",
        Key::Insert => "Insert",
        Key::Delete => "Delete",
        Key::Backspace => "Backspace",
        Key::Tab => "Tab",
        Key::Enter => "Enter",
        Key::Escape => "Escape",
        Key::Space => "Space",
        Key::Equals | Key::Plus => "=",
        Key::Minus => "-",
        Key::OpenBracket => "[",
        Key::CloseBracket => "]",
        Key::Backslash => "\\",
        Key::Slash => "/",
        Key::Comma => ",",
        Key::Period => ".",
        Key::Semicolon => ";",
        Key::F1 => "F1",
        Key::F2 => "F2",
        Key::F3 => "F3",
        Key::F4 => "F4",
        Key::F5 => "F5",
        Key::F6 => "F6",
        Key::F7 => "F7",
        Key::F8 => "F8",
        Key::F9 => "F9",
        Key::F10 => "F10",
        Key::F11 => "F11",
        Key::F12 => "F12",
        _ => return None,
    };

    let mut parts = Vec::with_capacity(4);
    if mods.ctrl || mods.command {
        parts.push("Ctrl");
    }
    if mods.shift {
        parts.push("Shift");
    }
    if mods.alt {
        parts.push("Alt");
    }
    parts.push(key_name);
    Some(parts.join("+"))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct GuiConfig {
    pub server_url: String,
    pub token: String,
    pub language: String,
    pub theme: String,
    pub font_size: f32,
    pub font_family: FontPreset,
    pub cursor_style: CursorShape,
    pub cursor_blink: bool,
    pub bell: BellMode,
    pub copy_on_select: bool,
    pub mouse_mode: bool,
    pub sidebar_open: bool,
    pub sidebar_pinned: bool,
    pub collapsed_groups: BTreeMap<String, bool>,
    pub minimal_bar: bool,
    pub extra_keys_layout: ExtraKeysLayout,
    pub last_extra_keys_layout: ExtraKeysLayout,
    pub scrollback_lines: usize,
    pub recent_servers: Vec<String>,
    pub shortcuts: ShortcutConfig,
    /// Offer this desktop's X display for ssh -X style forwarding from the
    /// server. Off by default: enabling it lets programs in server sessions
    /// open windows on (and read input from) this desktop's X server.
    pub x11_forward: bool,
}

impl Default for GuiConfig {
    fn default() -> Self {
        Self {
            server_url: "http://127.0.0.1:7681".to_string(),
            token: String::new(),
            language: "zh-TW".to_string(),
            theme: "termux".to_string(),
            font_size: 15.0,
            font_family: FontPreset::Auto,
            cursor_style: CursorShape::Block,
            cursor_blink: true,
            bell: BellMode::Visual,
            copy_on_select: true,
            mouse_mode: true,
            sidebar_open: true,
            sidebar_pinned: true,
            collapsed_groups: BTreeMap::new(),
            minimal_bar: false,
            extra_keys_layout: ExtraKeysLayout::Hidden,
            last_extra_keys_layout: ExtraKeysLayout::Default,
            scrollback_lines: 20_000,
            recent_servers: vec!["http://127.0.0.1:7681".to_string()],
            shortcuts: ShortcutConfig::default(),
            x11_forward: false,
        }
    }
}

impl GuiConfig {
    pub fn config_path() -> Option<PathBuf> {
        dirs::config_dir().map(|dir| dir.join("z-term").join("gui.json"))
    }

    pub fn normalize_url(url: &str) -> String {
        url.trim().trim_end_matches('/').to_string()
    }

    pub fn compact_server_label(url: &str) -> String {
        let norm = Self::normalize_url(url);
        if let Some(rest) = norm.strip_prefix("https://") {
            rest.to_string()
        } else if let Some(rest) = norm.strip_prefix("http://") {
            rest.to_string()
        } else {
            norm
        }
    }

    pub fn load() -> Self {
        let Some(path) = Self::config_path() else {
            return Self::default();
        };
        let Ok(raw) = fs::read_to_string(&path) else {
            return Self::default();
        };
        let mut cfg: Self = serde_json::from_str(&raw).unwrap_or_default();
        cfg.font_size = cfg.font_size.clamp(10.0, 28.0);
        if cfg.scrollback_lines == 0 {
            cfg.scrollback_lines = 20_000;
        }
        cfg.server_url = Self::normalize_url(&cfg.server_url);
        if cfg.server_url.is_empty() {
            cfg.server_url = "http://127.0.0.1:7681".to_string();
        }
        let mut deduped = Vec::with_capacity(cfg.recent_servers.len());
        for u in cfg.recent_servers {
            let norm = Self::normalize_url(&u);
            if !norm.is_empty() && !deduped.contains(&norm) {
                deduped.push(norm);
            }
        }
        cfg.recent_servers = deduped;
        cfg.record_server(&cfg.server_url.clone());
        cfg
    }

    pub fn record_server(&mut self, url: &str) -> bool {
        let normalized = Self::normalize_url(url);
        if normalized.is_empty() {
            return false;
        }
        let prev = self.recent_servers.clone();
        self.recent_servers
            .retain(|u| Self::normalize_url(u) != normalized);
        self.recent_servers.insert(0, normalized);
        self.recent_servers != prev
    }

    pub fn remove_recent_server(&mut self, url: &str) {
        let normalized = Self::normalize_url(url);
        self.recent_servers
            .retain(|u| Self::normalize_url(u) != normalized);
    }

    pub fn save(&self) -> std::io::Result<()> {
        let Some(path) = Self::config_path() else {
            return Ok(());
        };
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let json = serde_json::to_string_pretty(self)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        fs::write(&path, json)?;
        #[cfg(unix)]
        if !self.token.is_empty() {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_matches_custom_shortcuts() {
        assert!(matches_shortcut(
            "Ctrl+Shift+T",
            Key::T,
            Modifiers::CTRL | Modifiers::SHIFT
        ));
        assert!(!matches_shortcut("Ctrl+Shift+T", Key::T, Modifiers::CTRL));
        assert!(matches_shortcut(
            "Ctrl+=",
            Key::Plus,
            Modifiers::CTRL
        ));
        assert!(matches_shortcut("Alt+M", Key::M, Modifiers::ALT));
        assert!(!matches_shortcut("", Key::M, Modifiers::NONE));
        assert!(matches_shortcut("Shift+PageUp", Key::PageUp, Modifiers::SHIFT));
        assert!(matches_shortcut("Shift+Home", Key::Home, Modifiers::SHIFT));
        assert!(matches_shortcut("Shift+End", Key::End, Modifiers::SHIFT));
    }

    #[test]
    fn format_egui_shortcut_round_trips_through_parser() {
        for (key, mods, expected) in [
            (Key::K, Modifiers::CTRL | Modifiers::SHIFT, "Ctrl+Shift+K"),
            (Key::Equals, Modifiers::CTRL, "Ctrl+="),
            (Key::PageUp, Modifiers::SHIFT, "Shift+PageUp"),
            (Key::F10, Modifiers::ALT, "Alt+F10"),
        ] {
            let formatted = format_egui_shortcut(key, mods).expect("formatted shortcut");
            assert_eq!(formatted, expected);
            assert!(matches_shortcut(&formatted, key, mods));
        }
    }

    #[test]
    fn recent_servers_records_all_urls_without_truncation() {
        let mut cfg = GuiConfig::default();
        for i in 1..=25 {
            assert!(cfg.record_server(&format!("https://host-{i}.ts.net:7681/")));
        }
        // Default 1 + 25 newly recorded = 26 entries, no truncation at 8
        assert_eq!(cfg.recent_servers.len(), 26);
        assert_eq!(cfg.recent_servers[0], "https://host-25.ts.net:7681");

        // Re-recording moves existing entry to front cleanly without duplicate
        assert!(cfg.record_server("  https://host-3.ts.net:7681/ "));
        assert_eq!(cfg.recent_servers.len(), 26);
        assert_eq!(cfg.recent_servers[0], "https://host-3.ts.net:7681");
        assert!(!cfg.record_server("https://host-3.ts.net:7681"));

        cfg.remove_recent_server("https://host-3.ts.net:7681/");
        assert_eq!(cfg.recent_servers.len(), 25);
        assert!(!cfg
            .recent_servers
            .contains(&"https://host-3.ts.net:7681".to_string()));
    }

    #[test]
    fn compact_server_label_strips_scheme_and_trailing_slash() {
        assert_eq!(
            GuiConfig::compact_server_label("https://zzlee-ttu.taila06758.ts.net:7681/"),
            "zzlee-ttu.taila06758.ts.net:7681"
        );
        assert_eq!(
            GuiConfig::compact_server_label("http://127.0.0.1:7681"),
            "127.0.0.1:7681"
        );
        assert_eq!(
            GuiConfig::compact_server_label("  localhost:7681/ "),
            "localhost:7681"
        );
    }

    #[test]
    fn sidebar_pinned_defaults_true_for_legacy_json_and_round_trips() {
        let legacy: GuiConfig = serde_json::from_str("{}").expect("deserialize legacy json");
        assert!(legacy.sidebar_pinned);

        let mut unpinned = legacy;
        unpinned.sidebar_pinned = false;
        let json = serde_json::to_string(&unpinned).expect("serialize config");
        let round_tripped: GuiConfig = serde_json::from_str(&json).expect("deserialize round trip");
        assert!(!round_tripped.sidebar_pinned);
    }
}
