# DSH sandboxes, shared sessions and the security manager

Status: Draft · Owner: unassigned · Related:
[DSH local end-to-end test environment](dsh-local-e2e.md),
[DSH submodule design](../design/dsh-submodule.zh-CN.md),
[Agent OS reference architecture](../research/agent-os-reference-architecture.md)

## In short

This spec splits a DSH deployment into a **control plane** and many
**sandboxes**, and adds three services around them.

1. **Sandbox manager (`sandboxd`).** DSH keeps the chat loop, the session log
   and the web UI. File, shell, terminal, LSP and code-execution tool calls run
   in short-lived sandbox containers that `sandboxd` hands out from a warm
   pool. A subagent that codes, builds or debugs gets its own fresh sandbox.
2. **Shared session and artifact store.** Session logs stay in DSH's own
   JSONL format on a shared volume. An indexer copies them into Postgres so one
   UI can list and search every conversation. Artifacts go to an
   S3-compatible object store.
3. **Sharing.** DSH already ships an opt-in LiveShare bundle that lets an owner
   share one live session read-only or with bounded writes. We deploy the
   missing piece, a Relay server with a login, and add share links for
   artifacts and read-only session snapshots.
4. **Security manager.** Personal data and secrets are kept away from the
   model by four layers: redaction of tool output inside DSH, a Privacy Gateway
   in front of the model API, secrets that exist only at the edge of a sandbox,
   and an egress allow-list for every sandbox.

