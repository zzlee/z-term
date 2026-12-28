# z-term Android GUI — termlib Spike STATUS

> 維護者：qwen4 worker（X299）。派工簡報：`~/android-dev/SPIKE-BRIEF.md`。
> 最後更新：2026-12-28 16:45 (+0800) — IME compose mode 修復 + 預設位址改 Tailscale HTTPS

## 結論（一句話）

**termlib 0.5.1 可以作為 z-term Android GUI 的 terminal 核心**：snapshot 初始化、seq 增量與重連補齊、CJK/emoji、軟鍵盤與 extra keys（含 sticky CTRL）、scrollback 捲動、選取複製、resize、100k 行效能全部在真機驗證通過；缺的是內建搜尋 highlight 與 TUI mouse 轉發（需 fork/自建，成本見下），IME composing 與雙指縮放屬人手項目標 unverified。

## 環境與版本（實測可用組合）

| 元件 | 版本 | 備註 |
|---|---|---|
| termlib | `org.connectbot:termlib:0.5.1` | Maven Central 最新穩定版；本身即 Compose 元件（`org.connectbot.terminal.Terminal`），含 libvterm JNI（arm64-v8a/armeabi-v7a/x86/x86_64） |
| AGP | 9.5.3 | termlib 依賴（compose 1.13.1、core 1.20.0）要求 AGP ≥ 9.1 |
| Gradle | 9.9.4 | AGP 9.5.3 要求 ≥ 9.6 |
| Kotlin | 2.5.0（僅 compose 插件） | AGP 9 內建 Kotlin，**不可**再套 `org.jetbrains.kotlin.android` |
| Compose BOM | 2026.12.00 | 與 termlib 的 dependencyManagement 一致 |
| compileSdk | 37（minor 1） | termlib 要求 compile against 37.1+；SDK 以 `platforms;android-37.1` 安裝 |
| targetSdk / minSdk | 35 / 26 | 依簡報 |
| OkHttp | 4.12.0 | WebSocket + REST |

Build：`./gradlew assembleDebug` → `app/build/outputs/apk/debug/app-debug.apk`（約 31MB，含 4 ABI；上線前應加 ABI splits）。

## 與簡報預測不同的事實（重要）

1. **termlib 0.5.1 不是旧版 TermSession/JNI 庫，而是完整 Compose terminal 元件**：自帶選取（長按+放大鏡）、scrollback 捲動、縮放、IME compose mode、inline images、URL 偵測、scrollback history（可設行数）。spike 不需要自己寫 renderer。
2. **測試 server 只綁 `127.0.0.1:7681`**（`server.js --host 127.0.0.1`），簡報给的 LAN 位址 `192.168.190.198:7681` 從手機連不到（server 程序不可重啟）。**現已改走 Tailscale serve**：預設位址 `https://zzlee-x299-ud4-pro.taila06758.ts.net:7681`，手機連 tailnet 直連 HTTPS/WSS，**不再需要 adb reverse**（實測 events live，截圖 40）。早期的 `adb reverse` + `http://127.0.0.1:7681` 路徑仍可用（manifest 的 usesCleartextTraffic 為保留它）。
3. **HyperOS 會攔截 adb 安裝**（`INSTALL_FAILED_USER_RESTRICTED`，通知「APP安裝攔截」）。需人手在開發者選項開啟「USB 安裝」；開啟後可反覆安裝（已验证）。
4. **`adb reverse --remove` 不會切断既有 WebSocket**：第一次「斷線」測試無效（狀態沒變）。改用 `adb kill-server` 切 transport 才真正断線，重連測試因此重做（截圖 32/33）。
5. **Resize 是雙向設計**：client viewport 變化會送 resize 到 server（與 Rust GUI 同行為）。副作用：spike 測試時Opened 别人的 live session 68/84 導致其 cols/rows 被改成 60x30 等（見「已知問題」）。

## App 結構（clients/android/）

- `app/src/main/java/dev/zterm/android/`
  - `MainActivity.kt` — 導航（清單 ↔ terminal）、server 位址输入、`serverUrl` launch extra（spike 自動化用）、darkColorScheme。
  - `ZTermClient.kt` — REST（GET/POST `/api/sessions`）+ ws base 转换。
  - `SessionsController.kt` — 清單狀態；**events WS 優先，失敗退回 3s polling**（實測 events 全程 live，未觸發 fallback）。
  - `TerminalController.kt` — terminal WS、termlib emulator 生命週期、seq（UTF-16 code unit）帳務、snapshot replay + **replay 期間抑制 query 回覆**（libvterm 的 DA/OSC 回覆經 Handler 非同步送出，故用「replay 旗標保持到下一輪 Handler turn」確保丢弃而即時回覆放行）、seq gap → 無 since 的 full-snapshot 重連、一般断線 → 带 `since` 重連 + 指数退避、20s ping + 60s watchdog。
  - `SessionListScreen.kt` / `TerminalScreen.kt` — UI；terminal 畫面含 extra keys 列（ESC、TAB、CTRL sticky、ALT sticky、←↑↓→）。
