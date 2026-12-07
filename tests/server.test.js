import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { cleanupOldUploads, createAppServer } from '../server.js';

async function startTestServer(options = {}) {
  const ctx = createAppServer({ daemon: false, tmux: false, ...options });
  await new Promise((resolve) => ctx.server.listen(0, '127.0.0.1', resolve));
  const { port } = ctx.server.address();
  return {
    ...ctx,
    baseUrl: `http://127.0.0.1:${port}`,
    wsBaseUrl: `ws://127.0.0.1:${port}`,
  };
}

function waitForMessage(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);

    function onMsg(raw) {
      let parsed;
      try {
        parsed = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (predicate(parsed)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(parsed);
      }
    }

    ws.on('message', onMsg);
  });
}

test('REST session lifecycle and PTY WebSocket I/O + scrollback replay', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.closeAll());

  // 1. Health check
  const healthRes = await fetch(`${srv.baseUrl}/api/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.sessions, 0);

  // 2. Create failsafe session (/bin/sh)
  const createRes = await fetch(`${srv.baseUrl}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ failsafe: true, cols: 80, rows: 24, name: 'Test Shell' }),
  });
  assert.equal(createRes.status, 201);
  const { session } = await createRes.json();
  assert.equal(session.name, 'Test Shell');
  assert.equal(session.alive, true);

  // 3. Connect WS to PTY and run a command
  const ws = new WebSocket(`${srv.wsBaseUrl}/ws/term/${session.id}`);
  const initMsg = await waitForMessage(ws, (m) => m.type === 'init');
  assert.equal(initMsg.session.id, session.id);

  let outputBuffer = '';
  const seenPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Missing echo output. Got: ${outputBuffer}`)), 4000);
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'output') {
        outputBuffer += msg.data;
        if (outputBuffer.includes('ZTERM_PTY_WORKS')) {
          clearTimeout(timer);
          resolve();
        }
      }
    });
  });

  ws.send(JSON.stringify({ type: 'input', data: 'echo ZTERM_PTY_WORKS\r' }));
  await seenPromise;

  // 4. Resize PTY
  ws.send(JSON.stringify({ type: 'resize', cols: 100, rows: 30 }));
  await new Promise((r) => setTimeout(r, 100));
  const listRes = await fetch(`${srv.baseUrl}/api/sessions`);
  const listData = await listRes.json();
  assert.equal(listData.sessions[0].cols, 100);
  assert.equal(listData.sessions[0].rows, 30);

  ws.close();

  // 5. Reconnect and verify scrollback replay includes earlier command output
  const ws2 = new WebSocket(`${srv.wsBaseUrl}/ws/term/${session.id}`);
  const init2 = await waitForMessage(ws2, (m) => m.type === 'init');
  assert.ok(init2.scrollback.includes('ZTERM_PTY_WORKS'));
  ws2.close();

  // 6. Rename session
  const renameRes = await fetch(`${srv.baseUrl}/api/sessions/${session.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Renamed Shell' }),
  });
  assert.equal(renameRes.status, 200);
  const renamed = await renameRes.json();
  assert.equal(renamed.session.name, 'Renamed Shell');

  // 7. Delete session
  const delRes = await fetch(`${srv.baseUrl}/api/sessions/${session.id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);

  const afterList = await (await fetch(`${srv.baseUrl}/api/sessions`)).json();
  assert.equal(afterList.sessions.length, 0);
});

test('Token auth protects API and WebSocket endpoints', async (t) => {
  const srv = await startTestServer({ token: 'secret-token-123' });
  t.after(() => srv.closeAll());

  const unauthRes = await fetch(`${srv.baseUrl}/api/sessions`);
  assert.equal(unauthRes.status, 401);

  const authRes = await fetch(`${srv.baseUrl}/api/sessions`, {
    headers: { Authorization: 'Bearer secret-token-123' },
  });
  assert.equal(authRes.status, 200);

  // Unauthenticated WS upgrade should fail
  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`${srv.wsBaseUrl}/ws/events`);
        ws.on('open', resolve);
        ws.on('error', reject);
      })
  );

  // Authenticated WS upgrade succeeds
  const wsAuth = new WebSocket(`${srv.wsBaseUrl}/ws/events?token=secret-token-123`);
  const msg = await waitForMessage(wsAuth, (m) => m.type === 'sessions');
  assert.ok(Array.isArray(msg.sessions));
  wsAuth.close();
});

test('Interactive login shell preserves ANSI colors and TERM/COLORTERM', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.closeAll());

  const createRes = await fetch(`${srv.baseUrl}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ failsafe: false, cols: 80, rows: 24 }),
  });
  assert.equal(createRes.status, 201);
  const { session } = await createRes.json();

  const ws = new WebSocket(`${srv.wsBaseUrl}/ws/term/${session.id}`);
  await waitForMessage(ws, (m) => m.type === 'init');

  let out = '';
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Missing env/color output. Got: ${out}`)), 4000);
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'output') {
        out += msg.data;
        if (out.includes('xterm-256color|truecolor|') && out.includes('\x1b[')) {
          clearTimeout(timer);
          resolve();
        }
      }
    });
  });

  ws.send(JSON.stringify({
    type: 'input',
    data: 'printf "%s|%s|%s\\n" "$TERM" "$COLORTERM" "$LANG"; ls --color=always /\r',
  }));
  await done;
  ws.close();
});

test('Static frontend and vendor xterm assets are served', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.closeAll());

  for (const path of [
    '/',
    '/app.js',
    '/terminal-output.js',
    '/i18n.js',
    '/styles.css',
    '/themes.js',
    '/extra-keys.js',
    '/manifest.webmanifest',
    '/sw.js',
    '/icons/icon.svg',
    '/icons/icon-180.png',
    '/icons/icon-192.png',
    '/icons/icon-512.png',
    '/icons/icon-512-maskable.png',
    '/vendor/xterm/xterm.mjs',
    '/vendor/xterm/xterm.css',
    '/vendor/xterm/addon-fit.mjs',
    '/vendor/xterm/addon-search.mjs',
    '/vendor/xterm/addon-web-links.mjs',
    '/vendor/xterm/addon-unicode11.mjs',
    '/vendor/xterm/addon-webgl.mjs',
  ]) {
    const res = await fetch(`${srv.baseUrl}${path}`);
    assert.equal(res.status, 200, `Expected 200 for ${path}`);
  }
});

test('tmux-backed sessions survive server restart with same ID, name, and shell state', async (t) => {
  const prefix = `zterm-test-${Date.now()}-`;
  const srv1 = await startTestServer({ tmux: true, tmuxPrefix: prefix });
  t.after(async () => {
    await srv1.closeAll({ preserveTmux: false });
  });

  const createRes = await fetch(`${srv1.baseUrl}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Persistent Dev', cols: 80, rows: 24 }),
  });
  assert.equal(createRes.status, 201);
  const { session } = await createRes.json();
  assert.equal(session.tmux, true);
  assert.ok(session.id.startsWith(prefix));

  const ws1 = new WebSocket(`${srv1.wsBaseUrl}/ws/term/${session.id}`);
  await waitForMessage(ws1, (m) => m.type === 'init');

  let out1 = '';
  const ready1 = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout 1: ${out1}`)), 4000);
    ws1.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === 'output') {
        out1 += m.data;
        if (out1.includes('TMUX_READY')) {
          clearTimeout(timer);
          resolve();
        }
      }
    });
  });
  ws1.send(JSON.stringify({ type: 'input', data: 'export ZTERM_PERSIST=alive123; echo "TMUX_"READY\r' }));
  await ready1;
  ws1.close();

  // Rename before restart
  await fetch(`${srv1.baseUrl}/api/sessions/${session.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Renamed Persistent' }),
  });

  // Simulate server restart (preserveTmux: true)
  await srv1.closeAll({ preserveTmux: true });

  const srv2 = await startTestServer({ tmux: true, tmuxPrefix: prefix });
  t.after(async () => {
    await srv2.closeAll({ preserveTmux: false });
  });

  const listRes = await fetch(`${srv2.baseUrl}/api/sessions`);
  const listData = await listRes.json();
  const restored = listData.sessions.find((s) => s.id === session.id);
  assert.ok(restored, 'Expected tmux session to be restored on new server');
  assert.equal(restored.name, 'Renamed Persistent');
  assert.equal(restored.tmux, true);
  assert.equal(restored.alive, true);

  const ws2 = new WebSocket(`${srv2.wsBaseUrl}/ws/term/${session.id}`);
  await waitForMessage(ws2, (m) => m.type === 'init');

  let out2 = '';
  const ready2 = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout 2: ${out2}`)), 4000);
    ws2.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === 'output') {
        out2 += m.data;
        if (out2.includes('CHECK=alive123')) {
          clearTimeout(timer);
          resolve();
        }
      }
    });
  });
  ws2.send(JSON.stringify({ type: 'input', data: 'echo "CHECK="$ZTERM_PERSIST\r' }));
  await ready2;
  ws2.close();

  // Verify unwrapped text snapshot endpoint for mobile text selection view
  const textRes = await fetch(`${srv2.baseUrl}/api/sessions/${session.id}/text`);
  assert.equal(textRes.status, 200);
  const textData = await textRes.json();
  assert.equal(typeof textData.text, 'string');
  assert.ok(textData.text.includes('CHECK=alive123'));

  // Explicitly delete session
  const delRes = await fetch(`${srv2.baseUrl}/api/sessions/${session.id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
});

