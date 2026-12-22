import crypto from 'node:crypto';
import { chmodSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

/**
 * X11 forwarding, modelled on `ssh -X`.
 *
 * The server listens on a loopback TCP "proxy display" (localhost:10.0 by
 * default). Sessions get DISPLAY/XAUTHORITY pointing at it, with a fake
 * MIT-MAGIC-COOKIE-1 generated here. When a GUI app connects, the server
 * asks the registered desktop client (Rust GUI) over the events WebSocket
 * to open a /ws/x11/<id> channel; the client verifies the fake cookie,
 * swaps in its real local cookie, and relays the X protocol to its local
 * X server. Windows therefore appear on the client's desktop, exactly like
 * ssh -X. Closing the client breaks the X connections, also like ssh -X.
 */

const FAMILY_WILD = 0xffff;
const AUTH_NAME = 'MIT-MAGIC-COOKIE-1';
const PENDING_TIMEOUT_MS = 15_000;

/**
 * Serialize one Xauthority file entry. All CARD16 fields are big-endian.
 * FamilyWild matches any host, so libX11 finds the cookie for
 * DISPLAY=localhost:<n>.0 without us knowing the hostname libX11 will use.
 */
export function buildXauthorityEntry(displayNumber, cookie) {
  const number = Buffer.from(String(displayNumber), 'ascii');
  const name = Buffer.from(AUTH_NAME, 'ascii');
  const parts = [];
  const field = (buf) => {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(buf.length, 0);
    parts.push(len, buf);
  };
  const family = Buffer.alloc(2);
  family.writeUInt16BE(FAMILY_WILD, 0);
  parts.push(family);
  field(Buffer.alloc(0)); // address (unused for FamilyWild)
  field(number);
  field(name);
  field(cookie);
  return Buffer.concat(parts);
}

export function writeXauthorityFile(filePath, displayNumber, cookie) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, buildXauthorityEntry(displayNumber, cookie), { mode: 0o600 });
  chmodSync(filePath, 0o600);
}

export class X11ForwardManager {
  constructor({ displayStart = 10, displayAttempts = 10, xauthorityPath, logger = console } = {}) {
    this.displayStart = displayStart;
    this.displayAttempts = displayAttempts;
    this.xauthorityPath = xauthorityPath;
    this.logger = logger;
    this.server = null;
    this.displayNumber = null;
    this.cookie = null;
    this.forwarder = null; // events WebSocket of the registered desktop client
    this.pending = new Map(); // id -> { socket, buffered: Buffer[], timer }
    this.channels = new Set(); // { socket, ws }
  }

  get display() {
    return this.displayNumber === null ? null : `localhost:${this.displayNumber}.0`;
  }

  /** Env injected into new sessions, or null until the proxy is listening. */
  get env() {
    if (!this.display) return null;
    const env = { DISPLAY: this.display };
    if (this.xauthorityPath) env.XAUTHORITY = this.xauthorityPath;
    return env;
  }

  get clientConnected() {
    return Boolean(this.forwarder && this.forwarder.readyState === this.forwarder.OPEN);
  }

  async start() {
    if (this.server) return this.display;
    if (this._startPromise) return this._startPromise;
    this._startPromise = this._start().finally(() => {
      this._startPromise = null;
    });
    return this._startPromise;
  }

  async _start() {
    this.cookie = crypto.randomBytes(16);
    let lastErr = null;
    for (let i = 0; i < this.displayAttempts; i++) {
      const displayNumber = this.displayStart + i;
      try {
        await this._listen(displayNumber);
        this.displayNumber = displayNumber;
        if (this.xauthorityPath) {
          writeXauthorityFile(this.xauthorityPath, displayNumber, this.cookie);
        }
        this.logger.log?.(`[x11] proxy display ${this.display} listening`);
        return this.display;
      } catch (err) {
        lastErr = err;
        if (err.code !== 'EADDRINUSE') throw err;
      }
    }
    throw lastErr || new Error('No free X11 proxy display');
  }

  _listen(displayNumber) {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this._onXClient(socket));
      server.once('error', reject);
      server.listen(6000 + displayNumber, '127.0.0.1', () => {
        server.off('error', reject);
        server.on('error', (err) => this.logger.warn?.('[x11] proxy error:', err.message));
        this.server = server;
        resolve();
      });
    });
  }

  /**
   * Register the desktop client that will relay X connections. Only one
   * forwarder at a time; a new registration replaces the previous one.
   * Returns the registration payload (fake cookie the client must verify).
   */
  registerForwarder(ws) {
    this.forwarder = ws;
    return {
      type: 'x11Registered',
      display: this.display,
      cookie: this.cookie ? this.cookie.toString('hex') : null,
    };
  }

  unregisterForwarder(ws) {
    if (this.forwarder === ws) {
      this.forwarder = null;
    }
  }

  _onXClient(socket) {
    socket.on('error', () => {});
    if (!this.clientConnected) {
      // No desktop client to relay to; fail fast like ssh -X without a display.
      socket.destroy();
      return;
    }
    const id = crypto.randomUUID();
    const entry = { socket, buffered: [], timer: null };
    entry.timer = setTimeout(() => {
      this.pending.delete(id);
      socket.destroy();
    }, PENDING_TIMEOUT_MS);
    entry.timer.unref?.();
    socket.on('data', (chunk) => entry.buffered.push(chunk));
    socket.on('close', () => {
      clearTimeout(entry.timer);
      this.pending.delete(id);
    });
    this.pending.set(id, entry);
    try {
      this.forwarder.send(JSON.stringify({ type: 'x11Open', id }));
    } catch {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      socket.destroy();
    }
  }

  /** Attach the client's /ws/x11/<id> WebSocket to a pending X connection. */
  attachChannel(id, ws) {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    const { socket, buffered } = entry;
    socket.removeAllListeners('data');
    const channel = { socket, ws };
    this.channels.add(channel);

    const teardown = () => {
      this.channels.delete(channel);
      try { socket.destroy(); } catch { /* ignore */ }
      try { ws.close(); } catch { /* ignore */ }
    };

    for (const chunk of buffered) {
      if (ws.readyState === ws.OPEN) ws.send(chunk);
    }
    socket.on('data', (chunk) => {
      if (ws.readyState === ws.OPEN) ws.send(chunk);
    });
    ws.on('message', (data) => {
      if (!socket.destroyed) socket.write(data);
    });
    socket.on('close', teardown);
    ws.on('close', teardown);
    ws.on('error', teardown);
    return true;
  }

  close() {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.socket.destroy();
    }
    this.pending.clear();
    for (const channel of [...this.channels]) {
      channel.socket.destroy();
      try { channel.ws.close(); } catch { /* ignore */ }
    }
    this.channels.clear();
    this.forwarder = null;
    if (this.server) {
      this.server.close();
      this.server = null;
    }
    if (this.xauthorityPath) {
      try { unlinkSync(this.xauthorityPath); } catch { /* ignore */ }
    }
    this.displayNumber = null;
  }
}
