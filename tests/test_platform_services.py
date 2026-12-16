"""Runs the multi-user platform's Node tests (docker/platform/*.test.mjs).

userd, model-proxy and the gate's per-person mode are JavaScript so they run
from the DSH image with no extra dependencies. Their tests use a fake Docker
API and fake upstreams, so they run offline. Skipped when Node is missing.
Specs: docs/dsh_specs/dsh-per-user.md, docs/dsh_specs/dsh-conversation-list.md
"""

import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TESTS = sorted((ROOT / "docker" / "platform").glob("*.test.mjs"))


@unittest.skipIf(shutil.which("node") is None, "node is not installed")
class PlatformServicesTest(unittest.TestCase):
    def test_node_suite_passes(self):
        result = subprocess.run(
            ["node", "--test", *map(str, TESTS)], capture_output=True, text=True, timeout=180
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
