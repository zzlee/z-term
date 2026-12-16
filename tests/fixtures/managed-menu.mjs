import assert from 'node:assert/strict';

// A raw-mode menu that reports input and kernel PTY size without running commands.
const options = ['one', 'two', 'three'];
const up = /^\x1b(?:\[|O)A/;
const down = /^\x1b(?:\[|O)B/;
const pasteStart = '\x1b[200~';
const pasteEnd = '\x1b[201~';
let selected = 0;
let pending = '';
let text = '';

function report(line) {
  process.stdout.write(line + '\n');
}

assert(process.stdin.isTTY && process.stdout.isTTY);
process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdout.write('\x1b[?1h\x1b[?2004h');
report('MENU READY');
process.stdin.on('data', (chunk) => {
  pending += chunk;
  while (pending) {
    const arrow = pending.match(up) || pending.match(down);
    if (arrow) {
      selected = (selected + (arrow[0].endsWith('B') ? 1 : 2)) % 3;
      pending = pending.slice(arrow[0].length);
    } else if (pending.startsWith(pasteStart)) {
      const end = pending.indexOf(pasteEnd, pasteStart.length);
      if (end === -1) return;
      report('PASTED ' + JSON.stringify(pending.slice(pasteStart.length, end)));
      pending = pending.slice(end + pasteEnd.length);
    } else if (pending[0] === '\x1b') {
      if ([pasteStart, '\x1bOA', '\x1bOB', '\x1b[A', '\x1b[B'].some((seq) => seq.startsWith(pending))) return;
      report('UNEXPECTED ESCAPE');
      pending = pending.slice(1);
    } else {
      const key = pending[0];
      pending = pending.slice(1);
      if (key === '\r') {
        const { columns, rows } = process.stdout;
        report(`SELECT ${options[selected]} ${columns}x${rows} ${text}`);
        text = '';
      } else if (key === '\x0c') {
        report('CTRL-L');
      } else {
        text += key;
      }
    }
  }
});
