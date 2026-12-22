import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { DaemonClient } from './src/daemon-client.js';
import { SessionManager, resolveDefaultShell, resolveFailsafeShell } from './src/sessions.js';
import { loadSessionSnapshot } from './src/session-snapshot.js';
import { X11ForwardManager } from './src/x11-forward.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Parse CLI arguments for standalone server startup.
 */
function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === '--port' || arg === '-p') && argv[i + 1]) {
      opts.port = Number.parseInt(argv[++i], 10);
    } else if ((arg === '--host' || arg === '-H') && argv[i + 1]) {
      opts.host = argv[++i];
    } else if (arg === '--cwd' && argv[i + 1]) {
      opts.cwd = argv[++i];
    } else if (arg === '--token' && argv[i + 1]) {
      opts.token = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    }
  }
  return opts;
}

/**
 * Constant-time token comparison to avoid timing side channels.
 */
function safeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Verify optional bearer/query token when auth is enabled.
 */
function isAuthorized(req, expectedToken) {
  if (!expectedToken) return true;
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ') && safeTokenEqual(authHeader.slice(7), expectedToken)) {
    return true;
  }
  try {
    const reqUrl = new URL(req.url, 'http://localhost');
    const queryToken = reqUrl.searchParams.get('token');
    if (queryToken && safeTokenEqual(queryToken, expectedToken)) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

const MIME_EXT_MAP = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'image/heic': '.heic',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
  'audio/flac': '.flac',
  'audio/aac': '.aac',
  'audio/webm': '.weba',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/x-matroska': '.mkv',
  'video/webm': '.webm',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/gzip': '.gz',
  'application/x-tar': '.tar',
  'application/json': '.json',
  'text/csv': '.csv',
  'text/markdown': '.md',
  'text/plain': '.txt',
};

/**
 * Sanitize an uploaded filename and ensure a sensible extension.
 */
function buildUploadFilename(rawName, mimeType) {
  let decoded = 'file';
  if (typeof rawName === 'string' && rawName.trim()) {
    try {
      decoded = decodeURIComponent(rawName);
    } catch {
      decoded = rawName;
    }
  }
  const base = path.basename(decoded).replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  const cleanBase = base.slice(0, 80) || 'upload';
  const ext = path.extname(cleanBase);
  const cleanMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  const fallbackExt = MIME_EXT_MAP[cleanMime] || '';
  const finalName = ext || !fallbackExt ? cleanBase : `${cleanBase}${fallbackExt}`;
  const now = new Date();
  const stamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const rand = crypto.randomBytes(3).toString('hex');
  return `${stamp}-${rand}-${finalName}`;
}

const DEFAULT_UPLOAD_TTL_HOURS = 24;
const UPLOAD_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Remove uploaded files older than maxAgeMs from uploadDir.
 */
