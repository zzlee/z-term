import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { DaemonClient } from './daemon-client.js';
import { dispatcherSchema } from './dispatcher.js';
import { listReviewDecisions } from './reviews.js';
import { HISTORY_VERSION, HISTORY_MAX_LIMIT, listSessionHistory } from './session-history.js';
import { SEARCH_MAX_CONTEXT_CHARS, SEARCH_MAX_MATCHES, SEARCH_MAX_QUERY_CHARS } from './scrollback.js';

const daemon = new DaemonClient({ autoSpawn: false, subscribe: false });
const server = new McpServer({ name: 'z-term', version: '1.0.0' });
const sessionId = z.string().min(1).max(128);
const taskId = z.string().min(1).max(128);
const requestId = z.string().min(1).max(128);
const title = z.string().trim().min(1).max(48);
const cols = z.number().int().min(2).max(500);
const rows = z.number().int().min(1).max(200);

function register(name, description, inputSchema, request) {
  server.registerTool(name, { description, inputSchema }, async (input) => {
    try {
      await daemon.ensureConnected();
      const capability = await daemon.request({ op: 'ping' });
      if (capability.managedSessions !== 1) {
        throw new Error('This z-termd daemon needs an upgrade and restart before it can manage z-tasks sessions');
      }
      const { op, ...options } = request(input);
      if (op === 'create' && options.params.dispatcher && capability.sessionDispatcher !== 1) {
        throw new Error('This z-termd daemon needs an upgrade and restart before it can accept dispatcher metadata');
      }
      if (op === 'search' && capability.sessionSearch !== 1) {
        throw new Error('This z-termd daemon needs an upgrade and restart before it can search session scrollback');
      }
      const { id, ok, ...result } = await daemon.request({ ...options, op: `managed.${op}` });
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    } catch (err) {
      const message = err.code === 'ENOENT' || err.code === 'ECONNREFUSED'
        ? 'Unable to connect to z-termd. Start z-term with its native daemon enabled and check ZTERM_DAEMON_SOCK.'
        : err.message;
      return { content: [{ type: 'text', text: message }], isError: true };
    }
  });
}

register('list_sessions', 'List sessions controlled by z-tasks, including exited sessions retained for inspection.', {},
  () => ({ op: 'list' }));

server.registerTool('list_session_history', {
  description: 'Read managed session lifecycle history, newest first, even while z-termd is offline. Optionally filter by taskId or sessionId.',
  inputSchema: { sessionId: sessionId.optional(), taskId: taskId.optional(), limit: z.number().int().min(1).max(HISTORY_MAX_LIMIT).optional() },
}, async (filters) => {
  try {
    let capability;
    try {
      await daemon.ensureConnected();
      capability = await daemon.request({ op: 'ping' });
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ECONNREFUSED') throw err;
    }
    let result;
    if (capability?.sessionHistory === HISTORY_VERSION) {
      const { id, ok, ...history } = await daemon.request({ ...filters, op: 'managed.history' });
      result = history;
    } else {
      if (capability?.sessionHistory !== undefined) throw new Error('Unsupported daemon session history version');
      result = {
        schemaVersion: HISTORY_VERSION, daemonStatus: capability ? 'legacy' : 'offline', instanceId: null,
        ...listSessionHistory(daemon.socketPath, filters),
      };
    }
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
  } catch (err) {
    return { content: [{ type: 'text', text: `Unable to read session history: ${err.message}` }], isError: true };
  }
});

server.registerTool('list_review_decisions', {
  description: 'Read saved human review decisions, even while z-termd is offline. Reconcile using each decision id. Optionally filter by sessionId or taskId.',
  inputSchema: { sessionId: sessionId.optional(), taskId: taskId.optional() },
}, (filters) => {
  try {
    const result = { decisions: listReviewDecisions(daemon.socketPath, filters) };
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
  } catch (err) {
    return { content: [{ type: 'text', text: `Unable to read saved reviews: ${err.message}` }], isError: true };
  }
});

register('create_session', 'Start an interactive shell or launch an executable with argv in an absolute working directory. Retry with the same requestId and options to reuse the session.', {
  requestId,
  cwd: z.string().min(1).max(4096),
  name: title.optional(),
  taskId: taskId.optional(),
  dispatcher: dispatcherSchema.optional().describe('Dispatching conversation. Explicitly pass the manager’s CODEX_THREAD_ID (codex) or ANTIGRAVITY_CONVERSATION_ID (agy) as sessionId when available.'),
  command: z.string().min(1).max(4096).optional().describe('Executable name or path. Omit to open the default shell.'),
  args: z.array(z.string().max(32768)).max(64).optional(),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(8192)).optional()
    .describe('Extra environment variables for the session (e.g. CODEX_HOME). Stored in the owner-only session snapshot so restore can relaunch identically.'),
  cols: cols.optional(),
  rows: rows.optional(),
}, (params) => ({ op: 'create', params }));

register('read_session', 'Read recent rendered text, or pass since to read bounded ANSI output starting at that cursor. Use nextSeq to continue an ANSI read and check gap for expired history.', {
  sessionId,
  since: z.number().int().min(0).optional(),
  maxChars: z.number().int().min(1).max(32768).optional(),
}, (options) => ({ op: 'read', ...options }));

register('search_session', 'Search stripped scrollback text of a managed session for a keyword or substring. Returns bounded matches with surrounding context and seq cursors that can be passed to read_session since.', {
  sessionId,
  query: z.string().min(1).max(SEARCH_MAX_QUERY_CHARS),
  maxMatches: z.number().int().min(1).max(SEARCH_MAX_MATCHES).optional(),
  contextChars: z.number().int().min(0).max(SEARCH_MAX_CONTEXT_CHARS).optional(),
  caseSensitive: z.boolean().optional(),
}, (options) => ({ op: 'search', ...options }));

register('send_input', 'Write text or key sequences to a live PTY. Set submit to append Enter. A successful write does not indicate agent readiness or task completion. Retry ambiguous writes with the same requestId and input.', {
  sessionId,
  requestId,
  text: z.string().max(32768).default(''),
  submit: z.boolean().default(false),
}, ({ text, submit, ...options }) => ({ op: 'write', data: submit ? `${text}\r` : text, ...options }));

register('rename_session', 'Change the title shown by z-term clients.', { sessionId, name: title },
  (options) => ({ op: 'rename', ...options }));

register('resize_session', 'Set the PTY dimensions for a managed session.', { sessionId, cols, rows },
  (options) => ({ op: 'resize', ...options }));

register('restart_session', 'Stop the current managed process and restart the session with its original launch options.', { sessionId },
  (options) => ({ op: 'restart', ...options }));

register('close_session', 'Stop the managed process and remove its session and output from z-termd.', { sessionId },
  (options) => ({ op: 'kill', ...options }));

register('snapshot_sessions', 'Save a snapshot of every z-termd session (managed and personal): launch command/args/env, cwd, title/status, task metadata and output tail. Also saved automatically when z-termd shuts down.', {},
  () => ({ op: 'snapshot', reason: 'mcp' }));

register('restore_sessions', 'Relaunch sessions from the last saved snapshot (e.g. after a machine reboot). Sessions already present are skipped; exited sessions return as inspectable placeholders.', {},
  () => ({ op: 'restore' }));

const transport = new StdioServerTransport();
server.server.onclose = () => daemon.close();
process.stdin.once('end', () => {
  server.close().catch(() => daemon.close());
});
await server.connect(transport);
