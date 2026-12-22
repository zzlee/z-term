export const TASK_STATES = Object.freeze([
  Object.freeze({ key: 'starting', status: '啟動中', symbol: '◔', color: '#22d3ee' }),
  Object.freeze({ key: 'running', status: '進行中', symbol: '▶', color: '#60a5fa' }),
  Object.freeze({ key: 'waiting', status: '等待操作', symbol: '!', color: '#fbbf24' }),
  Object.freeze({ key: 'review', status: '待複核', symbol: '◈', color: '#c084fc' }),
  Object.freeze({ key: 'accepted', status: '已驗收', symbol: '✓', color: '#4ade80' }),
  Object.freeze({ key: 'needsChanges', status: '需要調整', symbol: '↺', color: '#fb923c' }),
  Object.freeze({ key: 'interrupted', status: '中斷', symbol: '✕', color: '#f87171' }),
]);

export const TASK_STATE_BY_STATUS = Object.freeze(
  Object.fromEntries(TASK_STATES.map((state) => [state.status, state]))
);

const LEADING_TASK_STATUS_RE = /^\[([^\]]+)\]/;

export function getSessionOwner(session) {
  return Boolean(session?.managed) ? 'managed' : 'personal';
}

export function parseManagedTaskState(name, managed) {
  if (!managed || typeof name !== 'string') return null;
  const match = LEADING_TASK_STATUS_RE.exec(name);
  if (!match) return null;
  return Object.hasOwn(TASK_STATE_BY_STATUS, match[1]) ? TASK_STATE_BY_STATUS[match[1]] : null;
}

export function formatTaskStateLabel(taskState, tr) {
  if (!taskState) return '';
  const localized = tr?.taskStates?.[taskState.key] || taskState.status;
  return localized === taskState.status
    ? localized
    : `${localized} (${taskState.status})`;
}

export function effectiveSessionName(session) {
  if (!session) return '';
  if (!session.customName && typeof session.oscTitle === 'string' && session.oscTitle) {
    return session.oscTitle;
  }
  return session.name;
}

function sessionTaskState(session) {
  const state = parseManagedTaskState(effectiveSessionName(session), session?.managed);
  return state?.key === 'review' && session.review
    ? TASK_STATE_BY_STATUS[session.review.result === 'accepted' ? '已驗收' : '需要調整']
    : state;
}

export function displaySessionName(session, tr) {
  const name = effectiveSessionName(session);
  const displayed = sessionTaskState(session);
  if (displayed?.key !== 'accepted' && displayed?.key !== 'needsChanges') return name;
  const label = tr?.taskStates?.[displayed.key] || displayed.status;
  return name.replace(LEADING_TASK_STATUS_RE, () => `[${label}]`);
}

export function formatPtyMeta(session, tr) {
  if (session?.alive) {
    const prefix = session.tmux ? 'tmux · ' : '';
    const proc = session.processTitle || tr?.shellFallback || 'sh';
    return `${prefix}${proc} · ${session.cols}x${session.rows}`;
  }
  const exitedLabel = tr?.exited || 'exited';
  return `${exitedLabel} (${session?.exitCode ?? 0})`;
}

export function describeSessionIndicators(session, tr) {
  const owner = getSessionOwner(session);
  const ownerLabel = owner === 'managed'
    ? (tr?.ownerManaged || tr?.managedSession || 'Managed by z-tasks')
    : (tr?.ownerPersonal || 'Personal session');
  const taskState = sessionTaskState(session);
  const taskLabel = taskState ? formatTaskStateLabel(taskState, tr) : '';
  const taskTooltip = taskState
    ? (typeof tr?.taskStatusTooltip === 'function' ? tr.taskStatusTooltip(taskLabel) : taskLabel)
    : '';
  const ptyMeta = formatPtyMeta(session, tr);
  const metaText = owner === 'managed'
    ? `${tr?.ownerManagedShort || 'z-tasks'} · ${ptyMeta}`
    : ptyMeta;

  const tooltipLines = [
    `[${session?.index ?? ''}] ${session ? displaySessionName(session, tr) : ''}`.trim(),
    ownerLabel,
  ];
  if (taskTooltip) tooltipLines.push(taskTooltip);
  tooltipLines.push(ptyMeta);

  return {
    owner,
    ownerLabel,
    taskState,
    taskLabel,
    taskTooltip,
    ptyMeta,
    metaText,
    rowTooltip: tooltipLines.join('\n'),
  };
}
