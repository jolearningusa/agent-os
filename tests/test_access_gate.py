"""Runs the access gate's Node tests (docker/access-gate/gate.test.mjs).

The gate is JavaScript so it can run from the DSH image with no extra
dependencies; its tests use a local key server and echo server, so they run
offline. Skipped when Node is not installed.
"""

import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TEST = ROOT / "docker" / "access-gate" / "gate.test.mjs"


@unittest.skipIf(shutil.which("node") is None, "node is not installed")
class AccessGateTest(unittest.TestCase):
    def test_node_suite_passes(self):
        result = subprocess.run(
            ["node", "--test", str(TEST)], capture_output=True, text=True, timeout=120
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
