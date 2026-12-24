import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pty from 'node-pty';
import { claimDaemonSocket } from './src/daemon-socket.js';
import { dispatcherSchema } from './src/dispatcher.js';
import { buildPtyEnv } from './src/pty-env.js';
import { decideReview, isPendingReview } from './src/reviews.js';
import { resolveDefaultShell, resolveFailsafeShell } from './src/sessions.js';
import { HISTORY_VERSION, listSessionHistory, openSessionHistory, sessionHistoryEvent } from './src/session-history.js';
import { SNAPSHOT_VERSION, loadSessionSnapshot, saveSessionSnapshot, snapshotPathFor } from './src/session-snapshot.js';
import { OscTitleParser, OscTitleTracker } from './src/osc-title.js';
import {
  ScrollbackBuffer,
  SEARCH_DEFAULT_CONTEXT_CHARS,
  SEARCH_DEFAULT_MAX_MATCHES,
  SEARCH_MAX_CONTEXT_CHARS,
  SEARCH_MAX_MATCHES,
  SEARCH_MAX_QUERY_CHARS,
  SEARCH_MAX_TOTAL_CHARS,
} from './src/scrollback.js';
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

function managedCreateOptions({ name, cols = 80, rows = 24, cwd, command, args, env, taskId, dispatcher }) {
  return JSON.stringify({ name, cols, rows, cwd, command, args, env, taskId, dispatcher });
}

const SNAPSHOT_SCROLLBACK_CHARS = 32 * 1024;

function validEnvMap(env) {
  if (env === undefined) return undefined;
  if (!env || typeof env !== 'object' || Array.isArray(env)) return null;
  const entries = Object.entries(env);
  if (entries.length > 64) return null;
  for (const [key, value] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || value.length > 8192) return null;
  }
  return Object.fromEntries(entries);
}

/**
 * Start the z-termd PTY persistence daemon listening on a Unix domain socket.
 */
