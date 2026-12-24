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

    def test_multiuser_writes_secrets_without_printing_them(self):
        out = subprocess.run(
            ["bash", str(SCRIPT), "--help"], check=True, capture_output=True, text=True
        ).stdout
        self.assertIn("--multiuser", out)
        set_env = self.text[self.text.index("set_env() {"):self.text.index("enable_multiuser() {")]
        self.assertIn('echo "set $1"', set_env)  # the key name only
        self.assertNotIn('echo "$2"', set_env)
        self.assertIn("openssl rand -hex 32", self.text)

    def run_base_refresh(self, tmp, flag, image_present=True):
        """Run the script's base-image block against a fake docker."""
        block = self.text[self.text.index('base_image="$('):self.text.index('say "build and start')]
        (tmp / "docker/dsh").mkdir(parents=True, exist_ok=True)
        (tmp / "docker/dsh/Dockerfile").write_text("ARG NODE_IMAGE=node:1\n", encoding="utf-8")
        calls = tmp / "calls"
        calls.write_text("", encoding="utf-8")
        script = (
            "set -euo pipefail\nsay() { :; }\n"
            f'docker() {{ echo "$*" >> calls; [ "$1" != image ] || {str(image_present).lower()}; }}\n'
            f"refresh_base={flag}\n{block}"
        )
        subprocess.run(["bash", "-c", script], cwd=tmp, check=True, capture_output=True, text=True)
        return calls.read_text(encoding="utf-8")

    def test_a_deploy_leaves_the_base_image_alone_unless_asked(self):
        with tempfile.TemporaryDirectory() as name:
            tmp = Path(name)
            env = tmp / ".env"
            before = "STACK=x\nDSH_BASE_REFRESH=old\n"
            env.write_text(before, encoding="utf-8")
            self.assertNotIn("pull", self.run_base_refresh(tmp, 0))
            self.assertEqual(env.read_text(encoding="utf-8"), before)
            # A new server has no copy yet: fetch it, still without a refresh.
            self.assertIn("pull --quiet node:1", self.run_base_refresh(tmp, 0, image_present=False))
            self.assertEqual(env.read_text(encoding="utf-8"), before)

    def test_refresh_base_pulls_and_records_a_new_date_once(self):
        with tempfile.TemporaryDirectory() as name:
            tmp = Path(name)
            env = tmp / ".env"
            env.write_text("DSH_BASE_REFRESH=old\nSTACK=x\n", encoding="utf-8")
            self.assertIn("pull --quiet node:1", self.run_base_refresh(tmp, 1))
            self.assertRegex(env.read_text(encoding="utf-8"),
                             r"\ASTACK=x\nDSH_BASE_REFRESH=\d{4}-\d\d-\d\dT[\d:]+Z\n\Z")
        # The flag survives --host and the re-exec, and is off by default.
        self.assertIn("refresh_base=1; forward+=(--refresh-base)", self.text)
        self.assertRegex(self.text, r"(?m)^refresh_base=0$")

    def test_catalogd_is_built_from_the_submodule_with_its_own_secret(self):
        # docs/dsh_specs/dsh-workspaces-specialists.md, "catalogd": running it.
        self.assertIn("git submodule update --init --quiet llm-agents", self.text)
        self.assertIn('set_env CATALOGD_TOKEN "$(openssl rand -hex 32)"', self.text)
        self.assertIn('set_env PLATFORM_CATALOGD_URL "http://catalogd:8075"', self.text)
        watched = self.text[self.text.index("watched_services() {"):self.text.index("set_env() {")]
        self.assertIn("catalogd", watched)

    def test_catalogd_service_is_locked_down(self):
        compose = (ROOT / "compose.yaml").read_text(encoding="utf-8")
        start = compose.index("\n  catalogd:")
        cat = compose[start:compose.index("\n  ollama:", start)]
        self.assertIn("context: ./llm-agents/catalogd", cat)
        self.assertIn('profiles: ["multiuser"]', cat)
        self.assertIn('user: "1000:1000"', cat)
        self.assertIn("read_only: true", cat)
        self.assertIn("      - ALL", cat)
        self.assertNotIn("ports:", cat, "reached only over the internal networks")
        self.assertIn("./scripts/platform:/opt/agent-os/scripts:ro", cat)
        self.assertNotIn("docker.sock", cat)
        self.assertIn("CATALOGD_URL: ${PLATFORM_CATALOGD_URL:-}", compose)
        self.assertIn("${STACK:-agent-os}-catalogd:catalogd", compose)

    def test_cw3_fetch_catalog_installs_coding_specialists(self):
        # docs/dsh_specs/dsh-coding-workspace.md, CW3: the three presets ship
        # with Agent OS and are copied into the catalog's specialists layer.
        fetch = (ROOT / "scripts/platform/fetch-catalog.sh").read_text(encoding="utf-8")
        self.assertIn("docker/catalog/specialists", fetch)
        self.assertIn('mkdir -p "$dir/specialists"', fetch)
        self.assertIn("specialist.*.yaml", fetch)
        self.assertIn('cp "$file" "$dir/specialists/$(basename "$file")"', fetch)
        self.assertIn('fetch-catalog.sh', self.text)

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

    def test_rejects_tunnel_id_in_place_of_token(self):
        self.assertIn("looks like the tunnel ID", self.text)
        self.assertNotIn('echo "$token"', self.text)

    def test_platform_overlay_skips_access_keys_and_checks_google(self):
        # G4: the public entrance uses Google sign-in; Cloudflare Access is off.
        self.assertIn("compose.platform.yaml", self.text)
        self.assertIn("live_platform()", self.text)
        self.assertIn("for key in GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET AUTH_PUBLIC_URL AUTH_ALLOWED_DOMAINS", self.text)
        validation = self.text[self.text.index("if staging_over_tailscale; then"):self.text.index("if [ \"$multiuser\" = 1 ]")]
        self.assertIn("require_google_keys", validation)
        self.assertIn("ACCESS_* keys are not used", validation)
        self.assertNotIn("die \"COMPOSE_PROFILES has tunnel but $key", validation[validation.index("if live_platform; then"):validation.index("elif has_profile tunnel")])
        self.assertIn("for key in ACCESS_TEAM_DOMAIN ACCESS_AUD ACCESS_ALLOWED_EMAIL_DOMAIN", validation)

    def test_staging_gives_the_session_database_its_own_secret(self):
        # The session index has a separate Postgres instance; its admin
        # password is never the login database's POSTGRES_PASSWORD.
        self.assertIn(
            'set_env SESSION_POSTGRES_PASSWORD "$(openssl rand -hex 32)"', self.text
        )
        self.assertIn(
            "staging_over_tailscale && echo session-postgres session-indexer", self.text
        )

    def test_live_platform_requires_admin_login_and_probes_tailnet(self):
        self.assertIn(
            'the live platform overlay needs GATE_ALLOWED_LOGINS', self.text
        )
        self.assertIn("if live_platform || live_over_tailscale; then", self.text)
        self.assertIn("(tailnet entrance) -> $code", self.text)
        self.assertIn("Public address: $url", self.text)

    def test_public_host_must_be_in_dsh_trusted_hosts(self):
        self.assertIn(
            "DSH_TRUSTED_HOSTS must include the host of AUTH_PUBLIC_URL",
            self.text,
        )
        start = self.text.index("public_host_trusted() {")
        end = self.text.index("\n}\n", start) + 3
        fn = self.text[start:end]

        def trusted(url, hosts):
            script = fn + 'public_host_trusted "$1" "$2"'
            return (
                subprocess.run(
                    ["bash", "-c", script, "t", url, hosts], check=False
                ).returncode
                == 0
            )

        url = "https://agent-cloud.example.ts.net"
        self.assertTrue(trusted(url, "a.example agent-cloud.example.ts.net"))
        self.assertTrue(trusted(url + "/", "agent-cloud.example.ts.net:443"))
        self.assertFalse(trusted(url, "agent-w.example.ts.net"))
        self.assertFalse(trusted(url, ""))
        self.assertFalse(trusted("", "agent-cloud.example.ts.net"))
        self.assertFalse(trusted(url, "cloud.example.ts.net"))

    def test_public_entrance_funnel_checks_google_profile_and_skips_tunnel_token(self):
        # docs/dsh_specs/dsh-public-login.md AC-6
        self.assertIn('PUBLIC_ENTRANCE must be funnel, forwarder, tunnel or none', self.text)
        self.assertIn('require_google_keys "PUBLIC_ENTRANCE=$entrance"', self.text)
        self.assertIn('PUBLIC_ENTRANCE=funnel needs funnel in COMPOSE_PROFILES', self.text)
        self.assertIn('PUBLIC_NODE_AUTHKEY until the funnel-state volume holds node state', self.text)
        self.assertIn('funnel node DNS name', self.text)
        self.assertIn('does not equal AUTH_PUBLIC_URL host', self.text)
        self.assertIn('Google redirect URI:', self.text)
        self.assertIn('tailscale funnel status', self.text)
        self.assertIn('live_platform && [ "$(env_value PUBLIC_ENTRANCE)" = funnel ] && echo funnel', self.text)
        self.assertIn('if live_platform || has_profile tunnel; then echo access-gate; fi', self.text)
        # Funnel without the tunnel profile never asks for the Cloudflare token.
        self.assertIn('PUBLIC_ENTRANCE=funnel without the tunnel profile never asks for the token', self.text)
        token_block = self.text[self.text.index('need_tunnel_token=0'):self.text.index('if [ "$multiuser" = 1 ]')]
        self.assertIn('has_profile tunnel && need_tunnel_token=1', token_block)
        self.assertNotIn('PUBLIC_ENTRANCE=funnel needs CLOUDFLARE_TUNNEL_TOKEN', self.text)

    def test_refuses_local_changes_and_deploys_detached(self):
        self.assertIn("git status --porcelain --untracked-files=no --ignore-submodules=all", self.text)
        self.assertIn("git checkout --quiet --detach FETCH_HEAD", self.text)


