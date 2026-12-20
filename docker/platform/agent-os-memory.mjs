// Layered memory MCP server (slice W6).
// Spec: docs/dsh_specs/dsh-workspaces-specialists.md
//
// Tools: memory_read, memory_write, memory_search.
// person  -> <home>/memory/<name>.md
// workspace -> <ws>/.agent-os/memory/<name>.md  (workspace bound at start)
// thread  -> not a folder; the note stays in the session log as the tool result.
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync,
  renameSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join, normalize, resolve, sep } from 'node:path'
import { stdin, stdout } from 'node:process'
import { pathToFileURL } from 'node:url'

export const NOTE_MAX_BYTES = 64 * 1024
export const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/
const SCOPES = new Set(['person', 'workspace', 'thread'])
const FILE_SCOPES = ['person', 'workspace']

function fail(message) {
  return { ok: false, message }
}

function inside(root, candidate) {
  try {
    const base = realpathSync(root)
    const resolved = realpathSync(candidate)
    return resolved === base || resolved.startsWith(base.endsWith(sep) ? base : `${base}${sep}`)
  } catch {
    return false
  }
}

function insideOrMissing(root, candidate) {
  const resolvedRoot = existsSync(root) ? realpathSync(root) : normalize(root)
  let resolved
  try { resolved = realpathSync(candidate) } catch {
    resolved = normalize(candidate)
    const parent = dirname(resolved)
    if (existsSync(parent)) resolved = join(realpathSync(parent), basename(resolved))
  }
  return resolved === resolvedRoot || resolved.startsWith(resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`)
}

/** Workspace folder for a thread cwd: /workspace or /workspace/<slug>. */
export function workspaceFromCwd(cwd) {
  const path = resolve(String(cwd || ''))
  if (path === '/workspace') return '/workspace'
  if (!path.startsWith('/workspace/')) return undefined
  const slug = path.slice('/workspace/'.length).split('/').filter(Boolean)[0]
  if (!slug || slug === '.' || slug === '..') return undefined
  return `/workspace/${slug}`
}

export function parseArgs(argv, env = process.env, cwd = process.cwd()) {
  const opts = {
    home: env.DSH_HOME || env.AGENT_OS_MEMORY_HOME || '',
    workspace: '',
    workspaceFromCwd: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--home') { opts.home = String(argv[++i] ?? ''); continue }
    if (arg === '--workspace') { opts.workspace = String(argv[++i] ?? ''); continue }
    if (arg === '--workspace-from-cwd') { opts.workspaceFromCwd = true; continue }
    return fail(`unknown argument ${arg}`)
  }
  if (!opts.home) return fail('home is required')
  if (opts.workspaceFromCwd && !opts.workspace) {
    opts.workspace = workspaceFromCwd(cwd) || ''
  }
  return { ok: true, ...opts }
}

function checkName(name) {
  const value = String(name ?? '').trim()
  if (!NAME_RE.test(value) || value.length > 64) return fail('name must be kebab-case')
  return { ok: true, name: value }
}

function layerDir(scope, opts) {
  if (scope === 'person') return join(opts.home, 'memory')
  if (scope === 'workspace') {
    if (!opts.workspace) return undefined
    return join(opts.workspace, '.agent-os', 'memory')
  }
  return undefined
}

function notePath(dir, name) {
  return join(dir, `${name}.md`)
}

function refuseSymlink(file) {
  if (!existsSync(file)) return undefined
  try {
    if (lstatSync(file).isSymbolicLink()) return fail('memory path is a symlink')
  } catch {
    return fail('cannot read memory file')
  }
  return undefined
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
}

function readNote(dir, name) {
  const file = notePath(dir, name)
  const link = refuseSymlink(file)
  if (link) return link
  if (!existsSync(file)) return { ok: true, missing: true }
  if (!inside(dir, file)) return fail('memory path escapes its folder')
  try {
    return { ok: true, text: readFileSync(file, 'utf8') }
  } catch {
    return fail('cannot read memory file')
  }
}

function writeNote(dir, name, content) {
  const file = notePath(dir, name)
  const link = refuseSymlink(file)
  if (link) return link
  if (existsSync(dir) && !insideOrMissing(dir, file)) return fail('memory path escapes its folder')
  ensureDir(dir)
  try {
    if (lstatSync(dir).isSymbolicLink()) return fail('memory folder is a symlink')
  } catch {
    return fail('cannot write memory file')
  }
  if (existsSync(file) && !inside(dir, file)) return fail('memory path escapes its folder')
  const tmp = `${file}.tmp`
  writeFileSync(tmp, content, { mode: 0o600 })
  renameSync(tmp, file)
  return { ok: true, path: file }
}

function listNotes(dir) {
  if (!dir || !existsSync(dir)) return []
  const names = []
  let entries
  try { entries = readdirSync(dir) } catch { return [] }
  for (const file of entries.sort()) {
    if (!file.endsWith('.md')) continue
    const name = file.slice(0, -3)
    if (!NAME_RE.test(name)) continue
    const path = join(dir, file)
    try {
      if (lstatSync(path).isSymbolicLink()) continue
      if (!inside(dir, path)) continue
    } catch { continue }
    names.push(name)
  }
  return names
}

function snippet(text, query) {
  const lower = text.toLowerCase()
  const at = lower.indexOf(query)
  if (at < 0) return text.slice(0, 160).replace(/\s+/g, ' ').trim()
  const start = Math.max(0, at - 40)
  return text.slice(start, start + 160).replace(/\s+/g, ' ').trim()
}

export function memoryRead(opts, args = {}) {
  const named = checkName(args.name)
  if (!named.ok) return named
  const scope = args.scope === undefined || args.scope === '' ? '' : String(args.scope)
  if (scope && !SCOPES.has(scope)) return fail('scope must be person, workspace, or thread')
  if (scope === 'thread') {
    return { ok: true, text: 'Thread notes stay in this conversation. Read them from the session, not from a file.' }
  }
  const scopes = scope ? [scope] : FILE_SCOPES
  const parts = []
  for (const layer of scopes) {
    const dir = layerDir(layer, opts)
    if (!dir) {
      if (scope === 'workspace') return fail('workspace memory is not bound for this thread')
      continue
    }
    const got = readNote(dir, named.name)
    if (!got.ok) return got
    if (!got.missing) parts.push(`## ${layer}\n${got.text.replace(/\s+$/, '')}`)
  }
  if (!parts.length) return { ok: true, text: `No ${scope || 'person or workspace'} note named ${named.name}.` }
  return { ok: true, text: parts.join('\n\n') }
}

