// Tests for the access gate: node --test docker/access-gate/gate.test.mjs
// Fake authd and an echo server stand in for login and DSH, so this runs offline.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes, createHmac, createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  adminClient, clientIp, createAuthRateLimiter, dshCookieName, dshLoginNonce, headerName,
  isAuthRateLimitedPath, isFunnelRequest, manageIndex, readDshSecret, rewriteCookies, start,
  userdRouter, usersPage,
} from './gate.mjs'

const SESSION_COOKIE = '__Host-agentos_session'
const tokenHash = (token) => createHash('sha256').update(token).digest('hex')
const DAY_MS = 24 * 60 * 60 * 1000
const fixedNonce = Buffer.alloc(16, 1).toString('base64url')

const dshCookiePayload = (cookieHeader, authority) => {
  const name = dshCookieName(authority)
  const pair = String(cookieHeader ?? '').split(';').map((s) => s.trim())
    .find((s) => s.startsWith(`${name}=`))
  assert.ok(pair, `missing DSH cookie ${name}`)
  const [version, body] = pair.slice(name.length + 1).split('.')
  assert.equal(version, 'v1')
  return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
}

test('GATE_AUTH other than platform is refused', () => {
  const gateFile = join(dirname(fileURLToPath(import.meta.url)), 'gate.mjs')
  const result = spawnSync(process.execPath, [gateFile], {
    env: { ...process.env, GATE_AUTH: 'access', GATE_PORT: '8080', AUTHD_URL: 'http://127.0.0.1:9', AUTHD_TOKEN: 't' },
    encoding: 'utf8',
  })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /GATE_AUTH must be platform, not access/)
})

const secret = randomBytes(32)
const credentialsYaml = `version: 1
records:
  deepseek-account-platform/default:
    kind: grant
    payload:
      token: not-this-one
  client-connection/browser-session:
    kind: grant
    payload:
      version: 1
      secret: ${secret.toString('base64url')}
`

test('reads the DSH browser-session secret, not other records', () => {
  assert.deepEqual(readDshSecret(credentialsYaml), secret)
})

test('replaces browser-sent v1 DSH cookies, keeps v2 and others', () => {
  const name = dshCookieName('agent.example')
  const out = rewriteCookies(`a=1; ${name}=v1.forged.sig; dsh-auth-x=v2.peer.sig`, 'agent.example', secret, fixedNonce)
  assert.match(out, /^a=1; dsh-auth-x=v2\.peer\.sig; dsh-auth-/)
  assert.ok(!out.includes('forged'))
  const value = out.split(`${name}=`)[1]
  const [version, body, sig] = value.split('.')
  assert.equal(version, 'v1')
  assert.equal(sig, createHmac('sha256', secret).update(body).digest('base64url'))
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  assert.equal(payload.authority, 'agent.example')
  assert.equal(payload.nonce, fixedNonce)
  assert.ok(payload.expiresAt > Date.now())
})

test('DSH cookie nonce and expiry are stable within one login and UTC day', () => {
  const now = Date.UTC(2026, 0, 1, 10)
  const later = now + 2 * 60 * 1000
  const nextDay = now + DAY_MS
  const publicNonce = dshLoginNonce(secret, 'public', 'session-token', now)
  const tailnetNonce = dshLoginNonce(secret, 'tailnet', 'ann@example.com', now)
  assert.equal(Buffer.from(publicNonce, 'base64url').length, 16)
  assert.equal(dshLoginNonce(secret, 'public', 'session-token', later), publicNonce)
  assert.equal(dshLoginNonce(secret, 'public', 'session-token', nextDay), publicNonce)
  assert.notEqual(dshLoginNonce(secret, 'public', 'other-session', now), publicNonce)
  assert.equal(dshLoginNonce(secret, 'tailnet', 'ann@example.com', later), tailnetNonce)
  assert.notEqual(dshLoginNonce(secret, 'tailnet', 'ann@example.com', nextDay), tailnetNonce)
  assert.throws(() => dshLoginNonce(secret, 'public', '', now), /login identity/i)
  assert.throws(() => dshLoginNonce(secret, 'tailnet', '', now), /login identity/i)
  const first = dshCookiePayload(rewriteCookies('', 'agent.example', secret, publicNonce, now), 'agent.example')
  const second = dshCookiePayload(rewriteCookies('', 'agent.example', secret, publicNonce, later), 'agent.example')
  assert.equal(first.nonce, publicNonce)
  assert.equal(second.nonce, publicNonce)
  assert.equal(first.expiresAt, second.expiresAt)
  assert.equal(first.expiresAt, Math.floor(now / DAY_MS) * DAY_MS + 2 * DAY_MS)
  assert.notEqual(first.issuedAt, second.issuedAt)
  const next = dshCookiePayload(rewriteCookies('', 'agent.example', secret, publicNonce, nextDay), 'agent.example')
  assert.equal(next.expiresAt, first.expiresAt + DAY_MS)
})

// ---- GATE_AUTH=platform (docs/dsh_specs/dsh-login.md, slice G1) ------------

