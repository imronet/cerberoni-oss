#!/usr/bin/env bash
set -Eeuo pipefail

if (( EUID != 0 )); then
  echo 'Ejecuta el updater con sudo.' >&2
  exit 1
fi

source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
music_source="$source_dir/../music"
telegram=/opt/cerberoni-telegram
units=/etc/systemd/system
api_unit=cerberoni-telegram-api.service
telegram_unit=cerberoni-telegram-worker.service
shared_files=(supabase_client.py delivery_files.py)
telegram_files=(telegram_api.py telegram_presentation.py telegram_worker.py)

if [[ ! -x /usr/local/bin/telegram-bot-api ]]; then
  echo 'Instala el Bot API oficial en /usr/local/bin/telegram-bot-api.' >&2
  exit 1
fi
if [[ ! -x /usr/bin/ffmpeg || ! -x /usr/bin/ffprobe ]]; then
  echo 'Instala FFmpeg con sudo apt install ffmpeg para leer etiquetas y preparar carátulas.' >&2
  exit 1
fi
for name in telegram telegram-api; do
  config="/etc/cerberoni/$name.env"
  if [[ ! -f "$config" || -L "$config" || $(stat -c '%a:%u' "$config") != 600:0 ]]; then
    echo "El archivo $config debe ser de root y tener modo 600." >&2
    exit 1
  fi
done
if ! grep -qE '^TELEGRAM_BOT_TOKEN=[0-9]+:[A-Za-z0-9_-]{25,}$' /etc/cerberoni/telegram.env ||
   ! grep -qE '^TELEGRAM_API_ID=[1-9][0-9]*$' /etc/cerberoni/telegram-api.env ||
   ! grep -qE '^TELEGRAM_API_HASH=[a-fA-F0-9]{32}$' /etc/cerberoni/telegram-api.env; then
  echo 'Comprueba los tres valores de Telegram en sus archivos privados.' >&2
  exit 1
fi
for name in "${shared_files[@]}"; do
  test -f "$music_source/$name"
done
for name in "${telegram_files[@]}" "$api_unit" "$telegram_unit"; do
  test -f "$source_dir/$name"
done

getent group cerberoni-delivery >/dev/null || groupadd --system cerberoni-delivery
for account in cerberoni-telegram-api cerberoni-telegram; do
  if ! id "$account" >/dev/null 2>&1; then
    useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "$account"
  fi
  if [[ $(id -Gn "$account") != "$account" ]]; then
    echo "La cuenta $account debe tener únicamente su grupo propio." >&2
    exit 1
  fi
done
install -d -o root -g cerberoni-delivery -m 2770 /home/cerberoni-delivery
install -d -o root -g cerberoni-telegram -m 0750 "$telegram"

backup=$(mktemp -d /var/backups/cerberoni-telegram.XXXXXX)
install -d "$backup/telegram" "$backup/units"
for name in "${telegram_files[@]}" "${shared_files[@]}"; do
  if [[ -f "$telegram/$name" ]]; then cp -p -- "$telegram/$name" "$backup/telegram/"; fi
done
for name in "$api_unit" "$telegram_unit"; do
  if [[ -f "$units/$name" ]]; then cp -p -- "$units/$name" "$backup/units/"; fi
done

rollback() {
  trap - ERR
  systemctl stop "$telegram_unit" "$api_unit" || true
  for name in "$api_unit" "$telegram_unit"; do
    if [[ -f "$backup/units/$name" ]]; then
      cp -p -- "$backup/units/$name" "$units/"
    else
      systemctl disable "$name" >/dev/null 2>&1 || true
      rm -f -- "$units/$name"
    fi
  done
  if [[ -f "$backup/telegram/telegram_worker.py" ]]; then
    cp -p -- "$backup/telegram/"*.py "$telegram/"
  fi
  systemctl daemon-reload
  if [[ -f "$backup/units/$telegram_unit" ]]; then systemctl start "$telegram_unit"; fi
  echo "Se restauró el servicio previo. Respaldo: $backup" >&2
  exit 1
}

# Switch services only after verifying the local files and writing backups.
trap rollback ERR
if systemctl is-active --quiet "$telegram_unit"; then systemctl stop "$telegram_unit"; fi
if systemctl is-active --quiet "$api_unit"; then systemctl stop "$api_unit"; fi
for name in "${telegram_files[@]}"; do
  install -o root -g cerberoni-telegram -m 0640 "$source_dir/$name" "$telegram/"
done
for name in "${shared_files[@]}"; do
  install -o root -g cerberoni-telegram -m 0640 "$music_source/$name" "$telegram/"
done
install -m 0644 "$source_dir/$api_unit" "$source_dir/$telegram_unit" "$units/"
systemctl daemon-reload
systemctl start "$api_unit" "$telegram_unit"
systemctl enable "$api_unit" "$telegram_unit"
trap - ERR
echo "Telegram está activo. Respaldo: $backup"
