"""Quality-gate unit tests use temporary git repositories and never the network."""

import importlib.util
import json
import subprocess
import sys
import tempfile
import tomllib
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'scripts/check_python_gate.py'
spec = importlib.util.spec_from_file_location('check_python_gate', SCRIPT)
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)

LEGACY_RUFF_IGNORES = {
    'scripts/check_hermes_sandbox.py': ['E702', 'E731'],
    'scripts/dsh/deploy_dsh.py': ['F541', 'F841'],
    'scripts/hermes_mock_worker.py': ['E402'],
    'tests/test_branch_cleanup.py': ['E701', 'E702'],
    'tests/test_context_events.py': ['E402'],
    'tests/test_harness_install.py': ['E402'],
}


def git(root, *args):
    subprocess.run(['git', '-C', str(root), *args], check=True, capture_output=True, text=True)


def init_repo():
    folder = tempfile.TemporaryDirectory()
    root = Path(folder.name)
    git(root, 'init', '-q', '-b', 'main')
    git(root, 'config', 'user.email', 't@example.invalid')
    git(root, 'config', 'user.name', 't')
    (root / 'README.md').write_text('sample\n')
    git(root, 'add', 'README.md')
    git(root, 'commit', '-q', '-m', 'base')
    base = subprocess.check_output(['git', '-C', str(root), 'rev-parse', 'HEAD'], text=True).strip()
    return folder, root, base


def write_coverage(root, files):
    path = root / 'coverage.json'
    path.write_text(json.dumps({'files': files}))
    return path


class ParseTests(unittest.TestCase):
    def test_diff_keeps_added_lines_and_drops_deletions(self):
        parsed = gate.parse_unified_diff(
            '+++ /dev/null\n'
            '+++ "b/scripts/quoted.py"\n'
            '@@ -1 +1 @@\n'
            '+x = 1\n'
            '@@ not a hunk\n'
            '@@ -2 +2,0 @@\n'
        )
        self.assertEqual(parsed, {'scripts/quoted.py': {1}})

    def test_python_paths_keep_only_matching_sources(self):
        chosen = gate.python_paths(
            {'scripts/a.py': {1}, 'tests/a.py': {2}, 'scripts/a.md': {3}, 'README.md': {4}},
            ('scripts/',),
        )
        self.assertEqual(chosen, {'scripts/a.py': {1}})


class HelperTests(unittest.TestCase):
    def test_coverage_record_accepts_relative_absolute_and_suffix_keys(self):
        folder, root, _base = init_repo()
        self.addCleanup(folder.cleanup)
        demo = root / 'scripts/demo.py'
        demo.parent.mkdir()
        demo.write_text('x = 1\n')
        relative = {'missing_lines': [1]}
        absolute = {'missing_lines': [2]}
        suffix = {'missing_lines': [3]}
        files = {
            'scripts/demo.py': relative,
            str(demo.resolve()): absolute,
            'other/scripts/other.py': suffix,
        }
        self.assertIs(gate.coverage_record(files, 'scripts/demo.py', root), relative)
        files.pop('scripts/demo.py')
        self.assertIs(gate.coverage_record(files, 'scripts/demo.py', root), absolute)
        self.assertIs(gate.coverage_record(files, 'scripts/other.py', root), suffix)
        self.assertIsNone(gate.coverage_record(files, 'scripts/missing.py', root))

    def test_uncovered_lines_follow_statement_spans(self):
        source = 'def used():\n    return (\n        1\n    )\n'
        self.assertEqual(gate.statement_spans('"""module"""\nx = 1\n'), [(2, 2)])
        self.assertEqual(
            gate.uncovered(source, {3}, {'missing_lines': [2], 'excluded_lines': []}), {3}
        )
        self.assertEqual(
            gate.uncovered(source, {2}, {'missing_lines': [2], 'excluded_lines': [2]}), set()
        )
        self.assertEqual(gate.uncovered('def f():\n    return 1\n', {2}, None), {2})
        self.assertIsNone(gate.uncovered('def (\n', {1}, None))

    def test_pragma_detection_reads_comments_only(self):
        self.assertEqual(gate.pragma_lines('x = 1  # pragma: no cover\n', {1}), [1])
        self.assertEqual(gate.pragma_lines('# note\n', {1}), [])
        self.assertEqual(gate.pragma_lines('x = 1\n', {9}), [])

    def test_legacy_ruff_ignore_table_cannot_grow(self):
        loaded = tomllib.loads((ROOT / 'pyproject.toml').read_text(encoding='utf-8'))
        lint = loaded['tool']['ruff']['lint']
        self.assertEqual(lint['select'], ['E4', 'E7', 'E9', 'F'])
        self.assertEqual(lint['per-file-ignores'], LEGACY_RUFF_IGNORES)


