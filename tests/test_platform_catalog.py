"""Tests for scripts/platform/fetch-catalog.sh and setup-catalog.sh.

Spec: docs/dsh_specs/dsh-workspaces-specialists.md (slice W0). The catalog
repo is a local git repository, so no network is needed.
"""

import os
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FETCH = ROOT / 'scripts' / 'platform' / 'fetch-catalog.sh'
SETUP = ROOT / 'scripts' / 'platform' / 'setup-catalog.sh'
DEPLOY = ROOT / 'scripts' / 'platform' / 'deploy.sh'

GIT_ENV = {
    'GIT_AUTHOR_NAME': 'test',
    'GIT_AUTHOR_EMAIL': 'test@example.com',
    'GIT_COMMITTER_NAME': 'test',
    'GIT_COMMITTER_EMAIL': 'test@example.com',
}


def skill(root, folder, name, extra=None):
    path = root / 'shared' / 'skills' / folder
    path.mkdir(parents=True)
    (path / 'SKILL.md').write_text(f'---\nname: {name}\ndescription: test skill\n---\n\nBody.\n')
    for rel, text in (extra or {}).items():
        target = path / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text)


class FetchCatalogTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.src = base / 'llm-agents'
        self.catalog = base / 'data' / 'catalog'
        self.env = dict(os.environ, **GIT_ENV, HOME=str(base / 'home'))
        self.git('init', '--quiet', '--initial-branch=main', str(self.src), cwd=base)
        skill(self.src, 'spec-writer', 'spec-writer', {'knowledge.md': 'k', 'logs/run.md': 'log'})
        skill(self.src, 'pdf-tools', 'pdf-tools')
        skill(self.src, 'Bad_Name', 'Bad_Name')
        skill(self.src, 'wrong-name', 'other-name')
        skill(self.src, '_template', '<skill-name>')
        (self.src / 'shared' / 'skills' / 'README.md').write_text('# Skills\n')
        self.commit('first')

    def tearDown(self):
        self.tmp.cleanup()

    def git(self, *args, cwd=None):
        subprocess.run(
            ['git', *args], cwd=cwd or self.src, env=self.env, check=True, capture_output=True
        )

    def commit(self, message):
        self.git('add', '-A')
        self.git('commit', '--quiet', '-m', message)

    def fetch(self, repo=None):
        return subprocess.run(
            ['bash', str(FETCH), str(self.catalog), repo or self.src.as_uri(), 'main'],
            env=self.env,
            capture_output=True,
            text=True,
        )

    def skills(self):
        return sorted(p.name for p in (self.catalog / 'skills').iterdir())

    def test_copies_only_skills_dsh_accepts(self):
        result = self.fetch()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.skills(), ['pdf-tools', 'spec-writer'])
        self.assertIn(
            '2 skills: spec-writer pdf-tools',
            result.stdout.replace('pdf-tools spec-writer', 'spec-writer pdf-tools'),
        )
        self.assertIn('skip Bad_Name: a skill name must be kebab-case', result.stderr)
        self.assertIn('skip wrong-name: SKILL.md says name: other-name', result.stderr)
        self.assertNotIn('_template', result.stderr)
        written = self.catalog / 'skills' / 'spec-writer'
        self.assertTrue((written / 'knowledge.md').is_file())
        self.assertFalse((written / 'logs').exists(), 'run logs are not copied')
        self.assertTrue((self.catalog / 'repo' / '.git').is_dir())

    def test_update_is_in_place(self):
        self.assertEqual(self.fetch().returncode, 0)
        inode = (self.catalog / 'skills').stat().st_ino
        self.git('rm', '-r', '--quiet', 'shared/skills/pdf-tools')
        skill(self.src, 'xlsx', 'xlsx')
        self.commit('swap')
        result = self.fetch()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.skills(), ['spec-writer', 'xlsx'])
        self.assertEqual(
            (self.catalog / 'skills').stat().st_ino, inode, 'folder kept, so mounts stay valid'
        )

    def test_failed_fetch_keeps_current_catalog(self):
        self.assertEqual(self.fetch().returncode, 0)
        result = self.fetch(repo=(Path(self.tmp.name) / 'missing').as_uri())
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('cannot fetch main', result.stderr)
        self.assertEqual(self.skills(), ['pdf-tools', 'spec-writer'])

    def test_defaults_to_public_llm_agents(self):
        text = FETCH.read_text(encoding='utf-8')
        self.assertIn('https://github.com/jolearningusa/llm-agents.git', text)
        self.assertIn('skills_path="${CATALOG_SKILLS:-shared/skills}"', text)


class CatalogDeployWiringTest(unittest.TestCase):
    def test_scripts_are_valid_bash(self):
        for script in (FETCH, SETUP):
            self.assertTrue(os.access(script, os.X_OK), script)
            subprocess.run(['bash', '-n', str(script)], check=True)

    def test_deploy_fetches_catalog_without_failing_the_deploy(self):
        text = DEPLOY.read_text(encoding='utf-8')
        block = text[text.index('Platform catalog') :]
        block = block[: block.index('\nfi\n')]
        self.assertIn('set_env PLATFORM_CATALOG_DIR "$data/catalog"', block)
        self.assertIn('fetch-catalog.sh', block)
        self.assertIn('|| echo "warning: catalog not updated', block)
        self.assertLess(text.index('fetch-catalog.sh'), text.index('docker compose up -d --build'))

    def test_setup_sets_repo_and_prints_only_the_public_key(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            stack = home / 'agent-os'
            stack.mkdir()
            (stack / '.env').write_text('CATALOG_REPO=old\nOTHER=1\n')
            fake_bin = home / 'bin'
            fake_bin.mkdir()
            # No network and no real keys: fake ssh-keyscan answers nothing,
            # fake ssh-keygen writes a key pair to the path after -f.
            (fake_bin / 'ssh-keyscan').write_text('#!/bin/sh\nexit 0\n')
            (fake_bin / 'ssh-keygen').write_text(
                '#!/bin/sh\n'
                'case "$1" in -F) exit 1 ;; esac\n'
                'while [ $# -gt 0 ]; do [ "$1" = -f ] && f="$2"; shift; done\n'
                'printf "PRIVATE\\nSECRETBODY\\nEND\\n" > "$f"\n'
                'echo "ssh-ed25519 AAAAPUBLIC test" > "$f.pub"\n'
            )
            for tool in ('ssh-keyscan', 'ssh-keygen'):
                (fake_bin / tool).chmod(0o755)
            env = dict(os.environ, HOME=str(home), PATH=f'{fake_bin}:{os.environ["PATH"]}')
            out = subprocess.run(
                ['bash', str(SETUP), str(stack)],
                env=env,
                check=True,
                capture_output=True,
                text=True,
            ).stdout
            private = (home / '.ssh' / 'agent-catalog').read_text()
            self.assertNotIn(private.strip().splitlines()[1], out)
            self.assertIn((home / '.ssh' / 'agent-catalog.pub').read_text().strip(), out)
            lines = (stack / '.env').read_text().splitlines()
            self.assertEqual(
                lines, ['OTHER=1', 'CATALOG_REPO=git@github.com:jolearningusa/llm-agents.git']
            )


if __name__ == '__main__':
    unittest.main()