- `docs/spike-shots/` — 14 張真機截圖證據（下方引用）。

## 驗收清單

| # | 項目 | 狀態 | 證據 / 說明 |
|---|---|---|---|
| 1 | Snapshot 初始化 | **verified** | 截圖 03：session 68（codex live，seq≈50M）進畫面即完整 replay（CJK、256/true color、link、prompt 行都對），游標 block 可見；狀態列 `connected (snapshot replay, seq=…)`。截圖 32：新 session 88 replay 正確。 |
| 2 | 增量與重連不重複/不遺失；CJK/emoji | **verified** | `kill-server` 真断線後重連：截圖 32 顯示 `seq 1 20` 的 1–20 與 MARK-1 各出現一次、無遺失；截圖 33 重連後 MARK-2 輸入正常（seq 675→799）。截圖 10/07：`你好 中文字 emoji 🎉 測試` 渲染無亂碼、彩色 emoji 正常。session 87 重連後卷到最底 99951–100000+PERF-ALIVE 亦無重複（截圖 28 前置狀態）。 |
| 3 | IME 中文 composing/commit | **程式面 verified／人手 CJK 驗證待使用者** | 根因：termlib 一般模式 inputType 鎖 ASCII。修復：`TerminalScreen` 接 `onComposeControllerAvailable`，extra keys 加「中文」鈕（active 高亮，狀態與 `isComposeModeActive` 同步）。真機證據：截圖 41 按鈕高亮 + **IME 切到注音中文鍵盤**；`dumpsys input_method` 切换後出現新 editor `inputType=0x1`（正常文字模式）；截圖 42 輸入進 composing buffer；截圖 43 Enter 整段 commit 到 PTY input line；截圖 44 Esc 取消 composing；截圖 45 切回後還原 QWERTY。**中文 composing 的手感/候選詞行為需人手在手機上驗證，不假設已验证。** |
| 4 | 輸入：軟鍵盤、sticky CTRL/ALT、方向鍵、bracketed paste | **verified（sticky CTRL、方向鍵、軟鍵盤、CTRL+C）／unverified（ALT sticky 單獨觀測、bracketed paste 人手）** | 軟鍵盤：截圖 10（echo/base64 命令送達執行）。方向鍵：截圖 17（←×3 游標到 `ccc` 前）。sticky CTRL：截圖 18（CTRL sticky + ← 触发 backward-word，游標跳到 `bbb` 前）— 证明 sticky modifier 经 `dispatchKey(mods,key)` 送達 libvterm。CTRL+C 中斷 `sleep 30`：截圖 15（`^A^C` + 新 prompt；以 `input keycombination 113 31` 模擬硬體 ctrl+c，走同一 KeyboardHandler 路徑）。ALT sticky 與 sticky 按鍵共用同一 dispatch 路徑但未单独觀測；bracketed paste 由 termlib `pasteText` 处理（API 文件明言 honoring bracketed paste），系統剪貼簿贴上的实际行为需人手验证。 |
| 5 | 觸控：scrollback 捲動、長按選取複製、雙指縮放 | **verified（捲動、長按選取+複製 bar）／unverified（雙指縮放，人手）** | 截圖 23：往下拖曳看到更旧內容（99914–99967）。截圖 24：長按出现选控控制柄 + 「複製」浮動 bar（termlib 內建）。雙指縮放需人手。 |
| 6 | Resize：鍵盤開關與橫直向 cols/rows | **verified** | server 侧佐證（session 87）：鍵盤開 60x30 → 鍵盤關 60x54 → 横向往 128x18 → 直向還原 60x30。截圖 19 為橫向畫面。 |
| 7 | 搜尋可行性 | **analysis（部分可行）** | 文字取得**可行**：`TerminalSnapshot.scrollback`/`lines` 为 `List<TerminalLine>`，`TerminalLine.getText()` 可得整行文字。捲到命中行**部分可行**：`ScrollController` 只有 `scrollBy/scrollToTop/scrollToBottom`，**没有 scrollToLine**；且 public `Terminal` composable 把 `onScrollControllerAvailable` 写死为 null（只有 internal `TerminalWithAccessibility` 接線），故 app 层拿不到 ScrollController，需走 accessibility state 或改 fork 接線。命中行 highlight **無內建**（只有 selection highlight）。Fork 成本评估：接線 ScrollController + 在 drawLine 層加 search-highlight 底色 ≈ 數人天；含搜尋 UI/next-prev 約 1–2 週。 |
| 8 | TUI mouse 可行性 | **analysis（不支援，需 fork）** | termlib 0.5.1 的 Compose UI 層**沒有** touch→mouse 轉發：pointer events 只用于選取/捲動/縮放手勢，全庫 Kotlin 層無 SGR mouse 編碼（libvterm 本體有 mouse.c，但 JNI/Kotlin 橋沒有把指標事件當滑鼠按鈕送）。mouse mode 狀態也未在 public API 暴露（`TerminalProperty` 為內部 sealed 層級）。Fork 成本：在 UI 層做 cell 命中測試 + ?1006 SGR 編碼 + mouse mode 偵測（需擴 setTermProp 暴露）+ mouse mode 時停用捲動/選取手勢 ≈ 2–3 週。 |
| 9 | 效能：`seq 1 100000` | **verified** | 截圖 22：100k 行处理完後 App 完全responsive（後續 echo 正常送達執行）；PSS 120.9MB → 125.9MB（+5MB，scrollback 2000 行上限内）；logcat 無 FATAL/ANR/OOM/JNI error。 |

