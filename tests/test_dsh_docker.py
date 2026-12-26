"""Static checks for the DSH docker compose setup (docs/dsh_specs/dsh-docker.md).

These run without Docker. The image build and container run are verified on
a Mac and recorded in the PR.
"""

import json
import os
import re
import shutil
import struct
import subprocess
import tempfile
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
        staging_indexer = self.service_block("session-indexer")
        self.assertIn('profiles: ["session-index"]', staging_indexer)
        pattern = r"^\s*-\s*\$\{[A-Z_]+:-([^}]+)\}:(/\S+)\s*$"
        self.assertEqual(
            sorted(target for _, target in re.findall(pattern, staging_indexer, re.M)),
            ["/homes:ro", "/run/secrets/owners:ro"],
        )
        compose = self.compose.replace(staging_indexer, "", 1)
        mounts = re.findall(pattern, compose, re.M)
        # dsh mounts its home and workspace; the access gate (multiuser profile)
        # mounts the same home read-only to read DSH's cookie secret; the
        # multiuser profile's model-proxy writes and userd reads token usage;
        # catalogd writes per-person choices into the catalog folder.
        self.assertEqual(
            sorted(target for _, target in mounts),
            ["/data/catalog", "/data/dsh-home", "/data/dsh-home:ro", "/data/usage", "/usage:ro", "/workspace"],
        )
        for source, _ in mounts:
            self.assertTrue(source.startswith("./.local/docker/"), source)

    def test_session_database_is_not_the_login_database(self):
        # docs/dsh_specs/dsh-login.md: agentos_auth and agentos_sessions live
        # on separate instances, with separate volumes and admin passwords.
        login = self.service_block("postgres")
        session = self.service_block("session-postgres")
        init = self.service_block("session-db-init")
        indexer = self.service_block("session-indexer")
        self.assertIn("POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:-}", login)
        self.assertNotIn("SESSION_POSTGRES_PASSWORD", login)
        self.assertIn('profiles: ["session-index"]', session)
        self.assertIn("POSTGRES_PASSWORD: ${SESSION_POSTGRES_PASSWORD:-}", session)
        self.assertIn("session-pg-data:/var/lib/postgresql/data", session)
        self.assertNotIn("- pg-data:/", session)
        self.assertNotIn("ports:", session)
        self.assertIn("PGHOST: session-postgres", init)
        self.assertIn("PGPASSWORD: ${SESSION_POSTGRES_PASSWORD:-}", init)
        self.assertNotIn("PGHOST: postgres", init)
        self.assertIn("PGHOST: session-postgres", indexer)
        self.assertNotIn("PGHOST: postgres", indexer)
        self.assertNotIn("SESSION_POSTGRES_PASSWORD", indexer)
        self.assertIn("  session-pg-data:", self.compose)
        self.assertIn("internal: true", self.compose)

    def test_only_userd_gets_the_docker_socket_and_only_in_multiuser(self):
        self.assertEqual(self.compose.count("docker.sock"), 2)  # host:container, one line
        userd = self.service_block("userd")
        self.assertIn("/var/run/docker.sock:/var/run/docker.sock", userd)
        self.assertIn('profiles: ["multiuser"]', userd)
        for other in ("dsh", "access-gate", "model-proxy", "ollama"):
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

    def test_account_menu_shows_our_user_not_deepseek_sign_in(self):
        # docs/dsh_specs/dsh-login.md: the gate's /m/api/me replaces DSH's
        # DeepSeek "Sign in" item in the account menu.
        patch = (PATCHES / "0005-agent-cloud-account.patch").read_text(encoding="utf-8")
        self.assertIn("+    const res = await fetch('/m/api/me'", patch)
        self.assertIn(
            "-          : [{ id: 'signin', label: t('signIn'), icon: <IconUserOutlineRegular size={14} /> }]),",
            patch,
        )
        self.assertNotIn("+          : [{ id: 'signin'", patch)
        # Only a same-origin path is used as the sign-out target.
        self.assertIn("body.sign_out.startsWith('/')", patch)

    def test_patch_applies_to_the_pinned_dsh(self):
        # Like the Dockerfile: every patch, in name order, on top of the ones
        # before it (0002 builds on 0001's files).
        dsh = ROOT / "vendor" / "dsh"
        if not (dsh / "packages").is_dir():
            self.skipTest("vendor/dsh submodule not checked out")
        patches = sorted(PATCHES.glob("*.patch"))
        touched = sorted({
            line.split(" b/", 1)[1]
            for patch in patches
            for line in patch.read_text(encoding="utf-8").splitlines()
            if line.startswith("diff --git a/")
        })
        existing = [path for path in touched if (dsh / path).is_file()]
        with tempfile.TemporaryDirectory() as tmp:
            for path in existing:
                (Path(tmp) / path).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(dsh / path, Path(tmp) / path)
            subprocess.run(["git", "init", "-q"], cwd=tmp, check=True)
            for patch in patches:
                result = subprocess.run(
                    ["git", "apply", str(patch)], cwd=tmp, capture_output=True, text=True
                )
                self.assertEqual(result.returncode, 0, f"{patch.name}: {result.stderr}")

    def test_catalog_patch_adds_the_sidebar_entry_and_renames_plugins(self):
        # docs/dsh_specs/dsh-workspaces-specialists.md (Catalog in the sidebar).
        patch = (PATCHES / "0002-agent-cloud-catalog.patch").read_text(encoding="utf-8")
        self.assertIn("+export const CATALOG_URL = '/m/catalog?embed=1'", patch)
        self.assertIn("+export const CATALOG_LABEL = 'Skills, MCP & plugins'", patch)
        self.assertIn("name: 'sidebar.panellist'", patch)
        self.assertIn("+  panel: 'Harness plugins',", patch)
        self.assertIn("-  panel: 'Plugins',", patch)

    def test_menu_patch_adds_the_agent_cloud_sidebar_entry(self):
        # docs/dsh_specs/dsh-workspaces-specialists.md (Management UI, W1).
        patch = (PATCHES / "0003-agent-cloud-menu.patch").read_text(encoding="utf-8")
        self.assertIn("+export const MENU_URL = '/m/?embed=1'", patch)
        self.assertIn("+export const MENU_LABEL = 'Agent Cloud'", patch)
        self.assertIn("name: 'sidebar.panellist'", patch)

    def test_w4_patch_filters_presets_and_shows_workspace_icons(self):
        # docs/dsh_specs/dsh-workspaces-specialists.md (W4).
        patch = (PATCHES / "0004-agent-cloud-w4.patch").read_text(encoding="utf-8")
        self.assertIn("presetVisibleInWorkspace", patch)
        self.assertIn("/agent-os/workspaces", patch)
        self.assertIn("/agent-os/workspace-icon", patch)
        self.assertIn("workspace-icons.mjs", patch)

    def test_new_folder_dialog_stays_in_the_saved_workspace(self):
        # docs/dsh_specs/dsh-per-user.md (Where workspaces live).
        patch = (PATCHES / "0006-agent-cloud-workspace-root.patch").read_text(encoding="utf-8")
        self.assertIn("+    const home = this.root ?? homedir()", patch)
        self.assertIn("process.env.DSH_DIRECTORY_PICKER_ROOT", patch)
        self.assertIn(
            "    DSH_DIRECTORY_PICKER_ROOT=/workspace \\\n",
            DOCKERFILE.read_text(encoding="utf-8"),
        )
        # The folder the dialog is held to must be the one userd mounts.
        userd = (ROOT / "docker" / "platform" / "userd.mjs").read_text(encoding="utf-8")
        self.assertIn("'workspace')}:/workspace`", userd)

    def test_dockerfile_patches_before_build_and_sets_the_title(self):
        text = DOCKERFILE.read_text(encoding="utf-8")
        apply = text.index("git apply")
        build = text.index("pnpm run build")
        self.assertLess(apply, build)
        self.assertIn('ARG DSH_CLIENT_TITLE="Agent Cloud"', text)
        self.assertIn('DSH_CLIENT_TITLE="${DSH_CLIENT_TITLE}"', text[:build])


