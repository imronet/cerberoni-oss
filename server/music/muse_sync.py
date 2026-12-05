"""Import recent listens from verified ListenBrainz profiles."""

import hashlib
from http.client import HTTPException
import json
import logging
import os
import re
import time
import unicodedata
from urllib.error import HTTPError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import Request, urlopen
from uuid import UUID, uuid4

from supabase_client import Supabase, backoff_delay, is_transient, problem

LOG = logging.getLogger(__name__)
PAGE_SIZE = 1000
MAX_PAGES = 10
DAY = 86400
RETRY_ATTEMPTS = 3
CATALOG_BATCH_SIZE = 4
MB_USER_AGENT = "CERBERONI/1.0 (https://github.com/imronet/homelab-requests)"
SPOTIFY_URI = re.compile(r"spotify:track:([A-Za-z0-9]{22})")
SPOTIFY_PATH = re.compile(r"/(?:intl-[a-z]{2}/)?track/([A-Za-z0-9]{22})/?")


def call_with_retry(action, label, *, attempts=RETRY_ATTEMPTS, retry_rate_limit=True):
    for attempt in range(attempts):
        try:
            return action()
        except (OSError, HTTPException) as error:
            if not is_transient(error, retry_rate_limit=retry_rate_limit) or attempt + 1 >= attempts:
                raise
            delay = backoff_delay(attempt, base=1.0, cap=8.0, jitter=0.5)
            LOG.warning("Error transitorio en %s (%s), reintentando.", label, problem(error))
            time.sleep(delay)


def text(value):
    return value.replace("\x00", "").strip()[:250] if isinstance(value, str) else ""


def catalog_key(value):
    normalized = unicodedata.normalize("NFKD", value)
    stripped = "".join(ch for ch in normalized if unicodedata.category(ch) != "Mn")
    return re.sub(r"[^\w]+", " ", stripped.lower(), flags=re.UNICODE).replace("_", " ").strip()


def clean_tags(raw_tags, limit=8):
    seen = set()
    cleaned = []
    for item in raw_tags:
        name = item.get("name") or item.get("tag") if isinstance(item, dict) else item
        tag = text(name).lower()[:45]
        if tag and tag not in seen:
            seen.add(tag)
            cleaned.append(tag)
            if len(cleaned) >= limit:
                break
    return cleaned


def fetch_json(url, *, headers, timeout=10, label="catalog", retry_rate_limit=False):
    request = Request(url, headers=headers)

    def load():
        with urlopen(request, timeout=timeout) as response:
            return json.loads(response.read(2 * 1024 ** 2))

    return call_with_retry(load, label, attempts=2, retry_rate_limit=retry_rate_limit)


def resolve_from_recording(artist_name, recording_mbid):
    query = urlencode({"recording_mbids": recording_mbid, "inc": "artist tag"})
    data = dictionary(fetch_json(
        f"https://api.listenbrainz.org/1/metadata/recording/?{query}",
        headers={"Accept": "application/json", "User-Agent": "CERBERONI-Muse/1.0"},
        label="ListenBrainz metadata",
    ))
    row = dictionary(data.get(recording_mbid))
    artists = dictionary(row.get("artist")).get("artists")
    if not isinstance(artists, list):
        return None, []
    wanted = catalog_key(artist_name)
    picked = None
    for item in artists:
        entry = dictionary(item)
        mbid = identifier(entry.get("artist_mbid"))
        if not mbid:
            continue
        if catalog_key(text(entry.get("name"))) == wanted:
            picked = mbid
            break
        if picked is None:
            picked = mbid
    if not picked:
        return None, []
    tag_block = dictionary(row.get("tag"))
    tags = clean_tags([*(tag_block.get("artist") or []), *(tag_block.get("release_group") or [])])
    return picked, tags


