// Tests for W3 specialists: schema, YAML blocks, userd APIs, preset render.
//   node --test docker/platform/specialists.test.mjs
import assert from 'node:assert/strict'
import { createSign, generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { start as startGate } from '../access-gate/gate.mjs'
import { createUserd } from './userd.mjs'
import {
  dumpSpecialist, listSpecialists, readSpecialistFile, renderSpecialistsPatch,
  saveSpecialist, updateWorkspaceSpecialistSettings, validateSpecialist, writeSpecialistsPatch,
} from './specialists.mjs'
import {
  createWorkspace, parseManifestYaml, seedHomeWorkspace, writeManifest,
} from './workspaces.mjs'

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)))
const closers = []
after(() => closers.forEach((c) => c()))

function person(catalogDir = '') {
  const usersDir = mkdtempSync(join(tmpdir(), 'sp-'))
  const started = []
  const docker = new Proxy({}, { get: (_, name) => async (...args) => { started.push(name, args[0]) } })
  const u = createUserd({
    token: 't', usersDir, image: 'img', maxRunning: 2, idleMs: 60000, cpus: 1, memoryMb: 512, pids: 64, attach: [],
    modelProxyUrl: 'http://p', modelProxySecret: 's', publicUrl: '', trustedHosts: '', allowedEmails: [], usageFile: '',
    ollamaModel: '', ollamaContext: '16384', catalogDir,
  }, docker, () => {})
  return { u, usersDir, started }
}

test('restricted YAML reads a persona block and rejects tags (AC-9)', () => {
  const text = `version: 1
name: tax-assistant
title: Tax assistant
persona: |
  You are a careful tax assistant for a household. Cite the form and line
  for every number.
skills:
  allow: [pdf, xlsx]
`
  const parsed = parseManifestYaml(text)
  assert.equal(parsed.ok, true, parsed.message)
  assert.match(parsed.value.persona, /careful tax assistant/)
  assert.match(parsed.value.persona, /every number/)
  const valid = validateSpecialist(parsed.value, 'tax-assistant')
  assert.equal(valid.ok, true, valid.message)
  assert.equal(validateSpecialist({ ...parsed.value, extra: true }, 'tax-assistant').path, 'extra')
  assert.equal(parseManifestYaml('version: 1\nname: x\ntitle: X\npersona: !!js 1\n').ok, false)
})

test('saving a person specialist writes the file and renders a preset (AC-5)', () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  const root = mkdtempSync(join(tmpdir(), 'root-'))
  seedHomeWorkspace(home, root)
  mkdirSync(join(home, 'skills', 'spec-writer'), { recursive: true })
  writeFileSync(join(home, 'skills', 'spec-writer', 'SKILL.md'), '---\nname: spec-writer\ndescription: d\n---\n\nbody\n')
  const saved = saveSpecialist({
    home, workspaceRoot: root, catalogDir: '',
    name: 'tax-assistant', title: 'Tax assistant',
    persona: 'You are a careful tax assistant.\nCite every number.',
    skills_allow: 'pdf, xlsx', mcp_allow: 'memory', action: 'save',
  })
  assert.equal(saved.name, 'tax-assistant')
  const file = join(home, 'specialists', 'specialist.tax-assistant.yaml')
  assert.equal(existsSync(file), true)
  const read = readSpecialistFile(file, 'tax-assistant')
  assert.match(read.specialist.persona, /Cite every number/)
  const patch = readFileSync(join(home, 'agent-os-specialists.patch.yml'), 'utf8')
  assert.match(patch, /id: me--tax-assistant/)
  assert.match(patch, /dsh-persona/)
  assert.match(patch, /excludedSkills/)
  assert.equal(patch.includes('!!js'), false)
  assert.equal(patch.includes('!!'), false)
})