class LocalChangesCheckTest(unittest.TestCase):
    """A deploy that moves a submodule pin is not refused as a local change."""

    def test_submodule_at_the_old_pin_is_not_a_local_change(self):
        lines = SCRIPT.read_text(encoding="utf-8").splitlines()
        line = next(text for text in lines if "git status --porcelain" in text)
        command = line.split('"$(', 1)[1].split(')"', 1)[0].split()
        env = dict(os.environ, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@example.com",
                   GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@example.com",
                   GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0="protocol.file.allow", GIT_CONFIG_VALUE_0="always")

        def git(cwd, *args):
            return subprocess.run(["git", *args], cwd=cwd, env=env, check=True, capture_output=True, text=True).stdout

        with tempfile.TemporaryDirectory() as tmp:
            sub, top, server = Path(tmp, "sub"), Path(tmp, "top"), Path(tmp, "server")
            for repo in (sub, top):
                repo.mkdir()
                git(repo, "init", "-q", "-b", "main")
            Path(sub, "f").write_text("1")
            git(sub, "add", "f")
            git(sub, "commit", "-qm", "one")
            git(top, "submodule", "add", "-q", str(sub), "llm-agents")
            git(top, "commit", "-qm", "pin one")
            git(tmp, "clone", "-q", "--recurse-submodules", str(top), str(server))
            Path(sub, "f").write_text("2")
            git(sub, "commit", "-qam", "two")
            git(Path(top, "llm-agents"), "pull", "-q")
            git(top, "commit", "-qam", "pin two")
            # What deploy.sh does before its re-exec: move the checkout only.
            git(server, "fetch", "-q", "origin", "main")
            git(server, "checkout", "-q", "--detach", "FETCH_HEAD")
            self.assertIn("llm-agents", git(server, "status", "--porcelain", "--untracked-files=no"))
            self.assertEqual(git(server, *command[1:]), "", "the script's check must not count the pin")
            Path(server, ".gitmodules").write_text("edited\n")
            self.assertNotEqual(git(server, *command[1:]), "", "a real local edit is still refused")


