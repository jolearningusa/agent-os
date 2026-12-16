// Staging gate login over Tailscale (docs/dsh_specs/dsh-staging.md).
//   node --test docker/platform/staging.test.mjs
// In GATE_AUTH=tailscale mode the gate trusts the login `tailscale serve`
// adds (Tailscale-User-Login) and needs no Cloudflare Access.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import http from 'node:http'
import { after, test } from 'node:test'
import { start as startGate, tailscaleLogin } from '../access-gate/gate.mjs'

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)))
const closers = []
after(() => closers.forEach((c) => c()))

test('only a listed Tailscale login gets in; tagged devices (no login) do not', () => {
  const allowed = ['owner-test@example.com']
  const req = (login) => ({ headers: login === undefined ? {} : { 'tailscale-user-login': login } })
  assert.equal(tailscaleLogin(req(' Owner-Test@Example.com '), allowed), 'owner-test@example.com')
  assert.equal(tailscaleLogin(req(undefined), allowed), 'deny:no-tailscale-login')
  assert.equal(tailscaleLogin(req(''), allowed), 'deny:no-tailscale-login')
  assert.equal(tailscaleLogin(req('shared-test@example.com'), allowed), 'deny:login-not-allowed')
  assert.equal(tailscaleLogin(req('tagged-devices'), allowed), 'deny:bad-tailscale-login')
  assert.equal(tailscaleLogin(req('owner-test@example.com'), []), 'deny:login-not-allowed', 'empty list lets nobody in')
})

test('gate in tailscale mode routes the person to their DSH and strips Tailscale headers', async () => {
  const dsh = http.createServer((req, res) => res.end(JSON.stringify({ user: req.headers['x-agent-os-user'], ts: req.headers['tailscale-user-login'] ?? null })))
  const dshPort = await listen(dsh)
  const secret = randomBytes(32)
  const fakeUserd = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    if (req.url === '/ensure') return res.end(JSON.stringify({ id: 'uaaaaaaaaaaaa', state: 'ready', host: 'agent-os-staging-dsh-uaaaaaaaaaaaa' }))
    res.end(JSON.stringify({ secret: secret.toString('base64url') }))
  })
  const userdPort = await listen(fakeUserd)
  const hosts = []
  const gate = startGate({
    authMode: 'tailscale', allowedLogins: ['owner-test@example.com'],
    listenPort: 0, upstreamHost: 'unused', upstreamPort: dshPort, credentialsFile: '/nonexistent',
    userdUrl: `http://127.0.0.1:${userdPort}`, userdToken: 't',
    hostFor: (id, host) => { hosts.push(host); return '127.0.0.1' },
  })
  await new Promise((r) => gate.once('listening', r))
  closers.push(() => { gate.close(); dsh.close(); fakeUserd.close() })
  const get = (path, login) => fetch(`http://127.0.0.1:${gate.address().port}${path}`, {
    headers: login ? { 'tailscale-user-login': login } : {},
  })

  const ok = await get('/', 'owner-test@example.com')
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), { user: 'owner-test@example.com', ts: null })
  assert.equal(hosts[0], 'agent-os-staging-dsh-uaaaaaaaaaaaa', 'the container name comes from userd')
  assert.equal((await get('/', undefined)).status, 403, 'CI (tagged device) gets no workspace')
  assert.equal((await get('/', 'stranger-test@example.com')).status, 403)
  assert.equal((await get('/__gate/health', undefined)).status, 200, 'health answers CI')
})
