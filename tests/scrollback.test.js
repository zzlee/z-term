import test from 'node:test';
import assert from 'node:assert/strict';
import { ScrollbackBuffer, stripAnsiWithMap } from '../src/scrollback.js';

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

test('replaySince with maxChars returns bounded tail, preserves mode prefix, and avoids splitting surrogate pairs', () => {
  const scrollback = new ScrollbackBuffer(64);
  scrollback.append('\x1b[?1049;1000;1006h');
  scrollback.append('abcdef😀ghij');
  const seq = scrollback.length; // 18 + 6 + 2 + 4 = 30
  // maxChars = 5 lands right on the low surrogate of '😀' (index 25 of 30 -> skip=25)
  const res = scrollback.replaySince(seq, undefined, 5);
  assert.equal(res.seq, seq);
  assert.equal(res.scrollback, 'ghij');
  assert.equal(res.scrollbackStartSeq, seq - res.scrollback.length);
  assert.equal(res.scrollbackPrefix, '\x1b[?1049;1000;1006h');

  const resFull = scrollback.replaySince(seq, undefined, 64);
  assert.equal(resFull.scrollback.length, seq);
  assert.equal(resFull.scrollbackStartSeq, 0);
});

test('stripAnsiWithMap strips ANSI, OSC, charset sequences and normalizes standalone CR', () => {
  const raw = '\x1b]0;win title\x07\x1b(Bhi \x1b[31mERR\x1b[0mOR!\r\nline1\rover\x1b]8;;https://ex\x1b\\link\x1b]8;;\x1b\\';
  const { plain, rawIndex } = stripAnsiWithMap(raw);
  assert.equal(plain, 'hi ERROR!\nline1\noverlink');
  assert.equal(rawIndex.length, plain.length);
  for (let i = 0; i < plain.length; i += 1) {
    const ch = raw[rawIndex[i]];
    assert.equal(plain[i], ch === '\r' ? '\n' : ch);
  }
});

test('search matches across ANSI escape sequences and maps seq back to replaySince', () => {
  const scrollback = new ScrollbackBuffer(512);
  const raw = 'pre \x1b]0;title\x07\x1b(B\x1b[31mERR\x1b[0mOR post\r\nend';
  scrollback.append(raw);
  const seq = scrollback.length;

  const res = scrollback.search(seq, 'ERROR', { contextChars: 4, caseSensitive: true });
  assert.equal(res.totalMatches, 1);
  assert.equal(res.truncated, false);
  const [m] = res.matches;
  assert.equal(m.match, 'ERROR');
  assert.equal(m.context, 'pre ERROR pos');
  assert.equal(m.matchOffset, 4);

  const fromMatch = scrollback.replaySince(seq, m.seq).scrollback;
  assert.ok(fromMatch.startsWith('ERR\x1b[0mOR'));
  assert.equal(m.endSeq, m.seq + 'ERR\x1b[0mOR'.length);

  const fromCtx = scrollback.replaySince(seq, m.contextSeq).scrollback;
  assert.ok(fromCtx.startsWith('pre '));
  assert.ok(fromCtx.includes('ERR\x1b[0mOR post'));
});

test('search strips orphaned CSI and OSC tails split across eviction boundary', () => {
  // Force mid-CSI eviction (total 30, limit 10 -> evicts 16 'a's + '\x1b[38')
  const csiBuf = new ScrollbackBuffer(10);
  const csiRaw = 'a'.repeat(16) + '\x1b[38;5;196mOK!';
  csiBuf.append(csiRaw);
  const seq1 = csiRaw.length;
  assert.ok(csiBuf.prefix.startsWith('\x1b['));
  const res1 = csiBuf.search(seq1, 'OK!');
  assert.equal(res1.totalMatches, 1);
  assert.equal(res1.matches[0].context, 'OK!');
  assert.equal(res1.matches[0].seq, seq1 - 'OK!'.length);
  assert.equal(csiBuf.replaySince(seq1, res1.matches[0].seq).scrollback, 'OK!');

  // Force mid-OSC eviction (total 27, limit 12 -> evicts 10 'b's + '\x1b]0;m')
  const oscBuf = new ScrollbackBuffer(12);
  const oscRaw = 'b'.repeat(10) + '\x1b]0;mytitle\x07FOUND';
  oscBuf.append(oscRaw);
  const seq2 = oscRaw.length;
  assert.equal(oscBuf.modes.controlString, 'osc');
  const res2 = oscBuf.search(seq2, 'FOUND');
  assert.equal(res2.totalMatches, 1);
  assert.equal(res2.matches[0].context, 'FOUND');
  assert.equal(res2.matches[0].seq, seq2 - 'FOUND'.length);
  assert.equal(oscBuf.replaySince(seq2, res2.matches[0].seq).scrollback, 'FOUND');
  assert.equal(oscBuf.search(seq2, 'mytitle').totalMatches, 0);
});

