# Our own login: Google, Tailscale and a user database

Status: Draft (G1 + G2 + G5 implemented; G3 + G4 config ready, owner deploys; session index on its own Postgres) · Owner: Claude (thread "Design Google login for agent-os") ·
Related: [Deploy DSH to a home server](dsh-server-deploy.md) (our own login
after G4), [One DSH per person](dsh-per-user.md) (`userd`, registry),
[Staging copy of the platform](dsh-staging.md) (tailnet entrance),
[Multi-user agent platform on DSH](dsh-multi-user-platform.md) (layer 1,
gateway), [DSH sandboxes, shared sessions and the security
manager](dsh-sandboxes-sharing-security.md) (Postgres)

Date: 2026-12-20.

## Purpose

Today two outside systems decide who may use the platform:

- the live site (`agent-w.jolearning.com`) trusts **Cloudflare Access**
  (Google, emails ending `@jolearning.com`), and
- staging trusts **`tailscale serve`** (`Tailscale-User-Login`, an allow-list
  in `GATE_ALLOWED_LOGINS`).

Neither keeps a record of people, so there is no invite list, no logout, no
way to let in a Gmail address outside `jolearning.com`, and live and staging
log in differently. This spec moves login into the platform: Google sign-in
done by our own service, Tailscale identity accepted on the tailnet entrance,
and both mapped to one user record in Postgres.

## Decisions (user, 2026-12-20)

- **Google only** as the sign-in provider (no GitHub, email or password).
- **Option B**: our own Google login in front of DSH, **with Postgres now**
  (users, identities, sessions), not a file-only first version.
- **Keep both entrances**: the Cloudflare Tunnel (public address) and the
  Tailscale reverse proxy (`*.ts.net`, tailnet only).
- **DSH's own login is not replaced.** DSH keeps its launch token and
  browser-session cookie; the gate keeps minting that cookie for a person it
  has verified (as it does now for Cloudflare Access).
- **`@jolearning.com` is let in automatically** (`allowed_domains`): anyone
  with a verified Google email or Tailscale login in that domain gets an
  active user on first sign-in. Other emails need an invite.
- **Sessions last 14 days**, extended while the person keeps using the site.
- **No code shared with zhao5.** zhao5's login (`backend/app/services/auth.py`,
  Python/FastAPI/SQLAlchemy) is the reference design; its patterns are ported,
  not imported. Linking a home-server login to zhao5's production would couple
  the two systems.

## What exists today (as read on 2026-12-20)

| Piece | Where | Behavior |
|---|---|---|
| DSH login | `vendor/dsh` (`browser-auth.ts`) | Single owner: a launch-token link, then a v1 browser-session cookie signed with the secret in `<DSH home>/.credentials.yaml`. No OIDC. |
| access-gate | `docker/access-gate/gate.mjs` | `GATE_AUTH=platform`: public entrance resolves the Google session cookie; tailnet entrance asks authd about `Tailscale-User-Login`. Then replaces DSH cookies with one it signs, sets `X-Agent-OS-User`, and (per-person mode) asks `userd` for the person's container. |
| Users | `userd` `users/registry.json` | Email to id (`u` + 12 base32). `PLATFORM_ALLOWED_EMAILS` can narrow who gets a workspace. |
| Postgres | [PR 125](https://github.com/jolearningusa/agent-os/pull/125) | Standalone pilot (`compose.session-pilot.yaml`) for the session index; later integrated with the platform on a dedicated `session-postgres` instance. |
| zhao5 Google login | `jolearningusa/zhao5` | Authorization code + PKCE + nonce, HMAC-signed short-lived state, `prompt=select_account`, `return_to` sanitized, `identity_accounts` keyed by provider + subject, `auth_sessions` storing only a token hash. |

## Scope and non-goals

In scope: a new `authd` service and a shared `postgres` service; a Google
sign-in flow; a session cookie; the gate's two entrances; an invite list;
logout; importing today's registry so ids do not change.

Not in scope: other providers, team management, the session index tables. PR
125's indexer keeps its own Postgres instance (`session-postgres`, database
`agentos_sessions`, role `session_indexer`) with its own volume, credentials
and internal network — the login database is never shared with imported
conversation data (user decision, 2026-12-20). An admin CLI came first; the
`/m/admin/users` page (G5) now covers the same invite / role / domain
operations in the browser.

## Architecture

