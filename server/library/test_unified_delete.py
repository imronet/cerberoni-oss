"""Unit tests for deterministic unified Media + qBittorrent deletion in server/auth/library_actions.py."""

import copy
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

AUTH_LIB_PATH = Path(__file__).resolve().parent.parent / "auth" / "library_actions.py"
_SPEC = importlib.util.spec_from_file_location("auth_library_actions", AUTH_LIB_PATH)
assert _SPEC and _SPEC.loader
auth_lib = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(auth_lib)

ADMIN = "11111111-1111-4111-8111-111111111111"
HASH_MOVIE = "a" * 40
HASH_OTHER = "b" * 40
HASH_PACK = "c" * 40
HASH_S1 = "d" * 40


class FakeArrUnified:
    def __init__(self, kind, *, history=None, queue=None, global_history=None):
        self.kind = kind
        self.identity = f"{kind}-server"
        self.entity = {
            "id": 7,
            "tmdbId": 329865 if kind == "movie" else 95396,
            "title": "Arrival" if kind == "movie" else "Severance",
            "path": "/media/arrival" if kind == "movie" else "/media/severance",
            "added": "2026-01-01",
            "hasFile": True,
            "sizeOnDisk": 5000 if kind == "movie" else 3000,
            "statistics": {"sizeOnDisk": 3000, "episodeFileCount": 2},
            "seasons": [
                {"seasonNumber": 1, "monitored": True, "statistics": {"sizeOnDisk": 1000, "episodeFileCount": 1}},
                {"seasonNumber": 2, "monitored": True, "statistics": {"sizeOnDisk": 2000, "episodeFileCount": 1}},
            ],
        }
        parent = "movieId" if kind == "movie" else "seriesId"
        if kind == "movie":
            self.files = [{"id": 11, parent: 7, "size": 5000, "relativePath": "Arrival.2016.mkv", "path": "/media/arrival/Arrival.2016.mkv"}]
        else:
            self.files = [
                {"id": 11, parent: 7, "size": 1000, "relativePath": "S01E01.mkv", "seasonNumber": 1},
                {"id": 12, parent: 7, "size": 2000, "relativePath": "S02E01.mkv", "seasonNumber": 2},
            ]
        self.episodes = [
            {"id": 101, "episodeFileId": 11, "seasonNumber": 1},
            {"id": 102, "episodeFileId": 12, "seasonNumber": 2},
        ]
        self.history = history if history is not None else []
        self.queue = queue if queue is not None else []
        self.global_history = global_history if global_history is not None else []
        self.writes = []

    def call(self, method, path, **kwargs):
        if method == "GET":
            if path in ("/movie/7", "/series/7"):
                return copy.deepcopy(self.entity)
            if path in ("/moviefile", "/episodefile"):
                return copy.deepcopy(self.files)
            if path == "/episode":
                return copy.deepcopy(self.episodes)
            if path in ("/history/movie", "/history/series"):
                return copy.deepcopy(self.history)
            if path == "/queue":
                return {"records": copy.deepcopy(self.queue)}
            if path == "/history":
                return {"records": copy.deepcopy(self.global_history)}
            return None
        if method == "PUT":
            self.writes.append((method, path, kwargs))
            self.entity = copy.deepcopy(kwargs["json"])
            return self.entity
        if method == "DELETE":
            self.writes.append((method, path, kwargs))
            if path.startswith("/episodefile/"):
                fid = int(path.rsplit("/", 1)[1])
                self.files = [f for f in self.files if f["id"] != fid]
            else:
                self.entity = None
                self.files = []
            return None
        raise AssertionError((method, path, kwargs))

    def close(self):
        pass


class FakeQbitUnified:
    def __init__(self, torrents, files_by_hash):
        self.identity = "qbit-server"
        self._torrents = copy.deepcopy(torrents)
        self._files = copy.deepcopy(files_by_hash)
        self.removed = []

    def torrents(self, identity=None):
        active = [t for t in self._torrents if t["hash"].lower() not in self.removed]
        if identity is None:
            return copy.deepcopy(active)
        return copy.deepcopy([t for t in active if t["hash"].lower() == identity.lower()])

    def files(self, identity):
        return copy.deepcopy(self._files[identity.lower()])

    def remove(self, identity):
        self.removed.append(identity.lower())

    def close(self):
        pass


