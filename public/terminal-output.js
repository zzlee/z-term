// xterm yields between writes, not inside a single large parser input.
const WRITE_CHUNK_SIZE = 16 * 1024;

// Parser-generated terminal query/focus replies (DA1/DA2/DA3, DSR/CPR, DECRPM,
// XTWINOPS, OSC 4/10/11/12 color reports, XTGETTCAP/XTVERSION, Focus In/Out).
const TERMINAL_QUERY_RESPONSE_RE =
  /^(?:\x1b\[(?:[?>=][\d;]*c|\??\d+(?:;\d+)*[nR]|\??\d+(?:;\d+)*\$y|[468];[\d;]*t|[IO])|\x1b\](?:4;\d+|1[012]);rgb:[0-9a-fA-F/]+(?:\x07|\x1b\\)|\x1bP(?:[01]\+r[0-9a-fA-F=;]*|>\|[^\x1b]*)\x1b\\)+$/;

export function isTerminalQueryResponse(data) {
  return typeof data === 'string' && data.length > 0 && TERMINAL_QUERY_RESPONSE_RE.test(data);
}

export function shouldSuppressTerminalInput(rt, data) {
  return Boolean((rt?.replaying ?? 0) > 0 && isTerminalQueryResponse(data));
}

function writeInChunks(term, text) {
  for (let start = 0; start < text.length; start += WRITE_CHUNK_SIZE) {
    term.write(text.slice(start, start + WRITE_CHUNK_SIZE));
  }
}

function deferReplayViewportSync(rt) {
  // In xterm 6 the viewport synchronizes its scrollbar for every parsed line.
  // Keep that in step with the parser's batches during replay. Other xterm
  // versions can use the normal write path if they lack this private hook.
  const viewport = rt.term._core?._viewport;
  const sync = viewport?._sync;
  if (typeof sync !== 'function') return null;

  let queued = false;
  let latestRow;
  const flush = () => {
    if (!queued) return;
    queued = false;
    if (!rt.disposed) sync.call(viewport, latestRow);
  };

  viewport._sync = (row) => {
    latestRow = row;
    if (queued) return;
    queued = true;
    queueMicrotask(flush);
  };
  return {
    pending: 0,
    restore() {
      viewport._sync = sync;
      flush();
    },
  };
}

function writeReplay(rt, text, prefix = '') {
  if (text.length > WRITE_CHUNK_SIZE) rt.replayViewport ??= deferReplayViewportSync(rt);
  const replay = rt.replayViewport;
  if (replay) replay.pending++;
  rt.replaying = (rt.replaying ?? 0) + 1;
  writeInChunks(rt.term, prefix);
  writeInChunks(rt.term, text);
  rt.term.write('', () => {
    rt.replaying = Math.max(0, (rt.replaying ?? 1) - 1);
    if (replay && --replay.pending === 0) {
      replay.restore();
      rt.replayViewport = null;
    }
  });
}

export function applyTerminalOutput(rt, msg) {
  if (msg.type === 'init') {
    const hasSeq = typeof msg.seq === 'number' && typeof msg.scrollbackStartSeq === 'number';
    const lastSeq = rt.lastSeq ?? 0;
    const scrollback = msg.scrollback ?? '';
    if (msg.snapshot || !rt.initialized || (hasSeq && (lastSeq < msg.scrollbackStartSeq || lastSeq > msg.seq))) {
      if (scrollback || rt.initialized) {
        // Reset in stream order, after any pending writes from the old socket.
        rt.term.write('', () => rt.term.reset());
        writeReplay(rt, scrollback, msg.scrollbackPrefix ?? '');
      }
      rt.lastSeq = hasSeq ? msg.seq : scrollback.length;
    } else if (hasSeq) {
      if (lastSeq < msg.seq) {
        writeReplay(rt, scrollback.slice(lastSeq - msg.scrollbackStartSeq));
      }
      rt.lastSeq = msg.seq;
    }
    rt.initialized = true;
  } else if (msg.type === 'output' && typeof msg.data === 'string') {
    writeInChunks(rt.term, msg.data);
    rt.lastSeq = typeof msg.seq === 'number' ? msg.seq : (rt.lastSeq ?? 0) + msg.data.length;
  }
}
