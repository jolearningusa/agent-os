#!/usr/bin/env bash
# Deploy the Agent OS compose stack (today: the DSH web UI) to a Linux host.
# Spec: docs/dsh_specs/dsh-server-deploy.md
#
# The same steps run in two ways:
#   On the server itself:   scripts/platform/deploy.sh [--ref main]
#   From another machine:   scripts/platform/deploy.sh --host USER@HOST [--ref main]
# With --host the script runs itself on HOST over SSH. HOST can be a LAN
# address or a Tailscale name; nothing here is tied to one machine.
set -euo pipefail

DEFAULT_REPO=https://github.com/jolearningusa/agent-os.git

usage() {
  cat <<'EOF'
Usage: deploy.sh [--host USER@HOST] [--ref REF] [--dir DIR] [--data-dir DIR]
                 [--repo URL] [--status] [--timeout SECONDS]

  --host      Run on this SSH host instead of here (LAN address or Tailscale name).
  --ref       Branch, tag or commit to deploy (default: main). An older commit
              is a rollback.
  --dir       Checkout on the server (default: ~/agent-os).
  --data-dir  DSH home and workspace on the server (default: ~/agent-os-data).
              Only used when .env is first created.
  --repo      Git URL to clone (default: the public agent-os repository).
  --status    Only print what is deployed and whether DSH answers.
  --timeout   Seconds to wait for the container to become healthy (default: 1200).
EOF
}

host=""
ref="main"
dir=""
data=""
repo="$DEFAULT_REPO"
status_only=0
timeout=1200
forward=()

