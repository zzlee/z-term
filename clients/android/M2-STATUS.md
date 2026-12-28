# M2 STATUS — Android GUI (clients/android)

Branch: `feat/android-gui` (no push, no merge). Device: Redmi Note 12 Pro (22101316G), Android 14, adb over LAN/tailnet.
Brief: `~/android-dev/m2-brief.md`. M1 state: `M1-STATUS.md`. Evidence: `docs/m2-shots/`.
Constraints honored: server/daemon not restarted; other live sessions untouched (tests use self-created sessions, cleaned up); shutdown never executed against the real server.

## Item 1 — UI visual alignment with rust-gui — DONE, verified

Reference sources ported: `clients/rust-gui/src/themes.rs` (6 palettes, exact RGB), `extra_keys.rs` (4 layouts + `apply_modifiers_to_input`), `app.rs` (`draw_sidebar_contents`, `draw_topbar`, `draw_extra_keys`, owner/task glyphs).

- **Themes.kt**: full `ThemePalette` (ui_bg/surface/elevated/border/accent/text/muted + term bg/fg/cursor + ansi[16]) for all six themes: termux, dracula, tokyoNight, gruvbox, nord, solarizedDark. Chrome follows via `MaterialTheme(paletteColorScheme(palette))` + `LocalPalette`; terminal via `TerminalEmulator.applyColorScheme` (live on change).
- **List rows**: rust-gui sidebar semantics — transparent rows, active row = `ui_surface_elevated` + 1px accent border (radius 6), owner icon drawn with Canvas (person / robot chips), `[idx] title` bold + task-state glyph chip, muted meta subline (`z-tasks · tmux · proc · CxR` / `已結束 (code)`), 3dp row spacing; group header `▾/▸ title` + right-aligned `N ◈ R ! W` counts; sidebar header `z-term` accent + `● 已連線/重連中` + session count + ⚙; new-session (accent fill, black text) + failsafe button row; ServerBar restyled to surface/border palette. Shots: `01_list_aligned.png`, `06_landscape_two_column.png`.
- **Top bar (terminal)**: `← list` + session pill (`[idx] title · proc`, elevated surface + border + radius 10; long-press = IME compose fallback as M1) + `🖥 server` + ● status dot (accent=connected, red otherwise, matching rust-gui) + ⌨ (layout cycle) + A+/A- + 📋 paste + ⚙. Phone-width compromise: server label capped at 90dp with ellipsis, paste as icon; on landscape both get room (`06`). Shots: `02`, `06`.
- **Extra keys**: four layouts ported verbatim (Default 2×8, Coding 2×8, Compact 1×8, Hidden); flat keys (26–30dp, radius 4, `ui_surface_elevated` fill, `ui_border` stroke, active = accent fill + black text); sequences encoded by ported `applyModifiers` (ctrl/alt/shift CSI encoding, shift symbol map, ctrl letter mapping). Sticky: single-click arms (consumed by next key, rust-gui semantics), double-tap/long-press locks (persists across uses, unlocks by repeating). ⌨ cycles DEFAULT→CODING→COMPACT→HIDDEN, persisted. Shots: `02` (default), `03` (coding), `04` (compact), `05` (hidden), `13_sticky_ctrl_locked.png` (CTRL locked = accent fill, still filled after one key use).
- **Landscape two-column**: `screenWidthDp > screenHeightDp` → list left (0.9 weight) + terminal right (1.1 weight), shared `SessionsController`; portrait keeps single-column. Shot: `06`.
- **Six themes**: shots `07`–`12` (termux, dracula, tokyoNight, gruvbox, nord, solarizedDark), each showing chrome + terminal palette applied live.

Verified on device: all shots above; layout cycling; sticky lock persistence; theme live-switch.
Unverified / deviations: A+/A- change `initialFontSize`, applied on next terminal open (termlib has no live font-set API); pill renders title+badge in one text run (multi-color badge needs annotated string, deferred); locked-vs-armed distinction verified by fill persistence only (no unit tests for `applyModifiers` on JVM yet — ported 1:1 from rust-gui's tested code).

## Item 2 — Session management — IN PROGRESS

(planned: rename/restart/close with rust-gui permission rules + confirm dialogs + long-press menu; endpoints PATCH /api/sessions/:id, POST …/restart, DELETE /api/sessions/:id)

## Items 3–6 — not started
