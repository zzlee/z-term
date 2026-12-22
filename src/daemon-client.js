import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDefaultSocketPath } from '../daemon.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DAEMON_ENTRY = path.join(__dirname, '..', 'daemon.js');
const MAX_MANAGED_INPUT_BYTES = 1024 * 1024;
const MAX_PENDING_MANAGED_WRITES = 128;

/**
 * Client bridge between the z-term HTTP/WS server and the persistent z-termd Unix socket daemon.
 */
export class DaemonClient extends EventEmitter {
  constructor({ socketPath = getDefaultSocketPath(), autoSpawn = true, subscribe = true, defaultCwd } = {}) {
    super();
    this.socketPath = socketPath;
    this.autoSpawn = autoSpawn;
    this.subscribe = subscribe;
    this.defaultCwd = defaultCwd;
    this.socket = null;
    this.nextRpcId = 1;
    this.pending = new Map();
    this.pendingManagedWrites = 0;
    this.sessionsCache = new Map();
    this.clientsBySession = new Map();
    this.connectPromise = null;
    this.closed = false;
  }

  async ensureConnected() {
    if (this.closed) {
      throw new Error('DaemonClient is closed');
    }
    if (this.socket && !this.socket.destroyed && this.socket.writable) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = this._connectWithAutoSpawn().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  async _connectWithAutoSpawn() {
    try {
      await this._openSocket();
      return;
    } catch (err) {
      if (!this.autoSpawn) throw err;
    }

    const child = spawn(process.execPath, [DAEMON_ENTRY], {
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        ZTERM_DAEMON_SOCK: this.socketPath,
        ...(this.defaultCwd ? { ZTERM_CWD: this.defaultCwd } : {}),
      },
    });
    child.unref();

    const deadline = Date.now() + 3000;
    let lastErr = null;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 80));
      try {
        await this._openSocket();
        return;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('Timed out connecting to z-termd');
  }

  _openSocket() {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(this.socketPath);
      sock.setEncoding('utf8');
      let buffer = '';
      let settled = false;

      const onInitialError = (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      sock.once('error', onInitialError);

      sock.once('connect', async () => {
        sock.off('error', onInitialError);
        this.socket = sock;

        sock.on('data', (chunk) => {
          buffer += chunk;
          let idx;
          while ((idx = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, idx).trim();
            buffer = buffer.slice(idx + 1);
            if (!line) continue;
            try {
              this._handleMessage(JSON.parse(line));
            } catch {
              // Ignore malformed line
            }
          }
        });

        sock.on('close', () => {
          if (this.socket === sock) {
            this.socket = null;
          }
          for (const [id, pending] of this.pending) {
            if (pending.socket !== sock) continue;
            this.pending.delete(id);
            clearTimeout(pending.timer);
            pending.reject(new Error('Daemon socket closed'));
          }
        });

        sock.on('error', () => {
          // Handled by close
        });

        try {
          if (this.subscribe) {
            await this.request({ op: 'subscribe' }, {
              onResponse: (res) => {
                if (Array.isArray(res.sessions)) this._replaceSessionsCache(res.sessions);
              },
            });
          }
          settled = true;
          this.emit('connected');
          resolve();
        } catch (err) {
          settled = true;
          sock.destroy();
          reject(err);
        }
      });
    });
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok === false) {
        entry.reject(Object.assign(new Error(msg.error || 'Daemon RPC failed'), { code: msg.code }));
      } else {
        try {
          entry.resolve(entry.onResponse ? entry.onResponse(msg) : msg);
        } catch (err) {
          entry.reject(err);
        }
      }
      return;
    }

    if (msg.event === 'sessions' && Array.isArray(msg.sessions)) {
      this._replaceSessionsCache(msg.sessions);
      this.emit('sessions-changed', this.listSessions());
      return;
    }

    if (msg.event === 'output' && msg.sessionId) {
      this._broadcastToSession(msg.sessionId, {
        type: 'output',
        data: msg.data,
        seq: msg.seq,
      });
      return;
    }

    if (msg.event === 'exit' && msg.sessionId) {
      this._broadcastToSession(msg.sessionId, {
        type: 'exit',
        exitCode: msg.exitCode,
        signal: msg.signal,
        autoClosed: Boolean(msg.autoClosed),
      });
      return;
    }

    if (msg.event === 'meta' && msg.sessionId && msg.session) {
      this.sessionsCache.set(msg.sessionId, msg.session);
      this._broadcastToSession(msg.sessionId, {
        type: 'meta',
        session: msg.session,
      });
    }
  }

  _replaceSessionsCache(sessions) {
    const remaining = new Set(sessions.map((session) => session.id));
    for (const previous of this.sessionsCache.values()) {
      if (!previous.managed || remaining.has(previous.id)) continue;
      const viewers = this.clientsBySession.get(previous.id);
      this.clientsBySession.delete(previous.id);
      for (const ws of viewers ?? []) ws.close(1000, 'Session closed');
    }
    this.sessionsCache.clear();
    for (const s of sessions) {
      this.sessionsCache.set(s.id, {
        ...s,
        clientCount: this.clientsBySession.get(s.id)?.size ?? 0,
      });
    }
  }

  async request(payload, { timeoutMs = 5000, onResponse } = {}) {
    if (!this.socket || this.socket.destroyed || !this.socket.writable) {
      await this.ensureConnected();
    }
    const socket = this.socket;
    if (!socket || socket.destroyed || !socket.writable) {
      throw new Error('Daemon is disconnected');
    }
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Daemon RPC timeout: ${payload.op}`));
      }, timeoutMs);

      this.pending.set(id, { socket, resolve, reject, timer, onResponse });
      socket.write(`${JSON.stringify({ id, ...payload })}\n`);
    });
  }

  _sendFireAndForget(payload) {
    if (!this.socket || this.socket.destroyed || !this.socket.writable) return false;
    this.socket.write(`${JSON.stringify(payload)}\n`);
    return true;
  }

  listSessions() {
    return Array.from(this.sessionsCache.values()).map((s) => ({
      ...s,
      clientCount: this.clientsBySession.get(s.id)?.size ?? 0,
    }));
  }

  async syncSessions() {
    await this.ensureConnected();
    await this.request({ op: 'list' }, {
      onResponse: (res) => this._replaceSessionsCache(res.sessions || []),
    });
    return this.listSessions();
  }

  hasSession(id) {
    return this.sessionsCache.has(id);
  }

  async createSession(params) {
    await this.ensureConnected();
    const res = await this.request({ op: 'create', params });
    if (res.session) {
      this.sessionsCache.set(res.session.id, res.session);
    }
    return res.session;
  }

  async renameSession(id, name) {
    await this.ensureConnected();
    const res = await this.request({ op: 'rename', sessionId: id, name });
    if (res.session) {
      this.sessionsCache.set(id, res.session);
    }
    return res.session;
  }

  async restartSession(id) {
    await this.ensureConnected();
    const res = await this.request({ op: 'restart', sessionId: id });
    if (res.session) {
      this.sessionsCache.set(id, res.session);
    }
    this.emit('sessions-changed', this.listSessions());
    return res.session;
  }

  writeSession(id, data) {
    return this._sendFireAndForget({ op: 'write', sessionId: id, data });
  }

  writeManagedSession(id, data) {
    if (Buffer.byteLength(data) > MAX_MANAGED_INPUT_BYTES) {
      throw new Error('Input exceeds the 1 MiB limit');
    }
    const socket = this.socket;
    if (!socket || socket.destroyed || !socket.writable) {
      throw new Error('Daemon is disconnected');
    }
    if (socket.writableLength >= MAX_MANAGED_INPUT_BYTES
        || this.pendingManagedWrites >= MAX_PENDING_MANAGED_WRITES) {
      throw new Error('Daemon input is backed up');
    }

    // request() writes synchronously on this socket. Keep WS input and resize
    // in arrival order even while several writes await acknowledgment.
    this.pendingManagedWrites++;
    return this.request({ op: 'managed.write', sessionId: id, data, requestId: randomUUID() })
      .finally(() => { this.pendingManagedWrites--; });
  }

  resizeSession(id, cols, rows) {
    const op = this.sessionsCache.get(id)?.managed ? 'managed.resize' : 'resize';
    return this._sendFireAndForget({ op, sessionId: id, cols, rows });
  }

  async attachClient(id, ws, opts) {
    await this.ensureConnected();
    const { since, maxChars, snapshot, scrollbackLines } =
      typeof opts === 'object' && opts !== null ? opts : { since: opts };
    return this.request({ op: 'get', sessionId: id, since, maxChars, snapshot, scrollbackLines }, {
      // Register before processing any following output on the daemon socket.
      onResponse: (res) => {
        if (ws.readyState !== ws.OPEN) return res.session;
        let set = this.clientsBySession.get(id);
        if (!set) {
          set = new Set();
          this.clientsBySession.set(id, set);
        }
        set.add(ws);
        ws.send(JSON.stringify({
          type: 'init',
          session: { ...res.session, clientCount: set.size },
          snapshot: Boolean(res.snapshot),
          scrollback: res.scrollback,
          scrollbackPrefix: res.scrollbackPrefix,
          seq: res.seq,
          scrollbackStartSeq: res.scrollbackStartSeq,
        }));
        this.emit('sessions-changed', this.listSessions());
        return res.session;
      },
    });
  }

  detachClient(id, ws) {
    const set = this.clientsBySession.get(id);
    if (!set) return;
    set.delete(ws);
    if (set.size === 0) {
      this.clientsBySession.delete(id);
    }
    this.emit('sessions-changed', this.listSessions());
  }

  async killSession(id) {
    await this.ensureConnected();
    await this.request({ op: 'kill', sessionId: id });
    this.sessionsCache.delete(id);
    const set = this.clientsBySession.get(id);
    if (set) {
      for (const ws of set) {
        try {
          ws.close(1000, 'Session closed');
        } catch {
          // Ignore
        }
      }
      this.clientsBySession.delete(id);
    }
    this.emit('sessions-changed', this.listSessions());
    return true;
  }

  _broadcastToSession(sessionId, payload) {
    const set = this.clientsBySession.get(sessionId);
    if (!set || set.size === 0) return;
    const encoded = JSON.stringify(payload);
    for (const ws of set) {
      if (ws.readyState === ws.OPEN) {
        ws.send(encoded);
      }
    }
  }

  close() {
    this.closed = true;
    for (const set of this.clientsBySession.values()) {
      for (const ws of set) {
        try {
          ws.close(1012, 'Server restarting');
        } catch {
          // Ignore
        }
      }
    }
    this.clientsBySession.clear();
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
      this.socket = null;
    }
  }
}
