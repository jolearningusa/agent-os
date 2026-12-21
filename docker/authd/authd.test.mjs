// authd tests against a real, throwaway Postgres cluster (initdb + pg_ctl,
// Unix socket only). Spec: docs/dsh_specs/dsh-login.md.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, createSign, generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  cleanName, cli, hashToken, migrate, newUserId, normDomain, normEmail, pkcePair,
  safeReturnTo, server, SESSION_COOKIE, SESSION_DAYS, signState, store, userdIds,
  verifyIdToken, verifyState,
} from './authd.mjs'

const here = dirname(fileURLToPath(import.meta.url))

function pgBin() {
  const onPath = spawnSync('pg_config', ['--bindir'], { encoding: 'utf8' })
  const dirs = onPath.status === 0 ? [onPath.stdout.trim()] : []
  if (existsSync('/usr/lib/postgresql')) {
    for (const v of readdirSync('/usr/lib/postgresql').sort().reverse()) dirs.push(`/usr/lib/postgresql/${v}/bin`)
  }
  return dirs.find((d) => existsSync(join(d, 'initdb')) && existsSync(join(d, 'pg_ctl')))
}

const require = createRequire(import.meta.url)
let pg
try { pg = require('pg') } catch { pg = undefined }
const bin = pgBin()
const skip = !pg ? 'pg is not installed (npm ci --prefix docker/authd)'
  : !bin ? 'Postgres binaries (initdb) not found'
    : process.getuid?.() === 0 ? 'Postgres refuses to run as root'
      : false

let dir, pool, adminPool, users, ids
const socket = () => join(dir, 'sock')

before(async () => {
  if (skip) return
  dir = mkdtempSync(join(tmpdir(), 'authd-test-'))
  execFileSync(join(bin, 'initdb'), ['-D', join(dir, 'data'), '-U', 'postgres', '--auth=trust', '-E', 'UTF8'], { stdio: 'ignore' })
  execFileSync('mkdir', ['-p', socket()])
  execFileSync(join(bin, 'pg_ctl'), ['-D', join(dir, 'data'), '-w', '-l', join(dir, 'log'), '-o', `-k ${socket()} -c listen_addresses='' -p 54329`, 'start'], { stdio: 'ignore' })
  // The same init script the postgres container runs on a new volume.
  execFileSync('sh', [join(here, '..', 'postgres', '10-authd.sh')], {
    env: { ...process.env, POSTGRES_USER: 'postgres', AUTHD_DB_PASSWORD: 'test-password', PGHOST: socket(), PGPORT: '54329', PATH: `${bin}:${process.env.PATH}` },
    stdio: 'ignore',
  })
  adminPool = new pg.Pool({ host: socket(), port: 54329, user: 'postgres', database: 'agentos_auth' })
  pool = new pg.Pool({ host: socket(), port: 54329, user: 'authd', database: 'agentos_auth' })
  assert.deepEqual(await migrate(pool), [1])
  ids = new Map()
  users = store(pool, { idFor: async (email) => ids.get(email) ?? null })
})

after(async () => {
  if (skip) return
  await pool?.end()
  await adminPool?.end()
  spawnSync(join(bin, 'pg_ctl'), ['-D', join(dir, 'data'), '-m', 'immediate', 'stop'], { stdio: 'ignore' })
  rmSync(dir, { recursive: true, force: true })
})

test('normalizers and ids', () => {
  assert.equal(normEmail(' Ann@Example.COM '), 'ann@example.com')
  assert.equal(normEmail('no-at-sign'), null)
  assert.equal(normEmail('a b@x.com'), null)
  assert.equal(normEmail('name@github'), 'name@github')
  assert.equal(normDomain('@JoLearning.com'), 'jolearning.com')
  assert.equal(normDomain('localhost'), null)
  assert.match(newUserId(), /^u[a-z2-7]{12}$/)
  assert.equal(cleanName('  '), null)
  assert.equal(cleanName('x'.repeat(300)).length, 100)
  assert.equal(cleanName('A\r\nB'), 'AB')
})

