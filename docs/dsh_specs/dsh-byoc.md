# Bring your own compute: a person's DSH on their own devserver

Status: Draft · Owner: Claude (thread "Design bring-your-own-compute dev servers") ·
Related: [One DSH per person](dsh-per-user.md) (`userd`, gate routing),
[Our own login](dsh-login.md) (`authd`, entrances),
[Multi-user agent platform on DSH](dsh-multi-user-platform.md),
[DSH sandboxes, shared sessions and the security manager](dsh-sandboxes-sharing-security.md)
(session indexer, sandbox farm),
[Coding workspaces](dsh-coding-workspace.md) (GitHub connect),
[Custom coding image](dsh-coding-image.md) (platform container image choice; not a node host)

Date: 2026-12-21. Design only: no implementation code in this change.

## In short

A person registers a machine they own (a "devserver": a home PC, a work VM, a
cloud host) with the platform. From then on their DSH runs **on that machine**
instead of in a `dsh-<id>` container on the platform host. The platform keeps
doing login, the one web address, the `/m/` pages, the conversation list, the
catalog and the model proxy.

On the devserver the person runs one small service, **`aos-node`**. It makes
only outbound connections, runs our DSH image in Docker, and carries the
person's browser traffic and the DSH's calls to platform services through one
tunnel. By default the person's data (DSH home and workspaces) stays on the
devserver; the platform sees only what the person chooses to share.

```text
                      platform host                                   person's devserver
browser ─► access-gate ── person's host = node:<id>? ──► node tunnel ◄── outbound WSS ── aos-node
              │  authd: users, nodes, enrollment codes                                   │ verifies gate assertion
              │  userd: host per person (platform | node:<id>)                           ▼
              │                                                               dsh container (our base image)
              │  model-proxy, catalogd, session-indexer  ◄── tunnel (per-node token) ── /data/dsh-home, /workspace
              ▼                                                               (folders the person picked)
       dsh-<id> (people whose host is the platform: unchanged)
```

## Purpose

Today every person's DSH runs on one home server (`johome-desktop`): each gets
a container with 2 CPUs and 3 GB, their files in
`<PLATFORM_USERS_DIR>/<id>/{home,workspace}`. Some people have their own
machines with more CPU, a GPU, their checked-out code, toolchains and access to
private networks. They want the agent to work there, while still using the one
platform UI and its shared services. Running the harness on their machine also
keeps their code and conversations off the platform host.

## Scope and non-goals

In scope: registering a devserver, what runs on it, routing a person's traffic
to it, where data lives, how the platform's session logger reads it,
authorization in every direction, rollout slices.

Non-goals:

- Changing DSH source. The node runs the same image as the platform.
- Running only the tool calls on the devserver while the agent loop stays on
  the platform (option B below). Deferred to a remote backend of `sandboxd`.
- Several hosts for one person at the same time (per-workspace hosts). One
  person has one host at a time; see open question 5.
- Team nodes (one machine serving several people). Later slice.
- Hosting nodes for people outside the platform's user list.

## Options considered

| | **A. Whole DSH on the devserver (chosen)** | B. DSH on the platform, tools on the devserver |
|---|---|---|
| How | `aos-node` runs our DSH image; the gate sends the person's HTTP and WebSocket traffic through a tunnel | Platform `dsh-<id>` uses DSH's SSH provider family (`fs`, `subprocess`, `sandbox` over SSH) against the devserver |
| Data | Can stay entirely on the devserver | Sessions on the platform, code on the devserver |
| Devserver resources used | All: CPU, GPU, local code, private network | Tool calls only; agent loop and stdio MCP servers stay on the platform |
| DSH gaps | None | Web workspace views read the local filesystem, so they would not show devserver files; one SSH host per DSH process |
| Network | One outbound tunnel | Platform must SSH into the devserver, which also needs a reverse tunnel |
| Devserver offline | Person cannot open their DSH (unless they migrate back) | History readable, tools fail |
| Fits existing design as | A remote backend for `userd` | Slice S1 of `sandboxd` with a person's host as the sandbox |

## Interfaces

### `aos-node` (new; runs on the devserver)

One process with a small, fixed job. Default install is a container:

```bash
docker run -d --name aos-node --restart unless-stopped \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v ~/aos-data:/data \
  ghcr.io/jolearningusa/aos-node:<version> register --url https://<platform> --code <code>
```

