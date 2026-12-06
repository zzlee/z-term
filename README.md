# z-term

A Termux-inspired WebUI terminal emulator backed by real interactive PTY sessions (`node-pty`, WebSockets, and `xterm.js`).

## Features

- **Real PTY & `tmux` Persistent Sessions**: Full VT100/ANSI, 256-color, truecolor, `vim`, `htop`, `tmux`, and interactive shells. When `tmux` is installed, standard sessions automatically run inside persistent `zterm-*` `tmux` sessions so restarting `z-term` detaches and re-attaches without killing running commands (disable with `ZTERM_TMUX=0`).
- **Termux Left Navigation Drawer**: Slide-out drawer (or swipe from left edge on touch devices) to view, switch, rename, close, or spawn new `Session` and `Failsafe` (`/bin/sh`) terminals.
- **Termux Extra Keys Bar**: Iconic 2-row virtual key bar (`ESC`, `/`, `-`, `HOME`, `↑`, `END`, `PGUP`, `TAB`, `CTRL`, `ALT`, `←`, `↓`, `→`, `PGDN`) with sticky single-tap (`armed`) and double-tap / long-press (`locked`) `CTRL` and `ALT` modifiers, plus `Coding / Vim` and `Compact` layouts.
- **Themes & Customization**: Termux Default (OLED black), Dracula, Tokyo Night, Gruvbox Dark, Nord, and Solarized Dark, plus font size, font family, cursor style/blink, visual bell, and Pure Termux Mode (hides the top bar).
- **Terminal Search, Scroll & Clipboard**: In-terminal find (`Ctrl+Shift+F`) with case/regex toggles, visible scrollbar + touch-drag scrolling (including alternate-screen TUIs like `less`, `vim`, `htop`, `tmux`), `Shift+PageUp`/`PageDown`/`Home`/`End`, floating `↓ Bottom` pill, clickable URLs, copy (`Ctrl+Shift+C`), and paste (`Ctrl+Shift+V`).
- **Self-Contained Assets**: All `xterm.js` scripts and CSS are served locally from `node_modules`—no external CDN required.

## Quick Start

```bash
npm install
npm start
```

Open `http://127.0.0.1:7681` in your browser.

## CLI Options

```bash
node server.js --port 7681 --host 127.0.0.1 --cwd ~ --token my-secret
```

- `-p, --port`: Port to listen on (default `7681` or `$PORT`)
- `-H, --host`: Host interface to bind (default `127.0.0.1` or `$HOST`)
- `--cwd`: Initial working directory for new sessions (or `$ZTERM_CWD`)
- `--token`: Require bearer/query token authentication (or `$ZTERM_TOKEN`)

## Tests

```bash
npm test
```
