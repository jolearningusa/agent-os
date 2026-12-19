#!/usr/bin/env python3
"""Deploy DeepSeek Harness from the pinned submodule to a target environment.

Usage:
    python3 scripts/dsh/deploy_dsh.py <target> [--profile <name>] [--port <n>] [--check-only]
    python3 scripts/dsh/deploy_dsh.py list-targets
    python3 scripts/dsh/deploy_dsh.py list-profiles

Targets:  mac, windows-wsl, cloud-vm
Profiles: web, headless, sdk, sdk-minimal

This script does not start DSH. It prepares the environment, verifies
prerequisites, installs dependencies, builds the runtime, and prints
the exact command to launch DSH. The operator reviews and runs it.

The target must match the host: run the mac target on a Mac (Apple Silicon
or Intel; the Node build is picked from the CPU), and windows-wsl or cloud-vm
on Linux x64 or arm64.

Prerequisites that this script checks but does not install:
    - Git (for submodule access)
    - curl/wget (for Node download)
    - Python >= 3.13 is checked as a warning only (Agent OS validation tools);
      the deploy itself runs on the macOS system python3 (3.9+).

Prerequisites that this script installs:
    - Node.js >= 24.22.3 (downloaded to ~/.local/agent-os/node)
    - pnpm 11.28.5 (via corepack)

Prerequisites that the operator installs separately:
    - Docker (optional, for containerized sandboxing)
"""

import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CONFIG_PATH = ROOT / "scripts" / "dsh" / "deploy-config.json"
LOCK_PATH = ROOT / "dsh.lock.json"
DSH_SUBMODULE = ROOT / "vendor" / "dsh"
INSTALL_PREFIX = Path.home() / ".local" / "agent-os"
NODE_PREFIX = INSTALL_PREFIX / "node"
DSH_HOME = INSTALL_PREFIX / "dsh-home"
SHELL_RC_SUGGESTION = "~/.bashrc or ~/.zshrc"
NODE_MIN_VERSION = "24.22.3"
PNPM_VERSION = "11.28.5"


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def detect_arch():
    machine = platform.machine().lower()
    if machine in ("arm64", "aarch64"):
        return "arm64"
    if machine in ("x86_64", "amd64"):
        return "x64"
    return machine


def detect_os():
    system = platform.system().lower()
    if system == "darwin":
        return "mac"
    if system == "linux":
        return "linux"
    if system == "windows":
        return "windows"
    return system


def run(cmd, cwd=None, check=True, capture=False, env=None):
    """Run a command, optionally capturing output."""
    if capture:
        result = subprocess.run(
            cmd, cwd=cwd, capture_output=True, text=True, env=env
        )
        if check and result.returncode != 0:
            print(f"FAIL: {' '.join(cmd)}", file=sys.stderr)
            print(result.stderr, file=sys.stderr)
            raise SystemExit(1)
        return result
    else:
        result = subprocess.run(cmd, cwd=cwd, env=env)
        if check and result.returncode != 0:
            raise SystemExit(1)
        return result


def parse_version_tuple(version_str):
    """Extract a version tuple like (3, 13) from a version string."""
    cleaned = version_str.lstrip("v").strip()
    parts = []
    for part in cleaned.replace("-", " ").split():
        for piece in part.split("."):
            try:
                parts.append(int(piece))
            except ValueError:
                continue
        if parts:
            break
    return tuple(parts)


def compare_versions(actual, required):
    """Compare two version strings. Returns True if actual >= required."""
    actual_t = parse_version_tuple(actual)
    required_t = parse_version_tuple(required)
    if not actual_t or not required_t:
        return True
    for i in range(max(len(actual_t), len(required_t))):
        a = actual_t[i] if i < len(actual_t) else 0
        r = required_t[i] if i < len(required_t) else 0
        if a > r:
            return True
        if a < r:
            return False
    return True


