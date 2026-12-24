const ESC = '\x1b';
const CSI = `${ESC}[`;
const MOUSE_PROTOCOLS = [9, 1000, 1002, 1003];
const MOUSE_ENCODINGS = [1006, 1016];
const ALT_BUFFERS = [47, 1047, 1049];
const STRING_STARTS = '\x90\x98\x9d\x9e\x9f'; // DCS, SOS, OSC, PM, APC

export const SEARCH_DEFAULT_MAX_MATCHES = 20;
export const SEARCH_MAX_MATCHES = 100;
export const SEARCH_DEFAULT_CONTEXT_CHARS = 120;
export const SEARCH_MAX_CONTEXT_CHARS = 1000;
export const SEARCH_MAX_QUERY_CHARS = 1024;
export const SEARCH_MAX_TOTAL_CHARS = 32768;

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

// Strip VT100/ANSI sequences while keeping an exact UTF-16 offset map from
// each plain character back into raw.
export function stripAnsiWithMap(raw, initialModes = null) {
  if (!raw) return { plain: '', rawIndex: new Int32Array(0) };

  const chunks = [];
  const rawIndex = new Int32Array(raw.length);
  let plainLen = 0;
  let runStart = -1;
  let state = 'ground';
  let stringIsOsc = false;

  if (initialModes?.controlString) {
    state = 'string';
    stringIsOsc = initialModes.controlString === 'osc';
  } else if (initialModes?.pending === ESC) {
    state = 'esc';
  } else if (initialModes?.pending?.startsWith(CSI)) {
    state = 'csi';
  }

  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);

    if (state === 'ground') {
      if (code === 0x1b) {
        if (runStart !== -1) {
          chunks.push(raw.slice(runStart, i));
          runStart = -1;
        }
        state = 'esc';
      } else if (code === 0x9b) {
        if (runStart !== -1) {
          chunks.push(raw.slice(runStart, i));
          runStart = -1;
        }
        state = 'csi';
      } else if (code >= 0x90 && code <= 0x9f) {
        if (runStart !== -1) {
          chunks.push(raw.slice(runStart, i));
          runStart = -1;
        }
        if (code === 0x90 || code === 0x98 || code === 0x9d || code === 0x9e || code === 0x9f) {
          state = 'string';
          stringIsOsc = code === 0x9d;
        }
      } else if (code === 0x0d) {
        if (runStart !== -1) {
          chunks.push(raw.slice(runStart, i));
          runStart = -1;
        }
        // Normalize standalone CR to LF so overwritten lines do not glue words together.
        if (i + 1 >= raw.length || raw.charCodeAt(i + 1) !== 0x0a) {
          chunks.push('\n');
          rawIndex[plainLen++] = i;
        }
      } else if ((code >= 0x20 && code <= 0x7e) || code >= 0xa0 || code === 0x0a || code === 0x09) {
        if (runStart === -1) runStart = i;
        rawIndex[plainLen++] = i;
      } else if (runStart !== -1) {
        chunks.push(raw.slice(runStart, i));
        runStart = -1;
      }
    } else if (state === 'esc') {
      if (code === 0x5b) { // [
        state = 'csi';
      } else if (code === 0x50 || code === 0x58 || code === 0x5d || code === 0x5e || code === 0x5f) { // P X ] ^ _
        state = 'string';
        stringIsOsc = code === 0x5d;
      } else if (code === 0x1b) {
        state = 'esc';
      } else if (code === 0x18 || code === 0x1a) {
        state = 'ground';
      } else if (code >= 0x20 && code <= 0x2f) {
        state = 'esc-intermediate';
      } else if (code >= 0x30 && code <= 0x7e) {
        state = 'ground';
      }
    } else if (state === 'esc-intermediate') {
      if (code === 0x1b) {
        state = 'esc';
      } else if (code === 0x18 || code === 0x1a) {
        state = 'ground';
      } else if (code >= 0x30 && code <= 0x7e) {
        state = 'ground';
      }
    } else if (state === 'csi') {
      if (code === 0x1b) {
        state = 'esc';
      } else if (code === 0x18 || code === 0x1a) {
        state = 'ground';
      } else if (code >= 0x40 && code <= 0x7e) {
        state = 'ground';
      }
    } else if (state === 'string') {
      if (code === 0x07 && stringIsOsc) {
        state = 'ground';
      } else if (code === 0x9c || code === 0x18 || code === 0x1a) {
        state = 'ground';
      } else if (code === 0x1b) {
        state = 'string-esc';
      }
    } else if (state === 'string-esc') {
      if (code === 0x5c) { // \
        state = 'ground';
      } else {
        state = 'esc';
        i -= 1;
      }
    }
  }

  if (runStart !== -1) {
    chunks.push(raw.slice(runStart));
  }

  return { plain: chunks.join(''), rawIndex: rawIndex.subarray(0, plainLen) };
}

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

  search(seq, query, {
    maxMatches = SEARCH_DEFAULT_MAX_MATCHES,
    contextChars = SEARCH_DEFAULT_CONTEXT_CHARS,
    caseSensitive = false,
    maxTotalChars = SEARCH_MAX_TOTAL_CHARS,
  } = {}) {
    if (typeof query !== 'string' || query.length === 0 || this.length === 0) {
      return { matches: [], totalMatches: 0, truncated: false };
    }
    const limitMatches = Math.max(1, Number.isFinite(maxMatches) ? Math.trunc(maxMatches) : SEARCH_DEFAULT_MAX_MATCHES);
    const ctxRadius = Math.max(0, Number.isFinite(contextChars) ? Math.trunc(contextChars) : SEARCH_DEFAULT_CONTEXT_CHARS);
    const charBudget = Number.isFinite(maxTotalChars) && maxTotalChars > 0 ? Math.trunc(maxTotalChars) : SEARCH_MAX_TOTAL_CHARS;

    const raw = this.snapshot();
    const { plain, rawIndex } = stripAnsiWithMap(raw, this.modes);
    if (plain.length === 0) {
      return { matches: [], totalMatches: 0, truncated: false };
    }

    let haystack;
    let needle;
    let mapToPlain = null;
    if (caseSensitive) {
      haystack = plain;
      needle = query;
    } else {
      needle = query.toLowerCase();
      if (!needle.length) {
        return { matches: [], totalMatches: 0, truncated: false };
      }
      const lowered = plain.toLowerCase();
      if (lowered.length === plain.length) {
        haystack = lowered;
      } else {
        const parts = [];
        mapToPlain = [];
        for (let i = 0; i < plain.length; i += 1) {
          const lc = plain[i].toLowerCase();
          parts.push(lc);
          for (let j = 0; j < lc.length; j += 1) {
            mapToPlain.push(i);
          }
        }
        haystack = parts.join('');
      }
    }

    const startSeq = seq - this.length;
    const matches = [];
    let totalMatches = 0;
    let totalChars = 0;
    let truncated = false;
    let searchFrom = 0;
    const step = Math.max(1, needle.length);

    while (searchFrom <= haystack.length - needle.length) {
      const idx = haystack.indexOf(needle, searchFrom);
      if (idx === -1) break;
      totalMatches += 1;
      searchFrom = idx + step;
      if (truncated) continue;
      if (matches.length >= limitMatches) {
        truncated = true;
        continue;
      }

      const plainMatchStart = mapToPlain ? mapToPlain[idx] : idx;
      const plainMatchEnd = mapToPlain ? mapToPlain[idx + needle.length - 1] + 1 : idx + needle.length;

      let ctxStart = Math.max(0, plainMatchStart - ctxRadius);
      let ctxEnd = Math.min(plain.length, plainMatchEnd + ctxRadius);
      if (ctxStart < plainMatchStart && isLowSurrogate(plain.charCodeAt(ctxStart))) ctxStart += 1;
      if (ctxEnd > plainMatchEnd && isHighSurrogate(plain.charCodeAt(ctxEnd - 1))) ctxEnd -= 1;

      if (matches.length === 0 && (ctxEnd - ctxStart) > charBudget) {
        if (plainMatchEnd - plainMatchStart <= charBudget) {
          const remaining = charBudget - (plainMatchEnd - plainMatchStart);
          const before = Math.min(ctxRadius, Math.floor(remaining / 2));
          const after = Math.min(ctxRadius, remaining - before);
          ctxStart = Math.max(0, plainMatchStart - before);
          ctxEnd = Math.min(plain.length, plainMatchEnd + after);
          if (ctxStart < plainMatchStart && isLowSurrogate(plain.charCodeAt(ctxStart))) ctxStart += 1;
          if (ctxEnd > plainMatchEnd && isHighSurrogate(plain.charCodeAt(ctxEnd - 1))) ctxEnd -= 1;
        } else {
          ctxStart = plainMatchStart;
          ctxEnd = Math.min(plain.length, plainMatchStart + charBudget);
          if (ctxEnd > ctxStart && isHighSurrogate(plain.charCodeAt(ctxEnd - 1)) && ctxEnd < plain.length) {
            ctxEnd -= 1;
          }
        }
        truncated = true;
      } else if (matches.length > 0 && totalChars + (ctxEnd - ctxStart) > charBudget) {
        truncated = true;
        continue;
      }

      const context = plain.slice(ctxStart, ctxEnd);
      const matchText = plain.slice(plainMatchStart, plainMatchEnd);
      totalChars += context.length;

      const rawMatchStart = rawIndex[plainMatchStart];
      const rawMatchEnd = rawIndex[plainMatchEnd - 1] + 1;
      const rawContextStart = rawIndex[ctxStart];

      matches.push({
        seq: startSeq + rawMatchStart,
        endSeq: startSeq + rawMatchEnd,
        contextSeq: startSeq + rawContextStart,
        match: matchText,
        context,
        matchOffset: plainMatchStart - ctxStart,
      });
    }

    return { matches, totalMatches, truncated };
  }

  get prefix() {
    return this.modes?.replayPrefix() ?? '';
  }
}
