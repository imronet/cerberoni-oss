"""Private per-job download folders and small atomic state files."""

import json
import os
from pathlib import Path, PurePosixPath
import shutil
import stat
from tempfile import NamedTemporaryFile
import time
from uuid import UUID


STAGING = Path("/home/cerberoni-delivery")
MANIFEST = "manifest.json"
MAX_FILES = 2000
DEFAULT_STAGING_TTL_SECONDS = 48 * 3600


def job_folder(job_id):
    identity = str(UUID(job_id))
    if identity != job_id:
        raise ValueError("Invalid delivery id")
    return STAGING / identity


# Publish complete JSON files in one rename so readers never see a partial receipt.
def write_json(path, value, mode=0o600):
    output = NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False)
    temporary = Path(output.name)
    try:
        with output:
            json.dump(value, output, ensure_ascii=True, separators=(",", ":"))
            output.flush()
            os.fsync(output.fileno())
        os.chmod(temporary, mode)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def fail_walk(error):
    raise error


def share(path, group, mode):
    if path.stat().st_gid != group:
        os.chown(path, -1, group)
    path.chmod(mode)


# Export only regular files inside the requested format directories of this job.
def publish_manifest(folder, formats):
    media = folder / "music-test"
    if media.is_symlink() or not media.is_dir():
        raise ValueError("Missing delivery files")
    if any(not (media / name).is_dir() or (media / name).is_symlink() for name in formats):
        raise ValueError("Missing format directory")
    group = folder.parent.stat().st_gid
    share(media, group, 0o770)
    files = []
    for name in formats:
        format_dir = media / name
        for base, dirs, names in os.walk(format_dir, onerror=fail_walk):
            directory = Path(base)
            share(directory, group, 0o770)
            for subdir in dirs:
                if (directory / subdir).is_symlink():
                    raise ValueError("Unexpected directory link")
            for filename in sorted(names):
                path = directory / filename
                details = path.lstat()
                if not stat.S_ISREG(details.st_mode) or details.st_nlink != 1 or details.st_size <= 0:
                    raise ValueError("Unexpected delivery file")
                share(path, group, 0o640)
                files.append({"path": path.relative_to(folder).as_posix(), "size": details.st_size})
                if len(files) > MAX_FILES:
                    raise ValueError("Too many delivery files")
    if not files:
        raise ValueError("No delivery files")
    file_formats = {item["path"].split("/", 2)[1] for item in files if item["path"].count("/") >= 2}
    if not set(formats) <= file_formats:
        raise ValueError("Missing format directory")
    files.sort(key=lambda item: item["path"])
    manifest = folder / MANIFEST
    write_json(manifest, files, 0o640)
    share(manifest, group, 0o640)
    # Make the job visible only after all files and its manifest are ready.
    share(folder, group, 0o770)


def prune_stale_staging(max_age_seconds=DEFAULT_STAGING_TTL_SECONDS, *, active_job_id=None, now=None):
    """Remove unconsumed or orphaned UUID staging folders older than max_age_seconds."""
    if max_age_seconds <= 0 or STAGING.is_symlink() or not STAGING.is_dir():
        return []
    if not getattr(shutil.rmtree, "avoids_symlink_attacks", False):
        return []
    cutoff = (time.time() if now is None else now) - max_age_seconds
    removed = []
    for entry in STAGING.iterdir():
        if entry.is_symlink() or not entry.is_dir():
            continue
        name = entry.name
        if active_job_id and name == active_job_id:
            continue
        try:
            if str(UUID(name)) != name:
                continue
        except ValueError:
            continue
        try:
            manifest = entry / MANIFEST
            mtime = manifest.lstat().st_mtime if manifest.exists() and not manifest.is_symlink() else entry.lstat().st_mtime
            if mtime <= cutoff:
                shutil.rmtree(entry)
                removed.append(name)
        except OSError:
            continue
    return removed


# Recheck containment and size immediately before Telegram reads the file.
def delivery_file(folder, item):
    name = PurePosixPath(item["path"])
    if len(name.parts) < 2 or name.parts[0] != "music-test" or ".." in name.parts or name.is_absolute():
        raise ValueError("Invalid delivery path")
    path = folder.joinpath(*name.parts)
    if path.resolve(strict=True) != path:
        raise ValueError("Unexpected delivery link")
    details = path.lstat()
    if not stat.S_ISREG(details.st_mode) or details.st_nlink != 1 or details.st_size != item["size"]:
        raise ValueError("Delivery file changed")
    return path