export function memoryWrite(opts, args = {}) {
  const named = checkName(args.name)
  if (!named.ok) return named
  const scope = String(args.scope ?? '')
  if (!SCOPES.has(scope)) return fail('scope must be person, workspace, or thread')
  const content = String(args.content ?? '')
  if (!content.trim()) return fail('content is required')
  if (Buffer.byteLength(content) > NOTE_MAX_BYTES) return fail('note is too large')
  if (scope === 'thread') {
    return {
      ok: true,
      text: `Thread note ${named.name} stays in this conversation:\n${content.replace(/\s+$/, '')}`,
    }
  }
  const dir = layerDir(scope, opts)
  if (!dir) return fail('workspace memory is not bound for this thread')
  const wrote = writeNote(dir, named.name, content.endsWith('\n') ? content : `${content}\n`)
  if (!wrote.ok) return wrote
  return { ok: true, text: `Wrote ${scope} note ${named.name}.` }
}

export function memorySearch(opts, args = {}) {
  const query = String(args.query ?? '').trim().toLowerCase()
  if (!query) return fail('query is required')
  const scope = args.scope === undefined || args.scope === '' ? '' : String(args.scope)
  if (scope && !SCOPES.has(scope)) return fail('scope must be person, workspace, or thread')
  if (scope === 'thread') {
    return { ok: true, text: 'Thread notes stay in this conversation. Search this session, not a memory folder.' }
  }
  const scopes = scope ? [scope] : FILE_SCOPES
  const hits = []
  for (const layer of scopes) {
    const dir = layerDir(layer, opts)
    if (!dir) {
      if (scope === 'workspace') return fail('workspace memory is not bound for this thread')
      continue
    }
    for (const name of listNotes(dir)) {
      const got = readNote(dir, name)
      if (!got.ok || got.missing) continue
      if (name.includes(query) || got.text.toLowerCase().includes(query)) {
        hits.push(`- ${layer}/${name}: ${snippet(got.text, query)}`)
      }
    }
  }
  if (!hits.length) return { ok: true, text: 'No matching notes.' }
  return { ok: true, text: hits.join('\n') }
}

