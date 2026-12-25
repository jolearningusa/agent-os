"""Tests for open-source plugin sync (catalog_sync.py) and unpacking (unpack_plugins.py).

Spec: docs/dsh_specs/dsh-workspaces-specialists.md (W2 plugin sync & unpacker).
Uses local git repositories only, so the suite runs completely offline.
"""

import io
import json
import os
import runpy
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

from scripts.platform import catalog_sync, unpack_plugins

ROOT = Path(__file__).resolve().parents[1]
FETCH = ROOT / 'scripts' / 'platform' / 'fetch-catalog.sh'
ENTRYPOINT = ROOT / 'docker' / 'dsh' / 'entrypoint.sh'

GIT_ENV = {
    'GIT_AUTHOR_NAME': 'test',
    'GIT_AUTHOR_EMAIL': 'test@example.com',
    'GIT_COMMITTER_NAME': 'test',
    'GIT_COMMITTER_EMAIL': 'test@example.com',
}


def _git(cwd: Path, *args: str, env: dict[str, str]) -> str:
    res = subprocess.run(
        ['git', *args],
        cwd=cwd,
        env=env,
        check=True,
        capture_output=True,
        text=True,
    )
    return res.stdout.strip()


def _write_skill(base: Path, folder: str, name: str, extra: dict[str, str] | None = None) -> None:
    target = base / folder
    target.mkdir(parents=True, exist_ok=True)
    (target / 'SKILL.md').write_text(
        f'---\nname: {name}\ndescription: test skill\n---\n\nSkill body.\n',
        encoding='utf-8',
    )
    for rel, text in (extra or {}).items():
        path = target / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding='utf-8')


class PluginSyncAndUnpackTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.env = dict(os.environ, **GIT_ENV, HOME=str(self.base / 'home'))
        self.llm_agents = self.base / 'llm-agents'
        self.catalog_out = self.base / 'data' / 'catalog'
        _git(
            self.base,
            'init',
            '--quiet',
            '--initial-branch=main',
            str(self.llm_agents),
            env=self.env,
        )
        _write_skill(self.llm_agents / 'shared' / 'skills', 'spec-writer', 'spec-writer')
        self._commit(self.llm_agents, 'seed loose skill')

    def tearDown(self):
        self.tmp.cleanup()

    def _commit(self, repo: Path, message: str) -> str:
        _git(repo, 'add', '-A', env=self.env)
        _git(repo, 'commit', '--quiet', '-m', message, env=self.env)
        return _git(repo, 'rev-parse', 'HEAD', env=self.env)

    def _make_claude_plugin_repo(self) -> Path:
        repo = self.base / 'claude-plugin-src'
        _git(self.base, 'init', '--quiet', '--initial-branch=main', str(repo), env=self.env)
        (repo / '.claude-plugin').mkdir()
        (repo / '.claude-plugin' / 'plugin.json').write_text(
            json.dumps(
                {
                    'name': 'code-review',
                    'version': '1.2.0',
                    'description': 'Claude code review bundle',
                }
            ),
            encoding='utf-8',
        )
        _write_skill(
            repo / 'skills',
            'review-pr',
            'review-pr',
            {'logs/run.md': 'omit', 'notes.md': 'keep'},
        )
        # Name clash with loose skill in shared/skills: loose skill must win.
        _write_skill(repo / 'skills', 'spec-writer', 'spec-writer')
        (repo / '.mcp.json').write_text(
            json.dumps(
                {
                    'mcpServers': {
                        'lint-server': {
                            'command': '${CLAUDE_PLUGIN_ROOT}/bin/lint',
                            'args': ['--root', '${CLAUDE_PLUGIN_ROOT}'],
                            'cwd': '${PLUGIN_ROOT}',
                            'env': {'LOG_LEVEL': 'info', 'DEBUG': True},
                        },
                        'remote-docs': {
                            'url': 'https://mcp.example/docs',
                            'headers': {'X-Plugin': 'code-review'},
                        },
                        'ignored-empty': {'note': 'no command or url'},
                    }
                }
            ),
            encoding='utf-8',
        )
        (repo / 'hooks').mkdir()
        (repo / 'hooks' / 'hooks.json').write_text(
            json.dumps(
                {
                    'hooks': {
                        'PreToolUse': [
                            {
                                'matcher': 'Bash',
                                'hooks': [
                                    {
                                        'type': 'command',
                                        'command': '${CLAUDE_PLUGIN_ROOT}/hooks/check.sh',
                                    }
                                ],
                            }
                        ]
                    }
                }
            ),
            encoding='utf-8',
        )
        (repo / 'agents').mkdir()
        (repo / 'agents' / 'security-auditor.md').write_text(
            '---\nname: security-auditor\ndescription: Audits diffs for security bugs\n---\n\n'
            'You are a careful security auditor.\n',
            encoding='utf-8',
        )
        self._commit(repo, 'initial claude plugin')
        return repo

    def _make_codex_marketplace_repo(self) -> Path:
        repo = self.base / 'codex-marketplace'
        _git(self.base, 'init', '--quiet', '--initial-branch=main', str(repo), env=self.env)

        helper = repo / 'plugins' / 'codex-helper'
        (helper / '.codex-plugin').mkdir(parents=True)
        (helper / '.codex-plugin' / 'plugin.json').write_text(
            json.dumps(
                {
                    'name': 'codex-helper',
                    'version': '0.5.0',
                    'description': 'OpenAI Codex helper bundle',
                    'mcpServers': {
                        # Same raw serverName as the Claude plugin to test deduplication.
                        'lint-server': {'command': 'codex-lint'},
                    },
                }
            ),
            encoding='utf-8',
        )
        _write_skill(helper / 'skills', 'codex-tips', 'codex-tips')
        (helper / 'hooks').mkdir()
        (helper / 'hooks' / 'hooks.json').write_text(
            json.dumps({'PreToolUse': []}),
            encoding='utf-8',
        )

        opt_in = repo / 'plugins' / 'opt-in-tool'
        (opt_in / '.codex-plugin').mkdir(parents=True)
        (opt_in / '.codex-plugin' / 'plugin.json').write_text(
            json.dumps({'name': 'opt-in-tool', 'description': 'Opt-in bundle'}),
            encoding='utf-8',
        )
        _write_skill(opt_in / 'skills', 'secret-tool', 'secret-tool')

        # Broken manifest in marketplace should be skipped by --list.
        broken = repo / 'plugins' / 'broken'
        (broken / '.claude-plugin').mkdir(parents=True)
        (broken / '.claude-plugin' / 'plugin.json').write_text('{bad json', encoding='utf-8')

        self._commit(repo, 'marketplace plugins')
        return repo

    def test_end_to_end_sync_and_fetch_unpacks_claude_and_codex_plugins(self):
        claude_repo = self._make_claude_plugin_repo()
        codex_repo = self._make_codex_marketplace_repo()

        # 1. Discover plugins in the marketplace via CLI (--list) and in-process.
        buf = io.StringIO()
        with redirect_stdout(buf):
            self.assertEqual(catalog_sync.main(['--repo', codex_repo.as_uri(), '--list']), 0)
        self.assertIn('codex\tcodex-helper\tplugins/codex-helper', buf.getvalue())
        self.assertIn('codex\topt-in-tool\tplugins/opt-in-tool', buf.getvalue())

        # 2. Sync Claude plugin (via CLI main) and both Codex plugins into llm-agents.
        sync_out = io.StringIO()
        with redirect_stdout(sync_out):
            self.assertEqual(
                catalog_sync.main(
                    ['--repo', claude_repo.as_uri(), '--catalog', str(self.llm_agents)]
                ),
                0,
            )
        self.assertIn('synced claude plugin code-review', sync_out.getvalue())
        # Re-syncing updates in place without duplicating catalog.json entries.
        catalog_sync.sync_plugin(claude_repo.as_uri(), self.llm_agents)
        catalog_sync.sync_plugin(
            codex_repo.as_uri(),
            self.llm_agents,
            subpath='plugins/codex-helper',
        )
        catalog_sync.sync_plugin(
            codex_repo.as_uri(),
            self.llm_agents,
            subpath='plugins/opt-in-tool',
            default_for='opt-in',
        )

        catalog_json = json.loads(
            (self.llm_agents / 'catalog' / 'catalog.json').read_text(encoding='utf-8')
        )
        self.assertEqual(
            [e['name'] for e in catalog_json['entries']],
            ['code-review', 'codex-helper', 'opt-in-tool'],
        )
        self.assertEqual(catalog_json['entries'][0]['format'], 'claude')
        self.assertEqual(len(catalog_json['entries'][0]['upstream']['commit']), 40)
        self.assertFalse(
            (
                self.llm_agents
                / 'catalog'
                / 'plugins'
                / 'code-review'
                / 'skills'
                / 'review-pr'
                / 'logs'
            ).exists()
        )
        self._commit(self.llm_agents, 'sync open-source plugins')

        # 3. Fetch llm-agents on the server via fetch-catalog.sh (end-to-end)
        # and also exercise unpack_plugins.main in-process.
        fetched = subprocess.run(
            ['bash', str(FETCH), str(self.catalog_out), self.llm_agents.as_uri(), 'main'],
            env=self.env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(fetched.returncode, 0, fetched.stderr)
        self.assertIn('plugins: 2 (code-review codex-helper)', fetched.stdout)
        self.assertIn(
            'skip plugin skill code-review/spec-writer: skill already exists', fetched.stderr
        )

        inproc_out = self.base / 'data' / 'catalog-inproc'
        _write_skill(inproc_out / 'skills', 'spec-writer', 'spec-writer')
        out_buf, err_buf = io.StringIO(), io.StringIO()
        with redirect_stdout(out_buf), redirect_stderr(err_buf):
            self.assertEqual(unpack_plugins.main([str(self.llm_agents), str(inproc_out)]), 0)
        self.assertIn('plugins: 2 (code-review codex-helper)', out_buf.getvalue())
        self.assertIn('skip plugin skill code-review/spec-writer', err_buf.getvalue())

        # Skills: loose + default plugins, NOT opt-in plugin.
        skills = sorted(p.name for p in (self.catalog_out / 'skills').iterdir())
        self.assertEqual(skills, ['codex-tips', 'review-pr', 'spec-writer'])
        self.assertTrue((self.catalog_out / 'skills' / 'review-pr' / 'notes.md').is_file())

        # Plugins directory mounted for ${CLAUDE_PLUGIN_ROOT} and hooks.
        plugins = sorted(p.name for p in (self.catalog_out / 'plugins').iterdir())
        self.assertEqual(plugins, ['code-review', 'codex-helper', 'opt-in-tool'])
        plugins_inode = (self.catalog_out / 'plugins').stat().st_ino

        # Generated Cordis patch YAML: plain values, no !!js, all four DSH adapters.
        patch_text = (self.catalog_out / 'plugins.patch.yml').read_text(encoding='utf-8')
        self.assertNotIn('!!js', patch_text)
        self.assertIn('- insert:', patch_text)
        self.assertIn('"@deepseek-ai/dsh-mcp-client"', patch_text)
        self.assertIn('"/opt/agent-os/catalog/plugins/code-review/bin/lint"', patch_text)
        self.assertIn('failOnStartupError: false', patch_text)
        self.assertIn('"streamable-http"', patch_text)
        self.assertIn('serverName: "lint-server"', patch_text)
        self.assertIn('serverName: "codex-helper_lint-server"', patch_text)
        self.assertIn('"@deepseek-ai/dsh-hooks-claude-code"', patch_text)
        self.assertIn('pluginRoot: "/opt/agent-os/catalog/plugins/code-review"', patch_text)
        self.assertIn('"@deepseek-ai/dsh-hooks-codex"', patch_text)
        self.assertIn('"@deepseek-ai/dsh-agent-preset"', patch_text)
        self.assertIn('"@deepseek-ai/dsh-persona"', patch_text)
        self.assertIn('id: "plugin-code-review--security-auditor"', patch_text)
        self.assertNotIn('opt-in-tool', patch_text)

        # 4. Removing plugins cleans plugins/ in place and deletes plugins.patch.yml.
        _git(self.llm_agents, 'rm', '-r', '--quiet', 'catalog/plugins', env=self.env)
        self._commit(self.llm_agents, 'remove plugins')
        with redirect_stdout(io.StringIO()):
            self.assertEqual(unpack_plugins.main([str(self.llm_agents), str(inproc_out)]), 0)
        self.assertFalse((inproc_out / 'plugins.patch.yml').exists())
        fetched2 = subprocess.run(
            ['bash', str(FETCH), str(self.catalog_out), self.llm_agents.as_uri(), 'main'],
            env=self.env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(fetched2.returncode, 0, fetched2.stderr)
        self.assertEqual((self.catalog_out / 'plugins').stat().st_ino, plugins_inode)
        self.assertEqual(list((self.catalog_out / 'plugins').iterdir()), [])
        self.assertFalse((self.catalog_out / 'plugins.patch.yml').exists())

    def _fetch(self) -> subprocess.CompletedProcess:
        return subprocess.run(
            ['bash', str(FETCH), str(self.catalog_out), self.llm_agents.as_uri(), 'main'],
            env=self.env,
            capture_output=True,
            text=True,
        )

    def _install(self, name: str, default_for: str) -> None:
        """Put a plugin where catalogd puts one an admin installed."""
        plugin = self.catalog_out / 'plugins' / name
        (plugin / '.claude-plugin').mkdir(parents=True)
        (plugin / '.claude-plugin' / 'plugin.json').write_text(json.dumps({'name': name}))
        mcp = {name: {'type': 'http', 'url': f'https://{name}.example.com/'}}
        (plugin / '.mcp.json').write_text(json.dumps(mcp))
        _write_skill(plugin / 'skills', f'{name}-skill', f'{name}-skill')
        self.installs.append({'name': name, 'kind': 'plugin'})
        self.entries.append({'slug': name, 'default_for': default_for})

    def _write_state(self) -> None:
        for file, state in (
            ('sources.json', {'sources': [], 'installs': self.installs}),
            ('installed.json', {'entries': self.entries}),
        ):
            (self.catalog_out / file).write_text(json.dumps(state))

    def test_deploy_keeps_what_an_admin_installed(self):
        self.installs, self.entries = [], []
        _write_skill(self.llm_agents / 'shared' / 'skills', 'from-repo', 'from-repo')
        repo_plugin = self.llm_agents / 'catalog' / 'plugins' / 'clash' / '.claude-plugin'
        repo_plugin.mkdir(parents=True)
        (repo_plugin / 'plugin.json').write_text(json.dumps({'name': 'clash', 'version': 'repo'}))
        self._commit(self.llm_agents, 'repo content')

        self._install('quiet', 'opt-in')
        self._install('shared', 'everyone')
        self._install('clash', 'opt-in')
        for name in ('loose', 'from-repo', 'leftover'):
            _write_skill(self.catalog_out / 'skills', name, name, {'old.md': 'x'})
        (self.catalog_out / 'plugins' / 'leftover').mkdir()
        self.installs += [{'name': n, 'kind': 'skill'} for n in ('loose', 'from-repo', '../x')]
        self._write_state()

        for _ in range(2):  # a second deploy changes nothing more
            fetched = self._fetch()
            self.assertEqual(fetched.returncode, 0, fetched.stderr)
            self.assertIn('2 admin-installed kept', fetched.stdout)
            plugins = sorted(p.name for p in (self.catalog_out / 'plugins').iterdir())
            self.assertEqual(plugins, ['clash', 'quiet', 'shared'])
            skills = sorted(p.name for p in (self.catalog_out / 'skills').iterdir())
            expected = ['from-repo', 'loose', 'shared-skill', 'spec-writer']
            self.assertEqual(skills, expected)
        self.assertFalse((self.catalog_out / 'skills' / 'from-repo' / 'old.md').exists())
        clash = self.catalog_out / 'plugins' / 'clash' / '.claude-plugin' / 'plugin.json'
        self.assertIn('repo', clash.read_text())
        rows = (self.catalog_out / 'plugins.patch.yml').read_text()
        self.assertIn('https://shared.example.com/', rows)
        self.assertNotIn('quiet', rows)

        # A damaged record must not read as "nothing installed".
        for file in ('sources.json', 'installed.json'):
            self._write_state()
            (self.catalog_out / file).write_text('{}')
            failed = self._fetch()
            self.assertNotEqual(failed.returncode, 0)
            self.assertIn('cannot read what admins installed', failed.stderr)
            self.assertTrue((self.catalog_out / 'plugins' / 'quiet').is_dir())
            self.assertTrue((self.catalog_out / 'skills' / 'loose').is_dir())

        with self.assertRaisesRegex(ValueError, 'installed.json has no entries list'):
            unpack_plugins.admin_installs(self.catalog_out, 'plugin')

        self._write_state()
        out = io.StringIO()
        with redirect_stdout(out):
            args = [str(self.llm_agents), str(self.catalog_out)]
            self.assertEqual(unpack_plugins.main([*args, '--installed-skills']), 0)
            self.assertEqual(unpack_plugins.main(args), 0)
        self.assertTrue(out.getvalue().startswith('from-repo\nloose\nplugins: '))

    def test_sync_validation_and_negative_cases(self):
        empty_repo = self.base / 'empty-repo'
        _git(self.base, 'init', '--quiet', '--initial-branch=main', str(empty_repo), env=self.env)
        (empty_repo / 'README.md').write_text('# Empty\n', encoding='utf-8')
        self._commit(empty_repo, 'empty')

        # --list on repo with no plugins.
        self.assertEqual(catalog_sync.main(['--repo', empty_repo.as_uri(), '--list']), 0)

        # Missing --catalog without --list fails argument parsing.
        with self.assertRaises(SystemExit):
            catalog_sync.main(['--repo', empty_repo.as_uri()])

        # Missing plugin manifest.
        with self.assertRaisesRegex(ValueError, 'missing .claude-plugin'):
            catalog_sync.sync_plugin(empty_repo.as_uri(), self.llm_agents)

        # Path traversal outside repo.
        with self.assertRaisesRegex(ValueError, 'escapes repository root'):
            catalog_sync.sync_plugin(empty_repo.as_uri(), self.llm_agents, subpath='../outside')

        # Missing subpath.
        with self.assertRaisesRegex(ValueError, 'plugin path not found'):
            catalog_sync.sync_plugin(empty_repo.as_uri(), self.llm_agents, subpath='nope')

        # Bad plugin name.
        claude_repo = self._make_claude_plugin_repo()
        with self.assertRaisesRegex(ValueError, 'kebab-case'):
            catalog_sync.sync_plugin(claude_repo.as_uri(), self.llm_agents, name='Bad_Name')

        # Bad git repo URL.
        with self.assertRaisesRegex(RuntimeError, 'git fetch failed'):
            catalog_sync.sync_plugin((self.base / 'missing').as_uri(), self.llm_agents)

    def test_unpack_validation_and_edge_cases(self):
        repo = self.base / 'edge-repo'
        out = self.base / 'edge-out'
        plugins = repo / 'catalog' / 'plugins'
        plugins.mkdir(parents=True)
        # Underscore folder ignored silently; non-kebab warned.
        (plugins / '_template').mkdir()
        (plugins / 'Bad_Plugin').mkdir()

        # Non-object plugin.json.
        arr_plugin = plugins / 'arr-plugin'
        (arr_plugin / '.claude-plugin').mkdir(parents=True)
        (arr_plugin / '.claude-plugin' / 'plugin.json').write_text('[]', encoding='utf-8')

        # Symlink escaping plugin root rejected.
        outside = self.base / 'outside.txt'
        outside.write_text('secret', encoding='utf-8')
        sym_plugin = plugins / 'sym-plugin'
        (sym_plugin / '.claude-plugin').mkdir(parents=True)
        (sym_plugin / '.claude-plugin' / 'plugin.json').write_text('{"name":"sym-plugin"}')
        (sym_plugin / 'leak.txt').symlink_to(outside)

        # Plugin with internal symlink (allowed), bad skills, bad agents, bad MCP & hooks.
        mixed = plugins / 'mixed-plugin'
        (mixed / '.claude-plugin').mkdir(parents=True)
        (mixed / '.claude-plugin' / 'plugin.json').write_text(
            json.dumps({'name': 'mixed-plugin'}), encoding='utf-8'
        )
        (mixed / 'target.txt').write_text('ok', encoding='utf-8')
        (mixed / 'internal-link.txt').symlink_to(mixed / 'target.txt')
        (mixed / 'skills' / '_skip').mkdir(parents=True)
        (mixed / 'skills' / 'Bad_Skill').mkdir(parents=True)
        (mixed / 'skills' / 'no-md').mkdir(parents=True)
        _write_skill(mixed / 'skills', 'wrong-name', 'other-name')
        (mixed / '.mcp.json').write_text('["not-an-object"]', encoding='utf-8')
        (mixed / 'hooks').mkdir()
        (mixed / 'hooks' / 'hooks.json').write_text('["not-an-object"]', encoding='utf-8')
        (mixed / 'agents').mkdir()
        (mixed / 'agents' / 'Bad_Agent.md').write_text('body', encoding='utf-8')
        (mixed / 'agents' / 'empty-agent.md').write_text(
            '---\nname: empty-agent\n---\n', encoding='utf-8'
        )
        (mixed / 'agents' / 'unclosed.md').write_text(
            '---\nname: unclosed\nno closing fence', encoding='utf-8'
        )

        # Minimal plugin with no skills/, no hooks/, no .mcp.json, no agents/.
        minimal = plugins / 'minimal-plugin'
        (minimal / '.claude-plugin').mkdir(parents=True)
        (minimal / '.claude-plugin' / 'plugin.json').write_text(
            json.dumps({'name': 'minimal-plugin'}), encoding='utf-8'
        )

        # Malformed catalog.json is ignored safely.
        (repo / 'catalog' / 'catalog.json').write_text('{bad', encoding='utf-8')

        # Also pre-populate a stray file in out/plugins to exercise file unlink in _clear_dir_in_place.
        (out / 'plugins').mkdir(parents=True)
        (out / 'plugins' / 'stray.txt').write_text('old', encoding='utf-8')

        summary = unpack_plugins.unpack_catalog_plugins(repo, out)
        self.assertEqual(summary['plugins'], ['minimal-plugin', 'mixed-plugin'])
        joined = '\n'.join(summary['warnings'])
        self.assertIn('skip plugin Bad_Plugin: name must be kebab-case', joined)
        self.assertIn('skip plugin arr-plugin', joined)
        self.assertIn('symlink escapes plugin root', joined)
        self.assertIn('skip plugin skill mixed-plugin/Bad_Skill', joined)
        self.assertIn('skip plugin skill mixed-plugin/no-md: no SKILL.md', joined)
        self.assertIn('skip plugin skill mixed-plugin/wrong-name', joined)
        self.assertIn('skip plugin mixed-plugin MCP config', joined)
        self.assertIn('skip plugin mixed-plugin hooks', joined)
        self.assertIn('skip agent mixed-plugin/Bad_Agent.md', joined)
        self.assertIn('skip agent mixed-plugin/empty-agent.md: empty prompt body', joined)

        # Non-list entries in catalog.json also handled cleanly.
        (repo / 'catalog' / 'catalog.json').write_text('{"entries": "bad"}', encoding='utf-8')
        self.assertEqual(unpack_plugins.load_opt_in_plugins(repo), set())

    def test_server_name_dedup_and_yaml_helpers(self):
        used: set[str] = set()
        self.assertEqual(unpack_plugins.safe_server_name('srv', 'plug', used), 'srv')
        self.assertEqual(unpack_plugins.safe_server_name('srv', 'plug', used), 'plug_srv')
        self.assertEqual(unpack_plugins.safe_server_name('srv', 'plug', used), 'plug_srv_2')
        self.assertEqual(unpack_plugins.safe_server_name('srv', 'plug', used), 'plug_srv_3')
        self.assertEqual(unpack_plugins._yaml_scalar(42), '42')
        self.assertEqual(unpack_plugins._yaml_scalar(True), 'true')
        self.assertEqual(unpack_plugins._render_yaml({}), ['{}'])
        self.assertEqual(unpack_plugins._render_yaml([]), ['[]'])
        self.assertEqual(unpack_plugins._render_yaml({'a': {}, 'b': []}), ['a: {}', 'b: []'])
        self.assertEqual(unpack_plugins._render_yaml('plain'), ['"plain"'])

    def test_entrypoint_wires_catalog_patch(self):
        subprocess.run(['sh', '-n', str(ENTRYPOINT)], check=True)
        text = ENTRYPOINT.read_text(encoding='utf-8')
        self.assertIn('DSH_CATALOG_PATCH', text)
        self.assertIn('${catalog_patch:+--patch "$catalog_patch"}', text)
        self.assertIn("agent-os-specialists.patch.yml", text)
        self.assertIn('${specialists_patch:+--patch "$specialists_patch"}', text)

    def test_cli_entrypoints_as_main(self):
        with (
            patch.object(
                sys,
                'argv',
                ['unpack_plugins.py', str(self.llm_agents), str(self.base / 'main-out')],
            ),
            redirect_stdout(io.StringIO()),
            self.assertRaises(SystemExit) as ctx1,
        ):
            runpy.run_path(
                str(ROOT / 'scripts' / 'platform' / 'unpack_plugins.py'), run_name='__main__'
            )
        self.assertEqual(ctx1.exception.code, 0)

        with (
            patch.object(
                sys,
                'argv',
                ['catalog_sync.py', '--repo', self.llm_agents.as_uri(), '--list'],
            ),
            redirect_stdout(io.StringIO()),
            self.assertRaises(SystemExit) as ctx2,
        ):
            runpy.run_path(
                str(ROOT / 'scripts' / 'platform' / 'catalog_sync.py'), run_name='__main__'
            )
        self.assertEqual(ctx2.exception.code, 0)


if __name__ == '__main__':
    unittest.main()
