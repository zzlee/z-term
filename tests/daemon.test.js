import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import WebSocket from 'ws';
import { startDaemon } from '../daemon.js';
import { createAppServer } from '../server.js';
import { DaemonClient } from '../src/daemon-client.js';
import { buildPtyEnv } from '../src/pty-env.js';

function waitForMessage(ws, predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);

    function onMsg(raw) {
      let parsed;
      try {
        parsed = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (predicate(parsed)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(parsed);
      }
    }

    ws.on('message', onMsg);
  });
}

function collectOutputUntil(ws, matchText, timeoutMs = 5000) {
  let acc = '';
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error(`Timed out waiting for output containing ${JSON.stringify(matchText)}; got ${JSON.stringify(acc.slice(-300))}`));
    }, timeoutMs);

    function onMsg(raw) {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === 'init' && msg.scrollback) {
        acc += msg.scrollback;
      } else if (msg.type === 'output' && msg.data) {
        acc += msg.data;
      }
      if (acc.includes(matchText)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(acc);
      }
    }

    ws.on('message', onMsg);
  });
}

async function startServerWithDaemon(socketPath, token) {
  const ctx = createAppServer({
    daemon: true,
    daemonSocket: socketPath,
    autoSpawnDaemon: false,
    tmux: false,
    token,
  });
  await new Promise((resolve) => ctx.server.listen(0, '127.0.0.1', resolve));
  const { port } = ctx.server.address();
  return {
    ...ctx,
    baseUrl: `http://127.0.0.1:${port}`,
    wsBaseUrl: `ws://127.0.0.1:${port}`,
  };
}

async function connectMcp(tmpDir, socketPath) {
  const appDir = fileURLToPath(new URL('..', import.meta.url));
  const client = new Client({ name: 'z-tasks-test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({
    command: path.join(appDir, 'bin', 'z-term'),
    args: ['mcp'],
    env: {
      ...process.env,
      ZTERM_HOME: tmpDir,
      ZTERM_APP_DIR: appDir,
      ZTERM_NODE_BIN: process.execPath,
      ZTERM_DAEMON_SOCK: socketPath,
    },
  }));
  return client;
}

