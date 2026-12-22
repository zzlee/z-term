import { effectiveSessionName, parseManagedTaskState } from './session-indicators.js';

export const UNGROUPED = 'ungrouped';

export function dispatcherGroupKey(session) {
  if (!session?.managed) return null;
  const dispatcher = session.dispatcher;
  return dispatcher ? `${dispatcher.agent}:${dispatcher.sessionId}` : UNGROUPED;
}

export function isGroupCollapsed(preferences, key) {
  return preferences[key] ?? (key === UNGROUPED);
}

export function groupSessions(sessions) {
  const personal = [];
  const groups = new Map();
  for (const session of [...sessions].sort((a, b) => a.index - b.index)) {
    const key = dispatcherGroupKey(session);
    if (key === null) {
      personal.push(session);
      continue;
    }
    if (!groups.has(key)) {
      groups.set(key, { key, dispatcher: session.dispatcher, label: '', sessions: [], review: 0, waiting: 0 });
    }
    const group = groups.get(key);
    group.sessions.push(session);
    if (session.dispatcher?.label) group.label = session.dispatcher.label;
    const state = parseManagedTaskState(effectiveSessionName(session), true)?.key;
    if (state === 'review' && !session.review) group.review++;
    if (state === 'waiting') group.waiting++;
  }
  const ordered = [...groups.values()].sort((a, b) => {
    if (a.key === UNGROUPED) return 1;
    if (b.key === UNGROUPED) return -1;
    return b.sessions.at(-1).index - a.sessions.at(-1).index;
  });
  return { personal, groups: ordered };
}
