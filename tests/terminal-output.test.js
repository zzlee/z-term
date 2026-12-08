import test from 'node:test';
import assert from 'node:assert/strict';
import xterm from '@xterm/xterm';
import {
  applyTerminalOutput,
  isTerminalQueryResponse,
  shouldSuppressTerminalInput,
} from '../public/terminal-output.js';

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

test('isTerminalQueryResponse matches query/focus replies and rejects user keystrokes', () => {
  for (const seq of [
    '\x1b[O',
    '\x1b[I',
    '\x1b[?1;2c',
    '\x1b[>0;276;0c',
    '\x1b[0n',
    '\x1b[1;1R',
    '\x1b[?2004;2$y',
    '\x1b]10;rgb:ffff/ffff/ffff\x1b\\',
    '\x1b]11;rgb:0000/0000/0000\x07',
    '\x1b]4;15;rgb:ffff/ffff/ffff\x1b\\',
    '\x1b[O\x1b[?1;2c',
  ]) {
    assert.equal(isTerminalQueryResponse(seq), true, `expected match for ${JSON.stringify(seq)}`);
  }

  for (const key of ['a', '\r', '\x03', '\x1b', '\x1b[A', '\x1b[5~', 'hello\r']) {
    assert.equal(isTerminalQueryResponse(key), false, `expected no match for ${JSON.stringify(key)}`);
  }
});

test('init replay suppresses parser query replies while live output afterward still replies', async (t) => {
  const term = new xterm.Terminal({ allowProposedApi: true });
  t.after(() => term.dispose());
  const rt = { term };
  const forwarded = [];
  term.onData((data) => {
    if (!shouldSuppressTerminalInput(rt, data)) {
      forwarded.push(data);
    }
  });

  // Historical queries inside init must not leak back to PTY stdin, while user input still passes.
  applyTerminalOutput(rt, {
    type: 'init',
    scrollback: '\x1b[c\x1b[>c\x1b[5n\x1b[6n\x1b[?2004$p',
    seq: 23,
    scrollbackStartSeq: 0,
  });
  assert.equal(shouldSuppressTerminalInput(rt, 'ls\r'), false);
  await flush(term);
  assert.equal(rt.replaying, 0);
  assert.deepEqual(forwarded, []);

  // Live queries emitted by a running program after replay finishes must pass through.
  applyTerminalOutput(rt, { type: 'output', data: '\x1b[c', seq: 26 });
  await flush(term);
  assert.deepEqual(forwarded, ['\x1b[?1;2c']);
});
