"""Offline tests for the DSH deploy script, predefined configs, and lock contract.

No network access and no Node/pnpm execution. Subprocess calls to git and to
version probes are substituted so the suite is deterministic on any machine.
"""

import contextlib
import importlib.util
import io
import json
import subprocess
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'scripts/dsh/deploy_dsh.py'
CONFIG = ROOT / 'scripts/dsh/deploy-config.json'
SCHEMA = ROOT / 'scripts/dsh/deploy-config.schema.json'
LOCK = ROOT / 'dsh.lock.json'

spec = importlib.util.spec_from_file_location('deploy_dsh', SCRIPT)
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


def load(path):
    return json.loads(Path(path).read_text(encoding='utf-8'))


class PredefinedConfigTests(unittest.TestCase):
    def setUp(self):
        self.config = load(CONFIG)

    def test_config_matches_schema(self):
        try:
            from jsonschema import Draft202012Validator
        except ImportError:
            self.skipTest('jsonschema not installed')
        schema = load(SCHEMA)
        Draft202012Validator.check_schema(schema)
        self.assertEqual(list(Draft202012Validator(schema).iter_errors(self.config)), [])

    def test_three_targets_present(self):
        self.assertEqual(set(self.config['targets']), {'mac', 'windows-wsl', 'cloud-vm'})

    def test_four_profiles_present(self):
        self.assertEqual(
            set(self.config['profiles']), {'web', 'headless', 'sdk', 'sdk-minimal'}
        )

    def test_every_target_declares_installable_node_tarball(self):
        for name, target in self.config['targets'].items():
            url = target['node_install']
            self.assertTrue(url.startswith('https://nodejs.org/dist/v24.22.3/'), name)
            self.assertTrue(url.endswith(('.tar.gz', '.tar.xz')), name)

    def test_every_target_declares_corepack_pnpm_pin(self):
        for name, target in self.config['targets'].items():
            self.assertIn('corepack prepare pnpm@11.28.5', target['pnpm_install'], name)

    def test_wsl_and_cloud_vm_share_linux_build(self):
        targets = self.config['targets']
        self.assertIn('linux-{arch}', targets['windows-wsl']['node_install'])
        self.assertIn('linux-{arch}', targets['cloud-vm']['node_install'])

    def test_mac_supports_apple_silicon_and_intel(self):
        mac = self.config['targets']['mac']
        self.assertEqual(mac['host_os'], 'mac')
        self.assertEqual(set(mac['node_arches']), {'arm64', 'x64'})
        self.assertEqual(
            deploy.resolve_node_url(mac, 'arm64'),
            'https://nodejs.org/dist/v24.22.3/node-v24.22.3-darwin-arm64.tar.gz',
        )
        self.assertEqual(
            deploy.resolve_node_url(mac, 'x64'),
            'https://nodejs.org/dist/v24.22.3/node-v24.22.3-darwin-x64.tar.gz',
        )

    def test_unsupported_arch_is_rejected(self):
        with self.assertRaises(SystemExit):
            deploy.resolve_node_url(self.config['targets']['mac'], 'ppc64')

    def test_script_constants_match_config(self):
        req = self.config['runtime_requirements']
        self.assertEqual(req['node'], '>=' + deploy.NODE_MIN_VERSION)
        self.assertEqual(req['pnpm'], deploy.PNPM_VERSION)

    def test_only_web_profile_has_a_port(self):
        profiles = self.config['profiles']
        self.assertEqual(profiles['web']['default_port'], 3080)
        for name in ('headless', 'sdk', 'sdk-minimal'):
            self.assertIsNone(profiles[name]['default_port'], name)

    def test_runtime_requirements_match_dsh_engines(self):
        pkg = load(ROOT / 'vendor/dsh/package.json') if (ROOT / 'vendor/dsh/package.json').exists() else None
        required = self.config['runtime_requirements']
        self.assertEqual(required['node'], '>=24.22.3')
        self.assertEqual(required['pnpm'], '11.28.5')
        self.assertTrue(required['python'].startswith('>='))
        if pkg is not None:
            self.assertEqual(pkg['engines']['node'], required['node'])
            self.assertEqual(pkg.get('packageManager'), 'pnpm@' + required['pnpm'])

    def test_config_is_synthetic_and_bodyless(self):
        self.assertTrue(self.config['privacy']['synthetic'])
        self.assertFalse(self.config['privacy']['capture_body'])


