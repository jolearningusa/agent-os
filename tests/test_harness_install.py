"""Offline installer tests use synthetic artifacts and a process substitute, not downloads."""

import contextlib
import io
import json
import os
import signal
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
import harness_cli as cli
import harness_install as installer
import harness_startup as startup


class InstallTests(unittest.TestCase):
    def test_startup_checks_installed_files_before_running_probe(self):
        with self.inputs() as (root, _, _, preflight):
            config_path = root / 'config.json'
            self.assertEqual(installer.install(config_path, 'lab-a', preflight)['status'], 'pass')
            (root / 'configs/local-hermes.json').write_bytes(config_path.read_bytes())
            preflight.return_value['source_commit'] = json.loads((root / 'harness.lock.json').read_text())['commit']

            def probe(args):
                self.assertEqual(args, ['--mock-session'])
                print(json.dumps({'fixture_checks_passed': True, 'real_model_calls': 0, 'model_calls': 3}))
                return 0

            with patch.object(startup, 'ROOT', root), patch.object(cli, 'doctor', preflight), \
                    patch.object(startup, 'probe', side_effect=probe) as run:
                with contextlib.redirect_stdout(io.StringIO()) as output:
                    self.assertEqual(cli.main(['startup-check', '--instance', 'lab-a']), 0)
                self.assertEqual(json.loads(output.getvalue())['mock_requests'], 3)
                run.assert_called_once()
                interpreter = root / '.local/harness-lab/lab-a/venv/bin/python'
                interpreter.unlink()
                interpreter.symlink_to(config_path)
                with contextlib.redirect_stdout(io.StringIO()) as output:
                    self.assertEqual(cli.main(['startup-check', '--instance', 'lab-a']), 1)
                self.assertEqual(json.loads(output.getvalue())['checks'][-1]['name'], 'install_integrity')
                run.assert_called_once()

    @contextlib.contextmanager
    def inputs(self, fail=None):
        with tempfile.TemporaryDirectory(prefix='install fixture ') as folder:
            root = Path(folder)
            base = root / '.local/harness-lab'
            probe = base / 'probe'
            for name in ['source', 'verified-wheels', 'bootstrap/bin',
                         'python/cpython-3.14.10-macos-aarch64-none/bin']:
                (probe / name).mkdir(parents=True, exist_ok=True)
            (root / 'configs').mkdir()
            config = json.loads((ROOT / 'configs/local-hermes.json').read_text())
            (root / 'config.json').write_text(json.dumps(config))
            wheel = probe / 'verified-wheels/demo-1-py3-none-any.whl'
            wheel.write_bytes(b'synthetic wheel, never executed')
            lock_text = ('[[package]]\nname="demo"\nversion="1"\n'
                         'source={registry="https://pypi.org/simple"}\n'
                         'wheels=[{url="https://files.pythonhosted.org/demo-1-py3-none-any.whl",'
                         'hash="sha256:' + installer.digest(wheel) + '"}]\n')
            (probe / 'source/uv.lock').write_text(lock_text)
            lock = json.loads((ROOT / 'harness.lock.json').read_text())
            lock['source_files_sha256']['uv.lock'] = installer.digest(probe / 'source/uv.lock')
            (root / 'harness.lock.json').write_text(json.dumps(lock))
            manifest = json.loads((ROOT / 'configs/probe-runtime-macos-arm64.json').read_text())
            manifest['packages'] = {'demo': '1'}
            (root / 'configs/probe-runtime-macos-arm64.json').write_text(json.dumps(manifest))
            for name in ['bootstrap/bin/uv', 'python/cpython-3.14.10-macos-aarch64-none/bin/python3.14']:
                tool = probe / name
                tool.write_text('synthetic; never executed')
                tool.chmod(0o700)
            calls = []

            def run(command, *, env, cwd, timeout=120):
                calls.append((command, env.copy()))
                if '--version' in command:
                    return 'uv 0.13.8\n'
                if '-c' in command:
                    return json.dumps({'version': '3.14.10', 'system': 'Darwin', 'machine': 'arm64'})
                if 'venv' in command:
                    bin_dir = Path(command[-1]) / 'bin'
                    bin_dir.mkdir(parents=True)
                    (bin_dir / 'python').symlink_to(command[command.index('--python') + 1])
                    return ''
                if 'install' in command:
                    if fail == 'interrupt':
                        raise KeyboardInterrupt
                    if fail == 'packages':
                        raise ValueError('private-sentinel')
                    return ''
                return json.dumps({'result': 'fail' if fail == 'audit' else 'pass', 'mode': 'installed-runtime',
                                   'packages': 1, 'source_commit': lock['commit']})

            preflight = Mock(return_value={'status': 'pass', 'config_sha256': installer.canonical_hash(config)})
            with patch.object(installer, 'ROOT', root), patch.object(installer, 'checked_run', side_effect=run):
                yield root, wheel, calls, preflight

    def test_real_cli_dispatch_installs_private_receipt_with_mock_processes(self):
        with self.inputs() as (root, _, calls, preflight), patch.object(cli, 'doctor', preflight), \
                patch.dict(os.environ, {'OPENAI_API_KEY': 'private-sentinel', 'HTTP_PROXY': 'private-sentinel'}), \
                contextlib.redirect_stdout(io.StringIO()) as output:
            code = cli.main(['install', '--instance', 'lab-a', '--config', str(root / 'config.json')])
            instance = root / '.local/harness-lab/lab-a'
            receipt = json.loads((instance / 'install-receipt.json').read_text())
            self.assertEqual(code, 0)
            self.assertEqual(receipt['state'], 'installed')
            self.assertEqual(receipt['packages'], 1)
            python = (instance / 'venv/bin/python').resolve(strict=True)
            installer.verify_install_files(instance, python, receipt)
            for field in ['python_executable_sha256', 'requirements_file_sha256']:
                legacy = dict(receipt)
                del legacy[field]
                with self.assertRaises(ValueError):
                    installer.verify_install_files(instance, python, legacy)
            self.assertEqual(stat.S_IMODE(instance.stat().st_mode), 0o700)
            for name in ['effective-config.json', 'requirements.txt', 'install-receipt.json']:
                self.assertEqual(stat.S_IMODE((instance / name).stat().st_mode), 0o600)
            pip = next(command for command, _ in calls if 'install' in command)
            for flag in ['--offline', '--no-index', '--no-deps', '--require-hashes', '--only-binary=:all:']:
                self.assertIn(flag, pip)
            self.assertIn(str(instance / 'venv/bin/python'), pip)
            self.assertIn('--hash=sha256:', (instance / 'requirements.txt').read_text())
            self.assertTrue(all('OPENAI_API_KEY' not in env and 'HTTP_PROXY' not in env for _, env in calls))
            self.assertIs(json.loads(output.getvalue())['runtime_started'], False)
            (instance / 'requirements.txt').write_text('synthetic drift')
            with self.assertRaises(ValueError):
                installer.verify_install_files(instance, python, receipt)
            preflight.assert_called_once()

    def test_duplicate_instance_is_not_overwritten_or_deleted(self):
        with self.inputs() as (root, _, calls, preflight):
            instance = root / '.local/harness-lab/lab-a'
            instance.mkdir()
            (instance / 'owned-by-other-attempt').write_text('synthetic')
            result = installer.install(root / 'config.json', 'lab-a', preflight)
            self.assertEqual(result['stage'], 'instance')
            self.assertEqual((instance / 'owned-by-other-attempt').read_text(), 'synthetic')
            self.assertEqual(calls, [])
            preflight.assert_not_called()

    def test_mkdir_race_does_not_claim_or_delete_the_winning_instance(self):
        with self.inputs() as (root, _, _, preflight):
            original = installer.checked_run
            instance = root / '.local/harness-lab/lab-a'

            def concurrent_winner(command, **kwargs):
                if '-c' in command:
                    instance.mkdir(mode=0o700)
                    (instance / 'winner').write_text('synthetic competing attempt')
                return original(command, **kwargs)

            with patch.object(installer, 'checked_run', side_effect=concurrent_winner):
                result = installer.install(root / 'config.json', 'lab-a', preflight)
            self.assertEqual(result['stage'], 'create')
            self.assertNotIn('cleanup', result)
            self.assertEqual((instance / 'winner').read_text(), 'synthetic competing attempt')

    def test_invalid_or_reserved_id_never_runs_preflight(self):
        with self.inputs() as (root, _, calls, preflight):
            for name in ['../escape', '/tmp/escape', 'probe', 'config-check-env', 'A', 'a' * 33]:
                self.assertEqual(installer.install(root / 'config.json', name, preflight)['status'], 'fail')
            self.assertEqual(calls, [])
            preflight.assert_not_called()

    def test_symlink_instance_is_preserved_and_rejected(self):
        with self.inputs() as (root, _, _, preflight):
            instance = root / '.local/harness-lab/lab-a'
            instance.symlink_to(root, target_is_directory=True)
            self.assertEqual(installer.install(root / 'config.json', 'lab-a', preflight)['stage'], 'instance')
            self.assertTrue(instance.is_symlink())

    def test_unsafe_or_symlink_parent_is_rejected_without_changes(self):
        for fault in ['writable', 'symlink']:
            with self.subTest(fault=fault), self.inputs() as (root, _, calls, preflight):
                if fault == 'writable':
                    (root / '.local/harness-lab').chmod(0o777)
                else:
                    (root / '.local').rename(root / '.local-original')
                    (root / '.local').symlink_to(root / '.local-original', target_is_directory=True)
                self.assertEqual(installer.install(root / 'config.json', 'lab-a', preflight)['stage'], 'instance')
                self.assertEqual(calls, [])
                preflight.assert_not_called()

    def test_failed_doctor_or_changed_config_creates_nothing(self):
        with self.inputs() as (root, _, calls, preflight):
            for response in [{'status': 'fail'}, {'status': 'pass', 'config_sha256': 'changed'}]:
                preflight.return_value = response
                result = installer.install(root / 'config.json', 'lab-a', preflight)
                self.assertEqual(result['stage'], 'preflight')
                self.assertFalse((root / '.local/harness-lab/lab-a').exists())
            self.assertEqual(calls, [])

    def test_real_wheel_tampering_stops_before_tool_execution(self):
        with self.inputs() as (root, wheel, calls, preflight):
            wheel.write_bytes(b'tampered synthetic fixture')
            result = installer.install(root / 'config.json', 'lab-a', preflight)
            self.assertEqual(result['stage'], 'artifacts')
            self.assertEqual(calls, [])
            self.assertFalse((root / '.local/harness-lab/lab-a').exists())

    def test_missing_or_wrong_tool_version_creates_no_instance(self):
        for fault in ['missing', 'version']:
            with self.subTest(fault=fault), self.inputs() as (root, _, _, preflight):
                if fault == 'missing':
                    (root / '.local/harness-lab/probe/bootstrap/bin/uv').unlink()
                    result = installer.install(root / 'config.json', 'lab-a', preflight)
                else:
                    with patch.object(installer, 'checked_run', return_value='uv 999'):
                        result = installer.install(root / 'config.json', 'lab-a', preflight)
                self.assertEqual(result['stage'], 'toolchain')
                self.assertFalse((root / '.local/harness-lab/lab-a').exists())

    def test_cli_interruption_returns_130_after_cleanup(self):
        with self.inputs(fail='interrupt') as (root, _, _, preflight), \
                patch.object(cli, 'doctor', preflight), contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(cli.main(['install', '--instance', 'lab-a', '--config', str(root / 'config.json')]), 130)
            self.assertFalse((root / '.local/harness-lab/lab-a').exists())
        self.assertEqual(json.loads(output.getvalue())['cleanup'], 'removed-new-instance')

    def test_install_audit_and_interruption_roll_back_only_new_instance(self):
        for fault in ['packages', 'audit', 'interrupt']:
            with self.subTest(fault=fault), self.inputs(fail=fault) as (root, wheel, _, preflight):
                before = wheel.read_bytes()
                result = installer.install(root / 'config.json', 'lab-a', preflight)
                self.assertEqual(result['status'], 'fail')
                self.assertEqual(result['cleanup'], 'removed-new-instance')
                self.assertFalse((root / '.local/harness-lab/lab-a').exists())
                self.assertEqual(wheel.read_bytes(), before)
                self.assertNotIn('private-sentinel', json.dumps(result))
                self.assertEqual(result.get('interrupted', False), fault == 'interrupt')

    def test_timeout_and_interruption_kill_only_owned_process_group(self):
        for fault in [subprocess.TimeoutExpired('synthetic', 1), KeyboardInterrupt()]:
            child = Mock(pid=12345, returncode=-9)
            child.communicate.side_effect = [fault, ('', '')]
            with patch.object(installer.subprocess, 'Popen', return_value=child) as spawn, \
                    patch.object(installer.os, 'killpg') as kill:
                with self.assertRaises(type(fault)):
                    installer.checked_run(['synthetic'], env={}, cwd='.', timeout=1)
                kill.assert_called_once_with(12345, signal.SIGKILL)
                self.assertTrue(spawn.call_args.kwargs['start_new_session'])


if __name__ == '__main__':
    unittest.main()
