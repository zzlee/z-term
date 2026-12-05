export const EXTRA_KEY_LAYOUTS = {
  default: [
    [
      { id: 'ESC', label: 'ESC', seq: '\x1b' },
      { id: 'SLASH', label: '/', seq: '/' },
      { id: 'DASH', label: '-', seq: '-' },
      { id: 'HOME', label: 'HOME', seq: '\x1b[H' },
      { id: 'UP', label: '↑', seq: '\x1b[A', repeatable: true },
      { id: 'END', label: 'END', seq: '\x1b[F' },
      { id: 'PGUP', label: 'PGUP', seq: '\x1b[5~' },
    ],
    [
      { id: 'TAB', label: 'TAB', seq: '\t' },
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
    ],
    [
      { id: 'TAB', label: 'TAB', seq: '\t' },
      { id: 'CTRL', label: 'CTRL', modifier: 'ctrl' },
      { id: 'ALT', label: 'ALT', modifier: 'alt' },
      { id: 'LEFT', label: '←', seq: '\x1b[D', repeatable: true },
      { id: 'DOWN', label: '↓', seq: '\x1b[B', repeatable: true },
      { id: 'RIGHT', label: '→', seq: '\x1b[C', repeatable: true },
      { id: 'ENTER', label: '⏎', seq: '\r' },
    ],
  ],
  compact: [
    [
      { id: 'ESC', label: 'ESC', seq: '\x1b' },
      { id: 'TAB', label: 'TAB', seq: '\t' },
      { id: 'CTRL', label: 'CTRL', modifier: 'ctrl' },
      { id: 'ALT', label: 'ALT', modifier: 'alt' },
      { id: 'SLASH', label: '/', seq: '/' },
      { id: 'DASH', label: '-', seq: '-' },
      { id: 'UP', label: '↑', seq: '\x1b[A', repeatable: true },
      { id: 'DOWN', label: '↓', seq: '\x1b[B', repeatable: true },
    ],
  ],
  hidden: [],
};

/**
 * Apply sticky CTRL / ALT modifiers to a character or sequence.
 * Mirrors Termux's modifier encoding for terminal input.
 */
export function applyModifiersToInput(data, { ctrl = false, alt = false }) {
  if (!ctrl && !alt) return data;
  let result = data;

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
