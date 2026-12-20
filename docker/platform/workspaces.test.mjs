// Tests for W1 workspaces: manifests, userd APIs, gate pages, icons, grouping.
//   node --test docker/platform/workspaces.test.mjs
import assert from 'node:assert/strict'
import { createSign, generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { conversationsPage, start as startGate } from '../access-gate/gate.mjs'
import { createUserd } from './userd.mjs'
import {
  createWorkspace, listWorkspaces, loadIcon, parseManifestYaml, readManifest,
  sanitizeSvg, seedHomeWorkspace, updateWorkspace, validateManifest, writeManifest,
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
  }]
  const fakeUserd = http.createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    const parsed = JSON.parse(body || '{}')
    if (parsed.email === 'eve-test@example.com') { res.statusCode = 403; return res.end('{"error":"not_invited"}') }
    if (req.url === '/workspaces') return res.end(JSON.stringify({ id: 'x', path: '/workspace/garden', title: parsed.title }))
    if (req.url === '/workspaces/update') return res.end(JSON.stringify({ id: parsed.id, title: parsed.title }))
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
  const json = await fetch(`http://127.0.0.1:${gate.address().port}/m/workspaces`, { headers: headers('alice-test@example.com', { accept: 'application/json' }) })
  assert.equal((await json.json()).workspaces[0].path, '/workspace/home')
  const created = await fetch(`http://127.0.0.1:${gate.address().port}/m/workspaces`, {
    method: 'POST',
    headers: headers('alice-test@example.com', { 'content-type': 'application/x-www-form-urlencoded', origin: `http://127.0.0.1:${gate.address().port}` }),
    body: 'action=create&title=Garden&icon=🌱',
    redirect: 'manual',
  })
  assert.equal(created.status, 303)
  const conv = await fetch(`http://127.0.0.1:${gate.address().port}/m/conversations`, { headers: headers('alice-test@example.com', { accept: 'text/html' }) })
  const convHtml = await conv.text()
  assert.match(convHtml, /Alice only/)
  assert.match(convHtml, /🏠/)
  const index = await fetch(`http://127.0.0.1:${gate.address().port}/m/`, { headers: headers('alice-test@example.com') })
  assert.match(await index.text(), /href="\/m\/workspaces"/)
  assert.equal((await fetch(`http://127.0.0.1:${gate.address().port}/m/workspaces`)).status, 403)
})

test('conversation page groups by workspace title', () => {
  const rows = [{ id: 'x', title: 'Talk', cwd: '/workspace/home', messages: 1, source: 'dsh', updated_at: '2026-12-15T08:00:00.000Z' }]
  const workspaces = [{ id: '11111111-1111-4111-8111-111111111111', title: 'Home', icon: '🏠', icon_kind: 'emoji', path: '/workspace/home' }]
  const res = { head: null, body: '', writeHead(status, headers) { this.head = { status, headers } }, end(text) { this.body = text } }
  conversationsPage({ headers: { accept: 'text/html' }, url: '/m/conversations' }, res, rows, workspaces)
  assert.match(res.body, /Home/)
  assert.match(res.body, /Talk/)
})
