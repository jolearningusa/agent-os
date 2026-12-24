# Public Google sign-in over Tailscale Funnel, without Cloudflare

Status: Draft (P1–P4 code) · Owner: Claude (thread "Design Google login for agent-os") ·
Related: [Our own login](dsh-login.md) (authd, gate entrances, G1–G5),
[Deploy DSH to a home server](dsh-server-deploy.md) (Funnel public address, break glass),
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

- Public entrance: **Tailscale Funnel first**, on its own node named
  **`agent-cloud`**, not the server's name `johome-desktop`; if that does not work with
  Google, a **small cloud server forwarding a `jolearning.com` address**.

- Outside the tailnet, people sign in with **Google**. Admission: the
  **allowed domain** `jolearning.com`, plus **individually invited emails**
  (any Google account, for example a Gmail address).
- **Remove the Cloudflare reverse proxy.**
- **One entrance in the end** (user, 2026-12-24 02:36Z): once the Funnel
  address works, it is the **only** way people reach production. The
  Cloudflare entrance and the tailnet login address
  `agent-w.<tailnet>.ts.net` both go. Tailscale itself stays: Funnel,
  SSH deploys and staging run on it. See "End state: one entrance".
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
| **A. Tailscale Funnel on a dedicated node `agent-cloud`** (a Tailscale container on the server) | Our server (Funnel relays cannot decrypt) | Funnel node attribute in the tailnet policy; Google accepts a `*.ts.net` redirect | **Chosen.** No new vendor, no open router port, no home IP published, better privacy than Cloudflare (which terminates TLS). |
| B. Small cloud server (VPS) on the tailnet, Caddy with Let's Encrypt on `agent-w.jolearning.com`, forwarding over the tailnet to the server | The VPS | A VPS (a few dollars a month), DNS A record for `agent-w.jolearning.com`, a tag and ACL for it | **Fallback** (user, 2026-12-24): if Google refuses the `ts.net` redirect, or a `jolearning.com` address is wanted. |
| C. Keep the Cloudflare Tunnel as transport only (PR 146 as is) | Cloudflare | Nothing new | Rejected: contradicts "remove Cloudflare". |
| D. Router port-forward + Caddy on the home server | Our server | Open 443 on the home router, publishes the home IP | Rejected: exposes the home network directly. |

### Facts the choice rests on (checked 2026-12-24)

- **Funnel cannot serve a Tailscale Service.** The CLI refuses
  `--service` with funnel ("--service flag is not supported with funnel",
  `cmd/tailscale/cli/serve_v2.go` in `tailscale/tailscale`). So the public
  address is a **node name**, not `agent-w.<tailnet>.ts.net`.
- **A dedicated node gives the public address its own name** (user,
  2026-12-24: not `johome-desktop`). The official `tailscale/tailscale`
  image runs a separate node with its own name (`TS_HOSTNAME`), its own
  state, and a Serve config file (`TS_SERVE_CONFIG`, with `${TS_CERT_DOMAIN}`
  replaced by the node's name, `cmd/containerboot/main.go` and `serve.go`);
  a Serve config can set `AllowFunnel`. It runs in userspace networking by
  default, so it needs no extra privileges, and it proxies straight to
  `access-gate:8080` on the compose network. The server's own node
  (`johome-desktop`, staging on :8443, SSH, deploys) is untouched.
  Rejected alternatives: renaming the server's machine (changes the staging
  URL, SSH name and CI targets); a second `tailscaled` on the host (separate
  socket and systemd unit, harder to manage than a compose service).
  Not tested in our tailnet yet; P2 proves it (AC-1).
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
  `funnel` node attribute for that node. It is a tagged node
  (`tag:agent-public`), so the policy grants the attribute to that tag only;
  the server's own tag gets no Funnel.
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
  domain (`<tailnet>.ts.net`) goes on the Branding page's authorized
  domains; if Google asks to verify ownership of it, use publishing status
  **Testing** instead (up to 100 test users, each also listed in the console,
  with a "not verified" notice) and record that in Open questions.

## Name

