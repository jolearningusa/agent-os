// authd: users, identities and sessions for Agent OS login.
// Spec: docs/dsh_specs/dsh-login.md. Slice G2: Google sign-in, the browser
// routes the gate proxies on the public entrance, and logout. G1's user
// database, Tailscale identity lookup, session lookup and admin CLI remain.
//
// Only authd connects to the agentos_auth database. Logs carry user ids,
// routes, status and timings, never emails, logins, tokens or hashes.
//
//   node authd.mjs                 serve on AUTHD_PORT (default 8090)
//   node authd.mjs invite <email>  add an invited user
//   node authd.mjs disable <email> disable a user and revoke their sessions
//   node authd.mjs enable <email>  re-enable a disabled user
//   node authd.mjs list            list users (admin output includes emails)
//   node authd.mjs domains         list allowed domains
//   node authd.mjs allow-domain <domain> / disallow-domain <domain>
import { createHash, createHmac, createPublicKey, createVerify, randomBytes, timingSafeEqual } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import http from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

export const SESSION_DAYS = 14
export const SLIDE_AFTER_MS = 60 * 60 * 1000
export const OAUTH_MS = 10 * 60 * 1000
export const SESSION_COOKIE = '__Host-agentos_session'
export const OAUTH_COOKIE = 'agentos_oauth'
const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'
const MIGRATION_LOCK = 4_242_001

// Google endpoints. Tests override them through the config to reach a fake
// Google with a local JWKS and token endpoint.
const GOOGLE = {
  auth: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  jwks: 'https://www.googleapis.com/oauth2/v3/certs',
}
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com']
const SKEW_SECONDS = 60

const list = (text) => String(text ?? '').split(/[\s,]+/).map((v) => v.trim().toLowerCase()).filter(Boolean)

export function normEmail(value) {
  const email = String(value ?? '').trim().toLowerCase()
  if (email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(email)) return null
  return email
}

export function normDomain(value) {
  const domain = String(value ?? '').trim().toLowerCase().replace(/^@/, '')
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain) ? domain : null
}

/** A display name as Tailscale or Google sends it: printable, at most 100 characters. */
export function cleanName(value) {
  const name = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 100)
  return name || null
}

/** u + 12 base32 characters, the same shape userd uses. */
export function newUserId(bytes = randomBytes(12)) {
  let id = 'u'
  for (let i = 0; i < 12; i++) id += ID_ALPHABET[bytes[i] % 32]
  return id
}

export function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''))
  const y = Buffer.from(String(b ?? ''))
  return x.length === y.length && timingSafeEqual(x, y)
}

export const hashToken = (token) => createHash('sha256').update(String(token)).digest()

const b64url = (buf) => Buffer.from(buf).toString('base64url')

/** PKCE S256 pair: a random verifier and its base64url(SHA-256) challenge. */
export function pkcePair(bytes = randomBytes(32)) {
  const verifier = b64url(bytes)
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) }
}

/** HMAC-signed, base64url JSON payload for the short-lived OAuth state cookie. */
export function signState(payload, secret) {
  const body = b64url(Buffer.from(JSON.stringify(payload)))
  const sig = b64url(createHmac('sha256', secret).update(body).digest())
  return `${body}.${sig}`
}

/** Verify a signed state cookie; null on a bad signature, shape or expiry. */
export function verifyState(signed, secret, now = Date.now()) {
  if (typeof signed !== 'string') return null
  const at = signed.lastIndexOf('.')
  if (at < 1) return null
  const body = signed.slice(0, at)
  const sig = signed.slice(at + 1)
  const expected = b64url(createHmac('sha256', secret).update(body).digest())
  if (!safeEqual(sig, expected)) return null
  let payload
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  } catch { return null }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  if (typeof payload.exp !== 'number' || payload.exp <= now) return null
  for (const key of ['state', 'nonce', 'verifier']) {
    if (typeof payload[key] !== 'string' || !payload[key]) return null
  }
  if (typeof payload.return_to !== 'string') return null
  return payload
}

/** A same-origin path for the post-login redirect; null when unsafe, '/' when empty. */
export function safeReturnTo(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) return '/'
  if (!text.startsWith('/') || text.startsWith('//') || /[\\\r\n\u0000-\u001f\u007f]/.test(text)) return null
  return text
}

