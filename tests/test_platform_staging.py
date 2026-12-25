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
    def config(self, overlay='compose.gpu.yaml', profiles=('multiuser',), **env):
        base = {
            k: v
            for k, v in os.environ.items()
            if k not in ('STACK', 'OLLAMA_REPLICAS', 'COMPOSE_FILE')
        }
        cmd = ['docker', 'compose', '-f', 'compose.yaml', '-f', overlay]
        for profile in profiles:
            cmd.extend(['--profile', profile])
        cmd.extend(['config', '--format', 'json'])
        out = subprocess.run(
            cmd,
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
            'catalogd': svc['catalogd']['container_name'],
            'catalogd_image': svc['catalogd']['image'],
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
                'catalogd': 'agent-os-catalogd',
                'catalogd_image': 'agent-os-catalogd:local',
                'userd_image': 'agent-os-dsh:local',
                'userd_stack': 'agent-os',
                'attach': 'agent-os-access-gate:gateway agent-os-model-proxy:model-proxy'
                ' agent-os-catalogd:catalogd',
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

    def test_staging_overlay_uses_tailscale_and_the_live_ollama(self):
        cfg = self.config(
            overlay='compose.staging.yaml', STACK='agent-os-staging', OLLAMA_REPLICAS='0'
        )
        svc = cfg['services']
        gate = svc['access-gate']
        self.assertEqual(gate['environment']['GATE_AUTH'], 'platform')
        # Only the tailnet entrance is published, on loopback.
        self.assertEqual(
            [(p['host_ip'], p['target']) for p in gate['ports']], [('127.0.0.1', 8081)]
        )
        self.assertEqual(gate['environment']['GATE_TAILNET_PORT'], '8081')
        self.assertEqual(svc['authd']['environment']['AUTH_ALLOWED_DOMAINS'], 'jolearning.com')
        self.assertNotIn('cloudflared', svc)
        self.assertEqual(svc['ollama']['deploy']['replicas'], 0)
        self.assertEqual(sorted(svc['model-proxy']['networks']), ['agent-os', 'live'])
        self.assertEqual(
            cfg['networks']['live'], {'name': 'agent-os', 'ipam': {}, 'external': True}
        )
        for name in ('userd', 'dsh', 'catalogd'):
            self.assertEqual(
                list(svc[name]['networks']), ['agent-os'], f'{name} stays off the live network'
            )

    def test_session_index_has_its_own_postgres(self):
        live = self.config()
        for name in ('session-indexer', 'session-db-init', 'session-postgres'):
            self.assertNotIn(name, live['services'])
        staging = self.config(
            overlay='compose.staging.yaml', STACK='agent-os-staging', OLLAMA_REPLICAS='0'
        )
        services = staging['services']
        indexer = services['session-indexer']
        session_pg = services['session-postgres']
        # Two instances, not two databases on one: authd stays on `postgres`.
        self.assertEqual(services['authd']['environment']['PGHOST'], 'postgres')
        self.assertEqual(indexer['environment']['PGHOST'], 'session-postgres')
        self.assertEqual(
            services['session-db-init']['environment']['PGHOST'], 'session-postgres'
        )
        self.assertNotEqual(
            indexer['environment']['PGHOST'], services['authd']['environment']['PGHOST']
        )
        self.assertEqual(
            services['session-db-init']['depends_on']['session-postgres']['condition'],
            'service_healthy',
        )
        self.assertEqual(
            indexer['depends_on']['session-postgres']['condition'], 'service_healthy'
        )
        self.assertEqual(indexer['environment']['PGDATABASE'], 'agentos_sessions')
        self.assertEqual(indexer['environment']['PGUSER'], 'session_indexer')
        self.assertEqual(indexer['environment']['SESSION_INDEX_MODE'], 'staging')
        # Own volume and an internal network; neither database publishes a port.
        self.assertEqual([v['source'] for v in session_pg['volumes']], ['session-pg-data'])
        self.assertEqual(list(session_pg['networks']), ['session-db'])
        self.assertEqual(list(indexer['networks']), ['session-db'])
        self.assertEqual(list(services['postgres']['networks']), ['agent-os'])
        self.assertTrue(staging['networks']['session-db']['internal'])
        self.assertNotIn('ports', session_pg)
        self.assertNotIn('ports', indexer)
        self.assertNotIn('ports', services['postgres'])
        # The indexer holds only its application password, never an admin one.
        for key in ('POSTGRES_PASSWORD', 'AUTHD_DB_PASSWORD', 'SESSION_POSTGRES_PASSWORD'):
            self.assertNotIn(key, indexer['environment'])
        self.assertTrue(all(mount['read_only'] for mount in indexer['volumes']))
        self.assertEqual(
            indexer['depends_on']['session-db-init']['condition'], 'service_completed_successfully'
        )

    def test_platform_overlay_uses_one_gate_for_both_entrances(self):
        cfg = self.config(overlay='compose.platform.yaml', GATE_ALLOWED_LOGINS='me@example.com')
        svc = cfg['services']
        gate = svc['access-gate']
        # One gate in platform mode: public listener stays on the network for
        # Funnel; the tailnet listener reaches the host loopback only.
        self.assertEqual(gate['environment']['GATE_AUTH'], 'platform')
        self.assertEqual(
            [(p['host_ip'], p['target'], p['published']) for p in gate['ports']],
            [('127.0.0.1', 8081, '3182')],
        )
        self.assertNotIn('access-gate-tailscale', svc)
        self.assertIn('agent-os-access-gate:gateway', svc['userd']['environment']['USERD_ATTACH'].split())
        # authd seeds the domain and the owner's login as admin on live.
        self.assertEqual(svc['authd']['environment']['AUTH_ALLOWED_DOMAINS'], 'jolearning.com')
        self.assertEqual(svc['authd']['environment']['AUTH_ADMIN_EMAILS'], 'me@example.com')
        self.assertTrue(gate['read_only'])
        self.assertEqual(gate['cap_drop'], ['ALL'])
        self.assertEqual(list(gate['networks']), ['agent-os'])

    def test_platform_overlay_uses_the_configured_tailnet_host_port(self):
        cfg = self.config(
            overlay='compose.platform.yaml',
            GATE_ALLOWED_LOGINS='me@example.com',
            GATE_TAILSCALE_HOST_PORT='3199',
        )
        gate = cfg['services']['access-gate']
        self.assertEqual(
            [(p['host_ip'], p['target'], p['published']) for p in gate['ports']],
            [('127.0.0.1', 8081, '3199')],
        )

    def test_funnel_profile_lists_gate_and_funnel_without_cloudflared(self):
        # docs/dsh_specs/dsh-public-login.md AC-5
        cfg = self.config(
            overlay='compose.platform.yaml',
            profiles=('multiuser', 'funnel'),
            GATE_ALLOWED_LOGINS='me@example.com',
            PUBLIC_NODE_NAME='agent-cloud',
        )
        svc = cfg['services']
        self.assertIn('access-gate', svc)
        self.assertIn('funnel', svc)
        self.assertNotIn('cloudflared', svc)
        gate = svc['access-gate']
        self.assertEqual(
            [(p['host_ip'], p['target'], p['published']) for p in gate['ports']],
            [('127.0.0.1', 8081, '3182')],
        )
        funnel = svc['funnel']
        self.assertNotIn('ports', funnel)
        self.assertFalse(funnel.get('cap_add'))
        self.assertFalse(funnel.get('devices'))
        self.assertEqual(funnel['image'], 'tailscale/tailscale:v1.106.6')
        self.assertEqual(funnel['environment']['TS_HOSTNAME'], 'agent-cloud')
        self.assertEqual(funnel['environment']['TS_EXTRA_ARGS'], '--advertise-tags=tag:agent-public')
        self.assertEqual(funnel['environment']['TS_SERVE_CONFIG'], '/config/serve.json')
        self.assertTrue(any(v['source'] == 'funnel-state' for v in funnel['volumes']))


class FunnelServeConfigTest(unittest.TestCase):
    def test_serve_json_proxies_the_public_gate_and_allows_funnel_on_443(self):
        path = ROOT / 'docker' / 'funnel' / 'serve.json'
        data = json.loads(path.read_text(encoding='utf-8'))
        self.assertEqual(data['TCP'], {'443': {'HTTPS': True}})
        self.assertEqual(
            data['Web']['${TS_CERT_DOMAIN}:443']['Handlers']['/']['Proxy'],
            'http://access-gate:8080',
        )
        self.assertIs(data['AllowFunnel']['${TS_CERT_DOMAIN}:443'], True)
        overlay = (ROOT / 'compose.platform.yaml').read_text(encoding='utf-8')
        self.assertIn('profiles: ["multiuser"]', overlay)
        self.assertIn('profiles: ["funnel"]', overlay)
        self.assertNotIn('latest', overlay)
        self.assertIn('tailscale/tailscale:v1.106.6', overlay)
        funnel = overlay[overlay.index('\n  funnel:'):overlay.index('\nvolumes:')]
        self.assertNotIn('cap_add:', funnel)
        self.assertNotIn('devices:', funnel)
        self.assertNotIn('ports:', funnel)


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

    def test_job_outlasts_a_full_build_and_the_health_wait(self):
        # Otherwise GitHub cancels the job before deploy.sh prints why a
        # service is unhealthy.
        job_minutes = int(re.search(r'(?m)^    timeout-minutes: (\d+)$', self.text)[1])
        deploy = DEPLOY.read_text(encoding='utf-8')
        health_wait_seconds = int(re.search(r'(?m)^timeout=(\d+)$', deploy)[1])
        full_build_minutes = 45
        self.assertGreaterEqual(job_minutes, full_build_minutes + health_wait_seconds / 60)

    def test_actions_pinned_and_host_key_checked(self):
        for line in re.findall(r'uses: (\S+)', self.text):
            self.assertRegex(line, r'@[0-9a-f]{40}$')
        self.assertIn('StrictHostKeyChecking=yes', self.text)
        self.assertIn('tags: tag:ci', self.text)
        self.assertIn('"$TARGET" "$SHA"', self.text)
        self.assertIn('"${STAGING_URL%/}/__gate/health"', self.text)
        self.assertIn('test "$code" = 403', self.text)

    def test_secrets_only_through_env(self):
        run_blocks = re.findall(r'run: \|\n((?:          .*\n)+)', self.text)
        self.assertTrue(run_blocks)
        for block in run_blocks:
            self.assertNotIn('${{', block)


class DeployTest(unittest.TestCase):
    def test_staging_over_tailscale_needs_allowed_logins_not_cloudflare(self):
        text = DEPLOY.read_text(encoding='utf-8')
        self.assertIn('*:compose.staging.yaml:*) return 0', text)
        self.assertIn('needs GATE_ALLOWED_LOGINS', text)
        self.assertIn(
            'Open staging from a device on your tailnet: $(env_value DSH_PUBLIC_URL)', text
        )
        skip = text.index('if staging_over_tailscale; then')
        self.assertLess(skip, text.index('PUBLIC_ENTRANCE must be funnel, forwarder or none'))
        self.assertNotIn('CLOUDFLARE_TUNNEL_TOKEN', text)


class ScriptsTest(unittest.TestCase):
    def test_scripts_are_valid_bash(self):
        for path in (WRAPPER, SETUP, DEPLOY):
            subprocess.run(['bash', '-n', str(path)], check=True)
            self.assertTrue(os.access(path, os.X_OK), path)

    def test_setup_limits_the_key_and_never_prints_secrets(self):
        text = SETUP.read_text(encoding='utf-8')
        self.assertIn('restrict,command=\\"$wrapper\\"', text)
        self.assertIn('STACK=agent-os-staging', text)
        self.assertIn('COMPOSE_FILE=compose.yaml:compose.staging.yaml', text)
        self.assertIn('COMPOSE_PROFILES=multiuser', text)
        self.assertIn('OLLAMA_REPLICAS=0', text)
        self.assertIn('OLLAMA_MODEL=qwen3:8b', text)
        self.assertIn('DEEPSEEK_API_KEY=\n', text)
        self.assertNotIn('CLOUDFLARE_TUNNEL_TOKEN', text)
        self.assertIn('tailscale serve --bg --https=8443 "http://127.0.0.1:${port:-3181}"', text)
        # A tagged server has no person's login: never fill in a placeholder.
        self.assertIn('print("" if s.get("Tags") or "@" not in l else l)', text)
        self.assertIn('ts_login="${GATE_ALLOWED_LOGINS:-', text)
        # The .env (keys, tokens) is written with umask 077 and never read back out.
        self.assertIn('umask 077', text)
        self.assertNotIn('cat "$dir/.env"', text)
        self.assertNotIn('cat .env', text)

    def test_deploy_skips_ollama_when_the_stack_has_none(self):
        text = DEPLOY.read_text(encoding='utf-8')
        self.assertIn('ollama_on() { [ "$(env_value OLLAMA_REPLICAS)" != 0 ]; }', text)
        self.assertIn('ollama_on && echo ollama', text)
        self.assertIn('if has_profile multiuser && ollama_on && [ -n "$model" ]; then', text)
        self.assertIn('restart-stale-user-dsh.sh" "$(stack_name)"', text)
        # The script's defaults are the stack's own two platform images, so a
        # staging deploy never lists or touches the live stack's images (CI3).
        self.assertNotIn('restart-stale-user-dsh.sh" "$(stack_name)-dsh', text)


if __name__ == '__main__':
    unittest.main()
