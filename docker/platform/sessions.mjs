// Conversation index for the multi-user platform (slice M2).
// Spec: docs/dsh_specs/dsh-conversation-list.md
//
// Reads each person's DSH chat logs straight from their home folder
// (<home>/sessions/<project>/<session>/session.vN.jsonl[.zstd]) and returns one
// row per conversation: id, title, project folder, message count, times.
// It never returns message text other than the title DSH itself shows.
//
// The logs stay the source of truth. Rows are cached by file size and mtime,
// so a listing re-reads only conversations that changed since the last one.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import zlib from 'node:zlib'

// session.jsonl (v0), session.v3.jsonl, session.v4.jsonl.zstd, ...
const LOG_RE = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/

/** The newest log generation in one session folder, or undefined. */
export function newestLog(dir) {
  let best
  for (const name of safeList(dir)) {
    const m = name.match(LOG_RE)
    if (!m) continue
    const version = Number(m[1] ?? 0)
    if (!best || version > best.version) best = { version, path: join(dir, name), zstd: Boolean(m[2]) }
  }
  return best
}

function safeList(dir) {
  try { return readdirSync(dir) } catch { return [] }
}

const ZSTD_MAGIC = 0xfd2fb528

/**
 * Byte length of the zstd frame at `at`, or undefined when the buffer ends
 * inside it. DSH writes one checksummed frame per append batch, and Node's
 * zlib decodes only the first frame of a buffer, so frames are split here.
 */
export function zstdFrameLength(buf, at) {
  if (at + 4 > buf.length) return undefined
  const magic = buf.readUInt32LE(at)
  if ((magic & 0xfffffff0) === 0x184d2a50) { // skippable frame
    if (at + 8 > buf.length) return undefined
    const len = 8 + buf.readUInt32LE(at + 4)
    return at + len <= buf.length ? len : undefined
  }
  if (magic !== ZSTD_MAGIC) throw new Error('not a zstd frame')
  if (at + 5 > buf.length) return undefined
  const fhd = buf[at + 4]
  const fcsFlag = fhd >> 6
  const single = (fhd >> 5) & 1
  const checksum = (fhd >> 2) & 1
  const dictId = [0, 1, 2, 4][fhd & 3]
  const fcs = [single ? 1 : 0, 2, 4, 8][fcsFlag]
  let p = at + 5 + (single ? 0 : 1) + dictId + fcs
  for (;;) {
    if (p + 3 > buf.length) return undefined
    const h = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16)
    const last = h & 1
    const type = (h >> 1) & 3
    const size = h >>> 3
    p += 3 + (type === 1 ? 1 : size) // RLE blocks carry one byte
    if (p > buf.length) return undefined
    if (last) break
  }
  p += checksum ? 4 : 0
  return p <= buf.length ? p - at : undefined
}

/**
 * The text lines of a log. A torn final line or zstd frame (DSH was writing,
 * or crashed) is dropped, the same way DSH recovers it.
 */
export function logLines(buffer, zstd, { maxBytes = Infinity } = {}) {
  if (buffer.length > maxBytes) throw new Error('session log exceeds byte limit')
  let text
  if (zstd) {
    const parts = []
    let decodedBytes = 0
    for (let at = 0; at < buffer.length;) {
      const len = zstdFrameLength(buffer, at)
      if (len === undefined) break
      if (buffer.readUInt32LE(at) === ZSTD_MAGIC) {
        if (decodedBytes >= maxBytes) throw new Error('decoded session log exceeds byte limit')
        const options = Number.isFinite(maxBytes) ? { maxOutputLength: maxBytes - decodedBytes } : undefined
        const part = zlib.zstdDecompressSync(buffer.subarray(at, at + len), options)
        decodedBytes += part.length
        parts.push(part)
      }
      at += len
    }
    text = Buffer.concat(parts).toString('utf8')
  } else {
    text = buffer.toString('utf8')
  }
  const lines = text.split('\n')
  if (!text.endsWith('\n')) lines.pop()
  return lines.filter(Boolean)
}

const firstText = (content) => (Array.isArray(content) ? content : [])
  .find((b) => b?.type === 'text' && typeof b.text === 'string')?.text

/** One conversation row from a log's lines, or undefined for subagent logs and unreadable headers. */
export function summarize(lines) {
  let header
  try { header = JSON.parse(lines[0]) } catch { return undefined }
  if (!header || typeof header.id !== 'string') return undefined
  if (header.origin === 'subagent' || header.parentSession && header.delegationDepth > 0) return undefined
  let title
  let firstPrompt
  let messages = 0
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    // Cheap filter before JSON.parse: only two event types matter here.
    if (!line.includes('"session/title"') && !line.includes('"user/message"')) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (event.type === 'session/title' && typeof event.data?.title === 'string') title = event.data.title
    if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
      messages++
      firstPrompt ??= firstText(event.data.content)
    }
  }
  const fallback = firstPrompt?.trim().split(/\s+/).slice(0, 8).join(' ')
  return {
    id: header.id,
    title: title ?? (fallback || 'New conversation'),
    cwd: header.cwd ?? null,
    messages,
    created_at: Number.isFinite(header.createdAt) ? new Date(header.createdAt).toISOString() : null,
  }
}

/**
 * An index over one or more DSH homes. `list(home)` returns that home's
 * conversations, newest first.
 */
export function conversationIndex({ log = () => {} } = {}) {
  const cache = new Map() // log path -> { size, mtimeMs, row }
  return {
    list(home, { limit = 200 } = {}) {
      const root = join(home, 'sessions')
      const rows = []
      const seen = new Set()
      for (const project of safeList(root)) {
        for (const session of safeList(join(root, project))) {
          const found = newestLog(join(root, project, session))
          if (!found) continue
          seen.add(found.path)
          let st
          try { st = statSync(found.path) } catch { continue }
          const hit = cache.get(found.path)
          let row = hit?.row
          if (!hit || hit.size !== st.size || hit.mtimeMs !== st.mtimeMs) {
            try {
              row = summarize(logLines(readFileSync(found.path), found.zstd))
            } catch (err) {
              // A corrupt log: keep the last good row if there is one.
              log(`sessions: cannot read ${basename(found.path)} in ${session}: ${err.message}`)
            }
            cache.set(found.path, { size: st.size, mtimeMs: st.mtimeMs, row })
          }
          if (row) rows.push({ ...row, source: 'dsh', updated_at: new Date(st.mtimeMs).toISOString() })
        }
      }
      for (const path of cache.keys()) if (path.startsWith(root) && !seen.has(path)) cache.delete(path)
      rows.sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      return rows.slice(0, limit)
    },
  }
}
