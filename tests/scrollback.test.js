import test from 'node:test';
import assert from 'node:assert/strict';
import { ScrollbackBuffer } from '../src/scrollback.js';

test('scrollback checkpoints follow a mode sequence split across the eviction boundary', () => {
  const limit = 20;
  const scrollback = new ScrollbackBuffer(limit);
  scrollback.append('\x1b[?1003h' + 'x'.repeat(limit - 1));
  assert.equal(scrollback.prefix, '\x1b[?1003');
  assert.ok(scrollback.snapshot().startsWith('h'));

  scrollback.append('x');
  assert.equal(scrollback.prefix, '\x1b[?1003h');
  assert.equal(scrollback.snapshot(), 'x'.repeat(limit));

  scrollback.append('\x1b[?1003l' + 'x'.repeat(limit));
  assert.equal(scrollback.prefix, '');
});

test('scrollback mode checkpoints apply only commands that have already been evicted', () => {
  const limit = 20;
  const scrollback = new ScrollbackBuffer(limit);
  scrollback.append('\x1b[?1049;1000;1006h' + 'x'.repeat(limit));
  scrollback.append('\x1b[?1049;1000;1006l');
  assert.equal(scrollback.prefix, '\x1b[?1049;1000;1006h');
  assert.ok(scrollback.snapshot().endsWith('\x1b[?1049;1000;1006l'));

  scrollback.append('x'.repeat(limit));
  assert.equal(scrollback.prefix, '');
});

test('scrollback preserves UTF-16 offsets through growth, wrap and oversized writes', () => {
  const limit = 10001;
  const scrollback = new ScrollbackBuffer(limit);
  const chunks = ['', '初', 'x'.repeat(4500), '😀é'.repeat(1700), 'z'.repeat(402), '\ud83d', '\ude00',
    '語🎉'.repeat(4500), ...Array.from({ length: 40 }, (_, i) => `${i}彩色🚀`.repeat(83))];
  let expected = '';
  for (const chunk of chunks) {
    expected += chunk;
    const overflow = Math.max(0, expected.length - limit);
    assert.equal(scrollback.append(chunk), overflow);
    expected = expected.slice(overflow);
    assert.equal(scrollback.length, expected.length);
    assert.equal(scrollback.snapshot(), expected);
  }
});

test('resuming from the ring reads only the missing UTF-16 range across its wrap point', () => {
  const scrollback = new ScrollbackBuffer(10);
  scrollback.append('abcdefghij');
  scrollback.append('😀xy');
  assert.deepEqual(scrollback.replaySince(14, 8), {
    seq: 14, scrollbackStartSeq: 8, scrollback: 'ij😀xy',
  });
  assert.deepEqual(scrollback.replaySince(14, 14), {
    seq: 14, scrollbackStartSeq: 14, scrollback: '',
  });
  assert.equal(scrollback.replaySince(14, 15).scrollback, 'efghij😀xy');
});

test('eviction can finish an ANSI sequence split at the internal wrap point', () => {
  const scrollback = new ScrollbackBuffer(10);
  scrollback.append('x'.repeat(8));
  scrollback.append('\x1b[?1049h');
  assert.equal(scrollback.snapshot(), 'xx\x1b[?1049h');
  assert.equal(scrollback.append('y'.repeat(10)), 10);
  assert.equal(scrollback.prefix, '\x1b[?1049h');
});