export function cleanupOldUploads(uploadDir, maxAgeMs = DEFAULT_UPLOAD_TTL_HOURS * 60 * 60 * 1000, nowMs = Date.now()) {
  if (!uploadDir || !existsSync(uploadDir)) {
    return { deleted: 0, kept: 0 };
  }

  let deleted = 0;
  let kept = 0;
  for (const entry of readdirSync(uploadDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const filePath = path.join(uploadDir, entry.name);
    try {
      const st = statSync(filePath);
      if (nowMs - st.mtimeMs > maxAgeMs) {
        unlinkSync(filePath);
        deleted += 1;
      } else {
        kept += 1;
      }
    } catch {
      // Ignore files removed concurrently
    }
  }
  return { deleted, kept };
}

/**
 * Create the Express + WebSocket server instance for z-term.
 */
export function createAppServer({
  defaultCwd,
  token,
  daemon,
  daemonSocket,
  autoSpawnDaemon = true,
  tmux,
  tmuxPrefix,
  tmuxStatus,
  uploadDir,
  uploadTtlMs,
  allowShutdownExit = false,
  x11Forward,
  x11DisplayStart,
} = {}) {
  const app = express();
  const server = http.createServer(app);
  const useDaemon = daemon !== undefined ? Boolean(daemon) : process.env.ZTERM_DAEMON !== '0';
  const daemonClient = useDaemon
    ? new DaemonClient({ socketPath: daemonSocket, autoSpawn: autoSpawnDaemon, defaultCwd })
    : null;

  // X11 forwarding (ssh -X style): opt-in via ZTERM_X11_FORWARD=1.
  const x11Enabled = x11Forward !== undefined ? Boolean(x11Forward) : process.env.ZTERM_X11_FORWARD === '1';
  let x11 = null;
  if (x11Enabled) {
    const stateDir = daemonClient
      ? path.dirname(daemonClient.socketPath)
      : process.env.ZTERM_STATE_DIR || os.tmpdir();
    const displayStart = x11DisplayStart
      ?? Number.parseInt(process.env.ZTERM_X11_DISPLAY || '10', 10);
    x11 = new X11ForwardManager({
      displayStart: Number.isFinite(displayStart) && displayStart > 0 ? displayStart : 10,
      xauthorityPath: path.join(stateDir, 'xauthority-x11'),
    });
    const pushX11EnvToDaemon = () => {
      if (daemonClient && x11.env) {
        daemonClient.request({ op: 'x11.env', env: x11.env }).catch(() => {
          // Daemon may be an older version or not up yet; retried on reconnect.
        });
      }
    };
    if (daemonClient) {
      daemonClient.on('connected', pushX11EnvToDaemon);
    }
    x11.start()
      .then(pushX11EnvToDaemon)
      .catch((err) => console.warn('[x11] forwarding disabled:', err.message));
  }

  const manager = new SessionManager({
    defaultCwd,
    tmux: tmux ?? false,
    restoreTmux: tmux !== false,
    tmuxPrefix,
    tmuxStatus,
    x11EnvProvider: x11 ? () => x11.env : null,
  });
  const eventClients = new Set();

  if (daemonClient) {
    daemonClient.ensureConnected().catch((err) => {
      console.warn('Initial z-termd connection warning:', err.message);
    });
  }
  const resolvedUploadDir = uploadDir || process.env.ZTERM_UPLOAD_DIR || path.join(os.tmpdir(), 'zterm-uploads');
  const maxUploadMb = Math.max(1, Number.parseInt(process.env.ZTERM_MAX_UPLOAD_MB || '100', 10) || 100);
  const maxUploadBytes = maxUploadMb * 1024 * 1024;
  const ttlHours = Number.parseFloat(process.env.ZTERM_UPLOAD_TTL_HOURS || String(DEFAULT_UPLOAD_TTL_HOURS));
  const resolvedUploadTtlMs =
    uploadTtlMs ?? (Number.isFinite(ttlHours) && ttlHours > 0 ? ttlHours * 60 * 60 * 1000 : DEFAULT_UPLOAD_TTL_HOURS * 60 * 60 * 1000);

  cleanupOldUploads(resolvedUploadDir, resolvedUploadTtlMs);
  const uploadCleanupInterval = setInterval(() => {
    cleanupOldUploads(resolvedUploadDir, resolvedUploadTtlMs);
  }, UPLOAD_CLEANUP_INTERVAL_MS);
  uploadCleanupInterval.unref();

  app.use('/api/sessions', express.json({ limit: '64kb' }));

  app.use((_req, res, next) => {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  // Simple sliding-window auth failure rate limiter for internet-exposed instances
  const failedAuthByIp = new Map();
  const AUTH_WINDOW_MS = 60_000;
  const AUTH_MAX_FAILURES = 15;

  function isRateLimited(ip) {
    const now = Date.now();
    const record = failedAuthByIp.get(ip);
    if (!record) return false;
    if (now > record.resetAt) {
      failedAuthByIp.delete(ip);
      return false;
    }
    return record.count >= AUTH_MAX_FAILURES;
  }

  function recordAuthFailure(ip) {
    const now = Date.now();
    const record = failedAuthByIp.get(ip);
    if (!record || now > record.resetAt) {
      failedAuthByIp.set(ip, { count: 1, resetAt: now + AUTH_WINDOW_MS });
    } else {
      record.count += 1;
    }
  }

  function clearAuthFailure(ip) {
    failedAuthByIp.delete(ip);
  }

  // Serve bundled xterm.js ESM assets locally (works offline / LAN without CDN).
  // Pass { root: __dirname } so dotfile segments above __dirname (e.g. ~/.local) are not rejected.
  const xtermVendor = {
    '/vendor/xterm/xterm.mjs': 'node_modules/@xterm/xterm/lib/xterm.mjs',
    '/vendor/xterm/xterm.css': 'node_modules/@xterm/xterm/css/xterm.css',
    '/vendor/xterm/addon-fit.mjs': 'node_modules/@xterm/addon-fit/lib/addon-fit.mjs',
    '/vendor/xterm/addon-search.mjs': 'node_modules/@xterm/addon-search/lib/addon-search.mjs',
    '/vendor/xterm/addon-web-links.mjs': 'node_modules/@xterm/addon-web-links/lib/addon-web-links.mjs',
    '/vendor/xterm/addon-unicode11.mjs': 'node_modules/@xterm/addon-unicode11/lib/addon-unicode11.mjs',
    '/vendor/xterm/addon-webgl.mjs': 'node_modules/@xterm/addon-webgl/lib/addon-webgl.mjs',
  };

  for (const [routePath, relPath] of Object.entries(xtermVendor)) {
    app.get(routePath, (_req, res) => {
      res.sendFile(relPath, { root: __dirname });
    });
  }

  app.use(express.static(path.join(__dirname, 'public')));

  // Protect API routes if token is configured
  app.use('/api', (req, res, next) => {
    const clientIp = req.socket.remoteAddress || 'unknown';
    if (token && isRateLimited(clientIp)) {
      return res.status(429).json({ error: 'Too many failed auth attempts. Try again shortly.' });
    }
    if (!isAuthorized(req, token)) {
      recordAuthFailure(clientIp);
      return res.status(401).json({ error: 'Unauthorized' });
    }
    clearAuthFailure(clientIp);
    return next();
  });

  function listAllSessions() {
    const daemonSessions = daemonClient ? daemonClient.listSessions() : [];
    const localSessions = manager.listSessions();
    return [...daemonSessions, ...localSessions];
  }

  function hasSessionAnywhere(id) {
    return Boolean(daemonClient?.hasSession(id) || manager.getSession(id));
  }

  app.get('/api/health', async (_req, res) => {
    if (daemonClient) {
      try {
        await daemonClient.syncSessions();
      } catch {
        // Ignore if daemon not ready
      }
    }
    res.json({
      ok: true,
      sessions: listAllSessions().length,
      authRequired: Boolean(token),
      daemonEnabled: Boolean(daemonClient),
      tmuxEnabled: manager.tmuxEnabled,
      x11Forward: Boolean(x11?.display),
      x11Display: x11?.display ?? null,
      x11ClientConnected: Boolean(x11?.clientConnected),
    });
  });

  app.get('/api/sessions', async (_req, res) => {
    if (daemonClient) {
      try {
        await daemonClient.syncSessions();
      } catch {
        // Ignore if daemon starting
      }
    }
    manager.refreshTmuxStates();
    res.json({
      sessions: listAllSessions(),
      defaultShell: resolveDefaultShell(),
      failsafeShell: resolveFailsafeShell(),
      defaultCwd: manager.defaultCwd,
      daemonEnabled: Boolean(daemonClient),
      tmuxEnabled: manager.tmuxEnabled,
    });
  });

  app.post('/api/sessions', async (req, res) => {
    const { name, cols, rows, cwd, failsafe, tmux } = req.body || {};
    try {
      const session =
        daemonClient && tmux !== true
          ? await daemonClient.createSession({ name, cols, rows, cwd, failsafe })
          : manager.createSession({ name, cols, rows, cwd, failsafe, tmux });
      res.status(201).json({ session });
    } catch (err) {
      res.status(500).json({ error: err.message || 'Failed to spawn PTY session' });
    }
  });

  app.post('/api/snapshot', async (_req, res) => {
    try {
      const extraSessions = manager.snapshotSessions();
      if (!daemonClient) {
        return res.status(501).json({ error: 'Session snapshot requires the z-termd daemon' });
      }
      const result = await daemonClient.request({ op: 'snapshot', reason: 'manual', extraSessions });
      res.json({ ok: true, path: result.path, savedAt: result.savedAt, count: result.count });
    } catch (err) {
      res.status(500).json({ error: err.message || 'Failed to save session snapshot' });
    }
  });

  app.post('/api/restore', async (_req, res) => {
    try {
      if (!daemonClient) {
        return res.status(501).json({ error: 'Session restore requires the z-termd daemon' });
      }
      const daemonResult = await daemonClient.request({ op: 'restore' });
      const snapshot = loadSessionSnapshot(daemonClient.socketPath);
      const tmuxResult = manager.restoreSnapshotSessions(snapshot?.sessions ?? []);
      res.json({
        ok: true,
        path: daemonResult.path,
        savedAt: daemonResult.savedAt,
        restored: [...daemonResult.restored, ...tmuxResult.restored],
        skipped: [...daemonResult.skipped, ...tmuxResult.skipped],
        errors: [...daemonResult.errors, ...tmuxResult.errors],
      });
    } catch (err) {
      res.status(500).json({ error: err.message || 'Failed to restore sessions' });
    }
  });

  app.post('/api/shutdown', async (_req, res) => {
    try {
      if (!daemonClient) {
        return res.status(501).json({ error: 'Session shutdown requires the z-termd daemon' });
      }
      const extraSessions = manager.snapshotSessions();
      const result = await daemonClient.request({ op: 'shutdown', extraSessions });
      res.json({ ok: true, path: result.path, savedAt: result.savedAt, count: result.count });
      if (allowShutdownExit) {
        // Clean exit: systemd Restart=on-failure will not revive the service.
        setTimeout(() => process.exit(0), 150);
      }
    } catch (err) {
      res.status(500).json({ error: err.message || 'Failed to shut down' });
    }
  });

  app.post('/api/sessions/:id/review', async (req, res) => {
    const sessionId = req.params.id;
    if (manager.getSession(sessionId)) {
      return res.status(403).json({ error: 'Review requires a managed session' });
    }
    if (!daemonClient) return res.status(404).json({ error: 'Session not found' });
    const { result, feedback } = req.body || {};
    try {
      const { session, reused } = await daemonClient.request({ op: 'review', sessionId, result, feedback });
      return res.json({ session, reused });
    } catch (err) {
      const status = {
        SESSION_CONTROLLED: 403,
        SESSION_NOT_FOUND: 404,
        INVALID_REVIEW: 400,
        REVIEW_NOT_PENDING: 409,
        REVIEW_CONFLICT: 409,
      }[err.code] ?? 503;
      return res.status(status).json({ error: status === 503 ? 'Review unavailable' : err.message, code: err.code });
    }
  });

  app.patch('/api/sessions/:id', async (req, res) => {
    const { name } = req.body || {};
    const id = req.params.id;
    try {
      if (daemonClient?.hasSession(id)) {
        const updated = await daemonClient.renameSession(id, name);
        return res.json({ session: updated });
      }
      const updated = manager.renameSession(id, name);
      if (!updated) {
        return res.status(404).json({ error: 'Session not found' });
      }
      return res.json({ session: updated });
    } catch (err) {
      return res.status(err.code === 'SESSION_CONTROLLED' ? 403 : 500).json({ error: err.message || 'Rename failed' });
    }
  });

  app.post('/api/sessions/:id/restart', async (req, res) => {
    const id = req.params.id;
    try {
      if (daemonClient?.hasSession(id)) {
        const restarted = await daemonClient.restartSession(id);
        return res.json({ session: restarted });
      }
      const restarted = manager.restartSession(id);
      if (!restarted) {
        return res.status(404).json({ error: 'Session not found' });
      }
      return res.json({ session: restarted });
    } catch (err) {
      return res.status(err.code === 'SESSION_CONTROLLED' ? 403 : 500).json({ error: err.message || 'Restart failed' });
    }
  });

  app.delete('/api/sessions/:id', async (req, res) => {
    const id = req.params.id;
    try {
      if (daemonClient?.hasSession(id)) {
        await daemonClient.killSession(id);
        return res.json({ ok: true });
      }
      const removed = manager.killSession(id);
      if (!removed) {
        return res.status(404).json({ error: 'Session not found' });
      }
      return res.json({ ok: true });
    } catch (err) {
      return res.status(err.code === 'SESSION_CONTROLLED' ? 403 : 500).json({ error: err.message || 'Delete failed' });
    }
  });

  app.get('/api/sessions/:id/text', (req, res) => {
    const session = manager.getSession(req.params.id);
    if (!session) {
      return res.status(404).json({ error: 'Session not found' });
    }
    const text = manager.getSessionTextSnapshot(req.params.id);
    return res.json({ text });
  });

  app.post('/api/upload', express.raw({ type: '*/*', limit: maxUploadBytes }), (req, res) => {
    const body = req.body;
    if (!Buffer.isBuffer(body) || (body.length === 0 && !req.headers['x-filename'])) {
      return res.status(400).json({ error: 'Empty file payload' });
    }
    try {
      mkdirSync(resolvedUploadDir, { recursive: true });
      const originalMime = req.headers['x-mime-type'] || req.headers['content-type'];
      const filename = buildUploadFilename(req.headers['x-filename'], originalMime);
      const destPath = path.join(resolvedUploadDir, filename);
      writeFileSync(destPath, body);
      return res.status(201).json({
        ok: true,
        path: destPath,
        filename,
        size: body.length,
        mime: String(originalMime || 'application/octet-stream').split(';')[0].trim(),
      });
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Failed to store uploaded file' });
    }
  });

  app.use((err, _req, res, next) => {
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ error: `File exceeds ${maxUploadMb} MB limit` });
    }
    return next(err);
  });

  const termWss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: {
      threshold: 1024,
      zlibDeflateOptions: { level: 1 },
    },
  });
  const eventsWss = new WebSocketServer({ noServer: true });
  const x11Wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: {
      threshold: 1024,
      zlibDeflateOptions: { level: 1 },
    },
  });

  function broadcastSessionsUpdate() {
    if (eventClients.size === 0) return;
    const payload = JSON.stringify({ type: 'sessions', sessions: listAllSessions() });
    for (const ws of eventClients) {
      if (ws.readyState === ws.OPEN) {
        ws.send(payload);
      }
    }
  }

  manager.on('sessions-changed', broadcastSessionsUpdate);
  if (daemonClient) {
    daemonClient.on('sessions-changed', broadcastSessionsUpdate);
  }

  // Periodically refresh foreground process titles while UI event listeners are connected
  let titleSnapshot = '';
  const processPollInterval = setInterval(() => {
    if (eventClients.size === 0 || manager.sessions.size === 0) return;
    manager.refreshTmuxStates();
    const list = listAllSessions();
    const signature = list.map((s) => `${s.id}:${s.processTitle}:${s.alive}`).join('|');
    if (signature !== titleSnapshot) {
      titleSnapshot = signature;
      broadcastSessionsUpdate();
    }
  }, 2000);
  processPollInterval.unref();

  termWss.on('connection', async (ws, req, sessionId) => {
    const isDaemonSession = Boolean(daemonClient?.hasSession(sessionId));
    let session;
    let inputFailed = false;

    const failInput = (err) => {
      if (inputFailed || ws.readyState !== ws.OPEN) return;
      inputFailed = true;
      ws.send(JSON.stringify({ type: 'inputError', message: err.message }));
      // A timed-out write may already have reached the PTY. The client
      // reconnects without replaying writes from this connection.
      ws.close(1013, 'Terminal input failed');
    };

    // Wait for the daemon's attachment metadata, including for frames sent
    // immediately after upgrade (for example the viewer's initial resize).
    ws.pause();
    ws.on('message', (raw) => {
      if (!session || inputFailed || ws.readyState !== ws.OPEN) return;
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'input' && typeof msg.data === 'string') {
        if (isDaemonSession && session.managed) {
          try {
            daemonClient.writeManagedSession(sessionId, msg.data).catch(failInput);
          } catch (err) {
            failInput(err);
          }
        } else if (isDaemonSession) {
          daemonClient.writeSession(sessionId, msg.data);
        } else {
          manager.writeSession(sessionId, msg.data);
        }
      } else if (msg.type === 'resize') {
        if (isDaemonSession) {
          daemonClient.resizeSession(sessionId, msg.cols, msg.rows);
        } else {
          manager.resizeSession(sessionId, msg.cols, msg.rows);
        }
      } else if (msg.type === 'ping') {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
      }
    });

    ws.on('close', () => {
      if (isDaemonSession) {
        daemonClient.detachClient(sessionId, ws);
      } else {
        manager.detachClient(sessionId, ws);
      }
    });

    try {
      const params = new URL(req.url, 'http://localhost').searchParams;
      const since = params.get('since');
      const maxChars = params.get('maxChars');
      const snapshot = params.get('snapshot') === '1';
      const scrollbackLines = params.get('scrollbackLines');
      session = isDaemonSession
        ? await daemonClient.attachClient(sessionId, ws, {
          since: since === null ? undefined : Number(since),
          maxChars: maxChars === null ? undefined : Number(maxChars),
          snapshot,
          scrollbackLines: scrollbackLines === null ? undefined : Number(scrollbackLines),
        })
        : manager.attachClient(sessionId, ws);
      if (!session) {
        ws.close(4004, 'Session not found');
      }
    } catch {
      ws.close(4004, 'Session unavailable');
    } finally {
      ws.resume();
    }
  });

  eventsWss.on('connection', async (ws) => {
    eventClients.add(ws);
    if (daemonClient) {
      try {
        await daemonClient.syncSessions();
      } catch {
        // Ignore
      }
    }
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: 'sessions', sessions: listAllSessions() }));
    }
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg?.type === 'x11Register' && x11) {
        // Desktop client offers to relay X11 connections to its local display.
        x11.start()
          .then(() => {
            if (ws.readyState === ws.OPEN) {
              ws.send(JSON.stringify(x11.registerForwarder(ws)));
            }
          })
          .catch(() => {});
      }
    });
    ws.on('close', () => {
      eventClients.delete(ws);
      x11?.unregisterForwarder(ws);
    });
  });

  x11Wss.on('connection', (ws, _req, channelId) => {
    if (!x11 || !x11.attachChannel(channelId, ws)) {
      ws.close(4004, 'X11 channel not found');
    }
  });

  server.on('upgrade', async (req, socket, head) => {
    const clientIp = req.socket.remoteAddress || 'unknown';
    if (token && isRateLimited(clientIp)) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!isAuthorized(req, token)) {
      recordAuthFailure(clientIp);
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    clearAuthFailure(clientIp);

    let pathname = '';
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }

    if (pathname === '/ws/events') {
      eventsWss.handleUpgrade(req, socket, head, (ws) => {
        eventsWss.emit('connection', ws, req);
      });
      return;
    }

    const x11Match = pathname.match(/^\/ws\/x11\/([^/]+)$/);
    if (x11Match) {
      const channelId = decodeURIComponent(x11Match[1]);
      x11Wss.handleUpgrade(req, socket, head, (ws) => {
        x11Wss.emit('connection', ws, req, channelId);
      });
      return;
    }

    const match = pathname.match(/^\/ws\/term\/([^/]+)$/);
    if (match) {
      const sessionId = decodeURIComponent(match[1]);
      if (daemonClient && !hasSessionAnywhere(sessionId)) {
        try {
          await daemonClient.syncSessions();
        } catch {
          // Ignore
        }
      }
      if (!hasSessionAnywhere(sessionId)) {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      termWss.handleUpgrade(req, socket, head, (ws) => {
        termWss.emit('connection', ws, req, sessionId);
      });
      return;
    }

    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
  });

  const closeAll = ({ preserveTmux = true } = {}) => {
    clearInterval(processPollInterval);
    clearInterval(uploadCleanupInterval);
    if (daemonClient) {
      daemonClient.close();
    }
    if (preserveTmux) {
      manager.detachAll();
    } else {
      manager.killAll();
    }
    for (const ws of eventClients) {
      try {
        ws.close();
      } catch {
        // Ignore
      }
    }
    eventClients.clear();
    x11?.close();
    termWss.close();
    eventsWss.close();
    x11Wss.close();
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  };

  return { app, server, manager, closeAll, x11Forward: x11 };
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
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    console.log(`z-term — Termux-style WebUI terminal

Usage:
  node server.js [options]

Options:
  -p, --port <port>   Port to listen on (default: 7681 or $PORT)
  -H, --host <host>   Host to bind (default: 127.0.0.1 or $HOST)
      --cwd <dir>     Initial working directory for new sessions
      --token <tok>   Require bearer/query token for access (or $ZTERM_TOKEN)
  -h, --help          Show this help message`);
    process.exit(0);
  }

  const port = cli.port ?? Number.parseInt(process.env.PORT || '7681', 10);
  const host = cli.host || process.env.HOST || '127.0.0.1';
  const defaultCwd = cli.cwd || process.env.ZTERM_CWD;
  const token = cli.token || process.env.ZTERM_TOKEN || '';

  const hosts = host.split(',').map((h) => h.trim()).filter(Boolean);
  const { app, server, closeAll } = createAppServer({ defaultCwd, token, allowShutdownExit: true });
  const extraServers = [];

  server.listen(port, hosts[0], () => {
    const addr = server.address();
    const boundHost = addr.address === '::' ? 'localhost' : addr.address;
    console.log(`z-term listening at http://${boundHost}:${addr.port}`);
    if ((hosts.includes('0.0.0.0') || hosts.includes('::')) && !token) {
      console.warn('Warning: listening on all interfaces without --token / ZTERM_TOKEN.');
    }
  });

  for (const extraHost of hosts.slice(1)) {
    const extra = http.createServer(app);
    extra.on('upgrade', (req, socket, head) => {
      server.emit('upgrade', req, socket, head);
    });
    extra.listen(port, extraHost, () => {
      const addr = extra.address();
      console.log(`z-term listening at http://${addr.address}:${addr.port}`);
    });
    extraServers.push(extra);
  }

  const shutdown = async () => {
    for (const extra of extraServers) {
      extra.closeAllConnections?.();
      extra.close();
    }
    await closeAll();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
