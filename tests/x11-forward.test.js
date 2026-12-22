import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import WebSocket from 'ws';
import { createAppServer } from '../server.js';
import { startDaemon } from '../daemon.js';
import { DaemonClient } from '../src/daemon-client.js';
import { buildXauthorityEntry, writeXauthorityFile } from '../src/x11-forward.js';

// Use a high, pid-derived display number to avoid clashing with real displays.
const DISPLAY_START = 100 + (process.pid % 200);

function parseXauthority(buf) {
  let off = 0;
  const u16 = () => {
    const v = buf.readUInt16BE(off);
    off += 2;
    return v;
  };
  const field = () => {
    const len = u16();
    const v = buf.subarray(off, off + len);
    off += len;
    return v;
  };
  const family = u16();
  const address = field();
  const number = field().toString('ascii');
  const name = field().toString('ascii');
  const data = field();
  assert.equal(off, buf.length);
  return { family, address, number, name, data };
}

function xSetupPacket(cookie) {
  const name = Buffer.from('MIT-MAGIC-COOKIE-1', 'ascii');
  const pad = (b) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]);
  const header = Buffer.alloc(12);
  header[0] = 'l'.charCodeAt(0);
  header.writeUInt16LE(11, 2);
  header.writeUInt16LE(0, 4);
  header.writeUInt16LE(name.length, 6);
  header.writeUInt16LE(cookie.length, 8);
  return Buffer.concat([header, pad(name), pad(cookie)]);
}

function waitForJson(ws, predicate, timeoutMs = 4000) {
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

test('buildXauthorityEntry produces a FamilyWild MIT-MAGIC-COOKIE-1 entry', () => {
  const cookie = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
  const entry = parseXauthority(buildXauthorityEntry(10, cookie));
  assert.equal(entry.family, 0xffff);
  assert.equal(entry.number, '10');
  assert.equal(entry.name, 'MIT-MAGIC-COOKIE-1');
  assert.deepEqual(entry.data, cookie);

  const dir = mkdtempSync(path.join(os.tmpdir(), 'zterm-xauth-'));
  try {
    const file = path.join(dir, 'xauthority-x11');
    writeXauthorityFile(file, 10, cookie);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(parseXauthority(readFileSync(file)).data, cookie);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('X11 proxy relays through registered client; fails fast without one', async (t) => {
  const ctx = createAppServer({
    daemon: false,
    tmux: false,
    x11Forward: true,
    x11DisplayStart: DISPLAY_START,
  });
  t.after(() => ctx.closeAll());
  await new Promise((resolve) => ctx.server.listen(0, '127.0.0.1', resolve));
  const { port } = ctx.server.address();
  const display = await ctx.x11Forward.start();
  assert.match(display, /^localhost:\d+\.0$/);
  const proxyPort = 6000 + ctx.x11Forward.displayNumber;

  // No forwarder registered yet: connection is destroyed immediately.
  await new Promise((resolve, reject) => {
    const sock = net.createConnection(proxyPort, '127.0.0.1');
    const timer = setTimeout(() => reject(new Error('proxy did not fail fast')), 3000);
    sock.on('error', () => {});
    sock.on('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });

  // Register as the desktop client.
  const events = new WebSocket(`ws://127.0.0.1:${port}/ws/events`);
  t.after(() => events.close());
  await new Promise((resolve) => events.once('open', resolve));
  const registeredPromise = waitForJson(events, (m) => m.type === 'x11Registered');
  events.send(JSON.stringify({ type: 'x11Register' }));
  const registered = await registeredPromise;
  assert.equal(registered.display, display);
  assert.match(registered.cookie, /^[0-9a-f]{32}$/);

  const health = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json();
  assert.equal(health.x11Forward, true);
  assert.equal(health.x11ClientConnected, true);

  // Simulate a GUI app connecting to the proxy display.
  const openPromise = waitForJson(events, (m) => m.type === 'x11Open');
  const app = net.createConnection(proxyPort, '127.0.0.1');
  t.after(() => app.destroy());
  await new Promise((resolve) => app.once('connect', resolve));
  const setup = xSetupPacket(Buffer.from(registered.cookie, 'hex'));
  app.write(setup);
  const { id } = await openPromise;

  // Desktop client opens the channel and relays to its "local X server":
  // here we just echo a success byte back after checking the setup packet.
  const channel = new WebSocket(`ws://127.0.0.1:${port}/ws/x11/${id}`);
  t.after(() => channel.close());
  const received = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no setup packet on channel')), 3000);
    channel.once('message', (data) => {
      clearTimeout(timer);
      resolve(Buffer.from(data));
    });
  });
  assert.deepEqual(received, setup);

  const appReply = new Promise((resolve) => app.once('data', resolve));
  channel.send(Buffer.from([1, 0, 11, 0])); // X setup success prefix
  assert.deepEqual(Buffer.from(await appReply), Buffer.from([1, 0, 11, 0]));
});

test('daemon injects x11.env into new sessions; session env wins', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'zterm-x11-daemon-'));
  const socketPath = path.join(dir, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, defaultCwd: dir });
  const client = new DaemonClient({ socketPath, autoSpawn: false });
  t.after(async () => {
    client.close();
    await daemon.closeDaemon();
    rmSync(dir, { recursive: true, force: true });
  });
  await client.ensureConnected();

  const res = await client.request({
    op: 'x11.env',
    env: { DISPLAY: 'localhost:10.0', XAUTHORITY: '/tmp/xauthority-x11' },
  });
  assert.equal(res.ok, true);

  const session = await client.createSession({ name: 'x11-env', failsafe: true, cols: 80, rows: 24 });
  const output = await new Promise((resolve, reject) => {
    let acc = '';
    const timer = setTimeout(() => reject(new Error(`missing DISPLAY output: ${acc}`)), 5000);
    const ws = {
      readyState: 1,
      OPEN: 1,
      send(payload) {
        const msg = JSON.parse(payload);
        if (msg.type === 'output') acc += msg.data;
        if (msg.type === 'init' && msg.scrollback) acc += msg.scrollback;
        if (acc.includes('DISPLAY=localhost:10.0')) {
          clearTimeout(timer);
          resolve(acc);
        }
      },
    };
    client.attachClient(session.id, ws, {}).then(() => {
      client.writeSession(session.id, 'echo "DISPLAY=$DISPLAY XAUTH=$XAUTHORITY"\n');
    }, reject);
  });
  assert.match(output, /XAUTH=\/tmp\/xauthority-x11/);
  await client.killSession(session.id);
});
