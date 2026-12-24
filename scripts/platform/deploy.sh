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
                 [--repo URL] [--status] [--timeout SECONDS] [--multiuser]
                 [--refresh-base]

  --host      Run on this SSH host instead of here (LAN address or Tailscale name).
  --ref       Branch, tag or commit to deploy (default: main). An older commit
              is a rollback.
  --dir       Checkout on the server (default: ~/agent-os).
  --data-dir  DSH home and workspace on the server (default: ~/agent-os-data).
              Only used when .env is first created.
  --repo      Git URL to clone (default: the public agent-os repository).
  --status    Only print what is deployed and whether DSH answers.
  --timeout   Seconds to wait for the container to become healthy (default: 1200).
  --multiuser Turn on one DSH per person (docs/dsh_specs/dsh-per-user.md): adds
              the multiuser settings and fresh internal secrets to .env once.
              Later deploys keep them without the flag.
  --refresh-base  Also update the base image and reinstall the packages and
              toolchains in the DSH images (apt, pip, npm, Rust). Off by
              default: a deploy reuses what is installed. Run it once in a
              while for security updates; it adds several minutes.
EOF
}

host=""
ref="main"
dir=""
data=""
repo="$DEFAULT_REPO"
status_only=0
multiuser=0
refresh_base=0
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
    --multiuser) multiuser=1; forward+=(--multiuser); shift ;;
    --refresh-base) refresh_base=1; forward+=(--refresh-base); shift ;;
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

# STACK in .env names this copy of the platform (docs/dsh_specs/dsh-staging.md).
stack_name() { local s; s="$(env_value STACK)"; echo "${s:-agent-os}"; }

# Staging over Tailscale (compose.staging.yaml) instead of Cloudflare.
staging_over_tailscale() { case ":$(env_value COMPOSE_FILE):" in *:compose.staging.yaml:*) return 0 ;; esac; return 1; }

# Live on our own login (compose.platform.yaml): one gate, two entrances.
live_platform() { case ":$(env_value COMPOSE_FILE):" in *:compose.platform.yaml:*) return 0 ;; esac; return 1; }

# Legacy live tailnet overlay (compose.tailscale.yaml): a second gate, kept
# for rollback by --ref. Do not enable both overlays at once.
live_over_tailscale() { case ":$(env_value COMPOSE_FILE):" in *:compose.tailscale.yaml:*) return 0 ;; esac; return 1; }

# 0 on a second copy of the stack (staging): it runs no Ollama of its own.
ollama_on() { [ "$(env_value OLLAMA_REPLICAS)" != 0 ]; }

has_profile() {
  case " $(env_value COMPOSE_PROFILES | tr ',' ' ') " in *" $1 "*) return 0 ;; esac
  return 1
}

# Services whose health decides that a deploy worked.
watched_services() {
  if has_profile multiuser; then
    echo userd model-proxy catalogd postgres authd
    staging_over_tailscale && echo session-postgres session-indexer
    ollama_on && echo ollama
    # Platform overlay: the gate runs with multiuser, so watch it even when
    # the tunnel profile is off (docs/dsh_specs/dsh-public-login.md).
    if live_platform || has_profile tunnel; then echo access-gate; fi
    has_profile tunnel && live_over_tailscale && echo access-gate-tailscale
    live_platform && [ "$(env_value PUBLIC_ENTRANCE)" = funnel ] && echo funnel
  fi
  [ "$(env_value DSH_SINGLE_REPLICAS)" = 0 ] || echo dsh
}

public_entrance() { env_value PUBLIC_ENTRANCE; }

require_google_keys() {
  local why="$1"
  for key in GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET AUTH_PUBLIC_URL AUTH_ALLOWED_DOMAINS; do
    [ -n "$(env_value "$key")" ] || die "$why needs $key in .env (see dsh-public-login.md)"
  done
}

# DSH refuses (403 "forbidden") any Host not in DSH_TRUSTED_HOSTS, so the
# public address must be listed there (dsh-public-login.md, owner step 3).
public_host_trusted() {
  local url="$1" hosts="$2" host entry
  host="${url#*://}"; host="${host%%/*}"; host="${host%%:*}"
  [ -n "$host" ] || return 1
  for entry in $hosts; do
    [ "${entry%%:*}" = "$host" ] && return 0
  done
  return 1
}

funnel_volume() { echo "$(stack_name)_funnel-state"; }

