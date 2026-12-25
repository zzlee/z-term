import { Terminal } from '/vendor/xterm/xterm.mjs';
import { FitAddon } from '/vendor/xterm/addon-fit.mjs';
import { SearchAddon } from '/vendor/xterm/addon-search.mjs';
import { WebLinksAddon } from '/vendor/xterm/addon-web-links.mjs';
import { Unicode11Addon } from '/vendor/xterm/addon-unicode11.mjs';
import { WebglAddon } from '/vendor/xterm/addon-webgl.mjs';
import { THEMES } from './themes.js';
import { EXTRA_KEY_LAYOUTS, applyModifiersToInput } from './extra-keys.js';
import { getTranslator } from './i18n.js';
import { applyTerminalOutput, shouldSuppressTerminalInput } from './terminal-output.js';
import { describeSessionIndicators, displaySessionName } from './session-indicators.js';
import { dispatcherGroupKey, groupSessions, isGroupCollapsed } from './session-groups.js';
import {
  DEFAULT_SHORTCUTS, MODIFIER_COMBINATIONS, findShortcut, formatShortcut, shortcutFromEvent,
} from './shortcuts.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function createSvgEl(tag, attrs) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

function createOwnerIconSvg(owner) {
  const svg = createSvgEl('svg', {
    width: 13,
    height: 13,
    viewBox: '0 0 16 16',
    fill: 'none',
    'aria-hidden': 'true',
  });
  if (owner === 'managed') {
    svg.appendChild(createSvgEl('path', {
      d: 'M8 1.8v2.2',
      stroke: 'currentColor',
      'stroke-width': 1.4,
      'stroke-linecap': 'round',
    }));
    svg.appendChild(createSvgEl('circle', {
      cx: 8,
      cy: 1.6,
      r: 0.9,
      fill: 'currentColor',
    }));
    svg.appendChild(createSvgEl('rect', {
      x: 2.6,
      y: 4.2,
      width: 10.8,
      height: 8.6,
      rx: 2.4,
      stroke: 'currentColor',
      'stroke-width': 1.4,
    }));
    svg.appendChild(createSvgEl('circle', { cx: 6, cy: 8.4, r: 1.05, fill: 'currentColor' }));
    svg.appendChild(createSvgEl('circle', { cx: 10, cy: 8.4, r: 1.05, fill: 'currentColor' }));
    svg.appendChild(createSvgEl('path', {
      d: 'M6.2 10.9h3.6',
      stroke: 'currentColor',
      'stroke-width': 1.3,
      'stroke-linecap': 'round',
    }));
  } else {
    svg.appendChild(createSvgEl('circle', {
      cx: 8,
      cy: 5.2,
      r: 2.7,
      stroke: 'currentColor',
      'stroke-width': 1.5,
    }));
    svg.appendChild(createSvgEl('path', {
      d: 'M3.2 13.4c.5-2.5 2.3-3.9 4.8-3.9s4.3 1.4 4.8 3.9',
      stroke: 'currentColor',
      'stroke-width': 1.5,
      'stroke-linecap': 'round',
    }));
  }
  return svg;
}

function createTaskStateGlyphSvg(stateKey) {
  const svg = createSvgEl('svg', {
    width: 11,
    height: 11,
    viewBox: '0 0 16 16',
    fill: 'none',
    'aria-hidden': 'true',
  });
  switch (stateKey) {
    case 'starting':
      svg.appendChild(createSvgEl('path', {
        d: 'M8 2.5a5.5 5.5 0 1 1-4.76 2.75',
        stroke: 'currentColor',
        'stroke-width': 1.9,
        'stroke-linecap': 'round',
      }));
      svg.appendChild(createSvgEl('circle', { cx: 8, cy: 2.5, r: 1.1, fill: 'currentColor' }));
      break;
    case 'running':
      svg.appendChild(createSvgEl('polygon', {
        points: '4.5,2.8 13,8 4.5,13.2',
        fill: 'currentColor',
      }));
      break;
    case 'waiting':
      svg.appendChild(createSvgEl('path', {
        d: 'M8 2.6v6.4',
        stroke: 'currentColor',
        'stroke-width': 2.2,
        'stroke-linecap': 'round',
      }));
      svg.appendChild(createSvgEl('circle', { cx: 8, cy: 12.6, r: 1.35, fill: 'currentColor' }));
      break;
    case 'review':
      svg.appendChild(createSvgEl('polygon', {
        points: '8,2.2 13.8,8 8,13.8 2.2,8',
        stroke: 'currentColor',
        'stroke-width': 1.7,
        'stroke-linejoin': 'round',
      }));
      svg.appendChild(createSvgEl('circle', { cx: 8, cy: 8, r: 1.5, fill: 'currentColor' }));
      break;
    case 'accepted':
      svg.appendChild(createSvgEl('path', {
        d: 'M3 8.4l3.3 3.4L13 4.6',
        stroke: 'currentColor',
        'stroke-width': 2.1,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      }));
      break;
    case 'interrupted':
      svg.appendChild(createSvgEl('path', {
        d: 'M4 4l8 8M12 4l-8 8',
        stroke: 'currentColor',
        'stroke-width': 2.1,
        'stroke-linecap': 'round',
      }));
      break;
    default:
      break;
  }
  return svg;
}