test('GUI input and resize coexist with MCP tools and personal sessions', { timeout: 15000 }, async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'z-term-mcp-test-'));
  const socketPath = path.join(tmpDir, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, defaultCwd: tmpDir });
  const srv = await startServerWithDaemon(socketPath);
  const connect = () => connectMcp(tmpDir, socketPath);
  let mcp;
  let ws;
  let events;
  let personalWs;
  const tool = (name, args = {}) => mcp.callTool({ name, arguments: args });
  const call = async (name, args) => {
    const result = await tool(name, args);
    assert.equal(Boolean(result.isError), false, JSON.stringify(result.content));
    return result.structuredContent;
  };
  const rest = (suffix = '', method = 'GET', body) => fetch(`${srv.baseUrl}/api/sessions${suffix}`, {
    method,
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  try {
    assert.equal(statSync(socketPath).mode & 0o777, 0o600);
    mcp = await connect();
    const { session: personal } = await (await rest('', 'POST', { name: 'Personal', failsafe: true, managed: true })).json();
    assert.equal(personal.managed, false);
    assert.equal(Object.hasOwn(personal, 'dispatcher'), false);
    assert.equal((await call('list_sessions')).sessions.length, 0);
    assert.equal((await tool('read_session', { sessionId: personal.id })).isError, true);
    assert.equal((await tool('send_input', { sessionId: personal.id, requestId: 'bad', text: 'exit', submit: true })).isError, true);
    assert.equal((await tool('close_session', { sessionId: personal.id })).isError, true);
    personalWs = new WebSocket(`${srv.wsBaseUrl}/ws/term/${personal.id}`);
    await waitForMessage(personalWs, (msg) => msg.type === 'init');
    const humanOutput = collectOutputUntil(personalWs, '[personal-output]');
    personalWs.send(JSON.stringify({ type: 'input', data: "printf '[%s]\n' personal-output\r" }));
    await humanOutput;
    assert.equal((await rest(`/${personal.id}`, 'PATCH', { name: 'Manual rename' })).status, 200);

    const options = {
      requestId: 'create-1',
      cwd: tmpDir,
      name: 'Task 1',
      taskId: 'ZT-1',
      dispatcher: { agent: 'codex', sessionId: 'Thread-1', label: 'UI work' },
      command: '/bin/sh',
      args: ['-c', 'stty -echo; printf "agent ready\\n"; while IFS= read -r line; do stty size; printf "[%s]\\n" "$line"; done'],
    };
    events = new WebSocket(`${srv.wsBaseUrl}/ws/events`);
    await waitForMessage(events, (msg) => msg.type === 'sessions');
    const published = waitForMessage(events, (msg) => msg.sessions?.some((s) => s.requestId === 'create-1'));
    const { session } = await call('create_session', {
      ...options, dispatcher: { label: ' UI work ', sessionId: ' Thread-1 ', agent: 'codex' },
    });
    assert.equal(session.managed, true);
    assert.equal(session.taskId, 'ZT-1');
    assert.deepEqual(session.dispatcher, options.dispatcher);
    assert.deepEqual((await published).sessions.find((s) => s.id === session.id).dispatcher, options.dispatcher);
    assert.deepEqual((await call('list_sessions')).sessions[0].dispatcher, options.dispatcher);
    const retry = await call('create_session', options);
    assert.equal(retry.session.id, session.id);
    assert.equal(retry.reused, true);
    for (const dispatcher of [
      undefined, { ...options.dispatcher, agent: 'agy' },
      { ...options.dispatcher, sessionId: 'Thread-2' }, { ...options.dispatcher, label: 'Other' },
    ]) {
      const conflict = await tool('create_session', { ...options, dispatcher });
      assert.equal(conflict.isError, true);
      assert.match(conflict.content[0].text, /different session options/);
    }
    assert.equal((await tool('create_session', { ...options, name: 'Different' })).isError, true);
    assert.equal((await tool('create_session', { ...options, requestId: 'bad-cwd', cwd: path.join(tmpDir, 'missing') })).isError, true);
    const listed = (await (await rest()).json()).sessions;
    assert.deepEqual(listed.find((entry) => entry.id === session.id).dispatcher, options.dispatcher);
    assert.equal((await rest(`/${session.id}`, 'PATCH', { name: 'Forbidden' })).status, 403);
    assert.equal((await rest(`/${session.id}/restart`, 'POST')).status, 403);
    assert.equal((await rest(`/${session.id}`, 'DELETE')).status, 403);

    ws = new WebSocket(`${srv.wsBaseUrl}/ws/term/${session.id}`);
    await collectOutputUntil(ws, 'agent ready');
    const guiResize = waitForMessage(ws, (msg) => msg.type === 'meta' && msg.session.cols === 35);
    ws.send(JSON.stringify({ type: 'resize', cols: 35, rows: 8 }));
    assert.equal((await guiResize).session.rows, 8);
    const direct = collectOutputUntil(ws, '[gui-input]');
    ws.send(JSON.stringify({ type: 'input', data: 'gui-input\r' }));
    await direct;

    const args = { sessionId: session.id, requestId: 'input-1', text: 'managed-output', submit: true };
    const output = collectOutputUntil(ws, '[managed-output]');
    assert.equal((await call('send_input', args)).written, true);
    await output;
    await mcp.close();
    mcp = await connect();
    assert.equal((await call('create_session', options)).session.id, session.id);
    assert.equal((await call('send_input', args)).reused, true);
    assert.equal((await tool('send_input', { ...args, text: 'different' })).isError, true);
    const rendered = await call('read_session', { sessionId: session.id });
    assert.equal(rendered.format, 'text');
    assert.equal(rendered.session.cols, 35);
    assert.equal(rendered.session.rows, 8);
    assert.match(rendered.text, /8 35/);
    assert.equal(rendered.text.match(/\[managed-output\]/g)?.length, 1);
    assert.match(rendered.text, /\[gui-input\]/);
    const bounded = await call('read_session', { sessionId: session.id, since: 0, maxChars: 8 });
    assert.equal(bounded.format, 'ansi');
    assert.equal(bounded.nextSeq, 8);
    assert.equal(bounded.hasMore, true);
    assert.equal((await call('read_session', { sessionId: session.id, since: 999999 })).gap, true);

    const rename = waitForMessage(ws, (msg) => msg.type === 'meta' && msg.session.name === 'Renamed');
    await call('rename_session', { sessionId: session.id, name: 'Renamed' });
    assert.deepEqual((await rename).session.dispatcher, options.dispatcher);
    const resize = waitForMessage(ws, (msg) => msg.type === 'meta' && msg.session.cols === 100);
    await call('resize_session', { sessionId: session.id, cols: 100, rows: 30 });
    await resize;
    const exit = waitForMessage(ws, (msg) => msg.type === 'exit');
    await call('send_input', { sessionId: session.id, requestId: 'eof', text: '\x04' });
    assert.equal((await exit).autoClosed, false);
    const finished = await call('read_session', { sessionId: session.id });
    assert.equal(finished.session.exitCode, 0);
    assert.match(finished.text, /managed-output/);
    assert.equal((await tool('send_input', { ...args, requestId: 'after-exit' })).isError, true);
    const restarted = (await call('restart_session', { sessionId: session.id })).session;
    assert.equal(restarted.alive, true);
    assert.equal(restarted.id, session.id);
    assert.deepEqual(restarted.dispatcher, options.dispatcher);
    assert.equal((await call('create_session', options)).session.id, session.id);
    const viewerClosed = new Promise((resolve) => ws.once('close', resolve));
    await call('close_session', { sessionId: session.id });
    assert.equal(await viewerClosed, 1000);
    assert.equal((await call('list_sessions')).sessions.length, 0);
  } finally {
    personalWs?.terminate();
    events?.terminate();
    ws?.terminate();
    await mcp?.close();
    await srv.closeAll();
    await daemon.closeDaemon();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('both MCP and daemon validate dispatcher metadata and accept omitted metadata', { timeout: 10000 }, async () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'zterm-dispatcher-test-'));
  const socketPath = path.join(cwd, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, defaultCwd: cwd });
  const direct = new DaemonClient({ socketPath, autoSpawn: false, subscribe: false });
  let mcp;
  try {
    mcp = await connectMcp(cwd, socketPath);
    await direct.ensureConnected();
    const create = (params) => mcp.callTool({ name: 'create_session', arguments: params });
    const options = { cwd, requestId: 'legacy-create', command: '/bin/true' };
    for (const dispatcher of [
      null, [], { agent: 'other', sessionId: '123' }, { agent: 'codex', sessionId: ' ' },
      { agent: 'agy', sessionId: 'has space' }, { agent: 'agy', sessionId: 'x'.repeat(129) },
      { agent: 'codex', sessionId: 'valid', label: 'line\nbreak' },
      { agent: 'codex', sessionId: 'valid', label: 'x'.repeat(81) },
      { agent: 'codex', sessionId: 'valid', pty: 'unexpected' },
    ]) {
      assert.equal((await create({ ...options, dispatcher })).isError, true);
      await assert.rejects(direct.request({
        op: 'managed.create', params: { ...options, dispatcher },
      }), /Invalid dispatcher/);
    }
    assert.deepEqual((await direct.request({ op: 'list' })).sessions, []);
    const legacy = (await create(options)).structuredContent.session;
    assert.equal(Object.hasOwn(legacy, 'dispatcher'), false);
    const dispatcher = { agent: 'agy', sessionId: 'Native-2' };
    const fresh = await direct.request({ op: 'managed.create', params: {
      ...options, requestId: 'agy-create', dispatcher: { ...dispatcher, sessionId: ' Native-2 ' },
    } });
    assert.deepEqual(fresh.session.dispatcher, dispatcher);
    const retry = await direct.request({ op: 'managed.create', params: {
      ...options, requestId: 'agy-create', dispatcher,
    } });
    assert.equal(retry.reused, true);
    assert.equal(retry.session.id, fresh.session.id);
  } finally {
    direct.close();
    await mcp?.close();
    await daemon.closeDaemon();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('MCP refuses dispatcher metadata before sending create to a legacy daemon', { timeout: 10000 }, async () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'zterm-dispatcher-legacy-'));
  const socketPath = path.join(cwd, 'daemon.sock');
  const creates = [];
  const daemon = net.createServer((socket) => {
    createInterface({ input: socket }).on('line', (line) => {
      const { id, op, params } = JSON.parse(line);
      const result = op === 'ping' ? { managedSessions: 1 } : { session: { id: 'legacy' } };
      if (op === 'managed.create') creates.push(params);
      socket.write(JSON.stringify({ id, ok: true, ...result }) + '\n');
    });
  });
  await new Promise((resolve) => daemon.listen(socketPath, resolve));
  let mcp;
  try {
    mcp = await connectMcp(cwd, socketPath);
    const create = (args) => mcp.callTool({ name: 'create_session', arguments: args });
    const options = { cwd, requestId: 'legacy' };
    const rejected = await create({ ...options, dispatcher: { agent: 'codex', sessionId: 'source' } });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /upgrade and restart.*dispatcher/);
    assert.deepEqual(creates, []);
    const searchRejected = await mcp.callTool({ name: 'search_session', arguments: { sessionId: 'legacy', query: 'err' } });
    assert.equal(searchRejected.isError, true);
    assert.match(searchRejected.content[0].text, /upgrade and restart.*search/);
    const history = await mcp.callTool({ name: 'list_session_history', arguments: {} });
    assert.deepEqual(history.structuredContent, {
      schemaVersion: 1, daemonStatus: 'legacy', instanceId: null, events: [], hasMore: false,
    });
    await assert.rejects(startDaemon({ socketPath }), { code: 'EADDRINUSE' });
    assert.equal((await create(options)).structuredContent.session.id, 'legacy');
    assert.deepEqual(creates, [options]);
  } finally {
    await mcp?.close();
    await new Promise((resolve) => daemon.close(resolve));
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('managed lifecycle history survives real daemon stops and same-socket replacements', { timeout: 15000 }, async (t) => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'zterm-history-'));
  const socketPath = path.join(cwd, 'daemon.sock');
  const historyPath = `${socketPath}.history`;
  const children = [];
  const mcp = await connectMcp(cwd, socketPath);
  t.after(async () => {
    await mcp.close();
    for (const { child, exited } of children) {
      child.kill('SIGKILL');
      await exited;
    }
    rmSync(cwd, { recursive: true, force: true });
  });

  function launch() {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../daemon.js', import.meta.url))], {
      env: { ...process.env, ZTERM_DAEMON_SOCK: socketPath, ZTERM_CWD: cwd, TEST_HISTORY_SECRET: 'environment-marker' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = once(child, 'exit');
    const lines = createInterface({ input: child.stdout });
    const ready = Promise.race([
      once(lines, 'line').then(([line]) => assert.match(line, /^z-termd listening/)),
      exited.then(([code, signal]) => assert.fail(`Daemon exited before ready: ${code ?? signal}`)),
    ]);
    ready.catch(() => {});
    const result = { child, exited, ready };
    children.push(result);
    return result;
  }

  async function call(name, args = {}) {
    const result = await mcp.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, result.content[0]?.text);
    return result.structuredContent;
  }

  const history = (filters) => call('list_session_history', filters);
  const create = async (requestId, extra = {}) => (await call('create_session', {
    cwd, requestId, taskId: 'task-42', command: '/bin/sh', args: ['-c', 'read input'], ...extra,
  })).session;

  assert.equal((await history()).daemonStatus, 'offline');
  const first = launch();
  await first.ready;
  const { instanceId: firstId } = await call('list_sessions');
  assert.match(firstId, /^[0-9a-f-]{36}$/);
  const duplicate = launch();
  assert.deepEqual(await duplicate.exited, [1, null]);
  assert.equal((await history()).instanceId, firstId);
  assert.equal(readdirSync(historyPath).length, 1);

  const dispatcher = { agent: 'codex', sessionId: 'manager-conversation', label: 'Manager' };
  const worker = await create('worker-req', {
    name: 'Original name', dispatcher,
    args: ['-c', 'printf "%s\\n" command-marker "$TEST_HISTORY_SECRET"; read input; exit 7'],
  });
  const shutdownWorker = await create('shutdown-req', { taskId: 'other-task' });
  const direct = new DaemonClient({ socketPath, autoSpawn: false });
  t.after(() => direct.close());
  await direct.ensureConnected();
  await direct.request({ op: 'create', params: { cwd, failsafe: true } });

  const movedHistory = `${historyPath}.moved`;
  renameSync(historyPath, movedHistory);
  try {
    assert.equal((await mcp.callTool({ name: 'list_session_history', arguments: {} })).isError, true);
    const rename = await mcp.callTool({
      name: 'rename_session', arguments: { sessionId: worker.id, name: 'Unsaved name' },
    });
    assert.equal(rename.isError, true);
    assert.equal((await call('list_sessions')).sessions.find(({ id }) => id === worker.id).name, 'Original name');
  } finally {
    renameSync(movedHistory, historyPath);
  }
  await call('rename_session', { sessionId: worker.id, name: 'Renamed worker' });
  const exit = new Promise((resolve) => {
    const check = (sessions) => {
      if (sessions.find((entry) => entry.id === worker.id)?.alive !== false) return;
      direct.off('sessions-changed', check);
      resolve();
    };
    direct.on('sessions-changed', check);
  });
  await call('send_input', { sessionId: worker.id, requestId: 'input-req', text: 'input-marker', submit: true });
  await exit;
  const restarted = await call('restart_session', { sessionId: worker.id });
  assert.equal(restarted.session.id, worker.id);
  assert.equal(restarted.session.alive, true);
  await call('close_session', { sessionId: worker.id });

  const filtered = await history({ taskId: 'task-42', sessionId: worker.id });
  assert.equal(filtered.instanceId, firstId);
  assert.equal(filtered.daemonStatus, 'online');
  assert.deepEqual(filtered.events.map(({ type, reason }) => [type, reason]), [
    ['ended', 'manual_close'], ['restarted', undefined], ['ended', 'worker_exit'],
    ['renamed', undefined], ['created', undefined],
  ]);
  assert.equal(filtered.events[2].exitCode, 7);
  assert.equal(filtered.events[2].signal, null);
  assert.equal(filtered.events[3].name, 'Renamed worker');
  assert.deepEqual(filtered.events[4], {
    type: 'created', at: worker.createdAt, instanceId: firstId, sessionId: worker.id,
    taskId: 'task-42', requestId: 'worker-req', cwd, name: 'Original name', index: worker.index, dispatcher,
  });
  assert.deepEqual((await history({ taskId: 'task-42', sessionId: shutdownWorker.id })).events, []);
  const limited = await history({ taskId: 'task-42', limit: 2 });
  assert.deepEqual(limited.events, filtered.events.slice(0, 2));
  assert.equal(limited.hasMore, true);
  assert.equal((await mcp.callTool({ name: 'list_session_history', arguments: { limit: 201 } })).isError, true);

  direct.close();
  first.child.kill('SIGTERM');
  assert.deepEqual(await first.exited, [0, null]);
  const offline = await history({ sessionId: shutdownWorker.id });
  assert.equal(offline.daemonStatus, 'offline');
  assert.equal(offline.instanceId, null);
  assert.equal(offline.events[0].reason, 'daemon_shutdown');
  assert.equal(offline.events[0].instanceId, firstId);

  const second = launch();
  await second.ready;
  const { instanceId: secondId, sessions } = await call('list_sessions');
  assert.notEqual(secondId, firstId);
  assert.deepEqual(sessions, []);
  assert.equal((await history()).instanceId, secondId);
  const interrupted = await create('interrupt-req');
  second.child.kill('SIGKILL');
  assert.deepEqual(await second.exited, [null, 'SIGKILL']);
  const beforeReplacement = await history({ sessionId: interrupted.id });
  assert.equal(beforeReplacement.daemonStatus, 'offline');
  assert.deepEqual(beforeReplacement.events.map(({ type }) => type), ['created']);

  const contenders = [launch(), launch()];
  const third = await Promise.any(contenders.map(async (candidate) => {
    await candidate.ready;
    return candidate;
  }));
  assert.deepEqual(await contenders.find((candidate) => candidate !== third).exited, [1, null]);
  const { instanceId: thirdId } = await call('list_sessions');
  assert.notEqual(thirdId, secondId);
  const replaced = await history({ sessionId: interrupted.id });
  assert.equal(replaced.instanceId, thirdId);
  assert.deepEqual(replaced.events.map(({ type, reason, instanceId }) => [type, reason, instanceId]), [
    ['ended', 'daemon_replaced', secondId], ['created', undefined, secondId],
  ]);
  assert.deepEqual((await history({ sessionId: shutdownWorker.id })).events, offline.events);
  assert.deepEqual((await history({ sessionId: worker.id })).events, filtered.events);
  assert.equal((await history()).events.length, 9);
  assert.equal(statSync(historyPath).mode & 0o777, 0o700);
  for (const file of readdirSync(historyPath)) {
    const stored = path.join(historyPath, file);
    assert.equal(statSync(stored).mode & 0o777, 0o600);
    assert.doesNotMatch(readFileSync(stored, 'utf8'), /command-marker|environment-marker|input-marker|\/bin\/sh/);
  }
  third.child.kill('SIGTERM');
  assert.deepEqual(await third.exited, [0, null]);
});

