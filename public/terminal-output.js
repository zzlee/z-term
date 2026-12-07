// xterm yields between writes, not inside a single large parser input.
const WRITE_CHUNK_SIZE = 16 * 1024;

function writeInChunks(term, text) {
  for (let start = 0; start < text.length; start += WRITE_CHUNK_SIZE) {
    term.write(text.slice(start, start + WRITE_CHUNK_SIZE));
  }
}

export function applyTerminalOutput(rt, msg) {
  if (msg.type === 'init') {
    const hasSeq = typeof msg.seq === 'number' && typeof msg.scrollbackStartSeq === 'number';
    const lastSeq = rt.lastSeq ?? 0;
    const scrollback = msg.scrollback ?? '';
    if (!rt.initialized || (hasSeq && lastSeq < msg.scrollbackStartSeq)) {
      if (scrollback) {
        // Reset in stream order, after any pending writes from the old socket.
        rt.term.write('', () => rt.term.reset());
        writeInChunks(rt.term, msg.scrollbackPrefix ?? '');
        writeInChunks(rt.term, scrollback);
      }
      rt.lastSeq = hasSeq ? msg.seq : scrollback.length;
    } else if (hasSeq) {
      if (lastSeq < msg.seq) {
        writeInChunks(rt.term, scrollback.slice(lastSeq - msg.scrollbackStartSeq));
      }
      rt.lastSeq = msg.seq;
    }
    rt.initialized = true;
  } else if (msg.type === 'output' && typeof msg.data === 'string') {
    writeInChunks(rt.term, msg.data);
    rt.lastSeq = typeof msg.seq === 'number' ? msg.seq : (rt.lastSeq ?? 0) + msg.data.length;
  }
}
