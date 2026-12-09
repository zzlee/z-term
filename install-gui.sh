#!/bin/sh
set -eu

ZTERM_REPO="${ZTERM_REPO:-zzlee/z-term}"
ZTERM_REF="${ZTERM_REF:-main}"
ZTERM_VERSION="${ZTERM_VERSION:-}"
ZTERM_BIN_DIR="${ZTERM_BIN_DIR:-$HOME/.local/bin}"
ZTERM_GUI_BIN="${ZTERM_GUI_BIN:-}"
ZTERM_LOCAL_DIR="${ZTERM_LOCAL_DIR:-}"
ZTERM_DESKTOP_ENTRY="${ZTERM_DESKTOP_ENTRY:-1}"
ZTERM_UNINSTALL="${ZTERM_UNINSTALL:-0}"

log() {
  printf '[z-term-gui] %s\n' "$*"
}

fail() {
  printf '[z-term-gui] Error: %s\n' "$*" >&2
  exit 1
}

GUI_TARGET="$ZTERM_BIN_DIR/z-term-gui"
XDG_DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}"
DESKTOP_FILE="${XDG_DATA_DIR}/applications/z-term-gui.desktop"

if [ "$ZTERM_UNINSTALL" = "1" ]; then
  rm -f "$GUI_TARGET" "$DESKTOP_FILE"
  log "Uninstalled z-term-gui."
  exit 0
fi

uname_s="$(uname -s)"
case "$uname_s" in
  Linux) OS=linux ;;
  *) fail "z-term-gui standalone installer supports Linux (detected: $uname_s)." ;;
esac

uname_m="$(uname -m)"
case "$uname_m" in
  x86_64|amd64) ARCH=x64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) fail "Unsupported CPU architecture: $uname_m" ;;
esac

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

verify_sha256() {
  file="$1"
  sum_file="$2"
  expected="$(awk 'NR==1 {print tolower($1)}' "$sum_file" 2>/dev/null || true)"
  [ -n "$expected" ] || return 1
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$file" | awk '{print tolower($1)}')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$file" | awk '{print tolower($1)}')"
  else
    return 0
  fi
  [ "$expected" = "$actual" ]
}

install_gui_binary() {
  src_bin="$1"
  mkdir -p "$ZTERM_BIN_DIR"
  cp "$src_bin" "${GUI_TARGET}.tmp.$$"
  chmod 755 "${GUI_TARGET}.tmp.$$"
  mv -f "${GUI_TARGET}.tmp.$$" "$GUI_TARGET"
}

WORK_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT INT TERM

if [ -n "$ZTERM_GUI_BIN" ]; then
  [ -f "$ZTERM_GUI_BIN" ] && [ -s "$ZTERM_GUI_BIN" ] || fail "GUI binary not found or empty: $ZTERM_GUI_BIN"
  install_gui_binary "$ZTERM_GUI_BIN"
elif [ -n "$ZTERM_LOCAL_DIR" ]; then
  local_rel="$ZTERM_LOCAL_DIR/clients/rust-gui/target/release/z-term-gui"
  if [ -x "$local_rel" ] && [ -s "$local_rel" ]; then
    install_gui_binary "$local_rel"
  elif command -v cargo >/dev/null 2>&1 && [ -f "$ZTERM_LOCAL_DIR/clients/rust-gui/Cargo.toml" ]; then
    log "Building z-term-gui from local source..."
    cargo build --release --manifest-path "$ZTERM_LOCAL_DIR/clients/rust-gui/Cargo.toml"
    [ -x "$local_rel" ] || fail "cargo build succeeded but binary missing at $local_rel"
    install_gui_binary "$local_rel"
  else
    fail "No built binary at $local_rel and cargo is not available."
  fi
