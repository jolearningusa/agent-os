#!/usr/bin/env bash
# Remove each person's DSH container that runs an older build than the platform
# image it was started from, so the next visit starts it again from the new
# build. Spec: docs/dsh_specs/dsh-per-user.md ("Deploys and image updates") and
# docs/dsh_specs/dsh-coding-image.md (CI3).
#
# userd starts one container per person and never replaces a running one, so
# after `docker compose up -d --build` people would keep the old build (old UI,
# old icons) until they went idle. Their data lives in bind-mounted homes, so
# removing the container loses nothing; an agent turn running at that moment
# is cut off, as with any deploy. userd recreates the container on the next
# visit (the page shows "starting" for a few seconds).
#
# Each container is judged by the image it was started from (label
# agent-os.image, else Docker's image name for it):
#   - `<stack>-dsh:local` or `<stack>-dsh-dev:local`, the platform images this
#     deploy rebuilt: removed when its image id is not the current id of that
#     tag;
#   - any other image (a person's custom image, another stack's): left alone,
#     even when its tag has a newer build; the platform does not rebuild it.
#
# Usage: restart-stale-user-dsh.sh [STACK [IMAGE...]]
#   Defaults: agent-os and its two platform images, `<stack>-dsh:local` and
#   `<stack>-dsh-dev:local`. Only containers of STACK are touched (label
#   agent-os.stack; unlabeled ones are the live agent-os stack's), so a
#   staging deploy never removes a live person's container
#   (docs/dsh_specs/dsh-staging.md). IMAGE arguments must name a platform
#   image of STACK (`<stack>-dsh:...` or `<stack>-dsh-dev:...`); any other
#   name, including another stack's image, is refused before any container
#   is looked at.
set -euo pipefail

stack="${1:-agent-os}"
shift || true
if [ "$#" -gt 0 ]; then
  images=("$@")
else
  images=("${stack}-dsh:local" "${stack}-dsh-dev:local")
fi

# Current id of each platform image this deploy rebuilt (empty when not built).
# Indexed by the first argument of `case` below; bash 3.2 (macOS) has no
# associative arrays.
current=()
for image in "${images[@]}"; do
  # Prefix check written out: bash 3.2 also appends IMAGE to `name=` patterns.
  # Only the stack's own two platform images: `<stack>-dsh:<tag>` and
  # `<stack>-dsh-dev:<tag>` (a bare prefix would also let in
  # `agent-os-staging-dsh:local`, another stack's image).
  case "$image" in
    "$stack"-dsh:*|"$stack"-dsh-dev:*) ;;
    *) echo "restart-stale-user-dsh: $image is not a platform image of stack $stack" >&2; exit 2 ;;
  esac
  current+=("$(docker image inspect -f '{{.Id}}' "$image" 2>/dev/null || true)")
done

# New image id for the image a container was started from, or empty when that
# image is not one this deploy rebuilt.
fresh_for() {
  local i=0
  for image in "${images[@]}"; do
    if [ "$image" = "$1" ] && [ -n "${current[$i]}" ]; then
      printf '%s\n' "${current[$i]}"
      return 0
    fi
    i=$((i + 1))
  done
  return 0
}

removed=0
kept=0
for name in $(docker ps -a --filter label=agent-os.role=user-dsh --format '{{.Names}}'); do
  theirs="$(docker inspect -f '{{index .Config.Labels "agent-os.stack"}}' "$name" 2>/dev/null || true)"
  [ "${theirs:-agent-os}" = "$stack" ] || continue
  used="$(docker inspect -f '{{.Image}}' "$name" 2>/dev/null || true)"
  # The image the container was started from: the label userd writes at start.
  base="$(docker inspect -f '{{index .Config.Labels "agent-os.image"}}' "$name" 2>/dev/null || true)"
  if [ -z "$base" ] && [ -n "$used" ]; then
    base="$(docker inspect -f '{{.Config.Image}}' "$name" 2>/dev/null || true)"
    # No label and no name: Docker's digest reference of the image it runs.
    [ -n "$base" ] || base="$used"
  fi
  fresh="$(fresh_for "$base")"
  if [ -n "$fresh" ] && [ -n "$used" ] && [ "$used" != "$fresh" ]; then
    docker rm -f "$name" >/dev/null
    echo "removed $name (old build of $base, ${used#sha256:}); it restarts on the next visit"
    removed=$((removed + 1))
  else
    kept=$((kept + 1))
  fi
done
echo "people's DSH containers: $removed on an old build removed, $kept left alone or already current"
