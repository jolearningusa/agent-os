#!/usr/bin/env bash
# One-time setup of the staging copy of the platform on the home server.
# Run it ON the server as the account that runs the live stack:
#   bash ~/agent-os/scripts/platform/setup-staging.sh
# Spec: docs/dsh_specs/dsh-staging.md
#
# It clones ~/agent-os-staging, writes its .env (staging names, no Ollama,
# DeepSeek only), installs the CI forced-command wrapper, makes a deploy key
# and prints what to paste into GitHub. It never prints or copies secrets:
# you paste the DeepSeek key, tunnel token and Access values into the .env.
# Safe to run again: it keeps an existing .env and key.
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

say "staging .env"
mkdir -p "$data/users" "$data/usage" "$data/dsh-home" "$data/workspace"
chmod 700 "$data/users"
if [ -f "$dir/.env" ]; then
  echo "kept existing $dir/.env"
else
  umask 077
  cat > "$dir/.env" <<ENV
# Staging copy of the platform (docs/dsh_specs/dsh-staging.md). Never committed.
STACK=agent-os-staging
COMPOSE_PROFILES=tunnel,multiuser
DSH_PORT=3180
DSH_HOME_DIR=$data/dsh-home
DSH_WORKSPACE=$data/workspace
DSH_SINGLE_REPLICAS=0
OLLAMA_REPLICAS=0
OLLAMA_MODEL=
USERD_MAX_RUNNING=2
PLATFORM_USERS_DIR=$data/users
PLATFORM_USAGE_DIR=$data/usage
PLATFORM_USERD_URL=http://userd:8070
DOCKER_GID=$(stat -c %g /var/run/docker.sock)
USERD_TOKEN=$(openssl rand -hex 32)
MODEL_PROXY_SECRET=$(openssl rand -hex 32)
# Fill these in (same steps as the live site, with the staging tunnel and
# the agent-s.jolearning.com Access application):
DSH_PUBLIC_URL=https://agent-s.jolearning.com/
DSH_TRUSTED_HOSTS=agent-s.jolearning.com
CLOUDFLARE_TUNNEL_TOKEN=
ACCESS_TEAM_DOMAIN=
ACCESS_AUD=
ACCESS_ALLOWED_EMAIL_DOMAIN=jolearning.com
# Only these people get a staging workspace (comma separated).
PLATFORM_ALLOWED_EMAILS=
DEEPSEEK_BASE_URL=
DEEPSEEK_API_KEY=
ENV
  umask 022
  echo "wrote $dir/.env (mode 600). Fill in the empty values, then run the first deploy."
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
1. Fill in the empty values in $dir/.env.
2. First deploy (here on the server): $wrapper
   (or: SSH_ORIGINAL_COMMAND=main $wrapper)
3. In GitHub (repo Settings -> Environments -> staging -> secrets):
   STAGING_SSH_KEY     = the private key: cat $key
   STAGING_KNOWN_HOSTS = output of: ssh-keyscan -t ed25519 $(hostname)
   STAGING_SSH_TARGET  = $(id -un)@$(hostname)
   TS_OAUTH_CLIENT_ID, TS_OAUTH_SECRET = Tailscale OAuth client (tag:ci)
   and the repository variable STAGING_ENABLED = true
4. Delete the private key file here once it is in GitHub: rm $key
NEXT