else
  if [ -n "$ZTERM_VERSION" ] && [ "$ZTERM_VERSION" != "latest" ]; then
    gui_url="https://github.com/${ZTERM_REPO}/releases/download/${ZTERM_VERSION}/z-term-gui-${OS}-${ARCH}"
    sha_url="${gui_url}.sha256"
  else
    gui_url="https://github.com/${ZTERM_REPO}/releases/latest/download/z-term-gui-${OS}-${ARCH}"
    sha_url="${gui_url}.sha256"
  fi

  gui_dl="$WORK_DIR/z-term-gui"
  sha_dl="$WORK_DIR/z-term-gui.sha256"

  log "Downloading z-term-gui (${OS}-${ARCH})..."
  if download_file "$gui_url" "$gui_dl" 2>/dev/null && [ -s "$gui_dl" ]; then
    if download_file "$sha_url" "$sha_dl" 2>/dev/null && [ -s "$sha_dl" ]; then
      verify_sha256 "$gui_dl" "$sha_dl" || fail "SHA-256 checksum mismatch for z-term-gui."
      log "Verified SHA-256 checksum."
    fi
    install_gui_binary "$gui_dl"
  elif command -v cargo >/dev/null 2>&1 && command -v tar >/dev/null 2>&1; then
    src_archive="$WORK_DIR/z-term-src.tar.gz"
    src_dir="$WORK_DIR/src"
    mkdir -p "$src_dir"
    if [ -n "$ZTERM_VERSION" ] && [ "$ZTERM_VERSION" != "latest" ]; then
      src_url="https://github.com/${ZTERM_REPO}/archive/refs/tags/${ZTERM_VERSION}.tar.gz"
    else
      src_url="https://github.com/${ZTERM_REPO}/archive/refs/heads/${ZTERM_REF}.tar.gz"
    fi
    log "Prebuilt release not found; building z-term-gui from source with cargo..."
    download_file "$src_url" "$src_archive"
    tar -xzf "$src_archive" -C "$src_dir"
    manifest=""
    for candidate in "$src_dir"/*; do
      if [ -f "$candidate/clients/rust-gui/Cargo.toml" ]; then
        manifest="$candidate/clients/rust-gui/Cargo.toml"
        bin_out="$candidate/clients/rust-gui/target/release/z-term-gui"
        break
      fi
    done
    [ -n "$manifest" ] || fail "clients/rust-gui/Cargo.toml not found in source archive."
    cargo build --release --manifest-path "$manifest"
    [ -x "$bin_out" ] || fail "cargo build failed to produce z-term-gui."
    install_gui_binary "$bin_out"
  else
    fail "Prebuilt z-term-gui not found at ${gui_url}, and cargo is not installed for source builds."
  fi
fi

DESKTOP_INSTALLED=0
if [ "$ZTERM_DESKTOP_ENTRY" = "1" ]; then
  mkdir -p "${XDG_DATA_DIR}/applications"
  cat >"${DESKTOP_FILE}.tmp.$$" <<EOF
[Desktop Entry]
Type=Application
Name=z-term GUI
Comment=Native GPU terminal client for z-term
Exec=${GUI_TARGET}
Terminal=false
Categories=System;TerminalEmulator;
EOF
  chmod 644 "${DESKTOP_FILE}.tmp.$$"
  mv -f "${DESKTOP_FILE}.tmp.$$" "$DESKTOP_FILE"
  DESKTOP_INSTALLED=1
fi

printf '\n'
log "Installed z-term-gui successfully!"
printf '  GUI binary    : %s\n' "$GUI_TARGET"
if [ "$DESKTOP_INSTALLED" -eq 1 ]; then
  printf '  Desktop entry : %s\n' "$DESKTOP_FILE"
fi

case ":${PATH:-}:" in
  *":$ZTERM_BIN_DIR:"*) ;;
  *)
    printf '\nNote: %s is not in your PATH. Run:\n' "$ZTERM_BIN_DIR"
    printf '  export PATH="%s:$PATH"\n' "$ZTERM_BIN_DIR"
    ;;
esac

printf '\nUsage:\n'
printf '  %s --url https://your-server:7681\n' "$GUI_TARGET"
printf '  Uninstall: curl -fsSL https://raw.githubusercontent.com/%s/%s/install-gui.sh | ZTERM_UNINSTALL=1 sh\n' \
  "$ZTERM_REPO" "$ZTERM_REF"
