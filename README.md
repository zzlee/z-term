# z-term

A Termux-inspired WebUI terminal emulator backed by real interactive PTY sessions (`node-pty`, WebSockets, and `xterm.js`).

## Features

- **Web-Native PTY Persistence (`z-termd`)**: Full VT100/ANSI, 256-color, truecolor, `vim`, `htop`, and interactive shells. New sessions run directly in the standalone `z-termd` PTY daemon (`~/.local/state/z-term/daemon.sock`) with a scrollback ring capped at 524,288 UTF-16 code units (`seq` / `scrollbackStartSeq` delta replay), keeping `xterm.js` in its native `normal` buffer for smooth touch inertia scrolling and left-drag mouse selection even across `z-term` server restarts (existing legacy `zterm-*` `tmux` sessions are still discovered; opt into `z-termd` disablement with `ZTERM_DAEMON=0` or legacy `tmux` creation with `ZTERM_TMUX=1`).
- **Termux Left Navigation Drawer**: Slide-out drawer (or swipe from left edge on touch devices) to view, switch, rename, close, or spawn new `Session` and `Failsafe` (`/bin/sh`) terminals.
- **Termux Extra Keys Bar**: Iconic 2-row virtual key bar (`ESC`, `/`, `-`, `HOME`, `↑`, `END`, `PGUP`, `TAB`, `CTRL`, `ALT`, `←`, `↓`, `→`, `PGDN`) with sticky single-tap (`armed`) and double-tap / long-press (`locked`) `CTRL` and `ALT` modifiers, plus `Coding / Vim` and `Compact` layouts.
- **Themes & Customization**: Termux Default (OLED black), Dracula, Tokyo Night, Gruvbox Dark, Nord, and Solarized Dark, plus font size, font family, cursor style/blink, visual bell, and Pure Termux Mode (hides the top bar).
- **Terminal Search, Scroll & Clipboard**: In-terminal find (`Ctrl+Shift+F`) with case/regex toggles, visible scrollbar + touch-drag scrolling (including alternate-screen TUIs like `less`, `vim`, `htop`, `tmux`), `Shift+PageUp`/`PageDown`/`Home`/`End`, floating `↓ Bottom` pill, clickable URLs, copy (`Ctrl+Shift+C`), and paste (`Ctrl+Shift+V`).
- **Self-Contained Assets**: All `xterm.js` scripts and CSS are served locally from `node_modules`—no external CDN required.

The browser keeps up to 20,000 scrollback lines per terminal. Large replays are parsed in chunks and batch scrollbar updates so xterm can yield to input and rendering. On reconnect, `z-termd` sends only the missing output if it still has the requested history. Resizing waits for the viewport to settle before reflowing history, and scrolling with text selected does not rebuild the clipboard text until copy is requested.

## Quick Start

```bash
npm ci
npm start
```

Open `http://127.0.0.1:7681` in your browser.

For a fresh Ubuntu installation, see [Tailnet-only deployment (繁體中文)](docs/deploy-tailscale.md) for a no-`sudo`, no-app-token setup with Tailscale Serve.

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
