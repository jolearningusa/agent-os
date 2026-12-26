// Access gate: lets signed-in people into DSH without DSH's launch-token link.
// Spec: docs/dsh_specs/dsh-login.md, docs/dsh_specs/dsh-public-login.md
// and docs/dsh_specs/dsh-per-user.md (one DSH per person).
//
// GATE_AUTH=platform (the only mode after P4). Two listeners:
//   public  :8080  Funnel -> access-gate -> Google session via authd
//   tailnet :8081  loopback / staging Serve / break glass -> Tailscale login via authd
// Single mode (no USERD_URL):  access-gate -> dsh:3080
// Per-person mode (USERD_URL): access-gate -> dsh-<id>:3080, where userd maps
//   the email to a person id, starts that person's container on demand and
//   hands the gate its browser-session secret.
//
// For an accepted request the gate replaces any DSH browser cookie with one it
// signs with DSH's own browser-session secret (read-only from DSH's home), so
// DSH treats the browser as logged in. The signed cookie carries a stable login
// nonce and a stable expiry for the UTC day, so repeated requests do not create
// a new DSH login record each time. Requests that do not come through the gate
// (the loopback port) still need DSH's token. No dependencies beyond Node itself.
import { createHash, createHmac } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { fileURLToPath } from 'node:url'

const env = (name, fallback) => {
  const value = process.env[name] ?? fallback
  if (value === undefined || value === '') {
    console.error(`access-gate: ${name} is required`)
    process.exit(1)
  }
  return value
}

// Session and OAuth cookies set by authd (docs/dsh_specs/dsh-login.md, G2).
// Kept in sync with docker/authd/authd.mjs; gate.mjs is copied on its own.
const SESSION_COOKIE = '__Host-agentos_session'
const OAUTH_COOKIE = 'agentos_oauth'

function cookieValue(header, name) {
  for (const part of String(header ?? '').split(';')) {
    const at = part.indexOf('=')
    if (at < 0) continue
    if (part.slice(0, at).trim() === name) return part.slice(at + 1).trim()
  }
  return null
}

// Public Google start/callback: 20 requests per minute per client IP
// (docs/dsh_specs/dsh-public-login.md). IPs stay in memory and are not logged.
export const AUTH_RATE_LIMIT = 20
export const AUTH_RATE_WINDOW_MS = 60_000
const AUTH_RATE_PATHS = new Set(['/__auth/google/start', '/__auth/google/callback'])

/** Client IP for the public entrance. Serve sets X-Forwarded-For; :8080 is
 *  reachable only from the compose network. */
export function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim()
  if (forwarded) return forwarded
  return req.socket?.remoteAddress || 'unknown'
}

export function isFunnelRequest(req) {
  return String(req.headers['tailscale-funnel-request'] ?? '') === '?1'
}

export function isAuthRateLimitedPath(url) {
  return AUTH_RATE_PATHS.has(String(url ?? '').split('?')[0])
}

/** Sliding window: true when this key is still within the limit. */
export function createAuthRateLimiter({
  limit = AUTH_RATE_LIMIT, windowMs = AUTH_RATE_WINDOW_MS, now = Date.now,
} = {}) {
  const hits = new Map()
  return function allow(key) {
    const t = now()
    const recent = (hits.get(key) ?? []).filter((stamp) => t - stamp < windowMs)
    if (recent.length >= limit) {
      hits.set(key, recent)
      return false
    }
    recent.push(t)
    hits.set(key, recent)
    if (hits.size > 10_000) {
      for (const [other, stamps] of hits) {
        const kept = stamps.filter((stamp) => t - stamp < windowMs)
        if (kept.length) hits.set(other, kept)
        else hits.delete(other)
      }
    }
    return true
  }
}

export const config = () => {
  // platform: our own login (docs/dsh_specs/dsh-login.md). Two listeners:
  // the public one (GATE_PORT, for Funnel) forwards /__auth/* to authd
  // for Google sign-in and resolves the agentos_session cookie with authd;
  // the tailnet one (GATE_TAILNET_PORT, published on the host's loopback)
  // asks authd which Tailscale logins get in.
  const authMode = process.env.GATE_AUTH || 'platform'
  if (authMode !== 'platform') {
    console.error(`access-gate: GATE_AUTH must be platform, not ${authMode}`)
    process.exit(1)
  }
  return {
    authMode,
    listenPort: Number(env('GATE_PORT', '8080')),
    upstreamHost: env('GATE_UPSTREAM_HOST', 'dsh'),
    upstreamPort: Number(env('GATE_UPSTREAM_PORT', '3080')),
    tailnetPort: Number(env('GATE_TAILNET_PORT', '8081')),
    authdUrl: env('AUTHD_URL'),
    authdToken: env('AUTHD_TOKEN'),
    credentialsFile: env('DSH_CREDENTIALS_FILE', '/data/dsh-home/.credentials.yaml'),
    userdUrl: process.env.USERD_URL || '',
    userdToken: process.env.USERD_URL ? env('USERD_TOKEN') : '',
    // catalogd for /m/catalog (docs/dsh_specs/dsh-workspaces-specialists.md).
    catalogdUrl: process.env.CATALOGD_URL || '',
    catalogdToken: process.env.CATALOGD_URL ? env('CATALOGD_TOKEN') : '',
  }
}

const b64url = (buf) => Buffer.from(buf).toString('base64url')
const fromB64url = (text) => Buffer.from(text, 'base64url')

/**
 * Platform mode, tailnet entrance: authd maps the Tailscale login to an
 * invited or allowed user's email. Accepted logins are cached for 60 seconds
 * so a disabled user is refused within a minute.
 */
export function authdClient(cfg, fetchImpl = fetch, ttlMs = 60000) {
  const cache = new Map()
  const names = new Map()
  const roles = new Map()
  async function tailnetUser(req) {
    const login = String(req.headers['tailscale-user-login'] ?? '').trim().toLowerCase()
    if (!login) return 'deny:no-tailscale-login'
    if (!login.includes('@') || /[\s,]/.test(login)) return 'deny:bad-tailscale-login'
    const hit = cache.get(login)
    if (hit && hit.until > Date.now()) return hit.email
    const res = await fetchImpl(`${cfg.authdUrl}/identities/tailscale`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.authdToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ login, name: headerName(req.headers['tailscale-user-name']) }),
    })
    if (res.status === 403) return 'deny:not-invited'
    if (!res.ok) throw new Error(`authd ${res.status}`)
    const { email, display_name: name, role } = await res.json()
    if (typeof email !== 'string' || !email.includes('@')) throw new Error('authd: bad answer')
    if (cache.size > 1000) { cache.clear(); names.clear(); roles.clear() }
    cache.set(login, { email, until: Date.now() + ttlMs })
    names.set(email, typeof name === 'string' ? name : null)
    if (role === 'admin' || role === 'member') roles.set(email, role)
    return email
  }
  tailnetUser.nameOf = (email) => names.get(email) ?? null
  /** Cached role for the account menu / admin page; null when unknown. */
  tailnetUser.roleOf = (email) => roles.get(email) ?? null

  /**
   * Platform mode, public entrance: resolve the signed-in session cookie.
   * The cookie value is hashed before it leaves the gate; authd stores only
   * hashes. Answers are cached for 60 seconds so a revoked session is refused
   * within a minute (AC-5). Returns the person's email or a deny reason.
   */
  async function publicUser(req) {
    const token = cookieValue(req.headers.cookie, SESSION_COOKIE)
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return 'deny:no-session'
    const hash = createHash('sha256').update(token).digest('hex')
    const hit = cache.get(`session:${hash}`)
    if (hit && hit.until > Date.now()) return hit.email
    const res = await fetchImpl(`${cfg.authdUrl}/sessions/resolve`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.authdToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ token_hash: hash }),
    })
    if (res.status === 404) return 'deny:no-session'
    if (!res.ok) throw new Error(`authd ${res.status}`)
    const { email, display_name: name, role } = await res.json()
    if (typeof email !== 'string' || !email.includes('@')) throw new Error('authd: bad answer')
    if (cache.size > 1000) { cache.clear(); names.clear(); roles.clear() }
    cache.set(`session:${hash}`, { email, until: Date.now() + ttlMs })
    names.set(email, typeof name === 'string' ? name : null)
    if (role === 'admin' || role === 'member') roles.set(email, role)
    return email
  }
  tailnetUser.publicUser = publicUser
  return tailnetUser
}

/** Call authd's admin API (G5). The signed-in actor travels in the body so
 *  authd — the only holder of the user table — enforces the admin role;
 *  a forged request from the browser cannot name a different actor. */
export function adminClient(cfg, fetchImpl = fetch) {
  const call = async (path, actor, extra = {}) => {
    const res = await fetchImpl(`${cfg.authdUrl}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.authdToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ actor, ...extra }),
    })
    let body = {}
    try { body = await res.json() } catch { /* non-JSON error */ }
    return { status: res.status, body }
  }
  return {
    list: (actor) => call('/admin/list', actor),
    invite: (actor, email, role) => call('/admin/invite', actor, { email, role }),
    setStatus: (actor, email, enable) => call(enable ? '/admin/enable' : '/admin/disable', actor, { email }),
    allowDomain: (actor, domain, allow) => call(allow ? '/admin/allow-domain' : '/admin/disallow-domain', actor, { domain }),
  }
}

/** Proxy /__auth/* (browser sign-in, callback, logout) to authd, verbatim. */
async function proxyAuth(req, res, cfg, fetchImpl = fetch) {
  const headers = { host: new URL(cfg.authdUrl).host }
  for (const name of ['cookie', 'content-type', 'accept', 'origin', 'referer']) {
    if (req.headers[name] !== undefined) headers[name] = req.headers[name]
  }
  const hasBody = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH'
  const init = { method: req.method, headers, redirect: 'manual', signal: AbortSignal.timeout(15000) }
  if (hasBody) {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    init.body = Buffer.concat(chunks)
  }
  const up = await fetchImpl(`${cfg.authdUrl}${req.url}`, init)
  const out = {}
  for (const name of ['set-cookie', 'location', 'content-type', 'cache-control']) {
    const value = up.headers.getSetCookie?.() ?? (up.headers.get(name) === null ? undefined : [up.headers.get(name)])
    if (name === 'set-cookie') {
      if (value?.length) out['set-cookie'] = value
    } else if (up.headers.get(name) !== null) {
      out[name] = up.headers.get(name)
    }
  }
  res.writeHead(up.status, out)
  res.end(Buffer.from(await up.arrayBuffer()))
}

/**
 * Tailscale-User-Name as text. Tailscale sends non-ASCII names as an RFC 2047
 * encoded word (=?utf-8?q?...?= or =?utf-8?b?...?=); Node reads raw header
 * bytes as latin1.
 */
export function headerName(value) {
  let text = String(value ?? '').trim()
  const word = text.match(/^=\?utf-8\?([qb])\?(.*)\?=$/i)
  if (word) {
    try {
      text = word[1].toLowerCase() === 'b'
        ? Buffer.from(word[2], 'base64').toString('utf8')
        : Buffer.from(word[2].replace(/_/g, ' ').replace(/=([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8')
    } catch { return null }
  } else if (/[\u0080-\u00ff]/.test(text)) {
    text = Buffer.from(text, 'latin1').toString('utf8')
  }
  text = text.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100)
  return text || null
}

async function authenticate(req, cfg, entrance) {
  if (entrance === 'tailnet') return cfg.tailnetUser(req)
  return cfg.publicUser(req)
}

// ---- DSH browser cookie (vendor/dsh/packages/client/connection/src/browser-auth.ts)

/** Read DSH's browser-session signing secret from its credentials file. */
export function readDshSecret(yamlText) {
  const block = yamlText.split(/\n(?=  \S)/).find((b) => b.trimStart().startsWith('client-connection/browser-session:'))
  const match = block?.match(/^\s+secret:\s*['"]?([A-Za-z0-9_-]{43})['"]?\s*$/m)
  if (!match) throw new Error('browser-session secret not found')
  const secret = fromB64url(match[1])
  if (secret.length !== 32) throw new Error('browser-session secret has the wrong length')
  return secret
}

export const dshCookieName = (authority) => `dsh-auth-${b64url(createHash('sha256').update(authority).digest())}`

const DSH_COOKIE_DAY_MS = 24 * 60 * 60 * 1000
const DSH_LOGIN_NONCE_BYTES = 16

/**
 * Stable 16-byte nonce for one authenticated browser login, so DSH's device
 * credential journal does not grow on every request. Public logins keep one
 * nonce for their platform session; tailnet logins rotate it each UTC day.
 */
export function dshLoginNonce(secret, entrance, identity, now = Date.now()) {
  if (entrance !== 'public' && entrance !== 'tailnet') {
    throw new Error(`access-gate: unknown DSH login entrance ${JSON.stringify(entrance)}`)
  }
  if (typeof identity !== 'string') throw new Error('access-gate: DSH login identity is required')
  const normalized = entrance === 'tailnet' ? identity.trim().toLowerCase() : identity
  if (normalized.length === 0) throw new Error('access-gate: DSH login identity is required')
  const day = entrance === 'tailnet' ? `\0${Math.floor(now / DSH_COOKIE_DAY_MS)}` : ''
  return b64url(createHmac('sha256', secret)
    .update('agent-os/dsh-login-nonce\0')
    .update(entrance)
    .update('\0')
    .update(normalized)
    .update(day)
    .digest().subarray(0, DSH_LOGIN_NONCE_BYTES))
}

/** A DSH v1 browser-session cookie value for this authority, keeping the login
 *  nonce and expiry stable for the UTC day. */
export function dshCookieValue(authority, secret, nonce, now = Date.now()) {
  const expiresAt = Math.floor(now / DSH_COOKIE_DAY_MS) * DSH_COOKIE_DAY_MS + 2 * DSH_COOKIE_DAY_MS
  const payload = { version: 1, authority, issuedAt: now, expiresAt, nonce }
  const body = b64url(Buffer.from(JSON.stringify(payload), 'utf8'))
  return `v1.${body}.${b64url(createHmac('sha256', secret).update(body).digest())}`
}

/** Drop browser-sent DSH v1 cookies and add the gate's with the login nonce; keep other cookies.
 *  Platform cookies are never forwarded to DSH (spec "Boundaries"). */
export function rewriteCookies(cookieHeader, authority, secret, nonce, now = Date.now()) {
  const kept = (cookieHeader ?? '').split(';').map((s) => s.trim()).filter((s) => {
    if (!s) return false
    const name = s.slice(0, s.indexOf('=')).trim()
    if (name === SESSION_COOKIE || name === OAUTH_COOKIE) return false
    if (!s.startsWith('dsh-auth-')) return true
    // Keep DSH's own v2 (API peer) cookies, which DSH mints after login.
    return s.slice(s.indexOf('=') + 1).startsWith('v2.')
  })
  kept.push(`${dshCookieName(authority)}=${dshCookieValue(authority, secret, nonce, now)}`)
  return kept.join('; ')
}

// ---- proxy -----------------------------------------------------------------

function deny(res, reason) {
  res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
  res.end('Forbidden: sign in with an allowed account.\n')
  console.log(`access-gate: denied ${reason}`)
}

/** No valid session on the public entrance: a page navigation is sent to
 *  Google sign-in; API and WebSocket requests get 401 (spec AC-1). */
function needsLogin(req, res) {
  const acceptsHtml = (req.headers.accept ?? '').includes('text/html')
  if (req.method === 'GET' && acceptsHtml) {
    const back = req.url.startsWith('/') && !req.url.startsWith('//') ? req.url : '/'
    res.writeHead(302, { location: `/__auth/login?return_to=${encodeURIComponent(back)}`, 'cache-control': 'no-store' })
    res.end()
  } else {
    res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ error: 'sign_in_required' }) + '\n')
  }
}

function forwardHeaders(req, email, secret, entrance, now = Date.now()) {
  const identity = entrance === 'public'
    ? cookieValue(req.headers.cookie, SESSION_COOKIE)
    : email
  const nonce = dshLoginNonce(secret, entrance, identity ?? '', now)
  const headers = { ...req.headers }
  // The DSH listener is plain HTTP, so its cookie audience is the bare Host.
  headers.cookie = rewriteCookies(req.headers.cookie, req.headers.host ?? '', secret, nonce, now)
  headers['x-agent-os-user'] = email
  delete headers['cf-access-jwt-assertion']
  for (const name of Object.keys(headers)) if (name.startsWith('tailscale-')) delete headers[name]
  return headers
}

// ---- per-person routing (userd) --------------------------------------------

const PAGES = {
  starting: ['Starting your workspace…', 'Your own agent is starting. This page reloads by itself in a few seconds.', true],
  capacity_full: ['The server is busy', 'Too many workspaces are running right now. Try again in a minute.', true],
  failed: ['Your workspace could not start', 'Please try again in a minute. If it keeps happening, tell the admin.', false],
  not_invited: ['No access yet', 'Ask an admin to add your address.', false],
  upstream_unavailable: ['Lost connection to your workspace', 'Reconnecting…', true],
  catalog_unavailable: ['The catalog is unavailable', 'The catalog service is not answering. Try again in a minute. If it keeps happening, tell the admin.', false],
  no_workspace: ['Open Agent Cloud once first', 'Your catalog choices are kept with your workspace. Open Agent Cloud once, then come back to this page.', false],
  needs_upgrade: ['Needs upgrade', 'Your device\'s DSH image is below the version this platform requires. Update the image on your device. The platform does not replace it for you.', false],
  offline: ['Your device is offline', 'The computer that runs your Agent Cloud is not connected right now. Start it or check its connection, then try again.', true],
}

/** The page (HTML for a browser navigation, JSON otherwise) shown while a person's DSH is not ready. */
export function statusPage(req, res, state) {
  const [title, text, retry] = PAGES[state] ?? PAGES.failed
  const status = state === 'not_invited' ? 403 : state === 'no_workspace' ? 409 : 503
  const headers = { 'cache-control': 'no-store' }
  if (retry) headers['retry-after'] = '2'
  if (req.method === 'GET' && (req.headers.accept ?? '').includes('text/html')) {
    res.writeHead(status, { ...headers, 'content-type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${retry ? '<meta http-equiv="refresh" content="2">' : ''}
<meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;color:#222}main{max-width:28rem;text-align:center}</style></head>
<body><main><h1>${title}</h1><p>${text}</p></main></body></html>\n`)
    return
  }
  res.writeHead(status, { ...headers, 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: state === 'starting' ? 'workspace_starting' : state === 'failed' ? 'workspace_failed' : state }) + '\n')
}