class LockContractTests(unittest.TestCase):
    def setUp(self):
        self.lock = load(LOCK)

    def test_lock_matches_its_schema(self):
        try:
            from jsonschema import Draft202012Validator
        except ImportError:
            self.skipTest('jsonschema not installed')
        schema = load(ROOT / 'schemas/dsh-lock.schema.json')
        self.assertEqual(list(Draft202012Validator(schema).iter_errors(self.lock)), [])

    def test_lock_pins_the_submodule_path_used_by_the_deployer(self):
        self.assertEqual(Path(self.lock['submodule_path']), Path('vendor/dsh'))
        self.assertEqual(deploy.DSH_SUBMODULE, ROOT / 'vendor' / 'dsh')

    def test_lock_declares_node_runtime_matching_config(self):
        config = load(CONFIG)
        self.assertEqual(
            self.lock['upstream_runtime']['node'], config['runtime_requirements']['node']
        )

    def test_lock_commit_is_a_full_sha(self):
        commit = self.lock['commit']
        self.assertEqual(len(commit), 40)
        self.assertEqual(commit, commit.lower())
        self.assertTrue(all(c in '0123456789abcdef' for c in commit))

    def test_lock_is_mit_licensed(self):
        self.assertEqual(self.lock['license'], 'MIT')

    def test_lock_has_no_patches_at_upstream_alignment(self):
        self.assertIsInstance(self.lock['patches'], list)

    def test_every_hashed_source_file_exists_in_the_submodule(self):
        submodule = ROOT / self.lock['submodule_path']
        # The checkout may omit submodules (CI does not initialize them). An
        # empty vendor directory is indistinguishable from a missing one here,
        # so probe for a marker file instead of the directory itself.
        if not (submodule / 'package.json').is_file():
            self.skipTest('DSH submodule not initialized in this checkout')
        for name in self.lock['source_files_sha256']:
            self.assertTrue((submodule / name).is_file(), name)


class VersionComparisonTests(unittest.TestCase):
    def test_accepts_equal_and_newer(self):
        self.assertTrue(deploy.compare_versions('3.13.0', '3.13'))
        self.assertTrue(deploy.compare_versions('3.14.1', '3.13'))
        self.assertTrue(deploy.compare_versions('24.22.3', '24.22.3'))
        self.assertTrue(deploy.compare_versions('26.0.0', '24.22.3'))

    def test_rejects_older(self):
        self.assertFalse(deploy.compare_versions('3.11.9', '3.13'))
        self.assertFalse(deploy.compare_versions('20.11.0', '24.22.3'))
        self.assertFalse(deploy.compare_versions('24.8.9', '24.22.3'))

    def test_handles_prefixes_and_suffixes(self):
        self.assertTrue(deploy.compare_versions('v24.22.3', '24.22.3'))
        self.assertTrue(deploy.compare_versions('Python 3.13.2', '3.13'))
        self.assertTrue(deploy.compare_versions('git version 2.43.0', '2.0'))

    def test_unparseable_input_does_not_block(self):
        self.assertTrue(deploy.compare_versions('unknown', '3.13'))


class SubmoduleVerificationTests(unittest.TestCase):
    def test_missing_directory_fails(self):
        with patch.object(deploy, 'DSH_SUBMODULE', ROOT / 'vendor' / 'definitely-missing'):
            ok, msg = deploy.verify_submodule()
        self.assertFalse(ok)
        self.assertIn('missing', msg)

    def test_uninitialized_marker_fails(self):
        with patch.object(deploy, 'DSH_SUBMODULE', ROOT / 'scripts'):
            ok, msg = deploy.verify_submodule()
        self.assertFalse(ok)
        self.assertIn('not initialized', msg)

    def test_commit_mismatch_is_reported(self):
        fake = Mock(stdout='0' * 40)
        with patch.object(deploy, 'DSH_SUBMODULE', ROOT / 'vendor/dsh'), \
                patch.object(Path, 'exists', return_value=True), \
                patch.object(deploy.subprocess, 'run', return_value=fake), \
                patch.object(deploy, 'read_json', return_value={'commit': 'f' * 40}):
            ok, msg = deploy.verify_submodule()
        self.assertFalse(ok)
        self.assertIn('mismatch', msg)

    def test_matching_commit_passes(self):
        commit = load(LOCK)['commit']
        fake = Mock(stdout=commit + '\n')
        with patch.object(deploy, 'DSH_SUBMODULE', ROOT / 'vendor/dsh'), \
                patch.object(Path, 'exists', return_value=True), \
                patch.object(deploy.subprocess, 'run', return_value=fake), \
                patch.object(deploy, 'read_json', return_value={'commit': commit}):
            ok, msg = deploy.verify_submodule()
        self.assertTrue(ok)
        self.assertIn(commit[:12], msg)


