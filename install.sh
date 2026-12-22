#!/bin/sh
set -eu

ZTERM_REPO="${ZTERM_REPO:-zzlee/z-term}"
ZTERM_REF="${ZTERM_REF:-main}"
ZTERM_VERSION="${ZTERM_VERSION:-}"
ZTERM_ARCHIVE="${ZTERM_ARCHIVE:-}"
ZTERM_LOCAL_DIR="${ZTERM_LOCAL_DIR:-}"

ZTERM_HOME="${ZTERM_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/z-term}"
ZTERM_BIN_DIR="${ZTERM_BIN_DIR:-$HOME/.local/bin}"
ZTERM_STATE_DIR="${ZTERM_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/z-term}"
ZTERM_DAEMON_SOCK="${ZTERM_DAEMON_SOCK:-$ZTERM_STATE_DIR/daemon.sock}"
ZTERM_UPLOAD_DIR="${ZTERM_UPLOAD_DIR:-$ZTERM_STATE_DIR/uploads}"
ZTERM_HOST="${ZTERM_HOST:-127.0.0.1}"
ZTERM_PORT="${ZTERM_PORT:-7681}"
ZTERM_TOKEN="${ZTERM_TOKEN:-}"
ZTERM_NO_START="${ZTERM_NO_START:-0}"
ZTERM_NO_SYSTEMD="${ZTERM_NO_SYSTEMD:-0}"
ZTERM_INSTALL_GUI="${ZTERM_INSTALL_GUI:-auto}"
ZTERM_X11_FORWARD="${ZTERM_X11_FORWARD:-0}"
ZTERM_X11_DISPLAY="${ZTERM_X11_DISPLAY:-10}"

log() {
  printf '[z-term] %s\n' "$*"
}

fail() {
  printf '[z-term] Error: %s\n' "$*" >&2
  exit 1
}

sh_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

uname_s="$(uname -s)"
case "$uname_s" in
  Linux) OS=linux ;;
  *) fail "Unsupported operating system: $uname_s" ;;
esac

uname_m="$(uname -m)"
case "$uname_m" in
  x86_64|amd64) ARCH=x64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) fail "Unsupported CPU architecture: $uname_m" ;;
esac

if ! command -v tar >/dev/null 2>&1; then
  fail "tar is required to install z-term."
fi

download_file() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$url" -o "$dest"
    return $?
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
    return $?
  else
    fail "curl or wget is required to download release artifacts."
  fi
}

WORK_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT INT TERM

EXTRACT_DIR="$WORK_DIR/extract"
mkdir -p "$EXTRACT_DIR"
SRC_DIR=""

if [ -n "$ZTERM_ARCHIVE" ]; then
  [ -f "$ZTERM_ARCHIVE" ] || fail "Archive not found: $ZTERM_ARCHIVE"
  log "Extracting local archive $ZTERM_ARCHIVE..."
  tar -xzf "$ZTERM_ARCHIVE" -C "$EXTRACT_DIR"
elif [ -n "$ZTERM_LOCAL_DIR" ]; then
  [ -f "$ZTERM_LOCAL_DIR/package.json" ] || fail "Invalid local source dir: $ZTERM_LOCAL_DIR"
  log "Staging from local directory $ZTERM_LOCAL_DIR..."
  SRC_DIR="$EXTRACT_DIR/z-term"
  mkdir -p "$SRC_DIR"
  cp "$ZTERM_LOCAL_DIR/package.json" "$ZTERM_LOCAL_DIR/package-lock.json" \
    "$ZTERM_LOCAL_DIR/server.js" "$ZTERM_LOCAL_DIR/daemon.js" "$SRC_DIR/"
  [ -f "$ZTERM_LOCAL_DIR/README.md" ] && cp "$ZTERM_LOCAL_DIR/README.md" "$SRC_DIR/"
  cp -R "$ZTERM_LOCAL_DIR/src" "$ZTERM_LOCAL_DIR/public" "$ZTERM_LOCAL_DIR/bin" "$SRC_DIR/"
  [ -d "$ZTERM_LOCAL_DIR/docs" ] && cp -R "$ZTERM_LOCAL_DIR/docs" "$SRC_DIR/"
  [ -d "$ZTERM_LOCAL_DIR/node_modules" ] && cp -R "$ZTERM_LOCAL_DIR/node_modules" "$SRC_DIR/"
  if [ -x "$ZTERM_LOCAL_DIR/clients/rust-gui/target/release/z-term-gui" ]; then
    cp "$ZTERM_LOCAL_DIR/clients/rust-gui/target/release/z-term-gui" "$SRC_DIR/bin/z-term-gui"
    chmod +x "$SRC_DIR/bin/z-term-gui"
  fi