The public node is called **`agent-cloud`** (user, 2026-12-24). It is one
`.env` key, `PUBLIC_NODE_NAME` (default
`agent-cloud`), so the public URL is
`https://${PUBLIC_NODE_NAME}.<tailnet>.ts.net`, today
`https://agent-cloud.tailaeff92.ts.net`. Changing it later means: new key
value, redeploy, and updating the Google redirect URI, `AUTH_PUBLIC_URL` and
`DSH_TRUSTED_HOSTS` (see Failure modes, "Node renamed"). Tailscale adds a
suffix (`agent-cloud-1`) if the name is taken in the tailnet; the deploy
check below fails in that case instead of serving a wrong URL.

## Architecture

```text
anyone:  browser ─► Funnel  https://agent-cloud.<tailnet>.ts.net/  (TLS ends on the server)
            ─► funnel container (own node agent-cloud) ─► access-gate :8080 (public entrance)
                                                       │ /__auth/* ─► authd ─► Google
            ─► userd ─► the person's DSH   (same user id for the same email)
break glass (owner, server loopback only):
         127.0.0.1:3182 ─► access-gate :8081 (tailnet entrance) ─► authd
staging: tailscale serve :8443 ─► 127.0.0.1:3181 ─► access-gate :8081
```

After P4, production has one public address. The live tailnet listener stays
on loopback for the deploy health check and break glass. Staging keeps its
own tailnet entrance. authd, sessions, admission rules and per-person DSH
are as built in G1–G5.

## Changes (for the implementing agent)

1. **`compose.platform.yaml`**:
   - put `access-gate` in profiles `["tunnel", "multiuser"]` so it runs
     without the `tunnel` profile. The public listener `:8080` stays
     unpublished on the host (only the compose network reaches it).
   - new service **`funnel`**, profile `funnel`: image
     `tailscale/tailscale` pinned to a version tag (not `latest`);
     `hostname`/`TS_HOSTNAME=${PUBLIC_NODE_NAME:-agent-cloud}`;
     `TS_AUTHKEY=${PUBLIC_NODE_AUTHKEY:-}` (only used for the first login);
     `TS_EXTRA_ARGS=--advertise-tags=tag:agent-public`;
     `TS_STATE_DIR=/var/lib/tailscale` on a named volume `funnel-state`;
     `TS_SERVE_CONFIG=/config/serve.json` from a committed
     `docker/funnel/serve.json`; userspace networking (the image default; no
     `NET_ADMIN`, no `/dev/net/tun`); no published ports; `restart:
     unless-stopped`; json-file log rotation like the other services.
   - `docker/funnel/serve.json`:
     ```json
     {
       "TCP": {"443": {"HTTPS": true}},
       "Web": {"${TS_CERT_DOMAIN}:443": {"Handlers": {"/": {"Proxy": "http://access-gate:8080"}}}},
       "AllowFunnel": {"${TS_CERT_DOMAIN}:443": true}
     }
     ```
2. **Cloudflare off**: `COMPOSE_PROFILES=multiuser,funnel` (no `tunnel`)
   is the normal live setting. After P4, `cloudflared` is gone from the
   compose file; rollback is the previous `--ref`. `deploy.sh`:
   - with the platform overlay, require `GOOGLE_CLIENT_ID`,
     `GOOGLE_CLIENT_SECRET`, `AUTH_PUBLIC_URL`, `AUTH_ALLOWED_DOMAINS`
     whenever `PUBLIC_ENTRANCE` is `funnel` or `forwarder` (`.env` key; after
     P4 the values are `funnel`, `forwarder`, `none`);
   - with `PUBLIC_ENTRANCE=funnel`, require the `funnel` profile in
     `COMPOSE_PROFILES`, and require `PUBLIC_NODE_AUTHKEY` only while the
     `funnel-state` volume holds no node state (first deploy);
   - refuse a leftover `tunnel` profile or `compose.tailscale.yaml`;
   - watch `access-gate` health whenever the platform overlay is on;
   - after the deploy with `funnel`: run
     `docker compose exec funnel tailscale status --json` and fail unless the
     node's DNS name starts with `${PUBLIC_NODE_NAME}.` and equals the host
     of `AUTH_PUBLIC_URL`; run `tailscale funnel status` in the container and
     fail unless it shows Funnel on for 443; print `AUTH_PUBLIC_URL` as the
     public address.
3. **`AUTH_PUBLIC_URL`** = `https://agent-cloud.<tailnet>.ts.net` (no
   trailing slash; follows `PUBLIC_NODE_NAME`). `DSH_TRUSTED_HOSTS` gains that host. Keep `DSH_PUBLIC_URL` on the
   tailnet address.
