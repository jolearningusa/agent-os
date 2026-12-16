"""Staging copy of the platform on the same host (docs/dsh_specs/dsh-staging.md).

Checks that STACK renames everything a second copy would clash with while the
default keeps the live names, that the CI SSH wrapper only deploys staging,
and that the GitHub workflow is gated and pinned.
"""

import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WRAPPER = ROOT / 'scripts' / 'platform' / 'staging-ssh-command.sh'
SETUP = ROOT / 'scripts' / 'platform' / 'setup-staging.sh'
DEPLOY = ROOT / 'scripts' / 'platform' / 'deploy.sh'
WORKFLOW = ROOT / '.github' / 'workflows' / 'deploy-staging.yml'


def has_compose():
    if shutil.which('docker') is None:
        return False
    return subprocess.run(['docker', 'compose', 'version'], capture_output=True).returncode == 0


@unittest.skipUnless(has_compose(), 'docker compose is not installed')
class ComposeNamesTest(unittest.TestCase):
    def config(self, **env):
        base = {
            k: v
            for k, v in os.environ.items()
            if k not in ('STACK', 'OLLAMA_REPLICAS', 'COMPOSE_FILE')
        }
        out = subprocess.run(
            [
                'docker',
                'compose',
                '-f',
                'compose.yaml',
                '-f',
                'compose.gpu.yaml',
                '--profile',
                'multiuser',
                '--profile',
                'tunnel',
                'config',
                '--format',
                'json',
            ],
            cwd=ROOT,
            env={**base, **env},
            check=True,
            capture_output=True,
            text=True,
        ).stdout
        return json.loads(out)

    def names(self, cfg):
        svc = cfg['services']
        return {
            'project': cfg['name'],
            'network': cfg['networks']['agent-os']['name'],
            'image': svc['dsh']['image'],
            'gate': svc['access-gate']['container_name'],
            'proxy': svc['model-proxy']['container_name'],
            'userd_image': svc['userd']['environment']['USERD_IMAGE'],
            'userd_stack': svc['userd']['environment']['USERD_STACK'],
            'attach': svc['userd']['environment']['USERD_ATTACH'],
        }

    def test_default_keeps_the_live_names(self):  # AC-1
        cfg = self.config()
        self.assertEqual(
            self.names(cfg),
            {
                'project': 'agent-os',
                'network': 'agent-os',
                'image': 'agent-os-dsh:local',
                'gate': 'agent-os-access-gate',
                'proxy': 'agent-os-model-proxy',
                'userd_image': 'agent-os-dsh:local',
                'userd_stack': 'agent-os',
                'attach': 'agent-os-access-gate:gateway agent-os-model-proxy:model-proxy',
            },
        )
        self.assertEqual(cfg['services']['ollama']['deploy']['replicas'], 1)

    def test_staging_renames_everything_and_runs_no_ollama(self):  # AC-2
        cfg = self.config(STACK='agent-os-staging', OLLAMA_REPLICAS='0')
        live = self.names(self.config())
        staging = self.names(cfg)
        for key, value in staging.items():
            self.assertNotEqual(value, live[key], key)
            self.assertIn('agent-os-staging', value, key)
        self.assertEqual(cfg['services']['ollama']['deploy']['replicas'], 0)
        for svc in ('dsh', 'access-gate', 'userd', 'model-proxy'):
            self.assertEqual(cfg['services'][svc]['image'], 'agent-os-staging-dsh:local', svc)