All of it runs as extra Docker Compose services next to the `dsh` service
that the DSH compose work defines. The first slices need **no DSH source
patch**: DSH already has an SSH remote-execution provider family, tool-call
waterfalls and a session-persistence seam. Patches are needed later for
per-session sandboxes inside one DSH process and for a database-backed session
store; they are listed in [Where DSH needs patches](#where-dsh-needs-patches).

## Purpose

The user wants one place to see and continue all agent conversations, to share
sessions and artifacts with other people, and to let agents and subagents do
heavy or risky work (coding, compiling, debugging) without running it in the
container that serves the chat. They also want personal information kept away
from the LLM and the agent.

## Scope and non-goals

In scope: architecture, DSH integration points, compose services, interfaces,
security boundaries, rollout slices and acceptance criteria.

Non-goals: implementation code; a multi-tenant SaaS; Windows sandboxes;
replacing DSH's web UI (see the parked web-ui decision in PR 72); hosted
sandbox vendors as a hard dependency (they are an optional backend).

## Background: what DSH already offers

Read from `vendor/dsh` at the commit pinned in `dsh.lock.json`.

| Need | DSH piece | What it does | Gap |
|---|---|---|---|
| Run tools elsewhere | `packages/ssh/{ssh,fs-ssh,subprocess-ssh,sandbox-ssh}` | Implements `ctx.fs`, `ctx.subprocess` and `ctx.sandbox` on a remote POSIX host over OpenSSH plus an installed, digest-checked helper. Bash, file tools, terminals, LSP and code execution all follow, with no SSH-specific model tools. | One connection per DSH process (one "deployment-owned" host alias). No provisioning, no reconnect. Web workspace views still read the host filesystem. |
| Confine a process | `ctx.sandbox`, `sandbox-local`, `sandbox-policy` | Wraps each argv under a `read-only` or `workspace-write` policy (bwrap/seatbelt). | File effects only: no network or process-visibility limit. |
| Tool-call hooks | `ctx.tools` waterfalls `tools/pre-execute`, `tools/execute`, `tools/post-execute`, guards, `tools/result` | Allow, deny, ask, wrap, or replace a tool result before it is logged and shown to the model. | None for our use. |
| External hooks | `experimental/hooks-claude-code`, `hooks-codex` | Run Claude Code style command hooks (`PreToolUse`, `UserPromptSubmit`, …) that can block with a reason. | Command hooks only; they can block but not rewrite a prompt. |
| Outside tools | `mcp/mcp-client` | MCP servers over stdio or Streamable HTTP become `mcp__<server>__<tool>` tools. | stdio servers spawn in the DSH container, not through `ctx.subprocess`. |
| Subagents | `subagent/*` | Providers: in-process spawn/fork, `subagent-dsh-sdk` (fresh DSH process per run), ACP, Codex, Claude Code. | `subagent-dsh-sdk` spawns its child itself (not via `ctx.subprocess`), configured by `dshBin` and a profile. |
| Session store | `ctx.sessionPersistence`, `session-persistence-jsonl`, `session-query-sqlite` | Append-only per-session logs with a single-writer lease; a query index. | Only a file backend; `list()` is unpaginated; no deletion. |
| Artifacts | `attachment-local`, `deliverables/tool-present` | Content-addressed files under `DSH_HOME/attachments`. | Local to one machine. |
| Sharing | `experimental/liveshare`, `liveshare-protocol` | Owner shares one Session with `view` or `write` tier and an optional fork switch; viewer turns run with a confined tool set; no `bash`. | Needs a separately deployed Relay server (OAuth, routing). The protocol package has the wire codecs and a loopback mock identity, not the server. One owner host per home. |
| Model request | `llm/stream`, `agent/request` waterfalls | Observe or route the model call. | The loop's request is deep-frozen; listeners must not rewrite it, because the log must reproduce every request. |
| Credentials | `ctx.credentials`, `shell-env` | Secrets referenced by key name; shells get a trusted `DSH_*` env. | Secrets live in the DSH process. |

## Architecture

```text
                    browser (owner)              browser (viewer)
                         │                              │
                         ▼                              ▼
  ┌──────────── control plane ─────────────┐   ┌──── share-relay ────┐
  │ dsh (web UI, agent loop, session log)  │◄──┤ login, share links, │
  │  ├─ agentos-guard plugin (security)    │   │ LiveShare transport │
  │  ├─ ssh provider family ──────────┐    │   └─────────────────────┘
  │  └─ subagent-dsh-sdk ─► dsh-child │    │
  └───────┬──────────────────┬────────┼────┘
          │ model calls      │ logs   │ SSH (fs, exec, PTY)
          ▼                  ▼        ▼
   privacy-gateway     session-indexer    sandbox-1 … sandbox-N
   (redact/tokenize)   ─► postgres        (sshd + DSH helper,
          │            artifacts ─► minio  workspace volume)
          ▼                                     │ all traffic
   model provider                               ▼
                       sandboxd ◄── leases ─ egress-proxy (allow-list,
                       (pool, TTL,              credential injection)
                        docker API)                     │
                                                        ▼
                                                    internet
```

Trust zones: the **control plane** (dsh, sandboxd, indexer, gateway, relay)
is trusted. **Sandboxes** are untrusted: they run model-chosen commands. The
**model provider** is outside the privacy boundary.

## Component 1: sandbox manager

### What a sandbox is

A container image `agentos-sandbox` with: a toolchain (git, build tools,
language runtimes), `sshd` that accepts only the control plane's key, the DSH
SSH helper installed outside the workspace, and a workspace directory. It has
no secrets, no Docker socket, and sits on an `internal` network whose only
exit is `egress-proxy`.

Isolation runtime by host:

| Host | Runtime | Why |
|---|---|---|
| Mac Studio (Docker Desktop) | default `runc` inside Docker Desktop's VM | Works today; the VM already separates sandboxes from macOS. |
| Linux server | gVisor `runsc` | Syscall-level isolation with container-speed start. |
| Linux server, hostile code | Kata or Firecracker microVMs | Separate kernel per sandbox; needs KVM. |
| Optional | hosted sandbox API (E2B, Daytona, Modal …) | Same `sandboxd` interface, different backend. |

On speed: a container from a cached image starts in about a second, and most
of the felt delay is image pulls and dependency installs. `sandboxd` therefore
keeps a **warm pool** (default 2 idle sandboxes) so a lease is a hand-off, not
a boot, and snapshots per-repo dependency caches into volumes.

### `sandboxd` API (HTTP on the internal network, bearer token)

| Call | Meaning |
|---|---|
| `POST /leases {owner, session_id, purpose, image, ttl_s, egress_profile, workspace}` | Take a warm sandbox, bind it to a session, mount or clone the workspace, return `{lease_id, ssh_host, ssh_port, host_key, workspace_path, expires_at}`. |
| `POST /leases/{id}/renew` | Extend the TTL (heartbeat from the caller). |
| `DELETE /leases/{id}` | Stop and remove the sandbox; workspace volume is kept or dropped per `workspace.keep`. |
| `GET /leases?session_id=` | List leases for cleanup and UI. |

Rules: hard TTL and idle TTL; CPU, memory, pids and disk quotas per lease;
a reaper that deletes expired leases even if the caller died; content-free
audit events (`lease.created`, `lease.expired`, never command text).
`sandboxd` is the only service with the Docker socket.

### How DSH uses it (no patch needed)

**Slice S1: one sandbox per DSH process.** The DSH profile mounts
`dsh-ssh`, `dsh-fs-ssh`, `dsh-subprocess-ssh` and `dsh-sandbox-ssh` instead
of the local providers. An entrypoint wrapper in the `dsh` container calls
`POST /leases` at start, writes an OpenSSH alias (`Host sandbox`, pinned host
key, `BatchMode yes`) and sets the `ssh` config (`host: sandbox`, `workspace`,
`helperHash`). Every bash, file, terminal, LSP and code-execution call then
runs in the sandbox. The workspace is a named volume mounted at the same path
in both `dsh` and the sandbox, so the web UI's workspace views (which still
read the host filesystem) show the same files.

