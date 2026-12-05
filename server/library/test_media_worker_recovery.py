"""Recovery tests for the Docker worker source under server/auth."""

import importlib.util
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import MagicMock, Mock, patch

import httpx


def load_auth_module(name):
    path = Path(__file__).resolve().parents[1] / "auth" / f"{name}.py"
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class MediaWorkerRecoveryTests(unittest.TestCase):
    def run_worker(self, claims, writes=None):
        with patch.dict(os.environ, {
            "SUPABASE_URL": "https://example.test", "SUPABASE_SECRET_KEY": "fixture",
            "SEERR_API_KEY": "fixture",
        }), patch.dict(sys.modules, {name: load_auth_module(name) for name in ("library_actions", "permissions")}):
            worker = load_auth_module("worker")
        trace = Mock()
        trace.claim.side_effect = claims
        trace.finish.side_effect = writes
        trace.process.return_value = ({"complete": True}, None)
        client = Mock()
        stop = Mock()
        stop.is_set.side_effect = [False] * len(claims) + [True]
        with (
            patch.object(worker.httpx, "Client", MagicMock()) as factory,
            patch.object(worker.threading, "Event", return_value=stop),
            patch.object(worker.signal, "signal"),
            patch.object(worker, "send_heartbeat"),
            patch.object(worker, "recover_interrupted_jobs", trace.recover),
            patch.object(worker, "claim_next_job", trace.claim),
            patch.object(worker, "process_job", trace.process),
            patch.object(worker, "finish_job", trace.finish),
        ):
            factory.return_value.__enter__.return_value = client
            worker.main()
        worker.SEERR.close()
        return trace, client

    def test_lost_claim_recovers_before_next_claim(self):
        trace, _ = self.run_worker([httpx.ReadTimeout("lost response"), None])
        self.assertEqual([call[0] for call in trace.mock_calls], ["recover", "claim", "recover", "claim"])

    def test_lost_terminal_response_retries_only_write(self):
        trace, client = self.run_worker([{"id": "fixture"}, None], [httpx.ReadTimeout("lost response"), None])
        trace.process.assert_called_once()
        self.assertEqual([call.args for call in trace.finish.call_args_list], [
            (client, "fixture", {"complete": True}, None), (client, "fixture", {"complete": True}, None),
        ])
