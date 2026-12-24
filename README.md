# z-term

A Termux-inspired terminal manager backed by real interactive PTY sessions (`node-pty`, WebSockets, and `z-termd`), featuring both a responsive WebUI (`xterm.js`) and a native Linux GPU-accelerated Rust desktop client (`z-term-gui`).

## Features

- **Web-Native PTY Persistence (`z-termd`)**: Full VT100/ANSI, 256-color, truecolor, `vim`, `htop`, and interactive shells. New sessions run directly in the standalone `z-termd` PTY daemon (`~/.local/state/z-term/daemon.sock`) with a scrollback ring capped at 524,288 UTF-16 code units (`seq` / `scrollbackStartSeq` delta replay), keeping `xterm.js` in its native `normal` buffer for smooth touch inertia scrolling and left-drag mouse selection even across `z-term` server restarts (existing legacy `zterm-*` `tmux` sessions are still discovered; opt into `z-termd` disablement with `ZTERM_DAEMON=0` or legacy `tmux` creation with `ZTERM_TMUX=1`).
- **Native Rust Desktop Client (`z-term-gui`)**: Zero-overhead GPU-rendered terminal (`eframe` + `alacritty_terminal`) for Ubuntu/Linux Wayland & X11 desktops connecting to local or remote `z-term` servers with full WebUI feature parity, native Wayland/X11 clipboard image & file upload, OSC 52 clipboard sync, and CJK + IME preedit alignment.
- **X11 Forwarding (`ssh -X` style, opt-in)**: With `ZTERM_X11_FORWARD=1` on the server and X11 forwarding enabled in the desktop client's settings, sessions get a proxy `DISPLAY` (`localhost:10.0`) and GUI programs open their windows on the desktop client's screen, relayed over the existing WebSocket connection. See [X11 Forwarding](#x11-forwarding-ssh--x-style) below.
- **z-tasks MCP**: Create and operate managed PTY sessions over local stdio while watching them in either z-term client.
- **Termux Left Navigation Drawer**: Slide-out drawer (or swipe from left edge on touch devices) to view, switch, rename, close, or spawn new `Session` and `Failsafe` (`/bin/sh`) terminals.
- **Termux Extra Keys Bar**: Iconic 2-row virtual key bar (`ESC`, `/`, `-`, `HOME`, `↑`, `END`, `PGUP`, `TAB`, `CTRL`, `ALT`, `←`, `↓`, `→`, `PGDN`) with sticky single-tap (`armed`) and double-tap / long-press (`locked`) `CTRL` and `ALT` modifiers, plus `Coding / Vim` and `Compact` layouts.
- **Themes & Customization**: Termux Default (OLED black), Dracula, Tokyo Night, Gruvbox Dark, Nord, and Solarized Dark, plus font size, font family, cursor style/blink, visual bell, and Pure Termux Mode (hides the top bar).
- **Terminal Search, Scroll & Clipboard**: In-terminal find (`Ctrl+Shift+F`) with case/regex toggles, visible scrollbar + touch-drag scrolling (including alternate-screen TUIs like `less`, `vim`, `htop`, `tmux`), `Shift+PageUp`/`PageDown`/`Home`/`End`, floating `↓ Bottom` pill, clickable URLs, copy (`Ctrl+Shift+C`), and paste (`Ctrl+Shift+V`).
- **Self-Contained Assets**: All `xterm.js` scripts and CSS are served locally from `node_modules`—no external CDN required.

The browser keeps up to 20,000 scrollback lines per terminal (5,000 on coarse-pointer touch devices). On initial open or when history has wrapped, `z-termd` sends a compact rendered screen snapshot (`@xterm/headless` + `@xterm/addon-serialize`) instead of replaying hundreds of KB of redundant TUI redraws; short reconnects still use `seq`-based delta replay. Large replays are parsed in chunks and batch scrollbar updates so xterm can yield to input and rendering, resizing waits for the viewport to settle before reflowing history, and scrolling with text selected does not rebuild the clipboard text until copy is requested.

## Quick Start

### Connect a z-tasks MCP Client

Start z-term with its native daemon enabled. Configure the MCP client on that host to launch `z-term mcp` with no additional arguments. Use the installed executable's absolute path if the client has a limited PATH. For a source checkout, run `npm ci`, start z-term with `npm start`, and use `node /path/to/z-term/src/mcp.js` as the MCP command. Use the same `ZTERM_DAEMON_SOCK` for both processes when overriding the default.

After upgrading an existing installation, an already-running daemon may still be the previous version. Finish or save its active work before running `z-term restart --all` to load the new daemon. The MCP server reports an error when the running daemon lacks a capability required by the request.

| Tool | Behavior |
| --- | --- |
| `create_session` | Takes an absolute `cwd` and a unique `requestId`. Optionally takes `name`, `taskId`, `dispatcher`, `cols`, `rows`, and an executable `command` with `args`. With no command it opens the default interactive shell. Returns a stable session ID for the lifetime of the daemon session. |
| `list_sessions` | Lists managed sessions, including exited processes still available for inspection. The response includes the current daemon's `instanceId` when supported. |
| `list_session_history` | Reads saved lifecycle events even with the daemon offline. Optionally filter by `taskId` and/or `sessionId`. Set `limit` from 1 to 200 (default 50). |
| `list_review_decisions` | Lists saved human decisions, optionally filtered by `sessionId` or `taskId`. Use the decision `id` to reconcile repeated reads idempotently. Each record includes `result`, `decidedAt`, session and task identity, and optional `feedback`. |
| `read_session` | Pass `sessionId` for recent rendered text or add `since` for raw ANSI output. Continue incremental reads with `nextSeq`, and check `hasMore` and `gap`. Start with `since: 0` to read from the beginning of available history. |
| `search_session` | Search stripped scrollback text of a managed session for `query`. Optional `maxMatches`, `contextChars`, and `caseSensitive` (default `false`). Returns bounded matches with `context`, `seq`, and `contextSeq` cursors for `read_session`. |
| `send_input` | Takes `sessionId`, `requestId`, raw `text`, and optional `submit: true` to append Enter. Acknowledges writing to the PTY. Use a new request ID for each intentional write. |
| `rename_session`, `resize_session`, `restart_session`, `close_session` | Control the managed session. Closing removes it and its terminal output from the daemon. |
| `snapshot_sessions` | Save a snapshot of every daemon session (managed and personal) for later restore. |
| `restore_sessions` | Relaunch sessions from the last snapshot; sessions already present are skipped. |

To group workers by the dispatching conversation, explicitly pass `dispatcher: { agent, sessionId, label? }` when creating each worker. Use `agent: "codex"` with the manager's `CODEX_THREAD_ID`, or `agent: "agy"` with its `ANTIGRAVITY_CONVERSATION_ID`. Read the ID in the manager's tool environment. Omit `dispatcher` when the original conversation ID is unavailable. The MCP server asks for a daemon upgrade when a request includes this option and the running daemon lacks support.

The conversation ID is case-sensitive and accepts 1–128 ASCII letters, digits, dots, underscores or hyphens. The optional label accepts 1–80 characters on one line. Surrounding whitespace is trimmed from both fields. The normalized object appears in session responses, session lists and session events. A restart of the worker process keeps its session ID and dispatcher metadata. For a repeated `requestId` that refers to an existing session, changing or omitting any previously supplied dispatcher field is a conflict.

Both GUIs put personal terminals first, group managed sessions by agent and conversation ID, and collect earlier sessions without dispatcher metadata under the initially collapsed **Ungrouped** section. Group headers show the total, pending review and waiting for action counts. Each GUI remembers its group preferences locally and opens the matching group when you switch to one of its terminals.

The WebUI and native GUI support keyboard input, shortcuts, paste and viewport resizing for managed sessions through the same z-term access boundary as personal sessions. Concurrent viewers and MCP clients share one PTY input stream. GUI writes are sent once, with an error shown if the daemon rejects a write or its acknowledgment is lost. A single managed GUI input message can contain up to 1 MiB of UTF-8 text. Sessions created in either GUI are personal and accessible for control only through the ordinary z-term interface. The MCP server connects through a Unix socket restricted to the daemon's Unix account; give the MCP configuration to a client you trust to run commands as that account.

A managed title beginning with `[待複核]` opens a review strip in either GUI. Accept or request changes, with optional feedback. Each session records one decision, and both GUIs update immediately. Review records are kept in the `<daemon socket path>.reviews` directory. The stdio MCP tool reads them after the session closes or either server restarts, and while the daemon is offline.

Retry a session creation with the original options and request ID while the session exists. For an ambiguous input result, reuse the same request ID and input. The daemon remembers the latest 256 accepted input IDs per managed session. Session and request state survive MCP and web server reconnects for as long as the daemon keeps the session. A daemon restart ends its PTYs and clears that state.

#### Managed session recovery

The daemon saves managed lifecycle metadata under the configured socket path plus `.history`. The directory is private to the daemon's Unix account (0700) and each generation file is written atomically (0600). Use the same socket path in persistent storage across daemon restarts. History keeps session metadata for reconciliation and excludes launch commands and arguments, environment, credentials and terminal input/output. Each generation remains on disk until removed.

`list_session_history` returns `{ schemaVersion: 1, daemonStatus, instanceId, events, hasMore }`. An `online` response identifies the daemon that served the query. Compare its `instanceId` to `list_sessions` before reconciling live and historical state, and retry the pair if the IDs differ. An `offline` response reads disk directly. A `legacy` response indicates a running daemon without history support and reads any existing history from disk. Both statuses return `instanceId: null`. Query failures leave current state unknown.

Events are newest first in write order. Use narrower filters if `hasMore` is true. Each event includes `type`, `at` (UTC ISO 8601), `instanceId` (owning generation), `sessionId`, `taskId`, `requestId`, `cwd`, `name`, `index`, and `dispatcher`. Omitted task and dispatcher fields are recorded as `null`. Event types are `created`, `renamed`, `restarted`, and `ended`. For process state, consider lifecycle events and the current live snapshot. A rename can follow a worker exit.

- `manual_close` records explicit removal through `close_session`.
- `worker_exit` includes `exitCode` and `signal` (null for an ordinary exit). The session can remain in the live list as exited. A successful `restart_session` records `restarted` under the same session ID.
- `restart_failed` records a failed restart after the prior running worker was stopped.
- `daemon_shutdown` records a graceful daemon stop for a running worker. Prior worker exits retain their original reason.
- `daemon_replaced` records that a new generation found a previously running worker without a saved end event. Its `at` is when the replacement observed the gap. The original end time and cause are unknown. Before the new daemon starts, an offline query can still show only the last saved events.

#### Shutdown snapshot and restore

`z-term shutdown` first saves a snapshot of every session — managed workers and personal terminals, including legacy `tmux` personal sessions — then stops the server and daemon. The daemon also saves the same snapshot automatically whenever it shuts down gracefully (for example during a machine shutdown via systemd), so an explicit `shutdown` is only needed to stop z-term while the machine keeps running. The snapshot lives at `<daemon socket path>.snapshot.json` (0600, written atomically) and records each session's launch command and arguments, extra environment, working directory, size, title/status, task and dispatcher metadata, review decision, alive/exited state with exit code, and the last 32K characters of terminal output. Unlike the lifecycle history, it intentionally contains launch details, so treat the file as private.

After a reboot, `z-term restore` starts z-term if needed and relaunches every session from the last snapshot under its original session ID and title: running sessions start again with their saved command (the previous output tail is shown above the new output), exited sessions return as inspectable placeholders that `restart_session` can revive, and sessions already present are skipped, so restore is safe to run twice. `tmux` personal sessions come back as shells in their saved working directory; the program that was running inside them is recorded as `lastCommand` in the snapshot but not relaunched. Restoring a worker relaunches its original command — it does not resume the agent's native conversation; the manager still decides whether and how to continue the task.

For the first cutover from a legacy daemon, take a manager snapshot of its active managed sessions and agent conversation IDs before stopping it. Legacy sessions have no historical lifecycle records to backfill. After the approved cutover, query the new daemon's live sessions, saved history and review decisions, then reconcile those results with the snapshot and the manager's task records. Continuing an agent conversation uses a new PTY launched by the manager.

### One-Line Install (Linux)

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

If Node.js >= 20.8 or build tools are not installed on Linux, `install.sh` automatically bootstraps an isolated Node.js 24 runtime under `~/.local/share/z-term/runtime` without `sudo` and installs the `z-term` CLI into `~/.local/bin/z-term`.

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
z-term shutdown         # Snapshot all sessions, then stop server and daemon
z-term restore          # Relaunch sessions from the last snapshot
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

## Native Desktop Client (`z-term-gui`, Rust)

`z-term-gui` is a native Linux (Wayland & X11) GPU-accelerated desktop client (`clients/rust-gui`, built with `eframe` + `alacritty_terminal`) that connects over HTTP REST + WebSockets (`snapshot=1` + `since` delta) to any local or remote `z-term` server.

### Standalone One-Line Install (GUI Only — Linux `x64` / `arm64`)

Use this on laptops or workstations connecting to a remote `z-term` server. It installs **only** the desktop client—no Node.js, server, `z-termd`, or `systemd` service is installed:

```bash
curl -fsSL https://raw.githubusercontent.com/zzlee/z-term/main/install-gui.sh | sh
```

Uninstall standalone GUI client + desktop launcher entry:

```bash
curl -fsSL https://raw.githubusercontent.com/zzlee/z-term/main/install-gui.sh | ZTERM_UNINSTALL=1 sh
```

What `install-gui.sh` does:
- Downloads the prebuilt `z-term-gui-linux-x64` / `z-term-gui-linux-arm64` binary from GitHub Releases, verifies its `.sha256` checksum, and installs it to `~/.local/bin/z-term-gui`.
- Creates a desktop application entry at `~/.local/share/applications/z-term-gui.desktop` (set `ZTERM_DESKTOP_ENTRY=0` to skip).
- Optional overrides: `ZTERM_VERSION=v1.1.11`, `ZTERM_BIN_DIR`, `ZTERM_DESKTOP_ENTRY=0`, `ZTERM_UNINSTALL=1`.
- If no matching prebuilt GitHub Release binary is available and `cargo` is installed locally, `install-gui.sh` automatically builds `clients/rust-gui` from source.

### Install Together with `z-term` Server CLI

On a Linux desktop (`DISPLAY` or `WAYLAND_DISPLAY` set), `install.sh` and `z-term update` automatically install `z-term-gui` alongside `z-term` (force with `ZTERM_INSTALL_GUI=1`, disable with `ZTERM_INSTALL_GUI=0`):

```bash
ZTERM_INSTALL_GUI=1 z-term update
z-term gui --url https://your-server.ts.net:7681
```

### Build from Source

```bash
cargo build --release --manifest-path clients/rust-gui/Cargo.toml
install -Dm755 clients/rust-gui/target/release/z-term-gui ~/.local/bin/z-term-gui
```

### Running & Configuration

```bash
z-term-gui --url https://your-server.ts.net:7681 --token my-secret
```

- `--url` (or `ZTERM_URL`): `z-term` backend HTTP/HTTPS base URL (defaults to `~/.config/z-term/gui.json` or `http://127.0.0.1:7681`).
- `--token` (or `ZTERM_TOKEN`): Optional access token if the server sets `ZTERM_TOKEN` (can also be entered in the UI auth modal).
- Settings and recent server bookmarks are saved in `~/.config/z-term/gui.json`.

### Desktop Features & Default Shortcuts

- **Clipboard & File Upload**: GNOME Wayland (`wl_data_device`) & X11 clipboard screenshot/image and `text/uri-list` file paste upload (`POST /api/upload`), OSC 52 remote-to-local clipboard sync, native file picker (`Upload` button / right-click menu via `zenity`/`kdialog`), and drag-and-drop upload.
- **Full WebUI Feature Parity**: Multi-session sidebar (click to switch, `✎` rename, `✕` close, `↻` restart exited), Termux Extra Keys bar (`default` / `coding` / `compact`, sticky `SHIFT`/`CTRL`/`ALT`), CJK + IME preedit alignment (including hidden-cursor TUIs like `pi`), all 6 themes, monospace font presets, visual bell toggle, TUI mouse passthrough (`Shift` override), `Ctrl+Click` URL opening, in-terminal search (`Ctrl+Shift+F`), interactive shortcut recorder, `Esc` to close dialogs, and bilingual `zh-TW`/`en` UI.

| Action | Default Shortcut |
| --- | --- |
| New terminal session | `Ctrl+Shift+T` |
| Previous / Next session | `Ctrl+Shift+Left` / `Ctrl+Shift+Right` |
| Switch to session 1–9 | `Ctrl+Shift+1..9` or `Alt+1..9` |
| Copy selection / Paste (text, image, file) | `Ctrl+Shift+C` / `Ctrl+Shift+V` |
| Find in terminal | `Ctrl+Shift+F` |
| Toggle sidebar / Pure mode / Extra Keys | `Ctrl+B` / `Ctrl+Shift+M` / `Ctrl+Shift+K` |
| Zoom In / Out / Reset | `Ctrl+=` / `Ctrl+-` / `Ctrl+0` |
| Scroll PageUp / PageDown / Top / Bottom | `Shift+PageUp` / `PageDown` / `Home` / `End` |

### X11 Forwarding (`ssh -X` style)

GUI programs in a session normally cannot open a window: `z-termd` is a
service with no graphical session, and on a headless server there is no
display at all. X11 forwarding works like `ssh -X`:

1. On the server, enable it and restart z-term (daemon included, since new
   sessions need the injected `DISPLAY`):
   ```bash
   ZTERM_X11_FORWARD=1 z-term update   # persists in ~/.local/share/z-term/env
   ```
   The server listens on a loopback proxy display (`localhost:10.0`,
   change the starting number with `ZTERM_X11_DISPLAY`), generates a fake
   `MIT-MAGIC-COOKIE-1`, and injects `DISPLAY`/`XAUTHORITY` into new
   sessions. Existing sessions are unaffected; open a new one.
2. In `z-term-gui` settings, enable **X11 forwarding**. The client registers
   with the server; when a GUI program connects to the proxy display, the
   client verifies the fake cookie, swaps in its real local cookie, and
   relays the X protocol to its local X server. The window appears on the
   desktop client's screen.

Notes and limits, same as `ssh -X`:

- Only the Rust desktop client can relay (a browser cannot reach the local
  X socket). With no client connected, GUI programs fail fast.
- Closing the desktop client breaks the X connections, so GUI programs
  usually exit; the terminal session itself is unaffected.
- X11 only: Wayland-native programs must use their X11 backend
  (e.g. `QT_QPA_PLATFORM=xcb`, `GDK_BACKEND=x11`).
- This is a trusted channel (like `ssh -Y`): programs in server sessions
  get full access to the desktop client's X server. That is why both sides
  are opt-in.
- `GET /api/health` reports `x11Forward`, `x11Display`, and
  `x11ClientConnected` for diagnostics.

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
cargo test --manifest-path clients/rust-gui/Cargo.toml
```
