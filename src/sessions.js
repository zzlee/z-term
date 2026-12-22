import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import pty from 'node-pty';
import { OscTitleParser, OscTitleTracker } from './osc-title.js';
import { buildPtyEnv } from './pty-env.js';
import { ScrollbackBuffer } from './scrollback.js';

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
 * Resolve tmux executable path if installed.
 */
export function resolveTmuxBinary() {
  for (const candidate of ['/usr/bin/tmux', '/bin/tmux', '/usr/local/bin/tmux']) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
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
 * Manages multiple interactive PTY sessions (with optional tmux persistence)
 * and attached WebSocket clients.
 */
export class SessionManager extends EventEmitter {
  constructor({ defaultCwd, tmux, restoreTmux, tmuxPrefix = 'zterm-', tmuxStatus = false, x11EnvProvider = null } = {}) {
    super();
    this.x11EnvProvider = x11EnvProvider;
    this.sessions = new Map();
    this.nextIndex = 1;
    this.defaultCwd = defaultCwd || process.env.HOME || os.homedir() || process.cwd();
    const wantCreateTmux = tmux !== undefined ? Boolean(tmux) : process.env.ZTERM_TMUX !== '0';
    const wantRestoreTmux = restoreTmux !== undefined ? Boolean(restoreTmux) : wantCreateTmux;
    this.tmuxBinary = wantCreateTmux || wantRestoreTmux ? resolveTmuxBinary() : null;
    this.tmuxEnabled = Boolean(wantCreateTmux && this.tmuxBinary);
    this.tmuxPrefix = tmuxPrefix;
    this.tmuxStatus = Boolean(tmuxStatus || process.env.ZTERM_TMUX_STATUS === 'on');

    if (wantRestoreTmux && this.tmuxBinary) {
      this.restoreTmuxSessions();
    }
  }

  /**
   * Discover surviving z-term tmux sessions from a previous server run.
   */
  restoreTmuxSessions() {
    if (!this.tmuxBinary) return;
    let output = '';
    try {
      output = execFileSync(
        this.tmuxBinary,
        [
          'list-sessions',
          '-F',
          '#{session_name}\t#{@zterm_name}\t#{@zterm_index}\t#{session_created}\t#{pane_current_path}\t#{pane_current_command}',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
      );
    } catch {
      return;
    }

    const lines = output.split('\n').map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      const [tmuxName, customName, rawIndex, createdSec, panePath, paneCmd] = line.split('\t');
      if (!tmuxName || !tmuxName.startsWith(this.tmuxPrefix)) continue;
      if (this.sessions.has(tmuxName)) continue;

      const parsedIndex = Number.parseInt(rawIndex, 10);
      const index = Number.isFinite(parsedIndex) && parsedIndex > 0 ? parsedIndex : this.nextIndex++;
      if (index >= this.nextIndex) {
        this.nextIndex = index + 1;
      }

      const createdMs = Number.parseInt(createdSec, 10) * 1000;
      const session = {
        id: tmuxName,
        index,
        name: (customName || '').trim() || `Session ${index}`,
        shell: resolveDefaultShell(),
        failsafe: false,
        tmux: true,
        tmuxName,
        tmuxCommand: paneCmd || '',
        cwd: panePath && existsSync(panePath) ? panePath : this.defaultCwd,
        cols: 80,
        rows: 24,
        createdAt: Number.isFinite(createdMs) && createdMs > 0 ? new Date(createdMs).toISOString() : new Date().toISOString(),
        lastActivityAt: Date.now(),
        alive: true,
        exitCode: null,
        signal: null,
        scrollback: new ScrollbackBuffer(MAX_SCROLLBACK_CHARS),
        pty: null,
        clients: new Set(),
        _detaching: false,
        oscTitle: null,
        customName: Boolean((customName || '').trim()),
        oscParser: new OscTitleParser(),
        oscTracker: null,
      };
      this._attachOscTracker(session);

      this.sessions.set(tmuxName, session);
    }
  }

  _attachOscTracker(session) {
    session.oscTracker = new OscTitleTracker((title) => {
      if (session.oscTitle === title) return;
      session.oscTitle = title;
      this._broadcastToSession(session, { type: 'meta', session: this.serializeSession(session) });
      this.emit('sessions-changed', this.listSessions());
    });
  }

  /**
   * Create and start a new PTY (or tmux-backed) session.
   */
  createSession({ name, cols = 80, rows = 24, cwd, failsafe = false, tmux, command, args } = {}) {
    const index = this.nextIndex++;
    const shortId = Math.random().toString(36).slice(2, 7);
    const useTmux = Boolean(
      !failsafe &&
      !command &&
      this.tmuxBinary &&
      (tmux !== undefined ? tmux : this.tmuxEnabled)
    );

    const id = useTmux ? `${this.tmuxPrefix}${index}-${shortId}` : `s${index}-${shortId}`;
    const shell = command || (failsafe ? resolveFailsafeShell() : resolveDefaultShell());
    const safeCols = clampDimension(cols, 2, 500, 80);
    const safeRows = clampDimension(rows, 1, 200, 24);
    const workingDir = cwd && existsSync(cwd) ? cwd : this.defaultCwd;
    const trimmedName = typeof name === 'string' ? name.trim().slice(0, 48) : '';
    const displayName = trimmedName || (failsafe ? `Failsafe ${index}` : `Session ${index}`);

    const session = {
      id,
      index,
      name: displayName,
      oscTitle: null,
      customName: Boolean(trimmedName),
      shell,
      failsafe: Boolean(failsafe),
      tmux: useTmux,
      tmuxName: useTmux ? id : null,
      tmuxCommand: useTmux ? (shell.split('/').pop() || 'sh') : '',
      cwd: workingDir,
      cols: safeCols,
      rows: safeRows,
      createdAt: new Date().toISOString(),
      lastActivityAt: Date.now(),
      alive: true,
      exitCode: null,
      signal: null,
      scrollback: new ScrollbackBuffer(MAX_SCROLLBACK_CHARS),
      pty: null,
      clients: new Set(),
      _detaching: false,
      customArgs: Array.isArray(args) ? args : null,
      oscParser: new OscTitleParser(),
      oscTracker: null,
    };
    this._attachOscTracker(session);

    this._spawnSessionPty(session);

    this.sessions.set(id, session);
    this.emit('sessions-changed', this.listSessions());
    return this.serializeSession(session);
  }

  _spawnSessionPty(session) {
    const env = this._buildPtyEnv(session.id);
    let ptyProcess;
    if (session.tmux && this.tmuxBinary) {
      if (!this._tmuxHasSession(session.tmuxName)) {
        execFileSync(
          this.tmuxBinary,
          [
            'new-session', '-d', '-s', session.tmuxName, '-x', String(session.cols), '-y', String(session.rows), '-c', session.cwd,
            ';', 'set-option', '-t', session.tmuxName, '@zterm_name', session.name,
            ';', 'set-option', '-t', session.tmuxName, '@zterm_index', String(session.index),
            ';', 'set-option', '-t', session.tmuxName, 'mouse', 'on',
            ';', 'set-option', '-t', session.tmuxName, 'set-clipboard', 'on',
            ';', 'set-option', '-t', session.tmuxName, 'history-limit', '10000',
            ';', 'set-option', '-t', session.tmuxName, 'status', this.tmuxStatus ? 'on' : 'off',
          ],
          { cwd: session.cwd, env, stdio: 'ignore' }
        );
      }
      ptyProcess = pty.spawn(
        this.tmuxBinary,
        ['attach-session', '-t', session.tmuxName],
        {
          name: 'xterm-256color',
          cols: session.cols,
          rows: session.rows,
          cwd: session.cwd,
          env,
        }
      );
    } else {
      const shellArgs = Array.isArray(session.customArgs)
        ? session.customArgs
        : session.failsafe
          ? []
          : session.shell.endsWith('bash') || session.shell.endsWith('zsh')
            ? ['-l']
            : [];

      ptyProcess = pty.spawn(session.shell, shellArgs, {
        name: 'xterm-256color',
        cols: session.cols,
        rows: session.rows,
        cwd: session.cwd,
        env,
      });
    }

    session._detaching = false;
    session.alive = true;
    session.exitCode = null;
    session.signal = null;
    session.pty = ptyProcess;
    this._bindPtyEvents(session, ptyProcess);
    return ptyProcess;
  }

  /**
   * Capture plain unwrapped text history from a tmux-backed session.
   */
  getSessionTextSnapshot(id, historyLines = 1200) {
    const session = this.sessions.get(id);
    if (!session || !session.tmux || !session.alive || !this.tmuxBinary) {
      return null;
    }
    const safeLines = clampDimension(historyLines, 50, 5000, 1200);
    try {
      return execFileSync(
        this.tmuxBinary,
        ['capture-pane', '-p', '-J', '-S', `-${safeLines}`, '-t', session.tmuxName],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
      );
    } catch {
      return null;
    }
  }

  _buildPtyEnv(sessionId) {
    const x11Env = this.x11EnvProvider ? this.x11EnvProvider() : null;
    return { ...buildPtyEnv(sessionId), ...(x11Env ?? {}) };
  }

  _bindPtyEvents(session, ptyProcess) {
    ptyProcess.onData((data) => {
      session.lastActivityAt = Date.now();
      for (const title of session.oscParser.feed(data)) {
        session.oscTracker.offer(title);
      }
      session.scrollback.append(data);
      this._broadcastToSession(session, { type: 'output', data });
    });

    ptyProcess.onExit(({ exitCode, signal }) => {
      if (session._detaching || session.pty !== ptyProcess || !this.sessions.has(session.id)) {
        return;
      }

      // If tmux session still exists (e.g., user ran Ctrl+B D), stay alive and detach cleanly
      if (session.tmux && this._tmuxHasSession(session.tmuxName)) {
        session.pty = null;
        return;
      }

      session.pty = null;
      const code = exitCode ?? 0;
      const sig = signal ?? null;

      if (code === 0 && !sig) {
        session.alive = false;
        session.exitCode = 0;
        session.signal = null;
        this._broadcastToSession(session, {
          type: 'exit',
          exitCode: 0,
          signal: null,
          autoClosed: true,
        });
        for (const client of session.clients) {
          try {
            client.close(1000, 'Session exited');
          } catch {
            // Ignore
          }
        }
        session.clients.clear();
        this.sessions.delete(session.id);
        this.emit('sessions-changed', this.listSessions());
        return;
      }

      session.alive = false;
      session.exitCode = code;
      session.signal = sig;
      const exitMsg = `\r\n\x1b[90m[Process completed (code ${session.exitCode}) - press Enter or click Restart]\x1b[0m\r\n`;
      session.scrollback.append(exitMsg);
      this._broadcastToSession(session, {
        type: 'output',
        data: exitMsg,
      });
      this._broadcastToSession(session, {
        type: 'exit',
        exitCode: session.exitCode,
        signal: session.signal,
        autoClosed: false,
      });
      this.emit('sessions-changed', this.listSessions());
    });
  }

  _ensureTmuxAttached(session) {
    if (!session.tmux || !session.alive || session.pty || !this.tmuxBinary) return;
    if (!this._tmuxHasSession(session.tmuxName)) {
      session.alive = false;
      return;
    }

    const ptyProcess = pty.spawn(
      this.tmuxBinary,
      ['attach-session', '-t', session.tmuxName],
      {
        name: 'xterm-256color',
        cols: session.cols,
        rows: session.rows,
        cwd: session.cwd,
        env: this._buildPtyEnv(session.id),
      }
    );
    session.pty = ptyProcess;
    this._bindPtyEvents(session, ptyProcess);
  }

  _tmuxHasSession(tmuxName) {
    if (!this.tmuxBinary || !tmuxName) return false;
    try {
      execFileSync(this.tmuxBinary, ['has-session', '-t', tmuxName], {
        stdio: 'ignore',
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Refresh live foreground command and liveness for tmux-backed sessions.
   */
  refreshTmuxStates() {
    if (!this.tmuxBinary) return false;
    const hasTmuxSessions = Array.from(this.sessions.values()).some((s) => s.tmux && s.alive);
    if (!hasTmuxSessions) return false;

    const liveMap = new Map();
    try {
      const out = execFileSync(
        this.tmuxBinary,
        ['list-sessions', '-F', '#{session_name}\t#{pane_current_command}'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
      );
      for (const line of out.split('\n')) {
        if (!line.trim()) continue;
        const [name, cmd] = line.split('\t');
        if (name) liveMap.set(name, cmd || 'sh');
      }
    } catch {
      // No tmux server running
    }

    let changed = false;
    for (const session of this.sessions.values()) {
      if (!session.tmux || !session.alive) continue;
      if (liveMap.has(session.tmuxName)) {
        const nextCmd = liveMap.get(session.tmuxName);
        if (nextCmd !== session.tmuxCommand) {
          session.tmuxCommand = nextCmd;
          changed = true;
        }
      } else {
        session.alive = false;
        session.pty = null;
        changed = true;
      }
    }
    return changed;
  }

  /**
   * Return serialized metadata for a single session.
   */
  /** Snapshot entries for local (tmux-backed) personal sessions. */
  snapshotSessions() {
    this.refreshTmuxStates();
    return Array.from(this.sessions.values()).map((session) => ({
      backend: 'tmux',
      id: session.id,
      index: session.index,
      name: session.name,
      customName: Boolean(session.customName),
      managed: false,
      tmuxName: session.tmuxName,
      lastCommand: session.tmuxCommand || null,
      cwd: session.cwd,
      cols: session.cols,
      rows: session.rows,
      alive: session.alive,
      exitCode: session.exitCode,
      createdAt: session.createdAt,
      lastActivityAt: session.lastActivityAt,
    }));
  }

  /**
   * Recreate tmux personal sessions from snapshot entries. The shell and cwd
   * are restored; the program that was running inside is not relaunched
   * (its name is kept as lastCommand in the snapshot for reference).
   */
  restoreSnapshotSessions(entries) {
    const restored = [];
    const skipped = [];
    const errors = [];
    for (const entry of entries) {
      if (entry.backend !== 'tmux') continue;
      const existing = Array.from(this.sessions.values())
        .find((s) => s.id === entry.id || (entry.tmuxName && s.tmuxName === entry.tmuxName));
      if (existing) {
        skipped.push(entry.id);
        continue;
      }
      try {
        const session = this.createSession({
          name: entry.name, cwd: entry.cwd, cols: entry.cols, rows: entry.rows, tmux: true,
        });
        restored.push(session.id);
      } catch (err) {
        errors.push({ id: entry.id, error: err.message });
      }
    }
    return { restored, skipped, errors };
  }

  serializeSession(session) {
    let processTitle = session.shell.split('/').pop() || 'sh';
    if (!session.alive) {
      processTitle = 'exited';
    } else if (session.tmux) {
      processTitle = session.tmuxCommand || processTitle;
    } else if (session.pty) {
      try {
        processTitle = session.pty.process || processTitle;
      } catch {
        // Ignore if PTY just exited
      }
    }

    return {
      id: session.id,
      index: session.index,
      name: session.name,
      oscTitle: session.oscTitle ?? null,
      customName: Boolean(session.customName),
      shell: session.shell,
      failsafe: session.failsafe,
      tmux: session.tmux,
      cwd: session.cwd,
      cols: session.cols,
      rows: session.rows,
      createdAt: session.createdAt,
      lastActivityAt: session.lastActivityAt,
      alive: session.alive,
      exitCode: session.exitCode,
      pid: session.pty?.pid ?? null,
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
   * Rename an existing session (persisted in tmux option if tmux-backed).
   */
  renameSession(id, name) {
    const session = this.sessions.get(id);
    if (!session) return null;
    const trimmed = typeof name === 'string' ? name.trim().slice(0, 48) : '';
    if (!trimmed) return this.serializeSession(session);
    session.name = trimmed;
    session.customName = true;

    if (session.tmux && this.tmuxBinary && session.alive) {
      try {
        execFileSync(
          this.tmuxBinary,
          ['set-option', '-t', session.tmuxName, '@zterm_name', trimmed],
          { stdio: 'ignore' }
        );
      } catch {
        // Ignore if tmux session just exited
      }
    }

    this._broadcastToSession(session, {
      type: 'meta',
      session: this.serializeSession(session),
    });
    this.emit('sessions-changed', this.listSessions());
    return this.serializeSession(session);
  }

  /**
   * Capture plain unwrapped text history from a tmux-backed session.
   */
  getSessionTextSnapshot(id, historyLines = 1200) {
    const session = this.sessions.get(id);
    if (!session || !session.tmux || !session.alive || !this.tmuxBinary) {
      return null;
    }
    const safeLines = clampDimension(historyLines, 50, 5000, 1200);
    try {
      return execFileSync(
        this.tmuxBinary,
        ['capture-pane', '-p', '-J', '-S', `-${safeLines}`, '-t', session.tmuxName],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
      );
    } catch {
      return null;
    }
  }

  /**
   * Write keyboard/paste data to a session's PTY.
   */
  writeSession(id, data) {
    const session = this.sessions.get(id);
    if (!session || !session.alive || typeof data !== 'string') return false;
    if (session.tmux && !session.pty) {
      this._ensureTmuxAttached(session);
    }
    if (!session.pty) return false;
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
    if (!session.pty) return true;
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
    if (session.tmux && session.alive && !session.pty) {
      this._ensureTmuxAttached(session);
    }
    session.clients.add(ws);
    this._sendJson(ws, {
      type: 'init',
      session: this.serializeSession(session),
      scrollback: session.scrollback.snapshot(),
      scrollbackPrefix: session.scrollback.prefix,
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
   * Restart an exited (or live) session in place with the same ID and metadata.
   */
  restartSession(id) {
    const session = this.sessions.get(id);
    if (!session) return null;
    if (session.pty) {
      session._detaching = true;
      const oldPty = session.pty;
      session.pty = null;
      try {
        oldPty.kill();
      } catch {
        // Already exited
      }
    }
    if (session.tmux && this.tmuxBinary && this._tmuxHasSession(session.tmuxName)) {
      try {
        execFileSync(this.tmuxBinary, ['kill-session', '-t', session.tmuxName], {
          stdio: 'ignore',
        });
      } catch {
        // Already exited
      }
    }
    session.oscTitle = null;
    session.oscParser.reset();
    session.oscTracker.reset();
    const notice = `\r\n\x1b[90m[Session restarted]\x1b[0m\r\n`;
    session.scrollback.append(notice);
    this._broadcastToSession(session, { type: 'output', data: notice });
    this._spawnSessionPty(session);
    const serialized = this.serializeSession(session);
    this._broadcastToSession(session, { type: 'meta', session: serialized });
    this.emit('sessions-changed', this.listSessions());
    return serialized;
  }

  /**
   * Explicitly close and destroy a session (including its tmux session if any).
   */
  killSession(id) {
    const session = this.sessions.get(id);
    if (!session) return false;
    session._detaching = true;
    session.oscTracker.dispose();
    if (session.pty) {
      try {
        session.pty.kill();
      } catch {
        // Already exited
      }
      session.pty = null;
    }
    if (session.tmux && this.tmuxBinary) {
      try {
        execFileSync(this.tmuxBinary, ['kill-session', '-t', session.tmuxName], {
          stdio: 'ignore',
        });
      } catch {
        // Already exited
      }
    }
    session.alive = false;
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
   * On server shutdown: detach tmux-backed sessions (leaving them alive!)
   * and terminate non-persistent PTY sessions.
   */
  detachAll() {
    for (const [id, session] of Array.from(this.sessions.entries())) {
      if (session.tmux) {
        session._detaching = true;
        if (session.pty) {
          try {
            session.pty.kill();
          } catch {
            // Ignore
          }
          session.pty = null;
        }
        for (const client of session.clients) {
          try {
            client.close(1012, 'Server restarting');
          } catch {
            // Ignore
          }
        }
        session.clients.clear();
      } else {
        this.killSession(id);
      }
    }
  }

  /**
   * Forcefully kill all sessions (used for full teardown in tests).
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
