"""Static checks for the DSH docker compose setup (docs/dsh_specs/dsh-docker.md).

These run without Docker. The image build and container run are verified on
a Mac and recorded in the PR.
"""

import json
import re
import struct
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
        # multiuser profile's model-proxy writes and userd reads token usage;
        # catalogd writes per-person choices into the catalog folder.
        self.assertEqual(
            sorted(target for _, target in mounts),
            ["/data/catalog", "/data/dsh-home", "/data/dsh-home:ro", "/data/usage", "/usage:ro", "/workspace"],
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


BRAND = ROOT / "docker" / "dsh" / "brand"
DSH_PUBLIC = ROOT / "vendor" / "dsh" / "apps" / "web" / "public"
# File name -> square edge in px (None for SVG), as DSH's index.html and
# manifest.webmanifest reference them.
BRAND_ICONS = {
    "favicon.svg": None,
    "favicon-dark.svg": None,
    "apple-touch-icon.png": 180,
    "icon-192.png": 192,
    "icon-512.png": 512,
    "icon-maskable-512.png": 512,
}


class DshBrandIconsTest(unittest.TestCase):
    """docker/dsh/brand replaces DSH's browser icons (docs/dsh_specs/dsh-docker.md)."""

    def test_brand_icons_have_dsh_names_and_sizes(self):
        shipped = {p.name for p in BRAND.iterdir() if p.suffix in (".svg", ".png")}
        self.assertEqual(shipped, set(BRAND_ICONS))
        for name, edge in BRAND_ICONS.items():
            data = (BRAND / name).read_bytes()
            if edge is None:
                self.assertIn(b"<svg", data[:200], name)
                continue
            self.assertEqual(data[:8], b"\x89PNG\r\n\x1a\n", name)
            width, height = struct.unpack(">II", data[16:24])
            self.assertEqual((width, height), (edge, edge), name)

    def test_brand_icons_cover_every_dsh_icon(self):
        if not DSH_PUBLIC.is_dir():
            self.skipTest("vendor/dsh submodule not checked out")
        dsh_icons = {
            p.name for p in DSH_PUBLIC.iterdir() if p.suffix in (".svg", ".png")
        }
        self.assertEqual(dsh_icons, set(BRAND_ICONS))

    def test_dockerfile_lays_icons_over_the_built_web_app(self):
        text = DOCKERFILE.read_text(encoding="utf-8")
        build = text.index("pnpm run build")
        copy = text.index("COPY --chown=node:node --chmod=0644 docker/dsh/brand/")
        self.assertLess(build, copy, "icons must be copied after the DSH build")
        self.assertIn("/opt/dsh/apps/web/dist/", text[copy:].splitlines()[0])


PATCHES = ROOT / "docker" / "dsh" / "patches"


class DshAgentCloudBrandTest(unittest.TestCase):
    """Agent Cloud name and in-app logo (docs/dsh_specs/dsh-docker.md)."""

    def test_manifest_names_agent_cloud(self):
        manifest = json.loads((BRAND / "manifest.webmanifest").read_text(encoding="utf-8"))
        self.assertEqual(manifest["name"], "Agent Cloud")
        self.assertEqual(
            {icon["src"] for icon in manifest["icons"]},
            {"icon-192.png", "icon-512.png", "icon-maskable-512.png"},
        )

    def test_patch_fills_the_three_brand_slots(self):
        patch = (PATCHES / "0001-agent-cloud-brand.patch").read_text(encoding="utf-8")
        for slot in ("sidebar.brand.mark", "sidebar.brand.name", "conversation.hero.brand.mark"):
            self.assertIn(f"ctx.slots.register({{ name: '{slot}' }}", patch)
        self.assertIn("'Agent Cloud'", patch)
        # Registers in every profile: the official-only gate is removed.
        self.assertIn("-  if (process.env.DSH_CLIENT_BUILD_PROFILE !== 'official') return", patch)

    def test_patch_applies_to_the_pinned_dsh(self):
        if not (ROOT / "vendor" / "dsh" / "packages").is_dir():
            self.skipTest("vendor/dsh submodule not checked out")
        for patch in sorted(PATCHES.glob("*.patch")):
            subprocess.run(
                ["git", "apply", "--check", str(patch)],
                cwd=ROOT / "vendor" / "dsh", check=True, capture_output=True,
            )

    def test_dockerfile_patches_before_build_and_sets_the_title(self):
        text = DOCKERFILE.read_text(encoding="utf-8")
        apply = text.index("git apply")
        build = text.index("pnpm run build")
        self.assertLess(apply, build)
        self.assertIn('ARG DSH_CLIENT_TITLE="Agent Cloud"', text)
        self.assertIn('DSH_CLIENT_TITLE="${DSH_CLIENT_TITLE}"', text[:build])


if __name__ == "__main__":
    unittest.main()