test('PKCE, signed state and same-origin return_to', () => {
  const { verifier, challenge } = pkcePair(Buffer.alloc(32, 7))
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(challenge, createHash('sha256').update(verifier).digest('base64url'))
  assert.notEqual(verifier, challenge)
  const payload = { state: 'st', nonce: 'no', verifier, return_to: '/m', exp: Date.now() + 1000 }
  const signed = signState(payload, 'secret')
  assert.deepEqual(verifyState(signed, 'secret'), payload)
  assert.equal(verifyState(signed, 'wrong'), null)
  assert.equal(verifyState(signed.slice(0, -1) + 'x', 'secret'), null)
  assert.equal(verifyState('no-dot', 'secret'), null)
  assert.equal(verifyState(signState({ ...payload, exp: Date.now() - 1 }, 'secret'), 'secret'), null)
  assert.equal(verifyState(signState({ ...payload, state: '' }, 'secret'), 'secret'), null)
  assert.equal(safeReturnTo(''), '/')
  assert.equal(safeReturnTo('/m/conversations?x=1'), '/m/conversations?x=1')
  assert.equal(safeReturnTo('https://evil.example/'), null)
  assert.equal(safeReturnTo('//evil.example/'), null)
  assert.equal(safeReturnTo('/x\r\nSet-Cookie: a=b'), null)
  assert.equal(safeReturnTo('/x\\y'), null)
})

test('verifyIdToken: signature, claims, nonce and email_verified', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }
  const now = Math.floor(Date.now() / 1000)
  const token = (claims = {}, { key = privateKey, kid = 'k1' } = {}) => {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid })).toString('base64url')
    const body = Buffer.from(JSON.stringify({
      iss: 'https://accounts.google.com', aud: 'client-42', sub: 'google-sub',
      email: 'ann@example.com', email_verified: true, nonce: 'nonce-1',
      iat: now, exp: now + 300, name: 'Ann Example', ...claims,
    })).toString('base64url')
    const sig = createSign('RSA-SHA256').update(`${header}.${body}`).sign(key).toString('base64url')
    return `${header}.${body}.${sig}`
  }
  const opts = { clientId: 'client-42', keys: [jwk], nonce: 'nonce-1', nowSeconds: now }
  assert.deepEqual(verifyIdToken(token(), opts), { sub: 'google-sub', email: 'ann@example.com', name: 'Ann Example' })
  assert.equal(verifyIdToken(token({ email_verified: false }), opts), null)
  assert.equal(verifyIdToken(token({ aud: 'other' }), opts), null)
  assert.equal(verifyIdToken(token({ iss: 'https://evil.example' }), opts), null)
  assert.equal(verifyIdToken(token({ nonce: 'other' }), opts), null)
  assert.equal(verifyIdToken(token({ exp: now - 100 }), opts), null)
  assert.equal(verifyIdToken(token({ iat: now + 100 }), opts), null)
  assert.equal(verifyIdToken(token({}, { kid: 'k2' }), opts), 'deny:unknown-kid')
  assert.equal(verifyIdToken(token(), { ...opts, keys: [] }), 'deny:unknown-kid')
  assert.equal(verifyIdToken('a.b.c', opts), null)
})

test('userdIds asks userd whois and accepts only well-formed ids', async () => {
  const calls = []
  const fake = async (url, init) => {
    calls.push({ url, auth: init.headers.authorization, body: JSON.parse(init.body) })
    const email = JSON.parse(init.body).email
    if (email === 'known@x.com') return new Response(JSON.stringify({ id: 'uabcdefghijkl' }), { status: 200 })
    if (email === 'odd@x.com') return new Response(JSON.stringify({ id: '../etc' }), { status: 200 })
    if (email === 'blocked@x.com') return new Response('{}', { status: 403 })
    return new Response(JSON.stringify({ id: null }), { status: 200 })
  }
  const idFor = userdIds({ userdUrl: 'http://userd:8070', userdToken: 'tok' }, fake)
  assert.equal(await idFor('known@x.com'), 'uabcdefghijkl')
  assert.equal(await idFor('odd@x.com'), null)
  assert.equal(await idFor('blocked@x.com'), null)
  assert.equal(await idFor('new@x.com'), null)
  assert.equal(calls[0].url, 'http://userd:8070/whois')
  assert.equal(calls[0].auth, 'Bearer tok')
  assert.equal(await userdIds({ userdUrl: '' }, fake)('known@x.com'), null)
})

