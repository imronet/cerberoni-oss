import base64
import copy
import importlib.util
import json
import os
from pathlib import Path
from unittest import TestCase, main
from unittest.mock import patch
from urllib.parse import parse_qs

import httpx

AUTH_LIB_PATH = Path(__file__).resolve().parent.parent / "auth" / "library_actions.py"
_SPEC = importlib.util.spec_from_file_location("auth_library_actions_downloads", AUTH_LIB_PATH)
assert _SPEC and _SPEC.loader
auth_lib = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(auth_lib)
Library = auth_lib.Library
LibraryError = auth_lib.LibraryError
Qbit = auth_lib.Qbit

ADMIN = '11111111-1111-4111-8111-111111111111'
HASH = 'a' * 40


class FakeQbit:
    def __init__(self):
        self.identity = 'test-qbit-server'
        self.info = {'hash': HASH, 'name': 'Example S01-S02 pack', 'size': 300, 'completed': 250,
                     'save_path': '/downloads', 'content_path': '/downloads/pack', 'added_on': 100,
                     'state': 'stoppedDL', 'progress': 0.8}
        self.contents = [{'index': 0, 'name': 'pack/season1.mkv', 'size': 100, 'priority': 1},
                         {'index': 1, 'name': 'pack/season2.mkv', 'size': 200, 'priority': 1}]
        self.removed = []

    def torrents(self, identity=None):
        return [] if self.removed else [copy.deepcopy(self.info)]

    def files(self, identity):
        return copy.deepcopy(self.contents)

    def remove(self, identity):
        self.removed.append(identity)

    def close(self):
        pass


class DownloadsTests(TestCase):
    def setUp(self):
        self.qbit = FakeQbit()
        self.library = Library(lambda *_: None, 'test-signing-key', ADMIN, now=lambda: 1000, qbit_factory=lambda: self.qbit)

    def job(self, action, payload, user=ADMIN):
        return {'id': 'preview-job', 'user_id': user, 'type': action, 'payload': payload}

    def preview(self):
        return self.library.run(self.job('library_preview', {'media_type': 'download', 'id': HASH, 'scope': 'all'}))

    def delete(self, preview):
        with patch.object(auth_lib.time, 'sleep'):
            return self.library.run(self.job('library_delete', {'confirmation': preview['confirmation']}))

    def test_read_only_listing_and_preview_include_every_season_in_pack(self):
        page = self.library.run(self.job('library_list', {'media_type': 'download'}))
        preview = self.preview()
        self.assertEqual(page['items'][0]['id'], HASH)
        self.assertEqual(preview['file_count'], 2)
        self.assertEqual([file['name'] for file in preview['file_details']], ['pack/season1.mkv', 'pack/season2.mkv'])
        self.assertEqual(preview['size_bytes'], 300)
        self.assertEqual(self.qbit.removed, [])
        self.assertNotIn('test-signing-key', json.dumps(preview))

    def test_season_selection_and_all_identifier_cannot_be_used_to_delete_a_pack(self):
        for payload in [dict(media_type='download', id='all', scope='all'),
                        dict(media_type='download', id=HASH, scope='seasons', seasons=[1]),
                        dict(media_type='download', id=HASH, scope='all', seasons=[1]),
                        dict(media_type='download', id=7, scope='all')]:
            with self.assertRaises(LibraryError):
                self.library.run(self.job('library_preview', payload))
        self.assertEqual(self.qbit.removed, [])

    def test_listing_requires_admin_and_filters_by_package_name(self):
        with self.assertRaises(LibraryError):
            self.library.run(self.job('library_list', {'media_type': 'download'}, 'another-user'))
        result = self.library.run(self.job('library_list', {'media_type': 'download', 'query': 'missing'}))
        self.assertEqual(result['items'], [])

    def test_changed_files_destination_or_server_block_deletion(self):
        for change in [lambda: self.qbit.contents[0].update(size=101),
                       lambda: self.qbit.info.update(save_path='/different'),
                       lambda: setattr(self.qbit, 'identity', 'different-server'),
                       lambda: self.qbit.info.update(added_on=101)]:
            self.setUp()
            preview = self.preview()
            change()
            with self.assertRaises(LibraryError):
                self.delete(preview)
            self.assertEqual(self.qbit.removed, [])

    def test_progress_can_change_without_changing_confirmed_contents(self):
        preview = self.preview()
        self.qbit.info.update(progress=1, completed=300)
        result = self.delete(preview)
        self.assertTrue(result['complete'])
        self.assertEqual(self.qbit.removed, [HASH])

    def test_deleted_torrent_cannot_be_deleted_again_with_the_same_token(self):
        preview = self.preview()
        self.delete(preview)
        with self.assertRaises(LibraryError):
            self.delete(preview)
        self.assertEqual(self.qbit.removed, [HASH])

    def test_downloads_use_existing_expiring_user_bound_confirmation(self):
        preview = self.preview()
        self.library.now = lambda: 1601
        with self.assertRaises(LibraryError):
            self.delete(preview)
        self.assertEqual(self.qbit.removed, [])