test('workspace default specialist becomes the registry default (AC-5)', () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  const root = mkdtempSync(join(tmpdir(), 'root-'))
  seedHomeWorkspace(home, root)
  const listedHome = JSON.parse(readFileSync(join(home, 'storages', 'workspace.json'), 'utf8'))
  const homeId = listedHome.global.workspaceIds[0]
  saveSpecialist({
    home, workspaceRoot: root, name: 'tax-assistant', title: 'Tax assistant',
    persona: 'Tax persona', workspace_id: homeId, action: 'save',
  })
  const settings = { home, workspaceRoot: root, id: homeId, catalogDir: '' }
  assert.equal(updateWorkspaceSpecialistSettings({ ...settings, default_specialist: 'tax-assistant' })
    .default_specialist, 'tax-assistant')
  writeSpecialistsPatch({ home, workspaceRoot: root, catalogDir: '' })
  const patch = readFileSync(join(home, 'agent-os-specialists.patch.yml'), 'utf8')
  assert.match(patch, /default: ws-home--tax-assistant/)
  assert.match(patch, /Tax assistant \(Home\)/)
  const rendered = renderSpecialistsPatch({ home, workspaceRoot: root, catalogDir: '' })
  assert.equal(rendered.ok, true)
  assert.ok(rendered.presets.includes('ws-home--tax-assistant'))
})

test('default selection rejects missing, person-only and other-workspace specialists', () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  const root = mkdtempSync(join(tmpdir(), 'root-'))
  seedHomeWorkspace(home, root)
  const id = JSON.parse(readFileSync(join(home, 'storages', 'workspace.json'), 'utf8')).global.workspaceIds[0]
  const other = createWorkspace({ home, workspaceRoot: root, title: 'Other' })
  const settings = { home, workspaceRoot: root, catalogDir: '', id }
  const save = (name, workspace_id) => saveSpecialist({
    ...settings, name, title: name, workspace_id, action: 'save',
  })
  assert.equal(save('valid', id).error, undefined)
  assert.equal(save('personal').error, undefined)
  assert.equal(save('elsewhere', other.id).error, undefined)
  assert.equal(updateWorkspaceSpecialistSettings({ ...settings, default_specialist: 'valid' }).error, undefined)
  for (const name of ['missing', 'personal', 'elsewhere']) {
    const result = updateWorkspaceSpecialistSettings({ ...settings, default_specialist: name })
    assert.equal(result.error, 'bad_request')
    assert.equal(result.path, 'specialists.default')
    assert.match(renderSpecialistsPatch(settings).text, /default: ws-home--valid/)
  }
  assert.equal(updateWorkspaceSpecialistSettings({ ...settings, default_specialist: '' }).default_specialist, null)
})

test('a catalog specialist must be referenced by the current workspace', () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  const root = mkdtempSync(join(tmpdir(), 'root-'))
  const catalogDir = mkdtempSync(join(tmpdir(), 'catalog-'))
  seedHomeWorkspace(home, root)
  const id = JSON.parse(readFileSync(join(home, 'storages', 'workspace.json'), 'utf8')).global.workspaceIds[0]
  mkdirSync(join(catalogDir, 'specialists'))
  writeFileSync(join(catalogDir, 'specialists', 'specialist.shared.yaml'),
    'version: 1\nname: shared\ntitle: Shared\n')
  const settings = { home, workspaceRoot: root, catalogDir, id, default_specialist: 'shared' }
  assert.equal(updateWorkspaceSpecialistSettings(settings).error, 'bad_request')
  writeManifest(join(root, 'home'), {
    version: 1, title: 'Home', inherit: 'person', specialists: { items: ['catalog:shared'] },
  })
  assert.equal(updateWorkspaceSpecialistSettings(settings).default_specialist, 'shared')
  assert.match(renderSpecialistsPatch(settings).text, /default: ws-home--shared/)
})

test('a deleted or invalid default is removed from the rendered patch', () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  const root = mkdtempSync(join(tmpdir(), 'root-'))
  seedHomeWorkspace(home, root)
  const id = JSON.parse(readFileSync(join(home, 'storages', 'workspace.json'), 'utf8')).global.workspaceIds[0]
  const settings = { home, workspaceRoot: root, catalogDir: '', id }
  const save = (name) => saveSpecialist({ ...settings, name, title: name, workspace_id: id, action: 'save' })
  assert.equal(save('backup').error, undefined)
  for (const invalidate of [(path) => rmSync(path), (path) => writeFileSync(path, 'invalid: true\n')]) {
    const selected = save('selected')
    assert.equal(updateWorkspaceSpecialistSettings({ ...settings, default_specialist: 'selected' }).error, undefined)
    assert.equal(writeSpecialistsPatch(settings).ok, true)
    invalidate(selected.path)
    assert.equal(writeSpecialistsPatch(settings).ok, true)
    const patch = readFileSync(join(home, 'agent-os-specialists.patch.yml'), 'utf8')
    assert.doesNotMatch(patch, /default:|ws-home--selected/)
    assert.match(patch, /ws-home--backup/)
  }
})