**Slice S2: one fresh sandbox per subagent run.** Configure the
`subagent-dsh-sdk` provider with `dshBin` pointing at a wrapper
`agentos-dsh-child`. The wrapper leases a sandbox, writes a child profile
whose SSH providers point at it, `exec`s `dsh` with that profile, and deletes
the lease when the child exits. Each coding, build or debug subagent gets a
clean machine; the parent session's sandbox is untouched. The ACP, Codex and
Claude Code providers already spawn through `ctx.subprocess`, so under S1 they
run inside the session's sandbox.

**Slice S3: one sandbox per session in one DSH process.** Needs DSH patch P1
below.

MCP servers: run them as Streamable HTTP services (in a sandbox or as their
own compose service) rather than stdio, because stdio servers start inside the
DSH container.

## Component 2: shared session and artifact store

Goal: one list of all conversations, durable storage outside one container,
and a base for sharing and the aggregation UI.

**Slice T1a (session database pilot, no DSH patch).** Run two Docker Compose
services in a separate project with synthetic fixtures. Keep the existing
chat and personal conversation page on their current paths. The pilot
uses a fixture-only redaction policy and requires an explicit synthetic
fixture marker before it scans any files.

| Service | Responsibility |
|---|---|
| `session-indexer` | Read DSH log files from a read-only mount, import them into Postgres, and serve a small internal session API. Use [the existing DSH reader](dsh-conversation-list.md#log-reader-dockerplatformsessionsmjs) for raw JSONL, multiple zstd frames, and incomplete tails. |
| `postgres` | Store sessions, redacted message events, and import checkpoints in a project-specific persistent volume. Apply versioned schema migrations. Publish no database port. |

The existing DSH JSONL files remain the source of truth for chat and resume.
The database stores a queryable copy of allowed message content, including
human prompts and final assistant replies after redaction, plus lifecycle
metadata. Filter out raw model requests, hidden reasoning, tool inputs and
outputs, environment data, and attachments. When message redaction is
unavailable, skip the text and record a content-free import count. Enable
real staging log ingestion only after verifying redaction, retention and
deletion, database access, and backup recovery on synthetic data.

For each trusted test owner, mount the existing home layout under a distinct
owner directory. When integrated, obtain the owner mapping from the staging
`userd` registry. Resolve ownership from that mapping and filesystem layout,
ignore owner claims in the log itself, and reject paths outside the mounted
home. The service uses separate credentials from the catalog, has no Docker
socket, and exposes its API only on the internal service network. The
plugin/skill catalog in `llm-agents` has its own data and release cycle.

| Table | First-slice fields and constraints |
|---|---|
| `sessions` | Keyed by `(owner_id, source, session_id)`. Stores redacted title, prompt count, timestamps, status, and the currently published log generation. |
| `session_events` | Keyed by session identity, import generation, and sequence. Stores event kind, role, timestamp, and optional redacted message text. |
| `ingest_checkpoints` | Stores the source file identity and last committed position for each session and generation. |

Backfill existing files before following new records. Write events, summaries,
and the checkpoint in one transaction so retry and restart cannot duplicate
events or advance past uncommitted data. Leave a partial frame or line for
the next scan. When DSH compacts or rewrites a log, import the new generation
and publish it atomically after successful parsing. A failed scan leaves the
previous view readable. A database outage delays the copy while DSH continues
writing JSONL. Rebuilding from the same complete records yields the same
visible sessions and events.

Expose `GET /health`, `POST /v1/sessions/list`, and
`POST /v1/sessions/events`. The pilot data endpoints use a distinct bearer credential per synthetic
owner and return bounded pages with a continuation cursor. Event cursors contain the
generation and sequence of the preceding page. If that generation was
replaced, the API returns HTTP 409 with `stale_cursor`. Begin again without
a cursor to read the replacement generation. In the
later platform integration, `userd` derives the owner from the gate-verified
identity and passes only the internal owner ID in the request body. The
service scopes every lookup by owner and returns the same missing result for
an absent session and another owner's session. Existing access-gate routes
keep their current behavior during the pilot.

T1a is ready for staging data review after a Docker test imports two owners'
synthetic raw and compressed logs, including the same session ID under both
owners. Verify append, partial tails, generation replacement, retry after a
database outage, service restart, and rebuild. Verify that each owner can
retrieve their own permitted message text and cannot retrieve the other's,
and that test secrets in excluded or redacted payloads never reach API
responses, database rows, or operational logs.

**Slice T1b (staging integration).** Define the indexer, its dedicated
`session-postgres` instance and the database provisioning job in the platform
Compose. The staging overlay enables all three with the multiuser profile. The
production deployment keeps them disabled. Use a **separate Postgres
instance** with its own `session-pg-data` volume, admin password and internal
`session-db` network; `agentos_sessions` is its only database and
`session_indexer` its only application role (user decision, 2026-12-20).
authd's login database (`postgres`, `agentos_auth`, role `authd`) stays on the
other instance. The provisioning job creates the database and role on an
existing or empty session Postgres volume. The indexer runs with the
application role. It never receives either Postgres administrator password or
`authd` credentials. Neither its port nor either Postgres is published.

An operator enrolls the stable platform IDs of two synthetic test accounts
in the staging session-index owner file and assigns each a separate API
credential. An empty owner file imports nothing. Read only registered
test-owner homes, and import only sessions whose first human message begins
with `[synthetic]`. The pilot text policy still applies. The browser
continues to use the existing personal list, which reads from disk.

For staging acceptance, create a marked session on each account and keep an
unmarked session as a negative case. Compare each account's session ID and
human-message count with its own `/m/conversations` results. Stop staging
`session-postgres`, append a complete synthetic test event to a registered
source log while the database is down, and start `session-postgres`. Verify
the indexer catches up exactly once, and check that neither test owner can
query the other's session. Use that instance only. authd's login database is
a separate instance, so **no login outage is expected**: verify sign-in and
personal-list access while the session database is down, and again after
recovery.

To pause ingestion, stop the staging indexer with the same Compose overlay.
Its derived rows and the original logs remain available for recovery. A
subsequent deployment can start the indexer again. Artifacts, sharing,
general-purpose redaction and real-user ingestion remain later slices.

**Slice T2 (patch P2).** A `session-persistence-postgres` backend that
implements the seam directly, using an advisory lock for the single-writer
rule. Only worth it if several DSH processes must share one store live.

## Component 3: sharing sessions and artifacts

| Share type | Who can do what | Built on |
|---|---|---|
| Live session | Viewer watches a running session and, at `write` tier, drives turns with read/search plus bounded `edit`/`write`; never `bash`. Optional fork into the viewer's own copy. | DSH LiveShare bundle + our `share-relay` |
| Session snapshot | Read-only transcript up to a point, redacted, as a link. | Indexer data + `share-relay` page |
| Artifact | Download one file. | MinIO pre-signed URL issued by `share-relay` after a permission check |

`share-relay` is the Relay server that LiveShare expects. It implements the
`dsh-experimental-liveshare-protocol` wire (owner gateway frames, viewer
carrier page, identity contract) and adds:

- login via OIDC (GitHub or Google), mapped to the identity contract;
- share records in Postgres (`shares`), with expiry and revocation;
- an allow-list of invited accounts per share, and an owner approval step for
  access requests, as LiveShare's viewer states already model.

The owner's DSH enables the bundle through `cordis.patch.yml`
(`ownerIdentityProvider`, `ownerIdentityTenant`, `ownerIdentitySubject`,
`ownerStateFile`) and enters the relay URL in the Share dialog. LiveShare
keeps authority on the owner host: the relay only authenticates and forwards.
Snapshots and artifact links pass through the security manager's redaction
before they are shown to anyone.

Multi-user note: LiveShare supports one active owner host per DSH home, and
DSH is not a multi-host authorization service. For several users, run one
`dsh` control plane per user (same compose file, one project per user) that
share `sandboxd`, Postgres, MinIO and the relay.

## Component 4: security manager

Goal: personal information (PII) and secrets do not reach the model or the
agent, and sandboxes cannot send them out. No single layer is enough, so there
are four, each tied to a DSH hook or a network boundary.

### Layer A: `agentos-guard` DSH plugin (tool-call hook)

An Agent OS owned Cordis plugin loaded through the profile's
`cordis.patch.yml`; it is not a DSH source patch.

- `tools/pre-execute` and a monotonic guard: deny calls that would expose
  secrets, for example reading credential paths (`~/.ssh`, `.env`,
  `*.pem`), dumping the environment, or calling hosts outside the session's
  egress profile; `ask` for writes outside the workspace. Denials carry a
  model-visible reason.
- `tools/post-execute`: scan every tool result (bash output, file reads,
  MCP and web results) and return a `replace` decision with redacted content.
  Detectors: exact match against known secret values from the vault, secret
  patterns and entropy (API keys, tokens, private keys), and PII recognizers
  (names, emails, phone numbers, addresses, ID numbers). Replacements are
  typed placeholders such as `<EMAIL_3>`. Because this runs before the result
  is logged, the redacted text is what the session log, the indexer, viewers
  and the model all see.
- `tools/result`: emit content-free audit counts (`redactions{type}`).
- User prompts: the `hooks-claude-code` bridge's `UserPromptSubmit` hook can
  block a prompt that contains a secret and tell the user why. Rewriting
  prompts is done by Layer B, because DSH hooks can only block them.

The coding-workspace mapping (tool → permission), defaults and decision
function live in `docker/platform/coding-guard.mjs` (CW3 of the coding
workspaces spec). The bundle consumes that table instead of keeping a second
copy; `guardDecision` is testable offline before the bundle exists.

### Layer B: Privacy Gateway (model boundary)

DSH's model provider `baseURL` points at `privacy-gateway`, an
OpenAI/Anthropic-compatible proxy. It is the only place the real provider
API key lives. On each request it tokenizes PII and secrets that remain in
the messages (typed prompts, pasted text, anything Layer A missed) using
stable placeholders kept in a Token Vault, so the same value gets the same
placeholder across turns. It does not de-tokenize responses in slice G1, so
real values never travel back through the model. This is the Privacy Gateway
and Token Vault from the [reference architecture](../research/agent-os-reference-architecture.md).

Why outside DSH: the `llm/stream` request is frozen by design so the log can
reproduce it. A proxy changes what leaves the machine without breaking that.

Slice G2 (later): allow a placeholder in a tool-call argument to be resolved
to its real value only inside the sandbox, by `sandboxd`, for tools and hosts
the policy allows. The model and DSH never see the value.

### Layer C: secrets only at the sandbox edge

- The `dsh` container holds no tool secrets: no cloud keys, no Git tokens,
  and its model key is a local token for the gateway only.
- Secrets live in a vault service (start with a `sops`/`age` encrypted file
  read by `sandboxd` and `egress-proxy`; later HashiCorp Vault or
  Infisical).
- Preferred: `egress-proxy` adds credentials on the way out (for example an
  `Authorization` header for `api.github.com`), so even the sandbox never
  holds the secret.
- Fallback: `sandboxd` injects a short-lived, scoped token as an environment
  variable at lease time. Its value is registered with Layer A for exact-match
  redaction, so if a command prints it, the model sees `<SECRET_1>`.

### Layer D: network egress control

- Sandboxes and `dsh` join `internal: true` networks; their only route out
  is `egress-proxy` (HTTP CONNECT with SNI checks; non-HTTP is blocked).
- Each lease names an `egress_profile`: `none`, `package-registries`
  (npm, PyPI, crates …), `git-hosts`, or a custom list. Default is
  `package-registries`.
- `dsh` itself may reach only `privacy-gateway`, `sandboxd`, `share-relay`
  and MinIO. DSH's in-process `web_fetch` and `web_search` tools run in the
  `dsh` container, so they either go through `egress-proxy` (`HTTPS_PROXY`)
  with the same allow-list or are disabled in the profile.
- The proxy logs host, bytes and decision, never bodies.

### Honest limits

Detectors miss things, so redaction lowers risk but does not prove absence.
A value the model never sees can still be used by code inside a sandbox, which
is why egress control matters as much as redaction. Placeholders can reduce
answer quality when the task needs the real value. Data the user types
appears raw in the local session log, which stays inside the control plane.

## Compose services

Added to the compose file from the DSH compose work. Any published host
ports bind `127.0.0.1`. The session database pilot publishes neither its API
nor its database port; the session index uses its own Postgres instance,
separate from the login database.

| Service | Image | Networks | Volumes | Notes |
|---|---|---|---|---|
| `dsh` | from DSH compose work | `control`, `sandbox-net` | `dsh-home`, `dsh-sessions`, `workspaces` | Entrypoint wrapper leases its sandbox (S1). |
| `sandboxd` | `agentos/sandboxd` | `control`, `sandbox-net` | Docker socket (read-write), `workspaces` | Only service with the socket. |
| `sandbox-*` | `agentos/sandbox` | `sandbox-net` (internal) | `workspaces` subpath | Created by `sandboxd`, not by compose. |
| `egress-proxy` | `agentos/egress-proxy` | `sandbox-net`, `public` | policy file, vault | Allow-list, credential injection. |
| `privacy-gateway` | `agentos/privacy-gateway` | `control`, `public` | vault | Holds model API key. |
| `postgres` | `postgres:17` | `control` | `pg-data` | Login database (`agentos_auth`), shares, token vault. |
| `session-postgres` | `postgres:17` | `session-db` (internal) | `session-pg-data` | Session index only (`agentos_sessions`). Separate instance, volume and admin credentials. |
| `minio` | `minio/minio` | `control` | `artifacts` | Artifacts, snapshots. |
| `session-indexer` | `agentos/session-indexer` | `session-db` | Per-owner DSH homes (read-only) | Enabled by the staging overlay. Imports marked test sessions into its own database and serves an internal session API. |
| `share-relay` | `agentos/share-relay` | `control`, `public` | — | Only service reachable by other people. |

## Where DSH needs patches

Patches go in `dsh.lock.json` `patches` with their own review, as the DSH
submodule design requires. None are needed for slices S1, S2, T1, A, B, C, D.

| ID | Patch | Needed for | Why |
|---|---|---|---|
| P1 | `sandbox-router` providers: implement `ctx.fs`, `ctx.subprocess`, `ctx.sandbox` by routing each call to a per-session `SshConnection` created lazily from a `sandboxd` lease, keyed by the agent scope. | S3 | `dsh-ssh` holds one connection per process; DSH has agent scopes (`Scoped<T>`) but the SSH family is not scope-aware. Could ship as an Agent OS plugin if the seams accept scoped providers; otherwise a small DSH change. |
| P2 | `session-persistence-postgres` backend. | T2 | Only a JSONL backend exists. |
| P3 | Remote-aware web workspace views. | S3 without shared volumes | Views read the host filesystem (documented limit of the SSH family). |
| P4 | Route stdio MCP servers through `ctx.subprocess`. | MCP stdio inside sandboxes | `mcp-client` spawns stdio servers directly. |
| P5 | Caller-supplied child id in `SessionForkRequest`. | Exactly-once forks over the relay | Documented LiveShare gap. |

## Failure modes

| Failure | Behavior |
|---|---|
| `sandboxd` down at DSH start | DSH refuses to start tools (SSH provider never ready); chat works but tool calls fail with a clear error. No fallback to local execution. |
| Sandbox dies mid-call | SSH transport loss fails pending calls; DSH never replays. The next call triggers a new lease (S3) or a restart of the session's lease (S1). |
| Lease expires while idle | Reaper removes it; workspace volume is kept by default. |
| Privacy gateway down | Model calls fail; DSH has no direct route to the provider by design. |
| Detector false negative | Layer B catches what reaches the model; egress control limits exfiltration. |
| Relay down | Viewers lose access; the owner's sessions keep running. |
| Indexer lag | UI list is stale; logs are complete. |

## Acceptance criteria

- AC-1: With S1 enabled, `bash -lc 'hostname; cat /proc/1/cgroup'` from a DSH
  session prints the sandbox's identity, not the `dsh` container's.
- AC-2: With S2, two subagent runs in parallel report different sandbox
  hostnames, and both leases are gone within 30 s of the runs ending.
- AC-3: A warm-pool lease is granted in under 1 s on the Mac Studio (p95 over
  20 leases); a cold lease time is reported.
- AC-4: A sandbox cannot reach a host outside its egress profile
  (`curl https://example.com` fails under `package-registries`), and cannot
  reach `privacy-gateway`, `postgres` or the Docker socket.
- AC-5: A tool result containing a seeded fake email, phone number and fake
  API key reaches the session log and the model request as placeholders
  (checked in the gateway's content-free counters and in the log).
- AC-6: A fake token injected into a sandbox and echoed by `env` appears as
  `<SECRET_n>` in the log.
- AC-7: After a `dsh` restart, the indexer lists every session that existed
  before, and rebuilding the index from logs gives the same rows.
- AC-8: A second account opens a live share link at `view` tier, sees the
  session update, and has no `bash`; a revoked link stops working within
  10 s.
- AC-9: An artifact link downloads the file for an invited account and is
  refused for others and after expiry.

All test data is synthetic. No real personal data is used.

## Verification

Each slice adds a smoke script under `scripts/dsh/` with a make target, for
example `make dsh-sandbox-smoke` (AC-1 to AC-4), `make dsh-guard-smoke`
(AC-5, AC-6), `make dsh-store-smoke` (AC-7) and `make dsh-share-smoke`
(AC-8, AC-9). Each prints the commands it runs and their results for the PR
evidence section.

Run the standalone pilot with:

```sh
bash scripts/dsh/session-pilot-smoke.sh
```

The script creates synthetic raw and compressed DSH logs, generates
temporary credentials, and starts `compose.session-pilot.yaml` under a
unique project name. It prints each check and removes only its own services
and test volumes on exit. Docker Compose and OpenSSL are required.

For a persistent synthetic pilot, supply `SESSION_PILOT_INPUT` as the
absolute fixture root and `SESSION_PILOT_DB_ADMIN`, `SESSION_PILOT_DB_APP`,
and `SESSION_PILOT_OWNERS` as absolute paths to private credential files
with the formats used by the smoke script. With those values exported:

```sh
docker compose --env-file /dev/null -f compose.session-pilot.yaml up -d --build
docker compose --env-file /dev/null -f compose.session-pilot.yaml down
```

The default project is `agent-os-session-pilot`. Stopping it preserves the
pilot database volume. The smoke overrides the project with a unique name
for each run.

## Rollout and rollback

| Order | Slice | Depends on |
|---|---|---|
| 1 | D (egress proxy and networks) and C (vault, no secrets in `dsh`) | DSH compose |
| 2 | S1 (`sandboxd`, sandbox image, SSH profile) | 1 |
| 3 | A (`agentos-guard` plugin) and B (privacy gateway, G1) | 2 |
| 4 | S2 (sandbox per subagent) | 2 |
| 5 | T1a (synthetic indexer and Postgres pilot), then T1b (staging integration) | DSH compose for T1b |
| 6 | Sharing (relay, snapshots, artifact links) | 5, 3 |
| 7 | P1/S3, P2/T2, G2 as needed | earlier slices |

Rollback per slice: switch the DSH profile back to local providers (S1/S2),
remove the plugin row (A), point `baseURL` back to the provider (B, only in
development), or stop the extra services (T1, sharing). Session logs remain
DSH's own JSONL files throughout, so no data migration is needed to roll back.

## Open questions

1. Which identity provider should the relay use first: GitHub or Google?
2. Should a live share ever allow `write` tier for people outside the
   household or team, or only `view` plus fork?
3. Is a local PII detector (for example Presidio) acceptable on the Mac
   Studio's CPU budget, or should Layer A start with secrets only?
4. Keep workspaces after a lease ends by default, or delete them?