DISCOVER_PATCH = ROOT / "docker" / "platform" / "discover.patch.yml"
CATALOG_INDEX = "http://catalogd:8075/index.json"


class DshDiscoverOverlayTest(unittest.TestCase):
    """W5 Discover overlay (docs/dsh_specs/dsh-workspaces-specialists.md)."""

    def test_overlay_locks_the_catalog_index_and_clears_fallback_registries(self):
        text = DISCOVER_PATCH.read_text(encoding="utf-8")
        self.assertIn("id: plugin-market", text)
        self.assertIn("name: '@deepseek-ai/dsh-plugin-market'", text)
        self.assertIn("id: ui-plugin-market", text)
        self.assertIn(f"- {CATALOG_INDEX}", text)
        self.assertEqual(text.count(CATALOG_INDEX), 1)
        self.assertIn("fallbackRegistries: []", text)
        self.assertNotIn("npmmirror", text)
        self.assertIn("- jsdelivr", text)
        self.assertIn("- unpkg", text)
        self.assertNotIn("https://", text)

    def test_entrypoint_applies_the_overlay_when_the_catalog_is_mounted(self):
        text = ENTRYPOINT.read_text(encoding="utf-8")
        self.assertIn("discover.patch.yml", text)
        self.assertIn("DSH_CATALOG_PATCH", text)
        self.assertIn('${discover_patch:+--patch "$discover_patch"}', text)
        self.assertLess(
            text.index('${catalog_plugin_patch:+--patch "$catalog_plugin_patch"}'),
            text.index('${discover_patch:+--patch "$discover_patch"}'),
        )

    def test_image_copies_the_discover_overlay(self):
        text = DOCKERFILE.read_text(encoding="utf-8")
        self.assertIn(
            "COPY --chmod=0644 docker/platform/discover.patch.yml /usr/local/lib/platform/discover.patch.yml",
            text,
        )
        self.assertIn("docker/platform/workspaces.mjs", text)
        self.assertIn("docker/platform/specialists.mjs", text)
        self.assertIn("docker/platform/delegation.mjs", text)
        self.assertIn("docker/platform/workspace-icons.mjs", text)
        self.assertIn("docker/platform/agent-os-memory.mjs", text)
        self.assertIn("docker/platform/memory.mcp.json", text)
        self.assertIn("/usr/local/bin/agent-os-memory", text)


    def test_entrypoint_removes_stale_locks_in_dsh_home(self):
        import os
        import subprocess
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            home.mkdir()
            (home / ".credentials.yaml").write_text("x: 1\n")
            (home / ".credentials.yaml.lock").write_text("7\n")
            (home / "state.json.lock").write_text("7\n")
            sub = home / "sessions"
            sub.mkdir()
            (sub / "keep.lock").write_text("7\n")
            bin_dir = Path(tmp) / "bin"
            bin_dir.mkdir()
            for name, body in (("hostname", "echo 10.0.0.2"), ("node", "exit 0")):
                script = bin_dir / name
                script.write_text(f"#!/bin/sh\n{body}\n")
                script.chmod(0o755)
            env = {
                "PATH": f"{bin_dir}:{os.environ['PATH']}",
                "DSH_HOME": str(home),
                "DSH_PORT": "3080",
            }
            out = subprocess.run(
                ["sh", str(ENTRYPOINT)], env=env, capture_output=True, text=True, check=True
            )
            self.assertFalse((home / ".credentials.yaml.lock").exists())
            self.assertFalse((home / "state.json.lock").exists())
            self.assertTrue((home / ".credentials.yaml").exists())
            self.assertTrue((sub / "keep.lock").exists())
            self.assertIn("removed stale lock .credentials.yaml.lock", out.stderr)