else
  archive_file="$WORK_DIR/z-term.tar.gz"
  downloaded=0

  if [ -n "$ZTERM_VERSION" ]; then
    if [ "$ZTERM_VERSION" = "latest" ]; then
      rel_url="https://github.com/${ZTERM_REPO}/releases/latest/download/z-term-${OS}-${ARCH}.tar.gz"
    else
      rel_url="https://github.com/${ZTERM_REPO}/releases/download/${ZTERM_VERSION}/z-term-${OS}-${ARCH}.tar.gz"
    fi
    log "Downloading z-term release (${ZTERM_VERSION}, ${OS}-${ARCH})..."
    if download_file "$rel_url" "$archive_file" 2>/dev/null; then
      downloaded=1
    elif [ "$ZTERM_VERSION" != "latest" ]; then
      tag_url="https://github.com/${ZTERM_REPO}/archive/refs/tags/${ZTERM_VERSION}.tar.gz"
      log "Prebuilt release not found; downloading source tag ${ZTERM_VERSION}..."
      if download_file "$tag_url" "$archive_file"; then
        downloaded=1
      fi
    fi
  else
    if [ "$ZTERM_REF" = "main" ]; then
      rel_url="https://github.com/${ZTERM_REPO}/releases/latest/download/z-term-${OS}-${ARCH}.tar.gz"
      if download_file "$rel_url" "$archive_file" 2>/dev/null; then
        log "Downloaded prebuilt release (${OS}-${ARCH})."
        downloaded=1
      fi
    fi
    if [ "$downloaded" -eq 0 ]; then
      branch_url="https://github.com/${ZTERM_REPO}/archive/refs/heads/${ZTERM_REF}.tar.gz"
      tag_url="https://github.com/${ZTERM_REPO}/archive/refs/tags/${ZTERM_REF}.tar.gz"
      log "Downloading z-term source (${ZTERM_REPO}@${ZTERM_REF})..."
      if download_file "$branch_url" "$archive_file" 2>/dev/null || download_file "$tag_url" "$archive_file"; then
        downloaded=1
      fi
    fi
  fi

  [ "$downloaded" -eq 1 ] || fail "Failed to download z-term from GitHub (${ZTERM_REPO})."
  tar -xzf "$archive_file" -C "$EXTRACT_DIR"
fi

