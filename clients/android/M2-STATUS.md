# M2 STATUS — Android GUI (clients/android)

Branch: `feat/android-gui` (pushed through `48645b2`; no merge). Device: Redmi Note 12 Pro (22101316G), Android 14, adb over LAN/tailnet.
Brief: `~/android-dev/m2-brief.md`. M1 state: `M1-STATUS.md`. Evidence: `docs/m2-shots/`.
Constraints honored: server/daemon not restarted; other live sessions untouched (tests use self-created sessions, cleaned up); shutdown never executed against the real server.

## M2 overall (as of 2026-12-28 night)

| # | Item | Code | Build | Unit tests | Device verification |
|---|------|------|-------|------------|---------------------|
| 1 | UI visual alignment | done | done | — | done (shots 01–13) |
| 2 | Session management | done | done | — | done (shots 14–20) |
| 3 | Review strip | done | done | — | done via mocks (shots 21–22) |
| 4 | Server ops | done | done | — | done (shots 23–26) |
| 5 | Input / clipboard | done | done | — | PENDING (queue below) |
| 6 | Settings completion | done | done | 18/18 pass | PENDING (queue below) |

Commits on `feat/android-gui`: `fcf4839` (item 1), `f961112` (item 2), `259a9e1` (item 3),
`0f1894e` (item 4), `1e4e51a` (items 5+6, see note at the end of this file). Not pushed,
not merged. The phone's adb access closes tonight; items 5–6 device verification and the
regression pass are queued in「Device verification queue」for a single pass tomorrow.

## Item 1 — UI visual alignment with rust-gui — DONE, verified

Reference sources ported: `clients/rust-gui/src/themes.rs` (6 palettes, exact RGB), `extra_keys.rs` (4 layouts + `apply_modifiers_to_input`), `app.rs` (`draw_sidebar_contents`, `draw_topbar`, `draw_extra_keys`, owner/task glyphs).

- **Themes.kt**: full `ThemePalette` (ui_bg/surface/elevated/border/accent/text/muted + term bg/fg/cursor + ansi[16]) for all six themes: termux, dracula, tokyoNight, gruvbox, nord, solarizedDark. Chrome follows via `MaterialTheme(paletteColorScheme(palette))` + `LocalPalette`; terminal via `TerminalEmulator.applyColorScheme` (live on change).
- **List rows**: rust-gui sidebar semantics — transparent rows, active row = `ui_surface_elevated` + 1px accent border (radius 6), owner icon drawn with Canvas (person / robot chips), `[idx] title` bold + task-state glyph chip, muted meta subline (`z-tasks · tmux · proc · CxR` / `已結束 (code)`), 3dp row spacing; group header `▾/▸ title` + right-aligned `N ◈ R ! W` counts; sidebar header `z-term` accent + `● 已連線/重連中` + session count + ⚙; new-session (accent fill, black text) + failsafe button row; ServerBar restyled to surface/border palette. Shots: `01_list_aligned.png`, `06_landscape_two_column.png`.
- **Top bar (terminal)**: `← list` + session pill (`[idx] title · proc`, elevated surface + border + radius 10; long-press = IME compose fallback as M1) + `🖥 server` + ● status dot (accent=connected, red otherwise, matching rust-gui) + ⌨ (layout cycle) + A+/A- + 📋 paste + ⚙. Phone-width compromise: server label capped at 90dp with ellipsis, paste as icon; on landscape both get room (`06`). Shots: `02`, `06`.
- **Extra keys**: four layouts ported verbatim (Default 2×8, Coding 2×8, Compact 1×8, Hidden); flat keys (26–30dp, radius 4, `ui_surface_elevated` fill, `ui_border` stroke, active = accent fill + black text); sequences encoded by ported `applyModifiers` (ctrl/alt/shift CSI encoding, shift symbol map, ctrl letter mapping). Sticky: single-click arms (consumed by next key, rust-gui semantics), double-tap/long-press locks (persists across uses, unlocks by repeating). ⌨ cycles DEFAULT→CODING→COMPACT→HIDDEN, persisted. Shots: `02` (default), `03` (coding), `04` (compact), `05` (hidden), `13_sticky_ctrl_locked.png` (CTRL locked = accent fill, still filled after one key use).
- **Landscape two-column**: `screenWidthDp > screenHeightDp` → list left (0.9 weight) + terminal right (1.1 weight), shared `SessionsController`; portrait keeps single-column. Shot: `06`.
- **Six themes**: shots `07`–`12` (termux, dracula, tokyoNight, gruvbox, nord, solarizedDark), each showing chrome + terminal palette applied live.