test('search handles empty buffer and no-match queries', () => {
  const empty = new ScrollbackBuffer(64);
  assert.deepEqual(empty.search(0, 'abc'), { matches: [], totalMatches: 0, truncated: false });

  empty.append('hello world');
  assert.deepEqual(empty.search(11, ''), { matches: [], totalMatches: 0, truncated: false });
  assert.deepEqual(empty.search(11, 'zzz'), { matches: [], totalMatches: 0, truncated: false });
});

test('search respects caseSensitive option and preserves original match text', () => {
  const scrollback = new ScrollbackBuffer(128);
  scrollback.append('Foo foo FOO');
  const ci = scrollback.search(scrollback.length, 'fOo');
  assert.equal(ci.totalMatches, 3);
  assert.deepEqual(ci.matches.map((m) => m.match), ['Foo', 'foo', 'FOO']);

  const cs = scrollback.search(scrollback.length, 'FOO', { caseSensitive: true });
  assert.equal(cs.totalMatches, 1);
  assert.equal(cs.matches[0].match, 'FOO');
  assert.equal(cs.matches[0].seq, 8);
});

test('search respects maxMatches without false truncation on exact match count', () => {
  const scrollback = new ScrollbackBuffer(128);
  scrollback.append('tok 1 tok 2 tok 3');

  const exact = scrollback.search(scrollback.length, 'tok', { maxMatches: 3, contextChars: 2 });
  assert.equal(exact.matches.length, 3);
  assert.equal(exact.totalMatches, 3);
  assert.equal(exact.truncated, false);

  const over = scrollback.search(scrollback.length, 'tok', { maxMatches: 2, contextChars: 2 });
  assert.equal(over.matches.length, 2);
  assert.equal(over.totalMatches, 3);
  assert.equal(over.truncated, true);
});

test('search respects maxTotalChars budget across matches and oversized single context', () => {
  const scrollback = new ScrollbackBuffer(256);
  scrollback.append('aaaaHITbbbb ccccHITdddd eeeeHITffff');

  const budgeted = scrollback.search(scrollback.length, 'HIT', { contextChars: 4, maxTotalChars: 20 });
  assert.equal(budgeted.totalMatches, 3);
  assert.equal(budgeted.matches.length, 1);
  assert.equal(budgeted.truncated, true);
  assert.ok(budgeted.matches.reduce((n, m) => n + m.context.length, 0) <= 20);

  const singleClip = scrollback.search(scrollback.length, 'HIT', { contextChars: 10, maxTotalChars: 7 });
  assert.equal(singleClip.matches.length, 1);
  assert.equal(singleClip.truncated, true);
  assert.ok(singleClip.matches[0].context.length <= 7);
  assert.ok(singleClip.matches[0].context.includes('HIT'));
});

test('search clamps context boundaries and avoids splitting surrogate pairs', () => {
  const scrollback = new ScrollbackBuffer(128);
  scrollback.append('😀MID😀');
  const seq = scrollback.length;

  const zero = scrollback.search(seq, 'MID', { contextChars: 0 });
  assert.equal(zero.matches[0].context, 'MID');
  assert.equal(zero.matches[0].contextSeq, zero.matches[0].seq);
  assert.equal(zero.matches[0].matchOffset, 0);

  // contextChars = 1 lands on the low surrogate before MID and high surrogate after MID.
  const one = scrollback.search(seq, 'MID', { contextChars: 1 });
  assert.equal(one.matches[0].context, 'MID');
  assert.equal(one.matches[0].matchOffset, 0);
  assert.equal(one.matches[0].contextSeq, 2);

  const two = scrollback.search(seq, 'MID', { contextChars: 2 });
  assert.equal(two.matches[0].context, '😀MID😀');
  assert.equal(two.matches[0].matchOffset, 2);
  assert.equal(two.matches[0].contextSeq, 0);
  assert.equal(scrollback.replaySince(seq, two.matches[0].contextSeq).scrollback, '😀MID😀');

  // Clamping at start/end of buffer.
  const edge = scrollback.search(seq, 'MID', { contextChars: 50 });
  assert.equal(edge.matches[0].context, '😀MID😀');
});