def dockerfile_stage(name):
    """One build stage of docker/dsh/Dockerfile, from its FROM line to the next."""
    text = DOCKERFILE.read_text(encoding="utf-8")
    match = re.search(rf"(?ms)^FROM \S+ AS {name}\n.*?(?=^FROM |\Z)", text)
    assert match, name
    return match.group(0)


class DshCodingWorkspaceCw1Test(unittest.TestCase):
    """Coding workspaces, slice CW1 (docs/dsh_specs/dsh-coding-workspace.md)."""

    def setUp(self):
        self.compose = COMPOSE.read_text(encoding="utf-8")
        self.dockerfile = DOCKERFILE.read_text(encoding="utf-8")
        self.entrypoint = ENTRYPOINT.read_text(encoding="utf-8")
        self.dev = dockerfile_stage("tools")

    def service_block(self, name):
        match = re.search(rf"(?ms)^  {name}:\n(.*?)(?=^  [a-z-]+:\n|^\S)", self.compose)
        self.assertIsNotNone(match, name)
        return match.group(1)

    def test_image_ships_the_coding_patch_module(self):
        self.assertIn("docker/platform/coding.mjs", self.dockerfile)
        self.assertIn("docker/platform/coding-presets.mjs", self.dockerfile)
        self.assertIn("docker/platform/coding-guard.mjs", self.dockerfile)

    def test_entrypoint_passes_the_coding_patch_last_when_present(self):
        text = self.entrypoint
        self.assertIn("agent-os-coding.patch.yml", text)
        self.assertIn('coding_patch="${DSH_HOME}/agent-os-coding.patch.yml"', text)
        self.assertIn('${coding_patch:+--patch "$coding_patch"}', text)
        # After the specialists patch, before the bind flags.
        self.assertLess(
            text.index('${specialists_patch:+--patch "$specialists_patch"}'),
            text.index('${coding_patch:+--patch "$coding_patch"}'),
        )
        self.assertLess(
            text.index('${coding_patch:+--patch "$coding_patch"}'),
            text.index('--host "$bind_host"'),
        )
        subprocess.run(["sh", "-n", str(ENTRYPOINT)], check=True)

    def test_entrypoint_passes_no_coding_patch_for_a_general_person(self):
        # AC-6: without the file, the variable stays empty and the flag is
        # dropped; the row is never handed to DSH for a general-only person.
        import os

        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            home.mkdir()
            bin_dir = Path(tmp) / "bin"
            bin_dir.mkdir()
            args_log = Path(tmp) / "node-args"
            for name, body in (
                ("hostname", "echo 10.0.0.2"),
                ("node", f'for a in "$@"; do echo "$a"; done >> "{args_log}"'),
            ):
                script = bin_dir / name
                script.write_text(f"#!/bin/sh\n{body}\n")
                script.chmod(0o755)
            env = {
                "PATH": f"{bin_dir}:{os.environ['PATH']}",
                "DSH_HOME": str(home),
                "DSH_PORT": "3080",
                "DSH_BIND_HOST": "10.0.0.2",
                "DSH_CATALOG_PATCH": "",
                "DSH_BUNDLED_SKILL_DIR": "",
            }
            out = subprocess.run(
                ["sh", str(ENTRYPOINT)], env=env, capture_output=True, text=True, check=True
            )
            args = args_log.read_text(encoding="utf-8").splitlines()
            self.assertNotIn("agent-os-coding.patch.yml", "\n".join(args))
            self.assertNotIn("coding bundles patch", out.stderr)
            # With the patch file present, it is the last --patch argument.
            args_log.unlink()
            (home / "agent-os-coding.patch.yml").write_text("- insert: []\n", encoding="utf-8")
            out = subprocess.run(
                ["sh", str(ENTRYPOINT)], env=env, capture_output=True, text=True, check=True
            )
            args = args_log.read_text(encoding="utf-8").splitlines()
            patches = [args[i + 1] for i, a in enumerate(args[:-1]) if a == "--patch"]
            self.assertTrue(patches and patches[-1].endswith("agent-os-coding.patch.yml"), patches)
            self.assertIn("coding bundles patch", out.stderr)
            self.assertLess(args.index("--patch"), args.index("--host"))
            # It comes after the specialists patch when that one exists too.
            args_log.unlink()
            (home / "agent-os-specialists.patch.yml").write_text("- insert: []\n", encoding="utf-8")
            subprocess.run(["sh", str(ENTRYPOINT)], env=env, capture_output=True, text=True, check=True)
            args = args_log.read_text(encoding="utf-8").splitlines()
            patches = [args[i + 1] for i, a in enumerate(args[:-1]) if a == "--patch"]
            self.assertEqual([p.rsplit("agent-os-", 1)[1] for p in patches],
                             ["specialists.patch.yml", "coding.patch.yml"])
            # CW4a: the GitHub layer, when present, is the very last one.
            args_log.unlink()
            (home / "agent-os-github.patch.yml").write_text("- id: github-app\n  disabled: true\n", encoding="utf-8")
            out = subprocess.run(["sh", str(ENTRYPOINT)], env=env, capture_output=True, text=True, check=True)
            args = args_log.read_text(encoding="utf-8").splitlines()
            patches = [args[i + 1] for i, a in enumerate(args[:-1]) if a == "--patch"]
            self.assertEqual([p.rsplit("agent-os-", 1)[1] for p in patches],
                             ["specialists.patch.yml", "coding.patch.yml", "github.patch.yml"])
            self.assertIn("github app patch", out.stderr)

    def test_dsh_dev_image_has_the_toolchains_and_language_servers(self):
        text = self.dev
        for package in ("git", "gh", "ripgrep", "python3", "build-essential", "cmake", "ninja-build", "gdb", "clangd"):
            self.assertRegex(text, rf"apt-get install[^\n]*\\?\n?(?:[^\n]*\n)*?[^\n]*\b{package}\b", package)
        self.assertIn("uv", text)
        self.assertIn("typescript-language-server", text)
        self.assertIn("pyright", text)
        self.assertIn("rust-analyzer", text)
        # The build fails when a tool the coding bundles start is missing.
        tools = (
            "git", "gh", "typescript-language-server", "pyright-langserver", "rust-analyzer",
            "clangd", "cargo", "rustc", "cmake", "ninja", "gdb", "uv",
        )
        for tool in tools:
            self.assertIn(tool, text, tool)
        self.assertIn('command -v "$bin"', text)
        # Installed as root; the image itself runs as node.
        self.assertNotRegex(text, r"(?m)^USER ")
        self.assertRegex(dockerfile_stage("dev-image"), r"(?m)^USER node$")

    def test_toolchains_do_not_depend_on_dsh_or_platform_files(self):
        # Otherwise every deploy reruns apt-get, pip, npm and rustup.
        self.assertTrue(self.dev.startswith("FROM base AS tools\n"))
        base = dockerfile_stage("base")
        self.assertNotRegex(base, r"(?m)^(COPY|ADD) ")
        copied = re.findall(r"(?m)^COPY (?:--\S+ )*(\S+) ", self.dev)
        self.assertEqual(copied, ["docker/dsh/check-lsp.mjs", "docker/dsh/gh-wrapper.sh",
                                  "docker/dsh/github.gitconfig"])
        # Files are copied after the installs, so changing one keeps them.
        self.assertLess(self.dev.index("rustup component add"), self.dev.index("\nCOPY "))
        # Every package install sits in one of these two cached stages.
        installs = self.dockerfile.count("apt-get update")
        self.assertEqual(installs, base.count("apt-get update") + self.dev.count("apt-get update"))
        # The refresh value comes before the first install.
        self.assertLess(base.index("ARG BASE_REFRESH="), base.index("apt-get update"))

    def test_both_images_end_with_the_same_files(self):
        self.assertTrue(dockerfile_stage("slim-image").startswith("FROM build AS"))
        dev = dockerfile_stage("dev-image")
        self.assertTrue(dev.startswith("FROM tools AS"))
        self.assertIn("--from=build /opt/dsh/ /opt/dsh/", dev)
        shared = self.dockerfile[self.dockerfile.index("FROM ${DSH_VARIANT}-image"):]
        self.assertIn("docker/platform/userd.mjs", shared)
        self.assertRegex(shared, r"(?m)^WORKDIR /workspace$")
        self.assertIn('ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/dsh-entrypoint"]', shared)
        self.assertRegex(self.dockerfile, r"(?m)^ARG DSH_VARIANT=slim$")

    def test_dsh_dev_build_starts_pyright_instead_of_asking_for_help(self):
        # `pyright-langserver --help` exits 1, which broke every staging deploy.
        self.assertNotRegex(self.dev, r"(?m)^RUN .*pyright-langserver --(help|version)")
        self.assertIn("RUN node /usr/local/lib/check-lsp.mjs pyright-langserver --stdio", self.dev)

    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_check_lsp_passes_only_when_the_server_answers_initialize(self):
        log = '{"jsonrpc":"2.0","method":"window/logMessage","params":{}}'
        answer = '{"jsonrpc":"2.0","id":1,"result":{"capabilities":{}}}'
        error = '{"jsonrpc":"2.0","id":1,"error":{"code":1,"message":"no"}}'

        def server(*messages: str) -> str:
            framed = "".join(f"Content-Length: {len(m)}\r\n\r\n{m}" for m in messages)
            return f"process.stdin.once('data', () => process.stdout.write({json.dumps(framed)}))"

        cases = {
            "answers after a log message": (server(log, answer), 0, ""),
            "answers with an error": (server(error), 1, "initialize failed"),
            "exits early": ("process.exit(0)", 1, "exited before answering"),
            "is not a language server": ("console.log('hi\\r\\n\\r\\n')", 1, "not an LSP message"),
            "never answers": ("setInterval(() => {}, 1000)", 1, "no answer in 1500 ms"),
        }
        for name, (script, code, message) in cases.items():
            # Only the silent server should reach the short timeout.
            timeout = "1500" if name == "never answers" else "30000"
            with self.subTest(name):
                out = subprocess.run(
                    ["node", str(ROOT / "docker" / "dsh" / "check-lsp.mjs"), "node", "-e", script],
                    env={**os.environ, "CHECK_LSP_TIMEOUT_MS": timeout},
                    capture_output=True, text=True, timeout=60,
                )
                self.assertEqual(out.returncode, code, out.stderr)
                self.assertIn(message, out.stderr)

    def test_compose_builds_dsh_dev_and_points_userd_at_it(self):
        dev = self.service_block("dsh-dev")
        self.assertIn("image: ${STACK:-agent-os}-dsh-dev:local", dev)
        self.assertIn('profiles: ["multiuser"]', dev)
        self.assertIn("dockerfile: docker/dsh/Dockerfile\n", dev)
        self.assertIn("DSH_VARIANT: dev", dev)
        # Built from this checkout, not from the image an earlier deploy left.
        self.assertNotIn("-dsh:local", dev)
        self.assertIn("BASE_REFRESH: ${DSH_BASE_REFRESH:-}", self.service_block("dsh"))
        self.assertIn("<<: *dsh-build-args", dev)
        # Not a service of its own: no ports, no mounts, no docker socket.
        for forbidden in ("ports:", "volumes:", "docker.sock", "healthcheck:"):
            self.assertNotIn(forbidden, dev, forbidden)
        userd = self.service_block("userd")
        self.assertIn("USERD_IMAGE_DEV: ${STACK:-agent-os}-dsh-dev:local", userd)
        self.assertIn("USERD_IMAGE: ${STACK:-agent-os}-dsh:local", userd)
        # The slim image stays the default for general workspaces.
        self.assertEqual(
            self.service_block("dsh").split("image:")[1].splitlines()[0].strip(),
            "${STACK:-agent-os}-dsh:local",
        )

    def test_deploy_restarts_coding_containers_when_dsh_dev_changed(self):
        text = (ROOT / "scripts" / "platform" / "deploy.sh").read_text(encoding="utf-8")
        multiuser = text[text.index("if has_profile multiuser; then"):]
        # One call for the stack: it judges each container by the image it was
        # started from (the script's own defaults are <stack>-dsh:local and
        # <stack>-dsh-dev:local), so deploy no longer inspects the dev image
        # itself or makes a second pass for it (CI3).
        self.assertEqual(
            multiuser.count('bash "$dir/scripts/platform/restart-stale-user-dsh.sh" "$(stack_name)"'), 1
        )
        self.assertNotIn('restart-stale-user-dsh.sh" "$(stack_name)-dsh-dev:local"', multiuser)
        self.assertNotIn('docker image inspect "$(stack_name)-dsh-dev:local"', multiuser)


