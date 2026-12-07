# z-term 未來改進路線圖（Roadmap）

針對專業軟體開發者與 Vibe Coding（使用 Claude Code / Codex / Gemini CLI / Aider 等 AI CLI 代理）工作流的後續改進清單。

---

## P0：Vibe Coding 核心體驗

### 1. Prompt Composer（獨立輸入欄 / 語音輸入區）
- **背景**：在手機上直接對著 `xterm.js` 使用中文輸入法（IME）或語音轉文字，容易出現組字異常與多行編輯困難。
- **規劃**：
  - 依需求加入可收合的原生 `<textarea>` 輸入欄，支援完整中文 IME、語音辨識、多行草稿。
  - 提供 **Send** 與 **Send + Enter** 按鈕。
  - 內建常用快速指令膠囊（如 `continue`、`run tests`、`/compact`、`y`、`n`）。

### 2. 圖片 / 截圖直接上傳貼上（已完成）
- 已支援 `Ctrl+V` 剪貼簿貼圖、`Ctrl+Shift+V`／貼上鈕讀取圖片、拖曳檔案進終端視窗，以及頂部迴紋針按鈕（手機相簿選圖／選檔）透過 `POST /api/upload` 存至 `/tmp/zterm-uploads/` 並自動輸入路徑到終端游標處；並於啟動與每小時自動清除超過 24 小時（`ZTERM_UPLOAD_TTL_HOURS`）的舊檔。

### 3. 任務完成／等待確認的通知系統
- **背景**：AI 執行測試或重構耗時較久，切換分頁或手機鎖屏後容易錯過完成或 `Allow? [y/N]` 提示。
- **規劃**：
  - 整合瀏覽器 **Web Notification API** 與可選提示音效。
  - 偵測 Terminal Bell（`BEL`）與「高輸出後進入靜默（Idle）」事件。
  - 在側邊欄 Session 清單顯示未讀提醒紅點或狀態指示燈。

### 4. Session 持久化（`z-termd` 專用原生 PTY 常駐行程）（已完成）
- **架構升級**：改以獨立的 Web-native PTY 常駐程式 `z-termd`（`daemon.js`，Unix socket `~/.local/state/z-term/daemon.sock` + `z-termd.service`）取代 `tmux` 作為預設持久化後端：
  - **保留原生瀏覽器操作體驗**：終端保持在原生 `normal` buffer，滑鼠左鍵拖曳選字、手機慣性捲動與長按選字不再被 `tmux` copy-mode / alternate-screen 劫持，右上角也不會出現 `tmux` 黃色頁籤 `[0/N]`。
  - **無縫重啟與增量補齊**：每個工作階段用環形緩衝保留最近 524,288 個 UTF-16 碼元，並維護單調遞增的 `seq`／`scrollbackStartSeq`。重連或重啟 `z-term.service` 後，只要缺漏還在緩衝內，瀏覽器就只重播缺漏部分，不重置 `xterm.js` 捲動位置。
  - **向下相容過渡**：現存舊版 `zterm-*` `tmux` 工作階段仍會自動探索顯示於側欄，待使用者關閉後自然退休。

---

## P1：專業開發者多工與效率

### 5. 桌面寬螢幕分割畫面（Split Panes）
- 支援水平 / 垂直分割（或 2x2 Grid），同時並排監看 AI Agent、Dev Server Log 與 `git status`。

### 6. 可點擊檔案路徑（`file:line:col`）與程式碼 / Diff 預覽
- 透過 `term.registerLinkProvider()` 辨識終端輸出的檔案路徑與行號，點擊後開啟唯讀程式碼或 `git diff` 側欄預覽。

### 7. OSC 52 剪貼簿同步與滑鼠／手機選取複製（已完成）
- **電腦滑鼠**：預設關閉終端滑鼠攔截，滑鼠左鍵直接拖曳選字並支援選取自動複製（`copyOnSelect`）、`Ctrl+Shift+C`／`Ctrl+C`。
- **手機觸控（原地直覺選取，不跳離彩色終端）**：單指快速滑動維持慣性捲動；**長按終端文字（360ms）**後可直接順手滑動擴展選區（自動識別路徑／URL／中文／英文詞組與全形字寬），並於原本終端畫面上原地顯示雙水滴起訖控點、上下邊緣自動捲動歷史與懸浮操作列（`複製`、`整行`、`全選`、`✕`）；點擊頂部 `I` 圖示可切換常駐單指拖曳選取模式，不拆格式、不開獨立純文字頁。
- **OSC 52**：`tmux` 啟用 `set-clipboard on` 並註冊 `xterm.js` OSC 52 解析器，同步遠端複製到本機剪貼簿。

### 8. Session Drawer 即時工作目錄與 Git 分支顯示
- 結合 OSC 7 / OSC 3008 或 `/proc/<pid>/cwd`，在側邊欄顯示 `repo-name (branch) · process`。

---

## P2：連線能力、PWA 與個人化

### 9. Tailnet 內部 HTTPS 支援（已完成）
- 已透過 `tailscale serve --https=7681` 提供 `https://zzlee-ttu.taila06758.ts.net:7681/`（僅限 Tailnet 內部、不對公網開放），讓 `navigator.clipboard`、Service Worker 與 PWA 安裝在手機與桌機上完整運作。

### 10. PWA（Progressive Web App）（已完成）
- 已加入 `manifest.webmanifest`、180/192/512/maskable PNG 與 SVG 圖示、Service Worker（`sw.js`）與側邊欄「安裝為應用程式 (PWA)」按鈕。

### 11. 自訂 Extra Keys 與多客戶端視窗大小仲裁
- 在設定介面開放自訂 Extra Keys JSON（如 `^C`、`^B`、`/` 等常用組合）。
- 多裝置同時開啟同一 Session 時，可選擇「最後操作者優先」或「鎖定欄列數」，避免手機與桌機互搶排版寬度。