Verified on device: all shots above; layout cycling; sticky lock persistence; theme live-switch.
Unverified / deviations: A+/A- change `initialFontSize`, applied on next terminal open (termlib has no live font-set API); pill renders title+badge in one text run (multi-color badge needs annotated string, deferred); locked-vs-armed distinction verified by fill persistence only; `applyModifiers` now covered by JVM unit tests (ExtraKeysTest, item 6).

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

## Item 5 — Input / clipboard — CODE DONE, build verified, device verification PENDING

- Bracketed paste: 📋 top-bar button and IME paste (`onPasteRequest`) now queue through
  termlib `TerminalEmulator.pasteText()` (FIFO + bracketed-paste honoring) instead of raw
  sends; empty clipboard toasts 「剪貼簿是空的」; read-only preview blocks paste with a toast.
- Share intents: manifest gains `ACTION_SEND` filters (`text/plain` and `*/*`);
  `MainActivity.extractSharedText()` accepts EXTRA_TEXT or a UTF-8 stream ≤256KB
  (binary/NUL bytes and oversize payloads rejected). Shared text is held as `sharedPaste`
  and pasted into the terminal when it opens (gated by the read-only takeover guard;
  effect keys include `readOnly` so taking over still triggers the paste).
- OSC 52: `TerminalEmulatorFactory.create(onClipboardCopy = …)` wired — the copied data
  goes to the Android clipboard and toasts 「OSC 52：已複製 N 字元」.
- Tap-to-open URLs: `Terminal(onHyperlinkClick = …)` + `autoDetectUrls = true`; tapping an
  OSC 8 or auto-detected URL fires ACTION_VIEW and toasts 「開啟連結：…」.
- `27_share_paste.png` on disk was captured BEFORE the readOnly-keys fix and is stale;
  re-shoot together with the rest of the pending queue below.
- Test session d96-e870p deleted via curl after the share test.

## Item 6 — Settings completion — CODE DONE + unit tests, device verification PENDING

- Settings sheet extended (all persisted in DataStore): cursor shape (方塊/底線/竖線) +
  blink switch; bell (視覺/關閉); scrollback lines (1000/5000/20000/50000); language
  (繁體中文/English); immersive mode switch; read-only 16-row external-keyboard shortcut
  table mirroring rust-gui `ShortcutConfig::default()`.
- Wiring: cursor shape/blink + scrollback go through `TerminalEmulatorFactory.create`
  (applied on next terminal open, noted in the UI); bell VISUAL drives a 180ms white flash
  overlay on the terminal, OFF ignores `onBell`; immersive hides/shows system bars via
  WindowCompat on toggle.
- Language: new `L10n.kt` zh-TW/en table applied to the settings sheet + shortcut labels.
  Full-surface i18n (list/terminal/dialogs) is DEFERRED to M3.
- Copy-on-select: DEFERRED to M3. termlib 0.5.1's `SelectionController` only exposes the
  destructive `copySelection()` (clears the highlight) and has no selection-end event, so
  auto-copy would destroy in-progress selections; needs a termlib patch or upstream API.
- Unit tests (JVM, `./gradlew :app:testDebugUnitTest`): 18 tests, 0 failures —
  ExtraKeysTest (12: modifier encoding incl. CSI modifier codes, backtab, ctrl control
  codes, alt prefix, layout sizes) + ModelsTest (6: name priority, task-state brackets,
  review override, grouping, meta formatting).

## Device verification queue (pending — phone adb unavailable tonight)

Install the current APK (`app/build/outputs/apk/debug/app-debug.apk`, built from this tree)
and verify in one pass; capture into docs/m2-shots:

1. Share text (ACTION_SEND) → open own session → 「已貼上共用內容」 toast + text at prompt
   (re-shoot `27_share_paste.png`); take-over-then-share still pastes.
2. OSC 52: `printf '\033]52;c;<base64>\007'` in own session → 「OSC 52：已複製 N 字元」 toast (`28_osc52.png`).
3. Auto-detected URL printed in own session → tap → 「開啟連結：…」 toast (`29_link_tap.png`).
4. 📋 with empty clipboard → 「剪貼簿是空的」 toast.
5. Settings sheet new rows render; language switch flips labels (`30_settings_en.png`);
   cursor BAR + blink off applied after reopening a terminal (`31_cursor_bar.png`);
   immersive hides system bars (`32_immersive.png`); shortcut table visible.
6. Regression pass: list + terminal + takeover guard unchanged (`33_regression.png`).

Note: items 5+6 were committed together because item 6 landed in the same working session
after the adb window closed; splitting the interleaved hunks retroactively would have
produced non-compiling intermediate commits.

