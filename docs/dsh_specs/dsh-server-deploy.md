# Deploy DSH to a home server

Status: Draft · Owner: Claude (thread "Deploy agent-os to johome-desktop") ·
Related: [DSH in Docker Compose](dsh-docker.md),
[Multi-user agent platform on DSH](dsh-multi-user-platform.md),
[deploy script](../../scripts/platform/deploy.sh)

## Purpose

Run the same `compose.yaml` stack that runs on the Mac (today: the DSH web
UI) on a dedicated Linux server, so agents no longer share a machine with the
user's personal files. This is the manual first step of slice M0 in the
platform spec: one command deploys any branch, tag or commit, and the same
command rolls back.

The first host is `johome-desktop`, an Ubuntu 26.04 machine on the home LAN,
set up with `devops/ubuntu/bootstrap.sh` from the `jolearningusa/infra`
repository (Docker Engine and Compose, Tailscale, Netdata, ufw).

## Scope and non-goals

In scope:

- `scripts/platform/deploy.sh`: clone or update a checkout on the server,
  build and start the compose stack, wait for `healthy`, report. Right
  after the checkout it runs the checked-out `deploy.sh` once, pinned to that
  commit, so a change to the script applies in the same deploy (bash would
  otherwise keep running the copy it started with).
- Two ways to run the same steps: on the server itself, or from any machine
  over SSH (LAN address or Tailscale name). The host is a parameter.
- A server `.env` created once with data folders outside the checkout.
- An opt-in `cloudflared` service (compose profile `tunnel`) that publishes
  DSH at `https://agent-w.jolearning.com` through Cloudflare Tunnel, behind
  Cloudflare Access, with no open port on the host or router.

Non-goals (later M0 work in the platform spec):

- Caddy and the gateway login (M1). Until then Cloudflare Access and DSH's
  own login token guard the public site.
- Automatic deploy from `main` with images built in CI and pushed to GHCR.
  This script builds on the server.
- Multi-user login and per-person containers (M1).

## User flow

From any machine that can SSH to the server:

```sh
scripts/platform/deploy.sh --host zxd@192.168.12.223            # main
scripts/platform/deploy.sh --host zxd@johome-desktop --ref <sha>  # Tailscale name, rollback
scripts/platform/deploy.sh --host zxd@192.168.12.223 --status
```

On the server itself (after the first deploy has cloned the repository):

```sh
~/agent-os/scripts/platform/deploy.sh            # main
```

Open the UI with an SSH tunnel and use the login link from the logs:

```sh
ssh -N -L 3080:127.0.0.1:3080 zxd@192.168.12.223
open http://localhost:3080/
ssh zxd@192.168.12.223 'docker compose -f ~/agent-os/compose.yaml logs dsh' | grep -i token
```

### Public address (Cloudflare Tunnel, our own login)

The public entrance without Cloudflare is specified in
[Public Google sign-in over Tailscale Funnel](dsh-public-login.md): a
dedicated Tailscale node `agent-cloud` (compose service `funnel`) is the
intended way in, and P1 ships that code. Live stays on the current tunnel
until the owner sets `PUBLIC_ENTRANCE` (P2 proves Google + Funnel; P3 turns
Cloudflare off). The rest of this section is the G4 tunnel path that live
still uses.

After G4 the public hostname reaches the gate through the Cloudflare Tunnel
for TLS and DNS only. Cloudflare Access is **off**: the gate's public
entrance (`GATE_AUTH=platform`) runs our own Google sign-in through `authd`
(docs/dsh_specs/dsh-login.md). The tunnel is kept so no port is opened on the
host; it forwards every request to `access-gate:8080` without an Access JWT.

