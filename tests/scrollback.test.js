import test from 'node:test';
import assert from 'node:assert/strict';
import { appendScrollback, scrollbackPrefix } from '../src/scrollback.js';

test('scrollback checkpoints follow a mode sequence split across the eviction boundary', () => {
  const session = { scrollback: '' };
  const limit = 20;
  appendScrollback(session, '\x1b[?1003h' + 'x'.repeat(limit - 1), limit);
  assert.equal(scrollbackPrefix(session), '\x1b[?1003');
  assert.ok(session.scrollback.startsWith('h'));

  appendScrollback(session, 'x', limit);
  assert.equal(scrollbackPrefix(session), '\x1b[?1003h');
  assert.equal(session.scrollback, 'x'.repeat(limit));

  appendScrollback(session, '\x1b[?1003l' + 'x'.repeat(limit), limit);
  assert.equal(scrollbackPrefix(session), '');
});

test('scrollback mode checkpoints apply only commands that have already been evicted', () => {
  const session = { scrollback: '' };
  const limit = 20;
  appendScrollback(session, '\x1b[?1049;1000;1006h' + 'x'.repeat(limit), limit);
  appendScrollback(session, '\x1b[?1049;1000;1006l', limit);
  assert.equal(scrollbackPrefix(session), '\x1b[?1049;1000;1006h');
  assert.ok(session.scrollback.endsWith('\x1b[?1049;1000;1006l'));

  appendScrollback(session, 'x'.repeat(limit), limit);
  assert.equal(scrollbackPrefix(session), '');
});
