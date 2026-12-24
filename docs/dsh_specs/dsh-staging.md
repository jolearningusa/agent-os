# Staging copy of the platform, deployed by GitHub

Status: Accepted (code and tests on main; the one-time server, Tailscale
and GitHub setup is done by the owner) · Owner: Claude (thread
"Continue multi-user platform slices") · Related:
[Deploy DSH to a home server](dsh-server-deploy.md),
[One DSH per person](dsh-per-user.md),
[Multi-user agent platform on DSH](dsh-multi-user-platform.md) ("Automatic deploy")

Date: 2026-12-16.

## Purpose

Test every merge on a real server before it reaches people. The owner chose
this over deploying untested changes to the live site (2026-12-16, "Skip,
build staging first"). A second, separate copy of the whole multi-user stack
runs on the same home server (johome-desktop) and GitHub deploys `main` to it
after every merge. The live site keeps its manual deploy.

| | Live | Staging |
|---|---|---|
| Address | `https://agent-cloud.<tailnet>.ts.net/` (Funnel, Google login) | `https://<server>.<tailnet>.ts.net:8443/`, only from the owner's tailnet (Tailscale login) |
| Checkout and data | `~/agent-os`, `~/agent-os-data` | `~/agent-os-staging`, `~/agent-os-staging-data` |
| Compose project, network, image | `agent-os`, `agent-os`, `agent-os-dsh:local` | `agent-os-staging` for all three names (`agent-os-staging-dsh:local`) |
| Per-person containers, networks | `dsh-<id>`, `agent-os-u-<id>` | `agent-os-staging-dsh-<id>`, `agent-os-staging-u-<id>` |
| Models | DeepSeek and local Qwen (Ollama on the GPU) | Local Qwen only, from the live stack's Ollama (one 8 GB GPU, so no second Ollama). No DeepSeek key |
| Deploy | `scripts/platform/deploy.sh` by hand | GitHub Actions on every push to `main`, or by hand from the Actions tab |
| People | Everyone invited | Tailscale logins in `GATE_ALLOWED_LOGINS` (the owner) |

## Scope and non-goals

- In: Tailscale-only access (`compose.staging.yaml`, gate `GATE_AUTH=platform`), one `STACK` setting that renames everything a second copy would clash
  with, the per-person service (`userd`) and deploy scripts only touching their
  own stack, a switch to run without Ollama, a GitHub workflow, a
  forced-command SSH key on the server, and a one-time setup script.
- Not: preview copies per pull request, a second server, copying live chats
  into staging, automatic promotion from staging to live.

## Design

### One `STACK` name

`STACK` in a checkout's `.env` (default `agent-os`) sets the compose project
name, the network, the image tag, the gate and proxy container names, and
the names userd gives people's containers and networks. With the default,
every name stays what the live site uses today, so the live site needs no
change and no restart for this PR.

userd labels each person's container `agent-os.stack=<STACK>` and only lists,
stops, reaps or counts containers of its own stack. Containers created before
this label existed count as `agent-os`. `restart-stale-user-dsh.sh` and the
deploy report filter the same way, so a staging deploy never removes a live
person's container.

### Models: the live Ollama, no DeepSeek

The owner wants staging on the local model only (2026-12-16). `OLLAMA_REPLICAS=0`
runs no Ollama in staging. `compose.staging.yaml` joins only the staging
`model-proxy` to the live network (external, `agent-os`), where `ollama` is the
live Ollama, and `OLLAMA_MODEL=qwen3:8b` makes it every staging person's
default. `DEEPSEEK_API_KEY` stays empty, so the proxy answers 503 if DeepSeek is
picked. Live and staging requests share the GPU queue (`OLLAMA_NUM_PARALLEL=1`).
`deploy.sh` does not wait for or pull into Ollama when `OLLAMA_REPLICAS=0`.

### How GitHub reaches the server

The repository is public, so no self-hosted runner (decided 2026-12-13).

1. The workflow `.github/workflows/deploy-staging.yml` runs on every push to
   `main` and on manual dispatch, only when the repository variable
   `STAGING_ENABLED` is `true`. Pull requests never run it, so fork code never
   sees its secrets. Secrets live in a GitHub environment named `staging`.
2. It joins the owner's tailnet as an ephemeral node tagged `tag:ci` through a
   Tailscale OAuth client (`tailscale/github-action`). The tailnet policy lets
   `tag:ci` reach only johome-desktop on ports 22 and 8443.
3. It connects over SSH with a key that only does one thing. The key's line
   in `~/.ssh/authorized_keys` is
   `restrict,command="~/bin/agent-os-staging-deploy" ssh-ed25519 …`, so
   whatever the workflow sends, the server runs the staging deploy and
   nothing else. The workflow sends the commit SHA; the wrapper accepts only
   `main` or a 40-character SHA and always uses the staging checkout and data
   folders.
4. The host key is pinned in the `STAGING_KNOWN_HOSTS` secret
   (`StrictHostKeyChecking=yes`).
5. The job may run 75 minutes: `deploy.sh` waits up to 20 minutes for the
   services after the build, and a full rebuild on the server can take over
   30. A shorter limit cancels the job before `deploy.sh` can print the log of
   the service that is not healthy.

No new GitHub account and no new server account. A separate Linux user was
considered: it would still need the `docker` group, which is root-equivalent,
and the people's containers run as uid 1000, so its folders would need
shared ownership. The forced-command key plus the Tailscale rule is the real
limit, so the deploy runs as the existing account.

### Address and login: Tailscale, no Cloudflare

Decided with the owner 2026-12-16: no second Cloudflare tunnel. Staging is
only reachable from the owner's tailnet.

- On the server, `tailscale serve --bg --https=8443 http://127.0.0.1:3181`
  serves the staging gate at `https://<server>.<tailnet>.ts.net:8443/` with a
  Tailscale certificate.
- `compose.staging.yaml` publishes the staging gate's tailnet listener on
  the host's loopback only (`127.0.0.1:3181`) and sets `GATE_AUTH=platform`.
  The gate asks authd about the `Tailscale-User-Login` header that Serve
  adds. Serve strips client-sent copies of that header and leaves it empty
  for tagged devices
  ([Tailscale docs](https://tailscale.com/docs/features/tailscale-serve)), so
  CI (`tag:ci`) gets `403` and cannot open a workspace. The gate drops
  `Tailscale-*` headers before DSH.
- Staging has no Funnel and no Cloudflare service. `deploy.sh` skips the
  live public-entrance checks when `COMPOSE_FILE` has `compose.staging.yaml`.
  Staging `.env` uses `COMPOSE_PROFILES=multiuser`.
- CI checks the result over Tailscale: `/__gate/health` must answer `200`
  and `/` must answer `403` without a person's login.

## Session indexing

The staging multiuser stack starts `session-postgres`, its one-shot database
provisioning job and `session-indexer` from the platform Compose. The indexer
does **not** share authd's Postgres: `session-postgres` is a second instance
with its own `session-pg-data` volume, `SESSION_POSTGRES_PASSWORD` admin
password, internal `session-db` network, `agentos_sessions` database and
`session_indexer` role. Neither database publishes a port; the indexer gets
only the application password, never an admin one. The owner allowlist starts
empty. See the
[session store spec](dsh-sandboxes-sharing-security.md#component-2-shared-session-and-artifact-store)
for the isolation and recovery acceptance criteria.

After both test accounts have signed in and opened a DSH workspace, the
staging operator uses their stable userd IDs. Edit the deployment's
`SESSION_INDEX_OWNERS_FILE` (created empty by `deploy.sh`) to contain
entries with `owner` and `token` fields. Use a different `openssl rand -hex 32`
token per test owner and keep this file private. From the staging checkout,
reload the owner mapping with:

```sh
docker compose up -d --no-deps --force-recreate session-indexer
```

Ask each test account to send a first message beginning with `[synthetic]`.
Check the same ID and prompt count in the private index API and that
account's `/m/conversations`. Record only the test results, with no tokens
or session text. To exercise database downtime, use `docker compose stop
session-postgres` in the staging checkout, append a synthetic event to a
dedicated test fixture log with no active DSH writer, and run `docker compose
start session-postgres`. Verify the session count catches up once **and that
both users can still sign in while the session database is down**: authd's
`postgres` is a separate instance and stays up. That uninterrupted sign-in
is the point of the separation. The standalone check
`bash scripts/dsh/session-pilot-smoke.sh --staging` exercises this database
and filesystem layout in a temporary project.

## Interfaces

| Item | Value |
|---|---|
| `.env` keys (staging) | `STACK=agent-os-staging`, `COMPOSE_FILE=compose.yaml:compose.staging.yaml`, `DSH_PORT=3180`, `DSH_SINGLE_REPLICAS=0`, `OLLAMA_REPLICAS=0`, `OLLAMA_MODEL=qwen3:8b`, empty `DEEPSEEK_API_KEY`, `GATE_HOST_PORT=3181`, `GATE_ALLOWED_LOGINS`, `DSH_PUBLIC_URL` and `DSH_TRUSTED_HOSTS` (the ts.net name) |
| Server setup, once | `scripts/platform/setup-staging.sh` (on the server) |
| SSH wrapper | `scripts/platform/staging-ssh-command.sh`, copied by setup to `~/bin/agent-os-staging-deploy` |
| GitHub variable | `STAGING_ENABLED=true` |
| GitHub `staging` environment secrets | `TS_OAUTH_CLIENT_ID`, `TS_OAUTH_SECRET`, `STAGING_SSH_KEY`, `STAGING_KNOWN_HOSTS`, `STAGING_SSH_TARGET` (`zxd@johome-desktop`), `STAGING_URL` |

## Boundaries: security, privacy, data

- Staging has its own users folder, usage file and secrets (`USERD_TOKEN`,
  `MODEL_PROXY_SECRET`), so a staging token is useless on the live stack.
- No DeepSeek key in staging. Staging's model proxy is on the live network
  to reach Ollama; it holds only staging's own secret.
- The CI key can only start a staging deploy. A stolen key plus Tailscale
  access could redeploy staging from `main`, nothing else.
- Staging and live share the host's CPU, memory and Docker. Staging caps:
  `USERD_MAX_RUNNING=2`.

## Failure modes

| Failure | Behavior |
|---|---|
| Staging not set up yet | `STAGING_ENABLED` is unset, the job is skipped (shown grey, not red) |
| Server off (booted into Windows) | The SSH step times out; the job fails; the next push retries |
| Deploy fails health checks | Job fails with the service's last 50 log lines; live is untouched |
| Live stack down or its network recreated | Staging gets no model answers (proxy 502); a staging deploy reconnects it. A live `down` removes the `agent-os` network, so redeploy staging after the live stack is back |
| Two merges close together | `concurrency: deploy-staging`, the later one waits |

## Acceptance criteria

- AC-1: With the default `STACK`, `docker compose config` shows the same
  project, network, image and container names as before.
- AC-2: With `STACK=agent-os-staging`, every one of those names is
  different, and with `OLLAMA_REPLICAS=0` no Ollama replica runs.
- AC-3: userd with stack `agent-os-staging` names containers and networks
  with the prefix, labels them with its stack, and ignores containers of
  another stack (including unlabeled live ones) when counting, reaping and
  listing.
- AC-4: `restart-stale-user-dsh.sh` removes only its own stack's containers.
- AC-5: The SSH wrapper refuses anything but `main` or a 40-character SHA and
  always deploys the staging folders.
- AC-6: The workflow runs only on push to `main` or dispatch, only with
  `STAGING_ENABLED`, pins actions by SHA and the host key, and checks the
  staging gate over Tailscale.
- AC-8: On the staging tailnet entrance the gate lets in only logins authd
  accepts, refuses a request with no login (tagged CI) and strips
  `Tailscale-*` headers.
- AC-7 (server, after setup): a merge to `main` shows up on
  the staging address without manual steps, and the live site's
  containers keep running (same container ids before and after).

## Verification

```sh
python3 -m unittest tests.test_platform_staging -v       # AC-1, AC-2, AC-4..AC-6
node --test docker/platform/platform.test.mjs             # AC-3
node --test docker/platform/staging.test.mjs              # AC-8
make check
```

## Rollout and rollback

1. Merge this PR. The live site is unchanged (AC-1); deploy it whenever.
2. Owner does the one-time setup (server script, Tailscale policy and
   OAuth client, GitHub secrets). No Cloudflare step.
3. Run the workflow from the Actions tab once, then let merges deploy.

Rollback: set `STAGING_ENABLED=false`; on the server
`docker compose --project-directory ~/agent-os-staging down` and remove the
key line. Live is never touched.

## Open questions

1. Promote to live automatically once staging is healthy for a while?
   Recommended: not yet; keep the live deploy manual.