test('migrate is idempotent and the authd role cannot touch other databases', { skip }, async () => {
  assert.deepEqual(await migrate(pool), [])
  const owner = (await adminPool.query("SELECT pg_get_userbyid(datdba) AS o FROM pg_database WHERE datname = 'agentos_auth'")).rows[0].o
  assert.equal(owner, 'authd')
  const rolsuper = (await adminPool.query("SELECT rolsuper FROM pg_roles WHERE rolname = 'authd'")).rows[0].rolsuper
  assert.equal(rolsuper, false)
})

test('tailscale: allowed domain creates an active user with userd\'s id', { skip }, async () => {
  await users.seed({ allowedDomains: ['jolearning.com'], inviteEmails: [], adminEmails: [] })
  ids.set('ann@jolearning.com', 'uaaaaaaaaaaaa')
  const ann = await users.tailscaleUser('Ann@JoLearning.com', ' Ann Example\u0007 ')
  assert.deepEqual(ann, { user_id: 'uaaaaaaaaaaaa', email: 'ann@jolearning.com', role: 'member', display_name: 'Ann Example' })
  const row = await users.userByEmail('ann@jolearning.com')
  assert.equal(row.status, 'active')
  assert.ok(row.last_login_at)
  // Second visit goes through the linked identity; no name keeps the stored one.
  assert.deepEqual(await users.tailscaleUser('ann@jolearning.com'), ann)
  assert.equal((await users.tailscaleUser('ann@jolearning.com', 'Ann E.')).display_name, 'Ann E.')
  const links = (await pool.query("SELECT count(*)::int AS n FROM identities WHERE provider = 'tailscale'")).rows[0].n
  assert.equal(links, 1)
})

test('tailscale: unknown, malformed and github logins are refused and write nothing', { skip }, async () => {
  const before = (await pool.query('SELECT count(*)::int AS n FROM users')).rows[0].n
  assert.equal(await users.tailscaleUser('stranger@gmail.com'), null)
  assert.equal(await users.tailscaleUser('someone@github'), null)
  assert.equal(await users.tailscaleUser(''), null)
  assert.equal(await users.tailscaleUser(undefined), null)
  assert.equal(await users.tailscaleUser('x@y.com\r\nX-Evil: 1'), null)
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM users')).rows[0].n, before)
})

test('tailscale: an invited outside email gets in and becomes active', { skip }, async () => {
  await users.invite('friend@gmail.com')
  assert.equal((await users.userByEmail('friend@gmail.com')).status, 'invited')
  const friend = await users.tailscaleUser('friend@gmail.com')
  assert.equal(friend.email, 'friend@gmail.com')
  assert.match(friend.user_id, /^u[a-z2-7]{12}$/)
  assert.equal((await users.userByEmail('friend@gmail.com')).status, 'active')
})

test('disabled users are refused and lose their sessions', { skip }, async () => {
  const ann = await users.userByEmail('ann@jolearning.com')
  const token = await users.createSession(ann.id)
  assert.equal((await users.resolveSession(hashToken(token))).user_id, ann.id)
  await users.setStatus('ann@jolearning.com', 'disabled')
  assert.equal(await users.tailscaleUser('ann@jolearning.com'), null)
  assert.equal(await users.resolveSession(hashToken(token)), null)
  await users.setStatus('ann@jolearning.com', 'active')
  // Re-enabling does not bring the revoked session back.
  assert.equal(await users.resolveSession(hashToken(token)), null)
  assert.ok(await users.tailscaleUser('ann@jolearning.com'))
})