class GateCommandTests(unittest.TestCase):
    def test_format_and_coverage_pass_for_a_covered_addition(self):
        folder, root, base = init_repo()
        self.addCleanup(folder.cleanup)
        script = root / 'scripts/ok.py'
        script.parent.mkdir()
        script.write_text('def used():\n    return 1\n\n\nused()\n')
        coverage = write_coverage(
            root, {'scripts/ok.py': {'executed_lines': [1, 2, 5], 'missing_lines': []}}
        )
        self.assertEqual(gate.main(['format-added', '--root', str(root), '--base', base]), 0)
        self.assertEqual(
            gate.main(
                ['diff-coverage', '--root', str(root), '--base', base, '--coverage', str(coverage)]
            ),
            0,
        )

    def test_changed_line_inside_an_unexecuted_statement_fails(self):
        folder, root, base = init_repo()
        self.addCleanup(folder.cleanup)
        script = root / 'scripts/gap.py'
        script.parent.mkdir()
        script.write_text('def used():\n    return (\n        1\n    )\n')
        coverage = write_coverage(root, {'scripts/gap.py': {'missing_lines': [2]}})
        self.assertEqual(gate.diff_coverage(root, base, coverage), 1)

    def test_comment_only_change_passes_and_unmeasured_module_fails(self):
        folder, root, base = init_repo()
        self.addCleanup(folder.cleanup)
        script = root / 'scripts/noted.py'
        script.parent.mkdir()
        script.write_text('def used():\n    return 1\n')
        git(root, 'add', 'scripts/noted.py')
        git(root, 'commit', '-q', '-m', 'add')
        base = subprocess.check_output(
            ['git', '-C', str(root), 'rev-parse', 'HEAD'], text=True
        ).strip()
        script.write_text('# note\n\ndef used():\n    return 1\n')
        coverage = write_coverage(root, {'scripts/noted.py': {'missing_lines': []}})
        self.assertEqual(gate.diff_coverage(root, base, coverage), 0)
        (root / 'scripts/fresh.py').write_text('def unused():\n    return 1\n')
        self.assertEqual(gate.diff_coverage(root, base, coverage), 1)

    def test_pragma_on_a_changed_line_fails(self):
        folder, root, base = init_repo()
        self.addCleanup(folder.cleanup)
        script = root / 'scripts/skip.py'
        script.parent.mkdir()
        script.write_text('def used():  # pragma: no cover\n    return 1\n')
        coverage = write_coverage(
            root, {'scripts/skip.py': {'missing_lines': [], 'excluded_lines': [1]}}
        )
        self.assertEqual(gate.diff_coverage(root, base, coverage), 1)

    def test_unparsed_python_fails(self):
        folder, root, base = init_repo()
        self.addCleanup(folder.cleanup)
        script = root / 'scripts/broken.py'
        script.parent.mkdir()
        script.write_text('def (\n')
        coverage = write_coverage(root, {})
        self.assertEqual(gate.diff_coverage(root, base, coverage), 1)

    def test_missing_and_unreadable_coverage_fail_closed(self):
        folder, root, base = init_repo()
        self.addCleanup(folder.cleanup)
        self.assertEqual(gate.diff_coverage(root, base, root / 'missing.json'), 2)
        broken = root / 'coverage.json'
        broken.write_text('{')
        self.assertEqual(gate.diff_coverage(root, base, broken), 2)
        broken.write_text('{}\n')
        with patch.object(Path, 'read_text', side_effect=OSError('denied')):
            self.assertEqual(gate.diff_coverage(root, base, broken), 2)
        self.assertEqual(gate.main(['diff-coverage', '--root', str(root), '--base', base]), 2)

    def test_deleted_path_is_skipped(self):
        folder, root, base = init_repo()
        self.addCleanup(folder.cleanup)
        coverage = write_coverage(root, {})
        with (
            patch.object(gate, 'tracked_changes', return_value={'scripts/gone.py': {1}}),
            patch.object(gate, 'untracked_python', return_value={}),
        ):
            self.assertEqual(gate.diff_coverage(root, base, coverage), 0)

    def test_git_failures_propagate(self):
        folder, root, base = init_repo()
        self.addCleanup(folder.cleanup)
        failed = subprocess.CompletedProcess(args=[], returncode=1, stdout='', stderr='boom')
        coverage = write_coverage(root, {})
        with patch.object(gate, 'git', return_value=failed):
            self.assertIsNone(gate.tracked_changes(root, base))
            self.assertIsNone(gate.untracked_python(root, ('scripts/',)))
            self.assertIsNone(gate.added_python(root, base))
        with (
            patch.object(gate, 'tracked_changes', return_value=None),
            patch.object(gate, 'untracked_python', return_value={}),
        ):
            self.assertEqual(gate.diff_coverage(root, base, coverage), 2)
        with (
            patch.object(gate, 'tracked_changes', return_value={}),
            patch.object(gate, 'untracked_python', return_value=None),
        ):
            self.assertEqual(gate.diff_coverage(root, base, coverage), 2)
        with patch.object(gate, 'added_python', return_value=None):
            self.assertEqual(gate.format_added(root, base), 2)
        with patch.object(gate, 'untracked_python', return_value=None):
            self.assertIsNone(gate.added_python(root, base))
        (root / 'scripts').mkdir(exist_ok=True)
        (root / 'scripts/notes.md').write_text('note\n')
        self.assertEqual(gate.untracked_python(root, ('scripts/',)), {})
        self.assertEqual(
            gate.main(['format-added', '--root', str(root), '--base', 'no-such-ref']), 2
        )
        self.assertEqual(gate.diff_coverage(root, 'no-such-ref', coverage), 2)

    def test_format_gate_checks_added_files_only(self):
        folder, root, base = init_repo()
        self.addCleanup(folder.cleanup)
        self.assertEqual(gate.format_added(root, base), 0)
        legacy = root / 'scripts/legacy.py'
        legacy.parent.mkdir()
        legacy.write_text('x = "legacy"\n')
        git(root, 'add', 'scripts/legacy.py')
        git(root, 'commit', '-q', '-m', 'legacy')
        base = subprocess.check_output(
            ['git', '-C', str(root), 'rev-parse', 'HEAD'], text=True
        ).strip()
        legacy.write_text('x = "still legacy"\n')
        self.assertEqual(gate.format_added(root, base), 0)
        added = root / 'scripts/added.py'
        added.write_text('x = "added"\n')
        self.assertEqual(gate.format_added(root, base), 1)
        subprocess.run(
            [
                sys.executable,
                '-m',
                'ruff',
                'format',
                '--config',
                str(ROOT / 'pyproject.toml'),
                str(added),
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        self.assertEqual(gate.format_added(root, base), 0)

    def test_cli_entrypoint_runs(self):
        folder, root, base = init_repo()
        self.addCleanup(folder.cleanup)
        result = subprocess.run(
            [sys.executable, str(SCRIPT), 'format-added', '--root', str(root), '--base', base],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0)
        self.assertIn('PASS: no added Python files', result.stdout)


if __name__ == '__main__':
    unittest.main()