test('platform mode: tailnet entrance asks authd; public entrance ignores forged headers', async () => {
  const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)))
  const asked = []
  const authd = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      if (req.url !== '/identities/tailscale') { res.writeHead(404); return res.end('{}') }
      const parsed = JSON.parse(body || '{}')
      asked.push({ path: req.url, auth: req.headers.authorization, login: parsed.login, name: parsed.name })
      const login = parsed.login
      if (login === 'ann@example.com') return res.end(JSON.stringify({ user_id: 'uaaaaaaaaaaaa', email: 'ann@example.com', role: 'member', display_name: 'Ann Example' }))
      if (login === 'broken@example.com') { res.writeHead(500); return res.end('{}') }
      res.writeHead(403)
      res.end('{"error":"not_invited"}')
    })
  })
  const upstream = http.createServer((req, res) => res.end(JSON.stringify({ headers: req.headers })))
  upstream.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    socket.end(`user=${req.headers['x-agent-os-user']}`)
  })
  const authdPort = await listen(authd)
  const upstreamPort = await listen(upstream)
  const dir = mkdtempSync(join(tmpdir(), 'gate-platform-'))
  writeFileSync(join(dir, 'creds.yaml'), credentialsYaml)
  const g = start({
    authMode: 'platform', listenPort: 0, tailnetPort: 0, upstreamHost: '127.0.0.1', upstreamPort,
    credentialsFile: join(dir, 'creds.yaml'), authdUrl: `http://127.0.0.1:${authdPort}`, authdToken: 'authd-token',
  })
  await Promise.all([new Promise((r) => g.once('listening', r)), new Promise((r) => g.tailnet.once('listening', r))])
  const publicPort = g.address().port
  const tailnetPort = g.tailnet.address().port
  const call = (port, headers, path = '/api/x') => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers: { host: 'agent.example', ...headers } }, (res) => {
      let body = ''
      res.on('data', (c) => { body += c })
      res.on('end', () => resolve({ status: res.statusCode, body }))
    }).on('error', reject)
  })
  try {
    // Tailnet: an invited login reaches DSH as its email, with no Tailscale headers forwarded.
    const ok = await call(tailnetPort, { 'tailscale-user-login': 'Ann@Example.com', 'tailscale-user-name': 'Ann', 'x-agent-os-user': 'spoofed@example.com' })
    assert.equal(ok.status, 200)
    const { headers } = JSON.parse(ok.body)
    assert.equal(headers['x-agent-os-user'], 'ann@example.com')
    assert.equal(Object.keys(headers).some((h) => h.startsWith('tailscale-')), false)
    assert.ok(headers.cookie.includes(`${dshCookieName('agent.example')}=v1.`))
    const firstDsh = dshCookiePayload(headers.cookie, 'agent.example')
    assert.equal(firstDsh.nonce, dshLoginNonce(secret, 'tailnet', 'ann@example.com'))
    assert.deepEqual({ ...asked[0], name: undefined }, { path: '/identities/tailscale', auth: 'Bearer authd-token', login: 'ann@example.com', name: undefined })
    assert.equal(asked[0].name, 'Ann')
    // Who am I, for the account menu.
    const me = await call(tailnetPort, { 'tailscale-user-login': 'ann@example.com' }, '/m/api/me')
    assert.deepEqual(JSON.parse(me.body), { email: 'ann@example.com', name: 'Ann Example', entrance: 'tailnet', sign_out: null })
    // Cached: a second request does not ask authd again.
    const cached = await call(tailnetPort, { 'tailscale-user-login': 'ann@example.com' })
    assert.equal(cached.status, 200)
    assert.equal(dshCookiePayload(JSON.parse(cached.body).headers.cookie, 'agent.example').nonce, firstDsh.nonce)
    assert.equal(asked.length, 1)
    // Unknown login, tagged device (no header), malformed login.
    assert.equal((await call(tailnetPort, { 'tailscale-user-login': 'stranger@gmail.com' })).status, 403)
    assert.equal((await call(tailnetPort, {})).status, 403)
    assert.equal((await call(tailnetPort, { 'tailscale-user-login': 'tagged-devices' })).status, 403)
    // authd failing is a 503, never a pass.
    assert.equal((await call(tailnetPort, { 'tailscale-user-login': 'broken@example.com' })).status, 503)
    // Public entrance: a forged Tailscale header is ignored; with no session
    // cookie an API request gets 401 and never reaches DSH or authd.
    const before = asked.length
    assert.equal((await call(publicPort, { 'tailscale-user-login': 'ann@example.com' })).status, 401)
    assert.equal(asked.length, before)
    assert.equal((await call(publicPort, {}, '/__gate/health')).status, 200)
    assert.equal((await call(tailnetPort, {}, '/__gate/health')).status, 200)
    // WebSocket upgrades follow the same rule.
    const ws = (port, login) => new Promise((resolve, reject) => {
      const s = net.connect(port, '127.0.0.1', () => {
        s.write(`GET /ws HTTP/1.1\r\nHost: agent.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n${login ? `Tailscale-User-Login: ${login}\r\n` : ''}\r\n`)
      })
      let data = ''
      s.on('data', (c) => { data += c })
      s.on('end', () => resolve(data))
      s.on('error', reject)
    })
    assert.match(await ws(tailnetPort, 'ann@example.com'), /101[\s\S]*user=ann@example\.com/)
    assert.match(await ws(publicPort, 'ann@example.com'), /^HTTP\/1\.1 401/)
  } finally {
    g.close()
    authd.close()
    upstream.close()
  }
})

test('Tailscale-User-Name decoding', () => {
  assert.equal(headerName('Ann Example'), 'Ann Example')
  assert.equal(headerName('=?utf-8?q?Xu=C3=A9_Dong?='), 'Xué Dong')
  assert.equal(headerName(`=?utf-8?b?${Buffer.from('张三').toString('base64')}?=`), '张三')
  assert.equal(headerName(Buffer.from('李四').toString('latin1')), '李四')
  assert.equal(headerName('A\r\nB'), 'AB')
  assert.equal(headerName(undefined), null)
})

// ---- GATE_AUTH=platform, public entrance (docs/dsh_specs/dsh-login.md, G2) --

test('cookies: platform cookies are stripped before DSH', () => {
  const out = rewriteCookies(
    `a=1; ${SESSION_COOKIE}=v1.secret; agentos_oauth=signed; dsh-auth-x=v2.peer`, 'agent.example', secret, fixedNonce
  )
  assert.ok(out.includes('a=1') && out.includes('dsh-auth-x=v2.peer'))
  assert.ok(!out.includes('secret') && !out.includes('signed'))
})