const SETTINGS_STORAGE_KEY = 'zterm:settings';
const TOKEN_STORAGE_KEY = 'zterm:token';
const DEFAULT_BINDINGS = { ...DEFAULT_SHORTCUTS.terminal, ...DEFAULT_SHORTCUTS.search };
const MOBILE_SCROLLBACK_LINES = 5000;
const DESKTOP_SCROLLBACK_LINES = 20000;
const MOBILE_INITIAL_REPLAY_CHARS = 64 * 1024;
const DESKTOP_INITIAL_REPLAY_CHARS = 128 * 1024;
const MOBILE_SNAPSHOT_SCROLLBACK_LINES = 300;
const DESKTOP_SNAPSHOT_SCROLLBACK_LINES = 1000;
const BACKGROUND_WS_IDLE_MS = 10_000;
const MAX_BACKGROUND_PENDING_CHARS = 128 * 1024;
const MAX_WEBGL_CONTEXTS = 4;
const DESKTOP_PIN_MIN_WIDTH = 768;
const DESKTOP_PIN_MEDIA = '(min-width: 768px)';
const SIDEBAR_MIN_WIDTH = 240;
const SIDEBAR_MIN_TERMINAL_WIDTH = 420;
const SIDEBAR_KEY_STEP = 16;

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
  sidebarPinned: false,
  sidebarWidth: 280,
  collapsedGroups: {},
  shortcuts: DEFAULT_BINDINGS,
};

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    const saved = JSON.parse(raw);
    return {
      ...DEFAULT_SETTINGS,
      ...saved,
      collapsedGroups: saved?.collapsedGroups && typeof saved.collapsedGroups === 'object'
        ? saved.collapsedGroups : {},
      shortcuts: { ...DEFAULT_BINDINGS, ...saved?.shortcuts },
    };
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
    this.reviewDraftSessionId = null;
    this.reviewRequests = new Set();
    this.runtimes = new Map();
    this.webglLru = [];
    // Prefer xterm's DOM renderer on touch-first devices: WebGL can drop
    // glyphs without reporting context loss in mobile browsers and PWAs.
    this.webglDisabled = this.isCoarsePointer();
    this._lastSessionListKey = '';
    this.terminalFrame = null;
    this.fitPending = false;
    this.redrawPending = false;
    this.selectionUIPending = false;
    this.eventsWs = null;
    this.eventsReconnectTimer = null;
    this.toastTimer = null;
    this.renameTargetId = null;
    this.deferredInstallPrompt = null;
    this.desktopPinMedia = window.matchMedia?.(DESKTOP_PIN_MEDIA) || null;
    this.drawerOpen = false;
    this.sidebarWidth = null;
    this.sidebarMaxWidth = null;
    this.sidebarDrag = null;

    // Selection & modifier states: 'off' | 'armed' | 'locked'
    this.selectionMode = false;
    this.showTouchSelectionUI = false;
    this.modifiers = { shift: 'off', ctrl: 'off', alt: 'off' };
    this.lastModTap = { shift: 0, ctrl: 0, alt: 0 };
    this.searchOpts = { caseSensitive: false, regex: false };

    this.el = {
      app: document.getElementById('app'),
      drawer: document.getElementById('drawer'),
      drawerBackdrop: document.getElementById('drawer-backdrop'),
      drawerToggleBtn: document.getElementById('drawer-toggle-btn'),
      drawerPinBtn: document.getElementById('drawer-pin-btn'),
      drawerResize: document.getElementById('drawer-resize'),
      drawerPinLabel: document.getElementById('drawer-pin-label'),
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
      snapshotBtn: document.getElementById('snapshot-btn'),
      restoreBtn: document.getElementById('restore-btn'),
      shutdownBtn: document.getElementById('shutdown-btn'),
      extraKeys: document.getElementById('extra-keys'),
      terminalContainer: document.getElementById('terminal-container'),
      emptyState: document.getElementById('empty-state'),
      emptyStateText: document.getElementById('empty-state-text'),
      emptyStateNewBtn: document.getElementById('empty-state-new-btn'),
      reviewStrip: document.getElementById('review-strip'),
      reviewControls: document.getElementById('review-controls'),
      reviewFeedback: document.getElementById('review-feedback'),
      reviewAccept: document.getElementById('review-accept'),
      reviewNeedsChanges: document.getElementById('review-needs-changes'),
      reviewResult: document.getElementById('review-result'),
      reviewResultLabel: document.getElementById('review-result-label'),
      reviewResultFeedback: document.getElementById('review-result-feedback'),
      bellFlash: document.getElementById('bell-flash'),
      dropOverlay: document.getElementById('drop-overlay'),
      scrollBottomBtn: document.getElementById('scroll-bottom-btn'),
      selectModeBanner: document.getElementById('select-mode-banner'),
      selectModeBannerText: document.getElementById('select-mode-banner-text'),
      selectModeExitBtn: document.getElementById('select-mode-exit-btn'),
      selectionHandles: document.getElementById('selection-handles'),
      selHandleStart: document.getElementById('sel-handle-start'),
      selHandleEnd: document.getElementById('sel-handle-end'),
      selectionToolbar: document.getElementById('selection-toolbar'),
      selCopyBtn: document.getElementById('sel-copy-btn'),
      selLineBtn: document.getElementById('sel-line-btn'),
      selAllBtn: document.getElementById('sel-all-btn'),
      selClearBtn: document.getElementById('sel-clear-btn'),
      exitedBanner: document.getElementById('exited-banner'),
      exitedBannerText: document.getElementById('exited-banner-text'),
      exitedRestartBtn: document.getElementById('exited-restart-btn'),
      exitedCloseBtn: document.getElementById('exited-close-btn'),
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
      settingsGeneral: document.getElementById('settings-general'),
      settingsShortcutsBtn: document.getElementById('settings-shortcuts-btn'),
      settingsShortcuts: document.getElementById('settings-shortcuts'),
      shortcutsBackBtn: document.getElementById('shortcuts-back-btn'),
      shortcutsResetBtn: document.getElementById('shortcuts-reset-btn'),
      shortcutsList: document.getElementById('shortcuts-list'),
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

  isCoarsePointer() {
    return Boolean(window.matchMedia?.('(pointer: coarse)').matches);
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
    this.el.drawerCloseBtn.setAttribute('aria-label', tr.drawerCloseTitle);
    this.el.drawerToggleBtn.title = tr.drawerOpenTitle;
    this.el.drawerToggleBtn.setAttribute('aria-label', tr.drawerOpenTitle);
    this.el.floatingDrawerBtn.title = tr.drawerOpenTitle;
    this.el.floatingDrawerBtn.setAttribute('aria-label', tr.drawerOpenTitle);
    this.updateDrawerPinUI();
    if (this.el.drawerResize) {
      this.el.drawerResize.setAttribute('aria-label', tr.drawerResizeLabel);
      this.el.drawerResize.title = tr.drawerResizeHint;
    }
    this.el.activeSessionPill.title = tr.sessionPillTitle;
    this.el.drawerSectionLabel.textContent = tr.sessionsSection;
    this.el.drawerKeyboardBtn.textContent = tr.keyboardBtn;
    this.el.drawerSettingsBtn.textContent = tr.settingsBtn;
    this.el.newSessionBtn.textContent = tr.newSessionBtn;
    if (this.el.emptyStateText) this.el.emptyStateText.textContent = tr.noSessionsHint;
    if (this.el.emptyStateNewBtn) this.el.emptyStateNewBtn.textContent = `+ ${tr.newSessionBtn}`;
    this.el.newFailsafeBtn.textContent = tr.failsafeBtn;
    if (this.el.snapshotBtn) { this.el.snapshotBtn.textContent = tr.snapshotBtn; this.el.snapshotBtn.title = tr.snapshotTitle; }
    if (this.el.restoreBtn) { this.el.restoreBtn.textContent = tr.restoreBtn; this.el.restoreBtn.title = tr.restoreTitle; }
    if (this.el.shutdownBtn) { this.el.shutdownBtn.textContent = tr.shutdownBtn; this.el.shutdownBtn.title = tr.shutdownTitle; }
    if (this.el.installAppBtn) {
      this.el.installAppBtn.textContent = tr.installAppBtn;
    }

    this.updateShortcutTitles();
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
    this.el.searchCloseBtn.title = tr.closeTitle;
    this.el.reviewFeedback.placeholder = tr.reviewFeedback;
    this.el.reviewFeedback.setAttribute('aria-label', tr.reviewFeedback);
    this.el.reviewAccept.textContent = tr.reviewAccept;
    this.el.reviewNeedsChanges.textContent = tr.taskStates.needsChanges;
    this.updateActiveHeader();

    this.el.scrollBottomBtn.textContent = tr.scrollBottom;
    this.el.textSelectBtn.title = tr.textSelectTitle;
    this.el.selectModeBannerText.textContent = tr.selectModeBanner;
    this.el.selectModeExitBtn.textContent = tr.selectModeDone;
    this.el.selCopyBtn.textContent = tr.selCopyBtn;
    this.el.selLineBtn.textContent = tr.selLineBtn;
    this.el.selAllBtn.textContent = tr.selAllBtn;
    this.el.exitedRestartBtn.textContent = tr.exitedRestartBtn;
    this.el.exitedCloseBtn.textContent = tr.exitedCloseBtn;
    this.updateSelectionUI();
    this.updateExitedBanner();

    this.el.settingsTitle.textContent = tr.settingsTitle;
    this.el.settingsShortcutsBtn.textContent = `${tr.shortcutsTitle} →`;
    this.el.shortcutsBackBtn.textContent = tr.shortcutsBack;
    this.el.shortcutsResetBtn.textContent = tr.shortcutsReset;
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
    setText('settings-hint', tr.settingsHint);
    setText('shortcuts-hint', tr.shortcutsHint);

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
    }
    this.fitActiveTerminal();
  }

  applyLayoutSettings() {
    const minimal = Boolean(this.settings.minimalBar);
    this.el.topbar.classList.toggle('hidden', minimal);
    const mouseMode = Boolean(this.settings.mouseMode);
    this.el.terminalContainer.classList.toggle('select-mode', !mouseMode);
    const hideExtra = this.settings.extraKeysLayout === 'hidden';
    this.el.extraKeys.classList.toggle('hidden', hideExtra);
    this.el.extraKeysToggleBtn.classList.toggle('active', !hideExtra);
    this.syncDrawerState();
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
      this._bootstrapped = true;
      if (this.sessions.length === 0) {
        this.activeSessionId = null;
        this.renderSessionList();
        this.updateActiveHeader();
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
      const activeRt = this.runtimes.get(this.activeSessionId);
      if (activeRt && !activeRt.disposed && (!activeRt.ws || (activeRt.ws.readyState !== WebSocket.OPEN && activeRt.ws.readyState !== WebSocket.CONNECTING))) {
        clearTimeout(activeRt.reconnectTimer);
        this.connectTerminalSocket(activeRt);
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
    const reviews = new Map(this.sessions.filter((s) => s.review).map((s) => [s.id, s.review]));
    for (const session of nextSessions) {
      if (reviews.has(session.id)) {
        session.review = reviews.get(session.id);
        session.reviewPending = false;
      }
    }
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
    this.updateExitedBanner();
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

  async restartSession(id) {
    if (!id || this.sessions.some((session) => session.id === id && session.managed)) return;
    try {
      const res = await this.apiFetch(`/api/sessions/${encodeURIComponent(id)}/restart`, {
        method: 'POST',
      });
      if (!res.ok) throw new Error('Failed to restart session');
      const { session } = await res.json();
      const idx = this.sessions.findIndex((s) => s.id === id);
      if (idx !== -1) {
        this.sessions[idx] = session;
      }
      this.renderSessionList();
      this.updateActiveHeader();
      this.updateExitedBanner();
      this.focusActiveTerminal();
      this.showToast(this.t().toastRestarted(session.name));
    } catch (err) {
      if (err.message !== 'Unauthorized') {
        this.showToast(this.t().toastRestartFailed);
      }
    }
  }

  async killSession(id) {
    // Exited managed sessions are human-cleanable placeholders (daemon
    // humanCleanup); only live managed sessions stay dispatcher-controlled.
    if (this.sessions.some((session) => session.id === id && session.managed && session.alive)) return;
    try {
      const res = await this.apiFetch(`/api/sessions/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('Close failed');
      this.sessions = this.sessions.filter((s) => s.id !== id);
      const rt = this.runtimes.get(id);
      if (rt) {
        this.disposeRuntime(id, rt);
      }
      if (this.sessions.length === 0) {
        this.activeSessionId = null;
        this.el.activeSessionLabel.textContent = this.t().noSessions;
        this.el.activeProcessBadge.textContent = '-';
      } else if (this.activeSessionId === id) {
        this.switchSession(this.sessions[0].id);
      }
      this.renderSessionList();
      this.updateActiveHeader();
    } catch {
      this.showToast(this.t().toastCloseFailed);
    }
  }

  async snapshotSessions() {
    try {
      const res = await this.apiFetch('/api/snapshot', { method: 'POST', body: '{}' });
      if (!res.ok) throw new Error('Snapshot failed');
      const data = await res.json();
      this.showToast(this.t().toastSnapshot(data.count));
    } catch (err) {
      if (err.message !== 'Unauthorized') this.showToast(this.t().toastSnapshotFailed);
    }
  }

  async restoreSessions() {
    try {
      const res = await this.apiFetch('/api/restore', { method: 'POST', body: '{}' });
      if (!res.ok) throw new Error('Restore failed');
      const data = await res.json();
      this.showToast(this.t().toastRestored(data.restored.length, data.skipped.length));
      const list = await this.apiFetch('/api/sessions');
      const { sessions } = await list.json();
      this.sessions = sessions || this.sessions;
      this.renderSessionList();
    } catch (err) {
      if (err.message !== 'Unauthorized') this.showToast(this.t().toastRestoreFailed);
    }
  }

  async shutdownServer() {
    if (!window.confirm(this.t().shutdownConfirm)) return;
    try {
      const res = await this.apiFetch('/api/shutdown', { method: 'POST', body: '{}' });
      if (!res.ok) throw new Error('Shutdown failed');
      const data = await res.json();
      this.showToast(this.t().toastShutdown(data.count));
    } catch (err) {
      if (err.message !== 'Unauthorized') this.showToast(this.t().toastShutdownFailed);
    }
  }

  async renameSession(id, name) {
    if (this.sessions.some((session) => session.id === id && session.managed)) return;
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
    const session = this.sessions.find((entry) => entry.id === sessionId);
    const isActive = sessionId === this.activeSessionId;
    const paneEl = document.createElement('div');
    paneEl.className = isActive ? 'terminal-pane' : 'terminal-pane inactive';
    paneEl.dataset.sessionId = sessionId;
    paneEl.setAttribute('aria-hidden', String(!isActive));
    paneEl.inert = !isActive;
    this.el.terminalContainer.appendChild(paneEl);

    const term = new Terminal({
      theme: theme.xterm,
      fontSize: this.settings.fontSize,
      fontFamily: this.settings.fontFamily,
      cursorStyle: this.settings.cursorStyle,
      cursorBlink: this.settings.cursorBlink,
      allowProposedApi: true,
      scrollback: this.isCoarsePointer() ? MOBILE_SCROLLBACK_LINES : DESKTOP_SCROLLBACK_LINES,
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
    fitAddon.fit();

    const rt = {
      id: sessionId,
      managed: Boolean(session?.managed),
      paneEl,
      term,
      fitAddon,
      searchAddon,
      webglAddon: null,
      ws: null,
      reconnectTimer: null,
      idleDisconnectTimer: null,
      backgroundPaused: false,
      pendingMessages: [],
      pendingChars: 0,
      needsResync: false,
      disposed: false,
      initialized: false,
    };

    term.attachCustomKeyEventHandler((event) => this.handleTerminalShortcut(event, rt));

    term.onData((data) => {
      if (shouldSuppressTerminalInput(rt, data)) return;
      const payload = this.applyStickyModifiers(data);
      this.sendInput(rt, payload);
    });

    term.onResize(() => this.sendTerminalSize(rt));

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
      if (rt.id === this.activeSessionId) this.scheduleTerminalFrame({ selection: true });
    });

    this.bindTouchScroll(rt);
    this.bindMouseSelection(rt);

    // OSC 52 clipboard sync (for tmux / neovim / remote tools)
    term.parser.registerOscHandler(52, (data) => {
      if (rt.managed) return true;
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

    term.onSelectionChange(() => {
      if (rt.id !== this.activeSessionId) return;
      if (!term.hasSelection() && !this.draggingSelection) {
        this.showTouchSelectionUI = false;
      }
      this.scheduleTerminalFrame({ selection: true });
    });

    this.runtimes.set(sessionId, rt);
    if (isActive) {
      this.enableWebgl(rt);
    }
    this.connectTerminalSocket(rt);
    return rt;
  }

  queueBackgroundMessage(rt, msg) {
    if (msg.type === 'init') {
      rt.pendingMessages = [msg];
      rt.pendingChars = msg.scrollback?.length ?? 0;
    } else {
      const len = msg.data?.length ?? 0;
      const last = rt.pendingMessages[rt.pendingMessages.length - 1];
      if (last && last.type === 'output') {
        last.data += msg.data;
        last.seq = msg.seq;
      } else {
        rt.pendingMessages.push({ ...msg });
      }
      rt.pendingChars += len;
    }
    if (rt.pendingChars > MAX_BACKGROUND_PENDING_CHARS) {
      rt.needsResync = true;
      this.pauseBackgroundSocket(rt);
    }
  }

  flushPendingMessages(rt) {
    if (!rt.pendingMessages.length) return;
    const queue = rt.pendingMessages;
    rt.pendingMessages = [];
    rt.pendingChars = 0;
    for (const msg of queue) {
      applyTerminalOutput(rt, msg);
    }
    this.scheduleTerminalFrame({ selection: true });
  }

  pauseBackgroundSocket(rt) {
    if (rt.disposed) return;
    clearTimeout(rt.idleDisconnectTimer);
    rt.idleDisconnectTimer = null;
    clearTimeout(rt.reconnectTimer);
    rt.reconnectTimer = null;
    rt.backgroundPaused = true;
    rt.pendingMessages = [];
    rt.pendingChars = 0;
    const ws = rt.ws;
    rt.ws = null;
    if (ws) {
      try {
        ws.close(1000, 'Background idle');
      } catch {
        // Ignore
      }
    }
  }

  connectTerminalSocket(rt) {
    if (rt.disposed) return;
    clearTimeout(rt.idleDisconnectTimer);
    rt.idleDisconnectTimer = null;
    clearTimeout(rt.reconnectTimer);
    rt.reconnectTimer = null;
    rt.backgroundPaused = false;
    rt.needsResync = false;
    rt.pendingMessages = [];
    rt.pendingChars = 0;

    if (rt.ws) {
      const prevWs = rt.ws;
      rt.ws = null;
      try {
        prevWs.close();
      } catch {
        // Ignore
      }
    }

    const url = new URL(this.wsUrl(`/ws/term/${encodeURIComponent(rt.id)}`));
    url.searchParams.set('snapshot', '1');
    url.searchParams.set(
      'scrollbackLines',
      this.isCoarsePointer() ? MOBILE_SNAPSHOT_SCROLLBACK_LINES : DESKTOP_SNAPSHOT_SCROLLBACK_LINES
    );
    if (rt.initialized && Number.isSafeInteger(rt.lastSeq)) {
      url.searchParams.set('since', rt.lastSeq);
    } else {
      const initialChars = this.isCoarsePointer()
        ? MOBILE_INITIAL_REPLAY_CHARS
        : DESKTOP_INITIAL_REPLAY_CHARS;
      url.searchParams.set('maxChars', initialChars);
    }
    const ws = new WebSocket(url);
    rt.ws = ws;
    rt.lastSentSize = null;

    ws.addEventListener('open', () => {
      if (!rt.disposed && rt.ws === ws && rt.id === this.activeSessionId) {
        // Fit before initial history is parsed, avoiding a reflow of that history.
        rt.fitAddon.fit();
        this.sendTerminalSize(rt);
      }
    });

    ws.addEventListener('message', (ev) => {
      if (rt.disposed || rt.ws !== ws) return;
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.type === 'init') {
        rt.managed = Boolean(msg.session?.managed);
      }
      if (msg.type === 'init' || msg.type === 'output') {
        if (rt.id === this.activeSessionId) {
          applyTerminalOutput(rt, msg);
        } else {
          this.queueBackgroundMessage(rt, msg);
        }
      } else if (msg.type === 'inputError') {
        this.showToast(this.t().toastInputFailed(msg.message));
      } else if (msg.type === 'exit') {
        const s = this.sessions.find((item) => item.id === rt.id);
        if (s) {
          s.alive = false;
          s.exitCode = msg.exitCode ?? 0;
        }
        this.renderSessionList();
        this.updateActiveHeader();
        this.updateExitedBanner();
        if (!msg.autoClosed) {
          this.showToast(this.t().toastExited(msg.exitCode));
        }
      } else if (msg.type === 'meta' && msg.session) {
        const idx = this.sessions.findIndex((item) => item.id === rt.id);
        if (idx !== -1) {
          if (this.sessions[idx].review) {
            msg.session.review = this.sessions[idx].review;
            msg.session.reviewPending = false;
          }
          this.sessions[idx] = msg.session;
        }
        this.renderSessionList();
        this.updateActiveHeader();
        this.updateExitedBanner();
      }
    });

    ws.addEventListener('close', (ev) => {
      if (rt.disposed || rt.ws !== ws || rt.backgroundPaused || ev.code === 4004 || ev.code === 1000) return;
      clearTimeout(rt.reconnectTimer);
      const delay = ev.code === 1012 ? 400 : 1200;
      rt.reconnectTimer = setTimeout(() => {
        if (!rt.disposed && !rt.backgroundPaused && this.sessions.some((s) => s.id === rt.id)) {
          this.connectTerminalSocket(rt);
        }
      }, delay);
    });
  }

  disposeRuntime(id, rt) {
    rt.disposed = true;
    clearTimeout(rt.reconnectTimer);
    clearTimeout(rt.idleDisconnectTimer);
    this.webglLru = this.webglLru.filter((item) => item !== id);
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
    const group = dispatcherGroupKey(this.sessions.find((session) => session.id === sessionId));
    if (group && isGroupCollapsed(this.settings.collapsedGroups, group)) {
      this.setGroupCollapsed(group, false);
    }
    const previous = this.runtimes.get(this.activeSessionId);
    if (previous && previous.id !== sessionId) {
      // Another viewer may resize this PTY while it is in the background.
      if (previous.managed) previous.lastSentSize = null;
      clearTimeout(previous.idleDisconnectTimer);
      previous.idleDisconnectTimer = setTimeout(() => {
        previous.idleDisconnectTimer = null;
        if (!previous.disposed && previous.id !== this.activeSessionId) {
          this.pauseBackgroundSocket(previous);
        }
      }, BACKGROUND_WS_IDLE_MS);
    }
    this.activeSessionId = sessionId;
    const rt = this.ensureRuntime(sessionId);
    clearTimeout(rt.idleDisconnectTimer);
    rt.idleDisconnectTimer = null;

    for (const [id, item] of this.runtimes.entries()) {
      const inactive = id !== sessionId;
      item.paneEl.classList.toggle('inactive', inactive);
      item.paneEl.setAttribute('aria-hidden', String(inactive));
      item.paneEl.inert = inactive;
    }

    this.enableWebgl(rt);

    if (
      rt.backgroundPaused ||
      rt.needsResync ||
      !rt.ws ||
      rt.ws.readyState === WebSocket.CLOSED ||
      rt.ws.readyState === WebSocket.CLOSING
    ) {
      this.connectTerminalSocket(rt);
    } else {
      this.flushPendingMessages(rt);
    }

    this.renderSessionList();
    this.updateActiveHeader();
    this.fitActiveTerminal();

    if (!this.isCoarsePointer()) {
      requestAnimationFrame(() => {
        if (rt.disposed || this.activeSessionId !== sessionId) return;
        rt.term.focus();
      });
    }
  }

  enableWebgl(rt) {
    if (this.webglDisabled) return;
    if (rt.webglAddon) {
      this.webglLru = this.webglLru.filter((id) => id !== rt.id);
      this.webglLru.push(rt.id);
      return;
    }

    while (this.webglLru.length >= MAX_WEBGL_CONTEXTS) {
      const evictId = this.webglLru.shift();
      if (evictId === rt.id) continue;
      const victim = this.runtimes.get(evictId);
      if (victim?.webglAddon) {
        victim.webglAddon.dispose();
        victim.webglAddon = null;
      }
    }

    let addon;
    try {
      addon = new WebglAddon();
      rt.term.loadAddon(addon);
      rt.webglAddon = addon;
      this.webglLru.push(rt.id);
      addon.onContextLoss(() => {
        addon.dispose();
        if (rt.webglAddon === addon) {
          rt.webglAddon = null;
        }
        this.webglLru = this.webglLru.filter((id) => id !== rt.id);
      });
    } catch {
      // xterm's DOM renderer remains available when WebGL cannot initialize.
      addon?.dispose();
      this.webglDisabled = true;
    }
  }

  cycleSession(delta) {
    if (this.sessions.length < 2) return;
    const idx = this.sessions.findIndex((s) => s.id === this.activeSessionId);
    const nextIdx = (idx + delta + this.sessions.length) % this.sessions.length;
    const next = this.sessions[nextIdx];
    this.switchSession(next.id);
    this.showToast(next.name);
  }

  updateEmptyState() {
    const show = Boolean(this._bootstrapped && this.sessions.length === 0);
    this.el.emptyState?.classList.toggle('hidden', !show);
  }

  updateActiveHeader() {
    const active = this.sessions.find((s) => s.id === this.activeSessionId);
    this.updateReviewStrip(active);
    this.updateEmptyState();
    if (!active) {
      if (this.sessions.length === 0) {
        this.el.activeSessionLabel.textContent = this.t().noSessions;
        this.el.activeProcessBadge.textContent = '-';
        document.title = 'z-term';
      }
      this.updateExitedBanner();
      return;
    }
    const name = displaySessionName(active, this.t());
    this.el.activeSessionLabel.textContent = `[${active.index}] ${name}`;
    this.el.activeProcessBadge.textContent = active.alive ? (active.processTitle || this.t().shellFallback) : this.t().exited;
    if (active.managed) this.el.activeProcessBadge.textContent += ` · ${this.t().managedSession}`;
    const rt = this.runtimes.get(active.id);
    document.title = rt?.title ? `${rt.title} — z-term` : `${name} — z-term`;
    this.updateExitedBanner();
  }

  updateReviewStrip(session) {
    const pending = session?.managed && session.reviewPending && !session.review;
    const review = session?.managed && session.review;
    const draftId = pending ? session.id : null;
    if (draftId !== this.reviewDraftSessionId) {
      this.reviewDraftSessionId = draftId;
      this.el.reviewFeedback.value = '';
    }
    this.el.reviewStrip.classList.toggle('hidden', !pending && !review);
    this.el.reviewControls.classList.toggle('hidden', !pending);
    this.el.reviewResult.classList.toggle('hidden', !review);
    const busy = this.reviewRequests.has(session?.id);
    this.el.reviewAccept.disabled = busy;
    this.el.reviewNeedsChanges.disabled = busy;
    this.el.reviewFeedback.disabled = busy;
    if (review) {
      const tr = this.t();
      this.el.reviewResultLabel.dataset.result = review.result;
      this.el.reviewResultLabel.textContent = review.result === 'accepted'
        ? tr.taskStates.accepted : tr.taskStates.needsChanges;
      this.el.reviewResultFeedback.textContent = review.feedback || '';
      this.el.reviewResultFeedback.title = review.feedback || '';
    }
  }

  async submitReview(result) {
    const session = this.sessions.find((s) => s.id === this.activeSessionId);
    if (!session?.managed || !session.reviewPending || session.review || this.reviewRequests.has(session.id)) return;
    const feedback = this.el.reviewFeedback.value.trim();
    if ([...feedback].length > 1000) {
      this.showToast(this.t().reviewFeedbackTooLong);
      return;
    }
    this.reviewRequests.add(session.id);
    this.updateReviewStrip(session);
    try {
      const res = await this.apiFetch(`/api/sessions/${encodeURIComponent(session.id)}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ result, feedback }),
      });
      if (res.status === 409) {
        const latest = await this.apiFetch('/api/sessions');
        if (latest.ok) this.handleSessionsSync((await latest.json()).sessions);
        this.showToast(this.t().reviewConflict);
      } else {
        if (!res.ok) throw new Error('Review failed');
        const { session: updated } = await res.json();
        const current = this.sessions.find((s) => s.id === session.id);
        if (current) {
          current.review = updated.review;
          current.reviewPending = false;
          this.renderSessionList();
        }
      }
    } catch {
      this.showToast(this.t().reviewFailed);
    } finally {
      this.reviewRequests.delete(session.id);
      this.updateActiveHeader();
    }
  }

  updateExitedBanner() {
    const active = this.sessions.find((s) => s.id === this.activeSessionId);
    if (!active || active.alive || active.managed) {
      this.el.exitedBanner?.classList.add('hidden');
      return;
    }
    const binding = this.settings.shortcuts.restartSession;
    this.el.exitedBannerText.textContent = this.t().exitedBanner(
      active.exitCode ?? 0, binding && formatShortcut(binding)
    );
    this.el.exitedBanner.classList.remove('hidden');
  }

  setGroupCollapsed(group, collapsed) {
    this.settings.collapsedGroups = { ...this.settings.collapsedGroups, [group]: collapsed };
    saveSettings(this.settings);
  }

  renderSessionList() {
    const key = JSON.stringify([
      this.settings.language, this.activeSessionId, this.settings.collapsedGroups,
      this.sessions.map((s) => [
        s.id, s.index, s.name, s.oscTitle, s.customName, s.alive, s.tmux, s.managed, s.processTitle, s.cols, s.rows,
        s.exitCode, s.review?.id, s.dispatcher,
      ]),
    ]);
    if (key === this._lastSessionListKey) return;
    this._lastSessionListKey = key;

    const list = this.el.sessionList;
    const focusedGroup = list.contains(document.activeElement) ? document.activeElement.dataset.group : undefined;
    list.replaceChildren();
    const tr = this.t();
    list.setAttribute('aria-label', tr.sessionList);
    const { personal, groups } = groupSessions(this.sessions);
    for (const session of personal) list.appendChild(this.renderSessionRow(session, tr));
    for (const group of groups) {
      const { key, dispatcher, label, sessions, review, waiting } = group;
      const collapsed = isGroupCollapsed(this.settings.collapsedGroups, key);
      const entry = document.createElement('li');
      const header = document.createElement('button');
      header.type = 'button';
      header.className = 'session-group-header';
      header.dataset.group = key;
      header.setAttribute('aria-expanded', String(!collapsed));
      let title = tr.ungroupedSessions;
      if (dispatcher) {
        const agent = dispatcher.agent === 'codex' ? 'Codex' : dispatcher.agent;
        const id = dispatcher.sessionId;
        const shortId = `${id.length > 8 ? '…' : ''}${id.slice(-8)}`;
        title = [label, agent, shortId].filter(Boolean).join(' · ');
      }
      const counts = tr.sessionGroupCounts(sessions.length, review, waiting);
      header.title = dispatcher ? `${title}\n${dispatcher.sessionId}\n${counts}` : `${title}\n${counts}`;
      header.setAttribute('aria-label', `${title}. ${counts}`);

      const name = document.createElement('span');
      name.className = 'session-group-name';
      name.textContent = `${collapsed ? '▸' : '▾'} ${title}`;
      const summary = document.createElement('span');
      summary.className = 'session-group-counts';
      summary.textContent = `${sessions.length}  ◈ ${review}  ! ${waiting}`;
      header.append(name, summary);
      header.addEventListener('click', () => {
        this.setGroupCollapsed(key, !collapsed);
        this.renderSessionList();
      });
      entry.appendChild(header);
      if (!collapsed) {
        const rows = document.createElement('ul');
        rows.className = 'session-group-rows';
        for (const session of sessions) rows.appendChild(this.renderSessionRow(session, tr));
        entry.appendChild(rows);
      }
      list.appendChild(entry);
      if (focusedGroup === key) header.focus({ preventScroll: true });
    }
  }

  renderSessionRow(session, tr) {
    const indicator = describeSessionIndicators(session, tr);
    const li = document.createElement('li');
    const taskClass = indicator.taskState ? ` task-state-${indicator.taskState.key}` : '';
    li.className = `session-item${session.id === this.activeSessionId ? ' active' : ''} is-${indicator.owner}${taskClass}`;
    if (session.id === this.activeSessionId) li.setAttribute('aria-current', 'true');
    li.dataset.owner = indicator.owner;
    if (indicator.taskState) {
      li.dataset.taskState = indicator.taskState.key;
      li.dataset.taskStatus = indicator.taskState.status;
    }
    li.title = indicator.rowTooltip;

    const ownerIcon = document.createElement('span');
    ownerIcon.className = `session-owner-icon is-${indicator.owner}`;
    ownerIcon.setAttribute('role', 'img');
    ownerIcon.setAttribute('aria-label', indicator.ownerLabel);
    ownerIcon.title = indicator.ownerLabel;
    ownerIcon.appendChild(createOwnerIconSvg(indicator.owner));

    const info = document.createElement('div');
    info.className = 'session-item-info';

    const titleRow = document.createElement('div');
    titleRow.className = 'session-item-title-row';

    if (indicator.taskState) {
      const taskBadge = document.createElement('span');
      taskBadge.className = `session-task-indicator task-state-${indicator.taskState.key}`;
      taskBadge.setAttribute('role', 'img');
      taskBadge.setAttribute('aria-label', indicator.taskTooltip);
      taskBadge.title = indicator.taskTooltip;
      taskBadge.dataset.taskState = indicator.taskState.key;
      taskBadge.dataset.taskStatus = indicator.taskState.status;
      taskBadge.appendChild(createTaskStateGlyphSvg(indicator.taskState.key));
      titleRow.appendChild(taskBadge);
    }

    const nameEl = document.createElement('span');
    nameEl.className = 'session-item-name';
    nameEl.textContent = `[${session.index}] ${displaySessionName(session, tr)}`;
    titleRow.appendChild(nameEl);

    const metaEl = document.createElement('div');
    metaEl.className = 'session-item-meta';
    metaEl.textContent = indicator.metaText;

    info.appendChild(titleRow);
    info.appendChild(metaEl);

    const actions = document.createElement('div');
    actions.className = 'session-item-actions';

    const renameBtn = document.createElement('button');
    renameBtn.className = 'session-item-btn';
    renameBtn.title = tr.renameActionTitle;
    renameBtn.textContent = '✎';
    renameBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.openRenameModal(session);
    });

    const closeBtn = document.createElement('button');
    closeBtn.className = 'session-item-btn danger';
    closeBtn.title = tr.closeActionTitle;
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.killSession(session.id);
    });

    if (!session.alive) {
      const restartBtn = document.createElement('button');
      restartBtn.className = 'session-item-btn';
      restartBtn.title = tr.restartActionTitle;
      restartBtn.textContent = '↻';
      restartBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.restartSession(session.id);
      });
      actions.appendChild(restartBtn);
    }

    actions.appendChild(renameBtn);
    actions.appendChild(closeBtn);
    li.appendChild(ownerIcon);
    li.appendChild(info);
    // Exited managed sessions are leftover placeholders a human may clean up.
    if (!session.managed || !session.alive) li.appendChild(actions);

    li.addEventListener('click', () => {
      this.switchSession(session.id);
      this.closeDrawer();
    });

    return li;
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
          this.sendInput(activeRt, seq, { fromExtraKeys: true });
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

  sendInput(rt, data, { fromExtraKeys = false } = {}) {
    const meta = this.sessions.find((s) => s.id === rt.id);
    if (meta && !meta.alive) {
      if (meta.managed) return;
      const usesDefault = this.settings.shortcuts.restartSession === DEFAULT_SHORTCUTS.terminal.restartSession;
      if ((fromExtraKeys || usesDefault) && (data === '\r' || data === '\n')) {
        this.restartSession(rt.id);
      }
      return;
    }
    if (rt.ws && rt.ws.readyState === WebSocket.OPEN) {
      rt.ws.send(JSON.stringify({ type: 'input', data }));
    }
  }

  focusActiveTerminal() {
    const rt = this.runtimes.get(this.activeSessionId);
    if (rt) rt.term.focus();
  }

  sendTerminalSize(rt) {
    if (rt.ws?.readyState !== WebSocket.OPEN) return;
    if (rt.id !== this.activeSessionId) return;
    const { cols, rows } = rt.term;
    if (rt.lastSentSize?.cols === cols && rt.lastSentSize.rows === rows) return;
    rt.ws.send(JSON.stringify({ type: 'resize', cols, rows }));
    rt.lastSentSize = { cols, rows };
  }

  fitActiveTerminal() {
    this.scheduleTerminalFrame({ fit: true });
  }

  scheduleTerminalFrame({ fit = false, redraw = false, selection = false } = {}) {
    this.fitPending ||= fit;
    this.redrawPending ||= redraw;
    this.selectionUIPending ||= selection;
    if (this.terminalFrame !== null) return;
    this.terminalFrame = requestAnimationFrame(() => {
      this.terminalFrame = null;
      const fit = this.fitPending;
      const redraw = this.redrawPending;
      const selection = this.selectionUIPending;
      this.fitPending = this.redrawPending = this.selectionUIPending = false;
      const rt = this.runtimes.get(this.activeSessionId);
      if (!rt) return;
      if (fit) {
        rt.fitAddon.fit();
        this.sendTerminalSize(rt);
      }
      if (redraw) rt.term.refresh(0, rt.term.rows - 1);
      this.updateScrollBottomButton(rt);
      if (fit || selection) this.updateSelectionUI(rt);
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
      if (text && !rt.disposed && rt.id === this.activeSessionId) {
        if (rt.managed) {
          rt.term.paste(text);
        } else {
          this.sendInput(rt, text);
        }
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
   * Mouse handling:
   * - If the TUI/app has enabled mouse tracking, pass events through so TUI clicks work.
   * - If "Mouse Mode" is explicitly on, also pass through.
   * - Use Shift+drag (or Option+drag on macOS) for native xterm selection when mouse
   *   tracking is active. The "Select" toggle forces selection even during mouse tracking.
   * - When mouse tracking is off, let xterm handle normal selection.
   */
  bindMouseSelection(rt) {
    const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
    let draggingSelection = false;

    rt.paneEl.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      draggingSelection = true;

      const mouseTrackingActive = rt.term.modes.mouseTrackingMode !== 'none';

      // Explicit selection mode: force text selection even when TUI mouse tracking is on.
      if (this.selectionMode) {
        if (!mouseTrackingActive) return; // xterm will select normally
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
        return;
      }

      // Respect TUI mouse tracking (fix: opencode/tmux mouse clicks should work by default).
      if (mouseTrackingActive) return;

      // No mouse tracking: normal xterm selection.
      if (!this.settings.mouseMode) return;

      // Mouse mode on but no tracking active: nothing special to intercept.
      return;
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

  getTerminalMetrics(rt) {
    const screenEl = rt?.term?.element?.querySelector('.xterm-screen');
    if (!screenEl || !rt.term.cols || !rt.term.rows) return null;
    const screenRect = screenEl.getBoundingClientRect();
    const containerRect = this.el.terminalContainer.getBoundingClientRect();
    const cellW = screenRect.width / rt.term.cols;
    const cellH = screenRect.height / rt.term.rows;
    if (!(cellW > 0 && cellH > 0)) return null;
    return { screenRect, containerRect, cellW, cellH };
  }

  clientToBufferCell(rt, clientX, clientY, { roundX = false } = {}) {
    const m = this.getTerminalMetrics(rt);
    if (!m) return null;
    const buf = rt.term.buffer.active;
    const rawX = (clientX - m.screenRect.left) / m.cellW;
    const rawY = (clientY - m.screenRect.top) / m.cellH;
    const col = Math.max(0, Math.min(rt.term.cols - 1, roundX ? Math.round(rawX) : Math.floor(rawX)));
    const vpRow = Math.max(0, Math.min(rt.term.rows - 1, Math.floor(rawY)));
    const row = Math.max(0, Math.min(buf.length - 1, buf.viewportY + vpRow));
    return { col, row, vpRow };
  }

  snapCellRangeForChar(rt, col, row) {
    const buf = rt.term.buffer.active;
    const line = buf.getLine(row);
    let startCol = Math.max(0, Math.min(rt.term.cols - 1, col));
    let endCol = Math.min(rt.term.cols, startCol + 1);
    const cell = line?.getCell(startCol);
    if (cell) {
      const w = cell.getWidth();
      if (w === 0 && startCol > 0) {
        startCol -= 1;
      } else if (w === 2) {
        endCol = Math.min(rt.term.cols, startCol + 2);
      }
    }
    return { startCol, endCol, row };
  }

  selectBufferRange(rt, startCol, startRow, endCol, endRow, { inclusiveB = true } = {}) {
    const cols = rt.term.cols;
    let aCol = Math.max(0, Math.min(cols, startCol));
    let aRow = Math.max(0, Math.min(rt.term.buffer.active.length - 1, startRow));
    let bCol = Math.max(0, Math.min(cols, endCol));
    let bRow = Math.max(0, Math.min(rt.term.buffer.active.length - 1, endRow));

    const aEarlier = aRow < bRow || (aRow === bRow && aCol <= bCol);
    if (!aEarlier) {
      [aCol, aRow, bCol, bRow] = [bCol, bRow, aCol, aRow];
    }

    const startSnap = this.snapCellRangeForChar(rt, Math.min(cols - 1, aCol), aRow);
    aCol = startSnap.startCol;

    if (inclusiveB) {
      const endSnap = this.snapCellRangeForChar(rt, Math.min(cols - 1, bCol), bRow);
      bCol = endSnap.endCol;
    }

    const len = Math.max(1, (bRow - aRow) * cols + (bCol - aCol));
    rt.term.select(aCol, aRow, len);
  }

  selectSmartTokenAt(rt, col, row) {
    const buf = rt.term.buffer.active;
    const line = buf.getLine(row);
    const cols = rt.term.cols;
    if (!line) {
      this.selectBufferRange(rt, col, row, col, row);
      return { anchorA: { col, row }, anchorB: { col: Math.min(cols, col + 1), row } };
    }

    const isTokenChar = (ch) => /[A-Za-z0-9_.\-/:~@#%&?=+]/.test(ch);
    const isCjkChar = (ch) => /[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/.test(ch);
    const cellCharAt = (c) => {
      const snap = this.snapCellRangeForChar(rt, c, row);
      const cell = line.getCell(snap.startCol);
      return { chars: cell ? cell.getChars() : '', startCol: snap.startCol, endCol: snap.endCol };
    };

    const hit = cellCharAt(col);
    if (!hit.chars || hit.chars === ' ') {
      const trimmed = line.translateToString(true);
      if (trimmed.length > 0) {
        const firstNonSpace = trimmed.search(/\S/);
        const sCol = firstNonSpace >= 0 ? firstNonSpace : 0;
        const eCol = Math.min(cols, trimmed.length);
        const len = Math.max(1, eCol - sCol);
        rt.term.select(sCol, row, len);
        return { anchorA: { col: sCol, row }, anchorB: { col: eCol, row } };
      }
      rt.term.select(hit.startCol, row, Math.max(1, hit.endCol - hit.startCol));
      return { anchorA: { col: hit.startCol, row }, anchorB: { col: hit.endCol, row } };
    }

    const matchFn = isTokenChar(hit.chars) ? isTokenChar : (isCjkChar(hit.chars) ? isCjkChar : null);
    let sCol = hit.startCol;
    let eCol = hit.endCol;
    if (matchFn) {
      while (sCol > 0) {
        const prev = cellCharAt(sCol - 1);
        if (!prev.chars || !matchFn(prev.chars)) break;
        sCol = prev.startCol;
      }
      while (eCol < cols) {
        const next = cellCharAt(eCol);
        if (!next.chars || !matchFn(next.chars)) break;
        eCol = next.endCol;
      }
    }

    rt.term.select(sCol, row, Math.max(1, eCol - sCol));
    return { anchorA: { col: sCol, row }, anchorB: { col: eCol, row } };
  }

  expandSelectionToLogicalLines(rt) {
    if (!rt) return;
    const pos = rt.term.getSelectionPosition();
    if (!pos) return;
    const buf = rt.term.buffer.active;
    let startY = pos.start.y;
    let endY = pos.end.y;
    while (startY > 0 && buf.getLine(startY)?.isWrapped) {
      startY -= 1;
    }
    while (endY + 1 < buf.length && buf.getLine(endY + 1)?.isWrapped) {
      endY += 1;
    }
    rt.term.selectLines(startY, endY);
    this.showTouchSelectionUI = true;
    this.updateSelectionUI(rt);
  }

  toggleSelectionMode() {
    this.selectionMode = !this.selectionMode;
    this.el.textSelectBtn.classList.toggle('active', this.selectionMode);
    this.el.terminalContainer.classList.toggle('select-mode', this.selectionMode);
    const rt = this.runtimes.get(this.activeSessionId);
    if (!this.selectionMode && !rt?.term.hasSelection()) {
      this.showTouchSelectionUI = false;
    }
    this.updateSelectionUI(rt);
    if (!this.selectionMode) {
      this.focusActiveTerminal();
    }
  }

  exitSelectionMode({ clearSelection = false } = {}) {
    this.selectionMode = false;
    this.el.textSelectBtn.classList.remove('active');
    this.el.terminalContainer.classList.remove('select-mode');
    const rt = this.runtimes.get(this.activeSessionId);
    if (clearSelection && rt?.term.hasSelection()) {
      rt.term.clearSelection();
    }
    if (!rt?.term.hasSelection()) {
      this.showTouchSelectionUI = false;
    }
    this.updateSelectionUI(rt);
    this.focusActiveTerminal();
  }

  updateSelectionUI(rt = this.runtimes.get(this.activeSessionId)) {
    const hasSel = Boolean(rt && rt.id === this.activeSessionId && rt.term.hasSelection());
    const showBanner = Boolean(this.selectionMode && !hasSel);
    this.el.selectModeBanner.classList.toggle('hidden', !showBanner);

    const showHandles = Boolean(hasSel && (this.showTouchSelectionUI || this.selectionMode));
    const showToolbar = Boolean(hasSel && (this.showTouchSelectionUI || this.selectionMode || !this.settings.copyOnSelect));

    if (!showToolbar) {
      this.el.selectionHandles.classList.add('hidden');
      this.el.selectionToolbar.classList.add('hidden');
      return;
    }

    const pos = rt.term.getSelectionPosition();
    const m = pos ? this.getTerminalMetrics(rt) : null;
    if (!pos || !m) {
      this.el.selectionHandles.classList.add('hidden');
      this.el.selectionToolbar.classList.add('hidden');
      return;
    }

    const ox = m.screenRect.left - m.containerRect.left;
    const oy = m.screenRect.top - m.containerRect.top;
    const vpY = rt.term.buffer.active.viewportY;
    const rows = rt.term.rows;
    const vpStartRow = pos.start.y - vpY;
    const vpEndRow = pos.end.y - vpY;

    if (showHandles) {
      this.el.selectionHandles.classList.remove('hidden');
      const startVisible = vpStartRow >= 0 && vpStartRow < rows;
      this.el.selHandleStart.classList.toggle('hidden', !startVisible);
      if (startVisible) {
        const sx = ox + pos.start.x * m.cellW;
        const sy = oy + (vpStartRow + 1) * m.cellH;
        this.el.selHandleStart.style.left = `${Math.round(sx - 40)}px`;
        this.el.selHandleStart.style.top = `${Math.round(sy)}px`;
      }

      const endVisible = vpEndRow >= 0 && vpEndRow < rows;
      this.el.selHandleEnd.classList.toggle('hidden', !endVisible);
      if (endVisible) {
        const ex = ox + pos.end.x * m.cellW;
        const ey = oy + (vpEndRow + 1) * m.cellH;
        this.el.selHandleEnd.style.left = `${Math.round(ex)}px`;
        this.el.selHandleEnd.style.top = `${Math.round(ey)}px`;
      }
    } else {
      this.el.selectionHandles.classList.add('hidden');
    }

    this.el.selectionToolbar.classList.remove('hidden');

    const tbRect = this.el.selectionToolbar.getBoundingClientRect();
    const tbW = tbRect.width || 200;
    const tbH = tbRect.height || 34;
    const clampedStartRow = Math.max(0, Math.min(rows - 1, vpStartRow));
    const clampedEndRow = Math.max(0, Math.min(rows - 1, vpEndRow));
    const selTopPx = oy + clampedStartRow * m.cellH;
    const selBottomPx = oy + (clampedEndRow + 1) * m.cellH;

    let top = selTopPx - tbH - 10;
    if (top < 8) {
      top = selBottomPx + (showHandles ? 36 : 10);
    }
    top = Math.max(8, Math.min(m.containerRect.height - tbH - 8, top));

    const midCol = vpStartRow === vpEndRow ? (pos.start.x + pos.end.x) / 2 : rt.term.cols / 2;
    const desiredLeft = ox + midCol * m.cellW - tbW / 2;
    const left = Math.max(8, Math.min(m.containerRect.width - tbW - 8, desiredLeft));

    this.el.selectionToolbar.style.left = `${Math.round(left)}px`;
    this.el.selectionToolbar.style.top = `${Math.round(top)}px`;
  }

  startSelectionAutoScroll(rt, getLastPoint, onScrollStep) {
    let timer = null;
    timer = setInterval(() => {
      const pt = getLastPoint();
      if (!pt || rt.id !== this.activeSessionId) return;
      const box = this.el.terminalContainer.getBoundingClientRect();
      const buf = rt.term.buffer.active;
      let delta = 0;
      if (pt.clientY < box.top + 28 && buf.viewportY > 0) {
        delta = pt.clientY < box.top + 10 ? -2 : -1;
      } else if (pt.clientY > box.bottom - 28 && buf.viewportY < buf.baseY) {
        delta = pt.clientY > box.bottom - 10 ? 2 : 1;
      }
      if (delta !== 0) {
        rt.term.scrollLines(delta);
        onScrollStep(pt);
      }
    }, 65);
    return () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
  }

  bindSelectionHandles() {
    const attachHandle = (handleEl, which) => {
      let fixedAnchor = null;
      let grabOffset = { dx: 0, dy: -16 };
      let lastPt = null;
      let stopAutoScroll = null;

      const updateFromPoint = (clientX, clientY) => {
        const rt = this.runtimes.get(this.activeSessionId);
        if (!rt || !fixedAnchor) return;
        const cell = this.clientToBufferCell(rt, clientX + grabOffset.dx, clientY + grabOffset.dy);
        if (!cell) return;
        if (which === 'start') {
          const anchorAtEndCol = Math.max(0, fixedAnchor.x - 1);
          const isBeforeOrEqual = cell.row < fixedAnchor.y || (cell.row === fixedAnchor.y && cell.col < fixedAnchor.x);
          if (isBeforeOrEqual) {
            const len = Math.max(1, (fixedAnchor.y - cell.row) * rt.term.cols + (fixedAnchor.x - cell.col));
            rt.term.select(cell.col, cell.row, len);
          } else {
            this.selectBufferRange(rt, anchorAtEndCol, fixedAnchor.y, cell.col, cell.row, { inclusiveB: true });
          }
        } else {
          const isAfter = cell.row > fixedAnchor.y || (cell.row === fixedAnchor.y && cell.col >= fixedAnchor.x);
          if (isAfter) {
            this.selectBufferRange(rt, fixedAnchor.x, fixedAnchor.y, cell.col, cell.row, { inclusiveB: true });
          } else {
            const anchorEndCol = Math.min(rt.term.cols, fixedAnchor.x + 1);
            const len = Math.max(1, (fixedAnchor.y - cell.row) * rt.term.cols + (anchorEndCol - cell.col));
            rt.term.select(cell.col, cell.row, len);
          }
        }
      };

      const startDrag = (clientX, clientY) => {
        const rt = this.runtimes.get(this.activeSessionId);
        const pos = rt?.term.getSelectionPosition();
        const m = rt ? this.getTerminalMetrics(rt) : null;
        if (!rt || !pos || !m) return false;

        this.draggingSelection = true;
        this.showTouchSelectionUI = true;
        fixedAnchor = which === 'start' ? { ...pos.end } : { ...pos.start };
        const moving = which === 'start' ? pos.start : pos.end;
        const vpY = rt.term.buffer.active.viewportY;
        const targetClientX = m.screenRect.left + (moving.x + (which === 'start' ? 0.25 : -0.25)) * m.cellW;
        const targetClientY = m.screenRect.top + (moving.y - vpY + 0.5) * m.cellH;
        grabOffset = { dx: targetClientX - clientX, dy: targetClientY - clientY };
        lastPt = { clientX, clientY };
        stopAutoScroll?.();
        stopAutoScroll = this.startSelectionAutoScroll(
          rt,
          () => lastPt,
          (pt) => updateFromPoint(pt.clientX, pt.clientY)
        );
        return true;
      };

      const endDrag = () => {
        if (!fixedAnchor) return;
        fixedAnchor = null;
        lastPt = null;
        this.draggingSelection = false;
        stopAutoScroll?.();
        stopAutoScroll = null;
        this.updateSelectionUI();
      };

      handleEl.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1) return;
        e.preventDefault();
        e.stopPropagation();
        startDrag(e.touches[0].clientX, e.touches[0].clientY);
      }, { passive: false });

      handleEl.addEventListener('touchmove', (e) => {
        if (!fixedAnchor || e.touches.length !== 1) return;
        e.preventDefault();
        e.stopPropagation();
        lastPt = { clientX: e.touches[0].clientX, clientY: e.touches[0].clientY };
        updateFromPoint(lastPt.clientX, lastPt.clientY);
      }, { passive: false });

      handleEl.addEventListener('touchend', (e) => {
        if (!fixedAnchor) return;
        e.stopPropagation();
        endDrag();
      });

      handleEl.addEventListener('touchcancel', endDrag);

      handleEl.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        if (!startDrag(e.clientX, e.clientY)) return;
        const onMove = (ev) => {
          lastPt = { clientX: ev.clientX, clientY: ev.clientY };
          updateFromPoint(ev.clientX, ev.clientY);
        };
        const onUp = () => {
          document.removeEventListener('mousemove', onMove);
          document.removeEventListener('mouseup', onUp);
          endDrag();
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
      });
    };

    attachHandle(this.el.selHandleStart, 'start');
    attachHandle(this.el.selHandleEnd, 'end');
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

  isDesktopPinViewport() {
    return this.desktopPinMedia ? this.desktopPinMedia.matches : window.innerWidth >= DESKTOP_PIN_MIN_WIDTH;
  }

  isSidebarPinned() {
    return Boolean(this.settings.sidebarPinned && this.isDesktopPinViewport());
  }

  updateDrawerPinUI() {
    const btn = this.el.drawerPinBtn;
    if (!btn) return;
    const tr = this.t();
    const canPin = this.isDesktopPinViewport();
    const pinned = this.isSidebarPinned();
    btn.classList.toggle('hidden', !canPin);
    btn.classList.toggle('active', pinned);
    btn.setAttribute('aria-pressed', String(pinned));
    btn.setAttribute('aria-label', tr.drawerPinLabel);
    btn.title = pinned ? tr.drawerPinTipUnpin : tr.drawerPinTipPin;
    if (this.el.drawerPinLabel) {
      this.el.drawerPinLabel.textContent = pinned ? tr.drawerPinOn : tr.drawerPinOff;
    }
  }

  syncDrawerState() {
    const pinned = this.isSidebarPinned();
    const overlayOpen = !pinned && this.drawerOpen;
    const visible = pinned || overlayOpen;
    const minimal = Boolean(this.settings.minimalBar);
    this.el.app.classList.toggle('sidebar-pinned', pinned);
    this.el.drawer.classList.toggle('open', overlayOpen);
    this.el.drawerBackdrop.classList.toggle('open', overlayOpen);
    this.el.drawer.setAttribute('aria-hidden', String(!visible));
    this.el.drawerToggleBtn?.setAttribute('aria-expanded', String(visible));
    this.el.floatingDrawerBtn?.setAttribute('aria-expanded', String(visible));
    this.el.floatingDrawerBtn?.classList.toggle('hidden', !minimal || pinned);
    this.updateDrawerPinUI();
    this.syncSidebarWidth(visible);
  }

  syncSidebarWidth(visible) {
    const { drawer, drawerResize } = this.el;
    if (!drawerResize) return;
    const desktop = this.isDesktopPinViewport() && !this.isCoarsePointer();
    const max = desktop ? window.innerWidth - SIDEBAR_MIN_TERMINAL_WIDTH : null;
    if (this.sidebarDrag && (!visible || max !== this.sidebarMaxWidth)) {
      this.finishSidebarDrag();
    }
    this.sidebarMaxWidth = max;
    drawerResize.classList.toggle('hidden', !desktop || !visible);
    if (!desktop) {
      drawer.style.removeProperty('--sidebar-width');
      this.sidebarWidth = null;
      return;
    }
    drawerResize.setAttribute('aria-valuemin', String(SIDEBAR_MIN_WIDTH));
    drawerResize.setAttribute('aria-valuemax', String(max));
    if (!this.sidebarDrag) this.renderSidebarWidth(this.preferredSidebarWidth());
  }

  preferredSidebarWidth() {
    const width = this.settings.sidebarWidth;
    return Number.isFinite(width) && width >= SIDEBAR_MIN_WIDTH ? width : DEFAULT_SETTINGS.sidebarWidth;
  }

  renderSidebarWidth(width) {
    const next = Math.max(SIDEBAR_MIN_WIDTH, Math.min(this.sidebarMaxWidth, Math.round(width)));
    if (next === this.sidebarWidth) return;
    this.sidebarWidth = next;
    this.el.drawer.style.setProperty('--sidebar-width', `${next}px`);
    this.el.drawerResize.setAttribute('aria-valuenow', String(next));
  }

  saveSidebarWidth() {
    this.settings.sidebarWidth = this.sidebarWidth;
    saveSettings(this.settings);
  }

  finishSidebarDrag(clientX) {
    const drag = this.sidebarDrag;
    if (!drag) return;
    this.sidebarDrag = null;
    if (drag.frame !== null) cancelAnimationFrame(drag.frame);
    const { app, drawerResize } = this.el;
    if (drawerResize.hasPointerCapture(drag.id)) drawerResize.releasePointerCapture(drag.id);
    app.classList.remove('sidebar-resizing');

    if (clientX === undefined) {
      this.renderSidebarWidth(this.preferredSidebarWidth());
    } else {
      this.renderSidebarWidth(drag.width + clientX - drag.startX);
      if (this.sidebarWidth !== drag.width) this.saveSidebarWidth();
    }
    if (this.isSidebarPinned()) this.fitActiveTerminal();
  }

  bindSidebarResize() {
    const handle = this.el.drawerResize;
    if (!handle) return;

    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || event.pointerType === 'touch' || this.sidebarDrag) return;
      event.preventDefault();
      handle.focus({ preventScroll: true });
      handle.setPointerCapture(event.pointerId);
      this.sidebarDrag = {
        id: event.pointerId, width: this.sidebarWidth, startX: event.clientX, frame: null,
      };
      this.el.app.classList.add('sidebar-resizing');
    });
    handle.addEventListener('pointermove', (event) => {
      const drag = this.sidebarDrag;
      if (drag?.id !== event.pointerId) return;
      drag.clientX = event.clientX;
      if (drag.frame !== null) return;
      // Coalesce pointer events. The terminal container observer limits xterm reflow.
      drag.frame = requestAnimationFrame(() => {
        drag.frame = null;
        this.renderSidebarWidth(drag.width + drag.clientX - drag.startX);
      });
    });
    handle.addEventListener('pointerup', (event) => {
      if (this.sidebarDrag?.id === event.pointerId) this.finishSidebarDrag(event.clientX);
    });
    for (const type of ['pointercancel', 'lostpointercapture']) {
      handle.addEventListener(type, (event) => {
        if (this.sidebarDrag?.id === event.pointerId) this.finishSidebarDrag();
      });
    }
    handle.addEventListener('keydown', (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key === 'Escape' && this.sidebarDrag) {
        this.finishSidebarDrag();
      } else {
        if (this.sidebarDrag) return;
        const previous = this.sidebarWidth;
        let width;
        switch (event.key) {
          case 'ArrowLeft': width = previous - SIDEBAR_KEY_STEP; break;
          case 'ArrowRight': width = previous + SIDEBAR_KEY_STEP; break;
          case 'Home': width = SIDEBAR_MIN_WIDTH; break;
          case 'End': width = this.sidebarMaxWidth; break;
          default: return;
        }
        this.renderSidebarWidth(width);
        if (this.sidebarWidth !== previous) this.saveSidebarWidth();
      }
      event.preventDefault();
      event.stopPropagation();
    });

    const syncWidth = () => this.syncSidebarWidth(this.isSidebarPinned() || this.drawerOpen);
    window.addEventListener('resize', syncWidth);
    window.matchMedia?.('(pointer: coarse)')?.addEventListener?.('change', syncWidth);
  }

  toggleSidebarPin() {
    if (!this.isDesktopPinViewport()) return;
    this.settings.sidebarPinned = !this.settings.sidebarPinned;
    saveSettings(this.settings);
    this.drawerOpen = false;
    this.applyLayoutSettings();
    const tr = this.t();
    this.showToast(this.settings.sidebarPinned ? tr.toastSidebarPinned : tr.toastSidebarUnpinned);
    if (!this.isCoarsePointer()) {
      this.focusActiveTerminal();
    }
  }

  openDrawer() {
    if (this.isSidebarPinned()) return;
    this.drawerOpen = true;
    this.syncDrawerState();
  }

  closeDrawer({ focus = true } = {}) {
    this.drawerOpen = false;
    this.syncDrawerState();
    if (focus && !this.isCoarsePointer()) {
      this.focusActiveTerminal();
    }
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
    let scrollRaf = null;
    let pendingScrollY = 0;
    let inertiaRaf = null;
    let longPressTimer = null;
    let selectAnchors = null;
    let lastSelectPoint = null;
    let stopAutoScroll = null;
    let startedWithSelection = false;
    let movedDuringTouch = false;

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

    const updateSelectFromTouch = (clientX, clientY) => {
      const cell = this.clientToBufferCell(rt, clientX, clientY);
      if (!cell || !selectAnchors) return;
      const { anchorA, anchorB } = selectAnchors;
      const isAfterB = cell.row > anchorB.row || (cell.row === anchorB.row && cell.col >= anchorB.col);
      if (isAfterB) {
        this.selectBufferRange(rt, anchorA.col, anchorA.row, cell.col, cell.row, { inclusiveB: true });
      } else {
        const isBeforeA = cell.row < anchorA.row || (cell.row === anchorA.row && cell.col < anchorA.col);
        if (isBeforeA) {
          const len = Math.max(1, (anchorB.row - cell.row) * rt.term.cols + (anchorB.col - cell.col));
          rt.term.select(cell.col, cell.row, len);
        } else {
          rt.term.select(anchorA.col, anchorA.row, Math.max(1, (anchorB.row - anchorA.row) * rt.term.cols + (anchorB.col - anchorA.col)));
        }
      }
    };

    const applyScrollDelta = (dy, bufferType) => {
      const linePx = getLineHeight();
      accumY += dy;
      const steps = Math.trunc(accumY / linePx);
      if (steps === 0) return;
      accumY -= steps * linePx;

      if (bufferType === 'normal') {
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

    const flushTouchScroll = () => {
      if (scrollRaf !== null) {
        cancelAnimationFrame(scrollRaf);
        scrollRaf = null;
      }
      const dy = pendingScrollY;
      pendingScrollY = 0;
      if (dy && !rt.disposed && rt.id === this.activeSessionId && rt.term.buffer.active.type === 'normal') {
        applyScrollDelta(dy, 'normal');
      }
    };

    rt.paneEl.addEventListener('touchstart', (e) => {
      stopInertia();
      flushTouchScroll();
      clearLongPress();
      stopAutoScroll?.();
      stopAutoScroll = null;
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
      selectAnchors = null;
      lastSelectPoint = null;
      startedWithSelection = rt.term.hasSelection() && this.showTouchSelectionUI;
      movedDuringTouch = false;

      if (this.selectionMode) {
        const cell = this.clientToBufferCell(rt, t.clientX, t.clientY);
        if (cell) {
          mode = 'select';
          this.draggingSelection = true;
          this.showTouchSelectionUI = true;
          selectAnchors = {
            anchorA: { col: cell.col, row: cell.row },
            anchorB: { col: Math.min(rt.term.cols, cell.col + 1), row: cell.row },
          };
          lastSelectPoint = { clientX: t.clientX, clientY: t.clientY };
          stopAutoScroll = this.startSelectionAutoScroll(
            rt,
            () => lastSelectPoint,
            (pt) => updateSelectFromTouch(pt.clientX, pt.clientY)
          );
        }
        return;
      }

      longPressTimer = setTimeout(() => {
        longPressTimer = null;
        if (mode === null && rt.id === this.activeSessionId) {
          const cell = this.clientToBufferCell(rt, startX, startY);
          if (!cell) return;
          mode = 'select';
          this.draggingSelection = true;
          this.showTouchSelectionUI = true;
          navigator.vibrate?.(15);
          selectAnchors = this.selectSmartTokenAt(rt, cell.col, cell.row);
          lastSelectPoint = { clientX: startX, clientY: startY };
          stopAutoScroll = this.startSelectionAutoScroll(
            rt,
            () => lastSelectPoint,
            (pt) => updateSelectFromTouch(pt.clientX, pt.clientY)
          );
        }
      }, 360);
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
        movedDuringTouch = true;
      }

      if (mode === 'select') {
        e.preventDefault();
        lastSelectPoint = { clientX: curX, clientY: curY };
        updateSelectFromTouch(curX, curY);
        return;
      }

      if (mode === null) {
        if (!this.isSidebarPinned() && startX < 28 && Math.abs(dxTotal) > 10 && Math.abs(dxTotal) > Math.abs(dyTotal)) {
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
      const bufferType = rt.term.buffer.active.type;
      if (bufferType === 'normal') {
        // Apply at most one scrollback move per frame, keeping the full drag distance.
        pendingScrollY += dy;
        if (scrollRaf === null) {
          scrollRaf = requestAnimationFrame(() => {
            scrollRaf = null;
            flushTouchScroll();
          });
        }
      } else {
        flushTouchScroll();
        applyScrollDelta(dy, bufferType);
      }
    }, { passive: false });

    const finishTouch = (event) => {
      clearLongPress();
      flushTouchScroll();
      stopAutoScroll?.();
      stopAutoScroll = null;

      if (mode === 'select') {
        this.draggingSelection = false;
        if (!movedDuringTouch && this.selectionMode && startX !== null && startY !== null) {
          const cell = this.clientToBufferCell(rt, startX, startY);
          if (cell) this.selectSmartTokenAt(rt, cell.col, cell.row);
        }
        startX = null;
        startY = null;
        lastY = null;
        mode = null;
        selectAnchors = null;
        lastSelectPoint = null;
        this.updateSelectionUI(rt);
        return;
      }

      if (startedWithSelection && mode === null && !movedDuringTouch && !this.selectionMode) {
        rt.term.clearSelection();
        this.showTouchSelectionUI = false;
        this.updateSelectionUI(rt);
      }

      const wasScrolling = mode === 'scroll';
      startX = null;
      startY = null;
      lastY = null;
      mode = null;

      if (!wasScrolling || event.type === 'touchcancel' || Math.abs(velocity) < 0.25 || performance.now() - lastTime > 80) {
        accumY = 0;
        return;
      }

      const canScroll = () => {
        if (rt.disposed || rt.id !== this.activeSessionId) return false;
        const buf = rt.term.buffer.active;
        return buf.type === 'normal' && (velocity > 0 ? buf.viewportY > 0 : buf.viewportY < buf.baseY);
      };
      if (!canScroll()) return;

      let v = Math.max(-4, Math.min(4, velocity));
      let prev = performance.now();
      const stepInertia = (now) => {
        const dt = Math.min(32, Math.max(1, now - prev));
        prev = now;
        v *= Math.pow(0.92, dt / 16);
        if (Math.abs(v) < 0.04 || !canScroll()) {
          inertiaRaf = null;
          accumY = 0;
          return;
        }
        applyScrollDelta(v * dt, 'normal');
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
    this.showShortcutSettings(false);
  }

  closeSettings() {
    this.el.settingsModal.classList.add('hidden');
    this.focusActiveTerminal();
  }

  handleTerminalShortcut(event, rt) {
    if (event.type !== 'keydown') return true;

    const binding = shortcutFromEvent(event);
    const action = findShortcut(this.settings.shortcuts, 'terminal', binding);
    switch (action) {
      case 'newSession': this.createSession(); break;
      case 'previousSession': this.cycleSession(-1); break;
      case 'nextSession': this.cycleSession(1); break;
      case 'sessionNumber': {
        const index = Number(binding.at(-1)) || 10;
        const session = this.sessions.find((s) => s.index === index);
        if (session) {
          const changed = session.id !== this.activeSessionId;
          this.switchSession(session.id);
          if (changed) this.showToast(session.name);
        }
        break;
      }
      case 'copy': this.copyActiveSelection(); break;
      case 'copySelection':
        if (!rt.term.hasSelection()) return true;
        this.copyActiveSelection({ clear: true });
        break;
      case 'paste':
        // On origins without clipboard access, let the browser handle its native paste chord.
        if (!navigator.clipboard?.readText && binding === 'Ctrl+Shift+KeyV') return false;
        this.pasteToActive();
        break;
      case 'openSearch': this.openSearch(); break;
      case 'pageUp': rt.term.scrollPages(-1); break;
      case 'pageDown': rt.term.scrollPages(1); break;
      case 'scrollTop': rt.term.scrollToTop(); break;
      case 'scrollBottom': rt.term.scrollToBottom(); break;
      case 'restartSession': {
        const session = this.sessions.find((s) => s.id === rt.id);
        if (!session || session.alive) return true;
        if (!event.repeat) this.restartSession(rt.id);
        break;
      }
      default: return true;
    }
    event.preventDefault();
    return false;
  }

  updateShortcutTitles() {
    const tr = this.t();
    for (const [element, action, title] of [
      [this.el.newSessionBtn, 'newSession', tr.newSessionBtn],
      [this.el.searchToggleBtn, 'openSearch', tr.searchToggleTitle],
      [this.el.pasteBtn, 'paste', tr.pasteTitle],
      [this.el.scrollBottomBtn, 'scrollBottom', tr.scrollBottomTitle],
      [this.el.searchPrevBtn, 'previousMatch', tr.searchPrevTitle],
      [this.el.searchNextBtn, 'nextMatch', tr.searchNextTitle],
    ]) {
      const binding = this.settings.shortcuts[action];
      element.title = binding ? `${title} (${formatShortcut(binding)})` : title;
    }
  }

  showShortcutSettings(show) {
    const tr = this.t();
    this.el.settingsGeneral.classList.toggle('hidden', show);
    this.el.settingsShortcuts.classList.toggle('hidden', !show);
    this.el.settingsTitle.textContent = show ? tr.shortcutsTitle : tr.settingsTitle;
    if (show) {
      this.renderShortcutSettings();
      this.el.shortcutsBackBtn.focus();
    } else {
      this.el.settingsShortcutsBtn.focus();
    }
  }

  saveShortcuts(shortcuts) {
    this.settings.shortcuts = shortcuts;
    saveSettings(this.settings);
    this.updateShortcutTitles();
    this.updateExitedBanner();
  }

  renderSessionNumberShortcut(controls, status, name) {
    const tr = this.t();
    const modifiers = document.createElement('select');
    modifiers.setAttribute('aria-label', name);
    for (const combination of MODIFIER_COMBINATIONS) {
      const option = document.createElement('option');
      option.value = combination;
      option.textContent = `${combination} + 0–9`;
      modifiers.append(option);
    }
    modifiers.value = this.settings.shortcuts.sessionNumber;

    modifiers.addEventListener('change', () => {
      const shortcuts = { ...this.settings.shortcuts, sessionNumber: modifiers.value };
      for (let digit = 0; digit <= 9; digit++) {
        const binding = `${modifiers.value}+Digit${digit}`;
        const conflict = findShortcut(shortcuts, 'terminal', binding);
        if (conflict && conflict !== 'sessionNumber') {
          status.textContent = tr.shortcutConflict(formatShortcut(binding), tr.shortcutActions[conflict][0]);
          modifiers.value = this.settings.shortcuts.sessionNumber;
          return;
        }
      }
      status.textContent = '';
      this.saveShortcuts(shortcuts);
    });

    controls.append(modifiers);
  }

  renderShortcutSettings() {
    const tr = this.t();
    const list = this.el.shortcutsList;
    list.replaceChildren();
    for (const [scope, bindings] of Object.entries(DEFAULT_SHORTCUTS)) {
      const heading = document.createElement('h3');
      heading.textContent = tr.shortcutScopes[scope];
      list.append(heading);

      for (const action of Object.keys(bindings)) {
        const [name, description] = tr.shortcutActions[action];
        const row = document.createElement('div');
        row.className = 'shortcut-row';
        const label = document.createElement('strong');
        label.textContent = name;
        const detail = document.createElement('p');
        detail.className = 'shortcut-description';
        detail.textContent = description;
        const controls = document.createElement('div');
        controls.className = 'shortcut-controls';
        const status = document.createElement('p');
        status.className = 'shortcut-status';
        status.setAttribute('role', 'status');
        row.append(label, detail, controls, status);
        list.append(row);

        if (action === 'sessionNumber') {
          this.renderSessionNumberShortcut(controls, status, name);
          continue;
        }

        const record = document.createElement('button');
        const clear = document.createElement('button');
        for (const button of [record, clear]) {
          button.type = 'button';
          button.className = 'btn-ghost';
        }
        clear.textContent = tr.shortcutClear;
        clear.setAttribute('aria-label', `${tr.shortcutClear}: ${name}`);
        let recording = false;

        const updateRow = () => {
          const binding = this.settings.shortcuts[action];
          const key = binding ? formatShortcut(binding) : tr.shortcutUnassigned;
          record.textContent = recording ? tr.shortcutRecording : key;
          record.setAttribute('aria-pressed', String(recording));
          record.setAttribute('aria-label', `${name}: ${record.textContent}`);
          clear.disabled = !binding;
        };
        const saveBinding = (binding) => {
          this.saveShortcuts({ ...this.settings.shortcuts, [action]: binding });
          status.textContent = '';
          recording = false;
          updateRow();
        };

        record.addEventListener('click', () => {
          recording = !recording;
          status.textContent = '';
          updateRow();
          record.focus();
        });
        record.addEventListener('blur', () => {
          recording = false;
          status.textContent = '';
          updateRow();
        });
        record.addEventListener('keydown', (event) => {
          if (!recording) return;
          if (event.code === 'Tab' && !event.ctrlKey && !event.altKey && !event.metaKey) return;
          event.preventDefault();
          if (event.repeat) return;
          const binding = shortcutFromEvent(event);
          if (!binding) return;

          const conflict = findShortcut(this.settings.shortcuts, scope, binding);
          if (conflict && conflict !== action) {
            status.textContent = tr.shortcutConflict(formatShortcut(binding), tr.shortcutActions[conflict][0]);
            return;
          }
          saveBinding(binding);
        });
        clear.addEventListener('click', () => {
          saveBinding(null);
          record.focus();
        });

        updateRow();
        controls.append(record, clear);
      }
    }
  }

  openRenameModal(session) {
    this.renameTargetId = session.id;
    this.el.renameInput.value = displaySessionName(session, this.t());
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
    this.el.drawerPinBtn?.addEventListener('click', () => this.toggleSidebarPin());
    this.el.drawerCloseBtn.addEventListener('click', () => this.closeDrawer());
    this.el.drawerBackdrop.addEventListener('click', () => this.closeDrawer());
    this.bindSidebarResize();

    const handleDesktopPinMediaChange = () => {
      if (this.isSidebarPinned()) {
        this.drawerOpen = false;
      }
      this.applyLayoutSettings();
    };
    if (this.desktopPinMedia?.addEventListener) {
      this.desktopPinMedia.addEventListener('change', handleDesktopPinMediaChange);
    } else if (this.desktopPinMedia?.addListener) {
      this.desktopPinMedia.addListener(handleDesktopPinMediaChange);
    }

    this.el.newSessionBtn.addEventListener('click', () => this.createSession({ failsafe: false }));
    this.el.emptyStateNewBtn?.addEventListener('click', () => this.createSession({ failsafe: false }));
    this.el.newFailsafeBtn.addEventListener('click', () => this.createSession({ failsafe: true }));
    this.el.drawerKeyboardBtn.addEventListener('click', () => {
      this.toggleExtraKeys();
      this.closeDrawer();
    });
    this.el.drawerSettingsBtn.addEventListener('click', () => {
      this.closeDrawer({ focus: false });
      this.openSettings();
    });
    this.el.snapshotBtn?.addEventListener('click', () => this.snapshotSessions());
    this.el.restoreBtn?.addEventListener('click', () => this.restoreSessions());
    this.el.shutdownBtn?.addEventListener('click', () => this.shutdownServer());

    // Top bar & in-place selection actions
    this.el.extraKeysToggleBtn.addEventListener('click', () => this.toggleExtraKeys());
    this.el.textSelectBtn.addEventListener('click', () => this.toggleSelectionMode());
    this.el.selectModeExitBtn.addEventListener('click', () => this.exitSelectionMode());
    this.el.selCopyBtn.addEventListener('click', async () => {
      await this.copyActiveSelection({ clear: true });
      if (this.selectionMode) {
        this.exitSelectionMode({ clearSelection: false });
      } else {
        this.showTouchSelectionUI = false;
        this.updateSelectionUI();
      }
    });
    this.el.selLineBtn.addEventListener('click', () => {
      const rt = this.runtimes.get(this.activeSessionId);
      this.expandSelectionToLogicalLines(rt);
    });
    this.el.selAllBtn.addEventListener('click', () => {
      const rt = this.runtimes.get(this.activeSessionId);
      if (!rt) return;
      this.showTouchSelectionUI = true;
      rt.term.selectAll();
      this.updateSelectionUI(rt);
    });
    this.el.selClearBtn.addEventListener('click', () => this.exitSelectionMode({ clearSelection: true }));
    this.el.exitedRestartBtn.addEventListener('click', () => this.restartSession(this.activeSessionId));
    this.el.reviewAccept.addEventListener('click', () => this.submitReview('accepted'));
    this.el.reviewNeedsChanges.addEventListener('click', () => this.submitReview('needs_changes'));
    this.el.exitedCloseBtn.addEventListener('click', () => {
      if (this.activeSessionId) this.killSession(this.activeSessionId);
    });
    this.bindSelectionHandles();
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
      const action = findShortcut(this.settings.shortcuts, 'search', shortcutFromEvent(e));
      if (!action) return;
      e.preventDefault();
      if (action === 'closeSearch') {
        this.closeSearch();
      } else {
        this.runSearch(action === 'previousMatch' ? 'prev' : 'next');
      }
    });

    // Settings modal
    this.el.settingsCloseBtn.addEventListener('click', () => this.closeSettings());
    this.el.settingsShortcutsBtn.addEventListener('click', () => this.showShortcutSettings(true));
    this.el.shortcutsBackBtn.addEventListener('click', () => this.showShortcutSettings(false));
    this.el.shortcutsResetBtn.addEventListener('click', () => {
      this.saveShortcuts({ ...DEFAULT_BINDINGS });
      this.renderShortcutSettings();
    });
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

    // Resuming a suspended page may not fire a resize. Redraw the existing
    // buffer even when the fit doesn't change the terminal dimensions.
    const redrawOnResume = () => {
      if (document.visibilityState === 'visible') {
        this.scheduleTerminalFrame({ fit: true, redraw: true });
      }
    };
    document.addEventListener('visibilitychange', redrawOnResume);
    window.addEventListener('pageshow', (event) => {
      if (event.persisted) redrawOnResume();
    });

    // Width changes reflow xterm's history. Limit fits during a sidebar drag,
    // and wait for other viewport changes (such as keyboard animation) to settle.
    let resizeTimer = null;
    const scheduleResponsiveFit = () => {
      if (this.sidebarDrag && resizeTimer !== null) return;
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        this.fitActiveTerminal();
      }, 100);
    };
    const resizeObserver = new ResizeObserver(scheduleResponsiveFit);
    resizeObserver.observe(this.el.terminalContainer);

    window.addEventListener('resize', scheduleResponsiveFit);
    const viewport = window.visualViewport;
    if (viewport) {
      let viewportFrame = null;
      const syncVisualViewport = () => {
        viewportFrame = null;
        const height = `${viewport.height}px`;
        const top = `${viewport.offsetTop}px`;
        if (this.el.app.style.height !== height) this.el.app.style.height = height;
        if (this.el.app.style.top !== top) this.el.app.style.top = top;
        if (window.scrollY !== 0 || window.scrollX !== 0) {
          window.scrollTo(0, 0);
        }
      };
      const scheduleVisualViewport = () => {
        if (viewportFrame === null) viewportFrame = requestAnimationFrame(syncVisualViewport);
      };
      viewport.addEventListener('resize', scheduleVisualViewport);
      viewport.addEventListener('scroll', scheduleVisualViewport);
      syncVisualViewport();
    }

    // Touch swipe from left edge to open drawer (Termux gesture!)
    let touchStartX = null;
    let touchStartY = null;
    let trackingEdgeSwipe = false;

    this.el.app.addEventListener('touchstart', (e) => {
      if (this.isSidebarPinned() || e.touches.length !== 1) return;
      const t = e.touches[0];
      touchStartX = t.clientX;
      touchStartY = t.clientY;
      trackingEdgeSwipe = t.clientX < 28 || this.el.drawer.classList.contains('open');
    }, { passive: true });

    this.el.app.addEventListener('touchend', (e) => {
      if (this.isSidebarPinned()) {
        touchStartX = null;
        touchStartY = null;
        trackingEdgeSwipe = false;
        return;
      }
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
