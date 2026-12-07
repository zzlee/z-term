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

  consume(text) {
    for (let i = 0; i < text.length; i++) {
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

export function appendScrollback(session, text, limit) {
  session.scrollback += text;
  const overflow = Math.max(0, session.scrollback.length - limit);
  if (overflow) {
    session.scrollbackModes ??= new ScrollbackModes();
    session.scrollbackModes.consume(session.scrollback.slice(0, overflow));
    session.scrollback = session.scrollback.slice(overflow);
  }
  return overflow;
}

export function scrollbackPrefix(session) {
  return session.scrollbackModes?.replayPrefix() ?? '';
}
