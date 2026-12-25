# DSH in Docker Compose

Status: Draft · Owner: Claude (thread "Run DSH in Docker on Mac") · Related:
[DSH local end-to-end test environment](dsh-local-e2e.md),
[Mac deploy script](../../scripts/dsh/deploy_dsh.py)

## Purpose

Run the DSH web UI on the developer's Mac inside a container, started and
stopped with `docker compose` the same way the zhao5 project is run. The
container is the isolation boundary: DSH can read and write only the folders
mounted into it, and its port is reachable only from the Mac itself. DSH's
`SAFETY.md` recommends exactly this ("Prefer a disposable virtual machine,
container, or dedicated environment").

`compose.yaml` at the repository root is the single place for Agent OS local
services. DSH is the first service; later services, such as a
session-logging backend, are added beside it.

## Scope and non-goals

In scope:

- `docker/dsh/Dockerfile` builds the pinned `vendor/dsh` checkout (Node
  24.22.3, pnpm 11.28.5, `pnpm install --frozen-lockfile`, `pnpm run build`).
  The pin is upstream release `dsh-v0.3.0-rc.4` (commit `22a53e1`), mirrored
  unmodified in our fork; DSH 0.3.0-rc.4 requires Node `^24.22.3`. The same
  file builds the coding image with `DSH_VARIANT=dev`
  ([dsh-coding-workspace.md](dsh-coding-workspace.md), CW1).
- `compose.yaml` service `dsh`: web UI on `127.0.0.1:3080`, chat history in a
  host folder, one mounted workspace, healthcheck, restart policy, log
  rotation, shared `agent-os` network.
- `.env.example` for ports, folders, and the model provider.

Non-goals:

- No other services yet (session logging, aggregator UI). The layout leaves
  room for them.
- No GPU in the container. Ollama keeps running natively on the Mac and DSH
  reaches it at `host.docker.internal:11434`.
- No change to DSH source and no change to the native `deploy_dsh.py` path,
  which stays supported.
- No network egress filtering in this slice (see "Open questions").

## User flow

```sh
git submodule update --init vendor/dsh
cp .env.example .env          # optional: ports, folders, model provider
docker compose up -d --build  # first build takes several minutes
open http://localhost:3080/
docker compose logs -f dsh
docker compose down           # data in the host folders is kept
```

## Interfaces

| Item | Value |
|---|---|
| Service | `dsh`, image `agent-os-dsh:local`, compose project `agent-os` |
| Port | `127.0.0.1:${DSH_PORT:-3080}` → container `3080` |
| DSH home (sessions, settings) | `${DSH_HOME_DIR:-./.local/docker/dsh-home}` → `/data/dsh-home` |
| Workspace (only writable host folder) | `${DSH_WORKSPACE:-./.local/docker/workspace}` → `/workspace` |
| Model | `DEEPSEEK_BASE_URL`, `DEEPSEEK_API_KEY` from `.env`, or set in the DSH UI |
| Network | `agent-os` bridge network; other services reach DSH at `http://dsh:3080` |

### Binding inside the container

DSH refuses wildcard binds (`0.0.0.0`, `::`) because the web profile can run
code. The entrypoint binds the container's own IPv4 address instead, and
Docker publishes it on the Mac's loopback only. The browser sends
`Host: localhost:3080`, which DSH's `/api` trust fence accepts as loopback.
`--public-url http://localhost:<port>/` makes DSH print the URL the user
actually opens.

### Agent Cloud branding

The image brands DSH as **Agent Cloud** with the Josephine Learning Studio
emblem, without forking `vendor/dsh`:

- Browser icons and install name: `docker/dsh/brand/` (favicons, touch and
  PWA icons, `manifest.webmanifest` named "Agent Cloud") is copied over
  `apps/web/dist/` after the build, keeping DSH's file names.
- Tab title: the build sets `DSH_CLIENT_TITLE=Agent Cloud` (Docker build arg).
- Logo and name inside the app: `docker/dsh/patches/0001-agent-cloud-brand.patch`
  is applied with `git apply` before the build. It makes DSH's
  `ui-brand-official` package fill the `sidebar.brand.mark`,
  `sidebar.brand.name` and `conversation.hero.brand.mark` slots with the
  emblem and the name in every build profile. A DSH bump that moves those
  lines fails the build at `git apply`; regenerate the patch
  (`docker/dsh/patches/README.md`).

The empty-chat headline and its "preview" badge are DSH's own text and are
unchanged. Since DSH 0.3.0-rc.4, `ui-brand-official` also frames the blank
home with DSH's click-triggered pixel whale (`conversation.hero.frame`); the
patch keeps that layer.

Screenshots on DSH 0.3.0-rc.4 (2026-12-19): [home](img/dsh-0.3.0-rc4-home.png),
[Harness plugins](img/dsh-0.3.0-rc4-harness-plugins.png). Screenshots of the built app (2026-12-15): [dark, Chinese](img/agent-cloud-dark.png),
[light, English](img/agent-cloud-light.png).

## Boundaries: security, privacy, data

- Loopback publish only; nothing on the LAN reaches DSH.
- The container sees only the two mounted folders. The Mac home folder, SSH
  keys, and other projects are not mounted.
- The container runs as the unprivileged `node` user with all Linux
  capabilities dropped and `no-new-privileges`.
- DSH runs each agent shell command under bubblewrap. Docker's default
  seccomp filter and masked `/proc` paths block bubblewrap, so the service sets
  `seccomp:unconfined` and `systempaths=unconfined` (user decision
  2026-12-12). Under either sandbox runner, commands can write only
  `/workspace` and temp areas; the DSH install is read-only. The container is
  the outer boundary.
- On a Linux host with AppArmor (the Ubuntu home server), Docker's
  `docker-default` profile also blocks bubblewrap's mounts
  (`bwrap: Failed to make / slave: Permission denied`). DSH then falls back to
  its Landlock runner, `landlock-run`, which needs no mounts and no change to
  the AppArmor profile. DSH's `pnpm run build` does not build it, so the
  Dockerfile compiles it from the pinned source
  (`native/system/packages/entry/src/main.c`). Docker Desktop has no AppArmor,
  so bubblewrap still works there. Landlock limits file writes like bubblewrap
  does, but it does not give commands their own process list.
- No secrets in the repository: `.env` and `.local/docker/` are gitignored.

## Failure modes

| Failure | Behavior |
|---|---|
| Submodule not initialized | Build fails at `pnpm install` (no `package.json`). |
| No IPv4 address found | Entrypoint exits with a message asking for `DSH_BIND_HOST`. |
| Port 3080 in use on the Mac | `docker compose up` fails; set `DSH_PORT`. |
| DSH not serving (5xx or no answer on `/`) | Healthcheck marks the container `unhealthy`; `restart: unless-stopped` restarts it if the process exits. |
| Neither bubblewrap nor Landlock works | DSH refuses every agent command, and the chat's Environment panel says "Git information could not be read". No unconfined fallback. |
| Ollama not running on the Mac | DSH reports a provider connection error in the chat. |

## Acceptance criteria

- AC-1: `docker compose config --quiet` succeeds and the published port binds
  `127.0.0.1` only.
- AC-2: `docker compose up -d --build` on the Mac Studio builds the image and
  the `dsh` container reaches `healthy`.
- AC-3: `curl http://localhost:3080/` from the Mac answers (401 without the
  login token, 303 with it), and the port is not reachable from the LAN
  address.
- AC-6: Inside the container, the bubblewrap probe exits 0, a write to
  `/workspace` succeeds, and a write to `/opt/dsh` fails as read-only.
- AC-7: With Docker's default AppArmor profile on Ubuntu, where the bubblewrap
  probe fails, `landlock-run --probe` exits 0 and a command run by DSH can
  write `/workspace` but not `/opt/dsh`.
- AC-4: A chat sent through the UI with Ollama on the Mac gets a reply, and a
  session file appears under `DSH_HOME_DIR` on the Mac.
- AC-5: `docker compose down` stops the container; the host folders keep the
  session.

## Verification

```sh
python3 -m unittest tests.test_dsh_docker -v
docker compose config --quiet
docker compose up -d --build && docker compose ps
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:3080/   # 401 without token
docker compose down
```

## Rollout and rollback

1. This spec, the Dockerfile, entrypoint, `compose.yaml`, and a static test.
2. Verify AC-2 to AC-5 on the Mac Studio and attach the output to the PR.
3. Later: a session-logging service beside `dsh` in `compose.yaml`.

Rollback: `docker compose down`, `docker image rm agent-os-dsh:local`, revert
the PR. Data in the host folders stays until deleted by hand.

## Open questions

1. Should the `dsh` service be cut off from the internet (an `internal`
   network plus an egress proxy that only allows Ollama and chosen model
   APIs)? Deferred until a model and tool list is settled.
2. Should the image be built in CI? It needs `cdn.sheetjs.com`, which some
   sandboxes block.