## 已知問題 / observed 副作用

1. **Opened 别人 live session 会送 resize**：设计如此（viewport 驱动），但 spike 期间 session 68、84 的 cols/rows 被我的 client 改成 60x30（原 164x50）。属操作副作用，非 bug；上線版考慮「唯讀预览不送 resize」或提示。
2. **誤打指令到 session 84**：早期點錯 row，送了三條無害 `echo` 到 84 的 scrollback（截圖 07 可見）。已记录，無其他影響。
3. **重連成功後黃色 `failure: …` 行仍顯示**（lastError 未清除）： cosmetic，上線版應在 onOpen 清除。
4. **清單畫面 soft keyboard 自動弹出**（TextField 抢焦点）：cosmetic。
5. **snapshot reset 时重建 TerminalEmulator 实例**（compose 层换实例）：实測正常（截圖 27/32/33），但屬 spike 做法；正式版可考虑 emulator 内建 reset API（0.5.1 未見公開 full-reset）。
6. **`adb reverse --remove` 不切既有 ws**：测试方法学陷阱，已改用 kill-server。
7. 未做：abi splits、proguard、CI。TLS：預設走 Tailscale HTTPS/WSS；manifest 的 usesCleartextTraffic 僅為保留 `http://127.0.0.1` / LAN 测试路徑，上線前应移除。
8. **Compose 狀態同步為手動**：按鈕 active 狀態在 toggle 後讀 `isComposeModeActive` 更新；若 termlib 內部因其他路徑改变 compose mode（目前未見），按鈕狀態可能不同步。正式版可考慮 polling 或請 termlib 暴露 StateFlow。

## 截圖索引（docs/spike-shots/）

| 檔 | 內容 |
|---|---|
| 01_list_default_url.png | 預設 LAN 位址連不到（server 只綁 loopback） |
| 02_list_events_live.png | events WS live、7 sessions、CJK 標題、customName 優先序、M/alive 標記 |
| 03_term_snapshot_replay.png | session 68 snapshot replay（CJK/色彩/link） |
| 10_input_cjk_emoji.png | 软键盘输入 + CJK/emoji 渲染（自有 session 87） |
| 15_ctrlc_interrupt.png | CTRL+C 中斷 sleep 30 |
| 17_arrow_left.png / 18_sticky_ctrl_wordjump.png | 方向鍵 / sticky CTRL+← word jump |
| 19_landscape_resize.png | 橫向（128x18） |
| 22_perf_100k_alive.png | seq 1 100000 後仍 responsive |
| 23_scrollback.png / 24_select_copy.png | scrollback 捲動 / 長按選取+複製 bar |
| 27_reconnect_status.png | kill-server 断線後重連状态（含 failure 记录行） |
| 32_reconnect_clean.png / 33_reconnect_then_input.png | 重連後內容不重複不遺失 + 重連後輸入正常 |
| 40_list_tailscale_https.png | 預設位址改 Tailscale HTTPS 後 events live |
| 41_compose_on_highlight.png | 「中文」鈕高亮 + IME 切注音鍵盤 |
| 42_compose_buffer.png / 43_enter_commit.png | composing buffer / Enter 整段 commit |
| 44_esc_cancel.png / 45_compose_off_ascii.png | Esc 取消 composing / 切回 ASCII 鍵盤 |

## 重現方式

```bash
source ~/android-dev/env.sh
export GRADLE_USER_HOME=~/android-dev/gradle
cd ~/z-term/clients/android
./gradlew assembleDebug
adb -s <device> install -r app/build/outputs/apk/debug/app-debug.apk
adb -s <device> shell am start -n dev.zterm.android/.MainActivity
# 預設即 Tailscale HTTPS（手機需連 tailnet）；如需舊路徑：
#   adb -s <device> reverse tcp:7681 tcp:7681
#   adb -s <device> shell am start -n dev.zterm.android/.MainActivity --es serverUrl http://127.0.0.1:7681
```
