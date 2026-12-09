import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { startDaemon } from '../daemon.js';
import { createAppServer } from '../server.js';
import { buildPtyEnv } from '../src/pty-env.js';

function waitForMessage(ws, predicate, timeoutMs = 5000) {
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

function collectOutputUntil(ws, matchText, timeoutMs = 5000) {
  let acc = '';
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error(`Timed out waiting for output containing ${JSON.stringify(matchText)}; got ${JSON.stringify(acc.slice(-300))}`));
    }, timeoutMs);

    function onMsg(raw) {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === 'init' && msg.scrollback) {
        acc += msg.scrollback;
      } else if (msg.type === 'output' && msg.data) {
        acc += msg.data;
      }
      if (acc.includes(matchText)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(acc);
      }
    }

    ws.on('message', onMsg);
  });
}

async function startServerWithDaemon(socketPath) {
  const ctx = createAppServer({
    daemon: true,
    daemonSocket: socketPath,
    autoSpawnDaemon: false,
    tmux: false,
  });
  await new Promise((resolve) => ctx.server.listen(0, '127.0.0.1', resolve));
  const { port } = ctx.server.address();
  return {
    ...ctx,
    baseUrl: `http://127.0.0.1:${port}`,
    wsBaseUrl: `ws://127.0.0.1:${port}`,
  };
}

