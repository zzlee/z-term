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

## Item 2 — Session management — DONE, verified

- Endpoints wired: `PATCH /api/sessions/:id` (rename), `POST /api/sessions/:id/restart`, `DELETE /api/sessions/:id` (close), via `ZTermClient.request` + `SessionsController` wrappers (refresh after each).
- Long-press on a row opens an action menu with rust-gui permission rules: personal → ✎ rename + ✕ close (+ ↻ restart when exited); managed live → close hidden with note 「live managed session 不可關閉（由 dispatcher 管理）」; managed exited → ✕ close only. Close always goes through a confirm dialog.
- Rename dialog prefills the effective name (customName > oscTitle > name).
- New-session and failsafe buttons create sessions (`failsafe: true` flag verified server-side: session d95-5tjhr had `failsafe=true`, then deleted).
- Verified on device with self-created session 93 (d93-6qgbf, deleted afterwards):
  - `14_longpress_menu.png` personal menu (rename/close, no restart while alive)
  - `16_renamed_row.png` row shows custom name after UI rename (server confirmed `M2-RENAMED-UI`)
  - `18_close_confirm.png` + `19_closed.png` close confirm → session removed server-side
  - `20_failsafe_created.png` failsafe session created (then cleaned via DELETE)
- Note: restart (exited) path not live-tested — no exited personal session available without killing one of my own; code path identical to close/restart wrappers. Managed-rename correctly absent per rust-gui rules.
- Testing note: an early round of adb taps went to the wrong screen (device was inside session 80's read-only preview); the takeover guard blocked all input/resize, so the foreign session was untouched. Final verification used uiautomator bounds for dialog taps.

## Items 3–6 — not started

## Item 3 — Review strip — DONE, verified

- `ReviewStrip.kt`: port of rust-gui `draw_review_strip` — pending state shows a
  feedback field (≤1000 chars enforced with inline warning + disabled submit) plus
  ✓ 驗收通過 / ↺ 需要調整 buttons; decided state shows the state label in the task-state
  color plus the feedback (single line, ellipsized). Buttons disable while a request
  is in flight (with an 8s watchdog reset).
- Mounted under qualifying rows on the list and under the top bar of the terminal
  (terminal shows the strip only for managed sessions with reviewPending/review).
- `POST /api/sessions/:id/review` wired through `SessionsController.submitReview`;
  409 → 「複核衝突：伺服器狀態已變，已重新整理」, other errors → 「複核失敗：<msg>」.
- `SessionInfo` gained `reviewPending`; `ReviewDecision` gained `feedback`.
- No managed pending-review session exists on the server right now, so the UI path was
  verified with injected mock sessions (`--es mockReview 1` launch extra; mocks live in
  a separate list untouched by refresh()): `21_review_pending_mock.png` shows the pending
  strip (field + both buttons), the ◈ review task glyph on the row, the group count
  update, and the decided strip (已驗收 + feedback); `22_review_submit_error.png` shows
  the submit-failure toast (HTTP 404 for the mock id) with buttons disabled in flight.
- Not live-verified: the 409 conflict toast and a real successful review submit — both
  need a server-side managed session in review state.

## Item 4 — Server ops (snapshot / restore / shutdown) — DONE, verified

- Ops row under the server bar on the list: 📸 快照 / ♻ 還原 / ⏻ 關閉全部 (danger red border),
  mirroring rust-gui's sidebar snapshot/restore buttons + footer shutdown button.
- `ZTermClient.sessionAction` POSTs `/api/snapshot|restore|shutdown`; result JSON is parsed
  for toasts: snapshot → 「快照已存：N 個 session」; restore → 「還原：restored N · skipped M」;
  shutdown → 「已關閉：快照已存（N 個 session）」; failures → 「…失敗：<err>」.
- Shutdown goes through an AlertDialog (「關閉全部 session？」) explaining the effect, matching
  rust-gui's shutdown confirmation; cancel is the default.
- Verified without touching the X299 shutdown surface:
  - snapshot live against X299 (write-only, safe): `23_ops_snapshot_live.png` toast
    「快照已存：7 個 session」.
  - restore + shutdown against a local mock z-term server (python http.server on :7699 via
    `adb reverse`, app launched with `--es serverUrl http://127.0.0.1:7699`):
    `24_ops_restore_mock.png` toast 「還原：restored 2 · skipped 1」,
    `25_shutdown_confirm.png` confirm dialog, `26_ops_shutdown_mock.png` toast
    「已關閉：快照已存（3 個 session）」.
  - The mock was killed and `adb reverse` removed afterwards; X299 received no shutdown call.
- Not executed against X299: restore (would recreate sessions) and shutdown (kills all
  sessions) — intentionally, per brief.