def resolve_from_musicbrainz(artist_name, title=None):
    escaped = artist_name.replace("\\", "\\\\").replace('"', '\\"')
    headers = {"Accept": "application/json", "User-Agent": MB_USER_AGENT}
    wanted = catalog_key(artist_name)
    mbid = None
    tags = []

    if title:
        escaped_title = title.replace("\\", "\\\\").replace('"', '\\"')
        query = urlencode({"query": f'artist:"{escaped}" AND recording:"{escaped_title}"', "fmt": "json", "limit": "8"})
        data = dictionary(fetch_json(f"https://musicbrainz.org/ws/2/recording?{query}", headers=headers, label="MusicBrainz"))
        matches = set()
        for rec in data.get("recordings") or []:
            row = dictionary(rec)
            if catalog_key(text(row.get("title"))) != catalog_key(title):
                continue
            for credit in row.get("artist-credit") or []:
                artist = dictionary(dictionary(credit).get("artist"))
                cand = identifier(artist.get("id"))
                if cand and catalog_key(text(artist.get("name"))) == wanted:
                    matches.add(cand)
        if len(matches) == 1:
            mbid = next(iter(matches))
        time.sleep(1.6)

    if mbid is None:
        query = urlencode({"query": f'artist:"{escaped}"', "fmt": "json", "limit": "8"})
        data = dictionary(fetch_json(f"https://musicbrainz.org/ws/2/artist?{query}", headers=headers, label="MusicBrainz"))
        exact = []
        for item in data.get("artists") or []:
            row = dictionary(item)
            cand = identifier(row.get("id"))
            if cand and catalog_key(text(row.get("name"))) == wanted:
                score = row.get("score") if isinstance(row.get("score"), int) else 0
                raw_tags = sorted(
                    (dictionary(t) for t in (row.get("tags") or [])),
                    key=lambda t: t.get("count") if isinstance(t.get("count"), int) else 0,
                    reverse=True,
                )
                exact.append((score, cand, clean_tags(raw_tags)))
        unique_ids = {cand for _, cand, _ in exact}
        if len(unique_ids) == 1:
            _, mbid, tags = exact[0]
        elif exact:
            top_score = max(score for score, _, _ in exact)
            top = [row for row in exact if row[0] == top_score]
            if top_score >= 100 and len({cand for _, cand, _ in top}) == 1:
                _, mbid, tags = top[0]
        time.sleep(1.6)

    if mbid and not tags:
        try:
            data = dictionary(fetch_json(
                f"https://musicbrainz.org/ws/2/artist/{mbid}?inc=tags&fmt=json",
                headers=headers,
                label="MusicBrainz tags",
            ))
            raw_tags = sorted(
                (dictionary(t) for t in (data.get("tags") or [])),
                key=lambda t: t.get("count") if isinstance(t.get("count"), int) else 0,
                reverse=True,
            )
            tags = clean_tags(raw_tags)
        except (OSError, HTTPException, ValueError, KeyError, TypeError) as error:
            LOG.warning("Etiquetas de MusicBrainz omitidas temporalmente (%s).", problem(error))
        time.sleep(1.6)

    return mbid, tags


def enrich_catalog(db, limit=CATALOG_BATCH_SIZE):
    try:
        due = call_with_retry(lambda: db.rpc("muse_catalog_due", {"p_limit": limit}), "muse_catalog_due")
    except HTTPError as error:
        if error.code == 404:
            return 0
        raise
    if not isinstance(due, list) or not due:
        return 0

    entries = []
    resolved_count = 0
    for item in due:
        row = dictionary(item)
        artist = text(row.get("artist"))
        artist_key = text(row.get("artist_key")) or catalog_key(artist)
        if not artist or not artist_key:
            continue
        mbid, tags = None, []
        rec_mbid = identifier(row.get("recording_mbid"))
        try:
            if rec_mbid:
                mbid, tags = resolve_from_recording(artist, rec_mbid)
            if not mbid:
                mbid, tags = resolve_from_musicbrainz(artist, text(row.get("title")) or None)
        except (OSError, HTTPException, ValueError, KeyError, TypeError) as error:
            if isinstance(error, HTTPError) and error.code in (429, 503):
                LOG.warning("Enriquecimiento diferido por limite externo (%s).", problem(error))
                break
            LOG.warning("No se pudo resolver un artista del catalogo (%s).", problem(error))
            continue
        if mbid:
            resolved_count += 1
        entries.append({"artist_key": artist_key, "artist": artist, "artist_mbid": mbid, "tags": tags})

    if entries:
        call_with_retry(lambda: db.rpc("muse_store_artist_catalog", {"p_entries": entries}), "muse_store_artist_catalog")
        LOG.info("Enriquecimiento de catalogo completado (%d/%d artistas resueltos).", resolved_count, len(entries))
    return resolved_count


def dictionary(value):
    return value if isinstance(value, dict) else {}


def identifier(value):
    try:
        return str(UUID(value)) if isinstance(value, str) else None
    except ValueError:
        return None