test('human review syncs across viewers and survives server, daemon and MCP restarts', { timeout: 20000 }, async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'z-term-review-'));
  const socketPath = path.join(tmpDir, 'daemon.sock');
  const token = 'review-test';
  let daemon;
  let srv;
  let mcp;
  const sockets = [];
  try {
    daemon = await startDaemon({ socketPath, defaultCwd: tmpDir });
    srv = await startServerWithDaemon(socketPath, token);
    mcp = await connectMcp(tmpDir, socketPath);
    const call = async (name, args = {}) => {
      const res = await mcp.callTool({ name, arguments: args });
      assert.equal(Boolean(res.isError), false, JSON.stringify(res.content));
      return res.structuredContent;
    };
    const rest = (suffix = '', body, authorized = true) => fetch(`${srv.baseUrl}/api/sessions${suffix}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(authorized && { Authorization: `Bearer ${token}` }) },
      body: body && JSON.stringify(body),
    });
    const watch = (endpoint) => {
      const ws = new WebSocket(`${srv.wsBaseUrl}${endpoint}?token=${token}`);
      sockets.push(ws);
      return ws;
    };
    const name = '[待複核] ZT-42 · codex/bill';
    const personal = (await (await rest('', { name, failsafe: true })).json()).session;
    const options = {
      requestId: 'review-42', taskId: 'ZT-42', name: '[進行中] ZT-42 · codex/bill',
      cwd: tmpDir, command: '/bin/sh',
      args: ['-c', 'stty -echo; printf "ready\\n"; while IFS= read -r line; do printf "stdin=%s\\n" "$line"; done'],
    };
    const { session } = await call('create_session', options);
    const endpoint = `/${session.id}/review`;
    const accept = { result: 'accepted' };
    const changes = { result: 'needs_changes', feedback: '  請補上測試  ' };
    assert.equal((await rest(endpoint, accept, false)).status, 401);
    assert.equal((await rest(`/${personal.id}/review`, accept)).status, 403);
    assert.equal((await rest('/missing/review', accept)).status, 404);
    assert.equal((await rest(endpoint, accept)).status, 409);

    const left = watch('/ws/events');
    const right = watch('/ws/events');
    const terminal = watch(`/ws/term/${session.id}`);
    await Promise.all([
      waitForMessage(left, (msg) => msg.type === 'sessions'),
      waitForMessage(right, (msg) => msg.type === 'sessions'),
      collectOutputUntil(terminal, 'ready'),
    ]);
    const sessionIn = (msg) => msg.sessions?.find((entry) => entry.id === session.id);
    const watches = [left, right].map((ws) => waitForMessage(ws, (msg) => sessionIn(msg)?.reviewPending));
    await call('rename_session', { sessionId: session.id, name });
    await Promise.all(watches);
    for (const bad of [{ result: 'anything' }, { ...accept, feedback: null }, { ...accept, feedback: '字'.repeat(1001) }]) {
      assert.equal((await rest(endpoint, bad)).status, 400);
    }
    assert.deepEqual((await call('list_review_decisions')).decisions, []);
    const notifications = [
      ...[left, right].map(async (ws) => sessionIn(await waitForMessage(ws, (msg) => Boolean(sessionIn(msg)?.review)))),
      waitForMessage(terminal, (msg) => msg.type === 'meta' && Boolean(msg.session.review)).then((msg) => msg.session),
    ];
    const intents = [accept, changes];
    const attempts = await Promise.all(intents.map((body) => rest(endpoint, body)));
    assert.deepEqual(attempts.map((res) => res.status).sort(), [200, 409]);
    const won = attempts.findIndex((res) => res.ok);
    const decision = (await attempts[won].json()).session.review;
    assert.equal(decision.result, intents[won].result);
    assert.equal(decision.feedback, intents[won].feedback?.trim() ?? null);
    assert.equal(decision.sessionId, session.id);
    assert.equal(decision.taskId, options.taskId);
    assert.equal(decision.requestId, options.requestId);
    assert.equal(decision.sessionName, name);
    assert.ok(Number.isFinite(Date.parse(decision.decidedAt)));
    for (const updated of await Promise.all(notifications)) {
      assert.deepEqual(updated.review, decision);
      assert.equal(updated.reviewPending, false);
      assert.equal(updated.name, name);
      assert.equal(updated.pid, session.pid);
      assert.equal(updated.alive, true);
    }
    const replay = await (await rest(endpoint, intents[won])).json();
    assert.equal(replay.reused, true);
    assert.deepEqual(replay.session.review, decision);
    assert.equal((await rest(endpoint, { ...intents[won], feedback: 'different' })).status, 409);
    const read = await call('read_session', { sessionId: session.id });
    assert.doesNotMatch(read.text, /stdin=|Session restarted/);
    assert.equal(read.session.pid, session.pid);

    const retained = waitForMessage(right, (msg) => msg.sessions?.some((s) => s.requestId === 'exited-review' && !s.alive));
    const { session: exited } = await call('create_session', {
      ...options, requestId: 'exited-review', name, args: ['-c', 'exit 0'],
    });
    await retained;
    const other = (await (await rest(`/${exited.id}/review`, intents[1 - won])).json()).session;
    assert.equal(other.alive, false);
    assert.equal(other.review.result, intents[1 - won].result);
    assert.equal(other.review.feedback, intents[1 - won].feedback?.trim() ?? null);

    await mcp.close();
    await srv.closeAll();
    srv = await startServerWithDaemon(socketPath, token);
    const reload = (await (await rest()).json()).sessions.find((s) => s.id === session.id);
    assert.deepEqual(reload.review, decision);
    assert.equal(reload.pid, session.pid);
    const newTerminal = watch(`/ws/term/${session.id}`);
    assert.deepEqual((await waitForMessage(newTerminal, (msg) => msg.type === 'init')).session.review, decision);
    await srv.closeAll();
    srv = null;
    await daemon.closeDaemon();
    daemon = null;
    mcp = await connectMcp(tmpDir, socketPath);
    assert.deepEqual((await call('list_review_decisions', { sessionId: session.id })).decisions, [decision]);
    assert.equal((await call('list_review_decisions', { taskId: options.taskId })).decisions.length, 2);
    assert.deepEqual((await call('list_review_decisions', { taskId: 'unrelated' })).decisions, []);
    daemon = await startDaemon({ socketPath, defaultCwd: tmpDir });
    assert.deepEqual((await call('list_sessions')).sessions, []);
    assert.deepEqual((await call('list_review_decisions', { sessionId: session.id })).decisions, [decision]);
  } finally {
    for (const ws of sockets) ws.terminate();
    await mcp?.close();
    await srv?.closeAll();
    await daemon?.closeDaemon();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('z-termd persists native PTY sessions, scrollback, and env across server restarts', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'z-term-daemon-test-'));
  const socketPath = path.join(tmpDir, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, defaultCwd: tmpDir });
  let srv1 = null;
  let srv2 = null;

  try {
    srv1 = await startServerWithDaemon(socketPath);

    const healthRes = await fetch(`${srv1.baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.daemonEnabled, true);

    const createRes = await fetch(`${srv1.baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'web-pty', failsafe: true }),
    });
    assert.equal(createRes.status, 201);
    const { session: created } = await createRes.json();
    assert.equal(created.tmux, false);
    assert.equal(created.name, 'web-pty');

    const ws1 = new WebSocket(`${srv1.wsBaseUrl}/ws/term/${created.id}`);
    const init1 = await waitForMessage(ws1, (m) => m.type === 'init');
    assert.equal(init1.session.id, created.id);
    assert.equal(typeof init1.seq, 'number');
    assert.equal(typeof init1.scrollbackStartSeq, 'number');

    const markerPromise = collectOutputUntil(ws1, 'BEFORE_RESTART_OK');
    ws1.send(JSON.stringify({
      type: 'input',
      data: 'export ZTERM_SURVIVE="still-alive-42"\nprintf "%s%s\\n" "BEFORE_RESTART" "_OK"\n',
    }));
    await markerPromise;

    const ws1Closed = new Promise((resolve) => ws1.once('close', resolve));
    // Simulate z-term.service restart while z-termd stays running
    await srv1.closeAll();
    srv1 = null;
    await ws1Closed;

    srv2 = await startServerWithDaemon(socketPath);
    const listRes = await fetch(`${srv2.baseUrl}/api/sessions`);
    assert.equal(listRes.status, 200);
    const listed = await listRes.json();
    assert.equal(listed.daemonEnabled, true);
    assert.equal(listed.sessions.length, 1);
    assert.equal(listed.sessions[0].id, created.id);
    assert.equal(listed.sessions[0].name, 'web-pty');
    assert.equal(listed.sessions[0].alive, true);
    assert.equal(listed.sessions[0].tmux, false);

    const ws2 = new WebSocket(`${srv2.wsBaseUrl}/ws/term/${created.id}`);
    const init2 = await waitForMessage(ws2, (m) => m.type === 'init');
    assert.ok(init2.scrollback.includes('BEFORE_RESTART_OK'));
    assert.equal(init2.seq - init2.scrollbackStartSeq, init2.scrollback.length);

    const afterPromise = collectOutputUntil(ws2, 'AFTER:still-alive-42');
    ws2.send(JSON.stringify({
      type: 'input',
      data: 'echo "AFTER:$ZTERM_SURVIVE"\n',
    }));
    await afterPromise;
    ws2.close();

    const renameRes = await fetch(`${srv2.baseUrl}/api/sessions/${created.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'web-pty-renamed' }),
    });
    assert.equal(renameRes.status, 200);
    const { session: renamed } = await renameRes.json();
    assert.equal(renamed.name, 'web-pty-renamed');

    const delRes = await fetch(`${srv2.baseUrl}/api/sessions/${created.id}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);

    const listAfterDel = await (await fetch(`${srv2.baseUrl}/api/sessions`)).json();
    assert.equal(listAfterDel.sessions.length, 0);
  } finally {
    if (srv1) await srv1.closeAll();
    if (srv2) await srv2.closeAll();
    await daemon.closeDaemon();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('z-termd retains TUI input modes and monotonic seq across scrollback wrap', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'z-term-daemon-wrap-'));
  const socketPath = path.join(tmpDir, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, defaultCwd: tmpDir });
  let srv = null;

  try {
    srv = await startServerWithDaemon(socketPath);
    const createRes = await fetch(`${srv.baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'wrap-test', failsafe: true }),
    });
    const { session: created } = await createRes.json();

    const ws1 = new WebSocket(`${srv.wsBaseUrl}/ws/term/${created.id}`);
    await waitForMessage(ws1, (m) => m.type === 'init');

    const donePromise = collectOutputUntil(ws1, 'WRAP_DONE_999', 10000);
    // Generate > 600KB of output rapidly to exceed the 512KB ring buffer
    ws1.send(JSON.stringify({
      type: 'input',
      data: `${JSON.stringify(process.execPath)} -e 'process.stdout.write("\\x1b[?1049;1003;1006h"); for (let i = 0; i < 9500; i++) console.log(i + ":" + "0123456789abcdef".repeat(4)); console.log("WRAP_" + "DONE_999");'\n`,
    }));
    await donePromise;
    ws1.close();

    const ws2 = new WebSocket(`${srv.wsBaseUrl}/ws/term/${created.id}`);
    const init2 = await waitForMessage(ws2, (m) => m.type === 'init');
    assert.ok(init2.scrollbackStartSeq > 0, `expected scrollbackStartSeq > 0, got ${init2.scrollbackStartSeq}`);
    assert.equal(init2.scrollback.length, 512 * 1024);
    assert.equal(init2.seq - init2.scrollbackStartSeq, init2.scrollback.length);
    assert.ok(init2.scrollback.includes('WRAP_DONE_999'));
    assert.ok(!init2.scrollback.includes('\x1b[?1049;1003;1006h'));
    assert.equal(init2.scrollbackPrefix, '\x1b[?1049;1003;1006h');

    const since = init2.seq - 128;
    const resumed = new WebSocket(`${srv.wsBaseUrl}/ws/term/${created.id}?since=${since}`);
    const delta = await waitForMessage(resumed, (m) => m.type === 'init');
    assert.equal(delta.scrollbackStartSeq, since);
    assert.equal(delta.seq - since, delta.scrollback.length);
    assert.ok(delta.scrollback.startsWith(init2.scrollback.slice(-128)));
    assert.equal(delta.scrollbackPrefix, undefined);
    resumed.close();

    const expired = new WebSocket(`${srv.wsBaseUrl}/ws/term/${created.id}?since=0`);
    const full = await waitForMessage(expired, (m) => m.type === 'init');
    assert.equal(full.scrollback.length, 512 * 1024);
    assert.equal(full.scrollbackPrefix, init2.scrollbackPrefix);
    expired.close();

    const capped = new WebSocket(`${srv.wsBaseUrl}/ws/term/${created.id}?maxChars=1024`);
    const cappedInit = await waitForMessage(capped, (m) => m.type === 'init');
    assert.ok(cappedInit.scrollback.length <= 1024 && cappedInit.scrollback.length > 0);
    assert.equal(cappedInit.seq - cappedInit.scrollbackStartSeq, cappedInit.scrollback.length);
    assert.equal(cappedInit.scrollbackPrefix, init2.scrollbackPrefix);
    assert.ok(cappedInit.scrollback.includes('WRAP_DONE_999'));
    capped.close();

    const snapWs = new WebSocket(`${srv.wsBaseUrl}/ws/term/${created.id}?snapshot=1&scrollbackLines=50`);
    const snapInit = await waitForMessage(snapWs, (m) => m.type === 'init');
    assert.equal(snapInit.snapshot, true);
    assert.equal(snapInit.seq, snapInit.scrollbackStartSeq);
    assert.ok(snapInit.scrollback.length > 0 && snapInit.scrollback.length < 32 * 1024);
    assert.ok(snapInit.scrollback.includes('WRAP_DONE_999'));
    assert.ok(snapInit.scrollback.includes('\x1b[?1049h'));
    assert.ok(snapInit.scrollback.includes('\x1b[?1003h'));
    assert.ok(snapInit.scrollback.includes('\x1b[?1006h'));
    snapWs.close();

    const snapSince = snapInit.seq - 64;
    const snapDeltaWs = new WebSocket(`${srv.wsBaseUrl}/ws/term/${created.id}?since=${snapSince}&snapshot=1`);
    const snapDelta = await waitForMessage(snapDeltaWs, (m) => m.type === 'init');
    assert.equal(snapDelta.snapshot, false);
    assert.equal(snapDelta.scrollbackStartSeq, snapSince);
    assert.equal(snapDelta.scrollback.length, snapDelta.seq - snapSince);
    snapDeltaWs.close();

    const snapExpiredWs = new WebSocket(`${srv.wsBaseUrl}/ws/term/${created.id}?since=0&snapshot=1`);
    const snapExpired = await waitForMessage(snapExpiredWs, (m) => m.type === 'init');
    assert.equal(snapExpired.snapshot, true);
    assert.ok(snapExpired.scrollback.includes('WRAP_DONE_999'));
    snapExpiredWs.close();
    ws2.close();
  } finally {
    if (srv) await srv.closeAll();
    await daemon.closeDaemon();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('z-termd auto-closes on clean exit 0 and restarts in place after non-zero exit', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'z-term-daemon-exit-'));
  const socketPath = path.join(tmpDir, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, defaultCwd: tmpDir });
  let srv = null;

  try {
    srv = await startServerWithDaemon(socketPath);

    // 1. Session exiting cleanly (exit 0) should auto-close and leave list empty
    const res1 = await fetch(`${srv.baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'clean-exit', failsafe: true }),
    });
    const { session: s1 } = await res1.json();
    const ws1 = new WebSocket(`${srv.wsBaseUrl}/ws/term/${s1.id}`);
    await waitForMessage(ws1, (m) => m.type === 'init');
    const exit0Promise = waitForMessage(ws1, (m) => m.type === 'exit');
    ws1.send(JSON.stringify({ type: 'input', data: 'exit 0\n' }));
    const exit0 = await exit0Promise;
    assert.equal(exit0.exitCode, 0);
    assert.equal(exit0.autoClosed, true);
    ws1.close();

    const listAfter0 = await (await fetch(`${srv.baseUrl}/api/sessions`)).json();
    assert.equal(listAfter0.sessions.length, 0);

    // 2. Session exiting non-zero (exit 7) stays visible and can be restarted in place
    const res2 = await fetch(`${srv.baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'crash-exit', failsafe: true }),
    });
    const { session: s2 } = await res2.json();
    const ws2 = new WebSocket(`${srv.wsBaseUrl}/ws/term/${s2.id}`);
    await waitForMessage(ws2, (m) => m.type === 'init');
    const exit7Promise = waitForMessage(ws2, (m) => m.type === 'exit');
    ws2.send(JSON.stringify({ type: 'input', data: 'exit 7\n' }));
    const exit7 = await exit7Promise;
    assert.equal(exit7.exitCode, 7);
    assert.equal(exit7.autoClosed, false);

    const listAfter7 = await (await fetch(`${srv.baseUrl}/api/sessions`)).json();
    assert.equal(listAfter7.sessions.length, 1);
    assert.equal(listAfter7.sessions[0].alive, false);
    assert.equal(listAfter7.sessions[0].exitCode, 7);

    const restartRes = await fetch(`${srv.baseUrl}/api/sessions/${s2.id}/restart`, {
      method: 'POST',
    });
    assert.equal(restartRes.status, 200);
    const { session: restarted } = await restartRes.json();
    assert.equal(restarted.id, s2.id);
    assert.equal(restarted.name, 'crash-exit');
    assert.equal(restarted.alive, true);
    assert.equal(restarted.exitCode, null);

    const afterRestartOut = collectOutputUntil(ws2, 'RESTARTED_OK');
    ws2.send(JSON.stringify({ type: 'input', data: 'printf "%s%s\\n" "RESTARTED" "_OK"\n' }));
    await afterRestartOut;
    ws2.close();
  } finally {
    if (srv) await srv.closeAll();
    await daemon.closeDaemon();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildPtyEnv strips systemd, z-term secrets, and node runner pollution', () => {
  const baseEnv = {
    HOME: '/home/tester',
    USER: 'tester',
    PATH: '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    XDG_RUNTIME_DIR: '/run/user/1000',
    SSH_AUTH_SOCK: '/run/user/1000/ssh.sock',
    JOURNAL_STREAM: '10:1234',
    INVOCATION_ID: 'abc123',
    MANAGERPID: '999',
    SYSTEMD_EXEC_PID: '1001',
    MEMORY_PRESSURE_WATCH: '/sys/fs/cgroup/pressure',
    MEMORY_PRESSURE_WRITE: 'base64',
    RUNTIME_DIRECTORY: '/run/user/1000/z-termd',
    ZTERM_TOKEN: 'super-secret-token',
    ZTERM_DAEMON_SOCK: '/run/user/1000/z-termd/daemon.sock',
    ZTERM_PORT: '7681',
    NODE_ENV: 'production',
    npm_lifecycle_event: 'test',
  };

  const cleaned = buildPtyEnv('sess-42', baseEnv);
  assert.equal(cleaned.HOME, '/home/tester');
  assert.equal(cleaned.USER, 'tester');
  assert.equal(cleaned.PATH, '/usr/bin:/bin');
  assert.equal(cleaned.LANG, 'C.UTF-8');
  assert.equal(cleaned.XDG_RUNTIME_DIR, '/run/user/1000');
  assert.equal(cleaned.SSH_AUTH_SOCK, '/run/user/1000/ssh.sock');
  assert.equal(cleaned.TERM, 'xterm-256color');
  assert.equal(cleaned.COLORTERM, 'truecolor');
  assert.equal(cleaned.ZTERM_SESSION, 'sess-42');

  for (const key of [
    'JOURNAL_STREAM',
    'INVOCATION_ID',
    'MANAGERPID',
    'SYSTEMD_EXEC_PID',
    'MEMORY_PRESSURE_WATCH',
    'MEMORY_PRESSURE_WRITE',
    'RUNTIME_DIRECTORY',
    'ZTERM_TOKEN',
    'ZTERM_DAEMON_SOCK',
    'ZTERM_PORT',
    'NODE_ENV',
    'npm_lifecycle_event',
  ]) {
    assert.equal(Object.hasOwn(cleaned, key), false, `expected ${key} to be stripped`);
  }
  assert.equal(baseEnv.ZTERM_TOKEN, 'super-secret-token');
});