# True when the named volume already holds Tailscale node state.
funnel_has_state() {
  local vol files
  vol="$(funnel_volume)"
  docker volume inspect "$vol" >/dev/null 2>&1 || return 1
  files="$(docker run --rm --network none --entrypoint ls \
    -v "$vol:/var/lib/tailscale:ro" tailscale/tailscale:v1.106.6 \
    -A /var/lib/tailscale 2>/dev/null || true)"
  printf '%s\n' "$files" | grep -Eq 'tailscaled\.state'
}

url_host() {
  local url="$1"
  url="${url#https://}"
  url="${url#http://}"
  url="${url%%/*}"
  printf '%s\n' "$url"
}

check_funnel_after_deploy() {
  local want dns host status funnel_out url
  want="$(env_value PUBLIC_NODE_NAME)"; want="${want:-agent-cloud}"
  url="$(env_value AUTH_PUBLIC_URL)"
  host="$(url_host "$url")"
  status="$(docker compose exec -T funnel tailscale status --json)"
  dns="$(printf '%s\n' "$status" | sed -n 's/.*"DNSName":[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
  dns="${dns%.}"
  case "$dns" in
    "$want".*) ;;
    *) die "funnel node DNS name '$dns' does not start with ${want}." ;;
  esac
  [ "$dns" = "$host" ] || die "funnel node DNS name '$dns' does not equal AUTH_PUBLIC_URL host '$host'"
  funnel_out="$(docker compose exec -T funnel tailscale funnel status)"
  printf '%s\n' "$funnel_out" | grep -qi 'funnel on' || die "tailscale funnel status does not show Funnel on"
  printf '%s\n' "$funnel_out" | grep -Eq '(:443|Funnel on)' || die "tailscale funnel status does not show Funnel on for 443"
  echo "Public address: $url"
  echo "Google redirect URI: ${url%/}/__auth/google/callback"
}

set_env() {
  # Add KEY=VALUE to .env unless KEY already has a value; never prints values.
  if [ -z "$(env_value "$1")" ]; then
    sed -i.bak "/^$1=/d" .env && rm -f .env.bak
    printf '%s=%s\n' "$1" "$2" >> .env
    echo "set $1"
  fi
}

enable_multiuser() {
  say "turning on one DSH per person (.env, once)"
  local gid profiles
  gid="$(stat -c %g /var/run/docker.sock 2>/dev/null || getent group docker | cut -d: -f3)"
  set_env USERD_TOKEN "$(openssl rand -hex 32)"
  set_env MODEL_PROXY_SECRET "$(openssl rand -hex 32)"
  set_env DOCKER_GID "$gid"
  set_env PLATFORM_USERS_DIR "$data/users"
  set_env PLATFORM_USAGE_DIR "$data/usage"
  set_env PLATFORM_USERD_URL "http://userd:8070"
  if ollama_on; then
    set_env OLLAMA_MODEL "qwen3:8b"
    # GPU for ollama when Docker has the NVIDIA runtime (infra bootstrap's GPU step).
    if docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -q nvidia; then
      set_env COMPOSE_FILE "compose.yaml:compose.gpu.yaml"
    else
      echo "no NVIDIA runtime in Docker: ollama will run on the CPU (slow)"
    fi
  else
    echo "OLLAMA_REPLICAS=0: no Ollama in this stack; people use DeepSeek"
  fi
  profiles="$(env_value COMPOSE_PROFILES)"
  if ! has_profile multiuser; then
    sed -i.bak '/^COMPOSE_PROFILES=/d' .env && rm -f .env.bak
    printf 'COMPOSE_PROFILES=%s\n' "${profiles:+$profiles,}multiuser" >> .env
    echo "COMPOSE_PROFILES now includes multiuser"
  fi
}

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
  if has_profile multiuser; then
    say "people's DSH containers"
    docker ps --filter label=agent-os.role=user-dsh --format '{{.Names}}\t{{.Status}}\t{{.Image}}\t{{.Label "agent-os.stack"}}' \
      | awk -F '\t' -v s="$(stack_name)" '($4 == "" ? "agent-os" : $4) == s { print $1"  "$2"  "$3 }'
    echo "registered people: $(docker compose exec -T userd node -e "const r=require(process.env.PLATFORM_USERS_DIR+'/registry.json');console.log(Object.keys(r.users).length)" 2>/dev/null || echo "0 (no one has signed in yet)")"
  fi
  if staging_over_tailscale; then
    port="$(env_value GATE_HOST_PORT)"; port="${port:-3181}"
    code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/__gate/health" || true)"
    echo "GET http://127.0.0.1:$port/__gate/health (staging gate) -> $code"
    echo
    echo "Open staging from a device on your tailnet: $(env_value DSH_PUBLIC_URL)"
    echo "Allowed Tailscale logins: GATE_ALLOWED_LOGINS in $dir/.env"
    return
  fi
  if live_platform || live_over_tailscale; then
    local tport
    tport="$(env_value GATE_TAILSCALE_HOST_PORT)"; tport="${tport:-3182}"
    code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$tport/__gate/health" || true)"
    echo "GET http://127.0.0.1:$tport/__gate/health (tailnet entrance) -> $code"
    url="$(env_value TAILSCALE_URL)"
    [ -n "$url" ] && echo "Tailnet address: $url"
    url="$(env_value AUTH_PUBLIC_URL)"
    [ -n "$url" ] && [ "$(public_entrance)" = funnel ] && echo "Public address: $url"
    url="$(env_value DSH_PUBLIC_URL)"
    [ -n "$url" ] && echo "Public address: $url"
  fi
  if [ "$(env_value DSH_SINGLE_REPLICAS)" = 0 ]; then
    url="$(env_value DSH_PUBLIC_URL)"
    [ -n "$url" ] && printf '\nOpen: %s\n' "$url"
    return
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
# Submodules are left out: after a deploy that moves the checkout, the
# re-executed script sees vendor/dsh or llm-agents still at the old pin until
# the `git submodule update` below, which is not a local change.
if [ -n "$(git status --porcelain --untracked-files=no --ignore-submodules=all)" ]; then
  die "$dir has local changes to tracked files; commit or discard them first"
