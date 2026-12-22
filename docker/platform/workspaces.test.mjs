// Tests for W1 workspaces: manifests, userd APIs, gate pages, icons, grouping.
//   node --test docker/platform/workspaces.test.mjs
import assert from 'node:assert/strict'
import { createSign, generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { conversationsPage, start as startGate } from '../access-gate/gate.mjs'
import { createUserd } from './userd.mjs'
import {
  addWorkspaceRepo, agentsMd, createWorkspace, detectToolchains, detectWorkspaceToolchains,
  listWorkspaces, loadIcon, parseManifestYaml, readManifest, sanitizeSvg, saveWorkspaceSkill,
  seedHomeWorkspace, setWorkspacePlugin, updateWorkspace, validateManifest, winningSkill, writeManifest,
} from './workspaces.mjs'

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)))
const closers = []
after(() => closers.forEach((c) => c()))

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

function person() {
  const usersDir = mkdtempSync(join(tmpdir(), 'ws-'))
  const started = []
  const docker = new Proxy({}, { get: (_, name) => async (...args) => { started.push(name, args[0]) } })
  const u = createUserd({
    token: 't', usersDir, image: 'img', maxRunning: 2, idleMs: 60000, cpus: 1, memoryMb: 512, pids: 64, attach: [],
    modelProxyUrl: 'http://p', modelProxySecret: 's', publicUrl: '', trustedHosts: '', allowedEmails: [], usageFile: '',
    ollamaModel: '', ollamaContext: '16384', catalogDir: '',
  }, docker, () => {})
  return { u, usersDir, started }
}

test('restricted YAML reads the spec example and rejects tags and unknown fields', () => {
  const text = `version: 1
title: Household taxes 2026
icon: icons/taxes.png
color: '#2f6f4f'
model: ollama/qwen3:8b
inherit: person
skills:
  allow: [spec-writer]
  deny: []
plugins:
  allow: [household-paperwork]
harness_plugins:
  - name: '@deepseek-ai/dsh-skill-office'
mcp:
  allow: [memory]
specialists:
  default: tax-assistant
  items:
    - specialist.tax-assistant.yaml
    - catalog:researcher
`
  const parsed = parseManifestYaml(text)
  assert.equal(parsed.ok, true, parsed.message)
  const valid = validateManifest(parsed.value)
  assert.equal(valid.ok, true, valid.message)
  assert.equal(valid.value.title, 'Household taxes 2026')
  assert.deepEqual(valid.value.skills.allow, ['spec-writer'])
  assert.equal(parseManifestYaml('version: 1\ntitle: x\nfoo: !!js 1\n').ok, false)
  assert.equal(validateManifest({ version: 1, title: 'x', extra: true }).ok, false)
  assert.equal(validateManifest({ version: 1, title: 'x', extra: true }).path, 'extra')
})

test('a new person is seeded at /workspace/home; an existing /workspace registry is kept', () => {
  const { u, usersDir } = person()
  const id = u.registry.create('alice-test@example.com')
  const home = join(usersDir, id, 'home')
  const root = join(usersDir, id, 'workspace')
  const seeded = JSON.parse(readFileSync(join(home, 'storages', 'workspace.json'), 'utf8'))
  const first = Object.values(seeded.tables.workspaces)[0]
  assert.equal(first.path, '/workspace/home')
  assert.equal(first.title, 'Home')
  assert.equal(readManifest(join(root, 'home')).manifest.title, 'Home')

  const oldHome = mkdtempSync(join(tmpdir(), 'old-home-'))
  const oldRoot = mkdtempSync(join(tmpdir(), 'old-ws-'))
  mkdirSync(join(oldHome, 'storages'), { recursive: true })
  writeFileSync(join(oldHome, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: { 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa': { path: '/workspace', title: 'workspace', sessionIds: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' } } },
  }))
  const listed = listWorkspaces({ home: oldHome, workspaceRoot: oldRoot, conversations: [{ cwd: '/workspace' }] })
  assert.equal(listed[0].path, '/workspace')
  assert.equal(listed[0].threads, 1)
})

