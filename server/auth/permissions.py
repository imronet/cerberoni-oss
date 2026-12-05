"""Fresh authorization against the persisted job, using the worker's private client."""
from typing import Any
from uuid import UUID

import httpx


class PermissionDenied(Exception):
    """An authorization failure safe to show to the requesting user."""


LIBRARY_APPS = {"movie": "radarr", "tv": "sonarr", "download": "qbittorrent"}


JOB_OPERATIONS = {
    "search_media": ("seerr", "search"),
    "request_media": ("seerr", "request"),
    "disk_status": ("server", "read"),
}


def authorize_job(client: httpx.Client, base_url: str, job_id: Any, app: str, operation: str) -> None:
    try:
        identity = str(UUID(str(job_id)))
    except ValueError:
        raise PermissionDenied("El trabajo no tiene un identificador válido.") from None
    try:
        response = client.post(base_url + "/rest/v1/rpc/worker_authorize_job", json={
            "p_job_id": identity, "p_app": app, "p_operation": operation,
        })
        response.raise_for_status()
        allowed = response.json()
    except (httpx.HTTPError, ValueError):
        raise PermissionDenied("No se pudieron comprobar los permisos. No se ejecutó la operación.") from None
    if allowed is not True:
        raise PermissionDenied("Tu cuenta no tiene permiso para esta operación.")