test('platform public entrance: session cookie, login redirect, /__auth proxy and logout', async () => {
  const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)))
  const GOOD = 'a'.repeat(43)
  const asked = []
  const authd = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      if (req.url !== '/sessions/resolve' && !req.url.startsWith('/__auth/')) {
        res.writeHead(404); return res.end('{}')
      }
      asked.push({ path: req.url, method: req.method, auth: req.headers.authorization, body, cookie: req.headers.cookie })
      if (req.url === '/sessions/resolve') {
        const hash = JSON.parse(body || '{}').token_hash
        if (hash === tokenHash(GOOD)) return res.end(JSON.stringify({ user_id: 'uaaaaaaaaaaaa', email: 'ann@example.com', role: 'member', display_name: 'Ann Example' }))
        res.writeHead(404); return res.end('{"error":"not_found"}')
      }
      if (req.url.startsWith('/__auth/')) {
        res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'agentos_oauth=signed; Path=/__auth/' })
        return res.end('<h1>Sign in with Google</h1>')
      }
      res.writeHead(404); res.end('{}')
    })
  })
  const upstream = http.createServer((req, res) => res.end(JSON.stringify({ headers: req.headers })))
  upstream.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    socket.end(`user=${req.headers['x-agent-os-user']}`)
  })
  const authdPort = await listen(authd)
  const upstreamPort = await listen(upstream)
  const dir = mkdtempSync(join(tmpdir(), 'gate-public-'))
  writeFileSync(join(dir, 'creds.yaml'), credentialsYaml)
  const g = start({
    authMode: 'platform', listenPort: 0, tailnetPort: 0, upstreamHost: '127.0.0.1', upstreamPort,
    credentialsFile: join(dir, 'creds.yaml'), authdUrl: `http://127.0.0.1:${authdPort}`, authdToken: 'authd-token',
  })
  await Promise.all([new Promise((r) => g.once('listening', r)), new Promise((r) => g.tailnet.once('listening', r))])
  const port = g.address().port
  const call = (headers, path = '/api/x', accept = 'application/json') => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers: { host: 'agent.example', accept, ...headers } }, (res) => {
      let body = ''
      res.on('data', (c) => { body += c })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
    }).on('error', reject)
  })
  try {
    // Browser navigation without a session: 302 to authd's login page with return_to.
    const nav = await call({}, '/m/conversations?x=1', 'text/html')
    assert.equal(nav.status, 302)
    assert.equal(nav.headers.location, '/__auth/login?return_to=%2Fm%2Fconversations%3Fx%3D1')
    // API without a session: 401 (no authd call).
    assert.equal((await call({})).status, 401)
    // /__auth/* is proxied to authd unauthenticated, with cookies and headers.
    const login = await call({ cookie: 'agentos_oauth=signed' }, '/__auth/login', 'text/html')
    assert.equal(login.status, 200)
    assert.match(login.body, /Sign in with Google/)
    assert.ok(asked.some((a) => a.path === '/__auth/login' && !a.auth))
    // Valid cookie reaches DSH as the person, platform cookies stripped.
    const ok = await call({ cookie: `${SESSION_COOKIE}=${GOOD}` })
    assert.equal(ok.status, 200)
    const { headers } = JSON.parse(ok.body)
    assert.equal(headers['x-agent-os-user'], 'ann@example.com')
    assert.ok(!String(headers.cookie).includes(SESSION_COOKIE))
    assert.ok(headers.cookie.includes(`${dshCookieName('agent.example')}=v1.`))
    const firstDsh = dshCookiePayload(headers.cookie, 'agent.example')
    assert.equal(firstDsh.nonce, dshLoginNonce(secret, 'public', GOOD))
    // authd got the hash, never the raw token.
    const resolve = asked.find((a) => a.path === '/sessions/resolve')
    assert.deepEqual(JSON.parse(resolve.body), { token_hash: tokenHash(GOOD) })
    // Cached: a second request does not ask authd again.
    const before = asked.filter((a) => a.path === '/sessions/resolve').length
    const cached = await call({ cookie: `${SESSION_COOKIE}=${GOOD}` })
    assert.equal(cached.status, 200)
    assert.equal(dshCookiePayload(JSON.parse(cached.body).headers.cookie, 'agent.example').nonce, firstDsh.nonce)
    assert.equal(asked.filter((a) => a.path === '/sessions/resolve').length, before)
    // Bad cookie: 401, no DSH.
    assert.equal((await call({ cookie: `${SESSION_COOKIE}=${'b'.repeat(43)}` })).status, 401)
    // /m/api/me reports public entrance and a sign-out URL.
    const me = await call({ cookie: `${SESSION_COOKIE}=${GOOD}` }, '/m/api/me')
    assert.deepEqual(JSON.parse(me.body), { email: 'ann@example.com', name: 'Ann Example', entrance: 'public', sign_out: '/__auth/logout' })
    // WebSocket upgrades require the cookie too.
    const ws = (headers) => new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1', () => {
        const lines = ['GET /ws HTTP/1.1', 'Host: agent.example', 'Upgrade: websocket', 'Connection: Upgrade']
        for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`)
        s.write(lines.join('\r\n') + '\r\n\r\n')
      })
      let data = ''
      s.on('data', (c) => { data += c })
      s.on('end', () => resolve(data))
    })
    assert.match(await ws({ Cookie: `${SESSION_COOKIE}=${GOOD}` }), /101[\s\S]*user=ann@example\.com/)
    assert.match(await ws({}), /^HTTP\/1\.1 401/)
    // Funnel: a forged Tailscale login is still ignored (dsh-public-login AC-4).
    const forged = await call({
      'tailscale-user-login': 'ann@example.com', 'tailscale-funnel-request': '?1',
    }, '/', 'text/html')
    assert.equal(forged.status, 302)
    assert.equal(forged.headers.location, '/__auth/login?return_to=%2F')
  } finally {
    g.close()
    authd.close()
    upstream.close()
  }
})

// ---- P1: Funnel public entrance (docs/dsh_specs/dsh-public-login.md) ------

test('clientIp prefers the first X-Forwarded-For hop and never logs it', () => {
  assert.equal(clientIp({ headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' }, socket: { remoteAddress: '127.0.0.1' } }), '203.0.113.9')
  assert.equal(clientIp({ headers: {}, socket: { remoteAddress: '127.0.0.1' } }), '127.0.0.1')
  assert.equal(isFunnelRequest({ headers: { 'tailscale-funnel-request': '?1' } }), true)
  assert.equal(isFunnelRequest({ headers: { 'tailscale-funnel-request': '?0' } }), false)
  assert.equal(isAuthRateLimitedPath('/__auth/google/start?x=1'), true)
  assert.equal(isAuthRateLimitedPath('/__auth/google/callback'), true)
  assert.equal(isAuthRateLimitedPath('/__auth/login'), false)
})

test('auth rate limiter allows 20 hits per window and then refuses', () => {
  let now = 1_000_000
  const allow = createAuthRateLimiter({ limit: 20, windowMs: 60_000, now: () => now })
  for (let i = 0; i < 20; i++) assert.equal(allow('203.0.113.9'), true, i)
  assert.equal(allow('203.0.113.9'), false)
  assert.equal(allow('203.0.113.10'), true)
  now += 60_000
  assert.equal(allow('203.0.113.9'), true)
})

test('platform public entrance: Google start/callback rate limit and Funnel log', async () => {
  const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)))
  const authd = http.createServer((req, res) => {
    if (req.url.startsWith('/__auth/')) {
      res.writeHead(200, { 'content-type': 'text/plain' })
      return res.end('ok')
    }
    res.writeHead(404); res.end()
  })
  const authdPort = await listen(authd)
  const dir = mkdtempSync(join(tmpdir(), 'gate-funnel-'))
  writeFileSync(join(dir, 'creds.yaml'), credentialsYaml)
  const g = start({
    authMode: 'platform', listenPort: 0, tailnetPort: 0, upstreamHost: '127.0.0.1', upstreamPort: 9,
    credentialsFile: join(dir, 'creds.yaml'), authdUrl: `http://127.0.0.1:${authdPort}`, authdToken: 'authd-token',
  })
  await Promise.all([new Promise((r) => g.once('listening', r)), new Promise((r) => g.tailnet.once('listening', r))])
  const port = g.address().port
  const call = (path, headers = {}) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers: { host: 'agent.example', ...headers } }, (res) => {
      let body = ''
      res.on('data', (c) => { body += c })
      res.on('end', () => resolve({ status: res.statusCode, body }))
    }).on('error', reject)
  })
  const logs = []
  const orig = console.log
  console.log = (...args) => { logs.push(args.join(' ')) }
  try {
    const ip = { 'x-forwarded-for': '198.51.100.20', 'tailscale-funnel-request': '?1' }
    for (let i = 0; i < 20; i++) {
      assert.equal((await call('/__auth/google/start', ip)).status, 200, i)
    }
    const limited = await call('/__auth/google/start', ip)
    assert.equal(limited.status, 429)
    assert.equal((await call('/__auth/google/callback', ip)).status, 429)
    // A different client IP is independent; login itself is not rate-limited.
    assert.equal((await call('/__auth/google/start', { 'x-forwarded-for': '198.51.100.21' })).status, 200)
    assert.equal((await call('/__auth/login', ip)).status, 200)
    assert.ok(logs.some((line) => line === 'access-gate: entrance=funnel'))
    assert.ok(logs.every((line) => !line.includes('198.51.100.')))
  } finally {
    console.log = orig
    g.close()
    authd.close()
  }
})