```text
public:   browser ─► Funnel (agent-cloud) ─► access-gate :8080 (entrance "public")
                                              │  cookie agentos_session
                                              │  /__auth/* ─► authd :8090 ─► Google
tailnet:  staging Serve / live break glass ─► 127.0.0.1:<port> ─► access-gate :8081 (entrance "tailnet")
                                              │  Tailscale-User-Login ─► authd
                                              ▼
                         userd ─► dsh-<id>:3080 (DSH cookie minted by the gate)

authd ─► postgres (database agentos_auth, role authd)
```

- **`authd`** (new, Node 24, one dependency `pg`, same pin as PR 125's
  indexer) owns the user database and the Google client secret. Nothing else
  connects to `agentos_auth`.
- **`access-gate`** keeps no state of its own. It sends `/__auth/*` to `authd`
  and, for every other request, asks `authd` who the session belongs to
  (cached for 60 seconds per session hash).
- **`postgres`** (`postgres:17`, `multiuser` profile, volume `pg-data`, no
  published port). Holds only `agentos_auth` for `authd`; nobody else
  connects to it.
- **`session-postgres`** (`postgres:17`, `session-index` profile, volume
  `session-pg-data`, internal `session-db` network, its own admin password).
  Holds only `agentos_sessions` for the session indexer. A second instance,
  not a second database on `postgres`: the two share no volume, network,
  role or credential. Both are unpublished. The staging overlay enables it;
  live does not.
- **`userd`** is unchanged in the first slices: the gate still sends it the
  person's email. `authd` reuses the registry's ids so folders and containers
  keep their names.

**DSH browser-cookie identity.** The gate still mints the DSH v1 browser
cookie itself. The cookie carries a 16-byte `nonce` and an expiry fixed for
the UTC day (start of day plus two days), so repeated requests for a login
keep one DSH login identity and do not rewrite DSH's device-credential
journal. The nonce is an HMAC-SHA256 of the login identity under the person's
DSH browser-session secret: `__Host-agentos_session` on the public entrance,
and the verified tailnet email plus the UTC day on the tailnet entrance.
The raw session cookie is still stripped and never forwarded. The gate may
still re-sign the cookie on each request; only the nonce and expiry need to
stay stable. If the authenticated identity is missing, the gate fails closed
rather than minting an unbound cookie.

## The two entrances

The gate opens one listener per entrance. Each listener accepts exactly one
kind of proof, so a header that is meaningful on one entrance is ignored on the
other.

| Entrance | Listener | Reached by | Proof accepted | Ignored |
|---|---|---|---|---|
| public | `:8080` on the `agent-os` network | `funnel` only | `agentos_session` cookie | any `Tailscale-*` header (stripped) |
| tailnet | `:8081`, published on host `127.0.0.1` only | staging `tailscale serve`, or live break glass | `Tailscale-User-Login` | — (cookie not needed) |

**Tailscale identity** is the login name of the account the person used to
join the tailnet. For accounts from the `jolearning.com` Google Workspace it is
the same `@jolearning.com` email as their Google sign-in, so both entrances
land on the same user. People invited to the tailnet with a personal Gmail or
GitHub account show that login instead (`name@gmail.com`, `name@github`).
Tagged devices have no user login and are refused. `authd` accepts a
Tailscale login only when it matches an invited or active user's email, an
existing `tailscale` identity, or an email in `allowed_domains`.

**Google on `*.ts.net`**: `ts.net` is a public suffix, so Google may refuse a
`*.ts.net` redirect URI or ask to verify the tailnet's domain (open question
1). The design does not need it: the tailnet entrance uses Tailscale identity
and never redirects to Google.

## User flow (public entrance)

1. A browser without a valid `agentos_session` cookie gets `302` to
   `/__auth/login?return_to=<path>` (API and WebSocket requests get `401`).
2. `/__auth/login` shows one button, "Sign in with Google", and links to
   `/__auth/google/start`.
3. `authd` creates `state`, `nonce` and a PKCE verifier, stores them in a
   10-minute HMAC-signed cookie `agentos_oauth` (path `/__auth/`), and
   redirects to Google with `scope=openid email profile`,
   `code_challenge_method=S256`, `prompt=select_account`.
4. Google returns to `/__auth/google/callback`. `authd` checks `state` against
   the signed cookie, exchanges the code (with the verifier and client secret),
   and verifies the ID token: RS256 signature by a key from Google's JWKS
   (cached, refetched once on an unknown `kid`), `iss` is
   `https://accounts.google.com` or `accounts.google.com`, `aud` is our client
   id, not expired, `nonce` matches, `email_verified` is true.