class QbitApiTests(TestCase):
    def client(self, handler):
        original = httpx.Client
        patcher = patch.object(auth_lib.httpx, 'Client', side_effect=lambda **kwargs: original(transport=httpx.MockTransport(handler), **kwargs))
        patcher.start()
        self.addCleanup(patcher.stop)
        return Qbit('http://qbittorrent:8080', 'test-user', 'test-password')

    def test_delete_sends_exact_hash_and_delete_files_true(self):
        requests = []
        def handler(request):
            requests.append(request)
            return httpx.Response(200, text='Ok.' if request.url.path.endswith('/auth/login') else '')
        client = self.client(handler)
        try:
            client.remove(HASH)
            request = requests[-1]
            self.assertEqual(request.method, 'POST')
            self.assertEqual(request.url.path, '/api/v2/torrents/delete')
            self.assertEqual(parse_qs(request.content.decode()), {'hashes': [HASH], 'deleteFiles': ['true']})
            count = len(requests)
            with self.assertRaises(LibraryError):
                client.remove('all')
            self.assertEqual(len(requests), count)
        finally:
            client.close()

    def test_login_failure_does_not_disclose_password(self):
        with self.assertRaises(LibraryError) as context:
            self.client(lambda request: httpx.Response(200, text='Fails.'))
        self.assertNotIn('test-password', str(context.exception))

    def test_special_password_characters_round_trip_through_base64_environment(self):
        username, password = 'test-user', 'local-only-$-quote\'-backslash\\-unicode-ñ'
        requests = []
        original = httpx.Client
        def handler(request):
            requests.append(request)
            return httpx.Response(200, text='Ok.')
        with patch.dict(os.environ, {'QBIT_URL': 'http://qbittorrent:8080',
              'QBIT_USERNAME_B64': base64.b64encode(username.encode()).decode(),
              'QBIT_PASSWORD_B64': base64.b64encode(password.encode()).decode()}), \
             patch.object(auth_lib.httpx, 'Client', side_effect=lambda **kwargs: original(transport=httpx.MockTransport(handler), **kwargs)):
            client = Qbit.from_environment()
            try:
                self.assertEqual(parse_qs(requests[0].content.decode())['password'], [password])
                self.assertNotIn(password, str(requests[0].url))
            finally:
                client.close()

    def test_stop_uses_v5_and_falls_back_to_v4_pause_only_when_missing(self):
        requests = []
        def handler(request):
            requests.append(request.url.path)
            if request.url.path.endswith('/auth/login'):
                return httpx.Response(200, text='Ok.')
            return httpx.Response(404 if request.url.path.endswith('/torrents/stop') else 200, text='')
        client = self.client(handler)
        try:
            client.stop_all()
            self.assertEqual(requests[-2:], ['/api/v2/torrents/stop', '/api/v2/torrents/pause'])
        finally:
            client.close()

    def test_files_require_complete_and_valid_content_list(self):
        client = self.client(lambda request: httpx.Response(200, text='Ok.') if request.url.path.endswith('/auth/login') else httpx.Response(200, json=[{'name': 'a.mkv', 'size': -1, 'index': 0}]))
        try:
            with self.assertRaises(LibraryError):
                client.files(HASH)
        finally:
            client.close()


if __name__ == '__main__':
    main()
