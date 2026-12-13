# Multi-user agent platform on DSH

Status: Draft · Owner: Claude (thread "Write spec for multi-user agent platform") · Related:
[DSH sandboxes, shared sessions and the security manager](dsh-sandboxes-sharing-security.md),
[DSH in Docker Compose](dsh-docker.md),
[DSH local end-to-end test environment](dsh-local-e2e.md)

Date: 2026-12-13. Design only: no implementation code in this change.

## In short

Several people (a household or a small team) log in to one web address and
each gets their own DSH, with their own files and chat history. Every
conversation is also written to one shared store, so one page can list all of
them. Heavy or risky work runs in throw-away sandboxes.

The platform has four layers. Two of them are already designed in
[the sandboxes spec](dsh-sandboxes-sharing-security.md); this spec adds the
other two and the deployment:

| Layer | What it does | Where it is designed | New code |
|---|---|---|---|
| 1. Gateway | Login, users and teams, routes each person to their own DSH, one list of all conversations | **this spec** | `services/gateway` |
| 2. Shared session log | Postgres index of every session, artifacts in object storage | sandboxes spec, component 2 (T1); owner and team columns added here | indexer from that spec |
| 3. Agent OS per person | One DSH container per person, **started on demand** and stopped when idle; files on a per-person volume | **this spec** | `services/userd` |
| 4. Tool sandbox farm | Warm pool of sandboxes; each coding, build or debug job gets a fresh one | sandboxes spec, component 1 (S1, S2); per-person quotas added here | `sandboxd` from that spec |

DSH itself is not changed. Each person runs the same `agent-os-dsh` image that
`compose.yaml` builds today. A person does not need their own VM: a container
per person is enough, and stronger isolation (gVisor, then microVMs) is a
runtime switch for when untrusted outsiders use it.