/** Asks userd for a person's DSH; caches ready answers for a few seconds. */
export function userdRouter(cfg, fetchImpl = fetch) {
  const cache = new Map() // email -> { id, host, secret, checkedAt }
  // userd names the container (its name depends on the stack); tests map ids to 127.0.0.1.
  const hostFor = cfg.hostFor ?? ((id, host) => (/^[a-z0-9][a-z0-9-]{0,62}$/.test(host ?? '') ? host : `dsh-${id}`))
  // A node id (n_…) is not a container name: never let hostFor replace it (DR2).
  const upstreamOf = (id, host, node) => (node ? host : hostFor(id, host))
  const call = async (method, path, body) => {
    const res = await fetchImpl(`${cfg.userdUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${cfg.userdToken}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    })
    const text = await res.text()
    return { status: res.status, json: text ? JSON.parse(text) : {} }
  }
  return {
    /** @returns {Promise<{state:'ready', id, host, secret} | {state:string}>} */
    async resolve(email) {
      const hit = cache.get(email)
      if (hit && Date.now() - hit.checkedAt < 15000) return { state: 'ready', id: hit.id, host: upstreamOf(hit.id, hit.host, hit.node), secret: hit.secret }
      const ensured = await call('POST', '/ensure', { email })
      if (ensured.json.error) return { state: ensured.json.error }
      const { id, state, host, node } = ensured.json
      // A node host never falls back to the platform's `dsh-<id>` container.
      if (state !== 'ready') return { state, node: node === true }
      if (node === true && !(typeof host === 'string' && /^n_[a-z0-9]{8,}$/.test(host))) return { state: 'offline', node: true }
      // DSH keeps its secret in the person's home, so it survives restarts.
      let secret = hit?.id === id ? hit.secret : undefined
      if (!secret) {
        const got = await call('GET', `/users/${id}/browser-secret`)
        if (got.status !== 200) return { state: 'starting' }
        secret = fromB64url(got.json.secret)
      }
      cache.set(email, { id, host, node: node === true, secret, checkedAt: Date.now() })
      return { state: 'ready', id, host: upstreamOf(id, host, node === true), secret }
    },
    forget(email) { cache.delete(email) },
    /** The platform's GitHub App (CW4a). Only called for an admin authd confirmed. */
    github(method, path, body) { return call(method, path, body) },
    /** The person's conversations from userd (never starts their DSH). */
    async conversations(email) {
      const got = await call('POST', '/conversations', { email })
      if (got.json.error) return { state: got.json.error }
      return { state: 'ready', conversations: got.json.conversations ?? [] }
    },
    /** The person's workspaces from userd (never starts their DSH). */
    async workspaces(email) {
      const got = await call('POST', '/workspaces/list', { email })
      if (got.json.error) return { state: got.json.error }
      return { state: 'ready', id: got.json.id ?? null, workspaces: got.json.workspaces ?? [] }
    },
    async createWorkspace(email, title, icon, coding = {}) {
      return call('POST', '/workspaces', { email, title, icon, ...coding })
    },
    async addWorkspaceRepo(email, fields) {
      return call('POST', '/workspaces/repo', { email, ...fields })
    },
    async updateWorkspace(email, fields) {
      return call('POST', '/workspaces/update', { email, ...fields })
    },
    /** The image the person's next platform start uses, and the images they can pick. */
    async imageChoice(id) {
      const got = await call('GET', `/users/${id}/image`)
      return got.status === 200 ? got.json : null
    },
    async setUserImage(id, image) {
      return call('POST', `/users/${id}/image`, image === undefined ? {} : { image })
    },
    async saveWorkspaceSkill(email, fields) {
      return call('POST', '/workspaces/skill', { email, ...fields })
    },
    async setWorkspacePlugin(email, fields) {
      return call('POST', '/workspaces/plugin', { email, ...fields })
    },
    async specialists(email) {
      const got = await call('POST', '/specialists/list', { email })
      if (got.json.error) return { state: got.json.error }
      return { state: 'ready', id: got.json.id ?? null, specialists: got.json.specialists ?? [] }
    },
    async saveSpecialist(email, fields) {
      return call('POST', '/specialists', { email, ...fields })
    },
    async workspaceIcon(email, id) {
      const res = await fetchImpl(`${cfg.userdUrl}/workspaces/icon`, {
        method: 'POST',
        headers: { authorization: `Bearer ${cfg.userdToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ email, id }),
        signal: AbortSignal.timeout(10000),
      })
      if (res.status !== 200) return undefined
      return { type: res.headers.get('content-type') || 'application/octet-stream', body: Buffer.from(await res.arrayBuffer()) }
    },
    activity(id) { return call('POST', `/users/${id}/activity`).catch(() => {}) },
    /** The person's id, or null if they never opened Agent Cloud (never starts anything). */
    async whois(email, { platformAdmin = false } = {}) {
      const got = await call('POST', '/whois', { email, ...(platformAdmin ? { platform_admin: true } : {}) })
      if (got.json.error) return { state: got.json.error }
      return {
        state: 'ready',
        id: got.json.id ?? null,
        teams: Array.isArray(got.json.teams) ? got.json.teams : [],
        maintainerTeams: Array.isArray(got.json.maintainer_teams) ? got.json.maintainer_teams : [],
        admin: got.json.admin === true,
        adminTeams: Array.isArray(got.json.admin_teams) ? got.json.admin_teams : [],
      }
    },
  }
}

// ---- conversation list (slice M2, docs/dsh_specs/dsh-conversation-list.md) --

