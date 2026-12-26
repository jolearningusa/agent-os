# One DSH per person (platform slice M1)

Status: Implemented · Owner: Claude (thread "Give each signed-in person their own DSH") ·
Related: [Multi-user agent platform on DSH](dsh-multi-user-platform.md) (layer 1 and 3, slice M1),
[Deploy DSH to a home server](dsh-server-deploy.md),
[DSH in Docker Compose](dsh-docker.md)

Date: 2026-12-14.

## Purpose

Before this slice, everyone who passed Cloudflare Access at
`agent-w.jolearning.com` shared one DSH: one chat history, one workspace and
one agent. Now each signed-in person gets their own DSH container, started
when they first open the site and stopped when they are idle, with their own
files, chats and network. Everyone uses the server's one DeepSeek key through
a proxy that counts tokens per person and never hands the key to a person's
container. A small local model (Qwen3 8B on the server's GPU, through Ollama)
is every person's default for trying things out. DeepSeek can still be picked
per chat.

## Decisions (user, 2026-12-14)

- Login stays **Cloudflare Access** (Google, `@jolearning.com`). The platform
  spec's GitHub OIDC gateway is not built. The access gate trusts the verified
  Access email. Anyone who passes Access gets a workspace on first visit.
  `PLATFORM_ALLOWED_EMAILS` can narrow that to a list.
- One shared DeepSeek key for everyone, through `model-proxy`, which counts
  usage per person. This is the first piece of the privacy gateway (sandboxes
  spec, layer B).
- **Ollama on the server's NVIDIA GPU** with a Qwen model of about 8B is every
  person's default model. DeepSeek stays selectable.
- Delivered as a stack of small PRs on top of the server deploy PR (79).

## How it differs from the platform spec (M1)

| Platform spec | This slice | Why |
|---|---|---|
| FastAPI gateway with GitHub login, `users`/`teams` tables in Postgres | The existing `access-gate` (Node, no dependencies) gains a per-person mode. Users are an email-to-id file, `users/registry.json` | Cloudflare Access already logs people in. Postgres comes with M2 (session index). |
| Named Docker volumes `dsh-home-<id>`, `ws-<id>` | Host folders `<PLATFORM_USERS_DIR>/<id>/home` and `/workspace` (mode 700) | The "acceptable alternative" from the spec. It matches the single-DSH layout and is easy to back up and to mount read-only for the M2 indexer. |
| Gateway logs in to DSH with the tokenized URL from the container log | The gate signs DSH's browser cookie with that person's browser-session secret, which userd reads from the person's home | Same method the single-person gate already uses (PR 79). No token is ever in a log or a browser. |
| `users-net` network | One network per person, `agent-os-u-<id>` | Containers on one bridge can reach each other. One network each, joined only by the gate and the proxy, keeps people apart. |
| Image `ghcr.io/...:<sha>` | `agent-os-dsh:local`, built on the server by `deploy.sh` | CI image builds are still later M0 work. Running containers keep their image until they stop (AC-7 holds). |

## Architecture

```text
browser ─► Funnel (agent-cloud) ─► access-gate:8080
                                             │ email ─► userd: POST /ensure
                                             │          (registry, start dsh-<id>)
                                             ▼
                              dsh-<id>:3080  (network agent-os-u-<id>)
                                │  DEEPSEEK_API_KEY / OLLAMA_API_KEY = aos1.<id>.<hmac>
                                ▼
                              model-proxy:8090 ──► api.deepseek.com (real key added)
                                              └──► ollama:11434 (qwen3:8b on the GPU)
                                              └──► usage.jsonl (per person, no content)
```

| Service | Holds | Reachable from |
|---|---|---|
| `access-gate` | `USERD_TOKEN` | `funnel` on the compose network (public `:8080`); tailnet `:8081` on host loopback only |
| `userd` | The Docker socket, `USERD_TOKEN`, `MODEL_PROXY_SECRET` | The `agent-os` network only; every call except `/health` needs the bearer token |
| `model-proxy` | The real `DEEPSEEK_API_KEY`, `MODEL_PROXY_SECRET` | `agent-os` and every person's network |
| `ollama` | Model files (volume `ollama-models`) | `agent-os` only, so only through the proxy |
| `dsh-<id>` | A per-person model token, that person's two folders | Its own network only |

## Interfaces

### userd (`docker/platform/userd.mjs`)

| Call | Result |
|---|---|
| `POST /ensure {email}` | `200 {id, state}` with `state` one of `ready`, `starting`, `capacity_full`, `failed`; `403 {error: not_invited}` |
| `GET /users/{id}/browser-secret` | `200 {secret}` once ready, else `409` |
| `POST /users/{id}/activity` | `204`. The gate calls it every 60 s while a WebSocket is open. |
| `POST /users/{id}/stop` | `202`. Stops and removes the container and its network. Folders stay. |
| `GET /users` | People, state, image, last activity |
| `GET /usage?days=30` | Tokens per person per day, from the proxy's usage file |

Container per person: name `dsh-<id>`, limits `USERD_CPUS` (2),
`USERD_MEMORY_MB` (3072, no swap) and `USERD_PIDS` (512). It runs non-root
with all capabilities dropped and `no-new-privileges`. The seccomp and
masked-path exceptions stay, the same as the single `dsh` service, until tool
work moves into sandboxes (M4). Restart policy is `on-failure`, 3 times. A
container that crashed in the last 60 s reports `failed` and is not restarted
in a loop.

A new person's home gets a `storages/workspace.json` with one workspace,
`/workspace`, so the first chat needs no folder picking and lands in the
persistent folder (the old shared DSH's only workspace was `/home/node`, which
a container restart wipes).

**One start per person.** `POST /ensure` calls for the same person that
arrive while a start is being set up share that one start: the first request
does the checks and starts the container; the others wait for those checks
and get the same answer (`starting` if a start began, or the first request's
result). A second `start()` never runs for the same person, so a page that
sends several requests at once (or a reload) cannot remove and recreate the
container that was just started. This holds for every image: slim, `dsh-dev`,
and a custom image. `GET /users` and `/browser-secret` report `starting` for
a container that is being created.

#### Where workspaces live

`/workspace` is the project home: every workspace is a folder in it (or
`/workspace` itself for older accounts). Chats and settings stay in
`/data/dsh-home`. Those two mounts are the only writable places that outlive
the container, and userd removes the container on an idle stop, a deploy or
a settings change. DSH's own new/open folder dialog started in the account's
home directory (`/home/node`), so a workspace made there kept its sidebar
entry but lost its folder, and every turn failed with
`working-directory: directory does not exist` (seen 2026-12-24).

The image therefore sets `DSH_DIRECTORY_PICKER_ROOT=/workspace`, read by
`docker/dsh/patches/0006-agent-cloud-workspace-root.patch`. The dialog opens
in `/workspace`, lists the folders already there, and refuses to list or
create anything outside it, including through a symlink. This keeps people
out of folders that are not saved; it is not a security boundary, because
the agent's own shell still reaches the whole container. Workspaces already
registered outside `/workspace` are not moved.

![The dialog opens in /workspace and lists its folders](img/workspace-folder-after.png)

![A path outside /workspace is refused](img/workspace-folder-refused.png)

Idle: every 30 s, userd stops a container when there has been no gate
activity **and** no write under the person's home for `USERD_IDLE_MINUTES`
(30). The same pass rejoins the gate and the proxy to every running person's
network, because a deploy recreates them without those links.

### model-proxy (`docker/platform/model-proxy.mjs`)

- Accepts `x-api-key` or `Authorization: Bearer`. The token is
  `aos1.<id>.<first 32 chars of base64url HMAC-SHA256(MODEL_PROXY_SECRET, "model:<id>")>`,
  so it needs no table, and a DSH cannot claim another id.
- `/ollama/*` goes to `OLLAMA_URL` with no key. For streamed chat it adds
  `stream_options.include_usage` so Ollama reports tokens. Every other path
  goes to `https://api.deepseek.com` with the real key in both headers.
- Writes one JSON line per POST to `USAGE_FILE`: time, person id, route,
  model, status, milliseconds, input, output and cache-read tokens. It never
  stores prompt or reply text.

### Per-person DSH model settings (`docker/dsh/entrypoint.sh`)

When userd sets `OLLAMA_BASE_URL` and `OLLAMA_MODEL`, the entrypoint writes a
`--patch` overlay with two entries:

- `llm-pi-ai`: a route `ollama` (`openai-completions`, the proxy's
  `/ollama/v1`, key from `OLLAMA_API_KEY`) with the one model.
- `agent-default-model`: `ollama` / `OLLAMA_MODEL`.

`DEEPSEEK_BASE_URL` points at the proxy, so the built-in DeepSeek route keeps
working and stays in the model picker. Because an overlay sits above the
profile, those two settings are read-only in the DSH settings UI. A person
can still pick DeepSeek for any chat.

The same entrypoint loads `@jolearningusa/dsh-catalog` into the web profile
when the catalog checkout contains it. `userd` may hold `CATALOGD_TOKEN` for
`catalogd`, but it does not put that variable in the person's container. It
bind-mounts a directory at `/run/agent-os/catalog-secret` whose `token`
file holds the bearer, and the entrypoint unlinks that file after a
loopback forwarder has read it. Only the platform images (`USERD_IMAGE`,
`USERD_IMAGE_DEV`) get this bind; a person-chosen custom image never does,
because its entrypoint is not ours (see
[Custom coding image](dsh-coding-image.md)). See
[Catalog harness plugin in the web profile](dsh-workspaces-specialists.md#catalog-harness-plugin-in-the-web-profile).

### Ollama on the GPU

| Item | Value |
|---|---|
| Server GPU | NVIDIA RTX 2070 Super, 8 GB, driver 620 (open), NVIDIA Container Toolkit. Installed by the infra bootstrap's GPU step (jolearningusa/infra PR 2). |
| Image | `ollama/ollama:0.40.22`, GPU through `compose.gpu.yaml`, which `deploy.sh --multiuser` adds to `COMPOSE_FILE` when Docker has the `nvidia` runtime |
| Model | `qwen3:8b` (Q4_K_M, 5.2 GB, tools and thinking). `qwen3.5:9b` (6.6 GB) leaves too little room for context on 8 GB. |
| Context | 16,384 tokens, `OLLAMA_KV_CACHE_TYPE=q8_0`, flash attention. The whole model then fits on the GPU (6.3 GB). 24K spills 8% to the CPU and 32K spills 17%. |
| Measured | 67 tokens/s output and 444 tokens/s prompt on the GPU. A fresh DSH turn sends about 7,800 prompt tokens (system prompt and tools), so the first answer of a chat starts after about 18 s. |

## Configuration (`.env` on the server)

`deploy.sh --multiuser` adds these once and never prints them: `USERD_TOKEN`
and `MODEL_PROXY_SECRET` (random 32 bytes each), `DOCKER_GID`,
`PLATFORM_USERS_DIR`, `PLATFORM_USAGE_DIR`,
`PLATFORM_USERD_URL=http://userd:8070` (puts the gate in per-person mode),
`OLLAMA_MODEL=qwen3:8b`, `COMPOSE_FILE` with the GPU file, and `multiuser` in
`COMPOSE_PROFILES`. Optional: `PLATFORM_ALLOWED_EMAILS`, `USERD_MAX_RUNNING`,
`USERD_IDLE_MINUTES`, `USERD_CPUS`, `USERD_MEMORY_MB`, `USERD_PIDS`,
`OLLAMA_CONTEXT_LENGTH`, and `DSH_SINGLE_REPLICAS=0` to stop the old shared
DSH.

## Boundaries: security, privacy, data

- A person's container sees only its own two folders and its own network. It
  cannot resolve or reach other people's containers, `userd`, `ollama` or the
  host's loopback port (AC-4 evidence).
- The real DeepSeek key is only in `model-proxy`. A leaked per-person token
  works only through the proxy, only on the home network, and is counted
  against that person.
- `userd` holds the Docker socket, which is root on the host. It has no
  published port and needs a bearer token, and only the gate has that token.
- Logs carry person ids, routes, status codes and timings. They never carry
  chat text or email addresses, except in `registry.json` (mode 600, in a
  mode-700 folder).
- Trusted invited people only, until M4 removes the seccomp exception (open
  question 3 of the platform spec).

## Failure modes

| Failure | Behavior |
|---|---|
| First visit, or after an idle stop | The gate shows "Starting your workspace…", which reloads every 2 s (11 to 17 s on the server today). API calls get `503 {error: workspace_starting}`. |
| Several requests at once for a stopped person | One start only (slim, `dsh-dev` or a custom image). The others wait for its checks and get `starting` or its result; no container is created twice. |
| `USERD_MAX_RUNNING` reached | "The server is busy" page, `capacity_full` |
| DSH crashes 3 times | "Your workspace could not start" for 60 s, then the next visit retries |
| A person's container vanishes mid-session | "Lost connection to your workspace", reload. The gate forgets its cached route. |
| `userd` down | Gate shows the failed page. Running containers keep serving people whose route is cached. |
| Deploy | Gate and proxy are recreated, and userd rejoins them to people's networks within 30 s. `scripts/platform/deploy.sh` then removes every person's container still on the previous build of the platform image it was started from (`scripts/platform/restart-stale-user-dsh.sh`: slim or `dsh-dev`; a custom image, see [Custom coding image](dsh-coding-image.md), is left alone); userd starts it from the new image on their next visit, so a deploy reaches everyone at once. Homes are bind mounts, so nothing is lost; an agent turn running at that moment is cut off. A person's container also carries the address settings it was created with (`DSH_PUBLIC_URL`, `DSH_TRUSTED_HOSTS`); when userd's current settings differ (for example a new public address was added to `.env`), the person's next visit replaces the container even on the same image, because DSH would otherwise refuse the new address with `403 forbidden`. |
| Container stopped mid-write (deploy, crash) | DSH's `<file>.lock` in the home keeps the old pid, which the next container reuses (DSH is pid 7), so DSH waited on itself, timed out loading its login token and answered 401 to everyone (seen 2026-12-20). The entrypoint removes top-level `*.lock` files in `DSH_HOME` before DSH starts: no DSH runs in the container yet and only this container mounts the home. |
| No GPU runtime | Ollama runs on the CPU, slowly. `deploy.sh` says so. |
| DeepSeek key missing | Proxy answers 503 on DeepSeek routes. Ollama still works. |

## Acceptance criteria

- AC-1: Two people signing in through the gate reach two different DSH
  containers and see only their own chats. The browser never gets a DSH token.
- AC-2: A new person's first visit shows the starting page, then their DSH,
  with `/workspace` as the workspace and the local Qwen model as the default.
- AC-3: Cold start of a stopped person's DSH to `ready` is measured (5 runs)
  and reported, along with idle memory per container. The spec's target of
  p95 under 10 s is reported against.
- AC-4: From inside one person's container, other people's containers (by
  name and IP), `userd`, `ollama` and the proxy without a token are all
  unreachable or refused, and the container's env has no real key.
- AC-5: The idle reaper stops a quiet container but not one whose session
  logs are still being written. The next visit restarts it with the same
  folders.
- AC-6: Model calls through the proxy reach DeepSeek and Ollama with the
  person's token and are counted per person, with no content in the usage
  file.
- AC-7: A deploy does not restart running people's containers.
- AC-8: With `USERD_MAX_RUNNING` reached, the next person gets
  `capacity_full`, and succeeds after a stop.
- AC-9: Ollama runs `qwen3:8b` 100% on the GPU.
- AC-10: A running person's container created with other `DSH_PUBLIC_URL`
  or `DSH_TRUSTED_HOSTS` than userd's current ones is replaced on that
  person's next visit (state `starting`), and its home is kept.
- AC-11: The sidebar's new/open folder dialog opens in `/workspace`, shows
  the folders there, creates new ones there, and refuses any path outside it.
- AC-12: Several `POST /ensure` calls at once for a stopped person start one
  container (one create in the Docker API, the container still there when
  all answers arrive), both on `dsh-dev` for a coding workspace and on a
  custom image; all callers get `starting`.

## Verification

```sh
node --test docker/platform/platform.test.mjs docker/access-gate/gate.test.mjs
python3 -m unittest tests.test_access_gate tests.test_platform_deploy -v
docker compose config --quiet
scripts/platform/deploy.sh --host zxd@192.168.12.223 --ref <branch> --multiuser   # first time
scripts/platform/deploy.sh --host zxd@192.168.12.223 --ref <branch>               # later
ssh zxd@192.168.12.223 'docker exec agent-os-ollama-1 ollama ps'                   # 100% GPU
```

The unit tests cover AC-5, AC-8, the proxy (AC-6) and gate routing (AC-1,
AC-2) with a fake Docker API and fake upstreams. The PR records the server
runs for AC-1 to AC-4, AC-6, AC-7 and AC-9.

## Rollout and rollback

1. Deploy with `--multiuser` (done on johome-desktop on 2026-12-14).
2. Copy any chats that matter from the old shared DSH home
   (`~/agent-os-data/dsh-home`) into the owner's
   `~/agent-os-data/users/<id>/home`, then set `DSH_SINGLE_REPLICAS=0`.
3. Rollback: remove `PLATFORM_USERD_URL` from `.env` and redeploy. The gate
   goes back to the single shared DSH, which keeps running until step 2.
   `docker rm -f $(docker ps -aq --filter label=agent-os.role=user-dsh)` stops
   everyone's containers. Their folders stay.

## Open questions

1. Cold start is 11 to 17 s, over the 10 s target. Most of it is DSH
   compiling its TypeScript at boot (tsx). A prebuilt bundle, or keeping
   recently used containers created but stopped, are the candidates.
2. Per-person usage limits (daily token caps in the proxy) are not built.
   Counting is.
3. When a second GPU-heavy feature arrives (summaries, embeddings), the 8 GB
   card is shared. `OLLAMA_NUM_PARALLEL=1` queues requests today.