5. It finds the identity by Google `sub`. A new `sub` is linked to the user
   whose email equals the verified email; if there is none and the email's
   domain is in `allowed_domains`, a new active user is created (reusing the
   registry id if the email has one). Otherwise the person sees "Ask an admin
   to invite you" (`403`) and nothing is stored.
6. It creates a session and sets `agentos_session` (`__Host-` prefix, `Secure`,
   `HttpOnly`, `SameSite=Lax`, path `/`), then redirects to the sanitized
   `return_to` (same-origin path only; default `/`).
7. `/__auth/logout` (POST, same-origin) revokes the session and clears the
   cookie.

## Data (`agentos_auth`)

```sql
users      (id text primary key,            -- u + 12 base32, from registry.json
            email text unique not null,     -- lower-case
            display_name text,
            role text not null default 'member',    -- admin | member
            status text not null default 'invited', -- invited | active | disabled
            created_at timestamptz, last_login_at timestamptz)
identities (provider text,                  -- google | tailscale
            subject text,                   -- Google sub | Tailscale login
            user_id text references users,
            email_at_link text, created_at timestamptz,
            primary key (provider, subject))
sessions   (token_hash bytea primary key,   -- SHA-256 of the cookie value
            user_id text references users,
            entrance text,                  -- public
            created_at timestamptz, last_seen_at timestamptz,
            expires_at timestamptz, revoked_at timestamptz)
allowed_domains (domain text primary key)   -- anyone verified @domain may join; seeded with jolearning.com
schema_migrations (version int primary key, applied_at timestamptz)
```

- The cookie value is 32 random bytes (base64url); only its hash is stored.
- Sessions last 14 days and slide by `last_seen_at`, updated at most once an
  hour. Disabling a user revokes all their sessions.
- First start imports `users/registry.json`: each email becomes an `active`
  user with its existing id. `PLATFORM_ALLOWED_EMAILS` and
  `ACCESS_ALLOWED_EMAIL_DOMAIN` seed invites and `allowed_domains`.
- An admin CLI (`docker compose exec authd node authd.mjs invite|disable|list`)
  manages invites until the admin page exists.

## Interfaces

`authd` (internal, bearer `AUTHD_TOKEN` except the browser routes the gate
forwards):

| Route | Caller | Result |
|---|---|---|
| `GET /__auth/login`, `/__auth/google/start`, `/__auth/google/callback`, `POST /__auth/logout` | browser via gate (public entrance only) | flow above |
| `POST /sessions/resolve {token_hash}` | gate | `200 {user_id, email, display_name, role}` or `404` |
| `POST /identities/tailscale {login}` | gate (tailnet entrance) | `200 {user_id, email, role}` or `403` |
| `GET /health` | compose | `200` when Postgres answers |

`POST /identities/tailscale` also takes `name`, the person's
`Tailscale-User-Name` (RFC 2047 decoded by the gate); authd stores it as
`display_name`. Every user answer carries `display_name`.

The gate answers `GET /m/api/me` for a signed-in person on either entrance:
`{email, name, entrance, sign_out}`, for the account menu in Agent Cloud
(`sign_out` is the logout URL on the public entrance from G2, `null` on the
tailnet entrance, where there is no session to end).
`docker/dsh/patches/0005-agent-cloud-account.patch` uses it: DSH's account
menu shows the person's name and email in place of DSH's own DeepSeek-account
"Sign in" (2026-12-20, user: the button was confusing; models come from the
platform), and a "Sign out" item when `sign_out` is set.

![Account menu, tailnet entrance](img/account-menu-tailnet.png)
![Account menu, public entrance with sign-out](img/account-menu-public.png)

Admin CLI as built: `docker compose exec authd node authd.mjs
invite|disable|enable <email>`, `list`, `domains`,
`allow-domain|disallow-domain <domain>`. Start-up seeds (`AUTH_ALLOWED_DOMAINS`,
`AUTH_INVITE_EMAILS`, `AUTH_ADMIN_EMAILS`) only add.

As built (G5): the admin work is also a browser page, `/m/admin/users`, linked
from the `/m/` index for admins only. The gate renders it and posts form
changes to a new authd HTTP admin API: `POST /admin/list|invite|disable|enable|
allow-domain|disallow-domain`. Every call carries the `actor` the gate
authenticated, and authd — the only holder of the user table — re-checks that
the actor is an active admin before any write, so a forged body cannot grant
access. The gate sends only authenticated identities as `actor`, requires a
same-origin form post (CSRF), caches the actor's role for the UI only, and
never exposes the CLI or the database. The page lists people (role, status,
last sign-in) with invite / promote / demote / disable / enable actions and
the allowed-domain list with add / remove; changes take effect immediately.
The CLI stays for break-glass use.