def normalize(listen):
    metadata = dictionary(listen.get("track_metadata"))
    info = dictionary(metadata.get("additional_info"))
    mapping = dictionary(metadata.get("mbid_mapping"))
    artist, title = text(metadata.get("artist_name")), text(metadata.get("track_name"))
    if not artist or not title:
        return None
    service = {"spotify.com": "spotify", "music.apple.com": "apple_music"}.get(info.get("music_service") if isinstance(info.get("music_service"), str) else "")
    spotify_id = None
    for candidate in (info.get("origin_url"), info.get("spotify_id")):
        if not isinstance(candidate, str):
            continue
        try:
            url = urlsplit(candidate)
        except ValueError:
            continue
        track = SPOTIFY_URI.fullmatch(candidate)
        if url.scheme in ("http", "https") and url.netloc == "open.spotify.com":
            track = SPOTIFY_PATH.fullmatch(url.path)
        if track:
            spotify_id, service = track[1], service or "spotify"
            break
        if url.scheme == "https" and url.netloc == "music.apple.com":
            service = service or "apple_music"
    recording_mbid = identifier(mapping.get("recording_mbid")) or identifier(info.get("recording_mbid"))
    recording_key = identifier(listen.get("recording_msid")) or recording_mbid or spotify_id
    album = text(metadata.get("release_name"))
    return {
        "listened_at": listen["listened_at"],
        "recording_key": recording_key or json.dumps([artist, title, album], ensure_ascii=False),
        "artist": artist,
        "title": title,
        "album": album or None,
        "service": service or "other",
        "spotify_id": spotify_id,
        "recording_mbid": recording_mbid,
    }


def recent_listens(username, after, through, catch_up):
    boundary = through if catch_up else None
    rows = {}
    for _ in range(MAX_PAGES):
        query = {"count": PAGE_SIZE, "min_ts": after} if boundary is None else {"count": PAGE_SIZE, "max_ts": boundary + 1}
        request = Request(f"https://api.listenbrainz.org/1/user/{quote(username, safe='')}/listens?{urlencode(query)}",
                          headers={"Accept": "application/json", "User-Agent": "CERBERONI-Muse/1.0"})
        def fetch_page():
            with urlopen(request, timeout=12) as response:
                return json.loads(response.read(8 * 1024 ** 2))["payload"]["listens"]
        listens = call_with_retry(fetch_page, "ListenBrainz", retry_rate_limit=False)
        if not isinstance(listens, list) or any(type(item["listened_at"]) is not int for item in listens):
            raise ValueError("Respuesta inesperada de ListenBrainz")

        for listen in listens:
            timestamp = listen["listened_at"]
            if after < timestamp <= through:
                row = normalize(listen)
                if row:
                    rows[timestamp, row["recording_key"]] = row
        if len(listens) < PAGE_SIZE:
            return list(rows.values())
        oldest = min(item["listened_at"] for item in listens)
        if oldest <= after:
            return list(rows.values())
        # Include the previous page's boundary second so timestamp ties are not lost.
        if boundary is not None and oldest >= boundary:
            break
        boundary = oldest
    raise ValueError("Ventana de ListenBrainz supera el límite por sincronización")


