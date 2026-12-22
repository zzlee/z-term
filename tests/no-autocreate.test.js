import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const webui = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const gui = readFileSync(
  new URL('../clients/rust-gui/src/app.rs', import.meta.url),
  'utf8',
);

test('WebUI never auto-creates a session when the list is empty', () => {
  assert.doesNotMatch(webui, /createSession\(\{[^}]*silent:\s*true/);
  assert.doesNotMatch(webui, /_creatingFallbackSession/);
  assert.match(webui, /updateEmptyState\(\)/);
});

test('Rust GUI never auto-creates a session on empty list or last removal', () => {
  const sessionsUpdated = gui.slice(
    gui.indexOf('BackendEvent::SessionsUpdated'),
    gui.indexOf('BackendEvent::SessionCreated'),
  );
  const sessionRemoved = gui.slice(
    gui.indexOf('BackendEvent::SessionRemoved'),
    gui.indexOf('BackendEvent::AuthRequired'),
  );
  assert.doesNotMatch(sessionsUpdated, /create_session/);
  assert.doesNotMatch(sessionRemoved, /create_session/);
  assert.match(gui, /no_sessions_hint/);
});