def check_command(name, min_version=None):
    """Check if a command exists and optionally meets a version requirement."""
    path = shutil.which(name)
    if not path:
        return False, f"{name} not found in PATH"
    if min_version:
        try:
            result = subprocess.run(
                [name, "--version"], capture_output=True, text=True
            )
            version_str = result.stdout.strip() or result.stderr.strip()
            if compare_versions(version_str, str(min_version)):
                return True, f"{name} {version_str} at {path}"
            return False, f"{name} {version_str} — needs >= {min_version}"
        except Exception as e:
            return False, f"{name} found but version check failed: {e}"
    return True, f"{name} at {path}"


def check_python():
    """Check Python >= 3.13."""
    ok, msg = check_command("python3", 3.13)
    if not ok:
        ok, msg2 = check_command("python", 3.13)
        if ok:
            return True, msg2
        return False, f"Python >= 3.13 required. {msg}"
    return True, msg


def check_git():
    return check_command("git")


def check_curl_or_wget():
    curl_ok, _ = check_command("curl")
    wget_ok, _ = check_command("wget")
    if not curl_ok and not wget_ok:
        return False, "Neither curl nor wget found"
    return True, "curl" if curl_ok else "wget"


def check_host_matches_target(target_name, target_config):
    """The target must describe the machine the script is running on.

    The script installs into the local home directory, so running the mac
    target on Linux (or the reverse) would download the wrong Node build.
    """
    os_name = detect_os()
    if os_name == "windows":
        return False, "Windows host detected. Run this script inside WSL2."
    expected = target_config["host_os"]
    if os_name != expected:
        return False, (
            f"target '{target_name}' expects a {expected} host, "
            f"but this machine is {os_name}"
        )
    arch = detect_arch()
    if arch not in target_config["node_arches"]:
        return False, (
            f"CPU architecture '{arch}' is not supported by target "
            f"'{target_name}' (supported: {', '.join(target_config['node_arches'])})"
        )
    return True, f"{os_name} {arch}"


def resolve_node_url(target_config, arch=None):
    """Fill the {arch} placeholder in the target's Node tarball URL."""
    arch = arch or detect_arch()
    if arch not in target_config["node_arches"]:
        raise SystemExit(f"ERROR: unsupported CPU architecture '{arch}'")
    return target_config["node_install"].format(arch=arch)


def node_version(node_bin):
    try:
        result = subprocess.run(
            [str(node_bin), "--version"], capture_output=True, text=True
        )
    except OSError:
        return ""
    return result.stdout.strip() if result.returncode == 0 else ""


def download(url, dest):
    """Download with curl (or wget). Python's urllib on macOS often lacks CA
    certificates for python.org builds, while the system curl always has them."""
    if shutil.which("curl"):
        run(["curl", "-fsSL", "--retry", "3", "-o", str(dest), url])
    else:
        run(["wget", "-q", "-O", str(dest), url])


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def expected_node_sha256(url, workdir):
    """Look up the tarball's checksum in the release's SHASUMS256.txt."""
    base, name = url.rsplit("/", 1)
    sums = Path(workdir) / "SHASUMS256.txt"
    download(f"{base}/SHASUMS256.txt", sums)
    for line in sums.read_text(encoding="utf-8").splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[1] == name:
            return parts[0]
    raise SystemExit(f"ERROR: {name} is not listed in {base}/SHASUMS256.txt")


def install_node(target_config, dry_run=False):
    """Download, verify, and extract Node.js to the local install prefix."""
    if detect_os() == "windows":
        print("ERROR: On Windows, use WSL2. Run this script inside WSL.",
              file=sys.stderr)
        raise SystemExit(1)

    url = resolve_node_url(target_config)
    node_bin = NODE_PREFIX / "bin" / "node"
    if node_bin.exists():
        current = node_version(node_bin)
        if current and compare_versions(current, NODE_MIN_VERSION):
            print(f"  Node already installed: {current}")
            return node_bin
        print(f"  Existing Node at {NODE_PREFIX} is {current or 'broken'}; reinstalling.")

    if dry_run:
        print(f"  [dry-run] Would download Node.js from: {url}")
        print(f"  [dry-run] Would extract to: {NODE_PREFIX}")
        return None

    NODE_PREFIX.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=str(NODE_PREFIX.parent)) as tmp:
        tarball = Path(tmp) / url.rsplit("/", 1)[1]
        print(f"  Downloading Node.js from: {url}")
        download(url, tarball)
        expected = expected_node_sha256(url, tmp)
        actual = sha256_file(tarball)
        if actual != expected:
            print(f"ERROR: checksum mismatch for {tarball.name}: "
                  f"got {actual}, expected {expected}", file=sys.stderr)
            raise SystemExit(1)
        print(f"  Checksum OK ({actual[:12]})")

        print(f"  Extracting to: {NODE_PREFIX}")
        if NODE_PREFIX.exists():
            shutil.rmtree(NODE_PREFIX)
        NODE_PREFIX.mkdir(parents=True)
        run(["tar", "-xf", str(tarball), "-C", str(NODE_PREFIX),
             "--strip-components=1"])

    print(f"  Installed: {node_version(node_bin)}")
    return node_bin


