import copy
import importlib.util
from pathlib import Path
import unittest

AUTH_LIB_PATH = Path(__file__).resolve().parent.parent / "auth" / "library_actions.py"
_SPEC = importlib.util.spec_from_file_location("auth_library_actions_core", AUTH_LIB_PATH)
assert _SPEC and _SPEC.loader
auth_lib = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(auth_lib)
Arr = auth_lib.Arr
Library = auth_lib.Library
LibraryError = auth_lib.LibraryError

ADMIN = '11111111-1111-4111-8111-111111111111'


class FakeArr:
    def __init__(self, kind):
        self.kind = kind
        self.identity = kind + '-server'
        self.entity = {'id': 7, 'title': 'Example Film' if kind == 'movie' else 'Example Series',
                       'path': '/media/example', 'added': '2026-01-01', 'hasFile': True, 'sizeOnDisk': 300,
                       'statistics': {'sizeOnDisk': 300, 'episodeFileCount': 2},
                       'seasons': [{'seasonNumber': 1, 'monitored': True, 'statistics': {'sizeOnDisk': 100, 'episodeFileCount': 1}},
                                   {'seasonNumber': 2, 'monitored': True, 'statistics': {'sizeOnDisk': 200, 'episodeFileCount': 1}}]}
        parent = 'movieId' if kind == 'movie' else 'seriesId'
        self.files = [{'id': 11, parent: 7, 'size': 100, 'relativePath': 'a.mkv', 'seasonNumber': 1},
                      {'id': 12, parent: 7, 'size': 200, 'relativePath': 'b.mkv', 'seasonNumber': 2}]
        self.episodes = [{'episodeFileId': 11, 'seasonNumber': 1}, {'episodeFileId': 12, 'seasonNumber': 2}]
        self.writes = []
        self.fail_file = None

    def call(self, method, path, **kwargs):
        if method == 'GET':
            if path in ('/movie', '/series'):
                return [copy.deepcopy(self.entity)] if self.entity else []
            if path in ('/movie/7', '/series/7'):
                return copy.deepcopy(self.entity)
            if path in ('/moviefile', '/episodefile'):
                return copy.deepcopy(self.files)
            if path == '/episode':
                return copy.deepcopy(self.episodes)
        if method == 'PUT':
            self.writes.append((method, path, kwargs))
            self.entity = copy.deepcopy(kwargs['json'])
            return self.entity
        if method == 'DELETE':
            if path == f'/episodefile/{self.fail_file}':
                raise LibraryError('Fake deletion failure')
            self.writes.append((method, path, kwargs))
            if path.startswith('/episodefile/'):
                identity = int(path.rsplit('/', 1)[1])
                self.files = [file for file in self.files if file['id'] != identity]
            else:
                self.entity = None
                self.files = []
            return None
        raise AssertionError((method, path, kwargs))

    def close(self):
        pass