export const TOOLS = [
  {
    name: 'memory_read',
    description: 'Read a memory note. scope is person, workspace, or thread; omit scope to read person and workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'kebab-case note name' },
        scope: { type: 'string', enum: ['person', 'workspace', 'thread'] },
      },
      required: ['name'],
    },
  },
  {
    name: 'memory_write',
    description: 'Write a memory note to the named layer. workspace writes only inside this thread\'s workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'kebab-case note name' },
        scope: { type: 'string', enum: ['person', 'workspace', 'thread'] },
        content: { type: 'string', description: 'Markdown note body' },
      },
      required: ['name', 'scope', 'content'],
    },
  },
  {
    name: 'memory_search',
    description: 'Search person and workspace memory notes. scope thread looks in this conversation only.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        scope: { type: 'string', enum: ['person', 'workspace', 'thread'] },
      },
      required: ['query'],
    },
  },
]

function toolResult(got) {
  if (!got.ok) {
    return { content: [{ type: 'text', text: got.message }], isError: true }
  }
  return { content: [{ type: 'text', text: got.text }] }
}

export function handleRpc(opts, message) {
  if (!message || typeof message !== 'object') return undefined
  const { id, method, params } = message
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return undefined
  if (method === 'initialize') {
    const requested = params?.protocolVersion
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: typeof requested === 'string' ? requested : '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'agent-os-memory', version: '1.0.0' },
      },
    }
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
  }
  if (method === 'tools/call') {
    const name = params?.name
    const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}
    let got
    if (name === 'memory_read') got = memoryRead(opts, args)
    else if (name === 'memory_write') got = memoryWrite(opts, args)
    else if (name === 'memory_search') got = memorySearch(opts, args)
    else got = fail(`unknown tool ${name}`)
    return { jsonrpc: '2.0', id, result: toolResult(got) }
  }
  if (id === undefined) return undefined
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
}

function writeMessage(message) {
  stdout.write(`${JSON.stringify(message)}\n`)
}

export function serveStdio(opts) {
  let buf = ''
  stdin.setEncoding('utf8')
  stdin.on('data', (chunk) => {
    buf += chunk
    for (;;) {
      if (buf.startsWith('Content-Length:')) {
        const split = buf.indexOf('\r\n\r\n')
        if (split < 0) return
        const header = buf.slice(0, split)
        const match = header.match(/Content-Length:\s*(\d+)/i)
        if (!match) { buf = ''; return }
        const length = Number(match[1])
        const start = split + 4
        if (buf.length < start + length) return
        const body = buf.slice(start, start + length)
        buf = buf.slice(start + length)
        try {
          const reply = handleRpc(opts, JSON.parse(body))
          if (reply) {
            const payload = JSON.stringify(reply)
            stdout.write(`Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`)
          }
        } catch { /* ignore a bad frame */ }
        continue
      }
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      try {
        const reply = handleRpc(opts, JSON.parse(line))
        if (reply) writeMessage(reply)
      } catch { /* ignore a bad line */ }
    }
  })
}

function isMain() {
  try {
    const launched = process.argv[1] ? resolve(process.argv[1]) : ''
    return Boolean(launched) && import.meta.url === pathToFileURL(launched).href
  } catch {
    return false
  }
}

if (isMain()) {
  const parsed = parseArgs(process.argv.slice(2))
  if (!parsed.ok) {
    console.error(`agent-os-memory: ${parsed.message}`)
    process.exit(1)
  }
  serveStdio(parsed)
}
