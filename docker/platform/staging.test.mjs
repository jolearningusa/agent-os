// Staging gate login over Tailscale (docs/dsh_specs/dsh-staging.md).
//   node --test docker/platform/staging.test.mjs
// GATE_AUTH=platform: the tailnet entrance asks authd about the login
// `tailscale serve` adds (Tailscale-User-Login).
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import http from 'node:http'
import { after, test } from 'node:test'
import { loginHeaders, startTailnetGate } from '../access-gate/platform-test.mjs'

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)))
const closers = []
after(() => closers.forEach((c) => c()))

test('gate in platform mode routes the person to their DSH and strips Tailscale headers', async () => {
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
  const { port, close } = await startTailnetGate({
    upstreamHost: 'unused', upstreamPort: dshPort,
    userdUrl: `http://127.0.0.1:${userdPort}`, userdToken: 't',
    hostFor: (id, host) => { hosts.push(host); return '127.0.0.1' },
    authd: { deny: ['stranger-test@example.com'] },
  })
  closers.push(() => { close(); dsh.close(); fakeUserd.close() })
  const get = (path, login) => fetch(`http://127.0.0.1:${port}${path}`, {
    headers: loginHeaders(login),
  })

  const ok = await get('/', 'owner-test@example.com')
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), { user: 'owner-test@example.com', ts: null })
  assert.equal(hosts[0], 'agent-os-staging-dsh-uaaaaaaaaaaaa', 'the container name comes from userd')
  assert.equal((await get('/', undefined)).status, 403, 'CI (tagged device) gets no workspace')
  assert.equal((await get('/', 'stranger-test@example.com')).status, 403)
  assert.equal((await get('/__gate/health', undefined)).status, 200, 'health answers CI')
})
