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

The first host is a spare machine at home (the user's 64 GB Windows PC,
ideally reinstalled with Ubuntu), reached through Cloudflare Tunnel with no
open router ports, and deployed automatically from `main`. Not the Mac Studio
that holds personal files, and not the zhao5 servers. A rented server
(Hetzner) is the later move. See [Deployment](#deployment).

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
- Running on the zhao5 servers (see [Deployment](#deployment)).
- Kubernetes. One host with Docker Compose, plus containers that `userd`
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
| **Per-person Docker volume, nightly snapshot to object storage** | Local disk | Snapshot + off-host copy | **Chosen.** |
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
                 session-indexer ─► session-postgres (session index, separate instance)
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
DSH's `bwrap` can run shell commands. On a shared host that widens the kernel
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
| Users, teams, gateway sessions, shares | `postgres` volume `pg-data` | Nightly `pg_dump` copied off the host (zhao5's `backup-production.sh` pattern) |
| Session index (imported conversations) | `session-postgres` volume `session-pg-data` | Nightly `pg_dump` copied off the host; separate instance, so index downtime never stops sign-in |
| Chat history (source of truth) | `dsh-home-<user_id>` | Nightly snapshot to MinIO, copied off the host |
| Files the agent works on | `ws-<user_id>` | Nightly `tar.zst` to MinIO `agentos-workspaces/<user_id>/`, keep 7 |
| Artifacts | MinIO `agentos-artifacts` | Mirrored off the host weekly (for example to the Mac or a cloud bucket) |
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

- No port is open on the router or the host. People arrive through
  Cloudflare Tunnel to `caddy`; SSH is reachable only over Tailscale, key-only,
  for the admin and the deploy job.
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
| Host out of memory | Per-container memory limits make the kernel kill one container, not the host. `USERD_MAX_RUNNING` is lowered. |
| Postgres down | Login and the conversation list fail; already-proxied DSH sessions keep working until the gateway needs to re-resolve a session. |
| Bad deploy | Rollback workflow redeploys a previous green SHA (see below); running containers are untouched. |

## Deployment

Decision (user, 2026-12-13): start **self-hosted at home** on the user's
spare 64 GB Windows PC, **dual-booted with Ubuntu 24.04**, reached through a
tunnel with no open router ports. A
rented server (Hetzner) is the later target once outside users or 24-hour
uptime matter. The images and compose file are the same everywhere, so
moving is a redeploy plus a copy of the volumes.

### Which machine first

| Option | Verdict | Why |
|---|---|---|
| **Spare Windows PC (64 GB RAM) with Ubuntu 24.04, dual-boot (chosen)** | **Chosen** | A dedicated host: agents never share a machine with the user's personal files, keys and browser sessions. Native Docker Engine, so gVisor (`runsc`) works later for outside users, and there is no VM layer to size. 64 GB should cover about 15 running people plus a sandbox pool (AC-3 measures it). |
| Spare Windows PC kept on Windows, Docker in WSL2 | Not chosen (fallback) | Same separation from the Mac. Costs: WSL2 is a VM whose memory and disk must be set in `.wslconfig` (give it about 48 GB); it does not start on boot by itself (needs a Task Scheduler job); Windows Update reboots it; volumes live in the WSL2 virtual disk, which must be backed up as a whole; gVisor inside WSL2 is untested and may not work. Use Docker Engine inside the WSL2 Ubuntu, not Docker Desktop, so the service does not depend on a logged-in desktop. |
| Mac Studio | Development and personal use only | Already runs DSH in Docker and has the GPU for Ollama, but it is the machine with the user's personal files, SSH keys and signed-in accounts. `userd` and `sandboxd` need the Docker socket; inside Docker Desktop's VM that is not the Mac itself, but a mistaken bind mount or a Docker Desktop bug would expose the Mac. It also sleeps unless told not to. |
| zhao5 US production or staging ECS | No | Real users depend on production; the Docker socket is root on the host and would expose zhao5's `.env` and database; staging is redeployed by every zhao5 merge and sits in the China region. |
| Rented server (Hetzner CCX33, 8 vCPU, 32 GB, about $165 a month as of 2026-12) | Later | When outside users join or the service must survive home power and network outages. |

### Dual-boot setup

The platform runs only while the PC is booted into Ubuntu. **While it is in
Windows, the service is offline**: people get Cloudflare's "tunnel
unavailable" page, the deploy job fails its Tailscale step and can be re-run
later, and no data is lost (running agent turns end as they would on a
power cut). To keep that rare:

- Ubuntu is the **default boot entry** in GRUB (`GRUB_DEFAULT=0`,
  `GRUB_TIMEOUT=5`), so any unattended restart, power cut or Windows Update
  reboot comes back into Ubuntu. After a Windows update, check that the
  firmware boot order still starts GRUB, because Windows can put its own boot
  manager first.
- Install Ubuntu on its **own disk** if the PC has a second one, otherwise on
  its own partition. Docker data (`/var/lib/docker`, all volumes) lives on the
  Ubuntu ext4 filesystem, never on an NTFS partition.
- In Windows: turn off **Fast Startup** (it leaves NTFS half-hibernated and
  can block the shared disk), and have the BitLocker recovery key at hand
  before changing the boot setup.
- Clock: set Ubuntu to keep the hardware clock in local time
  (`timedatectl set-local-rtc 1`) or Windows to UTC, so the two do not fight.
- Ubuntu does not mount the Windows partitions; agents cannot see Windows
  files.
- Booting into Windows is a manual choice in the GRUB menu. The admin tells
  users first, or does it when nobody is active (the gateway's admin page
  shows running containers from M1 on).

Whichever home machine is used: turn off sleep, set the BIOS to power on
after a power loss, give it a wired connection, and keep its disk encrypted.

Model (user, 2026-12-13): the first release uses the **hosted DeepSeek
API**. Every per-person DSH calls it through the privacy gateway, which holds
the only real API key and counts usage per person. This keeps the platform
independent of the Mac being on. Ollama on the Mac Studio (over the LAN or
Tailscale) can be added later as a second provider behind the same gateway. Until the privacy
gateway exists (sandboxes spec, layer B), M0 and M1 pass one shared DeepSeek
key from the host's `.env` to each DSH container, with per-person usage not
yet counted.

Optional local model (user, 2026-12-13): the Ubuntu host has an 8 GB NVIDIA
GPU, so an `ollama` service can run there for light work, while DeepSeek
stays the main agent model.

- **What it is for:** conversation titles and summaries for the
  conversation list, PII and secret detection for the privacy gateway (so
  that text is checked without leaving the house), and embeddings for search.
  Not the main agent loop: models that fit 8 GB (about 7 to 8 billion
  parameters at 4-bit quantization, with a short context) are weaker at long
  tool-calling turns.
- **Setup:** NVIDIA driver and NVIDIA Container Toolkit on Ubuntu; an
  `ollama` compose service with a GPU reservation, on the internal network
  only, with its model files on a named volume. Reached as
  `http://ollama:11434/v1` by the privacy gateway and the indexer, never by
  people directly.
- **Slice:** after M2, when summaries are needed; an AC-3-style measurement
  records tokens per second and GPU memory for the chosen model.
- **Update (user, 2026-12-14):** Ollama came forward into M1. It runs
  `qwen3:8b` on the server's 8 GB GPU (RTX 2070 Super) and is **every
  person's default model for trying things out**, reached through the model
  proxy so usage is counted. DeepSeek stays selectable per chat. Details and
  measurements are in [One DSH per person](dsh-per-user.md).

### How people reach it

No ports are opened on the router; both options connect outward from the host.

| Option | For whom | Notes |
|---|---|---|
| **Cloudflare Tunnel** (`cloudflared` service in the compose file, pointing at `caddy`) | Family and team: they open a normal HTTPS link | Address: `agent-w.jolearning.com` (user, 2026-12-14; replaces `agent.jolearning.com` from 2026-12-13). The `-w` marks the internal working environment; a single-level name is covered by Cloudflare's free certificate. The `jolearning.com` zone must use Cloudflare DNS (nameservers moved to Cloudflare; the free plan is enough, while a CNAME-only setup without moving nameservers needs a paid Business plan). Copy every existing DNS record, especially mail (MX, SPF, DKIM), before switching nameservers. In M0, **Cloudflare Access** with an email allow-list is the login, before the gateway exists. TLS ends at Cloudflare, so Cloudflare can see traffic; acceptable for household use, revisit for outside users. |
| **Tailscale** | The admin (SSH, Postgres, MinIO consoles) and the deploy job | Everyone needs the Tailscale app, so it is not the main door for family. Nothing but the tailnet can reach SSH. |

Recommended: Cloudflare Tunnel for the web UI, Tailscale for admin and
deploys. `caddy` then listens only on the Docker network; the host exposes
no public port at all.

### Automatic deploy

The repository is public, so a self-hosted GitHub Actions runner on the home
machine is avoided: a workflow change in a pull request could run code on it.
Instead:

1. A push to `main` runs CI.
2. On green CI, `deploy-platform.yml` builds `agent-os-dsh`, `gateway`,
   `userd` and `session-indexer` on a GitHub-hosted runner (the DSH build
   needs several GiB of RAM and package-host access), tags them with the
   commit SHA and pushes them to GHCR.
3. The deploy job joins the tailnet with the official Tailscale GitHub Action
   as an ephemeral node tagged `tag:ci`. A tailnet ACL lets `tag:ci` reach
   only the host's SSH port. It SSHes with a dedicated deploy key and pinned
   `known_hosts` (secrets `PLATFORM_HOST`, `PLATFORM_SSH_KEY`,
   `PLATFORM_KNOWN_HOSTS`, `TS_OAUTH_CLIENT_ID`, `TS_OAUTH_SECRET`),
   sets `IMAGE_TAG=<sha>` and runs `docker compose -f compose.platform.yaml
   pull` and `up -d` in `/opt/agent-os`. These are the same steps as
   zhao5's staging deploy, with Tailscale in place of a public SSH port.
4. It checks `https://agent-w.jolearning.com/health` through the tunnel.
5. Rollback: `workflow_dispatch` with a previous green SHA.

Fallback if Tailscale is not wanted: a systemd timer on the host checks every
5 minutes for the newest `main` SHA with green CI and a pushed image, and
runs the same script. No inbound path at all, at the cost of up to 5 minutes
of delay.

Per-person DSH containers pick up the new image on their next start, so a
deploy never interrupts an agent turn.

New files for this (in slice M0): `compose.platform.yaml` (with
`cloudflared`), `infrastructure/platform/Caddyfile`,
`.github/workflows/deploy-platform.yml`, `scripts/platform/deploy.sh`, and a
host setup guide `docs/dsh_specs/dsh-platform-host-setup.md` covering the
Ubuntu dual-boot install, Cloudflare Tunnel and Tailscale.

### Moving to a rented server later

Same compose file and images. Steps: provision Ubuntu, install Docker and
Tailscale, `docker run` a one-off copy of every named volume and the
`pg_dump` to the new host, point the Cloudflare Tunnel at it, change
`PLATFORM_HOST`. Downtime is the copy time.

## Acceptance criteria

- AC-1: With M0 deployed, a merge to `main` puts the new SHA on the host
  without manual steps, and `curl -sSI https://agent-w.jolearning.com/health` returns 200;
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

### Immediate priority: staging and personal conversation acceptance

2026-12-16 decision: validate staging and the personal conversation list on the
home server before extending the platform to a shared index or team views.
[Staging](dsh-staging.md) shipped in [#93](https://github.com/jolearningusa/agent-os/pull/93)
and now uses Tailscale and the existing GPU Ollama after [#94](https://github.com/jolearningusa/agent-os/pull/94).
The author reported the staging UI and gate working on the server after the
[#95](https://github.com/jolearningusa/agent-os/pull/95) login fix, with the same
seven live container IDs. A [push-triggered staging deployment](https://github.com/jolearningusa/agent-os/actions/runs/49747573727)
also passed. The checks below record the later on-server acceptance.

#### On-server results (2026-12-18, Pacific time)

| Check | Result | Evidence |
|---|---|---|
| Personal list with DSH stopped ([conversation-list AC-6](dsh-conversation-list.md#acceptance-criteria)) | Passed | At `2135e12`, the personal list returned the same synthetic session before and after stopping its DSH. Docker reported the same container ID and start time, with state `exited` both immediately after the stop and after the list request. |
| Active reply during an image-changing deploy (this spec's AC-7) | Failed. The session survived. | Staging temporarily ran `14811e7`, then [the manually dispatched workflow](https://github.com/jolearningusa/agent-os/actions/runs/50451123608) deployed `2135e12`. The DSH image ID changed from `50b3e591` to `d6ac0ef3`. The browser showed reconnecting while the reply was generating. Docker recorded the old DSH container being killed and removed. After reopening the same session, the test message was present and its turn showed `Failed` / `Connection error`. |
| Staging deployment and live isolation | The manual staging run passed. | Staging returned HTTP `200` after the deploy, and the same seven live container IDs were present before and after. The workflow used manual dispatch for timing. A same-run live-container comparison on a push-triggered deployment remains to be recorded for [staging AC-7](dsh-staging.md#acceptance-criteria). |
| Two-account personal-list isolation | Pending on-server acceptance | [#92](https://github.com/jolearningusa/agent-os/pull/92) covers isolation with synthetic fixtures. When two staging test identities are available, create distinct synthetic sessions and verify that each identity sees its own session and cannot list the other's. Record redacted browser or API evidence for both directions. |

#### Next: let active turns finish before changing the image

1. Build the candidate staging image before starting the cutover. At cutover,
   pause new turns for that stack at the server-side admission point, including
   requests arriving on already-open connections. Keep the old gate, model
   proxy, and DSH serving admitted turns. Track active turns until their
   terminal state is persisted, including turns whose browser has disconnected.
2. Wait for the active-turn count to reach zero before recreating the serving
   path or removing old DSH containers. Keep admission paused across that
   transition so a new turn cannot race the zero-count check. If the drain
   deadline expires or turn state cannot be determined, abort the cutover and
   reopen admission on the old image. Report the outcome without logging
   conversation content.
3. On a successful drain, switch to the new image, verify health, and reopen
   admission. The next DSH start uses the new image and the same persistent
   home. If health fails after the switch, restore the previous staging
   revision and verify health before reopening admission.

Add deterministic lifecycle coverage for a turn admitted before the drain,
a new turn attempting admission during the drain, and a drain timeout that
leaves the old image serving. Then repeat the staging test with two distinct
image IDs and a synthetic streamed reply with a unique final marker. Observe
the reply already running when deployment begins. Verify that the browser
receives the final marker and the turn reaches `Completed` before the old
container is removed. Reopen the same session and verify that the completed
reply is still present, then start DSH on the new image. Record the workflow
run, revision, timestamps, image and container IDs, redacted browser evidence,
and live-container state. Repeat the stopped-DSH list check after the rollout.

For each slice, record merge, deployment and on-server acceptance separately.
The personal list is the first part of M2. A shared index, team views, backups
and sharing follow the existing rollout.

### Milestones

Build order, each slice its own PR:

| Slice | What | Depends on | Gives the user |
|---|---|---|---|
| M0 | Home host set up, `compose.platform.yaml` with today's single `dsh` behind Caddy, Cloudflare Tunnel with Cloudflare Access, auto-deploy over Tailscale | `jolearning.com` on Cloudflare DNS | DSH reachable from anywhere, deployed automatically |
| M1 | Gateway login + `userd` + per-person on-demand DSH ([as built](dsh-per-user.md): Cloudflare Access login, model proxy, Ollama default) | M0 | Several people, each with their own DSH |
| M2 | Session indexer (sandboxes spec T1) with owners, conversation list page ([first part](dsh-conversation-list.md): each person's own list, read from their logs) | M1 | One list of everyone's conversations |
| M3 | Teams, visibility, workspace and home snapshots to MinIO | M2 | Team view, backups |
| M4 | Sandbox farm (sandboxes spec D, C, S1, S2) with per-person quotas; drop the seccomp exception | M1 | Heavy work off the per-person container; safer for outsiders |
| M5 | Sharing (sandboxes spec), other agents in the list via `remote.mux` | M2, M4 | Share links, Hermes and others in one UI |

Rollback per slice: M0 by stopping the platform compose project (the Mac
setup is untouched); M1 by pointing Caddy back at the single `dsh` service;
M2 to M5 by stopping the added services. DSH's JSONL logs remain the source
of truth throughout, so no rollback needs a data migration.

## Open questions

1. **Moving `jolearning.com` DNS to Cloudflare.** Host and address are
   decided (`agent-w.jolearning.com`). Recommended: move the zone's nameservers
   to Cloudflare after copying all records; confirm who controls the
   registrar account.
2. **Login provider.** Recommended: GitHub first (every first user has one),
   Google second. Same question as the sandboxes spec's open question 1.
3. **Who uses it first.** Recommended: invited household and team members
   only until M4, because per-person DSH containers run without Docker's
   seccomp filter until tool execution moves into sandboxes.