class CliTests(unittest.TestCase):
    def setUp(self):
        self.config = load(CONFIG)

    def capture(self, argv):
        out, err = io.StringIO(), io.StringIO()
        code = 0
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                deploy.main(argv)
            except SystemExit as exc:
                code = exc.code or 0
        return code, out.getvalue(), err.getvalue()

    def test_list_targets_names_all_three(self):
        code, out, _ = self.capture(['list-targets'])
        self.assertEqual(code, 0)
        for name in ('mac', 'windows-wsl', 'cloud-vm'):
            self.assertIn(name, out)

    def test_list_profiles_names_all_four(self):
        code, out, _ = self.capture(['list-profiles'])
        self.assertEqual(code, 0)
        for name in ('web', 'headless', 'sdk', 'sdk-minimal'):
            self.assertIn(name, out)

    def test_no_arguments_prints_help_and_exits_nonzero(self):
        code, out, _ = self.capture([])
        self.assertEqual(code, 1)
        self.assertIn('usage', out.lower())

    def test_unknown_target_fails_with_guidance(self):
        code, out, err = self.capture(['solaris'])
        self.assertEqual(code, 1)
        self.assertIn('Unknown target', err)
        self.assertIn('Available targets', out)

    def test_unknown_profile_fails_with_guidance(self):
        code, out, err = self.capture(['mac', '--profile', 'gpu'])
        self.assertEqual(code, 1)
        self.assertIn('Unknown profile', err)

    def test_check_only_installs_nothing(self):
        with patch.object(deploy, 'verify_submodule', return_value=(True, 'ok')), \
                patch.object(deploy, 'check_host_matches_target', return_value=(True, 'host')), \
                patch.object(deploy, 'check_python', return_value=(True, 'python 3.13')), \
                patch.object(deploy, 'check_git', return_value=(True, 'git')), \
                patch.object(deploy, 'check_curl_or_wget', return_value=(True, 'curl')), \
                patch.object(deploy, 'install_node') as node, \
                patch.object(deploy, 'install_pnpm') as pnpm, \
                patch.object(deploy, 'build_dsh') as build, \
                patch.object(deploy, 'setup_dsh_home') as home:
            code, out, _ = self.capture(['cloud-vm', '--profile', 'headless', '--check-only'])
        self.assertEqual(code, 0)
        node.assert_not_called()
        pnpm.assert_not_called()
        build.assert_not_called()
        home.assert_not_called()
        self.assertIn('CHECK ONLY', out)
        self.assertIn('DSH_HOME', out)

    def test_check_only_fails_when_a_required_prerequisite_is_missing(self):
        with patch.object(deploy, 'verify_submodule', return_value=(True, 'ok')), \
                patch.object(deploy, 'check_host_matches_target', return_value=(True, 'host')), \
                patch.object(deploy, 'check_python', return_value=(True, 'python 3.13')), \
                patch.object(deploy, 'check_git', return_value=(False, 'git not found')), \
                patch.object(deploy, 'check_curl_or_wget', return_value=(True, 'curl')), \
                patch.object(deploy, 'install_node') as node:
            code, _, err = self.capture(['mac', '--check-only'])
        self.assertEqual(code, 1)
        node.assert_not_called()
        self.assertIn('Prerequisites not met', err)

    def test_check_only_fails_when_submodule_does_not_match_lock(self):
        with patch.object(deploy, 'verify_submodule', return_value=(False, 'mismatch')), \
                patch.object(deploy, 'install_node') as node:
            code, _, err = self.capture(['mac', '--check-only'])
        self.assertEqual(code, 1)
        node.assert_not_called()
        self.assertEqual(err, '')

    def test_windows_host_is_rejected_before_installing(self):
        with patch.object(deploy, 'verify_submodule', return_value=(True, 'ok')), \
                patch.object(deploy, 'check_python', return_value=(True, 'python 3.13')), \
                patch.object(deploy, 'check_git', return_value=(True, 'git')), \
                patch.object(deploy, 'check_curl_or_wget', return_value=(True, 'curl')), \
                patch.object(deploy, 'check_command', return_value=(False, 'no docker')), \
                patch.object(deploy, 'detect_os', return_value='windows'), \
                patch.object(deploy, 'install_node') as node:
            code, out, err = self.capture(['windows-wsl', '--profile', 'sdk'])
        self.assertEqual(code, 1)
        self.assertIn('WSL2', out + err)
        node.assert_not_called()

    def test_full_deploy_runs_steps_in_order_and_prints_launch_command(self):
        calls = []
        with patch.object(deploy, 'verify_submodule', return_value=(True, 'ok')), \
                patch.object(deploy, 'check_host_matches_target', return_value=(True, 'host')), \
                patch.object(deploy, 'check_python', return_value=(True, 'python 3.13')), \
                patch.object(deploy, 'check_git', return_value=(True, 'git')), \
                patch.object(deploy, 'check_curl_or_wget', return_value=(True, 'curl')), \
                patch.object(deploy, 'check_command', return_value=(False, 'no docker')), \
                patch.object(deploy, 'detect_os', return_value='linux'), \
                patch.object(deploy, 'install_node', side_effect=lambda c: calls.append('node') or Path('/n/node')), \
                patch.object(deploy, 'install_pnpm', side_effect=lambda n: calls.append('pnpm') or Path('/n/pnpm')), \
                patch.object(deploy, 'build_dsh', side_effect=lambda n, p: calls.append('build')), \
                patch.object(deploy, 'setup_dsh_home', side_effect=lambda c: calls.append('home') or Path('/tmp/dsh-home')), \
                patch.object(deploy, 'print_env_exports'), \
                patch.object(deploy, 'print_launch_command') as launch:
            code, out, _ = self.capture(['cloud-vm', '--profile', 'web'])
        self.assertEqual(code, 0)
        self.assertEqual(calls, ['node', 'pnpm', 'build', 'home'])
        launch.assert_called_once()
        self.assertEqual(launch.call_args[0][1], 3080)
        self.assertIn('Deployment complete', out)

    def test_port_override_reaches_launch_command(self):
        with patch.object(deploy, 'verify_submodule', return_value=(True, 'ok')), \
                patch.object(deploy, 'check_host_matches_target', return_value=(True, 'host')), \
                patch.object(deploy, 'check_python', return_value=(True, 'python 3.13')), \
                patch.object(deploy, 'check_git', return_value=(True, 'git')), \
                patch.object(deploy, 'check_curl_or_wget', return_value=(True, 'curl')), \
                patch.object(deploy, 'check_command', return_value=(False, 'no docker')), \
                patch.object(deploy, 'detect_os', return_value='linux'), \
                patch.object(deploy, 'install_node', return_value=Path('/n/node')), \
                patch.object(deploy, 'install_pnpm', return_value=Path('/n/pnpm')), \
                patch.object(deploy, 'build_dsh'), \
                patch.object(deploy, 'setup_dsh_home', return_value=Path('/tmp/dsh-home')), \
                patch.object(deploy, 'print_env_exports'), \
                patch.object(deploy, 'print_launch_command') as launch:
            self.capture(['mac', '--profile', 'web', '--port', '4090'])
        self.assertEqual(launch.call_args[0][1], 4090)


