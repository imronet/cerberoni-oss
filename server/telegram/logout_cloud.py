#!/usr/bin/env python3
"""One-time opt-in handoff from Telegram's cloud API to the local server."""

from pathlib import Path

from telegram_api import TelegramAPI, TelegramError


def main():
    for line in Path("/etc/cerberoni/telegram.env").read_text(encoding="utf-8").splitlines():
        if line.startswith("TELEGRAM_BOT_TOKEN="):
            token = line.split("=", 1)[1].strip()
            if TelegramAPI.cloud_logout(token) is True:
                print("Bot listo para el servidor local.")
                return
    raise SystemExit("Comprueba TELEGRAM_BOT_TOKEN en /etc/cerberoni/telegram.env.")


if __name__ == "__main__":
    try:
        main()
    except TelegramError as error:
        raise SystemExit(f"Telegram no confirmó el cambio al servidor local ({error.code}).") from None
    except (OSError, ValueError):
        raise SystemExit("No se pudo leer o validar el token del bot.") from None
