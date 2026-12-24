# Public Google sign-in over Tailscale Funnel, without Cloudflare

Status: Draft · Owner: Claude (thread "Design Google login for agent-os") ·
Related: [Our own login](dsh-login.md) (authd, gate entrances, G1–G5),
[Deploy DSH to a home server](dsh-server-deploy.md) (Cloudflare Tunnel today),
[Staging copy of the platform](dsh-staging.md) (tailnet only)

Date: 2026-12-24.

## Purpose

People who are not on our tailnet must be able to sign in to Agent Cloud with
their Google account, so that we can invite testers without installing
Tailscale for them. Who gets in is decided by an allowed domain
(`jolearning.com`) and a list of individually invited emails. At the same time
the Cloudflare reverse proxy (tunnel) is removed: the server should have no
Cloudflare dependency.

Google sign-in is already built (G2, PR 141) but reaches people only through
the Cloudflare Tunnel's public listener (G3/G4 config, PR 146). This spec
gives that public listener a new way in, **Tailscale Funnel**, and removes
the tunnel.

## Decisions (user, 2026-12-24)

- Public entrance: **Tailscale Funnel first**; if that does not work with
  Google, a **small cloud server forwarding a `jolearning.com` address**.

- Outside the tailnet, people sign in with **Google**. Admission: the
  **allowed domain** `jolearning.com`, plus **individually invited emails**
  (any Google account, for example a Gmail address).
- **Remove the Cloudflare reverse proxy.**
- Ship this stage first so people can try it; spec now, another agent
  implements.

Assumption to confirm: "email (?)" in the request means individually invited
addresses on top of the domain. The admin page (G5, PR 151) and the authd CLI
already manage both lists, so this spec needs no new admission code.

## What exists today (as read on 2026-12-24, `main` at 752e771)

| Piece | State |
|---|---|
| authd | Google sign-in (`/__auth/google/start`, `/__auth/google/callback`, logout), sessions, `allowed_domains`, invites, admin API (`/admin/invite`, `/admin/allow-domain`, …) |
| Gate (`GATE_AUTH=platform`) | Public listener `:8080` (Google cookie; anonymous browsers get the login page), tailnet listener `:8081` (`Tailscale-User-Login` via authd) |
| `compose.platform.yaml` | Publishes only `:8081` on `127.0.0.1:3182`; `:8080` is reachable only from the `agent-os` network, i.e. by `cloudflared` |
| `cloudflared` | Compose service, profile `tunnel`; `deploy.sh` requires `CLOUDFLARE_TUNNEL_TOKEN` and, with the platform overlay, the Google keys |
| Tailnet address | `https://agent-w.<tailnet>.ts.net/` = Tailscale Service `svc:agent-w` → `127.0.0.1:3182` |
| PR 147 (`CLOUDFLARED_REPLICAS=0`) | Closed without merging. This spec replaces it. |

Live server (last reported 2026-12-22, not re-checked for this spec): people
reach it **both** ways, the tailnet address above and the Cloudflare Tunnel
at `agent-w.jolearning.com` (Cloudflare Access). The 2026-12-20 notes say it
ran `compose.tailscale.yaml` (second gate, `GATE_AUTH=tailscale`), not yet
`compose.platform.yaml`. So the rollout below starts with Cloudflare still on
(P2) and only turns it off in P3. Verify the live `.env` (`COMPOSE_FILE`,
`COMPOSE_PROFILES`) before P2; if it still uses `compose.tailscale.yaml`, P2
switches it to `compose.platform.yaml` first.

## Choice of public entrance

| Option | TLS ends at | Needs | Verdict |
|---|---|---|---|
| **A. Tailscale Funnel on the server's node name** | Our server (Funnel relays cannot decrypt) | Funnel node attribute in the tailnet policy; Google accepts a `*.ts.net` redirect | **Chosen.** No new vendor, no open router port, no home IP published, better privacy than Cloudflare (which terminates TLS). |
| B. Small cloud server (VPS) on the tailnet, Caddy with Let's Encrypt on `agent-w.jolearning.com`, forwarding over the tailnet to the server | The VPS | A VPS (a few dollars a month), DNS A record for `agent-w.jolearning.com`, a tag and ACL for it | **Fallback** (user, 2026-12-24): if Google refuses the `ts.net` redirect, or a `jolearning.com` address is wanted. |
| C. Keep the Cloudflare Tunnel as transport only (PR 146 as is) | Cloudflare | Nothing new | Rejected: contradicts "remove Cloudflare". |
| D. Router port-forward + Caddy on the home server | Our server | Open 443 on the home router, publishes the home IP | Rejected: exposes the home network directly. |

