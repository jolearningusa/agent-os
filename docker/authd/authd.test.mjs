// authd tests against a real, throwaway Postgres cluster (initdb + pg_ctl,
// Unix socket only). Spec: docs/dsh_specs/dsh-login.md.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { cleanName, cli, hashToken, migrate, newUserId, normDomain, normEmail, server, SESSION_DAYS, store, userdIds } from './authd.mjs'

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
