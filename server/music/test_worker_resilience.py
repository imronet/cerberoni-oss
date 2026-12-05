"""Unit tests for delivery staging cleanup, Telegram worker resilience, and shared transport."""

from pathlib import Path
from http.client import RemoteDisconnected
import os
import sys
import tempfile
import types
import unittest
from unittest import mock
from urllib.error import HTTPError, URLError


ROOT = Path(__file__).resolve().parent
TELEGRAM_DIR = ROOT.parent / "telegram"
for entry in (str(ROOT), str(TELEGRAM_DIR)):
    if entry not in sys.path:
        sys.path.insert(0, entry)

if "fcntl" not in sys.modules:
    fake_fcntl = types.ModuleType("fcntl")
    fake_fcntl.LOCK_EX = 2
    fake_fcntl.LOCK_NB = 4
    fake_fcntl.flock = lambda *_args, **_kwargs: None
    sys.modules["fcntl"] = fake_fcntl

import delivery_files  # noqa: E402
import supabase_client  # noqa: E402
import telegram_api  # noqa: E402
import telegram_worker  # noqa: E402


def make_http_error(code):
    return HTTPError("https://example.supabase.co/rest/v1/music_jobs", code, "err", {}, None)


class FakeSupabase:
    def __init__(self, send_side_effects=None, rpc_map=None):
        self.send_side_effects = list(send_side_effects or [])
        self.rpc_map = dict(rpc_map or {})
        self.sent = []
        self.rpcs = []

    def send(self, method, path, payload=None):
        self.sent.append((method, path, payload))
        if self.send_side_effects:
            outcome = self.send_side_effects.pop(0)
            if isinstance(outcome, BaseException):
                raise outcome
            return outcome
        return [payload] if method == 'PATCH' else []

    def rpc(self, name, payload=None):
        self.rpcs.append((name, payload))
        outcome = self.rpc_map.get(name)
        if callable(outcome):
            return outcome(payload)
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome


class DeliveryFilesResilienceTests(unittest.TestCase):
    def test_prune_stale_staging_removes_only_expired_inactive_uuid_folders(self):
        old_id = "11111111-1111-4111-8111-111111111111"
        fresh_id = "22222222-2222-4222-8222-222222222222"
        active_id = "33333333-3333-4333-8333-333333333333"
        exact_ttl_id = "44444444-4444-4444-8444-444444444444"
        inside_ttl_id = "55555555-5555-4555-8555-555555555555"
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in (old_id, fresh_id, active_id, exact_ttl_id, inside_ttl_id, "not-a-uuid"):
                (root / name).mkdir()
            now = 2_000_000.0
            os.utime(root / old_id, (now - 7200, now - 7200))
            os.utime(root / exact_ttl_id, (now - 3600, now - 3600))
            os.utime(root / inside_ttl_id, (now - 3599, now - 3599))
            os.utime(root / active_id, (now - 7200, now - 7200))
            os.utime(root / fresh_id, (now - 60, now - 60))
            with mock.patch.object(delivery_files, "STAGING", root), \
                 mock.patch.object(delivery_files.shutil.rmtree, "avoids_symlink_attacks", True, create=True):
                removed = delivery_files.prune_stale_staging(3600, active_job_id=active_id, now=now)
            self.assertEqual(sorted(removed), sorted([old_id, exact_ttl_id]))
            self.assertFalse((root / old_id).exists())
            self.assertFalse((root / exact_ttl_id).exists())
            self.assertTrue((root / inside_ttl_id).exists())
            self.assertTrue((root / fresh_id).exists())
            self.assertTrue((root / active_id).exists())
            self.assertTrue((root / "not-a-uuid").exists())


