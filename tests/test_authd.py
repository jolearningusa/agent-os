"""Runs authd's Node tests (docker/authd/authd.test.mjs) against a real Postgres.

The tests start a throwaway Postgres cluster with initdb and pg_ctl (Unix
socket only) and need authd's one dependency, `pg`
(`npm ci --ignore-scripts --prefix docker/authd`). Outside CI they are skipped
when Node, that dependency or the Postgres binaries are missing; in CI
(`CI=true`) a missing piece is a failure, so the suite cannot silently stop
running. Spec: docs/dsh_specs/dsh-login.md
"""

import os
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
AUTHD = ROOT / 'docker' / 'authd'
IN_CI = os.environ.get('CI') == 'true'


def missing():
    if shutil.which('node') is None:
        return 'node is not installed'
    if not (AUTHD / 'node_modules' / 'pg').is_dir():
        return 'pg is not installed (npm ci --ignore-scripts --prefix docker/authd)'
    if os.geteuid() == 0:
        return 'Postgres refuses to run as root'
    return None


class AuthdTest(unittest.TestCase):
    def test_node_suite_passes(self):
        reason = missing()
        if reason:
            if IN_CI:
                self.fail(reason)
            self.skipTest(reason)
        result = subprocess.run(
            ['node', '--test', '--test-reporter=tap', str(AUTHD / 'authd.test.mjs')],
            capture_output=True,
            text=True,
            timeout=180,
        )
        output = result.stdout + result.stderr
        self.assertEqual(result.returncode, 0, output)
        # The database tests skip themselves when initdb is missing; in CI they must run.
        if IN_CI:
            self.assertIn('# skipped 0', output, output)


if __name__ == '__main__':
    unittest.main()
