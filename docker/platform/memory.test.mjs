// Tests for W6 layered memory: MCP tools, AC-10 workspace bind, specialist args.
//   node --test docker/platform/memory.test.mjs
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  handleRpc, memoryRead, memorySearch, memoryWrite, parseArgs, workspaceFromCwd,
} from './agent-os-memory.mjs'
import { renderSpecialistsPatch, saveSpecialist } from './specialists.mjs'
import { createWorkspace, seedHomeWorkspace, writeManifest } from './workspaces.mjs'

const serverPath = fileURLToPath(new URL('./agent-os-memory.mjs', import.meta.url))

function dirs() {
  const home = mkdtempSync(join(tmpdir(), 'mem-home-'))
  const taxes = mkdtempSync(join(tmpdir(), 'mem-taxes-'))
  const garden = mkdtempSync(join(tmpdir(), 'mem-garden-'))
  mkdirSync(join(home, 'memory'), { recursive: true })
  mkdirSync(join(taxes, '.agent-os', 'memory'), { recursive: true })
  mkdirSync(join(garden, '.agent-os', 'memory'), { recursive: true })
  return { home, taxes, garden }
}

test('workspaceFromCwd keeps writes under /workspace/<slug>', () => {
  assert.equal(workspaceFromCwd('/workspace/taxes/forms'), '/workspace/taxes')
  assert.equal(workspaceFromCwd('/workspace'), '/workspace')
  assert.equal(workspaceFromCwd('/tmp/elsewhere'), undefined)
})

test('parseArgs binds home and workspace and refuses unknown flags', () => {
  const parsed = parseArgs(['--home', '/data/dsh-home', '--workspace', '/workspace/taxes'])
  assert.equal(parsed.ok, true)
  assert.equal(parsed.home, '/data/dsh-home')
  assert.equal(parsed.workspace, '/workspace/taxes')
  assert.equal(parseArgs(['--home', '/h', '--nope']).ok, false)
})

test('memory_write scope workspace writes only inside the bound workspace (AC-10)', () => {
  const { home, taxes, garden } = dirs()
  const opts = { home, workspace: taxes }
  const wrote = memoryWrite(opts, { name: 'filing-deadline', scope: 'workspace', content: 'April 15' })
  assert.equal(wrote.ok, true, wrote.message)
  const file = join(taxes, '.agent-os', 'memory', 'filing-deadline.md')
  assert.equal(existsSync(file), true)
  assert.match(readFileSync(file, 'utf8'), /April 15/)
  assert.equal(existsSync(join(garden, '.agent-os', 'memory', 'filing-deadline.md')), false)
  assert.equal(existsSync(join(home, 'memory', 'filing-deadline.md')), false)
})

test('workspace write without a bound workspace is refused and a path name cannot escape', () => {
  const { home, taxes, garden } = dirs()
  const unbound = memoryWrite({ home, workspace: '' }, { name: 'secret', scope: 'workspace', content: 'nope' })
  assert.equal(unbound.ok, false)
  const escape = memoryWrite({ home, workspace: taxes }, { name: '../garden/stolen', scope: 'workspace', content: 'nope' })
  assert.equal(escape.ok, false)
  assert.equal(existsSync(join(garden, '.agent-os', 'memory', 'stolen.md')), false)
  const traversal = memoryWrite({ home, workspace: taxes }, { name: '..', scope: 'workspace', content: 'nope' })
  assert.equal(traversal.ok, false)
})

test('person notes stay in the person folder; thread writes create no file', () => {
  const { home, taxes } = dirs()
  const opts = { home, workspace: taxes }
  assert.equal(memoryWrite(opts, { name: 'tea', scope: 'person', content: 'oolong' }).ok, true)
  assert.match(readFileSync(join(home, 'memory', 'tea.md'), 'utf8'), /oolong/)
  const thread = memoryWrite(opts, { name: 'scratch', scope: 'thread', content: 'only this chat' })
  assert.equal(thread.ok, true)
  assert.match(thread.text, /only this chat/)
  assert.equal(existsSync(join(home, 'memory', 'scratch.md')), false)
  assert.equal(existsSync(join(taxes, '.agent-os', 'memory', 'scratch.md')), false)
  const read = memoryRead(opts, { name: 'tea' })
  assert.match(read.text, /oolong/)
  const search = memorySearch(opts, { query: 'oolong' })
  assert.match(search.text, /person\/tea/)
})