test('POST /api/upload stores binary images/media safely inside uploadDir', async (t) => {
  const uploadDir = mkdtempSync(path.join(os.tmpdir(), 'zterm-upload-test-'));
  const srv = await startTestServer({ uploadDir });
  t.after(async () => {
    await srv.closeAll();
    rmSync(uploadDir, { recursive: true, force: true });
  });

  const sampleBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
  const res = await fetch(`${srv.baseUrl}/api/upload`, {
    method: 'POST',
    headers: {
      'Content-Type': 'image/png',
      'X-Filename': encodeURIComponent('../../evil shot 1.png'),
    },
    body: sampleBytes,
  });
  assert.equal(res.status, 201);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.size, sampleBytes.length);
  assert.equal(data.mime, 'image/png');
  assert.ok(data.path.startsWith(uploadDir + path.sep));
  assert.ok(!data.path.includes('..'));
  assert.ok(data.filename.endsWith('.png'));
  assert.deepEqual(readFileSync(data.path), sampleBytes);

  // Non-image archive/document file keeps extension
  const zipBytes = Buffer.from('PK\x03\x04dummy-archive');
  const zipRes = await fetch(`${srv.baseUrl}/api/upload`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Filename': encodeURIComponent('build-logs.tar.gz'),
    },
    body: zipBytes,
  });
  assert.equal(zipRes.status, 201);
  const zipData = await zipRes.json();
  assert.ok(zipData.filename.endsWith('build-logs.tar.gz'));
  assert.deepEqual(readFileSync(zipData.path), zipBytes);

  // Non-image JSON file with application/json Content-Type must not be swallowed by JSON middleware
  const jsonBytes = Buffer.from('{"hello":"world","count":42}\n');
  const jsonRes = await fetch(`${srv.baseUrl}/api/upload`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Filename': 'config.json',
    },
    body: jsonBytes,
  });
  assert.equal(jsonRes.status, 201);
  const jsonData = await jsonRes.json();
  assert.equal(jsonData.mime, 'application/json');
  assert.ok(jsonData.filename.endsWith('config.json'));
  assert.deepEqual(readFileSync(jsonData.path), jsonBytes);

  // Empty upload rejected
  const emptyRes = await fetch(`${srv.baseUrl}/api/upload`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: Buffer.alloc(0),
  });
  assert.equal(emptyRes.status, 400);
});

test('cleanupOldUploads removes files older than 24 hours and preserves recent files', async (t) => {
  const uploadDir = mkdtempSync(path.join(os.tmpdir(), 'zterm-ttl-test-'));
  t.after(() => rmSync(uploadDir, { recursive: true, force: true }));

  const oldFile = path.join(uploadDir, 'old.png');
  const freshFile = path.join(uploadDir, 'fresh.png');
  writeFileSync(oldFile, 'old');
  writeFileSync(freshFile, 'fresh');

  const now = Date.now();
  const twentyFiveHoursAgo = new Date(now - 25 * 60 * 60 * 1000);
  const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000);
  utimesSync(oldFile, twentyFiveHoursAgo, twentyFiveHoursAgo);
  utimesSync(freshFile, twoHoursAgo, twoHoursAgo);

  const summary = cleanupOldUploads(uploadDir, 24 * 60 * 60 * 1000, now);
  assert.deepEqual(summary, { deleted: 1, kept: 1 });
  assert.equal(existsSync(oldFile), false);
  assert.equal(existsSync(freshFile), true);
});
