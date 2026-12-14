"""Static checks for scripts/platform/deploy.sh (docs/dsh_specs/dsh-server-deploy.md).

These run without Docker or SSH. The real deploy to the server is recorded
in the PR.
"""

import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "platform" / "deploy.sh"


class PlatformDeployTest(unittest.TestCase):
    def setUp(self):
        self.text = SCRIPT.read_text(encoding="utf-8")

    def test_script_is_valid_executable_bash(self):
        self.assertTrue(SCRIPT.stat().st_mode & stat.S_IXUSR)
        subprocess.run(["bash", "-n", str(SCRIPT)], check=True)
        self.assertIn("set -euo pipefail", self.text)

    def test_help_lists_host_and_ref(self):
        out = subprocess.run(
            ["bash", str(SCRIPT), "--help"], check=True, capture_output=True, text=True
        ).stdout
        self.assertIn("--host", out)
        self.assertIn("--ref", out)

    def test_unknown_option_fails(self):
        result = subprocess.run(
            ["bash", str(SCRIPT), "--nope"], capture_output=True, text=True
        )
        self.assertEqual(result.returncode, 2)

    def test_host_mode_passes_script_as_argument_not_stdin(self):
        # Fake ssh records its arguments, so we can check the remote command
        # without a server.
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / "ssh-args"
            fake = Path(tmp) / "ssh"
            fake.write_text(f'#!/bin/sh\nprintf "%s\\n" "$@" > "{log}"\n')
            fake.chmod(0o755)
            env = dict(os.environ, PATH=f"{tmp}:{os.environ['PATH']}")
            subprocess.run(
                ["bash", str(SCRIPT), "--host", "admin@example-host", "--ref", "abc123"],
                check=True, env=env, capture_output=True, text=True,
            )
            args = log.read_text().splitlines()
        self.assertIn("BatchMode=yes", args)
        self.assertIn("admin@example-host", args)
        remote = "\n".join(args)
        self.assertIn("bash -c", remote)
        self.assertIn("--ref abc123", remote)
        # The forwarded arguments come after the script; --host is not among them.
        self.assertNotIn("--host", remote.rsplit(" deploy.sh ", 1)[1])

    def test_no_hardcoded_server_address(self):
        self.assertNotIn("192.168.", self.text)
        self.assertNotIn("johome", self.text)

    def test_env_is_private_and_never_printed(self):
        self.assertIn("chmod 600 .env", self.text)
        self.assertIn("umask 077", self.text)
        self.assertNotIn("cat .env", self.text)
        self.assertNotIn('cat "$dir/.env"', self.text)

    def test_refuses_local_changes_and_deploys_detached(self):
        self.assertIn("git status --porcelain --untracked-files=no", self.text)
        self.assertIn("git checkout --quiet --detach FETCH_HEAD", self.text)


if __name__ == "__main__":
    unittest.main()
