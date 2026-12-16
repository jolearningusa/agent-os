#!/usr/bin/env bash
# One-time setup of the staging copy of the platform on the home server.
# Run it ON the server as the account that runs the live stack:
#   bash ~/agent-os/scripts/platform/setup-staging.sh
# Spec: docs/dsh_specs/dsh-staging.md
#
# It clones ~/agent-os-staging, writes its .env (staging names, reached over
# Tailscale, the live stack's Ollama, no DeepSeek), installs the CI
# forced-command wrapper, makes a deploy key and prints what to paste into
# GitHub. It never prints secrets. Safe to run again: it keeps an existing
# .env and key. Needs the live stack running (its network and Ollama).
set -euo pipefail

repo="${REPO:-https://github.com/jolearningusa/agent-os.git}"
dir="$HOME/agent-os-staging"
data="$HOME/agent-os-staging-data"
key="$HOME/.ssh/agent-os-staging-ci"
wrapper="$HOME/bin/agent-os-staging-deploy"

say() { printf '\n== %s\n' "$*"; }

say "checkout in $dir"
[ -d "$dir/.git" ] || git clone --quiet "$repo" "$dir"
git -C "$dir" fetch --quiet origin main
git -C "$dir" checkout --quiet --detach FETCH_HEAD
git -C "$dir" log -1 --format='%h %s'

# This machine's name on the tailnet, e.g. johome-desktop.tailXXXX.ts.net
ts_name="$(tailscale status --json 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))' 2>/dev/null || true)"
[ -n "$ts_name" ] || { echo "setup-staging: cannot read this machine's Tailscale name; is Tailscale up?" >&2; exit 1; }
docker network inspect agent-os >/dev/null 2>&1 || { echo "setup-staging: the live stack (network agent-os) is not running; staging uses its Ollama" >&2; exit 1; }

say "staging .env"
mkdir -p "$data/users" "$data/usage" "$data/dsh-home" "$data/workspace"
chmod 700 "$data/users"
if [ -f "$dir/.env" ]; then
  echo "kept existing $dir/.env"
else
  umask 077
  # Who may open staging: GATE_ALLOWED_LOGINS if given, else the person this
  # server is logged in as. A tagged server (tag:...) belongs to no person,
  # and Tailscale reports a placeholder there, so then nobody is filled in.
  ts_login="${GATE_ALLOWED_LOGINS:-$(tailscale status --json 2>/dev/null | python3 -c 'import json,sys; d=json.load(sys.stdin); s=d["Self"]; l=d["User"][str(s["UserID"])]["LoginName"]; print("" if s.get("Tags") or "@" not in l else l)' 2>/dev/null || true)}"
  cat > "$dir/.env" <<ENV
# Staging copy of the platform (docs/dsh_specs/dsh-staging.md). Never committed.
STACK=agent-os-staging
COMPOSE_FILE=compose.yaml:compose.staging.yaml
COMPOSE_PROFILES=tunnel,multiuser
DSH_PORT=3180
DSH_HOME_DIR=$data/dsh-home
DSH_WORKSPACE=$data/workspace
DSH_SINGLE_REPLICAS=0
# The live stack's Ollama (its network is agent-os); no DeepSeek key here.
OLLAMA_REPLICAS=0
OLLAMA_MODEL=qwen3:8b
DEEPSEEK_BASE_URL=
DEEPSEEK_API_KEY=
USERD_MAX_RUNNING=2
PLATFORM_USERS_DIR=$data/users
PLATFORM_USAGE_DIR=$data/usage
PLATFORM_USERD_URL=http://userd:8070
DOCKER_GID=$(stat -c %g /var/run/docker.sock)
USERD_TOKEN=$(openssl rand -hex 32)
MODEL_PROXY_SECRET=$(openssl rand -hex 32)
# Reached at https://$ts_name:8443/ through tailscale serve.
GATE_HOST_PORT=3181
GATE_ALLOWED_LOGINS=$ts_login
DSH_PUBLIC_URL=https://$ts_name:8443/
DSH_TRUSTED_HOSTS="$ts_name:8443 $ts_name"
ENV
  umask 022
  if [ -n "$ts_login" ]; then
    echo "wrote $dir/.env (mode 600). Staging lets in: $ts_login"
  else
    echo "wrote $dir/.env (mode 600). This server is a tagged Tailscale node, so it has no person's login:"
    echo "  set GATE_ALLOWED_LOGINS in $dir/.env to your Tailscale login (comma separated), or rerun with GATE_ALLOWED_LOGINS=you@example.com"
  fi
fi

say "tailscale serve: https://<this machine>.ts.net:8443 -> the staging gate"
port="$(sed -n 's/^GATE_HOST_PORT=//p' "$dir/.env" | tail -n 1)"
if tailscale serve --bg --https=8443 "http://127.0.0.1:${port:-3181}"; then
  echo "serving"
else
  echo "could not set it up; run once: sudo tailscale set --operator=$(id -un), then run this script again"
fi

say "CI wrapper $wrapper"
mkdir -p "$HOME/bin"
install -m 0755 "$dir/scripts/platform/staging-ssh-command.sh" "$wrapper"
echo "installed"

say "CI deploy key"
mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
[ -f "$key" ] || ssh-keygen -q -t ed25519 -N '' -C 'agent-os staging deploy (GitHub Actions)' -f "$key"
line="restrict,command=\"$wrapper\" $(cat "$key.pub")"
touch "$HOME/.ssh/authorized_keys" && chmod 600 "$HOME/.ssh/authorized_keys"
if grep -qF "$(cut -d' ' -f2 "$key.pub")" "$HOME/.ssh/authorized_keys"; then
  echo "key already in authorized_keys"
else
  printf '%s\n' "$line" >> "$HOME/.ssh/authorized_keys"
  echo "added to authorized_keys, limited to the staging deploy"
fi

cat <<NEXT

== next steps
1. First deploy (here on the server): $wrapper
2. Open https://$ts_name:8443/ from a device on your tailnet.
3. In GitHub (repo Settings -> Environments -> staging -> secrets):
   STAGING_SSH_KEY     = the private key: cat $key
   STAGING_KNOWN_HOSTS = output of: ssh-keyscan -t ed25519 $(hostname)
   STAGING_SSH_TARGET  = $(id -un)@$(hostname)
   STAGING_URL         = https://$ts_name:8443/
   TS_OAUTH_CLIENT_ID, TS_OAUTH_SECRET = Tailscale OAuth client (tag:ci)
   and the repository variable STAGING_ENABLED = true
4. Delete the private key file here once it is in GitHub: rm $key
NEXT
