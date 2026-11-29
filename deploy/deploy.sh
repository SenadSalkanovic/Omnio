#!/usr/bin/env bash
# Manual redeploy of the API + admin panel. Run it over ssh on the Linux
# server, inside a clone of this repo:  ./deploy/deploy.sh
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")/.."

RUN_DIR="run"
mkdir -p "$RUN_DIR"

echo "==> git pull"
git pull --ff-only

echo "==> npm ci"
npm ci

echo "==> build:web"
npm run build:web

stop() {
  local name="$1" pidfile="$RUN_DIR/$1.pid"
  if [[ -f "$pidfile" ]]; then
    local pid
    pid="$(cat "$pidfile")"
    kill "$pid" 2>/dev/null || true
    rm -f "$pidfile"
  fi
}

start() {
  local name="$1" cmd="$2" pidfile="$RUN_DIR/$1.pid"
  # Keep one generation. Nothing rotates these otherwise, and they sit on the
  # same disk as the photos: a crash loop logging to stderr fills it.
  if [[ -f "$RUN_DIR/$name.log" ]]; then
    mv -f "$RUN_DIR/$name.log" "$RUN_DIR/$name.log.1"
  fi
  nohup $cmd > "$RUN_DIR/$name.log" 2>&1 &
  echo $! > "$pidfile"
}

echo "==> stopping server + admin"
stop server
stop admin

echo "==> starting server + admin"
start server "npm run server"
start admin "npm run admin"

echo "==> done (logs: $RUN_DIR/server.log, $RUN_DIR/admin.log)"
