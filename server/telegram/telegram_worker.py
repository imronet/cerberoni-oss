#!/usr/bin/env python3
"""Link Telegram accounts and deliver completed music jobs."""

import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import socket
import time

from delivery_files import MANIFEST, MAX_FILES, delivery_file, job_folder, write_json
from supabase_client import NETWORK_ERRORS, Supabase, backoff_delay, is_transient as is_transient_network, problem
from telegram_api import MAX_DOCUMENT, TelegramAPI, TelegramError
from telegram_presentation import PLAYABLE, album_presentation, preview_photo


ALBUM_RECEIPT = "@album"
class DeliveryError(Exception):
    pass


# Only a private start message from the chat owner can redeem a link code.
def link_account(db, telegram, bot_id, update):
    message = update.get("message") or {}
    chat = message.get("chat") or {}
    sender = message.get("from") or {}
    chat_id = chat.get("id")
    if chat.get("type") != "private" or type(chat_id) is not int or sender.get("id") != chat_id or sender.get("is_bot"):
        return
    command = re.fullmatch(r"/start ([a-f0-9]{32})", message.get("text") or "")
    if not command:
        return
    linked = db.rpc("worker_link_telegram", {"p_bot_id": bot_id, "p_chat_id": chat_id, "p_code": command[1]})
    if linked is True:
        try:
            telegram.call("sendMessage", {"chat_id": chat_id, "text": "Telegram vinculado a CERBERONI."})
        except TelegramError:
            print("Vínculo guardado. Telegram no confirmó el aviso.", flush=True)


def progress(db, job_id, status, sent, total, error=None):
    return db.rpc("worker_telegram_progress", {
        "p_job_id": job_id, "p_status": status, "p_sent": sent, "p_total": total, "p_error": error,
    }) is True


# Enter this step only after the queue records every file as accepted.
def cleanup(db, job_id, receipts_path, total):
    folder = job_folder(job_id)
    try:
        if folder.is_symlink() or not shutil.rmtree.avoids_symlink_attacks:
            raise OSError("Unsafe delivery folder")
        if folder.exists():
            shutil.rmtree(folder)
        receipts_path.unlink(missing_ok=True)
    except OSError:
        print(f"Telegram aceptó {job_id}. Se reintentará la limpieza local.", flush=True)
    else:
        if progress(db, job_id, "delivered", total, total):
            print(f"Entrega {job_id} completada.", flush=True)
            return
    db.rpc("worker_defer_telegram_cleanup", {"p_job_id": job_id})


def send_message(telegram, verify_destination, method, payload, attachment=None, size=None):
    for attempt in range(2):
        try:
            message = telegram.call(method, {**payload, "chat_id": verify_destination()}, timeout=600)
            break
        except TelegramError as error:
            if attempt != 0 or error.code != 429 or not 1 <= error.retry_after <= 60:
                raise
            time.sleep(error.retry_after)
    if not isinstance(message, dict) or type(message.get("message_id")) is not int:
        raise DeliveryError("telegram")
    if attachment == "photo":
        photos = message.get("photo") or []
        if not any(photo.get("file_id") for photo in photos):
            raise DeliveryError("telegram")
    elif attachment:
        file = message.get(attachment) or {}
        if not file.get("file_id") or file.get("file_size", size) != size:
            raise DeliveryError("telegram")
    return message["message_id"]


def send_track(telegram, verify_destination, path, size, tags):
    # Telegram's player accepts M4A and MP3. Send the original if it rejects the audio container.
    if tags and path.suffix.lower() in PLAYABLE:
        try:
            return send_message(telegram, verify_destination, "sendAudio", {"audio": path.as_uri(), **tags}, "audio", size)
        except TelegramError as error:
            if error.code != 400:
                raise
    payload = {"document": path.as_uri(), "disable_content_type_detection": True}
    return send_message(telegram, verify_destination, "sendDocument", payload, "document", size)


def send_album(telegram, verify_destination, folder, files, caption, covers, tracks):
    by_path = {item["path"]: item for item in files}
    candidates = covers[:1] + list(tracks)[:1]
    sources = [delivery_file(folder, by_path[name]) for name in candidates]
    with preview_photo(folder, sources) as photo:
        if photo:
            try:
                return send_message(telegram, verify_destination, "sendPhoto", {"photo": photo.as_uri(), "caption": caption}, "photo")
            except TelegramError as error:
                if error.code != 400:
                    raise
    return send_message(telegram, verify_destination, "sendMessage", {"text": caption})


def destination(db, job_id, bot_id):
    chat_id = db.rpc("worker_telegram_destination", {"p_job_id": job_id, "p_bot_id": bot_id})
    if type(chat_id) is not int or chat_id <= 0:
        raise DeliveryError("destination")
    return chat_id


