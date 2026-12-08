import test from 'node:test';
import assert from 'node:assert/strict';
import xterm from '@xterm/xterm';
import { applyTerminalOutput } from '../public/terminal-output.js';

function flush(term) {
  return new Promise((resolve) => term.write('', resolve));
}

function currentLine(term) {
  const buf = term.buffer.active;
  return buf.getLine(buf.baseY + buf.cursorY).translateToString(true);
}

test('large replay yields between bounded writes without splitting ANSI or Unicode decoding', async (t) => {
  const term = new xterm.Terminal({ allowProposedApi: true, cols: 80, rows: 24 });
  t.after(() => term.dispose());
  const chunkSize = 16 * 1024;
  const writes = [];
  const write = term.write.bind(term);
  term.write = (text, callback) => {
    writes.push(text.length);
    write(text, callback);
  };

  // Put an escape and an emoji across distinct write boundaries.
  const scrollback = ('x'.repeat(chunkSize - 1) + '\x1b[?1h').padEnd(chunkSize * 2 - 1, 'y') + '😀';
  const rt = { term };
  applyTerminalOutput(rt, {
    type: 'init', scrollbackPrefix: '\x1b[?1049h', scrollback,
    scrollbackStartSeq: 500, seq: 500 + scrollback.length,
  });
  await flush(term);
  assert.equal(term.buffer.active.type, 'alternate');
  assert.equal(term.modes.applicationCursorKeysMode, true);
  assert.ok(currentLine(term).endsWith('😀'));
  assert.equal(writes.filter((length) => length === chunkSize).length, 2);
  assert.ok(writes.every((length) => length <= chunkSize));

  applyTerminalOutput(rt, { type: 'output', data: '\r\nLIVE', seq: rt.lastSeq + 6 });
  await flush(term);
  assert.equal(currentLine(term), 'LIVE');
});

test('reconnect replays only missing output and resets in order when history has wrapped', async (t) => {
  const term = new xterm.Terminal({ allowProposedApi: true });
  t.after(() => term.dispose());
  const rt = { term };
  applyTerminalOutput(rt, { type: 'init', scrollback: 'seen', seq: 4, scrollbackStartSeq: 0 });
  applyTerminalOutput(rt, { type: 'init', scrollback: '+missed', seq: 11, scrollbackStartSeq: 4 });
  applyTerminalOutput(rt, { type: 'init', scrollback: 'seen+missed', seq: 11, scrollbackStartSeq: 0 });
  await flush(term);
  assert.equal(currentLine(term), 'seen+missed');

  applyTerminalOutput(rt, { type: 'output', data: '\x1b[?1049hold', seq: 22 });
  applyTerminalOutput(rt, { type: 'init', scrollback: 'fresh', seq: 35, scrollbackStartSeq: 30 });
  applyTerminalOutput(rt, { type: 'output', data: '+live', seq: 40 });
  await flush(term);
  assert.equal(term.buffer.active.type, 'normal');
  assert.equal(currentLine(term), 'fresh+live');
  assert.equal(rt.lastSeq, 40);
});

test('snapshot init resets already-initialized terminal even when seq matches lastSeq', async (t) => {
  const term = new xterm.Terminal({ allowProposedApi: true });
  t.after(() => term.dispose());
  const rt = { term };
  applyTerminalOutput(rt, { type: 'init', scrollback: 'old-stuff', seq: 9, scrollbackStartSeq: 0 });
  applyTerminalOutput(rt, { type: 'init', snapshot: true, scrollback: 'snap-view', seq: 9, scrollbackStartSeq: 9 });
  applyTerminalOutput(rt, { type: 'output', data: '+tail', seq: 14 });
  await flush(term);
  assert.equal(currentLine(term), 'snap-view+tail');
  assert.equal(rt.lastSeq, 14);
});