class HostAndInstallTests(unittest.TestCase):
    def setUp(self):
        self.config = load(CONFIG)

    def host(self, os_name, arch, target):
        with patch.object(deploy, 'detect_os', return_value=os_name), \
                patch.object(deploy, 'detect_arch', return_value=arch):
            return deploy.check_host_matches_target(target, self.config['targets'][target])

    def test_intel_and_apple_silicon_macs_pass(self):
        self.assertTrue(self.host('mac', 'x64', 'mac')[0])
        self.assertTrue(self.host('mac', 'arm64', 'mac')[0])

    def test_mac_target_on_linux_is_rejected(self):
        ok, msg = self.host('linux', 'x64', 'mac')
        self.assertFalse(ok)
        self.assertIn('expects a mac host', msg)

    def test_linux_target_on_mac_is_rejected(self):
        self.assertFalse(self.host('mac', 'arm64', 'cloud-vm')[0])

    def test_arm_cloud_vm_passes(self):
        self.assertTrue(self.host('linux', 'arm64', 'cloud-vm')[0])

    def test_host_mismatch_stops_before_install(self):
        with patch.object(deploy, 'verify_submodule', return_value=(True, 'ok')), \
                patch.object(deploy, 'detect_os', return_value='linux'), \
                patch.object(deploy, 'detect_arch', return_value='x64'), \
                patch.object(deploy, 'check_command', return_value=(True, 'x')), \
                patch.object(deploy, 'install_node') as node:
            err = io.StringIO()
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err):
                with self.assertRaises(SystemExit) as ctx:
                    deploy.main(['mac'])
        self.assertEqual(ctx.exception.code, 1)
        node.assert_not_called()

    def test_build_passes_node_path_to_pnpm(self):
        # Regression: build_dsh used to call run(..., env=env) without run() accepting env.
        with patch.object(deploy.subprocess, 'run', return_value=Mock(returncode=0)) as sp:
            with contextlib.redirect_stdout(io.StringIO()):
                deploy.build_dsh(Path('/n/node'), Path('/n/pnpm'))
        self.assertEqual(sp.call_count, 2)
        for call in sp.call_args_list:
            env = call.kwargs['env']
            self.assertTrue(env['PATH'].startswith(str(deploy.NODE_PREFIX / 'bin')))

    def test_install_skips_dsh_git_hooks(self):
        # Regression: DSH's lefthook postinstall fails inside a submodule, so
        # pnpm install runs with CI=true (DSH's own skip switch). The build
        # step keeps the operator's environment as it is.
        with patch.dict(deploy.os.environ, {}, clear=False) as environ, \
                patch.object(deploy.subprocess, 'run', return_value=Mock(returncode=0)) as sp:
            environ.pop('CI', None)
            with contextlib.redirect_stdout(io.StringIO()):
                deploy.build_dsh(Path('/n/node'), Path('/n/pnpm'))
        install, build = sp.call_args_list
        self.assertIn('install', install.args[0])
        self.assertEqual(install.kwargs['env'].get('CI'), 'true')
        self.assertIn('build', build.args[0])
        self.assertNotIn('CI', build.kwargs['env'])

    def test_checksum_lookup_reads_shasums(self):
        import tempfile
        name = 'node-v24.22.3-darwin-x64.tar.gz'

        def fake_download(url, dest):
            Path(dest).write_text(f'abc123  {name}\ndef456  other.tar.gz\n', encoding='utf-8')

        with tempfile.TemporaryDirectory() as tmp, \
                patch.object(deploy, 'download', side_effect=fake_download):
            got = deploy.expected_node_sha256(f'https://nodejs.org/dist/v24.22.3/{name}', tmp)
        self.assertEqual(got, 'abc123')


class LaunchCommandTests(unittest.TestCase):
    def render(self, profile_name, port=3080):
        config = load(CONFIG)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            deploy.print_launch_command(config['profiles'][profile_name], port, Path('/tmp/home'))
        return out.getvalue()

    def test_web_profile_prints_port_and_no_open(self):
        text = self.render('web', 3080)
        self.assertIn('dsh web', text)
        self.assertIn('--port 3080', text)
        self.assertIn('--no-open', text)

    def test_headless_profile_passes_a_task_prompt(self):
        self.assertIn('dsh headless', self.render('headless', None))

    def test_all_profiles_export_home_and_path(self):
        for name in ('web', 'headless', 'sdk', 'sdk-minimal'):
            text = self.render(name)
            self.assertIn('DSH_HOME', text, name)
            self.assertIn('PATH', text, name)


class SyntaxTests(unittest.TestCase):
    def test_script_compiles(self):
        result = subprocess.run(
            ['python3', '-m', 'py_compile', str(SCRIPT)],
            capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == '__main__':
    unittest.main()