4. **Gate, public entrance**: no change in trust rules: it never reads
   `Tailscale-User-*` (existing AC-7 of dsh-login), so a tailnet device that
   opens the public URL simply signs in with Google. Add:
   - a per-client-IP rate limit on `/__auth/google/start` and
     `/__auth/google/callback` (20 requests per minute, `429` beyond), keyed
     by the `X-Forwarded-For` that Serve in the `funnel` container sets
     (`:8080` is reachable only from the compose network, so the header
     comes from Serve or, during rollout, `cloudflared`);
   - log `entrance=funnel` when `Tailscale-Funnel-Request: ?1` is present
     (content-free, no IPs in logs).
5. **No host-level setup script**: the `funnel` service replaces the earlier
   plan of running `tailscale funnel` on the server's own node. `deploy.sh`
   prints the exact redirect URI to paste into Google
   (`${AUTH_PUBLIC_URL}/__auth/google/callback`) after a funnel deploy.
6. **Docs**: this spec; `dsh-server-deploy.md` public-address section points
   here; `.env.example` gains `PUBLIC_ENTRANCE`, `PUBLIC_NODE_NAME`,
   `PUBLIC_NODE_AUTHKEY` (empty).

### As built (P1)

P1 landed the code in changes 1, 2, 4, 5 and 6. Live stays on the current
`.env` until the owner sets `PUBLIC_ENTRANCE`. Empty `PUBLIC_ENTRANCE` keeps
the previous tunnel-profile checks (`CLOUDFLARE_TUNNEL_TOKEN` and the Google
keys). `PUBLIC_ENTRANCE=funnel` requires the Google keys and the `funnel`
profile, and does not ask for the tunnel token unless the `tunnel` profile is
still on (P2 runs both). The `funnel` service pins
`tailscale/tailscale:v1.106.6`, sets `TS_AUTH_ONCE=true` so a later deploy
reuses `funnel-state` without the auth key, and mounts `docker/funnel/` as a
directory because Tailscale watches the Serve config that way. Change 3
(`AUTH_PUBLIC_URL` and `DSH_TRUSTED_HOSTS`) is an owner `.env` step in P2,
not a P1 code change.

## Fallback: cloud forwarder (option B)

Only if P2 fails or a `jolearning.com` address is wanted. Same gate, same
authd; only the way in changes.

```text
browser ─► https://agent-w.jolearning.com ─► VPS (Caddy, Let's Encrypt, TLS ends here)
        ─► tailnet ─► agent-cloud node :443 (Serve, Funnel may be off) ─► gate :8080
```

- VPS: any small Linux server; Tailscale with tag `tag:edge`; Caddy
  `reverse_proxy https://agent-cloud.<tailnet>.ts.net`. The `funnel`
  service stays as is (its Serve answers tailnet peers too); turn
  `AllowFunnel` off if the ts.net address should not be public.
- Tailnet policy: `tag:edge` may reach only `tag:agent-public:443`. The
  VPS is a tagged node, so Serve adds no identity headers; the public
  entrance ignores them anyway.
- DNS: `agent-w.jolearning.com` A record to the VPS (DNS only, no proxy).
  `AUTH_PUBLIC_URL` and the Google redirect URI use
  `https://agent-w.jolearning.com`.
- `PUBLIC_ENTRANCE=forwarder` is the `deploy.sh` value for this (Google keys
  required, no tunnel token). The VPS setup script is written only if this
  fallback is needed; it is not part of P1.

## Owner steps (one time)

1. Tailscale admin console, access controls (tailnet policy file):
   - under `tagOwners` add `"tag:agent-public": ["autogroup:admin"]`;
   - add `{"target": ["tag:agent-public"], "attr": ["funnel"]}` to
     `nodeAttrs` (create the `nodeAttrs` list if it is missing);
   - add no grant **from** `tag:agent-public`: the node needs to reach
     nothing on the tailnet (its proxy target is on the compose network);
   - confirm HTTPS certificates and MagicDNS are on (DNS page).
   Then Settings, Keys, "Generate auth key": tags `tag:agent-public`, not
   reusable, not ephemeral, pre-approved. Put it in the server `.env` as
   `PUBLIC_NODE_AUTHKEY` for the first deploy only (it expires unused after
   90 days; tagged nodes have key expiry off, so no renewal is needed).
