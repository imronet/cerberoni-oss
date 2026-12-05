import contextlib
import io
import json
import subprocess
from unittest import TestCase, main
from unittest.mock import patch

import prepare_qbit


class StartupTests(TestCase):
    def test_success_keeps_container_running_with_transfers_stopped(self):
        calls = []

        def run(args, **kwargs):
            calls.append(args)
            return subprocess.CompletedProcess(
                args,
                0,
                json.dumps({'ready': True, 'torrents': 3}) if args[1] == 'exec' else '',
                '',
            )

        with patch.object(prepare_qbit.subprocess, 'run', side_effect=run), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(prepare_qbit.main(), 0)
        self.assertEqual([args[1] for args in calls], ['start', 'exec'])

    def test_login_or_pause_failure_stops_container_again(self):
        calls = []

        def run(args, **kwargs):
            calls.append(args)
            return subprocess.CompletedProcess(
                args,
                1 if args[1] == 'exec' else 0,
                json.dumps({'ready': False, 'error': 'Access rejected.'}) if args[1] == 'exec' else '',
                '',
            )

        with patch.object(prepare_qbit.subprocess, 'run', side_effect=run), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(prepare_qbit.main(), 1)
        self.assertEqual(calls[-1], ['docker', 'stop', 'qbittorrent'])

    def test_interruption_stops_container_again(self):
        calls = []

        def run(args, **kwargs):
            calls.append(args)
            if args[1] == 'exec':
                raise KeyboardInterrupt()
            return subprocess.CompletedProcess(args, 0, '', '')

        with patch.object(prepare_qbit.subprocess, 'run', side_effect=run), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(prepare_qbit.main(), 1)
        self.assertEqual(calls[-1], ['docker', 'stop', 'qbittorrent'])


if __name__ == '__main__':
    main()
