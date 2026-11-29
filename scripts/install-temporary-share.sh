#!/usr/bin/env bash
# Run after build:temporary-share; this installs only the isolated reader/cleanup services.
set -euo pipefail
if [[ "$EUID" -ne 0 || $# -ne 2 ]]; then
  echo "Usage: sudo scripts/install-temporary-share.sh <gallery-system-user> <absolute-node-22-path>" >&2
  exit 1
fi
writer="$1"
node_runtime="$2"
id "$writer" >/dev/null
[[ "$writer" =~ ^[a-z_][a-z0-9_-]*\$?$ ]] || exit 1
[[ "$node_runtime" == /* && -x "$node_runtime" ]] || exit 1
repo="$(cd "$(dirname "$0")/.." && pwd)"
[[ -f "$repo/build/temporary-share/server.mjs" ]] || { echo "Run npm run build:temporary-share first." >&2; exit 1; }
getent group oblaknest-share >/dev/null || groupadd --system oblaknest-share
id oblaknest-share >/dev/null 2>&1 || useradd --system --gid oblaknest-share --no-create-home --home-dir /nonexistent --shell "$(command -v nologin)" oblaknest-share
share_root=/var/lib/oblaknest-shares
if [[ ! -e "$share_root" ]]; then
  if [[ "$(stat -f -c %T /var/lib)" == btrfs ]]; then
    btrfs subvolume create "$share_root"
  else
    mkdir "$share_root"
  fi
fi
[[ ! -L "$share_root" && -d "$share_root" ]] || exit 1
chown "$writer:oblaknest-share" "$share_root"
chmod 2750 "$share_root"
install -d -o "$writer" -g oblaknest-share -m 2750 "$share_root/published"
install -d -o "$writer" -g oblaknest-share -m 2700 "$share_root/staging" "$share_root/retired"
touch "$share_root/.nobackup"
install -d -m 0755 /opt/oblaknest-share
staging_parent="$(mktemp -d /opt/oblaknest-share/stage.XXXXXXXX)"
staged="$staging_parent/rootfs"
LD_LIBRARY_PATH= "$node_runtime" "$repo/scripts/stage-share-runtime.mjs" "$staged"
chown -R root:root "$staged"
chmod -R go-w "$staged"
if [[ -e /opt/oblaknest-share/rootfs.previous ]]; then
  echo "Keep or remove /opt/oblaknest-share/rootfs.previous before another update." >&2
  exit 1
fi
systemctl stop oblaknest-share.service oblaknest-share.socket oblaknest-share-cleanup.timer oblaknest-share-cleanup.service 2>/dev/null || true
if [[ -e /opt/oblaknest-share/rootfs ]]; then mv /opt/oblaknest-share/rootfs /opt/oblaknest-share/rootfs.previous; fi
mv "$staged" /opt/oblaknest-share/rootfs
rmdir "$staging_parent"
for unit in "$repo"/deploy/temporary-share/*.service "$repo"/deploy/temporary-share/*.socket "$repo"/deploy/temporary-share/*.timer; do
  sed "s/@WRITER@/$writer/g" "$unit" > "/etc/systemd/system/$(basename "$unit")"
done
systemctl daemon-reload
systemctl enable --now oblaknest-share.socket oblaknest-share-cleanup.timer
echo "Installed. Exclude $share_root from every backup and recursive snapshot job."
echo "Next: add the DNS/Caddy site block, validate Caddy, then restart the Gallery API."
