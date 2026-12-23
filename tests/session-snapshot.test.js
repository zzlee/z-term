import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startDaemon } from '../daemon.js';
import { DaemonClient } from '../src/daemon-client.js';
import { snapshotPathFor } from '../src/session-snapshot.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('snapshot on shutdown and restore relaunches managed and personal sessions', { timeout: 20000 }, async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'z-term-snapshot-test-'));
  const socketPath = path.join(tmpDir, 'daemon.sock');
  let daemon = await startDaemon({ socketPath, defaultCwd: tmpDir });
  let client = new DaemonClient({ socketPath, autoSpawn: false, subscribe: false });
  try {
    const managed = await client.request({
      op: 'managed.create',
      params: {
        requestId: 'req-snapshot-1',
        cwd: tmpDir,
        name: '[進行中] 快照測試 · codex/bill',
        taskId: 'snapshot-task',
        command: '/bin/sh',
        args: ['-c', 'echo SNAPSHOT-MARKER-$MY_FLAG; sleep 30'],
        env: { MY_FLAG: 'restored-env' },
      },
    });
    const personal = await client.request({ op: 'create', params: { name: '個人終端', cwd: tmpDir } });
    const exited = await client.request({
      op: 'managed.create',
      params: {
        requestId: 'req-snapshot-2', cwd: tmpDir, name: '[待複核] 已結束',
        command: '/bin/sh', args: ['-c', 'exit 3'],
      },
    });
    await sleep(600);

    const snap = await client.request({ op: 'snapshot', reason: 'test' });
    assert.equal(snap.ok, true);
    assert.equal(snap.count, 3);
    assert.equal(statSync(snapshotPathFor(socketPath)).mode & 0o777, 0o600);

    // Simulate machine shutdown: daemon closes (auto-snapshot) and restarts empty.
    client.close();
    await daemon.closeDaemon();
    daemon = await startDaemon({ socketPath, defaultCwd: tmpDir });
    client = new DaemonClient({ socketPath, autoSpawn: false, subscribe: false });
    assert.deepEqual((await client.request({ op: 'list' })).sessions, []);

    const restore = await client.request({ op: 'restore' });
    assert.equal(restore.ok, true);
    assert.deepEqual(restore.errors, []);
    assert.equal(restore.restored.length, 3);

    const sessions = (await client.request({ op: 'list' })).sessions;
    const byId = new Map(sessions.map((s) => [s.id, s]));
    const restoredManaged = byId.get(managed.session.id);
    assert.ok(restoredManaged, 'managed session keeps its id');
    assert.equal(restoredManaged.name, '[進行中] 快照測試 · codex/bill');
    assert.equal(restoredManaged.taskId, 'snapshot-task');
    assert.equal(restoredManaged.alive, true);
    assert.ok(byId.get(personal.session.id)?.alive, 'personal session relaunched');
    const restoredExited = byId.get(exited.session.id);
    assert.equal(restoredExited.alive, false, 'exited session returns as placeholder');
    assert.equal(restoredExited.exitCode, 3);

    // Relaunched command ran again with its saved env, and the old output tail is kept.
    await sleep(600);
    const read = await client.request({ op: 'managed.read', sessionId: managed.session.id });
    assert.match(read.text, /Restored from snapshot/);
    assert.match(read.text, /SNAPSHOT-MARKER-restored-env/);

    // Restoring again is a no-op for sessions already present.
    const again = await client.request({ op: 'restore' });
    assert.deepEqual(again.restored, []);
    assert.equal(again.skipped.length, 3);
  } finally {
    client.close();
    await daemon.closeDaemon();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('shutdown op snapshots then closes the daemon', { timeout: 20000 }, async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'z-term-shutdown-test-'));
  const socketPath = path.join(tmpDir, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, defaultCwd: tmpDir });
  const client = new DaemonClient({ socketPath, autoSpawn: false, subscribe: false });
  try {
    await client.request({ op: 'create', params: { name: 'shutdown-test', cwd: tmpDir } });
    const res = await client.request({ op: 'shutdown' });
    assert.equal(res.ok, true);
    assert.equal(res.count, 1);
    await sleep(400);
    await assert.rejects(client.request({ op: 'ping' }));
    const { loadSessionSnapshot } = await import('../src/session-snapshot.js');
    const snapshot = loadSessionSnapshot(socketPath);
    assert.equal(snapshot.sessions.length, 1);
    assert.equal(snapshot.sessions[0].name, 'shutdown-test');
  } finally {
    client.close();
    await daemon.closeDaemon().catch(() => {});
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('fresh daemon shutdown does not wipe a previous snapshot', { timeout: 20000 }, async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'z-term-fresh-daemon-test-'));
  const socketPath = path.join(tmpDir, 'daemon.sock');
  const { loadSessionSnapshot, saveSessionSnapshot } = await import('../src/session-snapshot.js');
  saveSessionSnapshot(socketPath, {
    schemaVersion: 1, savedAt: new Date().toISOString(), instanceId: 'prior',
    reason: 'daemon_shutdown', nextIndex: 65,
    sessions: [{ backend: 'z-termd', id: 'd59-prior', index: 59, name: 'prior', managed: true, cwd: tmpDir, alive: true }],
  });
  // Simulate an update restart: a fresh daemon starts and stops before restore.
  const daemon = await startDaemon({ socketPath, defaultCwd: tmpDir });
  await daemon.closeDaemon();
  const snapshot = loadSessionSnapshot(socketPath);
  assert.equal(snapshot.sessions.length, 1);
  assert.equal(snapshot.sessions[0].id, 'd59-prior');
  assert.equal(snapshot.nextIndex, 65);
  rmSync(tmpDir, { recursive: true, force: true });
});

test('human can kill an exited managed session but not a live one', { timeout: 20000 }, async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'z-term-managed-kill-test-'));
  const socketPath = path.join(tmpDir, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, defaultCwd: tmpDir });
  const client = new DaemonClient({ socketPath, autoSpawn: false, subscribe: false });
  try {
    const exited = await client.request({
      op: 'managed.create',
      params: { requestId: 'req-kill-1', cwd: tmpDir, name: 'exited', command: '/bin/sh', args: ['-c', 'exit 0'] },
    });
    const live = await client.request({
      op: 'managed.create',
      params: { requestId: 'req-kill-2', cwd: tmpDir, name: 'live', command: '/bin/sh', args: ['-c', 'sleep 30'] },
    });
    await sleep(600);
    await assert.rejects(client.request({ op: 'kill', sessionId: live.session.id }),
      (err) => err.code === 'SESSION_CONTROLLED');
    const removed = await client.request({ op: 'kill', sessionId: exited.session.id });
    assert.equal(removed.ok, true);
    const sessions = (await client.request({ op: 'list' })).sessions;
    assert.deepEqual(sessions.map((s) => s.id), [live.session.id]);
  } finally {
    client.close();
    await daemon.closeDaemon().catch(() => {});
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