class CloudflareTunnelComposeTest(unittest.TestCase):
    def setUp(self):
        self.compose = (ROOT / "compose.yaml").read_text(encoding="utf-8")
        start = self.compose.index("  cloudflared:")
        self.service = self.compose[start:self.compose.index("\nnetworks:", start)]

    def test_tunnel_is_opt_in_and_opens_no_port(self):
        self.assertIn('profiles: ["tunnel"]', self.service)
        self.assertNotIn("ports:", self.service)
        self.assertIn("cap_drop:", self.service)
        self.assertIn("no-new-privileges:true", self.service)

    def test_tunnel_token_comes_from_env_and_image_is_pinned(self):
        self.assertIn("TUNNEL_TOKEN: ${CLOUDFLARE_TUNNEL_TOKEN:-}", self.service)
        self.assertRegex(self.service, r"image: cloudflare/cloudflared:\d{4}\.\d+\.\d+")

    def test_tunnel_reaches_dsh_only_through_the_gate(self):
        self.assertRegex(self.service, r"depends_on:\s*\n\s*access-gate:")
        start = self.compose.index("  access-gate:")
        gate = self.compose[start:self.compose.index("  cloudflared:", start)]
        self.assertIn('profiles: ["tunnel"]', gate)
        self.assertNotIn("ports:", gate)
        self.assertIn(":/data/dsh-home:ro", gate)
        self.assertIn("read_only: true", gate)

    def test_entrypoint_takes_public_url_and_trusted_hosts(self):
        text = (ROOT / "docker" / "dsh" / "entrypoint.sh").read_text(encoding="utf-8")
        self.assertIn('--trusted-host "$trusted"', text)
        self.assertIn('--public-url "$public_url"', text)
        self.assertIn("DSH_PUBLIC_URL: ${DSH_PUBLIC_URL:-}", self.compose)