## Post-verification fixes (2026-12-29, user device-verification feedback)

Brief: `~/android-dev/m2-fix-brief.md`. Same branch `feat/android-gui`, not pushed/merged,
server/daemon not restarted, other live sessions untouched. Fix code + shots + this record
land in one commit.

### 1. 「關閉全部」removed (user: 「畫面有個關閉全部，蠻危險的，幫我移除」)

- `SessionListScreen.kt`: `⏻ 關閉全部` OpsButton and its shutdown confirm dialog
  （「關閉全部 session？」）removed as a set; `OpsButton`'s `danger` param dropped (only
  the shutdown button used it).
- `serverAction("shutdown")` call path removed (no other entry point). Generic
  `ZTermClient.sessionAction` / `SessionsController.serverAction` kept for snapshot/restore;
  server-side `/api/shutdown` endpoint untouched — the app simply never calls it again.
- snapshot/restore entries preserved; restore toast wording localized in item 2 below.

### 2. UI English → Chinese (user: 「畫面中還有些英文語句能改中文嘛？」)

All UI strings (Text/Toast/dialogs/menus/settings) swept file-by-file; default zh-TW has no
residual English sentences; switching to English still shows English (L10n kept, zh/en tables
completed in sync).

- **L10n.kt**: added status-line keys `st_disconnected` / `st_polling` / `st_events` /
  `st_fetch_error` / `st_events_down` / `st_ws_failure` / `st_ws_closed` (zh + en); fixed
  simplified-character leftovers 竖線→豎線、行数→行數、游標形状→游標形狀; zh labels now use
  終端機 instead of "terminal" and 回溯 instead of "scrollback".
- **SessionsController.kt**: `statusText` now renders through L10n (StatusNote + `lang`
  property); former English "disconnected" / "polling: N sessions" / "events: live (…)" /
  "fetch error: …" / "events down (…), polling" → 未連線 / 輪詢中：N 個 session /
  即時事件：N 個 session / 擷取失敗：… / 事件連線中斷（…），改用輪詢; websocket-down reasons
  "failure" / "closed N" also localized. `MainActivity` syncs `controller.lang` from settings.
- **ServerManagement.kt**: "Token"→權杖, "清 token"→清除權杖, "token 已存"→權杖已存,
  TokenDialog / TokenUnlockDialog field label token→權杖; URL→網址. ZTERM_TOKEN, Keystore,
  AES-GCM kept (proper nouns).
- **TerminalScreen.kt**: "← list"→「← 清單」; IME toasts "compose mode 開啟" /
  "standard keyboard mode" → 「組字模式已開啟」/「標準鍵盤模式」.
- **MainActivity.kt**: "create session failed: …"→「建立 session 失敗：…」; seed server name
  "X299 (default)"→「X299（預設）」 plus a startup migration of the stored old name (tokens
  are keyed by URL, so renaming entries is safe).
- **ZTermClient.kt**: "io error"→連線錯誤, "parse: …"→解析失敗：….
- **TerminalController.kt**: `lastError` (shown on the terminal screen) "failure: …" /
  "closed N …" / "inputError: …" / "output before init" / "seq gap: …" → 連線失敗 /
  連線已關閉 / 輸入錯誤 / 初始化前收到輸出資料 / 序號跳躍. Internal `status` / `seqInfo`
  are not rendered anywhere; left as-is.
- **SessionListScreen.kt**: restore toast "restored/skipped"→已還原/已跳過; long-press note
  「live managed session 不可關閉（由 dispatcher 管理）」→「受管理的 session 仍在執行，無法關閉（由 dispatcher 管理）」.
- English kept per brief exceptions: key names (CTRL/HOME/PGUP/SHIFT/TAB etc.), theme names
  (Termux Default/Dracula/…), the "English" language option itself, and technical terms
  session, failsafe, tmux, z-tasks, dispatcher, OSC 52, ZTERM_TOKEN, Keystore, AES-GCM, HTTP,
  rust-gui, X299.
- Shortcut-table English labels (New session etc.) live only in the `en` table and show only
  in English mode — the current build's zh-TW default renders the Chinese table (shot 37).
  The English the user saw came from an APK older than items 5+6, which had never been
  installed on the phone before this fix round.

### 3. Build / tests / install / shots

- `./gradlew :app:assembleDebug :app:testDebugUnitTest`: BUILD SUCCESSFUL; 18/18 unit tests pass.
- APK string check: no 關閉全部 / "create session failed" / "standard keyboard mode";
  權杖 / ← 清單 / 未連線 / 建立 session 失敗 / X299（預設） present.