test('create writes the folder, registry row and manifest; list counts threads', () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  const root = mkdtempSync(join(tmpdir(), 'root-'))
  seedHomeWorkspace(home, root)
  const made = createWorkspace({ home, workspaceRoot: root, title: 'Household taxes 2026', icon: '🧾' })
  assert.equal(made.path, '/workspace/household-taxes-2026')
  const listed = listWorkspaces({
    home, workspaceRoot: root,
    conversations: [{ cwd: '/workspace/household-taxes-2026' }, { cwd: '/workspace/home' }],
  })
  const taxes = listed.find((w) => w.path === made.path)
  assert.equal(taxes.title, 'Household taxes 2026')
  assert.equal(taxes.icon, '🧾')
  assert.equal(taxes.threads, 1)
  const saved = updateWorkspace({ home, workspaceRoot: root, id: made.id, title: 'Taxes', icon: '🧾', color: '#2f6f4f' })
  assert.equal(saved.title, 'Taxes')
  assert.equal(readManifest(join(root, 'household-taxes-2026')).manifest.color, '#2f6f4f')
})

test('an invalid manifest lists the workspace and reports the field path', () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  const root = mkdtempSync(join(tmpdir(), 'root-'))
  seedHomeWorkspace(home, root)
  writeFileSync(join(root, 'home', '.agent-os', 'workspace.yaml'), 'version: 1\ntitle: Home\nnope: 1\n')
  const listed = listWorkspaces({ home, workspaceRoot: root, conversations: [] })
  assert.equal(listed[0].error.path, 'nope')
  assert.equal(listed[0].title, 'Home')
})

test('icons stay inside the workspace, check type and size, and sanitize SVG', () => {
  const root = mkdtempSync(join(tmpdir(), 'icons-'))
  mkdirSync(join(root, 'icons'))
  writeFileSync(join(root, 'icons', 'ok.png'), PNG)
  const ok = loadIcon({ workspaceDir: root, icon: 'icons/ok.png' })
  assert.equal(ok.type, 'image/png')
  writeFileSync(join(root, 'icons', 'big.png'), Buffer.concat([PNG, Buffer.alloc(256 * 1024)]))
  assert.equal(loadIcon({ workspaceDir: root, icon: 'icons/big.png' }), undefined)
  writeFileSync(join(root, 'icons', 'x.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect onclick="x()"/></svg>')
  const svg = loadIcon({ workspaceDir: root, icon: 'icons/x.svg' })
  assert.equal(svg.type, 'image/svg+xml')
  assert.equal(svg.body.toString('utf8').includes('script'), false)
  assert.equal(svg.body.toString('utf8').includes('onclick'), false)
  assert.equal(loadIcon({ workspaceDir: root, icon: '../ok.png' }), undefined)
  assert.match(sanitizeSvg('<svg onload="x()"><script>1</script></svg>'), /<svg/)
})

test('userd lists and creates only the asking person\'s workspaces and starts no container', async () => {
  const { u, usersDir, started } = person()
  const alice = u.registry.create('alice-test@example.com')
  u.registry.create('bob-test@example.com')
  const port = await listen(u.server)
  closers.push(() => u.server.close())
  const call = (path, body, token = 't') => fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST', body: JSON.stringify(body), headers: { authorization: `Bearer ${token}` },
  })
  const listed = await (await call('/workspaces/list', { email: 'alice-test@example.com' })).json()
  assert.equal(listed.workspaces.length, 1)
  assert.equal(listed.workspaces[0].path, '/workspace/home')
  const created = await (await call('/workspaces', { email: 'alice-test@example.com', title: 'Garden', icon: '🌱' })).json()
  assert.equal(created.path, '/workspace/garden')
  const again = await (await call('/workspaces/list', { email: 'alice-test@example.com' })).json()
  assert.equal(again.workspaces.length, 2)
  const bob = await (await call('/workspaces/list', { email: 'bob-test@example.com' })).json()
  assert.equal(bob.workspaces.length, 1)
  assert.deepEqual(started, [], 'listing and creating never touch Docker')
  assert.equal((await call('/workspaces/list', { email: 'alice-test@example.com' }, 'wrong')).status, 401)
  writeManifest(join(usersDir, alice, 'workspace', 'home'), { version: 1, title: 'Home', icon: 'icons/ok.png' })
  mkdirSync(join(usersDir, alice, 'workspace', 'home', 'icons'), { recursive: true })
  writeFileSync(join(usersDir, alice, 'workspace', 'home', 'icons', 'ok.png'), PNG)
  const icon = await call('/workspaces/icon', { email: 'alice-test@example.com', id: listed.workspaces[0].id })
  assert.equal(icon.status, 200)
  assert.equal(icon.headers.get('content-type'), 'image/png')
})

