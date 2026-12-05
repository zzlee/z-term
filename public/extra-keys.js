export const EXTRA_KEY_LAYOUTS = {
  default: [
    [
      { id: 'ESC', label: 'ESC', seq: '\x1b' },
      { id: 'SLASH', label: '/', seq: '/' },
      { id: 'DASH', label: '-', seq: '-' },
      { id: 'PIPE', label: '|', seq: '|' },
      { id: 'HOME', label: 'HOME', seq: '\x1b[H' },
      { id: 'UP', label: '↑', seq: '\x1b[A', repeatable: true },
      { id: 'END', label: 'END', seq: '\x1b[F' },
      { id: 'PGUP', label: 'PGUP', seq: '\x1b[5~' },
    ],
    [
      { id: 'TAB', label: 'TAB', seq: '\t' },
      { id: 'SHIFT', label: 'SHIFT', modifier: 'shift' },
      { id: 'CTRL', label: 'CTRL', modifier: 'ctrl' },
      { id: 'ALT', label: 'ALT', modifier: 'alt' },
      { id: 'LEFT', label: '←', seq: '\x1b[D', repeatable: true },
      { id: 'DOWN', label: '↓', seq: '\x1b[B', repeatable: true },
      { id: 'RIGHT', label: '→', seq: '\x1b[C', repeatable: true },
      { id: 'PGDN', label: 'PGDN', seq: '\x1b[6~' },
    ],
  ],
  coding: [
    [
      { id: 'ESC', label: 'ESC', seq: '\x1b' },
      { id: 'PIPE', label: '|', seq: '|' },
      { id: 'TILDE', label: '~', seq: '~' },
      { id: 'SLASH', label: '/', seq: '/' },
      { id: 'DASH', label: '-', seq: '-' },
      { id: 'UP', label: '↑', seq: '\x1b[A', repeatable: true },
      { id: 'DOLLAR', label: '$', seq: '$' },
      { id: 'ENTER', label: '⏎', seq: '\r' },
    ],
    [
      { id: 'TAB', label: 'TAB', seq: '\t' },
      { id: 'SHIFT', label: 'SHIFT', modifier: 'shift' },
      { id: 'CTRL', label: 'CTRL', modifier: 'ctrl' },
      { id: 'ALT', label: 'ALT', modifier: 'alt' },
      { id: 'LEFT', label: '←', seq: '\x1b[D', repeatable: true },
      { id: 'DOWN', label: '↓', seq: '\x1b[B', repeatable: true },
      { id: 'RIGHT', label: '→', seq: '\x1b[C', repeatable: true },
      { id: 'PGDN', label: 'PGDN', seq: '\x1b[6~' },
    ],
  ],
  compact: [
    [
      { id: 'ESC', label: 'ESC', seq: '\x1b' },
      { id: 'TAB', label: 'TAB', seq: '\t' },
      { id: 'SHIFT', label: 'SHIFT', modifier: 'shift' },
      { id: 'CTRL', label: 'CTRL', modifier: 'ctrl' },
      { id: 'ALT', label: 'ALT', modifier: 'alt' },
      { id: 'SLASH', label: '/', seq: '/' },
      { id: 'UP', label: '↑', seq: '\x1b[A', repeatable: true },
      { id: 'DOWN', label: '↓', seq: '\x1b[B', repeatable: true },
    ],
  ],
  hidden: [],
};

const SHIFT_SYMBOL_MAP = {
  '/': '?',
  '-': '_',
  '=': '+',
  '[': '{',
  ']': '}',
  '\\': '|',
  ';': ':',
  "'": '"',
  ',': '<',
  '.': '>',
  '`': '~',
  '1': '!',
  '2': '@',
  '3': '#',
  '4': '$',
  '5': '%',
  '6': '^',
  '7': '&',
  '8': '*',
  '9': '(',
  '0': ')',
};

/**
 * Apply sticky SHIFT / CTRL / ALT modifiers to a character or terminal escape sequence.
 * Mirrors standard xterm / Termux modifier encoding.
 */
export function applyModifiersToInput(data, { shift = false, ctrl = false, alt = false }) {
  if (!shift && !ctrl && !alt) return data;

  // Shift+Tab -> Backtab (CSI Z)
  if (data === '\t' && shift && !ctrl) {
    return alt ? '\x1b\x1b[Z' : '\x1b[Z';
  }

  // CSI navigation sequences: arrows, Home, End, PgUp, PgDn
  const modCode = 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0);
  if (modCode > 1) {
    const arrowOrHomeEnd = data.match(/^\x1b\[([ABCDHF])$/);
    if (arrowOrHomeEnd) {
      return `\x1b[1;${modCode}${arrowOrHomeEnd[1]}`;
    }
    const tildeSeq = data.match(/^\x1b\[(\d+)~$/);
    if (tildeSeq) {
      return `\x1b[${tildeSeq[1]};${modCode}~`;
    }
  }

  let result = data;

  if (shift && result.length === 1) {
    if (result >= 'a' && result <= 'z') {
      result = result.toUpperCase();
    } else if (SHIFT_SYMBOL_MAP[result]) {
      result = SHIFT_SYMBOL_MAP[result];
    }
  }

  if (ctrl && result.length === 1) {
    const code = result.toUpperCase().charCodeAt(0);
    if (code >= 64 && code <= 95) {
      // '@' (64) -> 0x00, 'A' (65) -> 0x01 ... '_' (95) -> 0x1f
      result = String.fromCharCode(code - 64);
    } else if (result === ' ') {
      result = '\x00';
    } else if (result === '?') {
      result = '\x7f';
    }
  }

  if (alt && !result.startsWith('\x1b')) {
    result = `\x1b${result}`;
  }

  return result;
}