test('sessions: stored only hashed, expire after 14 days, slide hourly, revoke', { skip }, async () => {
  const ann = await users.userByEmail('ann@jolearning.com')
  const t0 = new Date('2026-12-20T00:00:00Z')
  const token = await users.createSession(ann.id, 'public', t0)
  assert.match(token, /^[A-Za-z0-9_-]{43}$/)
  const stored = (await pool.query('SELECT token_hash FROM sessions')).rows.map((r) => r.token_hash.toString('base64url'))
  assert.equal(stored.includes(token), false)
  const h = hashToken(token)
  const day = 86400_000
  assert.ok(await users.resolveSession(h, new Date(t0.getTime() + (SESSION_DAYS - 1) * day)))
  // That use slid the expiry, so it is still valid past the original 14 days.
  assert.ok(await users.resolveSession(h, new Date(t0.getTime() + (SESSION_DAYS + 5) * day)))
  // Unused for 14 days: expired.
  assert.equal(await users.resolveSession(h, new Date(t0.getTime() + (2 * SESSION_DAYS + 6) * day)), null)
  const other = await users.createSession(ann.id)
  await users.revokeSession(hashToken(other))
  assert.equal(await users.resolveSession(hashToken(other)), null)
  assert.equal(await users.resolveSession(Buffer.alloc(5)), null)
})

