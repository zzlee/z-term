import { existsSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pty from 'node-pty';
import { resolveDefaultShell, resolveFailsafeShell } from './src/sessions.js';
import { ScrollbackBuffer } from './src/scrollback.js';
import { TerminalSnapshot } from './src/terminal-snapshot.js';

const __filename = fileURLToPath(import.meta.url);
const MAX_SCROLLBACK_CHARS = 512 * 1024;
const DAEMON_SNAPSHOT_SCROLLBACK = 2000;
const OUTPUT_COALESCE_MS = 8;
const OUTPUT_COALESCE_MAX_CHARS = 16 * 1024;

export function getDefaultSocketPath() {
  return (
    process.env.ZTERM_DAEMON_SOCK ||
    path.join(os.homedir(), '.local', 'state', 'z-term', 'daemon.sock')
  );
}

function clampDimension(value, min, max, fallback) {
  const num = Number.parseInt(value, 10);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

/**
 * Start the z-termd PTY persistence daemon listening on a Unix domain socket.
 */
export function startDaemon({ socketPath = getDefaultSocketPath(), defaultCwd } = {}) {
  const resolvedDefaultCwd = defaultCwd || process.env.ZTERM_CWD || process.env.HOME || os.homedir() || process.cwd();
  mkdirSync(path.dirname(socketPath), { recursive: true });
  if (existsSync(socketPath)) {
    try {
      unlinkSync(socketPath);
    } catch {
      // Ignore stale socket removal errors
    }
  }

  const sessions = new Map();
  const subscribers = new Set();
  let nextIndex = 1;

  function serializeSession(session) {
    let processTitle = session.shell.split('/').pop() || 'sh';
    if (!session.alive) {
      processTitle = 'exited';
    } else if (session.pty) {
      try {
        processTitle = session.pty.process || processTitle;
      } catch {
        // Ignore if PTY exited concurrently
      }
    }
    return {
      id: session.id,
      index: session.index,
      name: session.name,
      shell: session.shell,
      failsafe: session.failsafe,
      tmux: false,
      persistent: true,
      backend: 'z-termd',
      cwd: session.cwd,
      cols: session.cols,
      rows: session.rows,
      createdAt: session.createdAt,
      lastActivityAt: session.lastActivityAt,
      alive: session.alive,
      exitCode: session.exitCode,
      pid: session.pty?.pid ?? null,
      processTitle,
      seq: session.seq,
      scrollbackStartSeq: session.seq - session.scrollback.length,
    };
  }

  function listSessions() {
    return Array.from(sessions.values()).map(serializeSession);
  }

  function broadcastEvent(payload) {
    const line = `${JSON.stringify(payload)}\n`;
    for (const sock of subscribers) {
      if (!sock.destroyed && sock.writable) {
        sock.write(line);
      }
    }
  }

  function broadcastSessionsChanged() {
    broadcastEvent({ event: 'sessions', sessions: listSessions() });
  }

  function recordOutput(session, chunk) {
    session.seq += chunk.length;
    session.scrollback.append(chunk);
    session.snapshot?.write(chunk);
  }

  function flushSessionOutput(session) {
    if (session.outputFlushTimer) {
      clearTimeout(session.outputFlushTimer);
      session.outputFlushTimer = null;
    }
    if (!session.pendingOutput) return;
    const data = session.pendingOutput;
    const seq = session.pendingOutputSeq;
    session.pendingOutput = '';
    session.pendingOutputSeq = 0;
    session.lastBroadcastAt = Date.now();
    broadcastEvent({
      event: 'output',
      sessionId: session.id,
      data,
      seq,
    });
  }

  function queueSessionOutput(session, chunk) {
    const now = Date.now();
    if (!session.pendingOutput && now - session.lastBroadcastAt >= OUTPUT_COALESCE_MS) {
      session.lastBroadcastAt = now;
      broadcastEvent({
        event: 'output',
        sessionId: session.id,
        data: chunk,
        seq: session.seq,
      });
      return;
    }

    session.pendingOutput += chunk;
    session.pendingOutputSeq = session.seq;
    if (session.pendingOutput.length >= OUTPUT_COALESCE_MAX_CHARS) {
      flushSessionOutput(session);
      return;
    }
    if (!session.outputFlushTimer) {
      session.outputFlushTimer = setTimeout(() => {
        session.outputFlushTimer = null;
        flushSessionOutput(session);
      }, OUTPUT_COALESCE_MS);
    }
  }

  function spawnSessionPty(session) {
    const shellArgs = session.failsafe
      ? []
      : session.shell.endsWith('bash') || session.shell.endsWith('zsh')
        ? ['-l']
        : [];
    const env = {
      ...process.env,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      LANG: process.env.LANG || 'en_US.UTF-8',
      ZTERM_SESSION: session.id,
    };
    const ptyProcess = pty.spawn(session.shell, shellArgs, {
      name: 'xterm-256color',
      cols: session.cols,
      rows: session.rows,
      cwd: session.cwd,
      env,
    });
    session.pty = ptyProcess;
    session.alive = true;
    session.exitCode = null;
    session.signal = null;

    ptyProcess.onData((data) => {
      if (session.pty !== ptyProcess) return;
      session.lastActivityAt = Date.now();
      recordOutput(session, data);
      queueSessionOutput(session, data);
    });

    ptyProcess.onExit(({ exitCode, signal }) => {
      if (session.pty !== ptyProcess || !sessions.has(session.id)) return;
      flushSessionOutput(session);
      session.pty = null;
      const code = exitCode ?? 0;
      const sig = signal ?? null;

      // Clean shell exit (exit 0 / Ctrl+D without crash signal): auto-close session cleanly
      if (code === 0 && !sig) {
        session.alive = false;
        session.exitCode = 0;
        session.signal = null;
        session.snapshot?.dispose();
        session.snapshot = null;
        broadcastEvent({
          event: 'exit',
          sessionId: session.id,
          exitCode: 0,
          signal: null,
          autoClosed: true,
        });
        sessions.delete(session.id);
        broadcastSessionsChanged();
        return;
      }

      session.alive = false;
      session.exitCode = code;
      session.signal = sig;
      const exitMsg = `\r\n\x1b[90m[Process completed (code ${session.exitCode}) - press Enter or click Restart]\x1b[0m\r\n`;
      recordOutput(session, exitMsg);
      broadcastEvent({
        event: 'output',
        sessionId: session.id,
        data: exitMsg,
        seq: session.seq,
      });
      broadcastEvent({
        event: 'exit',
        sessionId: session.id,
        exitCode: session.exitCode,
        signal: session.signal,
        autoClosed: false,
      });
      broadcastSessionsChanged();
    });

    return ptyProcess;
  }

  function createSession({ name, cols = 80, rows = 24, cwd, failsafe = false } = {}) {
    const index = nextIndex++;
    const id = `d${index}-${Math.random().toString(36).slice(2, 7)}`;
    const shell = failsafe ? resolveFailsafeShell() : resolveDefaultShell();
    const safeCols = clampDimension(cols, 2, 500, 80);
    const safeRows = clampDimension(rows, 1, 200, 24);
    const workingDir = cwd && existsSync(cwd) ? cwd : resolvedDefaultCwd;
    const trimmedName = typeof name === 'string' ? name.trim().slice(0, 48) : '';
    const displayName = trimmedName || (failsafe ? `Failsafe ${index}` : `Session ${index}`);

    const session = {
      id,
      index,
      name: displayName,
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
      scrollback: new ScrollbackBuffer(MAX_SCROLLBACK_CHARS),
      snapshot: new TerminalSnapshot({
        cols: safeCols,
        rows: safeRows,
        scrollback: DAEMON_SNAPSHOT_SCROLLBACK,
      }),
      seq: 0,
      pendingOutput: '',
      pendingOutputSeq: 0,
      outputFlushTimer: null,
      lastBroadcastAt: 0,
      pty: null,
    };

    sessions.set(id, session);
    spawnSessionPty(session);
    broadcastSessionsChanged();
    return serializeSession(session);
  }

  let titleSnapshot = '';
  const processPollInterval = setInterval(() => {
    if (subscribers.size === 0 || sessions.size === 0) return;
    const list = listSessions();
    const signature = list.map((s) => `${s.id}:${s.processTitle}:${s.alive}`).join('|');
    if (signature !== titleSnapshot) {
      titleSnapshot = signature;
      broadcastEvent({ event: 'sessions', sessions: list });
    }
  }, 2000);
  processPollInterval.unref();

  function handleMessage(socket, msg) {
    if (!msg || typeof msg !== 'object') return;
    const reply = (payload) => {
      if (msg.id !== undefined && !socket.destroyed && socket.writable) {
        socket.write(`${JSON.stringify({ id: msg.id, ...payload })}\n`);
      }
    };

    switch (msg.op) {
      case 'ping':
        return reply({ ok: true, pid: process.pid, count: sessions.size });

      case 'subscribe':
        subscribers.add(socket);
        return reply({ ok: true, sessions: listSessions() });

      case 'list':
        return reply({ ok: true, sessions: listSessions() });

      case 'create': {
        try {
          const session = createSession(msg.params || {});
          return reply({ ok: true, session });
        } catch (err) {
          return reply({ ok: false, error: err.message || 'Failed to spawn PTY session' });
        }
      }

      case 'get': {
        const session = sessions.get(msg.sessionId);
        if (!session) return reply({ ok: false, error: 'Session not found' });
        flushSessionOutput(session);
        const startSeq = session.seq - session.scrollback.length;
        const hasValidSince =
          Number.isSafeInteger(msg.since) && msg.since >= startSeq && msg.since <= session.seq;
        if (!hasValidSince && msg.snapshot === true && session.snapshot) {
          const snapshotSeq = session.seq;
          (async () => {
            try {
              const serialized = await session.snapshot.serialize({
                scrollbackLines: msg.scrollbackLines,
                rebuildSource: () => ({
                  prefix: session.scrollback.prefix,
                  data: session.scrollback.snapshot(),
                }),
              });
              if (!sessions.has(msg.sessionId)) {
                return reply({ ok: false, error: 'Session not found' });
              }
              flushSessionOutput(session);
              if (session.seq > snapshotSeq) {
                const delta = session.scrollback.replaySince(session.seq, snapshotSeq);
                if (delta.scrollbackStartSeq === snapshotSeq) {
                  return reply({
                    ok: true,
                    session: serializeSession(session),
                    snapshot: true,
                    seq: session.seq,
                    scrollbackStartSeq: session.seq,
                    scrollback: serialized + delta.scrollback,
                  });
                }
                return reply({
                  ok: true,
                  session: serializeSession(session),
                  ...session.scrollback.replaySince(session.seq, undefined, msg.maxChars),
                });
              }
              return reply({
                ok: true,
                session: serializeSession(session),
                snapshot: true,
                seq: session.seq,
                scrollbackStartSeq: session.seq,
                scrollback: serialized,
              });
            } catch {
              if (!sessions.has(msg.sessionId)) {
                return reply({ ok: false, error: 'Session not found' });
              }
              return reply({
                ok: true,
                session: serializeSession(session),
                ...session.scrollback.replaySince(session.seq, msg.since, msg.maxChars),
              });
            }
          })();
          return;
        }
        return reply({
          ok: true,
          session: serializeSession(session),
          ...session.scrollback.replaySince(session.seq, msg.since, msg.maxChars),
        });
      }

      case 'rename': {
        const session = sessions.get(msg.sessionId);
        if (!session) return reply({ ok: false, error: 'Session not found' });
        const trimmed = typeof msg.name === 'string' ? msg.name.trim().slice(0, 48) : '';
        if (trimmed) {
          session.name = trimmed;
          const serialized = serializeSession(session);
          broadcastEvent({ event: 'meta', sessionId: session.id, session: serialized });
          broadcastSessionsChanged();
        }
        return reply({ ok: true, session: serializeSession(session) });
      }

      case 'write': {
        const session = sessions.get(msg.sessionId);
        if (session && session.alive && session.pty && typeof msg.data === 'string') {
          session.lastActivityAt = Date.now();
          session.pty.write(msg.data);
        }
        return reply({ ok: true });
      }

      case 'resize': {
        const session = sessions.get(msg.sessionId);
        if (session && session.alive && session.pty) {
          const safeCols = clampDimension(msg.cols, 2, 500, session.cols);
          const safeRows = clampDimension(msg.rows, 1, 200, session.rows);
          if (safeCols !== session.cols || safeRows !== session.rows) {
            session.cols = safeCols;
            session.rows = safeRows;
            session.snapshot?.resize(safeCols, safeRows);
            try {
              session.pty.resize(safeCols, safeRows);
            } catch {
              // Ignore resize race
            }
          }
        }
        return reply({ ok: true });
      }

      case 'restart': {
        const session = sessions.get(msg.sessionId);
        if (!session) return reply({ ok: false, error: 'Session not found' });
        flushSessionOutput(session);
        if (session.pty) {
          const oldPty = session.pty;
          session.pty = null;
          try {
            oldPty.kill();
          } catch {
            // Already exited
          }
        }
        const notice = `\r\n\x1b[90m[Session restarted]\x1b[0m\r\n`;
        recordOutput(session, notice);
        broadcastEvent({
          event: 'output',
          sessionId: session.id,
          data: notice,
          seq: session.seq,
        });
        spawnSessionPty(session);
        const serialized = serializeSession(session);
        broadcastEvent({ event: 'meta', sessionId: session.id, session: serialized });
        broadcastSessionsChanged();
        return reply({ ok: true, session: serialized });
      }

      case 'kill': {
        const session = sessions.get(msg.sessionId);
        if (!session) return reply({ ok: false, error: 'Session not found' });
        if (session.outputFlushTimer) {
          clearTimeout(session.outputFlushTimer);
          session.outputFlushTimer = null;
        }
        session.pendingOutput = '';
        session.snapshot?.dispose();
        session.snapshot = null;
        const oldPty = session.pty;
        session.pty = null;
        session.alive = false;
        sessions.delete(msg.sessionId);
        if (oldPty) {
          try {
            oldPty.kill();
          } catch {
            // Already exited
          }
        }
        broadcastSessionsChanged();
        return reply({ ok: true });
      }

      default:
        return reply({ ok: false, error: `Unknown op: ${msg.op}` });
    }
  }

  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    let buffer = '';

    socket.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        try {
          handleMessage(socket, JSON.parse(line));
        } catch {
          // Ignore malformed NDJSON line
        }
      }
    });

    socket.on('close', () => {
      subscribers.delete(socket);
    });

    socket.on('error', () => {
      subscribers.delete(socket);
    });
  });

  const closeDaemon = () => {
    clearInterval(processPollInterval);
    for (const session of sessions.values()) {
      if (session.outputFlushTimer) {
        clearTimeout(session.outputFlushTimer);
        session.outputFlushTimer = null;
      }
      session.pendingOutput = '';
      session.snapshot?.dispose();
      session.snapshot = null;
      if (session.pty) {
        try {
          session.pty.kill();
        } catch {
          // Ignore
        }
      }
    }
    sessions.clear();
    for (const sock of subscribers) {
      sock.destroy();
    }
    subscribers.clear();
    return new Promise((resolve) => {
      server.close(() => {
        if (existsSync(socketPath)) {
          try {
            unlinkSync(socketPath);
          } catch {
            // Ignore
          }
        }
        resolve();
      });
    });
  };

  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve({ server, socketPath, closeDaemon });
    });
  });

  return ready;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(__filename);
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isMainModule()) {
  const socketPath = getDefaultSocketPath();
  startDaemon({ socketPath })
    .then(({ closeDaemon }) => {
      console.log(`z-termd listening on ${socketPath}`);
      const shutdown = async () => {
        await closeDaemon();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('Failed to start z-termd:', err);
      process.exit(1);
    });
}