- Install: adb 192.168.190.97:35627 (port unchanged, confirmed via `adb mdns services`),
  Redmi Note 12 Pro (22101316G).
- Shots (`docs/m2-shots/`, also archived in `~/android-dev/m2-fix-shots/`):
  - `34_fix_list_no_shutdown.png` list page: no 關閉全部, ops row = 快照/還原 only,
    status line 「即時事件：5 個 session」.
  - `35`–`37` settings sheet: 設定 / 主題 / 字級（下次開啟終端機生效）/ 游標形狀（方塊 底線 豎線）/
    游標閃爍 / 提示鈴（視覺 關閉）/ 回溯行數 / 語言（繁體中文 English）/ 沉浸式 / shortcut table 全中文.
  - `38_fix_server_sheet.png` 最近伺服器 / 管理伺服器… / 設定….
  - `39_fix_manage_server_token.png` 管理伺服器: 權杖 / 編輯 / 刪除 / ＋ 新增伺服器.
- 「Device verification queue」 items (share paste / OSC 52 / URL tap / takeover regression)
  remain PENDING — not covered by this fix round.

## Terminal padding fix (2026-12-29, user feedback round 2)

User: 「畫面太偏左，每一行第一個字母都被切掉，希望留點空間」 plus a check that list
rows are not flush either. Same branch, not pushed/merged, server/daemon untouched.

- **Root cause**: termlib draws the cell grid from x=0 and the app gave the terminal
  view zero horizontal padding, so column 0 sat on the physical screen edge (leftmost
  ink pixels clipped by the edge/rounding) — "too far left, first letter cut".
- **Fix (app-side only, termlib untouched)**: `TerminalScreen.kt` now wraps the
  `Terminal` composable in a `Box` with `.background(palette.termBg).padding(horizontal
  = 8.dp)`. The terminal surface color extends under the margins; termlib measures the
  INNER width, so `charsPerDimension` (floor) derives cols from the padded width and the
  resize handshake stays correct — no clipped text on either side. 8dp matches the rest
  of the app chrome (list root, top bar, ops row are all 8dp).
- **List page checked**: row heads sit 16dp from the edge (8dp root + 8dp card padding),
  not flush — left unchanged.
- **Verification**: `./gradlew :app:assembleDebug :app:testDebugUnitTest` BUILD
  SUCCESSFUL, 18/18 tests pass; installed on Redmi Note 12 Pro (adb :35627). Session 21
  (bill-dev) PTY meta tracked the inner width exactly: 41 cols before the fix → 40 at a
  6dp trial → **39x37 at 8dp**. Full-width 39-char lines fit edge-to-edge, wrapped
  continuations complete (command line wraps after 39 cols; 50-char output wraps 39+11),
  first char of every row fully visible with margin. Shots: `40_fix_term_padding.png`
  (terminal, full-line text), `41_fix_list_cols.png` (list, 39x37 meta).

## File/photo upload parity (2026-12-29, user-approved follow-up)

Share a photo/file (ACTION_SEND EXTRA_STREAM, incl. binary/large) → upload to
`POST /api/upload` → insert the returned server path into the current session
(rust-gui parity); in-app picker entry; failures/oversize toast, never silent.

- **Server contract** (`server.js`): raw body (`express.raw`, type `*/*`, limit
  `ZTERM_MAX_UPLOAD_MB` default 100), headers `X-Filename` (URI-encoded) +
  `X-Mime-Type` (or content-type), optional Bearer; 201 `{ok,path,filename,size,mime}`;
  413 `{error:"File exceeds N MB limit"}`; stored name = `stamp-rand-sanitized` (ext
  from mime when the name has none); 24h TTL in `ZTERM_UPLOAD_DIR`. Identical to
  rust-gui `post_upload` (inserts `paths.join(" ")` + trailing space via send_input,
  toasts 正在上傳/↑ N) and WebUI `uploadFileBlob`.
- **`ShareContent.kt`** (new, pure + unit-tested): classifies share/picker payloads.
  **Decision on small text files: keep the M2 item 5 paste-content behavior** (≤256KB,
  no NUL byte, `text/*` mime → paste at prompt; instant, no server round-trip, and it is
  the already-verified path). Photos / binary / oversized → `Upload(filename, mime, bytes)`
  → upload + path insert. Unreadable stream or over the 100MB client pre-check →
  `Rejected(zh message)` → toast, never silent.
- **`ZTermClient.upload()`**: raw bytes + headers; 413 → 「檔案過大，超過伺服器上傳上限」;
  server `error` JSON → toast; else HTTP code; success → server path.
