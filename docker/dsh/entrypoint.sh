#!/bin/sh
# Start the DSH web UI inside the container.
#
# DSH refuses wildcard binds (0.0.0.0, ::), so bind the container's own
# interface address. Docker publishes that port on the Mac's 127.0.0.1 only
# (compose.yaml), and the browser's Host "localhost:<port>" passes DSH's
# loopback /api fence.
set -eu

bind_host="${DSH_BIND_HOST:-}"
launcher_patch=""
if [ -z "$bind_host" ]; then
  for addr in $(hostname -i); do
    case "$addr" in
      *.*.*.*) bind_host="$addr"; break ;;
    esac
  done
fi
if [ -z "$bind_host" ]; then
  echo "dsh-entrypoint: could not find the container IPv4 address; set DSH_BIND_HOST" >&2
  exit 1
fi
printf '%s\n' "$bind_host" > /tmp/dsh-bind-host

# compose passes unset provider settings as empty strings; DSH treats an empty
# DEEPSEEK_BASE_URL as an invalid URL, so drop empty ones.
for var in DEEPSEEK_BASE_URL DEEPSEEK_API_KEY; do
  eval "val=\${$var-}"
  [ -n "$val" ] || unset "$var"
done

mkdir -p "$DSH_HOME"
# DSH guards writes to files in its home (.credentials.yaml and others) with a
# `<file>.lock` holding the writer's pid, and takes a lock over only when that
# pid is gone. A container stopped mid-write leaves the lock behind, and in
# the next container the same pid (DSH is always about pid 7) is alive, so
# DSH waits on itself, times out and starts without its login token: every
# request answers 401. Nothing in this container has started DSH yet, so any
# lock here is stale. Only this container mounts this home.
for lock in "$DSH_HOME"/*.lock "$DSH_HOME"/.*.lock; do
  [ -f "$lock" ] || continue
  rm -f "$lock"
  echo "dsh-entrypoint: removed stale lock ${lock##*/}" >&2
done
public_port="${DSH_PUBLIC_PORT:-$DSH_PORT}"
# DSH_PUBLIC_URL: the address people open, for example behind Cloudflare
# Tunnel. DSH_TRUSTED_HOSTS: space-separated host names DSH's /api fence
# should accept besides localhost (the tunnel's public name).
public_url="${DSH_PUBLIC_URL:-http://localhost:${public_port}/}"
for trusted in ${DSH_TRUSTED_HOSTS:-}; do
  set -- "$@" --trusted-host "$trusted"
done
# On the multi-user platform (docs/dsh_specs/dsh-per-user.md) userd sets
# OLLAMA_BASE_URL and OLLAMA_MODEL: add the server's Ollama as a model route
# and make it the default for new chats. DeepSeek stays selectable. A --patch
# overlay sits above the profile, so these two entries are not editable in
# the UI; picking a model per chat still works.
if [ -n "${OLLAMA_BASE_URL:-}" ] && [ -n "${OLLAMA_MODEL:-}" ]; then
  patch=/tmp/agent-os-platform.patch.yml
  cat > "$patch" <<EOF
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      ollama:
        displayName: Ollama (server GPU)
        api: openai-completions
        baseURL: '${OLLAMA_BASE_URL}'
        apiKeyEnv: OLLAMA_API_KEY
        defaultContextWindow: ${OLLAMA_CONTEXT_LENGTH:-16384}
        models:
          - id: '${OLLAMA_MODEL}'
            name: '${OLLAMA_MODEL} (local)'
            contextWindow: ${OLLAMA_CONTEXT_LENGTH:-16384}
            maxTokens: 8192
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: ollama
    model: '${OLLAMA_MODEL}'
EOF
  # A launcher flag: it must come right after the profile name (below).
  launcher_patch="$patch"
  echo "dsh-entrypoint: default model ollama/${OLLAMA_MODEL}" >&2
fi
catalog_patch=""
if [ -n "${DSH_CATALOG_PATCH:-}" ] && [ -s "$DSH_CATALOG_PATCH" ]; then
  catalog_patch="$DSH_CATALOG_PATCH"
  echo "dsh-entrypoint: catalog plugins patch ${catalog_patch}" >&2