fi
before="$(git rev-parse --short HEAD)"
git fetch --quiet --prune origin "$ref"
git checkout --quiet --detach FETCH_HEAD
echo "was $before, now $(git rev-parse --short HEAD)"
# Bash runs the copy of this script that was on disk when the deploy started,
# so without this a change to deploy.sh would only take effect on the next
# deploy. Run the version just checked out, once, pinned to this commit.
if [ -z "${AGENT_OS_DEPLOY_REEXEC:-}" ]; then
  echo "running the checked-out deploy.sh"
  AGENT_OS_DEPLOY_REEXEC=1 exec bash "$dir/scripts/platform/deploy.sh" \
    ${forward[@]+"${forward[@]}"} --ref "$(git rev-parse HEAD)"
fi
git submodule sync --quiet vendor/dsh llm-agents
git submodule update --init --quiet vendor/dsh
# catalogd (compose service, multiuser profile) builds from this submodule.
git submodule update --init --quiet llm-agents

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
# Cloudflare Access login (legacy access mode; unused with compose.platform.yaml).
ACCESS_TEAM_DOMAIN=
ACCESS_AUD=
ACCESS_ALLOWED_EMAIL_DOMAIN=
# Our own login (compose.platform.yaml, G3+G4): Google sign-in on the public
# entrance and authd's tailnet entrance. Redirect URI is AUTH_PUBLIC_URL
# plus /__auth/google/callback. Fill these before deploying the overlay.
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
AUTH_PUBLIC_URL=
AUTH_ALLOWED_DOMAINS=jolearning.com
AUTH_ADMIN_EMAILS=
# Tailnet entrance: published on the host loopback; tailscale serve points here.
GATE_ALLOWED_LOGINS=
GATE_TAILSCALE_HOST_PORT=3182
TAILSCALE_URL=
# Public entrance (docs/dsh_specs/dsh-public-login.md). Leave empty until the
# owner turns Funnel on. PUBLIC_NODE_AUTHKEY is for the first funnel deploy only.
PUBLIC_ENTRANCE=
PUBLIC_NODE_NAME=agent-cloud
PUBLIC_NODE_AUTHKEY=
# Model provider. Put the key here on the server (see the spec). Leave the base
# URL empty for DeepSeek's own API (DSH uses https://api.deepseek.com/anthropic).
DEEPSEEK_BASE_URL=
DEEPSEEK_API_KEY=
EOF
  umask 022
  echo "wrote $dir/.env (mode 600); data in $data"
fi
chmod 600 .env
if staging_over_tailscale; then
  # Staging: no Cloudflare; authd decides who comes in.
  [ -n "$(env_value GATE_ALLOWED_LOGINS)" ] || die "compose.staging.yaml needs GATE_ALLOWED_LOGINS (your Tailscale login) in .env"
else
if live_platform || live_over_tailscale; then
  # Both live entrances use authd; the owner's login is seeded as admin.
  [ -n "$(env_value GATE_ALLOWED_LOGINS)" ] || die "the live platform overlay needs GATE_ALLOWED_LOGINS (Tailscale logins made admin) in .env"
