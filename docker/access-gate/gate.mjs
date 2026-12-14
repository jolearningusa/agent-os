// Access gate: lets people who signed in through Cloudflare Access into DSH
// without DSH's launch-token link.
// Spec: docs/dsh_specs/dsh-server-deploy.md ("Login through Cloudflare Access")
//
// cloudflared -> access-gate:8080 -> dsh:3080
//
// Every request must carry a Cloudflare Access JWT (Cf-Access-Jwt-Assertion)
// signed by the team's keys, for this application's audience, unexpired, for
// an email in ACCESS_ALLOWED_EMAIL_DOMAIN. Otherwise the gate answers 403 and
// DSH never sees the request. For an accepted request the gate replaces any
// DSH browser cookie with a fresh one it signs with DSH's own browser-session
// secret (read-only from DSH's home), so DSH treats the browser as logged in.
// Requests that do not come through the gate (the loopback port) still need
// DSH's token. No dependencies beyond Node itself.
import { createHash, createHmac, createPublicKey, createVerify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'

const env = (name, fallback) => {
  const value = process.env[name] ?? fallback
  if (value === undefined || value === '') {
    console.error(`access-gate: ${name} is required`)
    process.exit(1)
  }
  return value
}

export const config = () => ({
  listenPort: Number(env('GATE_PORT', '8080')),
  upstreamHost: env('GATE_UPSTREAM_HOST', 'dsh'),
  upstreamPort: Number(env('GATE_UPSTREAM_PORT', '3080')),
  teamDomain: env('ACCESS_TEAM_DOMAIN'),
  audience: env('ACCESS_AUD'),
  emailDomain: env('ACCESS_ALLOWED_EMAIL_DOMAIN').toLowerCase().replace(/^@/, ''),
  credentialsFile: env('DSH_CREDENTIALS_FILE', '/data/dsh-home/.credentials.yaml'),
  // Only tests override this; production always uses the team's own keys.
  certsUrl: process.env.ACCESS_CERTS_URL || `https://${env('ACCESS_TEAM_DOMAIN')}/cdn-cgi/access/certs`,
})

const b64url = (buf) => Buffer.from(buf).toString('base64url')
const fromB64url = (text) => Buffer.from(text, 'base64url')

// ---- Cloudflare Access JWT -------------------------------------------------

/**
 * Verify a Cloudflare Access JWT.
 * @returns the email on success, or a short reason string prefixed "deny:".
 */
export function verifyAccessJwt(token, keys, { teamDomain, audience, emailDomain }, nowSeconds = Date.now() / 1000) {
  if (typeof token !== 'string') return 'deny:no-jwt'
  const parts = token.split('.')
  if (parts.length !== 3) return 'deny:malformed'
  let header, claims
  try {
    header = JSON.parse(fromB64url(parts[0]).toString('utf8'))
    claims = JSON.parse(fromB64url(parts[1]).toString('utf8'))
  } catch {
    return 'deny:malformed'
  }
  if (header.alg !== 'RS256') return 'deny:alg'
  const jwk = keys.find((k) => k.kid === header.kid)
  if (!jwk) return 'deny:unknown-kid'
  const verifier = createVerify('RSA-SHA256')
  verifier.update(`${parts[0]}.${parts[1]}`)
  if (!verifier.verify(createPublicKey({ key: jwk, format: 'jwk' }), fromB64url(parts[2]))) return 'deny:signature'
  if (claims.iss !== `https://${teamDomain}`) return 'deny:issuer'
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  if (!auds.includes(audience)) return 'deny:audience'
  if (typeof claims.exp !== 'number' || claims.exp <= nowSeconds) return 'deny:expired'
  if (typeof claims.nbf === 'number' && claims.nbf > nowSeconds + 60) return 'deny:not-yet-valid'
  const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : ''
  if (!email.endsWith(`@${emailDomain}`)) return 'deny:email'
  return email
}

let cachedKeys = []
let keysFetchedAt = 0

async function accessKeys(certsUrl, force = false) {
  if (!force && cachedKeys.length > 0 && Date.now() - keysFetchedAt < 10 * 60 * 1000) return cachedKeys
  if (force && Date.now() - keysFetchedAt < 30 * 1000) return cachedKeys
  const res = await fetch(certsUrl, { signal: AbortSignal.timeout(5000) })
  if (!res.ok) throw new Error(`certs ${res.status}`)
  const body = await res.json()
  cachedKeys = Array.isArray(body.keys) ? body.keys : []
  keysFetchedAt = Date.now()
  return cachedKeys
}

async function authenticate(req, cfg) {
  const token = req.headers['cf-access-jwt-assertion']
  let result = verifyAccessJwt(token, await accessKeys(cfg.certsUrl), cfg)
  if (result === 'deny:unknown-kid') {
    // Cloudflare rotates keys; refetch once.
    result = verifyAccessJwt(token, await accessKeys(cfg.certsUrl, true), cfg)
  }
  return result
}

// ---- DSH browser cookie (vendor/dsh/packages/client/connection/src/browser-auth.ts)

/** Read DSH's browser-session signing secret from its credentials file. */
export function readDshSecret(yamlText) {
  const block = yamlText.split(/\n(?=  \S)/).find((b) => b.trimStart().startsWith('client-connection/browser-session:'))
  const match = block?.match(/^\s+secret:\s*['"]?([A-Za-z0-9_-]{43})['"]?\s*$/m)
  if (!match) throw new Error('browser-session secret not found')
  const secret = fromB64url(match[1])
  if (secret.length !== 32) throw new Error('browser-session secret has the wrong length')
  return secret
}

export const dshCookieName = (authority) => `dsh-auth-${b64url(createHash('sha256').update(authority).digest())}`

/** A DSH v1 browser-session cookie value for this authority, valid for one day. */
export function dshCookieValue(authority, secret, now = Date.now()) {
  const payload = { version: 1, authority, issuedAt: now, expiresAt: now + 24 * 60 * 60 * 1000 }
  const body = b64url(Buffer.from(JSON.stringify(payload), 'utf8'))
  return `v1.${body}.${b64url(createHmac('sha256', secret).update(body).digest())}`
}

/** Drop browser-sent DSH v1 cookies and add the gate's; keep other cookies. */
export function rewriteCookies(cookieHeader, authority, secret) {
  const kept = (cookieHeader ?? '').split(';').map((s) => s.trim()).filter((s) => {
    if (!s) return false
    if (!s.startsWith('dsh-auth-')) return true
    // Keep DSH's own v2 (API peer) cookies, which DSH mints after login.
    return s.slice(s.indexOf('=') + 1).startsWith('v2.')
  })
  kept.push(`${dshCookieName(authority)}=${dshCookieValue(authority, secret)}`)
  return kept.join('; ')
}

// ---- proxy -----------------------------------------------------------------

function deny(res, reason) {
  res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
  res.end('Forbidden: sign in through https://agent-w.jolearning.com with an allowed account.\n')
  console.log(`access-gate: denied ${reason}`)
}

function forwardHeaders(req, email, secret) {
  const headers = { ...req.headers }
  // The DSH listener is plain HTTP, so its cookie audience is the bare Host.
  headers.cookie = rewriteCookies(req.headers.cookie, req.headers.host ?? '', secret)
  headers['x-agent-os-user'] = email
  delete headers['cf-access-jwt-assertion']
  return headers
}

export function start(cfg = config()) {
  const secret = () => readDshSecret(readFileSync(cfg.credentialsFile, 'utf8'))
  secret() // fail fast at start

  const server = http.createServer(async (req, res) => {
    if (req.url === '/__gate/health') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok\n')
      return
    }
    let email
    try {
      email = await authenticate(req, cfg)
    } catch (err) {
      res.writeHead(503, { 'content-type': 'text/plain' })
      res.end('access-gate: cannot reach Cloudflare Access keys\n')
      console.error(`access-gate: ${err.message}`)
      return
    }
    if (email.startsWith('deny:')) return deny(res, email)
    const upstream = http.request({
      host: cfg.upstreamHost,
      port: cfg.upstreamPort,
      method: req.method,
      path: req.url,
      headers: forwardHeaders(req, email, secret()),
    }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers)
      up.pipe(res)
    })
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' })
      res.end('access-gate: DSH is not answering\n')
    })
    req.pipe(upstream)
  })

  server.on('upgrade', async (req, socket, head) => {
    let email
    try {
      email = await authenticate(req, cfg)
    } catch {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
      return
    }
    if (email.startsWith('deny:')) {
      console.log(`access-gate: denied upgrade ${email}`)
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }
    const headers = forwardHeaders(req, email, secret())
    const upstream = net.connect(cfg.upstreamPort, cfg.upstreamHost, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`]
      for (const [name, value] of Object.entries(headers)) {
        for (const v of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${v}`)
      }
      upstream.write(lines.join('\r\n') + '\r\n\r\n')
      if (head?.length) upstream.write(head)
      upstream.pipe(socket)
      socket.pipe(upstream)
    })
    const close = () => { socket.destroy(); upstream.destroy() }
    upstream.on('error', close)
    socket.on('error', close)
  })

  server.listen(cfg.listenPort, () => {
    console.log(`access-gate: listening on :${cfg.listenPort}, team ${cfg.teamDomain}, emails @${cfg.emailDomain}, upstream ${cfg.upstreamHost}:${cfg.upstreamPort}`)
  })
  return server
}

if (import.meta.url === `file://${process.argv[1]}`) start()
