"""Unit tests for ListenBrainz sync normalization and transient retry handling."""

from http.client import RemoteDisconnected
import io
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError

MUSIC_DIR = Path(__file__).resolve().parent
if str(MUSIC_DIR) not in sys.path:
    sys.path.insert(0, str(MUSIC_DIR))

import muse_sync  # noqa: E402


class FakeResponse:
    def __init__(self, payload):
        self._raw = json.dumps(payload).encode()

    def read(self, _limit=None):
        return self._raw

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False


class MuseSyncTests(unittest.TestCase):
    def test_normalize_extracts_spotify_and_apple_music_metadata(self):
        spotify_row = muse_sync.normalize({
            "listened_at": 1700000100,
            "track_metadata": {
                "artist_name": "  Massive Attack\x00 ",
                "track_name": "Teardrop",
                "release_name": "Mezzanine",
                "additional_info": {
                    "origin_url": "https://open.spotify.com/intl-es/track/67Hna13dNDkZvBpTXRIaOJ",
                },
            },
        })
        self.assertEqual(spotify_row["artist"], "Massive Attack")
        self.assertEqual(spotify_row["service"], "spotify")
        self.assertEqual(spotify_row["spotify_id"], "67Hna13dNDkZvBpTXRIaOJ")

        apple_row = muse_sync.normalize({
            "listened_at": 1700000200,
            "track_metadata": {
                "artist_name": "Boards of Canada",
                "track_name": "Roygbiv",
                "additional_info": {
                    "origin_url": "https://music.apple.com/co/song/123456",
                },
            },
        })
        self.assertEqual(apple_row["service"], "apple_music")
        self.assertIsNone(apple_row["spotify_id"])

        self.assertIsNone(muse_sync.normalize({"listened_at": 1700000300, "track_metadata": {"artist_name": ""}}))

    def test_is_transient_classifies_http_and_network_errors(self):
        self.assertTrue(muse_sync.is_transient(URLError("dns")))
        self.assertTrue(muse_sync.is_transient(TimeoutError("timeout")))
        self.assertTrue(muse_sync.is_transient(RemoteDisconnected("closed")))
        self.assertTrue(muse_sync.is_transient(HTTPError("https://x", 503, "err", {}, io.BytesIO())))
        self.assertTrue(muse_sync.is_transient(HTTPError("https://x", 429, "err", {}, io.BytesIO())))
        self.assertFalse(muse_sync.is_transient(HTTPError("https://x", 429, "err", {}, io.BytesIO()), retry_rate_limit=False))
        self.assertFalse(muse_sync.is_transient(HTTPError("https://x", 404, "err", {}, io.BytesIO())))

    def test_recent_listens_retries_transient_503_and_stops_on_404(self):
        payload = {
            "payload": {
                "listens": [
                    {
                        "listened_at": 1700000050,
                        "track_metadata": {"artist_name": "Air", "track_name": "La femme d'argent"},
                    }
                ]
            }
        }
        attempts = {"count": 0}

        def flaky_urlopen(_request, timeout=12):
            attempts["count"] += 1
            if attempts["count"] == 1:
                raise HTTPError("https://api.listenbrainz.org", 503, "busy", {}, io.BytesIO())
            return FakeResponse(payload)

        with patch.object(muse_sync, "urlopen", side_effect=flaky_urlopen), \
             patch.object(muse_sync.time, "sleep"):
            rows = muse_sync.recent_listens("alice", 1700000000, 1700000100, False)

        self.assertEqual(attempts["count"], 2)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["title"], "La femme d'argent")

        perm_attempts = {"count": 0}

        def not_found(_request, timeout=12):
            perm_attempts["count"] += 1
            raise HTTPError("https://api.listenbrainz.org", 404, "missing", {}, io.BytesIO())

        with patch.object(muse_sync, "urlopen", side_effect=not_found), \
             patch.object(muse_sync.time, "sleep"):
            with self.assertRaises(HTTPError):
                muse_sync.recent_listens("missing", 1700000000, 1700000100, False)

        self.assertEqual(perm_attempts["count"], 1)

    def test_run_continues_other_accounts_when_one_profile_fails(self):
        class FakeSupabase:
            def __init__(self):
                self.calls = []
                self.due_attempts = 0

            def rpc(self, name, payload=None):
                self.calls.append((name, payload))
                if name == "muse_sync_due":
                    self.due_attempts += 1
                    if self.due_attempts == 1:
                        raise RemoteDisconnected("blip")
                    return [
                        {"user_id": "u1", "connection_id": "c1", "listenbrainz_user": "baduser", "sync_through": None},
                        {"user_id": "u2", "connection_id": "c2", "listenbrainz_user": "gooduser", "sync_through": None},
                    ]
                return True

        fake_db = FakeSupabase()

        def fake_listens(username, _after, _through, _catch_up):
            if username == "baduser":
                raise HTTPError("https://api.listenbrainz.org", 429, "slow down", {"Retry-After": "3600"}, io.BytesIO())
            return [{"listened_at": 1700000050, "recording_key": "k", "artist": "Air", "title": "Sexy Boy",
                     "album": None, "service": "other", "spotify_id": None, "recording_mbid": None}]

        with patch.object(muse_sync, "Supabase", return_value=fake_db), \
             patch.object(muse_sync, "recent_listens", side_effect=fake_listens), \
             patch.object(muse_sync.time, "sleep"):
            muse_sync.run()

        self.assertEqual(fake_db.due_attempts, 2)
        store_calls = [payload for name, payload in fake_db.calls if name == "muse_store_sync"]
        self.assertEqual(len(store_calls), 2)
        self.assertEqual(store_calls[0]["p_user"], "u1")
        self.assertEqual(store_calls[0]["p_retry_seconds"], 3600)
        self.assertEqual(store_calls[1]["p_user"], "u2")
        self.assertEqual(len(store_calls[1]["p_rows"]), 1)

    def test_enrich_catalog_resolves_via_listenbrainz_and_musicbrainz(self):
        class FakeSupabase:
            def __init__(self):
                self.stored = []

            def rpc(self, name, payload=None):
                if name == "muse_catalog_due":
                    return [
                        {"artist_key": "air", "artist": "Air", "recording_mbid": "11111111-1111-4111-8111-111111111111", "title": "Sexy Boy"},
                        {"artist_key": "portishead", "artist": "Portishead", "recording_mbid": None, "title": "Roads"},
                        {"artist_key": "unknown band", "artist": "Unknown Band", "recording_mbid": None, "title": None},
                    ]
                if name == "muse_store_artist_catalog":
                    self.stored = payload["p_entries"]
                    return len(self.stored)
                return []

        def fake_fetch(url, **_kwargs):
            if "listenbrainz.org/1/metadata/recording" in url:
                return {
                    "11111111-1111-4111-8111-111111111111": {
                        "artist": {"artists": [{"artist_mbid": "22222222-2222-4222-8222-222222222222", "name": "Air"}]},
                        "tag": {"artist": [{"tag": "Electronic"}, {"tag": "Downtempo"}]},
                    }
                }
            if "musicbrainz.org/ws/2/recording" in url:
                return {
                    "recordings": [{
                        "title": "Roads",
                        "artist-credit": [{"artist": {"id": "33333333-3333-4333-8333-333333333333", "name": "Portishead"}}],
                    }]
                }
            if "musicbrainz.org/ws/2/artist/33333333-3333-4333-8333-333333333333" in url:
                return {"tags": [{"name": "trip hop", "count": 20}, {"name": "electronic", "count": 5}]}
            if "musicbrainz.org/ws/2/artist?" in url:
                return {"artists": []}
            return {}

        db = FakeSupabase()
        with patch.object(muse_sync, "fetch_json", side_effect=fake_fetch), \
             patch.object(muse_sync.time, "sleep"):
            resolved = muse_sync.enrich_catalog(db)

        self.assertEqual(resolved, 2)
        self.assertEqual(len(db.stored), 3)
        self.assertEqual(db.stored[0]["artist_mbid"], "22222222-2222-4222-8222-222222222222")
        self.assertEqual(db.stored[0]["tags"], ["electronic", "downtempo"])
        self.assertEqual(db.stored[1]["artist_mbid"], "33333333-3333-4333-8333-333333333333")
        self.assertEqual(db.stored[1]["tags"], ["trip hop", "electronic"])
        self.assertIsNone(db.stored[2]["artist_mbid"])

    def test_enrich_catalog_skips_cleanly_when_rpc_not_installed(self):
        class OldSupabase:
            def rpc(self, name, payload=None):
                if name == "muse_catalog_due":
                    raise HTTPError("https://x", 404, "not found", {}, io.BytesIO())
                return []

        self.assertEqual(muse_sync.enrich_catalog(OldSupabase()), 0)

    def test_sync_jellyfin_skips_when_unconfigured(self):
        class UnusedDb:
            def rpc(self, *_args):
                raise AssertionError("Should not query Supabase without Jellyfin env vars")

        with patch.dict(muse_sync.os.environ, {}, clear=True):
            self.assertEqual(muse_sync.sync_jellyfin(UnusedDb()), 0)

    def test_sync_jellyfin_imports_movies_and_in_progress_series(self):
        class FakeSupabase:
            def __init__(self):
                self.stored = []
                self.library_calls = []

            def rpc(self, name, payload=None):
                if name == "cinema_jellyfin_sync_due":
                    return [{"user_id": "u1", "jellyfin_user": "CineUser"}]
                if name == "cinema_finalize_jellyfin_sync":
                    self.stored.append(payload)
                    self.library_calls.append(payload)
                    return {"watched": len(payload["p_watched_rows"]), "upserted": len(payload["p_library_rows"]), "pruned": 1}
                return []

        def fake_fetch(url, **_kwargs):
            if url.endswith("/Users"):
                return [{"Id": "jf-1", "Name": "cineuser"}]
            if "IncludeItemTypes=Movie" in url:
                return {
                    "TotalRecordCount": 2,
                    "Items": [
                        {
                            "Id": "m-1",
                            "Name": "Arrival",
                            "ProductionYear": 2016,
                            "Genres": ["Sci-Fi", "Drama"],
                            "DateCreated": "2026-11-10T12:00:00Z",
                            "ProviderIds": {"Tmdb": "329865"},
                            "UserData": {"Played": True, "PlayCount": 2, "IsFavorite": True, "LastPlayedDate": "2026-11-20T20:00:00Z"},
                        },
                        {
                            "Id": "m-2",
                            "Name": "Blade Runner 2049",
                            "ProductionYear": 2017,
                            "Genres": ["Sci-Fi", "Mystery"],
                            "DateCreated": "2026-11-26T18:00:00Z",
                            "ProviderIds": {"Tmdb": "335984"},
                            "UserData": {"Played": False, "PlayCount": 0, "IsFavorite": False},
                        },
                    ],
                }
            if "IncludeItemTypes=Series" in url:
                return {
                    "TotalRecordCount": 2,
                    "Items": [
                        {
                            "Id": "s-1",
                            "Name": "Severance",
                            "ProductionYear": 2022,
                            "Genres": ["Drama", "Mystery"],
                            "DateCreated": "2026-10-01T10:00:00Z",
                            "ProviderIds": {"Tmdb": "95396"},
                            "UserData": {"Played": False, "IsFavorite": False},
                        },
                        {
                            "Id": "s-2",
                            "Name": "Unwatched Show",
                            "ProductionYear": 2024,
                            "DateCreated": "2026-11-25T10:00:00Z",
                            "ProviderIds": {"Tmdb": "99999"},
                            "UserData": {"Played": False, "PlayedPercentage": 0},
                        },
                    ],
                }
            if "IncludeItemTypes=Episode" in url:
                return {
                    "TotalRecordCount": 1,
                    "Items": [{
                        "SeriesId": "s-1",
                        "UserData": {"Played": True, "LastPlayedDate": "2026-11-25T22:15:00Z"},
                    }],
                }
            return {}

        db = FakeSupabase()
        with patch.dict(muse_sync.os.environ, {"JELLYFIN_URL": "http://127.0.0.1:8096", "JELLYFIN_API_KEY": "secret"}, clear=False), \
             patch.object(muse_sync, "fetch_json", side_effect=fake_fetch):
            synced = muse_sync.sync_jellyfin(db)

        self.assertEqual(synced, 1)
        self.assertEqual(len(db.stored), 1)
        rows = db.stored[0]["p_watched_rows"]
        self.assertEqual(len(rows), 2)
        by_key = {(row["media_type"], row["tmdb_id"]): row for row in rows}
        self.assertEqual(by_key[("movie", 329865)]["is_favorite"], True)
        self.assertEqual(by_key[("tv", 95396)]["title"], "Severance")
        self.assertEqual(by_key[("tv", 95396)]["watched_at"], "2026-11-25T22:15:00Z")

        # Full library sync includes both watched and unwatched movies and series with sync_token and an atomic finalize.
        self.assertEqual(len(db.library_calls), 1)
        self.assertEqual(len(db.library_calls[0]["p_fingerprint"]), 64)
        self.assertTrue(db.library_calls[0]["p_sync_token"])
        lib_by_key = {(r["media_type"], r["tmdb_id"]): r for r in db.library_calls[0]["p_library_rows"]}
        self.assertEqual(len(lib_by_key), 4)
        self.assertEqual(lib_by_key[("movie", 329865)]["is_watched"], True)
        self.assertEqual(lib_by_key[("movie", 329865)]["play_count"], 2)
        self.assertEqual(lib_by_key[("movie", 335984)]["is_watched"], False)
        self.assertEqual(lib_by_key[("movie", 335984)]["play_count"], 0)
        self.assertEqual(lib_by_key[("tv", 95396)]["is_watched"], True)
        self.assertEqual(lib_by_key[("tv", 99999)]["is_watched"], False)

    def test_sync_jellyfin_paginates_and_reports_missing_finalization(self):
        class OldSupabase:
            def __init__(self):
                self.watched_calls = 0

            def rpc(self, name, payload=None):
                if name == "cinema_jellyfin_sync_due":
                    return [{"user_id": "u1", "jellyfin_user": "CineUser"}]
                if name == "cinema_store_jellyfin_sync":
                    self.watched_calls += 1
                    return len(payload.get("p_rows") or [])
                if name == "cinema_finalize_jellyfin_sync":
                    raise HTTPError("https://x", 404, "not found", {}, io.BytesIO())
                return []

        movie_pages = []

        def fake_fetch(url, **_kwargs):
            if url.endswith("/Users"):
                return [{"Id": "jf-1", "Name": "CineUser"}]
            if "IncludeItemTypes=Movie" in url:
                movie_pages.append(url)
                if "StartIndex=0" in url:
                    return {
                        "TotalRecordCount": 3,
                        "Items": [
                            {"Id": "m-1", "Name": "Movie One", "ProviderIds": {"Tmdb": "101"}, "UserData": {"Played": False}},
                            {"Id": "m-2", "Name": "Movie Two", "ProviderIds": {"Tmdb": "102"}, "UserData": {"Played": True}},
                        ],
                    }
                return {
                    "TotalRecordCount": 3,
                    "Items": [
                        {"Id": "m-3", "Name": "Movie Three", "ProviderIds": {"Tmdb": "103"}, "UserData": {"Played": False}},
                        {"Id": "m-bad", "Name": "No TMDB", "ProviderIds": {}, "UserData": {"Played": False}},
                    ],
                }
            return {"TotalRecordCount": 0, "Items": []}

        db = OldSupabase()
        with patch.dict(muse_sync.os.environ, {"JELLYFIN_URL": "http://127.0.0.1:8096", "JELLYFIN_API_KEY": "secret"}, clear=False), \
             patch.object(muse_sync, "JELLYFIN_PAGE_SIZE", 2), \
             patch.object(muse_sync, "fetch_json", side_effect=fake_fetch):
            watched, library, skipped_no_tmdb = muse_sync.jellyfin_library_scan("http://127.0.0.1:8096", "secret", "CineUser")
            synced = muse_sync.sync_jellyfin(db)

        self.assertEqual(len(movie_pages), 4)  # 2 pages per snapshot call x 2 calls
        self.assertEqual(len(watched), 1)
        self.assertEqual(len(library), 3)
        self.assertEqual(skipped_no_tmdb, 1)
        self.assertEqual(synced, 0)
        self.assertEqual(db.watched_calls, 1)

    def test_sync_jellyfin_logs_skipped_no_tmdb_count_without_exposing_titles(self):
        class FakeSupabase:
            def rpc(self, name, payload=None):
                if name == "cinema_jellyfin_sync_due":
                    return [{"user_id": "u1", "jellyfin_user": "CineUser"}]
                if name == "cinema_finalize_jellyfin_sync":
                    return {"watched": len(payload["p_watched_rows"]), "upserted": len(payload["p_library_rows"]), "pruned": 0}
                return []

        def fake_fetch(url, **_kwargs):
            if url.endswith("/Users"):
                return [{"Id": "jf-1", "Name": "CineUser"}]
            if "IncludeItemTypes=Series" in url:
                return {
                    "TotalRecordCount": 2,
                    "Items": [
                        {"Id": "s-1", "Name": "Severance", "ProviderIds": {"Tmdb": "95396"}, "UserData": {"Played": False}},
                        {"Id": "s-2", "Name": "Private TVDB Only Show", "ProviderIds": {"Tvdb": "444444"}, "UserData": {"Played": False}},
                    ],
                }
            return {"TotalRecordCount": 0, "Items": []}

        with patch.dict(muse_sync.os.environ, {"JELLYFIN_URL": "http://127.0.0.1:8096", "JELLYFIN_API_KEY": "secret"}, clear=False), \
             patch.object(muse_sync, "fetch_json", side_effect=fake_fetch), \
             self.assertLogs(muse_sync.LOG, level="INFO") as captured:
            synced = muse_sync.sync_jellyfin(FakeSupabase())

        self.assertEqual(synced, 1)
        joined = "\n".join(captured.output)
        self.assertIn("1 sin TMDB", joined)
        self.assertNotIn("Private TVDB Only Show", joined)

    def test_sync_jellyfin_uses_touch_fast_path_when_fingerprint_unchanged(self):
        watched_a = [{"media_type": "movie", "tmdb_id": 101, "is_favorite": False, "watched_at": "2026-11-28T00:00:00Z"}]
        library_a = [
            {"jellyfin_item_id": "m-1", "media_type": "movie", "tmdb_id": 101, "title": "Movie One",
             "year": "2020", "genres": ["Drama"], "date_added": "2026-11-20T00:00:00Z", "is_watched": True, "play_count": 1},
            {"jellyfin_item_id": "m-2", "media_type": "movie", "tmdb_id": 102, "title": "Movie Two",
             "year": "2021", "genres": ["Sci-Fi"], "date_added": "2026-11-25T00:00:00Z", "is_watched": False, "play_count": 0},
        ]
        fp1 = muse_sync.jellyfin_snapshot_fingerprint(watched_a, library_a)
        fp2 = muse_sync.jellyfin_snapshot_fingerprint(watched_a, list(reversed(library_a)))
        self.assertEqual(fp1, fp2)
        library_changed = [library_a[0], {**library_a[1], "is_watched": True}]
        self.assertNotEqual(fp1, muse_sync.jellyfin_snapshot_fingerprint(watched_a, library_changed))

        class TouchSupabase:
            def __init__(self):
                self.calls = []

            def rpc(self, name, payload=None):
                self.calls.append((name, payload))
                if name == "cinema_jellyfin_sync_due":
                    return [{"user_id": "u1", "jellyfin_user": "CineUser", "library_fingerprint": fp1}]
                if name == "cinema_touch_jellyfin_sync":
                    return True
                raise AssertionError(f"Unexpected write RPC when fingerprint unchanged: {name}")

        db = TouchSupabase()
        with patch.dict(muse_sync.os.environ, {"JELLYFIN_URL": "http://127.0.0.1:8096", "JELLYFIN_API_KEY": "secret"}, clear=False), \
             patch.object(muse_sync, "jellyfin_library_scan", return_value=(watched_a, library_a, 0)):
            synced = muse_sync.sync_jellyfin(db)

        self.assertEqual(synced, 1)
        self.assertEqual([name for name, _ in db.calls], ["cinema_jellyfin_sync_due", "cinema_touch_jellyfin_sync"])
        self.assertEqual(db.calls[1][1]["p_fingerprint"], fp1)

    def test_partial_batch_failure_never_publishes_fingerprint(self):
        from unittest.mock import Mock

        db = Mock()
        def rpc(name, payload):
            if payload.get("p_rows") == [2]:
                raise HTTPError("https://example.test", 503, "", {}, io.BytesIO())
            return {"upserted": 1, "pruned": 0, "watched": 1}
        db.rpc.side_effect = rpc
        with patch.object(muse_sync, "JELLYFIN_SYNC_BATCH", 1), patch.object(muse_sync.time, "sleep"):
            with self.assertRaises(HTTPError):
                muse_sync.sync_jellyfin_library_batches(db, "u1", [1, 2, 3], [4], "f" * 64)
        self.assertTrue(all(call.args[0] == "cinema_stage_jellyfin_sync" for call in db.rpc.call_args_list))
        self.assertTrue(all("p_fingerprint" not in call.args[1] for call in db.rpc.call_args_list))

        db.reset_mock()
        with patch.object(muse_sync, "JELLYFIN_SYNC_BATCH", 1):
            result = muse_sync.sync_jellyfin_library_batches(db, "u1", [1, 3], [4], "f" * 64)
        pending, final = db.rpc.call_args_list
        self.assertEqual(pending.args[0], "cinema_stage_jellyfin_sync")
        self.assertEqual(final.args[0], "cinema_finalize_jellyfin_sync")
        self.assertEqual(final.args[1]["p_fingerprint"], "f" * 64)
        self.assertEqual(final.args[1]["p_sync_token"], pending.args[1]["p_sync_token"])
        self.assertEqual(result["upserted"], 2)

    def test_listenbrainz_due_failure_does_not_block_jellyfin(self):
        with (
            patch.object(muse_sync, "Supabase"),
            patch.object(muse_sync, "sync_listenbrainz", side_effect=TimeoutError),
            patch.object(muse_sync, "enrich_catalog"),
            patch.object(muse_sync, "sync_jellyfin") as jellyfin,
        ):
            muse_sync.run()
        jellyfin.assert_called_once()


if __name__ == "__main__":
    unittest.main()