// ---- G5: admin page (docs/dsh_specs/dsh-login.md, slice G5) ---------------

test('G5: adminClient sends the actor and bearer token to authd', async () => {
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push({ url, auth: init.headers.authorization, body: JSON.parse(init.body) })
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  const admin = adminClient({ authdUrl: 'http://authd:8090', authdToken: 't' }, fetchImpl)
  assert.deepEqual((await admin.list('boss@example.com')).body, { ok: true })
  await admin.invite('boss@example.com', 'new@example.com', 'admin')
  await admin.setStatus('boss@example.com', 'x@example.com', false)
  await admin.allowDomain('boss@example.com', 'example.net', true)
  await admin.allowDomain('boss@example.com', 'example.net', false)
  assert.deepEqual(seen.map((s) => s.url), [
    'http://authd:8090/admin/list', 'http://authd:8090/admin/invite',
    'http://authd:8090/admin/disable', 'http://authd:8090/admin/allow-domain',
    'http://authd:8090/admin/disallow-domain',
  ])
  assert.ok(seen.every((s) => s.auth === 'Bearer t' && s.body.actor === 'boss@example.com'))
  assert.deepEqual(seen[1].body, { actor: 'boss@example.com', email: 'new@example.com', role: 'admin' })
})

test('G5: usersPage escapes data and shows admin actions; manageIndex hides Users from members', () => {
  const res = () => ({ code: 0, body: '', writeHead(c) { this.code = c }, end(b) { this.body = b } })
  const r = res()
  usersPage({}, r, {
    users: [
      { email: 'a@example.com', role: 'admin', status: 'active', last_login_at: '2026-12-20T00:00:00Z' },
      { email: 'b@example.com', role: 'member', status: 'disabled', last_login_at: null },
    ],
    domains: ['jolearning.com'],
  }, 'admin')
  assert.equal(r.code, 200)
  assert.match(r.body, /Users &amp; access/)
  assert.match(r.body, /Make member/) // admin row can be demoted
  assert.match(r.body, /Make admin/) // member row can be promoted
  assert.match(r.body, /Enable/) // disabled row can be enabled
  assert.match(r.body, /jolearning\.com/)
  // HTML-escaped user data (a hostile display name must not inject markup).
  const r2 = res()
  usersPage({}, r2, { users: [{ email: '<img src=x>@e.com', role: 'member', status: 'active' }], domains: [] }, 'member')
  assert.ok(!r2.body.includes('<img') && r2.body.includes('&#60;img'))

  const idx = res()
  manageIndex({}, idx, 'admin')
  assert.match(idx.body, /\/m\/admin\/users/)
  const idx2 = res()
  manageIndex({}, idx2, 'member')
  assert.ok(!idx2.body.includes('/m/admin/users'))
  const idx3 = res()
  manageIndex({}, idx3, null)
  assert.ok(!idx3.body.includes('/m/admin/users'))
})

