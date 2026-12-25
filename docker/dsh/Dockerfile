# DeepSeek Harness (DSH) web UI in a container.
# Build context is the agent-os repository root (see compose.yaml), so the
# pinned vendor/dsh submodule is the only DSH source that goes in.
# Spec: docs/dsh_specs/dsh-docker.md
#
# One file, two images. DSH_VARIANT picks which:
#   slim (default)  DSH only: compose service `dsh`, everyone's default.
#   dev             DSH plus toolchains and language servers: compose service
#                   `dsh-dev`, for people with a coding workspace.
#                   Spec: docs/dsh_specs/dsh-coding-workspace.md (CW1, CW4).
#
#   base --> build --> slim-image --+
#     |        \ (/opt/dsh)         +--> our own files (last, change often)
#     +--> tools --> dev-image -----+
#
# The slow installs (apt, pip, npm, rustup) sit in `base` and `tools`, which
# contain none of our code, so an ordinary deploy takes them from Docker's
# build cache. `deploy.sh --refresh-base` renews them on request.

# Node version matches dsh.lock.json upstream_runtime (>=24.22.3).
ARG NODE_IMAGE=node:24.22.3-bookworm
ARG DSH_VARIANT=slim

FROM ${NODE_IMAGE} AS base

ARG PNPM_VERSION=11.28.5

# Any new value reruns every install below and in `tools`. deploy.sh
# --refresh-base sets it in .env; otherwise it stays as it is.
ARG BASE_REFRESH=

# git: some DSH build scripts read repository metadata.
# bubblewrap: DSH's preferred Linux sandbox runner for tool commands. Where the
# host blocks it, DSH uses landlock-run (built below).
# tini: forwards signals so `docker compose down` stops DSH cleanly.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git bubblewrap tini \
 && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare "pnpm@${PNPM_VERSION}" --activate

# --- DSH itself, built from the pinned submodule ---------------------------
FROM base AS build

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

# DSH's fallback sandbox runner, landlock-run. `pnpm run build` skips it, and
# without it DSH refuses every command on a Linux host where Docker's AppArmor
# profile blocks bubblewrap's mounts. Same source and warnings as DSH's own
# native/system/scripts/build.ts, but static glibc, so no musl install.
RUN dir="/opt/dsh/native/system/packages/linux-$(node -p process.arch)/bin" \
 && mkdir -p "$dir" \
 && gcc -std=c11 -Os -Wall -Wextra -Werror -static -s -o "$dir/landlock-run" \
      /opt/dsh/native/system/packages/entry/src/main.c \
 && test -x "$dir/landlock-run"

# --- Toolchains and language servers for coding workspaces -----------------
# Built from `base`, not from the DSH image, so a DSH or platform change does
# not reinstall them. Every command the coding bundles start is asserted here,
# so a broken layer fails the build instead of a person's first LSP query.
FROM base AS tools

# rustup/cargo for the shared rust toolchain below.
ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/usr/local/cargo \
    PATH=/usr/local/cargo/bin:${PATH}

