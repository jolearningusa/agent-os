import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { logLines, newestLog } from './sessions.mjs'

const SOURCE = 'dsh'
const MAX_LOG_BYTES = 8 * 1024 * 1024
const ID = /^[A-Za-z0-9_-]{1,120}$/
const fragment = /^[a-z0-9][a-z0-9-]{0,31}$/

export function readOwners(path, staging) {
  const records = JSON.parse(readFileSync(path, 'utf8'))
  if (!Array.isArray(records) || (!staging && records.length === 0)) throw new Error('invalid owner configuration')
  const owners = new Set()
  const tokens = new Set()
  for (const { owner, token } of records) {
    const ownerPattern = staging ? /^u[a-z2-7]{12}$/ : fragment
    if (typeof owner !== 'string' || !ownerPattern.test(owner) || owners.has(owner) ||
        typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) || tokens.has(token)) {
      throw new Error('invalid owner configuration')
    }
    owners.add(owner)
    tokens.add(token)
  }
  return records
}

// The pilot accepts tagged fixture text only. These masks cover seeded values
// in tests. Real logs require a separately reviewed redaction and data policy.
function fixtureText(value) {
  if (typeof value !== 'string' || !value.startsWith('[synthetic] ') || value.length > 4096) return null
  return value.slice(12)
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/\b(?:sk|tok|key)[_-][A-Za-z0-9_-]{6,}\b/gi, '[secret]')
    .replace(/(?:\+?\d[ .()-]?){7,}\d/g, '[phone]')
}

function date(value) {
  return Number.isFinite(value) && Math.abs(value) <= 8.64e15 ? new Date(value) : null
}

function messageText(content) {
  if (!Array.isArray(content)) return null
  return fixtureText(content.filter(block => block?.type === 'text')
    .map(block => typeof block.text === 'string' ? block.text : '').join(''))
}

function project(lines, id, staging) {
  const [header, ...records] = lines.map(line => JSON.parse(line))
  if (!header || header.type !== 'session' || header.id !== id) throw new Error('invalid session header')
  if (header.origin === 'subagent' || (header.parentSession && header.delegationDepth > 0)) return null
  if (staging) {
    const firstHuman = records.find(record => record?.type === 'user/message' && record.data?.source?.kind === 'user')
    if (messageText(firstHuman?.data?.content) === null) return null
  }
  const summary = { title: 'New conversation', count: 0, created: date(header.createdAt), status: 'unknown', skippedText: 0 }
  const events = []
  for (const [index, record] of records.entries()) {
    if (!record || typeof record.type !== 'string') throw new Error('invalid session record')
    const { type, data } = record
    const event = { seq: index + 1, kind: type, role: null, at: date(record.time), message: null }
    if (type === 'session/title') {
      summary.title = fixtureText(data?.title) ?? 'New conversation'
    } else if (type === 'user/message' && data?.source?.kind === 'user') {
      summary.count++
      event.role = 'user'
      event.message = messageText(data.content)
      if (event.message === null) summary.skippedText++
      events.push(event)
    } else if (type === 'assistant/message' && !data?.interrupted &&
               !data?.message?.content?.some?.(block => block?.type === 'tool-call')) {
      event.role = 'assistant'
      event.message = messageText(data?.message?.content)
      if (event.message === null) summary.skippedText++
      else events.push(event)
    } else if (type === 'turn/start' || type === 'turn/end') {
      summary.status = type === 'turn/start' ? 'running' : data?.reason?.kind === 'completed' ? 'completed' : 'ended'
      events.push(event)
    }
  }
  return { summary, events }
}

function dirs(path) {
  return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name)
}

function localLogs(home, staging) {
  let resolved
  try {
    resolved = realpathSync(home)
  } catch (error) {
    if (staging && error.code === 'ENOENT') return new Map()
    throw error
  }
  if (resolved !== home) throw new Error('unexpected session path')
  const logs = new Map()
  for (const folder of dirs(home)) {
    for (const id of dirs(join(home, folder))) {
      if (!ID.test(id)) continue
      const log = newestLog(join(home, folder, id))
      if (!log) continue
      if (logs.has(id)) throw new Error('duplicate session within owner')
      logs.set(id, log)
    }
  }
  return logs
}