Gate configuration: `GATE_AUTH=platform` is the only mode (P4 of
[dsh-public-login.md](dsh-public-login.md) removed `access` and
`tailscale`). New `.env` entries: `GOOGLE_CLIENT_ID`,
`GOOGLE_CLIENT_SECRET` (secret), `AUTH_PUBLIC_URL` (for the redirect URI),
`AUTHD_TOKEN`, `AUTH_STATE_SECRET`, `POSTGRES_PASSWORD`, `AUTHD_DB_PASSWORD`
(secrets, created by `deploy.sh` like `USERD_TOKEN`), `GATE_TAILNET_PORT`.

As built (G3 + G4 config, then P4 of
[dsh-public-login.md](dsh-public-login.md)): `compose.tailscale.yaml` is
gone. Live uses `compose.platform.yaml`: one `access-gate` in `platform`
mode serves both entrances. The public listener (8080) is reached by
Funnel on `agent-cloud`; Google sign-in is the login. The tailnet listener
(8081) is published on the host's loopback
(`127.0.0.1:${GATE_TAILSCALE_HOST_PORT:-3182}`) for the deploy health
check and break glass, so the same gate, userd registry and person id
serve both addresses. `AUTH_ALLOWED_DOMAINS` and `AUTH_ADMIN_EMAILS` seed
authd on live (as staging already does). `deploy.sh` requires the Google
keys when `PUBLIC_ENTRANCE` is `funnel` or `forwarder`, waits for the
gate, and prints the Funnel URL.

As built (G2): the gate proxies `/__auth/*` verbatim to `authd` on the public
entrance only, and answers other public requests from `agentos_session` —
`302 /__auth/login?return_to=…` for an HTML navigation, `401` for an API or
WebSocket request. It hashes the cookie with SHA-256 before calling
`/sessions/resolve` and caches the answer 60 seconds, so no raw cookie value
leaves the gate. The session cookie is `__Host-agentos_session`; the PKCE
state cookie is `agentos_oauth` (path `/__auth/`, 10 minutes). Both are
`Secure`, `HttpOnly`, `SameSite=Lax`; both are stripped before a request is
forwarded to DSH. The gate's `/m/api/me` adds `sign_out: '/__auth/logout'` on
the public entrance (`null` on the tailnet entrance, where there is no
session). Google endpoints can be overridden with `GOOGLE_AUTH_URL`,
`GOOGLE_TOKEN_URL` and `GOOGLE_JWKS_URL` for the fake-Google tests. Browser
routes return `503` until all four Google config values are set, so a
tailnet-only deployment (G1 staging) can run without them.

## Boundaries: security, privacy, data

- Only `authd` holds the Google client secret and the database password.
- The gate strips `Cookie: agentos_session`, `Tailscale-*` and
  `X-Agent-OS-User` before forwarding to DSH, then sets `X-Agent-OS-User`
  itself, as today.
- The tailnet listener binds the host's loopback only; a deploy check fails if
  it is published on any other address.
- `authd` logs user ids, routes, status and timings; never tokens, codes,
  ID tokens or cookie values. Emails only in the admin CLI output.
- Postgres has no published port; admins reach it with
  `docker compose exec postgres psql`. Nightly `pg_dump` follows the backup
  plan in the platform spec (M3).
- Google tokens are used once to read the profile and are not stored.

## Failure modes

| Failure | Effect |
|---|---|
| Postgres or `authd` down | New logins and uncached sessions fail with a clear `503` page; requests within the 60-second cache keep working. |
| Google unreachable | Sign-in fails with `502`; existing sessions keep working. |
| DSH bump changes the cookie format | As today: the gate fails closed and the post-deploy check catches it. |
| Clock skew | ID token `exp`/`iat` allow 60 seconds. |

## Acceptance criteria

- AC-1: Without a session, `GET /` on the public entrance redirects to
  `/__auth/login`; an API request gets `401`.
- AC-2: A Google callback with a wrong `state`, wrong `nonce`, wrong `aud`,
  bad signature, expired token or `email_verified=false` creates no session.
- AC-3: An invited email signs in, gets a session cookie with the attributes
  above, reaches its own DSH, and keeps its existing user id from the registry.
- AC-4: A verified Google email that is neither invited nor in
  `allowed_domains` gets `403` and no rows are written; a new verified
  `@jolearning.com` email gets an active user on first sign-in.
- AC-5: Logout revokes the session; the old cookie is refused within 60
  seconds.
