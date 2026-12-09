#!/bin/sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
ROOT_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"

OUT_DIR="$ROOT_DIR/dist"
VERSION=""
REUSE_NODE_MODULES=0
WITH_GUI=0
GUI_BIN=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --out)
      OUT_DIR="$2"
      shift 2
      ;;
    --version)
      VERSION="$2"
      shift 2
      ;;
    --reuse-node-modules)
      REUSE_NODE_MODULES=1
      shift
      ;;
    --with-gui)
      WITH_GUI=1
      shift
      ;;
    --gui-bin)
      GUI_BIN="$2"
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
Usage: build-release.sh [--out <dir>] [--version <ver>] [--reuse-node-modules] [--with-gui] [--gui-bin <path>]
EOF
      exit 0
      ;;
    *)
      printf 'Unknown option: %s\n' "$1" >&2
      exit 1
      ;;
  esac
done

uname_s="$(uname -s)"
case "$uname_s" in
  Linux) OS=linux ;;
  Darwin) OS=darwin ;;
  *)
    printf 'Unsupported OS: %s\n' "$uname_s" >&2
    exit 1
    ;;
esac

uname_m="$(uname -m)"
case "$uname_m" in
  x86_64|amd64) ARCH=x64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *)
    printf 'Unsupported architecture: %s\n' "$uname_m" >&2
    exit 1
    ;;
esac

if ! command -v node >/dev/null 2>&1; then
  printf 'Error: node is required to build a release archive.\n' >&2
  exit 1
fi

if [ -z "$VERSION" ]; then
  VERSION="$(node -e "process.stdout.write(require(process.argv[1]).version)" "$ROOT_DIR/package.json")"
fi
NODE_MAJOR="$(node -e "process.stdout.write(process.versions.node.split('.')[0])")"
NODE_ABI="$(node -e "process.stdout.write(String(process.versions.modules))")"

mkdir -p "$OUT_DIR"
OUT_ABS="$(CDPATH= cd -- "$OUT_DIR" && pwd)"

WORK_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT INT TERM

STAGE_DIR="$WORK_DIR/z-term"
mkdir -p "$STAGE_DIR"

cp "$ROOT_DIR/package.json" "$ROOT_DIR/package-lock.json" "$ROOT_DIR/server.js" "$ROOT_DIR/daemon.js" "$STAGE_DIR/"
[ -f "$ROOT_DIR/README.md" ] && cp "$ROOT_DIR/README.md" "$STAGE_DIR/"
cp -R "$ROOT_DIR/src" "$ROOT_DIR/public" "$ROOT_DIR/bin" "$STAGE_DIR/"
[ -d "$ROOT_DIR/docs" ] && cp -R "$ROOT_DIR/docs" "$STAGE_DIR/"
chmod +x "$STAGE_DIR/bin/z-term"

if [ -n "$GUI_BIN" ]; then
  if [ ! -f "$GUI_BIN" ]; then
    printf 'Error: GUI binary not found: %s\n' "$GUI_BIN" >&2
    exit 1
  fi
elif [ "$WITH_GUI" -eq 1 ]; then
  if ! command -v cargo >/dev/null 2>&1; then
    printf 'Error: cargo is required for --with-gui.\n' >&2
    exit 1
  fi
  cargo build --release --manifest-path "$ROOT_DIR/clients/rust-gui/Cargo.toml"
  GUI_BIN="$ROOT_DIR/clients/rust-gui/target/release/z-term-gui"
fi

if [ -n "$GUI_BIN" ]; then
  cp "$GUI_BIN" "$STAGE_DIR/bin/z-term-gui"
  chmod +x "$STAGE_DIR/bin/z-term-gui"
fi

if [ "$REUSE_NODE_MODULES" -eq 1 ] && [ -d "$ROOT_DIR/node_modules" ]; then
  cp -R "$ROOT_DIR/node_modules" "$STAGE_DIR/node_modules"
else
  (cd "$STAGE_DIR" && npm ci --omit=dev)
fi
chmod +x "$STAGE_DIR"/node_modules/node-pty/prebuilds/darwin-*/spawn-helper 2>/dev/null || true

cat >"$STAGE_DIR/.zterm-release" <<EOF
VERSION=$VERSION
OS=$OS
ARCH=$ARCH
NODE_MAJOR=$NODE_MAJOR
NODE_ABI=$NODE_ABI
EOF

ARCHIVE_NAME="z-term-${OS}-${ARCH}.tar.gz"
ARCHIVE_PATH="$OUT_ABS/$ARCHIVE_NAME"

tar -czf "$ARCHIVE_PATH" -C "$WORK_DIR" z-term

if command -v sha256sum >/dev/null 2>&1; then
  (cd "$OUT_ABS" && sha256sum "$ARCHIVE_NAME" >"${ARCHIVE_NAME}.sha256")
elif command -v shasum >/dev/null 2>&1; then
  (cd "$OUT_ABS" && shasum -a 256 "$ARCHIVE_NAME" >"${ARCHIVE_NAME}.sha256")
fi

if [ -n "$GUI_BIN" ]; then
  GUI_ASSET_NAME="z-term-gui-${OS}-${ARCH}"
  GUI_ASSET_PATH="$OUT_ABS/$GUI_ASSET_NAME"
  cp "$GUI_BIN" "$GUI_ASSET_PATH"
  chmod 755 "$GUI_ASSET_PATH"
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$OUT_ABS" && sha256sum "$GUI_ASSET_NAME" >"${GUI_ASSET_NAME}.sha256")
  elif command -v shasum >/dev/null 2>&1; then
    (cd "$OUT_ABS" && shasum -a 256 "$GUI_ASSET_NAME" >"${GUI_ASSET_NAME}.sha256")
  fi
  printf 'Built GUI binary   : %s\n' "$GUI_ASSET_PATH"
fi

printf 'Built release archive: %s\n' "$ARCHIVE_PATH"