A native binary under systemd or launchd is a later install option for people
who do not want to give a container the Docker socket. Rootless Docker works
with either.

What it does, and nothing more:

1. **Enroll**: exchanges a one-time enrollment code for a node identity. It
   makes an Ed25519 key pair locally; the platform stores only the public key.
2. **Tunnel**: keeps one outbound WebSocket (`wss://<platform>/__node/connect`)
   and multiplexes HTTP and WebSocket streams over it (HTTP/2 or yamux framing
   from an existing library). Heartbeat every 30 s, because Cloudflare closes
   idle WebSockets after about 100 s. Reconnects with backoff.
3. **Run DSH**: pulls the image, creates the DSH container with the same limits
   `userd` uses today (all capabilities dropped, `no-new-privileges`, CPU,
   memory and pids limits, health check), upgrades it, and stops it when idle.
   The DSH container never gets the Docker socket.
4. **Local auth proxy**: forwards a request to DSH only when it carries a valid
   gate assertion (see Authorization). It signs DSH's browser cookie locally,
   so the DSH browser-session secret never leaves the devserver.
5. **Service forwarding**: exposes the platform's `model-proxy`, `catalogd`
   and (later) `agent-os-memory` to the DSH container as local addresses; the
   traffic goes through the tunnel.
6. **Report**: health, versions, image digest, and the session data the
   person's sharing level allows (see Data).

Requirements: Linux x86_64 or arm64 with Docker 24 or newer, or macOS with
Docker Desktop; at least 2 CPUs and 4 GB memory; outbound HTTPS (443) only.

### Local configuration (`~/aos-data/aos-node.yaml`)

The person writes it; the platform can read the effective values but never
changes the file. Local values win over platform defaults.

```yaml
image: ghcr.io/me/my-dsh:2026-12      # omit: the platform's signed default image
mounts:                               # the only host folders the DSH container sees
  - host: ~/aos-data/home
    container: /data/dsh-home
  - host: ~/code
    container: /workspace
  - host: ~/datasets
    container: /workspace/datasets
    readonly: true
resources: {cpus: 8, memory_gb: 16, gpus: all}
network: bridge                       # another Docker network to reach private services
sessions:
  share: metadata                     # metadata | on-demand | sync
  titles: true                        # false: send ids and times only
  workspaces:                         # per-workspace overrides
    oss-project: sync
```

**Custom image contract.** A person may run their own image when it:

- is built `FROM` the platform's published DSH base image (or carries DSH at
  the same contract version), adding toolchains, runtimes or internal CLIs;
- keeps the base image's entrypoint, health check, port 3080, `DSH_HOME` at
  `/data/dsh-home`, `/workspace`, and the environment variables the node sets.

The base image and every image derived from it expose the same immutable
contract metadata:

```dockerfile
LABEL org.opencontainers.image.title="Agent OS DSH" \
      io.agent-os.dsh.contract-version="1" \
      io.agent-os.dsh.version="${DSH_VERSION}"
```

`io.agent-os.dsh.contract-version` is a non-negative integer and is the value
reported as `contract_version` (JSON number). Missing, malformed, or lower
metadata is below the minimum. The platform's minimum is `1` by default and is
configured as a non-negative integer with `BYOC_MIN_CONTRACT_VERSION`; setting
it to `0` deliberately disables the version floor. The minimum is a contract
compatibility gate, not a reason to rewrite the person's image: an image below
it is reported, not replaced.

The platform-side state interface is deliberately small until the tunnel
landing slice: `owner_email` (JSON) selects `GET /nodes`, `POST /nodes`,
`POST /nodes/:id/image-reference`, `POST /nodes/:id/report`, and
`POST /nodes/:id/revoke`. A node id is `n_` plus at least 8 lowercase
alphanumerics, with or without the `node:` host prefix. `userd` records one
`image` reference per node, one node per owner, and a person's host is their
node while they have one. The reference is an arbitrary, validated container
image name (no whitespace, control characters, or shell/Docker argument
prefix). The image itself is selected and executed by `aos-node`; `userd`
never substitutes its default image for a node's chosen image.