test('gate workspaces page lists, creates, escapes, and groups conversations', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1' }
  const jwt = (email) => {
    const now = Math.floor(Date.now() / 1000)
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1' })).toString('base64url')
    const b = Buffer.from(JSON.stringify({ iss: 'https://team.example', aud: ['aud'], email, exp: now + 300 })).toString('base64url')
    return `${h}.${b}.${createSign('RSA-SHA256').update(`${h}.${b}`).sign(privateKey).toString('base64url')}`
  }
  const certs = http.createServer((req, res) => res.end(JSON.stringify({ keys: [jwk] })))
  const spaces = [{
    id: '11111111-1111-4111-8111-111111111111', title: '<Home>', icon: '🏠', icon_kind: 'emoji',
    threads: 1, default_specialist: null, path: '/workspace/home', error: { path: 'icon', message: 'bad' },
  }, {
    id: '22222222-2222-4222-8222-222222222222', title: 'Taxes', icon: '🧾', icon_kind: 'emoji',
    threads: 0, default_specialist: null, path: '/workspace/taxes', error: null,
    workspace_skills: [{ name: 'tax-notes', description: 'workspace notes' }],
    inherited_skills: [{ name: 'spec-writer', description: 'catalog', layer: 'catalog' }],
    catalog_plugins: [{ name: 'household-paperwork', skills: ['paper-notes'], on: false }],
    kind: 'coding', repos: [{ name: 'web', url: 'https://github.com/a/web.git', branch: 'main' }],
    toolchains: ['node'], lsp: 'auto',
  }]
  const createCalls = []
  const repoCalls = []
  const fakeUserd = http.createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    const parsed = JSON.parse(body || '{}')
    if (parsed.email === 'eve-test@example.com') { res.statusCode = 403; return res.end('{"error":"not_invited"}') }
    if (req.url === '/workspaces') { createCalls.push(parsed); return res.end(JSON.stringify({ id: 'x', path: '/workspace/garden', title: parsed.title })) }
    if (req.url === '/workspaces/repo') { repoCalls.push(parsed); return res.end(JSON.stringify({ ok: true, clone: 'pending' })) }
    if (req.url === '/workspaces/update') return res.end(JSON.stringify({ id: parsed.id, title: parsed.title }))
    if (req.url === '/workspaces/skill' || req.url === '/workspaces/plugin') return res.end(JSON.stringify({ ok: true }))
    if (req.url === '/conversations') {
      return res.end(JSON.stringify({ conversations: [{ id: 'a1', title: 'Alice only', cwd: '/workspace/home', messages: 2, source: 'dsh', updated_at: '2026-12-15T08:00:00.000Z' }] }))
    }
    res.end(JSON.stringify({ id: 'uaaaaaaaaaaaa', workspaces: spaces }))
  })
  const [certsPort, userdPort] = [await listen(certs), await listen(fakeUserd)]
  const gate = startGate({
    listenPort: 0, upstreamHost: 'unused', upstreamPort: 1, teamDomain: 'team.example', audience: 'aud', emailDomain: 'example.com',
    credentialsFile: '/nonexistent', certsUrl: `http://127.0.0.1:${certsPort}/`, userdUrl: `http://127.0.0.1:${userdPort}`, userdToken: 't',
  })
  await new Promise((r) => gate.once('listening', r))
  closers.push(() => { gate.close(); certs.close(); fakeUserd.close() })
  const headers = (email, extra = {}) => ({ 'cf-access-jwt-assertion': jwt(email), ...extra })
  const page = await fetch(`http://127.0.0.1:${gate.address().port}/m/workspaces`, { headers: headers('alice-test@example.com', { accept: 'text/html' }) })
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.match(html, /settings file has an error \(icon\)/)
  assert.match(html, /&#60;Home&#62;/)
  assert.ok(!html.includes('<Home>'))
  assert.match(html, /Default specialist/)
  assert.match(html, /name="mcp_allow"/)
  assert.match(html, /tax-notes/)
  assert.match(html, /Save skill/)
  assert.match(html, /Override/)
  assert.match(html, /household-paperwork/)
  assert.match(html, /Turn on/)
  // CW2: the coding card, both forms and the fail-closed clone hint.
  assert.match(html, /New coding workspace/)
  assert.match(html, /Add repository/)
  assert.match(html, /Cloning waits for GitHub Connect/)
  assert.match(html, /coding workspace/)
  assert.match(html, /name="repos"/)
  assert.match(html, /Toolchains: node/)
  assert.match(html, /value="web"/)
  const skillSave = await fetch(`http://127.0.0.1:${gate.address().port}/m/workspaces`, {
    method: 'POST',
    headers: headers('alice-test@example.com', { 'content-type': 'application/x-www-form-urlencoded', origin: `http://127.0.0.1:${gate.address().port}` }),
    body: 'action=skill-save&id=22222222-2222-4222-8222-222222222222&name=tax-notes&description=n&body=b',
    redirect: 'manual',
  })
  assert.equal(skillSave.status, 303)
  const json = await fetch(`http://127.0.0.1:${gate.address().port}/m/workspaces`, { headers: headers('alice-test@example.com', { accept: 'application/json' }) })
  assert.equal((await json.json()).workspaces[0].path, '/workspace/home')
  const created = await fetch(`http://127.0.0.1:${gate.address().port}/m/workspaces`, {
    method: 'POST',
    headers: headers('alice-test@example.com', { 'content-type': 'application/x-www-form-urlencoded', origin: `http://127.0.0.1:${gate.address().port}` }),
    body: 'action=create&title=Garden&icon=🌱',
    redirect: 'manual',
  })
  assert.equal(created.status, 303)
  // CW2: the coding form sends kind + parsed repos, repo-add goes to its own
  // userd route, and both redirect with a GitHub Connect notice.
  const coding = await fetch(`http://127.0.0.1:${gate.address().port}/m/workspaces`, {
    method: 'POST',
    headers: headers('alice-test@example.com', { 'content-type': 'application/x-www-form-urlencoded', origin: `http://127.0.0.1:${gate.address().port}` }),
    body: 'action=create-coding&title=Web&repos=web%20https%3A%2F%2Fgithub.com%2Fa%2Fweb.git%20main&toolchains=node%2Cpython',
    redirect: 'manual',
  })
  assert.equal(coding.status, 303)
  assert.equal(coding.headers.get('location'), '/m/workspaces?notice=coding-created')
  const last = createCalls.at(-1)
  assert.equal(last.kind, 'coding')
  assert.deepEqual(last.repos, [{ name: 'web', url: 'https://github.com/a/web.git', branch: 'main' }])
  assert.deepEqual(last.toolchains, ['node', 'python'])
  const repoAdd = await fetch(`http://127.0.0.1:${gate.address().port}/m/workspaces`, {
    method: 'POST',
    headers: headers('alice-test@example.com', { 'content-type': 'application/x-www-form-urlencoded', origin: `http://127.0.0.1:${gate.address().port}` }),
    body: 'action=repo-add&id=22222222-2222-4222-8222-222222222222&name=api&url=https%3A%2F%2Fgithub.com%2Fa%2Fapi.git&branch=main',
    redirect: 'manual',
  })
  assert.equal(repoAdd.status, 303)
  assert.equal(repoAdd.headers.get('location'), '/m/workspaces?notice=repo-added')
  assert.equal(repoCalls.length, 1)
  assert.equal(repoCalls[0].action, 'add')
  assert.equal(repoCalls[0].name, 'api')
  const noticed = await fetch(`http://127.0.0.1:${gate.address().port}/m/workspaces?notice=repo-added`, {
    headers: headers('alice-test@example.com', { accept: 'text/html' }),
  })
  assert.match(await noticed.text(), /Repository recorded in the workspace manifest/)
  const conv = await fetch(`http://127.0.0.1:${gate.address().port}/m/conversations`, { headers: headers('alice-test@example.com', { accept: 'text/html' }) })
  const convHtml = await conv.text()
  assert.match(convHtml, /Alice only/)
  assert.match(convHtml, /🏠/)
  const index = await fetch(`http://127.0.0.1:${gate.address().port}/m/`, { headers: headers('alice-test@example.com') })
  assert.match(await index.text(), /href="\/m\/workspaces"/)
  assert.equal((await fetch(`http://127.0.0.1:${gate.address().port}/m/workspaces`)).status, 403)
})