- **`MainActivity`**: share payload captured at onCreate and via `onNewIntent`; manifest
  now `launchMode="singleTask"` so a share delivered while the app is running reaches the
  live instance and pastes into the open terminal (standard launchMode spawned a second
  activity that could not). `handleShared`: toast 上傳中：name → 已上傳：name or
  上傳失敗：err; on success the path (with trailing space, rust-gui parity) flows through
  the existing `sharedPaste` queue so it inserts at the cursor of the current session.
  Picker entry: 📎 in the terminal top bar → `OpenDocument` (`*/*`) → always uploads
  (`pasteTextAllowed = false`). Diagnostic `zterm`-tag logs on onNewIntent/classify/
  upload start-ok-fail (kept).
- **Crash found + fixed during device verification**: an EACCES on a shell-created
  external dir made `contentResolver.openInputStream` throw unguarded → main-thread
  crash (logcat FATAL). Now wrapped (`safeOpen` + caller-side try/catch with log):
  a throwing URI becomes a Rejected toast. Note: files adb-pushed under
  `/sdcard/Android/data/<pkg>` are unreadable by the app anyway (per-package dir is
  shell-owned 2770); verification used `run-as` into the app-internal files dir. Real
  gallery shares use content:// URIs, which are grant-readable.
- **Tests**: ShareContentTest 13 cases (paste/upload/rejected, throwing-open on both
  mime branches, capped-read boundary, picker force-upload) — 31/31 total pass.
