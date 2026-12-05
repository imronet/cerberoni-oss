"""Convert the staged ALAC master into deliverable audio profiles."""

import json
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
from time import monotonic

from delivery_files import MAX_FILES


PROFILES = {
    "mp3": ("libmp3lame", "-b:a", "320k", "-id3v2_version", "3"),
    "flac": ("flac",),
}
MEDIA_ARGUMENTS = ("-v", "error", "-protocol_whitelist", "file,pipe")
ARTWORK_NAMES = ("cover.jpg", "cover.jpeg", "cover.png", "folder.jpg", "artwork.jpg")
FORMAT_TIMEOUT = 900


def probe(path):
    result = subprocess.run(
        ["/usr/bin/ffprobe", *MEDIA_ARGUMENTS, "-show_entries",
         "stream=index,codec_name,codec_type,sample_rate,channels,bits_per_raw_sample:stream_disposition=attached_pic:format=duration",
         "-of", "json", str(path)],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=10,
    )
    metadata = json.loads(result.stdout)
    streams = metadata["streams"]
    audio = next(stream for stream in streams if stream["codec_type"] == "audio")
    cover = next((stream["index"] for stream in streams if stream.get("disposition", {}).get("attached_pic")), None)
    return audio, cover, float(metadata["format"]["duration"])


def regular_file(path):
    return path.resolve(strict=True) == path and path.is_file() and path.stat().st_nlink == 1


def convert_track(source, target, profile, free_bytes, timeout):
    audio, cover, duration = probe(source)
    if audio["codec_name"] != "alac" or duration <= 0:
        raise ValueError("La pista de origen no es ALAC sin pérdida.")
    artwork = next((source.with_name(name) for name in ARTWORK_NAMES
                    if source.with_name(name).is_file() and regular_file(source.with_name(name))), None) if cover is None else None
    command = ["/usr/bin/ffmpeg", *MEDIA_ARGUMENTS, "-nostdin", "-n", "-i", str(source)]
    if artwork:
        command.extend([*MEDIA_ARGUMENTS, "-i", str(artwork)])
    command.extend(["-map", f"0:{audio['index']}", "-map_metadata", "0", "-c:a", *PROFILES[profile]])
    if profile == "mp3":
        sample_rate = min((32000, 44100, 48000), key=lambda rate: abs(rate - int(audio["sample_rate"])))
        command.extend(["-ar", str(sample_rate), "-ac", str(min(audio["channels"], 2))])
    if cover is not None or artwork:
        command.extend(["-map", f"0:{cover}" if cover is not None else "1:v:0",
                        "-c:v", "mjpeg", "-filter_threads", "1",
                        "-vf", r"select=eq(n\,0),scale=1200:1200:force_original_aspect_ratio=decrease",
                        "-disposition:v", "attached_pic"])
    command.extend(["-threads", "1", "-fs", str(free_bytes), str(target)])
    subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL, check=True, timeout=timeout)
    output, output_cover, converted_duration = probe(target)
    if output["codec_name"] != profile or (cover is not None or artwork) and output_cover is None:
        raise ValueError("El archivo convertido está incompleto.")
    allowed_gap = .002 if profile == "flac" else .15
    if abs(converted_duration - duration) > allowed_gap:
        raise ValueError("La conversión cambió la duración de la pista.")
    if profile == "flac" and any(audio.get(key) != output.get(key)
                                 for key in ("sample_rate", "channels", "bits_per_raw_sample")):
        raise ValueError("El FLAC no conservó las propiedades del audio original.")


def convert_album(source, destination, profile, expected, stop_at_free_bytes):
    started = monotonic()
    try:
        if source.resolve(strict=True) != source or destination.resolve() != destination or destination.exists():
            raise ValueError("Ruta de conversión inválida.")
        tracks = sorted(source.rglob("*.m4a"))
        if not 1 <= len(tracks) == expected <= MAX_FILES or not all(regular_file(track) for track in tracks):
            raise ValueError("La copia ALAC no contiene todas las pistas esperadas.")
        destination.parent.mkdir(parents=True, exist_ok=True)
        # Publish a profile only after every track has been verified.
        with TemporaryDirectory(prefix=".forge-", dir=destination.parent) as staging:
            converted = Path(staging) / "tracks"
            for track in tracks:
                remaining = FORMAT_TIMEOUT - (monotonic() - started)
                free = shutil.disk_usage(destination.parent).free - stop_at_free_bytes
                if free <= 0 or remaining <= 0:
                    raise ValueError("La conversión alcanzó el límite de disco o de tiempo.")
                target = converted / track.relative_to(source).with_suffix("." + profile)
                target.parent.mkdir(parents=True, exist_ok=True)
                convert_track(track, target, profile, free, min(180, remaining))
                if shutil.disk_usage(destination.parent).free <= stop_at_free_bytes:
                    raise ValueError("La conversión alcanzó el límite de espacio.")
            os.replace(converted, destination)
    except ValueError as error:
        return {"format": profile, "status": "failed", "files": None, "error": str(error)}
    except (OSError, subprocess.SubprocessError, KeyError, TypeError, StopIteration):
        return {"format": profile, "status": "failed", "files": None, "error": "FFmpeg no pudo completar la conversión."}
    return {"format": profile, "status": "done", "files": len(tracks), "expected": expected}
