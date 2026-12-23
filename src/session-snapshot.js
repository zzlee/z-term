import { randomUUID } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';

export const SNAPSHOT_VERSION = 1;

export function snapshotPathFor(socketPath) {
  return `${socketPath}.snapshot.json`;
}

function syncDirectory(directory) {
  const fd = openSync(directory, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Persist a session snapshot atomically (tmp file + fsync + rename), owner-only.
 * The snapshot may contain launch arguments and environment values, so it is
 * always written with mode 0600.
 */
export function saveSessionSnapshot(socketPath, snapshot) {
  const target = snapshotPathFor(socketPath);
  // nextIndex must never regress, even if a fresh daemon saves first.
  try {
    const existing = loadSessionSnapshot(socketPath);
    if (existing?.nextIndex > (snapshot.nextIndex ?? 0)) {
      snapshot = { ...snapshot, nextIndex: existing.nextIndex };
    }
  } catch { /* unreadable existing snapshot: overwrite it */ }
  const directory = path.dirname(target);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.${randomUUID()}.tmp`);
  const fd = openSync(temporary, 'wx', 0o600);
  let published = false;
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(snapshot, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, target);
    published = true;
    syncDirectory(directory);
  } finally {
    if (!published) unlinkSync(temporary);
  }
  return target;
}

export function loadSessionSnapshot(socketPath) {
  const target = snapshotPathFor(socketPath);
  if (!existsSync(target)) return null;
  const snapshot = JSON.parse(readFileSync(target, 'utf8'));
  if (snapshot.schemaVersion !== SNAPSHOT_VERSION || !Array.isArray(snapshot.sessions)) {
    throw new Error(`Unsupported session snapshot: ${target}`);
  }
  return snapshot;
}