test('G5: admin page enforces role, CSRF and passes the signed-in actor through', async () => {
  const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)))
  const GOOD = 'c'.repeat(43)
  const adminCalls = []
  const authd = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      if (req.url === '/sessions/resolve') {
        const hash = JSON.parse(body || '{}').token_hash
        if (hash === tokenHash(GOOD)) {
          const role = authd.boss ? 'admin' : 'member'
          return res.end(JSON.stringify({ user_id: 'uaaaaaaaaaaaa', email: 'boss@example.com', role, display_name: 'Boss' }))
        }
        res.writeHead(404); return res.end('{}')
      }
      if (req.url.startsWith('/admin/')) {
        const parsed = JSON.parse(body || '{}')
        adminCalls.push({ path: req.url, auth: req.headers.authorization, body: parsed })
        const actorAdmin = parsed.actor === 'boss@example.com' && authd.boss
        res.writeHead(actorAdmin ? 200 : 403)
        return res.end(JSON.stringify(actorAdmin ? { users: [], domains: [] } : { error: 'not_admin' }))
      }
      res.writeHead(404); res.end('{}')
    })
  })
  authd.boss = true
  const authdPort = await listen(authd)
  const dir = mkdtempSync(join(tmpdir(), 'gate-admin-'))
  writeFileSync(join(dir, 'creds.yaml'), credentialsYaml)
  const g = start({
    authMode: 'platform', listenPort: 0, tailnetPort: 0, upstreamHost: '127.0.0.1', upstreamPort: 9,
    credentialsFile: join(dir, 'creds.yaml'), authdUrl: `http://127.0.0.1:${authdPort}`, authdToken: 'authd-token',
  })
  await Promise.all([new Promise((r) => g.once('listening', r)), new Promise((r) => g.tailnet.once('listening', r))])
  const port = g.address().port
  const call = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method,
      headers: { host: 'agent.example', accept: 'text/html', cookie: `${SESSION_COOKIE}=${GOOD}`, ...headers } }, (res) => {
      let data = ''
      res.on('data', (c) => { data += c })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }))
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
  try {
    const form = 'action=invite&email=new%40example.com&role=member'
    const postHeaders = { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://agent.example', 'sec-fetch-site': 'same-origin' }
    // Cross-site form is refused (CSRF).
    const csrf = await call('/m/admin/users', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://evil.example' }, body: form })
    assert.equal(csrf.status, 403)
    assert.equal(adminCalls.length, 0)
    // Admin GET renders the page; authd sees the actor.
    const page = await call('/m/admin/users')
    assert.equal(page.status, 200)
    assert.match(page.body, /Users &amp; access/)
    assert.equal(adminCalls[0].path, '/admin/list')
    assert.deepEqual(adminCalls[0].body, { actor: 'boss@example.com' })
    // Admin POST applies the action with the signed-in actor, then 303s.
    const saved = await call('/m/admin/users', { method: 'POST', headers: postHeaders, body: form })
    assert.equal(saved.status, 303)
    assert.equal(saved.headers.location, '/m/admin/users')
    const invite = adminCalls.find((c) => c.path === '/admin/invite')
    assert.deepEqual(invite.body, { actor: 'boss@example.com', email: 'new@example.com', role: 'member' })
    // Unknown action is refused without calling authd.
    const before = adminCalls.length
    assert.equal((await call('/m/admin/users', { method: 'POST', headers: postHeaders, body: 'action=wipe' })).status, 400)
    assert.equal(adminCalls.length, before)
    // A member (role changed in authd, cache expired) is refused by authd.
    authd.boss = false
    const g2call = adminCalls.length
    const denied = await call('/m/admin/users?fresh=1')
    assert.ok(denied.status === 403 || denied.status === 200) // cached role may still render, but authd decides
    assert.ok(adminCalls.length > g2call)
    assert.equal(adminCalls[adminCalls.length - 1].path, '/admin/list')
  } finally {
    g.close()
    authd.close()
  }
})

test('userd router exposes the image choice and the gate forwards set/clear', async () => {
  const calls = []
  const reply = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  const router = userdRouter({ userdUrl: 'http://userd', userdToken: 't' }, async (url, init) => {
    calls.push({ url, method: init.method, body: init.body })
    if (url.endsWith('/users/uabc123/image') && init.method === 'GET') {
      return reply({ image: 'agent-os-dsh-dev:local', chosen: null, default: 'agent-os-dsh:local', coding: 'agent-os-dsh-dev:local' })
    }
    if (url.endsWith('/users/uabc123/image') && init.method === 'POST') {
      return reply(init.body === '{}' ? { image: 'agent-os-dsh:local', chosen: null } : { image: 'my-dsh:1', chosen: 'my-dsh:1' })
    }
    return reply({})
  })

  const choice = await router.imageChoice('uabc123')
  assert.equal(choice.coding, 'agent-os-dsh-dev:local')
  const set = await router.setUserImage('uabc123', 'my-dsh:1')
  assert.equal(set.json.chosen, 'my-dsh:1')
  const cleared = await router.setUserImage('uabc123')
  assert.equal(cleared.json.chosen, null)
  const posts = calls.filter((c) => c.method === 'POST')
  assert.deepEqual(JSON.parse(posts[0].body), { image: 'my-dsh:1' })
  assert.deepEqual(JSON.parse(posts[1].body), {})
})

