export const DEFAULT_SHORTCUTS = {
  terminal: {
    newSession: 'Ctrl+Shift+KeyT',
    previousSession: 'Ctrl+Shift+ArrowLeft',
    nextSession: 'Ctrl+Shift+ArrowRight',
    copy: 'Ctrl+Shift+KeyC',
    copySelection: 'Ctrl+KeyC',
    paste: 'Ctrl+Shift+KeyV',
    openSearch: 'Ctrl+Shift+KeyF',
    pageUp: 'Shift+PageUp',
    pageDown: 'Shift+PageDown',
    scrollTop: 'Shift+Home',
    scrollBottom: 'Shift+End',
    restartSession: 'Enter',
  },
  search: {
    previousMatch: 'Shift+Enter',
    nextMatch: 'Enter',
    closeSearch: 'Escape',
  },
};

export function shortcutFromEvent(event) {
  const { ctrlKey, altKey, shiftKey, metaKey } = event;
  const code = event.code || (['Enter', 'Escape'].includes(event.key) ? event.key : '');
  if (!code || code === 'Unidentified' || event.isComposing || event.key === 'Dead' ||
      event.getModifierState('AltGraph') || /^(Control|Alt|Shift|Meta)(Left|Right)$/.test(code)) {
    return null;
  }
  // Leave Tab and Shift+Tab available for keyboard navigation.
  if (code === 'Tab' && !ctrlKey && !altKey && !metaKey) return null;

  const key = code === 'NumpadEnter' ? 'Enter' : code;
  return [ctrlKey && 'Ctrl', altKey && 'Alt', shiftKey && 'Shift', metaKey && 'Meta', key]
    .filter(Boolean).join('+');
}

const KEY_LABELS = {
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  BracketLeft: '[',
  BracketRight: ']',
  Backquote: '`',
  Backslash: '\\',
  Comma: ',',
  Equal: '=',
  Minus: '-',
  Period: '.',
  Quote: "'",
  Semicolon: ';',
  Slash: '/',
};

export function formatShortcut(shortcut) {
  const parts = shortcut.split('+');
  const code = parts.pop();
  const key = KEY_LABELS[code] ?? code.replace(/^(Key|Digit)(?=.$)/, '');
  return [...parts, key].join('+');
}

export function findShortcut(shortcuts, scope, binding) {
  if (!binding) return undefined;
  return Object.keys(DEFAULT_SHORTCUTS[scope]).find((action) => shortcuts[action] === binding);
}
