#!/usr/bin/env bash
# First-time setup on Linux: everything needed to run the server, the admin
# panel, the web app and both desktop apps from this checkout.
#
#   ./scripts/dev-setup.sh              set up for running and building on Linux
#   ./scripts/dev-setup.sh --windows    also install what cross-building Windows needs
#
# Safe to re-run: every step checks before it does anything.
set -euo pipefail

cd "$(dirname "$0")/.."
repo="$PWD"
windows=false
[ "${1:-}" = "--windows" ] && windows=true

say() { printf '\n\033[1m==> %s\033[0m\n' "$1"; }
have() { command -v "$1" >/dev/null 2>&1; }

# --- system packages ---------------------------------------------------------
# Tauri needs a webview and a tray; the rest are the toolchains. The package
# manager skips whatever is already installed, and the command is printed
# before it runs.
install_packages() {
  local missing=("$@")
  [ ${#missing[@]} -eq 0 ] && return 0
  local cmd
  if have pacman; then
    cmd="sudo pacman -S --needed ${missing[*]}"
  elif have apt-get; then
    cmd="sudo apt-get install -y ${missing[*]}"
  elif have dnf; then
    cmd="sudo dnf install -y ${missing[*]}"
  else
    echo "Install these with your package manager, then re-run: ${missing[*]}" >&2
    exit 1
  fi
  echo "$cmd"
  $cmd
}

say "System packages"
if have pacman; then
  # webkit2gtk-4.1 = the webview, libappindicator-gtk3 = the tray icon,
  # patchelf = AppImage bundling, base-devel = the C toolchain npm needs.
  packages=(base-devel webkit2gtk-4.1 libappindicator-gtk3 librsvg patchelf)
  # No nsis here on purpose: Arch has it in the AUR only, so the installer is
  # built with the wine-backed stand-in below instead.
  $windows && packages+=(clang lld wine)
  install_packages "${packages[@]}"
elif have apt-get; then
  packages=(build-essential curl wget file libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev
    libxdo-dev libssl-dev patchelf)
  $windows && packages+=(clang lld nsis wine libarchive-tools)
  install_packages "${packages[@]}"
else
  echo "Unknown package manager — install a C toolchain, webkit2gtk-4.1, libappindicator and patchelf yourself."
fi

install_packages ffmpeg
have ffmpeg || { echo "FFmpeg is required for video posters and previews." >&2; exit 1; }
ffmpeg -version 2>&1 | sed -n '1p'

# --- toolchains --------------------------------------------------------------
say "Node"
if ! have node; then
  echo "Node is missing. Install Node 22.12 or newer, then re-run." >&2
  exit 1
fi
if ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(Number(major < 22 || (major === 22 && minor < 12)));'; then
  echo "Node $(node -v) is too old. Node 22.12+ is required." >&2
  exit 1
fi
echo "node $(node -v), npm $(npm -v)"

say "Rust"
if have cargo; then
  rustc --version
else
  echo "Installing rustup…"
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
  # shellcheck disable=SC1091
  . "$HOME/.cargo/env"
fi

if $windows; then
  say "Windows cross-compilation"
  rustup target add x86_64-pc-windows-msvc
  have cargo-xwin || cargo install cargo-xwin --locked
  # Tauri shells out to `makensis` to build the installer. A native one is
  # best, but Arch only has it in the AUR — so fall back to Tauri's own NSIS
  # build run under wine (scripts/bin/makensis), which needs no root.
  if have makensis; then
    echo "makensis: $(command -v makensis)"
  else
    have wine || { echo "wine is needed to run NSIS. Install wine, then re-run." >&2; exit 1; }
    nsis_dir="$HOME/.cache/salko-oblak/nsis"
    if [ -f "$nsis_dir/makensis.exe" ]; then
      echo "NSIS already unpacked in $nsis_dir"
    else
      echo "fetching NSIS into $nsis_dir…"
      mkdir -p "$nsis_dir"
      curl -sL -o "$nsis_dir/nsis.zip" \
        https://github.com/tauri-apps/binary-releases/releases/download/nsis-3/nsis-3.zip
      if have bsdtar; then
        bsdtar -xf "$nsis_dir/nsis.zip" -C "$nsis_dir" --strip-components=1
      else
        unzip -q "$nsis_dir/nsis.zip" -d "$nsis_dir/unpacked"
        mv "$nsis_dir"/unpacked/*/* "$nsis_dir/"
        rm -rf "$nsis_dir/unpacked"
      fi
      rm -f "$nsis_dir/nsis.zip"
    fi
    "$repo/scripts/bin/makensis" -VERSION >/dev/null && echo "makensis (wine): ok"
  fi
fi

# --- the project itself ------------------------------------------------------
say "Dependencies"
npm ci
(cd desktop && npm ci)
(cd desktop-server && npm ci)

say "Configuration"
if [ -f .env ]; then
  echo ".env already exists — left alone."
else
  cp .env.example .env
  # A dev run works with the placeholders; a production one refuses to start
  # until these two are changed, which is the point.
  echo "Created .env from .env.example. Edit JWT_SECRET and ADMIN_PASSWORD before running with NODE_ENV=production."
fi

say "Web app"
npm run build:web

say "Checks"
npm run check

cat <<EOF

Done. From $repo:

  npm run server                      API + web app on http://127.0.0.1:4000
  npm run admin                       admin panel on http://127.0.0.1:4002
  cd desktop && npm run dev           desktop client (gallery + folder sync)
  cd desktop-server && npm run dev    desktop server app (server + admin)

Linux installers:   cd desktop && npm run build
Windows installers: ./scripts/build-windows.sh   (needs ./scripts/dev-setup.sh --windows first)
EOF