const escapeHtml = (text) => String(text ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** Longest workspace path that contains this thread cwd. */
export function workspaceForCwd(cwd, workspaces) {
  if (typeof cwd !== 'string' || cwd === '') return undefined
  let best
  for (const ws of workspaces ?? []) {
    const path = ws.path
    if (typeof path === 'string' && (cwd === path || cwd.startsWith(`${path}/`))) {
      if (!best || path.length > best.path.length) best = ws
    }
  }
  return best
}

function iconHtml(ws, embed) {
  if (!ws) return '<span class="ico">📁</span>'
  if (ws.icon_kind === 'emoji' && ws.icon) return `<span class="ico">${escapeHtml(ws.icon)}</span>`
  if (ws.icon_kind === 'path' || ws.icon_kind === 'catalog') {
    const q = embed ? '&embed=1' : ''
    return `<img class="ico" src="/m/workspaces/icon?id=${encodeURIComponent(ws.id)}${q}" alt="">`
  }
  return '<span class="ico">📁</span>'
}

function manageNav(embed, current, role) {
  if (embed) return ''
  const links = [
    ['/m/', 'All pages'],
    ['/m/conversations', 'Conversations'],
    ['/m/workspaces', 'Workspaces'],
    ['/m/specialists', 'Specialists'],
    ['/m/catalog', 'Skills, MCP & plugins'],
  ]
  if (role === 'admin' || current === ADMIN_PATH) links.push([ADMIN_PATH, 'Users'])
  if (role === 'admin' || current === '/m/admin/github') links.push(['/m/admin/github', 'GitHub App'])
  return `<nav class="links">${links.filter(([href]) => href !== current).map(([href, title]) => `<a class="lnk" href="${href}">${title}</a>`).join('')} <a class="btn" href="/">Open Agent Cloud</a></nav>`
}

/** The person's conversation list: an HTML page for a browser, JSON otherwise. */
export function conversationsPage(req, res, rows, workspaces = []) {
  if (!(req.headers.accept ?? '').includes('text/html')) {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ conversations: rows }) + '\n')
    return
  }
  const embed = embedded(req)
  const groups = []
  const index = new Map()
  for (const row of rows) {
    const ws = workspaceForCwd(row.cwd, workspaces)
    const key = ws?.id ?? `cwd:${row.cwd ?? ''}`
    if (!index.has(key)) {
      const group = { ws, title: ws?.title || row.cwd || 'Other', rows: [] }
      index.set(key, group)
      groups.push(group)
    }
    index.get(key).rows.push(row)
  }
  const rowHtml = (r, nest) => {
    const mark = nest || r.origin === 'subagent' ? 'sub-agent' : (r.source ?? '')
    const cls = nest ? ' class="nest"' : ''
    const title = nest
      ? `<span class="branch" aria-hidden="true">↳</span>${escapeHtml(r.title)}`
      : escapeHtml(r.title)
    return `<tr${cls}><td class="t">${title}<span class="src">${escapeHtml(mark)}</span></td><td>${escapeHtml(r.specialist ?? '')}</td><td class="f">${escapeHtml(r.cwd ?? '')}</td><td class="n">${Number(r.messages) || 0}</td><td><time datetime="${escapeHtml(r.updated_at)}">${escapeHtml(r.updated_at)}</time></td></tr>`
  }
  const table = (groupRows) => `<table><thead><tr><th>Conversation</th><th>Specialist</th><th>Folder</th><th class="n">Messages</th><th>Last active</th></tr></thead><tbody>
${groupRows.flatMap((r) => [rowHtml(r, false), ...(r.children ?? []).map((child) => rowHtml(child, true))]).join('\n')}
</tbody></table>`
  const body = rows.length === 0
    ? '<p class="empty">No conversations yet. Start one in Agent Cloud.</p>'
    : groups.map((g) => `<section class="group"><h2>${iconHtml(g.ws, embed)} ${escapeHtml(g.title)}</h2>${table(g.rows)}</section>`).join('\n')
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self'",
  })
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Your conversations · Agent Cloud</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="/favicon.ico">
<style>body{font:15px system-ui,sans-serif;margin:0;color:#1f2328}main{max-width:60rem;margin:${embed ? '1.5rem' : '2.5rem'} auto;padding:0 1.25rem}
header{display:flex;align-items:flex-start;justify-content:space-between;gap:1rem;margin-bottom:1.25rem;flex-wrap:wrap}h1{font-size:1.4rem;margin:0}.sub{color:#59636e;margin:.25rem 0 0}
nav.links{display:flex;flex-wrap:wrap;gap:.4rem;justify-content:flex-end}
a.btn,a.lnk{text-decoration:none;padding:.5rem .9rem;border-radius:.5rem;white-space:nowrap}a.btn{background:#1f2328;color:#fff}a.lnk{color:#1f2328;border:1px solid #d0d7de;background:#fff}
.group{margin:0 0 1.25rem}.group h2{font-size:1.05rem;margin:0 0 .5rem;display:flex;align-items:center;gap:.45rem}
.ico{width:1.25rem;height:1.25rem;object-fit:contain;font-size:1.15rem;line-height:1}
table{width:100%;border-collapse:collapse;background:#fff;border-radius:.75rem;overflow:hidden;box-shadow:0 1px 3px #0001}
th,td{text-align:left;padding:.65rem .9rem;border-bottom:1px solid #eef0f2;vertical-align:top}th{font-size:.8rem;color:#59636e;font-weight:600;background:#fafbfc}
td.t{font-weight:500}td.f{color:#59636e;font-family:ui-monospace,monospace;font-size:.85rem;word-break:break-all}.n{text-align:right}
tr.nest td{background:#f6f8fa}tr.nest td.t{padding-left:2.6rem;font-weight:400}
.branch{display:inline-block;width:1.15rem;margin-right:.2rem;color:#59636e;font-weight:400}
.src{margin-left:.5rem;font-size:.7rem;color:#59636e;border:1px solid #d0d7de;border-radius:1rem;padding:0 .4rem;font-weight:400}
.empty{background:#fff;padding:2rem;border-radius:.75rem;text-align:center;color:#59636e}
${pageColors(req)}</style></head>
<body><main><header><div><h1>Your conversations</h1><p class="sub">${rows.length} ${rows.length === 1 ? 'conversation' : 'conversations'}, grouped by workspace. Open Agent Cloud and pick one in the sidebar to continue it.</p></div>
${manageNav(embed, '/m/conversations')}</header>
${body}</main>
<script>for(const t of document.querySelectorAll('time'))t.textContent=new Date(t.dateTime).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'})</script>
</body></html>\n`)
}

const WORKSPACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// CW2 (docs/dsh_specs/dsh-coding-workspace.md): one repo per line,
// `name url [branch]`. validated again by userd's manifest parser.
export function parseRepoLines(text) {
  return String(text ?? '').split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
    const [name, url, branch] = line.split(/\s+/)
    return branch ? { name, url, branch } : { name, url }
  })
}

const WORKSPACE_NOTICES = {
  'coding-created': 'Coding workspace created. Connect GitHub on the DSH Plugins page to clone repositories (CW4).',
  'repo-added': 'Repository recorded in the workspace manifest. Connect GitHub on the DSH Plugins page to clone it (CW4).',
  'repo-removed': 'Repository removed from the workspace manifest.',
}

/** The container image the next start uses; a person may pick their own or leave it automatic. */
function imageBlock(image, self, embedField) {
  if (!image) return ''
  const chosen = image.chosen ?? ''
  const effective = image.image ?? image.default
  const known = chosen === image.coding || chosen === image.default
  const option = (ref, label) => `<option value="${escapeHtml(ref)}"${ref === effective ? ' selected' : ''}>${escapeHtml(ref)} (${label})</option>`
  const options = []
  // A custom image matches no preset: do not show one as if it were chosen (DR5).
  if (chosen && !known) options.push('<option value="" selected disabled>Custom image (below)</option>')
  if (image.coding && image.coding !== image.default) {
    options.push(option(image.coding, 'coding image'))
  }
  options.push(option(image.default, 'default'))
  return `<section class="card"><h2>Image</h2>
<p class="sub">Your Agent Cloud starts from <code>${escapeHtml(effective)}</code>${chosen ? ' (your choice)' : ''}. A new image takes effect the next time it starts; a running one is left alone.</p>
<p class="sub">The coding image adds toolchains and language servers for coding workspaces. Pick a custom image you built from the Agent OS DSH base image, or leave it automatic: coding workspaces get the coding image, everything else the default.</p>
<form method="post" action="${self}">${embedField}<input type="hidden" name="action" value="image">
<label>Choose an image <select name="preset" required>${options.join('')}</select></label>
<button type="submit">Save image</button></form>
<form method="post" action="${self}">${embedField}<input type="hidden" name="action" value="image">
<label>Or enter a custom image reference <input name="image" value="${escapeHtml(chosen && !known ? chosen : '')}" maxlength="512" placeholder="alice-dsh-coding:1" required></label>
<button type="submit">Save custom image</button></form>
<form method="post" action="${self}">${embedField}<input type="hidden" name="action" value="image-auto"><button type="submit">Use automatic image</button></form></section>`
}

function workspacesPage(req, res, workspaces, notice = '', image = null) {
  if (!(req.headers.accept ?? '').includes('text/html')) {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(image ? { workspaces, image } : { workspaces }) + '\n')
    return
  }
  const embed = embedded(req)
  const self = embed ? '/m/workspaces?embed=1' : '/m/workspaces'
  const embedField = embed ? '<input type="hidden" name="embed" value="1">' : ''
  const skillBlock = (ws) => {
    const local = Array.isArray(ws.workspace_skills) ? ws.workspace_skills : []
    const inherited = Array.isArray(ws.inherited_skills) ? ws.inherited_skills : []
    const localNames = new Set(local.map((s) => s.name))
    const localRows = local.length
      ? local.map((skill) => `<li><div><span class="name">${escapeHtml(skill.name)}</span><p class="d">${escapeHtml(skill.description ?? '')}</p></div>
<form method="post" action="${self}">${embedField}<input type="hidden" name="action" value="skill-remove"><input type="hidden" name="id" value="${escapeHtml(ws.id)}"><input type="hidden" name="name" value="${escapeHtml(skill.name)}"><button type="submit">Remove</button></form></li>`).join('\n')
      : '<p class="none">No workspace skills yet. A skill saved here wins over the same name from you or the catalog, in this workspace only.</p>'
    const inheritedRows = inherited.length
      ? inherited.map((skill) => {
        const over = localNames.has(skill.name)
        const action = over
          ? '<span class="fixed">Overridden here</span>'
          : `<form method="post" action="${self}">${embedField}<input type="hidden" name="action" value="skill-override"><input type="hidden" name="id" value="${escapeHtml(ws.id)}"><input type="hidden" name="name" value="${escapeHtml(skill.name)}"><button type="submit">Override</button></form>`
        return `<li><div><span class="name">${escapeHtml(skill.name)}</span><span class="slug">${escapeHtml(skill.layer ?? '')}</span><p class="d">${escapeHtml(skill.description ?? '')}</p></div><div class="a">${action}</div></li>`
      }).join('\n')
      : '<p class="none">No inherited skills listed. Turn catalog skills on from Skills, MCP &amp; plugins.</p>'
    return `<section class="skills"><h3>Workspace skills</h3><ul>${localRows}</ul>
<form method="post" action="${self}">${embedField}<input type="hidden" name="action" value="skill-save"><input type="hidden" name="id" value="${escapeHtml(ws.id)}">
<label>Name <input name="name" maxlength="64" required placeholder="tax-notes"></label>
<label>Description <input name="description" maxlength="200" placeholder="What this skill is for"></label>
<label>Instructions <textarea name="body" rows="4" maxlength="60000" placeholder="How the agent should use this skill in this workspace"></textarea></label>
<button type="submit">Save skill</button></form>
<h3>Inherited skills</h3><ul>${inheritedRows}</ul></section>`
  }
  const pluginBlock = (ws) => {
    const plugins = Array.isArray(ws.catalog_plugins) ? ws.catalog_plugins : []
    if (plugins.length === 0) return '<section class="skills"><h3>Plugins</h3><p class="none">No catalog plugins installed yet.</p></section>'
    const rows = plugins.map((plugin) => {
      const on = plugin.on === true
      return `<li><div><span class="name">${escapeHtml(plugin.name)}</span><p class="d">${escapeHtml((plugin.skills ?? []).join(', ') || 'No skills in this plugin')}</p></div>
<form method="post" action="${self}">${embedField}<input type="hidden" name="action" value="plugin"><input type="hidden" name="id" value="${escapeHtml(ws.id)}"><input type="hidden" name="plugin" value="${escapeHtml(plugin.name)}"><input type="hidden" name="on" value="${on ? 0 : 1}"><span class="state ${on ? 'on' : 'off'}">${on ? 'On' : 'Off'}</span><button type="submit">${on ? 'Turn off' : 'Turn on'}</button></form></li>`
    }).join('\n')
    return `<section class="skills"><h3>Plugins</h3><p class="blurb">Turning a plugin on copies its skills into this workspace. MCP servers, hooks and agents from the plugin apply to this workspace's specialists the next time Agent Cloud starts.</p><ul>${rows}</ul></section>`
  }
  const codingBlock = (ws) => {
    if (ws.kind !== 'coding') return ''
    const repos = Array.isArray(ws.repos) ? ws.repos : []
    const rows = repos.length
      ? repos.map((repo) => `<li><div><span class="name">${escapeHtml(repo.name)}</span><span class="slug">${escapeHtml(repo.branch ?? 'main')}</span></div>
<form method="post" action="${self}">${embedField}<input type="hidden" name="action" value="repo-remove"><input type="hidden" name="id" value="${escapeHtml(ws.id)}"><input type="hidden" name="name" value="${escapeHtml(repo.name)}"><button type="submit">Remove</button></form></li>`).join('\n')
      : '<p class="none">No repositories yet. Add one below.</p>'
    const toolchains = Array.isArray(ws.toolchains) && ws.toolchains.length ? ws.toolchains.join(', ') : 'none detected'
    return `<section class="skills"><h3>Repositories</h3>
<p class="blurb">Cloning waits for GitHub Connect on the DSH Plugins page (CW4). Until then the manifest records the repositories and the root AGENTS.md names them.</p><ul>${rows}</ul>
<form method="post" action="${self}">${embedField}<input type="hidden" name="action" value="repo-add"><input type="hidden" name="id" value="${escapeHtml(ws.id)}">
<label>Folder name <input name="name" maxlength="40" required placeholder="web"></label>
<label>Git URL <input name="url" maxlength="500" required placeholder="https://github.com/owner/web.git"></label>
<label>Branch <input name="branch" maxlength="100" placeholder="main"></label>
<button type="submit">Add repository</button></form>
<p class="blurb">Toolchains: ${escapeHtml(toolchains)} · LSP: ${escapeHtml(ws.lsp ?? 'auto')}</p></section>`
  }
  const cards = workspaces.length === 0
    ? '<p class="empty">No workspaces yet. Create one below. Opening Agent Cloud also makes Home for a new person.</p>'
    : workspaces.map((ws) => {
      const err = ws.error
        ? `<p class="err">settings file has an error${ws.error.path ? ` (${escapeHtml(ws.error.path)})` : ''}</p>`
        : ''
      const specialist = ws.default_specialist ? escapeHtml(ws.default_specialist) : 'person default'
      const kindLabel = ws.kind === 'coding' ? ' · coding workspace' : ''
      const extras = ws.error ? '' : `${codingBlock(ws)}${skillBlock(ws)}${pluginBlock(ws)}`
      const mcpAllow = Array.isArray(ws.mcp?.allow) ? ws.mcp.allow.join(', ') : ''
      const mcpChoices = Array.isArray(ws.catalog_mcp) && ws.catalog_mcp.length
        ? `<p class="blurb">Catalog tools: ${ws.catalog_mcp.map((name) => escapeHtml(name)).join(', ')}. <code>memory</code> keeps notes for you, this workspace, or this thread.</p>`
        : '<p class="blurb"><code>memory</code> keeps notes for you, this workspace, or this thread.</p>'
      return `<article class="card"${ws.color ? ` style="border-color:${escapeHtml(ws.color)}"` : ''}>
<div class="top">${iconHtml(ws, embed)}<div><h2>${escapeHtml(ws.title)}</h2><p class="sub">${Number(ws.threads) || 0} ${(Number(ws.threads) || 0) === 1 ? 'thread' : 'threads'} · default specialist: ${specialist}${kindLabel}</p></div></div>
${err}
<form method="post" action="${self}">${embedField}<input type="hidden" name="action" value="update"><input type="hidden" name="id" value="${escapeHtml(ws.id)}">
<label>Title <input name="title" value="${escapeHtml(ws.title)}" maxlength="80" required></label>
<label>Icon <input name="icon" value="${escapeHtml(ws.icon ?? '')}" maxlength="200" placeholder="emoji, icons/file.png, or catalog:name"></label>
<label>Color <input name="color" value="${escapeHtml(ws.color ?? '')}" maxlength="7" placeholder="#2f6f4f"></label>
<label>Default specialist <input name="default_specialist" value="${escapeHtml(ws.default_specialist ?? '')}" maxlength="80" placeholder="tax-assistant, or empty for the person default"></label>
<label>Tools <input name="mcp_allow" value="${escapeHtml(mcpAllow)}" maxlength="400" placeholder="memory, notes"></label>
${mcpChoices}
<button type="submit">Save</button></form>
${extras}
</article>`
    }).join('\n')
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'",
    'x-content-type-options': 'nosniff',
  })
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Workspaces · Agent Cloud</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="/favicon.ico">
<style>body{font:15px system-ui,sans-serif;margin:0;color:#1f2328}main{max-width:52rem;margin:${embed ? '1.5rem' : '2.5rem'} auto;padding:0 1.25rem}
header{display:flex;align-items:flex-start;justify-content:space-between;gap:1rem;margin-bottom:1.25rem;flex-wrap:wrap}h1{font-size:1.4rem;margin:0}.sub{color:#59636e;margin:.25rem 0 0}
nav.links{display:flex;flex-wrap:wrap;gap:.4rem;justify-content:flex-end}
a.btn,a.lnk{text-decoration:none;padding:.5rem .9rem;border-radius:.5rem;white-space:nowrap}a.btn{background:#1f2328;color:#fff}a.lnk{color:#1f2328;border:1px solid #d0d7de;background:#fff}
.card,form.create{background:#fff;border:1px solid #e5e8eb;border-radius:.75rem;padding:1rem 1.1rem;margin:0 0 1rem}
.top{display:flex;gap:.7rem;align-items:center}.top h2{margin:0;font-size:1.1rem}.ico{width:1.6rem;height:1.6rem;object-fit:contain;font-size:1.4rem}
label{display:block;margin:.45rem 0;color:#59636e;font-size:.85rem}input{display:block;width:100%;margin-top:.2rem;padding:.4rem .5rem;border:1px solid #d0d7de;border-radius:.4rem;font:inherit;box-sizing:border-box}
button{margin-top:.4rem;padding:.45rem .8rem;border:0;border-radius:.4rem;background:#1f2328;color:#fff;font:inherit}
.err{color:#9a3412;background:#fff7ed;padding:.5rem .7rem;border-radius:.4rem}.later,.empty,.none,.blurb{color:#59636e}.notice{background:#ecfdf3;padding:.6rem .8rem;border-radius:.4rem}
.skills{margin-top:1rem;border-top:1px solid #eef0f2;padding-top:.8rem}.skills h3{font-size:.95rem;margin:.6rem 0 .4rem}
.skills ul{list-style:none;margin:0;padding:0}.skills li{display:flex;justify-content:space-between;gap:.8rem;align-items:flex-start;padding:.45rem 0;border-bottom:1px solid #f3f4f6}
.name{font-weight:600}.slug{margin-left:.4rem;font-size:.75rem;color:#59636e}.d{margin:.15rem 0 0;color:#59636e;font-size:.85rem}
.state{margin-right:.4rem;font-size:.8rem}.state.on{color:#116329}.state.off{color:#59636e}textarea{display:block;width:100%;margin-top:.2rem;padding:.4rem .5rem;border:1px solid #d0d7de;border-radius:.4rem;font:inherit;box-sizing:border-box}
${pageColors(req)}</style></head>
<body><main><header><div><h1>Workspaces</h1><p class="sub">Projects under your Agent Cloud folder. Title, icon, color, default specialist, skills, plugins and tools are saved in each workspace. List <code>memory</code> under Tools to give this workspace layered notes.</p></div>
${manageNav(embed, '/m/workspaces')}</header>
${notice ? `<p class="notice">${escapeHtml(notice)}</p>` : ''}
${imageBlock(image, self, embedField)}
${cards}
<form class="create" method="post" action="${self}">${embedField}<input type="hidden" name="action" value="create">
<h2>Create a workspace</h2>
<label>Title <input name="title" maxlength="80" required></label>
<label>Icon <input name="icon" maxlength="200" placeholder="emoji, icons/file.png, or catalog:name"></label>
<button type="submit">Create</button></form>
<form class="create" method="post" action="${self}">${embedField}<input type="hidden" name="action" value="create-coding">
<h2>New coding workspace</h2>
<p class="blurb">Repositories are recorded in the manifest and named in the root AGENTS.md. Cloning starts after you connect GitHub on the DSH Plugins page (CW4); until then nothing is checked out.</p>
<label>Title <input name="title" maxlength="80" required></label>
<label>Icon <input name="icon" maxlength="200" placeholder="emoji, icons/file.png, or catalog:name"></label>
<label>Repositories (one per line: name url [branch]) <textarea name="repos" rows="3" placeholder="web https://github.com/owner/web.git main"></textarea></label>
<label>Toolchains <input name="toolchains" maxlength="100" placeholder="node, python, rust, cpp (empty = detect)"></label>
<button type="submit">Create coding workspace</button></form>
</main></body></html>\n`)
}

async function handleWorkspaces(req, res, email, router) {
  const send = (status, text) => {
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end(`${text}\n`)
  }
  const path = req.url.split('?')[0]
  if (path === '/m/workspaces/icon') {
    if (req.method !== 'GET') return send(405, 'Method not allowed')
    const id = new URL(req.url, 'http://gate').searchParams.get('id') ?? ''
    if (!WORKSPACE_ID.test(id)) return send(400, 'Bad request')
    let icon
    try { icon = await router.workspaceIcon(email, id) } catch (err) {
      console.error(`access-gate: userd: ${err.message}`)
      return send(502, 'Could not read the icon')
    }
    if (!icon) return send(404, 'Not found')
    res.writeHead(200, {
      'content-type': icon.type,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; img-src 'self'",
    })
    return res.end(icon.body)
  }
  if (path !== '/m/workspaces') return send(404, 'Not found')
  if (req.method !== 'GET' && req.method !== 'POST') return send(405, 'Method not allowed')
  if (req.method === 'POST') {
    if (!sameOrigin(req)) return send(403, 'Forbidden: this form only works from the workspaces page.')
    const raw = await readSmallBody(req, 80 * 1024)
    const form = new URLSearchParams(raw)
    const action = form.get('action') || ''
    const embed = form.get('embed') === '1' || embedded(req)
    const back = embed ? '/m/workspaces?embed=1' : '/m/workspaces'
    let done = ''
    try {
      if (action === 'create') {
        const title = (form.get('title') ?? '').trim()
        const icon = (form.get('icon') ?? '').trim()
        if (!title || title.length > 80) return send(400, 'Title is required.')
        const got = await router.createWorkspace(email, title, icon || undefined)
        if (got.json.error) return send(got.status === 403 ? 403 : 400, got.json.message || 'Could not create the workspace.')
      } else if (action === 'create-coding') {
        const title = (form.get('title') ?? '').trim()
        const icon = (form.get('icon') ?? '').trim()
        if (!title || title.length > 80) return send(400, 'Title is required.')
        const repos = parseRepoLines(form.get('repos'))
        const toolchains = (form.get('toolchains') ?? '').trim()
        const got = await router.createWorkspace(email, title, icon || undefined, {
          kind: 'coding',
          ...(repos.length ? { repos } : {}),
          ...(toolchains ? { toolchains: toolchains.split(/[\s,]+/).filter(Boolean) } : {}),
        })
        if (got.json.error) return send(got.status === 403 ? 403 : 400, got.json.message || 'Could not create the workspace.')
        done = 'coding-created'
      } else if (action === 'repo-add' || action === 'repo-remove') {
        const id = form.get('id') ?? ''
        if (!WORKSPACE_ID.test(id)) return send(400, 'Bad request')
        const got = await router.addWorkspaceRepo(email, {
          id,
          action: action === 'repo-remove' ? 'remove' : 'add',
          name: (form.get('name') ?? '').trim(),
          url: (form.get('url') ?? '').trim(),
          branch: (form.get('branch') ?? '').trim(),
        })
        if (got.json.error) return send(got.status === 404 ? 404 : 400, got.json.message || 'Could not save the repository.')
        done = action === 'repo-remove' ? 'repo-removed' : 'repo-added'
      } else if (action === 'image' || action === 'image-auto') {
        const who = await router.whois(email)
        if (who.state !== 'ready' || !who.id) return send(409, 'Open Agent Cloud once first.')
        const image = action === 'image-auto'
          ? undefined
          : ((form.get('image') ?? '').trim() || (form.get('preset') ?? '').trim())
        const got = await router.setUserImage(who.id, image)
        if (got.json.error) {
          const messages = {
            image_required: 'Enter an image reference.',
            image_missing: 'That image is not on this server. Ask the operator to load it.',
            image_not_dsh: 'That image is not an Agent OS DSH image.',
            image_needs_upgrade: 'That image is too old for this platform. Rebuild it from the current DSH base.',
            image_missing_tools: 'That image needs git and gh for a coding workspace.',
          }
          // Docker slow or down: the reference was never judged (DR10).
          if (got.json.error === 'docker_unavailable') return send(503, 'Couldn\'t check the image right now. Try again.')
          return send(got.status === 404 ? 404 : 400, messages[got.json.error] || 'That image reference is not valid.')
        }
      } else if (action === 'update') {
        const id = form.get('id') ?? ''
        if (!WORKSPACE_ID.test(id)) return send(400, 'Bad request')
        const got = await router.updateWorkspace(email, {
          id,
          title: (form.get('title') ?? '').trim(),
          icon: (form.get('icon') ?? '').trim(),
          color: (form.get('color') ?? '').trim(),
          default_specialist: (form.get('default_specialist') ?? '').trim(),
          mcp_allow: (form.get('mcp_allow') ?? '').trim(),
        })
        if (got.json.error) return send(got.status === 404 ? 404 : 400, got.json.message || 'Could not save the workspace.')
      } else if (action === 'skill-save' || action === 'skill-remove' || action === 'skill-override') {
        const id = form.get('id') ?? ''
        if (!WORKSPACE_ID.test(id)) return send(400, 'Bad request')
        const skillAction = action === 'skill-save' ? 'save' : action === 'skill-remove' ? 'remove' : 'override'
        const got = await router.saveWorkspaceSkill(email, {
          id,
          name: (form.get('name') ?? '').trim(),
          description: (form.get('description') ?? '').trim(),
          body: form.get('body') ?? '',
          action: skillAction,
        })
        if (got.json.error) return send(got.status === 404 ? 404 : 400, got.json.message || 'Could not save the skill.')
      } else if (action === 'plugin') {
        const id = form.get('id') ?? ''
        if (!WORKSPACE_ID.test(id)) return send(400, 'Bad request')
        const got = await router.setWorkspacePlugin(email, {
          id,
          plugin: (form.get('plugin') ?? '').trim(),
          on: form.get('on') === '1',
        })
        if (got.json.error) return send(got.status === 404 ? 404 : 400, got.json.message || 'Could not save the plugin.')
      } else {
        return send(400, 'Bad request')
      }
    } catch (err) {
      console.error(`access-gate: userd: ${err.message}`)
      return statusPage(req, res, 'failed')
    }
    const location = done ? `${back}${back.includes('?') ? '&' : '?'}notice=${done}` : back
    res.writeHead(303, { location, 'cache-control': 'no-store' })
    return res.end()
  }
  let list
  try {
    list = await router.workspaces(email)
  } catch (err) {
    console.error(`access-gate: userd: ${err.message}`)
    return statusPage(req, res, 'failed')
  }
  if (list.state !== 'ready') return statusPage(req, res, list.state)
  const notice = WORKSPACE_NOTICES[new URL(req.url, 'http://gate').searchParams.get('notice')] ?? ''
  let image = null
  if (list.id) {
    try { image = await router.imageChoice(list.id) } catch { /* the page still works without the image card */ }
  }
  return workspacesPage(req, res, list.workspaces, notice, image)
}

function specialistsPage(req, res, specialists, workspaces = []) {
  if (!(req.headers.accept ?? '').includes('text/html')) {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ specialists }) + '\n')
    return
  }
  const embed = embedded(req)
  const self = embed ? '/m/specialists?embed=1' : '/m/specialists'
  const embedField = embed ? '<input type="hidden" name="embed" value="1">' : ''
  const workspaceOptions = ['<option value="">Person (every workspace)</option>']
    .concat(workspaces.map((ws) => `<option value="${escapeHtml(ws.id)}">${escapeHtml(ws.title)}</option>`))
    .join('')
  const cards = specialists.length === 0
    ? '<p class="empty">No specialists yet. Create one below. A new thread uses the workspace default after Agent Cloud starts again.</p>'
    : specialists.map((row) => {
      const err = row.error
        ? `<p class="err">settings file has an error${row.error.path ? ` (${escapeHtml(row.error.path)})` : ''}</p>`
        : ''
      const layer = row.workspace_title ? `${row.layer} · ${row.workspace_title}` : row.layer
      const readonly = row.layer === 'catalog'
      const fields = readonly
        ? `<p class="d">${escapeHtml(row.description ?? '')}</p><p class="later">Catalog starters are read-only. Copy the fields into a person or workspace specialist to use one.</p>`
        : `<form method="post" action="${self}">${embedField}<input type="hidden" name="action" value="save"><input type="hidden" name="name" value="${escapeHtml(row.name)}"><input type="hidden" name="workspace_id" value="${escapeHtml(row.workspace_id ?? '')}">
<label>Title <input name="title" value="${escapeHtml(row.title)}" maxlength="80" required></label>
<label>Description <input name="description" value="${escapeHtml(row.description ?? '')}" maxlength="400"></label>
<label>Persona <textarea name="persona" rows="4" maxlength="16000">${escapeHtml(row.persona ?? '')}</textarea></label>
<label>Model <input name="model" value="${escapeHtml(row.model ?? '')}" maxlength="120"></label>
<label>Icon <input name="icon" value="${escapeHtml(row.icon ?? '')}" maxlength="200"></label>
<label>Skills allow <input name="skills_allow" value="${escapeHtml((row.skills?.allow ?? []).join(', '))}" maxlength="400" placeholder="pdf, xlsx"></label>
<label>Skills deny <input name="skills_deny" value="${escapeHtml((row.skills?.deny ?? []).join(', '))}" maxlength="400"></label>
<label>Tools <input name="mcp_allow" value="${escapeHtml((row.mcp?.allow ?? []).join(', '))}" maxlength="400" placeholder="memory"></label>
<label>Plugins <input name="plugins_allow" value="${escapeHtml((row.plugins?.allow ?? []).join(', '))}" maxlength="400"></label>
<label>Delegates to <input name="delegates_to" value="${escapeHtml((row.delegates_to ?? []).join(', '))}" maxlength="400" placeholder="researcher"></label>
<button type="submit">Save</button></form>
<form method="post" action="${self}">${embedField}<input type="hidden" name="action" value="remove"><input type="hidden" name="name" value="${escapeHtml(row.name)}"><input type="hidden" name="workspace_id" value="${escapeHtml(row.workspace_id ?? '')}"><button type="submit">Remove</button></form>`
      return `<article class="card"><div class="top"><div><h2>${escapeHtml(row.title)}</h2><p class="sub">${escapeHtml(row.name)} · ${escapeHtml(layer)}</p></div></div>${err}${fields}</article>`
    }).join('\n')
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'",
    'x-content-type-options': 'nosniff',
  })
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Specialists · Agent Cloud</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="/favicon.ico">
<style>body{font:15px system-ui,sans-serif;margin:0;color:#1f2328}main{max-width:52rem;margin:${embed ? '1.5rem' : '2.5rem'} auto;padding:0 1.25rem}
header{display:flex;align-items:flex-start;justify-content:space-between;gap:1rem;margin-bottom:1.25rem;flex-wrap:wrap}h1{font-size:1.4rem;margin:0}.sub{color:#59636e;margin:.25rem 0 0}
nav.links{display:flex;flex-wrap:wrap;gap:.4rem;justify-content:flex-end}
a.btn,a.lnk{text-decoration:none;padding:.5rem .9rem;border-radius:.5rem;white-space:nowrap}a.btn{background:#1f2328;color:#fff}a.lnk{color:#1f2328;border:1px solid #d0d7de;background:#fff}
.card,form.create{background:#fff;border:1px solid #e5e8eb;border-radius:.75rem;padding:1rem 1.1rem;margin:0 0 1rem}
.top h2{margin:0;font-size:1.1rem}
label{display:block;margin:.45rem 0;color:#59636e;font-size:.85rem}input,select,textarea{display:block;width:100%;margin-top:.2rem;padding:.4rem .5rem;border:1px solid #d0d7de;border-radius:.4rem;font:inherit;box-sizing:border-box}
button{margin-top:.4rem;padding:.45rem .8rem;border:0;border-radius:.4rem;background:#1f2328;color:#fff;font:inherit}
.err{color:#9a3412;background:#fff7ed;padding:.5rem .7rem;border-radius:.4rem}.later,.empty,.d{color:#59636e}
${pageColors(req)}</style></head>
<body><main><header><div><h1>Specialists</h1><p class="sub">A specialist is the role a thread runs as. Saving writes specialist.&lt;name&gt;.yaml. The preset applies the next time Agent Cloud starts. List <code>memory</code> under Tools to give that role layered notes.</p></div>
${manageNav(embed, '/m/specialists')}</header>
${cards}
<form class="create" method="post" action="${self}">${embedField}<input type="hidden" name="action" value="save">
<h2>Create a specialist</h2>
<label>Name <input name="name" maxlength="64" required placeholder="tax-assistant"></label>
<label>Title <input name="title" maxlength="80" required placeholder="Tax assistant"></label>
<label>Where <select name="workspace_id">${workspaceOptions}</select></label>
<label>Description <input name="description" maxlength="400"></label>
<label>Persona <textarea name="persona" rows="4" maxlength="16000" placeholder="You are a careful tax assistant..."></textarea></label>
<label>Skills allow <input name="skills_allow" maxlength="400" placeholder="pdf, xlsx"></label>
<label>Tools <input name="mcp_allow" maxlength="400" placeholder="memory"></label>
<label>Delegates to <input name="delegates_to" maxlength="400" placeholder="researcher"></label>
<button type="submit">Create</button></form>
</main></body></html>\n`)
}

async function handleSpecialists(req, res, email, router) {
  const send = (status, text) => {
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end(`${text}\n`)
  }
  if (req.method !== 'GET' && req.method !== 'POST') return send(405, 'Method not allowed')
  if (req.method === 'POST') {
    if (!sameOrigin(req)) return send(403, 'Forbidden: this form only works from the specialists page.')
    const raw = await readSmallBody(req, 32 * 1024)
    const form = new URLSearchParams(raw)
    const action = form.get('action') || ''
    const embed = form.get('embed') === '1' || embedded(req)
    const back = embed ? '/m/specialists?embed=1' : '/m/specialists'
    const name = (form.get('name') ?? '').trim()
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || name.length > 64) return send(400, 'Name must be kebab-case.')
    try {
      if (action === 'save' || action === 'remove') {
        const got = await router.saveSpecialist(email, {
          name,
          title: (form.get('title') ?? '').trim(),
          description: (form.get('description') ?? '').trim(),
          persona: form.get('persona') ?? '',
          model: (form.get('model') ?? '').trim(),
          icon: (form.get('icon') ?? '').trim(),
          skills_allow: (form.get('skills_allow') ?? '').trim(),
          skills_deny: (form.get('skills_deny') ?? '').trim(),
          mcp_allow: (form.get('mcp_allow') ?? '').trim(),
          plugins_allow: (form.get('plugins_allow') ?? '').trim(),
          delegates_to: (form.get('delegates_to') ?? '').trim(),
          workspace_id: (form.get('workspace_id') ?? '').trim() || undefined,
          action,
        })
        if (got.json.error) return send(got.status === 404 ? 404 : 400, got.json.message || 'Could not save the specialist.')
      } else {
        return send(400, 'Bad request')
      }
    } catch (err) {
      console.error(`access-gate: userd: ${err.message}`)
      return statusPage(req, res, 'failed')
    }
    res.writeHead(303, { location: back, 'cache-control': 'no-store' })
    return res.end()
  }
  let list
  let spaces
  try {
    list = await router.specialists(email)
    spaces = await router.workspaces(email)
  } catch (err) {
    console.error(`access-gate: userd: ${err.message}`)
    return statusPage(req, res, 'failed')
  }
  if (list.state !== 'ready') return statusPage(req, res, list.state)
  const workspaces = spaces.state === 'ready' ? spaces.workspaces : []
  return specialistsPage(req, res, list.specialists, workspaces)
}

// ---- catalog page (docs/dsh_specs/dsh-workspaces-specialists.md, catalogd) --

const CATALOG_PATH = '/m/catalog'
const SKILL_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/
const TEAM_SLUG = SKILL_SLUG
const DEFAULT_FOR = new Set(['everyone', 'opt-in', 'none'])
const COMMIT_SHA = /^[0-9a-f]{40}$/i
const ADMIN_ACTIONS = new Set(['add-source', 'delete-source', 'refresh-source', 'install', 'upgrade', 'rollback-plugin', 'approve', 'approve-request', 'deny-request'])
const REQUEST_ID = /^req-[a-z0-9-]{1,64}$/
/** Discover: items catalogd found in public registries (lifecycle discovered). */
const DISCOVER_PAGE = 25
const DISCOVER_KINDS = new Map([['', 'Everything'], ['plugin', 'Plugins'], ['mcp_server', 'MCP servers'], ['skill', 'Skills']])
/** A catalog entry id such as plugin/anthropic-skills/document-skills. */
const ENTRY_ID = /^[a-z0-9_-]+(\/[a-z0-9._-]+){1,4}$/i

/** The Discover search from a query string; anything odd falls back to the default. */
export function discoverQuery(search) {
  const params = new URLSearchParams(search)
  const q = (params.get('q') ?? '').trim().slice(0, 100)
  const kind = DISCOVER_KINDS.has(params.get('kind') ?? '') ? params.get('kind') ?? '' : ''
  const page = Number(params.get('page'))
  return { q, kind, page: Number.isInteger(page) && page >= 1 && page <= 2000 ? page : 1 }
}

/** The query string that shows this Discover search again (embed kept). */
function discoverHref(base, { q, kind, page }) {
  const url = new URL(base, 'http://gate')
  if (q) url.searchParams.set('q', q)
  if (kind) url.searchParams.set('kind', kind)
  if (page > 1) url.searchParams.set('page', String(page))
  return `${url.pathname}${url.search}`
}

export class CatalogError extends Error {
  constructor(status, payload) {
    super(`catalogd ${status}`)
    this.status = status
    this.payload = payload
  }
}

const slugList = (items) => (Array.isArray(items) ? items : []).filter((item) => TEAM_SLUG.test(item))

/** catalogd calls on behalf of one person; identity comes from the gate, never the browser. */
export function catalogClient(cfg, fetchImpl = fetch) {
  const call = async (method, path, who, body, timeoutMs = 5000) => {
    const teams = slugList(who.teams).join(',')
    const maintainers = slugList(who.maintainerTeams).join(',')
    const res = await fetchImpl(`${cfg.catalogdUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${cfg.catalogdToken}`,
        'x-agent-os-user': who.id,
        'x-agent-os-role': who.admin ? 'admin' : 'user',
        ...(teams ? { 'x-agent-os-teams': teams } : {}),
        ...(maintainers ? { 'x-agent-os-maintainer-teams': maintainers } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    let payload
    try { payload = text ? JSON.parse(text) : {} } catch { payload = { error: text } }
    if (!res.ok) throw new CatalogError(res.status, payload)
    if (res.status === 204 || !text) return {}
    return payload
  }
  const person = (id) => `/people/${encodeURIComponent(id)}`
  return {
    async view(who, discover = discoverQuery('')) {
      const found = new URLSearchParams({
        lifecycle: 'discovered', limit: String(DISCOVER_PAGE), offset: String((discover.page - 1) * DISCOVER_PAGE),
      })
      if (discover.q) found.set('q', discover.q)
      if (discover.kind) found.set('kind', discover.kind)
      const [list, enabled, discovered, registries] = await Promise.all([
        call('GET', '/entries?limit=200', who),
        call('GET', `${person(who.id)}/enabled`, who),
        call('GET', `/entries?${found}`, who),
        call('GET', '/registries', who),
      ])
      const published = {}
      for (const team of slugList(who.maintainerTeams)) {
        const got = await call('GET', `/teams/${encodeURIComponent(team)}/plugins`, who)
        published[team] = Array.isArray(got.plugins) ? got.plugins : []
      }
      const requests = await call('GET', '/requests', who)
      const admin = {
        sources: [],
        installs: [],
        sourcePlugins: {},
        updates: [],
        quarantined: {},
      }
      if (who.admin) {
        const listed = await call('GET', '/sources', who)
        admin.sources = Array.isArray(listed.sources) ? listed.sources : []
        admin.installs = Array.isArray(listed.installs) ? listed.installs : []
        for (const source of admin.sources) {
          try {
            const plugins = await call('GET', `/sources/${encodeURIComponent(source.id)}/plugins`, who, undefined, 60000)
            admin.sourcePlugins[source.id] = Array.isArray(plugins.plugins) ? plugins.plugins : []
          } catch {
            admin.sourcePlugins[source.id] = []
          }
        }
        const updates = await call('GET', '/updates', who)
        admin.updates = Array.isArray(updates.updates) ? updates.updates : []
        for (const team of slugList(who.adminTeams)) {
          const got = await call('GET', `/teams/${encodeURIComponent(team)}/plugins`, who)
          admin.quarantined[team] = (Array.isArray(got.plugins) ? got.plugins : []).filter((plugin) =>
            (plugin.revisions ?? []).some((rev) => rev.lifecycle === 'quarantined') || plugin.lifecycle === 'quarantined')
        }
      }
      return {
        entries: Array.isArray(list.entries) ? list.entries : [],
        enabled,
        teams: slugList(who.teams),
        maintainerTeams: slugList(who.maintainerTeams),
        published,
        requests: Array.isArray(requests.requests) ? requests.requests : [],
        admin: Boolean(who.admin),
        adminView: admin,
        discover: {
          ...discover,
          total: Number.isInteger(discovered.total) ? discovered.total : 0,
          entries: Array.isArray(discovered.entries) ? discovered.entries : [],
          registries: Array.isArray(registries.registries) ? registries.registries : [],
        },
      }
    },
    approveRequest(who, id, body) { return call('POST', `/requests/${encodeURIComponent(id)}/approve`, who, body, 60000) },
    denyRequest(who, id, reason) { return call('POST', `/requests/${encodeURIComponent(id)}/deny`, who, reason ? { reason } : {}) },
    request(who, entryId) { return call('POST', '/requests', who, { entry_id: entryId }) },
    set(who, skill, on) { return call('POST', `${person(who.id)}/${on ? 'enable' : 'disable'}`, who, { name: skill }) },
    publish(who, team, body) { return call('POST', `/teams/${encodeURIComponent(team)}/plugins`, who, body) },
    update(who, team, name, body) { return call('PUT', `/teams/${encodeURIComponent(team)}/plugins/${encodeURIComponent(name)}`, who, body) },
    unpublish(who, team, name) { return call('DELETE', `/teams/${encodeURIComponent(team)}/plugins/${encodeURIComponent(name)}`, who) },
    rollback(who, team, name, version) {
      return call('POST', `/teams/${encodeURIComponent(team)}/plugins/${encodeURIComponent(name)}/rollback`, who, { version })
    },
    addSource(who, body) { return call('POST', '/sources', who, body, 60000) },
    deleteSource(who, id) { return call('DELETE', `/sources/${encodeURIComponent(id)}`, who, undefined, 60000) },
    refreshSource(who, id) { return call('POST', `/sources/${encodeURIComponent(id)}/refresh`, who, {}, 60000) },
    install(who, id, body) { return call('POST', `/sources/${encodeURIComponent(id)}/install`, who, body, 60000) },
    upgrade(who, name, body) { return call('POST', `/plugins/${encodeURIComponent(name)}/upgrade`, who, body, 60000) },
    rollbackPlugin(who, name) { return call('POST', `/plugins/${encodeURIComponent(name)}/rollback`, who, {}, 60000) },
    approve(who, team, name, version) {
      return call('POST', `/teams/${encodeURIComponent(team)}/plugins/${encodeURIComponent(name)}/approve`, who, { version })
    },
  }
}

/** A skill the person can switch, and whether it is on for them now. */
export function skillSwitch(entry, enabled) {
  if (entry?.kind !== 'skill' || !['everyone', 'opt-in'].includes(entry.default_for)) return undefined
  const slug = entry.slug ?? entry.name
  if (typeof slug !== 'string' || !SKILL_SLUG.test(slug)) return undefined
  return { slug, on: Array.isArray(enabled?.skills) && enabled.skills.includes(slug) }
}

/** A form post from this site's own page, not from another site (CSRF). */
export function sameOrigin(req) {
  const site = req.headers['sec-fetch-site']
  if (site) return site === 'same-origin'
  const origin = req.headers.origin
  if (!origin) return false
  try { return new URL(origin).host === req.headers.host } catch { return false }
}

/** Sections of the page, in this order; anything else goes under "Other". */
const SECTIONS = [
  ['skill', 'Skills', 'Instructions your agents can load when a task needs them.'],
  ['mcp_server', 'MCP servers', 'Tools your agents can call through the Model Context Protocol.'],
  ['plugin', 'Plugins', 'Bundles of skills, MCP servers, hooks and subagents (Claude Code / Codex style).'],
  ['harness_plugin', 'Harness plugins', 'Add-ons for Agent Cloud itself. Install them on the Harness plugins page in Agent Cloud.'],
  ['specialist', 'Specialists', 'Ready-made agent setups.'],
]

/** True when Agent Cloud shows the page inside its own window (no navigation of ours). */
export const embedded = (req) => new URL(req.url, 'http://gate').searchParams.get('embed') === '1'

/** Cookie (path /m) in which Agent Cloud names its current theme for framed pages. */
export const THEME_COOKIE = 'agent_cloud_theme'

/**
 * Colors of a page under /m/. A framed page sits on Agent Cloud's own
 * background, so it must use Agent Cloud's theme, not the computer's: the two
 * can differ, and near-white text then lands on white. It is see-through only
 * when it has the colors for that theme; otherwise it paints its own
 * background. `dark` holds the page's dark rules, if it has any.
 */
export function pageColors(req, dark = '') {
  const named = embedded(req) ? cookieValue(req.headers.cookie, THEME_COOKIE) : undefined
  const light = 'body{background:#f6f7f9}'
  const darkRules = `body{color:#e6edf3;background:#0d1117}${dark}`
  if (named === 'light') return ':root{color-scheme:light}body{background:transparent}'
  if (named === 'dark' && dark) return `:root{color-scheme:dark}${darkRules}body{background:transparent}`
  return dark ? `${light}@media (prefers-color-scheme:dark){${darkRules}}` : light
}

/** Team Publishing forms for teams this person maintains. */
function publishPanel(self, maintainerTeams, published) {
  if (!maintainerTeams.length) return ''
  const blocks = maintainerTeams.map((team) => {
    const plugins = published?.[team] ?? []
    const rows = plugins.length ? plugins.map((plugin) => {
      const name = escapeHtml(plugin.name ?? '')
      const versions = (plugin.revisions ?? []).filter((rev) => rev.lifecycle === 'installed').map((rev) => Number(rev.version)).filter((n) => Number.isInteger(n) && n > 0)
      const rollback = versions.length
        ? `<form method="post" action="${self}"><input type="hidden" name="action" value="rollback"><input type="hidden" name="team" value="${escapeHtml(team)}"><input type="hidden" name="name" value="${name}"><label>Roll back <select name="version">${versions.map((n) => `<option value="${n}">v${n}</option>`).join('')}</select></label><button type="submit">Roll back</button></form>`
        : ''
      return `<li><div class="t"><span class="name">${name}</span><span class="slug">${escapeHtml(plugin.kind ?? 'skill')}</span>`
        + `<span class="tier">${escapeHtml(String(plugin.lifecycle ?? ''))}</span>`
        + `<p class="d">Active version ${escapeHtml(plugin.active_version ?? 'none')} · ${escapeHtml(plugin.default_for ?? 'opt-in')}</p></div>`
        + `<div class="a">${rollback}<form method="post" action="${self}"><input type="hidden" name="action" value="unpublish"><input type="hidden" name="team" value="${escapeHtml(team)}"><input type="hidden" name="name" value="${name}"><button type="submit">Unpublish</button></form></div></li>`
    }).join('\n') : '<p class="none">No team plugins published yet.</p>'
    const list = plugins.length ? `<ul>${rows}</ul>` : rows
    return `<section><h2>Team ${escapeHtml(team)} <span class="count">${plugins.length}</span></h2>`
      + `<p class="blurb">Publish a skill or a plugin for this team. A plugin with hooks or MCP stays quarantined until an admin approves it.</p>${list}`
      + `<form class="publish" method="post" action="${self}"><input type="hidden" name="action" value="publish"><input type="hidden" name="team" value="${escapeHtml(team)}">`
      + `<label>Name <input name="name" required maxlength="64" pattern="[a-z0-9]+(-[a-z0-9]+)*"></label>`
      + `<label>Default <select name="default_for"><option value="opt-in">opt-in</option><option value="everyone">everyone</option><option value="none">none</option></select></label>`
      + `<label>SKILL.md <textarea name="skill_md" rows="8" required></textarea></label>`
      + `<button type="submit">Publish skill</button></form>`
      + `<form class="publish" method="post" action="${self}"><input type="hidden" name="action" value="update"><input type="hidden" name="team" value="${escapeHtml(team)}">`
      + `<label>Update name <input name="name" required maxlength="64" pattern="[a-z0-9]+(-[a-z0-9]+)*"></label>`
      + `<label>Default <select name="default_for"><option value="opt-in">opt-in</option><option value="everyone">everyone</option><option value="none">none</option></select></label>`
      + `<label>SKILL.md <textarea name="skill_md" rows="6" required></textarea></label>`
      + `<button type="submit">Publish new revision</button></form>`
      + pluginForm(self, team, 'publish-plugin', 'Publish plugin')
      + pluginForm(self, team, 'update-plugin', 'Publish new plugin revision')
      + `</section>`
  }).join('\n')
  return `<h2 class="pub">Team publishing</h2>${blocks}`
}

function pluginForm(self, team, action, label) {
  return `<form class="publish" method="post" action="${self}"><input type="hidden" name="action" value="${action}"><input type="hidden" name="team" value="${escapeHtml(team)}">`
    + `<label>Plugin name <input name="name" required maxlength="64" pattern="[a-z0-9]+(-[a-z0-9]+)*"></label>`
    + `<label>Default <select name="default_for"><option value="opt-in">opt-in</option><option value="everyone">everyone</option><option value="none">none</option></select></label>`
    + `<label>.claude-plugin/plugin.json <textarea name="plugin_json" rows="5" required></textarea></label>`
    + `<label>Skill name <input name="skill_name" maxlength="64" pattern="[a-z0-9]+(-[a-z0-9]+)*"></label>`
    + `<label>skills/&lt;skill&gt;/SKILL.md <textarea name="skill_md" rows="5"></textarea></label>`
    + `<label>hooks/hooks.json <textarea name="hooks_json" rows="4"></textarea></label>`
    + `<label>.mcp.json <textarea name="mcp_json" rows="4"></textarea></label>`
    + `<button type="submit">${label}</button></form>`
}

function jsonObject(text) {
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value)
  } catch {
    return false
  }
}

function skillFrontmatterName(skillMd) {
  const block = String(skillMd ?? '').match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!block) return ''
  const line = block[1].split(/\r?\n/).find((row) => row.startsWith('name:'))
  return line ? line.slice(5).trim() : ''
}

/** Fixed plugin files from the catalog form. Other paths are refused. */
function pluginFiles(form) {
  const pluginJson = form.get('plugin_json') ?? ''
  if (!pluginJson.trim() || !jsonObject(pluginJson)) return null
  const files = { '.claude-plugin/plugin.json': pluginJson }
  const skillMd = form.get('skill_md') ?? ''
  const skillName = form.get('skill_name') ?? ''
  if (skillMd.trim() || skillName) {
    if (!SKILL_SLUG.test(skillName) || skillFrontmatterName(skillMd) !== skillName) return null
    files[`skills/${skillName}/SKILL.md`] = skillMd
  }
  const hooks = form.get('hooks_json') ?? ''
  if (hooks.trim()) {
    if (!jsonObject(hooks)) return null
    files['hooks/hooks.json'] = hooks
  }
  const mcp = form.get('mcp_json') ?? ''
  if (mcp.trim()) {
    if (!jsonObject(mcp)) return null
    files['.mcp.json'] = mcp
  }
  return files
}

/** Items from public registries, searchable; a person asks the admin for one. */
function discoverPanel(self, discover, requests) {
  if (!discover) return ''
  const { q = '', kind = '', page = 1, total = 0, entries = [], registries = [] } = discover
  const pending = new Set((requests ?? []).filter((row) => row.status === 'pending').map((row) => row.entry_id))
  const synced = registries.filter((r) => r.enabled && r.snapshot_present)
  const chips = synced.map((r) => `<span class="chip">${escapeHtml(r.title ?? r.id)} <b>${Number(r.entry_count) || 0}</b></span>`).join(' ')
  const kinds = [...DISCOVER_KINDS].map(([value, label]) => `<option value="${value}"${value === kind ? ' selected' : ''}>${label}</option>`).join('')
  const embedField = self.includes('embed=1') ? '<input type="hidden" name="embed" value="1">' : ''
  const back = discoverHref(self, { q, kind, page })
  const short = (text) => (text.length > 220 ? `${text.slice(0, 217)}…` : text)
  const rows = entries.map((e) => {
    const id = String(e.id ?? '')
    const from = [...new Set((e.sources ?? []).map((s) => s.registry_id).filter(Boolean))]
    const titles = from.map((rid) => registries.find((r) => r.id === rid)?.title ?? rid)
    const skills = e.components?.skills ?? []
    const mcp = e.components?.mcp_servers ?? []
    const parts = [
      skills.length ? `${skills.length} skill${skills.length === 1 ? '' : 's'}: ${skills.slice(0, 6).join(', ')}${skills.length > 6 ? ', …' : ''}` : '',
      mcp.length ? `${mcp.length} MCP server${mcp.length === 1 ? '' : 's'}` : '',
    ].filter(Boolean)
    const repo = (e.sources ?? []).map((s) => s.repo).find((r) => typeof r === 'string' && /^https:\/\//.test(r))
    const action = !ENTRY_ID.test(id) ? ''
      : pending.has(id) ? '<span class="state on">Requested</span>'
        : `<form method="post" action="${self}"><input type="hidden" name="action" value="request"><input type="hidden" name="entry_id" value="${escapeHtml(id)}"><input type="hidden" name="back" value="${escapeHtml(back)}"><button type="submit">Request</button></form>`
    return `<li><div class="t"><span class="name">${escapeHtml(e.title || e.name || id)}</span><span class="tier">${escapeHtml(String(e.kind ?? '').replace(/_/g, ' '))}</span>`
      + `<span class="tier">${escapeHtml(String(e.trust_tier ?? '').replace(/_/g, ' '))}</span>`
      + `<p class="d">${escapeHtml(short(String(e.description ?? '')))}</p>`
      + `<p class="m">${escapeHtml(titles.join(' · '))}${parts.length ? ` · ${escapeHtml(parts.join(' · '))}` : ''}${repo ? ` · <a href="${escapeHtml(repo)}" target="_blank" rel="noopener noreferrer">${escapeHtml(repo.replace(/^https:\/\/(www\.)?/, '').replace(/\.git$/, ''))}</a>` : ''}</p>`
      + `</div><div class="a">${action}</div></li>`
  }).join('\n')
  const pages = Math.max(1, Math.ceil(total / DISCOVER_PAGE))
  const pager = total > DISCOVER_PAGE
    ? `<p class="pager">${page > 1 ? `<a href="${escapeHtml(discoverHref(self, { q, kind, page: page - 1 }))}#discover">← Previous</a>` : ''}`
      + `<span>Page ${page} of ${pages}</span>`
      + `${page < pages ? `<a href="${escapeHtml(discoverHref(self, { q, kind, page: page + 1 }))}#discover">Next →</a>` : ''}</p>`
    : ''
  const list = entries.length ? `<ul>${rows}</ul>` : `<p class="none">${q || kind ? 'Nothing matches that search.' : 'Nothing discovered yet. The catalog checks the public registries every 6 hours.'}</p>`
  return `<h2 class="pub" id="discover">Discover <span class="count">${total}</span></h2><section>`
    + `<p class="blurb">Plugins, skills and MCP servers from public registries. They are not installed. Ask the admin for one with Request; you will see it under Install requests.</p>`
    + (chips ? `<p class="chips">${chips}</p>` : '')
    + `<form class="search" method="get" action="${CATALOG_PATH}#discover">${embedField}<input type="search" name="q" value="${escapeHtml(q)}" maxlength="100" placeholder="Search name or description"><select name="kind">${kinds}</select><button type="submit">Search</button></form>`
    + `${list}${pager}</section>`
}

const REQUEST_STATES = { pending: 'Waiting for an admin', installed: 'Installed', denied: 'Denied' }

/** A person's own requests; an admin sees everyone's, waiting ones first, with Approve and Deny. */
function requestsPanel(self, requests, admin) {
  const waiting = (row) => row.status === 'pending'
  const sorted = [...(requests ?? [])].sort((a, b) => Number(waiting(b)) - Number(waiting(a)))
  const rows = sorted.map((row) => {
    const id = escapeHtml(row.id ?? '')
    const hidden = (action) => `<form method="post" action="${self}"><input type="hidden" name="action" value="${action}"><input type="hidden" name="request" value="${id}">`
    const actions = admin && waiting(row) && REQUEST_ID.test(row.id ?? '')
      ? `<div class="decide">${hidden('approve-request')}<button type="submit">Approve</button></form>`
        + `${hidden('deny-request')}<input name="reason" maxlength="500" placeholder="Reason (optional)" aria-label="Reason for denying"><button type="submit">Deny</button></form></div>`
      : ''
    const detail = [admin ? row.requested_by : '', row.reason].filter(Boolean).join(' · ')
    const outcome = row.status === 'installed' ? 'Choose it in a workspace on the Workspaces page to use it.'
      : row.status === 'denied' && row.decision_reason ? `Reason: ${row.decision_reason}` : ''
    return `<li><div class="t"><span class="name">${escapeHtml(row.entry_id ?? '')}</span>`
      + `<span class="tier">${escapeHtml(REQUEST_STATES[row.status] ?? row.status ?? '')}</span>`
      + (detail ? `<p class="d">${escapeHtml(detail)}</p>` : '')
      + (outcome ? `<p class="d">${escapeHtml(outcome)}</p>` : '')
      + `${actions}</div></li>`
  }).join('\n')
  const blurb = admin
    ? 'Everyone\'s requests. Approve installs the item on this server. If it runs code or starts servers, you review that first.'
    : 'Items you asked for. An admin approves or denies each one.'
  return `<h2 class="pub" id="requests">Install requests</h2><section><p class="blurb">${blurb}</p>`
    + `${rows ? `<ul>${rows}</ul>` : '<p class="none">No install requests yet.</p>'}</section>`
}

/** What to tell an admin when catalogd refuses an approve or deny. */
function requestError(err) {
  const reason = err.payload?.error
  if (reason === 'request already decided') return 'Someone already approved or denied this request. Refresh the page.'
  if (reason === 'name already installed') return 'A plugin with this name is already installed from another source.'
  if (reason === 'not installable') return 'This item has no plugin or skill files to install, so it cannot be approved. You can deny it.'
  if (reason === 'request not found') return 'That request no longer exists. Refresh the page.'
  if (reason === 'catalog entry not found') return 'The registry no longer lists this item. You can deny the request.'
  if (err.status === 400) return 'The item could not be installed: its files are not valid. The request is still waiting.'
  if (err.status === 503) return 'The item could not be downloaded or installed. The request is still waiting; try again later.'
  return null
}

function adminPanel(self, adminView) {
  const sources = adminView?.sources ?? []
  const sourceBlocks = sources.length ? sources.map((source) => {
    const id = escapeHtml(source.id ?? '')
    const plugins = adminView.sourcePlugins?.[source.id] ?? []
    const pluginRows = plugins.length ? `<ul>${plugins.map((plugin) => {
      const name = escapeHtml(plugin.name ?? '')
      const commit = escapeHtml(plugin.latest_commit ?? '')
      return `<li><div class="t"><span class="name">${name}</span><span class="slug">${escapeHtml(plugin.installed ? 'installed' : 'available')}</span>`
        + `<p class="d">${escapeHtml(plugin.description ?? '')}</p></div><div class="a">`
        + `<form method="post" action="${self}"><input type="hidden" name="action" value="install"><input type="hidden" name="source" value="${id}"><input type="hidden" name="plugin" value="${name}"><input type="hidden" name="commit" value="${commit}"><button type="submit">Install</button></form>`
        + `</div></li>`
    }).join('\n')}</ul>` : '<p class="none">No plugins discovered yet. Refresh the source.</p>'
    return `<section><h2>Source ${id} <span class="count">${plugins.length}</span></h2>`
      + `<p class="blurb">${escapeHtml(source.url ?? '')} · ${escapeHtml(source.ref ?? 'main')}${source.last_error ? ` · ${escapeHtml(source.last_error)}` : ''}</p>`
      + `<form method="post" action="${self}"><input type="hidden" name="action" value="refresh-source"><input type="hidden" name="source" value="${id}"><button type="submit">Refresh</button></form> `
      + `<form method="post" action="${self}"><input type="hidden" name="action" value="delete-source"><input type="hidden" name="source" value="${id}"><button type="submit">Remove source</button></form>`
      + `${pluginRows}</section>`
  }).join('\n') : '<p class="none">No external sources registered yet.</p>'
  const updates = adminView?.updates ?? []
  const updateRows = updates.length ? `<ul>${updates.map((row) => {
    const name = escapeHtml(row.name ?? '')
    const available = escapeHtml(row.available_commit ?? '')
    return `<li><div class="t"><span class="name">${name}</span><span class="slug">${escapeHtml(row.source_id ?? '')}</span>`
      + `<p class="d">Installed ${escapeHtml(row.installed_commit ?? '')} · available ${available}${row.hooks_or_mcp_changed ? ' · hooks or MCP changed' : ''}</p>`
      + `<p class="d">${escapeHtml((row.subjects ?? []).join('; '))}</p></div><div class="a">`
      + `<form method="post" action="${self}"><input type="hidden" name="action" value="upgrade"><input type="hidden" name="name" value="${name}"><input type="hidden" name="commit" value="${available}"><button type="submit">Upgrade</button></form>`
      + `<form method="post" action="${self}"><input type="hidden" name="action" value="rollback-plugin"><input type="hidden" name="name" value="${name}"><button type="submit">Roll back</button></form>`
      + `</div></li>`
  }).join('\n')}</ul>` : '<p class="none">No plugin updates.</p>'
  const quarantined = Object.entries(adminView?.quarantined ?? {}).flatMap(([team, plugins]) =>
    plugins.flatMap((plugin) => (plugin.revisions ?? []).filter((rev) => rev.lifecycle === 'quarantined').map((rev) => ({ team, plugin, rev }))))
  const approveRows = quarantined.length ? `<ul>${quarantined.map(({ team, plugin, rev }) =>
    `<li><div class="t"><span class="name">${escapeHtml(plugin.name ?? '')}</span><span class="slug">${escapeHtml(team)}</span>`
    + `<p class="d">Quarantined version ${escapeHtml(rev.version)}</p></div><div class="a">`
    + `<form method="post" action="${self}"><input type="hidden" name="action" value="approve"><input type="hidden" name="team" value="${escapeHtml(team)}"><input type="hidden" name="name" value="${escapeHtml(plugin.name ?? '')}"><input type="hidden" name="version" value="${escapeHtml(rev.version)}"><button type="submit">Approve</button></form>`
    + `</div></li>`).join('\n')}</ul>` : '<p class="none">No quarantined team revisions.</p>'
  return `<h2 class="pub">Admin catalog</h2>`
    + `<section><h2>Sources <span class="count">${sources.length}</span></h2>`
    + `<p class="blurb">Register an external git plugin repo, refresh it, and install a pinned commit.</p>${sourceBlocks}`
    + `<form class="publish" method="post" action="${self}"><input type="hidden" name="action" value="add-source">`
    + `<label>Id <input name="id" required maxlength="64" pattern="[a-z0-9]+(-[a-z0-9]+)*"></label>`
    + `<label>URL <input name="url" required maxlength="500"></label>`
    + `<label>Ref <input name="ref" maxlength="64" value="main"></label>`
    + `<button type="submit">Add source</button></form></section>`
    + `<section><h2>Updates <span class="count">${updates.length}</span></h2><p class="blurb">Upstream moved. Upgrade or roll back only after you review the change.</p>${updateRows}</section>`
    + `<section><h2>Approve <span class="count">${quarantined.length}</span></h2><p class="blurb">Path B revisions with hooks or MCP stay quarantined until you approve them.</p>${approveRows}</section>`
}

function confirmPage(req, res, { action, source, plugin, name, commit, request, review }) {
  const embed = embedded(req)
  const self = embed ? `${CATALOG_PATH}?embed=1` : CATALOG_PATH
  const hidden = action === 'approve-request'
    ? `<input type="hidden" name="action" value="approve-request"><input type="hidden" name="request" value="${escapeHtml(request)}"><input type="hidden" name="commit" value="${escapeHtml(commit)}">`
    : action === 'upgrade'
    ? `<input type="hidden" name="action" value="upgrade"><input type="hidden" name="name" value="${escapeHtml(name)}"><input type="hidden" name="commit" value="${escapeHtml(commit)}">`
    : `<input type="hidden" name="action" value="install"><input type="hidden" name="source" value="${escapeHtml(source)}"><input type="hidden" name="plugin" value="${escapeHtml(plugin)}"><input type="hidden" name="commit" value="${escapeHtml(commit)}">`
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'self'; base-uri 'none'",
    'x-frame-options': 'SAMEORIGIN',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  })
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Confirm catalog install · Agent Cloud</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:15px system-ui,sans-serif;margin:2rem;color:#1f2328}pre{white-space:pre-wrap;background:#f6f7f9;padding:1rem;border-radius:.6rem}button{font:inherit;padding:.4rem .8rem}
${pageColors(req, CONFIRM_DARK)}</style></head>
<body><h1>Confirm hooks or MCP</h1><p>This plugin runs code or starts servers. Review the definitions, then confirm.</p>
<pre>${escapeHtml(JSON.stringify(review ?? {}, null, 2))}</pre>
<form method="post" action="${self}">${hidden}<input type="hidden" name="confirm_hooks" value="1"><button type="submit">Confirm install</button></form>
<p><a href="${self}">Back to catalog</a></p></body></html>\n`)
}

/** Dark colors of the confirmation page. */
const CONFIRM_DARK = 'pre{background:#161b22}a{color:#79c0ff}button{background:#21262d;border:1px solid #30363d;color:#e6edf3}'

/** Dark colors of the catalog page. */
const CATALOG_DARK = 'ul,nav a,button{background:#161b22;border-color:#30363d;color:#e6edf3}li{border-color:#21262d}.d{color:#c9d1d9}.sub,.blurb,.slug,.tier,.fixed,.note{color:#8b949e}.count,.off,.chip{background:#21262d;color:#8b949e}.m,.pager,.pager a{color:#8b949e}form.search input,form.search select{background:#0d1117;color:#e6edf3;border-color:#30363d}.on{background:#033a16;color:#7ee787}.none{border-color:#30363d}form.publish{background:#161b22;border-color:#30363d}.decide input{background:#0d1117;color:#e6edf3;border-color:#30363d}form.publish label{color:#c9d1d9}form.publish input,form.publish select,form.publish textarea{background:#0d1117;color:#e6edf3;border-color:#30363d}.name,.pub,h1,h2{color:#e6edf3}button:hover{background:#21262d}'

/** The person's catalog: an HTML page for a browser, JSON otherwise. */
export function catalogPage(req, res, { entries, enabled, teams = [], maintainerTeams = [], published = {}, requests = [], admin = false, adminView = {}, discover }) {
  if (!(req.headers.accept ?? '').includes('text/html')) {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ entries, enabled, teams, maintainer_teams: maintainerTeams, published, requests, admin, admin_view: adminView, discover }) + '\n')
    return
  }
  const embed = embedded(req)
  const self = embed ? `${CATALOG_PATH}?embed=1` : CATALOG_PATH
  const row = (e) => {
    const sw = skillSwitch(e, enabled)
    const action = sw
      ? `<form method="post" action="${self}"><input type="hidden" name="skill" value="${escapeHtml(sw.slug)}"><input type="hidden" name="on" value="${sw.on ? 0 : 1}"><span class="state ${sw.on ? 'on' : 'off'}">${sw.on ? 'On' : 'Off'}</span><button type="submit">${sw.on ? 'Turn off' : 'Turn on'}</button></form>`
      : '<span class="fixed">Set by the admin</span>'
    return `<li><div class="t"><span class="name">${escapeHtml(e.title || e.name)}</span><span class="slug">${escapeHtml(e.slug ?? e.name ?? '')}</span>`
      + `<span class="tier">${escapeHtml(String(e.trust_tier ?? '').replace(/_/g, ' '))}</span><p class="d">${escapeHtml(e.description ?? '')}</p></div><div class="a">${action}</div></li>`
  }
  const known = new Set(SECTIONS.map(([kind]) => kind))
  const groups = [...SECTIONS, ['', 'Other', '']].map(([kind, title, blurb]) => {
    const items = entries.filter((e) => (kind ? e.kind === kind : !known.has(e.kind)))
    if (items.length === 0 && !['skill', 'mcp_server', 'plugin'].includes(kind)) return ''
    const list = items.length ? `<ul>${items.map(row).join('\n')}</ul>` : '<p class="none">None installed yet.</p>'
    return `<section><h2>${title} <span class="count">${items.length}</span></h2><p class="blurb">${blurb}</p>${list}</section>`
  }).join('\n')
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    // Agent Cloud (same origin) may frame it; no other site may.
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'self'; base-uri 'none'",
    'x-frame-options': 'SAMEORIGIN',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  })
  const nav = embed ? '' : '<nav><a href="/m/">All pages</a><a href="/m/conversations">Conversations</a><a class="btn" href="/">Open Agent Cloud</a></nav>'
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Skills, MCP &amp; plugins · Agent Cloud</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="/favicon.ico">
<style>body{font:15px system-ui,sans-serif;margin:0;color:#1f2328}main{max-width:52rem;margin:${embed ? '1.5rem' : '2.5rem'} auto;padding:0 1.25rem}
header{display:flex;align-items:flex-start;justify-content:space-between;gap:1rem;margin-bottom:1.5rem}h1{font-size:1.4rem;margin:0}.sub{color:#59636e;margin:.35rem 0 0;line-height:1.45}
nav{display:flex;gap:.5rem}nav a{color:#1f2328;text-decoration:none;padding:.5rem .9rem;border-radius:.5rem;border:1px solid #d0d7de;white-space:nowrap;background:#fff}nav a.btn{background:#1f2328;color:#fff;border-color:#1f2328}
section{margin-bottom:1.75rem}h2{font-size:1rem;margin:0;display:flex;align-items:center;gap:.5rem}.count{font-size:.75rem;color:#59636e;background:#eef0f2;border-radius:1rem;padding:0 .5rem;font-weight:600}
.blurb{color:#59636e;font-size:.85rem;margin:.25rem 0 .6rem}.none{color:#8c959f;font-size:.85rem;margin:0;padding:.75rem 1rem;border:1px dashed #d0d7de;border-radius:.6rem}
ul{list-style:none;margin:0;padding:0;background:#fff;border:1px solid #e5e8eb;border-radius:.75rem;overflow:hidden}li{display:flex;gap:1rem;align-items:flex-start;justify-content:space-between;padding:.8rem 1rem;border-top:1px solid #eef0f2}li:first-child{border-top:0}
.name{font-weight:600}.slug{margin-left:.5rem;font-size:.75rem;color:#59636e;font-family:ui-monospace,monospace}.tier{margin-left:.5rem;font-size:.7rem;color:#59636e;border:1px solid #d0d7de;border-radius:1rem;padding:0 .4rem}
.d{margin:.3rem 0 0;color:#424a53;font-size:.9rem;line-height:1.4}.a{white-space:nowrap;padding-top:.1rem}form{display:inline-flex;align-items:center;gap:.6rem;margin:0}
.state{font-size:.8rem;font-weight:600;border-radius:1rem;padding:.1rem .55rem}.on{background:#dafbe1;color:#116329}.off{background:#eef0f2;color:#59636e}
button{font:inherit;font-size:.85rem;padding:.35rem .7rem;border-radius:.45rem;border:1px solid #d0d7de;background:#fff;cursor:pointer}button:hover{background:#f3f4f6}
.fixed{color:#59636e;font-size:.85rem}.note{color:#59636e;font-size:.85rem;margin-top:1rem}
.pub{margin:2rem 0 .75rem}form.publish{display:flex;flex-direction:column;gap:.45rem;background:#fff;border:1px solid #e5e8eb;border-radius:.75rem;padding:.9rem 1rem;margin:.75rem 0}
form.publish label{display:flex;flex-direction:column;gap:.2rem;font-size:.85rem;color:#424a53}form.publish input,form.publish select,form.publish textarea{font:inherit;padding:.35rem .5rem;border:1px solid #d0d7de;border-radius:.4rem}
li form{display:inline-flex;margin-left:.4rem}
.decide{display:flex;flex-wrap:wrap;gap:.6rem;margin-top:.6rem}.decide form{margin:0}.decide input{font:inherit;font-size:.85rem;padding:.35rem .5rem;border:1px solid #d0d7de;border-radius:.4rem}
.m{margin:.3rem 0 0;color:#59636e;font-size:.8rem}.m a{color:inherit}.chips{display:flex;flex-wrap:wrap;gap:.4rem;margin:0 0 .6rem}.chip{font-size:.75rem;color:#424a53;background:#eef0f2;border-radius:1rem;padding:.1rem .6rem}
form.search{display:flex;gap:.5rem;margin:0 0 .75rem;width:100%}form.search input{flex:1;font:inherit;padding:.4rem .6rem;border:1px solid #d0d7de;border-radius:.45rem}form.search select{font:inherit;padding:.35rem;border:1px solid #d0d7de;border-radius:.45rem}
.pager{display:flex;gap:1rem;justify-content:center;align-items:center;font-size:.85rem;color:#59636e;margin:.75rem 0 0}.pager a{color:#1f2328}
${pageColors(req, CATALOG_DARK)}</style></head>
<body><main><header><div><h1>Skills, MCP &amp; plugins</h1><p class="sub">What the platform catalog offers your agents. Switch a skill off to keep it out of your agents' skill list.</p></div>
${nav}</header>
${groups}
${discoverPanel(self, discover, requests)}
${publishPanel(self, maintainerTeams, published)}
${requestsPanel(self, requests, admin)}
${admin ? adminPanel(self, adminView) : ''}
<p class="note">Agent Cloud loads the skills you leave on. A change applies the next time your Agent Cloud starts.</p></main>
</body></html>\n`)
}

async function readSmallBody(req, limit = 4096) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new CatalogError(413)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** GET shows the person's catalog; POST switches one skill for them. */
async function handleCatalog(req, res, email, router, catalog, platformAdmin = false) {
  const send = (status, text) => {
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end(`${text}\n`)
  }
  if (req.method !== 'GET' && req.method !== 'POST') return send(405, 'Method not allowed')
  if (!catalog) return statusPage(req, res, 'catalog_unavailable')
  let who
  try {
    who = await router.whois(email, { platformAdmin })
  } catch (err) {
    console.error(`access-gate: userd: ${err.message}`)
    return statusPage(req, res, 'failed')
  }
  if (who.state !== 'ready') return statusPage(req, res, who.state)
  if (!who.id) return statusPage(req, res, 'no_workspace')
  try {
    const identity = {
      id: who.id,
      teams: who.teams ?? [],
      maintainerTeams: who.maintainerTeams ?? [],
      admin: who.admin === true,
      adminTeams: who.adminTeams ?? [],
    }
    if (req.method === 'POST') {
      if (!sameOrigin(req)) return send(403, 'Forbidden: this form only works from the catalog page.')
      const raw = await readSmallBody(req, 65536)
      const form = new URLSearchParams(raw)
      const action = form.get('action') || 'switch'
      const redirect = () => {
        res.writeHead(303, { location: embedded(req) ? `${CATALOG_PATH}?embed=1` : CATALOG_PATH, 'cache-control': 'no-store' })
        return res.end()
      }
      if (action === 'request') {
        const entryId = form.get('entry_id') ?? ''
        if (entryId.length > 256 || !ENTRY_ID.test(entryId)) return send(400, 'Bad request')
        try {
          await catalog.request(identity, entryId)
        } catch (err) {
          if (err.status === 404) return send(404, 'That catalog item no longer exists. Refresh the page.')
          if (err.status === 409) return send(409, 'That item is already installed.')
          if (err.status === 400) return send(400, 'That item cannot be requested.')
          throw err
        }
        console.log(`access-gate: catalog ${who.id} request ${entryId}`)
        const back = discoverQuery(new URL(form.get('back') ?? '', 'http://gate').search)
        res.writeHead(303, { location: `${discoverHref(embedded(req) ? `${CATALOG_PATH}?embed=1` : CATALOG_PATH, back)}#discover`, 'cache-control': 'no-store' })
        return res.end()
      }
      if (action === 'switch') {
        if (raw.length > 4096) return send(413, 'Request too large')
        const skill = form.get('skill') ?? ''
        const on = form.get('on')
        if (skill.length > 64 || !SKILL_SLUG.test(skill) || (on !== '1' && on !== '0')) return send(400, 'Bad request')
        await catalog.set(identity, skill, on === '1')
        console.log(`access-gate: catalog ${who.id} ${on === '1' ? 'enable' : 'disable'} ${skill}`)
        return redirect()
      }
      const actionName = action
      if (ADMIN_ACTIONS.has(actionName)) {
        if (!identity.admin) return send(403, 'Forbidden: admin only.')
        if (actionName === 'approve-request' || actionName === 'deny-request') {
          const request = form.get('request') ?? ''
          const reason = (form.get('reason') ?? '').trim()
          const commit = form.get('commit') ?? ''
          if (!REQUEST_ID.test(request) || reason.length > 500 || (commit && !COMMIT_SHA.test(commit))) return send(400, 'Bad request')
          try {
            if (actionName === 'deny-request') await catalog.denyRequest(identity, request, reason)
            else await catalog.approveRequest(identity, request, commit ? { commit, confirm_hooks: form.get('confirm_hooks') === '1' } : {})
          } catch (err) {
            if (err.status === 409 && err.payload?.error === 'confirmation required' && COMMIT_SHA.test(err.payload.commit ?? '')) {
              return confirmPage(req, res, { action: actionName, request, commit: err.payload.commit, review: err.payload })
            }
            const text = requestError(err)
            if (text) return send(err.status, text)
            throw err
          }
          console.log(`access-gate: catalog ${who.id} ${actionName} ${request}`)
          res.writeHead(303, { location: `${embedded(req) ? `${CATALOG_PATH}?embed=1` : CATALOG_PATH}#requests`, 'cache-control': 'no-store' })
          return res.end()
        }
        const source = form.get('source') ?? form.get('id') ?? ''
        const plugin = form.get('plugin') ?? form.get('name') ?? ''
        const commit = (form.get('commit') ?? '').trim().toLowerCase()
        const confirm = form.get('confirm_hooks') === '1'
        try {
          if (actionName === 'add-source') {
            const url = (form.get('url') ?? '').trim()
            const ref = (form.get('ref') ?? 'main').trim() || 'main'
            if (!SKILL_SLUG.test(source) || !url || url.length > 500) return send(400, 'Bad request')
            await catalog.addSource(identity, { id: source, url, ref })
          } else if (actionName === 'delete-source') {
            if (!SKILL_SLUG.test(source)) return send(400, 'Bad request')
            await catalog.deleteSource(identity, source)
          } else if (actionName === 'refresh-source') {
            if (!SKILL_SLUG.test(source)) return send(400, 'Bad request')
            await catalog.refreshSource(identity, source)
          } else if (actionName === 'install') {
            if (!SKILL_SLUG.test(source) || !SKILL_SLUG.test(plugin) || !COMMIT_SHA.test(commit)) return send(400, 'Bad request')
            await catalog.install(identity, source, { plugin, commit, confirm_hooks: confirm })
          } else if (actionName === 'upgrade') {
            if (!SKILL_SLUG.test(plugin) || !COMMIT_SHA.test(commit)) return send(400, 'Bad request')
            await catalog.upgrade(identity, plugin, { commit, confirm_hooks: confirm })
          } else if (actionName === 'rollback-plugin') {
            if (!SKILL_SLUG.test(plugin)) return send(400, 'Bad request')
            await catalog.rollbackPlugin(identity, plugin)
          } else if (actionName === 'approve') {
            const team = form.get('team') ?? ''
            const version = Number(form.get('version'))
            if (!TEAM_SLUG.test(team) || !SKILL_SLUG.test(plugin) || !Number.isInteger(version) || version < 1) return send(400, 'Bad request')
            await catalog.approve(identity, team, plugin, version)
          }
        } catch (err) {
          if (err.status === 409 && err.payload?.error === 'confirmation required') {
            return confirmPage(req, res, { action: actionName, source, plugin, name: plugin, commit, review: err.payload })
          }
          throw err
        }
        console.log(`access-gate: catalog ${who.id} ${actionName}`)
        return redirect()
      }
      const team = form.get('team') ?? ''
      const name = form.get('name') ?? ''
      if (!TEAM_SLUG.test(team) || !(identity.maintainerTeams ?? []).includes(team)) return send(403, 'Forbidden: you do not maintain that team.')
      if (name.length > 64 || !SKILL_SLUG.test(name)) return send(400, 'Bad request')
      if (action === 'unpublish') {
        await catalog.unpublish(identity, team, name)
        console.log(`access-gate: catalog ${who.id} unpublish ${team}/${name}`)
        return redirect()
      }
      if (action === 'rollback') {
        const version = Number(form.get('version'))
        if (!Number.isInteger(version) || version < 1) return send(400, 'Bad request')
        await catalog.rollback(identity, team, name, version)
        console.log(`access-gate: catalog ${who.id} rollback ${team}/${name}`)
        return redirect()
      }
      if (action === 'publish' || action === 'update') {
        const skillMd = form.get('skill_md') ?? ''
        const defaultFor = form.get('default_for') || 'opt-in'
        if (!skillMd.trim() || !DEFAULT_FOR.has(defaultFor)) return send(400, 'Bad request')
        const body = { name, kind: 'skill', skill_md: skillMd, default_for: defaultFor }
        if (action === 'publish') await catalog.publish(identity, team, body)
        else await catalog.update(identity, team, name, body)
        console.log(`access-gate: catalog ${who.id} ${action} ${team}/${name}`)
        return redirect()
      }
      if (action === 'publish-plugin' || action === 'update-plugin') {
        const defaultFor = form.get('default_for') || 'opt-in'
        const files = pluginFiles(form)
        if (!files || !DEFAULT_FOR.has(defaultFor)) return send(400, 'Bad request')
        const body = { name, kind: 'plugin', files, default_for: defaultFor }
        if (action === 'publish-plugin') await catalog.publish(identity, team, body)
        else await catalog.update(identity, team, name, body)
        console.log(`access-gate: catalog ${who.id} ${action} ${team}/${name}`)
        return redirect()
      }
      return send(400, 'Bad request')
    }
    return catalogPage(req, res, await catalog.view(identity, discoverQuery(new URL(req.url, 'http://gate').search)))
  } catch (err) {
    if (err.status === 413) return send(413, 'Request too large')
    if (err.status === 404) return send(404, 'That catalog item cannot be switched.')
    if (err.status === 403) return send(403, 'Forbidden')
    if (err.status === 409) return send(409, err.payload?.error === 'source already exists' ? 'That source id is already registered.' : 'That team plugin name is already taken or clashes with a git-backed entry.')
    console.error(`access-gate: catalog: ${err.message}`)
    return statusPage(req, res, 'catalog_unavailable')
  }
}

// ---- management pages under /m/ (docs/dsh_specs/dsh-workspaces-specialists.md, Management UI)

/** Our own pages; DSH has no route under /m, and the gate never passes one to it. */
export const MANAGE_PAGES = [
  ['/m/conversations', 'Conversations', 'Every conversation you had in Agent Cloud, grouped by workspace, with each thread\'s specialist and nested sub-agents.'],
  ['/m/workspaces', 'Workspaces', 'Create and edit projects: title, icon, color, default specialist, skills, plugins, tools, and thread counts.'],
  ['/m/specialists', 'Specialists', 'Create and edit the roles a thread can run as: persona, skills, tools, and delegation.'],
  ['/m/catalog', 'Skills, MCP & plugins', 'What the platform catalog offers your agents, and which skills are on for you.'],
  ['/m/admin/users', 'Users', 'Invite people, change their roles, and manage the domains allowed to sign in. Admins only.'],
  ['/m/admin/github', 'GitHub App', 'Create this platform\'s GitHub App, install it on repositories, and choose who may connect GitHub. Admins only.'],
]
export const ADMIN_PATH = '/m/admin/users'

/** Old addresses of these pages, kept working with a redirect. */
const MOVED = { '/__gate/conversations': '/m/conversations', '/__gate/catalog': '/m/catalog' }

/** The /m/ index: one card per page. Admin-only pages are hidden from members. */
export function manageIndex(req, res, role) {
  const embed = embedded(req)
  const suffix = embed ? '?embed=1' : ''
  const pages = MANAGE_PAGES.filter(([href]) => !href.startsWith('/m/admin/') || role === 'admin')
  const cards = pages.map(([href, title, text]) => `<a class="card" href="${href}${suffix}"><span class="h">${escapeHtml(title)}</span><span class="p">${escapeHtml(text)}</span></a>`).join('\n')
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'self'; base-uri 'none'",
    'x-content-type-options': 'nosniff',
  })
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Manage · Agent Cloud</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="/favicon.ico">
<style>body{font:15px system-ui,sans-serif;margin:0;color:#1f2328}main{max-width:52rem;margin:${embed ? '1.5rem' : '2.5rem'} auto;padding:0 1.25rem}
header{display:flex;align-items:center;justify-content:space-between;gap:1rem;margin-bottom:1.5rem}h1{font-size:1.4rem;margin:0}.sub{color:#59636e;margin:.35rem 0 0}
a.btn{background:#1f2328;color:#fff;text-decoration:none;padding:.5rem .9rem;border-radius:.5rem;white-space:nowrap}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(15rem,1fr));gap:1rem}.card{display:block;background:#fff;border:1px solid #e5e8eb;border-radius:.75rem;padding:1rem 1.1rem;text-decoration:none;color:inherit}
.card:hover{border-color:#8c959f}.h{display:block;font-weight:600;margin-bottom:.3rem}.p{color:#59636e;font-size:.9rem;line-height:1.4}
${pageColors(req)}</style></head>
<body><main><header><div><h1>Manage Agent Cloud</h1><p class="sub">Your pages beside Agent Cloud.</p></div>${embed ? '' : '<a class="btn" href="/">Open Agent Cloud</a>'}</header>
<div class="grid">${cards}</div></main></body></html>\n`)
}

// ---- admin page: /m/admin/users (docs/dsh_specs/dsh-login.md, G5) ----------

/** Dark colors of the users page. */
const USERS_DARK = 'table,ul,button,input{background:#161b22;border-color:#30363d;color:#e6edf3}th,.sub{color:#8b949e}td,li{border-color:#21262d}.links a{color:#58a6ff}button:hover{border-color:#8b949e}.err{background:#3d1418;color:#ffa198}'

/** Render the users and domains from authd. Exported for tests. */
export function usersPage(req, res, data, role, status = 200) {
  const embed = embedded(req)
  const self = ADMIN_PATH + (embed ? '?embed=1' : '')
  const users = Array.isArray(data?.users) ? data.users : []
  const domains = Array.isArray(data?.domains) ? data.domains : []
  const date = (v) => v ? new Date(v).toISOString().slice(0, 10) : '—'
  const rows = users.map((u) => {
    const email = escapeHtml(u.email)
    const isAdmin = u.role === 'admin'
    const enabled = u.status === 'active'
    const promote = isAdmin ? '' : `<form method="post" action="${self}"><input type="hidden" name="action" value="invite"><input type="hidden" name="email" value="${email}"><input type="hidden" name="role" value="admin"><button type="submit">Make admin</button></form>`
    const demote = isAdmin ? `<form method="post" action="${self}"><input type="hidden" name="action" value="invite"><input type="hidden" name="email" value="${email}"><input type="hidden" name="role" value="member"><button type="submit">Make member</button></form>` : ''
    const toggle = `<form method="post" action="${self}"><input type="hidden" name="action" value="${enabled ? 'disable' : 'enable'}"><input type="hidden" name="email" value="${email}"><button type="submit">${enabled ? 'Disable' : 'Enable'}</button></form>`
    return `<tr><td>${email}</td><td>${escapeHtml(u.role)}</td><td>${escapeHtml(u.status)}</td><td>${date(u.last_login_at)}</td><td class="a">${toggle}${promote}${demote}</td></tr>`
  }).join('\n')
  const domainRows = domains.length
    ? domains.map((d) => `<li><span>${escapeHtml(d)}</span><form method="post" action="${self}"><input type="hidden" name="action" value="disallow-domain"><input type="hidden" name="domain" value="${escapeHtml(d)}"><button type="submit">Remove</button></form></li>`).join('\n')
    : '<li class="none">No allowed domains.</li>'
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'self'; base-uri 'none'",
    'x-content-type-options': 'nosniff',
  })
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Users · Agent Cloud</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="/favicon.ico">
<style>body{font:15px system-ui,sans-serif;margin:0;color:#1f2328}main{max-width:60rem;margin:${embed ? '1.5rem' : '2.5rem'} auto;padding:0 1.25rem}
header{margin-bottom:1.5rem}h1{font-size:1.4rem;margin:0}.sub{color:#59636e;margin:.35rem 0 0}h2{font-size:1.1rem;margin:2rem 0 .75rem}
table{border-collapse:collapse;width:100%;background:#fff;border:1px solid #e5e8eb;border-radius:.6rem;overflow:hidden}th,td{text-align:left;padding:.5rem .7rem;border-bottom:1px solid #eef0f2}th{color:#59636e;font-weight:600}td.a{white-space:nowrap}td.a form,li form{display:inline-block;margin-right:.35rem}
button{font:inherit;font-size:.85rem;padding:.3rem .55rem;border:1px solid #d0d7de;border-radius:.4rem;background:#fff;cursor:pointer}button:hover{border-color:#8c959f}
form.invite,form.domain{margin:.75rem 0;display:flex;gap:.5rem;flex-wrap:wrap;align-items:center}input{padding:.4rem .55rem;border:1px solid #d0d7de;border-radius:.4rem;font:inherit}
ul{list-style:none;padding:0;margin:0;background:#fff;border:1px solid #e5e8eb;border-radius:.6rem}li{display:flex;justify-content:space-between;align-items:center;padding:.5rem .7rem;border-bottom:1px solid #eef0f2}li.none{color:#59636e}
.links{margin-bottom:1rem}.links a{margin-right:1rem;color:#0969da}.err{background:#ffebe9;color:#cf222e;padding:.6rem .8rem;border-radius:.4rem;margin-bottom:1rem}
${pageColors(req, USERS_DARK)}</style></head>
<body><main>${manageNav(embed, ADMIN_PATH, role)}${data?.error ? `<p class="err">${escapeHtml(data.error)}</p>` : ''}
<header><div><h1>Users &amp; access</h1><p class="sub">Signed-in people and the domains allowed to join. Changes take effect immediately.</p></div></header>
<h2>People</h2><table><thead><tr><th>Email</th><th>Role</th><th>Status</th><th>Last signed in</th><th></th></tr></thead><tbody>${rows}</tbody></table>
<form class="invite" method="post" action="${self}"><input type="hidden" name="action" value="invite"><input type="email" name="email" placeholder="person@example.com" required maxlength="320"><select name="role"><option value="member">Member</option><option value="admin">Admin</option></select><button type="submit">Invite / update</button></form>
<h2>Allowed domains</h2><ul>${domainRows}</ul>
<form class="domain" method="post" action="${self}"><input type="hidden" name="action" value="allow-domain"><input name="domain" placeholder="example.com" required maxlength="253"><button type="submit">Allow domain</button></form>
</main></body></html>\n`)
}

/** GET renders the admin page; POST applies one action then redirects. */
async function handleAdmin(req, res, email, cfg, admin) {
  const send = (status, text) => {
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end(`${text}\n`)
  }
  if (!admin) return statusPage(req, res, 'failed')
  if (req.method === 'POST') {
    if (!sameOrigin(req)) return send(403, 'Forbidden: this form only works from the users page.')
    const raw = await readSmallBody(req, 8192)
    const form = new URLSearchParams(raw)
    const action = form.get('action') ?? ''
    const embed = form.get('embed') === '1' || embedded(req)
    const back = ADMIN_PATH + (embed ? '?embed=1' : '')
    const field = (name) => (form.get(name) ?? '').trim()
    let r
    switch (action) {
      case 'invite':
        r = await admin.invite(email, field('email'), field('role') === 'admin' ? 'admin' : 'member')
        break
      case 'disable':
      case 'enable':
        r = await admin.setStatus(email, field('email'), action === 'enable')
        break
      case 'allow-domain':
        r = await admin.allowDomain(email, field('domain'), true)
        break
      case 'disallow-domain':
        r = await admin.allowDomain(email, field('domain'), false)
        break
      default:
        return send(400, 'Bad request')
    }
    if (r.status === 200) {
      res.writeHead(303, { location: back, 'cache-control': 'no-store' })
      return res.end()
    }
    // Show a short error on the page rather than silently ignoring it, with
    // authd's status (403 for a non-admin, 400 for bad input, 5xx on failure).
    const code = r.status === 403 ? 403 : r.status >= 500 ? 503 : 400
    return usersPage(req, res, { ...r.body, error: `Could not save: ${r.body?.error ?? r.status}` }, cfg.tailnetUser?.roleOf?.(email), code)
  }
  if (req.method !== 'GET') return send(405, 'Method not allowed')
  const listed = await admin.list(email)
  if (listed.status === 403) return send(403, 'Forbidden: admins only.')
  if (listed.status !== 200) return statusPage(req, res, 'failed')
  return usersPage(req, res, listed.body, cfg.tailnetUser?.roleOf?.(email))
}

// ---- admin page: /m/admin/github (docs/dsh_specs/dsh-coding-workspace.md, CW4a)

export const GITHUB_PATH = '/m/admin/github'
const GITHUB_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self' https://github.com"

/** Short, human text for userd's error codes. */
const GITHUB_ERROR_TEXT = {
  bad_state: 'That link from GitHub is stale or was started by someone else. Start the step again from this page.',
  bad_code: 'GitHub sent back an unexpected code. Start again.',
  already_configured: 'This platform already has a GitHub App.',
  not_configured: 'Create the GitHub App first.',
  no_public_url: 'DSH_PUBLIC_URL is not set to an https address, so GitHub has nowhere to send you back. Set it in the stack\'s .env and redeploy.',
  bad_org: 'That is not a valid GitHub organization name.',
  bad_name: 'The App name must be 34 characters or fewer.',
  conversion_failed: 'GitHub did not hand over the App (the code may be older than an hour). If GitHub created an App anyway, delete it under the organization\'s GitHub Apps, then start again.',
  github_error: 'GitHub did not answer as expected. Try again in a minute.',
  not_this_app: 'That installation does not belong to this platform\'s App.',
  bad_installation: 'GitHub sent back an unexpected installation id.',
  bad_mode: 'Choose who may connect.',
  too_many: 'Too many people in the list.',
}

const githubError = (body) => GITHUB_ERROR_TEXT[body?.error] ?? `Could not save (${body?.error ?? 'error'}).`

const GITHUB_STYLE = `body{font:15px system-ui,sans-serif;margin:0;color:#1f2328;background:#f6f7f9}main{max-width:52rem;margin:2.5rem auto;padding:0 1.25rem}
header{margin-bottom:1.25rem}h1{font-size:1.4rem;margin:0}.sub{color:#59636e;margin:.35rem 0 0}h2{font-size:1.05rem;margin:0 0 .6rem}
section{background:#fff;border:1px solid #e5e8eb;border-radius:.75rem;padding:1rem 1.15rem;margin-bottom:1rem}
.step{display:flex;gap:.75rem;align-items:flex-start}.n{flex:none;width:1.6rem;height:1.6rem;border-radius:50%;display:grid;place-items:center;background:#eef0f2;font-weight:600;font-size:.85rem}.n.ok{background:#1a7f37;color:#fff}
.step+.step{margin-top:1rem;padding-top:1rem;border-top:1px solid #eef0f2}.body{flex:1}.body p{margin:.2rem 0 .5rem;color:#59636e}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.3rem 1rem;margin:.4rem 0}dt{color:#59636e}dd{margin:0;font-family:ui-monospace,monospace;font-size:.9rem}
form{display:inline-flex;gap:.5rem;flex-wrap:wrap;align-items:center;margin:.25rem .4rem .25rem 0}label{display:inline-flex;gap:.35rem;align-items:center}
input[type=text]{padding:.4rem .55rem;border:1px solid #d0d7de;border-radius:.4rem;font:inherit}
button,a.b{font:inherit;font-size:.9rem;padding:.4rem .75rem;border:1px solid #d0d7de;border-radius:.45rem;background:#fff;cursor:pointer;color:inherit;text-decoration:none;display:inline-block}
button.p,a.b.p{background:#1f2328;color:#fff;border-color:#1f2328}button.d{color:#cf222e}
ul.repos{margin:.3rem 0;padding-left:1.2rem}ul.people{list-style:none;padding:0;margin:.5rem 0;columns:2}ul.people li{padding:.15rem 0}
.ok{color:#1a7f37}.warn{color:#9a6700}.err{background:#ffebe9;color:#cf222e;padding:.6rem .8rem;border-radius:.4rem;margin-bottom:1rem}.note{background:#ddf4ff;padding:.6rem .8rem;border-radius:.4rem;margin-bottom:1rem}
.links{margin-bottom:1rem}.links a{margin-right:1rem;color:#0969da}.links a.btn{background:#1f2328;color:#fff;text-decoration:none;padding:.4rem .8rem;border-radius:.5rem}
@media(prefers-color-scheme:dark){body{color:#e6edf3;background:#0d1117}section,button,a.b,input{background:#161b22;border-color:#30363d;color:#e6edf3}.sub,.body p,dt{color:#8b949e}.n{background:#21262d}.step+.step{border-color:#21262d}.links a{color:#58a6ff}}`

function githubHead(res, status, title) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': GITHUB_CSP,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  })
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)} · Agent Cloud</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="/favicon.ico"><style>${GITHUB_STYLE}</style></head><body><main>`
}

const hidden = (name, value) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`
const actionForm = (action, label, cls = '', extra = '') => `<form method="post" action="${GITHUB_PATH}">${hidden('action', action)}${extra}<button type="submit"${cls ? ` class="${cls}"` : ''}>${escapeHtml(label)}</button></form>`

/** Render the GitHub App page. Exported for tests. */
export function githubPage(req, res, { status: s = {}, users = [], error = null, notice = null } = {}, role = 'admin', code = 200) {
  let html = githubHead(res, code, 'GitHub App')
  html += manageNav(embedded(req), GITHUB_PATH, role)
  if (error) html += `<p class="err">${escapeHtml(error)}</p>`
  if (notice) html += `<p class="note">${escapeHtml(notice)}</p>`
  html += `<header><h1>GitHub App</h1><p class="sub">One GitHub App for this platform (${escapeHtml(s.stack ?? '')}). People then connect their own GitHub account to it from the Harness plugins page in Agent Cloud.</p></header>`
  const app = s.app
  if (!s.configured) {
    const envNote = s.env_client_id ? '<p class="warn">A Client ID is set by hand in the stack\'s .env. It is used until an App is created here.</p>' : ''
    const noUrl = s.public_url ? '' : `<p class="err">${escapeHtml(GITHUB_ERROR_TEXT.no_public_url)}</p>`
    html += `<section><div class="step"><span class="n">1</span><div class="body"><h2>Create the App</h2>
<p>GitHub asks you to confirm and may let you rename it (App names are unique on GitHub). GitHub then hands the App's id and key straight back to this server; nothing is copied by hand.</p>${envNote}${noUrl}
<form method="post" action="${GITHUB_PATH}">${hidden('action', 'create')}<label>Organization <input type="text" name="org" value="jolearningusa" required maxlength="39"></label><label>Name <input type="text" name="name" value="${escapeHtml(s.default_name ?? 'Agent OS')}" maxlength="34"></label><button class="p" type="submit"${s.public_url ? '' : ' disabled'}>Create GitHub App</button></form></div></div>
<div class="step"><span class="n">2</span><div class="body"><h2>Turn on device flow</h2><p>After step 1.</p></div></div>
<div class="step"><span class="n">3</span><div class="body"><h2>Install on repositories</h2><p>After step 1.</p></div></div></section>`
  } else {
    const installs = Array.isArray(s.installations) ? s.installations : []
    const live = installs.filter((i) => !i.suspended)
    html += `<section><div class="step"><span class="n ok">✓</span><div class="body"><h2>App created</h2>
<dl><dt>App</dt><dd><a href="${escapeHtml(app.html_url)}">${escapeHtml(app.slug)}</a></dd><dt>Organization</dt><dd>${escapeHtml(app.org ?? '')}</dd><dt>App ID</dt><dd>${escapeHtml(app.app_id)}</dd><dt>Client ID</dt><dd>${escapeHtml(app.client_id)}</dd><dt>Private key</dt><dd>${s.has_key ? 'kept on this server' : '<span class="warn">missing</span>'}</dd></dl></div></div>
<div class="step"><span class="n${s.device_flow ? ' ok' : ''}">${s.device_flow ? '✓' : '2'}</span><div class="body"><h2>Turn on device flow</h2>
<p>${s.device_flow ? '<span class="ok">Device flow is on.</span>' : 'GitHub has no setting for this when creating an App. Open the App\'s settings, tick <b>Enable Device Flow</b>, press <b>Save changes</b>, then press Check.'}</p>
<a class="b" href="${escapeHtml(app.settings_url)}" target="_blank" rel="noopener noreferrer">Open App settings</a>${actionForm('device-flow', 'Check')}</div></div>
<div class="step"><span class="n${live.length ? ' ok' : ''}">${live.length ? '✓' : '3'}</span><div class="body"><h2>Install on repositories</h2>
<p>Pick the repositories people may use. Each person can still only reach repositories they can reach on GitHub themselves.</p>
${installs.map((i) => `<div><b>${escapeHtml(i.account ?? `installation ${i.id}`)}</b> ${i.suspended ? '<span class="warn">(suspended)</span>' : ''} · ${i.selection === 'all' ? 'all repositories' : `${i.repos.length} selected`}${i.repos.length ? `<ul class="repos">${i.repos.slice(0, 50).map((r) => `<li>${escapeHtml(r)}</li>`).join('')}${i.repos.length > 50 ? `<li>and ${i.repos.length - 50} more</li>` : ''}</ul>` : ''}</div>`).join('')}
${actionForm('install', installs.length ? 'Change repositories' : 'Install on repositories', installs.length ? '' : 'p')}${actionForm('refresh', 'Refresh from GitHub')}</div></div>
<p class="${s.ready ? 'ok' : 'warn'}">${s.ready ? 'Ready. People with a coding workspace get the GitHub connection the next time their Agent Cloud starts.' : 'Not ready yet: finish the steps above. Until then nobody gets this App\'s connection.'}</p></section>`
    const access = s.access ?? { mode: 'everyone', emails: [] }
    const listed = new Set(access.emails ?? [])
    const people = users.filter((u) => u.status === 'active' || listed.has(String(u.email).toLowerCase()))
    html += `<section><h2>Who may connect GitHub</h2>
<form method="post" action="${GITHUB_PATH}" style="display:block">${hidden('action', 'access')}
<label><input type="radio" name="mode" value="everyone"${access.mode === 'everyone' ? ' checked' : ''}> Everyone who can sign in</label><br>
<label><input type="radio" name="mode" value="listed"${access.mode === 'listed' ? ' checked' : ''}> Only these people:</label>
<ul class="people">${people.map((u) => { const e = String(u.email).toLowerCase(); return `<li><label><input type="checkbox" name="email" value="${escapeHtml(e)}"${listed.has(e) ? ' checked' : ''}> ${escapeHtml(e)}</label></li>` }).join('') || '<li>No users yet.</li>'}</ul>
<button class="p" type="submit">Save</button></form>
<p class="sub">A change applies the next time a person's Agent Cloud starts. Apply now restarts every running Agent Cloud that has a coding workspace (open turns end).</p>${actionForm('apply', 'Apply now')}</section>`
    html += `<section><h2>Forget this App</h2><p class="sub">Removes the App and its key from this server. It does not delete the App on GitHub; do that under <a href="${escapeHtml(app.advanced_url)}" target="_blank" rel="noopener noreferrer">Advanced settings</a>.</p>
${actionForm('forget', 'Forget this App', 'd', `<label>Type <b>${escapeHtml(app.slug)}</b> <input type="text" name="confirm" required maxlength="100"></label>`)}</section>`
  }
  res.end(`${html}</main></body></html>\n`)
}

/** The hop to GitHub: a form that posts the manifest. No script, so one click. */
export function githubContinuePage(res, { action, manifest }) {
  let html = githubHead(res, 200, 'Continue to GitHub')
  html += `<section><h2>Continue to GitHub</h2><p class="sub">GitHub will show the App's name and permissions and ask you to create it.</p>
<form method="post" action="${escapeHtml(action)}">${hidden('manifest', manifest)}<button class="p" type="submit">Continue to GitHub</button></form> <a class="b" href="${GITHUB_PATH}">Cancel</a></section>`
  res.end(`${html}</main></body></html>\n`)
}

/** GET shows the page and takes GitHub's two redirects; POST runs one step. */
async function handleGithub(req, res, email, cfg, admin, router, path) {
  const send = (status, text) => {
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end(`${text}\n`)
  }
  if (!router) return notFound(res)
  // authd holds the roles: an answer to the admin list is the admin check.
  const listed = await admin.list(email)
  if (listed.status === 403) return send(403, 'Forbidden: admins only.')
  if (listed.status !== 200) return statusPage(req, res, 'failed')
  const users = Array.isArray(listed.body?.users) ? listed.body.users : []
  const role = 'admin'
  const back = (query = '') => { res.writeHead(303, { location: GITHUB_PATH + query, 'cache-control': 'no-store' }); res.end() }
  const show = async (extra = {}, code = 200) => {
    const got = await router.github('GET', '/github-app')
    if (got.status !== 200) return statusPage(req, res, 'failed')
    return githubPage(req, res, { status: got.json, users, ...extra }, role, code)
  }
  const url = new URL(req.url, 'http://gate')
  if (req.method === 'GET' && path === `${GITHUB_PATH}/created`) {
    const got = await router.github('POST', '/github-app/created', { actor: email, state: url.searchParams.get('state') ?? '', code: url.searchParams.get('code') ?? '' })
    if (got.status !== 200) return show({ error: githubError(got.json) }, got.status === 403 ? 403 : 400)
    return back('?done=created')
  }
  if (req.method === 'GET' && path === `${GITHUB_PATH}/installed`) {
    const state = url.searchParams.get('state')
    if (!state) return show({ notice: 'GitHub finished an installation change. Press Refresh from GitHub to load it.' })
    if (url.searchParams.get('setup_action') === 'request') return show({ notice: 'GitHub sent an install request to the organization\'s owners. Once one approves it, press Refresh from GitHub.' })
    const got = await router.github('POST', '/github-app/installed', { actor: email, state, installation_id: url.searchParams.get('installation_id') ?? '' })
    if (got.status !== 200) return show({ error: githubError(got.json) }, got.status === 403 ? 403 : 400)
    return back('?done=installed')
  }
  if (path !== GITHUB_PATH) return notFound(res)
  if (req.method === 'GET') {
    const done = url.searchParams.get('done')
    const notice = { created: 'App created. Next: turn on device flow.', installed: 'Installation recorded.', saved: 'Saved.', applied: 'Restarted running coding workspaces.', forgotten: 'The App was removed from this server.' }[done] ?? null
    return show({ notice })
  }
  if (req.method !== 'POST') return send(405, 'Method not allowed')
  if (!sameOrigin(req)) return send(403, 'Forbidden: this form only works from the GitHub App page.')
  const form = new URLSearchParams(await readSmallBody(req, 65536))
  const action = form.get('action') ?? ''
  const run = async (p, body = {}) => router.github('POST', p, { actor: email, ...body })
  let got
  switch (action) {
    case 'create':
      got = await run('/github-app/create', { org: form.get('org') ?? '', name: form.get('name') ?? '' })
      if (got.status !== 200) return show({ error: githubError(got.json) }, 400)
      return githubContinuePage(res, got.json)
    case 'install':
      got = await run('/github-app/install')
      if (got.status !== 200) return show({ error: githubError(got.json) }, 400)
      res.writeHead(303, { location: got.json.url, 'cache-control': 'no-store' })
      return res.end()
    case 'device-flow':
      got = await run('/github-app/device-flow')
      if (got.status !== 200) return show({ error: githubError(got.json) }, 502)
      return back(got.json.device_flow ? '?done=saved' : '')
    case 'refresh':
      got = await run('/github-app/refresh')
      if (got.status !== 200) return show({ error: githubError(got.json) }, 502)
      return back('?done=saved')
    case 'access': {
      const mode = form.get('mode') === 'listed' ? 'listed' : 'everyone'
      got = await run('/github-app/access', { mode, emails: form.getAll('email') })
      if (got.status !== 200) return show({ error: githubError(got.json) }, 400)
      return back('?done=saved')
    }
    case 'apply':
      got = await run('/github-app/apply')
      if (got.status !== 200) return show({ error: githubError(got.json) }, 502)
      return back('?done=applied')
    case 'forget': {
      const current = await router.github('GET', '/github-app')
      const slug = current.json?.app?.slug
      if (!slug || (form.get('confirm') ?? '').trim() !== slug) return show({ error: 'Type the App\'s name exactly to forget it.' }, 400)
      got = await run('/github-app/forget')
      if (got.status !== 200) return show({ error: githubError(got.json) }, 400)
      return back('?done=forgotten')
    }
    default:
      return send(400, 'Bad request')
  }
}

function notFound(res) {
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
  res.end('Not found\n')
}

// ---- proxy -----------------------------------------------------------------

export function start(cfg = config()) {
  const multi = Boolean(cfg.userdUrl)
  const router = multi ? userdRouter(cfg) : undefined
  const catalog = multi && cfg.catalogdUrl ? catalogClient(cfg) : undefined
  const singleSecret = () => readDshSecret(readFileSync(cfg.credentialsFile, 'utf8'))
  if (!multi) singleSecret() // fail fast at start

  /** Where this person's requests go, or the state to show instead. */
  async function target(email) {
    if (!multi) return { state: 'ready', host: cfg.upstreamHost, secret: singleSecret() }
    return router.resolve(email)
  }

  if (!cfg.tailnetUser) {
    const client = authdClient(cfg)
    cfg = { ...cfg, authMode: 'platform', tailnetUser: client, publicUser: client.publicUser }
  }
  // Admin API (G5): authd holds the users.
  const admin = adminClient(cfg)
  const server = http.createServer()
  // Which entrance a request came through: the listener it reached, never a header.
  const tailnetServer = http.createServer()
  const entranceOf = (req) => (tailnetServer && req.socket.server === tailnetServer ? 'tailnet' : 'public')
  const allowAuth = cfg.authRateLimiter ?? createAuthRateLimiter()

  const onRequest = async (req, res) => {
    if (req.url === '/__gate/health') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok\n')
      return
    }
    const entrance = entranceOf(req)
    if (entrance === 'public' && isFunnelRequest(req)) {
      console.log('access-gate: entrance=funnel')
    }
    // Browser sign-in routes are served by authd, on the public entrance only.
    if (entrance === 'public' && req.url.split('?')[0].startsWith('/__auth/')) {
      if (isAuthRateLimitedPath(req.url) && !allowAuth(clientIp(req))) {
        res.writeHead(429, { 'content-type': 'text/plain', 'cache-control': 'no-store', 'retry-after': '60' })
        return res.end('Too many requests\n')
      }
      try {
        return await proxyAuth(req, res, cfg)
      } catch (err) {
        console.error(`access-gate: authd: ${err.message}`)
        res.writeHead(502, { 'content-type': 'text/plain' })
        return res.end('access-gate: cannot reach the login service\n')
      }
    }
    let email
    try {
      email = await authenticate(req, cfg, entrance)
    } catch (err) {
      res.writeHead(503, { 'content-type': 'text/plain' })
      res.end('access-gate: cannot reach the login service\n')
      console.error(`access-gate: ${err.message}`)
      return
    }
    if (email === 'deny:no-session') return needsLogin(req, res)
    if (email.startsWith('deny:')) return deny(res, email)
    if (req.method === 'GET' && req.url.split('?')[0] === '/m/api/me') {
      // Who is signed in, for the account menu (docs/dsh_specs/dsh-login.md).
      const name = cfg.tailnetUser?.nameOf?.(email) ?? null
      // Only the public entrance has a session to end; tailnet has none.
      const signOut = entrance === 'public' ? '/__auth/logout' : null
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      return res.end(JSON.stringify({ email, name, entrance, sign_out: signOut }))
    }
    const [path, query] = [req.url.split('?')[0], req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '']
    if (MOVED[path]) {
      res.writeHead(308, { location: MOVED[path] + query, 'cache-control': 'no-store' })
      return res.end()
    }
    // Our pages: never DSH's. Only in per-person mode.
    const ours = path === '/m' || path.startsWith('/m/')
    const role = cfg.tailnetUser?.roleOf?.(email) ?? null
    // Admin page needs authd (platform mode), not userd. Authd re-checks the
    // actor's role on every call, so the gate's cached role is only for UI.
    if (admin && path === ADMIN_PATH) return handleAdmin(req, res, email, cfg, admin)
    if (admin && (path === GITHUB_PATH || path.startsWith(`${GITHUB_PATH}/`))) {
      try {
        return await handleGithub(req, res, email, cfg, admin, router, path)
      } catch (err) {
        console.error(`access-gate: github-app: ${err.message}`)
        return statusPage(req, res, 'failed')
      }
    }
    if (ours && !multi) return notFound(res)
    if (ours && (path === '/m' || path === '/m/')) {
      if (req.method !== 'GET') return notFound(res)
      return manageIndex(req, res, role)
    }
    if (multi && req.method === 'GET' && path === '/m/conversations') {
      let list
      let spaces
      try {
        list = await router.conversations(email)
        spaces = await router.workspaces(email)
      } catch (err) {
        console.error(`access-gate: userd: ${err.message}`)
        return statusPage(req, res, 'failed')
      }
      if (list.state !== 'ready') return statusPage(req, res, list.state)
      const workspaces = spaces.state === 'ready' ? spaces.workspaces : []
      return conversationsPage(req, res, list.conversations, workspaces)
    }
    if (multi && (path === '/m/workspaces' || path === '/m/workspaces/icon')) {
      return handleWorkspaces(req, res, email, router)
    }
    if (multi && path === '/m/specialists') {
      return handleSpecialists(req, res, email, router)
    }
    if (multi && path === CATALOG_PATH) return handleCatalog(req, res, email, router, catalog, cfg.tailnetUser?.roleOf?.(email) === 'admin')
    if (ours) return notFound(res)
    let to
    try {
      to = await target(email)
    } catch (err) {
      console.error(`access-gate: userd: ${err.message}`)
      return statusPage(req, res, 'failed')
    }
    if (to.state !== 'ready') return statusPage(req, res, to.state)
    let headers
    try {
      headers = forwardHeaders(req, email, to.secret, entrance)
    } catch (err) {
      console.error(`access-gate: cannot mint DSH login cookie: ${err.message}`)
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      return res.end('Unauthorized\n')
    }
    const upstream = http.request({
      host: to.host,
      port: cfg.upstreamPort,
      method: req.method,
      path: req.url,
      headers,
    }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers)
      up.pipe(res)
    })
    upstream.on('error', () => {
      if (multi) router.forget(email)
      if (!res.headersSent) return statusPage(req, res, 'upstream_unavailable')
      res.end()
    })
    req.pipe(upstream)
  }

  const onUpgrade = async (req, socket, head) => {
    const entrance = entranceOf(req)
    let email, to
    try {
      email = await authenticate(req, cfg, entrance)
      if (!email.startsWith('deny:')) to = await target(email)
    } catch {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
      return
    }
    if (email === 'deny:no-session') {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      return
    }
    if (email.startsWith('deny:')) {
      console.log(`access-gate: denied upgrade ${email}`)
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }
    if (to.state !== 'ready') {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 2\r\nConnection: close\r\n\r\n')
      return
    }
    let headers
    try {
      headers = forwardHeaders(req, email, to.secret, entrance)
    } catch (err) {
      console.error(`access-gate: cannot mint DSH login cookie: ${err.message}`)
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      return
    }
    // While a socket is open the person is active, even with no HTTP requests.
    const beat = multi ? setInterval(() => router.activity(to.id), 60000) : undefined
    const upstream = net.connect(cfg.upstreamPort, to.host, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`]
      for (const [name, value] of Object.entries(headers)) {
        for (const v of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${v}`)
      }
      upstream.write(lines.join('\r\n') + '\r\n\r\n')
      if (head?.length) upstream.write(head)
      upstream.pipe(socket)
      socket.pipe(upstream)
    })
    const close = () => { clearInterval(beat); socket.destroy(); upstream.destroy() }
    upstream.on('error', () => { if (multi) router.forget(email); close() })
    upstream.on('close', close)
    socket.on('error', close)
    socket.on('close', close)
  }

  for (const s of [server, tailnetServer].filter(Boolean)) {
    s.on('request', onRequest)
    s.on('upgrade', onUpgrade)
  }
  const where = multi ? `per-person DSH via userd ${cfg.userdUrl}` : `upstream ${cfg.upstreamHost}:${cfg.upstreamPort}`
  server.listen(cfg.listenPort, () => {
    console.log(`access-gate: listening on :${cfg.listenPort}, public entrance (Google sign-in via authd), ${where}`)
  })
  tailnetServer.listen(cfg.tailnetPort, () => console.log(`access-gate: tailnet entrance on :${cfg.tailnetPort}, logins via authd`))
  server.tailnet = tailnetServer
  server.on('close', () => tailnetServer.close())
  return server
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) start()
