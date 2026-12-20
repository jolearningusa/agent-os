// W4 conversation nesting and specialist names.
// Spec: docs/dsh_specs/dsh-workspaces-specialists.md (W4)
//
// sessions.mjs still skips sub-agent logs so workspace thread counts stay
// parent threads. This reader lists those logs, names each thread's
// specialist, and nests children under their parent.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { logLines, newestLog } from './sessions.mjs'
import { listSpecialists } from './specialists.mjs'

function safeList(dir) {
  try { return readdirSync(dir) } catch { return [] }
}

const firstText = (content) => (Array.isArray(content) ? content : [])
  .find((b) => b?.type === 'text' && typeof b.text === 'string')?.text

function isSubagent(header) {
  return header.origin === 'subagent' || Boolean(header.parentSession && header.delegationDepth > 0)
}

/** Workspace slug used in preset ids: `/workspace` → `workspace`, `/workspace/taxes` → `taxes`. */
export function workspaceSlug(containerPath) {
  if (containerPath === '/workspace') return 'workspace'
  if (typeof containerPath === 'string' && containerPath.startsWith('/workspace/')) {
    return containerPath.slice('/workspace/'.length).split('/')[0] || 'workspace'
  }
  return undefined
}

function specialistTitle(preset, listed) {
  if (!preset) return ''
  if (preset.startsWith('me--')) {
    const name = preset.slice(4)
    const row = listed.find((item) => item.layer === 'person' && item.name === name && !item.error)
    return row?.title || preset
  }
  const match = String(preset).match(/^ws-([a-z0-9-]+)--(.+)$/)
  if (match) {
    const row = listed.find((item) => item.workspace_slug === match[1] && item.name === match[2] && !item.error)
      ?? listed.find((item) => item.name === match[2] && !item.error)
    return row?.title || preset
  }
  return preset
}

/** One conversation row from a log, including sub-agent logs. */
export function summarizeDelegation(lines, listed = []) {
  let header
  try { header = JSON.parse(lines[0]) } catch { return undefined }
  if (!header || typeof header.id !== 'string') return undefined
  let title
  let firstPrompt
  let messages = 0
  let preset = typeof header.agentPreset === 'string' ? header.agentPreset : ''
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    if (!line.includes('"session/title"') && !line.includes('"user/message"') && !line.includes('"agent-preset/selected"')) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (event.type === 'session/title' && typeof event.data?.title === 'string') title = event.data.title
    if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
      messages++
      firstPrompt ??= firstText(event.data.content)
    }
    if (event.type === 'agent-preset/selected' && typeof event.data?.agentPreset === 'string') {
      preset = event.data.agentPreset
    }
  }
  const fallback = firstPrompt?.trim().split(/\s+/).slice(0, 8).join(' ')
  const sub = isSubagent(header)
  return {
    id: header.id,
    title: title ?? (fallback || 'New conversation'),
    cwd: header.cwd ?? null,
    messages,
    created_at: Number.isFinite(header.createdAt) ? new Date(header.createdAt).toISOString() : null,
    origin: sub ? 'subagent' : (header.origin ?? null),
    parent_id: typeof header.parentSession === 'string' ? header.parentSession : null,
    preset: preset || null,
    specialist: specialistTitle(preset, listed) || null,
    children: [],
  }
}

function readAllRows(home, listed) {
  const root = join(home, 'sessions')
  const rows = []
  for (const project of safeList(root)) {
    for (const session of safeList(join(root, project))) {
      const found = newestLog(join(root, project, session))
      if (!found) continue
      let st
      try { st = statSync(found.path) } catch { continue }
      try {
        const row = summarizeDelegation(logLines(readFileSync(found.path), found.zstd), listed)
        if (row) rows.push({ ...row, source: 'dsh', updated_at: new Date(st.mtimeMs).toISOString() })
      } catch {
        // Skip unreadable logs; the parent index already logs those.
      }
    }
  }
  return rows
}

/**
 * Parent threads newest first, each with nested `children` sub-agent rows.
 * Orphan sub-agents whose parent log is missing stay as their own rows.
 */
export function nestConversations({ home, workspaceRoot, catalogDir, limit = 200 } = {}) {
  const listed = listSpecialists({ home, workspaceRoot, catalogDir })
  const rows = readAllRows(home, listed)
  const byId = new Map(rows.map((row) => [row.id, row]))
  const nested = new Set()
  for (const row of rows) {
    if (row.origin !== 'subagent' || !row.parent_id) continue
    const parent = byId.get(row.parent_id)
    if (!parent || parent.origin === 'subagent') continue
    parent.children.push(row)
    nested.add(row.id)
  }
  for (const row of rows) {
    row.children.sort((a, b) => b.updated_at.localeCompare(a.updated_at))
  }
  const top = rows.filter((row) => !nested.has(row.id))
  top.sort((a, b) => b.updated_at.localeCompare(a.updated_at))
  return top.slice(0, limit)
}