The platform runs on **its own VM**, not on either zhao5 machine, and deploys
itself from `main` the same way zhao5's staging does. See
[Deployment](#deployment).

## Purpose

The project goal is one UI that aggregates all agent conversations. Today DSH
runs as one container for one person on the Mac Studio, with a login token
copied from the logs. The user wants other people (family, team) to use it
too, each with their own workspace, with all sessions logged in one place and
heavy tool work pushed to a sandbox farm.

## Scope and non-goals

In scope: the gateway, per-person DSH lifecycle, how layers 2 and 4 attach to
per-person DSH, storage layout, deployment target and pipeline, rollout
slices, acceptance criteria.

Non-goals:

- Changing DSH source. All slices here work with the pinned DSH.
- Replacing DSH's web UI. The gateway proxies it; our own pages are limited to
  login, the conversation list and admin (see the parked web-ui decision in
  PR 72).
- Public sign-up or billing. Users are invited by an admin.
- Running on the zhao5 VMs (see [Deployment](#deployment)).
- Kubernetes. One VM with Docker Compose, plus containers that `userd`
  creates, is enough for tens of users.

## Options considered

### How to give each person their own agent

| Option | Isolation | Start time | Cost | Verdict |
|---|---|---|---|---|
| One DSH process for everyone | None between people: DSH is single-owner (one login token, one home) | — | Lowest | Rejected: DSH has no per-user authorization. |
| **One DSH container per person, on demand** | Container boundary; separate volumes | Seconds (measured in AC-3) | Low: idle people use nothing | **Chosen.** |
| One VM per person | Separate kernel | Tens of seconds to minutes | High: a VM per person, mostly idle | Only for hostile tenants; reachable later by swapping the `userd` backend to microVMs. |

### Where a person's files live

| Option | Speed for git/builds | Durability | Verdict |
|---|---|---|---|
| **Per-person Docker volume, nightly snapshot to object storage** | Local disk | Snapshot + VM disk snapshot | **Chosen.** |
| Object storage mounted as a filesystem (s3fs) | Slow, no real POSIX locking | High | Rejected: `git`, `pnpm` and compilers behave badly on it. |
| Host folders under one path | Local disk | Same as volume | Acceptable alternative; volumes are easier to quota and back up. |

## Architecture

```text
 browser ──HTTPS──► caddy (TLS) ──► gateway ──────────────┐
                                     │  login, users/teams │ ensure(user)
                                     │  conversation list  ▼
                                     │                   userd ── Docker API
                                     │ proxy HTTP+WS      │ create/start/stop
                                     ▼                    ▼
                       dsh-<user>  (one per person, on demand)
                        │ volumes: dsh-home-<user>, ws-<user>
                        │ model calls ─► privacy-gateway ─► model provider
                        │ tool calls (SSH) ─► sandbox farm (sandboxd, warm pool)
                        ▼
                 dsh-home-<user>/sessions (JSONL)
                        │ read-only
                        ▼
                 session-indexer ─► postgres (sessions, users, teams)
                                ─► minio (artifacts, workspace snapshots)
```

Trust zones:

- **Public edge:** `caddy` and `gateway` are the only things reachable from
  the internet. `gateway` holds no Docker socket.
- **Control plane:** `userd`, `sandboxd`, `postgres`, `minio`,
  `session-indexer`, `privacy-gateway`. Internal network only. `userd` and
  `sandboxd` are the only holders of the Docker socket.
- **Per-person DSH containers:** semi-trusted. They run the agent loop for one
  person and can see only that person's volumes.
- **Sandboxes:** untrusted, as in the sandboxes spec.

## Layer 1: gateway

A FastAPI service (the stack the user already runs in zhao5), code in
`services/gateway/`. It does four things.

### Login and users

- Login with OIDC. GitHub first (open question 2), Google later.
- Invite-only: an admin adds a GitHub login to `users`; anyone else gets
  `not_invited`.
- Gateway session: an `HttpOnly`, `Secure`, `SameSite=Lax` cookie
  `agentos_session` (random 256-bit id, row in `gateway_sessions`, 14-day
  sliding expiry). CSRF: state-changing gateway endpoints require the
  `Origin` header to equal the public origin.

### Users and teams

| Table | Main columns |
|---|---|
| `users` | `id` (`u_` + 12 base32 chars), `github_login`, `display_name`, `role` (`admin`, `member`), `status` (`active`, `disabled`), `created_at` |
| `teams` | `id` (`t_…`), `name`, `created_at` |
| `team_members` | `team_id`, `user_id`, `role` (`owner`, `member`, `viewer`) |
| `gateway_sessions` | `id`, `user_id`, `created_at`, `expires_at`, `revoked_at` |

The user id, not the GitHub login, names containers and volumes, so a renamed
GitHub account keeps its data.

What a team gives in this spec: members see each other's conversations that
the owner marked `team` in the conversation list (default `private`), and can
open read-only snapshots and artifacts through the sharing component of the
sandboxes spec. Shared team workspaces are out of scope.

### Routing to the person's DSH

Every request under `/` from a logged-in person goes to **their** DSH
container. There is no user id in the URL, so one person cannot address
another's DSH by editing a path.

1. Gateway resolves `agentos_session` to `user_id`.
2. Gateway calls `userd` `POST /users/{user_id}/ensure`. If the container is
   running it answers at once; otherwise the person sees a "starting your
   workspace" page that polls until `ready`.
3. Gateway proxies HTTP and WebSocket to `http://dsh-<user_id>:3080`.

DSH login is handled by the gateway, so people never see a DSH token:

- DSH mints a random launch token per process and accepts `?token=` once,
  answering with a `dsh-auth-*` cookie bound to the request's `Host`
  (`packages/client/connection/src/browser-auth.ts`).
- On `ready`, `userd` reads the tokenized URL that DSH prints at start from
  the container's log and returns it to the gateway only. The gateway calls it
  server-side, keeps the resulting cookie in memory per container, and adds it
  to every proxied request.
- The gateway rewrites `Host` and `Origin` to `localhost:3080`, which DSH's
  loopback `/api` fence accepts (as the compose setup already relies on), and
  strips `dsh-auth-*` cookies from responses so they never reach the browser.

If DSH's trust fence rejects the rewritten requests (checked by AC-2), the
fallback is the mount-proxy support DSH documents for `authenticatedUrl`,
still without a DSH patch.

### The conversation list

`GET /api/conversations?scope=mine|team&before=<cursor>` reads the
Postgres index (layer 2) and returns `{id, source, owner, title,
updated_at, visibility}`; a page `/conversations` shows it. Opening a DSH
conversation proxies to the owner's own DSH; opening someone else's `team`
conversation shows the read-only snapshot. `source` already allows `hermes`
and `claude-code`, which is how other agents join the list later (through the
`remote.mux` routing idea, not in this spec's slices).

## Layer 3: one DSH per person, on demand (`userd`)

A small internal service, code in `services/userd/`, that owns per-person DSH
containers. It talks to the Docker Engine HTTP API over the socket (no new
client library). It shares its Docker backend code with `sandboxd`; the two
may become one binary later.

### API (internal network, bearer token shared with the gateway)

| Call | Meaning | Success |
|---|---|---|
| `POST /users/{id}/ensure` | Create volumes if missing, start the container if stopped, return state | `200 {state, ready_at?}` |
| `GET /users/{id}` | State, image tag, started_at, last_activity | `200` |
| `POST /users/{id}/activity` | Gateway heartbeat while the person has an open request or socket | `204` |
| `POST /users/{id}/stop` | Admin or idle reaper: stop and remove the container, keep volumes | `202` |
| `GET /users/{id}/login-url` | The DSH tokenized URL of the running container | `200 {url}` |

### Container per person

| Item | Value |
|---|---|
| Name | `dsh-<user_id>` |
| Image | `ghcr.io/jolearningusa/agent-os-dsh:<git sha>` (the deployed tag) |
| Volumes | `dsh-home-<user_id>` → `/data/dsh-home`, `ws-<user_id>` → `/workspace` |
| Network | `users-net` (internal); reaches only `privacy-gateway`, `sandboxd` (later), `minio` |
| Limits (start values, tuned by AC-3) | 2 CPUs, 3 GiB memory, 512 pids |
| Security | Same as `compose.yaml` today: non-root, `cap_drop: ALL`, `no-new-privileges`; `seccomp` and `systempaths` unconfined only while DSH runs `bwrap` locally (see below) |
| Model | `DEEPSEEK_BASE_URL` = privacy-gateway; `DEEPSEEK_API_KEY` = a per-user token the privacy gateway maps to the real key, so usage is counted per person |

On the seccomp exception: `compose.yaml` turns off Docker's seccomp filter so
DSH's `bwrap` can run shell commands. On a shared VM that widens the kernel
surface for every person. Once the sandbox farm's S1 slice moves tool
execution into sandboxes, the per-person DSH no longer runs `bwrap` and
`userd` drops the exception. Until then the platform is for trusted invited
people only (open question 3).

### Lifecycle

```text
 absent ──ensure──► starting ──healthy──► ready ──idle 30 min──► stopping ──► stopped
                       │                    ▲                                    │
                       └─ fail ─► failed    └──────────── ensure ────────────────┘
```

- **Start:** `docker run` from the cached image. The container holds no state,
  so a fresh container each time is fine.
- **Ready:** the image's existing healthcheck passes and the login URL is in
  the log.
- **Idle:** no gateway activity **and** no write to the person's session
  logs for 30 minutes. The second condition keeps a long agent turn running
  after the browser tab is closed. Both are visible to `userd` without a DSH
  patch (log file modification times on the volume).
- **Stop:** `docker stop -t 30`, then remove. DSH's session logs are
  append-only, so a stop loses at most the turn in progress, which DSH marks
  interrupted on resume.
- **Capacity:** at most `USERD_MAX_RUNNING` (default 8) running containers.
  Beyond that `ensure` returns `capacity_full` and the person sees a retry
  page; the reaper stops the longest-idle container first.
- **Upgrades:** a new deploy changes the image tag. Running containers keep
  their image until they next stop; new starts use the new tag. Nobody's
  running turn is cut by a deploy. `POST /users/{id}/stop` forces it.
- **Optional warm start:** if AC-3 shows a slow cold start, `userd` keeps the
  container of each person active in the last 24 h created-but-stopped, so a
  start skips create. A pre-started anonymous spare does not help, because
  volumes are bound at create time.

### Isolation tiers

| Who uses it | Per-person DSH runtime | Sandboxes |
|---|---|---|
| Invited, trusted people (first release) | `runc` | `runc` |
| People outside the household or team | `runsc` (gVisor), after S1 | `runsc` |
| Hostile code or strict compliance | microVM backend in `userd` (Firecracker or Kata) | microVM |

## Layer 2: shared session log (additions)

The indexer, tables and artifact store are in the sandboxes spec, slice T1.
Multi-user changes:

- The indexer mounts every `dsh-home-<user_id>` read-only under
  `/homes/<user_id>`. `sessions.owner` comes from that path, never from log
  content, so a log cannot claim another owner.
- New column `sessions.visibility` (`private`, `team`), set by the owner from
  the conversation list. New column `sessions.team_id`, nullable.
- `userd` reports new volumes to the indexer through Postgres (`users`
  table); the indexer picks up new homes without a restart.

## Layer 4: tool sandbox farm (additions)

`sandboxd` and the warm pool are in the sandboxes spec. Multi-user changes:

- Each lease carries `owner = user_id`, set by the per-person DSH's lease
  wrapper from an env var that `userd` injects; `sandboxd` checks it against
  a per-container token so a DSH cannot lease as someone else.
- Per-person quotas: at most 3 concurrent leases and 6 CPU across them;
  beyond that `sandbox_quota` is returned to the tool call.
- Per-person workspaces in sandboxes mount `ws-<user_id>` only.

## Data layout

| Data | Where | Backup |
|---|---|---|
| Users, teams, gateway sessions, session index, shares | `postgres` volume `pg-data` | Nightly `pg_dump` to a bucket off the VM (zhao5's `backup-production.sh` pattern) |
| Chat history (source of truth) | `dsh-home-<user_id>` | Nightly snapshot to MinIO + VM disk snapshot |
| Files the agent works on | `ws-<user_id>` | Nightly `tar.zst` to MinIO `agentos-workspaces/<user_id>/`, keep 7 |
| Artifacts | MinIO `agentos-artifacts` | Mirrored off the VM weekly |
| Secrets (model key, OIDC secret, deploy key) | `.env` outside the checkout, and the vault from the sandboxes spec | Not in backups; in the password manager |

Deleting a user: admin action disables login at once; volumes and rows are
deleted after 30 days unless restored.

## Errors

| Code | When | The person sees |
|---|---|---|
| `not_invited` | GitHub login not in `users` | "Ask an admin to invite you." |
| `account_disabled` | `users.status = disabled` | "Your access was turned off." |
| `workspace_starting` | Container not yet `ready` | Starting page with spinner; polls every 2 s |
| `workspace_failed` | Start failed or healthcheck failed 3 times | "Your workspace could not start." plus a request id; details only in `userd` logs |
| `capacity_full` | `USERD_MAX_RUNNING` reached | "The server is busy, try again in a minute." |
| `sandbox_quota` | Per-person lease quota reached | Tool error in the DSH chat |
| `upstream_unavailable` | Proxy to DSH failed after start | "Lost connection to your workspace, reconnecting." |

Upstream exception text is never shown to the browser.

## Security and privacy

- Only `caddy` (ports 80/443) is exposed. SSH to the VM is key-only and
  limited to the deploy key and the admin.
- The gateway never stores DSH tokens on disk and never sends them to the
  browser.
- Logs are content-free by default: gateway and `userd` log user id, route,
  status and timings, never chat text, file names or tool arguments.
- A person's DSH container can reach only its own two volumes. Cross-person
  data goes only through the indexer's read-only mounts and the gateway's
  permission checks.
- Model keys and all personal-data controls follow the security manager in
  the sandboxes spec (privacy gateway, egress allow-list, secrets at the
  sandbox edge).
- No real personal data in tests: all acceptance checks use synthetic users
  (`alice-test`, `bob-test`).

## Failure modes

| Failure | Behavior |
|---|---|
| `userd` down | Running DSH containers keep serving through the gateway; new starts fail with `workspace_failed`. |
| Gateway restart | In-memory DSH cookies are lost; the gateway fetches a new login URL from `userd` on the next request. People stay logged in (gateway sessions are in Postgres). |
| One person's DSH crashes | Docker restarts it up to 3 times, then `failed`; other people are unaffected. |
| VM out of memory | Per-container memory limits make the kernel kill one container, not the host. `USERD_MAX_RUNNING` is lowered. |
| Postgres down | Login and the conversation list fail; already-proxied DSH sessions keep working until the gateway needs to re-resolve a session. |
| Bad deploy | Rollback workflow redeploys a previous green SHA (see below); running containers are untouched. |

## Deployment

### Same VM as zhao5, or a separate one?

zhao5 runs on two Alibaba Cloud ECS machines: **staging** (China region,
`staging.zhao5.net`, auto-deployed from zhao5 `main`) and **US production**
(`backtag.net`, public beta with real users, manual deploys only). Read from
zhao5's `docs/deployment/` and `.github/workflows/deploy-staging.yml`.

| Option | Verdict | Why |
|---|---|---|
| zhao5 US production ECS | **No** | Real users and printed codes depend on it. `userd` and `sandboxd` need the Docker socket, which is root on the host: a bug or a prompt-injected agent there could read zhao5's `.env` and database. Agent builds also compete for CPU and memory with the public site. |
| zhao5 staging ECS | **No** (acceptable only for a one-day demo) | Same Docker-socket exposure of zhao5 staging secrets, every zhao5 merge redeploys onto it, and it sits in the China region, where GitHub, GHCR and some model APIs are slow or blocked. |
| **New dedicated VM** | **Recommended** | Clean blast radius, sized for agents, and the deploy pipeline can be copied from zhao5 staging almost line for line. |
| Mac Studio at home behind a tunnel | Keep for development | Has the GPU for Ollama, but sleeps, depends on the home network, and exposes the home machine to other users. |

Suggested size to start: 8 vCPU, 32 GiB RAM, 200 GB SSD, Ubuntu 24.04 with
Docker Engine. That fits about 8 running people plus a small sandbox pool;
AC-3 measures the real per-person memory and the number is revised in the
PR that lands slice M1. Region follows the model provider and the users
(open question 1).

### Automatic deploy

Copy zhao5's staging pipeline, with one change: images are built in CI, not on
the VM, because the DSH build needs several GiB of RAM and network access to
package hosts.

1. A push to `main` runs CI.
2. On green CI, `deploy-platform.yml` builds `agent-os-dsh`, `gateway`,
   `userd` and `session-indexer` images, tags them with the commit SHA, and
   pushes them to GHCR.
3. The deploy job SSHes to the VM with a dedicated deploy key and a pinned
   `known_hosts` (secrets `AGENT_VM_HOST`, `AGENT_VM_PORT`,
   `AGENT_VM_USER`, `AGENT_VM_SSH_KEY`, `AGENT_VM_KNOWN_HOSTS`), sets
   `IMAGE_TAG=<sha>` and runs `docker compose -f compose.platform.yaml pull`
   and `up -d` in `/opt/agent-os`.
4. It checks `https://<domain>/health` from outside, as zhao5 does.
5. Rollback: `workflow_dispatch` with a previous green SHA.

Per-person DSH containers pick up the new image on their next start, so a
deploy never interrupts an agent turn.

New files for this (in slice M0): `compose.platform.yaml`,
`infrastructure/platform/Caddyfile`, `.github/workflows/deploy-platform.yml`,
`scripts/platform/deploy.sh`, and a setup guide
`docs/dsh_specs/dsh-platform-vm-setup.md`.

## Acceptance criteria

- AC-1: With M0 deployed, a merge to `main` puts the new SHA on the VM
  without manual steps, and `curl -sSI https://<domain>/health` returns 200;
  a rollback run to the previous SHA does the same.
- AC-2: Two synthetic users log in through GitHub and each reaches their own
  DSH without ever seeing a DSH token; the browser holds only
  `agentos_session`. A third, uninvited account gets `not_invited`.
- AC-3: Cold start of a stopped person's DSH to `ready` is measured (p50 and
  p95 over 10 starts) and reported, as is idle memory per container. Target:
  p95 under 10 s.
- AC-4: User A cannot reach user B's DSH, files or private conversations:
  forged session cookies, edited paths and direct container addresses all
  fail (checked from A's browser and from inside A's DSH container).
- AC-5: After 30 minutes with no browser activity and no session-log writes,
  the container stops; a long-running turn with the tab closed is **not**
  stopped; the next visit restarts it and the previous conversations are all
  there.
- AC-6: The conversation list shows both users' sessions to an admin
  in the same team only when marked `team`, and shows `private` ones only to
  their owner.
- AC-7: A deploy while user A has a running turn does not interrupt it; A's
  next start uses the new image tag.
- AC-8: With `USERD_MAX_RUNNING=1`, a second user gets `capacity_full`, and
  succeeds after the first is stopped.

## Verification

Each slice adds a smoke script under `scripts/platform/` with a make target
that prints the commands it runs and their results for the PR evidence:
`make platform-deploy-check` (AC-1), `make platform-auth-smoke` (AC-2,
AC-4), `make platform-lifecycle-smoke` (AC-3, AC-5, AC-7, AC-8) and
`make platform-list-smoke` (AC-6). Browser checks (AC-2, AC-6) also attach
screenshots.

## Rollout

Build order, each slice its own PR:

| Slice | What | Depends on | Gives the user |
|---|---|---|---|
| M0 | Dedicated VM, `compose.platform.yaml` with today's single `dsh` behind Caddy and an allow-list (Cloudflare Access or Caddy basic auth), auto-deploy pipeline | VM and domain | DSH reachable from anywhere, deployed automatically |
| M1 | Gateway login + `userd` + per-person on-demand DSH | M0 | Several people, each with their own DSH |
| M2 | Session indexer (sandboxes spec T1) with owners, conversation list page | M1 | One list of everyone's conversations |
| M3 | Teams, visibility, workspace and home snapshots to MinIO | M2 | Team view, backups |
| M4 | Sandbox farm (sandboxes spec D, C, S1, S2) with per-person quotas; drop the seccomp exception | M1 | Heavy work off the per-person container; safer for outsiders |
| M5 | Sharing (sandboxes spec), other agents in the list via `remote.mux` | M2, M4 | Share links, Hermes and others in one UI |

Rollback per slice: M0 by stopping the platform compose project (the Mac
setup is untouched); M1 by pointing Caddy back at the single `dsh` service;
M2 to M5 by stopping the added services. DSH's JSONL logs remain the source
of truth throughout, so no rollback needs a data migration.

## Open questions

1. **VM provider, region and domain.** Recommended: Alibaba Cloud ECS in the
   US (same account and runbooks as zhao5 production, good GitHub and model
   API reach), under a subdomain the user already owns. If most users and the
   model provider are in China, a China-region VM instead.
2. **Login provider.** Recommended: GitHub first (every first user has one),
   Google second. Same question as the sandboxes spec's open question 1.
3. **Who uses it first.** Recommended: invited household and team members
   only until M4, because per-person DSH containers run without Docker's
   seccomp filter until tool execution moves into sandboxes.
4. **Model in the cloud.** Ollama runs on the Mac Studio's GPU. Recommended:
   the cloud VM uses a hosted API (DeepSeek) through the privacy gateway; a
   tunnel back to the Mac's Ollama is possible but ties uptime to the Mac.
