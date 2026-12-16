#!/usr/bin/env bash
# Remove each person's DSH container that runs an older image than the
# current one, so the next visit starts it again from the new image.
# Spec: docs/dsh_specs/dsh-per-user.md ("Deploys and image updates").
#
# userd starts one container per person and never replaces a running one, so
# after `docker compose up -d --build` people would keep the old build (old UI,
# old icons) until they went idle. Their data lives in bind-mounted homes, so
# removing the container loses nothing; an agent turn running at that moment
# is cut off, as with any deploy. userd recreates the container on the next
# visit (the page shows "starting" for a few seconds).
#
# Usage: restart-stale-user-dsh.sh [IMAGE] [STACK]
#   (defaults: agent-os-dsh:local, agent-os). Only containers of STACK are
#   touched (label agent-os.stack; unlabeled ones are the live agent-os
#   stack's), so a staging deploy never removes a live person's container
#   (docs/dsh_specs/dsh-staging.md).
set -euo pipefail

image="${1:-agent-os-dsh:local}"
stack="${2:-agent-os}"
current="$(docker image inspect -f '{{.Id}}' "$image" 2>/dev/null || true)"
if [ -z "$current" ]; then
  echo "restart-stale-user-dsh: image $image not found; nothing to do"
  exit 0
fi

removed=0
kept=0
for name in $(docker ps -a --filter label=agent-os.role=user-dsh --format '{{.Names}}'); do
  theirs="$(docker inspect -f '{{index .Config.Labels "agent-os.stack"}}' "$name" 2>/dev/null || true)"
  [ "${theirs:-agent-os}" = "$stack" ] || continue
  used="$(docker inspect -f '{{.Image}}' "$name" 2>/dev/null || true)"
  if [ -n "$used" ] && [ "$used" != "$current" ]; then
    docker rm -f "$name" >/dev/null
    echo "removed $name (old image ${used#sha256:}); it restarts on the next visit"
    removed=$((removed + 1))
  else
    kept=$((kept + 1))
  fi
done
echo "people's DSH containers: $removed on an old image removed, $kept already current"