fi
# W5: turn Discover on with the catalog index only. Applied whenever the
# catalog is mounted, even when plugins.patch.yml is empty.
discover_patch=""
if [ -n "${DSH_CATALOG_PATCH:-}" ] || [ -n "${DSH_BUNDLED_SKILL_DIR:-}" ]; then
  discover_patch="${DSH_DISCOVER_PATCH:-/usr/local/lib/platform/discover.patch.yml}"
  if [ -s "$discover_patch" ]; then
    echo "dsh-entrypoint: discover overlay ${discover_patch}" >&2
  else
    echo "dsh-entrypoint: discover overlay missing; starting without Discover" >&2
    discover_patch=""
  fi
fi
# @jolearningusa/dsh-catalog, when the mounted catalog checkout has it.
# The prepare step may read DSH_CATALOG_TOKEN_FILE and delete it. It does not
# read CATALOGD_TOKEN. Unset that variable before DSH starts so the plugin
# and the agent process do not inherit the admin token.
catalog_plugin_patch=""
if [ -f /usr/local/lib/platform/dsh-catalog.mjs ]; then
  if catalog_plugin_patch="$(node /usr/local/lib/platform/dsh-catalog.mjs prepare)"; then
    :
  else
    echo "dsh-entrypoint: catalog plugin prepare failed; starting without it" >&2
    catalog_plugin_patch=""
  fi
fi
unset CATALOGD_TOKEN
if [ -n "$catalog_plugin_patch" ]; then
  echo "dsh-entrypoint: catalog harness plugin patch ${catalog_plugin_patch}" >&2
fi
# W3: specialist presets rendered by userd into the person's DSH home.
specialists_patch=""
if [ -s "${DSH_HOME}/agent-os-specialists.patch.yml" ]; then
  specialists_patch="${DSH_HOME}/agent-os-specialists.patch.yml"
  echo "dsh-entrypoint: specialists patch ${specialists_patch}" >&2
fi
# CW1: coding bundles (LSP, worktrees/change requests, persistent terminals)
# rendered by userd when the person has a coding workspace. Absent for a
# person with only general workspaces, so none of those rows load (AC-6).
# CW4: load @jolearningusa/dsh-github-app only when that coding patch exists.
coding_patch=""
if [ -s "${DSH_HOME}/agent-os-coding.patch.yml" ]; then
  coding_patch="${DSH_HOME}/agent-os-coding.patch.yml"
  echo "dsh-entrypoint: coding bundles patch ${coding_patch}" >&2
fi
# CW4a: the platform GitHub App's Client ID (or "off" for a person the admin
# did not allow), as an override of the github-app row. Last layer, so it
# reaches the row whether the coding patch, Discover or the catalog added it.
github_patch=""
if [ -s "${DSH_HOME}/agent-os-github.patch.yml" ]; then
  github_patch="${DSH_HOME}/agent-os-github.patch.yml"
  echo "dsh-entrypoint: github app patch ${github_patch}" >&2
fi
if [ -f /usr/local/lib/platform/dsh-github-app.mjs ]; then
  if node /usr/local/lib/platform/dsh-github-app.mjs prepare; then
    :
  else
    echo "dsh-entrypoint: github-app prepare failed; GitHub actions fail closed" >&2
  fi
fi
echo "dsh-entrypoint: binding ${bind_host}:${DSH_PORT}; open ${public_url}" >&2

# Run from /workspace so the agent's default working directory is the
# mounted workspace, not the DSH install. tsx is loaded by absolute path
# because Node resolves --import from the current directory. tsx also reads
# tsconfig.json from the current directory for DSH's package path aliases
# (without them @deepseek-ai/cordis resolves to the wrong build and startup
# fails), so point it at DSH's own tsconfig.
export TSX_TSCONFIG_PATH="${TSX_TSCONFIG_PATH:-/opt/dsh/tsconfig.json}"
exec node --import file:///opt/dsh/node_modules/tsx/dist/esm/index.mjs \
  /opt/dsh/apps/cli/src/bin.ts web \
  ${launcher_patch:+--patch "$launcher_patch"} \
  ${catalog_patch:+--patch "$catalog_patch"} \
  ${catalog_plugin_patch:+--patch "$catalog_plugin_patch"} \
  ${discover_patch:+--patch "$discover_patch"} \
  ${specialists_patch:+--patch "$specialists_patch"} \
  ${coding_patch:+--patch "$coding_patch"} \
  ${github_patch:+--patch "$github_patch"} \
  --host "$bind_host" --port "$DSH_PORT" --no-open \
  --public-url "$public_url" \
  "$@"
