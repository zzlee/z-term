import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startDaemon } from '../daemon.js';
import { DaemonClient } from '../src/daemon-client.js';
import { OscTitleParser, OscTitleTracker, sanitizeOscTitle } from '../src/osc-title.js';
import { snapshotPathFor } from '../src/session-snapshot.js';
import { displaySessionName, effectiveSessionName } from '../public/session-indicators.js';

const ESC = '\x1b';
const BEL = '\x07';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('parser extracts OSC 0 and OSC 2 titles with BEL and ST terminators', () => {
  const parser = new OscTitleParser();
  assert.deepEqual(parser.feed(`${ESC}]0;icon and title${BEL}plain`), ['icon and title']);
  assert.deepEqual(parser.feed(`${ESC}]2;[進行中] SC7F0 測試${ESC}\\done`), ['[進行中] SC7F0 測試']);
  assert.deepEqual(parser.feed(`a${ESC}]2;one${BEL}b${ESC}]0;two${BEL}c`), ['one', 'two']);
});

test('parser skips other OSC sequences and sanitizes titles', () => {
  const parser = new OscTitleParser();
  assert.deepEqual(parser.feed(`${ESC}]8;;https://example.com${ESC}\\link${ESC}]8;;${ESC}\\`), []);
  assert.deepEqual(parser.feed(`${ESC}]52;c;aGVsbG8=${BEL}`), []);
  assert.deepEqual(parser.feed(`${ESC}]2;  padded \x01title  ${BEL}`), ['padded title']);
  assert.equal(sanitizeOscTitle('x'.repeat(200)).length, 120);
  assert.deepEqual(parser.feed(`${ESC}]2;${BEL}`), []);
});

test('parser handles sequences split across chunks', () => {
  const parser = new OscTitleParser();
  assert.deepEqual(parser.feed(`output${ESC}`), []);
  assert.deepEqual(parser.feed(`]2;[進行中] split`), []);
  assert.deepEqual(parser.feed(` title${ESC}`), []);
  assert.deepEqual(parser.feed(`\\rest`), ['[進行中] split title']);
  // BEL split point inside payload
  assert.deepEqual(parser.feed(`${ESC}]2;abc`), []);
  assert.deepEqual(parser.feed(`def${BEL}`), ['abcdef']);
});

test('parser drops unbounded unterminated sequences', () => {
  const parser = new OscTitleParser();
  assert.deepEqual(parser.feed(`${ESC}]2;${'x'.repeat(2000)}`), []);
  assert.deepEqual(parser.feed(`${ESC}]2;after${BEL}`), ['after']);
});

test('tracker applies first title immediately and rate-limits spinner churn', () => {
  let now = 10000;
  const timers = [];
  const applied = [];
  const tracker = new OscTitleTracker((t) => applied.push(t), {
    debounceMs: 1000,
    now: () => now,
    setTimer: (fn, ms) => { const h = { fn, at: now + ms }; timers.push(h); return h; },
    clearTimer: (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); },
  });
  const advance = (ms) => {
    now += ms;
    for (const h of timers.filter((t) => t.at <= now)) {
      timers.splice(timers.indexOf(h), 1);
      h.fn();
    }
  };

  tracker.offer('⠋ working');
  assert.deepEqual(applied, ['⠋ working']);
  // Spinner frames within the window collapse to the latest, applied once.
  advance(100); tracker.offer('⠙ working');
  advance(100); tracker.offer('⠹ working');
  advance(100); tracker.offer('⠸ working');
  assert.deepEqual(applied, ['⠋ working']);
  advance(700);
  assert.deepEqual(applied, ['⠋ working', '⠸ working']);
  // Duplicate offers are ignored; a later change after the window is instant.
  tracker.offer('⠸ working');
  advance(1000);
  tracker.offer('[已完成] done');
  assert.deepEqual(applied, ['⠋ working', '⠸ working', '[已完成] done']);
  tracker.dispose();
});

test('tracker ignores offers after dispose (late PTY output after kill)', () => {
  const applied = [];
  const tracker = new OscTitleTracker((title) => applied.push(title));
  tracker.offer('before kill');
  tracker.dispose();
  tracker.offer('late title from dying process');
  assert.deepEqual(applied, ['before kill']);
});

test('display priority: human rename > OSC title > default name', () => {
  const base = { id: 's1', index: 1, name: 'Session 1', managed: false, alive: true };
  assert.equal(effectiveSessionName(base), 'Session 1');
  assert.equal(effectiveSessionName({ ...base, oscTitle: '[進行中] 任務' }), '[進行中] 任務');
  assert.equal(
    effectiveSessionName({ ...base, name: '我的終端', customName: true, oscTitle: '[進行中] 任務' }),
    '我的終端'
  );
  assert.equal(displaySessionName({ ...base, oscTitle: '[進行中] 任務' }), '[進行中] 任務');
  // Managed sessions: OSC title carries the task state glyph parsing.
  const managed = { ...base, managed: true, name: '[進行中] 派工名', oscTitle: '[待複核] OSC 名' };
  assert.equal(displaySessionName(managed), '[待複核] OSC 名');
});

test('daemon syncs OSC title, human rename locks it, snapshot keeps customName only', { timeout: 20000 }, async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'z-term-osc-test-'));
  const socketPath = path.join(tmpDir, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, defaultCwd: tmpDir });
  const client = new DaemonClient({ socketPath, autoSpawn: false, subscribe: false });
  const listOne = async (id) => (await client.request({ op: 'list' })).sessions.find((s) => s.id === id);
  const waitFor = async (id, predicate) => {
    for (let i = 0; i < 50; i++) {
      const s = await listOne(id);
      if (s && predicate(s)) return s;
      await sleep(100);
    }
    throw new Error('timed out waiting for session state');
  };
  try {
    const created = await client.request({ op: 'create', params: { cwd: tmpDir } });
    const id = created.session.id;
    assert.equal(created.session.oscTitle, null);
    assert.equal(created.session.customName, false);

    await sleep(300);
    client.writeSession(id, `printf '\\033]2;[進行中] OSC 整合測試\\007'\n`);
    const synced = await waitFor(id, (s) => s.oscTitle === '[進行中] OSC 整合測試');
    assert.equal(synced.customName, false);
    assert.equal(effectiveSessionName(synced), '[進行中] OSC 整合測試');

    // Human rename locks the title: OSC keeps updating in the background
    // but the effective display name stays the human-chosen one.
    const renamed = await client.renameSession(id, '人工命名');
    assert.equal(renamed.customName, true);
    await sleep(1100); // let the tracker window pass so the next title applies
    client.writeSession(id, `printf '\\033]2;[已完成] 不應覆蓋\\007'\n`);
    const after = await waitFor(id, (s) => s.oscTitle === '[已完成] 不應覆蓋');
    assert.equal(effectiveSessionName(after), '人工命名');

    // Snapshot persists customName, never oscTitle.
    const snap = await client.request({ op: 'snapshot', reason: 'test' });
    assert.equal(snap.ok, true);
    const saved = JSON.parse(readFileSync(snapshotPathFor(socketPath), 'utf8'));
    const entry = saved.sessions.find((s) => s.id === id);
    assert.equal(entry.customName, true);
    assert.equal('oscTitle' in entry, false);
  } finally {
    client.close();
    await daemon.closeDaemon();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