Node state is `needs_upgrade` when the node reports a contract below the
minimum (or none), `offline` when the tunnel is down (or the node is revoked),
and `ready` otherwise. A node that is not connected is reported `offline`
before its version is judged, so a device with an old image does not look
like it needs an upgrade while it is simply off. `POST /ensure` for a node
host reads that state and reports `needs_upgrade` before reporting `ready`;
it never creates, starts, or reaps a platform container for a node host and
does not count one against `USERD_MAX_RUNNING`. `POST /nodes/:id/report` is
the node-side report (tunnel state, `contract_version`, image digest, DSH
version) that the tunnel slice's `aos-node` will send; `userd` validates and
stores it. Node state is stored server-side in `<PLATFORM_USERS_DIR>/nodes.json`
(mode `0600`) until the `authd` `nodes` table lands with enrollment. A person
with only a revoked device can enroll a new one (BY1 replaces it); a device
registration never drops other devices. While `userd` runs, a damaged
`nodes.json` keeps the last good state in memory and logs the error; at
startup a damaged file stops `userd`, as a damaged `registry.json` does, so a
device owner is never silently routed to a platform container. Only a missing
file means "no nodes".

`aos-node` reports the image digest, DSH version and contract version on every
connect. Below the platform's minimum, the device shows **Needs upgrade** on
`/m/devices`, `userd` returns `needs_upgrade`, and the gate stops routing to
it. The platform never replaces a person's chosen image. The platform upgrades
only its own default image; updating a custom image is the person's job.
`/m/devices` also allows an owner to set a custom image reference for their
node. The value is stored as-is with the node, and is never interpreted as a
platform secret. The image reference itself is rendered as text, escaped for
HTML, and rejected when it contains whitespace, control characters, or a
shell/Docker argument prefix.

### Platform changes

| Where | Change |
|---|---|
| CI | Publish `agent-os-dsh` (today built on the server as `agent-os-dsh:local`) and `aos-node` to GHCR, signed with cosign. Prerequisite for everything else. |
| `authd` (`agentos_auth`) | Table `nodes`: `id` (`n_…`), `owner_user_id`, `name`, `public_key`, `status` (`active`, `revoked`), `last_seen_at`, `agent_version`, `image_digest`, `contract_version`, `created_at`, `revoked_at`. Table `node_enrollments`: code hash, `user_id`, `expires_at`, `used_at`. |
| `userd` | Each person has a host: `platform` (default) or `node:<id>`. Node state includes the tunnel state, the reported `contract_version`, and the owner-owned image reference. `POST /ensure` returns `ready`, `offline`, or `needs_upgrade` and never creates a platform container for a node host. The platform minimum is `BYOC_MIN_CONTRACT_VERSION` (default `1`). Node state is in `nodes.json` for BY1; the `authd` `nodes` table replaces it with enrollment. |
| `access-gate` | `target()` resolves a node host to that node's tunnel instead of `dsh-<id>:3080`. New endpoint `/__node/connect` on the public entrance (may later move to its own `node-relay` service). |
| `/m/devices` (new page) | Add a device (shows the `docker run` line with a fresh code), status, versions, sharing level, revoke, "use as my host". |
| `model-proxy`, `catalogd` | Accept per-node tokens (below) in addition to today's per-person HMAC tokens. |
| `session-indexer` | New source: node session data under `<data>/nodes/<user>/<node>/sessions/` (see Data). |

