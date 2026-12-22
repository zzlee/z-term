/**
 * OSC 0/2 window-title parsing for PTY output.
 *
 * Agents such as codex announce progress by setting the terminal window
 * title (OSC 0/2). The daemon extracts those titles from the PTY stream so
 * the session sidebar can show them without the agent calling any API.
 */

export const OSC_TITLE_MAX_CHARS = 120;
export const OSC_TITLE_DEBOUNCE_MS = 1000;
const OSC_SEQUENCE_MAX_CHARS = 1024;
const ESC = '\x1b';
const BEL = '\x07';

export function sanitizeOscTitle(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, OSC_TITLE_MAX_CHARS);
}

/**
 * Incremental parser: feed PTY chunks, get back completed OSC 0/2 titles.
 * Handles sequences split across chunks and both BEL and ST (ESC \)
 * terminators. Other OSC sequences (hyperlinks, clipboard, ...) are skipped.
 */
export class OscTitleParser {
  constructor() {
    this.pending = '';
  }

  reset() {
    this.pending = '';
  }

  feed(chunk) {
    if (!chunk) return [];
    let data = this.pending + chunk;
    this.pending = '';
    const titles = [];

    for (;;) {
      const start = data.indexOf(`${ESC}]`);
      if (start === -1) {
        // Keep a trailing ESC: the ']' may arrive in the next chunk.
        if (data.endsWith(ESC)) this.pending = ESC;
        break;
      }
      const rest = data.slice(start + 2);
      const belIndex = rest.indexOf(BEL);
      const stIndex = rest.indexOf(`${ESC}\\`);
      let end = -1;
      let terminatorLength = 0;
      if (belIndex !== -1 && (stIndex === -1 || belIndex < stIndex)) {
        end = belIndex;
        terminatorLength = 1;
      } else if (stIndex !== -1) {
        end = stIndex;
        terminatorLength = 2;
      }
      if (end === -1) {
        // Incomplete sequence: retain it unless it grows unboundedly.
        if (rest.length <= OSC_SEQUENCE_MAX_CHARS) this.pending = data.slice(start);
        break;
      }
      const payload = rest.slice(0, end);
      const match = /^([02]);([\s\S]*)$/.exec(payload);
      if (match) {
        const title = sanitizeOscTitle(match[2]);
        if (title) titles.push(title);
      }
      data = rest.slice(end + terminatorLength);
    }
    return titles;
  }
}

/**
 * Rate-limits title changes: the first title applies immediately, further
 * changes apply at most once per debounce window (trailing edge), so a
 * spinner animation in the title cannot flood session broadcasts.
 */
export class OscTitleTracker {
  constructor(onChange, {
    debounceMs = OSC_TITLE_DEBOUNCE_MS,
    now = Date.now,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  } = {}) {
    this.onChange = onChange;
    this.debounceMs = debounceMs;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.current = null;
    this.pendingTitle = null;
    this.timer = null;
    this.lastAppliedAt = 0;
    this.disposed = false;
  }

  offer(title) {
    if (this.disposed) return;
    if (!title || title === this.current || title === this.pendingTitle) return;
    this.pendingTitle = title;
    const wait = this.lastAppliedAt + this.debounceMs - this.now();
    if (wait <= 0) {
      this.apply();
    } else if (!this.timer) {
      this.timer = this.setTimer(() => {
        this.timer = null;
        this.apply();
      }, wait);
      this.timer?.unref?.();
    }
  }

  apply() {
    if (this.timer) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    if (!this.pendingTitle || this.pendingTitle === this.current) {
      this.pendingTitle = null;
      return;
    }
    this.current = this.pendingTitle;
    this.pendingTitle = null;
    this.lastAppliedAt = this.now();
    this.onChange(this.current);
  }

  reset() {
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
    this.current = null;
    this.pendingTitle = null;
    this.lastAppliedAt = 0;
  }

  dispose() {
    // Permanently ignore late PTY output: a dying process can still emit
    // OSC titles after kill, and applying one would broadcast session
    // updates from a session that no longer exists.
    this.disposed = true;
    this.reset();
  }
}