# Resume from saved message IDs and recheck the linked destination before each send.
def deliver(db, telegram, bot_id, state, job):
    job_id, sent, total = job["id"], job["sent"], job["total"]
    folder = job_folder(job_id)
    receipts_path = state / f"{job_id}.json"
    if job["status"] == "sent":
        cleanup(db, job_id, receipts_path, total)
        return
    try:
        if folder.is_symlink() or (folder / MANIFEST).is_symlink():
            raise DeliveryError("file")
        files = json.loads((folder / MANIFEST).read_text(encoding="utf-8"))
        paths = {item["path"] for item in files}
        if not 1 <= len(files) <= MAX_FILES or len(paths) != len(files) or total not in (0, len(files)):
            raise DeliveryError("file")
        receipts = json.loads(receipts_path.read_text(encoding="utf-8")) if receipts_path.exists() else {}
        if not isinstance(receipts, dict) or not receipts.keys() <= paths | {ALBUM_RECEIPT}:
            raise DeliveryError("file")
        ready = len(paths.intersection(receipts))
        if ready < sent:
            raise DeliveryError("file")
        sent, total = ready, len(files)
        if any(item["size"] > MAX_DOCUMENT for item in files):
            raise DeliveryError("too_large")
    except (OSError, ValueError, KeyError, TypeError, DeliveryError) as error:
        code = str(error) if isinstance(error, DeliveryError) else "file"
        progress(db, job_id, "failed", sent, total, code)
        return

    if not progress(db, job_id, "sending", sent, total):
        return
    def verify_destination():
        return destination(db, job_id, bot_id)

    try:
        tracks = {}
        # Deliveries with existing legacy receipts keep their previous ordering and document format.
        if not receipts or ALBUM_RECEIPT in receipts:
            caption, files, tracks, covers = album_presentation(folder, files)
            if ALBUM_RECEIPT not in receipts:
                message_id = send_album(telegram, verify_destination, folder, files, caption, covers, tracks)
                # One introduction represents the album artwork, including copies downloaded per format.
                receipts.update({name: message_id for name in covers})
                receipts[ALBUM_RECEIPT] = message_id
                write_json(receipts_path, receipts)
                sent = len(paths.intersection(receipts))
                if not progress(db, job_id, "sending", sent, total):
                    return
                if sent < total:
                    time.sleep(1)
        for item in files:
            name = item["path"]
            if name in receipts:
                continue
            path = delivery_file(folder, item)
            receipts[name] = send_track(telegram, verify_destination, path, item["size"], tracks.get(name))
            write_json(receipts_path, receipts)
            sent += 1
            if not progress(db, job_id, "sending", sent, total):
                return
            if sent < total:
                time.sleep(1)
    except TelegramError:
        progress(db, job_id, "failed", sent, total, "telegram")
        return
    except NETWORK_ERRORS:
        raise
    except (OSError, ValueError, DeliveryError) as error:
        code = str(error) if isinstance(error, DeliveryError) else "file"
        progress(db, job_id, "failed", sent, total, code)
        return
    if progress(db, job_id, "sent", sent, total):
        cleanup(db, job_id, receipts_path, total)


def main():
    db = Supabase()
    telegram = TelegramAPI(os.environ["TELEGRAM_BOT_TOKEN"])
    state = Path(os.environ["STATE_DIRECTORY"])
    # Poll Telegram for pairing and Supabase for outbound deliveries in one process.
    with (state / "worker.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        for attempt in range(5):
            try:
                bot = telegram.call("getMe", timeout=8)
                break
            except TelegramError as error:
                if attempt == 4 or error.code in (401, 404):
                    raise
                time.sleep(3)
        bot_id = bot["id"]
        db.rpc("worker_register_telegram", {"p_bot_id": bot_id, "p_username": bot["username"]})
        db.rpc("worker_recover_telegram")
        address = os.environ.get("NOTIFY_SOCKET")
        if address:
            with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as notifier:
                notifier.sendto(b"READY=1", "\0" + address[1:] if address.startswith("@") else address)
        offset = 0
        last_update = time.monotonic()
        needs_recovery = False
        supabase_errors = 0
        print("Worker de Telegram listo.", flush=True)
        while True:
            if time.monotonic() - last_update > 6 * 86400:
                offset = 0
            if needs_recovery:
                try:
                    db.rpc("worker_recover_telegram")
                except NETWORK_ERRORS as error:
                    if not is_transient_network(error):
                        raise
                    print(f"Supabase no respondió al reconciliar entregas ({problem(error)}).", flush=True)
                    time.sleep(backoff_delay(supabase_errors, base=4.0))
                    supabase_errors = min(supabase_errors + 1, 6)
                    continue
                needs_recovery = False
                supabase_errors = 0
                print("Conexión con Supabase restablecida; entregas reconciliadas.", flush=True)
            try:
                updates = telegram.call("getUpdates", {"offset": offset, "limit": 20, "allowed_updates": ["message"]})
            except TelegramError as error:
                print(f"Telegram no respondió ({error.code}).", flush=True)
                time.sleep(max(5, min(error.retry_after, 60)))
                continue
            try:
                for update in updates:
                    link_account(db, telegram, bot_id, update)
                    offset = update["update_id"] + 1
                    last_update = time.monotonic()
                job = db.rpc("worker_claim_telegram_delivery")
                if job:
                    deliver(db, telegram, bot_id, state, job)
                else:
                    time.sleep(4)
                supabase_errors = 0
            except NETWORK_ERRORS as error:
                if not is_transient_network(error):
                    raise
                # A lost claim response may already have moved a row to sending or cleaning.
                needs_recovery = True
                print(f"Error transitorio con Supabase ({problem(error)}). Reintentando.", flush=True)
                time.sleep(backoff_delay(supabase_errors, base=4.0))
                supabase_errors = min(supabase_errors + 1, 6)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, TelegramError) as error:
        # Transport errors may contain request URLs and credentials.
        reason = error.code if isinstance(error, TelegramError) else type(error).__name__
        print(f"Worker de Telegram detenido ({reason}).", flush=True)
        raise SystemExit(1) from None