if __name__ == "__main__":
    unittest.main()


RESTART = ROOT / "scripts" / "platform" / "restart-stale-user-dsh.sh"
FAKE_DOCKER = """#!/usr/bin/env bash
# Fake docker CLI: two live people on the old image, one on the current one,
# and one staging person (label agent-os.stack) on an old image.
echo "$*" >> "$LOG"
case "$1 $2" in
  "image inspect") [ -n "$CURRENT" ] && echo "$CURRENT" || exit 1 ;;
  "ps -a") printf 'dsh-alice\\ndsh-bob\\ndsh-carol\\nagent-os-staging-dsh-dave\\n' ;;
  "inspect -f")
    case "$3" in
      *agent-os.stack*) case "$4" in agent-os-staging-dsh-dave) echo agent-os-staging ;; dsh-bob) echo agent-os ;; *) echo ;; esac ;;
      *) case "$4" in dsh-carol) echo "$CURRENT" ;; *) echo sha256:old ;; esac ;;
    esac ;;
  "rm -f") ;;
  *) echo "unexpected: $*" >&2; exit 9 ;;
esac
"""


class RestartStaleUserDshTest(unittest.TestCase):
    def run_script(self, current, *args):
        with tempfile.TemporaryDirectory() as tmp:
            fake = Path(tmp) / "docker"
            fake.write_text(FAKE_DOCKER, encoding="utf-8")
            fake.chmod(0o755)
            log = Path(tmp) / "log"
            env = dict(os.environ, PATH=f"{tmp}:{os.environ['PATH']}", LOG=str(log), CURRENT=current)
            out = subprocess.run(["bash", str(RESTART), *args], check=True, capture_output=True, text=True, env=env).stdout
            calls = log.read_text(encoding="utf-8").splitlines() if log.exists() else []
            return out, calls

    def test_removes_only_containers_on_an_old_image(self):
        out, calls = self.run_script("sha256:new")
        removed = [c for c in calls if c.startswith("rm -f")]
        self.assertEqual(removed, ["rm -f dsh-alice", "rm -f dsh-bob"])
        self.assertIn("2 on an old image removed, 1 already current", out)
        self.assertIn("image inspect -f {{.Id}} agent-os-dsh:local", calls)

    def test_staging_touches_only_its_own_stack(self):
        out, calls = self.run_script("sha256:new", "agent-os-staging-dsh:local", "agent-os-staging")
        removed = [c for c in calls if c.startswith("rm -f")]
        self.assertEqual(removed, ["rm -f agent-os-staging-dsh-dave"])
        self.assertIn("1 on an old image removed, 0 already current", out)

    def test_missing_image_removes_nothing(self):
        out, calls = self.run_script("")
        self.assertFalse([c for c in calls if c.startswith("rm")])
        self.assertIn("nothing to do", out)

    def test_deploy_runs_it_after_compose_up_in_multiuser_only(self):
        text = SCRIPT.read_text(encoding="utf-8")
        up = text.index("docker compose up -d --build")
        call = text.index("restart-stale-user-dsh.sh")
        self.assertLess(up, call)
        self.assertIn("if has_profile multiuser; then", text[up:call])


