#!/usr/bin/env bash
# Forced command for the CI deploy key (docs/dsh_specs/dsh-staging.md).
# setup-staging.sh copies this to ~/bin/agent-os-staging-deploy and the key's
# line in ~/.ssh/authorized_keys reads
#   restrict,command="~/bin/agent-os-staging-deploy" ssh-ed25519 ...
# so whatever the client asks to run, sshd runs only this. The client's
# command (SSH_ORIGINAL_COMMAND) may only name what to deploy: `main` or a
# 40-character commit SHA. The checkout and data folders are fixed here.
set -euo pipefail

dir="${STAGING_DIR:-$HOME/agent-os-staging}"
data="${STAGING_DATA_DIR:-$HOME/agent-os-staging-data}"
ref="${SSH_ORIGINAL_COMMAND:-main}"

if ! [[ "$ref" =~ ^(main|[0-9a-f]{40})$ ]]; then
  echo "agent-os-staging-deploy: refusing '$ref'; send main or a 40-character commit SHA" >&2
  exit 2
fi
if [ ! -x "$dir/scripts/platform/deploy.sh" ]; then
  echo "agent-os-staging-deploy: $dir is not set up; run scripts/platform/setup-staging.sh on this server first" >&2
  exit 1
fi
# The checkout's own deploy.sh fetches $ref and checks it out before building.
exec "$dir/scripts/platform/deploy.sh" --ref "$ref" --dir "$dir" --data-dir "$data"