2. Google Cloud console, the existing OAuth client: add the authorized
   redirect URI `https://agent-cloud.tailaeff92.ts.net/__auth/google/callback`
   (exactly; if `PUBLIC_NODE_NAME` changes, the first part changes with it);
   Branding: user type External, authorized domain `<tailnet>.ts.net`,
   publishing status In production (or Testing, see above).
3. Server `.env`: `PUBLIC_ENTRANCE=funnel`, `COMPOSE_PROFILES=multiuser,funnel`,
   `PUBLIC_NODE_NAME=agent-cloud`, `PUBLIC_NODE_AUTHKEY` (step 1),
   `COMPOSE_FILE=compose.yaml:compose.gpu.yaml:compose.platform.yaml`,
   `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (typed on the server, never in
   chat), `AUTH_PUBLIC_URL=https://agent-cloud.tailaeff92.ts.net`,
   `AUTH_ALLOWED_DOMAINS=jolearning.com`,
   `DSH_TRUSTED_HOSTS` += `agent-cloud.tailaeff92.ts.net`.
4. Invite outside testers on `/m/admin` (or
   `docker compose exec authd node authd.mjs invite <email>`).
5. After P3 passes: delete the Cloudflare tunnel and the
   `agent-w.jolearning.com` DNS record in the Cloudflare dashboard.

## Boundaries: security, privacy, data

- The `agent-cloud` node's 443 becomes reachable from the whole internet;
  the server's own node gets no Funnel and nothing new. Anonymous
  requests see only the login page, `/__auth/*` and `/__gate/health`;
  everything else is `302` to the login page (browsers) or `401` (API,
  WebSocket), as built in G2.
- TLS ends on our server; Tailscale's relays see only encrypted traffic.
  Cloudflare no longer sees any traffic.
- The public listener is not published on the host; the `funnel` container
  on the compose network is the one way to it from outside. The container
  has no tailnet grants and no extra Linux capabilities; its node state
  (`funnel-state` volume) is a credential and stays on the server. The tailnet listener keeps its own port, so a public
  request can never present a Tailscale identity.
- No new personal data is stored. IPs are used in memory for rate limiting
  and are not logged.
- Google client secret stays in `.env` and authd only.

## Failure modes

| Failure | Effect |
|---|---|
| Google rejects the `ts.net` redirect | The console refuses to save the URI, or sign-in shows a Google policy error; P2 catches it before Cloudflare is removed; switch to option B. |
| Funnel off, the attribute removed, or the `funnel` container down | Public URL unreachable; tailnet address keeps working. |
| Node renamed (`PUBLIC_NODE_NAME` or in the admin console) | Public URL and redirect URI change; update Google, `AUTH_PUBLIC_URL`, `DSH_TRUSTED_HOSTS`. The deploy check fails until they agree. |
| Name already taken (`agent-cloud-1`) | Deploy check fails; remove the old machine in the admin console or pick another name. |
| `funnel-state` volume lost | Node needs a new auth key; old machine entry must be removed first or the name gets a suffix. |
| Abuse of the login routes | `429` from the rate limit; authd and Google unaffected. |

## Acceptance criteria

- AC-1: From a device **not** on the tailnet (phone on mobile data), the
  public URL shows the login page, and "Sign in with Google" completes for a
  `@jolearning.com` account and lands in that person's DSH.
- AC-2: A Gmail address invited on `/m/admin` signs in the same way; a Gmail
  address not invited gets the "No access yet" page and no user row.
- AC-3: Until P4, the same person opening the tailnet address gets the same
  DSH and conversations (same user id).
- AC-4: Without a session, `GET /` on the public URL is `302` to the login
  page and `GET /api/...` is `401`; a request carrying a forged
  `Tailscale-User-Login` through Funnel still gets `302`.
- AC-5: `docker compose config` with `COMPOSE_PROFILES=multiuser,funnel`
  and the platform overlay lists `access-gate` and `funnel` and not
  `cloudflared`; the gate publishes only `127.0.0.1:3182→8081`; `funnel`
  publishes no ports, has no added capabilities and no devices.
