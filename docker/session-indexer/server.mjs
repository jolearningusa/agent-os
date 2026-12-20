import { timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import pg from 'pg'
import { importSessions, readOwners } from './indexer.mjs'

const mode = process.env.SESSION_INDEX_MODE
if (mode !== 'staging' && mode !== 'pilot') throw new Error('session indexing is disabled')
const staging = mode === 'staging'
const root = staging ? '/homes' : '/fixtures'
if (!staging && readFileSync(`${root}/.synthetic-session-pilot`, 'utf8').trim() !== 'synthetic session fixtures') {
  throw new Error('synthetic fixture mount required')
}
const owners = readOwners('/run/secrets/owners', staging)
const password = staging ? process.env.PGPASSWORD : readFileSync('/run/secrets/db-app', 'utf8').trim()
if (!password) throw new Error('session database password is required')
const pool = new pg.Pool({ password, max: 4, connectionTimeoutMillis: 2000, statement_timeout: 5000 })
pool.on('error', () => console.error('session index: database connection lost'))

async function migrate() {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('CREATE TABLE IF NOT EXISTS session_pilot.migrations (version integer PRIMARY KEY)')
    await client.query('LOCK TABLE session_pilot.migrations IN EXCLUSIVE MODE')
    const { rowCount } = await client.query('SELECT 1 FROM session_pilot.migrations WHERE version = 1')
    if (!rowCount) {
      await client.query(readFileSync(new URL('./001.sql', import.meta.url), 'utf8'))
      await client.query('INSERT INTO session_pilot.migrations (version) VALUES (1)')
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

let ready = false
async function poll() {
  let migrated = false
  let previousUnreadable = 0
  let previousSkippedText = 0
  for (;;) {
    try {
      if (!migrated) {
        await migrate()
        migrated = true
      }
      const { unreadable, skippedText } = await importSessions(pool, root, owners, staging)
      if (unreadable !== previousUnreadable && unreadable > 0) {
        console.error('session index: unreadable fixtures', unreadable)
      }
      if (skippedText !== previousSkippedText && skippedText > 0) {
        console.error('session index: skipped message text', skippedText)
      }
      previousUnreadable = unreadable
      previousSkippedText = skippedText
      ready = true
    } catch {
      if (ready) console.error('session index: import temporarily unavailable')
      ready = false
      migrated = false
    }
    await delay(500)
  }
}

function send(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(value))
}

function ownerOf(header) {
  if (typeof header !== 'string' || !/^Bearer [a-f0-9]{64}$/.test(header)) return null
  const candidate = Buffer.from(header.slice(7))
  return owners.find(({ token }) => timingSafeEqual(candidate, Buffer.from(token)))?.owner ?? null
}

async function input(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 2048) return null
    chunks.push(chunk)
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null
  } catch {
    return null
  }
}

const startId = /^[A-Za-z0-9_-]{1,120}$/
function page(rows, limit, key) {
  return { rows: rows.slice(0, limit), next: rows.length > limit ? rows[limit - 1][key] : null }
}

async function handle(req, res) {
  if (req.method === 'GET' && req.url === '/health') {
    return send(res, ready ? 200 : 503, { ready })
  }
  const list = req.url === '/v1/sessions/list'
  const events = req.url === '/v1/sessions/events'
  if (req.method !== 'POST' || (!list && !events)) return send(res, 404, { error: 'not_found' })
  const owner = ownerOf(req.headers.authorization)
  if (!owner) return send(res, 401, { error: 'unauthorized' })
  if (!ready) return send(res, 503, { error: 'unavailable' })

  const data = await input(req)
  if (!data || Object.hasOwn(data, 'owner_id')) return send(res, 400, { error: 'bad_request' })
  const { limit = 25 } = data
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return send(res, 400, { error: 'bad_request' })
  if (list) {
    const { after = '' } = data
    if (after !== '' && (typeof after !== 'string' || !startId.test(after))) return send(res, 400, { error: 'bad_request' })
    const { rows } = await pool.query(`
      SELECT session_id, title, prompt_count, created_at, updated_at, status
      FROM session_pilot.sessions WHERE owner_id=$1 AND source='dsh' AND session_id>$2
      ORDER BY session_id LIMIT $3
    `, [owner, after, limit + 1])
    return send(res, 200, page(rows, limit, 'session_id'))
  }

  const { session_id: id, after } = data
  const cursorInteger = value => Number.isInteger(value) && value > 0 && value <= 2147483647
  if (typeof id !== 'string' || !startId.test(id) ||
      (after !== undefined && (!after || !cursorInteger(after.generation) || !cursorInteger(after.seq)))) {
    return send(res, 400, { error: 'bad_request' })
  }
  const { rows } = await pool.query(`
    SELECT s.generation, e.seq, e.kind, e.role, e.at, e.message FROM session_pilot.sessions s
    LEFT JOIN LATERAL (
      SELECT seq, kind, role, at, message FROM session_pilot.session_events
      WHERE (owner_id, source, session_id, generation) = (s.owner_id, s.source, s.session_id, s.generation)
        AND seq>$3 AND ($5::integer IS NULL OR s.generation=$5)
        AND message IS NOT NULL ORDER BY seq LIMIT $4
    ) e ON true
    WHERE s.owner_id=$1 AND s.source='dsh' AND s.session_id=$2
    ORDER BY e.seq
  `, [owner, id, after?.seq ?? 0, limit + 1, after?.generation ?? null])
  if (!rows.length) return send(res, 404, { error: 'not_found' })
  const [{ generation }] = rows
  if (after && generation !== after.generation) return send(res, 409, { error: 'stale_cursor' })
  const result = page(rows.filter(row => row.seq !== null).map(({ generation: _, ...row }) => row), limit, 'seq')
  if (result.next !== null) result.next = { generation, seq: result.next }
  return send(res, 200, result)
}

createServer((req, res) => {
  handle(req, res).catch(() => {
    if (!res.headersSent) send(res, 503, { error: 'unavailable' })
  })
}).listen(8080, '0.0.0.0')
void poll()