class SshWrapperTest(unittest.TestCase):  # AC-5
    def run_wrapper(self, command):
        with tempfile.TemporaryDirectory() as tmp:
            stage = Path(tmp) / 'agent-os-staging'
            (stage / 'scripts' / 'platform').mkdir(parents=True)
            fake = stage / 'scripts' / 'platform' / 'deploy.sh'
            fake.write_text('#!/usr/bin/env bash\necho "deploy.sh $*"\n', encoding='utf-8')
            fake.chmod(0o755)
            env = dict(os.environ, HOME=tmp)
            env.pop('STAGING_DIR', None)
            env.pop('STAGING_DATA_DIR', None)
            if command is not None:
                env['SSH_ORIGINAL_COMMAND'] = command
            else:
                env.pop('SSH_ORIGINAL_COMMAND', None)
            result = subprocess.run(['bash', str(WRAPPER)], env=env, capture_output=True, text=True)
            return result, tmp

    def test_deploys_a_sha_to_the_fixed_staging_folders(self):
        sha = '0123456789abcdef0123456789abcdef01234567'
        result, home = self.run_wrapper(sha)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            result.stdout.strip(),
            f'deploy.sh --ref {sha} --dir {home}/agent-os-staging --data-dir {home}/agent-os-staging-data',
        )

    def test_defaults_to_main(self):
        result, _ = self.run_wrapper(None)
        self.assertIn('--ref main ', result.stdout)

    def test_refuses_anything_else(self):
        for bad in (
            'rm -rf ~',
            'main; id',
            'feature/x',
            '0123abc',
            'main --dir /',
            '--host x',
            '$(id)',
        ):
            result, _ = self.run_wrapper(bad)
            self.assertEqual(result.returncode, 2, bad)
            self.assertNotIn('deploy.sh', result.stdout, bad)
            self.assertIn('refusing', result.stderr)


class WorkflowTest(unittest.TestCase):  # AC-6
    def setUp(self):
        self.text = WORKFLOW.read_text(encoding='utf-8')

    def test_runs_only_on_main_or_by_hand_and_when_enabled(self):
        self.assertRegex(self.text, r'on:\n  push:\n    branches: \[main\]\n  workflow_dispatch:\n')
        self.assertNotIn('pull_request', self.text)
        self.assertIn("if: vars.STAGING_ENABLED == 'true'", self.text)
        self.assertIn('environment: staging', self.text)
        self.assertIn('group: deploy-staging', self.text)

    def test_actions_pinned_and_host_key_checked(self):
        for line in re.findall(r'uses: (\S+)', self.text):
            self.assertRegex(line, r'@[0-9a-f]{40}$')
        self.assertIn('StrictHostKeyChecking=yes', self.text)
        self.assertIn('tags: tag:ci', self.text)
        self.assertIn('"$TARGET" "$SHA"', self.text)

    def test_secrets_only_through_env(self):
        run_blocks = re.findall(r'run: \|\n((?:          .*\n)+)', self.text)
        self.assertTrue(run_blocks)
        for block in run_blocks:
            self.assertNotIn('${{', block)


class ScriptsTest(unittest.TestCase):
    def test_scripts_are_valid_bash(self):
        for path in (WRAPPER, SETUP, DEPLOY):
            subprocess.run(['bash', '-n', str(path)], check=True)
            self.assertTrue(os.access(path, os.X_OK), path)

    def test_setup_limits_the_key_and_never_prints_secrets(self):
        text = SETUP.read_text(encoding='utf-8')
        self.assertIn('restrict,command=\\"$wrapper\\"', text)
        self.assertIn('STACK=agent-os-staging', text)
        self.assertIn('OLLAMA_REPLICAS=0', text)
        # The .env (keys, tokens) is written with umask 077 and never read back out.
        self.assertIn('umask 077', text)
        self.assertNotIn('cat "$dir/.env"', text)
        self.assertNotIn('cat .env', text)

    def test_deploy_skips_ollama_when_the_stack_has_none(self):
        text = DEPLOY.read_text(encoding='utf-8')
        self.assertIn('ollama_on() { [ "$(env_value OLLAMA_REPLICAS)" != 0 ]; }', text)
        self.assertIn('ollama_on && echo ollama', text)
        self.assertIn('if has_profile multiuser && ollama_on && [ -n "$model" ]; then', text)
        self.assertIn('restart-stale-user-dsh.sh" "$(stack_name)-dsh:local" "$(stack_name)"', text)


if __name__ == '__main__':
    unittest.main()