- AC-6: `deploy.sh` with `PUBLIC_ENTRANCE=funnel` fails fast when a Google
  key is missing, when `funnel` is not in `COMPOSE_PROFILES`, when the
  host of `AUTH_PUBLIC_URL` is not in `DSH_TRUSTED_HOSTS` (DSH would answer
  `403 forbidden` after sign-in), or when the node's name does not match
  `AUTH_PUBLIC_URL`, and never asks for
  `CLOUDFLARE_TUNNEL_TOKEN`.
- AC-7: More than 20 `/__auth/google/start` requests per minute from one
  client IP get `429`.
- AC-8: After P4, no container, `.env` key or DNS record for Cloudflare is in
  use, and AC-1, AC-2 and AC-4 still pass.
- AC-9: After P4, `https://agent-w.<tailnet>.ts.net/` and
  `https://agent-w.jolearning.com/` no longer answer; a tailnet member who
  opens the `agent-cloud` URL gets the Google login page and, after signing
  in, the same DSH and conversations as before (same user id); the
  break-glass command brings the tailnet address back for the owner and
  `off` removes it again.

## Verification

- Unit/HTTP tests: gate rate limit and Funnel-header logging
  (`docker/access-gate/gate.test.mjs`); compose profile and port test
  (`tests/test_platform_staging.py`), including a JSON check of
  `docker/funnel/serve.json`; `deploy.sh` key checks
  (`tests/test_platform_deploy.py`).
- On the server after deploy: `curl -sI https://agent-cloud.tailaeff92.ts.net/`
  from outside the tailnet (`302` to `/__auth/login`), then a real Google
  sign-in on a phone off the tailnet, with screenshots of the login page and
  the signed-in sidebar for the PR.

## End state: one entrance

After P3 has run for a while (P4 below), production has exactly one address,
`https://agent-cloud.<tailnet>.ts.net`, for everyone, inside or outside the
tailnet. Tailnet members open the same URL; Serve on the `agent-cloud` node
does add identity headers for them, but the public entrance never reads
them, so they sign in with Google like everyone else (same email, same user
id, same DSH: AC-3 of dsh-login).

What goes, and what it touched:

| Removed | Was used by | Replacement |
|---|---|---|
| Cloudflare Tunnel, `cloudflared` service, `CLOUDFLARE_TUNNEL_TOKEN`, `agent-w.jolearning.com` DNS record, Cloudflare Access app | Old public entrance | `agent-cloud` Funnel |
| `GATE_AUTH=access` (Access JWT check) in `gate.mjs` | Cloudflare entrance only | none |
| `svc:agent-w` Serve (`agent-w.<tailnet>.ts.net`), the Service in the Tailscale admin console | Tailnet login for members | members use the `agent-cloud` URL |
| `compose.tailscale.yaml` and `GATE_AUTH=tailscale` for live | Live tailnet entrance before the platform overlay | `compose.platform.yaml` |
| `TAILSCALE_URL` in `.env` and its line in `deploy.sh`'s summary | Printing the tailnet address | `AUTH_PUBLIC_URL` |
| `agent-w.*` names in live `DSH_TRUSTED_HOSTS`; `DSH_PUBLIC_URL` pointing at a removed address | DSH's `/api` host fence and links | both set to the `agent-cloud` host |

What stays, and why:

- **Staging** keeps its tailnet-only entrance
  (`johome-desktop.<tailnet>.ts.net:8443`, the platform gate's tailnet
  listener; user confirmed 2026-12-24):
  it is for testing, the CI deploy checks it, and it is not production. So
  the gate's tailnet listener (`:8081`, `Tailscale-User-Login` via authd)
  stays in the code.
- **Live tailnet listener on loopback.** Live keeps publishing `:8081` on
  `127.0.0.1:3182` but nothing serves it to the tailnet. It stays for two
  reasons: `deploy.sh` checks `http://127.0.0.1:3182/__gate/health` after
  each deploy (change its label from "tailnet entrance" to "gate"), and it
  is the **break-glass way in** (below). Only processes on the server can
  reach it; that is the same trust as today.
- Tailscale on the server: SSH deploys (`deploy.sh`, CI to staging),
  staging, and the `agent-cloud` node.

