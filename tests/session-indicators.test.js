import test from 'node:test';
import assert from 'node:assert/strict';
import { getTranslator } from '../public/i18n.js';
import {
  TASK_STATES,
  getSessionOwner,
  parseManagedTaskState,
  describeSessionIndicators,
  displaySessionName,
} from '../public/session-indicators.js';

function makeSession(overrides = {}) {
  return {
    id: 's1',
    index: 1,
    name: 'Session 1',
    managed: false,
    alive: true,
    tmux: false,
    processTitle: 'bash',
    cols: 80,
    rows: 24,
    exitCode: 0,
    ...overrides,
  };
}

test('owner classification depends solely on session.managed', () => {
  assert.equal(getSessionOwner(makeSession({ managed: false })), 'personal');
  assert.equal(getSessionOwner(makeSession({ managed: undefined })), 'personal');
  assert.equal(getSessionOwner(makeSession({ managed: true })), 'managed');
  assert.equal(
    getSessionOwner(makeSession({ managed: false, name: '[進行中] fake managed' })),
    'personal'
  );
});

test('recognizes exact leading bracket statuses on managed sessions with unique symbols and colors', () => {
  const keys = new Set();
  const symbols = new Set();
  const colors = new Set();
  const zh = getTranslator('zh-TW');
  const en = getTranslator('en');

  for (const state of TASK_STATES) {
    keys.add(state.key);
    symbols.add(state.symbol);
    colors.add(state.color);

    assert.equal(parseManagedTaskState(`[${state.status}] Worker task`, true), state);
    assert.equal(parseManagedTaskState(`[${state.status}]`, true), state);
    assert.equal(parseManagedTaskState(`[${state.status}]compact`, true), state);

    const session = makeSession({ managed: true, name: `[${state.status}] Worker task` });
    const zhInfo = describeSessionIndicators(session, zh);
    const enInfo = describeSessionIndicators(session, en);

    assert.equal(zhInfo.owner, 'managed');
    assert.equal(zhInfo.taskState, state);
    assert.ok(zhInfo.taskTooltip.includes(state.status));
    assert.ok(zhInfo.rowTooltip.includes(`[1] [${state.status}] Worker task`));
    assert.ok(zhInfo.rowTooltip.includes(state.status));

    assert.equal(enInfo.owner, 'managed');
    assert.equal(enInfo.taskState, state);
    assert.ok(enInfo.taskTooltip.includes(state.status));
    assert.ok(enInfo.rowTooltip.includes(state.status));
  }

  assert.equal(keys.size, TASK_STATES.length);
  assert.equal(symbols.size, TASK_STATES.length);
  assert.equal(colors.size, TASK_STATES.length);
});

test('review decisions localize the displayed title and badge while preserving the worker suffix', () => {
  const zh = getTranslator('zh-TW');
  const en = getTranslator('en');
  const session = makeSession({ managed: true, name: '[待複核] ZT-42 · codex/bill' });
  for (const [result, key, zhLabel, enLabel] of [
    ['accepted', 'accepted', '已驗收', 'Accepted'],
    ['needs_changes', 'needsChanges', '需要調整', 'Needs Changes'],
  ]) {
    session.review = { result };
    assert.equal(describeSessionIndicators(session, en).taskState.key, key);
    assert.equal(displaySessionName(session, zh), `[${zhLabel}] ZT-42 · codex/bill`);
    assert.equal(displaySessionName(session, en), `[${enLabel}] ZT-42 · codex/bill`);
  }
  assert.equal(session.name, '[待複核] ZT-42 · codex/bill');
  assert.equal(displaySessionName({ ...session, managed: false }, en), session.name);
});

test('unknown prefixes, non-leading brackets, inner whitespace, and plain names produce no task state', () => {
  const zh = getTranslator('zh-TW');
  const en = getTranslator('en');

  for (const name of [
    '[未知] Worker',
    'Worker [進行中]',
    ' [進行中] Worker',
    '[進行中 ] Worker',
    '[ 進行中] Worker',
    '進行中 Worker',
    '【進行中】 Worker',
    'Worker without status',
  ]) {
    assert.equal(parseManagedTaskState(name, true), null, `expected null for ${JSON.stringify(name)}`);
    const aliveInfo = describeSessionIndicators(
      makeSession({ managed: true, name, alive: true, tmux: true, processTitle: 'claude' }),
      en
    );
    assert.equal(aliveInfo.owner, 'managed');
    assert.equal(aliveInfo.taskState, null);
    assert.equal(aliveInfo.metaText, 'z-tasks · tmux · claude · 80x24');

    const exitedInfo = describeSessionIndicators(
      makeSession({ managed: true, name, alive: false, exitCode: 130 }),
      zh
    );
    assert.equal(exitedInfo.metaText, 'z-tasks · 已結束 (130)');
  }
});

test('personal title resembling a task status stays personal with normal PTY alive/exited info', () => {
  const zh = getTranslator('zh-TW');
  const en = getTranslator('en');

  const alivePersonal = makeSession({
    managed: false,
    name: '[進行中] my shell',
    alive: true,
    processTitle: 'zsh',
    cols: 120,
    rows: 40,
  });
  const zhInfo = describeSessionIndicators(alivePersonal, zh);
  assert.equal(zhInfo.owner, 'personal');
  assert.equal(zhInfo.taskState, null);
  assert.equal(zhInfo.ownerLabel, '個人工作階段');
  assert.equal(zhInfo.metaText, 'zsh · 120x40');
  assert.ok(!zhInfo.rowTooltip.includes('任務狀態'));

  const exitedPersonal = makeSession({
    managed: false,
    name: '[中斷] old shell',
    alive: false,
    exitCode: 2,
  });
  const enInfo = describeSessionIndicators(exitedPersonal, en);
  assert.equal(enInfo.owner, 'personal');
  assert.equal(enInfo.taskState, null);
  assert.equal(enInfo.ownerLabel, 'Personal session');
  assert.equal(enInfo.metaText, 'exited (2)');
});
