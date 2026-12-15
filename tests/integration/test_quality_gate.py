"""Integration checks run Ruff and the format gate against this repository."""

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / 'scripts/check_python_gate.py'


class QualityGateIntegration(unittest.TestCase):
    def test_ruff_accepts_the_repository_and_rejects_an_unused_name(self):
        clean = subprocess.run(
            [sys.executable, '-m', 'ruff', 'check', 'scripts', 'tests'],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(clean.returncode, 0, clean.stdout + clean.stderr)
        with tempfile.TemporaryDirectory() as folder:
            bad = Path(folder) / 'bad.py'
            bad.write_text('def demo():\n    unused = 1\n    return 2\n')
            rejected = subprocess.run(
                [sys.executable, '-m', 'ruff', 'check', str(bad)],
                capture_output=True,
                text=True,
                check=False,
            )
        self.assertNotEqual(rejected.returncode, 0)
        self.assertIn('F841', rejected.stdout + rejected.stderr)

    def test_added_python_in_this_branch_is_formatted(self):
        result = subprocess.run(
            [sys.executable, str(SCRIPT), 'format-added', '--base', 'origin/main'],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('PASS:', result.stdout)