One-time, in the Cloudflare dashboard (the user's login):

1. Zero Trust → Access → Applications: **delete or disable** the application
   for `agent-w.jolearning.com` (G4). The tunnel no longer depends on it.
2. Networks → Tunnels: a `cloudflared` tunnel `johome-desktop`; copy its token.
3. The tunnel's public hostname `agent-w.jolearning.com` → `HTTP`
   `access-gate:8080` (unchanged).
4. Google Cloud Console: an OAuth Web-application client whose redirect URI
   is `https://agent-w.jolearning.com/__auth/google/callback`; put its client
   id and secret in `.env`.

On the server, the token and settings go into `~/agent-os/.env`
(the token through a hidden prompt):

```sh
CLOUDFLARE_TUNNEL_TOKEN=<from the dashboard>
COMPOSE_PROFILES=tunnel,multiuser
COMPOSE_FILE=compose.yaml:compose.gpu.yaml:compose.platform.yaml
DSH_PUBLIC_URL=https://agent-w.jolearning.com/
DSH_TRUSTED_HOSTS=agent-w.jolearning.com
AUTH_PUBLIC_URL=https://agent-w.jolearning.com
GOOGLE_CLIENT_ID=<from the OAuth client>
GOOGLE_CLIENT_SECRET=<from the OAuth client>
AUTH_ALLOWED_DOMAINS=jolearning.com
AUTH_ADMIN_EMAILS=<the owner's email>
```

`deploy.sh` no longer requires `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` or
`ACCESS_ALLOWED_EMAIL_DOMAIN` when `compose.platform.yaml` is active; they
are ignored by the gate in `platform` mode.

### Login through our own platform (no DSH token link)

Decision (user, 2026-12-14, updated for G2–G4): people log in with Google
through the gate and go straight into DSH, without DSH's launch-token link.
Cloudflare Access was the first way to do this; after G4 the same gate does
the sign-in itself and the tunnel only carries TLS.

```text
public:  browser ─► Cloudflare Tunnel ─► access-gate:8080 (public entrance)
                                              │  agentos_session via authd
                                              └─► Google + authd ─► dsh:3080
tailnet: browser ─► tailscale serve ─► access-gate:8081 (tailnet entrance)
                                              │  authd resolves the login
                                              └─► dsh:3080
```

`access-gate` (`docker/access-gate/gate.mjs`, run from the DSH image, no
dependencies) handles every HTTP request and WebSocket upgrade on both
entrances:

1. On the public entrance it resolves the `__Host-agentos_session` cookie
   through `authd` `/sessions/resolve` (a SHA-256 hash of the cookie crosses
   the boundary, cached 60 seconds). An HTML navigation without a session
   gets a `302` to `/__auth/login`; an API or WebSocket request gets `401`.
   `/__auth/*` is proxied to `authd`, which runs the Google flow (PKCE, nonce,
   signed state, verified ID token) and mints the session. On the tailnet
   entrance it asks `authd` about the `Tailscale-User-Login` header that
   `tailscale serve` sets; no session cookie is used.
2. It removes any browser cookie the client sent and adds one it signs with
   DSH's own browser-session secret (read-only from
   `<DSH home>/.credentials.yaml`), in DSH's v1 cookie format from
   `vendor/dsh/packages/client/connection/src/browser-auth.ts`, valid one day,
   for the request's Host. DSH then treats the browser as logged in.
3. It sets `X-Agent-OS-User` to the resolved email (overwriting any client
   value) and drops the `Cookie`, `Tailscale-*` and `Cf-Access-Jwt-Assertion`
   headers before forwarding.

Bypass check: the tunnel route points only at `access-gate`. DSH's own port
is published on the server's loopback only and still needs the token there.
Other containers on the `agent-os` network could reach `dsh:3080` directly,
but also need the token; nothing else runs on that network today.

The cookie format is a DSH internal. When `vendor/dsh` is bumped, the
post-deploy check (a request through the gate answers 200 on `/`) shows
whether it still matches; if not, the gate fails closed (DSH answers 401).

`DSH_TRUSTED_HOSTS` becomes DSH's `--trusted-host`, so its `/api` fence
accepts the public name and the tailnet service name (space-separated);
`DSH_PUBLIC_URL` becomes `--public-url`. The next deploy (or
`docker compose up -d`) starts `cloudflared`.

### Tailscale entry (second way in, owner's tailnet)

The owner asked (2026-12-20) for the live site to be reachable from the
tailnet too, like staging. G3/G4 use **one** gate in `platform` mode: the
same `access-gate` listens on the public port (8080) and the tailnet port
(8081). The overlay `compose.platform.yaml` publishes the tailnet listener on
the host's loopback only (`127.0.0.1:${GATE_TAILSCALE_HOST_PORT:-3182}`), so
`tailscale serve` is the one way to it. Both entrances ask `authd` about the
login and route the same person through userd, so the owner's
`@jolearning.com` Tailscale login opens the same DSH and conversations as a
Google login. userd joins this gate to each person's network as `gateway`
(the base `USERD_ATTACH`), so no second attachment is needed.

Address: a Tailscale Service, so the name has no machine name and no port:
`tailscale serve --bg --service=svc:agent-w --https=443 http://127.0.0.1:3182`
gives `https://agent-w.<tailnet>.ts.net/`. The service is defined (and the
host approved) once in the Tailscale admin console; the host is already a
tagged node, which Services need.