if [ -z "$SRC_DIR" ]; then
  if [ -f "$EXTRACT_DIR/package.json" ]; then
    SRC_DIR="$EXTRACT_DIR"
  else
    for candidate in "$EXTRACT_DIR"/*; do
      if [ -f "$candidate/package.json" ]; then
        SRC_DIR="$candidate"
        break
      fi
    done
  fi
fi

[ -n "$SRC_DIR" ] && [ -f "$SRC_DIR/package.json" ] || fail "Extracted archive does not contain package.json."

node_version_ok() {
  bin="$1"
  [ -n "$bin" ] && [ -x "$bin" ] || return 1
  "$bin" -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 20 || (major === 20 && minor >= 8) ? 0 : 1)' >/dev/null 2>&1
}

node_pty_ok() {
  bin="$1"
  app_dir="$2"
  [ -d "$app_dir/node_modules/node-pty" ] || return 1
  (cd "$app_dir" && "$bin" -e "import('node-pty').then(() => process.exit(0)).catch(() => process.exit(1))" >/dev/null 2>&1)
}

has_build_tools() {
  command -v python3 >/dev/null 2>&1 &&
    command -v make >/dev/null 2>&1 &&
    (command -v c++ >/dev/null 2>&1 || command -v g++ >/dev/null 2>&1 || command -v clang++ >/dev/null 2>&1)
}

bootstrap_micromamba_runtime() {
  runtime_dir="$ZTERM_HOME/runtime"
  env_dir="$runtime_dir/envs/zterm"
  if [ -x "$env_dir/bin/node" ] && [ -x "$env_dir/bin/npm" ] && node_version_ok "$env_dir/bin/node"; then
    return 0
  fi

  case "$ARCH" in
    x64) mamba_platform="linux-64" ;;
    arm64) mamba_platform="linux-aarch64" ;;
    *) fail "Micromamba bootstrap is unsupported on architecture: $ARCH" ;;
  esac

  if ! command -v bzip2 >/dev/null 2>&1; then
    fail "Node.js >= 20.8 or bzip2 (for isolated runtime bootstrap) is required."
  fi

  log "Bootstrapping isolated Node.js 24 + build toolchain into $runtime_dir (no sudo)..."
  mkdir -p "$runtime_dir/bin"
  mm_archive="$WORK_DIR/micromamba.tar.bz2"
  download_file "https://micro.mamba.pm/api/micromamba/${mamba_platform}/latest" "$mm_archive"
  tar -xjf "$mm_archive" -C "$runtime_dir" bin/micromamba

  MAMBA_ROOT_PREFIX="$runtime_dir" "$runtime_dir/bin/micromamba" create -y \
    --override-channels -c conda-forge -n zterm \
    'nodejs=24' 'python=3.12' make cxx-compiler
}

NODE_BIN="${ZTERM_NODE_BIN:-}"
if ! node_version_ok "$NODE_BIN"; then
  if node_version_ok "$ZTERM_HOME/runtime/envs/zterm/bin/node"; then
    NODE_BIN="$ZTERM_HOME/runtime/envs/zterm/bin/node"
  else
    sys_node="$(command -v node 2>/dev/null || true)"
    if node_version_ok "$sys_node"; then
      NODE_BIN="$sys_node"
    else
      NODE_BIN=""
    fi
  fi
fi

if [ -n "$NODE_BIN" ] && node_pty_ok "$NODE_BIN" "$SRC_DIR"; then
  log "Verified bundled dependencies with $NODE_BIN."
else
  if [ -n "$NODE_BIN" ] && command -v npm >/dev/null 2>&1 && has_build_tools; then
    log "Installing production dependencies with system Node.js ($NODE_BIN)..."
    (cd "$SRC_DIR" && npm ci --omit=dev)
  else
    bootstrap_micromamba_runtime
    NODE_BIN="$ZTERM_HOME/runtime/envs/zterm/bin/node"
    NPM_BIN="$ZTERM_HOME/runtime/envs/zterm/bin/npm"
    log "Installing production dependencies with isolated Node.js 24..."
    (
      cd "$SRC_DIR" &&
        PATH="$ZTERM_HOME/runtime/envs/zterm/bin:$PATH" \
        npm_package_config_node_gyp_nodedir="$ZTERM_HOME/runtime/envs/zterm" \
        "$NPM_BIN" ci --omit=dev
    )
  fi

  node_pty_ok "$NODE_BIN" "$SRC_DIR" || fail "node-pty failed native verification after installation."
fi

mkdir -p "$ZTERM_HOME" "$ZTERM_BIN_DIR" "$ZTERM_STATE_DIR" "$ZTERM_UPLOAD_DIR"
chmod 700 "$ZTERM_STATE_DIR" "$ZTERM_UPLOAD_DIR" 2>/dev/null || true

APP_DIR="$ZTERM_HOME/app"
APP_TMP="$ZTERM_HOME/app.new.$$"
rm -rf "$APP_TMP"
mkdir -p "$APP_TMP"

cp "$SRC_DIR/package.json" "$SRC_DIR/package-lock.json" "$SRC_DIR/server.js" "$SRC_DIR/daemon.js" "$APP_TMP/"
[ -f "$SRC_DIR/README.md" ] && cp "$SRC_DIR/README.md" "$APP_TMP/"
cp -R "$SRC_DIR/src" "$SRC_DIR/public" "$SRC_DIR/bin" "$SRC_DIR/node_modules" "$APP_TMP/"
[ -d "$SRC_DIR/docs" ] && cp -R "$SRC_DIR/docs" "$APP_TMP/"
[ -f "$SRC_DIR/.zterm-release" ] && cp "$SRC_DIR/.zterm-release" "$APP_TMP/"
chmod +x "$APP_TMP/bin/z-term"

rm -rf "$APP_DIR"
mv "$APP_TMP" "$APP_DIR"

ENV_FILE="$ZTERM_HOME/env"
{
  printf 'ZTERM_HOME=%s\n' "$(sh_quote "$ZTERM_HOME")"
  printf 'ZTERM_APP_DIR=%s\n' "$(sh_quote "$APP_DIR")"
  printf 'ZTERM_BIN_DIR=%s\n' "$(sh_quote "$ZTERM_BIN_DIR")"
  printf 'ZTERM_STATE_DIR=%s\n' "$(sh_quote "$ZTERM_STATE_DIR")"
  printf 'ZTERM_DAEMON_SOCK=%s\n' "$(sh_quote "$ZTERM_DAEMON_SOCK")"
  printf 'ZTERM_UPLOAD_DIR=%s\n' "$(sh_quote "$ZTERM_UPLOAD_DIR")"
  printf 'ZTERM_NODE_BIN=%s\n' "$(sh_quote "$NODE_BIN")"
  printf 'ZTERM_HOST=%s\n' "$(sh_quote "$ZTERM_HOST")"
  printf 'ZTERM_PORT=%s\n' "$(sh_quote "$ZTERM_PORT")"
  printf 'ZTERM_TOKEN=%s\n' "$(sh_quote "$ZTERM_TOKEN")"
  printf 'ZTERM_REPO=%s\n' "$(sh_quote "$ZTERM_REPO")"
  printf 'ZTERM_REF=%s\n' "$(sh_quote "$ZTERM_REF")"
  printf 'ZTERM_NO_SYSTEMD=%s\n' "$(sh_quote "$ZTERM_NO_SYSTEMD")"
  printf 'ZTERM_INSTALL_GUI=%s\n' "$(sh_quote "$ZTERM_INSTALL_GUI")"
  printf 'ZTERM_X11_FORWARD=%s\n' "$(sh_quote "$ZTERM_X11_FORWARD")"
  printf 'ZTERM_X11_DISPLAY=%s\n' "$(sh_quote "$ZTERM_X11_DISPLAY")"
} >"$ENV_FILE"
chmod 600 "$ENV_FILE"

CLI_TARGET="$ZTERM_BIN_DIR/z-term"
ZTERM_HOME_VAL="$ZTERM_HOME" awk '
  {
    idx = index($0, "__ZTERM_HOME__");
    if (idx > 0) {
      print substr($0, 1, idx - 1) ENVIRON["ZTERM_HOME_VAL"] substr($0, idx + 14);
    } else {
      print;
    }
  }
' "$APP_DIR/bin/z-term" >"${CLI_TARGET}.tmp.$$"
chmod 755 "${CLI_TARGET}.tmp.$$"
mv "${CLI_TARGET}.tmp.$$" "$CLI_TARGET"

GUI_INSTALLED=0
GUI_TARGET="$ZTERM_BIN_DIR/z-term-gui"
install_gui_binary() {
  src_bin="$1"
  cp "$src_bin" "${GUI_TARGET}.tmp.$$"
  chmod 755 "${GUI_TARGET}.tmp.$$"
  mv -f "${GUI_TARGET}.tmp.$$" "$GUI_TARGET"
  GUI_INSTALLED=1
}

if [ "$ZTERM_INSTALL_GUI" != "0" ]; then
  if [ -f "$SRC_DIR/bin/z-term-gui" ]; then
    install_gui_binary "$SRC_DIR/bin/z-term-gui"
  elif [ -z "$ZTERM_ARCHIVE" ] && [ -z "$ZTERM_LOCAL_DIR" ] && [ "$OS" = "linux" ]; then
    should_try_gui=0
    if [ "$ZTERM_INSTALL_GUI" = "1" ]; then
      should_try_gui=1
    elif [ "$ZTERM_INSTALL_GUI" = "auto" ]; then
      if [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ] || [ -x "$GUI_TARGET" ]; then
        should_try_gui=1
      fi
    fi
    if [ "$should_try_gui" -eq 1 ]; then
      if [ -n "$ZTERM_VERSION" ] && [ "$ZTERM_VERSION" != "latest" ]; then
        gui_url="https://github.com/${ZTERM_REPO}/releases/download/${ZTERM_VERSION}/z-term-gui-${OS}-${ARCH}"
      else
        gui_url="https://github.com/${ZTERM_REPO}/releases/latest/download/z-term-gui-${OS}-${ARCH}"
      fi
      gui_dl="$WORK_DIR/z-term-gui"
      if download_file "$gui_url" "$gui_dl" 2>/dev/null && [ -s "$gui_dl" ]; then
        log "Downloaded prebuilt z-term-gui (${OS}-${ARCH})."
        install_gui_binary "$gui_dl"
      elif [ "$ZTERM_INSTALL_GUI" = "1" ] && command -v cargo >/dev/null 2>&1 && [ -f "$SRC_DIR/clients/rust-gui/Cargo.toml" ]; then
        log "Building z-term-gui from source with cargo..."
        if cargo build --release --manifest-path "$SRC_DIR/clients/rust-gui/Cargo.toml" &&
          [ -x "$SRC_DIR/clients/rust-gui/target/release/z-term-gui" ]; then
          install_gui_binary "$SRC_DIR/clients/rust-gui/target/release/z-term-gui"
        else
          log "Warning: cargo build failed for z-term-gui; continuing without GUI binary."
        fi
      else
        log "Prebuilt z-term-gui not available for ${OS}-${ARCH}; skipping GUI install."
      fi
    fi
  elif [ -z "$ZTERM_ARCHIVE" ] && [ "$ZTERM_INSTALL_GUI" = "1" ] && [ "$OS" = "linux" ] &&
    command -v cargo >/dev/null 2>&1 && [ -f "$SRC_DIR/clients/rust-gui/Cargo.toml" ]; then
    log "Building z-term-gui from source with cargo..."
    if cargo build --release --manifest-path "$SRC_DIR/clients/rust-gui/Cargo.toml" &&
      [ -x "$SRC_DIR/clients/rust-gui/target/release/z-term-gui" ]; then
      install_gui_binary "$SRC_DIR/clients/rust-gui/target/release/z-term-gui"
    fi
  fi
fi

STARTED_MODE=""
if [ "$ZTERM_NO_START" != "1" ]; then
  if [ "$OS" = "linux" ] &&
    [ "$ZTERM_NO_SYSTEMD" != "1" ] &&
    command -v systemctl >/dev/null 2>&1 &&
    systemctl --user show-environment >/dev/null 2>&1; then
    unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
    mkdir -p "$unit_dir"
    cat >"$unit_dir/z-term.service" <<EOF
[Unit]
Description=z-term WebUI terminal
After=network.target

[Service]
Type=simple
ExecStart=${CLI_TARGET} run
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
EOF
    systemctl --user daemon-reload
    systemctl --user enable z-term.service >/dev/null 2>&1 || true
    ZTERM_NO_SYSTEMD=0 "$CLI_TARGET" restart
    STARTED_MODE="systemd"
  else
    ZTERM_NO_SYSTEMD=1 "$CLI_TARGET" restart
    STARTED_MODE="background"
  fi
fi

display_host="${ZTERM_HOST%%,*}"
case "$display_host" in
  ""|0.0.0.0|::) display_host="127.0.0.1" ;;
esac

printf '\n'
log "Installed successfully!"
printf '  App directory : %s\n' "$APP_DIR"
printf '  CLI binary    : %s\n' "$CLI_TARGET"
if [ "$GUI_INSTALLED" -eq 1 ]; then
  printf '  GUI binary    : %s\n' "$GUI_TARGET"
fi
printf '  Config env    : %s\n' "$ENV_FILE"
if [ -n "$STARTED_MODE" ]; then
  printf '  Running URL   : http://%s:%s (%s)\n' "$display_host" "$ZTERM_PORT" "$STARTED_MODE"
fi

case ":${PATH:-}:" in
  *":$ZTERM_BIN_DIR:"*) ;;
  *)
    printf '\nNote: %s is not in your PATH. Run:\n' "$ZTERM_BIN_DIR"
    printf '  export PATH="%s:$PATH"\n' "$ZTERM_BIN_DIR"
    ;;
esac

printf '\nUseful commands:\n'
printf '  %s status | logs | restart | stop | update | uninstall\n' "$CLI_TARGET"
printf '  Optional Tailscale HTTPS: tailscale serve --bg --https=%s http://%s:%s\n' "$ZTERM_PORT" "$display_host" "$ZTERM_PORT"