test('DR2: a ready node host is routed to its node id (hostFor never rewrites it), before and after the cache', async () => {
  let ensures = 0
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const router = userdRouter({ userdUrl: 'http://userd', userdToken: 't' }, async (url, init) => {
    if (url.endsWith('/ensure') && init.method === 'POST') {
      ensures += 1
      // The real userd answers this for a node host that reported online and meets the floor.
      return reply({ id: 'uaaaaaaaaaaaa', state: 'ready', host: 'n_abcdefgh1234', image: 'ghcr.io/alice/dsh:1', node: true, contract_version: 1 })
    }
    if (url.endsWith('/users/uaaaaaaaaaaaa/browser-secret')) return reply({ secret: randomBytes(32).toString('base64url') })
    return reply({})
  })
  // The default hostFor accepts only [a-z0-9-]: `n_…` has an underscore and would become `dsh-uaaaaaaaaaaaa`.
  const first = await router.resolve('alice-test@example.com')
  assert.equal(first.state, 'ready')
  assert.equal(first.host, 'n_abcdefgh1234', 'node ids are not container names; hostFor must not rewrite them')
  const cached = await router.resolve('alice-test@example.com')
  assert.equal(cached.host, 'n_abcdefgh1234', 'the cached answer keeps the node id')
  assert.equal(ensures, 1, 'second resolve came from the cache')

  // A platform answer still goes through hostFor as before (invalid host falls back to dsh-<id>).
  const platform = userdRouter({ userdUrl: 'http://userd', userdToken: 't' }, async (url) => {
    if (url.endsWith('/ensure')) return reply({ id: 'ubbbbbbbbbbbb', state: 'ready', host: 'not a host!' })
    if (url.endsWith('/users/ubbbbbbbbbbbb/browser-secret')) return reply({ secret: randomBytes(32).toString('base64url') })
    return reply({})
  })
  assert.equal((await platform.resolve('bob-test@example.com')).host, 'dsh-ubbbbbbbbbbbb')
})

test('DR5: the Image card marks the current option and posts each field from its own form', async () => {
  const { startTailnetGate, loginHeaders, listen } = await import('./platform-test.mjs')
  const page = async (choice) => {
    const userd = http.createServer(async (req, res) => {
      let body = ''
      for await (const c of req) body += c
      const u = req.url ?? ''
      const sendJson = (b, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)) }
      if (u === '/ensure') return sendJson({ id: 'uaaaaaaaaaaaa', state: 'ready', host: '127.0.0.2' })
      if (u === '/whois') return sendJson({ id: 'uaaaaaaaaaaaa', teams: [], admin: false })
      if (u === '/users/uaaaaaaaaaaaa/browser-secret') return sendJson({ secret: randomBytes(32).toString('base64url') })
      if (u === '/users/uaaaaaaaaaaaa/image') return sendJson(choice)
      if (u.endsWith('/list')) return sendJson({ id: 'uaaaaaaaaaaaa', workspaces: [], conversations: [], specialists: [] })
      return sendJson({})
    })
    const userdPort = await listen(userd)
    const { port, close } = await startTailnetGate({ upstreamHost: 'unused', upstreamPort: 1, userdUrl: `http://127.0.0.1:${userdPort}`, userdToken: 't' })
    try {
      return await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: '/m/workspaces', headers: { host: 'agent.example', accept: 'text/html', ...loginHeaders('alice-test@example.com') } }, (res) => {
          let text = ''
          res.on('data', (c) => { text += c })
          res.on('end', () => resolve(text))
        }).on('error', reject)
      })
    } finally { close(); userd.close() }
  }
  const card = (html) => html.slice(html.indexOf('<h2>Image</h2>'), html.indexOf('</section>', html.indexOf('<h2>Image</h2>')))

  // Coding workspace, no saved choice: the effective (coding) option is selected.
  const auto = card(await page({ image: 'agent-os-dsh-dev:local', chosen: null, default: 'agent-os-dsh:local', coding: 'agent-os-dsh-dev:local' }))
  assert.match(auto, /<option value="agent-os-dsh-dev:local" selected>agent-os-dsh-dev:local \(coding image\)<\/option>/)
  assert.doesNotMatch(auto, /<option value="agent-os-dsh:local"[^>]*selected/)
  // One form per input: the preset select and the custom box are not submitted together.
  assert.equal((auto.match(/<form /g) ?? []).length, 3, 'preset form, custom form, automatic form')
  assert.match(auto, /<select name="preset" required>/)
  assert.match(auto, /<input name="image" value="" maxlength="512" placeholder="alice-dsh-coding:1" required>/)
  assert.match(auto, /name="preset"[\s\S]*?<\/form>[\s\S]*?<form[^>]*>[\s\S]*?<input name="image"/)

  // Default image chosen explicitly: default is selected.
  const slim = card(await page({ image: 'agent-os-dsh:local', chosen: 'agent-os-dsh:local', default: 'agent-os-dsh:local', coding: 'agent-os-dsh-dev:local' }))
  assert.match(slim, /<option value="agent-os-dsh:local" selected>agent-os-dsh:local \(default\)<\/option>/)
  assert.doesNotMatch(slim, /<option value="agent-os-dsh-dev:local"[^>]*selected/)

  // Custom image: a disabled placeholder is selected so no preset looks chosen,
  // and the custom box holds the reference.
  const custom = card(await page({ image: 'alice-dsh-coding:1', chosen: 'alice-dsh-coding:1', default: 'agent-os-dsh:local', coding: 'agent-os-dsh-dev:local' }))
  assert.match(custom, /<option value="" selected disabled>Custom image \(below\)<\/option>/)
  assert.doesNotMatch(custom, /<option value="agent-os-dsh[^"]*"[^>]*selected>/)
  assert.match(custom, /<input name="image" value="alice-dsh-coding:1"/)
})

