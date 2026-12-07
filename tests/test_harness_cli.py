"""Portable CLI composition and shell bootstrap tests; no installs or network."""

import contextlib
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('harness_cli', ROOT / 'scripts/harness_cli.py')
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)


class HarnessCLITests(unittest.TestCase):
    def test_install_argument_failure_identifies_command_without_echo(self):
        result = subprocess.run(
            [sys.executable, '-I', '-B', str(ROOT / 'scripts/harness_cli.py'),
             'install', '--config', 'private-sentinel'],
            text=True, capture_output=True, timeout=10,
        )
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stderr, '')
        self.assertNotIn('private-sentinel', result.stdout)
        report = json.loads(result.stdout)
        self.assertEqual(report['command'], 'install')
        self.assertEqual(report['scope'], 'offline-install')
        self.assertEqual(report['checks'][-1]['code'], 'invalid_arguments')
        self.assertIs(report['runtime_started'], False)

    @contextlib.contextmanager
    def inputs(self):
        with tempfile.TemporaryDirectory(prefix='harness doctor ') as folder:
            root = Path(folder)
            source = root / '.local/harness-lab/probe/source'
            source.mkdir(parents=True)
            (source / 'uv.lock').write_text('package = []\n')
            (root / 'configs').mkdir()
            for name in ['harness.lock.json', 'configs/probe-runtime-macos-arm64.json']:
                shutil.copyfile(ROOT / name, root / name)
            with patch.object(cli, 'ROOT', root), patch.object(cli, 'check_platform'), \
                    patch.object(cli, 'audit_source', return_value=[]) as source_check, \
                    patch.object(cli, 'wheel_index', return_value={}), \
                    patch.object(cli, 'verify', return_value={str(i): None for i in range(66)}) as wheels:
                yield source_check, wheels

    def test_main_wires_real_config_checks_and_report(self):
        with self.inputs() as (source_check, wheels), contextlib.redirect_stdout(io.StringIO()) as output:
            code = cli.main(['doctor', '--config', str(ROOT / 'configs/local-hermes.json')])
        result = json.loads(output.getvalue())
        self.assertEqual(code, 0)
        self.assertEqual(result['scope'], 'offline-input-audit')
        self.assertEqual([c['name'] for c in result['checks']], ['config', 'platform', 'source', 'wheels'])
        self.assertTrue(all(c['status'] == 'pass' for c in result['checks']))
        self.assertEqual(result['wheels_verified'], 66)
        self.assertEqual(result['source_files_verified'], 6)
        self.assertIs(result['runtime_started'], False)
        self.assertEqual(result['model_calls'], 0)
        source_check.assert_called_once()
        wheels.assert_called_once()

    def test_source_failure_stops_wheel_check_without_echo(self):
        with self.inputs() as (source_check, wheels):
            source_check.return_value = ['private-sentinel']
            result = cli.doctor(ROOT / 'configs/local-hermes.json')
            wheels.assert_not_called()
        self.assertEqual(result['status'], 'fail')
        self.assertEqual(result['checks'][-1]['code'], 'source_check_failed')
        self.assertNotIn('private-sentinel', json.dumps(result))

    def test_platform_failure_stops_source_and_wheel_checks(self):
        with self.inputs() as (source_check, wheels), \
                patch.object(cli, 'check_platform', side_effect=ValueError('private-sentinel')):
            result = cli.doctor(ROOT / 'configs/local-hermes.json')
            source_check.assert_not_called()
            wheels.assert_not_called()
        self.assertEqual(result['checks'][-1]['code'], 'platform_check_failed')
        self.assertNotIn('private-sentinel', json.dumps(result))

    def test_wheel_exception_fails_closed_without_echo(self):
        with self.inputs() as (_, wheels):
            wheels.side_effect = ValueError('private-sentinel')
            result = cli.doctor(ROOT / 'configs/local-hermes.json')
        self.assertEqual(result['checks'][-1]['code'], 'wheels_check_failed')
        self.assertNotIn('private-sentinel', json.dumps(result))

    def test_invalid_config_never_checks_platform_or_source(self):
        with tempfile.TemporaryDirectory() as folder:
            config = Path(folder) / 'config.json'
            config.write_text('{"private-sentinel":"credential"}')
            with patch.object(cli, 'check_platform') as platform_check, patch.object(cli, 'audit_source') as source_check:
                result = cli.doctor(config)
            platform_check.assert_not_called()
            source_check.assert_not_called()
        self.assertEqual(result['checks'], [{'name': 'config', 'status': 'fail', 'code': 'config_check_failed'}])
        self.assertNotIn('private-sentinel', json.dumps(result))

    def test_unsupported_platform_never_reads_support_file(self):
        with patch.object(cli.platform, 'system', return_value='Linux'), patch.object(cli, 'SUPPORT') as support:
            with self.assertRaises(ValueError):
                cli.check_platform()
            support.read_bytes.assert_not_called()

    def test_actual_cli_rejects_unknown_command_without_echo(self):
        result = subprocess.run([sys.executable, '-I', '-B', str(ROOT / 'scripts/harness_cli.py'),
                                 'unknown-command', '--private-sentinel'], text=True, capture_output=True, timeout=10)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(json.loads(result.stdout)['checks'][-1]['code'], 'invalid_arguments')
        self.assertEqual(result.stderr, '')
        self.assertNotIn('private-sentinel', result.stdout)

    def test_missing_check_dependencies_is_a_safe_json_failure(self):
        result = subprocess.run([sys.executable, '-I', '-B', '-S', str(ROOT / 'scripts/harness_cli.py'),
                                 'doctor'], text=True, capture_output=True, timeout=10)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(json.loads(result.stdout)['checks'][-1]['code'], 'config_dependencies_missing')
        self.assertEqual(result.stderr, '')

    def test_bootstrap_missing_is_json_and_creates_no_environment(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / 'scripts').mkdir()
            shutil.copyfile(ROOT / 'scripts/harness', root / 'scripts/harness')
            result = subprocess.run(['/bin/sh', str(root / 'scripts/harness'), 'doctor'],
                                    text=True, capture_output=True, timeout=10)
            self.assertFalse((root / '.local').exists())
        self.assertEqual(result.returncode, 1)
        self.assertEqual(json.loads(result.stdout)['checks'][-1]['code'], 'config_env_missing')
        self.assertEqual(result.stderr, '')

    def test_shell_bootstrap_clears_environment_and_uses_isolated_python(self):
        with tempfile.TemporaryDirectory(prefix='harness doctor ') as folder:
            root = Path(folder)
            (root / 'scripts').mkdir()
            shutil.copyfile(ROOT / 'scripts/harness', root / 'scripts/harness')
            python = root / '.local/harness-lab/config-check-env/bin/python'
            python.parent.mkdir(parents=True)
            python.write_text('#!/bin/sh\n'
                              '[ "${OPENAI_API_KEY+x}${HTTP_PROXY+x}${PYTHONPATH+x}${SSH_AUTH_SOCK+x}" = "" ] || exit 31\n'
                              '[ "$GIT_OPTIONAL_LOCKS" = "0" ] || exit 33\n'
                              '[ "$GIT_CONFIG_NOSYSTEM" = "1" ] && [ "$GIT_CONFIG_GLOBAL" = "/dev/null" ] || exit 34\n'
                              '[ "$1" = "-I" ] && [ "$2" = "-B" ] && [ "$4" = "doctor" ] || exit 32\n'
                              'printf \'%s\\n\' \'{"bootstrap":"isolated"}\'\n')
            python.chmod(0o700)
            env = {**os.environ, **{name: 'private-sentinel' for name in
                   ['OPENAI_API_KEY', 'HTTP_PROXY', 'PYTHONPATH', 'SSH_AUTH_SOCK']}}
            result = subprocess.run(['/bin/sh', str(root / 'scripts/harness'), 'doctor'], env=env,
                                    text=True, capture_output=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {'bootstrap': 'isolated'})


if __name__ == '__main__':
    unittest.main()
