"""Static checks for the DSH docker compose setup (docs/dsh_specs/dsh-docker.md).

These run without Docker. The image build and container run are verified on
a Mac and recorded in the PR.
"""

import re
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
COMPOSE = ROOT / "compose.yaml"
ENTRYPOINT = ROOT / "docker" / "dsh" / "entrypoint.sh"
DOCKERFILE = ROOT / "docker" / "dsh" / "Dockerfile"


class DshDockerTest(unittest.TestCase):
    def setUp(self):
        self.compose = COMPOSE.read_text(encoding="utf-8")

    def test_published_ports_bind_loopback_only(self):
        ports = re.findall(r'^\s*-\s*"([^"]*:3080)"\s*$', self.compose, re.M)
        self.assertTrue(ports, "dsh must publish port 3080")
        for port in ports:
            self.assertTrue(port.startswith("127.0.0.1:"), port)

    def test_container_is_unprivileged(self):
        self.assertNotIn("privileged: true", self.compose)
        self.assertIn("no-new-privileges:true", self.compose)
        self.assertRegex(self.compose, r"cap_drop:\s*\n\s*-\s*ALL")
        self.assertRegex(DOCKERFILE.read_text(encoding="utf-8"), r"(?m)^USER node$")

    def service_block(self, name):
        match = re.search(rf"(?ms)^  {name}:\n(.*?)(?=^  [a-z-]+:\n|^\S)", self.compose)
        self.assertIsNotNone(match, name)
        return match.group(1)

    def test_only_project_folders_are_mounted_by_default(self):
        mounts = re.findall(r"^\s*-\s*\$\{[A-Z_]+:-([^}]+)\}:(/\S+)\s*$", self.compose, re.M)
        # dsh mounts its home and workspace; the access gate (tunnel profile)
        # mounts the same home read-only to read DSH's cookie secret; the
        # multiuser profile's model-proxy writes and userd reads token usage.
        self.assertEqual(
            sorted(target for _, target in mounts),
            ["/data/dsh-home", "/data/dsh-home:ro", "/data/usage", "/usage:ro", "/workspace"],
        )
        for source, _ in mounts:
            self.assertTrue(source.startswith("./.local/docker/"), source)

    def test_only_userd_gets_the_docker_socket_and_only_in_multiuser(self):
        self.assertEqual(self.compose.count("docker.sock"), 2)  # host:container, one line
        userd = self.service_block("userd")
        self.assertIn("/var/run/docker.sock:/var/run/docker.sock", userd)
        self.assertIn('profiles: ["multiuser"]', userd)
        for other in ("dsh", "access-gate", "model-proxy", "ollama", "cloudflared"):
            self.assertNotIn("docker.sock", self.service_block(other), other)

    def test_entrypoint_never_binds_wildcard(self):
        text = ENTRYPOINT.read_text(encoding="utf-8")
        code = "\n".join(
            line for line in text.splitlines() if not line.lstrip().startswith("#")
        )
        self.assertNotIn("0.0.0.0", code)
        self.assertIn('--host "$bind_host"', text)
        subprocess.run(["sh", "-n", str(ENTRYPOINT)], check=True)

    def test_local_data_and_env_are_gitignored(self):
        ignored = (ROOT / ".gitignore").read_text(encoding="utf-8").splitlines()
        self.assertIn(".env", ignored)
        self.assertIn(".local/docker/", ignored)


if __name__ == "__main__":
    unittest.main()
