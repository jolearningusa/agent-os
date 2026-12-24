# DeepSeek Harness (DSH) web UI in a container.
# Build context is the agent-os repository root (see compose.yaml), so the
# pinned vendor/dsh submodule is the only DSH source that goes in.
# Spec: docs/dsh_specs/dsh-docker.md

# Node version matches dsh.lock.json upstream_runtime (>=24.22.3).
ARG NODE_IMAGE=node:24.22.3-bookworm
FROM ${NODE_IMAGE}

ARG PNPM_VERSION=11.28.5

# git: some DSH build scripts read repository metadata.
# bubblewrap: DSH's preferred Linux sandbox runner for tool commands.
# tini: forwards signals so `docker compose down` stops DSH cleanly.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git bubblewrap tini \
 && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare "pnpm@${PNPM_VERSION}" --activate

WORKDIR /opt/dsh
COPY --chown=node:node vendor/dsh/ /opt/dsh/
RUN chown node:node /opt/dsh
USER node

# The image has no .git (.dockerignore), so DSH's build cannot run
# `git rev-parse HEAD`; give it the pinned commit from dsh.lock.json instead.
COPY dsh.lock.json /tmp/dsh.lock.json

# DSH_GATE_CONCURRENCY: DSH runs its type checks in parallel, one per CPU;
# on Docker Desktop's default 8 GB VM that gets tsc OOM-killed. Two workers fit.
ARG DSH_GATE_CONCURRENCY=2

# CI=true skips DSH's lefthook git-hook install (developer-only, and the copy
# has no .git), the same way scripts/dsh/deploy_dsh.py installs on a Mac.
# Agent Cloud branding inside the app: our patches to vendor/dsh (sidebar and
# empty-chat logo, sidebar name). `git apply` fails the build if a DSH bump
# moved the patched lines. See docker/dsh/patches/README.md.
COPY --chown=node:node docker/dsh/patches/ /tmp/dsh-patches/
RUN for p in /tmp/dsh-patches/*.patch; do git apply --verbose "$p" || exit 1; done

# DSH_CLIENT_TITLE: the browser tab title (DSH's default is "DSH Local Build").
ARG DSH_CLIENT_TITLE="Agent Cloud"
RUN CI=true pnpm install --frozen-lockfile \
 && DSH_CLIENT_COMMIT_HASH="$(node -p "require('/tmp/dsh.lock.json').commit")" \
    DSH_CLIENT_TITLE="${DSH_CLIENT_TITLE}" \
    DSH_GATE_CONCURRENCY="${DSH_GATE_CONCURRENCY}" pnpm run build

# Our own browser icons (Josephine Learning Studio emblem) over DSH's whale, laid on the
# built web app so vendor/dsh stays an unmodified upstream pin. Same file names
# as apps/web/public, so index.html and the manifest need no change.
# See docker/dsh/brand/README.md.
COPY --chown=node:node --chmod=0644 docker/dsh/brand/*.svg docker/dsh/brand/*.png docker/dsh/brand/manifest.webmanifest /opt/dsh/apps/web/dist/

COPY --chmod=0755 docker/dsh/entrypoint.sh /usr/local/bin/dsh-entrypoint
COPY --chmod=0644 docker/dsh/healthcheck.mjs /usr/local/lib/dsh-healthcheck.mjs
# The access gate (compose service access-gate) runs from this same image.
COPY --chmod=0644 docker/access-gate/gate.mjs /usr/local/lib/access-gate.mjs
# Multi-user platform services (userd, model-proxy) also run from this image.
# 0755, not 0644: --chmod also sets the new folder's mode, which needs x.
COPY --chmod=0755 docker/platform/docker-api.mjs docker/platform/tokens.mjs docker/platform/userd.mjs docker/platform/model-proxy.mjs docker/platform/sessions.mjs docker/platform/dsh-catalog.mjs docker/platform/dsh-github-app.mjs docker/platform/workspaces.mjs docker/platform/coding.mjs docker/platform/coding-presets.mjs docker/platform/coding-guard.mjs docker/platform/specialists.mjs docker/platform/delegation.mjs docker/platform/workspace-icons.mjs docker/platform/agent-os-memory.mjs /usr/local/lib/platform/
COPY --chmod=0644 docker/platform/discover.patch.yml /usr/local/lib/platform/discover.patch.yml
COPY --chmod=0644 docker/platform/memory.mcp.json /usr/local/lib/platform/memory.mcp.json
COPY --chmod=0755 docker/platform/agent-os-memory /usr/local/bin/agent-os-memory

ENV DSH_HOME=/data/dsh-home \
    DSH_PORT=3080
EXPOSE 3080
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/dsh-entrypoint"]