class TelegramWorkerResilienceTests(unittest.TestCase):
    def test_lost_claim_response_recovers_before_next_claim(self):
        name = "worker_claim_telegram_delivery"
        db = FakeSupabase(rpc_map={name: mock.Mock(side_effect=[URLError("lost response"), KeyboardInterrupt])})
        telegram = mock.Mock()
        telegram.call.side_effect = [{"id": 1, "username": "worker_bot"}, [], []]
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.dict(os.environ, {"STATE_DIRECTORY": tmp, "TELEGRAM_BOT_TOKEN": "fixture"}),
            mock.patch.object(telegram_worker, "Supabase", return_value=db),
            mock.patch.object(telegram_worker, "TelegramAPI", return_value=telegram),
            mock.patch.object(telegram_worker.time, "sleep"),
        ):
            with self.assertRaises(KeyboardInterrupt):
                telegram_worker.main()
        self.assertEqual([rpc for rpc, _ in db.rpcs],
                         ["worker_register_telegram", "worker_recover_telegram", name, "worker_recover_telegram", name])

    def test_rate_limited_send_revalidates_destination(self):
        telegram = mock.Mock()
        telegram.call.side_effect = [telegram_worker.TelegramError(429, 1), {"message_id": 1}]
        verify = mock.Mock(side_effect=[9, 10])
        with mock.patch.object(telegram_worker.time, "sleep"):
            self.assertEqual(telegram_worker.send_message(telegram, verify, "sendMessage", {"text": "fixture"}), 1)
        self.assertEqual([call.args[1]["chat_id"] for call in telegram.call.call_args_list], [9, 10])

    def test_telegram_error_classification(self):
        self.assertFalse(telegram_worker.is_transient_network(make_http_error(401)))
        self.assertFalse(telegram_worker.is_transient_network(make_http_error(403)))
        self.assertTrue(telegram_worker.is_transient_network(make_http_error(429)))
        self.assertTrue(telegram_worker.is_transient_network(make_http_error(502)))
        self.assertTrue(telegram_worker.is_transient_network(URLError("wifi dropped")))
        self.assertTrue(telegram_worker.is_transient_network(TimeoutError("timeout")))

    def test_backoff_delay_is_bounded_with_jitter(self):
        for attempt in range(8):
            delay = telegram_worker.backoff_delay(attempt, base=4.0, cap=60.0)
            self.assertGreaterEqual(delay, min(60.0, 4.0 * (2 ** attempt)))
            self.assertLessEqual(delay, 61.5)


class SharedTransportTests(unittest.TestCase):
    def test_reuses_connection_and_never_replays_ambiguous_write(self):
        factory = mock.MagicMock()
        connection = factory.return_value
        response = connection.getresponse.return_value.__enter__.return_value
        response.status = 200
        response.read.return_value = b"{}"
        with mock.patch.object(supabase_client, "HTTPSConnection", factory):
            client = supabase_client.JsonConnection("https://example.test")
        self.assertEqual(client.request("POST", "/rpc", {}, {}, 15), {})
        self.assertEqual(client.request("GET", "/jobs", None, {}, 3), {})
        factory.assert_called_once()
        connection.sock.settimeout.assert_called_with(3)

        connection.getresponse.side_effect = RemoteDisconnected("private payload")
        with self.assertRaises(URLError) as failure:
            client.request("POST", "/rpc", {}, {}, 5)
        self.assertEqual(connection.request.call_count, 3)
        connection.close.assert_called_once()
        self.assertTrue(supabase_client.is_transient(failure.exception))
        self.assertEqual(supabase_client.problem(failure.exception), "URLError")
        self.assertNotIn("private payload", str(failure.exception))
        self.assertFalse(supabase_client.is_transient(make_http_error(429), retry_rate_limit=False))

    def test_malformed_json_raises_value_error_and_stale_get_retries_once(self):
        factory = mock.MagicMock()
        connection = factory.return_value
        ok_response = mock.MagicMock()
        ok_response.__enter__.return_value.status = 200
        ok_response.__enter__.return_value.read.return_value = b'{"ok":true}'
        bad_response = mock.MagicMock()
        bad_response.__enter__.return_value.status = 200
        bad_response.__enter__.return_value.read.return_value = b"not-json"

        with mock.patch.object(supabase_client, "HTTPSConnection", factory):
            client = supabase_client.JsonConnection("https://example.test")

        # Stale keep-alive GET transparently retries once on RemoteDisconnected.
        connection.getresponse.side_effect = [RemoteDisconnected("idle close"), ok_response]
        self.assertEqual(client.request("GET", "/jobs", None, {}, 5), {"ok": True})
        self.assertEqual(connection.request.call_count, 2)

        # Malformed JSON raises ValueError directly (never wrapped as URLError).
        connection.getresponse.side_effect = [bad_response]
        with self.assertRaises(ValueError):
            client.request("GET", "/jobs", None, {}, 5)

    def test_telegram_api_keeps_loopback_default_and_scopes_cloud_logout(self):
        token = "123456:abcdefghijklmnopqrstuvwxyz012345"
        with self.assertRaises(ValueError):
            telegram_api.TelegramAPI(token, endpoint="https://api.telegram.org")
        cloud = telegram_api.TelegramAPI(token, endpoint="https://api.telegram.org", allow_cloud_logout=True)
        with self.assertRaises(ValueError):
            cloud.call("sendMessage", {"chat_id": 1, "text": "no"})
        with mock.patch.object(cloud.http, "request", return_value={"ok": True, "result": True}):
            self.assertTrue(cloud.call("logOut"))


if __name__ == "__main__":
    unittest.main()
