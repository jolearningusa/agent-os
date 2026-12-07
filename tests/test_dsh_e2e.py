"""DSH e2e environment CLI tests with fake processes; no Node, DSH build, or network."""

import contextlib
import hashlib
import importlib.util
import io
import json
import os
import socket
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('dsh_e2e', ROOT / 'scripts/dsh_e2e.py')
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)


def run(argv):
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        code = cli.main(argv)
    return code, json.loads(out.getvalue())


class Sandbox(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: subprocess.run(['rm', '-rf', str(self.tmp)]))
        self.source = self.tmp / 'vendor' / 'dsh'
        self.source.mkdir(parents=True)
        subprocess.run(['git', 'init', '-q', str(self.source)], check=True)
        (self.source / 'LICENSE').write_text('synthetic license\n')
        subprocess.run(['git', '-C', str(self.source), '-c', 'user.email=t@example.invalid', '-c', 'user.name=t',
                        'add', 'LICENSE'], check=True)
        subprocess.run(['git', '-C', str(self.source), '-c', 'user.email=t@example.invalid', '-c', 'user.name=t',
                        'commit', '-qm', 'synthetic'], check=True)
        commit = subprocess.run(['git', '-C', str(self.source), 'rev-parse', 'HEAD'], capture_output=True,
                                text=True, check=True).stdout.strip()
        self.lock = {'commit': commit, 'submodule_path': 'vendor/dsh',
                     'source_files_sha256': {'LICENSE': hashlib.sha256(b'synthetic license\n').hexdigest()}}
        (self.tmp / 'dsh.lock.json').write_text(json.dumps(self.lock))
        for name, value in (('ROOT', self.tmp), ('LOCK_FILE', self.tmp / 'dsh.lock.json'),
                            ('LAB', self.tmp / '.local' / 'harness-lab' / 'dsh-e2e'),
                            ('START_TIMEOUT', 5.0), ('STOP_TIMEOUT', 2.0)):
            patcher = patch.object(cli, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        home = patch.object(Path, 'home', return_value=self.tmp / 'user-home')
        home.start()
        self.addCleanup(home.stop)


class SourceAndArgumentTests(Sandbox):
    def test_verified_source_passes(self):
        self.assertEqual(cli.verify_source(self.lock), self.lock['commit'])

    def test_hash_mismatch_fails_before_anything_runs(self):
        (self.source / 'LICENSE').write_text('tampered\n')
        with self.assertRaises(cli.Failure) as ctx:
            cli.verify_source(self.lock)
        self.assertEqual(ctx.exception.code, 'source_hash_mismatch')

    def test_commit_mismatch_fails(self):
        with self.assertRaises(cli.Failure) as ctx:
            cli.verify_source(dict(self.lock, commit='0' * 40))
        self.assertEqual(ctx.exception.code, 'submodule_commit_mismatch')

    def test_missing_submodule_fails(self):
        subprocess.run(['rm', '-rf', str(self.source)], check=True)
        with self.assertRaises(cli.Failure) as ctx:
            cli.verify_source(self.lock)
        self.assertEqual(ctx.exception.code, 'submodule_missing')

    def test_invalid_arguments_and_run_ids_are_json_failures(self):
        for argv in (['nope'], ['up', '--port', '70000'], ['up', '--run', '../escape'],
                     ['up', '--model-mode', 'other'], []):
            code, result = run(argv)
            self.assertEqual(code, 1, argv)
            self.assertEqual(result['status'], 'fail')
            self.assertIn(result['code'], ('invalid_arguments', 'invalid_run_id'))

    def test_node_version_parsing(self):
        self.assertEqual(cli.parse_version('v24.9.0\n'), (24, 9, 0))
        self.assertLess(cli.parse_version('v22.23.5'), cli.MIN_NODE)
        self.assertIsNone(cli.parse_version('garbage'))

    def test_up_requires_prepare_for_this_commit(self):
        with patch.object(cli, 'check_node', return_value=('node', '24.9.0')):
            code, result = run(['up'])
            self.assertEqual((code, result['code']), (1, 'not_prepared'))
            cli.private_dir(cli.LAB)
            cli.write_json(cli.prepared_marker(), {'commit': '0' * 40})
            code, result = run(['up'])
            self.assertEqual(result['code'], 'not_prepared')

    def test_real_mode_without_key_fails_before_starting(self):
        self.prepared()
        with patch.object(cli, 'check_node', return_value=('node', '24.9.0')), \
                patch.dict(os.environ, {}, clear=False) as env, patch.object(cli, 'spawn') as spawn:
            env.pop('DEEPSEEK_API_KEY', None)
            code, result = run(['up', '--model-mode', 'real'])
        self.assertEqual(result['code'], 'api_key_missing')
        spawn.assert_not_called()

    def prepared(self):
        cli.private_dir(cli.LAB)
        cli.write_json(cli.prepared_marker(), {'commit': self.lock['commit']})
        cli.built_cli(self.source).parent.mkdir(parents=True)
        cli.built_cli(self.source).write_text('')


FAKE_SERVER = '''
import http.server, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if not self.headers.get('Host', '').startswith('127.0.0.1'):
            self.send_response(403)
        elif self.path == '/?token=synthetic':
            self.send_response(303)
            self.send_header('Location', './')
            self.send_header('Set-Cookie', 'auth=ok; HttpOnly')
        else:
            self.send_response(200 if self.headers.get('Cookie') == 'auth=ok' else 401)
        self.end_headers()
    def log_message(self, *a): pass
port = int(sys.argv[sys.argv.index('--port') + 1])
server = http.server.HTTPServer(('127.0.0.1', port), H)
print(f'dsh web: http://127.0.0.1:{port}/?token=synthetic', flush=True)
server.serve_forever()
'''


class LifecycleTests(Sandbox):
    """Drives up/status/smoke/down with a Python HTTP server standing in for both processes."""

    def setUp(self):
        super().setUp()
        SourceAndArgumentTests.prepared(self)
        self.fake = self.tmp / 'fake_server.py'
        self.fake.write_text(FAKE_SERVER)
        original = cli.spawn

        def fake_spawn(cmd, cwd, env, log_path):
            self.envs.append(env)
            return original([sys.executable, str(self.fake), '--port', cmd[cmd.index('--port') + 1]],
                            cwd, {'PATH': os.environ['PATH']}, log_path)

        self.envs = []
        for target, value in (('spawn', fake_spawn), ('check_node', lambda: (sys.executable, '24.9.0'))):
            patcher = patch.object(cli, target, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(lambda: run(['down', '--run', 'r1']))

    def test_full_cycle_with_private_dirs_and_clean_stop(self):
        code, up = run(['up', '--run', 'r1'])
        self.assertEqual((code, up['state'], up['reused']), (0, 'running', False), up)
        base = cli.LAB / 'r1'
        for name in ('', 'home', 'workspace', 'logs'):
            self.assertEqual(stat.S_IMODE((base / name).stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE((base / 'state.json').stat().st_mode), 0o600)
        self.assertEqual(self.envs[1]['DSH_HOME'], str(base / 'home'))
        self.assertEqual(self.envs[1]['DEEPSEEK_API_KEY'], cli.MOCK_KEY)
        self.assertNotIn('CI', self.envs[1])
        self.assertTrue(up['url'].startswith('http://127.0.0.1:'))

        code, again = run(['up', '--run', 'r1'])
        self.assertEqual((code, again['reused']), (0, True))
        code, status = run(['status', '--run', 'r1'])
        self.assertEqual(status['state'], 'running')
        code, smoke = run(['smoke', '--run', 'r1'])
        self.assertEqual(code, 0, smoke)
        self.assertEqual([c['id'] for c in smoke['checks']], ['AC-1', 'AC-6'])
        self.assertTrue((base / 'evidence.json').is_file())

        ports = up['ports'].values()
        code, down = run(['down', '--run', 'r1'])
        self.assertEqual((code, down['state']), (0, 'stopped'), down)
        self.assertFalse(any(cli.port_open(port) for port in ports))
        self.assertNotIn('url', down)
        code, status = run(['status', '--run', 'r1'])
        self.assertEqual((code, status['state']), (0, 'stopped'))
        self.assertNotIn('url', status)
        self.assertTrue((base / 'last-state.json').is_file())
        code, missing = run(['status', '--run', 'never'])
        self.assertEqual(missing['code'], 'run_not_found')

    def test_explicit_port_in_use_fails_and_leaves_nothing_running(self):
        with socket.socket() as busy:
            busy.bind(('127.0.0.1', 0))
            busy.listen()
            code, result = run(['up', '--run', 'r1', '--port', str(busy.getsockname()[1])])
        self.assertEqual(result['code'], 'port_in_use')
        self.assertFalse((cli.LAB / 'r1' / 'state.json').exists())
        self.assertFalse((cli.LAB / 'r1' / 'up.lock').exists())

    def test_failed_web_start_stops_the_mock(self):
        started = []
        original = cli.spawn

        def spawn(cmd, cwd, env, log_path):
            entry, proc = original(cmd, cwd, env, log_path)
            started.append(entry)
            return entry, proc

        with patch.object(cli, 'spawn', spawn), patch.object(cli, 'web_ready', return_value=False):
            code, result = run(['up', '--run', 'r1'])
        self.assertEqual(result['code'], 'web_not_ready')
        self.assertTrue(started)
        self.assertFalse(any(cli.alive(entry) for entry in started))

    def test_concurrent_start_is_refused(self):
        base = cli.private_dir(cli.LAB / 'r1')
        (base / 'up.lock').write_text('')
        code, result = run(['up', '--run', 'r1'])
        self.assertEqual(result['code'], 'start_in_progress')

    def test_stop_never_signals_a_reused_pid(self):
        sleeper = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'], start_new_session=True)
        self.addCleanup(sleeper.kill)
        entry = {'pid': sleeper.pid, 'start': 'Thu Jan  1 00:00:00 1970'}
        self.assertFalse(cli.alive(entry))
        self.assertTrue(cli.stop(entry))
        time.sleep(0.2)
        self.assertIsNone(sleeper.poll())

    def test_smoke_detects_user_dsh_home_change(self):
        run(['up', '--run', 'r1'])
        (self.tmp / 'user-home' / '.dsh').mkdir(parents=True)
        code, result = run(['smoke', '--run', 'r1'])
        self.assertEqual((code, result['code']), (1, 'smoke_failed'))
        evidence = json.loads((cli.LAB / 'r1' / 'evidence.json').read_text())
        self.assertEqual({c['id']: c['status'] for c in evidence['checks']}['AC-6'], 'fail')

    def test_stale_state_requires_down(self):
        run(['up', '--run', 'r1'])
        state = cli.read_json(cli.LAB / 'r1' / 'state.json')
        cli.stop(state['processes']['web'])
        code, status = run(['status', '--run', 'r1'])
        self.assertEqual(status['state'], 'stale')
        code, result = run(['up', '--run', 'r1'])
        self.assertEqual(result['code'], 'stale_run_needs_down')


if __name__ == '__main__':
    unittest.main()
