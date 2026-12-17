import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { dispatcherGroupKey, groupSessions, isGroupCollapsed, UNGROUPED } from '../public/session-groups.js';

const sessions = JSON.parse(readFileSync(new URL('./fixtures/session-groups.json', import.meta.url), 'utf8'));

test('groups by agent and conversation and keeps personal sessions at the top', () => {
  const { personal, groups } = groupSessions(sessions);
  assert.deepEqual(personal.map((s) => s.id), ['personal']);
  assert.deepEqual(groups.map((g) => g.key), ['agy:conversation-1', 'codex:conversation-1', 'codex:conversation-2', UNGROUPED]);
  assert.deepEqual(groups.map((g) => g.sessions.map((s) => s.id)), [
    ['other-agent'], ['review', 'reviewed', 'resumed'], ['different'], ['legacy'],
  ]);
  assert.deepEqual(groups.map((g) => [g.review, g.waiting]), [[0, 0], [1, 0], [0, 1], [0, 1]]);
  assert.equal(groups[1].label, 'Latest label');
  assert.equal(sessions[0].id, 'resumed');
});

test('collapsed state follows the group and preserves explicit preferences through storage', () => {
  const prefs = JSON.parse(JSON.stringify({ [UNGROUPED]: false, 'codex:conversation-1': true }));
  assert.equal(isGroupCollapsed({}, UNGROUPED), true);
  assert.equal(isGroupCollapsed(prefs, UNGROUPED), false);
  assert.equal(isGroupCollapsed(prefs, dispatcherGroupKey(sessions[0])), true);
  assert.equal(isGroupCollapsed(prefs, dispatcherGroupKey(sessions[4])), false);
});