def jellyfin_config():
    base_url = os.environ.get("JELLYFIN_URL", "").strip().rstrip("/")
    api_key = os.environ.get("JELLYFIN_API_KEY", "").strip()
    if not base_url or not api_key:
        return None, None
    parsed = urlsplit(base_url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return None, None
    return base_url, api_key


def jellyfin_tmdb_id(item):
    providers = dictionary(item.get("ProviderIds"))
    raw = providers.get("Tmdb") or providers.get("tmdb")
    if isinstance(raw, int) and raw > 0:
        return raw
    if isinstance(raw, str) and raw.strip().isdigit():
        value = int(raw.strip())
        return value if value > 0 else None
    return None


JELLYFIN_PAGE_SIZE = 100
JELLYFIN_MAX_PAGES = 25
JELLYFIN_SYNC_BATCH = 200


def jellyfin_paginate(prefix, params, headers, label, *, page_size=None, max_pages=None):
    size = page_size or JELLYFIN_PAGE_SIZE
    limit_pages = max_pages or JELLYFIN_MAX_PAGES
    collected = []
    for page in range(limit_pages):
        start_index = page * size
        query = {**params, "StartIndex": str(start_index), "Limit": str(size)}
        data = dictionary(call_with_retry(
            lambda q=query: fetch_json(
                f"{prefix}?{urlencode(q)}",
                headers=headers, timeout=12, label=label,
            ),
            label,
            retry_rate_limit=False,
        ))
        items = data.get("Items")
        if not isinstance(items, list) or not items:
            break
        collected.extend(items)
        total = data.get("TotalRecordCount")
        if len(items) < size:
            break
        if isinstance(total, int) and start_index + len(items) >= total:
            break
    return collected


def jellyfin_library_scan(base_url, api_key, username):
    headers = {"Accept": "application/json", "X-Emby-Token": api_key}
    users = fetch_json(f"{base_url}/Users", headers=headers, timeout=10, label="Jellyfin users")
    if not isinstance(users, list):
        raise ValueError("Respuesta inesperada de Jellyfin")
    wanted = username.strip().lower()
    user_id = None
    for row in users:
        entry = dictionary(row)
        if text(entry.get("Name")).lower() == wanted:
            user_id = text(entry.get("Id"))
            break
    if not user_id:
        raise ValueError("Usuario no encontrado en Jellyfin.")

    prefix = f"{base_url}/Users/{quote(user_id, safe='')}/Items"
    movies = jellyfin_paginate(
        prefix,
        {
            "IncludeItemTypes": "Movie",
            "Recursive": "true",
            "Fields": "ProviderIds,UserData,ProductionYear,Genres,DateCreated",
            "SortBy": "DateCreated",
            "SortOrder": "Descending",
        },
        headers,
        "Jellyfin movies",
    )
    series_list = jellyfin_paginate(
        prefix,
        {
            "IncludeItemTypes": "Series",
            "Recursive": "true",
            "Fields": "ProviderIds,UserData,ProductionYear,Genres,DateCreated",
            "SortBy": "DateCreated",
            "SortOrder": "Descending",
        },
        headers,
        "Jellyfin series",
    )
    episodes = jellyfin_paginate(
        prefix,
        {
            "IncludeItemTypes": "Episode",
            "Recursive": "true",
            "Filters": "IsPlayed",
            "Fields": "UserData",
            "SortBy": "DatePlayed",
            "SortOrder": "Descending",
        },
        headers,
        "Jellyfin episodes",
        page_size=200,
        max_pages=3,
    )

    series_last_played = {}
    series_played_counts = {}
    for ep in episodes:
        row = dictionary(ep)
        sid = text(row.get("SeriesId"))
        if not sid:
            continue
        series_played_counts[sid] = series_played_counts.get(sid, 0) + 1
        played_at = text(dictionary(row.get("UserData")).get("LastPlayedDate"))
        if sid not in series_last_played:
            series_last_played[sid] = played_at or None

    watched_rows = {}
    library_rows = {}
    skipped_no_tmdb = 0

    for raw_movie in movies:
        item = dictionary(raw_movie)
        tmdb_id = jellyfin_tmdb_id(item)
        title = text(item.get("Name"))[:250]
        if not title:
            continue
        if not tmdb_id:
            skipped_no_tmdb += 1
            continue
        item_id = text(item.get("Id"))[:80] or f"movie:{tmdb_id}"
        user_data = dictionary(item.get("UserData"))
        raw_plays = user_data.get("PlayCount")
        play_count = raw_plays if isinstance(raw_plays, int) and not isinstance(raw_plays, bool) and raw_plays > 0 else 0
        played = bool(user_data.get("Played")) or play_count > 0
        if played and play_count == 0:
            play_count = 1
        year = item.get("ProductionYear")
        release_year = str(year) if isinstance(year, int) and 1880 <= year <= 2100 else None
        genres = [text(g)[:45] for g in (item.get("Genres") or []) if text(g)][:6]
        date_added = text(item.get("DateCreated"))[:40] or None

        library_rows[("movie", tmdb_id)] = {
            "jellyfin_item_id": item_id,
            "media_type": "movie",
            "tmdb_id": tmdb_id,
            "title": title,
            "year": release_year,
            "genres": genres,
            "date_added": date_added,
            "is_watched": played,
            "play_count": play_count,
        }
        if played:
            watched_rows[("movie", tmdb_id)] = {
                "media_type": "movie",
                "tmdb_id": tmdb_id,
                "title": title,
                "release_year": release_year,
                "is_favorite": bool(user_data.get("IsFavorite")),
                "watched_at": text(user_data.get("LastPlayedDate")) or None,
                "genres": genres,
            }

    for raw_series in series_list:
        item = dictionary(raw_series)
        tmdb_id = jellyfin_tmdb_id(item)
        title = text(item.get("Name"))[:250]
        if not title:
            continue
        if not tmdb_id:
            skipped_no_tmdb += 1
            continue
        sid = text(item.get("Id"))[:80]
        item_id = sid or f"tv:{tmdb_id}"
        user_data = dictionary(item.get("UserData"))
        played_pct = user_data.get("PlayedPercentage")
        has_progress = isinstance(played_pct, (int, float)) and played_pct > 0
        ep_plays = series_played_counts.get(sid, 0) if sid else 0
        raw_plays = user_data.get("PlayCount")
        base_plays = raw_plays if isinstance(raw_plays, int) and not isinstance(raw_plays, bool) and raw_plays > 0 else 0
        is_watched = bool(user_data.get("Played")) or ep_plays > 0 or has_progress
        play_count = max(base_plays, ep_plays, 1 if is_watched else 0)
        year = item.get("ProductionYear")
        release_year = str(year) if isinstance(year, int) and 1880 <= year <= 2100 else None
        genres = [text(g)[:45] for g in (item.get("Genres") or []) if text(g)][:6]
        date_added = text(item.get("DateCreated"))[:40] or None

        library_rows[("tv", tmdb_id)] = {
            "jellyfin_item_id": item_id,
            "media_type": "tv",
            "tmdb_id": tmdb_id,
            "title": title,
            "year": release_year,
            "genres": genres,
            "date_added": date_added,
            "is_watched": is_watched,
            "play_count": play_count,
        }
        if is_watched:
            watched_rows[("tv", tmdb_id)] = {
                "media_type": "tv",
                "tmdb_id": tmdb_id,
                "title": title,
                "release_year": release_year,
                "is_favorite": bool(user_data.get("IsFavorite")),
                "watched_at": text(user_data.get("LastPlayedDate")) or series_last_played.get(sid) or None,
                "genres": genres,
            }

    watched_sorted = sorted(
        watched_rows.values(),
        key=lambda row: row.get("watched_at") or "",
        reverse=True,
    )[:250]
    return watched_sorted, list(library_rows.values()), skipped_no_tmdb


def jellyfin_snapshot_fingerprint(watched_items, library_items):
    canonical_library = sorted(
        (
            {
                "id": row.get("jellyfin_item_id"),
                "t": row.get("media_type"),
                "m": row.get("tmdb_id"),
                "n": row.get("title"),
                "y": row.get("year"),
                "g": row.get("genres") or [],
                "d": row.get("date_added"),
                "w": bool(row.get("is_watched")),
                "p": int(row.get("play_count") or 0),
            }
            for row in library_items
        ),
        key=lambda item: (item["t"] or "", item["m"] or 0),
    )
    canonical_watched = sorted(
        (
            {
                "t": row.get("media_type"),
                "m": row.get("tmdb_id"),
                "f": bool(row.get("is_favorite")),
                "a": row.get("watched_at"),
            }
            for row in watched_items
        ),
        key=lambda item: (item["t"] or "", item["m"] or 0),
    )
    encoded = json.dumps(
        {"version": 2, "l": canonical_library, "w": canonical_watched},
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def sync_jellyfin_library_batches(db, user_id, library_rows, watched_rows, fingerprint):
    token = str(uuid4())
    batches = [library_rows[i:i + JELLYFIN_SYNC_BATCH] for i in range(0, len(library_rows), JELLYFIN_SYNC_BATCH)] or [[]]
    total_upserted = 0
    for batch in batches[:-1]:
        res = call_with_retry(lambda: db.rpc("cinema_stage_jellyfin_sync", {
            "p_user": user_id, "p_rows": batch, "p_sync_token": token,
        }), "cinema_stage_jellyfin_sync")
        if res is None:
            return None
        total_upserted += int(dictionary(res).get("upserted") or 0)

    final = call_with_retry(lambda: db.rpc("cinema_finalize_jellyfin_sync", {
        "p_user": user_id, "p_library_rows": batches[-1], "p_sync_token": token,
        "p_watched_rows": watched_rows, "p_fingerprint": fingerprint,
    }), "cinema_finalize_jellyfin_sync")
    if final is not None:
        final["upserted"] += total_upserted
    return final


def sync_jellyfin(db):
    base_url, api_key = jellyfin_config()
    if not base_url or not api_key:
        return 0
    try:
        due = call_with_retry(lambda: db.rpc("cinema_jellyfin_sync_due"), "cinema_jellyfin_sync_due")
    except HTTPError as error:
        if error.code == 404:
            return 0
        raise
    if not isinstance(due, list) or not due:
        return 0

    synced = 0
    for account in due:
        row = dictionary(account)
        user_id = text(row.get("user_id"))
        jf_user = text(row.get("jellyfin_user"))
        prev_fingerprint = text(row.get("library_fingerprint"))
        if not user_id or not jf_user:
            continue
        try:
            watched_items, library_items, skipped_no_tmdb = jellyfin_library_scan(base_url, api_key, jf_user)
            current_fingerprint = jellyfin_snapshot_fingerprint(watched_items, library_items)
            if prev_fingerprint and current_fingerprint == prev_fingerprint:
                if call_with_retry(lambda: db.rpc("cinema_touch_jellyfin_sync", {
                    "p_user": user_id, "p_fingerprint": current_fingerprint,
                }), "cinema_touch_jellyfin_sync"):
                    synced += 1
                    continue

            summary = sync_jellyfin_library_batches(db, user_id, library_items, watched_items, current_fingerprint)
            if summary is not None:
                LOG.info(
                    "Sincronización de Jellyfin completada para un perfil (%s vistos, %s biblioteca, %s podados, %s sin TMDB).",
                    summary["watched"], summary["upserted"], summary["pruned"], skipped_no_tmdb,
                )
                synced += 1
        except (OSError, HTTPException, ValueError, KeyError, TypeError) as error:
            message = str(error) if isinstance(error, ValueError) else f"Error al conectar con Jellyfin ({problem(error)})."
            try:
                call_with_retry(
                    lambda: db.rpc("cinema_store_jellyfin_sync", {
                        "p_user": user_id, "p_rows": [], "p_error": message[:220], "p_retry_seconds": 120,
                    }),
                    "cinema_store_jellyfin_sync",
                )
            except (OSError, HTTPException) as store_error:
                LOG.warning("No se pudo registrar el fallo de Jellyfin (%s).", problem(store_error))
            LOG.warning("Sincronizacion de Jellyfin pendiente (%s).", problem(error))
    return synced


def sync_listenbrainz(db):
    accounts = call_with_retry(lambda: db.rpc("muse_sync_due"), "muse_sync_due")
    for account in accounts:
        now = int(time.time())
        previous = account["sync_through"]
        through = min(now, previous + 4 * DAY) if previous else now
        after = previous - 2 * DAY if previous else now - 7 * DAY
        args = {"p_user": account["user_id"], "p_connection": account["connection_id"], "p_through": through}
        try:
            rows = recent_listens(account["listenbrainz_user"], after, through, through < now)
            if call_with_retry(lambda: db.rpc("muse_store_sync", {**args, "p_rows": rows}), "muse_store_sync"):
                LOG.info("Sincronización completada para un perfil (%d escuchas revisadas).", len(rows))
        except (OSError, HTTPException, ValueError, KeyError, TypeError) as error:
            delay = error.headers.get("Retry-After", "") if isinstance(error, HTTPError) else ""
            retry = max(1800, int(delay)) if delay.isascii() and delay.isdigit() and len(delay) < 8 else 1800
            try:
                call_with_retry(
                    lambda: db.rpc("muse_store_sync", {**args, "p_rows": [], "p_retry_seconds": min(86400, retry)}),
                    "muse_store_sync",
                )
            except (OSError, HTTPException) as store_error:
                LOG.warning("No se pudo registrar el reintento de sincronización (%s).", problem(store_error))
            LOG.warning("Sincronización pendiente (%s).", problem(error))


def run():
    db = Supabase()
    try:
        sync_listenbrainz(db)
    except (OSError, HTTPException, ValueError, KeyError, TypeError) as error:
        LOG.warning("Sincronización de ListenBrainz pendiente (%s).", problem(error))
    try:
        enrich_catalog(db)
    except (OSError, HTTPException, ValueError, KeyError, TypeError) as error:
        LOG.warning("Enriquecimiento de catalogo pendiente (%s).", problem(error))
    try:
        sync_jellyfin(db)
    except (OSError, HTTPException, ValueError, KeyError, TypeError) as error:
        LOG.warning("Sincronizacion de Jellyfin pendiente (%s).", problem(error))


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    try:
        run()
    except (OSError, HTTPException, ValueError, KeyError, TypeError) as error:
        LOG.error("No se pudo sincronizar The Muse (%s).", problem(error))
        raise SystemExit(1) from None