fi
entrance="$(public_entrance)"
if live_platform && [ -n "$entrance" ]; then
  case "$entrance" in
    funnel|forwarder|tunnel|none) ;;
    *) die "PUBLIC_ENTRANCE must be funnel, forwarder, tunnel or none, not $entrance" ;;
  esac
  if [ "$entrance" = funnel ] || [ "$entrance" = forwarder ]; then
    require_google_keys "PUBLIC_ENTRANCE=$entrance"
    public_host_trusted "$(env_value AUTH_PUBLIC_URL)" "$(env_value DSH_TRUSTED_HOSTS)" \
      || die "DSH_TRUSTED_HOSTS must include the host of AUTH_PUBLIC_URL, or DSH answers 403 forbidden after sign-in"
  fi
  if [ "$entrance" = funnel ]; then
    has_profile funnel || die "PUBLIC_ENTRANCE=funnel needs funnel in COMPOSE_PROFILES"
    if ! funnel_has_state; then
      [ -n "$(env_value PUBLIC_NODE_AUTHKEY)" ] || die "PUBLIC_ENTRANCE=funnel needs PUBLIC_NODE_AUTHKEY until the funnel-state volume holds node state"
    fi
  fi
fi
# Token is required when the tunnel profile is on, or when PUBLIC_ENTRANCE=tunnel.
# PUBLIC_ENTRANCE=funnel without the tunnel profile never asks for the token.
need_tunnel_token=0
has_profile tunnel && need_tunnel_token=1
[ "$entrance" = tunnel ] && need_tunnel_token=1
if [ "$need_tunnel_token" = 1 ]; then
  # Check the token's shape without printing it. A common mistake is the
  # tunnel ID (a UUID) instead of the token from the install command.
  token="$(env_value CLOUDFLARE_TUNNEL_TOKEN)"
  if [ -z "$token" ]; then
    die "CLOUDFLARE_TUNNEL_TOKEN is empty (needed while the tunnel profile or PUBLIC_ENTRANCE=tunnel is set)"
  elif printf '%s' "$token" | grep -Eq '^[0-9a-fA-F-]{36}$'; then
    die "CLOUDFLARE_TUNNEL_TOKEN looks like the tunnel ID; use the long token after --token on the tunnel's install page"
  fi
  unset token
  if live_platform; then
    # G4: Cloudflare Access is off. Google sign-in and the allowed domain
    # are enforced by authd, so the ACCESS_* keys are not used.
    require_google_keys "compose.platform.yaml with tunnel"
  elif has_profile tunnel; then
    for key in ACCESS_TEAM_DOMAIN ACCESS_AUD ACCESS_ALLOWED_EMAIL_DOMAIN; do
      [ -n "$(env_value "$key")" ] || die "COMPOSE_PROFILES has tunnel but $key is empty (see the spec)"
    done
  fi
fi
fi
if [ "$multiuser" = 1 ]; then
  enable_multiuser
fi
if has_profile multiuser; then
  for key in USERD_TOKEN MODEL_PROXY_SECRET PLATFORM_USERS_DIR PLATFORM_USAGE_DIR; do
    [ -n "$(env_value "$key")" ] || die "COMPOSE_PROFILES has multiuser but $key is empty; run once with --multiuser"
  done
  # Create these as this user (uid 1000), or Docker would create them as root.
  mkdir -p "$(env_value PLATFORM_USERS_DIR)" "$(env_value PLATFORM_USAGE_DIR)"
  chmod 700 "$(env_value PLATFORM_USERS_DIR)"
  # Platform catalog: skills from llm-agents for everyone's DSH
  # (docs/dsh_specs/dsh-workspaces-specialists.md, W0). A failed fetch keeps
  # the catalog already on the server and does not stop the deploy.
  set_env PLATFORM_CATALOG_DIR "$data/catalog"
  # catalogd and the Catalog page (/m/catalog): one internal bearer,
  # created once like USERD_TOKEN.
  set_env CATALOGD_TOKEN "$(openssl rand -hex 32)"
  set_env PLATFORM_CATALOGD_URL "http://catalogd:8075"
  # Login database and authd (docs/dsh_specs/dsh-login.md), created once.
  # AUTHD_DB_PASSWORD is read by Postgres only when its volume is new.
  set_env POSTGRES_PASSWORD "$(openssl rand -hex 32)"
  set_env AUTHD_DB_PASSWORD "$(openssl rand -hex 32)"
  set_env AUTHD_TOKEN "$(openssl rand -hex 32)"
  set_env PLATFORM_AUTHD_URL "http://authd:8090"
  if staging_over_tailscale; then
    # The session index has its own Postgres instance, volume and admin
    # password; the login database's POSTGRES_PASSWORD never reaches it.
    set_env SESSION_POSTGRES_PASSWORD "$(openssl rand -hex 32)"
    set_env SESSION_INDEX_DB_PASSWORD "$(openssl rand -hex 32)"
    set_env SESSION_INDEX_OWNERS_FILE "$data/session-index-owners.json"
    index_owners=$(env_value SESSION_INDEX_OWNERS_FILE)
    if [ ! -e "$index_owners" ]; then
      (umask 077; set -C; printf '[]\n' > "$index_owners")
    fi
    [ -f "$index_owners" ] || die "SESSION_INDEX_OWNERS_FILE must be a regular file"
  fi
  # Google sign-in (G2): the state cookie is HMAC-signed with this secret.
  # GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / AUTH_PUBLIC_URL are set by the
  # owner in .env once the OAuth client exists (see dsh-login.md).
  set_env AUTH_STATE_SECRET "$(openssl rand -hex 32)"
  say "catalog"
  bash "$dir/scripts/platform/fetch-catalog.sh" "$(env_value PLATFORM_CATALOG_DIR)" \
    "$(env_value CATALOG_REPO)" "$(env_value CATALOG_REF)" \
    || echo "warning: catalog not updated (see above); people keep the current one" >&2
