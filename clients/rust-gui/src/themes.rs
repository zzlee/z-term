use alacritty_terminal::vte::ansi::{Color, NamedColor, Rgb};
use eframe::egui::Color32;

#[derive(Debug, Clone, Copy)]
pub struct ThemePalette {
    pub key: &'static str,
    pub label: &'static str,
    pub ui_bg: Color32,
    pub ui_surface: Color32,
    pub ui_surface_elevated: Color32,
    pub ui_border: Color32,
    pub ui_accent: Color32,
    pub ui_text: Color32,
    pub ui_muted: Color32,
    pub term_bg: Color32,
    pub term_fg: Color32,
    pub cursor: Color32,
    pub cursor_text: Color32,
    pub selection_bg: Color32,
    pub ansi: [Color32; 16],
}

const fn rgb(r: u8, g: u8, b: u8) -> Color32 {
    Color32::from_rgb(r, g, b)
}

const fn rgba(r: u8, g: u8, b: u8, a: u8) -> Color32 {
    Color32::from_rgba_premultiplied(
        ((r as u16 * a as u16) / 255) as u8,
        ((g as u16 * a as u16) / 255) as u8,
        ((b as u16 * a as u16) / 255) as u8,
        a,
    )
}

pub const THEMES: &[ThemePalette] = &[
    ThemePalette {
        key: "termux",
        label: "Termux Default",
        ui_bg: rgb(0x00, 0x00, 0x00),
        ui_surface: rgb(0x12, 0x12, 0x12),
        ui_surface_elevated: rgb(0x1d, 0x1d, 0x1d),
        ui_border: rgb(0x2a, 0x2a, 0x2a),
        ui_accent: rgb(0x4c, 0xaf, 0x50),
        ui_text: rgb(0xec, 0xef, 0xf1),
        ui_muted: rgb(0x90, 0xa4, 0xae),
        term_bg: rgb(0x00, 0x00, 0x00),
        term_fg: rgb(0xff, 0xff, 0xff),
        cursor: rgb(0xcc, 0xcc, 0xcc),
        cursor_text: rgb(0x00, 0x00, 0x00),
        selection_bg: rgba(0x4c, 0xaf, 0x50, 90),
        ansi: [
            rgb(0x00, 0x00, 0x00),
            rgb(0xcd, 0x31, 0x31),
            rgb(0x0d, 0xbc, 0x79),
            rgb(0xe5, 0xe5, 0x10),
            rgb(0x24, 0x72, 0xc8),
            rgb(0xbc, 0x3f, 0xbc),
            rgb(0x11, 0xa8, 0xcd),
            rgb(0xe5, 0xe5, 0xe5),
            rgb(0x66, 0x66, 0x66),
            rgb(0xf1, 0x4c, 0x4c),
            rgb(0x23, 0xd1, 0x8b),
            rgb(0xf5, 0xf5, 0x43),
            rgb(0x3b, 0x8e, 0xea),
            rgb(0xd6, 0x70, 0xd6),
            rgb(0x29, 0xb8, 0xdb),
            rgb(0xff, 0xff, 0xff),
        ],
    },
    ThemePalette {
        key: "dracula",
        label: "Dracula",
        ui_bg: rgb(0x19, 0x1a, 0x21),
        ui_surface: rgb(0x21, 0x22, 0x2c),
        ui_surface_elevated: rgb(0x28, 0x2a, 0x36),
        ui_border: rgb(0x44, 0x47, 0x5a),
        ui_accent: rgb(0xbd, 0x93, 0xf9),
        ui_text: rgb(0xf8, 0xf8, 0xf2),
        ui_muted: rgb(0x62, 0x72, 0xa4),
        term_bg: rgb(0x28, 0x2a, 0x36),
        term_fg: rgb(0xf8, 0xf8, 0xf2),
        cursor: rgb(0xf8, 0xf8, 0xf2),
        cursor_text: rgb(0x28, 0x2a, 0x36),
        selection_bg: rgba(0x44, 0x47, 0x5a, 190),
        ansi: [
            rgb(0x21, 0x22, 0x2c),
            rgb(0xff, 0x55, 0x55),
            rgb(0x50, 0xfa, 0x7b),
            rgb(0xf1, 0xfa, 0x8c),
            rgb(0xbd, 0x93, 0xf9),
            rgb(0xff, 0x79, 0xc6),
            rgb(0x8b, 0xe9, 0xfd),
            rgb(0xf8, 0xf8, 0xf2),
            rgb(0x62, 0x72, 0xa4),
            rgb(0xff, 0x6e, 0x6e),
            rgb(0x69, 0xff, 0x94),
            rgb(0xff, 0xff, 0xa5),
            rgb(0xd6, 0xac, 0xff),
            rgb(0xff, 0x92, 0xdf),
            rgb(0xa4, 0xff, 0xff),
            rgb(0xff, 0xff, 0xff),
        ],
    },
    ThemePalette {
        key: "tokyoNight",
        label: "Tokyo Night",
        ui_bg: rgb(0x13, 0x14, 0x1c),
        ui_surface: rgb(0x1a, 0x1b, 0x26),
        ui_surface_elevated: rgb(0x24, 0x28, 0x3b),
        ui_border: rgb(0x33, 0x39, 0x52),
        ui_accent: rgb(0x7a, 0xa2, 0xf7),
        ui_text: rgb(0xc0, 0xca, 0xf5),
        ui_muted: rgb(0x56, 0x5f, 0x89),
        term_bg: rgb(0x1a, 0x1b, 0x26),
        term_fg: rgb(0xc0, 0xca, 0xf5),
        cursor: rgb(0xc0, 0xca, 0xf5),
        cursor_text: rgb(0x1a, 0x1b, 0x26),
        selection_bg: rgba(0x7a, 0xa2, 0xf7, 72),
        ansi: [
            rgb(0x15, 0x16, 0x1e),
            rgb(0xf7, 0x76, 0x8e),
            rgb(0x9e, 0xce, 0x6a),
            rgb(0xe0, 0xaf, 0x68),
            rgb(0x7a, 0xa2, 0xf7),
            rgb(0xbb, 0x9a, 0xf7),
            rgb(0x7d, 0xcf, 0xff),
            rgb(0xa9, 0xb1, 0xd6),
            rgb(0x41, 0x48, 0x68),
            rgb(0xf7, 0x76, 0x8e),
            rgb(0x9e, 0xce, 0x6a),
            rgb(0xe0, 0xaf, 0x68),
            rgb(0x7a, 0xa2, 0xf7),
            rgb(0xbb, 0x9a, 0xf7),
            rgb(0x7d, 0xcf, 0xff),
            rgb(0xc0, 0xca, 0xf5),
        ],
    },
    ThemePalette {
        key: "gruvbox",
        label: "Gruvbox Dark",
        ui_bg: rgb(0x1d, 0x20, 0x21),
        ui_surface: rgb(0x28, 0x28, 0x28),
        ui_surface_elevated: rgb(0x3c, 0x38, 0x36),
        ui_border: rgb(0x50, 0x49, 0x45),
        ui_accent: rgb(0xb8, 0xbb, 0x26),
        ui_text: rgb(0xeb, 0xdb, 0xb2),
        ui_muted: rgb(0xa8, 0x99, 0x84),
        term_bg: rgb(0x28, 0x28, 0x28),
        term_fg: rgb(0xeb, 0xdb, 0xb2),
        cursor: rgb(0xeb, 0xdb, 0xb2),
        cursor_text: rgb(0x28, 0x28, 0x28),
        selection_bg: rgba(0xd7, 0x99, 0x21, 78),
        ansi: [
            rgb(0x28, 0x28, 0x28),
            rgb(0xcc, 0x24, 0x1d),
            rgb(0x98, 0x97, 0x1a),
            rgb(0xd7, 0x99, 0x21),
            rgb(0x45, 0x85, 0x88),
            rgb(0xb1, 0x62, 0x86),
            rgb(0x68, 0x9d, 0x6a),
            rgb(0xa8, 0x99, 0x84),
            rgb(0x92, 0x83, 0x74),
            rgb(0xfb, 0x49, 0x34),
            rgb(0xb8, 0xbb, 0x26),
            rgb(0xfa, 0xbd, 0x2f),
            rgb(0x83, 0xa5, 0x98),
            rgb(0xd3, 0x86, 0x9b),
            rgb(0x8e, 0xc0, 0x7c),
            rgb(0xeb, 0xdb, 0xb2),
        ],
    },
    ThemePalette {
        key: "nord",
        label: "Nord",
        ui_bg: rgb(0x24, 0x29, 0x33),
        ui_surface: rgb(0x2e, 0x34, 0x40),
        ui_surface_elevated: rgb(0x3b, 0x42, 0x52),
        ui_border: rgb(0x4c, 0x56, 0x6a),
        ui_accent: rgb(0x88, 0xc0, 0xd0),
        ui_text: rgb(0xec, 0xef, 0xf4),
        ui_muted: rgb(0x9a, 0xa5, 0xb9),
        term_bg: rgb(0x2e, 0x34, 0x40),
        term_fg: rgb(0xd8, 0xde, 0xe9),
        cursor: rgb(0xd8, 0xde, 0xe9),
        cursor_text: rgb(0x2e, 0x34, 0x40),
        selection_bg: rgba(0x88, 0xc0, 0xd0, 72),
        ansi: [
            rgb(0x3b, 0x42, 0x52),
            rgb(0xbf, 0x61, 0x6a),
            rgb(0xa3, 0xbe, 0x8c),
            rgb(0xeb, 0xcb, 0x8b),
            rgb(0x81, 0xa1, 0xc1),
            rgb(0xb4, 0x8e, 0xad),
            rgb(0x88, 0xc0, 0xd0),
            rgb(0xe5, 0xe9, 0xf0),
            rgb(0x4c, 0x56, 0x6a),
            rgb(0xbf, 0x61, 0x6a),
            rgb(0xa3, 0xbe, 0x8c),
            rgb(0xeb, 0xcb, 0x8b),
            rgb(0x81, 0xa1, 0xc1),
            rgb(0xb4, 0x8e, 0xad),
            rgb(0x8f, 0xbc, 0xbb),
            rgb(0xec, 0xef, 0xf4),
        ],
    },
    ThemePalette {
        key: "solarizedDark",
        label: "Solarized Dark",
        ui_bg: rgb(0x00, 0x21, 0x2b),
        ui_surface: rgb(0x00, 0x2b, 0x36),
        ui_surface_elevated: rgb(0x07, 0x36, 0x42),
        ui_border: rgb(0x16, 0x4c, 0x5a),
        ui_accent: rgb(0x2a, 0xa1, 0x98),
        ui_text: rgb(0x93, 0xa1, 0xa1),
        ui_muted: rgb(0x65, 0x7b, 0x83),
        term_bg: rgb(0x00, 0x2b, 0x36),
        term_fg: rgb(0x83, 0x94, 0x96),
        cursor: rgb(0x93, 0xa1, 0xa1),
        cursor_text: rgb(0x00, 0x2b, 0x36),
        selection_bg: rgba(0x2a, 0xa1, 0x98, 78),
        ansi: [
            rgb(0x07, 0x36, 0x42),
            rgb(0xdc, 0x32, 0x2f),
            rgb(0x85, 0x99, 0x00),
            rgb(0xb5, 0x89, 0x00),
            rgb(0x26, 0x8b, 0xd2),
            rgb(0xd3, 0x36, 0x82),
            rgb(0x2a, 0xa1, 0x98),
            rgb(0xee, 0xe8, 0xd5),
            rgb(0x00, 0x2b, 0x36),
            rgb(0xcb, 0x4b, 0x16),
            rgb(0x58, 0x6e, 0x75),
            rgb(0x65, 0x7b, 0x83),
            rgb(0x83, 0x94, 0x96),
            rgb(0x6c, 0x71, 0xc4),
            rgb(0x93, 0xa1, 0xa1),
            rgb(0xfd, 0xf6, 0xe3),
        ],
    },
];