def node_env():
    """Environment with the installed Node first on PATH and no corepack prompt."""
    env = os.environ.copy()
    env["PATH"] = f"{NODE_PREFIX / 'bin'}{os.pathsep}{env.get('PATH', '')}"
    env["COREPACK_ENABLE_DOWNLOAD_PROMPT"] = "0"
    return env


def install_pnpm(node_bin, dry_run=False):
    """Enable pnpm via corepack inside the installed Node prefix."""
    pnpm_bin = NODE_PREFIX / "bin" / "pnpm"
    env = node_env()
    if pnpm_bin.exists():
        result = subprocess.run(
            [str(pnpm_bin), "--version"], capture_output=True, text=True,
            env=env, cwd=str(DSH_SUBMODULE),
        )
        if result.returncode == 0 and result.stdout.strip() == PNPM_VERSION:
            print(f"  pnpm already installed: {PNPM_VERSION}")
            return pnpm_bin

    if dry_run:
        print(f"  [dry-run] Would run: corepack enable && corepack prepare pnpm@{PNPM_VERSION} --activate")
        return None

    corepack = NODE_PREFIX / "bin" / "corepack"
    print("  Enabling corepack...")
    run([str(corepack), "enable", "--install-directory", str(NODE_PREFIX / "bin")],
        env=env)
    print(f"  Preparing pnpm {PNPM_VERSION}...")
    run([str(corepack), "prepare", f"pnpm@{PNPM_VERSION}", "--activate"], env=env)

    result = run([str(pnpm_bin), "--version"], capture=True, env=env,
                 cwd=str(DSH_SUBMODULE))
    print(f"  Installed: pnpm {result.stdout.strip()}")
    return pnpm_bin


def verify_submodule():
    """Verify the DSH submodule exists and matches the lock file."""
    if not DSH_SUBMODULE.exists():
        return False, f"Submodule directory missing: {DSH_SUBMODULE}"

    if not (DSH_SUBMODULE / ".git").exists() and not (DSH_SUBMODULE / ".git").is_file():
        return False, "Submodule not initialized. Run: git submodule update --init vendor/dsh"

    lock = read_json(LOCK_PATH)
    result = subprocess.run(
        ["git", "-C", str(DSH_SUBMODULE), "rev-parse", "HEAD"],
        capture_output=True, text=True
    )
    actual_commit = result.stdout.strip()
    expected_commit = lock["commit"]

    if actual_commit != expected_commit:
        return False, (
            f"Submodule commit mismatch: actual={actual_commit}, "
            f"lock={expected_commit}"
        )
    return True, f"Submodule at {actual_commit[:12]} (matches lock file)"


def build_dsh(node_bin, pnpm_bin, dry_run=False):
    """Run pnpm install and build in the DSH submodule."""
    if dry_run:
        print("  [dry-run] Would run: pnpm install")
        print("  [dry-run] Would run: pnpm run build")
        return

    env = node_env()

    # DSH's root postinstall installs its own lefthook git hooks. That is for
    # DSH developers, and it fails when DSH is a submodule (git keeps
    # core.worktree in the submodule's common config). A deploy needs no git
    # hooks, so skip it the way DSH itself does in CI. Other postinstall
    # scripts, such as the subprocess spawn helper, still run.
    install_env = dict(env, CI="true")
    print("  Running pnpm install (this may take several minutes)...")
    run([str(pnpm_bin), "install", "--frozen-lockfile"],
        cwd=str(DSH_SUBMODULE), env=install_env)

    print("  Running pnpm run build (this may take several minutes)...")
    run([str(pnpm_bin), "run", "build"],
        cwd=str(DSH_SUBMODULE), env=env)

    print("  Build complete.")


