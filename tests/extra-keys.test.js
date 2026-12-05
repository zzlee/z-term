import test from 'node:test';
import assert from 'node:assert/strict';
import { applyModifiersToInput } from '../public/extra-keys.js';

test('applyModifiersToInput handles SHIFT, CTRL, and ALT sticky combinations', () => {
  assert.equal(applyModifiersToInput('c', { ctrl: false, alt: false }), 'c');
  assert.equal(applyModifiersToInput('c', { ctrl: true, alt: false }), '\x03');
  assert.equal(applyModifiersToInput('C', { ctrl: true, alt: false }), '\x03');
  assert.equal(applyModifiersToInput('l', { ctrl: true, alt: false }), '\x0c');
  assert.equal(applyModifiersToInput('d', { ctrl: true, alt: false }), '\x04');
  assert.equal(applyModifiersToInput('z', { ctrl: true, alt: false }), '\x1a');
  assert.equal(applyModifiersToInput('x', { ctrl: false, alt: true }), '\x1bx');
  assert.equal(applyModifiersToInput('a', { ctrl: true, alt: true }), '\x1b\x01');
  // Existing ESC sequences with ALT only should not be double-prefixed, while CSI arrows get modifier params
  assert.equal(applyModifiersToInput('\x1b[A', { shift: true }), '\x1b[1;2A');
  assert.equal(applyModifiersToInput('\x1b[D', { ctrl: true }), '\x1b[1;5D');
  assert.equal(applyModifiersToInput('\x1b[C', { shift: true, ctrl: true }), '\x1b[1;6C');
  assert.equal(applyModifiersToInput('\x1b[5~', { shift: true }), '\x1b[5;2~');
  assert.equal(applyModifiersToInput('\t', { shift: true }), '\x1b[Z');
  assert.equal(applyModifiersToInput('a', { shift: true }), 'A');
  assert.equal(applyModifiersToInput('/', { shift: true }), '?');
  assert.equal(applyModifiersToInput('-', { shift: true }), '_');
});
