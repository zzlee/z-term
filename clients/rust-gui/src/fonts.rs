use crate::config::FontPreset;
use eframe::egui::{FontData, FontDefinitions, FontFamily};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

#[derive(Debug, Clone)]
struct MatchedFont {
    family: String,
    spacing: Option<u32>,
    path: PathBuf,
}

fn fc_match_meta(pattern: &str) -> Option<MatchedFont> {
    let out = Command::new("fc-match")
        .args(["-f", "%{family}\t%{spacing}\t%{file}", pattern])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let line = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let mut parts = line.splitn(3, '\t');
    let family = parts.next()?.trim().to_string();
    let spacing = parts.next()?.trim().parse::<u32>().ok();
    let path = PathBuf::from(parts.next()?.trim());
    path.exists().then_some(MatchedFont {
        family,
        spacing,
        path,
    })
}

fn family_matches(matched_family: &str, expected: &str) -> bool {
    let expected_lc = expected.trim().to_ascii_lowercase();
    matched_family
        .split(',')
        .any(|part| part.trim().to_ascii_lowercase() == expected_lc)
}

fn is_variable_font(path: &Path) -> bool {
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    name.contains("[wght]") || name.contains("-vf.")
}

fn match_exact_monospace(candidates: &[&str], style: &str) -> Option<(String, PathBuf)> {
    // Pass 1: exact family match, spacing >= 100 (FC_MONO), non-variable static font
    for &fam in candidates {
        let query = format!("{fam}:style={style}");
        let m = fc_match_meta(&query).or_else(|| (style == "Regular").then(|| fc_match_meta(fam)).flatten());
        if let Some(m) = m {
            if m.spacing.unwrap_or(0) >= 100
                && family_matches(&m.family, fam)
                && !is_variable_font(&m.path)
            {
                return Some((fam.to_string(), m.path));
            }
        }
    }
    // Pass 2: allow variable monospace font if no static match exists
    for &fam in candidates {
        let query = format!("{fam}:style={style}");
        let m = fc_match_meta(&query).or_else(|| (style == "Regular").then(|| fc_match_meta(fam)).flatten());
        if let Some(m) = m {
            if m.spacing.unwrap_or(0) >= 100 && family_matches(&m.family, fam) {
                return Some((fam.to_string(), m.path));
            }
        }
    }
    if style == "Regular" {
        if let Some(m) = fc_match_meta("monospace") {
            if m.spacing.unwrap_or(0) >= 100 {
                return Some((m.family, m.path));
            }
        }
        let fallback = [
            "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
            "/usr/share/fonts/truetype/noto/NotoSansMono-Regular.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
        ]
        .iter()
        .map(PathBuf::from)
        .find(|p| p.exists());
        return fallback.map(|p| ("DejaVu Sans Mono".to_string(), p));
    }
    None
}

fn match_exact_family(candidates: &[&str]) -> Option<PathBuf> {
    for &fam in candidates {
        if let Some(m) = fc_match_meta(fam) {
            if family_matches(&m.family, fam) {
                return Some(m.path);
            }
        }
    }
    None
}

fn load_font_bytes(path: &Path) -> Option<Arc<FontData>> {
    let bytes = fs::read(path).ok()?;
    Some(Arc::new(FontData::from_owned(bytes)))
}

