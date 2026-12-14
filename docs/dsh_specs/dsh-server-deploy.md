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
  build and start the compose stack, wait for `healthy`, report.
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

### Public address (Cloudflare Tunnel)

One-time, in the Cloudflare dashboard (the user's login):

1. Zero Trust → Access → Applications: a self-hosted app for
   `agent-w.jolearning.com` with one Allow policy, Include "Emails ending in"
   `@jolearning.com` (user, 2026-12-14). Login is Cloudflare's one-time PIN
   sent to that address (or Google, if added as a login method). Created
   before the hostname goes live.
2. Networks → Tunnels: a `cloudflared` tunnel `johome-desktop`; copy its token.
3. The tunnel's public hostname `agent-w.jolearning.com` → `HTTP` `dsh:3080`.

On the server, the token and settings go into `~/agent-os/.env`
(the token through a hidden prompt):

```sh
CLOUDFLARE_TUNNEL_TOKEN=<from the dashboard>
COMPOSE_PROFILES=tunnel
DSH_PUBLIC_URL=https://agent-w.jolearning.com/
DSH_TRUSTED_HOSTS=agent-w.jolearning.com
```

`DSH_TRUSTED_HOSTS` becomes DSH's `--trusted-host`, so its `/api` fence
accepts the public name; `DSH_PUBLIC_URL` becomes `--public-url`, so the
login link DSH prints uses the public address. The next deploy (or
`docker compose up -d`) starts `cloudflared`.

## Interfaces

| Item | Value |
|---|---|
| Command | `scripts/platform/deploy.sh [--host USER@HOST] [--ref REF] [--dir DIR] [--data-dir DIR] [--repo URL] [--status] [--timeout S]` |
| Checkout | `~/agent-os` (detached at the deployed commit; `vendor/dsh` submodule only) |
| Data | `~/agent-os-data/dsh-home` (sessions, settings), `~/agent-os-data/workspace` |
| Config | `~/agent-os/.env`, mode 600, created once and never overwritten |
| Deploy log | `~/agent-os-data/deploy-history.log`: time, commit, ref |
| Port | `127.0.0.1:3080` on the server, as in `compose.yaml` |
| Tunnel | service `cloudflared` (profile `tunnel`), image `cloudflare/cloudflared:2026.12.0`, token `CLOUDFLARE_TUNNEL_TOKEN`, no ports |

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
- With the tunnel, two locks stand in front of DSH: Cloudflare Access, which
  admits only `@jolearning.com` addresses (user decision 2026-12-14), and
  DSH's own login token (401 without it; `/api` rejects other Host names).
  Whoever holds the token link and passes Access controls the agent
  (DeepSeek spend, shell commands inside the container), and everyone shares
  one DSH and its conversations until M1. The link is never posted in chat
  or PRs. TLS ends at Cloudflare, which can see the traffic (accepted for
  household use in the platform spec).
  The tunnel token is a secret: only in `.env`, never printed.
- `cloudflared` runs read-only with no capabilities and no published port.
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
- AC-6: With the tunnel on, `https://agent-w.jolearning.com/` without an
  Access login redirects to the Cloudflare Access login; after an
  `@jolearning.com` login plus DSH's token the UI loads and a chat gets a
  reply.

## Verification

```sh
python3 -m unittest tests.test_platform_deploy -v
scripts/platform/deploy.sh --host zxd@192.168.12.223 --ref <branch>
ssh zxd@192.168.12.223 '~/agent-os/scripts/platform/deploy.sh --ref <branch>'
curl -s -m 5 -o /dev/null -w '%{http_code}\n' http://192.168.12.223:3080/  # fails
scripts/platform/deploy.sh --host zxd@192.168.12.223 --status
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

1. Whether to also serve the UI on the tailnet (`tailscale serve`); it would
   need the tailnet name in `DSH_TRUSTED_HOSTS`.

## Decisions

- Model key (user, 2026-12-14): one regular DeepSeek API key for the whole
  server, shared by every DSH container, as the platform spec plans for M0
  and M1. The user creates it on platform.deepseek.com and enters it into
  `~/agent-os/.env` over SSH with a hidden prompt. Per-device app-managed keys
  from DSH's account sign-in are not used on the server. The privacy gateway
  takes over the key later.