class LibraryTests(unittest.TestCase):
    def setUp(self):
        self.arrs = {'movie': FakeArr('movie'), 'tv': FakeArr('tv')}
        self.clock = 1000
        self.library = Library(lambda *_: [{'id': 0, 'isDefault': True, 'is4k': False}],
                               'test-signing-key', ADMIN, lambda config, kind: self.arrs[kind], lambda: self.clock)

    def job(self, action, payload, user=ADMIN):
        return {'id': 'example-job', 'user_id': user, 'type': action, 'payload': payload}

    def preview(self, kind='movie', **extra):
        return self.library.run(self.job('library_preview', {'id': 7, 'media_type': kind, 'scope': 'all', **extra}))

    def delete(self, preview, user=ADMIN):
        return self.library.run(self.job('library_delete', {'confirmation': preview['confirmation']}, user))

    def test_listing_and_preview_never_write(self):
        page = self.library.run(self.job('library_list', {'media_type': 'tv'}))
        preview = self.preview('tv', scope='seasons', seasons=[1])
        self.assertEqual(page['items'][0]['seasons'][1]['number'], 2)
        self.assertEqual(preview['size_bytes'], 100)
        self.assertEqual(self.arrs['tv'].writes, [])

    def test_only_configured_admin_can_use_library(self):
        with self.assertRaises(LibraryError):
            self.library.run(self.job('library_list', {}, 'another-user'))
        self.library.admin_id = ''
        with self.assertRaises(LibraryError):
            self.preview()

    def test_tampered_expired_and_other_user_tokens_are_rejected(self):
        preview = self.preview()
        with self.assertRaises(LibraryError):
            self.library.verify(preview['confirmation'][:-1] + 'x', ADMIN)
        with self.assertRaises(LibraryError):
            self.library.verify(preview['confirmation'], 'another-user')
        self.clock = 1600
        with self.assertRaises(LibraryError):
            self.delete(preview)
        self.assertEqual(self.arrs['movie'].writes, [])

    def test_changed_files_block_deletion(self):
        preview = self.preview()
        self.arrs['movie'].files[0]['size'] += 1
        with self.assertRaises(LibraryError):
            self.delete(preview)
        self.assertEqual(self.arrs['movie'].writes, [])

    def test_changed_server_blocks_deletion(self):
        preview = self.preview()
        self.arrs['movie'].identity = 'replacement-server'
        with self.assertRaises(LibraryError):
            self.delete(preview)
        self.assertEqual(self.arrs['movie'].writes, [])

    def test_movie_deletion_requests_files_and_import_exclusion(self):
        result = self.delete(self.preview())
        self.assertTrue(result['complete'])
        self.assertEqual(self.arrs['movie'].writes[0], ('DELETE', '/movie/7', {'params': {'deleteFiles': 'true', 'addImportExclusion': 'true'}}))

    def test_whole_series_deletion_uses_sonarr_exclusion(self):
        result = self.delete(self.preview('tv'))
        self.assertTrue(result['complete'])
        self.assertEqual(self.arrs['tv'].writes[0][2]['params']['addImportListExclusion'], 'true')

    def test_season_deletion_preserves_other_files_and_monitoring(self):
        result = self.delete(self.preview('tv', scope='seasons', seasons=[1]))
        arr = self.arrs['tv']
        self.assertTrue(result['complete'])
        self.assertEqual([file['id'] for file in arr.files], [12])
        self.assertFalse(arr.entity['seasons'][0]['monitored'])
        self.assertTrue(arr.entity['seasons'][1]['monitored'])
        self.assertEqual([path for method, path, _ in arr.writes if method == 'DELETE'], ['/episodefile/11'])

    def test_files_shared_with_unselected_seasons_are_never_deleted(self):
        self.arrs['tv'].episodes.append({'episodeFileId': 11, 'seasonNumber': 2})
        with self.assertRaises(LibraryError):
            self.preview('tv', scope='seasons', seasons=[1])
        self.assertEqual(self.arrs['tv'].writes, [])

    def test_partial_season_failure_is_reported_without_automatic_retry(self):
        self.arrs['tv'].fail_file = 12
        result = self.delete(self.preview('tv', scope='seasons', seasons=[1, 2]))
        self.assertFalse(result['complete'])
        self.assertEqual(result['files_processed'], 1)
        self.assertEqual([file['id'] for file in self.arrs['tv'].files], [12])

    def test_invalid_and_empty_selections_do_not_write(self):
        for payload in [dict(id=-1, media_type='movie', scope='all'),
                        dict(id=7, media_type='movie', scope='seasons', seasons=[1]),
                        dict(id=7, media_type='tv', scope='seasons', seasons=[True]),
                        dict(id=7, media_type='tv', scope='seasons', seasons=[1, 1])]:
            with self.assertRaises(LibraryError):
                self.library.run(self.job('library_preview', payload))
        self.arrs['movie'].files = []
        with self.assertRaises(LibraryError):
            self.preview()
        self.assertEqual(self.arrs['movie'].writes, [])

    def test_public_preview_does_not_contain_paths_or_credentials(self):
        preview = self.preview()
        self.assertNotIn('/media/', str(preview))
        self.assertNotIn('test-signing-key', str(preview))

    def test_ambiguous_default_service_is_rejected(self):
        self.library.seerr_call = lambda *_: [{'isDefault': True}, {'isDefault': True}]
        with self.assertRaises(LibraryError):
            self.preview()

    def test_service_url_keeps_credentials_in_header_and_base_path(self):
        arr = Arr({'hostname': 'sonarr', 'port': 8989, 'baseUrl': '/sonarr/', 'apiKey': 'test-only'}, 'tv')
        try:
            self.assertEqual(arr.url, 'http://sonarr:8989/sonarr/api/v3')
            self.assertNotIn('test-only', arr.url)
            self.assertEqual(arr.client.headers['X-Api-Key'], 'test-only')
        finally:
            arr.close()


if __name__ == '__main__':
    unittest.main()