GitHub needs no platform change: coding workspaces use the person's own
GitHub connect (device flow, grant in DSH's credential store, see
[Coding workspaces](dsh-coding-workspace.md#github-access-cw4)), which works the
same on a devserver.

## Data

**Default: everything on the devserver.** DSH home (sessions, settings,
skills, memory) and workspaces are folders on the devserver. The platform
keeps only identity, the node record, and what the sharing level allows.

| Option | Pros | Cons | Verdict |
|---|---|---|---|
| 1. All on the devserver | Code and chats never leave the person's machine; no sync | Offline devserver = no access; backups are the person's | **Default** |
| 2. Sessions on the platform, code on the devserver | History readable offline | Option B's gaps; data still crosses the platform | Deferred with option B |
| 3. All on the platform, devserver mounts it remotely (NFS, s3fs) | Central | `git`, `pnpm` and compilers are slow and locking is unreliable on network filesystems (already rejected in the platform spec) | Rejected |
| 4. Migration between hosts | Move platform ↔ devserver | Downtime during the move; not live sync | **Build with option 1** |

Migration: stop the DSH, pack home and workspace, verify a checksum, restore on
the other side, switch the person's host. `aos-node backup` packs the same
archive to a place the person chooses; the platform keeps no copy.

### How the session logger reads devserver sessions

No separate service. `aos-node` serves a read-only session interface over the
tunnel, and the indexer gains a node source. How much the platform gets is set
by `sessions.share` in the local config:

| Level | Platform gets | How | Devserver offline |
|---|---|---|---|
| `metadata` (default) | Session id, title (optional), times, workspace, specialist | `aos-node` pushes rows to `userd` `POST /conversations` | Listed, cannot open |
| `on-demand` | Full JSONL when the platform needs it: opening a team-shared conversation, an eval run, an import the person starts | Platform pulls through the tunnel; `aos-node` logs each read locally (who, which session, when) | Unavailable |
| `sync` | A full copy in the platform session store | `aos-node` tails the JSONL and uploads new bytes, resuming after disconnects, into `<data>/nodes/<user>/<node>/sessions/`, which the indexer reads like a home | Readable and searchable; doubles as a backup |

Rules:

- The session interface exposes `DSH_HOME/sessions` and attachments the
  sessions reference, never workspace files. It uses its own token, separate
  from browser assertions.
- Lowering the level deletes synced content on the platform and keeps only
  metadata.
- Synced sessions get the same owner, team and visibility rules as platform
  sessions and are parsed as untrusted input.
- A person who wants log analysis but shares nothing can run their own indexer
  on the devserver (same image).

## Boundaries: security, privacy, data (authorization)

Principle: the devserver is controlled by its owner, so the platform treats it
as untrusted. No platform secret (DeepSeek key, catalog token, Postgres
passwords) is ever sent to a node.

| Direction | Credential | Checked by | Revocation |
|---|---|---|---|
| 1. Enrollment: whose machine is this | One-time code from `/m/devices` (15 minutes, single use, stored hashed), exchanged for the node's Ed25519 public key | `authd` records node ↔ user. Every tunnel connect signs a fresh server challenge with the node key | `revoked_at` set; open tunnel closed at once |
| 2. Inbound: the person opens their DSH | Browser signs in to the platform only. The gate adds a short assertion to each request and WebSocket upgrade: EdDSA, `sub`=user id, `aud`=node id, `exp` 60 s, `jti` | Gate checks the signed-in user owns the node. `aos-node` verifies the signature with the platform's public key, `aud` = itself, `sub` = its owner, and rejects replayed `jti` | Assertions expire in 60 s; gate signing key can rotate |
| 3. Outbound: DSH calls platform services | Random per-node token stored hashed in `authd` (not the unrevocable HMAC tokens people's containers get today); usable only through the tunnel | `model-proxy` (bills the owner, per-node quota), `catalogd` (read-only), indexer ingest (only that node's path) | Revoked with the node |
| 4. Platform → node: what we may do on the person's machine | No extra credential; bounded by `aos-node`'s fixed abilities | `aos-node` accepts only: start, stop, upgrade the DSH container, and forward HTTP. Platform-initiated image changes must be cosign-signed; the person's local `image` and `mounts` win | Person runs `aos-node pause` or uninstalls |

Limits to state plainly:

- `aos-node` with the Docker socket is close to root on the devserver. That is
  why it has no general command channel and the DSH container gets only the
  mounts in the local config. Rootless Docker or the native binary narrows it.
- DSH runs shell commands by design. If the platform is compromised, an
  attacker can forge assertions and drive that person's DSH within its mounts.
  A person who does not trust the platform can run `aos-node` in **local
  mode**: DSH served on `localhost` only, no platform traffic accepted.
- If a devserver is compromised, the damage is limited to that person's data,
  their GitHub grant and their model quota; the node token can be revoked.
  Everything a node reports (metadata, usage, synced sessions) is untrusted
  input.
- The DSH port listens only on `aos-node`'s private Docker network, so other
  machines on the devserver's LAN cannot reach it.

## Failure modes

| Failure | Behavior |
|---|---|
| Devserver offline or tunnel down | `/ensure` returns `offline`; the gate shows "your device is offline" with last-seen time; the conversation list shows cached rows marked offline |
| Node below minimum versions | Gate refuses routing; `/m/devices` shows **Needs upgrade**; `userd` reports `needs_upgrade` |
| Enrollment code expired or reused | `authd` answers `410`; `aos-node register` prints a clear error |
| Assertion invalid, expired, replayed or for another node | `aos-node` answers `401` and logs ids only |
| Revoked node reconnects | Challenge fails; `aos-node` stops retrying after `403 node/revoked` |
| Sync upload interrupted | Resumes from the last acknowledged byte offset per file |
| Person switches host back to the platform without migrating | Platform `dsh-<id>` starts with the platform-side data it had; the UI warns before switching |

## Acceptance criteria

- **AC-1** A signed-in person creates an enrollment code on `/m/devices`, runs
  the shown command on a Linux host with Docker, and the device shows
  **Online** within 60 s. The code cannot be used again.
- **AC-2** After "use as my host", opening the platform address shows that
  person's DSH running on the devserver; a chat completes through
  `model-proxy` and usage is counted for that person.
- **AC-3** No inbound port is opened on the devserver (`ss -ltnp` shows only
  loopback or Docker-internal listeners).
- **AC-4** A request reaching `aos-node` without a valid assertion, with an
  expired one, a replayed `jti`, or `aud` of another node, gets `401`.
- **AC-5** Another signed-in person cannot reach the node (gate refuses before
  the tunnel; tested with two users).
- **AC-6** Revoking the device on `/m/devices` closes the tunnel within 5 s
  and its per-node token stops working at `model-proxy` and `catalogd`.
- **AC-7** The DSH container sees only the configured mounts and has no
  Docker socket (`docker inspect` evidence).
- **AC-8** A custom image built `FROM` the base image runs; an image below the
  minimum contract version is refused with **Needs upgrade**.
- **AC-9** With `share: metadata`, the conversation list shows devserver
  sessions and the platform holds no session content; with `sync`, the indexer
  imports them; lowering to `metadata` removes the synced content.
- **AC-10** No platform secret appears in the node's environment, files or
  tunnel traffic (grep of `docker inspect` and the node's data folder).
- **AC-11** Logs of `aos-node`, the gate and the tunnel endpoint carry ids,
  status and timings only, no request or session content.

## Verification

Planned (no code yet):

```bash
make check                                   # unit tests for gate routing, assertions, authd node tables
node --test docker/access-gate/*.test.mjs    # tunnel routing and assertion checks
# staging: enroll a second Linux host, then AC-1..AC-11 by hand with screenshots of /m/devices
```

## Rollout and rollback

Slices, each its own PR:

1. **BY0** This spec; CI publishes signed `agent-os-dsh` and `aos-node`
   images to GHCR.
2. **BY1** `aos-node` enroll + tunnel + DSH container; `authd` node tables;
   gate routing to a node; `/m/devices` for the owner. Metadata-only list.
   Model calls through the tunnel.
3. **BY2** `catalogd` and memory through the tunnel; session sharing levels
   `on-demand` and `sync`; indexer node source.
4. **BY3** Migration platform ↔ devserver, `aos-node backup`, offline pages,
   local mode.
5. **BY4** Team nodes; option B as a `sandboxd` remote backend.

Rollback: switching a person's host back to `platform` restores today's
behavior. Disabling the `/__node/connect` endpoint (one environment variable)
turns BYOC off for everyone; nodes then show offline and no platform data is
affected.

## Open questions

Recommended defaults are what this spec assumes until the user decides.

1. **Default data location.** Recommended: everything on the devserver, with
   `metadata` sharing and a migration tool. Alternative: sessions always
   synced to the platform.
2. **Tunnel.** Recommended: our own outbound WebSocket tunnel from BY1.
   Alternative: a Tailscale pilot for the owner's own machines first (devserver
   joins the tailnet; little transport code, but tailnet invites and per-person
   ACLs do not scale to other users and expose the DSH port on the tailnet).
3. **Who may register devices.** Recommended: any active platform user
   (today `@jolearning.com` plus invited people). Alternative: admins only at
   first.
4. **Model cost.** Recommended: nodes use the platform `model-proxy`, metered
   per person with a per-node quota; a person may also add their own provider
   key in DSH, which the platform does not see or meter.
5. **One host per person or per workspace.** Recommended: one host per person,
   switched as a whole. Per-workspace hosts need several DSH processes per
   person and a host id in the URL, a much larger change.