class DeployRunsCheckedOutScriptTest(unittest.TestCase):
    """A change to deploy.sh takes effect in the deploy that checks it out."""

    def test_reexecs_the_checked_out_deploy_once_pinned_to_the_commit(self):
        git_env = {
            'GIT_AUTHOR_NAME': 't',
            'GIT_AUTHOR_EMAIL': 't@example.com',
            'GIT_COMMITTER_NAME': 't',
            'GIT_COMMITTER_EMAIL': 't@example.com',
        }
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            origin = base / 'origin'
            # The "new" deploy.sh in the repo only reports how it was called.
            new = origin / 'scripts' / 'platform' / 'deploy.sh'
            new.parent.mkdir(parents=True)
            new.write_text(
                '#!/usr/bin/env bash\necho "NEW deploy.sh $* reexec=$AGENT_OS_DEPLOY_REEXEC"\n'
            )
            env = dict(os.environ, **git_env, HOME=str(base))
            env.pop('AGENT_OS_DEPLOY_REEXEC', None)
            run = lambda *a, cwd=origin: subprocess.run(  # noqa: E731
                a, cwd=cwd, env=env, check=True, capture_output=True, text=True
            )
            run('git', 'init', '--quiet', '--initial-branch=main')
            run('git', 'add', '-A')
            run('git', 'commit', '--quiet', '-m', 'new deploy')
            sha = run('git', 'rev-parse', 'HEAD').stdout.strip()
            # Docker is not needed before the checkout; a stub answers the checks.
            fake = base / 'bin'
            fake.mkdir()
            (fake / 'docker').write_text('#!/bin/sh\nexit 0\n')
            (fake / 'docker').chmod(0o755)
            env['PATH'] = f'{fake}:{env["PATH"]}'
            checkout = base / 'checkout'
            out = subprocess.run(
                ['bash', str(SCRIPT), '--repo', origin.as_uri(), '--dir', str(checkout)],
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(out.returncode, 0, out.stderr)
            self.assertIn('running the checked-out deploy.sh', out.stdout)
            self.assertIn(
                f'NEW deploy.sh --repo {origin.as_uri()} --dir {checkout} --ref {sha} reexec=1',
                out.stdout,
            )