/** Verify a Google ID token against a key set; returns the profile or null.
 *  A missing `kid` is reported as 'deny:unknown-kid' so the caller can refetch
 *  Google's JWKS once and retry. */
export function verifyIdToken(idToken, { clientId, keys, nonce, nowSeconds = Math.floor(Date.now() / 1000) }) {
  if (typeof idToken !== 'string') return null
  const parts = idToken.split('.')
  if (parts.length !== 3) return null
  let header, claims
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  } catch { return null }
  if (header.alg !== 'RS256') return null
  const jwk = keys.find((k) => k && k.kid === header.kid)
  if (!jwk) return 'deny:unknown-kid'
  const verifier = createVerify('RSA-SHA256')
  verifier.update(`${parts[0]}.${parts[1]}`)
  try {
    if (!verifier.verify(createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url'))) return null
  } catch { return null }
  if (!GOOGLE_ISSUERS.includes(claims.iss)) return null
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  if (!auds.includes(clientId)) return null
  if (typeof claims.exp !== 'number' || claims.exp <= nowSeconds - SKEW_SECONDS) return null
  if (typeof claims.iat !== 'number' || claims.iat > nowSeconds + SKEW_SECONDS) return null
  if (claims.nonce !== nonce) return null
  if (claims.email_verified !== true) return null
  const email = normEmail(claims.email)
  const sub = typeof claims.sub === 'string' ? claims.sub : ''
  if (!email || !sub) return null
  return { sub, email, name: cleanName(claims.name) }
}

/** Google's JWKS, cached for 10 minutes; `force` refetches once on unknown kid. */
export function jwksClient(fetchImpl = fetch, url = GOOGLE.jwks) {
  let keys = []
  let fetchedAt = 0
  return {
    async get(force = false) {
      if (!force && keys.length && Date.now() - fetchedAt < 10 * 60 * 1000) return keys
      if (force && Date.now() - fetchedAt < 30 * 1000) return keys
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(5000) })
      if (!res.ok) throw new Error(`jwks ${res.status}`)
      const body = await res.json()
      if (!Array.isArray(body.keys) || !body.keys.length) throw new Error('jwks: no keys')
      keys = body.keys
      fetchedAt = Date.now()
      return keys
    },
  }
}

/** Exchange an authorization code for an ID token at Google's token endpoint. */
export async function exchangeCode(fetchImpl, cfg, code, verifier) {
  const body = new URLSearchParams({
    code,
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    redirect_uri: `${cfg.publicUrl}/__auth/google/callback`,
    grant_type: 'authorization_code',
    code_verifier: verifier,
  })
  const res = await fetchImpl(cfg.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(10000),
  })
  if (!res.ok) throw Object.assign(new Error(`token ${res.status}`), { status: 502 })
  const json = await res.json()
  if (typeof json.id_token !== 'string') throw Object.assign(new Error('no id_token'), { status: 502 })
  return json.id_token
}

export function config(env = process.env) {
  const need = (name) => {
    const value = env[name]
    if (!value) throw new Error(`authd: ${name} is required`)
    return value
  }
  let password = env.PGPASSWORD ?? ''
  if (!password && env.PGPASSWORD_FILE) password = readFileSync(env.PGPASSWORD_FILE, 'utf8').trim()
  return {
    port: Number(env.AUTHD_PORT ?? 8090),
    token: need('AUTHD_TOKEN'),
    db: {
      host: env.PGHOST ?? 'postgres',
      port: Number(env.PGPORT ?? 5432),
      database: env.PGDATABASE ?? 'agentos_auth',
      user: env.PGUSER ?? 'authd',
      password,
      max: 5,
    },
    // Seeds, applied on every start (idempotent; never removes anything).
    allowedDomains: list(env.AUTH_ALLOWED_DOMAINS).map(normDomain).filter(Boolean),
    inviteEmails: list(env.AUTH_INVITE_EMAILS).map(normEmail).filter(Boolean),
    adminEmails: list(env.AUTH_ADMIN_EMAILS).map(normEmail).filter(Boolean),
    userdUrl: env.USERD_URL ?? '',
    userdToken: env.USERD_URL ? need('USERD_TOKEN') : '',
    // Google sign-in (G2). Browser routes return 503 when these are missing;
    // tailnet-only deployments (G1 staging) do not need them.
    google: {
      clientId: env.GOOGLE_CLIENT_ID ?? '',
      clientSecret: env.GOOGLE_CLIENT_SECRET ?? '',
      publicUrl: env.AUTH_PUBLIC_URL ?? '',
      stateSecret: env.AUTH_STATE_SECRET ?? '',
      authUrl: env.GOOGLE_AUTH_URL ?? GOOGLE.auth,
      tokenUrl: env.GOOGLE_TOKEN_URL ?? GOOGLE.token,
      jwksUrl: env.GOOGLE_JWKS_URL ?? GOOGLE.jwks,
    },
  }
}

