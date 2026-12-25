// Shared fake authd and platform-mode gate starter for Node tests.
// Spec: docs/dsh_specs/dsh-public-login.md (P4: GATE_AUTH=platform only).
import http from 'node:http'
import { start } from './gate.mjs'

export const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)))

/** Fake authd: a Tailscale login is the email, except deny list (default eve); `admins` get the admin role. */
export async function fakeAuthd({ deny = ['eve-test@example.com'], admins = [] } = {}) {
  const server = http.createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    const parsed = JSON.parse(body || '{}')
    if (req.url === '/identities/tailscale') {
      const login = String(parsed.login || '').toLowerCase()
      if (!login.includes('@') || deny.includes(login)) {
        res.statusCode = 403
        return res.end('{"error":"not_invited"}')
      }
      return res.end(JSON.stringify({
        user_id: 'uaaaaaaaaaaaa', email: login, role: admins.includes(login) ? 'admin' : 'member', display_name: login,
      }))
    }
    res.statusCode = 404
    res.end('{}')
  })
  const port = await listen(server)
  return { server, url: `http://127.0.0.1:${port}`, close: () => server.close() }
}

/** Start a platform-mode gate and wait for both listeners. Requests go to the tailnet port. */
export async function startTailnetGate(cfg = {}) {
  const ownAuthd = !cfg.authdUrl
  const authd = ownAuthd ? await fakeAuthd(cfg.authd) : null
  const { authd: _ignored, ...rest } = cfg
  const gate = start({
    authMode: 'platform',
    listenPort: 0,
    tailnetPort: 0,
    credentialsFile: '/nonexistent',
    authdUrl: authd?.url ?? cfg.authdUrl,
    authdToken: 't',
    ...rest,
  })
  await Promise.all([
    new Promise((r) => gate.once('listening', r)),
    new Promise((r) => gate.tailnet.once('listening', r)),
  ])
  return {
    gate,
    authd,
    port: gate.tailnet.address().port,
    publicPort: gate.address().port,
    close: () => { gate.close(); authd?.close() },
  }
}

export const loginHeaders = (email, extra = {}) => (
  email ? { 'tailscale-user-login': email, ...extra } : { ...extra }
)
