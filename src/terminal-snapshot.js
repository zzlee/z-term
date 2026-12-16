import headlessPkg from '@xterm/headless';
import { SerializeAddon } from '@xterm/addon-serialize';
import unicode11Pkg from '@xterm/addon-unicode11';

const { Terminal } = headlessPkg;
const { Unicode11Addon } = unicode11Pkg;

const MAX_PENDING_CHARS = 1024 * 1024;
const REBUILD_CHUNK_SIZE = 16 * 1024;

function writeInChunks(term, text) {
  for (let i = 0; i < text.length; i += REBUILD_CHUNK_SIZE) {
    term.write(text.slice(i, i + REBUILD_CHUNK_SIZE));
  }
}

/**
 * Maintains an off-screen headless xterm state per PTY session so initial
 * connections and expired-history reconnects can receive a compact screen
 * snapshot instead of replaying hundreds of KB of raw ANSI/TUI redraws.
 */
export class TerminalSnapshot {
  constructor({ cols = 80, rows = 24, scrollback = 2000 } = {}) {
    this.maxScrollback = scrollback;
    this.term = new Terminal({
      cols,
      rows,
      scrollback,
      allowProposedApi: true,
    });
    this.serializeAddon = new SerializeAddon();
    this.unicodeAddon = new Unicode11Addon();
    this.term.loadAddon(this.serializeAddon);
    this.term.loadAddon(this.unicodeAddon);
    this.term.unicode.activeVersion = '11';

    this.pendingChars = 0;
    this.needsRebuild = false;
    this.replaying = false;
    this.disposed = false;
  }

  write(chunk) {
    if (this.disposed || !chunk) return;
    if (this.needsRebuild || this.pendingChars + chunk.length > MAX_PENDING_CHARS) {
      this.needsRebuild = true;
      return;
    }
    this.pendingChars += chunk.length;
    this.term.write(chunk, () => {
      this.pendingChars = Math.max(0, this.pendingChars - chunk.length);
    });
  }

  resize(cols, rows) {
    if (this.disposed) return;
    if (cols > 0 && rows > 0 && (cols !== this.term.cols || rows !== this.term.rows)) {
      this.term.resize(cols, rows);
    }
  }

  reset() {
    if (this.disposed) return;
    this.needsRebuild = false;
    this.pendingChars = 0;
    this.term.reset();
  }

  _extraModesSuffix() {
    let suffix = '';
    const buf = this.term.buffer?.active;
    if (buf && buf.cursorX < this.term.cols) {
      const col = Math.max(1, Math.min(this.term.cols, buf.cursorX + 1));
      suffix += `\x1b[${col}G`;
    }
    const encoding = this.term._core?.coreMouseService?.activeEncoding;
    if (encoding === 'SGR') {
      suffix += '\x1b[?1006h';
    } else if (encoding === 'SGR_PIXELS') {
      suffix += '\x1b[?1016h';
    }
    if (this.term._core?.coreService?.isCursorHidden) {
      suffix += '\x1b[?25l';
    }
    return suffix;
  }

  serialize({ scrollbackLines = 500, rebuildSource } = {}) {
    if (this.disposed) return Promise.resolve('');

    const parsed = Number.isFinite(Number(scrollbackLines))
      ? Math.trunc(Number(scrollbackLines))
      : 500;
    const clampedLines = Math.max(0, Math.min(this.maxScrollback, parsed));

    return this._readAfterWrites(rebuildSource, () => {
      const serialized = this.serializeAddon.serialize({
        scrollback: clampedLines,
        excludeModes: false,
        excludeAltBuffer: false,
      });
      return serialized + this._extraModesSuffix();
    });
  }

  readText({ scrollbackLines = 0, rebuildSource } = {}) {
    return this._readAfterWrites(rebuildSource, () => {
      const buffer = this.term.buffer.active;
      const first = Math.max(0, buffer.baseY - scrollbackLines);
      const lines = [];
      for (let i = first; i < Math.min(buffer.length, buffer.baseY + this.term.rows); i += 1) {
        lines.push(buffer.getLine(i)?.translateToString(true) ?? '');
      }
      return lines.join('\n').trimEnd();
    });
  }

  onInput(handler) {
    this.term.onData((data) => {
      if (!this.replaying) handler(data);
    });
  }

  _readAfterWrites(rebuildSource, read) {
    if (this.disposed) return Promise.resolve('');
    if (this.needsRebuild && typeof rebuildSource === 'function') {
      this.needsRebuild = false;
      this.pendingChars = 0;
      this.replaying = true;
      this.term.reset();
      const rebuilt = rebuildSource();
      if (rebuilt?.prefix) writeInChunks(this.term, rebuilt.prefix);
      if (rebuilt?.data) writeInChunks(this.term, rebuilt.data);
      this.term.write('', () => { this.replaying = false; });
    }

    return new Promise((resolve) => {
      if (this.disposed) {
        resolve('');
        return;
      }
      this.term.write('', () => {
        if (this.disposed) {
          resolve('');
          return;
        }
        resolve(read());
      });
    });
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.term.dispose();
  }
}
