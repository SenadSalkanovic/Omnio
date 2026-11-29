#!/usr/bin/env bash
# Builds both Windows installers from Linux.
#
#   ./scripts/build-windows.sh              both apps
#   ./scripts/build-windows.sh client       gallery + folder sync only
#   ./scripts/build-windows.sh server       the server + admin app only
#
# Run ./scripts/dev-setup.sh --windows once first — it installs the Windows target,
# cargo-xwin (the MSVC toolchain shim) and makensis (the installer builder).
set -euo pipefail

cd "$(dirname "$0")/.."
what="${1:-both}"
target=x86_64-pc-windows-msvc

missing=false
rustup target list --installed | grep -qx "$target" || {
  echo "Rust target $target is not installed." >&2
  missing=true
}
command -v cargo-xwin >/dev/null || {
  echo "cargo-xwin is not installed." >&2
  missing=true
}
# Tauri shells out to `makensis` from PATH to build the installer. A native one
# wins; otherwise scripts/bin holds a wine-backed stand-in. Without either the
# .exe still compiles but there is no installer — and for the server app that
# matters: its bundled Node and server files are installer resources.
if ! command -v makensis >/dev/null; then
  if [ -f "$HOME/.cache/salko-oblak/nsis/makensis.exe" ]; then
    PATH="$PWD/scripts/bin:$PATH"
    export PATH
  else
    echo "No makensis, and no NSIS unpacked in ~/.cache/salko-oblak/nsis." >&2
    missing=true
  fi
fi
$missing && {
  echo "Run ./scripts/dev-setup.sh --windows first." >&2
  exit 1
}

build() {
  local app="$1"
  printf '\n\033[1m==> %s (windows)\033[0m\n' "$app"
  (cd "$app" && npm run build -- --runner cargo-xwin --target "$target" --bundles nsis)
}

# STAGE_TARGET makes scripts/stage-server.mjs bundle a Windows Node and resolve
# node_modules for Windows instead of copying this machine's Linux tree. It is
# read by the app's own `npm run bundle`, which Tauri runs before the build.
if [ "$what" = "both" ] || [ "$what" = "client" ]; then build desktop; fi
if [ "$what" = "both" ] || [ "$what" = "server" ]; then STAGE_TARGET=win32 build desktop-server; fi

printf '\n\033[1m==> installers\033[0m\n'
find desktop desktop-server -path "*/$target/release/bundle/nsis/*.exe" -printf '%p  (%kK)\n' 2>/dev/null || true

cat <<'EOF'

Both installers are unsigned, so Windows SmartScreen shows "Windows protected
your PC" on first run — More info, then Run anyway.

The next Linux build re-stages the server payload for Linux automatically;
nothing to clean up.
EOF