test('HTTP: bearer required, tailscale lookup, session resolve, health', { skip }, async () => {
  const srv = server({ token: 'secret-token' }, pool, users)
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${srv.address().port}`
  const post = (path, body, token = 'secret-token') => fetch(base + path, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  try {
    assert.equal((await fetch(`${base}/health`)).status, 200)
    assert.equal((await post('/identities/tailscale', { login: 'ann@jolearning.com' }, 'wrong')).status, 401)
    assert.equal((await fetch(`${base}/identities/tailscale`, { method: 'POST' })).status, 401)
    const ok = await post('/identities/tailscale', { login: 'ann@jolearning.com' })
    assert.equal(ok.status, 200)
    assert.equal((await ok.json()).email, 'ann@jolearning.com')
    assert.equal((await post('/identities/tailscale', { login: 'stranger@gmail.com' })).status, 403)
    const bad = await fetch(`${base}/identities/tailscale`, { method: 'POST', headers: { authorization: 'Bearer secret-token' }, body: '[' })
    assert.equal(bad.status, 400)
    const big = await post('/identities/tailscale', { login: 'x'.repeat(5000) })
    assert.equal(big.status, 413)
    const ann = await users.userByEmail('ann@jolearning.com')
    const token = await users.createSession(ann.id)
    const res = await post('/sessions/resolve', { token_hash: hashToken(token).toString('hex') })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).user_id, ann.id)
    assert.equal((await post('/sessions/resolve', { token_hash: 'zz' })).status, 404)
    assert.equal((await post('/sessions/resolve', { token_hash: '00'.repeat(32) })).status, 404)
  } finally {
    srv.close()
  }
})

test('G5: admin HTTP API checks the actor role and manages users and domains', { skip }, async () => {
  const boss = await users.invite('boss@jolearning.com', 'admin')
  const member = await users.invite('member@jolearning.com')
  // A signed-in admin is active; the gate only sends actors it authenticated.
  await users.setStatus('boss@jolearning.com', 'active')
  await users.setStatus('member@jolearning.com', 'active')
  assert.equal(boss.role, 'admin')
  assert.equal(member.role, 'member')
  const srv = server({ token: 'secret-token' }, pool, users)
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${srv.address().port}`
  const call = (path, body, token = 'secret-token') => fetch(base + path, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  try {
    // No actor / non-admin / bad token are all refused before any write.
    assert.equal((await call('/admin/list', {})).status, 403)
    assert.equal((await call('/admin/list', { actor: 'member@jolearning.com' })).status, 403)
    assert.equal((await call('/admin/list', { actor: 'boss@jolearning.com' }, 'wrong')).status, 401)
    const listed = await call('/admin/list', { actor: 'boss@jolearning.com' })
    assert.equal(listed.status, 200)
    const data = await listed.json()
    assert.ok(Array.isArray(data.users) && data.users.some((u) => u.email === 'boss@jolearning.com'))
    assert.ok(data.domains.includes('jolearning.com'))
    // Invite with a normalizer-safe email and role.
    const invited = await call('/admin/invite', { actor: 'boss@jolearning.com', email: ' New@Example.org ', role: 'member' })
    assert.equal(invited.status, 200)
    assert.equal((await users.userByEmail('new@example.org')).role, 'member')
    assert.equal((await call('/admin/invite', { actor: 'boss@jolearning.com', email: 'x@y.com', role: 'root' })).status, 400)
    // Disable revokes sessions; enable restores status.
    assert.equal((await call('/admin/disable', { actor: 'boss@jolearning.com', email: 'new@example.org' })).status, 200)
    assert.equal((await users.userByEmail('new@example.org')).status, 'disabled')
    assert.equal((await call('/admin/enable', { actor: 'boss@jolearning.com', email: 'new@example.org' })).status, 200)
    assert.equal((await users.userByEmail('new@example.org')).status, 'active')
    assert.equal((await call('/admin/disable', { actor: 'boss@jolearning.com', email: 'ghost@x.com' })).status, 404)
    // Domains: add then remove.
    assert.equal((await call('/admin/allow-domain', { actor: 'boss@jolearning.com', domain: 'Example.net' })).status, 200)
    assert.ok((await users.domains()).includes('example.net'))
    assert.equal((await call('/admin/disallow-domain', { actor: 'boss@jolearning.com', domain: 'example.net' })).status, 200)
    assert.ok(!(await users.domains()).includes('example.net'))
    assert.equal((await call('/admin/allow-domain', { actor: 'boss@jolearning.com', domain: 'localhost' })).status, 400)
    // A non-admin cannot write anything.
    assert.equal((await call('/admin/invite', { actor: 'member@jolearning.com', email: 'z@y.com' })).status, 403)
    assert.equal((await call('/admin/disable', { actor: 'member@jolearning.com', email: 'boss@jolearning.com' })).status, 403)
    // Unknown admin route.
    assert.equal((await call('/admin/wipe', { actor: 'boss@jolearning.com' })).status, 404)
  } finally {
    srv.close()
  }
})

test('HTTP: database down answers 503 on health and lookups', { skip }, async () => {
  const dead = new pg.Pool({ host: socket(), port: 1, user: 'authd', database: 'agentos_auth', connectionTimeoutMillis: 500 })
  const srv = server({ token: 't' }, dead, store(dead))
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${srv.address().port}`
  try {
    assert.equal((await fetch(`${base}/health`)).status, 503)
    const res = await fetch(`${base}/identities/tailscale`, { method: 'POST', headers: { authorization: 'Bearer t' }, body: '{"login":"ann@jolearning.com"}' })
    assert.equal(res.status, 503)
  } finally {
    srv.close()
    await dead.end()
  }
})

test('CLI: invite, list, disable, domains', { skip }, async () => {
  const out = []
  await cli(['invite', 'New@Example.org'], users, (l) => out.push(l))
  await cli(['allow-domain', 'example.net'], users, (l) => out.push(l))
  await cli(['domains'], users, (l) => out.push(l))
  await cli(['disable', 'new@example.org'], users, (l) => out.push(l))
  await cli(['list'], users, (l) => out.push(l))
  assert.match(out[0], /^invited u[a-z2-7]{12}$/)
  assert.ok(out.includes('example.net') && out.includes('jolearning.com'))
  assert.ok(out.some((l) => /disabled member new@example\.org$/.test(l)))
  await assert.rejects(cli(['invite', 'nope'], users, () => {}), /usage/)
  await assert.rejects(cli(['disable', 'ghost@x.com'], users, () => {}), /no such user/)
  await assert.rejects(cli(['bogus'], users, () => {}), /commands/)
})

// ---- G2: Google sign-in, session cookie and logout ------------------------

function fakeGoogle() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }
  const state = { code: '', nonce: '', sub: 'google-sub-1', email: '', verified: true }
  const fetchImpl = async (url, init) => {
    if (String(url).includes('/jwks')) return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 })
    if (String(url).includes('/token')) {
      const form = new URLSearchParams(init.body)
      assert.equal(form.get('code'), state.code)
      assert.equal(form.get('code_verifier'), state.verifier)
      const now = Math.floor(Date.now() / 1000)
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1' })).toString('base64url')
      const body = Buffer.from(JSON.stringify({
        iss: 'https://accounts.google.com', aud: 'client-42', sub: state.sub,
        email: state.email, email_verified: state.verified, nonce: state.nonce,
        iat: now, exp: now + 300, name: 'Ann Example',
      })).toString('base64url')
      const sig = createSign('RSA-SHA256').update(`${header}.${body}`).sign(privateKey).toString('base64url')
      return new Response(JSON.stringify({ id_token: `${header}.${body}.${sig}` }), { status: 200 })
    }
    throw new Error(`unexpected fetch ${url}`)
  }
  return { state, fetchImpl }
}

const gcfg = {
  google: {
    clientId: 'client-42', clientSecret: 'secret', publicUrl: 'https://agent.example',
    stateSecret: 'state-secret', authUrl: 'https://accounts.example/auth',
    tokenUrl: 'https://accounts.example/token', jwksUrl: 'https://accounts.example/jwks',
  },
}

async function withServer(deps, fn) {
  const srv = server({ token: 't', ...gcfg }, pool, users, deps)
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${srv.address().port}`
  try { return await fn(base) } finally { srv.close() }
}

test('G2: login page and Google start set a signed state cookie', { skip }, async () => {
  const g = fakeGoogle()
  await withServer({ fetchImpl: g.fetchImpl }, async (base) => {
    const page = await fetch(`${base}/__auth/login?return_to=%2Fm%2Fconversations`)
    assert.equal(page.status, 200)
    assert.match(await page.text(), /Sign in with Google/)
    const start = await fetch(`${base}/__auth/google/start?return_to=%2Fm%2Fconversations`, { redirect: 'manual' })
    assert.equal(start.status, 302)
    const location = new URL(start.headers.get('location'))
    assert.equal(location.origin + location.pathname, 'https://accounts.example/auth')
    assert.equal(location.searchParams.get('client_id'), 'client-42')
    assert.equal(location.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(location.searchParams.get('prompt'), 'select_account')
    assert.equal(location.searchParams.get('redirect_uri'), 'https://agent.example/__auth/google/callback')
    const setCookie = start.headers.get('set-cookie')
    assert.match(setCookie, /agentos_oauth=/)
    assert.match(setCookie, /Path=\/__auth\//)
    assert.match(setCookie, /HttpOnly/)
    assert.match(setCookie, /Secure/)
    const signed = /agentos_oauth=([^;]+)/.exec(setCookie)[1]
    const payload = verifyState(signed, 'state-secret')
    assert.equal(payload.state, location.searchParams.get('state'))
    assert.equal(payload.nonce, location.searchParams.get('nonce'))
    assert.equal(payload.return_to, '/m/conversations')
    g.state.code = 'code-1'
    g.state.nonce = payload.nonce
    g.state.verifier = payload.verifier
  })
})

test('G2: callback creates a session, cookie is Secure, logout revokes', { skip }, async () => {
  const g = fakeGoogle()
  const email = 'g2-user@jolearning.com'
  const { verifier, challenge } = pkcePair()
  const state = 'state-xyz'
  const nonce = 'nonce-xyz'
  const signed = signState({ state, nonce, verifier, return_to: '/m', exp: Date.now() + 60000 }, 'state-secret')
  g.state.code = 'code-2'
  g.state.nonce = nonce
  g.state.verifier = verifier
  g.state.email = email
  await withServer({ fetchImpl: g.fetchImpl }, async (base) => {
    const cb = await fetch(`${base}/__auth/google/callback?code=code-2&state=${state}`, {
      headers: { cookie: `agentos_oauth=${signed}` }, redirect: 'manual',
    })
    assert.equal(cb.status, 302)
    assert.equal(cb.headers.get('location'), '/m')
    const cookies = cb.headers.getSetCookie()
    const session = cookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`))
    assert.match(session, /Path=\/; Max-Age=1209600; Secure; HttpOnly; SameSite=Lax/)
    assert.equal(session.split(';')[0].split('=')[1].length, 43)
    const token = session.split(';')[0].split('=')[1]
    // Stored only hashed; the registry id is reused and the user is active.
    const user = await users.userByEmail(email)
    assert.equal(user.status, 'active')
    assert.equal((await pool.query("SELECT user_id FROM identities WHERE provider = 'google' AND subject = 'google-sub-1'")).rows[0].user_id, user.id)
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM sessions WHERE token_hash = $1', [hashToken(token)])).rows[0].n, 1)
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM sessions WHERE encode(token_hash, \'escape\') = $1', [token])).rows[0].n, 0)
    assert.ok(await users.resolveSession(hashToken(token)))
    // Session survives a re-resolve and the gate's hash path.
    const resolve = await fetch(`${base}/sessions/resolve`, {
      method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ token_hash: hashToken(token).toString('hex') }),
    })
    assert.equal(resolve.status, 200)
    assert.equal((await resolve.json()).email, email)
    // Logout revokes and clears the cookie.
    const out = await fetch(`${base}/__auth/logout`, {
      method: 'POST', headers: { cookie: `${SESSION_COOKIE}=${token}` }, redirect: 'manual',
    })
    assert.equal(out.status, 302)
    assert.match(out.headers.get('set-cookie'), /Max-Age=0/)
    assert.equal(await users.resolveSession(hashToken(token)), null)
  })
})

test('G2: bad state, unknown email and unverified email create no session', { skip }, async () => {
  const g = fakeGoogle()
  const { verifier } = pkcePair()
  const bad = async ({ email, state = 'state-ok', given = state, verified = true, nonce = 'nonce-ok', sub = 'fresh-sub' }) => {
    g.state.code = 'code-x'
    g.state.nonce = nonce
    g.state.verifier = verifier
    g.state.email = email
    g.state.verified = verified
    g.state.sub = sub
    const signed = signState({ state, nonce, verifier, return_to: '/', exp: Date.now() + 60000 }, 'state-secret')
    return withServer({ fetchImpl: g.fetchImpl }, async (base) => {
      const res = await fetch(`${base}/__auth/google/callback?code=code-x&state=${given}`, {
        headers: { cookie: `agentos_oauth=${signed}` }, redirect: 'manual',
      })
      return res.status
    })
  }
  assert.equal(await bad({ email: 'g2-user@jolearning.com', given: 'wrong-state' }), 400)
  assert.equal(await bad({ email: 'stranger@gmail.com' }), 403)
  assert.equal(await bad({ email: 'g2-user@jolearning.com', verified: false }), 403)
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM users WHERE email = 'stranger@gmail.com'")).rows[0].n, 0)
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM identities WHERE subject = 'fresh-sub'")).rows[0].n, 0)
})

test('G2: browser routes return 503 when Google is not configured', { skip }, async () => {
  const srv = server({ token: 't' }, pool, users)
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  try {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/__auth/login`)
    assert.equal(res.status, 503)
  } finally {
    srv.close()
  }
})
