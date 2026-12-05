import test from 'node:test';
import assert from 'node:assert/strict';
import { applyModifiersToInput } from '../public/extra-keys.js';

test('applyModifiersToInput handles CTRL and ALT sticky combinations', () => {
  assert.equal(applyModifiersToInput('c', { ctrl: false, alt: false }), 'c');
  assert.equal(applyModifiersToInput('c', { ctrl: true, alt: false }), '\x03');
  assert.equal(applyModifiersToInput('C', { ctrl: true, alt: false }), '\x03');
  assert.equal(applyModifiersToInput('l', { ctrl: true, alt: false }), '\x0c');
  assert.equal(applyModifiersToInput('d', { ctrl: true, alt: false }), '\x04');
  assert.equal(applyModifiersToInput('z', { ctrl: true, alt: false }), '\x1a');
  assert.equal(applyModifiersToInput('x', { ctrl: false, alt: true }), '\x1bx');
  assert.equal(applyModifiersToInput('a', { ctrl: true, alt: true }), '\x1b\x01');
  // Existing ESC sequences should not be double-prefixed by ALT
  assert.equal(applyModifiersToInput('\x1b[A', { ctrl: false, alt: true }), '\x1b[A');
});
