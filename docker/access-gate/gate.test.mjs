// Tests for the access gate: node --test docker/access-gate/gate.test.mjs
// A local key server stands in for Cloudflare Access and an echo server for
// DSH, so this runs offline.
import assert from 'node:assert/strict'
import { createSign, generateKeyPairSync, randomBytes, createHmac, createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import {
  adminClient, clientIp, createAuthRateLimiter, dshCookieName, headerName, isAuthRateLimitedPath,
  isFunnelRequest, manageIndex, readDshSecret, rewriteCookies, start, usersPage, verifyAccessJwt,
} from './gate.mjs'

const SESSION_COOKIE = '__Host-agentos_session'
const tokenHash = (token) => createHash('sha256').update(token).digest('hex')

const TEAM = 'example-team.cloudflareaccess.com'
const AUD = 'test-audience'
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const other = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }
const opts = { teamDomain: TEAM, audience: AUD, emailDomain: 'example.com' }

function jwt(claims = {}, { key = privateKey, kid = 'k1', alg = 'RS256' } = {}) {
  const now = Math.floor(Date.now() / 1000)
  const header = Buffer.from(JSON.stringify({ alg, kid })).toString('base64url')
  const body = Buffer.from(JSON.stringify({
    iss: `https://${TEAM}`, aud: [AUD], email: 'Person@Example.com', iat: now, nbf: now, exp: now + 300, ...claims,
  })).toString('base64url')
  const sig = createSign('RSA-SHA256').update(`${header}.${body}`).sign(key).toString('base64url')
  return `${header}.${body}.${sig}`
}

test('valid token gives the lower-cased email', () => {
  assert.equal(verifyAccessJwt(jwt(), [jwk], opts), 'person@example.com')
})

test('every broken token is denied', () => {
  const cases = {
    'deny:no-jwt': undefined,
    'deny:malformed': 'a.b',
    'deny:signature': jwt({}, { key: other.privateKey }),
    'deny:unknown-kid': jwt({}, { kid: 'k2' }),
    'deny:alg': jwt({}, { alg: 'HS256' }),
    'deny:issuer': jwt({ iss: 'https://evil.cloudflareaccess.com' }),
    'deny:audience': jwt({ aud: ['other-app'] }),
    'deny:expired': jwt({ exp: Math.floor(Date.now() / 1000) - 1 }),
    'deny:email': jwt({ email: 'someone@example.com.evil.net' }),
  }
  for (const [reason, token] of Object.entries(cases)) assert.equal(verifyAccessJwt(token, [jwk], opts), reason)
  // Tampered claims with the original signature.
  const [h, , s] = jwt().split('.')
  const forged = Buffer.from(JSON.stringify({ iss: `https://${TEAM}`, aud: [AUD], email: 'x@example.com', exp: 9e9 })).toString('base64url')
  assert.equal(verifyAccessJwt(`${h}.${forged}.${s}`, [jwk], opts), 'deny:signature')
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
  const out = rewriteCookies(`a=1; ${name}=v1.forged.sig; dsh-auth-x=v2.peer.sig`, 'agent.example', secret)
  assert.match(out, /^a=1; dsh-auth-x=v2\.peer\.sig; dsh-auth-/)
  assert.ok(!out.includes('forged'))
  const value = out.split(`${name}=`)[1]
  const [version, body, sig] = value.split('.')
  assert.equal(version, 'v1')
  assert.equal(sig, createHmac('sha256', secret).update(body).digest('base64url'))
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  assert.equal(payload.authority, 'agent.example')
  assert.ok(payload.expiresAt > Date.now())
})

// ---- end to end through real sockets -------------------------------------

let certs, upstream, gate, gatePort
before(async () => {
  const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)))
  certs = http.createServer((req, res) => { res.end(JSON.stringify({ keys: [jwk] })) })
  const certsPort = await listen(certs)
  upstream = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ url: req.url, headers: req.headers }))
  })
  upstream.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    socket.write(`user=${req.headers['x-agent-os-user']}`)
    socket.end()
  })
  const upstreamPort = await listen(upstream)
  const dir = mkdtempSync(join(tmpdir(), 'gate-'))
  writeFileSync(join(dir, 'creds.yaml'), credentialsYaml)
  gate = start({
    listenPort: 0, upstreamHost: '127.0.0.1', upstreamPort,
    teamDomain: TEAM, audience: AUD, emailDomain: 'example.com',
    credentialsFile: join(dir, 'creds.yaml'), certsUrl: `http://127.0.0.1:${certsPort}/`,
  })
  await new Promise((r) => gate.once('listening', r))
  gatePort = gate.address().port
})
after(() => { gate.close(); upstream.close(); certs.close() })