test('skills.deny and inherit none hide skills on the preset', () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  const root = mkdtempSync(join(tmpdir(), 'root-'))
  const catalog = mkdtempSync(join(tmpdir(), 'catalog-'))
  seedHomeWorkspace(home, root)
  mkdirSync(join(home, 'skills', 'spec-writer'), { recursive: true })
  writeFileSync(join(home, 'skills', 'spec-writer', 'SKILL.md'), '---\nname: spec-writer\ndescription: d\n---\n\nbody\n')
  mkdirSync(join(root, 'home', '.dsh', 'skills', 'tax-notes'), { recursive: true })
  writeFileSync(join(root, 'home', '.dsh', 'skills', 'tax-notes', 'SKILL.md'), '---\nname: tax-notes\ndescription: d\n---\n\nbody\n')
  writeManifest(join(root, 'home'), {
    version: 1, title: 'Home', inherit: 'none', specialists: { default: 'tax-assistant', items: ['specialist.tax-assistant.yaml'] },
  })
  const homeId = JSON.parse(readFileSync(join(home, 'storages', 'workspace.json'), 'utf8')).global.workspaceIds[0]
  saveSpecialist({
    home, workspaceRoot: root, catalogDir: catalog, name: 'tax-assistant', title: 'Tax assistant',
    persona: 'Tax', skills_deny: 'tax-notes', workspace_id: homeId, action: 'save',
  })
  const patch = readFileSync(join(home, 'agent-os-specialists.patch.yml'), 'utf8')
  assert.match(patch, /spec-writer/)
  assert.match(patch, /tax-notes/)
  assert.match(patch, /includeDefaultRoots: false/)
})

test('workspace plugin MCP, hooks and catalog tools render on the preset', () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  const root = mkdtempSync(join(tmpdir(), 'root-'))
  const catalog = mkdtempSync(join(tmpdir(), 'catalog-'))
  seedHomeWorkspace(home, root)
  mkdirSync(join(catalog, 'mcp'), { recursive: true })
  writeFileSync(join(catalog, 'mcp', 'memory.json'), JSON.stringify({
    transport: 'stdio', command: 'agent-os-memory', args: ['--scope', 'workspace'],
  }))
  mkdirSync(join(catalog, 'plugins', 'household-paperwork', '.claude-plugin'), { recursive: true })
  writeFileSync(join(catalog, 'plugins', 'household-paperwork', '.claude-plugin', 'plugin.json'), '{"name":"household-paperwork"}')
  writeFileSync(join(catalog, 'plugins', 'household-paperwork', '.mcp.json'), JSON.stringify({
    mcpServers: { papers: { command: 'paper-mcp', args: [] } },
  }))
  mkdirSync(join(catalog, 'plugins', 'household-paperwork', 'hooks'), { recursive: true })
  writeFileSync(join(catalog, 'plugins', 'household-paperwork', 'hooks', 'hooks.json'), '{"hooks":{}}')
  mkdirSync(join(catalog, 'plugins', 'household-paperwork', 'agents'), { recursive: true })
  writeFileSync(join(catalog, 'plugins', 'household-paperwork', 'agents', 'filer.md'), '---\nname: filer\ndescription: files papers\n---\n\nYou file papers.\n')
  const taxes = createWorkspace({ home, workspaceRoot: root, title: 'Household taxes 2026' })
  writeManifest(join(root, 'household-taxes-2026'), {
    version: 1, title: 'Household taxes 2026', inherit: 'person',
    plugins: { allow: ['household-paperwork'] },
    mcp: { allow: ['memory'] },
    specialists: { default: 'tax-assistant', items: ['specialist.tax-assistant.yaml'] },
  })
  saveSpecialist({
    home, workspaceRoot: root, catalogDir: catalog, name: 'tax-assistant', title: 'Tax assistant',
    persona: 'Tax', mcp_allow: 'memory', workspace_id: taxes.id, action: 'save',
  })
  const patch = readFileSync(join(home, 'agent-os-specialists.patch.yml'), 'utf8')
  assert.match(patch, /agent-os-memory/)
  assert.match(patch, /--workspace/)
  assert.match(patch, /\/workspace\/household-taxes-2026/)
  assert.match(patch, /paper-mcp/)
  assert.match(patch, /dsh-hooks-claude-code/)
  assert.match(patch, /plugin-household-paperwork--filer/)
  assert.equal(patch.includes('!!js'), false)
})