while [ $# -gt 0 ]; do
  case "$1" in
    --host) host="${2:?--host needs a value}"; shift 2 ;;
    --ref) ref="${2:?--ref needs a value}"; forward+=(--ref "$ref"); shift 2 ;;
    --dir) dir="${2:?--dir needs a value}"; forward+=(--dir "$dir"); shift 2 ;;
    --data-dir) data="${2:?--data-dir needs a value}"; forward+=(--data-dir "$data"); shift 2 ;;
    --repo) repo="${2:?--repo needs a value}"; forward+=(--repo "$repo"); shift 2 ;;
    --status) status_only=1; forward+=(--status); shift ;;
    --timeout) timeout="${2:?--timeout needs a value}"; forward+=(--timeout "$timeout"); shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "deploy: unknown option $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [ -n "$host" ]; then
  # Send this script as an argument, not on stdin, so commands it runs on the
  # host (git, docker) cannot swallow the rest of it.
  script="$(cat "$0")"
  remote="bash -c $(printf '%q' "$script") deploy.sh"
  if [ ${#forward[@]} -gt 0 ]; then
    remote="$remote $(printf '%q ' "${forward[@]}")"
  fi
  echo "deploy: running on $host" >&2
  exec ssh -o BatchMode=yes "$host" "$remote" </dev/null
fi

dir="${dir:-$HOME/agent-os}"
data="${data:-$HOME/agent-os-data}"

say() { printf '\n== %s\n' "$*"; }
die() { echo "deploy: $*" >&2; exit 1; }

env_value() {
  # Read one non-secret key from .env without printing the file.
  sed -n "s/^$1=//p" "$dir/.env" 2>/dev/null | tail -n 1
}

dsh_container() { docker compose ps -q dsh 2>/dev/null; }

report() {
  local port cid code
  port="$(env_value DSH_PORT)"; port="${port:-3080}"
  say "deployed commit"
  git -C "$dir" log -1 --format='%H %s (%cs)'
  say "containers"
  docker compose ps
  cid="$(dsh_container)"
  if [ -n "$cid" ]; then
    echo "dsh health: $(docker inspect -f '{{.State.Health.Status}}' "$cid")"
  fi
  code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/" || true)"
  echo "GET http://127.0.0.1:$port/ -> $code (401 means DSH is up and wants its login token)"
  cat <<EOF

Open the UI from your own machine with an SSH tunnel (LAN or Tailscale name):
  ssh -N -L $port:127.0.0.1:$port $(id -un)@$(hostname)
  then browse http://localhost:$port/
Login link: docker compose -f $dir/compose.yaml logs dsh | grep -i token
EOF
}

say "host $(hostname), user $(id -un) (uid $(id -u))"
command -v git >/dev/null || die "git is not installed"
command -v docker >/dev/null || die "docker is not installed (run the infra bootstrap first)"
docker compose version >/dev/null 2>&1 || die "docker compose plugin is missing"
docker info >/dev/null 2>&1 || die "cannot reach Docker; is $(id -un) in the docker group? (log out and back in after adding)"

if [ "$status_only" = 1 ]; then
  [ -d "$dir/.git" ] || die "nothing deployed in $dir"
  cd "$dir"
  report
  exit 0
fi

say "checkout $ref in $dir"
if [ ! -d "$dir/.git" ]; then
  git clone --quiet "$repo" "$dir"
fi
cd "$dir"
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  die "$dir has local changes to tracked files; commit or discard them first"
fi
before="$(git rev-parse --short HEAD)"
git fetch --quiet --prune origin "$ref"
git checkout --quiet --detach FETCH_HEAD
git submodule sync --quiet vendor/dsh
git submodule update --init --quiet vendor/dsh
echo "was $before, now $(git rev-parse --short HEAD)"

if [ ! -f .env ]; then
  say "creating .env (once; later deploys keep it)"
  mkdir -p "$data/dsh-home" "$data/workspace"
  umask 077
  cat > .env <<EOF
# Created by scripts/platform/deploy.sh. Kept across deploys; never committed.
DSH_PORT=3080
DSH_HOME_DIR=$data/dsh-home
DSH_WORKSPACE=$data/workspace
# Public address behind Cloudflare Tunnel (see the spec); leave empty for SSH-tunnel use.
DSH_PUBLIC_URL=
DSH_TRUSTED_HOSTS=
# Cloudflare Access login checked by the access-gate service (tunnel profile).
ACCESS_TEAM_DOMAIN=
ACCESS_AUD=
ACCESS_ALLOWED_EMAIL_DOMAIN=
# Model provider. Put the key here on the server (see the spec). Leave the base
# URL empty for DeepSeek's own API (DSH uses https://api.deepseek.com/anthropic).
DEEPSEEK_BASE_URL=
DEEPSEEK_API_KEY=
EOF
  umask 022
  echo "wrote $dir/.env (mode 600); data in $data"
fi
chmod 600 .env
case " $(env_value COMPOSE_PROFILES | tr ',' ' ') " in
  *" tunnel "*)
    # Check the token's shape without printing it. A common mistake is the
    # tunnel ID (a UUID) instead of the token from the install command.
    token="$(env_value CLOUDFLARE_TUNNEL_TOKEN)"
    if [ -z "$token" ]; then
      die "COMPOSE_PROFILES has tunnel but CLOUDFLARE_TUNNEL_TOKEN is empty"
    elif printf '%s' "$token" | grep -Eq '^[0-9a-fA-F-]{36}$'; then
      die "CLOUDFLARE_TUNNEL_TOKEN looks like the tunnel ID; use the long token after --token on the tunnel's install page"
    fi
    unset token
    for key in ACCESS_TEAM_DOMAIN ACCESS_AUD ACCESS_ALLOWED_EMAIL_DOMAIN; do
      [ -n "$(env_value "$key")" ] || die "COMPOSE_PROFILES has tunnel but $key is empty (see the spec)"
    done
    ;;
esac
if [ "$(id -u)" != 1000 ]; then
  echo "warning: the container runs as uid 1000; make sure it can write $(env_value DSH_HOME_DIR) and $(env_value DSH_WORKSPACE)" >&2
fi

say "build and start (the first build takes several minutes)"
docker compose up -d --build --remove-orphans

say "waiting for dsh to become healthy (up to ${timeout}s)"
deadline=$(( $(date +%s) + timeout ))
while :; do
  cid="$(dsh_container)"
  state="$( [ -n "$cid" ] && docker inspect -f '{{.State.Health.Status}}' "$cid" || echo missing)"
  [ "$state" = healthy ] && break
  if [ "$(date +%s)" -ge "$deadline" ]; then
    docker compose logs --tail 50 dsh >&2 || true
    die "dsh is $state after ${timeout}s"
  fi
  sleep 5
done

mkdir -p "$data"
printf '%s %s %s\n' "$(date -u +%FT%TZ)" "$(git rev-parse HEAD)" "$ref" >> "$data/deploy-history.log"
report
