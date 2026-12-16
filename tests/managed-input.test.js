import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';
import { DaemonClient } from '../src/daemon-client.js';
import { createAppServer } from '../server.js';

test('managed RPCs preserve dispatch order and bound outstanding writes', async () => {
  const client = new DaemonClient();
  const frames = [];
  client.sessionsCache.set('managed-id', { managed: true });
  client.socket = { writable: true, writableLength: 0, write: (line) => frames.push(JSON.parse(line)) };
  const writes = [client.writeManagedSession('managed-id', '\x1bOB')];
  client.resizeSession('managed-id', 91, 31);
  for (let i = 1; i < 128; i++) {
    writes.push(client.writeManagedSession('managed-id', '\x1bOB'));
  }
  assert.throws(() => client.writeManagedSession('managed-id', '\r'), /backed up/);
  assert.deepEqual(frames.slice(0, 3).map(({ op }) => op), ['managed.write', 'managed.resize', 'managed.write']);
  const inputs = frames.filter(({ op }) => op === 'managed.write');
  assert.equal(new Set(inputs.map(({ requestId }) => requestId)).size, 128);
  assert(inputs.every(({ requestId }) => /^[\da-f-]{36}$/.test(requestId)));
  // Acks can arrive in any order without affecting dispatch order or the limit.
  for (const { id } of inputs.reverse()) client._handleMessage({ id, ok: true, written: true });
  await Promise.all(writes);
  assert.throws(() => client.writeManagedSession('managed-id', '測'.repeat(350_000)), /1 MiB/);
  client.socket.writableLength = 1024 * 1024;
  assert.throws(() => client.writeManagedSession('managed-id', '\r'), /backed up/);
  client.socket.writableLength = 0;
  const rejection = client.writeManagedSession('managed-id', '\r');
  client._handleMessage({ id: frames.at(-1).id, ok: false, error: 'Session has exited' });
  await assert.rejects(rejection, /Session has exited/);
  assert.equal(client.pendingManagedWrites, 0);
  assert.equal(frames.length, 130);
  client.socket = null;
  assert.throws(() => client.writeManagedSession('managed-id', '\r'), /disconnected/);
});

test('existing and new managed PTYs accept WebSocket menu keys, paste, and resize', { timeout: 15000 }, async (t) => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'zterm-menu-'));
  const socketPath = path.join(cwd, 'daemon.sock');
  const { startDaemon } = await import(process.env.ZTERM_TEST_BASE_DAEMON || '../daemon.js');
  const daemon = await startDaemon({ socketPath, defaultCwd: cwd });
  const controller = new DaemonClient({ socketPath, autoSpawn: false, subscribe: false });
  const viewers = [];
  let server;
  t.after(async () => {
    for (const ws of viewers) ws.terminate();
    controller.close();
    await server?.closeAll({ preserveTmux: false });
    await daemon.closeDaemon();
    rmSync(cwd, { recursive: true, force: true });
  });

  const fixture = fileURLToPath(new URL('./fixtures/managed-menu.mjs', import.meta.url));
  const create = async (name) => (await controller.request({
    op: 'managed.create',
    params: { cwd, name, command: process.execPath, args: [fixture], requestId: name },
  })).session;

  const existing = await create('Existing menu');
  server = createAppServer({ daemon: true, daemonSocket: socketPath, autoSpawnDaemon: false,
    defaultCwd: cwd, uploadDir: cwd, token: 'menu-test', tmux: false });
  server.server.listen(0, '127.0.0.1');
  await once(server.server, 'listening');
  const base = `ws://127.0.0.1:${server.server.address().port}/ws/term`;
  const fresh = await create('New menu');

  function open(id, size, token = 'menu-test') {
    const ws = new WebSocket(`${base}/${id}?token=${token}`);
    viewers.push(ws);
    let output = '';
    const frames = [];
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw);
      frames.push(frame);
      output += frame.type === 'init' ? frame.scrollback : frame.type === 'output' ? frame.data : '';
    });
    const send = (data) => ws.send(JSON.stringify({
      type: 'input', data, requestId: 'client-chosen', sessionId: 'other-session', managed: false,
    }));
    // Send geometry before init to exercise the upgrade/attachment race.
    if (size) ws.on('open', () => ws.send(JSON.stringify({ type: 'resize', cols: size[0], rows: size[1] })));
    return {
      ws, send, frames,
      async waitFor(fragment) {
        for (let i = 0; i < 300 && !output.includes(fragment); i++) await sleep(20);
        assert(output.includes(fragment), JSON.stringify(output.slice(-1000)));
        return output;
      },
    };
  }

  const unauthorized = open(existing.id, null, 'wrong-token');
  await assert.rejects(once(unauthorized.ws, 'open'), /401/);

  for (const session of [existing, fresh]) {
    await assert.rejects(controller.request({ op: 'write', sessionId: session.id, data: 'blocked\r' }),
      { code: 'SESSION_CONTROLLED' });
    const view = open(session.id, [93, 30]);
    await view.waitFor('MENU READY');
    assert.equal(view.frames[0].session.pid, session.pid);
    assert.equal(view.frames[0].session.managed, true);
    const text = '貼上：hello\nsecond line';
    view.send('\x1bOB');
    view.send('\x1bOB');
    view.send('typed');
    view.send('\r');
    view.send('\x0c');
    view.send(`\x1b[200~${text}\x1b[201~`);
    const output = await view.waitFor('PASTED ' + JSON.stringify(text));
    assert.match(output, /SELECT three 93x30 typed\r\nCTRL-L\r\nPASTED /);

    const second = open(session.id, [101, 34]);
    await second.waitFor('SELECT three');
    // Two WS viewers plus the trusted RPC client write complete, independent frames.
    const rpc = controller.request({ op: 'managed.write', sessionId: session.id,
      requestId: 'client-chosen', data: 'rpc\r' });
    view.send('first\r');
    second.send('second\r');
    assert.equal((await rpc).written, true);
    for (const source of ['rpc', 'first', 'second']) await second.waitFor(` ${source}\r\n`);
    second.send('geometry\r');
    await second.waitFor('SELECT three 101x34 geometry');

    const closed = once(view.ws, 'close');
    view.send('x'.repeat(1024 * 1024 + 1));
    view.send('discarded\r');
    assert.equal((await closed)[0], 1013);
    assert.match(view.frames.find(({ type }) => type === 'inputError').message, /1 MiB/);
    second.send('after\r');
    const after = await second.waitFor('SELECT three 101x34 after');
    assert.doesNotMatch(after, /discarded|x{10}/);
  }
});
