# z-term

A Termux-inspired WebUI terminal emulator backed by real interactive PTY sessions (`node-pty`, WebSockets, and `xterm.js`).

## Features

- **Web-Native PTY Persistence (`z-termd`)**: Full VT100/ANSI, 256-color, truecolor, `vim`, `htop`, and interactive shells. New sessions run directly in the standalone `z-termd` PTY daemon (`~/.local/state/z-term/daemon.sock`) with a scrollback ring capped at 524,288 UTF-16 code units (`seq` / `scrollbackStartSeq` delta replay), keeping `xterm.js` in its native `normal` buffer for smooth touch inertia scrolling and left-drag mouse selection even across `z-term` server restarts (existing legacy `zterm-*` `tmux` sessions are still discovered; opt into `z-termd` disablement with `ZTERM_DAEMON=0` or legacy `tmux` creation with `ZTERM_TMUX=1`).
- **Termux Left Navigation Drawer**: Slide-out drawer (or swipe from left edge on touch devices) to view, switch, rename, close, or spawn new `Session` and `Failsafe` (`/bin/sh`) terminals.
- **Termux Extra Keys Bar**: Iconic 2-row virtual key bar (`ESC`, `/`, `-`, `HOME`, `↑`, `END`, `PGUP`, `TAB`, `CTRL`, `ALT`, `←`, `↓`, `→`, `PGDN`) with sticky single-tap (`armed`) and double-tap / long-press (`locked`) `CTRL` and `ALT` modifiers, plus `Coding / Vim` and `Compact` layouts.
- **Themes & Customization**: Termux Default (OLED black), Dracula, Tokyo Night, Gruvbox Dark, Nord, and Solarized Dark, plus font size, font family, cursor style/blink, visual bell, and Pure Termux Mode (hides the top bar).
- **Terminal Search, Scroll & Clipboard**: In-terminal find (`Ctrl+Shift+F`) with case/regex toggles, visible scrollbar + touch-drag scrolling (including alternate-screen TUIs like `less`, `vim`, `htop`, `tmux`), `Shift+PageUp`/`PageDown`/`Home`/`End`, floating `↓ Bottom` pill, clickable URLs, copy (`Ctrl+Shift+C`), and paste (`Ctrl+Shift+V`).
- **Self-Contained Assets**: All `xterm.js` scripts and CSS are served locally from `node_modules`—no external CDN required.

The browser keeps up to 20,000 scrollback lines per terminal (5,000 on coarse-pointer touch devices). On initial open or when history has wrapped, `z-termd` sends a compact rendered screen snapshot (`@xterm/headless` + `@xterm/addon-serialize`) instead of replaying hundreds of KB of redundant TUI redraws; short reconnects still use `seq`-based delta replay. Large replays are parsed in chunks and batch scrollbar updates so xterm can yield to input and rendering, resizing waits for the viewport to settle before reflowing history, and scrolling with text selected does not rebuild the clipboard text until copy is requested.

## Quick Start

### One-Line Install (Linux / macOS)

Default install (on Linux with `systemd --user`, automatically installs and starts `~/.config/systemd/user/z-term.service`; otherwise starts in the background):

```bash
curl -fsSL https://raw.githubusercontent.com/zzlee/z-term/main/install.sh | sh
```

Install CLI only without creating a systemd service or starting automatically (`z-term start` / `z-term run` later):

```bash
curl -fsSL https://raw.githubusercontent.com/zzlee/z-term/main/install.sh | ZTERM_NO_START=1 sh
```

Install and start in the background without creating a systemd service (manual CLI mode):

```bash
curl -fsSL https://raw.githubusercontent.com/zzlee/z-term/main/install.sh | ZTERM_NO_SYSTEMD=1 sh
```

If Node.js >= 20 or build tools are not installed on Linux, `install.sh` automatically bootstraps an isolated Node.js 24 runtime under `~/.local/share/z-term/runtime` without `sudo` and installs the `z-term` CLI into `~/.local/bin/z-term`.

Optional installer overrides:

