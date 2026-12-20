import contextlib
import json
import importlib.util
import io
import os
import runpy
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location(
    'link_shared_skills', ROOT / 'scripts/link_shared_skills.py'
)
link = importlib.util.module_from_spec(spec)
spec.loader.exec_module(link)


class LinkSharedSkillsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.shared = self.root / 'llm-agents/shared/skills'
        self.local = self.root / '.claude/skills'

    def tearDown(self):
        self.tmp.cleanup()

    def skill(self, name, skill_md=True):
        (self.shared / name).mkdir(parents=True)
        if skill_md:
            (self.shared / name / 'SKILL.md').write_text('---\nname: x\n---\n')

    def run_main(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = link.main(list(argv), root=self.root)
        return code, out.getvalue(), err.getvalue()

    def test_missing_submodule_is_not_an_error(self):
        code, out, _ = self.run_main('--check')
        self.assertEqual(code, 0)
        self.assertIn('git submodule update --init llm-agents', out)
        self.assertFalse(self.local.exists())

    def test_links_skills_and_skips_template_and_folders_without_skill_md(self):
        self.skill('spec-writer')
        self.skill('_template')
        self.skill('notes', skill_md=False)
        (self.shared / 'README.md').write_text('readme\n')
        code, out, _ = self.run_main()
        self.assertEqual(code, 0)
        self.assertIn('linked .claude/skills/spec-writer', out)
        self.assertEqual(sorted(p.name for p in self.local.iterdir()), ['spec-writer'])
        target = self.local / 'spec-writer'
        self.assertEqual(os.readlink(target), '../../llm-agents/shared/skills/spec-writer')
        self.assertTrue((target / 'SKILL.md').is_file())
        self.assertEqual(self.run_main('--check')[0], 0)
        self.assertEqual(self.run_main()[1], '')

    def test_check_reports_missing_link_without_creating_it(self):
        self.skill('spec-writer')
        code, _, err = self.run_main('--check')
        self.assertEqual(code, 1)
        self.assertIn('.claude/skills/spec-writer: missing link', err)
        self.assertFalse((self.local / 'spec-writer').exists())

    def test_reports_stale_wrong_and_shadowed_links(self):
        self.skill('spec-writer')
        self.skill('diff-review')
        self.local.mkdir(parents=True)
        (self.local / 'gone').symlink_to('../../llm-agents/shared/skills/gone')
        (self.local / 'spec-writer').symlink_to('../elsewhere/spec-writer')
        (self.local / 'diff-review').mkdir()
        (self.local / 'repo-skill').mkdir()
        code, _, err = self.run_main()
        self.assertEqual(code, 1)
        self.assertIn('.claude/skills/gone: links to a shared skill that no longer exists', err)
        self.assertIn('.claude/skills/spec-writer: points at ../elsewhere/spec-writer', err)
        self.assertIn('.claude/skills/diff-review: a repo skill has the same name', err)
        self.assertNotIn('repo-skill', err)


class RepositoryLinksTests(unittest.TestCase):
    def test_committed_links_match_shared_skills_when_submodule_present(self):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = link.main(['--check'])
        self.assertEqual(code, 0, err.getvalue())

    def test_command_line_check_exits_with_status(self):
        script = str(ROOT / 'scripts/link_shared_skills.py')
        with (
            patch.object(sys, 'argv', ['link_shared_skills.py', '--check']),
            contextlib.redirect_stdout(io.StringIO()),
            self.assertRaises(SystemExit) as ctx,
        ):
            runpy.run_path(script, run_name='__main__')
        self.assertEqual(ctx.exception.code, 0)

    def test_session_start_hook_is_configured(self):

        settings = json.loads((ROOT / '.claude/settings.json').read_text())
        commands = [
            h['command'] for entry in settings['hooks']['SessionStart'] for h in entry['hooks']
        ]
        self.assertTrue(any(c.endswith('.claude/hooks/shared-skills.sh') for c in commands))
        self.assertTrue(os.access(ROOT / '.claude/hooks/shared-skills.sh', os.X_OK))


if __name__ == '__main__':
    unittest.main()