// ---- schema ----------------------------------------------------------------

/** Apply schema/NNN.sql files not yet recorded, each in its own transaction. */
export async function migrate(pool, dir = join(here, 'schema')) {
  const client = await pool.connect()
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK])
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())')
    const done = new Set((await client.query('SELECT version FROM schema_migrations')).rows.map((r) => r.version))
    const files = readdirSync(dir).filter((f) => /^\d{3}\.sql$/.test(f)).sort()
    const applied = []
    for (const file of files) {
      const version = Number(file.slice(0, 3))
      if (done.has(version)) continue
      await client.query('BEGIN')
      try {
        await client.query(readFileSync(join(dir, file), 'utf8'))
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [version])
        await client.query('COMMIT')
      } catch (err) {
        await client.query('ROLLBACK')
        throw err
      }
      applied.push(version)
    }
    return applied
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK]).catch(() => {})
    client.release()
  }
}

// ---- users -----------------------------------------------------------------

/**
 * The id userd already uses for this email, so folders and containers keep
 * their names. Null when userd is not configured or does not know the email.
 */
export function userdIds(cfg, fetchImpl = fetch) {
  return async (email) => {
    if (!cfg.userdUrl) return null
    const res = await fetchImpl(`${cfg.userdUrl}/whois`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.userdToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ email }),
    })
    if (res.status === 403 || res.status === 400) return null
    if (!res.ok) throw new Error(`userd whois ${res.status}`)
    const body = await res.json()
    return typeof body.id === 'string' && /^u[a-z2-7]{12}$/.test(body.id) ? body.id : null
  }
}