class UnifiedDeleteTests(unittest.TestCase):
    def _job(self, action, payload, user=ADMIN):
        return {"id": "preview-1", "user_id": user, "type": action, "payload": payload}

    def test_deterministic_download_id_matching_and_no_fuzzy_title_matching(self):
        arr = FakeArrUnified(
            "movie",
            history=[{"movieId": 7, "downloadId": HASH_MOVIE.upper()}],
        )
        # Second torrent has the EXACT same movie title in its name, but a different hash not in downloadId.
        qbit = FakeQbitUnified(
            torrents=[
                {"hash": HASH_MOVIE, "name": "Arrival.2016.1080p.BluRay", "size": 5000, "save_path": "/downloads", "content_path": "/downloads/arrival", "added_on": 100, "state": "stalledUP"},
                {"hash": HASH_OTHER, "name": "Arrival.2016.2160p.REMUX", "size": 15000, "save_path": "/downloads", "content_path": "/downloads/arrival4k", "added_on": 101, "state": "stalledUP"},
            ],
            files_by_hash={
                HASH_MOVIE: [{"index": 0, "name": "Arrival.2016.mkv", "size": 5000, "priority": 1}],
                HASH_OTHER: [{"index": 0, "name": "Arrival.2016.4k.mkv", "size": 15000, "priority": 1}],
            },
        )
        pruned = []
        lib = auth_lib.Library(
            lambda *_: [{"id": 0, "isDefault": True, "is4k": False}],
            "signing-secret",
            ADMIN,
            arr_factory=lambda _c, _k: arr,
            now=lambda: 1000,
            qbit_factory=lambda: qbit,
            on_deleted=lambda kind, tmdb: pruned.append((kind, tmdb)),
        )

        preview = lib.run(self._job("library_preview", {"media_type": "movie", "id": 7, "scope": "all"}))
        # Only HASH_MOVIE matches via API downloadId; HASH_OTHER is NEVER fuzzy-matched by title.
        self.assertEqual(len(preview["matched_torrents"]), 1)
        self.assertEqual(preview["matched_torrents"][0]["hash"], HASH_MOVIE)
        self.assertEqual(preview["matched_torrents"][0]["match_source"], "api")
        self.assertTrue(preview["matched_torrents"][0]["safe_to_delete"])
        self.assertFalse(preview["matched_torrents"][0]["shared_pack"])
        self.assertTrue(preview["can_delete_torrents"])
        self.assertIn("confirmation_with_torrents", preview)
        # Hardlink-aware reclaimed bytes: library-only = 0, library+torrents = 5000 (NOT 10000).
        self.assertEqual(preview["reclaimed_library_only_bytes"], 0)
        self.assertEqual(preview["reclaimed_with_torrents_bytes"], 5000)

        with patch.object(auth_lib.time, "sleep"):
            result = lib.run(self._job("library_delete", {"media_type": "movie", "confirmation": preview["confirmation_with_torrents"]}))

        self.assertTrue(result["complete"])
        self.assertEqual(result["torrents_deleted"], 1)
        self.assertEqual(qbit.removed, [HASH_MOVIE])
        self.assertEqual(pruned, [("movie", 329865)])

    def test_library_only_token_keeps_qbit_torrent_untouched(self):
        arr = FakeArrUnified("movie", history=[{"movieId": 7, "downloadId": HASH_MOVIE}])
        qbit = FakeQbitUnified(
            torrents=[{"hash": HASH_MOVIE, "name": "Arrival.2016", "size": 5000, "save_path": "/dl", "content_path": "/dl/a", "added_on": 100, "state": "seeding"}],
            files_by_hash={HASH_MOVIE: [{"index": 0, "name": "Arrival.2016.mkv", "size": 5000, "priority": 1}]},
        )
        lib = auth_lib.Library(
            lambda *_: [{"id": 0, "isDefault": True, "is4k": False}],
            "signing-secret",
            ADMIN,
            arr_factory=lambda _c, _k: arr,
            now=lambda: 1000,
            qbit_factory=lambda: qbit,
        )
        preview = lib.run(self._job("library_preview", {"media_type": "movie", "id": 7, "scope": "all"}))
        result = lib.run(self._job("library_delete", {"media_type": "movie", "confirmation": preview["confirmation"]}))
        self.assertTrue(result["complete"])
        self.assertEqual(result["torrents_deleted"], 0)
        self.assertEqual(qbit.removed, [])

    def test_shared_pack_protection_blocks_auto_delete_for_partial_season(self):
        arr = FakeArrUnified(
            "tv",
            history=[
                {"seriesId": 7, "episodeId": 101, "downloadId": HASH_PACK},
                {"seriesId": 7, "episodeId": 102, "downloadId": HASH_PACK},
                {"seriesId": 7, "episodeId": 101, "downloadId": HASH_S1},
            ],
        )
        qbit = FakeQbitUnified(
            torrents=[
                {"hash": HASH_PACK, "name": "Severance.S01-S02.Complete", "size": 3000, "save_path": "/dl", "content_path": "/dl/pack", "added_on": 100, "state": "seeding"},
                {"hash": HASH_S1, "name": "Severance.S01.1080p", "size": 1000, "save_path": "/dl", "content_path": "/dl/s1", "added_on": 102, "state": "seeding"},
            ],
            files_by_hash={
                HASH_PACK: [
                    {"index": 0, "name": "Severance.S01E01.mkv", "size": 1000, "priority": 1},
                    {"index": 1, "name": "Severance.S02E01.mkv", "size": 2000, "priority": 1},
                ],
                HASH_S1: [
                    {"index": 0, "name": "Severance.S01E01.mkv", "size": 1000, "priority": 1},
                ],
            },
        )
        lib = auth_lib.Library(
            lambda *_: [{"id": 0, "isDefault": True, "is4k": False}],
            "signing-secret",
            ADMIN,
            arr_factory=lambda _c, _k: arr,
            now=lambda: 1000,
            qbit_factory=lambda: qbit,
        )

        preview = lib.run(self._job("library_preview", {"media_type": "tv", "id": 7, "scope": "seasons", "seasons": [1]}))
        by_hash = {t["hash"]: t for t in preview["matched_torrents"]}
        self.assertTrue(by_hash[HASH_PACK]["shared_pack"])
        self.assertFalse(by_hash[HASH_PACK]["safe_to_delete"])
        self.assertFalse(by_hash[HASH_S1]["shared_pack"])
        self.assertTrue(by_hash[HASH_S1]["safe_to_delete"])

        # Executing unified confirmation deletes ONLY HASH_S1, never HASH_PACK.
        with patch.object(auth_lib.time, "sleep"):
            result = lib.run(self._job("library_delete", {"media_type": "tv", "confirmation": preview["confirmation_with_torrents"]}))
        self.assertTrue(result["complete"])
        self.assertEqual(qbit.removed, [HASH_S1])

    def test_missing_qbit_delete_permission_disables_unified_confirmation(self):
        arr = FakeArrUnified("movie", history=[{"movieId": 7, "downloadId": HASH_MOVIE}])
        qbit = FakeQbitUnified(
            torrents=[{"hash": HASH_MOVIE, "name": "Arrival.2016", "size": 5000, "save_path": "/dl", "content_path": "/dl/a", "added_on": 100, "state": "seeding"}],
            files_by_hash={HASH_MOVIE: [{"index": 0, "name": "Arrival.2016.mkv", "size": 5000, "priority": 1}]},
        )

        def authorize(kind, op):
            if kind == "download" and op == "delete":
                raise auth_lib.LibraryError("Sin permiso en qBittorrent")

        lib = auth_lib.Library(
            lambda *_: [{"id": 0, "isDefault": True, "is4k": False}],
            "signing-secret",
            "",
            arr_factory=lambda _c, _k: arr,
            now=lambda: 1000,
            qbit_factory=lambda: qbit,
            authorize=authorize,
        )
        preview = lib.run(self._job("library_preview", {"media_type": "movie", "id": 7, "scope": "all"}))
        self.assertFalse(preview["can_delete_torrents"])
        self.assertNotIn("confirmation_with_torrents", preview)

    def test_changed_torrent_aborts_before_deleting_library_files(self):
        arr = FakeArrUnified("movie", history=[{"movieId": 7, "downloadId": HASH_MOVIE}])
        qbit = FakeQbitUnified(
            torrents=[{"hash": HASH_MOVIE, "name": "Arrival.2016", "size": 5000, "save_path": "/dl", "content_path": "/dl/a", "added_on": 100, "state": "seeding"}],
            files_by_hash={HASH_MOVIE: [{"index": 0, "name": "Arrival.2016.mkv", "size": 5000, "priority": 1}]},
        )
        lib = auth_lib.Library(
            lambda *_: [{"id": 0, "isDefault": True, "is4k": False}],
            "signing-secret",
            ADMIN,
            arr_factory=lambda _c, _k: arr,
            now=lambda: 1000,
            qbit_factory=lambda: qbit,
        )
        preview = lib.run(self._job("library_preview", {"media_type": "movie", "id": 7, "scope": "all"}))
        # Mutate torrent files between preview and delete.
        qbit._files[HASH_MOVIE][0]["size"] = 9999
        with self.assertRaises(auth_lib.LibraryError):
            lib.run(self._job("library_delete", {"media_type": "movie", "confirmation": preview["confirmation_with_torrents"]}))
        # Nothing deleted in Radarr OR qBittorrent.
        self.assertEqual(arr.writes, [])
        self.assertEqual(qbit.removed, [])

    def test_inode_hardlink_matching_helper(self):
        with tempfile.TemporaryDirectory() as tmp:
            lib_root = Path(tmp) / "media"
            dl_root = Path(tmp) / "downloads"
            lib_root.mkdir()
            dl_root.mkdir()
            dl_file = dl_root / "Arrival.2016.mkv"
            dl_file.write_bytes(b"video-data")
            lib_file = lib_root / "Arrival.mkv"

            unrelated = dl_root / "Other.mkv"
            unrelated.write_bytes(b"video-data")

            torrents = [
                {"hash": HASH_MOVIE, "save_path": str(dl_root)},
                {"hash": HASH_OTHER, "save_path": str(dl_root)},
            ]
            files_map = {
                HASH_MOVIE: [{"name": "Arrival.2016.mkv", "size": 10, "index": 0}],
                HASH_OTHER: [{"name": "Other.mkv", "size": 10, "index": 0}],
            }

            try:
                os.link(dl_file, lib_file)
                matches = auth_lib.match_torrents_by_inode(
                    [str(lib_file)],
                    torrents,
                    files_map,
                    library_root=str(lib_root),
                    download_root=str(dl_root),
                )
            except PermissionError:
                # Windows sandbox blocks NTFS hardlinks; verify exact (st_dev, st_ino) logic with fake stat.
                lib_file.write_bytes(b"video-data")
                fake_inodes = {
                    lib_file.resolve(): type("Stat", (), {"st_dev": 42, "st_ino": 9001})(),
                    dl_file.resolve(): type("Stat", (), {"st_dev": 42, "st_ino": 9001})(),
                    unrelated.resolve(): type("Stat", (), {"st_dev": 42, "st_ino": 9002})(),
                }
                with patch.object(auth_lib.os, "stat", side_effect=lambda p: fake_inodes[Path(p).resolve()]):
                    matches = auth_lib.match_torrents_by_inode(
                        [str(lib_file)],
                        torrents,
                        files_map,
                        library_root=str(lib_root),
                        download_root=str(dl_root),
                    )

            self.assertEqual(list(matches.keys()), [HASH_MOVIE])
            self.assertEqual(matches[HASH_MOVIE]["matched_files"], 1)

    def test_hardlink_aware_reclaimed_bytes_accounting(self):
        # No torrents: full library bytes reclaimed.
        self.assertEqual(auth_lib.compute_reclaimed_bytes(4000, []), (4000, 4000))
        # Single hardlinked torrent: library-only = 0, unified = 4000 (not 8000).
        self.assertEqual(
            auth_lib.compute_reclaimed_bytes(4000, [{"size_bytes": 4000, "safe_to_delete": True}]),
            (0, 4000),
        )
        # Shared pack only: cannot auto-delete -> both modes ~0.
        self.assertEqual(
            auth_lib.compute_reclaimed_bytes(2000, [{"size_bytes": 6000, "safe_to_delete": False}]),
            (0, 0),
        )


if __name__ == "__main__":
    unittest.main()
