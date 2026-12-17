#!/usr/bin/env bash
# One-time server setup, only if the catalog repo (llm-agents) is private.
# Spec: docs/dsh_specs/dsh-workspaces-specialists.md (slice W0).
#
# Run on the server as the deploy user:
#   scripts/platform/setup-catalog.sh [--repo git@github.com:OWNER/llm-agents.git] [DIR ...]
#
# It makes a read-only deploy key (~/.ssh/agent-catalog) if there is none,
# prints its public half for the repo's Settings → Deploy keys (leave "Allow
# write access" off), and sets CATALOG_REPO in each stack's .env (default:
# ~/agent-os and ~/agent-os-staging, where they exist). The next deploy of a
# stack then fetches the catalog. Nothing secret is printed.
set -euo pipefail

repo="git@github.com:jolearningusa/llm-agents.git"
dirs=()
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) repo="${2:?--repo needs a value}"; shift 2 ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    -*) echo "setup-catalog: unknown option $1" >&2; exit 2 ;;
    *) dirs+=("$1"); shift ;;
  esac
done
[ ${#dirs[@]} -gt 0 ] || dirs=("$HOME/agent-os" "$HOME/agent-os-staging")

key="$HOME/.ssh/agent-catalog"
mkdir -p "$HOME/.ssh"
chmod 700 "$HOME/.ssh"
if [ ! -f "$key" ]; then
  ssh-keygen -q -t ed25519 -N '' -C "agent-catalog read-only ($(hostname))" -f "$key"
  echo "made $key"
fi
# GitHub's host key, so the first fetch does not stop at a prompt.
if ! ssh-keygen -F github.com >/dev/null 2>&1; then
  ssh-keyscan -t ed25519 github.com 2>/dev/null >> "$HOME/.ssh/known_hosts"
fi

for dir in "${dirs[@]}"; do
  env="$dir/.env"
  if [ ! -f "$env" ]; then
    echo "skip $dir (no .env)"
    continue
  fi
  sed -i.bak '/^CATALOG_REPO=/d' "$env" && rm -f "$env.bak"
  printf 'CATALOG_REPO=%s\n' "$repo" >> "$env"
  echo "set CATALOG_REPO in $env"
done

cat <<EOF

Add this public key to the catalog repo as a deploy key, read-only
(GitHub → the repo → Settings → Deploy keys → Add deploy key):

$(cat "$key.pub")

Then deploy as usual; each deploy fetches the catalog.
EOF
