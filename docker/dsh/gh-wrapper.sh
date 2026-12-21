#!/bin/sh
# dsh-dev gh wrapper. Spec: docs/dsh_specs/dsh-coding-workspace.md (CW4).
# Real gh stays at /usr/bin/gh. This script is /usr/local/bin/gh so clone,
# push, and PRs go through the GitHub App connector and run as the connected
# person. Missing plugin or grant fails closed.
set -eu
plugin="${DSH_GITHUB_APP_PLUGIN:-/opt/agent-os/catalog/repo/catalog/harness-plugins/github-app}"
wrapper="${plugin}/bin/gh"
if [ ! -f "$wrapper" ]; then
  echo "github-app: not connected; connect GitHub on the DSH Plugins page" >&2
  exit 1
fi
export DSH_GITHUB_APP_REAL_GH="${DSH_GITHUB_APP_REAL_GH:-/usr/bin/gh}"
exec node "$wrapper" "$@"
