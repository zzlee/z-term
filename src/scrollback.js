const ESC = '\x1b';
const CSI = `${ESC}[`;
const MOUSE_PROTOCOLS = [9, 1000, 1002, 1003];
const MOUSE_ENCODINGS = [1006, 1016];
const ALT_BUFFERS = [47, 1047, 1049];
const STRING_STARTS = '\x90\x98\x9d\x9e\x9f'; // DCS, SOS, OSC, PM, APC

// Checkpoint only the evicted prefix. The remaining output still runs through
// xterm's parser and can change or reset any of these modes during replay.
class ScrollbackModes {
  constructor() {
    this.applicationCursor = false;
    this.alternateBuffer = 0;
    this.mouseProtocol = 0;
    this.mouseEncoding = 0;
    this.pending = '';
    this.controlString = '';
  }

  clone() {
    const copy = new ScrollbackModes();
    copy.applicationCursor = this.applicationCursor;
    copy.alternateBuffer = this.alternateBuffer;
    copy.mouseProtocol = this.mouseProtocol;
    copy.mouseEncoding = this.mouseEncoding;
    copy.pending = this.pending;
    copy.controlString = this.controlString;
    return copy;
  }

  consume(text) {
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (!this.pending && !this.controlString && code !== 0x1b && (code < 0x90 || code > 0x9f)) {
        continue;
      }
      const char = text[i];
      if (char === ESC) {
        this.controlString = '';
        this.pending = ESC;
      } else if (char === '\x18' || char === '\x1a' || char === '\x9c') {
        this.controlString = '';
        this.pending = '';
      } else if (this.controlString) {
        if (char === '\x07' && this.controlString === 'osc') this.controlString = '';
      } else if (STRING_STARTS.includes(char) || (this.pending === ESC && 'PX]^_'.includes(char))) {
        this.controlString = char === ']' || char === '\x9d' ? 'osc' : 'other';
        this.pending = '';
      } else if (char === '\x9b' || (this.pending === ESC && char === '[')) {
        this.pending = CSI;
      } else if (this.pending === ESC) {
        if (char === 'c') {
          this.applicationCursor = false;
          this.alternateBuffer = 0;
          this.mouseProtocol = 0;
          this.mouseEncoding = 0;
        }
        if (char >= ' ') this.pending = '';
      } else if (this.pending) {
        if (char >= '@' && char <= '~') {
          this.applyCsi(this.pending.slice(CSI.length), char);
          this.pending = '';
        } else if (char >= ' ' && char <= '?' && this.pending.length < 64) {
          this.pending += char;
        } else if (char >= ' ' && char !== '\x7f') {
          this.pending = '';
        }
      }
    }
  }

  applyCsi(params, final) {
    if (params === '!' && final === 'p') this.applicationCursor = false;
    if ((final !== 'h' && final !== 'l') || !/^\?[\d;]+$/.test(params)) return;
    const enabled = final === 'h';
    for (const value of params.slice(1).split(';')) {
      const mode = Number(value);
      if (mode === 1) this.applicationCursor = enabled;
      else if (ALT_BUFFERS.includes(mode)) this.alternateBuffer = enabled ? mode : 0;
      else if (MOUSE_PROTOCOLS.includes(mode)) this.mouseProtocol = enabled ? mode : 0;
      else if (MOUSE_ENCODINGS.includes(mode)) this.mouseEncoding = enabled ? mode : 0;
    }
  }

  replayPrefix() {
    const modes = [this.alternateBuffer, this.applicationCursor ? 1 : 0, this.mouseProtocol, this.mouseEncoding]
      .filter(Boolean);
    const prefix = modes.length ? `${CSI}?${modes.join(';')}h` : '';
    // If eviction ends inside a control string, ignore its remainder rather than printing it.
    if (this.controlString === 'osc') return `${prefix}${ESC}]999999;`;
    if (this.controlString) return `${prefix}${ESC}_`;
    return prefix + this.pending;
  }
}

// Store UTF-16 code units so lengths and offsets match the existing replay seq.
// Appending copies only new output, not the full retained history. Grow on demand.
export class ScrollbackBuffer {
  constructor(limit) {
    this.limit = limit;
    this.storage = Buffer.alloc(0);
    this.start = 0;
    this.length = 0;
    this.modes = null;
  }

  append(text) {
    const overflow = Math.max(0, this.length + text.length - this.limit);
    if (overflow) {
      this.modes ??= new ScrollbackModes();
      const evicted = Math.min(overflow, this.length);
      if (evicted) {
        this.modes.consume(this._read(evicted));
        this.start = (this.start + evicted * 2) % this.storage.length;
        this.length -= evicted;
      }
      if (overflow > evicted) {
        const skip = overflow - evicted;
        this.modes.consume(text.slice(0, skip));
        text = text.slice(skip);
      }
    }
    if (!text.length) return overflow;

    const requiredBytes = (this.length + text.length) * 2;
    if (requiredBytes > this.storage.length) {
      // The ring can only wrap after reaching its final capacity.
      const storage = Buffer.allocUnsafe(Math.min(
        this.limit * 2, Math.max(8192, this.storage.length * 2, requiredBytes),
      ));
      this.storage.copy(storage, 0, 0, this.length * 2);
      this.storage = storage;
    }
    const end = (this.start + this.length * 2) % this.storage.length;
    const head = Math.min(text.length, (this.storage.length - end) / 2);
    this.storage.write(text.slice(0, head), end, head * 2, 'utf16le');
    if (head < text.length) this.storage.write(text.slice(head), 0, (text.length - head) * 2, 'utf16le');
    this.length += text.length;
    return overflow;
  }

  _read(length, offset = 0) {
    if (!length) return '';
    const start = (this.start + offset * 2) % this.storage.length;
    const end = start + length * 2;
    const head = this.storage.toString('utf16le', start, end);
    return end <= this.storage.length ? head : head + this.storage.toString('utf16le', 0, end - this.storage.length);
  }

  snapshot() {
    return this._read(this.length);
  }

  replaySince(seq, since, maxChars) {
    const startSeq = seq - this.length;
    if (Number.isSafeInteger(since) && since >= startSeq && since <= seq) {
      return { seq, scrollbackStartSeq: since, scrollback: this._read(seq - since, since - startSeq) };
    }
    if (Number.isSafeInteger(maxChars) && maxChars > 0 && maxChars < this.length) {
      let skip = this.length - maxChars;
      const firstCode = this._read(1, skip).charCodeAt(0);
      if (firstCode >= 0xdc00 && firstCode <= 0xdfff && skip + 1 < this.length) {
        skip += 1;
      }
      const modes = this.modes ? this.modes.clone() : new ScrollbackModes();
      modes.consume(this._read(skip));
      return {
        seq,
        scrollbackStartSeq: startSeq + skip,
        scrollback: this._read(this.length - skip, skip),
        scrollbackPrefix: modes.replayPrefix(),
      };
    }
    return { seq, scrollbackStartSeq: startSeq, scrollback: this.snapshot(), scrollbackPrefix: this.prefix };
  }

  get prefix() {
    return this.modes?.replayPrefix() ?? '';
  }
}