class DshCodingWorkspaceCw4Test(unittest.TestCase):
    """Coding workspaces, slice CW4 (docs/dsh_specs/dsh-coding-workspace.md)."""

    def setUp(self):
        self.dockerfile = DOCKERFILE.read_text(encoding="utf-8")
        self.entrypoint = ENTRYPOINT.read_text(encoding="utf-8")
        self.dev = dockerfile_stage("tools")
        self.wrapper = (ROOT / "docker" / "dsh" / "gh-wrapper.sh").read_text(encoding="utf-8")
        self.gitconfig = (ROOT / "docker" / "dsh" / "github.gitconfig").read_text(encoding="utf-8")

    def test_image_ships_the_github_app_loader(self):
        self.assertIn("docker/platform/dsh-github-app.mjs", self.dockerfile)
        self.assertIn("docker/platform/coding.mjs", self.dockerfile)
        self.assertIn("docker/platform/coding-presets.mjs", self.dockerfile)
        self.assertIn("docker/platform/coding-guard.mjs", self.dockerfile)

    def test_entrypoint_prepares_the_github_app_plugin(self):
        text = self.entrypoint
        self.assertIn("dsh-github-app.mjs prepare", text)
        self.assertIn("GitHub actions fail closed", text)
        self.assertLess(
            text.index("agent-os-coding.patch.yml"),
            text.index("dsh-github-app.mjs prepare"),
        )
        subprocess.run(["sh", "-n", str(ENTRYPOINT)], check=True)

    def test_dsh_dev_wraps_gh_and_sets_the_credential_helper(self):
        text = self.dev
        self.assertIn("COPY --chmod=0755 docker/dsh/gh-wrapper.sh /usr/local/bin/gh", text)
        self.assertIn("COPY --chmod=0644 docker/dsh/github.gitconfig /etc/gitconfig", text)
        self.assertIn("DSH_GITHUB_APP_REAL_GH=/usr/bin/gh", text)
        self.assertIn("/usr/bin/gh --version", text)
        self.assertLess(text.index("/usr/bin/gh --version"), text.index("/usr/local/bin/gh"))
        self.assertIn("github-app", self.wrapper)
        self.assertIn("DSH_GITHUB_APP_REAL_GH", self.wrapper)
        self.assertIn("connect GitHub on the DSH Plugins page", self.wrapper)
        self.assertIn("dsh-github-app", self.gitconfig)
        self.assertIn("credential", self.gitconfig)
        self.assertNotIn("ghp_", self.wrapper)
        self.assertNotIn("ghp_", self.gitconfig)
        subprocess.run(["sh", "-n", str(ROOT / "docker" / "dsh" / "gh-wrapper.sh")], check=True)

    def test_gh_wrapper_fails_closed_when_the_plugin_is_missing(self):
        import os

        with tempfile.TemporaryDirectory() as tmp:
            env = {
                "PATH": os.environ["PATH"],
                "DSH_GITHUB_APP_PLUGIN": str(Path(tmp) / "missing-plugin"),
            }
            out = subprocess.run(
                ["sh", str(ROOT / "docker" / "dsh" / "gh-wrapper.sh"), "pr", "list"],
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(out.returncode, 0)
            self.assertIn("not connected", out.stderr)
            self.assertIn("Plugins page", out.stderr)
            self.assertEqual(out.stdout, "")

    def test_llm_agents_pin_includes_the_github_app_plugin(self):
        plugin = ROOT / "llm-agents" / "catalog" / "harness-plugins" / "github-app" / "package.json"
        if not plugin.is_file():
            self.skipTest("llm-agents submodule not checked out")
        manifest = json.loads(plugin.read_text(encoding="utf-8"))
        self.assertEqual(manifest["name"], "@jolearningusa/dsh-github-app")
        index = json.loads((ROOT / "llm-agents" / "catalog" / "index.json").read_text(encoding="utf-8"))
        names = [row.get("name") for row in index.get("plugins", index.get("entries", []))]
        if not names:
            # The catalog index lists harness plugins under a plugins array of objects.
            blob = json.dumps(index)
            self.assertIn("@jolearningusa/dsh-github-app", blob)
            self.assertIn("f1656fda634efd682088c93f0fed37f9ce3f3ce7", blob)
        else:
            self.assertIn("@jolearningusa/dsh-github-app", names)
class DshByocContractTest(unittest.TestCase):
    """The DSH images carry the BYOC custom-image contract (dsh-byoc.md)."""

    def setUp(self):
        self.dockerfile = DOCKERFILE.read_text(encoding="utf-8")
        self.compose = COMPOSE.read_text(encoding="utf-8")
        self.shared = self.dockerfile[self.dockerfile.index("FROM ${DSH_VARIANT}-image"):]

    def test_image_labels_the_contract_and_title(self):
        self.assertRegex(self.dockerfile, r"(?m)^ARG DSH_CONTRACT_VERSION=1$")
        self.assertRegex(self.dockerfile, r"(?m)^ARG DSH_VERSION=\S+$")
        self.assertRegex(self.dockerfile, r'(?m)^ARG DSH_IMAGE_TITLE="Agent OS DSH"$')
        self.assertIn('org.opencontainers.image.title="${DSH_IMAGE_TITLE}"', self.shared)
        self.assertIn('io.agent-os.dsh.contract-version="${DSH_CONTRACT_VERSION}"', self.shared)
        self.assertIn('io.agent-os.dsh.version="${DSH_VERSION}"', self.shared)

    def test_build_fails_when_the_version_label_drifts(self):
        self.assertIn("require('/opt/dsh/package.json').version", self.shared)
        self.assertIn('= "${DSH_VERSION}"', self.shared)

    def test_contract_args_sit_in_the_final_variant_stage_not_the_base(self):
        # DR8: ARGs declared before a RUN are part of its cache key. Declared
        # in `base`, DSH_IMAGE_TITLE (different for dsh and dsh-dev) and
        # DSH_VERSION (bumped each DSH update) would split the shared install
        # and DSH build layers. They belong next to the LABEL in the final stage.
        final = self.dockerfile.index("FROM ${DSH_VARIANT}-image")
        base = self.dockerfile[self.dockerfile.index("FROM ${NODE_IMAGE} AS base"):final]
        for name in ("DSH_CONTRACT_VERSION", "DSH_VERSION", "DSH_IMAGE_TITLE"):
            pattern = rf"(?m)^ARG {name}="
            self.assertNotRegex(base, pattern, f"{name} must not be declared in the base stage")
            self.assertRegex(self.shared, pattern, f"{name} must be declared in the final stage")
        self.assertLess(
            self.shared.index("ARG DSH_VERSION="),
            self.shared.index("LABEL org.opencontainers.image.title"),
            "the ARGs must precede the contract LABEL that uses them",
        )

    def test_userd_reads_the_minimum_contract_version(self):
        userd = re.search(r"(?ms)^  userd:\n(.*?)(?=^  [a-z-]+:\n|^\S)", self.compose).group(1)
        self.assertIn("BYOC_MIN_CONTRACT_VERSION: ${BYOC_MIN_CONTRACT_VERSION:-1}", userd)

    def test_both_variants_keep_the_contract_and_the_dev_one_renames_itself(self):
        # One Dockerfile, two images: the labels sit after the variant FROM, so
        # both the slim and the coding image get the same contract labels.
        self.assertIn('LABEL org.opencontainers.image.title="${DSH_IMAGE_TITLE}"', self.shared)
        self.assertNotIn("io.agent-os.dsh.contract-version", self.dockerfile[:self.dockerfile.index("FROM ${DSH_VARIANT}-image")])
        dsh_dev = re.search(r"(?ms)^  dsh-dev:\n(.*?)(?=^  [a-z-]+:\n|^\S)", self.compose).group(1)
        self.assertIn("DSH_VARIANT: dev", dsh_dev)
        self.assertIn("DSH_IMAGE_TITLE: Agent OS DSH (coding)", dsh_dev)


class DshCodingWorkspaceCw2Test(unittest.TestCase):
    """CW2: repo editing without cloning (docs/dsh_specs/dsh-coding-workspace.md).

    CW4 clones with the person's GitHub grant. Until then the manifest and
    the root AGENTS.md are the only side effects of adding a repository.
    """

    def setUp(self):
        self.workspaces = (ROOT / "docker/platform/workspaces.mjs").read_text(encoding="utf-8")
        self.userd = (ROOT / "docker/platform/userd.mjs").read_text(encoding="utf-8")
        self.gate = (ROOT / "docker/access-gate/gate.mjs").read_text(encoding="utf-8")

    def test_repo_route_is_fail_closed_and_does_not_clone(self):
        self.assertIn("url.pathname === '/workspaces/repo'", self.userd)
        self.assertIn("clone: 'pending'", self.workspaces)
        self.assertIn("CW4 clones", self.workspaces)
        for text in (self.workspaces, self.userd, self.gate):
            self.assertNotIn("git clone", text)
            self.assertNotIn("child_process", text)

    def test_gate_renders_both_coding_forms(self):
        for needle in (
            'value="create-coding"', 'value="repo-add"', 'value="repo-remove"',
            "parseRepoLines", "WORKSPACE_NOTICES", "Connect GitHub on the DSH Plugins page",
        ):
            self.assertIn(needle, self.gate)

    def test_workspaces_module_detects_toolchains_and_writes_agents_md(self):
        for name in (
            "detectToolchains", "detectWorkspaceToolchains", "agentsMd",
            "writeAgentsMd", "addWorkspaceRepo",
        ):
            self.assertIn(name, self.workspaces)
        for marker in ("package.json", "pyproject.toml", "Cargo.toml", "CMakeLists.txt"):
            self.assertIn(marker, self.workspaces)


class DshCodingWorkspaceCw3Test(unittest.TestCase):
    """CW3: coding specialists and the guard permission table.

    The Cordis guard bundle itself lives in the catalog; this slice owns the
    presets, the table and the decision function, all testable offline.
    """

    def setUp(self):
        self.workspaces = (ROOT / "docker/platform/workspaces.mjs").read_text(encoding="utf-8")
        self.userd = (ROOT / "docker/platform/userd.mjs").read_text(encoding="utf-8")
        self.coding = (ROOT / "docker/platform/coding.mjs").read_text(encoding="utf-8")
        self.presets = (ROOT / "docker/platform/coding-presets.mjs").read_text(encoding="utf-8")
        self.guard = (ROOT / "docker/platform/coding-guard.mjs").read_text(encoding="utf-8")
        self.fetch = (ROOT / "scripts/platform/fetch-catalog.sh").read_text(encoding="utf-8")

    def test_three_catalog_specialists_are_shipped(self):
        for name in ("coder", "planner", "reviewer"):
            text = (ROOT / f"docker/catalog/specialists/specialist.{name}.yaml").read_text(encoding="utf-8")
            self.assertIn(f"name: {name}", text)
            self.assertIn("version: 1", text)
            self.assertIn("persona: |", text)
        self.assertIn("CODING_DEFAULT_SPECIALIST = 'coder'", self.presets)
        self.assertIn("codingSpecialistItems", self.presets)
        self.assertIn("codingSpecialists()", self.workspaces)
        self.assertIn("isPlatformCodingSpecialists", self.workspaces)

    def test_fetch_catalog_installs_the_starters(self):
        self.assertIn("docker/catalog/specialists", self.fetch)
        self.assertIn('$dir/specialists', self.fetch)
        self.assertIn("coding specialist", self.fetch)

    def test_guard_permission_table_and_decision_are_present(self):
        for needle in (
            "GUARD_PERMISSIONS", "TOOL_PERMISSIONS", "WEBFETCH_ALLOW_HOSTS",
            "guardDecision", "guardRow", "permissionFor", "workspaceRelative",
            ".agent-os/plans/", "git push --force", "rm -rf /",
            "external_directory", "sandboxd",
        ):
            self.assertIn(needle, self.guard)
        self.assertIn("guardRow(", self.coding)
        self.assertIn("guardPlugin", self.coding)
        self.assertIn("DSH_GUARD_PLUGIN", self.userd)
        self.assertIn("guardPlugin: cfg.guardPlugin", self.userd)

    def test_image_copies_every_imported_platform_module(self):
        dockerfile = DOCKERFILE.read_text(encoding="utf-8")
        copied = set(re.findall(r"docker/platform/([A-Za-z0-9._-]+\.mjs)", dockerfile))
        missing = []
        for name in sorted(copied):
            text = (ROOT / "docker/platform" / name).read_text(encoding="utf-8")
            for imported in re.findall(r"from '\./([^']+\.mjs)'", text):
                if imported not in copied:
                    missing.append(f"{name} imports {imported}")
        self.assertEqual(missing, [])

    def test_cw3_stays_offline_and_fail_closed(self):
        for text in (self.guard, self.presets, self.coding, self.workspaces, self.userd):
            self.assertNotIn("git clone", text)
            self.assertNotIn("child_process", text)
        self.assertIn("if (guardPlugin) insert.push(guardRow(guardPlugin))", self.coding)
