// Tests for the access gate: node --test docker/access-gate/gate.test.mjs
// A local key server stands in for Cloudflare Access and an echo server for
// DSH, so this runs offline.
import assert from 'node:assert/strict'
import { createSign, generateKeyPairSync, randomBytes, createHmac } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { dshCookieName, readDshSecret, rewriteCookies, start, verifyAccessJwt } from './gate.mjs'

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