export async function startDaemon({ socketPath = getDefaultSocketPath(), defaultCwd, exitOnShutdown = false } = {}) {
  const resolvedDefaultCwd = defaultCwd || process.env.ZTERM_CWD || process.env.HOME || os.homedir() || process.cwd();
  mkdirSync(path.dirname(socketPath), { recursive: true });
  socketPath = path.join(realpathSync(path.dirname(socketPath)), path.basename(socketPath));
  const releaseSocket = await claimDaemonSocket(socketPath);
  const instanceId = randomUUID();

  const sessions = new Map();
  // Live X11 forwarding env (DISPLAY/XAUTHORITY) pushed by the server via
  // the x11.env op. Deliberately not part of session snapshots: it is live
  // state, recomputed on restore like the OSC title.
  let x11Env = null;
  const connections = new Set();
  const subscribers = new Set();
  const pendingHistory = [];
  let appendHistory;
  let nextIndex = 1;
  // True once this daemon instance has held any session. A fresh daemon
  // (e.g. restarted by an update before restore ran) must not overwrite a
  // previous snapshot with an empty one on shutdown.
  let everHadSessions = false;
  try {
    const prior = loadSessionSnapshot(socketPath);
    if (prior?.nextIndex > nextIndex) nextIndex = prior.nextIndex;
  } catch { /* unreadable snapshot: restore will surface the error */ }

  function persistHistory(events = []) {
    try {
      appendHistory(pendingHistory.concat(events));
      pendingHistory.length = 0;
    } catch (err) {
      console.error('[session history] Failed to persist events:', err.message);
      throw Object.assign(new Error('Unable to save managed session history'), { code: 'SESSION_HISTORY_STORAGE' });
    }
  }

  function recordWorkerEnd(session, details) {
    pendingHistory.push(sessionHistoryEvent('ended', instanceId, session, details));
    try {
      persistHistory();
    } catch {
      // Retry before the next history query or mutation, or during shutdown.
    }
  }

  function stopSessionPty(session) {
    const ptyProcess = session.pty;
    session.pty = null;
    session.alive = false;
    try {
      ptyProcess?.kill();
    } catch {
      // The process may already have exited.
    }
  }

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
      oscTitle: session.oscTitle ?? null,
      customName: Boolean(session.customName),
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
    const env = { ...buildPtyEnv(session.id), ...(x11Env ?? {}), ...(session.env ?? {}) };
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
      for (const title of session.oscParser.feed(data)) {
        session.oscTracker.offer(title);
      }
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
        session.oscTracker.dispose();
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
      if (session.managed) recordWorkerEnd(session, { reason: 'worker_exit', exitCode: code, signal: sig || null });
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

  function createSession(params, managed = false, restoreEntry = null) {
    everHadSessions = true;
    const { name, cols = 80, rows = 24, cwd, failsafe = false, command, args, env, taskId, requestId, dispatcher } = params;
    const index = restoreEntry?.index ?? nextIndex++;
    if (index >= nextIndex) nextIndex = index + 1;
    const id = restoreEntry?.id ?? `d${index}-${managed ? randomUUID() : Math.random().toString(36).slice(2, 7)}`;
    const shell = (managed && command) || (failsafe ? resolveFailsafeShell() : resolveDefaultShell());
    const safeCols = clampDimension(cols, 2, 500, 80);
    const safeRows = clampDimension(rows, 1, 200, 24);
    const workingDir = managed ? realpathSync(cwd) : (cwd && existsSync(cwd) ? cwd : resolvedDefaultCwd);
    if (managed && (!path.isAbsolute(cwd) || !statSync(workingDir).isDirectory())) {
      throw new Error('cwd must be an absolute path to an existing directory');
    }
    const trimmedName = typeof name === 'string' ? name.trim().slice(0, 48) : '';
    const defaultName = failsafe ? `Failsafe ${index}` : `Session ${index}`;
    const displayName = trimmedName || defaultName;
    // Only a human-chosen name locks the sidebar title against OSC updates.
    // Managed (dispatcher) names do not lock: the worker's OSC title is the
    // progress signal. Legacy snapshots without customName: a personal
    // session whose name differs from the default was renamed by a human.
    const customName = typeof restoreEntry?.customName === 'boolean'
      ? restoreEntry.customName
      : restoreEntry
        ? !managed && displayName !== defaultName
        : !managed && Boolean(trimmedName);

    const session = {
      id,
      index,
      name: displayName,
      oscTitle: null,
      customName,
      managed,
      taskId: managed ? taskId : undefined,
      requestId: managed ? requestId : undefined,
      dispatcher: managed ? dispatcher : undefined,
      command: managed && command ? command : undefined,
      args: managed && command ? (args ?? []) : undefined,
      env: managed ? validEnvMap(env) ?? undefined : undefined,
      createParams: managed ? managedCreateOptions(params) : undefined,
      inputHistory: managed ? new Map() : undefined,
      shell,
      failsafe: Boolean(failsafe),
      cwd: workingDir,
      cols: safeCols,
      rows: safeRows,
      createdAt: restoreEntry?.createdAt ?? new Date().toISOString(),
      lastActivityAt: restoreEntry?.lastActivityAt ?? Date.now(),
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
      oscParser: new OscTitleParser(),
      oscTracker: null,
    };
    session.oscTracker = new OscTitleTracker((title) => {
      if (session.oscTitle === title) return;
      session.oscTitle = title;
      broadcastEvent({ event: 'meta', sessionId: session.id, session: serializeSession(session) });
      broadcastSessionsChanged();
    });

    if (restoreEntry?.review) session.review = restoreEntry.review;
    try {
      if (restoreEntry && !restoreEntry.alive) {
        // Retain exited sessions as inspectable placeholders; restart revives them.
        session.alive = false;
        session.exitCode = restoreEntry.exitCode ?? null;
        session.signal = restoreEntry.signal ?? null;
      } else {
        spawnSessionPty(session);
      }
      if (restoreEntry?.scrollbackTail) {
        const notice = `\r\n\x1b[90m[Restored from snapshot saved ${restoreEntry.savedAt ?? ''}; previous output tail below]\x1b[0m\r\n`;
        recordOutput(session, notice + restoreEntry.scrollbackTail);
      }
      if (managed && !restoreEntry) persistHistory([sessionHistoryEvent('created', instanceId, session)]);
      if (managed && restoreEntry) persistHistory([sessionHistoryEvent('restarted', instanceId, session, { reason: 'snapshot_restore' })]);
    } catch (err) {
      stopSessionPty(session);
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

  function snapshotEntry(session) {
    flushSessionOutput(session);
    const tail = session.scrollback.snapshot().slice(-SNAPSHOT_SCROLLBACK_CHARS);
    return {
      backend: 'z-termd',
      id: session.id,
      index: session.index,
      name: session.name,
      // oscTitle is deliberately not persisted: it is live PTY state and
      // the program re-announces it after restore. customName persists so
      // a human rename keeps locking the title across restarts.
      customName: Boolean(session.customName),
      managed: session.managed,
      taskId: session.taskId ?? null,
      requestId: session.requestId ?? null,
      dispatcher: session.dispatcher ?? null,
      command: session.command ?? null,
      args: session.args ?? null,
      env: session.env ?? null,
      failsafe: session.failsafe,
      cwd: session.cwd,
      cols: session.cols,
      rows: session.rows,
      alive: session.alive,
      exitCode: session.exitCode,
      signal: session.signal,
      createdAt: session.createdAt,
      lastActivityAt: session.lastActivityAt,
      review: session.review ?? null,
      scrollbackTail: tail || null,
    };
  }

  function collectSnapshot(reason, extraSessions = []) {
    return {
      schemaVersion: SNAPSHOT_VERSION,
      savedAt: new Date().toISOString(),
      instanceId,
      reason,
      nextIndex,
      sessions: [...Array.from(sessions.values()).map(snapshotEntry), ...extraSessions],
    };
  }

  function saveSnapshot(reason, extraSessions = []) {
    const snapshot = collectSnapshot(reason, extraSessions);
    const file = saveSessionSnapshot(socketPath, snapshot);
    return { file, snapshot };
  }

  function restoreSnapshot() {
    const snapshot = loadSessionSnapshot(socketPath);
    if (!snapshot) return { restored: [], skipped: [], errors: [], savedAt: null };
    const restored = [];
    const skipped = [];
    const errors = [];
    for (const entry of snapshot.sessions) {
      if (entry.backend && entry.backend !== 'z-termd') continue; // tmux entries are restored by the server
      const existing = sessions.get(entry.id)
        ?? (entry.requestId ? Array.from(sessions.values()).find((s) => s.requestId === entry.requestId) : undefined);
      if (existing) {
        skipped.push(entry.id);
        continue;
      }
      try {
        const params = {
          name: entry.name, cols: entry.cols, rows: entry.rows, cwd: entry.cwd,
          failsafe: entry.failsafe, command: entry.command ?? undefined,
          args: entry.args ?? undefined, env: entry.env ?? undefined,
          taskId: entry.taskId ?? undefined, requestId: entry.requestId ?? undefined,
          dispatcher: entry.dispatcher ?? undefined,
        };
        const session = createSession(params, Boolean(entry.managed), { ...entry, savedAt: snapshot.savedAt });
        restored.push(session.id);
      } catch (err) {
        errors.push({ id: entry.id, error: err.message });
      }
    }
    if (snapshot.nextIndex > nextIndex) nextIndex = snapshot.nextIndex;
    broadcastSessionsChanged();
    return { restored, skipped, errors, savedAt: snapshot.savedAt };
  }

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
    // A human may remove an exited managed session (cleanup of a leftover
    // placeholder); live managed sessions stay dispatcher-controlled.
    const humanCleanup = !managed && op === 'kill' && session && !session.alive;
    if (session && session.managed !== managed && (mutable || managed) && !humanCleanup) {
      return reply({ ok: false, code: 'SESSION_CONTROLLED', error: 'Session belongs to another controller' });
    }

    switch (op) {
      case 'ping':
        return reply({ ok: true, pid: process.pid, count: sessions.size, managedSessions: 1, sessionDispatcher: 1,
          sessionHistory: HISTORY_VERSION, sessionSnapshot: SNAPSHOT_VERSION, sessionSearch: 1, instanceId });

      case 'subscribe':
        subscribers.add(socket);
        return reply({ ok: true, sessions: listSessions() });

      case 'x11.env': {
        if (managed) return reply({ ok: false, error: 'x11.env is a server operation' });
        const env = msg.env === null ? null : validEnvMap(msg.env);
        if (env === null && msg.env !== null) {
          return reply({ ok: false, code: 'INVALID_ENV', error: 'Invalid x11 env map' });
        }
        x11Env = env && Object.keys(env).length > 0 ? env : null;
        return reply({ ok: true, x11Env });
      }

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
        return reply({ ok: true, instanceId, sessions: listSessions().filter((entry) => !managed || entry.managed) });

      case 'history':
        if (!managed) return reply({ ok: false, error: 'History requires the managed operation' });
        try {
          persistHistory();
          return reply({ ok: true, schemaVersion: HISTORY_VERSION, daemonStatus: 'online', instanceId,
            ...listSessionHistory(socketPath, msg, instanceId) });
        } catch (err) {
          return reply({ ok: false, code: err.code, error: err.message });
        }

      case 'create': {
        try {
          const params = msg.params || {};
          if (managed) {
            if (typeof params.requestId !== 'string' || !params.requestId || params.requestId.length > 128 || !params.cwd) {
              throw new Error('requestId and cwd are required');
            }
            if (params.taskId != null && (typeof params.taskId !== 'string' || !params.taskId || params.taskId.length > 128)) {
              throw new Error('Invalid taskId');
            }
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
          return reply({ ok: false, code: err.code, error: err.message || 'Failed to spawn PTY session' });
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

      case 'search': {
        if (!managed || !session) return reply({ ok: false, error: 'Managed session not found' });
        if (typeof msg.query !== 'string' || msg.query.length === 0 || msg.query.length > SEARCH_MAX_QUERY_CHARS) {
          return reply({ ok: false, error: `query must be a non-empty string up to ${SEARCH_MAX_QUERY_CHARS} characters` });
        }
        flushSessionOutput(session);
        const maxMatches = clampDimension(msg.maxMatches, 1, SEARCH_MAX_MATCHES, SEARCH_DEFAULT_MAX_MATCHES);
        const contextChars = clampDimension(msg.contextChars, 0, SEARCH_MAX_CONTEXT_CHARS, SEARCH_DEFAULT_CONTEXT_CHARS);
        const caseSensitive = Boolean(msg.caseSensitive);
        const result = session.scrollback.search(session.seq, msg.query, {
          maxMatches, contextChars, caseSensitive, maxTotalChars: SEARCH_MAX_TOTAL_CHARS,
        });
        return reply({
          ok: true,
          session: serializeSession(session),
          query: msg.query,
          caseSensitive,
          scrollbackStartSeq: session.seq - session.scrollback.length,
          seq: session.seq,
          ...result,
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
          if (managed && trimmed !== session.name) {
            try {
              persistHistory([sessionHistoryEvent('renamed', instanceId, { ...session, name: trimmed })]);
            } catch (err) {
              return reply({ ok: false, code: err.code, error: err.message });
            }
          }
          session.name = trimmed;
          if (!managed) session.customName = true;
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
        if (managed) {
          try {
            persistHistory();
          } catch (err) {
            return reply({ ok: false, code: err.code, error: err.message });
          }
        }
        const wasAlive = session.alive;
        flushSessionOutput(session);
        stopSessionPty(session);
        session.oscTitle = null;
        session.oscParser.reset();
        session.oscTracker.reset();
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
          if (managed) persistHistory([sessionHistoryEvent('restarted', instanceId, session)]);
        } catch (err) {
          stopSessionPty(session);
          if (managed && wasAlive) recordWorkerEnd(session, { reason: 'restart_failed' });
          broadcastSessionsChanged();
          return reply({ ok: false, code: err.code, error: err.message });
        }
        const serialized = serializeSession(session);
        broadcastEvent({ event: 'meta', sessionId: session.id, session: serialized });
        broadcastSessionsChanged();
        return reply({ ok: true, session: serialized });
      }

      case 'kill': {
        const session = sessions.get(msg.sessionId);
        if (!session) return reply({ ok: false, error: 'Session not found' });
        if (managed) {
          try {
            persistHistory([sessionHistoryEvent('ended', instanceId, session, { reason: 'manual_close' })]);
          } catch (err) {
            return reply({ ok: false, code: err.code, error: err.message });
          }
        }
        if (session.outputFlushTimer) {
          clearTimeout(session.outputFlushTimer);
          session.outputFlushTimer = null;
        }
        session.pendingOutput = '';
        session.snapshot?.dispose();
        session.snapshot = null;
        session.oscTracker.dispose();
        stopSessionPty(session);
        sessions.delete(msg.sessionId);
        broadcastSessionsChanged();
        return reply({ ok: true });
      }

      case 'snapshot': {
        try {
          const extra = Array.isArray(msg.extraSessions) ? msg.extraSessions : [];
          const { file, snapshot } = saveSnapshot(msg.reason || 'manual', extra);
          return reply({ ok: true, path: file, savedAt: snapshot.savedAt, count: snapshot.sessions.length });
        } catch (err) {
          return reply({ ok: false, code: 'SNAPSHOT_STORAGE', error: err.message });
        }
      }

      case 'shutdown': {
        // Snapshot every session, reply, then close the daemon (which
        // snapshots again on the way out). Used by the UI shutdown button.
        try {
          const extra = Array.isArray(msg.extraSessions) ? msg.extraSessions : [];
          const { file, snapshot } = saveSnapshot('shutdown', extra);
          reply({ ok: true, path: file, savedAt: snapshot.savedAt, count: snapshot.sessions.length });
        } catch (err) {
          return reply({ ok: false, code: 'SNAPSHOT_STORAGE', error: err.message });
        }
        setTimeout(() => {
          closeDaemon()
            .catch(() => {})
            .finally(() => { if (exitOnShutdown) process.exit(0); });
        }, 50);
        return;
      }

      case 'restore': {
        try {
          return reply({ ok: true, path: snapshotPathFor(socketPath), ...restoreSnapshot() });
        } catch (err) {
          return reply({ ok: false, code: 'SNAPSHOT_RESTORE', error: err.message });
        }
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

  let shutdownPromise;
  const closeDaemon = () => shutdownPromise ??= close();

  async function close() {
    clearInterval(processPollInterval);
    try {
      // Capture every session (managed and personal) so a later restore can
      // relaunch them after a machine shutdown or daemon restart.
      const previous = loadSessionSnapshot(socketPath);
      const foreign = (previous?.sessions ?? []).filter((e) => e.backend && e.backend !== 'z-termd');
      if (sessions.size === 0 && !everHadSessions && (previous?.sessions.length ?? 0) > 0) {
        // Fresh daemon that never held a session (update restart before
        // restore): keep the previous snapshot instead of wiping it.
        console.error('[session snapshot] Keeping previous snapshot; this daemon never held a session.');
      } else {
        saveSnapshot('daemon_shutdown', foreign);
      }
    } catch (err) {
      console.error('[session snapshot] Failed to save on shutdown:', err.message);
    }
    let historyError;
    if (appendHistory) {
      const endings = [];
      for (const session of sessions.values()) {
        if (session.managed && session.alive) {
          endings.push(sessionHistoryEvent('ended', instanceId, session, { reason: 'daemon_shutdown' }));
        }
      }
      try {
        persistHistory(endings);
      } catch (err) {
        historyError = err;
      }
    }
    for (const session of sessions.values()) {
      if (session.outputFlushTimer) {
        clearTimeout(session.outputFlushTimer);
        session.outputFlushTimer = null;
      }
      session.pendingOutput = '';
      session.snapshot?.dispose();
      session.snapshot = null;
      stopSessionPty(session);
    }
    sessions.clear();
    for (const sock of connections) {
      sock.destroy();
    }
    connections.clear();
    subscribers.clear();
    try {
      await new Promise((resolve) => server.close(resolve));
    } finally {
      await releaseSocket();
    }
    if (historyError) throw historyError;
  }

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      // Bind locally with owner-only permissions before another account can connect.
      const previousMask = process.umask(0o177);
      try {
        server.listen({ path: socketPath, exclusive: true }, () => {
          server.off('error', reject);
          try {
            chmodSync(socketPath, 0o600);
            resolve();
          } catch (err) {
            reject(err);
          }
        });
      } finally {
        process.umask(previousMask);
      }
    });
    appendHistory = openSessionHistory(socketPath, instanceId);
    return { server, socketPath, closeDaemon };
  } catch (err) {
    await closeDaemon();
    throw err;
  }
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
  startDaemon({ socketPath, exitOnShutdown: true })
    .then(({ closeDaemon }) => {
      console.log(`z-termd listening on ${socketPath}`);
      const shutdown = async () => {
        try {
          await closeDaemon();
          process.exit(0);
        } catch (err) {
          console.error('Failed to finish z-termd shutdown:', err.message);
          process.exit(1);
        }
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('Failed to start z-termd:', err);
      process.exit(1);
    });
}
