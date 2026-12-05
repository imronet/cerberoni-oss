"""Library operations for the existing single-instance homelab worker.

Credentials are discovered through Seerr and remain inside the worker. Delete
jobs require authorization and a signed, expiring preview of the same files.
Unified Media + qBittorrent deletion uses deterministic API correlation
(downloadId -> torrent hash) and optional inode verification, never fuzzy title
matching, and protects shared/season-pack torrents from automatic deletion.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import shutil
import time
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlsplit

import httpx

LIBRARY_TYPES = frozenset({"library_list", "library_preview", "library_delete"})
GIB = 1024 ** 3
HASH_RE = re.compile(r"^[a-fA-F0-9]{40}$|^[a-fA-F0-9]{64}$")
POSTER_URL_RE = re.compile(
    r"https://(?:image\.tmdb\.org/t/p/(?:original|w[0-9]+)|artworks\.thetvdb\.com/banners(?:/[a-z0-9_-]+)*)/[a-z0-9_-]+\.(?:jpe?g|png|webp)",
    re.IGNORECASE,
)
VIDEO_EXTS = frozenset({".mkv", ".mp4", ".avi", ".m4v", ".mov", ".ts", ".m2ts", ".wmv", ".webm"})
SEASON_MARKER_RE = re.compile(r"(?:^|[^a-z0-9])(?:s(\d{1,2})e\d{1,3}|season[\s._-]*(\d{1,2}))(?:[^a-z0-9]|$)", re.IGNORECASE)
MAX_MATCHED_TORRENTS = 20


class LibraryError(Exception):
    """An expected library operation failure safe to show in the application."""


def resolve_disk_path(library_root: str | None = None, download_root: str | None = None) -> str:
    """Return the configured media/download mount path when present, falling back to '/'."""
    for candidate in (
        os.environ.get("DISK_USAGE_PATH", "").strip(),
        library_root,
        download_root,
        os.environ.get("LIBRARY_MEDIA_ROOT", "").strip(),
        os.environ.get("QBIT_DOWNLOAD_ROOT", "").strip(),
    ):
        if candidate and os.path.exists(candidate):
            return candidate
    return "/"


def normalize_hash(value: Any) -> str | None:
    if isinstance(value, str):
        clean = value.strip().lower()
        if HASH_RE.fullmatch(clean):
            return clean
    return None


def is_video_file(name: str) -> bool:
    return Path(name).suffix.lower() in VIDEO_EXTS


def extract_season_numbers_from_paths(paths: list[str]) -> set[int]:
    seasons: set[int] = set()
    for path in paths:
        for match in SEASON_MARKER_RE.finditer(path):
            raw = match.group(1) or match.group(2)
            if raw is not None:
                seasons.add(int(raw))
    return seasons


def compute_reclaimed_bytes(library_bytes: int, matched_torrents: list[dict[str, Any]]) -> tuple[int, int]:
    """Compute hardlink-aware estimated reclaimed bytes for library-only vs unified deletion.

    Because /DATA/Media hardlinks files from /DATA/Downloads:
    - Deleting only the library entry while keeping matched torrent(s) frees ~0 bytes
      for shared blocks (only unlinked bytes beyond matched torrent sizes).
    - Deleting library + safe torrents avoids double-counting shared blocks.
    """
    lib = max(0, int(library_bytes))
    if not matched_torrents:
        return lib, lib
    all_torrent_bytes = sum(max(0, int(t.get("size_bytes", 0))) for t in matched_torrents)
    safe_bytes = sum(max(0, int(t.get("size_bytes", 0))) for t in matched_torrents if t.get("safe_to_delete"))
    shared_bytes = sum(max(0, int(t.get("size_bytes", 0))) for t in matched_torrents if not t.get("safe_to_delete"))
    library_only = max(0, lib - all_torrent_bytes)
    if safe_bytes <= 0:
        return library_only, library_only
    if shared_bytes > 0:
        with_torrents = max(safe_bytes, max(0, lib - shared_bytes))
    else:
        with_torrents = max(lib, safe_bytes)
    return library_only, with_torrents


def match_torrents_by_inode(
    library_paths: list[str],
    qbit_torrents: list[dict[str, Any]],
    torrent_files_map: dict[str, list[dict[str, Any]]],
    *,
    library_root: str | None = None,
    download_root: str | None = None,
) -> dict[str, dict[str, int]]:
    """Optional deterministic secondary correlation using (st_dev, st_ino) hardlink matching.

    Only active when both library_root and download_root exist on the worker filesystem.
    Never traverses outside the configured roots.
    """
    if not library_root or not download_root:
        return {}
    lib_base = Path(library_root)
    dl_base = Path(download_root)
    if not lib_base.is_dir() or not dl_base.is_dir():
        return {}

    target_inodes: set[tuple[int, int]] = set()
    for raw_path in library_paths:
        candidate = Path(raw_path)
        if not candidate.is_absolute():
            candidate = lib_base / raw_path
        try:
            resolved = candidate.resolve(strict=True)
            resolved.relative_to(lib_base.resolve(strict=True))
            st = os.stat(resolved)
            target_inodes.add((st.st_dev, st.st_ino))
        except (OSError, ValueError):
            continue

    if not target_inodes:
        return {}

    dl_base_resolved = dl_base.resolve(strict=True)
    matches: dict[str, dict[str, int]] = {}
    for torrent in qbit_torrents:
        h = normalize_hash(torrent.get("hash"))
        if not h:
            continue
        save_path = torrent.get("save_path") or ""
        files = torrent_files_map.get(h) or []
        matched_count = 0
        total_video = 0
        for file_row in files:
            rel_name = file_row.get("name")
            if not isinstance(rel_name, str) or not rel_name:
                continue
            if is_video_file(rel_name):
                total_video += 1
            candidates = []
            if save_path:
                candidates.append(Path(save_path) / rel_name)
            candidates.append(dl_base / rel_name)
            for path_candidate in candidates:
                try:
                    resolved = path_candidate.resolve(strict=True)
                    resolved.relative_to(dl_base_resolved)
                    st = os.stat(resolved)
                    if (st.st_dev, st.st_ino) in target_inodes:
                        matched_count += 1
                        break
                except (OSError, ValueError):
                    continue
        if matched_count > 0:
            matches[h] = {"matched_files": matched_count, "total_video_files": total_video}
    return matches


class Qbit:
    """Private Web API client. Credentials never enter queue results."""

    def __init__(self, url: str, username: str, password: str):
        parsed = urlsplit(url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise LibraryError("La dirección privada de qBittorrent no es válida.")
        if not username or not password:
            raise LibraryError("Faltan las credenciales privadas de qBittorrent en el worker.")
        self.url = url.rstrip("/")
        self.identity = digest(["qbittorrent", self.url])
        self.client = httpx.Client(timeout=10, follow_redirects=False, headers={
            "Origin": f"{parsed.scheme}://{parsed.netloc}", "Referer": self.url + "/"})
        try:
            response = self.client.post(self.url + "/api/v2/auth/login", data={"username": username, "password": password})
            if response.status_code != 200 or response.text.strip() != "Ok.":
                raise LibraryError("qBittorrent rechazó el acceso. Revisa las credenciales en el instalador del worker.")
        except Exception:
            self.client.close()
            raise

    @classmethod
    def from_environment(cls) -> Qbit:
        try:
            username = base64.b64decode(os.environ.get("QBIT_USERNAME_B64", ""), validate=True).decode()
            password = base64.b64decode(os.environ.get("QBIT_PASSWORD_B64", ""), validate=True).decode()
        except (ValueError, UnicodeError):
            raise LibraryError("Las credenciales privadas de qBittorrent no son válidas. Ejecuta de nuevo el instalador.") from None
        try:
            return cls(os.environ.get("QBIT_URL", "http://qbittorrent:8080"), username, password)
        except (httpx.ConnectError, httpx.TimeoutException):
            raise LibraryError("No se pudo conectar con qBittorrent. Puede estar detenido; usa el ayudante de arranque para mantener las descargas pausadas.") from None

    def call(self, method: str, path: str, *, text: bool = False, allow_missing: bool = False, **kwargs: Any) -> Any:
        response = self.client.request(method, self.url + "/api/v2/" + path, **kwargs)
        if response.status_code == 404 and allow_missing:
            return None
        if not 200 <= response.status_code < 300:
            raise LibraryError(f"qBittorrent respondió HTTP {response.status_code}. No repitas un borrado sin actualizar el listado.")
        return response.text if text else response.json()

    def torrents(self, identity: str | None = None) -> list[dict[str, Any]]:
        if identity is not None and not HASH_RE.fullmatch(identity):
            raise LibraryError("El identificador del torrent no es válido.")
        rows = self.call("GET", "torrents/info", params={"hashes": identity} if identity else {})
        if not isinstance(rows, list):
            raise LibraryError("qBittorrent no devolvió una lista válida.")
        if identity and any(str(row.get("hash", "")).lower() != identity.lower() for row in rows):
            raise LibraryError("qBittorrent devolvió un torrent diferente al seleccionado.")
        return rows

    def files(self, identity: str) -> list[dict[str, Any]]:
        if not HASH_RE.fullmatch(identity):
            raise LibraryError("El identificador del torrent no es válido.")
        rows = self.call("GET", "torrents/files", params={"hash": identity})
        if not isinstance(rows, list) or not rows or len(rows) > 500:
            raise LibraryError("No se pudo revisar el contenido completo del torrent o supera 500 archivos.")
        if any(not isinstance(row.get("name"), str) or not row["name"] or not isinstance(row.get("size"), int) or row["size"] < 0 or not isinstance(row.get("index"), int) for row in rows):
            raise LibraryError("qBittorrent devolvió archivos que no se pueden verificar.")
        return rows

    def remove(self, identity: str) -> None:
        if not HASH_RE.fullmatch(identity):
            raise LibraryError("El identificador del torrent no es válido.")
        self.call("POST", "torrents/delete", data={"hashes": identity, "deleteFiles": "true"}, text=True)

    def stop_all(self) -> None:
        result = self.call("POST", "torrents/stop", data={"hashes": "all"}, text=True, allow_missing=True)
        if result is None:
            self.call("POST", "torrents/pause", data={"hashes": "all"}, text=True)

    def close(self) -> None:
        self.client.close()


def positive(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def canonical(value: Any) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def digest(value: Any) -> str:
    return hashlib.sha256(canonical(value)).hexdigest()


class Arr:
    def __init__(self, config: dict[str, Any], kind: str):
        host = config.get("hostname", "")
        port = config.get("port")
        base = config.get("baseUrl") or ""
        key = config.get("apiKey")
        if not isinstance(host, str) or not host or any(char in host for char in "/@?#"):
            raise LibraryError("La dirección del servicio en Seerr no es válida.")
        if not positive(port) or port > 65535 or not isinstance(key, str) or not key:
            raise LibraryError("El servicio de Seerr no tiene puerto o clave válidos.")
        if not isinstance(base, str) or "?" in base or "#" in base:
            raise LibraryError("La ruta base del servicio en Seerr no es válida.")
        scheme = "https" if config.get("useSsl") else "http"
        host = f"[{host}]" if ":" in host and not host.startswith("[") else host
        self.url = f"{scheme}://{host}:{port}/{base.strip('/')}".rstrip("/") + "/api/v3"
        self.identity = digest([kind, config.get("id"), self.url])
        self.kind = kind
        self.client = httpx.Client(headers={"X-Api-Key": key}, timeout=25, follow_redirects=False)

    def call(self, method: str, path: str, *, missing_ok: bool = False, **kwargs: Any) -> Any:
        response = self.client.request(method, self.url + path, **kwargs)
        if response.status_code == 404 and missing_ok:
            return None
        if not 200 <= response.status_code < 300:
            raise LibraryError(f"{'Radarr' if self.kind == 'movie' else 'Sonarr'} respondió HTTP {response.status_code}. Actualiza la biblioteca antes de reintentar.")
        return response.json() if response.content else None

    def close(self) -> None:
        self.client.close()


class Library:
    def __init__(self, seerr_call: Callable[..., Any], signing_key: str, admin_id: str,
                 arr_factory: Callable[..., Any] = Arr, now: Callable[[], float] = time.time,
                 qbit_factory: Callable[[], Any] = Qbit.from_environment,
                 authorize: Callable[[str, str], None] | None = None,
                 on_deleted: Callable[[str, int], None] | None = None,
                 library_root: str | None = None,
                 download_root: str | None = None):
        self.seerr_call = seerr_call
        self.key = hmac.digest(signing_key.encode(), b"homelab-library-v1", "sha256")
        self.admin_id = admin_id.strip()
        self.arr_factory = arr_factory
        self.now = now
        self.qbit_factory = qbit_factory
        self.authorize = authorize
        self.on_deleted = on_deleted
        self.library_root = library_root if library_root is not None else (os.environ.get("LIBRARY_MEDIA_ROOT", "").strip() or None)
        self.download_root = download_root if download_root is not None else (os.environ.get("QBIT_DOWNLOAD_ROOT", "").strip() or None)

    def service(self, kind: str) -> Any:
        try:
            configs = self.seerr_call("GET", "/settings/" + ("radarr" if kind == "movie" else "sonarr"))
        except Exception:
            raise LibraryError("No se pudo leer el servicio configurado en Seerr.") from None
        candidates = [item for item in configs if item.get("isDefault") and not item.get("is4k")] if isinstance(configs, list) else []
        if len(candidates) != 1:
            raise LibraryError("Configura exactamente un servidor predeterminado sin 4K de este tipo en Seerr.")
        return self.arr_factory(candidates[0], kind)

    def can_authorize(self, kind: str, operation: str) -> bool:
        if self.authorize is None:
            return True
        try:
            self.authorize(kind, operation)
            return True
        except Exception:
            return False

    def run(self, job: dict[str, Any]) -> dict[str, Any]:
        if self.authorize is None and (not self.admin_id or str(job.get("user_id")) != self.admin_id):
            raise LibraryError("La biblioteca solo está habilitada para el usuario administrador del worker.")
        payload = job.get("payload")
        if not isinstance(payload, dict):
            raise LibraryError("La operación de biblioteca no es válida.")
        action = job.get("type")
        if self.authorize is not None:
            if action not in LIBRARY_TYPES:
                raise LibraryError("Operación de biblioteca desconocida.")
            kind = payload.get("media_type")
            if action == "library_delete":
                body = self.verify(payload.get("confirmation"), str(job["user_id"]))
                if kind != body["selection"]["media_type"]:
                    raise LibraryError("El destino no coincide con la confirmación firmada. No se borró nada.")
            if kind not in ("movie", "tv", "download"):
                raise LibraryError("La aplicación seleccionada no es válida.")
            self.authorize(kind, "read" if action == "library_list" else "delete")
        if action == "library_list":
            return self.listing(payload)
        if action == "library_preview":
            return self.preview(payload, job)
        if action == "library_delete":
            return self.delete(payload, job)
        raise LibraryError("Operación de biblioteca desconocida.")

    def listing(self, payload: dict[str, Any]) -> dict[str, Any]:
        kind = payload.get("media_type", "movie")
        if kind == "download":
            return self.download_listing(payload)
        if kind not in ("movie", "tv"):
            raise LibraryError("Selecciona películas o series.")
        page = payload.get("page", 1)
        query = payload.get("query", "")
        if not positive(page) or not isinstance(query, str) or len(query) > 100:
            raise LibraryError("La página o la búsqueda no es válida.")
        arr = self.service(kind)
        try:
            rows = arr.call("GET", "/movie" if kind == "movie" else "/series")
            if not isinstance(rows, list):
                raise LibraryError("El servicio no devolvió una biblioteca válida.")
            items = []
            for row in rows:
                stats = row.get("statistics") or {}
                size = row.get("sizeOnDisk", 0) if kind == "movie" else stats.get("sizeOnDisk", 0)
                if (not size and not (row.get("hasFile") if kind == "movie" else stats.get("episodeFileCount"))) or query.casefold() not in row.get("title", "").casefold():
                    continue
                seasons = [{"number": s["seasonNumber"], "size_bytes": (s.get("statistics") or {}).get("sizeOnDisk", 0),
                            "files": (s.get("statistics") or {}).get("episodeFileCount")}
                           for s in row.get("seasons", [])]
                poster_url = next((image["remoteUrl"] for image in row.get("images") or []
                    if isinstance(image, dict) and image.get("coverType") == "poster"
                    and isinstance(image.get("remoteUrl"), str) and POSTER_URL_RE.fullmatch(image["remoteUrl"])), None)
                tmdb_id = row.get("tmdbId") if positive(row.get("tmdbId")) else None
                items.append({"id": row["id"], "tmdb_id": tmdb_id, "media_type": kind, "title": row["title"],
                              "year": row.get("year"), "size_bytes": size or 0, "seasons": seasons, "poster_url": poster_url})
            items.sort(key=lambda item: (-item["size_bytes"], item["title"].casefold()))
            start = (page - 1) * 20
            return {"items": items[start:start + 20], "page": page, "total": len(items),
                    "pages": max(1, (len(items) + 19) // 20), "media_type": kind, "query": query,
                    "library_bytes": sum(item["size_bytes"] for item in items), "version": 1}
        finally:
            arr.close()

    def selection(self, payload: dict[str, Any]) -> dict[str, Any]:
        kind, identity, scope = payload.get("media_type"), payload.get("id"), payload.get("scope")
        if kind == "download":
            if not isinstance(identity, str) or not HASH_RE.fullmatch(identity) or scope != "all" or payload.get("seasons"):
                raise LibraryError("Selecciona un torrent completo. Este borrado incluye todos sus archivos, no una temporada aislada.")
            return {"media_type": "download", "id": identity.lower(), "scope": "all", "seasons": []}
        if kind not in ("movie", "tv") or not positive(identity) or scope not in ("all", "seasons"):
            raise LibraryError("Selecciona un título válido para revisar el borrado.")
        seasons = payload.get("seasons", [])
        if scope == "seasons":
            if kind != "tv" or not isinstance(seasons, list) or not 1 <= len(seasons) <= 100 or any(not isinstance(s, int) or isinstance(s, bool) or s < 0 for s in seasons) or len(set(seasons)) != len(seasons):
                raise LibraryError("Selecciona las temporadas que quieres borrar.")
        elif seasons:
            raise LibraryError("Un borrado completo no debe incluir temporadas individuales.")
        return {"media_type": kind, "id": identity, "scope": scope, "seasons": sorted(seasons)}

    def snapshot(self, arr: Any, selection: dict[str, Any]) -> tuple[dict[str, Any], list[dict[str, Any]], str]:
        kind, identity = selection["media_type"], selection["id"]
        entity = arr.call("GET", f"/{'movie' if kind == 'movie' else 'series'}/{identity}", missing_ok=True)
        if entity is None:
            raise LibraryError("El título ya no existe en la biblioteca. Actualiza la lista.")
        if not isinstance(entity, dict) or entity.get("id") != identity:
            raise LibraryError("El servicio devolvió un título inesperado.")
        files = arr.call("GET", "/moviefile" if kind == "movie" else "/episodefile", params={"movieId" if kind == "movie" else "seriesId": identity})
        if not isinstance(files, list) or any(not positive(f.get("id")) or f.get("movieId" if kind == "movie" else "seriesId") != identity for f in files):
            raise LibraryError("No se pudo verificar la lista de archivos del título.")
        if selection["scope"] == "seasons":
            requested = set(selection["seasons"])
            existing = {s["seasonNumber"] for s in entity.get("seasons", [])}
            if not requested <= existing:
                raise LibraryError("Una temporada seleccionada ya no existe.")
            episodes = arr.call("GET", "/episode", params={"seriesId": identity})
            if not isinstance(episodes, list):
                raise LibraryError("No se pudieron verificar los episodios de las temporadas.")
            references: dict[int, set[int]] = {}
            for episode in episodes:
                if episode.get("episodeFileId"):
                    references.setdefault(episode["episodeFileId"], set()).add(episode.get("seasonNumber"))
            selected = []
            for file in files:
                linked = references.get(file["id"], set())
                if file.get("seasonNumber") in requested or linked & requested:
                    if not linked or not linked <= requested or file.get("seasonNumber") not in requested:
                        raise LibraryError("Un archivo contiene episodios fuera de las temporadas elegidas. No se borró nada.")
                    selected.append(file)
            files = selected
        if not files:
            raise LibraryError("La selección no tiene archivos descargados para borrar.")
        if any(not isinstance(f.get("size"), int) or f["size"] < 0 for f in files):
            raise LibraryError("No se pudo verificar el tamaño de los archivos.")
        state = {"selection": selection, "server": arr.identity, "title": entity.get("title"),
                 "path": entity.get("path"), "added": entity.get("added"),
                 "files": sorted([{k: f.get(k) for k in ("id", "path", "relativePath", "size", "dateAdded", "seasonNumber")} for f in files], key=lambda f: f["id"])}
        return entity, files, digest(state)

    def _safe_arr_get(self, arr: Any, path: str, **kwargs: Any) -> Any:
        try:
            return arr.call("GET", path, missing_ok=True, **kwargs)
        except (LibraryError, httpx.HTTPError, AssertionError, KeyError, TypeError):
            return None

    def correlate_torrents(
        self,
        arr: Any,
        selection: dict[str, Any],
        entity: dict[str, Any],
        files: list[dict[str, Any]],
    ) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
        """Deterministically correlate qBittorrent torrents for a movie or TV deletion.

        Primary: Radarr/Sonarr history + queue downloadId -> exact case-insensitive torrent.hash.
        Secondary: optional (st_dev, st_ino) hardlink verification if local mounts exist.
        NEVER uses fuzzy title matching.
        Returns (public_matched_torrents, signed_safe_torrent_snapshots).
        """
        kind, identity, scope = selection["media_type"], selection["id"], selection["scope"]
        requested_seasons = set(selection.get("seasons") or [])

        # 1. Collect deterministic downloadIds from Radarr/Sonarr history + queue.
        api_hashes: set[str] = set()
        hash_seasons: dict[str, set[int]] = {}
        shared_by_other_entity: set[str] = set()

        episode_season_by_id: dict[int, int] = {}
        if kind == "tv":
            raw_episodes = self._safe_arr_get(arr, "/episode", params={"seriesId": identity})
            if isinstance(raw_episodes, list):
                for ep in raw_episodes:
                    if isinstance(ep, dict) and isinstance(ep.get("id"), int) and isinstance(ep.get("seasonNumber"), int):
                        episode_season_by_id[ep["id"]] = ep["seasonNumber"]

        history_path = "/history/movie" if kind == "movie" else "/history/series"
        history_param = {"movieId": identity} if kind == "movie" else {"seriesId": identity}
        history_rows = self._safe_arr_get(arr, history_path, params=history_param)
        if isinstance(history_rows, dict) and isinstance(history_rows.get("records"), list):
            history_rows = history_rows["records"]
        if isinstance(history_rows, list):
            for row in history_rows:
                if not isinstance(row, dict):
                    continue
                h = normalize_hash(row.get("downloadId"))
                if not h:
                    continue
                api_hashes.add(h)
                if kind == "tv":
                    ep_info = row.get("episode") if isinstance(row.get("episode"), dict) else {}
                    season_num = ep_info.get("seasonNumber")
                    if not isinstance(season_num, int) and isinstance(row.get("episodeId"), int):
                        season_num = episode_season_by_id.get(row["episodeId"])
                    if isinstance(season_num, int):
                        hash_seasons.setdefault(h, set()).add(season_num)

        queue_data = self._safe_arr_get(arr, "/queue", params={"page": 1, "pageSize": 100})
        queue_rows = queue_data.get("records") if isinstance(queue_data, dict) else queue_data
        if isinstance(queue_rows, list):
            entity_key = "movieId" if kind == "movie" else "seriesId"
            for row in queue_rows:
                if not isinstance(row, dict):
                    continue
                h = normalize_hash(row.get("downloadId"))
                if not h:
                    continue
                row_entity = row.get(entity_key)
                if row_entity == identity:
                    api_hashes.add(h)
                    if kind == "tv" and isinstance(row.get("episodeId"), int):
                        season_num = episode_season_by_id.get(row["episodeId"])
                        if isinstance(season_num, int):
                            hash_seasons.setdefault(h, set()).add(season_num)
                elif row_entity is not None:
                    shared_by_other_entity.add(h)

        # Cross-check recent global history for any downloadId shared across multiple entities.
        if api_hashes:
            global_history = self._safe_arr_get(arr, "/history", params={"page": 1, "pageSize": 200})
            global_rows = global_history.get("records") if isinstance(global_history, dict) else global_history
            if isinstance(global_rows, list):
                entity_key = "movieId" if kind == "movie" else "seriesId"
                for row in global_rows:
                    if not isinstance(row, dict):
                        continue
                    h = normalize_hash(row.get("downloadId"))
                    if h in api_hashes:
                        row_entity = row.get(entity_key)
                        if row_entity is not None and row_entity != identity:
                            shared_by_other_entity.add(h)

        # 2. Query qBittorrent (graceful fallback if unavailable or unconfigured).
        try:
            qbit = self.qbit_factory()
        except Exception:
            return [], []

        try:
            all_torrents = qbit.torrents()
            torrents_by_hash: dict[str, dict[str, Any]] = {}
            for row in all_torrents:
                h = normalize_hash(row.get("hash"))
                if h:
                    torrents_by_hash[h] = row

            matched_api_hashes = [h for h in sorted(api_hashes) if h in torrents_by_hash]

            # Optional secondary inode verification if both roots exist on worker filesystem.
            library_paths = []
            for f in files:
                if isinstance(f.get("path"), str) and f["path"]:
                    library_paths.append(f["path"])
                elif isinstance(entity.get("path"), str) and isinstance(f.get("relativePath"), str):
                    library_paths.append(str(Path(entity["path"]) / f["relativePath"]))

            torrent_files_cache: dict[str, list[dict[str, Any]]] = {}
            inode_matches: dict[str, dict[str, int]] = {}
            if self.library_root and self.download_root and library_paths:
                for h in sorted(torrents_by_hash):
                    try:
                        torrent_files_cache[h] = qbit.files(h)
                    except LibraryError:
                        continue
                inode_matches = match_torrents_by_inode(
                    library_paths,
                    list(torrents_by_hash.values()),
                    torrent_files_cache,
                    library_root=self.library_root,
                    download_root=self.download_root,
                )

            all_matched_hashes = sorted(set(matched_api_hashes) | set(inode_matches.keys()))[:MAX_MATCHED_TORRENTS]
            if not all_matched_hashes:
                return [], []

            selected_file_count = len(files)
            all_series_seasons = {
                s["seasonNumber"]
                for s in (entity.get("seasons") or [])
                if isinstance(s, dict) and isinstance(s.get("seasonNumber"), int)
                and ((s.get("statistics") or {}).get("episodeFileCount") or 0) > 0
            }

            matched_public: list[dict[str, Any]] = []
            safe_snapshots: list[dict[str, str]] = []

            for h in all_matched_hashes:
                torrent = torrents_by_hash[h]
                in_api = h in api_hashes
                in_inode = h in inode_matches
                match_source = "api+inode" if (in_api and in_inode) else ("api" if in_api else "inode")
                t_name = torrent.get("name") if isinstance(torrent.get("name"), str) else h
                t_size = torrent.get("size", torrent.get("total_size", 0))
                if not isinstance(t_size, int) or t_size < 0:
                    t_size = 0
                t_state = str(torrent.get("state") or "unknown")[:40]

                snapshot_fp: str | None = None
                t_files: list[dict[str, Any]] | None = None
                try:
                    _, t_files, snapshot_fp = self.download_snapshot(
                        qbit, {"media_type": "download", "id": h, "scope": "all", "seasons": []}
                    )
                except LibraryError:
                    snapshot_fp = None
                    t_files = None

                shared_pack = False
                if h in shared_by_other_entity:
                    shared_pack = True
                elif scope == "seasons":
                    known_seasons = hash_seasons.get(h, set())
                    if known_seasons and not (known_seasons <= requested_seasons):
                        shared_pack = True
                    if t_files is not None:
                        video_paths = [f["name"] for f in t_files if is_video_file(f["name"])]
                        path_seasons = extract_season_numbers_from_paths(video_paths)
                        if path_seasons and not (path_seasons <= requested_seasons):
                            shared_pack = True
                        elif len(video_paths) > selected_file_count:
                            shared_pack = True
                        elif not known_seasons and not path_seasons and len(all_series_seasons - requested_seasons) > 0:
                            # Fail-safe for partial series deletion when torrent season ownership cannot be proven.
                            shared_pack = True
                    if in_inode:
                        info = inode_matches[h]
                        if info["total_video_files"] > info["matched_files"]:
                            shared_pack = True
                elif in_inode:
                    info = inode_matches[h]
                    if info["total_video_files"] > info["matched_files"]:
                        shared_pack = True

                safe_to_delete = (not shared_pack) and (snapshot_fp is not None)
                matched_public.append({
                    "hash": h,
                    "name": t_name[:200],
                    "size_bytes": t_size,
                    "state": t_state,
                    "match_source": match_source,
                    "shared_pack": shared_pack,
                    "safe_to_delete": safe_to_delete,
                })
                if safe_to_delete and snapshot_fp is not None:
                    safe_snapshots.append({"hash": h, "fingerprint": snapshot_fp})

            return matched_public, safe_snapshots
        finally:
            qbit.close()

    def sign(self, body: dict[str, Any]) -> str:
        encoded = base64.urlsafe_b64encode(canonical(body)).rstrip(b"=").decode()
        return encoded + "." + hmac.new(self.key, encoded.encode(), hashlib.sha256).hexdigest()

    def verify(self, token: Any, user_id: str) -> dict[str, Any]:
        try:
            if not isinstance(token, str) or len(token) > 6000:
                raise ValueError()
            encoded, signature = token.split(".")
            expected = hmac.new(self.key, encoded.encode(), hashlib.sha256).hexdigest()
            if not hmac.compare_digest(signature, expected):
                raise ValueError()
            body = json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)))
            if body["user_id"] != user_id or body["expires"] <= self.now() or body["version"] != 1:
                raise ValueError()
            self.selection(body["selection"])
            if "delete_torrents" in body and not isinstance(body["delete_torrents"], bool):
                raise ValueError()
            if "torrents" in body:
                if not isinstance(body["torrents"], list) or len(body["torrents"]) > MAX_MATCHED_TORRENTS:
                    raise ValueError()
                for entry in body["torrents"]:
                    if not isinstance(entry, dict) or not normalize_hash(entry.get("hash")) or not isinstance(entry.get("fingerprint"), str) or len(entry["fingerprint"]) != 64:
                        raise ValueError()
            return body
        except (ValueError, KeyError, TypeError):
            raise LibraryError("La confirmación no es válida o caducó. Revisa de nuevo el borrado.") from None

    def preview(self, payload: dict[str, Any], job: dict[str, Any]) -> dict[str, Any]:
        selection = self.selection(payload)
        if selection["media_type"] == "download":
            return self.download_preview(selection, job)
        arr = self.service(selection["media_type"])
        try:
            entity, files, fingerprint = self.snapshot(arr, selection)
            expires = int(self.now()) + 600
            library_bytes = sum(f["size"] for f in files)
            matched_torrents, safe_snapshots = self.correlate_torrents(arr, selection, entity, files)
            can_delete_torrents = bool(safe_snapshots) and self.can_authorize("download", "delete")
            reclaimed_lib_only, reclaimed_with_torrents = compute_reclaimed_bytes(library_bytes, matched_torrents)

            base_body = {
                "version": 1,
                "user_id": str(job["user_id"]),
                "preview_id": str(job["id"]),
                "selection": selection,
                "fingerprint": fingerprint,
                "expires": expires,
            }
            confirmation = self.sign(base_body)
            result: dict[str, Any] = {
                "title": entity["title"],
                **selection,
                "size_bytes": library_bytes,
                "file_count": len(files),
                "expires": expires,
                "confirmation": confirmation,
                "matched_torrents": matched_torrents,
                "can_delete_torrents": can_delete_torrents,
                "reclaimed_library_only_bytes": reclaimed_lib_only,
                "reclaimed_with_torrents_bytes": reclaimed_with_torrents if can_delete_torrents else reclaimed_lib_only,
                "notice": (
                    "Se detectaron torrents asociados en qBittorrent. Puedes eliminar ambos en un solo paso o conservar los torrents."
                    if can_delete_torrents
                    else "Este paso elimina los archivos de biblioteca mediante Sonarr/Radarr. Para recuperar también las descargas, revisa sus paquetes en la pestaña Descargas. El espacio puede permanecer ocupado por hardlinks o papelera."
                ),
            }
            if can_delete_torrents and safe_snapshots:
                unified_body = {
                    **base_body,
                    "delete_torrents": True,
                    "torrents": safe_snapshots,
                }
                result["confirmation_with_torrents"] = self.sign(unified_body)
            return result
        finally:
            arr.close()

    def delete(self, payload: dict[str, Any], job: dict[str, Any]) -> dict[str, Any]:
        body = self.verify(payload.get("confirmation"), str(job["user_id"]))
        selection = body["selection"]
        if selection["media_type"] == "download":
            return self.download_delete(body, selection)
        delete_torrents = bool(body.get("delete_torrents", False))
        signed_torrents: list[dict[str, str]] = body.get("torrents") or []
        if delete_torrents and not signed_torrents:
            raise LibraryError("La confirmación firmada no incluye torrents válidos para eliminar.")

        arr = self.service(selection["media_type"])
        qbit = None
        try:
            entity, files, fingerprint = self.snapshot(arr, selection)
            if not hmac.compare_digest(fingerprint, body["fingerprint"]):
                raise LibraryError("La biblioteca cambió desde la revisión. No se borró nada; revisa de nuevo la selección.")
            if self.authorize is not None:
                self.authorize(selection["media_type"], "delete")
                if delete_torrents:
                    self.authorize("download", "delete")

            # Pre-revalidate every signed torrent BEFORE deleting anything in Radarr/Sonarr.
            if delete_torrents:
                qbit = self.qbit_factory()
                for entry in signed_torrents:
                    h = entry["hash"].lower()
                    _, _, current_fp = self.download_snapshot(qbit, {"media_type": "download", "id": h, "scope": "all", "seasons": []})
                    if not hmac.compare_digest(current_fp, entry["fingerprint"]):
                        raise LibraryError("Un torrent asociado cambió desde la revisión. No se borró nada; revisa de nuevo.")

            disk_path = resolve_disk_path(self.library_root, self.download_root)
            before = shutil.disk_usage(disk_path).free
            if selection["scope"] == "all":
                endpoint = "movie" if selection["media_type"] == "movie" else "series"
                exclusion = "addImportExclusion" if endpoint == "movie" else "addImportListExclusion"
                arr.call("DELETE", f"/{endpoint}/{selection['id']}", params={"deleteFiles": "true", exclusion: "true"})
                removed = len(files)
                complete = arr.call("GET", f"/{endpoint}/{selection['id']}", missing_ok=True) is None
            else:
                updated = dict(entity)
                updated["seasons"] = [{**season, "monitored": False} if season["seasonNumber"] in selection["seasons"] else season for season in entity["seasons"]]
                arr.call("PUT", f"/series/{selection['id']}", json=updated)
                removed = 0
                for file in files:
                    try:
                        arr.call("DELETE", f"/episodefile/{file['id']}")
                        removed += 1
                    except (LibraryError, httpx.HTTPError):
                        break
                remaining = arr.call("GET", "/episodefile", params={"seriesId": selection["id"]})
                complete = isinstance(remaining, list) and not ({f["id"] for f in files} & {f["id"] for f in remaining})

            torrents_deleted = 0
            torrents_requested = len(signed_torrents) if delete_torrents else 0
            if delete_torrents and complete and qbit is not None:
                for entry in signed_torrents:
                    h = entry["hash"].lower()
                    try:
                        _, _, current_fp = self.download_snapshot(qbit, {"media_type": "download", "id": h, "scope": "all", "seasons": []})
                        if not hmac.compare_digest(current_fp, entry["fingerprint"]):
                            continue
                        qbit.remove(h)
                        for _ in range(10):
                            if not qbit.torrents(h):
                                torrents_deleted += 1
                                break
                            time.sleep(0.5)
                    except (LibraryError, httpx.HTTPError):
                        continue
                for _ in range(4):
                    if shutil.disk_usage(disk_path).free > before:
                        break
                    time.sleep(0.5)

            if selection["scope"] == "all" and complete and self.on_deleted is not None:
                tmdb_id = entity.get("tmdbId")
                if positive(tmdb_id):
                    try:
                        self.on_deleted(selection["media_type"], tmdb_id)
                    except Exception:
                        pass

            after = shutil.disk_usage(disk_path).free
            all_complete = complete and (not delete_torrents or torrents_deleted == torrents_requested)
            if delete_torrents and complete:
                if torrents_deleted == torrents_requested:
                    message = f"Se eliminaron los archivos de biblioteca y {torrents_deleted} torrent(s) asociado(s) en qBittorrent."
                else:
                    message = f"La biblioteca se eliminó, pero solo se confirmaron {torrents_deleted} de {torrents_requested} torrent(s). Revisa Descargas."
            elif complete:
                message = "Sonarr/Radarr procesó los archivos de biblioteca. Revisa Descargas si deseas eliminar también los paquetes originales."
            else:
                message = "El borrado no se completó. Actualiza la biblioteca y revisa el servicio antes de repetirlo."

            return {
                "title": entity["title"],
                **selection,
                "complete": all_complete,
                "files_processed": removed,
                "torrents_deleted": torrents_deleted,
                "torrents_requested": torrents_requested,
                "library_bytes": sum(f["size"] for f in files),
                "free_before_gb": round(before / GIB, 2),
                "free_after_gb": round(after / GIB, 2),
                "message": message,
                "notice": "El espacio mostrado es una medición real del disco. Seerr y Jellyfin reflejarán la eliminación al sincronizar.",
            }
        finally:
            if qbit is not None:
                qbit.close()
            arr.close()

    def download_listing(self, payload: dict[str, Any]) -> dict[str, Any]:
        page, query = payload.get("page", 1), payload.get("query", "")
        if not positive(page) or not isinstance(query, str) or len(query) > 100:
            raise LibraryError("La página o la búsqueda no es válida.")
        client = self.qbit_factory()
        try:
            items = []
            for torrent in client.torrents():
                identity = str(torrent.get("hash", "")).lower()
                name = torrent.get("name")
                size = torrent.get("size", torrent.get("total_size", 0))
                if not HASH_RE.fullmatch(identity) or not isinstance(name, str) or not isinstance(size, int) or size < 0:
                    continue
                if query.casefold() not in name.casefold():
                    continue
                items.append({"id": identity, "media_type": "download", "title": name, "year": None,
                              "size_bytes": size, "downloaded_bytes": torrent.get("completed", 0),
                              "seasons": [], "state": torrent.get("state", "unknown")})
            items.sort(key=lambda item: (-item["size_bytes"], item["title"].casefold()))
            pages = max(1, (len(items) + 19) // 20)
            page = min(page, pages)
            return {"items": items[(page - 1) * 20:page * 20], "page": page, "pages": pages,
                    "total": len(items), "media_type": "download", "query": query, "version": 2}
        finally:
            client.close()

    def download_snapshot(self, client: Any, selection: dict[str, Any]) -> tuple[dict[str, Any], list[dict[str, Any]], str]:
        rows = client.torrents(selection["id"])
        if len(rows) != 1:
            raise LibraryError("El torrent ya no existe. Actualiza las descargas.")
        torrent = rows[0]
        if str(torrent.get("hash", "")).lower() != selection["id"] or not isinstance(torrent.get("name"), str):
            raise LibraryError("El torrent recibido no coincide con la selección.")
        files = client.files(selection["id"])
        state = {"server": client.identity, "hash": selection["id"], "name": torrent["name"],
                 "save_path": torrent.get("save_path"), "content_path": torrent.get("content_path"),
                 "added_on": torrent.get("added_on"),
                 "files": sorted([{k: file.get(k) for k in ("index", "name", "size", "priority")} for file in files], key=lambda file: file["index"])}
        return torrent, files, digest(state)

    def download_preview(self, selection: dict[str, Any], job: dict[str, Any]) -> dict[str, Any]:
        client = self.qbit_factory()
        try:
            torrent, files, fingerprint = self.download_snapshot(client, selection)
            expires = int(self.now()) + 600
            body = {"version": 1, "user_id": str(job["user_id"]), "preview_id": str(job["id"]),
                    "selection": selection, "fingerprint": fingerprint, "expires": expires}
            return {"title": torrent["name"], **selection, "size_bytes": sum(file["size"] for file in files),
                    "file_count": len(files), "expires": expires, "confirmation": self.sign(body),
                    "file_details": [{"name": file["name"], "size_bytes": file["size"]} for file in files],
                    "notice": "Este borrado elimina el torrent completo y sus archivos de Downloads, incluidos archivos de otras temporadas si aparecen en esta lista. Las copias de biblioteca que sigan enlazadas se conservan."}
        finally:
            client.close()

    def download_delete(self, body: dict[str, Any], selection: dict[str, Any]) -> dict[str, Any]:
        client = self.qbit_factory()
        try:
            torrent, files, fingerprint = self.download_snapshot(client, selection)
            if not hmac.compare_digest(fingerprint, body["fingerprint"]):
                raise LibraryError("El torrent o sus archivos cambiaron desde la revisión. No se borró nada; revisa otra vez.")
            if self.authorize is not None:
                self.authorize("download", "delete")
            disk_path = resolve_disk_path(self.library_root, self.download_root)
            before = shutil.disk_usage(disk_path).free
            client.remove(selection["id"])
            complete = False
            for _ in range(10):
                if not client.torrents(selection["id"]):
                    complete = True
                    break
                time.sleep(0.5)
            for _ in range(4):
                after = shutil.disk_usage(disk_path).free
                if after > before:
                    break
                time.sleep(0.5)
            after = shutil.disk_usage(disk_path).free
            return {"title": torrent["name"], **selection, "complete": complete,
                    "files_processed": len(files) if complete else 0, "library_bytes": sum(file["size"] for file in files),
                    "free_before_gb": round(before / GIB, 2), "free_after_gb": round(after / GIB, 2),
                    "message": "qBittorrent retiró el torrent y recibió la orden de eliminar sus archivos." if complete else "La orden fue enviada, pero aún no se confirmó la retirada del torrent. Actualiza Descargas antes de repetirla.",
                    "notice": "La eliminación física puede tardar. Si el espacio no aumenta, pueden quedar hardlinks en la biblioteca o archivos abiertos por otro servicio. Los tamaños del paquete no equivalen necesariamente a espacio recuperable."}
        finally:
            client.close()


def run_library_job(job: dict[str, Any], seerr_call: Callable[..., Any], signing_key: str,
                    authorize: Callable[[str, str], None],
                    on_deleted: Callable[[str, int], None] | None = None) -> dict[str, Any]:
    return Library(seerr_call, signing_key, "", authorize=authorize, on_deleted=on_deleted).run(job)
