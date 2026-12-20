// authd: users, identities and sessions for Agent OS login.
// Spec: docs/dsh_specs/dsh-login.md. Slice G1: the user database, the
// Tailscale identity lookup the gate's tailnet entrance uses, session lookup,
// and an admin CLI. Google sign-in comes in G2.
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
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import http from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

export const SESSION_DAYS = 14
export const SLIDE_AFTER_MS = 60 * 60 * 1000
const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'
const MIGRATION_LOCK = 4_242_001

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

export function server(cfg, pool, users) {
  return http.createServer(async (req, res) => {
    const started = Date.now()
    const path = (req.url ?? '/').split('?')[0]
    let status = 500
    const reply = (code, body) => { status = code; send(res, code, body) }
    try {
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