test('MCP search_session searches stripped scrollback and returns readable seq cursors', { timeout: 15000 }, async () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'zterm-search-test-'));
  const socketPath = path.join(cwd, 'daemon.sock');
  const daemon = await startDaemon({ socketPath, defaultCwd: cwd });
  const direct = new DaemonClient({ socketPath, autoSpawn: false, subscribe: false });
  let mcp;
  const tool = (name, args = {}) => mcp.callTool({ name, arguments: args });
  const call = async (name, args = {}) => {
    const result = await tool(name, args);
    assert.equal(Boolean(result.isError), false, JSON.stringify(result.content));
    return result.structuredContent;
  };
  try {
    mcp = await connectMcp(cwd, socketPath);
    await direct.ensureConnected();
    const { session: personal } = await direct.request({ op: 'create', params: { cwd, failsafe: true } });
    assert.equal((await tool('search_session', { sessionId: personal.id, query: 'x' })).isError, true);
    assert.equal((await tool('search_session', { sessionId: personal.id, query: '' })).isError, true);

    const script = [
      'printf "\\033[31mErr\\033[0morToken alpha\\r\\n"',
      'printf "ERRORTOKEN beta\\r\\n"',
      'printf "errortoken gamma\\r\\n"',
      'printf "ErrorToken delta\\r\\n"',
      'printf "前😀TARGET😀後\\r\\n"',
      'printf "SEARCH_DONE\\r\\n"',
    ].join('; ');
    const { session } = await call('create_session', {
      cwd,
      requestId: 'search-session-1',
      command: '/bin/sh',
      args: ['-c', script],
    });
    assert.equal((await tool('search_session', { sessionId: session.id, query: '' })).isError, true);

    // Wait until the process exits and output is flushed.
    const deadline = Date.now() + 5000;
    let ready = false;
    while (Date.now() < deadline) {
      const res = await call('read_session', { sessionId: session.id });
      if (res.session.alive === false && res.text.includes('SEARCH_DONE')) {
        ready = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(ready, true, 'expected managed session to finish printing SEARCH_DONE');

    // Default case-insensitive search matches across SGR escape codes.
    const ci = await call('search_session', { sessionId: session.id, query: 'errortoken' });
    assert.equal(ci.query, 'errortoken');
    assert.equal(ci.caseSensitive, false);
    assert.equal(ci.totalMatches, 4);
    assert.equal(ci.truncated, false);
    assert.deepEqual(
      ci.matches.map((m) => m.match),
      ['ErrorToken', 'ERRORTOKEN', 'errortoken', 'ErrorToken'],
    );
    for (const m of ci.matches) {
      assert.equal(m.context.includes('\x1b'), false, 'context should be stripped of ANSI escapes');
      assert.equal(m.context.slice(m.matchOffset, m.matchOffset + m.match.length), m.match);
      assert.ok(m.seq >= ci.scrollbackStartSeq && m.seq < ci.seq);
      assert.ok(m.contextSeq >= ci.scrollbackStartSeq && m.contextSeq <= m.seq);
    }

    // Case-sensitive search.
    const cs = await call('search_session', { sessionId: session.id, query: 'ERRORTOKEN', caseSensitive: true });
    assert.equal(cs.caseSensitive, true);
    assert.equal(cs.totalMatches, 1);
    assert.equal(cs.matches.length, 1);
    assert.equal(cs.matches[0].match, 'ERRORTOKEN');

    // No match.
    const none = await call('search_session', { sessionId: session.id, query: 'nonexistent-xyz' });
    assert.deepEqual(none.matches, []);
    assert.equal(none.totalMatches, 0);
    assert.equal(none.truncated, false);

    // maxMatches cap.
    const capped = await call('search_session', { sessionId: session.id, query: 'errortoken', maxMatches: 2 });
    assert.equal(capped.matches.length, 2);
    assert.equal(capped.totalMatches, 4);
    assert.equal(capped.truncated, true);

    // contextChars = 0.
    const zeroCtx = await call('search_session', { sessionId: session.id, query: 'TARGET', contextChars: 0 });
    assert.equal(zeroCtx.totalMatches, 1);
    assert.equal(zeroCtx.matches[0].context, 'TARGET');
    assert.equal(zeroCtx.matches[0].contextSeq, zeroCtx.matches[0].seq);
    assert.equal(zeroCtx.matches[0].matchOffset, 0);

    // Surrogate-pair boundary protection when contextChars = 1 lands inside '😀'.
    const surr = await call('search_session', { sessionId: session.id, query: 'TARGET', contextChars: 1 });
    assert.equal(surr.totalMatches, 1);
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(surr.matches[0].context), false);

    // seq round-trip with read_session (including ANSI-colored first match).
    const first = ci.matches[0];
    const fromMatch = await call('read_session', { sessionId: session.id, since: first.seq, maxChars: 64 });
    assert.equal(fromMatch.format, 'ansi');
    assert.equal(fromMatch.gap, false);
    assert.ok(fromMatch.data.startsWith('Err'), `expected raw data to start with 'Err', got ${JSON.stringify(fromMatch.data)}`);
    assert.ok(fromMatch.data.includes('orToken alpha'));

    const fromCtx = await call('read_session', { sessionId: session.id, since: first.contextSeq, maxChars: 128 });
    assert.equal(fromCtx.format, 'ansi');
    assert.equal(fromCtx.gap, false);
    assert.ok(fromCtx.data.includes('orToken alpha'));
  } finally {
    direct.close();
    await mcp?.close();
    await daemon.closeDaemon();
    rmSync(cwd, { recursive: true, force: true });
  }
});