test('delegates_to renders allowed presets and W4 depth and concurrency limits (AC-6)', () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  const root = mkdtempSync(join(tmpdir(), 'root-'))
  seedHomeWorkspace(home, root)
  saveSpecialist({
    home, workspaceRoot: root, name: 'researcher', title: 'Researcher', action: 'save',
  })
  saveSpecialist({
    home, workspaceRoot: root, name: 'tax-assistant', title: 'Tax assistant',
    delegates_to: 'researcher', action: 'save',
  })
  const rendered = renderSpecialistsPatch({ home, workspaceRoot: root, catalogDir: '' })
  assert.equal(rendered.ok, true)
  assert.match(rendered.text, /allowedAgentPresets:/)
  assert.match(rendered.text, /me--researcher/)
  assert.match(rendered.text, /maxDepth: 2/)
  assert.match(rendered.text, /maxActiveSubagents: 3/)
  assert.match(rendered.text, /id: subagent/)
  const researcher = rendered.text.split('id: preset-me--researcher')[1]?.split('id: preset-')[0] ?? ''
  assert.equal(researcher.includes('tool-subagent'), false, 'a child without delegates_to has no subagent tool')
})

test('an invalid specialist is listed with its field path and does not rewrite a previous patch', () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  const root = mkdtempSync(join(tmpdir(), 'root-'))
  seedHomeWorkspace(home, root)
  saveSpecialist({
    home, workspaceRoot: root, name: 'tax-assistant', title: 'Tax assistant', persona: 'Tax', action: 'save',
  })
  const before = readFileSync(join(home, 'agent-os-specialists.patch.yml'), 'utf8')
  mkdirSync(join(home, 'specialists'), { recursive: true })
  writeFileSync(join(home, 'specialists', 'specialist.broken.yaml'), 'version: 1\nname: broken\ntitle: Broken\nnope: 1\n')
  const listed = listSpecialists({ home, workspaceRoot: root, catalogDir: '' })
  const broken = listed.find((row) => row.name === 'broken')
  assert.equal(broken.error.path, 'nope')
  writeSpecialistsPatch({ home, workspaceRoot: root, catalogDir: '' })
  const after = readFileSync(join(home, 'agent-os-specialists.patch.yml'), 'utf8')
  assert.match(after, /me--tax-assistant/)
  assert.equal(after.includes('me--broken'), false)
  assert.ok(before.includes('me--tax-assistant'))
})

test('userd lists and saves only the asking person\'s specialists and starts no container', async () => {
  const { u, started } = person()
  u.registry.create('alice-test@example.com')
  u.registry.create('bob-test@example.com')
  const port = await listen(u.server)
  closers.push(() => u.server.close())
  const call = (path, body, token = 't') => fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST', body: JSON.stringify(body), headers: { authorization: `Bearer ${token}` },
  })
  const saved = await call('/specialists', {
    email: 'alice-test@example.com', name: 'tax-assistant', title: 'Tax assistant',
    persona: 'Tax', action: 'save',
  })
  assert.equal(saved.status, 200)
  const alice = await (await call('/specialists/list', { email: 'alice-test@example.com' })).json()
  assert.equal(alice.specialists.some((row) => row.name === 'tax-assistant'), true)
  const bob = await (await call('/specialists/list', { email: 'bob-test@example.com' })).json()
  assert.equal(bob.specialists.length, 0)
  assert.deepEqual(started, [])
  const bad = await call('/specialists', {
    email: 'alice-test@example.com', name: 'Bad Name', title: 'X', action: 'save',
  })
  assert.equal(bad.status, 400)
})

