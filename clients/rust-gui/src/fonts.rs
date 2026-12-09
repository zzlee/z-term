use crate::config::FontPreset;
use eframe::egui::{FontData, FontDefinitions, FontFamily, FontTweak};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

#[derive(Debug, Clone)]
struct FontFile {
    path: PathBuf,
    index: u32,
}

#[derive(Debug, Clone)]
struct MatchedFont {
    index: u32,
    family: String,
    spacing: Option<u32>,
    path: PathBuf,
}

fn fc_match_meta(pattern: &str) -> Option<MatchedFont> {
    let out = Command::new("fc-match")
        .args(["-f", "%{index}\t%{family}\t%{spacing}\t%{file}", pattern])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let line = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let mut parts = line.splitn(4, '\t');
    let index = parts.next()?.trim().parse::<u32>().unwrap_or(0);
    let family = parts.next()?.trim().to_string();
    let spacing = parts.next()?.trim().parse::<u32>().ok();
    let path = PathBuf::from(parts.next()?.trim());
    path.exists().then_some(MatchedFont {
        index,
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

fn match_exact_monospace(candidates: &[&str], style: &str) -> Option<(String, FontFile)> {
    // Pass 1: exact family match, spacing >= 100 (FC_MONO), non-variable static font
    for &fam in candidates {
        let query = format!("{fam}:style={style}");
        let m = fc_match_meta(&query).or_else(|| (style == "Regular").then(|| fc_match_meta(fam)).flatten());
        if let Some(m) = m {
            if m.spacing.unwrap_or(0) >= 100
                && family_matches(&m.family, fam)
                && !is_variable_font(&m.path)
            {
                return Some((
                    fam.to_string(),
                    FontFile {
                        path: m.path,
                        index: m.index,
                    },
                ));
            }
        }
    }
    // Pass 2: allow variable monospace font if no static match exists
    for &fam in candidates {
        let query = format!("{fam}:style={style}");
        let m = fc_match_meta(&query).or_else(|| (style == "Regular").then(|| fc_match_meta(fam)).flatten());
        if let Some(m) = m {
            if m.spacing.unwrap_or(0) >= 100 && family_matches(&m.family, fam) {
                return Some((
                    fam.to_string(),
                    FontFile {
                        path: m.path,
                        index: m.index,
                    },
                ));
            }
        }
    }
    if style == "Regular" {
        if let Some(m) = fc_match_meta("monospace") {
            if m.spacing.unwrap_or(0) >= 100 {
                return Some((
                    m.family,
                    FontFile {
                        path: m.path,
                        index: m.index,
                    },
                ));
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
        return fallback.map(|p| {
            (
                "DejaVu Sans Mono".to_string(),
                FontFile { path: p, index: 0 },
            )
        });
    }
    None
}

fn match_exact_family(candidates: &[&str]) -> Option<FontFile> {
    for &fam in candidates {
        if let Some(m) = fc_match_meta(fam) {
            if family_matches(&m.family, fam) {
                return Some(FontFile {
                    path: m.path,
                    index: m.index,
                });
            }
        }
    }
    None
}

#[derive(Debug, Clone, Copy)]
struct FontMetrics {
    ascent_em: f32,
    descent_em: f32,
    line_gap_em: f32,
    typo_descent_em: f32,
}

fn read_u16_be(bytes: &[u8], off: usize) -> Option<u16> {
    let slice = bytes.get(off..off.checked_add(2)?)?;
    Some(u16::from_be_bytes([slice[0], slice[1]]))
}

fn read_i16_be(bytes: &[u8], off: usize) -> Option<i16> {
    let slice = bytes.get(off..off.checked_add(2)?)?;
    Some(i16::from_be_bytes([slice[0], slice[1]]))
}

fn read_u32_be(bytes: &[u8], off: usize) -> Option<u32> {
    let slice = bytes.get(off..off.checked_add(4)?)?;
    Some(u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_opentype_metrics(bytes: &[u8], face_index: u32) -> Option<FontMetrics> {
    let sfnt_offset = if bytes.get(0..4) == Some(b"ttcf") {
        let num_fonts = read_u32_be(bytes, 8)?;
        if face_index >= num_fonts {
            return None;
        }
        let idx_off = 12usize.checked_add((face_index as usize).checked_mul(4)?)?;
        read_u32_be(bytes, idx_off)? as usize
    } else {
        0
    };

    let num_tables = read_u16_be(bytes, sfnt_offset.checked_add(4)?)? as usize;
    let dir_start = sfnt_offset.checked_add(12)?;

    let mut head_range = None;
    let mut hhea_range = None;
    let mut os2_range = None;

    for i in 0..num_tables {
        let rec = dir_start.checked_add(i.checked_mul(16)?)?;
        let tag = bytes.get(rec..rec.checked_add(4)?)?;
        let offset = read_u32_be(bytes, rec.checked_add(8)?)? as usize;
        let length = read_u32_be(bytes, rec.checked_add(12)?)? as usize;
        let end = offset.checked_add(length)?;
        if end > bytes.len() {
            continue;
        }
        match tag {
            b"head" => head_range = Some((offset, length)),
            b"hhea" => hhea_range = Some((offset, length)),
            b"OS/2" => os2_range = Some((offset, length)),
            _ => {}
        }
    }

    let (head_off, head_len) = head_range?;
    let (hhea_off, hhea_len) = hhea_range?;
    if head_len < 20 || hhea_len < 10 {
        return None;
    }

    let upm = read_u16_be(bytes, head_off.checked_add(18)?)?;
    if upm == 0 {
        return None;
    }
    let upm = f32::from(upm);

    let ascent_em = f32::from(read_i16_be(bytes, hhea_off.checked_add(4)?)?) / upm;
    let descent_em = f32::from(read_i16_be(bytes, hhea_off.checked_add(6)?)?) / upm;
    let line_gap_em = f32::from(read_i16_be(bytes, hhea_off.checked_add(8)?)?) / upm;

    let typo_descent_em = os2_range
        .and_then(|(off, len)| {
            (len >= 72)
                .then(|| read_i16_be(bytes, off.checked_add(70)?))
                .flatten()
        })
        .map_or(descent_em, |d| f32::from(d) / upm);

    Some(FontMetrics {
        ascent_em,
        descent_em,
        line_gap_em,
        typo_descent_em,
    })
}

/// Computes `FontTweak::y_offset_factor` so a CJK fallback font aligns vertically with the
/// primary font baseline instead of sitting low due to taller CJK metrics and ideograph descent.
fn compute_cjk_y_offset_factor(primary: FontMetrics, cjk: FontMetrics) -> f32 {
    let p_height = primary.ascent_em - primary.descent_em + primary.line_gap_em;
    let f_height = cjk.ascent_em - cjk.descent_em + cjk.line_gap_em;
    if p_height <= 0.0 || f_height <= 0.0 {
        return 0.0;
    }
    let epaint_baseline_shift =
        (cjk.ascent_em - 0.5 * f_height) - (primary.ascent_em - 0.5 * p_height);
    let ideograph_desc = (-cjk.typo_descent_em).clamp(0.0, 0.25);
    let desired_shift_em = -(epaint_baseline_shift + 0.65 * ideograph_desc);
    (desired_shift_em / f_height).clamp(-0.25, 0.25)
}

fn load_font_data(
    file: &FontFile,
    align_to: Option<FontMetrics>,
) -> Option<(Arc<FontData>, Option<FontMetrics>)> {
    let bytes = fs::read(&file.path).ok()?;
    let metrics = read_opentype_metrics(&bytes, file.index);
    let mut data = FontData::from_owned(bytes);
    data.index = file.index;
    if let (Some(primary), Some(cjk)) = (align_to, metrics) {
        data.tweak = FontTweak {
            y_offset_factor: compute_cjk_y_offset_factor(primary, cjk),
            ..Default::default()
        };
    }
    Some((Arc::new(data), metrics))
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
    let mut primary_mono_metrics = None;
    if let Some((fam_name, file)) = match_exact_monospace(mono_candidates, "Regular") {
        if let Some((data, metrics)) = load_font_data(&file, None) {
            fonts.font_data.insert("zterm-mono".to_string(), data);
            if let Some(fam) = fonts.families.get_mut(&FontFamily::Monospace) {
                fam.insert(0, "zterm-mono".to_string());
            }
            chosen_mono_family = Some(fam_name);
            primary_mono_metrics = metrics;
        }
    }

    // Matching bold monospace font for Flags::BOLD cells
    let bold_fam_list: Vec<&str> = chosen_mono_family
        .as_deref()
        .into_iter()
        .chain(mono_candidates.iter().copied())
        .collect();
    let mut bold_chain = Vec::new();
    if let Some((_, bold_file)) = match_exact_monospace(&bold_fam_list, "Bold") {
        if let Some((data, _)) = load_font_data(&bold_file, None) {
            fonts.font_data.insert("zterm-mono-bold".to_string(), data);
            bold_chain.push("zterm-mono-bold".to_string());
        }
    }
    if fonts.font_data.contains_key("zterm-mono") {
        bold_chain.push("zterm-mono".to_string());
    }

    let cjk_mono_file = match_exact_family(&[
        "Noto Sans Mono CJK TC",
        "Noto Sans Mono CJK SC",
        "Noto Sans Mono CJK JP",
    ]);
    if let Some(file) = cjk_mono_file {
        if let Some((data, _)) = load_font_data(&file, primary_mono_metrics) {
            fonts.font_data.insert("zterm-cjk-mono".to_string(), data);
            if let Some(fam) = fonts.families.get_mut(&FontFamily::Monospace) {
                let insert_at = fam.len().min(1);
                fam.insert(insert_at, "zterm-cjk-mono".to_string());
            }
            bold_chain.push("zterm-cjk-mono".to_string());
        }
    }

    let mut primary_ui_metrics = None;
    let ui_sans_file = match_exact_family(&["Ubuntu", "Noto Sans", "DejaVu Sans"]);
    if let Some(file) = ui_sans_file {
        if let Some((data, metrics)) = load_font_data(&file, None) {
            fonts.font_data.insert("zterm-ui".to_string(), data);
            if let Some(fam) = fonts.families.get_mut(&FontFamily::Proportional) {
                fam.insert(0, "zterm-ui".to_string());
            }
            primary_ui_metrics = metrics;
        }
    }

    let cjk_ui_file = match_exact_family(&[
        "Noto Sans CJK TC",
        "Noto Sans CJK SC",
        "Noto Sans CJK JP",
    ]);
    if let Some(file) = cjk_ui_file {
        if let Some((data, _)) = load_font_data(&file, primary_ui_metrics.or(primary_mono_metrics)) {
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
    let symbol_file = match_exact_family(&["DejaVu Sans"]).or_else(|| {
        let p = PathBuf::from("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf");
        p.exists().then_some(FontFile { path: p, index: 0 })
    });
    if let Some(file) = symbol_file {
        if let Some((data, _)) = load_font_data(&file, None) {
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
        if let Some((_, file)) = mono {
            let name = file.path.file_name().and_then(|n| n.to_str()).unwrap_or("");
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

    #[test]
    fn aligns_cjk_fallback_baseline_with_primary_mono() {
        let defs = build_font_definitions(FontPreset::Auto);
        if let Some(cjk_data) = defs.font_data.get("zterm-cjk-mono") {
            assert!(
                cjk_data.tweak.y_offset_factor < 0.0,
                "expected negative y_offset_factor to lift CJK glyphs, got {}",
                cjk_data.tweak.y_offset_factor
            );
        }

        let fonts = eframe::egui::epaint::text::Fonts::new(1.0, 2048, defs);
        let galley = fonts.layout_no_wrap(
            "E同".to_string(),
            eframe::egui::FontId::monospace(16.0),
            eframe::egui::Color32::WHITE,
        );
        let row = &galley.rows[0];
        let latin = row.glyphs.iter().find(|g| g.chr == 'E').expect("latin glyph");
        let cjk = row.glyphs.iter().find(|g| g.chr == '同').expect("cjk glyph");
        let latin_bottom = latin.pos.y + latin.uv_rect.offset.y + latin.uv_rect.size.y;
        let cjk_bottom = cjk.pos.y + cjk.uv_rect.offset.y + cjk.uv_rect.size.y;
        let diff = (cjk_bottom - latin_bottom).abs();
        assert!(
            diff <= 1.5,
            "expected CJK and Latin bottoms within 1.5px, got latin={latin_bottom}, cjk={cjk_bottom}, diff={diff}"
        );
    }
}
