import copy
import os
import importlib.util
import subprocess
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('cleanup', Path(__file__).resolve().parents[1] / 'scripts/cleanup_merged_branches.py')
cleanup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cleanup)
NOW = datetime(2026, 12, 6, tzinfo=timezone.utc)
REPO = 'example/repository'


class CleanupTests(unittest.TestCase):
    def inputs(self):
        return ({'name': 'docs/task', 'protected': False, 'commit': {'sha': 'a' * 40}},
                [{'number': 1, 'state': 'closed', 'merged_at': '2026-11-01T00:00:00Z',
                  'merge_commit_sha': 'b' * 40, 'base': {'ref': 'main'},
                  'head': {'ref': 'docs/task', 'sha': 'a' * 40, 'repo': {'full_name': REPO}}}])

    def test_age_is_merge_time_and_recent_merge_is_kept(self):
        branch, pulls = self.inputs()
        self.assertIsNotNone(cleanup.eligible(branch, pulls, REPO, 'main', NOW, 7))
        pulls[0]['merged_at'] = '2026-12-05T00:00:00Z'
        self.assertIsNone(cleanup.eligible(branch, pulls, REPO, 'main', NOW, 7))
        pulls[0]['merged_at'] = '2026-11-29T00:00:00Z'
        self.assertIsNotNone(cleanup.eligible(branch, pulls, REPO, 'main', NOW, 7))

    def test_main_default_protected_unmerged_fork_new_commits_kept(self):
        for fault in ['main', 'default', 'protected', 'unmerged', 'fork', 'null_repo', 'sha', 'base', 'prefix']:
            branch, pulls = self.inputs()
            default = 'main'
            if fault == 'main': branch['name'] = 'main'
            elif fault == 'default': default = 'docs/task'
            elif fault == 'protected': branch['protected'] = True
            elif fault == 'unmerged': pulls[0]['merged_at'] = None
            elif fault == 'fork': pulls[0]['head']['repo']['full_name'] = 'other/fork'
            elif fault == 'null_repo': pulls[0]['head']['repo'] = None
            elif fault == 'sha': branch['commit']['sha'] = 'c' * 40
            elif fault == 'base': pulls[0]['base']['ref'] = 'develop'
            else: branch['name'] = 'release/version'
            with self.subTest(fault=fault):
                self.assertIsNone(cleanup.eligible(branch, pulls, REPO, default, NOW, 7))

    def test_any_open_pr_or_later_closed_unmerged_pr_blocks_cleanup(self):
        branch, pulls = self.inputs()
        newer = copy.deepcopy(pulls[0]); newer.update(number=2, state='open', merged_at=None)
        self.assertIsNone(cleanup.eligible(branch, pulls + [newer], REPO, 'main', NOW, 7))
        newer['state'] = 'closed'
        self.assertIsNone(cleanup.eligible(branch, pulls + [newer], REPO, 'main', NOW, 7))

    def test_revalidation_rejects_changed_state_and_missing_main_merge(self):
        branch, pulls = self.inputs()
        item = cleanup.eligible(branch, pulls, REPO, 'main', NOW, 7)
        detail = {**pulls[0], 'merged': True}
        for fault in ['sha', 'open', 'merge']:
            changed_branch, changed_pulls = copy.deepcopy(branch), copy.deepcopy(pulls)
            if fault == 'sha': changed_branch['commit']['sha'] = 'c' * 40
            if fault == 'open': changed_pulls[0]['state'] = 'open'
            responses = [{'default_branch': 'main'}, changed_branch, detail, changed_pulls,
                         {'status': 'diverged' if fault == 'merge' else 'ahead'}]
            with self.subTest(fault=fault), patch.object(cleanup, 'gh', side_effect=responses):
                with self.assertRaises(ValueError): cleanup.revalidate(REPO, item, NOW, 7)

    def test_preview_default_and_delete_requires_revalidation(self):
        branch, pulls = self.inputs(); item = cleanup.eligible(branch, pulls, REPO, 'main', NOW, 7)
        with patch.object(cleanup, 'inventory', return_value=[item]), patch.object(cleanup, 'revalidate') as verify, \
                patch.object(cleanup, 'delete') as delete:
            cleanup.main(['--repo', REPO])
            verify.assert_called_once(); delete.assert_not_called()
        with patch.object(cleanup, 'inventory', return_value=[item]), \
                patch.object(cleanup, 'revalidate', side_effect=ValueError('changed')), patch.object(cleanup, 'delete') as delete:
            with self.assertRaises(ValueError): cleanup.main(['--repo', REPO, '--delete'])
            delete.assert_not_called()

    def test_delete_uses_exact_expected_sha_and_repository(self):
        branch, pulls = self.inputs(); item = cleanup.eligible(branch, pulls, REPO, 'main', NOW, 7)
        with patch.object(cleanup.subprocess, 'run') as run:
            cleanup.delete(REPO, item)
        command = run.call_args.args[0]
        self.assertIn('--force-with-lease=refs/heads/docs/task:' + 'a' * 40, command)
        self.assertEqual(command[-2:], ['https://github.com/example/repository.git', ':refs/heads/docs/task'])
        self.assertEqual(run.call_args.kwargs['stdout'], subprocess.PIPE)
        self.assertTrue(run.call_args.kwargs['check'])
        with patch.object(cleanup.subprocess, 'run') as run:
            with self.assertRaises(ValueError): cleanup.delete(REPO, {**item, 'branch': 'main'})
            run.assert_not_called()

    def test_real_git_stale_lease_preserves_branch(self):
        with tempfile.TemporaryDirectory() as folder:
            def git(*args, check=True):
                return subprocess.run(['git', *args], cwd=folder, text=True, capture_output=True, check=check,
                                      env={'PATH': os.defpath, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.devnull})
            git('init', '-q', '--bare', '--template=', 'remote.git')
            git('init', '-q', '--template=', 'work')
            common = ['-C', 'work', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false']
            git(*common, 'commit', '--allow-empty', '-qm', 'one')
            old = git('-C', 'work', 'rev-parse', 'HEAD').stdout.strip()
            git(*common, 'commit', '--allow-empty', '-qm', 'two')
            new = git('-C', 'work', 'rev-parse', 'HEAD').stdout.strip()
            git('-C', 'work', 'push', '../remote.git', 'HEAD:refs/heads/docs/task')
            refused = git('-C', 'work', 'push', f'--force-with-lease=refs/heads/docs/task:{old}', '../remote.git', ':refs/heads/docs/task', check=False)
            self.assertNotEqual(refused.returncode, 0)
            self.assertEqual(git('--git-dir=remote.git', 'rev-parse', 'refs/heads/docs/task').stdout.strip(), new)
            git('-C', 'work', 'push', f'--force-with-lease=refs/heads/docs/task:{new}', '../remote.git', ':refs/heads/docs/task')
            self.assertNotEqual(git('--git-dir=remote.git', 'rev-parse', '--verify', 'refs/heads/docs/task', check=False).returncode, 0)


if __name__ == '__main__':
    unittest.main()
