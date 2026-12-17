import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pty from 'node-pty';
import { dispatcherSchema } from './src/dispatcher.js';
import { buildPtyEnv } from './src/pty-env.js';
import { decideReview, isPendingReview } from './src/reviews.js';
import { resolveDefaultShell, resolveFailsafeShell } from './src/sessions.js';
import { ScrollbackBuffer } from './src/scrollback.js';
import { TerminalSnapshot } from './src/terminal-snapshot.js';

const __filename = fileURLToPath(import.meta.url);
const MAX_SCROLLBACK_CHARS = 512 * 1024;
const DAEMON_SNAPSHOT_SCROLLBACK = 2000;
const OUTPUT_COALESCE_MS = 8;
const OUTPUT_COALESCE_MAX_CHARS = 16 * 1024;
const MANAGED_INPUT_HISTORY = 256;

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

function managedCreateOptions({ name, cols = 80, rows = 24, cwd, command, args, taskId, dispatcher }) {
  return JSON.stringify({ name, cols, rows, cwd, command, args, taskId, dispatcher });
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
  const connections = new Set();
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
      managed: session.managed,
      taskId: session.taskId,
      requestId: session.requestId,
      ...(session.dispatcher && { dispatcher: session.dispatcher }),
      ...(session.managed && { reviewPending: isPendingReview(session), review: session.review ?? null }),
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
    const shellArgs = session.args ?? (session.failsafe
      ? []
      : session.shell.endsWith('bash') || session.shell.endsWith('zsh')
        ? ['-l']
        : []);
    const env = buildPtyEnv(session.id);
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
      if (!session.managed && code === 0 && !sig) {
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
      const restartHint = session.managed ? '' : ' - press Enter or click Restart';
      const exitMsg = `\r\n\x1b[90m[Process completed (code ${session.exitCode})${restartHint}]\x1b[0m\r\n`;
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

  function createSession(params, managed = false) {
    const { name, cols = 80, rows = 24, cwd, failsafe = false, command, args, taskId, requestId, dispatcher } = params;
    const index = nextIndex++;
    const id = `d${index}-${managed ? randomUUID() : Math.random().toString(36).slice(2, 7)}`;
    const shell = (managed && command) || (failsafe ? resolveFailsafeShell() : resolveDefaultShell());
    const safeCols = clampDimension(cols, 2, 500, 80);
    const safeRows = clampDimension(rows, 1, 200, 24);
    const workingDir = managed ? realpathSync(cwd) : (cwd && existsSync(cwd) ? cwd : resolvedDefaultCwd);
    if (managed && (!path.isAbsolute(cwd) || !statSync(workingDir).isDirectory())) {
      throw new Error('cwd must be an absolute path to an existing directory');
    }
    const trimmedName = typeof name === 'string' ? name.trim().slice(0, 48) : '';
    const displayName = trimmedName || (failsafe ? `Failsafe ${index}` : `Session ${index}`);

    const session = {
      id,
      index,
      name: displayName,
      managed,
      taskId: managed ? taskId : undefined,
      requestId: managed ? requestId : undefined,
      dispatcher: managed ? dispatcher : undefined,
      args: managed && command ? (args ?? []) : undefined,
      createParams: managed ? managedCreateOptions(params) : undefined,
      inputHistory: managed ? new Map() : undefined,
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

    try {
      spawnSessionPty(session);
    } catch (err) {
      session.snapshot.dispose();
      throw err;
    }
    if (managed) {
      session.snapshot.onInput((data) => {
        // Respond to terminal queries even when nobody has the GUI open.
        try {
          session.pty?.write(data);
        } catch {
          // The agent may have exited while xterm processed its output.
        }
      });
    }
    sessions.set(id, session);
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
    if (!msg || typeof msg.op !== 'string') return;
    const reply = (payload) => {
      if (msg.id !== undefined && !socket.destroyed && socket.writable) {
        socket.write(`${JSON.stringify({ id: msg.id, ...payload })}\n`);
      }
    };

    const managed = msg.op.startsWith('managed.');
    const op = managed ? msg.op.slice('managed.'.length) : msg.op;
    const session = sessions.get(msg.sessionId);
    const mutable = ['rename', 'write', 'resize', 'restart', 'kill'].includes(op);
    if (session && session.managed !== managed && (mutable || managed)) {
      return reply({ ok: false, code: 'SESSION_CONTROLLED', error: 'Session belongs to another controller' });
    }

    switch (op) {
      case 'ping':
        return reply({ ok: true, pid: process.pid, count: sessions.size, managedSessions: 1, sessionDispatcher: 1 });

      case 'subscribe':
        subscribers.add(socket);
        return reply({ ok: true, sessions: listSessions() });

      case 'review': {
        if (managed) return reply({ ok: false, error: 'Use the review operation for human decisions' });
        try {
          const decision = decideReview(socketPath, session, msg);
          if (decision.error) return reply({ ok: false, ...decision });
          if (!session.review) {
            session.review = decision.review;
            const updated = serializeSession(session);
            broadcastEvent({ event: 'meta', sessionId: session.id, session: updated });
            broadcastSessionsChanged();
          }
          if (decision.conflict) {
            return reply({ ok: false, code: 'REVIEW_CONFLICT', error: 'A different review decision already exists' });
          }
          return reply({ ok: true, session: serializeSession(session), reused: decision.reused });
        } catch (err) {
          console.error('[review] Failed to persist decision:', err.message);
          return reply({ ok: false, code: 'REVIEW_STORAGE', error: 'Unable to save review decision' });
        }
      }

      case 'list':
        return reply({ ok: true, sessions: listSessions().filter((entry) => !managed || entry.managed) });

      case 'create': {
        try {
          const params = msg.params || {};
          if (managed) {
            if (!params.requestId || !params.cwd) throw new Error('requestId and cwd are required');
            if (params.dispatcher !== undefined) {
              const parsed = dispatcherSchema.safeParse(params.dispatcher);
              if (!parsed.success) {
                return reply({ ok: false, error: 'Invalid dispatcher: expected agent, conversation sessionId and optional label' });
              }
              params.dispatcher = parsed.data;
            }
            const existing = Array.from(sessions.values()).find((entry) => entry.requestId === params.requestId);
            if (existing) {
              if (existing.createParams !== managedCreateOptions(params)) {
                return reply({ ok: false, error: 'requestId was already used with different session options' });
              }
              return reply({ ok: true, session: serializeSession(existing), reused: true });
            }
          }
          const session = createSession(params, managed);
          return reply({ ok: true, session });
        } catch (err) {
          return reply({ ok: false, error: err.message || 'Failed to spawn PTY session' });
        }
      }

      case 'read': {
        if (!managed || !session) return reply({ ok: false, error: 'Managed session not found' });
        flushSessionOutput(session);
        const maxChars = clampDimension(msg.maxChars, 1, 32768, 8192);
        if (msg.since === undefined) {
          session.snapshot.readText({
            scrollbackLines: 100,
            rebuildSource: () => ({ prefix: session.scrollback.prefix, data: session.scrollback.snapshot() }),
          }).then((text) => {
            const trimmed = text.slice(-maxChars).replace(/^[\uDC00-\uDFFF]/, '');
            return reply({ ok: true, session: serializeSession(session), format: 'text', text: trimmed, truncated: trimmed.length < text.length });
          }, (err) => reply({ ok: false, error: err.message }));
          return;
        }
        const requested = msg.since;
        const seq = session.seq;
        const start = seq - session.scrollback.length;
        const gap = requested < start || requested > seq;
        const offset = gap ? start : requested;
        const { scrollback } = session.scrollback.replaySince(seq, offset);
        let end = Math.min(scrollback.length, maxChars);
        if (end < scrollback.length && /[\uDC00-\uDFFF]/.test(scrollback[end])) end += 1;
        return reply({
          ok: true, session: serializeSession(session), format: 'ansi',
          data: scrollback.slice(0, end), gap, nextSeq: offset + end, hasMore: offset + end < seq,
        });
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
        if (!session || typeof msg.data !== 'string' || (managed && !msg.requestId)) {
          return reply({ ok: false, error: 'Session, input and managed request ID are required' });
        }
        const digest = managed ? createHash('sha256').update(msg.data).digest('hex') : undefined;
        const prior = session.inputHistory?.get(msg.requestId);
        if (prior) {
          return prior === digest
            ? reply({ ok: true, written: true, reused: true })
            : reply({ ok: false, error: 'requestId was already used with different input' });
        }
        if (!session.alive || !session.pty) return reply({ ok: false, error: 'Session has exited' });
        try {
          session.pty.write(msg.data);
        } catch (err) {
          return reply({ ok: false, error: err.message });
        }
        session.lastActivityAt = Date.now();
        if (session.inputHistory) {
          session.inputHistory.set(msg.requestId, digest);
          if (session.inputHistory.size > MANAGED_INPUT_HISTORY) {
            session.inputHistory.delete(session.inputHistory.keys().next().value);
          }
        }
        return reply({ ok: true, written: true });
      }

      case 'resize': {
        const session = sessions.get(msg.sessionId);
        if (managed && (!session?.alive || !session.pty)) {
          return reply({ ok: false, error: 'Session is not running' });
        }
        if (session && session.alive && session.pty) {
          const safeCols = clampDimension(msg.cols, 2, 500, session.cols);
          const safeRows = clampDimension(msg.rows, 1, 200, session.rows);
          if (safeCols !== session.cols || safeRows !== session.rows) {
            try {
              session.pty.resize(safeCols, safeRows);
            } catch (err) {
              if (managed) return reply({ ok: false, error: err.message });
            }
            session.cols = safeCols;
            session.rows = safeRows;
            session.snapshot?.resize(safeCols, safeRows);
            if (managed) {
              broadcastEvent({ event: 'meta', sessionId: session.id, session: serializeSession(session) });
              broadcastSessionsChanged();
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
        try {
          spawnSessionPty(session);
        } catch (err) {
          session.alive = false;
          broadcastSessionsChanged();
          return reply({ ok: false, error: err.message });
        }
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
    connections.add(socket);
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
      connections.delete(socket);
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
    for (const sock of connections) {
      sock.destroy();
    }
    connections.clear();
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
      try {
        chmodSync(socketPath, 0o600);
      } catch (err) {
        server.close();
        reject(err);
        return;
      }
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