export function store(pool, { idFor = async () => null } = {}) {
  async function userByEmail(email) {
    return (await pool.query('SELECT * FROM users WHERE email = $1', [email])).rows[0] ?? null
  }

  async function domainAllowed(email) {
    const domain = email.slice(email.lastIndexOf('@') + 1)
    return (await pool.query('SELECT 1 FROM allowed_domains WHERE domain = $1', [domain])).rowCount > 0
  }

  /** Insert a user (or return the existing one) with userd's id when it has one. */
  async function createUser(email, status) {
    const existing = await userByEmail(email)
    if (existing) return existing
    const id = (await idFor(email)) ?? newUserId()
    const row = (await pool.query(
      `INSERT INTO users (id, email, status) VALUES ($1, $2, $3)
       ON CONFLICT (email) DO NOTHING RETURNING *`, [id, email, status])).rows[0]
    return row ?? userByEmail(email)
  }

  const pub = (u) => ({ user_id: u.id, email: u.email, role: u.role, display_name: u.display_name ?? null })

  return {
    userByEmail,

    /** Whether an active user may perform admin operations. */
    async isAdmin(email) {
      const user = await userByEmail(email)
      return Boolean(user && user.status === 'active' && user.role === 'admin')
    },

    async invite(email, role = 'member') {
      const user = await createUser(email, 'invited')
      if (role === 'admin' && user.role !== 'admin') {
        await pool.query("UPDATE users SET role = 'admin' WHERE id = $1", [user.id])
        user.role = 'admin'
      }
      return user
    },

    async setStatus(email, status) {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const row = (await client.query('UPDATE users SET status = $2 WHERE email = $1 RETURNING *', [email, status])).rows[0]
        if (row && status === 'disabled') {
          await client.query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [row.id])
        }
        await client.query('COMMIT')
        return row ?? null
      } catch (err) {
        await client.query('ROLLBACK')
        throw err
      } finally {
        client.release()
      }
    },

    async users() {
      return (await pool.query('SELECT id, email, role, status, created_at, last_login_at FROM users ORDER BY email')).rows
    },

    async domains() {
      return (await pool.query('SELECT domain FROM allowed_domains ORDER BY domain')).rows.map((r) => r.domain)
    },

    async allowDomain(domain) {
      await pool.query('INSERT INTO allowed_domains (domain) VALUES ($1) ON CONFLICT DO NOTHING', [domain])
    },

    async disallowDomain(domain) {
      await pool.query('DELETE FROM allowed_domains WHERE domain = $1', [domain])
    },

    /**
     * The user `tailscale serve` vouches for, or null. A login is accepted
     * when it is already linked, when it equals an invited or active user's
     * email, or when its domain is allowed (a new active user).
     */
    async tailscaleUser(rawLogin, rawName) {
      const login = normEmail(rawLogin)
      const name = cleanName(rawName)
      if (!login) return null
      let user = (await pool.query(
        `SELECT u.* FROM identities i JOIN users u ON u.id = i.user_id
         WHERE i.provider = 'tailscale' AND i.subject = $1`, [login])).rows[0]
      if (!user) {
        user = await userByEmail(login)
        if (!user && await domainAllowed(login)) user = await createUser(login, 'active')
        if (!user || user.status === 'disabled') return null
        await pool.query(
          `INSERT INTO identities (provider, subject, user_id, email_at_link)
           VALUES ('tailscale', $1, $2, $1) ON CONFLICT DO NOTHING`, [login, user.id])
      }
      if (user.status === 'disabled') return null
      await pool.query(
        `UPDATE users SET status = 'active', last_login_at = now()
         WHERE id = $1 AND (status = 'invited' OR last_login_at IS NULL OR last_login_at < now() - interval '1 hour')`, [user.id])
      if (name && name !== user.display_name) {
        await pool.query('UPDATE users SET display_name = $2 WHERE id = $1', [user.id, name])
        user.display_name = name
      }
      return pub(user)
    },

    /**
     * The user a verified Google profile maps to, or null when the email is
     * neither already known nor in an allowed domain. A new `sub` is linked
     * to the user with the same email; a new allowed-domain email becomes an
     * active user (reusing userd's id when it has one). Nothing is written
     * on refusal (AC-4).
     */
    async googleUser(profile) {
      const email = normEmail(profile?.email)
      const sub = typeof profile?.sub === 'string' ? profile.sub : ''
      if (!email || !sub) return null
      const name = cleanName(profile.name)
      let user = (await pool.query(
        `SELECT u.* FROM identities i JOIN users u ON u.id = i.user_id
         WHERE i.provider = 'google' AND i.subject = $1`, [sub])).rows[0]
      if (!user) {
        user = await userByEmail(email)
        if (!user) {
          if (!await domainAllowed(email)) return null
          user = await createUser(email, 'active')
        }
        if (user.status === 'disabled') return null
        await pool.query(
          `INSERT INTO identities (provider, subject, user_id, email_at_link)
           VALUES ('google', $1, $2, $3) ON CONFLICT DO NOTHING`, [sub, user.id, email])
      }
      if (user.status === 'disabled') return null
      await pool.query(
        `UPDATE users SET status = 'active', last_login_at = now()
         WHERE id = $1 AND (status = 'invited' OR last_login_at IS NULL OR last_login_at < now() - interval '1 hour')`, [user.id])
      if (name && name !== user.display_name) {
        await pool.query('UPDATE users SET display_name = $2 WHERE id = $1', [user.id, name])
        user.display_name = name
      }
      return pub(user)
    },

    /** A new session for a user; returns the cookie value (stored only hashed). */
    async createSession(userId, entrance = 'public', now = new Date()) {
      const token = randomBytes(32).toString('base64url')
      const expires = new Date(now.getTime() + SESSION_DAYS * 86400_000)
      await pool.query(
        `INSERT INTO sessions (token_hash, user_id, entrance, created_at, last_seen_at, expires_at)
         VALUES ($1, $2, $3, $4, $4, $5)`, [hashToken(token), userId, entrance, now, expires])
      return token
    },

    /** The session's user, or null; slides the expiry at most once an hour. */
    async resolveSession(tokenHash, now = new Date()) {
      if (!Buffer.isBuffer(tokenHash) || tokenHash.length !== 32) return null
      const row = (await pool.query(
        `SELECT s.last_seen_at, u.* FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > $2 AND u.status = 'active'`,
        [tokenHash, now])).rows[0]
      if (!row) return null
      if (now - row.last_seen_at >= SLIDE_AFTER_MS) {
        await pool.query('UPDATE sessions SET last_seen_at = $2, expires_at = $3 WHERE token_hash = $1',
          [tokenHash, now, new Date(now.getTime() + SESSION_DAYS * 86400_000)])
      }
      return pub(row)
    },

    async revokeSession(tokenHash) {
      await pool.query('UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL', [tokenHash])
    },

    /** Start-up seeds from the environment. Adds, never removes. */
    async seed({ allowedDomains = [], inviteEmails = [], adminEmails = [] }) {
      for (const d of allowedDomains) await this.allowDomain(d)
      for (const e of inviteEmails) await this.invite(e)
      for (const e of adminEmails) await this.invite(e, 'admin')
    },
  }
}

