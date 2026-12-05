#!/usr/bin/env python3
"""Home server worker.

Polls a Supabase job queue and executes a small allow-list of actions against
local services. Results are written back to the job row. The worker only makes
outbound connections; nothing listens on a port.
"""

from __future__ import annotations

import logging
import os
import random
import shutil
import signal
import sys
import threading
import time
from datetime import datetime, timezone
from typing import Any, Callable
from urllib.parse import quote

import httpx

from library_actions import LIBRARY_TYPES, LibraryError, run_library_job
from permissions import JOB_OPERATIONS, LIBRARY_APPS, PermissionDenied, authorize_job

LOG = logging.getLogger("worker")

GIB = 1024 ** 3
MAX_BACKOFF_SECONDS = 60.0
MAX_SEARCH_RESULTS = 5
MAX_SEASONS_PER_REQUEST = 3


def require_env(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        sys.exit(f"Missing required environment variable: {name}")
    return value


SUPABASE_URL = require_env("SUPABASE_URL").rstrip("/")
SUPABASE_KEY = require_env("SUPABASE_SECRET_KEY")
SEERR_URL = os.environ.get("SEERR_URL", "http://seerr:5055").rstrip("/")
SEERR_API_KEY = require_env("SEERR_API_KEY")
JELLYFIN_URL = os.environ.get("JELLYFIN_URL", "").strip().rstrip("/")
JELLYFIN_API_KEY = os.environ.get("JELLYFIN_API_KEY", "").strip()
KUMA_PUSH_URL = os.environ.get("KUMA_PUSH_URL", "").strip()
BUSY_POLL_SECONDS = float(os.environ.get("BUSY_POLL_SECONDS", "1"))
IDLE_POLL_SECONDS = float(os.environ.get("IDLE_POLL_SECONDS", "5"))
HEARTBEAT_SECONDS = float(os.environ.get("HEARTBEAT_SECONDS", "60"))
MIN_FREE_GB = float(os.environ.get("MIN_FREE_GB", "10"))
DISK_USAGE_PATH = os.environ.get("DISK_USAGE_PATH", "").strip()
LIBRARY_MEDIA_ROOT = os.environ.get("LIBRARY_MEDIA_ROOT", "").strip()
QBIT_DOWNLOAD_ROOT = os.environ.get("QBIT_DOWNLOAD_ROOT", "").strip()


def resolve_disk_path() -> str:
    """Return the configured media/download mount path when present, falling back to '/'."""
    for candidate in (DISK_USAGE_PATH, LIBRARY_MEDIA_ROOT, QBIT_DOWNLOAD_ROOT):
        if candidate and os.path.exists(candidate):
            return candidate
    return "/"

AVAILABILITY = {
    1: "unknown",
    2: "pending",
    3: "processing",
    4: "partially_available",
    5: "available",
}

SEERR = httpx.Client(headers={"X-Api-Key": SEERR_API_KEY}, timeout=20.0)


class JobError(Exception):
    """Expected, user-facing job failure."""


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def supabase_headers() -> dict[str, str]:
    headers = {"apikey": SUPABASE_KEY, "Content-Type": "application/json"}
    # New secret keys (sb_secret_...) must be sent on the apikey header only.
    # Legacy service_role keys are JWTs and must also be sent as a bearer token.
    if not SUPABASE_KEY.startswith("sb_secret_"):
        headers["Authorization"] = f"Bearer {SUPABASE_KEY}"
    return headers


def seerr_call(method: str, path: str, **kwargs: Any) -> Any:
    response = SEERR.request(method, f"{SEERR_URL}/api/v1{path}", **kwargs)
    if response.status_code >= 400:
        raise JobError(f"Seerr respondió con HTTP {response.status_code}.")
    return response.json()


def notify_media_deleted(client: httpx.Client, media_type: str, tmdb_id: int) -> None:
    """Prune deleted title from Supabase Jellyfin library catalog and optionally refresh Jellyfin."""
    try:
        response = client.post(
            f"{SUPABASE_URL}/rest/v1/rpc/cinema_prune_jellyfin_item",
            json={"p_media_type": media_type, "p_tmdb_id": tmdb_id},
        )
        if response.status_code not in (200, 204, 404):
            LOG.warning("Supabase Jellyfin prune returned HTTP %s", response.status_code)
    except httpx.HTTPError as exc:
        LOG.warning("Supabase Jellyfin prune failed: %s", type(exc).__name__)

    if JELLYFIN_URL and JELLYFIN_API_KEY:
        try:
            response = httpx.post(
                f"{JELLYFIN_URL}/Library/Refresh",
                headers={"X-Emby-Token": JELLYFIN_API_KEY},
                timeout=6.0,
            )
            if response.status_code >= 400:
                LOG.warning("Jellyfin refresh returned HTTP %s", response.status_code)
        except httpx.HTTPError as exc:
            LOG.warning("Jellyfin refresh failed: %s", type(exc).__name__)


def is_positive_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def handle_search_media(payload: dict[str, Any]) -> dict[str, Any]:
    query = payload.get("query")
    if not isinstance(query, str) or not query.strip() or len(query) > 100:
        raise JobError("payload.query must be a non-empty string of at most 100 characters")

    data = seerr_call("GET", f"/search?query={quote(query.strip(), safe='')}")
    results = []
    for item in data.get("results", []):
        media_type = item.get("mediaType")
        if media_type not in ("movie", "tv"):
            continue
        date = item.get("releaseDate") or item.get("firstAirDate") or ""
        media_info = item.get("mediaInfo") or {}
        if media_info:
            availability = AVAILABILITY.get(media_info.get("status"), "unknown")
        else:
            availability = "not_requested"
        results.append(
            {
                "tmdb_id": item.get("id"),
                "media_type": media_type,
                "title": item.get("title") or item.get("name"),
                "year": date[:4] or None,
                "overview": (item.get("overview") or "")[:300],
                "poster_path": item.get("posterPath") if isinstance(item.get("posterPath"), str) else None,
                "availability": availability,
            }
        )
        if len(results) >= MAX_SEARCH_RESULTS:
            break
    return {"query": query.strip(), "results": results}


def handle_request_media(payload: dict[str, Any]) -> dict[str, Any]:
    media_type = payload.get("media_type")
    tmdb_id = payload.get("tmdb_id")
    if media_type not in ("movie", "tv"):
        raise JobError("payload.media_type must be 'movie' or 'tv'")
    if not is_positive_int(tmdb_id):
        raise JobError("payload.tmdb_id must be a positive integer")

    body: dict[str, Any] = {"mediaType": media_type, "mediaId": tmdb_id}
    if media_type == "tv":
        seasons = payload.get("seasons")
        if (
            not isinstance(seasons, list)
            or not seasons
            or len(seasons) > MAX_SEASONS_PER_REQUEST
            or not all(is_positive_int(season) for season in seasons)
        ):
            raise JobError(
                f"payload.seasons must list 1 to {MAX_SEASONS_PER_REQUEST} season numbers"
            )
        body["seasons"] = seasons

    free_gb = shutil.disk_usage(resolve_disk_path()).free / GIB
    if free_gb < MIN_FREE_GB:
        raise JobError(
            f"Refusing to request media: only {free_gb:.1f} GB free "
            f"(minimum {MIN_FREE_GB:.0f} GB)"
        )

    data = seerr_call("POST", "/request", json=body)
    return {
        "request_id": data.get("id"),
        "request_status": data.get("status"),
        "media_type": media_type,
        "tmdb_id": tmdb_id,
    }


def handle_disk_status(payload: dict[str, Any]) -> dict[str, Any]:
    mount = resolve_disk_path()
    usage = shutil.disk_usage(mount)
    return {
        "mount": mount,
        "total_gb": round(usage.total / GIB, 1),
        "used_gb": round(usage.used / GIB, 1),
        "free_gb": round(usage.free / GIB, 1),
    }


HANDLERS: dict[str, Callable[[dict[str, Any]], dict[str, Any]]] = {
    "search_media": handle_search_media,
    "request_media": handle_request_media,
    "disk_status": handle_disk_status,
}


def claim_next_job(client: httpx.Client) -> dict[str, Any] | None:
    response = client.post(f"{SUPABASE_URL}/rest/v1/rpc/claim_next_job", json={})
    response.raise_for_status()
    rows = response.json()
    return rows[0] if rows else None


def finish_job(
    client: httpx.Client,
    job_id: str,
    result: dict[str, Any] | None,
    error: str | None,
) -> None:
    body = {
        "status": "failed" if error else "done",
        "result": result,
        "error": error,
        "finished_at": utc_now_iso(),
    }
    response = client.patch(
        f"{SUPABASE_URL}/rest/v1/jobs",
        params={"id": f"eq.{job_id}", "status": "eq.running"},
        json=body,
        headers={"Prefer": "return=minimal"},
    )
    response.raise_for_status()


def recover_interrupted_jobs(client: httpx.Client) -> None:
    """Mark jobs left in 'running' by a previous worker run as failed.

    Assumes a single worker instance.
    """
    body = {
        "status": "failed",
        "error": "Worker restarted while the job was running",
        "finished_at": utc_now_iso(),
    }
    response = client.patch(
        f"{SUPABASE_URL}/rest/v1/jobs",
        params={"status": "eq.running"},
        json=body,
        headers={"Prefer": "return=minimal"},
    )
    response.raise_for_status()


def process_job(client: httpx.Client, job: dict[str, Any]) -> tuple[dict[str, Any] | None, str | None]:
    job_id = job["id"]
    job_type = job.get("type")
    LOG.info("Job %s started (%s)", job_id, job_type)

    result: dict[str, Any] | None = None
    error: str | None = None
    try:
        if job_type in LIBRARY_TYPES:
            def authorize_library(kind: str, operation: str) -> None:
                app = LIBRARY_APPS.get(kind)
                if app is None:
                    raise PermissionDenied("La aplicación seleccionada no es válida.")
                authorize_job(client, SUPABASE_URL, job_id, app, operation)
            result = run_library_job(
                job,
                seerr_call,
                SUPABASE_KEY,
                authorize_library,
                on_deleted=lambda media_type, tmdb_id: notify_media_deleted(client, media_type, tmdb_id),
            )
        else:
            handler = HANDLERS.get(job_type)
            if handler is None:
                raise JobError(f"Unsupported job type: {job_type}")
            payload = job.get("payload") or {}
            if not isinstance(payload, dict):
                raise JobError("payload must be a JSON object")
            app, operation = JOB_OPERATIONS[job_type]
            authorize_job(client, SUPABASE_URL, job_id, app, operation)
            result = handler(payload)
    except (JobError, LibraryError, PermissionDenied) as exc:
        error = str(exc)
        LOG.warning("Job %s failed: %s", job_id, error)
    except httpx.HTTPError as exc:
        error = "A local service is unavailable"
        LOG.error("Job %s failed, upstream error: %s", job_id, type(exc).__name__)
    except Exception as exc:
        error = "Internal worker error"
        LOG.error("Job %s crashed: %s", job_id, type(exc).__name__)

    return result, error


def send_heartbeat(healthy: bool, message: str) -> None:
    if not KUMA_PUSH_URL:
        return
    try:
        httpx.get(
            KUMA_PUSH_URL,
            params={"status": "up" if healthy else "down", "msg": message},
            timeout=10.0,
        )
    except httpx.HTTPError as exc:
        LOG.warning("Heartbeat failed: %s", type(exc).__name__)


def main() -> None:
    logging.basicConfig(
        level=os.environ.get("LOG_LEVEL", "INFO"),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )

    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpcore").setLevel(logging.WARNING)
    stop = threading.Event()

    def request_stop(signum: int, _frame: Any) -> None:
        LOG.info("Received signal %s, shutting down", signum)
        stop.set()

    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)

    LOG.info("Worker started (poll every %.0fs when idle)", IDLE_POLL_SECONDS)

    # Expire idle keep-alive sockets before the idle poll interval so stale sockets are not reused.
    limits = httpx.Limits(
        max_keepalive_connections=2,
        keepalive_expiry=max(1.0, min(3.0, IDLE_POLL_SECONDS - 1.0)),
    )
    with httpx.Client(headers=supabase_headers(), timeout=15.0, limits=limits) as supabase:
        needs_recovery = True
        terminal = None
        backoff = 1.0
        last_heartbeat = 0.0
        healthy, message = True, "OK"

        while not stop.is_set():
            delay = IDLE_POLL_SECONDS
            try:
                if terminal is None:
                    if needs_recovery:
                        recover_interrupted_jobs(supabase)
                    # If the response is lost, resolve the orphan before the next claim.
                    needs_recovery = True
                    job = claim_next_job(supabase)
                    needs_recovery = False
                    if job:
                        terminal = (job["id"], *process_job(supabase, job))
                if terminal is not None:
                    finish_job(supabase, *terminal)
                    LOG.info("Job %s finished (%s)", terminal[0], "failed" if terminal[2] else "done")
                    terminal = None
                    delay = BUSY_POLL_SECONDS
                healthy, message = True, "OK"
                backoff = 1.0
            except httpx.HTTPError as exc:
                if isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code not in (408, 429) and exc.response.status_code < 500:
                    LOG.error("Supabase rejected the worker request (HTTP %s)", exc.response.status_code)
                    raise SystemExit(1) from None
                healthy, message = False, "Supabase unreachable or rejected the request"
                LOG.error("Supabase request failed: %s", type(exc).__name__)
                delay = backoff + random.uniform(0.0, 1.5)
                backoff = min(backoff * 2, MAX_BACKOFF_SECONDS)
            except ValueError as exc:
                LOG.error("Supabase returned malformed JSON: %s", type(exc).__name__)
                raise SystemExit(1) from None

            now = time.monotonic()
            if now - last_heartbeat >= HEARTBEAT_SECONDS:
                send_heartbeat(healthy, message)
                last_heartbeat = now

            stop.wait(delay)

    LOG.info("Worker stopped")


if __name__ == "__main__":
    main()
