package dev.zterm.android

/**
 * M2 item 6: minimal zh-TW / English string table.
 *
 * Scope is deliberately limited to the settings sheet (incl. the read-only
 * shortcut table) and the labels introduced with M2. Full-surface i18n of the
 * list / terminal / dialogs is deferred to M3 (see M2-STATUS.md).
 */
object L10n {
    private val zh = mapOf(
        "settings" to "設定",
        "theme" to "主題",
        "font" to "字級（下次開啟 terminal 生效）",
        "cursor" to "游標形状",
        "cursor_block" to "方塊",
        "cursor_underline" to "底線",
        "cursor_bar" to "竖線",
        "cursor_blink" to "游標閃爍",
        "bell" to "提示鈴",
        "bell_visual" to "視覺",
        "bell_off" to "關閉",
        "scrollback" to "scrollback 行数（下次開啟 terminal 生效）",
        "language" to "語言",
        "immersive" to "沉浸式（隱藏系統列）",
        "shortcuts" to "外部鍵盤快捷鍵（唯讀，對齊 rust-gui）",
        "next_open" to "（於下次開啟 terminal 生效）",
    )

    private val en = mapOf(
        "settings" to "Settings",
        "theme" to "Theme",
        "font" to "Font size (applies on next terminal open)",
        "cursor" to "Cursor shape",
        "cursor_block" to "Block",
        "cursor_underline" to "Underline",
        "cursor_bar" to "Bar",
        "cursor_blink" to "Cursor blink",
        "bell" to "Bell",
        "bell_visual" to "Visual",
        "bell_off" to "Off",
        "scrollback" to "Scrollback lines (applies on next terminal open)",
        "language" to "Language",
        "immersive" to "Immersive (hide system bars)",
        "shortcuts" to "External keyboard shortcuts (read-only, mirrors rust-gui)",
        "next_open" to "(applies on next terminal open)",
    )

    private val shortcutsZh = listOf(
        "新增 session" to "Ctrl+Shift+T",
        "上一個 session" to "Ctrl+Shift+Left",
        "下一個 session" to "Ctrl+Shift+Right",
        "複製" to "Ctrl+Shift+C",
        "貼上" to "Ctrl+Shift+V",
        "搜尋" to "Ctrl+Shift+F",
        "側欄" to "Ctrl+B",
        "精簡模式" to "Ctrl+Shift+M",
        "輔助鍵列" to "Ctrl+Shift+K",
        "放大" to "Ctrl+=",
        "縮小" to "Ctrl+-",
        "重設縮放" to "Ctrl+0",
        "上頁" to "Shift+PageUp",
        "下頁" to "Shift+PageDown",
        "卷到最上" to "Shift+Home",
        "卷到最下" to "Shift+End",
    )

    private val shortcutsEn = listOf(
        "New session" to "Ctrl+Shift+T",
        "Previous session" to "Ctrl+Shift+Left",
        "Next session" to "Ctrl+Shift+Right",
        "Copy" to "Ctrl+Shift+C",
        "Paste" to "Ctrl+Shift+V",
        "Search" to "Ctrl+Shift+F",
        "Sidebar" to "Ctrl+B",
        "Minimal mode" to "Ctrl+Shift+M",
        "Extra keys row" to "Ctrl+Shift+K",
        "Zoom in" to "Ctrl+=",
        "Zoom out" to "Ctrl+-",
        "Reset zoom" to "Ctrl+0",
        "Page up" to "Shift+PageUp",
        "Page down" to "Shift+PageDown",
        "Scroll to top" to "Shift+Home",
        "Scroll to bottom" to "Shift+End",
    )

    fun t(key: String, lang: String): String =
        (if (lang.startsWith("en")) en else zh)[key] ?: key

    fun shortcuts(lang: String): List<Pair<String, String>> =
        if (lang.startsWith("en")) shortcutsEn else shortcutsZh
}