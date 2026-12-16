import { randomUUID } from 'node:crypto';
import {
  closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync,
  readdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';

const directoryFor = (socketPath) => `${socketPath}.reviews`;
const RESULTS = ['accepted', 'needs_changes'];

export function isPendingReview(session) {
  return session.managed && !session.review && session.name.startsWith('[待複核]');
}

function syncDirectory(directory) {
  const fd = openSync(directory, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function saveReview(socketPath, review) {
  const directory = directoryFor(socketPath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = path.join(directory, `${review.sessionId}.json`);
  const temporary = path.join(directory, `.${randomUUID()}.tmp`);
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(review)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      // Publish a complete record atomically and never replace an existing decision.
      linkSync(temporary, target);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      review = JSON.parse(readFileSync(target, 'utf8'));
    }
    syncDirectory(directory);
    syncDirectory(path.dirname(directory));
    return review;
  } finally {
    unlinkSync(temporary);
  }
}

export function decideReview(socketPath, session, { result, feedback }) {
  if (!session) return { code: 'SESSION_NOT_FOUND', error: 'Session not found' };
  if (!session.managed) return { code: 'SESSION_CONTROLLED', error: 'Review requires a managed session' };
  if (!RESULTS.includes(result) || (feedback !== undefined && typeof feedback !== 'string')) {
    return { code: 'INVALID_REVIEW', error: 'Invalid review result or feedback' };
  }
  const note = feedback?.trim() || null;
  if (note && [...note].length > 1000) {
    return { code: 'INVALID_REVIEW', error: 'Feedback exceeds 1000 characters' };
  }
  if (!session.review && !isPendingReview(session)) {
    return { code: 'REVIEW_NOT_PENDING', error: 'Session is not pending review' };
  }
  const candidate = {
    id: randomUUID(),
    result,
    decidedAt: new Date().toISOString(),
    sessionId: session.id,
    taskId: session.taskId ?? null,
    requestId: session.requestId ?? null,
    sessionName: session.name,
    feedback: note,
  };
  const review = session.review ?? saveReview(socketPath, candidate);
  const reused = review.id !== candidate.id;
  const conflict = review.result !== result || review.feedback !== note;
  return { review, reused, conflict };
}

export function listReviewDecisions(socketPath, { sessionId, taskId } = {}) {
  const directory = directoryFor(socketPath);
  let files;
  try {
    files = readdirSync(directory);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  return files.filter((name) => name.endsWith('.json'))
    .map((name) => JSON.parse(readFileSync(path.join(directory, name), 'utf8')))
    .filter((review) => (!sessionId || review.sessionId === sessionId) && (!taskId || review.taskId === taskId))
    .sort((a, b) => a.decidedAt.localeCompare(b.decidedAt) || a.id.localeCompare(b.id));
}