### Facts the choice rests on (checked 2026-12-24)

- **Funnel cannot serve a Tailscale Service.** The CLI refuses
  `--service` with funnel ("--service flag is not supported with funnel",
  `cmd/tailscale/cli/serve_v2.go` in `tailscale/tailscale`). So the public
  address is the **server's own node name**,
  `https://<machine>.<tailnet>.ts.net/` (today
  `johome-desktop.tailaeff92.ts.net`), not `agent-w.<tailnet>.ts.net`.
- **Funnel ports** are 443, 8443 and 10000 (TLS only). Staging already uses
  the node's 8443 through `tailscale serve`; the public entrance takes **443**.
  Running `tailscale serve` on a port that Funnel uses turns Funnel off for
  that port, so 443 on the node must be Funnel-only.
- **Headers.** For Funnel traffic Serve sets `Tailscale-Funnel-Request: ?1`
  and sets **no** identity headers; Serve deletes client-sent
  `Tailscale-User-*`, `Tailscale-Funnel-Request` and `Tailscale-Headers-Info`
  first (`ipn/ipnlocal/serve.go`, `addTailscaleIdentityHeaders`). A tailnet
  device opening the same node:443 URL gets identity headers instead.
- **Funnel needs** HTTPS certificates and MagicDNS on in the tailnet and the
  `funnel` node attribute for the server (it is a tagged node, so the policy
  targets its tag).