test('gate specialists page lists, creates, escapes, and stays under /m/', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1' }
  const jwt = (email) => {
    const now = Math.floor(Date.now() / 1000)
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1' })).toString('base64url')
    const b = Buffer.from(JSON.stringify({ iss: 'https://team.example', aud: ['aud'], email, exp: now + 300 })).toString('base64url')
    return `${h}.${b}.${createSign('RSA-SHA256').update(`${h}.${b}`).sign(privateKey).toString('base64url')}`
  }
  const certs = http.createServer((req, res) => res.end(JSON.stringify({ keys: [jwk] })))
  const specialists = [{
    name: 'tax-assistant', title: '<Tax>', description: 'papers', persona: 'Cite forms',
    layer: 'person', skills: { allow: ['pdf'] }, mcp: { allow: ['memory'] }, delegates_to: [],
    error: null,
  }, {
    name: 'broken', title: 'broken', description: '', layer: 'person',
    error: { path: 'nope', message: 'unknown field' },
  }]
  const fakeUserd = http.createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    const parsed = JSON.parse(body || '{}')
    if (parsed.email === 'eve-test@example.com') { res.statusCode = 403; return res.end('{"error":"not_invited"}') }
    if (req.url === '/specialists') return res.end(JSON.stringify({ name: parsed.name }))
    if (req.url === '/workspaces/list') {
      return res.end(JSON.stringify({
        id: 'uaaaaaaaaaaaa',
        workspaces: [{ id: '11111111-1111-4111-8111-111111111111', title: 'Home', path: '/workspace/home' }],
      }))
    }
    res.end(JSON.stringify({ id: 'uaaaaaaaaaaaa', specialists }))
  })
  const [certsPort, userdPort] = [await listen(certs), await listen(fakeUserd)]
  const gate = startGate({
    listenPort: 0, upstreamHost: 'unused', upstreamPort: 1, teamDomain: 'team.example', audience: 'aud', emailDomain: 'example.com',
    credentialsFile: '/nonexistent', certsUrl: `http://127.0.0.1:${certsPort}/`, userdUrl: `http://127.0.0.1:${userdPort}`, userdToken: 't',
  })
  await new Promise((r) => gate.once('listening', r))
  closers.push(() => { gate.close(); certs.close(); fakeUserd.close() })
  const headers = (email, extra = {}) => ({ 'cf-access-jwt-assertion': jwt(email), ...extra })
  const page = await fetch(`http://127.0.0.1:${gate.address().port}/m/specialists`, { headers: headers('alice-test@example.com', { accept: 'text/html' }) })
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.match(html, /settings file has an error \(nope\)/)
  assert.match(html, /&#60;Tax&#62;/)
  assert.ok(!html.includes('<Tax>'))
  assert.match(html, /Create a specialist/)
  const created = await fetch(`http://127.0.0.1:${gate.address().port}/m/specialists`, {
    method: 'POST',
    headers: headers('alice-test@example.com', { 'content-type': 'application/x-www-form-urlencoded', origin: `http://127.0.0.1:${gate.address().port}` }),
    body: 'action=save&name=tax-assistant&title=Tax+assistant&persona=Tax',
    redirect: 'manual',
  })
  assert.equal(created.status, 303)
  const json = await fetch(`http://127.0.0.1:${gate.address().port}/m/specialists`, { headers: headers('alice-test@example.com', { accept: 'application/json' }) })
  assert.equal((await json.json()).specialists[0].name, 'tax-assistant')
  const index = await fetch(`http://127.0.0.1:${gate.address().port}/m/`, { headers: headers('alice-test@example.com') })
  assert.match(await index.text(), /href="\/m\/specialists"/)
  assert.equal((await fetch(`http://127.0.0.1:${gate.address().port}/m/specialists`)).status, 403)
})

test('dumpSpecialist writes a persona block', () => {
  const text = dumpSpecialist({
    version: 1, name: 'tax-assistant', title: 'Tax assistant',
    persona: 'Line one.\nLine two.',
  })
  assert.match(text, /persona: \|/)
  const parsed = parseManifestYaml(text)
  assert.equal(parsed.value.persona, 'Line one.\nLine two.')
})