fi
if [ "$(id -u)" != 1000 ]; then
  echo "warning: the container runs as uid 1000; make sure it can write $(env_value DSH_HOME_DIR) and $(env_value DSH_WORKSPACE)" >&2
fi

# The base image and the packages on it change only when asked to. The build
# uses the server's own copy of the base image while there is one, even if the
# tag was republished; the date stays in .env so later deploys reuse the
# refreshed packages.
base_image="$(sed -n 's/^ARG NODE_IMAGE=//p' docker/dsh/Dockerfile)"
if [ "$refresh_base" = 1 ]; then
  say "refreshing the base image and packages"
  docker pull --quiet "$base_image"
  sed -i.bak '/^DSH_BASE_REFRESH=/d' .env && rm -f .env.bak
  printf 'DSH_BASE_REFRESH=%s\n' "$(date -u +%FT%TZ)" >> .env
elif ! docker image inspect "$base_image" >/dev/null 2>&1; then
  docker pull --quiet "$base_image"
fi

say "build and start (the first build takes several minutes)"
docker compose up -d --build --remove-orphans

if has_profile multiuser; then
  say "people's DSH containers on the old image"
  # userd never replaces a running container; without this, people keep the
  # previous build until they go idle.
  bash "$dir/scripts/platform/restart-stale-user-dsh.sh" "$(stack_name)-dsh:local" "$(stack_name)"
  # People with a coding workspace run from the dsh-dev image (CW1); it is
  # rebuilt above by `docker compose up --build`, so restart their containers
  # too when it changed.
  if docker image inspect "$(stack_name)-dsh-dev:local" >/dev/null 2>&1; then
    bash "$dir/scripts/platform/restart-stale-user-dsh.sh" "$(stack_name)-dsh-dev:local" "$(stack_name)"
  fi
fi

deadline=$(( $(date +%s) + timeout ))
for svc in $(watched_services); do
  say "waiting for $svc to become healthy (up to ${timeout}s in all)"
  while :; do
    cid="$(docker compose ps -q "$svc" 2>/dev/null)"
    state="$( [ -n "$cid" ] && docker inspect -f '{{.State.Health.Status}}' "$cid" || echo missing)"
    [ "$state" = healthy ] && break
    if [ "$(date +%s)" -ge "$deadline" ]; then
      docker compose logs --tail 50 "$svc" >&2 || true
      die "$svc is $state after ${timeout}s"
    fi
    sleep 5
  done
  echo "$svc: healthy"
done

if live_platform && [ "$(public_entrance)" = funnel ]; then
  say "checking the funnel node name and Funnel on 443"
  check_funnel_after_deploy
fi

model="$(env_value OLLAMA_MODEL)"
if has_profile multiuser && ollama_on && [ -n "$model" ]; then
  say "ollama model $model (downloads once, about 5 GB)"
  # Its progress bar is terminal escape codes; print only the result.
  docker compose exec -T ollama ollama pull "$model" >/dev/null
  docker compose exec -T ollama ollama list
fi

mkdir -p "$data"
printf '%s %s %s\n' "$(date -u +%FT%TZ)" "$(git rev-parse HEAD)" "$ref" >> "$data/deploy-history.log"
report