# git: worktrees and the forge bundle (already in `base`).
# gh: GitHub CLI for the change-request panel (forge-github runs `gh`).
# ripgrep: fast search for agents.
# python3/pip/uv: Python toolchain.
# build-essential/cmake/ninja/gdb/clangd: C and C++ toolchain and language server.
# libstdc++-12-dev: headers clangd reads for the C++ standard library.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      git gh ripgrep python3 python3-pip python3-venv build-essential cmake ninja-build gdb clangd \
 && rm -rf /var/lib/apt/lists/*

# uv: Python package and project manager (the spec's Python toolchain).
RUN pip3 install --no-cache-dir --break-system-packages uv

# Node language server. Node 24 and pnpm are already in `base`.
RUN npm install -g --no-fund --no-audit typescript-language-server typescript pyright

# Rust stable toolchain with rust-analyzer. rustup refuses to run as root with
# RUSTUP_HOME/CARGO_HOME pointing into a non-root-owned folder, and the
# container runs as node, so install as root into /usr/local and make the
# toolchain readable by node.
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs -o /tmp/rustup-init.sh \
 && sh /tmp/rustup-init.sh -y --no-modify-path --profile minimal --default-toolchain stable \
 && rustup component add rust-analyzer \
 && rm -f /tmp/rustup-init.sh \
 && chmod -R a+rX /usr/local/rustup /usr/local/cargo

# Fail the build when a tool the coding bundles start is missing.
# Spec: "git and gh are required in every coding container", language servers
# listed in Verification.
RUN for bin in git gh rg python3 uv cargo rustc \
      typescript-language-server pyright-langserver rust-analyzer clangd \
      gcc g++ cmake ninja gdb; do \
      command -v "$bin" >/dev/null 2>&1 || { echo "dsh-dev: missing $bin" >&2; exit 1; }; \
    done \
 && typescript-language-server --version >/dev/null \
 && rust-analyzer --version >/dev/null \
 && clangd --version >/dev/null \
 && git --version >/dev/null \
 && /usr/bin/gh --version >/dev/null
# pyright-langserver has no --version or --help (both exit 1), so start it the
# way the lsp bundle does and wait for its answer to an LSP `initialize`.
COPY --chmod=0644 docker/dsh/check-lsp.mjs /usr/local/lib/check-lsp.mjs
RUN node /usr/local/lib/check-lsp.mjs pyright-langserver --stdio

# CW4: wrap gh and set the Git credential helper. Real gh stays in /usr/bin.
# The wrapper and helper read the plugin from the catalog mount at runtime.
COPY --chmod=0755 docker/dsh/gh-wrapper.sh /usr/local/bin/gh
COPY --chmod=0644 docker/dsh/github.gitconfig /etc/gitconfig
ENV DSH_GITHUB_APP_REAL_GH=/usr/bin/gh
RUN test -x /usr/local/bin/gh \
 && test -x /usr/bin/gh \
 && grep -q 'github-app' /usr/local/bin/gh \
 && grep -q 'dsh-github-app' /etc/gitconfig

# --- The two variants, up to the files they share --------------------------
FROM build AS slim-image

FROM tools AS dev-image
COPY --chown=node:node --from=build /opt/dsh/ /opt/dsh/
# pnpm for the node user, fetched during the DSH build, so it needs no download.
COPY --chown=node:node --from=build /home/node/.cache/node/ /home/node/.cache/node/
USER node

FROM ${DSH_VARIANT}-image

# Our own browser icons (Josephine Learning Studio emblem) over DSH's whale, laid on the
# built web app so vendor/dsh stays an unmodified upstream pin. Same file names
# as apps/web/public, so index.html and the manifest need no change.
# See docker/dsh/brand/README.md.
COPY --chown=node:node --chmod=0644 docker/dsh/brand/*.svg docker/dsh/brand/*.png docker/dsh/brand/manifest.webmanifest /opt/dsh/apps/web/dist/

# BYOC custom-image contract (docs/dsh_specs/dsh-byoc.md): the version the
# image reports to aos-node and the platform compares with
# BYOC_MIN_CONTRACT_VERSION. Bump it only with a contract change. Declared in
# this final stage so the ARGs do not split the build cache of the installs
# and DSH build above (DR8).
ARG DSH_CONTRACT_VERSION=1
# DSH version the contract label names. Update together with the vendor/dsh
# pin and dsh.lock.json commit (dsh-update skill); the build re-checks it
# against the checked-in package below and fails if they disagree.
ARG DSH_VERSION=0.3.0-rc.4
# The image title. compose.yaml sets the coding image's title (service dsh-dev);
# both variants carry the same contract labels.
ARG DSH_IMAGE_TITLE="Agent OS DSH"

# The custom-image contract (docs/dsh_specs/dsh-byoc.md): every derived image
# inherits these labels. Fail the build if DSH_VERSION drifts from the pinned
# DSH package, so the label aos-node reports cannot be stale.
RUN test "$(node -p "require('/opt/dsh/package.json').version")" = "${DSH_VERSION}" \
 || { echo "DSH_VERSION=${DSH_VERSION} does not match /opt/dsh/package.json" >&2; exit 1; }
LABEL org.opencontainers.image.title="${DSH_IMAGE_TITLE}" \
      io.agent-os.dsh.contract-version="${DSH_CONTRACT_VERSION}" \
      io.agent-os.dsh.version="${DSH_VERSION}"

COPY --chmod=0755 docker/dsh/entrypoint.sh /usr/local/bin/dsh-entrypoint
COPY --chmod=0644 docker/dsh/healthcheck.mjs /usr/local/lib/dsh-healthcheck.mjs
# The access gate (compose service access-gate) runs from this same image.
COPY --chmod=0644 docker/access-gate/gate.mjs /usr/local/lib/access-gate.mjs
# Multi-user platform services (userd, model-proxy) also run from this image.
# 0755, not 0644: --chmod also sets the new folder's mode, which needs x.
COPY --chmod=0755 docker/platform/docker-api.mjs docker/platform/tokens.mjs docker/platform/userd.mjs docker/platform/model-proxy.mjs docker/platform/sessions.mjs docker/platform/dsh-catalog.mjs docker/platform/dsh-github-app.mjs docker/platform/github-app-admin.mjs docker/platform/workspaces.mjs docker/platform/coding.mjs docker/platform/coding-presets.mjs docker/platform/coding-guard.mjs docker/platform/image-contract.mjs docker/platform/specialists.mjs docker/platform/delegation.mjs docker/platform/workspace-icons.mjs docker/platform/agent-os-memory.mjs /usr/local/lib/platform/
COPY --chmod=0644 docker/platform/discover.patch.yml /usr/local/lib/platform/discover.patch.yml
COPY --chmod=0644 docker/platform/memory.mcp.json /usr/local/lib/platform/memory.mcp.json
COPY --chmod=0755 docker/platform/agent-os-memory /usr/local/bin/agent-os-memory

# DSH_DIRECTORY_PICKER_ROOT: the sidebar's new/open folder dialog starts here
# and cannot leave it (patch 0006). Only /workspace and DSH_HOME are mounted;
# a folder made elsewhere is lost when the container is replaced.
ENV DSH_HOME=/data/dsh-home \
    DSH_DIRECTORY_PICKER_ROOT=/workspace \
    DSH_PORT=3080
EXPOSE 3080
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/dsh-entrypoint"]