def setup_dsh_home(target_config, dry_run=False):
    """Create the DSH home directory."""
    dsh_home = Path(os.path.expanduser(
        target_config.get("dsh_home", "~/.local/agent-os/dsh-home")
    ))

    if dsh_home.exists():
        print(f"  DSH home exists: {dsh_home}")
    else:
        if dry_run:
            print(f"  [dry-run] Would create: {dsh_home}")
        else:
            dsh_home.mkdir(parents=True, exist_ok=True)
            print(f"  Created: {dsh_home}")

    return dsh_home


def print_env_exports(target_config):
    """Print the env exports the operator should add to their shell RC."""
    print("\n  Add these to your shell profile ({})".format(SHELL_RC_SUGGESTION))
    print("  ---")
    for line in target_config.get("env_exports", []):
        expanded = os.path.expandvars(
            line.replace("$HOME", str(Path.home()))
        )
        print(f"  {line}")
    print("  ---")


def print_launch_command(profile_config, port, dsh_home):
    """Print the command to launch DSH."""
    dsh_profile = profile_config["dsh_profile"]
    node_bin = NODE_PREFIX / "bin"

    parts = [
        f"export DSH_HOME=\"{dsh_home}\"",
        f"export PATH=\"{node_bin}:$PATH\"",
    ]

    if dsh_profile == "web":
        port_flag = f"--port {port}" if port else ""
        parts.append(f"cd \"{DSH_SUBMODULE}\"")
        parts.append(f"pnpm dsh web {port_flag} --no-open")
    elif dsh_profile == "headless":
        parts.append(f"cd \"{DSH_SUBMODULE}\"")
        parts.append(f'pnpm dsh headless "your task prompt here"')
    elif dsh_profile == "sdk":
        parts.append(f"cd \"{DSH_SUBMODULE}\"")
        parts.append(f"pnpm dsh sdk")
    elif dsh_profile == "sdk-minimal":
        parts.append(f"cd \"{DSH_SUBMODULE}\"")
        parts.append(f"pnpm dsh sdk-minimal")
    else:
        parts.append(f"cd \"{DSH_SUBMODULE}\"")
        parts.append(f"pnpm dsh --profile {dsh_profile}")

    print("\n  Launch command:")
    print("  ---")
    for p in parts:
        print(f"  {p}")
    print("  ---")


def cmd_list_targets(config):
    print("Available targets:")
    for name, info in config["targets"].items():
        print(f"  {name:15s}  {info['description']}")


def cmd_list_profiles(config):
    print("Available DSH profiles:")
    for name, info in config["profiles"].items():
        port = f"port {info['default_port']}" if info["default_port"] else "no port"
        docker = " + Docker" if info["needs_docker"] else ""
        print(f"  {name:15s}  {info['description']} ({port}{docker})")