pub fn build_font_definitions(preset: FontPreset) -> FontDefinitions {
    let mut fonts = FontDefinitions::default();
    let mono_candidates: &[&str] = match preset {
        FontPreset::Auto => &[
            "JetBrains Mono",
            "Fira Code",
            "Cascadia Mono",
            "DejaVu Sans Mono",
            "Noto Sans Mono",
            "Liberation Mono",
            "Ubuntu Sans Mono",
            "Ubuntu Mono",
        ],
        FontPreset::FiraCode => &[
            "Fira Code",
            "JetBrains Mono",
            "DejaVu Sans Mono",
            "Liberation Mono",
            "Ubuntu Mono",
        ],
        FontPreset::UbuntuMono => &[
            "Ubuntu Sans Mono",
            "Ubuntu Mono",
            "DejaVu Sans Mono",
            "Liberation Mono",
        ],
        FontPreset::DejaVuMono => &[
            "DejaVu Sans Mono",
            "Liberation Mono",
            "Noto Sans Mono",
            "Ubuntu Mono",
        ],
        FontPreset::SystemMono => &[
            "Noto Sans Mono",
            "Liberation Mono",
            "DejaVu Sans Mono",
            "Ubuntu Mono",
        ],
    };

    let mut chosen_mono_family = None;
    if let Some((fam_name, path)) = match_exact_monospace(mono_candidates, "Regular") {
        if let Some(data) = load_font_bytes(&path) {
            fonts.font_data.insert("zterm-mono".to_string(), data);
            if let Some(fam) = fonts.families.get_mut(&FontFamily::Monospace) {
                fam.insert(0, "zterm-mono".to_string());
            }
            chosen_mono_family = Some(fam_name);
        }
    }

    // Matching bold monospace font for Flags::BOLD cells
    let bold_fam_list: Vec<&str> = chosen_mono_family
        .as_deref()
        .into_iter()
        .chain(mono_candidates.iter().copied())
        .collect();
    let mut bold_chain = Vec::new();
    if let Some((_, bold_path)) = match_exact_monospace(&bold_fam_list, "Bold") {
        if let Some(data) = load_font_bytes(&bold_path) {
            fonts.font_data.insert("zterm-mono-bold".to_string(), data);
            bold_chain.push("zterm-mono-bold".to_string());
        }
    }
    if fonts.font_data.contains_key("zterm-mono") {
        bold_chain.push("zterm-mono".to_string());
    }

    let cjk_mono_path = match_exact_family(&[
        "Noto Sans Mono CJK TC",
        "Noto Sans Mono CJK SC",
        "Noto Sans Mono CJK JP",
    ]);
    if let Some(path) = cjk_mono_path {
        if let Some(data) = load_font_bytes(&path) {
            fonts.font_data.insert("zterm-cjk-mono".to_string(), data);
            if let Some(fam) = fonts.families.get_mut(&FontFamily::Monospace) {
                let insert_at = fam.len().min(1);
                fam.insert(insert_at, "zterm-cjk-mono".to_string());
            }
            bold_chain.push("zterm-cjk-mono".to_string());
        }
    }

    let ui_sans_path = match_exact_family(&["Ubuntu", "Noto Sans", "DejaVu Sans"]);
    if let Some(path) = ui_sans_path {
        if let Some(data) = load_font_bytes(&path) {
            fonts.font_data.insert("zterm-ui".to_string(), data);
            if let Some(fam) = fonts.families.get_mut(&FontFamily::Proportional) {
                fam.insert(0, "zterm-ui".to_string());
            }
        }
    }

    let cjk_ui_path = match_exact_family(&[
        "Noto Sans CJK TC",
        "Noto Sans CJK SC",
        "Noto Sans CJK JP",
    ]);
    if let Some(path) = cjk_ui_path {
        if let Some(data) = load_font_bytes(&path) {
            fonts.font_data.insert("zterm-cjk-ui".to_string(), data);
            if let Some(fam) = fonts.families.get_mut(&FontFamily::Proportional) {
                let insert_at = fam.len().min(1);
                fam.insert(insert_at, "zterm-cjk-ui".to_string());
            }
            if let Some(fam) = fonts.families.get_mut(&FontFamily::Monospace) {
                fam.push("zterm-cjk-ui".to_string());
            }
            bold_chain.push("zterm-cjk-ui".to_string());
        }
    }

    // Ensure DejaVu Sans symbol fallback for UI icons (☰ ✎ ✕ ↻ ⚙ ↓ ↑)
    let symbol_path = match_exact_family(&["DejaVu Sans"]).or_else(|| {
        let p = PathBuf::from("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf");
        p.exists().then_some(p)
    });
    if let Some(path) = symbol_path {
        if let Some(data) = load_font_bytes(&path) {
            fonts.font_data.insert("zterm-symbols".to_string(), data);
            if let Some(fam) = fonts.families.get_mut(&FontFamily::Proportional) {
                fam.push("zterm-symbols".to_string());
            }
            if let Some(fam) = fonts.families.get_mut(&FontFamily::Monospace) {
                fam.push("zterm-symbols".to_string());
            }
            bold_chain.push("zterm-symbols".to_string());
        }
    }

    if let Some(default_mono) = fonts.families.get(&FontFamily::Monospace).cloned() {
        for name in default_mono {
            if !bold_chain.contains(&name) {
                bold_chain.push(name);
            }
        }
    }
    fonts
        .families
        .insert(FontFamily::Name("mono-bold".into()), bold_chain);

    fonts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_true_monospace_font_not_proportional() {
        let mono = match_exact_monospace(
            &[
                "JetBrains Mono",
                "Fira Code",
                "DejaVu Sans Mono",
                "Noto Sans Mono",
                "Ubuntu Mono",
            ],
            "Regular",
        );
        if let Some((_, path)) = mono {
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            assert!(
                !name.starts_with("NotoSans-"),
                "must not fall back to proportional NotoSans: {name}"
            );
        }
        let defs = build_font_definitions(FontPreset::Auto);
        assert!(defs.families.contains_key(&FontFamily::Name("mono-bold".into())));
        let ubuntu_defs = build_font_definitions(FontPreset::UbuntuMono);
        assert!(ubuntu_defs
            .families
            .contains_key(&FontFamily::Name("mono-bold".into())));
    }
}