- AC-6: On the tailnet entrance, an invited user's Tailscale login reaches the
  same user and DSH as their Google sign-in; an unknown login and a tagged
  device get `403`.
- AC-7: A `Tailscale-User-Login` header sent through the public entrance is
  ignored; a cookie sent to the tailnet entrance is not needed and not trusted.
- AC-8: The database stores no raw session token, OAuth code or Google token;
  `authd` logs contain none of them.
- AC-9: `authd` restarts and Postgres restarts keep users and sessions.
- AC-10: Repeated requests for one public session, or for one tailnet login
  within one UTC day, reach DSH with the same login `nonce` and `expiresAt`;
  a different public session changes the nonce, and the next UTC day advances
  tailnet's nonce and every login's expiry.

## Verification

Unit and HTTP tests run against a fake Google (local JWKS and token endpoint)
and a throwaway Postgres in CI (`services: postgres:17`). Staging checks AC-6
and AC-9 on the real tailnet; the live site checks AC-1, AC-3 and AC-5 with a
real Google account and screenshots of the login page. The gate's Node tests
check AC-7 and AC-10.

## Rollout and rollback

1. **G1**: `postgres` + `authd` (schema, invites CLI,
   `/identities/tailscale`, `/sessions/resolve`); gate `GATE_AUTH=platform`
   tailnet entrance and `/m/api/me`. Staging switches from
   `GATE_AUTH=tailscale` to it (only the tailnet listener is published).
   As built, ids are not bulk-imported from `registry.json`: authd asks
   userd's `POST /whois` when it first creates a user, so people who already
   have a DSH folder keep their id. A brand-new person still gets an id from
   each of authd and userd until userd takes ids from authd (G2); the gate
   keeps routing by email, so nothing breaks.
2. **G2**: Google flow in `authd`, public entrance in the gate. Owner creates
   the Google OAuth client (Web application; redirect
   `https://agent-w.jolearning.com/__auth/google/callback`). Live runs it
   while Cloudflare Access still guards the hostname, so nothing opens up.
   As built: `authd` serves `/__auth/login`, the Google start/callback with
   PKCE + nonce + signed state and a cached JWKS, and `POST /__auth/logout`;
   the gate proxies `/__auth/*`, resolves `agentos_session` via authd and adds
   the public sign-out URL. Unit/HTTP tests use a fake Google (local JWKS and
   token endpoint); a real Google account, the login-page screenshots and the
   live 302/401 checks remain deployment verification for the owner.
3. **G3**: Live gets the tailnet entrance too (`tailscale serve` on the
   server). As built: one gate in `platform` mode publishes its tailnet
   listener on the host loopback; `compose.platform.yaml` replaces the old
   second-gate tailscale overlay. The owner adds the Tailscale Service and
   points it at the loopback port; the repo change is the overlay + deploy
   checks + docs.
4. **G4**: Turn off the Cloudflare Access application for the hostname; drop
   `GATE_AUTH=access` and `tailscale` code paths. As built (config half): live
   no longer requires `ACCESS_*`, and the public entrance behind the tunnel
   uses Google sign-in. The owner deletes the Access application and keeps the
   Google OAuth client in the dashboard. As built (P4 of
   [dsh-public-login.md](dsh-public-login.md)): the `access` and `tailscale`
   code paths are gone; rollback is the previous `--ref`.
5. **G5**: `/m/admin/users` page. As built: an admin-only page in the gate
   backed by authd's HTTP admin API, with the actor's role re-checked by authd
   on every call (see "As built (G5)"). As built (data separation, user
   decision 2026-12-20): the PR 125 session indexer stays on its own
   `session-postgres` instance instead of joining authd's `postgres`;
   `agentos_sessions`, its role, volume, network and admin password are all
   separate. A `/m/admin/users` smoke test and the authd admin API tests run
   offline.

Rollback after P4: deploy the previous `--ref`. `authd` and `postgres` can
stay running unused. Turning Cloudflare Access back on is a dashboard step
for the owner and only works with a pre-P4 `--ref`.

## Open questions

1. Does Google accept a `*.ts.net` redirect URI? Not needed by this design;
   matters only if Google sign-in is wanted on the tailnet address.
   2026-12-24: now needed for the public entrance without Cloudflare; see
   [Public Google sign-in over Tailscale Funnel](dsh-public-login.md), which
   proves it in its rollout step P2 before Cloudflare is removed. P1–P4
   code of that spec is in the tree; after P4 the live public entrance is
   Funnel.
Answered 2026-12-20: `@jolearning.com` is let in automatically; sessions
last 14 days, sliding.