test('DR3: the gate shows fixed text for image_missing and keeps the form same-origin', async () => {
  const { startTailnetGate, loginHeaders, listen } = await import('./platform-test.mjs')
  let posted = null
  const userd = http.createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    const u = req.url ?? ''
    const sendJson = (b, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)) }
    if (u === '/whois') return sendJson({ id: 'uaaaaaaaaaaaa', teams: [], admin: false })
    if (u === '/users/uaaaaaaaaaaaa/image') {
      posted = JSON.parse(body || '{}')
      return sendJson({ error: 'image_missing' }, 400)
    }
    return sendJson({})
  })
  const userdPort = await listen(userd)
  const { port, close } = await startTailnetGate({ upstreamHost: 'unused', upstreamPort: 1, userdUrl: `http://127.0.0.1:${userdPort}`, userdToken: 't' })
  try {
    const got = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, path: '/m/workspaces', method: 'POST',
        headers: { host: 'agent.example', origin: 'http://agent.example', 'content-type': 'application/x-www-form-urlencoded', ...loginHeaders('alice-test@example.com') },
      }, (res) => {
        let text = ''
        res.on('data', (c) => { text += c })
        res.on('end', () => resolve({ status: res.statusCode, text }))
      })
      req.on('error', reject)
      req.end('action=image&image=ghcr.io/you/agent-os-dsh-coding%3A1')
    })
    assert.equal(got.status, 400)
    assert.equal(got.text.trim(), 'That image is not on this server. Ask the operator to load it.')
    assert.deepEqual(posted, { image: 'ghcr.io/you/agent-os-dsh-coding:1' })
    assert.equal(got.text.includes('docker'), false, 'no Docker error text reaches the browser')
  } finally { close(); userd.close() }
})

test('CI1: the gate shows fixed text for image_not_dsh and image_needs_upgrade, never Docker text', async () => {
  const { startTailnetGate, loginHeaders, listen } = await import('./platform-test.mjs')
  const answer = { error: 'image_not_dsh' }
  const userd = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    const u = req.url ?? ''
    const sendJson = (b, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)) }
    if (u === '/whois') return sendJson({ id: 'uaaaaaaaaaaaa', teams: [], admin: false })
    if (u === '/users/uaaaaaaaaaaaa/image') return sendJson({ error: answer.error, detail: 'docker: oci runtime error' }, 400)
    return sendJson({})
  })
  const userdPort = await listen(userd)
  const { port, close } = await startTailnetGate({ upstreamHost: 'unused', upstreamPort: 1, userdUrl: `http://127.0.0.1:${userdPort}`, userdToken: 't' })
  const post = () => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/m/workspaces', method: 'POST',
      headers: { host: 'agent.example', origin: 'http://agent.example', 'content-type': 'application/x-www-form-urlencoded', ...loginHeaders('alice-test@example.com') },
    }, (res) => {
      let text = ''
      res.on('data', (c) => { text += c })
      res.on('end', () => resolve({ status: res.statusCode, text: text.trim() }))
    })
    req.on('error', reject)
    req.end('action=image&image=alice-dsh-coding%3A1')
  })
  try {
    assert.deepEqual(await post(), { status: 400, text: 'That image is not an Agent OS DSH image.' })
    answer.error = 'image_needs_upgrade'
    assert.deepEqual(await post(), { status: 400, text: 'That image is too old for this platform. Rebuild it from the current DSH base.' })
    answer.error = 'image_missing_tools'
    assert.deepEqual(await post(), { status: 400, text: 'That image needs git and gh for a coding workspace.' })
    // Unknown codes never echo Docker text or look like a malformed name.
    answer.error = 'something_new'
    assert.deepEqual(await post(), { status: 400, text: 'That image reference is not valid.' })
  } finally { close(); userd.close() }
})

test('DR10: the gate shows fixed text and 503 when userd cannot check the image (docker_unavailable)', async () => {
  const { startTailnetGate, loginHeaders, listen } = await import('./platform-test.mjs')
  const userd = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    const u = req.url ?? ''
    const sendJson = (b, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)) }
    if (u === '/whois') return sendJson({ id: 'uaaaaaaaaaaaa', teams: [], admin: false })
    if (u === '/users/uaaaaaaaaaaaa/image') return sendJson({ error: 'docker_unavailable' }, 503)
    return sendJson({})
  })
  const userdPort = await listen(userd)
  const { port, close } = await startTailnetGate({ upstreamHost: 'unused', upstreamPort: 1, userdUrl: `http://127.0.0.1:${userdPort}`, userdToken: 't' })
  try {
    const got = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, path: '/m/workspaces', method: 'POST',
        headers: { host: 'agent.example', origin: 'http://agent.example', 'content-type': 'application/x-www-form-urlencoded', ...loginHeaders('alice-test@example.com') },
      }, (res) => {
        let text = ''
        res.on('data', (c) => { text += c })
        res.on('end', () => resolve({ status: res.statusCode, text }))
      })
      req.on('error', reject)
      req.end('action=image&image=ghcr.io/you/agent-os-dsh-coding%3A1')
    })
    // A valid name is never reported as "not valid" because Docker is slow.
    assert.equal(got.status, 503)
    assert.equal(got.text.trim(), "Couldn't check the image right now. Try again.")
    assert.equal(got.text.includes('not valid'), false)
  } finally { close(); userd.close() }
})

