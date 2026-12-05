import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import os from 'node:os';
import pty from 'node-pty';

const MAX_SCROLLBACK_CHARS = 128 * 1024;

/**
 * Resolve the default interactive shell for the current environment.
 */
export function resolveDefaultShell() {
  const candidates = [
    process.env.SHELL,
    '/bin/bash',
    '/usr/bin/bash',
    '/bin/zsh',
    '/bin/sh',
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return '/bin/sh';
}

/**
 * Resolve a safe failsafe shell (similar to Termux failsafe session).
 */
export function resolveFailsafeShell() {
  for (const candidate of ['/bin/sh', '/bin/bash']) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return '/bin/sh';
}

/**
 * Clamp terminal dimensions to sane PTY bounds.
 */
function clampDimension(value, min, max, fallback) {
  const num = Number.parseInt(value, 10);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

/**
 * Manages multiple interactive PTY sessions and attached WebSocket clients.
 */
export class SessionManager extends EventEmitter {
  constructor({ defaultCwd } = {}) {
    super();
    this.sessions = new Map();
    this.nextIndex = 1;
    this.defaultCwd = defaultCwd || process.env.HOME || os.homedir() || process.cwd();
  }

  /**
   * Create and start a new PTY session.
   */
  createSession({ name, cols = 80, rows = 24, cwd, failsafe = false, command, args } = {}) {
    const index = this.nextIndex++;
    const id = `s${index}-${Math.random().toString(36).slice(2, 7)}`;
    const shell = command || (failsafe ? resolveFailsafeShell() : resolveDefaultShell());
    const shellArgs = Array.isArray(args)
      ? args
      : failsafe
        ? []
        : shell.endsWith('bash') || shell.endsWith('zsh')
          ? ['-l']
          : [];

    const safeCols = clampDimension(cols, 2, 500, 80);
    const safeRows = clampDimension(rows, 1, 200, 24);
    const workingDir = cwd && existsSync(cwd) ? cwd : this.defaultCwd;

    const env = {
      ...process.env,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      LANG: process.env.LANG || 'en_US.UTF-8',
      ZTERM_SESSION: id,
    };

    const ptyProcess = pty.spawn(shell, shellArgs, {
      name: 'xterm-256color',
      cols: safeCols,
      rows: safeRows,
      cwd: workingDir,
      env,
    });

    const trimmedName = typeof name === 'string' ? name.trim().slice(0, 48) : '';
    const session = {
      id,
      index,
      name: trimmedName || (failsafe ? `Failsafe ${index}` : `Session ${index}`),
      shell,
      failsafe: Boolean(failsafe),
      cwd: workingDir,
      cols: safeCols,
      rows: safeRows,
      createdAt: new Date().toISOString(),
      lastActivityAt: Date.now(),
      alive: true,
      exitCode: null,
      signal: null,
      scrollback: '',
      pty: ptyProcess,
      clients: new Set(),
    };

    ptyProcess.onData((data) => {
      session.lastActivityAt = Date.now();
      session.scrollback += data;
      if (session.scrollback.length > MAX_SCROLLBACK_CHARS) {
        session.scrollback = session.scrollback.slice(-MAX_SCROLLBACK_CHARS);
      }
      this._broadcastToSession(session, { type: 'output', data });
    });

    ptyProcess.onExit(({ exitCode, signal }) => {
      session.alive = false;
      session.exitCode = exitCode ?? 0;
      session.signal = signal ?? null;
      const exitMsg = `\r\n\x1b[90m[Process completed (code ${session.exitCode}) - close or restart session]\x1b[0m\r\n`;
      session.scrollback += exitMsg;
      if (session.scrollback.length > MAX_SCROLLBACK_CHARS) {
        session.scrollback = session.scrollback.slice(-MAX_SCROLLBACK_CHARS);
      }
      this._broadcastToSession(session, {
        type: 'output',
        data: exitMsg,
      });
      this._broadcastToSession(session, {
        type: 'exit',
        exitCode: session.exitCode,
        signal: session.signal,
      });
      this.emit('sessions-changed', this.listSessions());
    });

    this.sessions.set(id, session);
    this.emit('sessions-changed', this.listSessions());
    return this.serializeSession(session);
  }

  /**
   * Return serialized metadata for a single session.
   */
  serializeSession(session) {
    let processTitle = session.shell.split('/').pop() || 'sh';
    if (session.alive) {
      try {
        processTitle = session.pty.process || processTitle;
      } catch {
        // Ignore if PTY just exited
      }
    } else {
      processTitle = 'exited';
    }

    return {
      id: session.id,
      index: session.index,
      name: session.name,
      shell: session.shell,
      failsafe: session.failsafe,
      cwd: session.cwd,
      cols: session.cols,
      rows: session.rows,
      createdAt: session.createdAt,
      lastActivityAt: session.lastActivityAt,
      alive: session.alive,
      exitCode: session.exitCode,
      pid: session.pty.pid,
      processTitle,
      clientCount: session.clients.size,
    };
  }

  /**
   * List all tracked sessions in creation order.
   */
  listSessions() {
    return Array.from(this.sessions.values()).map((s) => this.serializeSession(s));
  }

  /**
   * Retrieve raw session by ID.
   */
  getSession(id) {
    return this.sessions.get(id) || null;
  }

  /**
   * Rename an existing session.
   */
  renameSession(id, name) {
    const session = this.sessions.get(id);
    if (!session) return null;
    const trimmed = typeof name === 'string' ? name.trim().slice(0, 48) : '';
    if (!trimmed) return this.serializeSession(session);
    session.name = trimmed;
    this._broadcastToSession(session, {
      type: 'meta',
      session: this.serializeSession(session),
    });
    this.emit('sessions-changed', this.listSessions());
    return this.serializeSession(session);
  }

  /**
   * Write keyboard/paste data to a session's PTY.
   */
  writeSession(id, data) {
    const session = this.sessions.get(id);
    if (!session || !session.alive || typeof data !== 'string') return false;
    session.lastActivityAt = Date.now();
    session.pty.write(data);
    return true;
  }

  /**
   * Resize a session's PTY.
   */
  resizeSession(id, cols, rows) {
    const session = this.sessions.get(id);
    if (!session || !session.alive) return false;
    const safeCols = clampDimension(cols, 2, 500, session.cols);
    const safeRows = clampDimension(rows, 1, 200, session.rows);
    if (safeCols === session.cols && safeRows === session.rows) return true;
    session.cols = safeCols;
    session.rows = safeRows;
    try {
      session.pty.resize(safeCols, safeRows);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Attach a WebSocket client to a session and send initial state + scrollback.
   */
  attachClient(id, ws) {
    const session = this.sessions.get(id);
    if (!session) return null;
    session.clients.add(ws);
    this._sendJson(ws, {
      type: 'init',
      session: this.serializeSession(session),
      scrollback: session.scrollback,
    });
    this.emit('sessions-changed', this.listSessions());
    return session;
  }

  /**
   * Detach a WebSocket client from a session.
   */
  detachClient(id, ws) {
    const session = this.sessions.get(id);
    if (!session) return;
    session.clients.delete(ws);
    this.emit('sessions-changed', this.listSessions());
  }

  /**
   * Kill and remove a session.
   */
  killSession(id) {
    const session = this.sessions.get(id);
    if (!session) return false;
    if (session.alive) {
      session.alive = false;
      try {
        session.pty.kill();
      } catch {
        // Already exited
      }
    }
    for (const client of session.clients) {
      try {
        client.close(1000, 'Session closed');
      } catch {
        // Ignore
      }
    }
    session.clients.clear();
    this.sessions.delete(id);
    this.emit('sessions-changed', this.listSessions());
    return true;
  }

  /**
   * Kill all sessions on server shutdown.
   */
  killAll() {
    for (const id of Array.from(this.sessions.keys())) {
      this.killSession(id);
    }
  }

  _broadcastToSession(session, payload) {
    const encoded = JSON.stringify(payload);
    for (const ws of session.clients) {
      if (ws.readyState === ws.OPEN) {
        ws.send(encoded);
      }
    }
  }

  _sendJson(ws, payload) {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }
}
