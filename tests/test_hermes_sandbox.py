"""Portable negative gates; actual Seatbelt is exercised separately on macOS."""

import contextlib
import errno
import importlib.util
import io
import json
import os
import signal
import socket
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('sandbox_probe', ROOT / 'scripts/check_hermes_sandbox.py')
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)


class SandboxTests(unittest.TestCase):
    def test_probe_can_rebind_after_active_close_without_sharing_listener(self):
        with socket.socket() as server:
            probe.bind_probe_listener(server, 0)
            port = server.getsockname()[1]
            with socket.socket() as competing:
                with self.assertRaises(OSError) as occupied:
                    probe.bind_probe_listener(competing, port)
                self.assertEqual(occupied.exception.errno, errno.EADDRINUSE)
            with socket.create_connection(('127.0.0.1', port), timeout=1) as client:
                connection, _ = server.accept()
                connection.close()
                self.assertEqual(client.recv(1), b'')
        with socket.socket() as restarted:
            probe.bind_probe_listener(restarted, port)

    def test_json_report_matches_accepted_native_v3_contract(self):
        evidence = json.loads((ROOT / 'docs/evidence/l02b-mock-session.json').read_text())
        expected = evidence['result']
        report = probe.build_report(expected['results'], expected['hermes_import'], expected['mock_session'],
                                    expected['normalized_profile_sha256'], expected['os_version'])
        decoded = json.loads(json.dumps(report, sort_keys=True))
        self.assertEqual(decoded, expected)
        self.assertIs(decoded['fixture_checks_passed'], True)
        self.assertNotIn('full_L02_passed', decoded)
        self.assertNotIn('acceptance_status', decoded)

    def test_json_report_does_not_promote_import_or_unmatched_mock_to_pass(self):
        for imported, mock in [({'status': 'not_requested'}, {'status': 'not_requested'}),
                               ({'status': 'pass', 'symbol': 'AIAgent'}, {'status': 'not_requested'}),
                               ({'status': 'not_requested'}, {'receiver_matches': False, 'calls': []})]:
            with self.subTest(imported=imported, mock=mock):
                decoded = json.loads(json.dumps(probe.build_report({}, imported, mock, 'synthetic-hash', 'synthetic-os')))
                self.assertIs(decoded['fixture_checks_passed'], False)
                self.assertEqual(decoded['model_calls'], 0)
                self.assertEqual(decoded['real_model_calls'], 0)
                self.assertNotIn('full_L02_passed', decoded)
                self.assertNotIn('acceptance_status', decoded)

    def test_profile_preserves_explicit_boundaries(self):
        policy = probe.policy(['/runtime', '/source'], '/work', '/python', 18080)
        self.assertIn('(deny default)', policy)
        self.assertIn('(remote tcp "localhost:18080")', policy)
        self.assertIn('(allow process-exec (literal "/python"))', policy)
        self.assertIn('(allow file-write* (subpath "/work")', policy)
        self.assertIn('(deny process-info* (require-not (target self)))', policy)
        self.assertIn('(allow process-info* (target self))', policy)
        self.assertNotIn('(allow file-write* (subpath "/runtime")', policy)
        self.assertNotIn('(allow default)', policy)
        self.assertNotIn('(allow mach-lookup', policy)
        self.assertNotIn('(import "system.sb")', policy)

    def test_profile_rejects_port_injection_and_quotes_paths(self):
        for port in [0, 65536, True, '18080) (allow default)']:
            with self.assertRaises(ValueError):
                probe.policy([], '/work', '/python', port)
        value = '/synthetic"\n(allow default)\n'
        policy = probe.policy([value], '/work', '/python', 18080)
        self.assertIn(json.dumps(value), policy)
        self.assertNotIn('\n(allow default)\n', policy)

    def test_refusal_and_timeout_are_not_denial_evidence(self):
        namespace = {}
        with patch('sys.stdin', io.StringIO('{}')):
            exec(probe.COMMON, namespace)
        for name, code, expected in [('refused', errno.ECONNREFUSED, 'inconclusive'),
                                     ('timeout', errno.ETIMEDOUT, 'inconclusive'),
                                     ('permission', errno.EPERM, 'denied')]:
            def fail(code=code):
                raise OSError(code, 'synthetic')
            namespace['denied'](name, fail)
            self.assertEqual(namespace['r'][name], expected)

    def test_unsupported_platform_is_explicit_failure(self):
        with patch.object(probe.platform, 'system', return_value='Linux'), \
                patch.object(probe, 'run') as run, contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(probe.main([]), 1)
            run.assert_not_called()

    def test_failed_preflight_never_starts_sandbox_or_import(self):
        with tempfile.TemporaryDirectory() as folder:
            support = Path(folder) / 'support.sb'
            support.write_bytes(b'synthetic support')
            previous_mask = os.umask(0o077)
            try:
                with patch.object(probe.platform, 'system', return_value='Darwin'), \
                        patch.object(probe.platform, 'mac_ver', return_value=('14.4.1', (), 'arm64')), \
                        patch.object(probe, 'SUPPORT', support), \
                        patch.object(probe, 'SUPPORT_SHA256', probe.hashlib.sha256(support.read_bytes()).hexdigest()), \
                        patch.object(probe, 'run', side_effect=ValueError('fixture failure')) as run, \
                        contextlib.redirect_stderr(io.StringIO()):
                    self.assertEqual(probe.main(['--import-hermes']), 1)
                    self.assertEqual(run.call_count, 1)
                    self.assertEqual(run.call_args.kwargs['stage'], 'wheel_check')
            finally:
                os.umask(previous_mask)

    def test_support_drift_stops_before_any_child(self):
        with patch.object(probe.platform, 'system', return_value='Darwin'), \
                patch.object(probe.platform, 'mac_ver', return_value=('99.0', (), 'arm64')), \
                patch.object(probe, 'run') as run, contextlib.redirect_stderr(io.StringIO()):
            previous_mask = os.umask(0o077)
            try:
                self.assertEqual(probe.main([]), 1)
                run.assert_not_called()
            finally:
                os.umask(previous_mask)

    def test_failed_source_gate_stops_before_canary(self):
        with tempfile.TemporaryDirectory() as folder:
            support = Path(folder) / 'support.sb'
            support.write_bytes(b'synthetic support')
            stages = []

            def run(*args, **kwargs):
                stages.append(kwargs['stage'])
                self.assertNotIn('OPENAI_API_KEY', kwargs['env'])
                self.assertNotIn('HTTP_PROXY', kwargs['env'])
                if kwargs['stage'] == 'runtime_check':
                    raise ValueError('synthetic source failure')
                return 'synthetic requirements' if kwargs['stage'] == 'selected_requirements' else ''

            previous_mask = os.umask(0o077)
            try:
                with patch.dict(os.environ, {'OPENAI_API_KEY': 'synthetic-key', 'HTTP_PROXY': 'synthetic-proxy'}), \
                        patch.object(probe.platform, 'system', return_value='Darwin'), \
                        patch.object(probe.platform, 'mac_ver', return_value=('14.4.1', (), 'arm64')), \
                        patch.object(probe, 'SUPPORT', support), patch.object(probe, 'PROBE', Path(folder)), \
                        patch.object(probe, 'SUPPORT_SHA256', probe.hashlib.sha256(support.read_bytes()).hexdigest()), \
                        patch.object(probe, 'run', side_effect=run), contextlib.redirect_stderr(io.StringIO()):
                    self.assertEqual(probe.main(['--import-hermes']), 1)
                    self.assertEqual(stages, ['wheel_check', 'create_env', 'selected_requirements',
                                              'offline_install', 'runtime_check'])
            finally:
                os.umask(previous_mask)

    def test_timeout_kills_only_owned_group_and_records_private_diagnostic(self):
        with tempfile.TemporaryDirectory() as folder:
            process = Mock(pid=12345, returncode=-9)
            process.communicate.side_effect = [subprocess.TimeoutExpired('fixture', 1), ('', 'private-sentinel')]
            with patch.object(probe, 'PROBE', Path(folder)), \
                    patch.object(probe.subprocess, 'Popen', return_value=process) as spawn, \
                    patch.object(probe.os, 'killpg') as kill:
                with self.assertRaisesRegex(ValueError, '^owned process group timed out$'):
                    probe.run(['fixture'], env={}, cwd=folder, timeout=1, stage='canary')
                kill.assert_called_once_with(12345, signal.SIGKILL)
                self.assertTrue(spawn.call_args.kwargs['start_new_session'])
                path = Path(folder) / 'last-sandbox-error.log'
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
                record = json.loads(path.read_text().splitlines()[0])
                self.assertEqual(record, {'stage': 'canary', 'returncode': -9, 'timed_out': True})

    def test_interruption_stops_owned_group_and_propagates(self):
        with tempfile.TemporaryDirectory() as folder:
            process = Mock(pid=12345, returncode=-9)
            process.communicate.side_effect = [KeyboardInterrupt, ('', '')]
            with patch.object(probe, 'PROBE', Path(folder)), \
                    patch.object(probe.subprocess, 'Popen', return_value=process), \
                    patch.object(probe.os, 'killpg') as kill:
                with self.assertRaises(KeyboardInterrupt):
                    probe.run(['fixture'], env={}, cwd=folder, stage='canary')
                kill.assert_called_once_with(12345, signal.SIGKILL)
                record = json.loads((Path(folder) / 'last-sandbox-error.log').read_text().splitlines()[0])
                self.assertEqual(record['stage'], 'canary_interrupted')


if __name__ == '__main__':
    unittest.main()
