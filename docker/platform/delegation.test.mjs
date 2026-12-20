// Tests for W4 conversation nesting, specialist names, and icon routes.
//   node --test docker/platform/delegation.test.mjs
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import zlib from 'node:zlib'
import { nestConversations, summarizeDelegation } from './delegation.mjs'
import { saveSpecialist } from './specialists.mjs'
import { dshWorkspaceIcon, dshWorkspaceList } from './workspace-icons.mjs'
import { seedHomeWorkspace, writeManifest } from './workspaces.mjs'

const header = (id, extra = {}) => ({
  type: 'session', version: 4, id, createdAt: Date.UTC(2026, 11, 1), cwd: '/workspace/home',
  isSeeded: false, delegationDepth: 0, ...extra,
})
const prompt = (text) => ({ type: 'user/message', data: { content: [{ type: 'text', text }], source: { kind: 'user' } } })
const title = (text) => ({ type: 'session/title', data: { title: text, messageSeqs: [1], source: { kind: 'fallback' } } })
const selected = (agentPreset) => ({ type: 'agent-preset/selected', data: { agentPreset } })
const jsonl = (events) => events.map((e) => JSON.stringify(e)).join('\n') + '\n'

function writeSession(home, id, events, { project = '--workspace-home--' } = {}) {
  const dir = join(home, 'sessions', project, id)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(file, zlib.zstdCompressSync(jsonl(events)))
  return file
}

test('summarizeDelegation reads the specialist from the header and later selection', () => {
  const listed = [{ layer: 'person', name: 'tax-assistant', title: 'Tax assistant', error: null }]
  const first = summarizeDelegation([
    JSON.stringify(header('p1', { agentPreset: 'me--tax-assistant' })),
    JSON.stringify(title('Taxes')),
  ], listed)
  assert.equal(first.specialist, 'Tax assistant')
  assert.equal(first.preset, 'me--tax-assistant')
  const switched = summarizeDelegation([
    JSON.stringify(header('p1', { agentPreset: 'standard' })),
    JSON.stringify(selected('me--tax-assistant')),
  ], listed)
  assert.equal(switched.preset, 'me--tax-assistant')
  assert.equal(switched.specialist, 'Tax assistant')
})

test('nestConversations nests a sub-agent under its parent (AC-7)', () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  const root = mkdtempSync(join(tmpdir(), 'root-'))
  seedHomeWorkspace(home, root)
  saveSpecialist({
    home, workspaceRoot: root, name: 'tax-assistant', title: 'Tax assistant', action: 'save',
  })
  writeSession(home, 'parent', [
    header('parent', { agentPreset: 'me--tax-assistant' }),
    prompt('Prepare the household return'),
    title('Household taxes'),
  ])
  writeSession(home, 'child', [
    header('child', {
      origin: 'subagent', parentSession: 'parent', delegationDepth: 1, agentPreset: 'me--tax-assistant',
    }),
    prompt('Look up the form'),
    title('Form lookup'),
  ])
  writeSession(home, 'orphan', [
    header('orphan', { origin: 'subagent', parentSession: 'missing', delegationDepth: 1 }),
    title('Lost child'),
  ])

  const rows = nestConversations({ home, workspaceRoot: root, catalogDir: '' })
  const parent = rows.find((row) => row.id === 'parent')
  assert.ok(parent)
  assert.equal(parent.specialist, 'Tax assistant')
  assert.equal(parent.children.length, 1)
  assert.equal(parent.children[0].id, 'child')
  assert.equal(parent.children[0].origin, 'subagent')
  assert.equal(parent.children[0].parent_id, 'parent')
  const orphan = rows.find((row) => row.id === 'orphan')
  assert.ok(orphan, 'orphan sub-agent stays on the list')
  assert.equal(orphan.origin, 'subagent')
  assert.ok(!JSON.stringify(rows).includes('Look up the form'), 'no prompt text beyond the title')
})

test('dsh workspace list and icon read only this home (W4 sidebar)', () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  const root = mkdtempSync(join(tmpdir(), 'root-'))
  const id = seedHomeWorkspace(home, root)
  writeManifest(join(root, 'home'), { version: 1, title: 'Home', icon: '🏠', inherit: 'person' })
  const listed = dshWorkspaceList({ home, workspaceRoot: root, catalogDir: '' })
  assert.equal(listed.length, 1)
  assert.equal(listed[0].id, id)
  assert.equal(listed[0].path, '/workspace/home')
  assert.equal(listed[0].icon, '🏠')
  assert.equal(listed[0].icon_kind, 'emoji')
  assert.equal(dshWorkspaceIcon(id, { home, workspaceRoot: root, catalogDir: '' }), undefined)

  const png = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  )
  writeFileSync(join(root, 'home', 'icon.png'), png)
  writeManifest(join(root, 'home'), { version: 1, title: 'Home', icon: 'icon.png', inherit: 'person' })
  const fileIcon = dshWorkspaceIcon(id, { home, workspaceRoot: root, catalogDir: '' })
  assert.equal(fileIcon.type, 'image/png')
  assert.equal(dshWorkspaceIcon('not-a-uuid', { home, workspaceRoot: root, catalogDir: '' }), undefined)
})