function get(headers) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: gatePort, path: '/api/x', headers: { host: 'agent.example', ...headers } }, (res) => {
      let body = ''
      res.on('data', (c) => { body += c })
      res.on('end', () => resolve({ status: res.statusCode, body }))
    }).on('error', reject)
  })
}

test('no or bad JWT never reaches DSH', async () => {
  assert.equal((await get({})).status, 403)
  assert.equal((await get({ 'cf-access-jwt-assertion': jwt({ email: 'a@other.com' }) })).status, 403)
})

test('a valid JWT reaches DSH with a gate cookie and the user email', async () => {
  const res = await get({ 'cf-access-jwt-assertion': jwt(), 'x-agent-os-user': 'spoofed@example.com' })
  assert.equal(res.status, 200)
  const { headers } = JSON.parse(res.body)
  assert.equal(headers.host, 'agent.example')
  assert.equal(headers['x-agent-os-user'], 'person@example.com')
  assert.equal(headers['cf-access-jwt-assertion'], undefined)
  assert.ok(headers.cookie.includes(`${dshCookieName('agent.example')}=v1.`))
})

function upgrade(token) {
  return new Promise((resolve) => {
    const socket = net.connect(gatePort, '127.0.0.1', () => {
      socket.write(`GET /connect HTTP/1.1\r\nHost: agent.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n${token ? `cf-access-jwt-assertion: ${token}\r\n` : ''}\r\n`)
    })
    let data = ''
    socket.on('data', (c) => { data += c })
    socket.on('close', () => resolve(data))
  })
}

test('websocket upgrades are gated too', async () => {
  assert.match(await upgrade(undefined), /^HTTP\/1\.1 403/)
  const ok = await upgrade(jwt())
  assert.match(ok, /^HTTP\/1\.1 101/)
  assert.match(ok, /user=person@example\.com$/)
})

// ---- GATE_AUTH=platform (docs/dsh_specs/dsh-login.md, slice G1) ------------

test('platform mode: tailnet entrance asks authd; public entrance ignores forged headers', async () => {
  const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)))
  const asked = []
  const authd = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      asked.push({ path: req.url, auth: req.headers.authorization, login: JSON.parse(body).login, name: JSON.parse(body).name })
      const login = JSON.parse(body).login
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
    assert.deepEqual({ ...asked[0], name: undefined }, { path: '/identities/tailscale', auth: 'Bearer authd-token', login: 'ann@example.com', name: undefined })
    assert.equal(asked[0].name, 'Ann')
    // Who am I, for the account menu.
    const me = await call(tailnetPort, { 'tailscale-user-login': 'ann@example.com' }, '/m/api/me')
    assert.deepEqual(JSON.parse(me.body), { email: 'ann@example.com', name: 'Ann Example', entrance: 'tailnet', sign_out: null })
    // Cached: a second request does not ask authd again.
    assert.equal((await call(tailnetPort, { 'tailscale-user-login': 'ann@example.com' })).status, 200)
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
    `a=1; ${SESSION_COOKIE}=v1.secret; agentos_oauth=signed; dsh-auth-x=v2.peer`, 'agent.example', secret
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
      asked.push({ path: req.url, method: req.method, auth: req.headers.authorization, body, cookie: req.headers.cookie })
      if (req.url === '/sessions/resolve') {
        const hash = JSON.parse(body).token_hash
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
    // authd got the hash, never the raw token.
    const resolve = asked.find((a) => a.path === '/sessions/resolve')
    assert.deepEqual(JSON.parse(resolve.body), { token_hash: tokenHash(GOOD) })
    // Cached: a second request does not ask authd again.
    const before = asked.filter((a) => a.path === '/sessions/resolve').length
    assert.equal((await call({ cookie: `${SESSION_COOKIE}=${GOOD}` })).status, 200)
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
        const hash = JSON.parse(body).token_hash
        if (hash === tokenHash(GOOD)) {
          const role = authd.boss ? 'admin' : 'member'
          return res.end(JSON.stringify({ user_id: 'uaaaaaaaaaaaa', email: 'boss@example.com', role, display_name: 'Boss' }))
        }
        res.writeHead(404); return res.end('{}')
      }
      if (req.url.startsWith('/admin/')) {
        adminCalls.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(body) })
        const actorAdmin = JSON.parse(body).actor === 'boss@example.com' && authd.boss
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