function prefix(lines, position) {
  return createHash('sha256').update(lines.slice(0, position).join('\n')).digest('hex')
}

async function save(pool, owner, id, snapshot) {
  const { log, stamp, lines, summary, events } = snapshot
  const key = [owner, SOURCE, id]
  const sourceFile = `${log.version}:${stamp.dev}:${stamp.ino}`
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const { rows: [checkpoint] } = await client.query(
      'SELECT generation, source_file, position, prefix_digest FROM session_pilot.ingest_checkpoints WHERE (owner_id, source, session_id) = ($1, $2, $3) FOR UPDATE', key)
    const digest = prefix(lines, lines.length)
    const append = checkpoint && checkpoint.source_file === sourceFile &&
      checkpoint.position <= lines.length && checkpoint.prefix_digest === prefix(lines, checkpoint.position)
    if (append && checkpoint.position === lines.length) {
      await client.query('COMMIT')
      return
    }
    const generation = append ? checkpoint.generation : (checkpoint?.generation ?? 0) + 1
    // Line zero is the header. The next uncommitted event has seq=position.
    const start = append ? checkpoint.position : 1
    await client.query(`
      INSERT INTO session_pilot.sessions
        (owner_id, source, session_id, generation, title, prompt_count, created_at, updated_at, status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (owner_id, source, session_id) DO UPDATE SET
        generation = EXCLUDED.generation, title = EXCLUDED.title,
        prompt_count = EXCLUDED.prompt_count, created_at = EXCLUDED.created_at,
        updated_at = EXCLUDED.updated_at, status = EXCLUDED.status
    `, [...key, generation, summary.title, summary.count, summary.created, stamp.mtime, summary.status])
    if (!append) {
      await client.query('DELETE FROM session_pilot.session_events WHERE (owner_id, source, session_id) = ($1, $2, $3)', key)
    }
    const fresh = events.filter(event => event.seq >= start)
    await client.query(`
      INSERT INTO session_pilot.session_events (owner_id, source, session_id, generation, seq, kind, role, at, message)
      SELECT $1,$2,$3,$4,seq,kind,role,at,message
      FROM jsonb_to_recordset($5::jsonb) AS e(seq integer, kind text, role text, at timestamptz, message text)
    `, [...key, generation, JSON.stringify(fresh)])
    await client.query(`
      INSERT INTO session_pilot.ingest_checkpoints (owner_id, source, session_id, generation, source_file, position, prefix_digest)
      VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (owner_id, source, session_id) DO UPDATE SET
        generation = EXCLUDED.generation, source_file = EXCLUDED.source_file,
        position = EXCLUDED.position, prefix_digest = EXCLUDED.prefix_digest
    `, [...key, generation, sourceFile, lines.length, digest])
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

export async function importSessions(pool, inputRoot, owners, staging) {
  const root = realpathSync(inputRoot)
  const stats = { unreadable: 0, skippedText: 0 }
  for (const { owner } of owners) {
    const home = staging ? join(root, owner, 'home', 'sessions') : join(root, owner, 'sessions')
    for (const [id, log] of localLogs(home, staging)) {
      let snapshot
      try {
        const stamp = lstatSync(log.path)
        const real = realpathSync(log.path)
        const pathInHome = relative(home, real)
        if (!stamp.isFile() || real !== log.path || pathInHome.startsWith(`..${sep}`) ||
            stamp.size > MAX_LOG_BYTES) throw new Error('invalid fixture file')
        const lines = logLines(readFileSync(real), log.zstd, { maxBytes: MAX_LOG_BYTES })
        if (!lines.length) continue
        const view = project(lines, id, staging)
        if (!view) continue
        snapshot = { log, stamp, lines, ...view }
      } catch {
        stats.unreadable++
        continue
      }
      await save(pool, owner, id, snapshot)
      stats.skippedText += snapshot.summary.skippedText
    }
  }
  return stats
}