Server `.env` additions: `COMPOSE_FILE` gains `compose.platform.yaml`,
`GATE_ALLOWED_LOGINS` (the owner's login, seeded as authd admin),
`TAILSCALE_URL`, and the service name joins `DSH_TRUSTED_HOSTS`
(space-separated) so DSH's `/api` fence accepts it. `DSH_PUBLIC_URL` stays
the Cloudflare address. `deploy.sh` refuses to deploy with the overlay but
no `GATE_ALLOWED_LOGINS`, waits for the gate's public health and probes the
tailnet port, and prints its health and `TAILSCALE_URL`. The old
`compose.tailscale.yaml` (a second `GATE_AUTH=tailscale` gate) is superseded;
a rollback to it is a `deploy.sh --ref <previous sha>` away.

## Interfaces

| Item | Value |
|---|---|
| Command | `scripts/platform/deploy.sh [--host USER@HOST] [--ref REF] [--dir DIR] [--data-dir DIR] [--repo URL] [--status] [--timeout S] [--multiuser] [--refresh-base]` |
| Checkout | `~/agent-os` (detached at the deployed commit; `vendor/dsh` submodule only) |
| Data | `~/agent-os-data/dsh-home` (sessions, settings), `~/agent-os-data/workspace` |
| Config | `~/agent-os/.env`, mode 600, created once and never overwritten |
| Deploy log | `~/agent-os-data/deploy-history.log`: time, commit, ref |
| Port | `127.0.0.1:3080` on the server, as in `compose.yaml` |
| Tunnel | service `cloudflared` (profile `tunnel`), image `cloudflare/cloudflared:2026.12.0`, token `CLOUDFLARE_TUNNEL_TOKEN`, no ports; TLS transport only after G4 |
| Gate | one service `access-gate` (profiles `tunnel` and `multiuser` on the platform overlay), `GATE_AUTH=platform` from `compose.platform.yaml`; public 8080 on the `agent-os` network only, tailnet 8081 published on the host loopback; `authd` decides who comes in, no `ACCESS_*` keys |
| Funnel | service `funnel` (profile `funnel`) from `compose.platform.yaml`; see [dsh-public-login.md](dsh-public-login.md). Off until the owner sets `PUBLIC_ENTRANCE=funnel` |

### Base image and packages

A deploy does not run `apt-get`, `pip`, `npm install -g` or `rustup` again.
Those installs are in the `base` and `tools` stages of
`docker/dsh/Dockerfile`, which contain none of our code, so Docker takes them
from its build cache. They run again only when:

- their lines in the Dockerfile change, or the server's build cache was
  cleared (for example `docker builder prune`), or
- someone deploys with `--refresh-base` (off by default). It pulls the Node
  base image again and writes the time to `DSH_BASE_REFRESH` in `.env`, which
  compose passes to the build. Later deploys keep that value and reuse the
  refreshed packages.

Because packages otherwise stay as they are, run `--refresh-base` once in a
while for security updates. It covers the two DSH images, rebuilds DSH too and
adds several minutes. The staging key accepts only a commit, so refresh
staging on the server:
`~/agent-os-staging/scripts/platform/deploy.sh --dir ~/agent-os-staging --data-dir ~/agent-os-staging-data --refresh-base`.

How `--host` works: the script sends its own text to the host as an SSH
command argument (`bash -c <script>`) with stdin closed, so commands it runs
there cannot read the rest of the script, and the server needs nothing
installed beyond git and Docker.

## Boundaries: security, privacy, data

- No secrets in git or on the command line. The model key goes only into the
  server's `.env` (mode 600), entered by the user over SSH, or into the DSH
  UI. The script never prints `.env`.
- DSH listens on the server's loopback only; ufw stays closed. Without the
  tunnel, reaching it needs SSH access to the server (key-only), over the LAN
  or Tailscale.
- With the tunnel, two locks stand in front of DSH: our own login, which
  admits only `AUTH_ALLOWED_DOMAINS` (`jolearning.com`) and invited emails
  (user decision 2026-12-20), and DSH's own browser-session cookie minted by
  the gate (401 without it; `/api` rejects other Host names). A signed-in
  person controls the agent (DeepSeek spend, shell commands inside the
  container), and everyone gets their own DSH through userd. The Google
  client secret and session state secret are only in `.env` and `authd`,
  never printed or logged. TLS ends at Cloudflare, which can see the traffic
  (accepted for household use in the platform spec).
  The tunnel token is a secret: only in `.env`, never printed.
- After G4 there is no Cloudflare Access application: the tunnel forwards
  the public hostname straight to `access-gate`, which enforces Google
  sign-in. Turning Access back on is an owner dashboard step and a rollback
  `--ref`, not a code change.
- `cloudflared` and `access-gate` run read-only with no capabilities; the
  gate publishes no port in `compose.yaml` and only the tailnet listener is
  published on the host loopback by `compose.platform.yaml`. The gate can
  read DSH's home (read-only mount) because it needs the cookie secret; it
  is the only component that can mint DSH logins.
- The model base URL stays empty on the server: DSH's default is DeepSeek's
  Anthropic-style endpoint `https://api.deepseek.com/anthropic`; setting
  `https://api.deepseek.com/` makes every chat fail with 404.
- The deploying user must be in the `docker` group, which is root-equivalent
  on that host; the bootstrap script sets this up for the admin user only.
- Deploys refuse to run over local changes to tracked files in the server
  checkout.
- The container's `node` user is uid 1000. The data folders are created by
  the deploying user; the script warns if that user is not uid 1000.
- The container keeps the seccomp and `/proc` exceptions from
  [DSH in Docker Compose](dsh-docker.md); the server is single-user until M4.

## Failure modes

| Failure | Behavior |
|---|---|
| SSH fails (host off, booted into Windows, key missing) | `ssh` exits non-zero; nothing changes on the server. |
| User not in the `docker` group | Script stops before touching the checkout. |
| Local edits in `~/agent-os` | Script stops; the running stack is untouched. |
| Unknown ref | `git fetch` fails; the running stack is untouched. |
| Build fails | `docker compose up` fails; the previous container keeps running. |
| Not healthy within the timeout | Script prints the last 50 log lines and exits non-zero. |

## Acceptance criteria

- AC-1: From the Mac, `deploy.sh --host zxd@192.168.12.223` on a fresh
  server clones, builds and reports `dsh health: healthy`, and
  `curl http://127.0.0.1:3080/` on the server answers 401.
- AC-2: Running the script on the server itself gives the same result.
- AC-3: Port 3080 is not reachable from the LAN address.
- AC-4: Through an SSH tunnel, the UI loads in the Mac's browser.
- AC-5: A second deploy keeps `.env` and the data folders, and `--ref` with
  an earlier commit checks that commit out (rollback).
- AC-6: With the tunnel on and Cloudflare Access off,
  `https://agent-w.jolearning.com/` without a session redirects to
  `/__auth/login`; after a `@jolearning.com` Google login the DSH UI loads
  without a token link and a chat gets a reply.
- AC-7: Requests to the public entrance without a session get `302` (HTML)
  or `401` (API/WebSocket); requests to the tailnet entrance with no allowed
  Tailscale login are denied. A signed-in request reaches DSH with
  `X-Agent-OS-User` set and no `Cookie`, `Tailscale-*` or `Cf-Access-*`
  headers. `deploy.sh` refuses to deploy the platform overlay with no
  `GATE_ALLOWED_LOGINS`, and no longer requires `ACCESS_*` keys.

## Verification

```sh
python3 -m unittest tests.test_platform_deploy tests.test_platform_staging tests.test_access_gate -v
node --test docker/access-gate/gate.test.mjs
# Funnel compose and Serve config: tests.test_platform_staging (AC-5) and
# docker/funnel/serve.json; live Funnel checks wait for P2.
scripts/platform/deploy.sh --host zxd@192.168.12.223 --ref <branch>
ssh zxd@192.168.12.223 '~/agent-os/scripts/platform/deploy.sh --ref <branch>'
curl -s -m 5 -o /dev/null -w '%{http_code}\n' http://192.168.12.223:3080/  # fails
scripts/platform/deploy.sh --host zxd@192.168.12.223 --status
# on the server, with compose.platform.yaml active:
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3182/__gate/health  # 200
curl -s -o /dev/null -w '%{http_code}\n' https://agent-w.<tailnet>.ts.net/   # 302 to login
```

## Rollout and rollback

1. This spec, the script and a static test; first deploy to
   `johome-desktop`, with output in the PR.
2. Later in M0: `compose.platform.yaml` with Caddy and Cloudflare Tunnel,
   and the GitHub Actions deploy over Tailscale, calling the same steps.

Rollback: `deploy.sh --ref <previous sha>`, or on the server
`docker compose -f ~/agent-os/compose.yaml down`. Data in
`~/agent-os-data` stays until deleted by hand.

## Open questions

1. (Answered 2026-12-20: yes, see "Tailscale entry".)

## Decisions

- Model key (user, 2026-12-14): one regular DeepSeek API key for the whole
  server, shared by every DSH container, as the platform spec plans for M0
  and M1. The user creates it on platform.deepseek.com and enters it into
  `~/agent-os/.env` over SSH with a hidden prompt. Per-device app-managed keys
  from DSH's account sign-in are not used on the server. The privacy gateway
  takes over the key later.
