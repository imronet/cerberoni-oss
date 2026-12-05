#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "$0")"
if [[ $EUID -ne 0 ]]; then
  echo "Ejecuta con sudo." >&2
  exit 1
fi
if [[ ! -r /etc/cerberoni/music.env ]]; then
  echo "Falta /etc/cerberoni/music.env. Primero configura el worker de Música." >&2
  exit 1
fi

install -d -m 0755 /opt/cerberoni-muse
install -m 0644 muse_sync.py supabase_client.py /opt/cerberoni-muse/
install -m 0644 cerberoni-muse-sync.service cerberoni-muse-sync.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now cerberoni-muse-sync.timer
systemctl start cerberoni-muse-sync.service