**Break glass (Google sign-in broken, or the `agent-cloud` node down).**
The owner restores the tailnet entrance for themselves in one command on
the server, without a deploy:
`tailscale serve --bg --service=svc:agent-w --https=443 http://127.0.0.1:3182`
(the Service definition is kept in the admin console for this, unadvertised,
so nobody reaches it day to day). Turn it off again with
`tailscale serve --service=svc:agent-w --https=443 off`. Admin work that
needs no browser (invite, disable, domains) works anyway through
`docker compose exec authd node authd.mjs …` over SSH.
`dsh-server-deploy.md` gets a short "Break glass" section with these
commands.

## Rollout and rollback

1. **P1 (code)**: changes 1, 2, 4, 5, 6. Done in PR 157 (merged
   2026-12-24). Live unchanged until the owner sets `PUBLIC_ENTRANCE`.
2. **P2 (prove Google + Funnel)**: owner steps 1–3 with the tunnel still
   running: `COMPOSE_PROFILES=tunnel,multiuser,funnel`,
   `PUBLIC_ENTRANCE=funnel` (`deploy.sh` then needs both the tunnel token,
   because the `tunnel` profile is on, and the Google keys plus
   `PUBLIC_NODE_AUTHKEY` for the first funnel deploy). Check AC-1, AC-2, AC-4. If Google refuses the
   `ts.net` redirect, keep the tunnel and set up option B (cloud forwarder)
   before P3.
3. **P3 (Cloudflare off)**: `COMPOSE_PROFILES=multiuser,funnel` (drop
   `tunnel`), keep `PUBLIC_ENTRANCE=funnel`, redeploy; AC-3,
   AC-5. Invite the first outside testers.
4. **P4 (one entrance)**: see "End state: one entrance". The owner asked
   on 2026-12-23 to start P4 without waiting several days after P3.
   - Owner: stop serving `svc:agent-w` on the server
     (`tailscale serve --service=svc:agent-w --https=443 off`; keep the
     Service defined for break glass); delete the Cloudflare tunnel, the
     Access app and the `agent-w.jolearning.com` DNS record; in live `.env`
     set `DSH_PUBLIC_URL` to the `agent-cloud` URL, drop the `agent-w.*`
     names from `DSH_TRUSTED_HOSTS`, remove `TAILSCALE_URL` and
     `CLOUDFLARE_TUNNEL_TOKEN`; redeploy.
   - One PR (agent): removes `cloudflared` from `compose.yaml`, the
     `tunnel` profile and `PUBLIC_ENTRANCE=tunnel` from `deploy.sh`,
     `GATE_AUTH=access` from `gate.mjs`, `compose.tailscale.yaml`,
     `GATE_AUTH=tailscale` from `gate.mjs` (staging already uses
     `GATE_AUTH=platform`, checked 2026-12-24), `TAILSCALE_URL` from
     `.env.example` and `deploy.sh`; relabels the 3182 health line; adds
     the break-glass section to `dsh-server-deploy.md`; updates tests. The
     platform tailnet listener stays (staging, break glass).
     `access-gate` uses profile `multiuser` (the `tunnel` profile is gone).
     Staging `COMPOSE_PROFILES` is `multiuser`.
   - Check AC-8 and AC-9.

### As built (P4)

P4 removes the Cloudflare tunnel service, the `tunnel` profile,
`PUBLIC_ENTRANCE=tunnel`, `GATE_AUTH=access`, `GATE_AUTH=tailscale`,
`compose.tailscale.yaml` and `TAILSCALE_URL`. The gate default is
`platform`. Live `deploy.sh` requires `PUBLIC_ENTRANCE` of `funnel` or
`forwarder`, refuses `compose.tailscale.yaml` and a leftover `tunnel`
profile, and prints the loopback health line as `(gate)`. After the P4
image is deployed, `--remove-orphans` drops a leftover `cloudflared`
container because that service is no longer in the compose file. Owner
dashboard and `.env` steps stay with the owner; this PR does not change
the live server.

Rollback (P2/P3): put `tunnel` back in `COMPOSE_PROFILES`, drop `funnel`,
and redeploy (the `funnel` container stops, so the public URL is gone).
Rollback after P4: `deploy.sh --ref` with the previous commit, which still
has `cloudflared` and the old gate modes.

## Open questions

1. Consent screen: In production without verification (recommended) or
   Testing with a 100-user list, depending on what Google asks for the
   `ts.net` authorized domain.
2. Confirm "email (?)" means invited individual addresses (assumed here).