- **Device verification** (X299 local server, self-created sessions 104/105, deleted
  afterwards; uploaded test files + all push artifacts cleaned; server switched back
  to bill-dev): adb `am start -a SEND` of a PNG (image/png) and a binary file
  (application/octet-stream) via EXTRA_STREAM → both uploaded (server uploads dir
  listing confirmed), server paths pasted into the open session separated by a space
  (shot `42_fix_upload_paths.png`), 已上傳 / 已貼上共用內容 toasts visible, 📎 in top bar.
  The system share chooser does not always list z-term first for image/*; adb tests
  target the component explicitly — real gallery shares work once z-term is picked.

## Exited-session restart visibility (2026-12-29, user feedback round 3)

User: opening an exited session shows only the daemon's
`[Process completed (code N) - press Enter or click Restart]` notice; restart was
reachable only via the list long-press menu.

- **Terminal page**: new banner under the top bar when `sessionInfo.alive == false`:
  「session 已結束（code N）」 + blue 「↻ 重新啟動」 (personal sessions only);
  managed exited shows 「（受管理 session 僅可關閉）」 per the rust-gui rule
  (`canRestartSession` in Models.kt, unit-tested). Plain text prefix — the ⏻ glyph
  has no font coverage on the device and rendered as tofu.
- **List rows**: exited personal rows get a visible accent-colored 「↻」 at the row
  right edge (was long-press only). Managed exited rows unchanged (close-only).
- **TerminalController** now handles `meta` frames (was ignored): server broadcasts
  meta on restart/exit-state changes, so the banner/pill track reality without a
  reconnect. Restart reuses the live term WS (server keeps `session.clients` across
  restart), so the revived prompt appears in place.
- **Crash found + fixed during verification**: restart/review callbacks fire on the
  OkHttp dispatcher thread; `Toast.makeText` there threw
  「Can't toast on a thread that has not called Looper.prepare()」 and killed the app
  (MIUI crash report + logcat FATAL). All TerminalScreen network-callback toasts now
  go through a main-looper handler (`toastOnMain`).
- **Server semantics discovered while verifying** (not changed): daemon deletes a
  personal session when its PTY exits with code 0 (`autoClosed`); non-zero exits
  persist as exited. Verification therefore exits via `exit 1` over the term WS
  (self-created sessions 104–108, all deleted afterwards).
- **Tests**: canRestartSession cases added — 32/32 pass.
- **Device verification** (X299, self-created session, cleaned up): exited row shows
  ↻ (shot 45); opening it shows banner + 重新啟動 (shot 43); tapping restart revives
  the session in place — alive per API, banner gone, `[Session restarted]` + fresh
  prompt, no crash (shot 44); list ↻ restarts from the row (alive per API, shot 46).

## Failsafe entry removal (2026-12-29, user decision)

User never used the failsafe entry; remove it from all three clients.
Server/daemon keep the `failsafe` field untouched (snapshots, old clients,
`/api/sessions` schema) — UI-only removal.

- **Android** (`e1d3873`): failsafe Box + `onCreateFailsafe` wiring dropped
  (MainActivity ×2 call sites, SessionListScreen param); the action row
  reflows to a single full-width 新增 session button (weight(1f) alone — no
  leftover gap). `ZTermClient`/`SessionsController` still send
  `failsafe: false` for server-schema compat. Build + 32/32 tests; device
  shot `47_fix_no_failsafe.png`.
- **rust-gui** (`48999ba`): sidebar footer row becomes one full-width accent
  button (`footer.add_sized` full width, replacing the two-button
  `sidebar_button_row` call — snapshot/restore row still uses it);
  `tr.failsafe` removed from both locales; protocol/network keep the field
  (`create_session(false)`). `cargo check` clean.
- **WebUI** (`b8d71af`): `#new-failsafe-btn`, its element wiring, click
  listener and `i18n failsafeBtn` removed; new `.drawer-footer-row-single`
  (grid `1fr`) so 新增終端 fills the row instead of leaving a half-grid hole;
  `createSession` keeps sending `failsafe: false`. `node --check` + static
  serve check (index/app.js 200, zero failsafe refs in served HTML).
- Pushed: `baf9225..b8d71af` on `feat/android-gui` (restart + failsafe commits).

## Launcher icon parity with WebUI (2026-12-29, user request)

App shipped with no `android:icon` — launcher showed the stock Android robot.
Built an adaptive icon from `public/icons/icon.svg` / `icon-512.png` (`424e9d7`):

- **background**: solid `#0d0d0d` (the SVG's inner panel color) via
  `values/ic_launcher_background.xml`.
- **foreground**: green `$_` glyph extracted from `icon-512.png` by green-channel
  dominance (PIL), anti-aliased alpha re-mapped from channel intensity, recolored
  to `#4caf50`; placed at ~52% of the 108dp canvas (max glyph dim 56/108dp) so it
  stays inside the safe zone under circular/squircle/rounded masks. Exported per
  density mdpi–xxxhdpi as `ic_launcher_foreground.png`.
- **monochrome**: same geometry, white — for Android 13+ themed icons.
- `mipmap-anydpi-v26/ic_launcher.xml` wires the three layers; minSdk 26 means no
  legacy PNG fallbacks are needed.
- Dark glyph on dark panel keeps WebUI parity; the icon carries its own panel so
  it reads on light and dark wallpapers alike, and stays distinct from neighbors
  (e.g. llm-gateway's blue prompt).
- Device-verified: home screen (`48_icon_home.png`) and 應用程式資訊 (`49_icon_appinfo.png`)
  both show the new icon after `install -r`.
- Pushed: `424e9d7` on `feat/android-gui`.

## TUI touch scroll fix (2026-12-29, user report: [94]/[98] codex can't scroll)

Root cause: touch drag only moved the local scrollback, which is empty on the
alternate screen — TUI sessions (codex/vim/less) had no scroll path at all.
The old page-key gesture existed but was left-third-only and unwired.

Fix (`60b6be9`), gesture routing by session state in termlib `Terminal.kt`:

- **Mouse tracking set** (?1000/1002/1003): one wheel event per text row at
  the touched cell, SGR (`CSI < 64|65 ; x ; y M`) or legacy X10 encoding per
  the session's ?1006 — parity with rust-gui's WheelUp/WheelDown (64/65).
- **Alternate screen, no mouse tracking**: PAGEUP/PAGEDOWN anywhere on the
  surface (old gesture: left third only), one key per five rows.
- **Otherwise**: unchanged local scrollback drag (plain shells, read-only
  preview).
- Selection (long-press) and pinch zoom keep priority; multi-touch stops wheel
  mid-gesture like paging did.
- New `MouseModeTracker` (termlib): chunk-safe incremental scanner on the
  output stream — libvterm eats ?1000/?1006 internally and exposes nothing to
  Kotlin, and WS frames can split escapes anywhere. Exposed as
  `TerminalEmulator.mouseTrackingEnabled` / `mouseSgrEncoding`.
- App wiring: `TerminalController.sendPageKey` / `sendMouseWheel`;
  `TerminalScreen` passes `onPageGesture` + `onMouseWheel`.

## Dim/faint text rendering + ExtraKeysBar latency fix (2026-12-30)

User report: codex dim/灰色輔助文字在 WebUI 是灰色，App 全白。Extra keys 反應慢（單擊等雙擊逾時約 300ms）。

### 1. Dim/faint text rendering (`8e2acb9`) — SUPERSEDED, see below

**Original (wrong) root cause claim**: "Android's prebuilt libvterm encodes dim in
cell flags bit 2 (0x04), but the Kotlin side never decoded or applied it."

**This was incorrect.** `8e2acb9` only added the Kotlin-side decode/render for a
dim bit that the native library never produced. See the 2026-12-31 entry below
for the real root cause and fix.

### 2. ExtraKeysBar tap latency (`8e2acb9`)

**Root cause**: `detectTapGestures` registered both `onTap` and `onDoubleTap`, causing
single taps to wait for the double-tap timeout (~300ms) before firing.

**Fix** (`TerminalScreen.kt`):

- Changed `detectTapGestures` from `onTap + onDoubleTap` to `onPress` (fires immediately
  on finger down).
- Removed `onDoubleTap` handler entirely.
- Kept `onLongPress` for modifier lock (unchanged behavior).
- Modifier keys now also respond immediately (onPress fires for all keys).

Result: extra keys respond instantly on press, no 300ms delay.

### Verification

- `./gradlew :app:assembleDebug :app:testDebugUnitTest`: BUILD SUCCESSFUL, 32/32 tests pass.
- APK built: `app/build/outputs/apk/debug/app-debug.apk` (ready for device install tomorrow).
- No device verification tonight (phone adb unavailable); dim/faint rendering and
  extra-key latency to be verified in next device session.

Pushed: `8e2acb9` on `main` (note: this landed on main, not feat/android-gui — the
branch strategy shifted after M2 completion).

## Dim/faint text rendering — REAL fix (2026-12-31)

User report: after installing the `8e2acb9` build, codex dim/gray text was still
all-white on the phone. Extra-keys latency was confirmed fixed. Investigation
proved the `8e2acb9` root-cause claim wrong.

### Real root cause (verified three ways)

1. **libvterm source** (`pen.c` @ upstream 0.5.1): `vterm_state_setpen()` has no
   `case 2` — SGR 2 (dim/faint) falls through to `default` and is silently
   dropped. The `VTermPen` bitfield has no `dim` member at all.
2. **JNI packing** (`Terminal.cpp` @ 0.5.1): `packCellStyle()` writes
   `bold | underline<<1 | italic<<3 | blink<<4 | reverse<<5 | conceal<<6 |
   strike<<7 | font<<8 | dwl<<12 | dhl<<13 | small<<15 | baseline<<16` — there is
   no dim term, so bit 2 of the packed flags word is never set by native.
3. **Prebuilt `.so` disassembly** (capstone, arm64): `vterm_screen_get_cell`
   masks attributes with `& 0xFDF`, which explicitly clears bit 2. The shipped
   binary cannot represent dim, period.

So `8e2acb9` added a Kotlin decoder + renderer for a bit the native library
never emitted. `flags and 4` was always 0 → every cell painted full-bright.
(The commit message's "bit 2" was also self-inconsistent: it described bit 2 in
the prose but coded bit 4, which is blink.)

### Fix: native SGR 2 support + rebuild

Vendored `lib/src/main/cpp` at tag 0.5.1 and threaded a `dim` attribute through
the whole native stack (see `termlib/PATCHES.md` P2 for the full file list):

- `vterm.h`: `VTERM_ATTR_DIM` enum + `VTermScreenCellAttrs.dim` bitfield +
  `VTERM_ATTR_DIM_MASK`.
- `vterm_internal.h` / `screen.c`: `VTermPen.dim` / `ScreenPen.dim` bitfields;
  `setpenattr`, scrollback restore, `vterm_screen_get_cell`, `attrs_differ` all
  propagate dim.
- `pen.c`: `case 2` sets dim; `case 22` clears dim (ECMA-48); reset/save/getpen/
  get_penattr handle dim.
- `vterm.c`: `vterm_get_attr_type(VTERM_ATTR_DIM)` → BOOL.
- `Terminal.cpp`: `packCellStyle()` writes dim at **bit 2** (`cell.attrs.dim << 2`),
  matching the existing Kotlin decoder (`flags and 4 != 0`); `unpackCell()` reads
  it back for scrollback round-trip.

`termlib/build.gradle.kts` switched from the prebuilt `jniLibs/*.so` to
`externalNativeBuild` (CMake, NDK r27, ABIs arm64-v8a + x86_64). The prebuilt
`.so` files were deleted. Kotlin side (`TerminalLine.Cell.dim`, `PackedCells`
decode/encode, `ColorCache.dimColor`, `Terminal.kt` render) is unchanged from
`8e2acb9` and now actually receives the bit.

### Verification (device: Redmi Note 12 Pro, arm64, Android 14)

- `./gradlew :app:assembleDebug`: BUILD SUCCESSFUL (native compiled for both ABIs).
- Rebuilt `.so` disassembly confirms `packCellStyle` ORs attrs bit into flags
  bit 2 (`lsr #0x12; and #1; orr … lsl #2`).
- Installed on device; created self-owned test session `dim-verify` (id
  `d130-gfzpd`, deleted after), printed a dim reference ladder via
  `printf '\033[2m…'`:
  - `DIM faint: the quick brown fox` — dark gray
  - `DIM truecolor gray 180 / 120 / 90` — three-step gray gradient, each darker
  - `NORMAL truecolor gray 180` — visibly brighter (correct contrast)
  - `BOLD reference weight` — white bold
  - `reset: normal text` — white normal
- Screenshot: `docs/m2-shots/dim_fix_verified.png`. Dim rows are clearly darker
  than the normal-weight row; the gray gradient steps are distinct. Matches
  WebUI/rust-gui behavior.
- No `z-term update`, no daemon restart, no other live sessions touched.

### Follow-up: the first fix was incomplete (2026-12-31, same day)

User re-tested and reported dim still all-white. Re-examination of
`dim_fix_verified.png` showed the truth the first pass missed: the **first row
(`DIM faint`, pure SGR 2 + default foreground) was still white** — only the
DIM+truecolor rows looked darker, and that was just the gray color itself
(180/120/90), not the dim effect. Pure-SGR2 dim with the default foreground was
never fixed.

**Actual root cause of the miss:** the live screen and scrollback are packed by
`libvterm/src/screen.c` `pack_screen_row()` (the *compact* path used by
`vterm_screen_pack_row`/`pack_scrollback`), **not** by `Terminal.cpp`
`packCellStyle()` (the fixed-record path). The first fix only added the dim bit
to `packCellStyle()`, so the compact path — the one the renderer actually reads
— still emitted no dim bit. `8e2acb9`'s Kotlin decode therefore still saw 0.

**Complete fix:** dim is now written by **both** packing paths, at **bit 19**
(chosen to avoid the 2-bit underline field at bits 1-2):

- `screen.c` `pack_screen_row()`: `header[3] |= (uint32_t)pen->dim << 19`.
- `Terminal.cpp` `packCellStyle()` / `unpackCell()`: dim at bit 19.
- Kotlin: new `CellData.FLAG_DIM = 1 shl 19`; `PackedCells.get()`/`Builder.from()`,
  `Terminal.kt` `isDim`, and the `drawAscii` fast-path guard all use it. The
  ASCII glyph-cache path now excludes dim cells so they take the normal colored
  path instead of ignoring dim.

**Verification (device, session `d132-i3129`):** reference ladder printed via
`printf`. Pure-SGR2 dim with the **default foreground** (`ESC[2m`) now renders
dark gray on **both** the normal screen and the **alternate screen with cursor
addressing** (`ESC[?1049h` + `ESC[H` / `ESC[<row>;<col>H`) — codex's actual write
pattern. Bold/normal/truecolor references unaffected. Screenshot:
`docs/m2-shots/dim_fix_verified_v2.png` (main screen) and the alt-screen capture
in the same session. No daemon restart, no other live sessions touched.

## Takeover guard removal (2026-12-30, user decision)

Desktop-sized sessions (>=100 cols) opened as read-only preview — no keyboard,
no input, no resize — behind a 「點此接管操作」 banner. Desktop clients attach
directly; the guard was pure friction. Removed in `48645b2`:

- `TerminalController`: `readOnly` state, `takenOver`, `takeOver()`,
  `DESKTOP_COLS`, the `handleInit` read-only gate, and the five
  `if (readOnly) return` gates (input/paste/page-key/wheel/resize).
- `TerminalScreen`: banner Text + tap handler, paste toast gate, shared-text
  gate, `keyboardEnabled`/`showSoftKeyboard` forced on, ExtraKeysBar always.
- Open behavior now: on WS open `sendResize(emulator.dimensions)` plus the
  layout `onResize` callback resize the PTY to the measured phone viewport —
  same trigger points as before, just no longer gated.
- Preserved: per-`sessionId` controller lifecycle (session switching), the
  reconnect resize trigger, landscape two-column measurement, selection and
  pinch-zoom gesture priority.

Device-verified (shots 50-53): self-created 164x50 session running vim opens
directly with no banner, PTY resizes to 49x26, swipe-up pages the TUI,
typed text enters `-- INSERT --`. Sessions 94/98/109 untouched; the test
session was deleted after verification.

Status: build + 46/46 unit tests (14 new `MouseModeTrackerTest`).
Device-verified 2026-12-30 with the takeover-round test session: vim on the
alternate screen scrolled by swipe-up (Top -> line 24-48, 13%, shot 52);
the wheel path still awaits a mouse-mode TUI session.
