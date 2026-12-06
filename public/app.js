import { Terminal } from '/vendor/xterm/xterm.mjs';
import { FitAddon } from '/vendor/xterm/addon-fit.mjs';
import { SearchAddon } from '/vendor/xterm/addon-search.mjs';
import { WebLinksAddon } from '/vendor/xterm/addon-web-links.mjs';
import { Unicode11Addon } from '/vendor/xterm/addon-unicode11.mjs';
import { THEMES } from './themes.js';
import { EXTRA_KEY_LAYOUTS, applyModifiersToInput } from './extra-keys.js';
import { getTranslator } from './i18n.js';

const SETTINGS_STORAGE_KEY = 'zterm:settings';
const TOKEN_STORAGE_KEY = 'zterm:token';

const DEFAULT_SETTINGS = {
  language: 'zh-TW',
  theme: 'termux',
  fontSize: 14,
  fontFamily: '"JetBrains Mono", "Fira Code", "Cascadia Code", "DejaVu Sans Mono", ui-monospace, monospace',
  cursorStyle: 'block',
  cursorBlink: true,
  extraKeysLayout: 'default',
  bell: 'visual',
  copyOnSelect: true,
  mouseMode: false,
  minimalBar: false,
};

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(settings) {
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota errors
  }
}

function getInitialToken() {
  try {
    const url = new URL(window.location.href);
    const paramToken = url.searchParams.get('token');
    if (paramToken) {
      sessionStorage.setItem(TOKEN_STORAGE_KEY, paramToken);
      url.searchParams.delete('token');
      window.history.replaceState({}, document.title, url.pathname + url.search + url.hash);
      return paramToken;
    }
    return sessionStorage.getItem(TOKEN_STORAGE_KEY) || localStorage.getItem(TOKEN_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

class ZTermApp {
  constructor() {
    this.settings = loadSettings();
    this.token = getInitialToken();
    this.sessions = [];
    this.activeSessionId = null;
    this.runtimes = new Map();
    this.eventsWs = null;
    this.eventsReconnectTimer = null;
    this.toastTimer = null;
    this.renameTargetId = null;
    this.deferredInstallPrompt = null;

    // Modifier states: 'off' | 'armed' | 'locked'
    this.modifiers = { shift: 'off', ctrl: 'off', alt: 'off' };
    this.lastModTap = { shift: 0, ctrl: 0, alt: 0 };
    this.searchOpts = { caseSensitive: false, regex: false };

    this.el = {
      app: document.getElementById('app'),
      drawer: document.getElementById('drawer'),
      drawerBackdrop: document.getElementById('drawer-backdrop'),
      drawerToggleBtn: document.getElementById('drawer-toggle-btn'),
      drawerCloseBtn: document.getElementById('drawer-close-btn'),
      floatingDrawerBtn: document.getElementById('floating-drawer-btn'),
      topbar: document.getElementById('topbar'),
      connectionStatus: document.getElementById('connection-status'),
      sessionList: document.getElementById('session-list'),
      activeSessionPill: document.getElementById('active-session-pill'),
      activeSessionLabel: document.getElementById('active-session-label'),
      activeProcessBadge: document.getElementById('active-process-badge'),
      newSessionBtn: document.getElementById('new-session-btn'),
      newFailsafeBtn: document.getElementById('new-failsafe-btn'),
      installAppBtn: document.getElementById('install-app-btn'),
      drawerSectionLabel: document.getElementById('drawer-section-label'),
      drawerKeyboardBtn: document.getElementById('drawer-keyboard-btn'),
      drawerSettingsBtn: document.getElementById('drawer-settings-btn'),
      extraKeys: document.getElementById('extra-keys'),
      terminalContainer: document.getElementById('terminal-container'),
      bellFlash: document.getElementById('bell-flash'),
      dropOverlay: document.getElementById('drop-overlay'),
      scrollBottomBtn: document.getElementById('scroll-bottom-btn'),
      textSelectOverlay: document.getElementById('text-select-overlay'),
      textSelectTitle: document.getElementById('text-select-title'),
      textSelectCloseBtn: document.getElementById('text-select-close-btn'),
      textSelectContent: document.getElementById('text-select-content'),
      toast: document.getElementById('toast'),
      searchToggleBtn: document.getElementById('search-toggle-btn'),
      searchBar: document.getElementById('search-bar'),
      searchInput: document.getElementById('search-input'),
      searchCaseBtn: document.getElementById('search-case-btn'),
      searchRegexBtn: document.getElementById('search-regex-btn'),
      searchPrevBtn: document.getElementById('search-prev-btn'),
      searchNextBtn: document.getElementById('search-next-btn'),
      searchCloseBtn: document.getElementById('search-close-btn'),
      pasteBtn: document.getElementById('paste-btn'),
      uploadBtn: document.getElementById('upload-btn'),
      uploadFileInput: document.getElementById('upload-file-input'),
      fontDecBtn: document.getElementById('font-dec-btn'),
      fontIncBtn: document.getElementById('font-inc-btn'),
      textSelectBtn: document.getElementById('text-select-btn'),
      extraKeysToggleBtn: document.getElementById('extra-keys-toggle-btn'),
      settingsBtn: document.getElementById('settings-btn'),
      settingsModal: document.getElementById('settings-modal'),
      settingsTitle: document.getElementById('settings-title'),
      settingsCloseBtn: document.getElementById('settings-close-btn'),
      settingLanguage: document.getElementById('setting-language'),
      settingTheme: document.getElementById('setting-theme'),
      settingFontSize: document.getElementById('setting-font-size'),
      settingFontSizeVal: document.getElementById('setting-font-size-val'),
      settingFontFamily: document.getElementById('setting-font-family'),
      settingCursorStyle: document.getElementById('setting-cursor-style'),
      settingCursorBlink: document.getElementById('setting-cursor-blink'),
      settingExtraKeys: document.getElementById('setting-extra-keys'),
      settingBell: document.getElementById('setting-bell'),
      settingCopyOnSelect: document.getElementById('setting-copy-on-select'),
      settingMouseMode: document.getElementById('setting-mouse-mode'),
      settingMinimalBar: document.getElementById('setting-minimal-bar'),
      renameModal: document.getElementById('rename-modal'),
      renameCloseBtn: document.getElementById('rename-close-btn'),
      renameCancelBtn: document.getElementById('rename-cancel-btn'),
      renameForm: document.getElementById('rename-form'),
      renameInput: document.getElementById('rename-input'),
      authModal: document.getElementById('auth-modal'),
      authForm: document.getElementById('auth-form'),
      authTokenInput: document.getElementById('auth-token-input'),
      authRememberInput: document.getElementById('auth-remember-input'),
      authError: document.getElementById('auth-error'),
    };
  }

  t() {
    return getTranslator(this.settings.language);
  }

  async init() {
    this.populateThemeSelect();
    this.syncSettingsUI();
    this.applyLanguage();
    this.applyTheme();
    this.applyLayoutSettings();
    this.renderExtraKeys();
    this.bindEvents();
    this.registerPwa();

    const authorized = await this.bootstrapSessions();
    if (authorized) {
      this.connectEventsSocket();
    }
  }

  applyLanguage() {
    const tr = this.t();
    document.documentElement.lang = this.settings.language === 'en' ? 'en' : 'zh-Hant';
    this.el.drawerCloseBtn.title = tr.drawerCloseTitle;
    this.el.drawerToggleBtn.title = tr.drawerOpenTitle;
    this.el.floatingDrawerBtn.title = tr.drawerOpenTitle;
    this.el.activeSessionPill.title = tr.sessionPillTitle;
    this.el.drawerSectionLabel.textContent = tr.sessionsSection;
    this.el.drawerKeyboardBtn.textContent = tr.keyboardBtn;
    this.el.drawerSettingsBtn.textContent = tr.settingsBtn;
    this.el.newSessionBtn.textContent = tr.newSessionBtn;
    this.el.newFailsafeBtn.textContent = tr.failsafeBtn;
    if (this.el.installAppBtn) {
      this.el.installAppBtn.textContent = tr.installAppBtn;
    }

    this.el.searchToggleBtn.title = tr.searchToggleTitle;
    this.el.pasteBtn.title = tr.pasteTitle;
    this.el.uploadBtn.title = tr.uploadTitle;
    this.el.dropOverlay.textContent = tr.dropHint;
    this.el.fontDecBtn.title = tr.fontDecTitle;
    this.el.fontIncBtn.title = tr.fontIncTitle;
    this.el.textSelectBtn.title = tr.textSelectTitle;
    this.el.extraKeysToggleBtn.title = tr.extraKeysToggleTitle;
    this.el.settingsBtn.title = tr.settingsBtn;

    this.el.searchInput.placeholder = tr.searchPlaceholder;
    this.el.searchCaseBtn.title = tr.searchCaseTitle;
    this.el.searchRegexBtn.title = tr.searchRegexTitle;
    this.el.searchPrevBtn.title = tr.searchPrevTitle;
    this.el.searchNextBtn.title = tr.searchNextTitle;
    this.el.searchCloseBtn.title = tr.closeTitle;

    this.el.scrollBottomBtn.textContent = tr.scrollBottom;
    this.el.scrollBottomBtn.title = tr.scrollBottomTitle;
    this.el.textSelectTitle.textContent = tr.textSelectOverlayHint;

    this.el.settingsTitle.textContent = tr.settingsTitle;
    const setText = (id, text) => {
      const node = document.getElementById(id);
      if (node) node.textContent = text;
    };
    setText('label-setting-language', tr.settingLanguage);
    setText('label-setting-theme', tr.settingTheme);
    setText('label-font-size-text', tr.settingFontSize);
    setText('label-setting-font-family', tr.settingFontFamily);
    setText('label-setting-cursor-style', tr.settingCursorStyle);
    setText('label-setting-cursor-blink', tr.settingCursorBlink);
    setText('label-setting-extra-keys', tr.settingExtraKeys);
    setText('label-setting-bell', tr.settingBell);
    setText('label-setting-copy-on-select', tr.settingCopyOnSelect);
    setText('label-setting-mouse-mode', tr.settingMouseMode);
    setText('label-setting-minimal-bar', tr.settingMinimalBar);

    const hintEl = document.getElementById('settings-hint');
    if (hintEl) hintEl.innerHTML = tr.settingsHint;

    const cursorOpts = this.el.settingCursorStyle.options;
    if (cursorOpts.length >= 3) {
      cursorOpts[0].textContent = tr.cursorBlock;
      cursorOpts[1].textContent = tr.cursorUnderline;
      cursorOpts[2].textContent = tr.cursorBar;
    }

    const layoutOpts = this.el.settingExtraKeys.options;
    if (layoutOpts.length >= 4) {
      layoutOpts[0].textContent = tr.layoutDefault;
      layoutOpts[1].textContent = tr.layoutCoding;
      layoutOpts[2].textContent = tr.layoutCompact;
      layoutOpts[3].textContent = tr.layoutHidden;
    }

    const bellOpts = this.el.settingBell.options;
    if (bellOpts.length >= 2) {
      bellOpts[0].textContent = tr.bellVisual;
      bellOpts[1].textContent = tr.bellOff;
    }

    setText('rename-title', tr.renameTitle);
    this.el.renameInput.placeholder = tr.renamePlaceholder;
    this.el.renameCancelBtn.textContent = tr.cancelBtn;
    setText('rename-save-btn', tr.saveBtn);

    setText('auth-title', tr.authTitle);
    const authDesc = document.getElementById('auth-desc');
    if (authDesc) authDesc.innerHTML = tr.authDesc;
    this.el.authTokenInput.placeholder = tr.authPlaceholder;
    setText('auth-remember-label', tr.authRemember);
    this.el.authError.textContent = tr.authError;
    setText('auth-submit-btn', tr.authUnlock);

    this.el.connectionStatus.textContent = this.el.connectionStatus.classList.contains('offline')
      ? tr.reconnecting
      : tr.connected;
    this.renderSessionList();
    this.updateActiveHeader();
  }

  populateThemeSelect() {
    this.el.settingTheme.innerHTML = '';
    for (const [key, theme] of Object.entries(THEMES)) {
      const opt = document.createElement('option');
      opt.value = key;
      opt.textContent = theme.label;
      this.el.settingTheme.appendChild(opt);
    }
  }

  syncSettingsUI() {
    this.el.settingLanguage.value = this.settings.language === 'en' ? 'en' : 'zh-TW';
    this.el.settingTheme.value = THEMES[this.settings.theme] ? this.settings.theme : 'termux';
    this.el.settingFontSize.value = String(this.settings.fontSize);
    this.el.settingFontSizeVal.textContent = String(this.settings.fontSize);
    this.el.settingFontFamily.value = this.settings.fontFamily;
    this.el.settingCursorStyle.value = this.settings.cursorStyle;
    this.el.settingCursorBlink.checked = Boolean(this.settings.cursorBlink);
    this.el.settingExtraKeys.value = this.settings.extraKeysLayout;
    this.el.settingBell.value = this.settings.bell;
    this.el.settingCopyOnSelect.checked = Boolean(this.settings.copyOnSelect);
    this.el.settingMouseMode.checked = Boolean(this.settings.mouseMode);
    this.el.settingMinimalBar.checked = Boolean(this.settings.minimalBar);
  }

  applyTheme() {
    const theme = THEMES[this.settings.theme] || THEMES.termux;
    const root = document.documentElement;
    root.style.setProperty('--bg', theme.uiBg);
    root.style.setProperty('--surface', theme.uiSurface);
    root.style.setProperty('--surface-elevated', theme.uiSurfaceElevated);
    root.style.setProperty('--border', theme.uiBorder);
    root.style.setProperty('--accent', theme.uiAccent);
    root.style.setProperty('--text', theme.uiText);
    root.style.setProperty('--muted', theme.uiMuted);

    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute('content', theme.uiBg);

    for (const rt of this.runtimes.values()) {
      rt.term.options.theme = theme.xterm;
      rt.term.options.fontSize = this.settings.fontSize;
      rt.term.options.fontFamily = this.settings.fontFamily;
      rt.term.options.cursorStyle = this.settings.cursorStyle;
      rt.term.options.cursorBlink = this.settings.cursorBlink;
      rt.fitAddon.fit();
    }
  }

  applyLayoutSettings() {
    const minimal = Boolean(this.settings.minimalBar);
    this.el.topbar.classList.toggle('hidden', minimal);
    this.el.floatingDrawerBtn.classList.toggle('hidden', !minimal);
    const mouseMode = Boolean(this.settings.mouseMode);
    this.el.terminalContainer.classList.toggle('select-mode', !mouseMode);
    const hideExtra = this.settings.extraKeysLayout === 'hidden';
    this.el.extraKeys.classList.toggle('hidden', hideExtra);
    this.el.extraKeysToggleBtn.classList.toggle('active', !hideExtra);
    this.fitActiveTerminal();
  }

  async apiFetch(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    const res = await fetch(url, { ...options, headers });
    if (res.status === 401) {
      this.showAuthModal();
      throw new Error('Unauthorized');
    }
    return res;
  }

  wsUrl(pathname) {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const base = `${proto}//${window.location.host}${pathname}`;
    if (this.token) {
      return `${base}?token=${encodeURIComponent(this.token)}`;
    }
    return base;
  }

  async bootstrapSessions() {
    try {
      const res = await this.apiFetch('/api/sessions');
      const data = await res.json();
      this.sessions = data.sessions || [];
      if (this.sessions.length === 0) {
        await this.createSession({ failsafe: false, silent: true });
      } else {
        this.renderSessionList();
        this.switchSession(this.sessions[0].id);
      }
      return true;
    } catch {
      return false;
    }
  }

  connectEventsSocket() {
    if (this.eventsWs) {
      this.eventsWs.close();
    }
    const ws = new WebSocket(this.wsUrl('/ws/events'));
    this.eventsWs = ws;

    ws.addEventListener('open', () => {
      this.el.connectionStatus.textContent = this.t().connected;
      this.el.connectionStatus.classList.remove('offline');
      for (const rt of this.runtimes.values()) {
        if (!rt.disposed && (!rt.ws || (rt.ws.readyState !== WebSocket.OPEN && rt.ws.readyState !== WebSocket.CONNECTING))) {
          clearTimeout(rt.reconnectTimer);
          this.connectTerminalSocket(rt);
        }
      }
    });

    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'sessions' && Array.isArray(msg.sessions)) {
          this.handleSessionsSync(msg.sessions);
        }
      } catch {
        // Ignore malformed events
      }
    });

    ws.addEventListener('close', () => {
      this.el.connectionStatus.textContent = this.t().reconnecting;
      this.el.connectionStatus.classList.add('offline');
      clearTimeout(this.eventsReconnectTimer);
      this.eventsReconnectTimer = setTimeout(() => {
        this.connectEventsSocket();
      }, 2000);
    });
  }

  handleSessionsSync(nextSessions) {
    this.sessions = nextSessions;
    const activeStillExists = nextSessions.some((s) => s.id === this.activeSessionId);

    // Dispose removed runtimes
    const validIds = new Set(nextSessions.map((s) => s.id));
    for (const [id, rt] of this.runtimes.entries()) {
      if (!validIds.has(id)) {
        this.disposeRuntime(id, rt);
      }
    }

    if (!activeStillExists && nextSessions.length > 0) {
      this.switchSession(nextSessions[0].id);
    } else if (nextSessions.length === 0) {
      this.activeSessionId = null;
      this.el.activeSessionLabel.textContent = this.t().noSessions;
      this.el.activeProcessBadge.textContent = '-';
    }

    this.renderSessionList();
    this.updateActiveHeader();
  }

  async createSession({ failsafe = false, silent = false } = {}) {
    const dims = this.estimateTerminalDims();
    try {
      const res = await this.apiFetch('/api/sessions', {
        method: 'POST',
        body: JSON.stringify({
          failsafe,
          cols: dims.cols,
          rows: dims.rows,
        }),
      });
      if (!res.ok) throw new Error('Failed to create session');
      const { session } = await res.json();
      if (!this.sessions.some((s) => s.id === session.id)) {
        this.sessions.push(session);
      }
      this.renderSessionList();
      this.switchSession(session.id);
      this.closeDrawer();
      if (!silent) {
        this.showToast(this.t().toastCreated(session.name));
      }
    } catch (err) {
      if (err.message !== 'Unauthorized') {
        this.showToast(this.t().toastCreateFailed);
      }
    }
  }

  async killSession(id) {
    try {
      await this.apiFetch(`/api/sessions/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      this.sessions = this.sessions.filter((s) => s.id !== id);
      const rt = this.runtimes.get(id);
      if (rt) {
        this.disposeRuntime(id, rt);
      }
      if (this.sessions.length === 0) {
        await this.createSession({ failsafe: false, silent: true });
      } else if (this.activeSessionId === id) {
        this.switchSession(this.sessions[0].id);
      }
      this.renderSessionList();
      this.updateActiveHeader();
    } catch {
      this.showToast(this.t().toastCloseFailed);
    }
  }

  async renameSession(id, name) {
    try {
      const res = await this.apiFetch(`/api/sessions/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ name }),
      });
      if (!res.ok) throw new Error('Rename failed');
      const { session } = await res.json();
      const idx = this.sessions.findIndex((s) => s.id === id);
      if (idx !== -1) this.sessions[idx] = session;
      this.renderSessionList();
      this.updateActiveHeader();
      this.showToast(this.t().toastRenamed(session.name));
    } catch {
      this.showToast(this.t().toastRenameFailed);
    }
  }

  estimateTerminalDims() {
    const active = this.runtimes.get(this.activeSessionId);
    if (active) {
      const proposed = active.fitAddon.proposeDimensions();
      if (proposed && proposed.cols > 1 && proposed.rows > 0) {
        return proposed;
      }
    }
    const rect = this.el.terminalContainer.getBoundingClientRect();
    const charW = this.settings.fontSize * 0.6;
    const charH = this.settings.fontSize * 1.25;
    return {
      cols: Math.max(20, Math.floor((rect.width - 20) / charW)),
      rows: Math.max(8, Math.floor((rect.height - 10) / charH)),
    };
  }

  ensureRuntime(sessionId) {
    if (this.runtimes.has(sessionId)) {
      return this.runtimes.get(sessionId);
    }

    const theme = THEMES[this.settings.theme] || THEMES.termux;
    const paneEl = document.createElement('div');
    paneEl.className = 'terminal-pane hidden';
    paneEl.dataset.sessionId = sessionId;
    this.el.terminalContainer.appendChild(paneEl);

    const term = new Terminal({
      theme: theme.xterm,
      fontSize: this.settings.fontSize,
      fontFamily: this.settings.fontFamily,
      cursorStyle: this.settings.cursorStyle,
      cursorBlink: this.settings.cursorBlink,
      allowProposedApi: true,
      scrollback: 10000,
      scrollOnUserInput: true,
      scrollSensitivity: 1.5,
      fastScrollSensitivity: 5,
      smoothScrollDuration: 0,
      overviewRuler: { width: 10 },
      macOptionIsMeta: true,
      macOptionClickForcesSelection: true,
      rightClickSelectsWord: true,
    });

    const fitAddon = new FitAddon();
    const searchAddon = new SearchAddon();
    const webLinksAddon = new WebLinksAddon();
    const unicodeAddon = new Unicode11Addon();

    term.loadAddon(fitAddon);
    term.loadAddon(searchAddon);
    term.loadAddon(webLinksAddon);
    term.loadAddon(unicodeAddon);
    term.unicode.activeVersion = '11';

    term.open(paneEl);

    const rt = {
      id: sessionId,
      paneEl,
      term,
      fitAddon,
      searchAddon,
      ws: null,
      reconnectTimer: null,
      disposed: false,
      initialized: false,
    };

    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true;

      // Copy / Paste shortcuts
      if (ev.ctrlKey && ev.shiftKey && ev.code === 'KeyC') {
        this.copyActiveSelection({ clear: false });
        return false;
      }
      if (ev.ctrlKey && !ev.shiftKey && !ev.altKey && !ev.metaKey && ev.code === 'KeyC' && term.hasSelection()) {
        this.copyActiveSelection({ clear: true });
        return false;
      }
      if (ev.ctrlKey && ev.shiftKey && ev.code === 'KeyV') {
        this.pasteToActive();
        return false;
      }
      if (ev.ctrlKey && ev.shiftKey && ev.code === 'KeyF') {
        this.openSearch();
        return false;
      }
      if (ev.ctrlKey && ev.altKey && ev.code === 'KeyN') {
        this.createSession();
        return false;
      }
      if (ev.ctrlKey && ev.altKey && ev.code === 'ArrowLeft') {
        this.cycleSession(-1);
        return false;
      }
      if (ev.ctrlKey && ev.altKey && ev.code === 'ArrowRight') {
        this.cycleSession(1);
        return false;
      }
      if (ev.shiftKey && !ev.ctrlKey && !ev.altKey) {
        if (ev.code === 'PageUp') {
          term.scrollPages(-1);
          return false;
        }
        if (ev.code === 'PageDown') {
          term.scrollPages(1);
          return false;
        }
        if (ev.code === 'Home') {
          term.scrollToTop();
          return false;
        }
        if (ev.code === 'End') {
          term.scrollToBottom();
          return false;
        }
      }
      return true;
    });

    term.onData((data) => {
      const payload = this.applyStickyModifiers(data);
      this.sendInput(rt, payload);
    });

    term.onResize(({ cols, rows }) => {
      if (rt.ws && rt.ws.readyState === WebSocket.OPEN) {
        rt.ws.send(JSON.stringify({ type: 'resize', cols, rows }));
      }
    });

    term.onBell(() => {
      if (this.settings.bell === 'visual') {
        this.el.bellFlash.classList.add('active');
        setTimeout(() => this.el.bellFlash.classList.remove('active'), 110);
      }
    });

    term.onTitleChange((title) => {
      rt.title = title;
      if (rt.id === this.activeSessionId) {
        document.title = title ? `${title} — z-term` : 'z-term';
      }
    });

    term.onScroll(() => {
      if (rt.id === this.activeSessionId) {
        this.updateScrollBottomButton(rt);
      }
    });

    term.onWriteParsed(() => {
      if (rt.id === this.activeSessionId) {
        this.updateScrollBottomButton(rt);
      }
    });

    this.bindTouchScroll(rt);
    this.bindMouseSelection(rt);

    // OSC 52 clipboard sync (for tmux / neovim / remote tools)
    term.parser.registerOscHandler(52, (data) => {
      const idx = data.indexOf(';');
      if (idx === -1) return false;
      const b64 = data.slice(idx + 1).trim();
      if (!b64 || b64 === '?') return false;
      try {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const text = new TextDecoder('utf-8').decode(bytes);
        if (text && navigator.clipboard) {
          navigator.clipboard.writeText(text).then(() => this.showToast(this.t().toastCopied)).catch(() => {});
        }
      } catch {
        // Ignore malformed base64
      }
      return true;
    });

    term.onSelectionChange(() => {});

    this.runtimes.set(sessionId, rt);
    this.connectTerminalSocket(rt);
    return rt;
  }

  connectTerminalSocket(rt) {
    if (rt.disposed) return;
    if (rt.ws) {
      try {
        rt.ws.close();
      } catch {
        // Ignore
      }
    }

    const ws = new WebSocket(this.wsUrl(`/ws/term/${encodeURIComponent(rt.id)}`));
    rt.ws = ws;

    ws.addEventListener('open', () => {
      if (rt.id === this.activeSessionId) {
        rt.fitAddon.fit();
        ws.send(JSON.stringify({
          type: 'resize',
          cols: rt.term.cols,
          rows: rt.term.rows,
        }));
      }
    });

    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.type === 'init') {
        const hasSeq = typeof msg.seq === 'number' && typeof msg.scrollbackStartSeq === 'number';
        if (!rt.initialized) {
          if (msg.scrollback) {
            rt.term.reset();
            rt.term.write(msg.scrollback);
          }
          rt.lastSeq = hasSeq ? msg.seq : (msg.scrollback ? msg.scrollback.length : 0);
        } else if (hasSeq) {
          const prevSeq = rt.lastSeq ?? 0;
          if (prevSeq >= msg.scrollbackStartSeq && prevSeq < msg.seq) {
            const delta = msg.scrollback.slice(prevSeq - msg.scrollbackStartSeq);
            if (delta) rt.term.write(delta);
          } else if (prevSeq < msg.scrollbackStartSeq && msg.scrollback) {
            rt.term.reset();
            rt.term.write(msg.scrollback);
          }
          rt.lastSeq = msg.seq;
        }
        rt.initialized = true;
        if (rt.id === this.activeSessionId) {
          rt.fitAddon.fit();
          ws.send(JSON.stringify({
            type: 'resize',
            cols: rt.term.cols,
            rows: rt.term.rows,
          }));
        }
      } else if (msg.type === 'output' && typeof msg.data === 'string') {
        rt.term.write(msg.data);
        if (typeof msg.seq === 'number') {
          rt.lastSeq = msg.seq;
        } else {
          rt.lastSeq = (rt.lastSeq || 0) + msg.data.length;
        }
      } else if (msg.type === 'exit') {
        this.showToast(this.t().toastExited(msg.exitCode));
      }
    });

    ws.addEventListener('close', (ev) => {
      if (rt.disposed || ev.code === 4004 || ev.code === 1000) return;
      clearTimeout(rt.reconnectTimer);
      const delay = ev.code === 1012 ? 400 : 1200;
      rt.reconnectTimer = setTimeout(() => {
        if (!rt.disposed && this.sessions.some((s) => s.id === rt.id)) {
          this.connectTerminalSocket(rt);
        }
      }, delay);
    });
  }

  disposeRuntime(id, rt) {
    rt.disposed = true;
    clearTimeout(rt.reconnectTimer);
    if (rt.ws) {
      try {
        rt.ws.close();
      } catch {
        // Ignore
      }
    }
    if (rt._onDocMouseUp) {
      document.removeEventListener('mouseup', rt._onDocMouseUp);
      rt._onDocMouseUp = null;
    }
    rt.term.dispose();
    rt.paneEl.remove();
    this.runtimes.delete(id);
  }

  switchSession(sessionId) {
    if (!sessionId) return;
    this.activeSessionId = sessionId;
    const rt = this.ensureRuntime(sessionId);

    for (const [id, item] of this.runtimes.entries()) {
      item.paneEl.classList.toggle('hidden', id !== sessionId);
    }

    this.renderSessionList();
    this.updateActiveHeader();
    this.updateScrollBottomButton(rt);

    requestAnimationFrame(() => {
      rt.fitAddon.fit();
      rt.term.focus();
      if (rt.ws && rt.ws.readyState === WebSocket.OPEN) {
        rt.ws.send(JSON.stringify({
          type: 'resize',
          cols: rt.term.cols,
          rows: rt.term.rows,
        }));
      }
    });
  }

  cycleSession(delta) {
    if (this.sessions.length < 2) return;
    const idx = this.sessions.findIndex((s) => s.id === this.activeSessionId);
    const nextIdx = (idx + delta + this.sessions.length) % this.sessions.length;
    const next = this.sessions[nextIdx];
    this.switchSession(next.id);
    this.showToast(next.name);
  }

  updateActiveHeader() {
    const active = this.sessions.find((s) => s.id === this.activeSessionId);
    if (!active) return;
    this.el.activeSessionLabel.textContent = active.name;
    this.el.activeProcessBadge.textContent = active.alive ? (active.processTitle || this.t().shellFallback) : this.t().exited;
    const rt = this.runtimes.get(active.id);
    document.title = rt?.title ? `${rt.title} — z-term` : `${active.name} — z-term`;
  }

  renderSessionList() {
    this.el.sessionList.innerHTML = '';
    for (const session of this.sessions) {
      const li = document.createElement('li');
      li.className = `session-item${session.id === this.activeSessionId ? ' active' : ''}`;
      li.setAttribute('role', 'option');
      li.setAttribute('aria-selected', String(session.id === this.activeSessionId));

      const info = document.createElement('div');
      info.className = 'session-item-info';

      const nameEl = document.createElement('div');
      nameEl.className = 'session-item-name';
      nameEl.textContent = `[${session.index}] ${session.name}`;

      const metaEl = document.createElement('div');
      metaEl.className = 'session-item-meta';
      if (session.alive) {
        const prefix = session.tmux ? 'tmux · ' : '';
        metaEl.textContent = `${prefix}${session.processTitle || this.t().shellFallback} · ${session.cols}x${session.rows}`;
      } else {
        metaEl.textContent = `${this.t().exited} (${session.exitCode ?? 0})`;
      }

      info.appendChild(nameEl);
      info.appendChild(metaEl);

      const actions = document.createElement('div');
      actions.className = 'session-item-actions';

      const renameBtn = document.createElement('button');
      renameBtn.className = 'session-item-btn';
      renameBtn.title = this.t().renameActionTitle;
      renameBtn.textContent = '✎';
      renameBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.openRenameModal(session);
      });

      const closeBtn = document.createElement('button');
      closeBtn.className = 'session-item-btn danger';
      closeBtn.title = this.t().closeActionTitle;
      closeBtn.textContent = '✕';
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.killSession(session.id);
      });

      actions.appendChild(renameBtn);
      actions.appendChild(closeBtn);
      li.appendChild(info);
      li.appendChild(actions);

      li.addEventListener('click', () => {
        this.switchSession(session.id);
        this.closeDrawer();
      });

      this.el.sessionList.appendChild(li);
    }
  }

  renderExtraKeys() {
    const layout = EXTRA_KEY_LAYOUTS[this.settings.extraKeysLayout] || EXTRA_KEY_LAYOUTS.default;
    this.el.extraKeys.innerHTML = '';

    for (const row of layout) {
      const rowEl = document.createElement('div');
      rowEl.className = 'extra-keys-row';

      for (const keyDef of row) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'extra-key';
        btn.textContent = keyDef.label;
        btn.dataset.keyId = keyDef.id;

        if (keyDef.modifier) {
          btn.dataset.modifier = keyDef.modifier;
          this.syncModifierButton(btn, keyDef.modifier);
        }

        let repeatTimer = null;
        let repeatInterval = null;
        let longPressTimer = null;
        let longPressTriggered = false;

        const clearTimers = () => {
          clearTimeout(repeatTimer);
          clearInterval(repeatInterval);
          clearTimeout(longPressTimer);
        };

        const fireKey = () => {
          const activeRt = this.runtimes.get(this.activeSessionId);
          if (!activeRt) return;
          if (
            (keyDef.id === 'PGUP' || keyDef.id === 'PGDN') &&
            this.modifiers.shift !== 'off' &&
            this.modifiers.ctrl === 'off' &&
            this.modifiers.alt === 'off' &&
            activeRt.term.buffer.active.type === 'normal'
          ) {
            activeRt.term.scrollPages(keyDef.id === 'PGUP' ? -1 : 1);
            if (this.modifiers.shift === 'armed') {
              this.modifiers.shift = 'off';
              this.updateModifierButtons();
            }
            activeRt.term.focus();
            return;
          }
          const seq = this.applyStickyModifiers(keyDef.seq);
          this.sendInput(activeRt, seq);
          activeRt.term.focus();
        };

        btn.addEventListener('pointerdown', (e) => {
          e.preventDefault();
          btn.classList.add('pressed');

          if (keyDef.modifier) {
            longPressTriggered = false;
            longPressTimer = setTimeout(() => {
              longPressTriggered = true;
              this.modifiers[keyDef.modifier] = 'locked';
              this.updateModifierButtons();
              this.showToast(this.t().toastLocked(keyDef.label));
            }, 420);
            return;
          }

          fireKey();
          if (keyDef.repeatable) {
            repeatTimer = setTimeout(() => {
              repeatInterval = setInterval(fireKey, 70);
            }, 340);
          }
        });

        btn.addEventListener('pointerup', (e) => {
          e.preventDefault();
          btn.classList.remove('pressed');
          clearTimers();

          if (keyDef.modifier && !longPressTriggered) {
            this.toggleModifier(keyDef.modifier);
          }
          this.focusActiveTerminal();
        });

        btn.addEventListener('pointercancel', () => {
          btn.classList.remove('pressed');
          clearTimers();
        });

        btn.addEventListener('pointerleave', () => {
          btn.classList.remove('pressed');
          clearTimers();
        });

        rowEl.appendChild(btn);
      }

      this.el.extraKeys.appendChild(rowEl);
    }
  }

  toggleModifier(mod) {
    const now = Date.now();
    const current = this.modifiers[mod];
    const isDoubleTap = now - this.lastModTap[mod] < 380;
    this.lastModTap[mod] = now;

    if (current === 'locked') {
      this.modifiers[mod] = 'off';
    } else if (current === 'armed') {
      this.modifiers[mod] = isDoubleTap ? 'locked' : 'off';
      if (this.modifiers[mod] === 'locked') {
        this.showToast(this.t().toastLocked(mod.toUpperCase()));
      }
    } else {
      this.modifiers[mod] = 'armed';
    }
    this.updateModifierButtons();
  }

  updateModifierButtons() {
    for (const btn of this.el.extraKeys.querySelectorAll('[data-modifier]')) {
      this.syncModifierButton(btn, btn.dataset.modifier);
    }
  }

  syncModifierButton(btn, mod) {
    const state = this.modifiers[mod];
    btn.classList.toggle('armed', state === 'armed');
    btn.classList.toggle('locked', state === 'locked');
  }

  applyStickyModifiers(data) {
    const shift = this.modifiers.shift !== 'off';
    const ctrl = this.modifiers.ctrl !== 'off';
    const alt = this.modifiers.alt !== 'off';
    if (!shift && !ctrl && !alt) return data;

    const result = applyModifiersToInput(data, { shift, ctrl, alt });

    let changed = false;
    for (const mod of ['shift', 'ctrl', 'alt']) {
      if (this.modifiers[mod] === 'armed') {
        this.modifiers[mod] = 'off';
        changed = true;
      }
    }
    if (changed) {
      this.updateModifierButtons();
    }
    return result;
  }

  sendInput(rt, data) {
    if (rt.ws && rt.ws.readyState === WebSocket.OPEN) {
      rt.ws.send(JSON.stringify({ type: 'input', data }));
    }
  }

  focusActiveTerminal() {
    const rt = this.runtimes.get(this.activeSessionId);
    if (rt) rt.term.focus();
  }

  fitActiveTerminal() {
    const rt = this.runtimes.get(this.activeSessionId);
    if (!rt) return;
    requestAnimationFrame(() => {
      rt.fitAddon.fit();
      if (rt.ws && rt.ws.readyState === WebSocket.OPEN) {
        rt.ws.send(JSON.stringify({
          type: 'resize',
          cols: rt.term.cols,
          rows: rt.term.rows,
        }));
      }
    });
  }

  adjustFontSize(delta) {
    const next = Math.min(28, Math.max(10, this.settings.fontSize + delta));
    if (next === this.settings.fontSize) return;
    this.settings.fontSize = next;
    saveSettings(this.settings);
    this.syncSettingsUI();
    this.applyTheme();
    this.showToast(this.t().toastFontSize(next));
  }

  async uploadFileBlob(blob, filename) {
    const payload = await blob.arrayBuffer();
    const headers = {
      'Content-Type': 'application/octet-stream',
      'X-Mime-Type': blob.type || 'application/octet-stream',
      'X-Filename': encodeURIComponent(filename || 'upload'),
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    const res = await fetch('/api/upload', {
      method: 'POST',
      headers,
      body: payload,
    });
    if (res.status === 401) {
      this.showAuthModal();
      throw new Error('Unauthorized');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  async uploadAndInsertFiles(files) {
    const rt = this.runtimes.get(this.activeSessionId);
    if (!rt || !files || files.length === 0) return;
    const list = Array.from(files);
    const uploadedPaths = [];

    for (const file of list) {
      const label = file.name || (file.type?.startsWith('image/') ? 'screenshot.png' : 'file');
      this.showToast(this.t().toastUploading(label));
      try {
        const result = await this.uploadFileBlob(file, label);
        if (result?.path) {
          uploadedPaths.push(result.path);
        }
      } catch (err) {
        if (err.message !== 'Unauthorized') {
          this.showToast(this.t().toastUploadFailed(err.message));
        }
      }
    }

    if (uploadedPaths.length > 0) {
      this.sendInput(rt, `${uploadedPaths.join(' ')} `);
      rt.term.focus();
      this.showToast(this.t().toastUploaded(uploadedPaths.length));
    }
  }

  async pasteToActive() {
    const rt = this.runtimes.get(this.activeSessionId);
    if (!rt) return;

    if (navigator.clipboard?.read) {
      try {
        const items = await navigator.clipboard.read();
        const clipboardFiles = [];
        for (const item of items) {
          const mediaType = item.types.find(
            (type) =>
              type.startsWith('image/') ||
              type.startsWith('audio/') ||
              type.startsWith('video/') ||
              type === 'application/pdf' ||
              type === 'application/zip' ||
              type === 'application/octet-stream'
          );
          if (mediaType) {
            const blob = await item.getType(mediaType);
            const rawSub = mediaType.split('/')[1]?.split('+')[0]?.replace(/[^a-z0-9]/gi, '') || 'bin';
            const ext = rawSub === 'jpeg' ? 'jpg' : rawSub === 'octetstream' ? 'bin' : rawSub;
            clipboardFiles.push(new File([blob], `clipboard.${ext}`, { type: mediaType }));
          }
        }
        if (clipboardFiles.length > 0) {
          await this.uploadAndInsertFiles(clipboardFiles);
          return;
        }
      } catch {
        // Fall through to readText()
      }
    }

    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        this.sendInput(rt, text);
        rt.term.focus();
      }
    } catch {
      this.showToast(this.t().toastClipboardBlocked);
    }
  }

  async copyActiveSelection({ clear = false } = {}) {
    const rt = this.runtimes.get(this.activeSessionId);
    if (!rt) return false;
    const sel = rt.term.getSelection();
    if (!sel) return false;
    try {
      await navigator.clipboard.writeText(sel);
      this.showToast(this.t().toastCopied);
      if (clear) {
        rt.term.clearSelection();
      }
      return true;
    } catch {
      this.showToast(this.t().toastClipboardBlocked);
      return false;
    }
  }

  /**
   * Allow direct left-mouse drag selection even when tmux/TUI enables mouse reporting,
   * unless Mouse Mode is toggled on (Shift+drag always selects text in xterm.js).
   */
  bindMouseSelection(rt) {
    const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
    let draggingSelection = false;

    rt.paneEl.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      draggingSelection = true;

      if (this.settings.mouseMode || rt.term.modes.mouseTrackingMode === 'none') return;
      const alreadyForced = isMac ? e.altKey : e.shiftKey;
      if (alreadyForced) return;

      e.preventDefault();
      e.stopImmediatePropagation();

      const cloned = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
        view: window,
        detail: e.detail,
        screenX: e.screenX,
        screenY: e.screenY,
        clientX: e.clientX,
        clientY: e.clientY,
        button: e.button,
        buttons: e.buttons,
        ctrlKey: e.ctrlKey,
        shiftKey: !isMac,
        altKey: isMac,
        metaKey: e.metaKey,
      });
      e.target.dispatchEvent(cloned);
    }, true);

    rt._onDocMouseUp = () => {
      if (!draggingSelection) return;
      draggingSelection = false;
      if (this.settings.copyOnSelect && rt.id === this.activeSessionId && rt.term.hasSelection()) {
        this.copyActiveSelection({ clear: false });
      }
    };
    document.addEventListener('mouseup', rt._onDocMouseUp);
  }

  extractTerminalBufferText(rt) {
    const buf = rt.term.buffer.active;
    const lines = [];
    for (let i = 0; i < buf.length; i++) {
      const line = buf.getLine(i);
      if (!line) continue;
      const text = line.translateToString(true);
      if (line.isWrapped && lines.length > 0) {
        lines[lines.length - 1] += text;
      } else {
        lines.push(text);
      }
    }
    while (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }
    return lines.join('\n');
  }

  async openTextSelectOverlay() {
    const rt = this.runtimes.get(this.activeSessionId);
    if (!rt) return;

    const contentEl = this.el.textSelectContent;
    contentEl.style.fontFamily = this.settings.fontFamily;
    contentEl.style.fontSize = `${this.settings.fontSize}px`;

    let text = this.extractTerminalBufferText(rt);
    const activeMeta = this.sessions.find((s) => s.id === rt.id);
    if (activeMeta?.tmux) {
      try {
        const res = await this.apiFetch(`/api/sessions/${encodeURIComponent(rt.id)}/text`);
        if (res.ok) {
          const data = await res.json();
          if (typeof data.text === 'string' && data.text.length > 0) {
            text = data.text.replace(/\n+$/, '');
          }
        }
      } catch {
        // Fall back to local xterm buffer
      }
    }

    contentEl.textContent = text;
    this.el.textSelectOverlay.classList.remove('hidden');

    const buf = rt.term.buffer.active;
    const ratio = buf.baseY > 0 ? Math.min(1, Math.max(0, buf.viewportY / buf.baseY)) : 1;
    requestAnimationFrame(() => {
      const maxScroll = Math.max(0, contentEl.scrollHeight - contentEl.clientHeight);
      contentEl.scrollTop = Math.round(maxScroll * ratio);
    });
  }

  closeTextSelectOverlay() {
    this.el.textSelectOverlay.classList.add('hidden');
    this.focusActiveTerminal();
  }

  toggleExtraKeys() {
    if (this.settings.extraKeysLayout === 'hidden') {
      this.settings.extraKeysLayout = this._prevExtraKeysLayout || 'default';
    } else {
      this._prevExtraKeysLayout = this.settings.extraKeysLayout;
      this.settings.extraKeysLayout = 'hidden';
    }
    saveSettings(this.settings);
    this.syncSettingsUI();
    this.renderExtraKeys();
    this.applyLayoutSettings();
  }

  openDrawer() {
    this.el.drawer.classList.add('open');
    this.el.drawerBackdrop.classList.add('open');
    this.el.drawer.setAttribute('aria-hidden', 'false');
  }

  closeDrawer() {
    this.el.drawer.classList.remove('open');
    this.el.drawerBackdrop.classList.remove('open');
    this.el.drawer.setAttribute('aria-hidden', 'true');
    this.focusActiveTerminal();
  }

  updateScrollBottomButton(rt) {
    if (!rt) return;
    const buf = rt.term.buffer.active;
    const isScrolledUp = buf.type === 'normal' && buf.viewportY < buf.baseY;
    this.el.scrollBottomBtn.classList.toggle('hidden', !isScrolledUp);
  }

  /**
   * Enable direct touch-drag scrolling (with inertia) on the entire terminal page
   * for both normal scrollback and alternate-screen TUI apps (less, vim, htop, tmux).
   */
  bindTouchScroll(rt) {
    let startX = null;
    let startY = null;
    let lastY = null;
    let lastTime = 0;
    let accumY = 0;
    let velocity = 0; // px per ms
    let mode = null; // null | 'scroll' | 'drawer' | 'ignore' | 'select'
    let inertiaRaf = null;
    let longPressTimer = null;

    const clearLongPress = () => {
      if (longPressTimer !== null) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
    };

    const stopInertia = () => {
      if (inertiaRaf !== null) {
        cancelAnimationFrame(inertiaRaf);
        inertiaRaf = null;
      }
    };

    const getLineHeight = () => {
      const cellH = rt.term._core?._renderService?.dimensions?.css?.cell?.height;
      return cellH && cellH > 0 ? cellH : Math.max(16, Math.round(this.settings.fontSize * 1.25));
    };

    const applyScrollDelta = (dy) => {
      const linePx = getLineHeight();
      accumY += dy;
      const steps = Math.trunc(accumY / linePx);
      if (steps === 0) return;
      accumY -= steps * linePx;

      const buf = rt.term.buffer.active;
      if (buf.type === 'normal') {
        // Dragging finger down (steps > 0) reveals older lines above (-steps)
        rt.term.scrollLines(-steps);
        return;
      }

      const count = Math.min(Math.abs(steps), 8);
      const scrollUp = steps > 0;
      if (rt.term.modes.mouseTrackingMode !== 'none') {
        const btn = scrollUp ? 64 : 65;
        const col = Math.max(1, Math.floor(rt.term.cols / 2));
        const row = Math.max(1, Math.floor(rt.term.rows / 2));
        this.sendInput(rt, `\x1b[<${btn};${col};${row}M`.repeat(count));
      } else {
        this.sendInput(rt, (scrollUp ? '\x1b[A' : '\x1b[B').repeat(count));
      }
    };

    rt.paneEl.addEventListener('touchstart', (e) => {
      stopInertia();
      clearLongPress();
      if (e.touches.length !== 1) {
        startX = null;
        startY = null;
        lastY = null;
        mode = null;
        return;
      }
      const t = e.touches[0];
      startX = t.clientX;
      startY = t.clientY;
      lastY = t.clientY;
      lastTime = performance.now();
      accumY = 0;
      velocity = 0;
      mode = null;

      longPressTimer = setTimeout(() => {
        longPressTimer = null;
        if (mode === null && rt.id === this.activeSessionId) {
          mode = 'select';
          navigator.vibrate?.(15);
          this.openTextSelectOverlay();
        }
      }, 450);
    }, { passive: true });

    rt.paneEl.addEventListener('touchmove', (e) => {
      if (lastY === null || e.touches.length !== 1) return;
      const t = e.touches[0];
      const curX = t.clientX;
      const curY = t.clientY;
      const dxTotal = curX - startX;
      const dyTotal = curY - startY;

      if (Math.abs(dxTotal) > 6 || Math.abs(dyTotal) > 6) {
        clearLongPress();
      }

      if (mode === null) {
        if (startX < 28 && Math.abs(dxTotal) > 10 && Math.abs(dxTotal) > Math.abs(dyTotal)) {
          mode = 'drawer';
          return;
        }
        if (Math.abs(dyTotal) > 6 && Math.abs(dyTotal) >= Math.abs(dxTotal)) {
          mode = 'scroll';
        } else if (Math.abs(dxTotal) > 14 && Math.abs(dxTotal) > Math.abs(dyTotal) * 1.4) {
          mode = 'ignore';
          return;
        } else {
          return;
        }
      }

      if (mode !== 'scroll') return;

      e.preventDefault();
      const now = performance.now();
      const dt = Math.max(1, now - lastTime);
      const dy = curY - lastY;
      lastY = curY;
      lastTime = now;

      const instantV = dy / dt;
      velocity = velocity * 0.45 + instantV * 0.55;
      applyScrollDelta(dy);
    }, { passive: false });

    const finishTouch = () => {
      clearLongPress();
      const wasScrolling = mode === 'scroll';
      const v0 = velocity;
      const buf = rt.term.buffer.active;
      startX = null;
      startY = null;
      lastY = null;
      mode = null;

      if (!wasScrolling || buf.type !== 'normal' || Math.abs(v0) < 0.25) {
        accumY = 0;
        return;
      }

      let v = Math.max(-4, Math.min(4, v0));
      let prev = performance.now();
      const stepInertia = (now) => {
        const dt = Math.min(32, Math.max(1, now - prev));
        prev = now;
        v *= Math.pow(0.92, dt / 16);
        if (Math.abs(v) < 0.04 || rt.disposed) {
          inertiaRaf = null;
          accumY = 0;
          return;
        }
        applyScrollDelta(v * dt);
        inertiaRaf = requestAnimationFrame(stepInertia);
      };
      inertiaRaf = requestAnimationFrame(stepInertia);
    };

    rt.paneEl.addEventListener('touchend', finishTouch, { passive: true });
    rt.paneEl.addEventListener('touchcancel', finishTouch, { passive: true });
  }

  openSearch() {
    this.el.searchBar.classList.remove('hidden');
    this.el.searchToggleBtn.classList.add('active');
    this.el.searchInput.focus();
    this.el.searchInput.select();
    this.fitActiveTerminal();
  }

  closeSearch() {
    this.el.searchBar.classList.add('hidden');
    this.el.searchToggleBtn.classList.remove('active');
    const rt = this.runtimes.get(this.activeSessionId);
    rt?.searchAddon.clearDecorations();
    this.fitActiveTerminal();
    this.focusActiveTerminal();
  }

  runSearch(direction = 'next') {
    const rt = this.runtimes.get(this.activeSessionId);
    if (!rt) return;
    const query = this.el.searchInput.value;
    if (!query) {
      rt.searchAddon.clearDecorations();
      return;
    }
    const opts = {
      caseSensitive: this.searchOpts.caseSensitive,
      regex: this.searchOpts.regex,
    };
    if (direction === 'prev') {
      rt.searchAddon.findPrevious(query, opts);
    } else {
      rt.searchAddon.findNext(query, opts);
    }
  }

  openSettings() {
    this.syncSettingsUI();
    this.el.settingsModal.classList.remove('hidden');
  }

  closeSettings() {
    this.el.settingsModal.classList.add('hidden');
    this.focusActiveTerminal();
  }

  openRenameModal(session) {
    this.renameTargetId = session.id;
    this.el.renameInput.value = session.name;
    this.el.renameModal.classList.remove('hidden');
    this.el.renameInput.focus();
    this.el.renameInput.select();
  }

  closeRenameModal() {
    this.renameTargetId = null;
    this.el.renameModal.classList.add('hidden');
  }

  showAuthModal() {
    this.el.authModal.classList.remove('hidden');
    this.el.authTokenInput.focus();
  }

  showToast(message) {
    this.el.toast.textContent = message;
    this.el.toast.classList.add('visible');
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.el.toast.classList.remove('visible');
    }, 1800);
  }

  registerPwa() {
    if ('serviceWorker' in navigator && window.isSecureContext) {
      navigator.serviceWorker.register('/sw.js').catch(() => {
        // Ignore registration errors on unsupported environments
      });
    }

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      this.deferredInstallPrompt = e;
      this.el.installAppBtn?.classList.remove('hidden');
    });

    window.addEventListener('appinstalled', () => {
      this.deferredInstallPrompt = null;
      this.el.installAppBtn?.classList.add('hidden');
    });

    this.el.installAppBtn?.addEventListener('click', async () => {
      if (!this.deferredInstallPrompt) return;
      this.deferredInstallPrompt.prompt();
      await this.deferredInstallPrompt.userChoice;
      this.deferredInstallPrompt = null;
      this.el.installAppBtn.classList.add('hidden');
    });
  }

  bindEvents() {
    // Drawer controls
    this.el.drawerToggleBtn.addEventListener('click', () => this.openDrawer());
    this.el.floatingDrawerBtn.addEventListener('click', () => this.openDrawer());
    this.el.activeSessionPill.addEventListener('click', () => this.openDrawer());
    this.el.drawerCloseBtn.addEventListener('click', () => this.closeDrawer());
    this.el.drawerBackdrop.addEventListener('click', () => this.closeDrawer());

    this.el.newSessionBtn.addEventListener('click', () => this.createSession({ failsafe: false }));
    this.el.newFailsafeBtn.addEventListener('click', () => this.createSession({ failsafe: true }));
    this.el.drawerKeyboardBtn.addEventListener('click', () => {
      this.toggleExtraKeys();
      this.closeDrawer();
    });
    this.el.drawerSettingsBtn.addEventListener('click', () => {
      this.closeDrawer();
      this.openSettings();
    });

    // Top bar actions
    this.el.extraKeysToggleBtn.addEventListener('click', () => this.toggleExtraKeys());
    this.el.textSelectBtn.addEventListener('click', () => this.openTextSelectOverlay());
    this.el.textSelectCloseBtn.addEventListener('click', () => this.closeTextSelectOverlay());
    this.el.fontDecBtn.addEventListener('click', () => this.adjustFontSize(-1));
    this.el.fontIncBtn.addEventListener('click', () => this.adjustFontSize(1));
    this.el.pasteBtn.addEventListener('click', () => this.pasteToActive());
    this.el.uploadBtn.addEventListener('click', () => this.el.uploadFileInput.click());
    this.el.uploadFileInput.addEventListener('change', async (e) => {
      const files = e.target.files;
      if (files && files.length > 0) {
        await this.uploadAndInsertFiles(files);
      }
      e.target.value = '';
    });

    // Clipboard image / file paste (Ctrl+V with screenshot)
    document.addEventListener('paste', (e) => {
      const target = e.target;
      const isOtherInput =
        target instanceof HTMLElement &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') &&
        !target.classList.contains('xterm-helper-textarea');
      if (isOtherInput) return;

      const items = e.clipboardData?.items ? Array.from(e.clipboardData.items) : [];
      const files = [];
      for (const item of items) {
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length === 0 && e.clipboardData?.files?.length) {
        files.push(...Array.from(e.clipboardData.files));
      }
      if (files.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        this.uploadAndInsertFiles(files);
      }
    }, true);

    // Drag & drop photo / media upload onto terminal
    let dragDepth = 0;
    const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
    this.el.terminalContainer.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth += 1;
      this.el.dropOverlay.classList.remove('hidden');
    });
    this.el.terminalContainer.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });
    this.el.terminalContainer.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) {
        this.el.dropOverlay.classList.add('hidden');
      }
    });
    this.el.terminalContainer.addEventListener('drop', async (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      this.el.dropOverlay.classList.add('hidden');
      if (e.dataTransfer?.files?.length) {
        await this.uploadAndInsertFiles(e.dataTransfer.files);
      }
    });
    this.el.settingsBtn.addEventListener('click', () => this.openSettings());
    this.el.scrollBottomBtn.addEventListener('click', () => {
      const rt = this.runtimes.get(this.activeSessionId);
      if (rt) {
        rt.term.scrollToBottom();
        rt.term.focus();
      }
    });

    // Search bar
    this.el.searchToggleBtn.addEventListener('click', () => {
      if (this.el.searchBar.classList.contains('hidden')) {
        this.openSearch();
      } else {
        this.closeSearch();
      }
    });
    this.el.searchCloseBtn.addEventListener('click', () => this.closeSearch());
    this.el.searchNextBtn.addEventListener('click', () => this.runSearch('next'));
    this.el.searchPrevBtn.addEventListener('click', () => this.runSearch('prev'));
    this.el.searchCaseBtn.addEventListener('click', () => {
      this.searchOpts.caseSensitive = !this.searchOpts.caseSensitive;
      this.el.searchCaseBtn.classList.toggle('active', this.searchOpts.caseSensitive);
      this.runSearch('next');
    });
    this.el.searchRegexBtn.addEventListener('click', () => {
      this.searchOpts.regex = !this.searchOpts.regex;
      this.el.searchRegexBtn.classList.toggle('active', this.searchOpts.regex);
      this.runSearch('next');
    });
    this.el.searchInput.addEventListener('input', () => this.runSearch('next'));
    this.el.searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.runSearch(e.shiftKey ? 'prev' : 'next');
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.closeSearch();
      }
    });

    // Settings modal
    this.el.settingsCloseBtn.addEventListener('click', () => this.closeSettings());
    this.el.settingsModal.addEventListener('click', (e) => {
      if (e.target === this.el.settingsModal) this.closeSettings();
    });

    const updateSetting = (key, val, { relayout = false, extraKeys = false } = {}) => {
      this.settings[key] = val;
      saveSettings(this.settings);
      this.applyTheme();
      if (extraKeys) this.renderExtraKeys();
      if (relayout) this.applyLayoutSettings();
    };

    this.el.settingLanguage.addEventListener('change', (e) => {
      updateSetting('language', e.target.value);
      this.applyLanguage();
    });
    this.el.settingTheme.addEventListener('change', (e) => updateSetting('theme', e.target.value));
    this.el.settingFontSize.addEventListener('input', (e) => {
      const val = Number.parseInt(e.target.value, 10);
      this.el.settingFontSizeVal.textContent = String(val);
      updateSetting('fontSize', val);
    });
    this.el.settingFontFamily.addEventListener('change', (e) => updateSetting('fontFamily', e.target.value));
    this.el.settingCursorStyle.addEventListener('change', (e) => updateSetting('cursorStyle', e.target.value));
    this.el.settingCursorBlink.addEventListener('change', (e) => updateSetting('cursorBlink', e.target.checked));
    this.el.settingExtraKeys.addEventListener('change', (e) =>
      updateSetting('extraKeysLayout', e.target.value, { relayout: true, extraKeys: true })
    );
    this.el.settingBell.addEventListener('change', (e) => updateSetting('bell', e.target.value));
    this.el.settingCopyOnSelect.addEventListener('change', (e) => updateSetting('copyOnSelect', e.target.checked));
    this.el.settingMouseMode.addEventListener('change', (e) =>
      updateSetting('mouseMode', e.target.checked, { relayout: true })
    );
    this.el.settingMinimalBar.addEventListener('change', (e) =>
      updateSetting('minimalBar', e.target.checked, { relayout: true })
    );

    // Rename modal
    this.el.renameCloseBtn.addEventListener('click', () => this.closeRenameModal());
    this.el.renameCancelBtn.addEventListener('click', () => this.closeRenameModal());
    this.el.renameForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = this.renameTargetId;
      const name = this.el.renameInput.value.trim();
      this.closeRenameModal();
      if (id && name) {
        await this.renameSession(id, name);
      }
    });

    // Auth modal
    this.el.authForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      this.token = this.el.authTokenInput.value.trim();
      sessionStorage.setItem(TOKEN_STORAGE_KEY, this.token);
      if (this.el.authRememberInput?.checked) {
        localStorage.setItem(TOKEN_STORAGE_KEY, this.token);
      } else {
        localStorage.removeItem(TOKEN_STORAGE_KEY);
      }
      this.el.authError.classList.add('hidden');
      const ok = await this.bootstrapSessions();
      if (ok) {
        this.el.authModal.classList.add('hidden');
        this.connectEventsSocket();
      } else {
        this.el.authError.classList.remove('hidden');
      }
    });

    // Responsive fit observers (including mobile keyboard visualViewport)
    const resizeObserver = new ResizeObserver(() => this.fitActiveTerminal());
    resizeObserver.observe(this.el.terminalContainer);

    window.addEventListener('resize', () => this.fitActiveTerminal());
    if (window.visualViewport) {
      const syncVisualViewport = () => {
        const vv = window.visualViewport;
        this.el.app.style.height = `${vv.height}px`;
        this.el.app.style.top = `${vv.offsetTop}px`;
        if (window.scrollY !== 0 || window.scrollX !== 0) {
          window.scrollTo(0, 0);
        }
        this.fitActiveTerminal();
      };
      window.visualViewport.addEventListener('resize', syncVisualViewport);
      window.visualViewport.addEventListener('scroll', syncVisualViewport);
      syncVisualViewport();
    }

    // Touch swipe from left edge to open drawer (Termux gesture!)
    let touchStartX = null;
    let touchStartY = null;
    let trackingEdgeSwipe = false;

    this.el.app.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      touchStartX = t.clientX;
      touchStartY = t.clientY;
      trackingEdgeSwipe = t.clientX < 28 || this.el.drawer.classList.contains('open');
    }, { passive: true });

    this.el.app.addEventListener('touchend', (e) => {
      if (!trackingEdgeSwipe || touchStartX === null || e.changedTouches.length !== 1) return;
      const t = e.changedTouches[0];
      const dx = t.clientX - touchStartX;
      const dy = Math.abs(t.clientY - touchStartY);
      if (dy < 60) {
        if (!this.el.drawer.classList.contains('open') && touchStartX < 28 && dx > 55) {
          this.openDrawer();
        } else if (this.el.drawer.classList.contains('open') && dx < -55) {
          this.closeDrawer();
        }
      }
      touchStartX = null;
      touchStartY = null;
      trackingEdgeSwipe = false;
    }, { passive: true });
  }
}

const app = new ZTermApp();
app.init();