test('z-termd persists native PTY sessions, scrollback, and env across server restarts', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'z-term-daemon-test-'));
  const socketPath = path.join(tmpDir, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, defaultCwd: tmpDir });
  let srv1 = null;
  let srv2 = null;

  try {
    srv1 = await startServerWithDaemon(socketPath);

    const healthRes = await fetch(`${srv1.baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.daemonEnabled, true);

    const createRes = await fetch(`${srv1.baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'web-pty', failsafe: true }),
    });
    assert.equal(createRes.status, 201);
    const { session: created } = await createRes.json();
    assert.equal(created.tmux, false);
    assert.equal(created.name, 'web-pty');

    const ws1 = new WebSocket(`${srv1.wsBaseUrl}/ws/term/${created.id}`);
    const init1 = await waitForMessage(ws1, (m) => m.type === 'init');
    assert.equal(init1.session.id, created.id);
    assert.equal(typeof init1.seq, 'number');
    assert.equal(typeof init1.scrollbackStartSeq, 'number');

    const markerPromise = collectOutputUntil(ws1, 'BEFORE_RESTART_OK');
    ws1.send(JSON.stringify({
      type: 'input',
      data: 'export ZTERM_SURVIVE="still-alive-42"\nprintf "%s%s\\n" "BEFORE_RESTART" "_OK"\n',
    }));
    await markerPromise;

    const ws1Closed = new Promise((resolve) => ws1.once('close', resolve));
    // Simulate z-term.service restart while z-termd stays running
    await srv1.closeAll();
    srv1 = null;
    await ws1Closed;

    srv2 = await startServerWithDaemon(socketPath);
    const listRes = await fetch(`${srv2.baseUrl}/api/sessions`);
    assert.equal(listRes.status, 200);
    const listed = await listRes.json();
    assert.equal(listed.daemonEnabled, true);
    assert.equal(listed.sessions.length, 1);
    assert.equal(listed.sessions[0].id, created.id);
    assert.equal(listed.sessions[0].name, 'web-pty');
    assert.equal(listed.sessions[0].alive, true);
    assert.equal(listed.sessions[0].tmux, false);

    const ws2 = new WebSocket(`${srv2.wsBaseUrl}/ws/term/${created.id}`);
    const init2 = await waitForMessage(ws2, (m) => m.type === 'init');
    assert.ok(init2.scrollback.includes('BEFORE_RESTART_OK'));
    assert.equal(init2.seq - init2.scrollbackStartSeq, init2.scrollback.length);

    const afterPromise = collectOutputUntil(ws2, 'AFTER:still-alive-42');
    ws2.send(JSON.stringify({
      type: 'input',
      data: 'echo "AFTER:$ZTERM_SURVIVE"\n',
    }));
    await afterPromise;
    ws2.close();

    const renameRes = await fetch(`${srv2.baseUrl}/api/sessions/${created.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'web-pty-renamed' }),
    });
    assert.equal(renameRes.status, 200);
    const { session: renamed } = await renameRes.json();
    assert.equal(renamed.name, 'web-pty-renamed');

    const delRes = await fetch(`${srv2.baseUrl}/api/sessions/${created.id}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);

    const listAfterDel = await (await fetch(`${srv2.baseUrl}/api/sessions`)).json();
    assert.equal(listAfterDel.sessions.length, 0);
  } finally {
    if (srv1) await srv1.closeAll();
    if (srv2) await srv2.closeAll();
    await daemon.closeDaemon();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('z-termd retains TUI input modes and monotonic seq across scrollback wrap', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'z-term-daemon-wrap-'));
  const socketPath = path.join(tmpDir, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, defaultCwd: tmpDir });
  let srv = null;

  try {
    srv = await startServerWithDaemon(socketPath);
    const createRes = await fetch(`${srv.baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'wrap-test', failsafe: true }),
    });
    const { session: created } = await createRes.json();

    const ws1 = new WebSocket(`${srv.wsBaseUrl}/ws/term/${created.id}`);
    await waitForMessage(ws1, (m) => m.type === 'init');

    const donePromise = collectOutputUntil(ws1, 'WRAP_DONE_999', 10000);
    // Generate > 600KB of output rapidly to exceed the 512KB ring buffer
    ws1.send(JSON.stringify({
      type: 'input',
      data: `${JSON.stringify(process.execPath)} -e 'process.stdout.write("\\x1b[?1049;1003;1006h"); for (let i = 0; i < 9500; i++) console.log(i + ":" + "0123456789abcdef".repeat(4)); console.log("WRAP_" + "DONE_999");'\n`,
    }));
    await donePromise;
    ws1.close();

    const ws2 = new WebSocket(`${srv.wsBaseUrl}/ws/term/${created.id}`);
    const init2 = await waitForMessage(ws2, (m) => m.type === 'init');
    assert.ok(init2.scrollbackStartSeq > 0, `expected scrollbackStartSeq > 0, got ${init2.scrollbackStartSeq}`);
    assert.equal(init2.scrollback.length, 512 * 1024);
    assert.equal(init2.seq - init2.scrollbackStartSeq, init2.scrollback.length);
    assert.ok(init2.scrollback.includes('WRAP_DONE_999'));
    assert.ok(!init2.scrollback.includes('\x1b[?1049;1003;1006h'));
    assert.equal(init2.scrollbackPrefix, '\x1b[?1049;1003;1006h');

    const since = init2.seq - 128;
    const resumed = new WebSocket(`${srv.wsBaseUrl}/ws/term/${created.id}?since=${since}`);
    const delta = await waitForMessage(resumed, (m) => m.type === 'init');
    assert.equal(delta.scrollbackStartSeq, since);
    assert.equal(delta.seq - since, delta.scrollback.length);
    assert.ok(delta.scrollback.startsWith(init2.scrollback.slice(-128)));
    assert.equal(delta.scrollbackPrefix, undefined);
    resumed.close();

    const expired = new WebSocket(`${srv.wsBaseUrl}/ws/term/${created.id}?since=0`);
    const full = await waitForMessage(expired, (m) => m.type === 'init');
    assert.equal(full.scrollback.length, 512 * 1024);
    assert.equal(full.scrollbackPrefix, init2.scrollbackPrefix);
    expired.close();

    const capped = new WebSocket(`${srv.wsBaseUrl}/ws/term/${created.id}?maxChars=1024`);
    const cappedInit = await waitForMessage(capped, (m) => m.type === 'init');
    assert.ok(cappedInit.scrollback.length <= 1024 && cappedInit.scrollback.length > 0);
    assert.equal(cappedInit.seq - cappedInit.scrollbackStartSeq, cappedInit.scrollback.length);
    assert.equal(cappedInit.scrollbackPrefix, init2.scrollbackPrefix);
    assert.ok(cappedInit.scrollback.includes('WRAP_DONE_999'));
    capped.close();

    const snapWs = new WebSocket(`${srv.wsBaseUrl}/ws/term/${created.id}?snapshot=1&scrollbackLines=50`);
    const snapInit = await waitForMessage(snapWs, (m) => m.type === 'init');
    assert.equal(snapInit.snapshot, true);
    assert.equal(snapInit.seq, snapInit.scrollbackStartSeq);
    assert.ok(snapInit.scrollback.length > 0 && snapInit.scrollback.length < 32 * 1024);
    assert.ok(snapInit.scrollback.includes('WRAP_DONE_999'));
    assert.ok(snapInit.scrollback.includes('\x1b[?1049h'));
    assert.ok(snapInit.scrollback.includes('\x1b[?1003h'));
    assert.ok(snapInit.scrollback.includes('\x1b[?1006h'));
    snapWs.close();

    const snapSince = snapInit.seq - 64;
    const snapDeltaWs = new WebSocket(`${srv.wsBaseUrl}/ws/term/${created.id}?since=${snapSince}&snapshot=1`);
    const snapDelta = await waitForMessage(snapDeltaWs, (m) => m.type === 'init');
    assert.equal(snapDelta.snapshot, false);
    assert.equal(snapDelta.scrollbackStartSeq, snapSince);
    assert.equal(snapDelta.scrollback.length, snapDelta.seq - snapSince);
    snapDeltaWs.close();

    const snapExpiredWs = new WebSocket(`${srv.wsBaseUrl}/ws/term/${created.id}?since=0&snapshot=1`);
    const snapExpired = await waitForMessage(snapExpiredWs, (m) => m.type === 'init');
    assert.equal(snapExpired.snapshot, true);
    assert.ok(snapExpired.scrollback.includes('WRAP_DONE_999'));
    snapExpiredWs.close();
    ws2.close();
  } finally {
    if (srv) await srv.closeAll();
    await daemon.closeDaemon();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('z-termd auto-closes on clean exit 0 and restarts in place after non-zero exit', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'z-term-daemon-exit-'));
  const socketPath = path.join(tmpDir, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, defaultCwd: tmpDir });
  let srv = null;

  try {
    srv = await startServerWithDaemon(socketPath);

    // 1. Session exiting cleanly (exit 0) should auto-close and leave list empty
    const res1 = await fetch(`${srv.baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'clean-exit', failsafe: true }),
    });
    const { session: s1 } = await res1.json();
    const ws1 = new WebSocket(`${srv.wsBaseUrl}/ws/term/${s1.id}`);
    await waitForMessage(ws1, (m) => m.type === 'init');
    const exit0Promise = waitForMessage(ws1, (m) => m.type === 'exit');
    ws1.send(JSON.stringify({ type: 'input', data: 'exit 0\n' }));
    const exit0 = await exit0Promise;
    assert.equal(exit0.exitCode, 0);
    assert.equal(exit0.autoClosed, true);
    ws1.close();

    const listAfter0 = await (await fetch(`${srv.baseUrl}/api/sessions`)).json();
    assert.equal(listAfter0.sessions.length, 0);

    // 2. Session exiting non-zero (exit 7) stays visible and can be restarted in place
    const res2 = await fetch(`${srv.baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'crash-exit', failsafe: true }),
    });
    const { session: s2 } = await res2.json();
    const ws2 = new WebSocket(`${srv.wsBaseUrl}/ws/term/${s2.id}`);
    await waitForMessage(ws2, (m) => m.type === 'init');
    const exit7Promise = waitForMessage(ws2, (m) => m.type === 'exit');
    ws2.send(JSON.stringify({ type: 'input', data: 'exit 7\n' }));
    const exit7 = await exit7Promise;
    assert.equal(exit7.exitCode, 7);
    assert.equal(exit7.autoClosed, false);

    const listAfter7 = await (await fetch(`${srv.baseUrl}/api/sessions`)).json();
    assert.equal(listAfter7.sessions.length, 1);
    assert.equal(listAfter7.sessions[0].alive, false);
    assert.equal(listAfter7.sessions[0].exitCode, 7);

    const restartRes = await fetch(`${srv.baseUrl}/api/sessions/${s2.id}/restart`, {
      method: 'POST',
    });
    assert.equal(restartRes.status, 200);
    const { session: restarted } = await restartRes.json();
    assert.equal(restarted.id, s2.id);
    assert.equal(restarted.name, 'crash-exit');
    assert.equal(restarted.alive, true);
    assert.equal(restarted.exitCode, null);

    const afterRestartOut = collectOutputUntil(ws2, 'RESTARTED_OK');
    ws2.send(JSON.stringify({ type: 'input', data: 'printf "%s%s\\n" "RESTARTED" "_OK"\n' }));
    await afterRestartOut;
    ws2.close();
  } finally {
    if (srv) await srv.closeAll();
    await daemon.closeDaemon();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildPtyEnv strips systemd, z-term secrets, and node runner pollution', () => {
  const baseEnv = {
    HOME: '/home/tester',
    USER: 'tester',
    PATH: '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    XDG_RUNTIME_DIR: '/run/user/1000',
    SSH_AUTH_SOCK: '/run/user/1000/ssh.sock',
    JOURNAL_STREAM: '10:1234',
    INVOCATION_ID: 'abc123',
    MANAGERPID: '999',
    SYSTEMD_EXEC_PID: '1001',
    MEMORY_PRESSURE_WATCH: '/sys/fs/cgroup/pressure',
    MEMORY_PRESSURE_WRITE: 'base64',
    RUNTIME_DIRECTORY: '/run/user/1000/z-termd',
    ZTERM_TOKEN: 'super-secret-token',
    ZTERM_DAEMON_SOCK: '/run/user/1000/z-termd/daemon.sock',
    ZTERM_PORT: '7681',
    NODE_ENV: 'production',
    npm_lifecycle_event: 'test',
  };

  const cleaned = buildPtyEnv('sess-42', baseEnv);
  assert.equal(cleaned.HOME, '/home/tester');
  assert.equal(cleaned.USER, 'tester');
  assert.equal(cleaned.PATH, '/usr/bin:/bin');
  assert.equal(cleaned.LANG, 'C.UTF-8');
  assert.equal(cleaned.XDG_RUNTIME_DIR, '/run/user/1000');
  assert.equal(cleaned.SSH_AUTH_SOCK, '/run/user/1000/ssh.sock');
  assert.equal(cleaned.TERM, 'xterm-256color');
  assert.equal(cleaned.COLORTERM, 'truecolor');
  assert.equal(cleaned.ZTERM_SESSION, 'sess-42');

  for (const key of [
    'JOURNAL_STREAM',
    'INVOCATION_ID',
    'MANAGERPID',
    'SYSTEMD_EXEC_PID',
    'MEMORY_PRESSURE_WATCH',
    'MEMORY_PRESSURE_WRITE',
    'RUNTIME_DIRECTORY',
    'ZTERM_TOKEN',
    'ZTERM_DAEMON_SOCK',
    'ZTERM_PORT',
    'NODE_ENV',
    'npm_lifecycle_event',
  ]) {
    assert.equal(Object.hasOwn(cleaned, key), false, `expected ${key} to be stripped`);
  }
  assert.equal(baseEnv.ZTERM_TOKEN, 'super-secret-token');
});
