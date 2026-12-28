# M1 STATUS — Android GUI (clients/android)

Branch: `feat/android-gui` (no push, no merge). Device: Redmi Note 12 Pro (22101316G), Android 14, HyperOS, adb over tailnet/LAN.
Build: `./gradlew assembleDebug` (AGP 9.5.3 / Gradle 9.9.4 / compileSdk 37.1), install via `adb install -r`.
Evidence: `docs/m1-shots/` (numbered PNGs referenced below). Spike evidence: `docs/spike-shots/`, `SPIKE-STATUS.md`.

Scope note (user decision 2026-12-28): ZTERM_TOKEN deprioritized — no live server uses tokens; security relies on the tailnet. The optional token field + Keystore vault + 401 unlock dialog are implemented and kept, but no further effort is spent on them. Effort went to IME, session list, takeover guard.

## Item 1 — Vendored termlib + standard-keyboard IME mode — DONE, verified

- Vendored ConnectBot termlib **0.5.1** (tag without `v`) into `clients/android/termlib/` as an Android library module: Java sources verbatim, `res/`, prebuilt `libjni_cb_term.so` (arm64-v8a + x86_64 only; 32-bit ABIs dropped), upstream `LICENSE` (Apache-2.0). Provenance in `termlib/README-VENDOR.md`; local patches in `termlib/PATCHES.md`.
- Patch **P1** (only patch): `standardKeyboardMode` in `ImeInputView`/`Terminal` — when on, the IME view uses `TYPE_CLASS_TEXT | TYPE_TEXT_FLAG_NO_SUGGESTIONS` so commits go straight to the PTY (no in-app compose buffer, Enter = newline); the keyboard's own CN/EN globe switch is the only gate.
- App wiring: standard mode is the default; compose mode remains as fallback via **long-press on the terminal top-bar title** (Toast feedback). The old 「中文」 KeyButton was removed.
- Verified on device (`dumpsys input_method` shows `inputType=0x80001`):
  - bopomofo composing → commit reaches PTY: `10_standard_kbd_bopomofo.png`, `12_cjk_committed_to_pty.png`
  - globe switch to English + ASCII input: `11_globe_switch_english.png`, `13_ascii_regression.png`
  - compose fallback toggle: `14_compose_fallback_longpress.png`
- Unverified: long-usage CJK typing feel (hand-feel, not automatable); pinch-zoom gesture (termlib built-in, not exercised in M1).

## Item 2 — Server management + top-bar server dropdown — DONE, verified (token deprioritized)

- `ServerBar` on **both** list and terminal pages: status dot (green connected / yellow reconnecting / red down / red auth) + server display name + ▾; tap opens a bottom sheet with the recent-server list (most-recent-first, dedup, cap 10, persisted in DataStore) and 「管理伺服器…」/「設定…」 entries. Selecting a recents entry switches server immediately (client rebuilt, sessions re-fetched). Shots: `15_serverbar_list.png`, `16_serverbar_recents_sheet.png`, `20_terminal_serverbar.png`.
- Manage sheet: add / edit / delete entries, per-server token set/clear. HTTP/WS URLs show an explicit plaintext warning in the edit dialog: `17_manage_sheet.png`, `18_add_dialog_http_warning.png`.
- Token: optional per-server field; stored encrypted with an AndroidKeyStore AES-GCM key (`TokenVault`), ciphertext in DataStore; sent as `Authorization: Bearer` on REST + WebSocket. Round-trip verified on device (`19_token_saved_keystore.png` shows 「清 token」 state after save; cleared afterwards).
- 401 unlock dialog exists (`TokenUnlockDialog`, shown when any controller reports AUTH_REQUIRED). **Unverified live**: the dev server runs with auth disabled, so a real 401 cannot be provoked without restarting it (forbidden). Code path reviewed only.
- First launch seeds the default Tailscale server into recents.

## Item 3 — Session list watch layer — DONE, verified (two sub-features unverified live)

