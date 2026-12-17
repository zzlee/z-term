import { randomUUID } from 'node:crypto';
import {
  closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';

export const HISTORY_VERSION = 1;
export const HISTORY_DEFAULT_LIMIT = 50;
export const HISTORY_MAX_LIMIT = 200;

const directoryFor = (socketPath) => `${socketPath}.history`;

function checkDirectory(directory) {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) {
    throw new Error(`Session history requires a private directory owned by this account: ${directory}`);
  }
}

function generationFiles(directory) {
  try {
    checkDirectory(directory);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  return readdirSync(directory).filter((file) => /^\d{12}\.json$/.test(file)).sort().reverse();
}

function readGeneration(directory, file) {
  const generation = JSON.parse(readFileSync(path.join(directory, file), 'utf8'));
  if (generation.schemaVersion !== HISTORY_VERSION || !Array.isArray(generation.events)) {
    throw new Error(`Unsupported session history generation: ${file}`);
  }
  return generation;
}

function syncDirectory(directory) {
  const fd = openSync(directory, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function saveGeneration(directory, file, generation) {
  const temporary = path.join(directory, `.${randomUUID()}.tmp`);
  const fd = openSync(temporary, 'wx', 0o600);
  let published = false;
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(generation)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path.join(directory, file));
    published = true;
    syncDirectory(directory);
  } finally {
    if (!published) unlinkSync(temporary);
  }
}

export function openSessionHistory(socketPath, instanceId) {
  const directory = directoryFor(socketPath);
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  const [previousFile] = generationFiles(directory);
  syncDirectory(path.dirname(directory));

  const startedAt = new Date().toISOString();
  const generation = { schemaVersion: HISTORY_VERSION, instanceId, startedAt, events: [] };
  if (previousFile) {
    const active = new Map();
    for (const event of readGeneration(directory, previousFile).events) {
      if (event.type === 'ended') active.delete(event.sessionId);
      else if (event.type === 'created' || event.type === 'restarted' || active.has(event.sessionId)) {
        active.set(event.sessionId, event);
      }
    }
    for (const event of active.values()) {
      generation.events.push({ ...event, type: 'ended', at: startedAt, reason: 'daemon_replaced' });
    }
  }
  const ordinal = previousFile ? Number(previousFile.slice(0, 12)) + 1 : 1;
  const file = `${String(ordinal).padStart(12, '0')}.json`;
  saveGeneration(directory, file, generation);

  return (events) => {
    if (events.length === 0) return;
    const next = { ...generation, events: generation.events.concat(events) };
    saveGeneration(directory, file, next);
    generation.events = next.events;
  };
}

export function sessionHistoryEvent(type, instanceId, session, details = {}) {
  const { id, index, name, cwd, taskId, requestId, dispatcher } = session;
  return {
    type, at: type === 'created' ? session.createdAt : new Date().toISOString(),
    instanceId, sessionId: id, index, name, cwd,
    taskId: taskId ?? null, requestId, dispatcher: dispatcher ?? null,
    ...details,
  };
}

export function listSessionHistory(socketPath, { sessionId, taskId, limit = HISTORY_DEFAULT_LIMIT } = {}, instanceId) {
  if (!Number.isInteger(limit) || limit < 1 || limit > HISTORY_MAX_LIMIT) throw new Error('Invalid history limit');
  const directory = directoryFor(socketPath);
  const events = [];
  const files = generationFiles(directory);
  if (instanceId && files.length === 0) throw new Error('Current daemon history generation is missing');
  for (const [index, file] of files.entries()) {
    const generation = readGeneration(directory, file);
    if (index === 0 && instanceId && generation.instanceId !== instanceId) {
      throw new Error('Current daemon history generation does not match');
    }
    for (let i = generation.events.length - 1; i >= 0; i--) {
      const event = generation.events[i];
      if ((sessionId && sessionId !== event.sessionId) || (taskId && taskId !== event.taskId)) continue;
      if (events.length === limit) return { events, hasMore: true };
      events.push(event);
    }
  }
  return { events, hasMore: false };
}
