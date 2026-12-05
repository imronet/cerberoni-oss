"""Read local music tags and prepare the album introduction for Telegram."""

from collections import defaultdict
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import subprocess
from tempfile import NamedTemporaryFile

from delivery_files import delivery_file


PLAYABLE = {".m4a", ".mp3"}
AUDIO = PLAYABLE | {".flac", ".wav", ".aac", ".ec3", ".eac3", ".opus", ".ogg"}
IMAGES = {".jpg", ".jpeg", ".png", ".webp"}
COVER_NAMES = {"cover", "folder", "artwork", "front"}
FORMAT_LABELS = {"aac": "AAC", "alac": "ALAC (lossless)", "atmos": "Dolby Atmos", "mp3": "MP3", "flac": "FLAC (lossless)"}
CODEC_LABELS = {"aac": "AAC", "alac": "ALAC (lossless)", "flac": "FLAC (lossless)", "mp3": "MP3"}
DECODER_ENV = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}
TRACK_TAGS = "title,artist,album,album_artist,albumartist,date,track,disc"


def text(value, limit=100):
    return " ".join(value.split())[:limit] if isinstance(value, str) else ""


def leading_number(value):
    match = re.match(r"[0-9]{1,8}", str(value))
    return int(match[0]) if match else 0


def probe_audio(path):
    try:
        process = subprocess.run(
            ["/usr/bin/ffprobe", "-v", "error", "-protocol_whitelist", "file,pipe", "-select_streams", "a:0",
             "-show_entries", "stream=codec_name,sample_rate,bits_per_raw_sample,bits_per_sample,bit_rate"
             f":format=duration:format_tags={TRACK_TAGS}", "-of", "json", str(path)],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env=DECODER_ENV, timeout=8, check=True,
        )
        metadata = json.loads(process.stdout)
    except (OSError, subprocess.SubprocessError, ValueError):
        metadata = {}
    container = metadata.get("format") or {}
    tags = {name.lower(): value for name, value in (container.get("tags") or {}).items()}
    streams = metadata.get("streams") or []
    return tags, streams[0] if streams else {}, leading_number(container.get("duration"))


def describe_audio(audio_format, stream):
    codec = stream.get("codec_name")
    label = "Dolby Atmos · E-AC-3" if audio_format == "atmos" and codec == "eac3" else CODEC_LABELS.get(codec) or text(codec, 20).upper()
    details = [label or FORMAT_LABELS.get(audio_format) or "Audio"]
    if codec in {"alac", "flac"}:
        bits = leading_number(stream.get("bits_per_raw_sample")) or leading_number(stream.get("bits_per_sample"))
        if bits:
            details.append(f"{bits} bits")
    rate = leading_number(stream.get("sample_rate"))
    if rate:
        details.append(f"{rate / 1000:g}".replace(".", ",") + " kHz")
    bit_rate = leading_number(stream.get("bit_rate"))
    if codec in {"aac", "mp3"} and bit_rate:
        details.append(f"{round(bit_rate / 1000)} kb/s")
    return " · ".join(details)


def album_presentation(folder, files):
    tracks, covers, order = {}, [], {}
    specs = defaultdict(set)
    artist = album = year = ""
    for item in files:
        name = item["path"]
        relative = Path(name)
        suffix = relative.suffix.lower()
        if suffix in IMAGES and relative.stem.casefold() in COVER_NAMES:
            covers.append(name)
        if suffix not in AUDIO:
            continue
        path = delivery_file(folder, item)
        audio_format = relative.parts[1]
        tags, stream, duration = probe_audio(path)
        performer = text(tags.get("artist"), 64) or text(tags.get("album_artist"), 64) or text(tags.get("albumartist"), 64)
        tracks[name] = {"title": text(tags.get("title"), 64) or text(relative.stem, 64)}
        if performer:
            tracks[name]["performer"] = performer
        if duration:
            tracks[name]["duration"] = duration
        dirs = relative.parts[2:-1]
        artist = artist or text(tags.get("album_artist")) or text(tags.get("albumartist")) or performer or (text(dirs[-2]) if len(dirs) > 1 else "")
        album = album or text(tags.get("album")) or (text(dirs[-1]) if dirs else text(relative.stem))
        year = year or text(tags.get("date"), 4)
        specs[audio_format].add(describe_audio(audio_format, stream))
        order[name] = (audio_format, leading_number(tags.get("disc")), leading_number(tags.get("track")) or 10_000, name.casefold())

    heading = f"{artist} — {album}" if artist else album or "Álbum de Música"
    if re.fullmatch(r"[12][0-9]{3}", year):
        heading += f" ({year})"
    formats = [" / ".join(sorted(values)) for values in specs.values()]
    caption = "\n".join([heading, *formats])[:500]
    ordered = sorted(files, key=lambda item: (item["path"] not in order, order.get(item["path"], (item["path"],))))
    return caption, ordered, tracks, covers


@contextmanager
def preview_photo(folder, sources):
    # The local Bot API has a separate /tmp, so put the short-lived preview in the shared job folder.
    temporary = NamedTemporaryFile(dir=folder, prefix=".telegram-cover-", suffix=".jpg", delete=False)
    photo = Path(temporary.name)
    temporary.close()
    try:
        for source in sources:
            try:
                subprocess.run(
                    ["/usr/bin/ffmpeg", "-v", "error", "-nostdin", "-y", "-protocol_whitelist", "file,pipe",
                     "-i", str(source), "-map", "0:v:0", "-filter_threads", "1",
                     "-vf", "scale=1200:1200:force_original_aspect_ratio=decrease", "-frames:v", "1", "-update", "1", str(photo)],
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    env=DECODER_ENV, timeout=20, check=True,
                )
            except (OSError, subprocess.SubprocessError):
                continue
            if 0 < photo.stat().st_size <= 10_000_000:
                os.chown(photo, -1, folder.stat().st_gid)
                photo.chmod(0o640)
                yield photo
                return
        yield None
    finally:
        photo.unlink(missing_ok=True)