- **Google redirect URIs** must be HTTPS, not an IP, with a host under a
  public suffix; matching is exact. `ts.net` is on the Public Suffix List
  (private section, added by Tailscale), so `tailaeff92.ts.net` counts as a
  registrable domain. Projects report Google OAuth working with a Funnel
  `*.ts.net` callback; Google's documentation does not mention `ts.net`
  specifically. **Rollout step P2 proves it before anything is removed**
  (AC-1); if Google refuses, switch to option B (see "Fallback: cloud
  forwarder").
- **Consent screen.** Inviting Gmail addresses needs user type **External**
  (an Internal app admits only the jolearning.com Workspace). With only
  `openid email profile` (non-sensitive) and no custom logo, publishing
  status **In production** needs no Google verification. The redirect host's
  domain (`tailaeff92.ts.net`) goes on the Branding page's authorized
  domains; if Google asks to verify ownership of it, use publishing status
  **Testing** instead (up to 100 test users, each also listed in the console,
  with a "not verified" notice) and record that in Open questions.

## Architecture

```text
public (anyone):  browser ─► Funnel  https://<machine>.<tailnet>.ts.net/  (TLS ends on the server)
                     ─► tailscaled ─► 127.0.0.1:3183 ─► access-gate :8080 (public entrance)
                                                            │ /__auth/* ─► authd ─► Google
tailnet (members): browser ─► svc:agent-w https://agent-w.<tailnet>.ts.net/
                     ─► 127.0.0.1:3182 ─► access-gate :8081 (tailnet entrance) ─► authd
both ─► userd ─► the person's DSH   (same user id for the same email)
```

Nothing else changes: authd, sessions, admission rules, the tailnet entrance
and per-person DSH are as built in G1–G5.

## Changes (for the implementing agent)

1. **`compose.platform.yaml`**: publish the public listener on the host
   loopback as well: `127.0.0.1:${GATE_PUBLIC_HOST_PORT:-3183}:8080`. Put
   `access-gate` in profiles `["tunnel", "multiuser"]` so it runs without the
   `tunnel` profile.
2. **Cloudflare off**: `COMPOSE_PROFILES=multiuser` (no `tunnel`) is the
   normal live setting; `cloudflared` stays defined only for rollback until
   P4. `deploy.sh`:
   - with the platform overlay, require `GOOGLE_CLIENT_ID`,
     `GOOGLE_CLIENT_SECRET`, `AUTH_PUBLIC_URL`, `AUTH_ALLOWED_DOMAINS`
     whenever `PUBLIC_ENTRANCE` is `funnel` or `forwarder` (new `.env` key; values `funnel`,
     `forwarder`, `tunnel`, `none`), not only with the `tunnel` profile;
   - require `CLOUDFLARE_TUNNEL_TOKEN` only when `PUBLIC_ENTRANCE=tunnel`;
   - watch `access-gate` health whenever the platform overlay is on;
   - after the deploy, `curl` `http://127.0.0.1:3183/__gate/health` and
     print `AUTH_PUBLIC_URL` as the public address.
3. **`AUTH_PUBLIC_URL`** = `https://<machine>.<tailnet>.ts.net` (no trailing
   slash). `DSH_TRUSTED_HOSTS` gains that host. Keep `DSH_PUBLIC_URL` on the
   tailnet address.
4. **Gate, public entrance**: no change in trust rules: it never reads
   `Tailscale-User-*` (existing AC-7 of dsh-login), so a tailnet device that
   opens the public URL simply signs in with Google. Add:
   - a per-client-IP rate limit on `/__auth/google/start` and
     `/__auth/google/callback` (20 requests per minute, `429` beyond), keyed
     by the `X-Forwarded-For` that Serve sets (the gate is reachable only
     from loopback and the internal network, so the header is Serve's);
   - log `entrance=funnel` when `Tailscale-Funnel-Request: ?1` is present
     (content-free, no IPs in logs).
5. **`scripts/platform/setup-funnel.sh`** (new, run once on the server by the
   owner, like `setup-staging.sh`): checks `tailscale status` for the funnel
   attribute, runs
   `tailscale funnel --bg --https=443 http://127.0.0.1:3183`, prints the
   public URL and the exact redirect URI to paste into Google, and refuses if
   443 on the node already has a `serve` (non-funnel) handler.
6. **Docs**: this spec; `dsh-server-deploy.md` public-address section points
   here; `.env.example` gains `PUBLIC_ENTRANCE`, `GATE_PUBLIC_HOST_PORT`.

## Fallback: cloud forwarder (option B)

Only if P2 fails or a `jolearning.com` address is wanted. Same gate, same
authd; only the way in changes.

```text
browser ─► https://agent-w.jolearning.com ─► VPS (Caddy, Let's Encrypt, TLS ends here)
        ─► tailnet ─► server  tailscale serve --https=10000 ─► 127.0.0.1:3183 ─► gate :8080
```

- VPS: any small Linux server; Tailscale with tag `tag:edge`; Caddy
  `reverse_proxy https://<machine>.<tailnet>.ts.net:10000`. The server:
  `tailscale serve --bg --https=10000 http://127.0.0.1:3183` (tailnet only,
  no Funnel).
- Tailnet policy: `tag:edge` may reach only the server's port 10000. The
  VPS is a tagged node, so Serve adds no identity headers; the public
  entrance ignores them anyway.
- DNS: `agent-w.jolearning.com` A record to the VPS (DNS only, no proxy).
  `AUTH_PUBLIC_URL` and the Google redirect URI use
  `https://agent-w.jolearning.com`.
- `PUBLIC_ENTRANCE=forwarder` is the `deploy.sh` value for this (Google keys
  required, no tunnel token). The VPS setup script is written only if this
  fallback is needed; it is not part of P1.

## Owner steps (one time)

1. Tailscale admin console, access controls: add
   `"nodeAttrs": [{"target": ["tag:jolearning"], "attr": ["funnel"]}]`
   (the server's tag), and confirm HTTPS certificates and MagicDNS are on.
2. Google Cloud console, the existing OAuth client: add the authorized
   redirect URI `https://<machine>.<tailnet>.ts.net/__auth/google/callback`;
   Branding: user type External, authorized domain `<tailnet>.ts.net`,
   publishing status In production (or Testing, see above).
3. Server `.env`: `PUBLIC_ENTRANCE=funnel`, `COMPOSE_PROFILES=multiuser`,
   `COMPOSE_FILE=compose.yaml:compose.gpu.yaml:compose.platform.yaml`,
   `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (typed on the server, never in
   chat), `AUTH_PUBLIC_URL`, `AUTH_ALLOWED_DOMAINS=jolearning.com`,
   `DSH_TRUSTED_HOSTS` += the node name.
4. Invite outside testers on `/m/admin` (or
   `docker compose exec authd node authd.mjs invite <email>`).
5. After P3 passes: delete the Cloudflare tunnel and the
   `agent-w.jolearning.com` DNS record in the Cloudflare dashboard.

## Boundaries: security, privacy, data

- The server's node:443 becomes reachable from the whole internet. Anonymous
  requests see only the login page, `/__auth/*` and `/__gate/health`;
  everything else is `302` to the login page (browsers) or `401` (API,
  WebSocket), as built in G2.
- TLS ends on our server; Tailscale's relays see only encrypted traffic.
  Cloudflare no longer sees any traffic.
- The public listener is published on `127.0.0.1` only; Funnel is the one way
  to it from outside. The tailnet listener keeps its own port, so a public
  request can never present a Tailscale identity.
- No new personal data is stored. IPs are used in memory for rate limiting
  and are not logged.
- Google client secret stays in `.env` and authd only.

## Failure modes

| Failure | Effect |
|---|---|
| Google rejects the `ts.net` redirect | The console refuses to save the URI, or sign-in shows a Google policy error; P2 catches it before Cloudflare is removed; switch to option B. |
| Funnel off or the attribute removed | Public URL unreachable; tailnet address keeps working. |
| Machine renamed | Public URL and redirect URI change; update Google, `AUTH_PUBLIC_URL`, `DSH_TRUSTED_HOSTS`. |
| Abuse of the login routes | `429` from the rate limit; authd and Google unaffected. |

## Acceptance criteria

- AC-1: From a device **not** on the tailnet (phone on mobile data), the
  public URL shows the login page, and "Sign in with Google" completes for a
  `@jolearning.com` account and lands in that person's DSH.
- AC-2: A Gmail address invited on `/m/admin` signs in the same way; a Gmail
  address not invited gets the "No access yet" page and no user row.
- AC-3: The same person opening the tailnet address gets the same DSH and
  conversations (same user id).
- AC-4: Without a session, `GET /` on the public URL is `302` to the login
  page and `GET /api/...` is `401`; a request carrying a forged
  `Tailscale-User-Login` through Funnel still gets `302`.
- AC-5: `docker compose config` with `COMPOSE_PROFILES=multiuser` and the
  platform overlay lists `access-gate` and not `cloudflared`; the gate
  publishes `127.0.0.1:3183→8080` and `127.0.0.1:3182→8081` and nothing else.
- AC-6: `deploy.sh` with `PUBLIC_ENTRANCE=funnel` fails fast when a Google
  key is missing and never asks for `CLOUDFLARE_TUNNEL_TOKEN`.
- AC-7: More than 20 `/__auth/google/start` requests per minute from one
  client IP get `429`.
- AC-8: After P4, no container, `.env` key or DNS record for Cloudflare is in
  use, and AC-1 to AC-3 still pass.

## Verification

- Unit/HTTP tests: gate rate limit and Funnel-header logging
  (`docker/access-gate/gate.test.mjs`); compose profile and port test
  (`tests/test_platform_staging.py`); `deploy.sh` key checks
  (`tests/test_platform_deploy.py`).
- On the server after deploy: `curl -sI https://<machine>.<tailnet>.ts.net/`
  from outside the tailnet (`302` to `/__auth/login`), then a real Google
  sign-in on a phone off the tailnet, with screenshots of the login page and
  the signed-in sidebar for the PR.

## Rollout and rollback

1. **P1 (code)**: changes 1, 2, 4, 5, 6. Live unchanged until the owner sets
   `PUBLIC_ENTRANCE`.
2. **P2 (prove Google + Funnel)**: owner steps 1–3 with the tunnel still
   running (`COMPOSE_PROFILES=tunnel,multiuser`, `PUBLIC_ENTRANCE=funnel`
   accepted alongside). Check AC-1, AC-2, AC-4. If Google refuses the
   `ts.net` redirect, keep the tunnel and set up option B (cloud forwarder)
   before P3.
3. **P3 (Cloudflare off)**: `COMPOSE_PROFILES=multiuser`, redeploy; AC-3,
   AC-5. Invite the first outside testers.
4. **P4 (cleanup, after a week of use)**: owner deletes the tunnel and DNS
   record; a PR removes `cloudflared`, `CLOUDFLARE_TUNNEL_TOKEN`, the
   `access`/`tailscale` gate modes and `compose.tailscale.yaml` (AC-8).

Rollback (P2/P3): put `tunnel` back in `COMPOSE_PROFILES` and redeploy; turn
Funnel off with `tailscale funnel --https=443 off`.

## Open questions

1. Is a friendlier public name wanted? Funnel only serves node names, so it
   would mean renaming the server's machine (which also changes the staging
   URL and SSH name), or option C with `agent-w.jolearning.com`.
2. Consent screen: In production without verification (recommended) or
   Testing with a 100-user list, depending on what Google asks for the
   `ts.net` authorized domain.
3. Confirm "email (?)" means invited individual addresses (assumed here).