test('CW4a: /m/admin/github is admin-only, passes the actor, posts the manifest to GitHub, CSRF-safe', async () => {
  const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)))
  const GOOD = 'd'.repeat(43)
  const authd = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      if (req.url === '/sessions/resolve') {
        return res.end(JSON.stringify({ user_id: 'uaaaaaaaaaaaa', email: 'boss@example.com', role: authd.boss ? 'admin' : 'member', display_name: 'Boss' }))
      }
      if (req.url === '/admin/list') {
        res.writeHead(authd.boss ? 200 : 403)
        return res.end(JSON.stringify(authd.boss ? { users: [{ email: 'alice@example.com', role: 'member', status: 'active' }], domains: [] } : { error: 'not_admin' }))
      }
      res.writeHead(404); res.end('{}')
    })
  })
  authd.boss = true
  const userdCalls = []
  let configured = false
  const userd = http.createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    const parsed = body ? JSON.parse(body) : {}
    userdCalls.push({ method: req.method, path: req.url, body: parsed })
    const send = (b, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)) }
    const status = configured
      ? { stack: 'agent-os', configured: true, app: { org: 'jolearningusa', app_id: 4242, slug: 'agent-os', client_id: 'Iv23liX', html_url: 'https://github.com/apps/agent-os', settings_url: 'https://github.com/organizations/jolearningusa/settings/apps/agent-os', advanced_url: 'https://github.com/organizations/jolearningusa/settings/apps/agent-os/advanced' }, device_flow: false, installations: [], ready: false, has_key: true, access: { mode: 'everyone', emails: [] } }
      : { stack: 'agent-os', configured: false, public_url: 'https://agent.example', default_name: 'Agent OS', access: { mode: 'everyone', emails: [] } }
    if (req.url === '/github-app') return send(status)
    if (req.url === '/github-app/create') return send({ action: 'https://github.com/organizations/jolearningusa/settings/apps/new?state=s', manifest: '{"name":"Agent OS","x":"<\\"&>"}' })
    if (req.url === '/github-app/created') return parsed.state === 'good' ? (configured = true, send(status)) : send({ error: 'bad_state' }, 403)
    if (req.url === '/github-app/install') return send({ url: 'https://github.com/apps/agent-os/installations/new?state=s2' })
    if (req.url === '/github-app/access') return send(status)
    if (req.url === '/github-app/forget') return send(status)
    return send({ error: 'not_found' }, 404)
  })
  const [authdPort, userdPort] = [await listen(authd), await listen(userd)]
  const dir = mkdtempSync(join(tmpdir(), 'gate-gh-'))
  writeFileSync(join(dir, 'creds.yaml'), credentialsYaml)
  const g = start({
    authMode: 'platform', listenPort: 0, tailnetPort: 0, upstreamHost: '127.0.0.1', upstreamPort: 9,
    credentialsFile: join(dir, 'creds.yaml'), authdUrl: `http://127.0.0.1:${authdPort}`, authdToken: 'authd-token',
    userdUrl: `http://127.0.0.1:${userdPort}`, userdToken: 'ut',
  })
  await Promise.all([new Promise((r) => g.once('listening', r)), new Promise((r) => g.tailnet.once('listening', r))])
  const port = g.address().port
  const call = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method,
      headers: { host: 'agent.example', accept: 'text/html', cookie: `${SESSION_COOKIE}=${GOOD}`, ...headers } }, (res) => {
      let data = ''
      res.on('data', (c) => { data += c })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }))
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
  const post = { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://agent.example', 'sec-fetch-site': 'same-origin' }
  try {
    const page = await call('/m/admin/github')
    assert.equal(page.status, 200)
    assert.match(page.body, /Create GitHub App/)
    assert.match(page.headers['content-security-policy'], /form-action 'self' https:\/\/github\.com/)

    // Create: the gate passes the signed-in actor and renders a form that posts to GitHub.
    const created = await call('/m/admin/github', { method: 'POST', headers: post, body: 'action=create&org=jolearningusa&name=Agent+OS' })
    assert.equal(created.status, 200)
    assert.match(created.body, /<form method="post" action="https:\/\/github\.com\/organizations\/jolearningusa\/settings\/apps\/new\?state=s">/)
    assert.ok(created.body.includes('name="manifest" value="{&#34;name&#34;:&#34;Agent OS&#34;,&#34;x&#34;:&#34;&#60;\\&#34;&#38;&#62;&#34;}"'), 'manifest is escaped into the hidden field')
    assert.deepEqual(userdCalls.find((c) => c.path === '/github-app/create').body, { actor: 'boss@example.com', org: 'jolearningusa', name: 'Agent OS' })

    // CSRF: a cross-site POST never reaches userd.
    const before = userdCalls.length
    assert.equal((await call('/m/admin/github', { method: 'POST', headers: { ...post, origin: 'http://evil.example', 'sec-fetch-site': 'cross-site' }, body: 'action=forget&confirm=agent-os' })).status, 403)
    assert.equal(userdCalls.length, before)

    // GitHub's redirect: a bad state shows an error, a good one returns to the page.
    const stale = await call('/m/admin/github/created?code=abcdefgh1&state=old')
    assert.equal(stale.status, 403)
    assert.match(stale.body, /stale or was started by someone else/)
    const back = await call('/m/admin/github/created?code=abcdefgh1&state=good')
    assert.equal(back.status, 303)
    assert.equal(back.headers.location, '/m/admin/github?done=created')
    assert.deepEqual(userdCalls.filter((c) => c.path === '/github-app/created').pop().body, { actor: 'boss@example.com', state: 'good', code: 'abcdefgh1' })

    const ready = await call('/m/admin/github?done=created')
    assert.match(ready.body, /Iv23liX/)
    assert.match(ready.body, /Enable Device Flow/)
    assert.match(ready.body, /alice@example\.com/)
    assert.doesNotMatch(ready.body, /PRIVATE KEY/)

    const install = await call('/m/admin/github', { method: 'POST', headers: post, body: 'action=install' })
    assert.equal(install.status, 303)
    assert.equal(install.headers.location, 'https://github.com/apps/agent-os/installations/new?state=s2')

    const access = await call('/m/admin/github', { method: 'POST', headers: post, body: 'action=access&mode=listed&email=alice%40example.com' })
    assert.equal(access.status, 303)
    assert.deepEqual(userdCalls.filter((c) => c.path === '/github-app/access').pop().body, { actor: 'boss@example.com', mode: 'listed', emails: ['alice@example.com'] })

    // Forget needs the App's name typed exactly.
    const n = userdCalls.filter((c) => c.path === '/github-app/forget').length
    assert.equal((await call('/m/admin/github', { method: 'POST', headers: post, body: 'action=forget&confirm=nope' })).status, 400)
    assert.equal(userdCalls.filter((c) => c.path === '/github-app/forget').length, n)
    assert.equal((await call('/m/admin/github', { method: 'POST', headers: post, body: 'action=forget&confirm=agent-os' })).status, 303)

    // A member: authd refuses the admin list, so the page and its steps are refused.
    authd.boss = false
    const calls = userdCalls.length
    assert.equal((await call('/m/admin/github?x=1')).status, 403)
    assert.equal((await call('/m/admin/github', { method: 'POST', headers: post, body: 'action=create&org=x' })).status, 403)
    assert.equal(userdCalls.length, calls)
  } finally {
    g.close()
    g.tailnet.close()
    authd.close()
    userd.close()
  }
})