test('symlink notes are refused', () => {
  const { home, taxes } = dirs()
  const target = join(home, 'outside.md')
  writeFileSync(target, 'secret\n')
  symlinkSync(target, join(taxes, '.agent-os', 'memory', 'linked.md'))
  const wrote = memoryWrite({ home, workspace: taxes }, { name: 'linked', scope: 'workspace', content: 'overwrite' })
  assert.equal(wrote.ok, false)
  assert.equal(readFileSync(target, 'utf8'), 'secret\n')
})

test('MCP initialize and tools/call speak newline JSON', async () => {
  const { home, taxes } = dirs()
  const child = spawn(process.execPath, [serverPath, '--home', home, '--workspace', taxes], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const pending = new Map()
  let buf = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buf += chunk
    for (;;) {
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      if (!line.trim()) continue
      const msg = JSON.parse(line)
      const wait = pending.get(msg.id)
      if (wait) { pending.delete(msg.id); wait(msg) }
    }
  })
  const rpc = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout ${method}`)), 5000)
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg) })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
    assert.equal(init.result.serverInfo.name, 'agent-os-memory')
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    const listed = await rpc(2, 'tools/list', {})
    assert.deepEqual(listed.result.tools.map((tool) => tool.name).sort(), ['memory_read', 'memory_search', 'memory_write'])
    const wrote = await rpc(3, 'tools/call', {
      name: 'memory_write',
      arguments: { name: 'due-date', scope: 'workspace', content: 'Friday' },
    })
    assert.equal(wrote.result.isError, undefined)
    assert.equal(existsSync(join(taxes, '.agent-os', 'memory', 'due-date.md')), true)
    const read = await rpc(4, 'tools/call', { name: 'memory_read', arguments: { name: 'due-date', scope: 'workspace' } })
    assert.match(read.result.content[0].text, /Friday/)
  } finally {
    child.kill()
  }
})

test('specialist render binds memory to the workspace path (AC-10)', () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  const root = mkdtempSync(join(tmpdir(), 'root-'))
  seedHomeWorkspace(home, root)
  const taxes = createWorkspace({ home, workspaceRoot: root, title: 'Household taxes 2026' })
  writeManifest(join(root, 'household-taxes-2026'), {
    version: 1, title: 'Household taxes 2026', inherit: 'person',
    mcp: { allow: ['memory'] },
    specialists: { default: 'tax-assistant', items: ['specialist.tax-assistant.yaml'] },
  })
  saveSpecialist({
    home, workspaceRoot: root, catalogDir: '', name: 'tax-assistant', title: 'Tax assistant',
    persona: 'Tax', mcp_allow: 'memory', workspace_id: taxes.id, action: 'save',
  })
  saveSpecialist({
    home, workspaceRoot: root, catalogDir: '', name: 'helper', title: 'Helper',
    persona: 'Help', mcp_allow: 'memory', action: 'save',
  })
  const rendered = renderSpecialistsPatch({ home, workspaceRoot: root, catalogDir: '' })
  assert.equal(rendered.ok, true)
  const taxesBlock = rendered.text.split('id: preset-ws-household-taxes-2026--tax-assistant')[1]?.split('id: preset-')[0] ?? ''
  assert.match(taxesBlock, /agent-os-memory/)
  assert.match(taxesBlock, /--workspace/)
  assert.match(taxesBlock, /\/workspace\/household-taxes-2026/)
  assert.equal(taxesBlock.includes('--workspace-from-cwd'), false)
  const helper = rendered.text.split('id: preset-me--helper')[1]?.split('id: preset-')[0] ?? ''
  assert.match(helper, /--workspace-from-cwd/)
  assert.equal(rendered.text.includes('!!js'), false)
  const listed = handleRpc({ home, workspace: join(root, 'household-taxes-2026') }, {
    jsonrpc: '2.0', id: 1, method: 'tools/list',
  })
  assert.equal(listed.result.tools.length, 3)
})
