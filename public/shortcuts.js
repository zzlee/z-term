export const DEFAULT_SHORTCUTS = {
  terminal: {
    newSession: 'Ctrl+Shift+KeyT',
    previousSession: 'Ctrl+Shift+ArrowLeft',
    nextSession: 'Ctrl+Shift+ArrowRight',
    sessionNumber: 'Ctrl+Shift',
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

export const MODIFIER_COMBINATIONS = [
  'Ctrl', 'Alt', 'Shift', 'Meta',
  'Ctrl+Alt', 'Ctrl+Shift', 'Ctrl+Meta', 'Alt+Shift', 'Alt+Meta', 'Shift+Meta',
  'Ctrl+Alt+Shift', 'Ctrl+Alt+Meta', 'Ctrl+Shift+Meta', 'Alt+Shift+Meta',
  'Ctrl+Alt+Shift+Meta',
];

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
  // Preserve individually configured bindings when adding the number group to older settings.
  const exact = Object.keys(DEFAULT_SHORTCUTS[scope]).find((action) =>
    action !== 'sessionNumber' && shortcuts[action] === binding
  );
  if (exact || scope !== 'terminal') return exact;

  const digits = /^(.+)\+Digit[0-9]$/.exec(binding);
  if (digits && digits[1] === shortcuts.sessionNumber) return 'sessionNumber';
}
