// Shared helpers for the multi-user platform services (userd, model-proxy, gate).
import { createHmac, timingSafeEqual } from 'node:crypto'

/** Compare two strings without leaking where they differ. */
export function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''))
  const y = Buffer.from(String(b ?? ''))
  return x.length === y.length && timingSafeEqual(x, y)
}

/** True when the request carries `Authorization: Bearer <token>`. */
export function hasBearer(req, token) {
  const header = req.headers.authorization ?? ''
  return header.startsWith('Bearer ') && safeEqual(header.slice(7), token)
}

export const USER_ID_RE = /^u[a-z2-7]{12}$/

/**
 * The model key a person's DSH gets instead of the real one. The model proxy
 * recomputes it from the user id, so it needs no table, and a DSH cannot
 * claim another person's id without the proxy's secret.
 */
export function modelToken(secret, userId) {
  const mac = createHmac('sha256', secret).update(`model:${userId}`).digest('base64url').slice(0, 32)
  return `aos1.${userId}.${mac}`
}

/** The user id in a valid model token, or undefined. */
export function userFromModelToken(secret, token) {
  const parts = String(token ?? '').split('.')
  if (parts.length !== 3 || parts[0] !== 'aos1' || !USER_ID_RE.test(parts[1])) return undefined
  return safeEqual(modelToken(secret, parts[1]), token) ? parts[1] : undefined
}

export function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(body === undefined ? '' : JSON.stringify(body))
}