// ---- HTTP --------------------------------------------------------------------

const send = (res, status, body) => {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(text)
}

async function readJson(req, limit = 4096) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw Object.assign(new Error('too large'), { status: 413 })
    chunks.push(chunk)
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch { /* fall through */ }
  throw Object.assign(new Error('bad json'), { status: 400 })
}

function cookieValue(header, name) {
  for (const part of String(header ?? '').split(';')) {
    const at = part.indexOf('=')
    if (at < 0) continue
    if (part.slice(0, at).trim() === name) return part.slice(at + 1).trim()
  }
  return null
}

const html = (res, code, body, headers = {}) => {
  res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers })
  res.end(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent Cloud</title><style>body{font:16px system-ui,sans-serif;display:grid;place-items:center;min-height:80vh;margin:0;color:#222;background:#fafafa}main{max-width:26rem;text-align:center;padding:2rem}a.button{display:inline-block;margin-top:1.5rem;padding:.7rem 1.2rem;background:#1a73e8;color:#fff;border-radius:6px;text-decoration:none}</style></head>
<body><main>${body}</main></body></html>\n`)
  return code
}

const redirect = (res, location, headers = {}) => {
  res.writeHead(302, { location, 'cache-control': 'no-store', ...headers })
  res.end()
  return 302
}

/** Browser sign-in routes (the gate forwards /__auth/* to us, unauthenticated).
 *  `deps` carries a fake Google for tests: fetchImpl, jwks and now. */
async function browserRoute(req, res, path, cfg, users, deps) {
  const google = cfg.google ?? {}
  const configured = Boolean(google.clientId && google.clientSecret && google.publicUrl && google.stateSecret)
  if (!configured) return html(res, 503, '<h1>Sign-in unavailable</h1><p>The login service is not configured.</p>')
  const url = new URL(req.url, 'http://localhost')
  const fetchImpl = deps.fetchImpl ?? fetch
  const jwks = deps.jwks ?? jwksClient(fetchImpl, google.jwksUrl)
  const now = deps.now ?? Date.now

  try {
    if (req.method === 'GET' && path === '/__auth/login') {
      const back = safeReturnTo(url.searchParams.get('return_to')) ?? '/'
      const start = `/__auth/google/start?return_to=${encodeURIComponent(back)}`
      return html(res, 200, `<h1>Agent Cloud</h1><p>Sign in to your workspace.</p><a class="button" href="${start}">Sign in with Google</a>`)
    }

    if (req.method === 'GET' && path === '/__auth/google/start') {
      const back = safeReturnTo(url.searchParams.get('return_to'))
      if (back === null) return html(res, 400, '<h1>Invalid return address</h1><p>Try signing in again.</p>')
      const state = randomBytes(24).toString('base64url')
      const nonce = randomBytes(24).toString('base64url')
      const { verifier, challenge } = pkcePair()
      const signed = signState({ state, nonce, verifier, return_to: back, exp: now() + OAUTH_MS }, google.stateSecret)
      const params = new URLSearchParams({
        client_id: google.clientId,
        redirect_uri: `${google.publicUrl}/__auth/google/callback`,
        response_type: 'code',
        scope: 'openid email profile',
        state,
        nonce,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        prompt: 'select_account',
      })
      const cookie = `${OAUTH_COOKIE}=${signed}; Path=/__auth/; Max-Age=${OAUTH_MS / 1000}; Secure; HttpOnly; SameSite=Lax`
      return redirect(res, `${google.authUrl}?${params}`, { 'set-cookie': cookie })
    }

    if (req.method === 'GET' && path === '/__auth/google/callback') {
      const payload = verifyState(cookieValue(req.headers.cookie, OAUTH_COOKIE), google.stateSecret, now())
      const given = url.searchParams.get('state') ?? ''
      if (!payload || !safeEqual(given, payload.state)) {
        return html(res, 400, '<h1>Sign-in failed</h1><p>Your sign-in session expired. Please try again.</p>')
      }
      const code = url.searchParams.get('code')
      if (!code || code.length > 4096) {
        return html(res, 400, '<h1>Sign-in failed</h1><p>Google did not return a valid code.</p>')
      }
      const idToken = await exchangeCode(fetchImpl, google, code, payload.verifier)
      let profile = verifyIdToken(idToken, { clientId: google.clientId, keys: await jwks.get(), nonce: payload.nonce })
      if (profile === 'deny:unknown-kid') {
        profile = verifyIdToken(idToken, { clientId: google.clientId, keys: await jwks.get(true), nonce: payload.nonce })
      }
      if (!profile || typeof profile !== 'object') {
        return html(res, 403, '<h1>Sign-in failed</h1><p>We could not verify your Google account.</p>')
      }
      const user = await users.googleUser(profile)
      if (!user) {
        return html(res, 403, '<h1>No access yet</h1><p>Ask an admin to invite you.</p>')
      }
      const token = await users.createSession(user.user_id, 'public')
      const back = safeReturnTo(payload.return_to) ?? '/'
      const cookie = `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${SESSION_DAYS * 86400}; Secure; HttpOnly; SameSite=Lax`
      const clear = `${OAUTH_COOKIE}=; Path=/__auth/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`
      return redirect(res, back, { 'set-cookie': [cookie, clear] })
    }

    if (req.method === 'POST' && path === '/__auth/logout') {
      const token = cookieValue(req.headers.cookie, SESSION_COOKIE)
      if (token) await users.revokeSession(hashToken(token))
      const clear = `${SESSION_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`
      return redirect(res, '/__auth/login', { 'set-cookie': clear })
    }

    return html(res, 404, '<h1>Not found</h1>')
  } catch (err) {
    if (err.status === 502) return html(res, 502, '<h1>Sign-in unavailable</h1><p>Google did not answer. Please try again.</p>')
    console.error(`authd: ${req.method} ${path} failed: ${err.code ?? err.name}`)
    return html(res, 503, '<h1>Sign-in unavailable</h1><p>Try again in a moment.</p>')
  }
}

export function server(cfg, pool, users, deps = {}) {
  return http.createServer(async (req, res) => {
    const started = Date.now()
    const path = (req.url ?? '/').split('?')[0]
    let status = 500
    const reply = (code, body) => { status = code; send(res, code, body) }
    try {
      if (path.startsWith('/__auth/')) {
        status = await browserRoute(req, res, path, cfg, users, deps)
        return
      }
      if (req.method === 'GET' && path === '/health') {
        try {
          await pool.query('SELECT 1')
          return reply(200, { ok: true })
        } catch {
          return reply(503, { ok: false })
        }
      }
      const header = req.headers.authorization ?? ''
      if (!header.startsWith('Bearer ') || !safeEqual(header.slice(7), cfg.token)) return reply(401, { error: 'unauthorized' })
      // Admin API (G5). Every call names the signed-in `actor`; authd is the
      // only holder of the user database, so it — not the gate — decides
      // whether that actor is an active admin. The gate passes the address it
      // authenticated; a forged body cannot grant access.
      if (path.startsWith('/admin/')) {
        const body = req.method === 'POST' ? await readJson(req) : {}
        const actor = normEmail(body.actor)
        if (!actor || !await users.isAdmin(actor)) return reply(403, { error: 'not_admin' })
        const replyAdmin = (value) => reply(200, value)
        if (req.method === 'POST' && path === '/admin/list') {
          return replyAdmin({ users: await users.users(), domains: await users.domains() })
        }
        if (req.method === 'POST' && path === '/admin/invite') {
          const email = normEmail(body.email)
          if (!email || !['admin', 'member'].includes(body.role ?? 'member')) return reply(400, { error: 'bad_request' })
          await users.invite(email, body.role ?? 'member')
          return replyAdmin({ ok: true })
        }
        if (req.method === 'POST' && (path === '/admin/disable' || path === '/admin/enable')) {
          const email = normEmail(body.email)
          if (!email) return reply(400, { error: 'bad_request' })
          const row = await users.setStatus(email, path === '/admin/disable' ? 'disabled' : 'active')
          return row ? replyAdmin({ ok: true }) : reply(404, { error: 'no_such_user' })
        }
        if (req.method === 'POST' && (path === '/admin/allow-domain' || path === '/admin/disallow-domain')) {
          const domain = normDomain(body.domain)
          if (!domain) return reply(400, { error: 'bad_request' })
          await (path === '/admin/allow-domain' ? users.allowDomain(domain) : users.disallowDomain(domain))
          return replyAdmin({ ok: true })
        }
        return reply(404, { error: 'not_found' })
      }
      if (req.method === 'POST' && path === '/identities/tailscale') {
        const body = await readJson(req)
        const user = await users.tailscaleUser(body.login, body.name)
        return user ? reply(200, user) : reply(403, { error: 'not_invited' })
      }
      if (req.method === 'POST' && path === '/sessions/resolve') {
        const body = await readJson(req)
        const hash = /^[0-9a-f]{64}$/.test(String(body.token_hash ?? '')) ? Buffer.from(body.token_hash, 'hex') : null
        const user = hash ? await users.resolveSession(hash) : null
        return user ? reply(200, user) : reply(404, { error: 'not_found' })
      }
      return reply(404, { error: 'not_found' })
    } catch (err) {
      if (err.status) return reply(err.status, { error: err.message })
      console.error(`authd: ${req.method} ${path} failed: ${err.code ?? err.name}`)
      return reply(503, { error: 'unavailable' })
    } finally {
      if (path !== '/health') console.log(`authd: ${req.method} ${path} ${status} ${Date.now() - started}ms`)
    }
  })
}

// ---- CLI ---------------------------------------------------------------------

export async function cli(args, users, out = console.log) {
  const [cmd, arg] = args
  const email = normEmail(arg)
  const domain = normDomain(arg)
  switch (cmd) {
    case 'invite':
      if (!email) throw new Error('usage: invite <email>')
      out(`invited ${(await users.invite(email)).id}`)
      return
    case 'disable':
    case 'enable': {
      if (!email) throw new Error(`usage: ${cmd} <email>`)
      const row = await users.setStatus(email, cmd === 'disable' ? 'disabled' : 'active')
      if (!row) throw new Error('no such user')
      out(`${row.id} ${row.status}`)
      return
    }
    case 'list':
      for (const u of await users.users()) out(`${u.id} ${u.status} ${u.role} ${u.email}`)
      return
    case 'domains':
      for (const d of await users.domains()) out(d)
      return
    case 'allow-domain':
    case 'disallow-domain':
      if (!domain) throw new Error(`usage: ${cmd} <domain>`)
      await (cmd === 'allow-domain' ? users.allowDomain(domain) : users.disallowDomain(domain))
      out(`${cmd === 'allow-domain' ? 'allowed' : 'removed'} ${domain}`)
      return
    default:
      throw new Error('commands: invite, disable, enable, list, domains, allow-domain, disallow-domain')
  }
}

async function main() {
  const cfg = config()
  const { default: pg } = await import('pg')
  const pool = new pg.Pool(cfg.db)
  pool.on('error', (err) => console.error(`authd: database: ${err.code ?? err.name}`))
  const users = store(pool, { idFor: userdIds(cfg) })
  if (process.argv.length > 2) {
    try {
      await cli(process.argv.slice(2), users)
    } catch (err) {
      console.error(err.message)
      process.exitCode = 1
    } finally {
      await pool.end()
    }
    return
  }
  // Wait for Postgres (compose also waits for its healthcheck).
  for (let attempt = 1; ; attempt++) {
    try {
      const applied = await migrate(pool)
      if (applied.length) console.log(`authd: applied schema ${applied.join(', ')}`)
      break
    } catch (err) {
      if (attempt >= 30) throw err
      console.error(`authd: database not ready (${err.code ?? err.name}), retrying`)
      await new Promise((r) => setTimeout(r, 2000))
    }
  }
  await users.seed(cfg)
  server(cfg, pool, users).listen(cfg.port, () => console.log(`authd: listening on :${cfg.port}`))
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`authd: ${err.message}`)
    process.exit(1)
  })
}
