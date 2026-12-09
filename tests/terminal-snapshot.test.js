import test from 'node:test';
import assert from 'node:assert/strict';
import xterm from '@xterm/xterm';
import unicode11Pkg from '@xterm/addon-unicode11';
import { TerminalSnapshot } from '../src/terminal-snapshot.js';

const { Unicode11Addon } = unicode11Pkg;

function flush(term) {
  return new Promise((resolve) => term.write('', resolve));
}

function createRestoredTerminal(cols = 80, rows = 24) {
  const term = new xterm.Terminal({ cols, rows, scrollback: 1000, allowProposedApi: true });
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = '11';
  return term;
}

test('TerminalSnapshot collapses heavy alt-screen TUI redraws into a compact snapshot with modes', async (t) => {
  const snap = new TerminalSnapshot({ cols: 80, rows: 24, scrollback: 500 });
  t.after(() => snap.dispose());

  snap.write('normal-before-tui\r\n');
  snap.write('\x1b[?1049;1003;1006h\x1b[?25l');
  let rawBytes = 0;
  for (let i = 0; i < 400; i++) {
    const frame = `\x1b[H\x1b[2JFrame ${i}\r\n` + `row ${i} ${'x'.repeat(60)}\r\n`.repeat(15);
    rawBytes += frame.length;
    snap.write(frame);
  }
  snap.write('\x1b[H\x1b[2JFINAL_TUI_HEADER\r\n\x1b[32mSTATUS_OK\x1b[0m\x1b[5;10H');

  assert.ok(rawBytes > 300 * 1024);
  const serialized = await snap.serialize({ scrollbackLines: 100 });
  assert.ok(serialized.length < 16 * 1024, `expected compact snapshot, got ${serialized.length}`);

  const restored = createRestoredTerminal();
  t.after(() => restored.dispose());
  restored.write(serialized);
  await flush(restored);

  assert.equal(restored.buffer.active.type, 'alternate');
  assert.equal(restored.modes.mouseTrackingMode, 'any');
  assert.equal(restored._core.coreMouseService.activeEncoding, 'SGR');
  assert.equal(restored._core.coreService.isCursorHidden, true);
  assert.equal(restored.buffer.active.getLine(0).translateToString(true), 'FINAL_TUI_HEADER');
  assert.equal(restored.buffer.active.getLine(1).translateToString(true), 'STATUS_OK');
  assert.equal(restored.buffer.active.cursorX, 9);
  assert.equal(restored.buffer.active.cursorY, 4);

  restored.write('\x1b[?1049l');
  await flush(restored);
  assert.equal(restored.buffer.active.type, 'normal');
  assert.equal(restored.buffer.active.getLine(0).translateToString(true), 'normal-before-tui');
});

test('TerminalSnapshot preserves bounded scrollbackLines, CJK/Emoji widths, and resize', async (t) => {
  const snap = new TerminalSnapshot({ cols: 40, rows: 10, scrollback: 200 });
  t.after(() => snap.dispose());

  for (let i = 0; i < 80; i++) {
    snap.write(`line-${i} 你好😀\r\n`);
  }
  snap.resize(60, 12);
  snap.write('TAIL_LINE');

  const serialized = await snap.serialize({ scrollbackLines: 20 });
  const restored = createRestoredTerminal(60, 12);
  t.after(() => restored.dispose());
  restored.write(serialized);
  await flush(restored);

  const lines = [];
  const buf = restored.buffer.active;
  for (let i = 0; i < buf.length; i++) {
    lines.push(buf.getLine(i).translateToString(true));
  }
  const joined = lines.join('\n');
  assert.ok(joined.includes('line-79 你好😀'));
  assert.ok(joined.includes('TAIL_LINE'));
  assert.ok(!joined.includes('line-0 '), 'older lines beyond scrollbackLines should be omitted');
});

test('TerminalSnapshot recovers cleanly via rebuildSource after pending backlog overflow', async (t) => {
  const snap = new TerminalSnapshot({ cols: 80, rows: 24, scrollback: 200 });
  t.after(() => snap.dispose());

  const big = 'flood\r\n'.repeat(200_000); // > 1 MB pending cap
  snap.write(big);
  assert.equal(snap.needsRebuild, true);

  const serialized = await snap.serialize({
    scrollbackLines: 50,
    rebuildSource: () => ({ prefix: '\x1b[?1h', data: 'REBUILT_LINE\r\n' }),
  });

  const restored = createRestoredTerminal();
  t.after(() => restored.dispose());
  restored.write(serialized);
  await flush(restored);

  assert.equal(snap.needsRebuild, false);
  assert.equal(restored.modes.applicationCursorKeysMode, true);
  assert.equal(restored.buffer.active.getLine(0).translateToString(true), 'REBUILT_LINE');
});

test('TerminalSnapshot preserves exact cursorX when last row fills rightmost column', async (t) => {
  const snap = new TerminalSnapshot({ cols: 20, rows: 4, scrollback: 50 });
  t.after(() => snap.dispose());

  // Prompt '>' at col 0, space at col 1, then bottom status bar filling all 20 cols (index 19),
  // then CUU(2) + CUB(17) from col 19 to land at (row=0, col=2).
  snap.write('> \r\n--------------------\r\nabcde' + ' '.repeat(10) + '12345\x1b[2A\x1b[17D');
  const serialized = await snap.serialize({ scrollbackLines: 4 });

  const restored = createRestoredTerminal(20, 4);
  t.after(() => restored.dispose());
  restored.write(serialized);
  await flush(restored);

  assert.equal(snap.term.buffer.active.cursorX, 2);
  assert.equal(restored.buffer.active.cursorX, 2);
  assert.equal(restored.buffer.active.cursorY, 0);
});