pub fn find_theme(key: &str) -> &'static ThemePalette {
    THEMES
        .iter()
        .find(|t| t.key == key)
        .unwrap_or(&THEMES[0])
}

pub fn indexed_color(idx: u8, palette: &ThemePalette) -> Color32 {
    if idx < 16 {
        return palette.ansi[idx as usize];
    }
    if idx < 232 {
        let i = idx - 16;
        let r = i / 36;
        let g = (i % 36) / 6;
        let b = i % 6;
        let level = |v: u8| if v == 0 { 0 } else { 55 + v * 40 };
        return Color32::from_rgb(level(r), level(g), level(b));
    }
    let gray = 8 + (idx - 232) * 10;
    Color32::from_rgb(gray, gray, gray)
}

pub fn dim_color(c: Color32) -> Color32 {
    Color32::from_rgb(
        ((c.r() as u16 * 2) / 3) as u8,
        ((c.g() as u16 * 2) / 3) as u8,
        ((c.b() as u16 * 2) / 3) as u8,
    )
}

pub fn resolve_color(color: Color, palette: &ThemePalette, is_dim: bool) -> Color32 {
    let resolved = match color {
        Color::Spec(Rgb { r, g, b }) => Color32::from_rgb(r, g, b),
        Color::Indexed(idx) => indexed_color(idx, palette),
        Color::Named(named) => match named {
            NamedColor::Black => palette.ansi[0],
            NamedColor::Red => palette.ansi[1],
            NamedColor::Green => palette.ansi[2],
            NamedColor::Yellow => palette.ansi[3],
            NamedColor::Blue => palette.ansi[4],
            NamedColor::Magenta => palette.ansi[5],
            NamedColor::Cyan => palette.ansi[6],
            NamedColor::White => palette.ansi[7],
            NamedColor::BrightBlack => palette.ansi[8],
            NamedColor::BrightRed => palette.ansi[9],
            NamedColor::BrightGreen => palette.ansi[10],
            NamedColor::BrightYellow => palette.ansi[11],
            NamedColor::BrightBlue => palette.ansi[12],
            NamedColor::BrightMagenta => palette.ansi[13],
            NamedColor::BrightCyan => palette.ansi[14],
            NamedColor::BrightWhite => palette.ansi[15],
            NamedColor::Foreground => palette.term_fg,
            NamedColor::Background => palette.term_bg,
            NamedColor::Cursor => palette.cursor,
            NamedColor::DimBlack => dim_color(palette.ansi[0]),
            NamedColor::DimRed => dim_color(palette.ansi[1]),
            NamedColor::DimGreen => dim_color(palette.ansi[2]),
            NamedColor::DimYellow => dim_color(palette.ansi[3]),
            NamedColor::DimBlue => dim_color(palette.ansi[4]),
            NamedColor::DimMagenta => dim_color(palette.ansi[5]),
            NamedColor::DimCyan => dim_color(palette.ansi[6]),
            NamedColor::DimWhite => dim_color(palette.ansi[7]),
            NamedColor::BrightForeground => palette.ansi[15],
            NamedColor::DimForeground => dim_color(palette.term_fg),
        },
    };
    if is_dim {
        dim_color(resolved)
    } else {
        resolved
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_themes_and_256_palette() {
        assert_eq!(find_theme("dracula").label, "Dracula");
        assert_eq!(find_theme("nonexistent").key, "termux");
        let p = find_theme("termux");
        assert_eq!(indexed_color(196, p), Color32::from_rgb(255, 0, 0));
        assert_eq!(indexed_color(232, p), Color32::from_rgb(8, 8, 8));
    }
}