def cmd_deploy(args, config):
    target_name = args.target
    profile_name = args.profile

    if target_name not in config["targets"]:
        print(f"ERROR: Unknown target '{target_name}'", file=sys.stderr)
        cmd_list_targets(config)
        raise SystemExit(1)

    if profile_name not in config["profiles"]:
        print(f"ERROR: Unknown profile '{profile_name}'", file=sys.stderr)
        cmd_list_profiles(config)
        raise SystemExit(1)

    target_config = config["targets"][target_name]
    profile_config = config["profiles"][profile_name]
    dry_run = args.check_only

    print(f"\n=== DSH Deploy: {target_name} / {profile_name} ===\n")

    if dry_run:
        print("Mode: CHECK ONLY (no installation or build)\n")

    # Step 1: Verify submodule
    print("1. Verifying DSH submodule...")
    ok, msg = verify_submodule()
    status = "PASS" if ok else "FAIL"
    print(f"   [{status}] {msg}")
    if not ok:
        raise SystemExit(1)

    # Step 2: Check prerequisites
    print("\n2. Checking prerequisites...")
    checks = [
        ("Host matches target", check_host_matches_target(target_name, target_config)),
        ("Python (optional, Agent OS tools)", check_python()),
        ("Git", check_git()),
        ("HTTP client", check_curl_or_wget()),
    ]

    if not dry_run:
        # Docker is optional
        docker_ok, docker_msg = check_command("docker")
        if docker_ok:
            checks.append(("Docker (optional)", (True, docker_msg)))
        else:
            checks.append(("Docker (optional)", (False, "not installed — sandboxing disabled")))

    all_ok = True
    for name, (ok, msg) in checks:
        status = "PASS" if ok else "WARN" if "optional" in name.lower() else "FAIL"
        print(f"   [{status}] {name}: {msg}")
        if not ok and "optional" not in name.lower():
            all_ok = False

    if not all_ok:
        print("\n   Prerequisites not met. Install missing tools and retry.",
              file=sys.stderr)
        raise SystemExit(1)

    if dry_run:
        print("\n   Check-only mode complete. Use without --check-only to install and build.")
        print_env_exports(target_config)
        return

    # Step 3: Install Node.js
    print(f"\n3. Installing Node.js >= {NODE_MIN_VERSION}...")
    os_name = detect_os()
    if os_name == "windows":
        print("   ERROR: On Windows, run this script inside WSL2.",
              file=sys.stderr)
        raise SystemExit(1)
    node_bin = install_node(target_config)

    # Step 4: Install pnpm
    print(f"\n4. Installing pnpm {PNPM_VERSION}...")
    pnpm_bin = install_pnpm(node_bin)

    # Step 5: Build DSH
    print("\n5. Building DSH runtime...")
    build_dsh(node_bin, pnpm_bin)

    # Step 6: Setup DSH home
    print("\n6. Setting up DSH home directory...")
    dsh_home = setup_dsh_home(target_config)

    # Step 7: Print launch instructions
    port = args.port or profile_config["default_port"]
    print(f"\n7. Deployment complete for {target_name} / {profile_name}")
    print_env_exports(target_config)
    print_launch_command(profile_config, port, dsh_home)

    print(f"\n   DSH submodule: {DSH_SUBMODULE}")
    print(f"   Node prefix:   {NODE_PREFIX}")
    print(f"   DSH home:      {dsh_home}")
    print(f"\n   Review SAFETY.md: {DSH_SUBMODULE / 'SAFETY.md'}")
    print("   DSH is experimental — read the safety notes before running.")


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Deploy DeepSeek Harness from pinned submodule",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
targets:
  mac           macOS (arm64 or x64)
  windows-wsl   Windows via WSL2 (Ubuntu)
  cloud-vm      Cloud VM (Ubuntu 24.04 LTS, x64)

profiles:
  web           Full Web UI with browser frontend
  headless      One-shot CLI runner
  sdk           JSON-RPC server for Python SDK
  sdk-minimal   Minimal SDK for benchmarks

examples:
  python3 scripts/dsh/deploy_dsh.py mac --profile web
  python3 scripts/dsh/deploy_dsh.py cloud-vm --profile headless
  python3 scripts/dsh/deploy_dsh.py windows-wsl --profile sdk --check-only
  python3 scripts/dsh/deploy_dsh.py list-targets
  python3 scripts/dsh/deploy_dsh.py list-profiles
        """.strip()
    )
    parser.add_argument("target", nargs="?", help="Target environment")
    parser.add_argument("--profile", default="web",
                        help="DSH profile (default: web)")
    parser.add_argument("--port", type=int, default=None,
                        help="Override default port (web profile)")
    parser.add_argument("--check-only", action="store_true",
                        help="Check prerequisites without installing or building")
    args = parser.parse_args(argv)

    config = read_json(CONFIG_PATH)

    if args.target == "list-targets":
        cmd_list_targets(config)
        return
    if args.target == "list-profiles":
        cmd_list_profiles(config)
        return
    if args.target is None:
        parser.print_help()
        raise SystemExit(1)

    cmd_deploy(args, config)


if __name__ == "__main__":
    raise SystemExit(main())