Mirrors `clients/rust-gui/src/session_groups.rs` + `session_indicators.rs`:
- Personal (unmanaged) sessions first, then groups keyed `agent:conversationId` (managed with dispatcher), then 「未分組」 for managed-without-dispatcher; group title `label · Agent · …last8(id)`; ungrouped collapsed by default, collapse state persisted (DataStore) — `25_list_groups.png`, `26_ungrouped_expanded.png`.
- Task-state glyph chips with rust-gui symbols/colors (◔ ▶ ! ◈ ✓ ↺ ✕, 7 colors), parsed from the leading `[狀態]` bracket of managed sessions; accepted/needs-changes review decisions replace the bracket label.
- Card subline = `z-tasks · [tmux · ]proc · COLSxROWS` or `已結束 (code)`; live effective title (customName > oscTitle > name) updated by the events WS.
- Pull-to-refresh on the list (`PullToRefreshBox`).
- Verified: grouping/collapse/meta glyphs render for the current server's sessions (`25`, `26`); live title updates (session rows reflect OSC titles).
- **Unverified live**: group badges 「複核 n / 等待 n」 and named-group titles — the dev server currently has no managed sessions with a dispatcher, so no named group exists to screenshot. Logic mirrors the Rust implementation 1:1 (including its unit-test expectations).
- **Unverified live**: the pull-to-refresh gesture itself (refresh() path exercised via reconnects/creations).

## Item 4 — Takeover guard / read-only preview — DONE, verified

- Sessions with `cols >= 100` open **read-only**: no soft keyboard, no extra-keys row, `sendInput`/`sendResize` gated in `TerminalController`; scrollback selection/scroll still work.
- Banner: 「桌面尺寸 164×50 — 點此接管操作」; tap takes over (keyboard + extra keys return, input enabled). Phone-sized sessions (e.g. 60×31) open interactive directly.
- Verified with a purpose-created 164×50 session (id `d92-k6baf`, deleted afterwards): `27_readonly_banner_164x50.png` (banner, no keyboard), `28_takeover_input_ok.png` (after tap: banner gone, typed `echo …-ok` executed by the PTY).
- Note: takeover does **not** resize the session (desktop viewers keep their size); input is sent at the session's current size. Documented as intended for M1.

## Item 5 — Connection resilience — DONE, mostly verified

- Terminal WS: `since` catch-up reconnect with exponential backoff, full-snapshot resync on seq gap, 20s ping + 60s watchdog, `lastError` cleared on successful open (all spike-verified; re-confirmed here: `22_dracula_terminal.png` shows connected with no stale error).
- Events WS: added backoff reconnect (previously polling-only after a drop) with attempt counter reset on success.
- Proactive reconnect on app resume (`ON_RESUME` observer in both screens).
- **Bug found & fixed during device testing**: the resume observer raced `start()` and cancelled the freshly opened socket ("Socket closed" retry flicker). Fixed with a `connectScheduled` flag so proactive reconnect never races a live or in-flight connect; retest shows clean connect on open (`22`, `f_05`/`24_font16_terminal.png`).
- Unverified live: real network transition (wifi off/on) and server-side restart while attached (would disturb the shared dev server); backoff numbers exercised indirectly via spike disconnect tests (`docs/spike-shots/26_reconnect3.png`, `27_reconnect4.png`).

## Item 6 — Basic settings (themes, font size) — DONE, verified

- Themes: Termux Default + Dracula palettes (`Themes.kt`, mirroring rust-gui `themes.rs` entries), applied via termlib `TerminalEmulator.applyColorScheme` at emulator creation and live on change; plus `backgroundColor`/`foregroundColor` on the Terminal composable.
- Font size: 8–20 sp stepper in the settings sheet, persisted (DataStore), passed as `initialFontSize`; **applies on next terminal open** (documented in the sheet UI).
- Settings sheet reachable from the server dropdown sheet (「設定…」): theme rows with swatches + check, font stepper.
- Verified: Dracula applied to an open terminal (`22_dracula_terminal.png`), font 16 sp after reopen (`23_settings_font16.png`, `24_font16_terminal.png`), both persisted across app restarts (DataStore).
- Unverified: the other four rust-gui themes (not ported; M2), live font resize without reopen.

## Known gaps / deferred

- 401 unlock dialog not live-verified (server auth off; restart forbidden).
- Named-group titles/badges not live-verified (no dispatcher sessions on dev server).
- SGR mouse / touch→mouse forwarding, in-terminal search: still out of scope (spike analysis; fork cost recorded in `SPIKE-STATUS.md`).
- `usesCleartextTraffic` retained for loopback/LAN fallback; must be removed before production.
- Portrait two-column / landscape layout split: M1 keeps single-column portrait + full-width terminal; landscape two-column is M2 per `~/android-dev/ui-milestones.md`.
