#!/bin/sh
# Start the DSH web UI inside the container.
#
# DSH refuses wildcard binds (0.0.0.0, ::), so bind the container's own
# interface address. Docker publishes that port on the Mac's 127.0.0.1 only
# (compose.yaml), and the browser's Host "localhost:<port>" passes DSH's
# loopback /api fence.
set -eu

bind_host="${DSH_BIND_HOST:-}"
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
public_port="${DSH_PUBLIC_PORT:-$DSH_PORT}"
# DSH_PUBLIC_URL: the address people open, for example behind Cloudflare
# Tunnel. DSH_TRUSTED_HOSTS: space-separated host names DSH's /api fence
# should accept besides localhost (the tunnel's public name).
public_url="${DSH_PUBLIC_URL:-http://localhost:${public_port}/}"
for trusted in ${DSH_TRUSTED_HOSTS:-}; do
  set -- "$@" --trusted-host "$trusted"
done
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
  --host "$bind_host" --port "$DSH_PORT" --no-open \
  --public-url "$public_url" \
  "$@"
