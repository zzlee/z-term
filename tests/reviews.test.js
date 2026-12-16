import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decideReview, isPendingReview, listReviewDecisions } from '../src/reviews.js';

const pending = {
  id: 'review-session',
  name: '[待複核] ZT-42 · codex/bill',
  managed: true,
  taskId: 'ZT-42',
  requestId: 'worker-launch',
  alive: false,
};

test('review validates session ownership, pending title, result and optional feedback', () => {
  const decision = { result: 'accepted' };
  assert.equal(decideReview('', null, decision).code, 'SESSION_NOT_FOUND');
  assert.equal(decideReview('', { ...pending, managed: false }, decision).code, 'SESSION_CONTROLLED');
  assert.equal(decideReview('', { ...pending, name: 'Worker [待複核]' }, decision).code, 'REVIEW_NOT_PENDING');
  assert.equal(decideReview('', pending, { result: 'other' }).code, 'INVALID_REVIEW');
  assert.equal(decideReview('', pending, { ...decision, feedback: 42 }).code, 'INVALID_REVIEW');
  assert.equal(decideReview('', pending, { ...decision, feedback: '🙂'.repeat(1001) }).code, 'INVALID_REVIEW');
});

test('persists a single immutable decision and retrieves it over stdio without a daemon', (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'zterm-review-test-'));
  const socketPath = path.join(tmpDir, 'daemon.sock');
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  assert.equal(isPendingReview(pending), true);
  assert.deepEqual(listReviewDecisions(socketPath), []);

  const body = { result: 'needs_changes', feedback: '  補上測試 🙂  ' };
  const saved = decideReview(socketPath, pending, body);
  assert.equal(saved.reused, false);
  assert.equal(saved.conflict, false);
  assert.equal(saved.review.feedback, '補上測試 🙂');
  assert.equal(saved.review.sessionName, pending.name);
  assert.equal(saved.review.sessionId, pending.id);
  assert.equal(saved.review.taskId, pending.taskId);
  assert.equal(saved.review.requestId, pending.requestId);
  assert.ok(Number.isFinite(Date.parse(saved.review.decidedAt)));
  assert.equal(statSync(`${socketPath}.reviews`).mode & 0o777, 0o700);
  assert.equal(statSync(path.join(`${socketPath}.reviews`, `${pending.id}.json`)).mode & 0o777, 0o600);
  assert.equal(isPendingReview({ ...pending, review: saved.review }), false);
  // A retry without in-memory state still finds the same record on disk.
  assert.deepEqual(decideReview(socketPath, pending, body), { ...saved, reused: true });
  for (const conflict of [{ result: 'accepted' }, { ...body, feedback: 'different' }]) {
    assert.deepEqual(decideReview(socketPath, pending, conflict), { ...saved, reused: true, conflict: true });
  }

  const queries = [{}, { sessionId: pending.id, taskId: pending.taskId }, { taskId: 'other' }];
  const messages = [
    { id: 0, method: 'initialize', params: {
      protocolVersion: '2025-11-25', capabilities: {},
      clientInfo: { name: 'review-offline-test', version: '1.0.0' },
    } },
    { method: 'notifications/initialized' },
    ...queries.map((args, index) => ({
      id: index + 1, method: 'tools/call', params: { name: 'list_review_decisions', arguments: args },
    })),
  ];
  const inputPath = path.join(tmpDir, 'input.ndjson');
  const outputPath = path.join(tmpDir, 'output.ndjson');
  writeFileSync(inputPath, messages.map((msg) => JSON.stringify({ jsonrpc: '2.0', ...msg })).join('\n') + '\n');
  const stdin = openSync(inputPath, 'r');
  const stdout = openSync(outputPath, 'w');
  try {
    const proc = spawnSync(process.execPath, [fileURLToPath(new URL('../src/mcp.js', import.meta.url))], {
      env: { ...process.env, ZTERM_DAEMON_SOCK: socketPath },
      stdio: [stdin, stdout, 'inherit'],
      timeout: 5000,
    });
    assert.ifError(proc.error);
    assert.equal(proc.status, 0);
  } finally {
    closeSync(stdin);
    closeSync(stdout);
  }
  const responses = readFileSync(outputPath, 'utf8').trim().split('\n').map(JSON.parse);
  const decisions = queries.map((_, index) => responses.find(({ id }) => id === index + 1)?.result?.structuredContent?.decisions);
  assert.deepEqual(decisions, [[saved.review], [saved.review], []]);
});

test('a storage failure leaves the session pending and permits a later decision', (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'zterm-review-failure-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const socketPath = path.join(tmpDir, 'daemon.sock');
  writeFileSync(`${socketPath}.reviews`, 'blocks directory creation');
  assert.throws(() => decideReview(socketPath, pending, { result: 'accepted' }));
  assert.equal(isPendingReview(pending), true);
  rmSync(`${socketPath}.reviews`);
  const { review } = decideReview(socketPath, pending, { result: 'accepted' });
  assert.equal(review.result, 'accepted');
  assert.equal(review.feedback, null);
});