```bash
curl -fsSL https://raw.githubusercontent.com/zzlee/z-term/main/install.sh | \
  ZTERM_HOST=0.0.0.0 ZTERM_PORT=7681 ZTERM_TOKEN=my-secret sh
```

- `ZTERM_HOST` (default `127.0.0.1`), `ZTERM_PORT` (default `7681`), `ZTERM_TOKEN` (default empty)
- `ZTERM_HOME` (default `~/.local/share/z-term`), `ZTERM_BIN_DIR` (default `~/.local/bin`), `ZTERM_STATE_DIR` (default `~/.local/state/z-term`)
- `ZTERM_VERSION` (install a tagged release tarball), `ZTERM_NO_START=1` (install only, no service/start), `ZTERM_NO_SYSTEMD=1` (skip systemd unit)
- `ZTERM_INSTALL_GUI` (`auto` | `1` | `0`, default `auto`: installs prebuilt `z-term-gui` on Linux when running in a desktop session or already installed; set `1` to force installing/building, `0` to skip)

Manage the installed service with `z-term`:

```bash
z-term start            # Start z-term in the background (or via systemd)
z-term run              # Run z-term server in the foreground
z-term gui [args...]    # Launch the native z-term-gui desktop client
z-term status           # Check running state, URL, and active sessions
z-term logs             # Follow server logs
z-term restart          # Restart web server (keeps z-termd PTY sessions alive)
z-term stop [--all]     # Stop web server (--all also stops z-termd)
z-term update           # Upgrade in place via install.sh (and update z-term-gui if enabled)
z-term uninstall        # Remove z-term (--purge also deletes state/uploads)
```

Optional Tailscale HTTPS proxy on port `7681`:

```bash
sudo tailscale serve --bg --https=7681 http://127.0.0.1:7681
```

### Run from Source

```bash
npm ci
npm start
```

Open `http://127.0.0.1:7681` in your browser.

For a fresh Ubuntu installation with Tailscale Serve, see [Tailnet-only deployment (繁體中文)](docs/deploy-tailscale.md) for a no-`sudo`, no-app-token setup.

### Native Ubuntu Desktop Client (`z-term-gui`, Rust)

For desktop clients connecting to a remote `z-term` server (no Node.js, server, or `systemd` service installed on the desktop), install `z-term-gui` standalone:

```bash
curl -fsSL https://raw.githubusercontent.com/zzlee/z-term/main/install-gui.sh | sh
z-term-gui --url https://your-server.ts.net:7681
```

- Installs `~/.local/bin/z-term-gui` (and an application launcher entry under `~/.local/share/applications/z-term-gui.desktop`; pass `ZTERM_DESKTOP_ENTRY=0` to skip).
- Optional overrides: `ZTERM_VERSION=v1.1.0`, `ZTERM_BIN_DIR`, or `ZTERM_UNINSTALL=1` to remove.
- If `install-gui.sh` cannot find a prebuilt release binary on GitHub and `cargo` is installed locally, it automatically builds `clients/rust-gui` from source.

Or update together with the server CLI via `install.sh` / `z-term update`:

```bash
ZTERM_INSTALL_GUI=1 z-term update
z-term gui --url https://your-server.ts.net:7681
```

Or build from source directly:

```bash
cargo build --release --manifest-path clients/rust-gui/Cargo.toml
install -Dm755 clients/rust-gui/target/release/z-term-gui ~/.local/bin/z-term-gui
z-term-gui --url http://127.0.0.1:7681
```

- Connects to any local or remote Node.js `server.js` + `z-termd` backend over REST & WebSockets (`snapshot=1` + `since` delta).
- Full Web App feature parity: multi-session sidebar, Termux Extra Keys bar (`default` / `coding` / `compact`, sticky `SHIFT`/`CTRL`/`ALT`, `Ctrl+Shift+K`), GNOME Wayland & X11 clipboard image/file paste upload, OSC 52 remote clipboard sync, native file picker (`上傳` button / right-click menu) + drag-and-drop upload, interactive shortcut recorder, font preset / visual bell / TUI mouse mode toggles, in-terminal search (`Ctrl+Shift+F`), themes, clickable URLs, bilingual `zh-TW`/`en`, and CJK + IME preedit alignment.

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