function skillMd(name, description, body) {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`
}

test('workspace skills override the same name here and not in another workspace (AC-3)', () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  const root = mkdtempSync(join(tmpdir(), 'root-'))
  const catalog = mkdtempSync(join(tmpdir(), 'catalog-'))
  seedHomeWorkspace(home, root)
  mkdirSync(join(catalog, 'skills', 'spec-writer'), { recursive: true })
  writeFileSync(join(catalog, 'skills', 'spec-writer', 'SKILL.md'), skillMd('spec-writer', 'catalog copy', 'from catalog'))
  mkdirSync(join(home, '.catalog-skills'), { recursive: true })
  symlinkSync(join(catalog, 'skills', 'spec-writer'), join(home, '.catalog-skills', 'spec-writer'))
  mkdirSync(join(home, 'skills', 'spec-writer'), { recursive: true })
  writeFileSync(join(home, 'skills', 'spec-writer', 'SKILL.md'), skillMd('spec-writer', 'person copy', 'from person'))
  const taxes = createWorkspace({ home, workspaceRoot: root, title: 'Taxes' })
  const garden = createWorkspace({ home, workspaceRoot: root, title: 'Garden' })
  assert.equal(existsSync(join(root, 'taxes', '.dsh', 'skills')), true)
  const saved = saveWorkspaceSkill({
    home, workspaceRoot: root, catalogDir: catalog, id: taxes.id,
    name: 'spec-writer', description: 'workspace copy', body: 'from workspace', action: 'save',
  })
  assert.equal(saved.layer, 'workspace')
  const here = winningSkill({ name: 'spec-writer', workspaceDir: join(root, 'taxes'), home, catalogDir: catalog })
  const there = winningSkill({ name: 'spec-writer', workspaceDir: join(root, 'garden'), home, catalogDir: catalog })
  assert.equal(here.layer, 'workspace')
  assert.match(here.body, /from workspace/)
  assert.equal(there.layer, 'person')
  assert.match(there.body, /from person/)
  assert.match(readFileSync(join(home, 'skills', 'spec-writer', 'SKILL.md'), 'utf8'), /from person/)
  assert.match(readFileSync(join(catalog, 'skills', 'spec-writer', 'SKILL.md'), 'utf8'), /from catalog/)
  const listed = listWorkspaces({ home, workspaceRoot: root, catalogDir: catalog, conversations: [] })
  const taxRow = listed.find((w) => w.id === taxes.id)
  assert.equal(taxRow.workspace_skills[0].name, 'spec-writer')
  assert.equal(taxRow.inherited_skills.some((s) => s.name === 'spec-writer' && s.layer === 'person'), true)
  const bad = saveWorkspaceSkill({
    home, workspaceRoot: root, id: garden.id, name: '../escape', description: 'x', body: 'y', action: 'save',
  })
  assert.equal(bad.error, 'bad_request')
})

test('turning a catalog plugin on copies its skills into that workspace only', () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  const root = mkdtempSync(join(tmpdir(), 'root-'))
  const catalog = mkdtempSync(join(tmpdir(), 'catalog-'))
  seedHomeWorkspace(home, root)
  const plugin = join(catalog, 'plugins', 'household-paperwork')
  mkdirSync(join(plugin, '.claude-plugin'), { recursive: true })
  mkdirSync(join(plugin, 'skills', 'paper-notes'), { recursive: true })
  writeFileSync(join(plugin, '.claude-plugin', 'plugin.json'), '{"name":"household-paperwork"}\n')
  writeFileSync(join(plugin, 'skills', 'paper-notes', 'SKILL.md'), skillMd('paper-notes', 'plugin skill', 'from plugin'))
  const taxes = createWorkspace({ home, workspaceRoot: root, title: 'Taxes' })
  createWorkspace({ home, workspaceRoot: root, title: 'Garden' })
  const on = setWorkspacePlugin({ home, workspaceRoot: root, catalogDir: catalog, id: taxes.id, plugin: 'household-paperwork', on: true })
  assert.equal(on.on, true)
  assert.equal(readManifest(join(root, 'taxes')).manifest.plugins.allow.includes('household-paperwork'), true)
  assert.equal(existsSync(join(root, 'taxes', '.dsh', 'skills', 'paper-notes', 'SKILL.md')), true)
  assert.equal(existsSync(join(root, 'garden', '.dsh', 'skills', 'paper-notes', 'SKILL.md')), false)
  const listed = listWorkspaces({ home, workspaceRoot: root, catalogDir: catalog, conversations: [] })
  assert.equal(listed.find((w) => w.id === taxes.id).catalog_plugins[0].on, true)
  const off = setWorkspacePlugin({ home, workspaceRoot: root, catalogDir: catalog, id: taxes.id, plugin: 'household-paperwork', on: false })
  assert.equal(off.on, false)
  assert.equal(existsSync(join(root, 'taxes', '.dsh', 'skills', 'paper-notes', 'SKILL.md')), false)
})

test('userd saves a workspace skill for the asking person only', async () => {
  const { u, usersDir, started } = person()
  u.registry.create('alice-test@example.com')
  u.registry.create('bob-test@example.com')
  const port = await listen(u.server)
  closers.push(() => u.server.close())
  const call = (path, body) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST', body: JSON.stringify(body), headers: { authorization: 'Bearer t' },
  })
  const listed = await (await call('/workspaces/list', { email: 'alice-test@example.com' })).json()
  const id = listed.workspaces[0].id
  const saved = await call('/workspaces/skill', {
    email: 'alice-test@example.com', id, name: 'tax-notes', description: 'notes', body: 'keep totals', action: 'save',
  })
  assert.equal(saved.status, 200)
  const again = await (await call('/workspaces/list', { email: 'alice-test@example.com' })).json()
  assert.equal(again.workspaces[0].workspace_skills[0].name, 'tax-notes')
  const bob = await (await call('/workspaces/list', { email: 'bob-test@example.com' })).json()
  assert.equal((bob.workspaces[0].workspace_skills ?? []).length, 0)
  assert.deepEqual(started, [])
  const home = join(usersDir, listed.id, 'workspace', 'home', '.dsh', 'skills', 'tax-notes', 'SKILL.md')
  assert.match(readFileSync(home, 'utf8'), /keep totals/)
})

test('conversation page groups by workspace title', () => {
  const rows = [{ id: 'x', title: 'Talk', cwd: '/workspace/home', messages: 1, source: 'dsh', updated_at: '2026-12-15T08:00:00.000Z' }]
  const workspaces = [{ id: '11111111-1111-4111-8111-111111111111', title: 'Home', icon: '🏠', icon_kind: 'emoji', path: '/workspace/home' }]
  const res = { head: null, body: '', writeHead(status, headers) { this.head = { status, headers } }, end(text) { this.body = text } }
  conversationsPage({ headers: { accept: 'text/html' }, url: '/m/conversations' }, res, rows, workspaces)
  assert.match(res.body, /Home/)
  assert.match(res.body, /Talk/)
})

// ---- CW2 (docs/dsh_specs/dsh-coding-workspace.md) ---------------------------

const CW2_REPOS = [
  { name: 'web', url: 'https://github.com/a/web.git', branch: 'main' },
  { name: 'api', url: 'https://github.com/a/api.git' },
]

test('CW2: marker files imply toolchains and AGENTS.md names every repo', () => {
  assert.deepEqual(detectToolchains(['package.json', 'Cargo.toml']), ['node', 'rust'])
  assert.deepEqual(detectToolchains(['pyproject.toml', 'CMakeLists.txt', 'go.mod']), ['python', 'cpp'])
  assert.deepEqual(detectToolchains(['src/package.json']), ['node'])
  assert.deepEqual(detectToolchains(['README.md']), [])
  const text = agentsMd('Web app', CW2_REPOS)
  assert.match(text, /# Web app/)
  assert.match(text, /`web\/`/)
  assert.match(text, /`api\/`/)
  assert.match(text, /branch `main`/)
  assert.match(text, /Worktrees belong to that repository/)
  assert.ok(!text.includes('https://'), 'no URLs or credentials in AGENTS.md')
})

test('CW2: create writes the root AGENTS.md; add/remove repos stay in the manifest', () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  const root = mkdtempSync(join(tmpdir(), 'root-'))
  seedHomeWorkspace(home, root)
  const made = createWorkspace({ home, workspaceRoot: root, title: 'Web app', kind: 'coding', repos: CW2_REPOS })
  assert.equal(made.kind, 'coding')
  assert.deepEqual(made.repos, CW2_REPOS)
  assert.deepEqual(made.toolchains, [], 'no checkout yet, so detection is empty (CW4 clones)')
  const host = join(root, 'web-app')
  const agents = readFileSync(join(host, 'AGENTS.md'), 'utf8')
  assert.match(agents, /`web\/`/)
  assert.match(agents, /`api\/`/)
  assert.ok(!agents.includes('https://'))
  // A checked-out repo's markers are what CW4 would detect.
  mkdirSync(join(host, 'web'), { recursive: true })
  writeFileSync(join(host, 'web', 'package.json'), '{}')
  writeFileSync(join(host, 'web', 'pyproject.toml'), '')
  assert.deepEqual(detectWorkspaceToolchains(host, CW2_REPOS), ['node', 'python'])

  const added = addWorkspaceRepo({
    home, workspaceRoot: root, id: made.id, name: 'docs',
    url: 'https://github.com/a/docs.git', branch: 'dev',
  })
  assert.equal(added.clone, 'pending', 'CW2 does not clone')
  assert.deepEqual(added.repos.map((r) => r.name), ['web', 'api', 'docs'])
  assert.match(readFileSync(join(host, 'AGENTS.md'), 'utf8'), /`docs\/`/)
  const dup = addWorkspaceRepo({ home, workspaceRoot: root, id: made.id, name: 'web', url: 'https://github.com/a/web2.git' })
  assert.equal(dup.path, 'repos[3].name')
  const removed = addWorkspaceRepo({ home, workspaceRoot: root, id: made.id, name: 'api', action: 'remove' })
  assert.deepEqual(removed.repos.map((r) => r.name), ['web', 'docs'])
  const general = createWorkspace({ home, workspaceRoot: root, title: 'Notes' })
  const refused = addWorkspaceRepo({ home, workspaceRoot: root, id: general.id, name: 'x', url: 'https://github.com/a/x.git' })
  assert.match(refused.message, /coding workspace/)
  assert.equal(existsSync(join(root, 'notes', 'AGENTS.md')), false)
})

test('CW2: userd /workspaces/repo records repos without cloning or touching Docker', async () => {
  const { u, usersDir, started } = person()
  const alice = u.registry.create('alice-test@example.com')
  const port = await listen(u.server)
  closers.push(() => u.server.close())
  const call = (path, body) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST', body: JSON.stringify(body), headers: { authorization: 'Bearer t' },
  })
  const made = await (await call('/workspaces', {
    email: 'alice-test@example.com', title: 'Web app', kind: 'coding', repos: [CW2_REPOS[0]],
  })).json()
  assert.equal(made.kind, 'coding')
  const host = join(usersDir, alice, 'workspace', 'web-app')
  assert.match(readFileSync(join(host, 'AGENTS.md'), 'utf8'), /`web\/`/)
  const added = await (await call('/workspaces/repo', {
    email: 'alice-test@example.com', id: made.id, name: 'api', url: CW2_REPOS[1].url,
  })).json()
  assert.equal(added.clone, 'pending')
  assert.deepEqual(added.repos.map((r) => r.name), ['web', 'api'])
  assert.equal(existsSync(join(host, 'web')), false, 'CW2 never clones')
  assert.equal(existsSync(join(host, 'api')), false)
  assert.deepEqual(started, [], 'no Docker calls')
})
