// Tests for the Catalog page (/m/catalog): userd's /whois call and the
// gate's page and form, against a stand-in catalogd.
//   node --test docker/platform/catalog-page.test.mjs
// Spec: docs/dsh_specs/dsh-workspaces-specialists.md ("catalogd", first
// version of the page).
import assert from 'node:assert/strict'
import { createSign, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { catalogPage, sameOrigin, skillSwitch, start as startGate } from '../access-gate/gate.mjs'
import { createUserd, isAdmin, readAdmins, readTeams, teamsFor } from './userd.mjs'

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)))
const closers = []
after(() => closers.forEach((c) => c()))

const skill = (slug, extra = {}) => ({
  id: `first-party/skill/${slug}`, slug, name: slug, title: slug, description: `About ${slug}`,
  kind: 'skill', lifecycle: 'installed', default_for: 'everyone', trust_tier: 'first_party', ...extra,
})

// ---- userd /whois ---------------------------------------------------------------

function userd(overrides = {}) {
  const usersDir = mkdtempSync(join(tmpdir(), 'userd-'))
  const touched = []
  const docker = new Proxy({}, { get: (_, name) => async (...args) => { touched.push(name, args[0]) } })
  const u = createUserd({
    token: 't', usersDir, image: 'img', maxRunning: 2, idleMs: 60000, cpus: 1, memoryMb: 512, pids: 64, attach: [],
    modelProxyUrl: 'http://p', modelProxySecret: 's', publicUrl: '', trustedHosts: '', allowedEmails: [], usageFile: '',
    ollamaModel: '', ollamaContext: '16384', ...overrides,
  }, docker, () => {})
  return { u, touched }
}

test('userd /whois gives the id, never registers anyone and never touches Docker', async () => {
  const { u, touched } = userd()
  const alice = u.registry.create('alice-test@example.com')
  const port = await listen(u.server)
  closers.push(() => u.server.close())
  const call = (email, token = 't') => fetch(`http://127.0.0.1:${port}/whois`, {
    method: 'POST', body: JSON.stringify({ email }), headers: { authorization: `Bearer ${token}` },
  })
  assert.deepEqual(await (await call(' Alice-Test@example.com ')).json(), { id: alice, teams: [], maintainer_teams: [], admin: false, admin_teams: [] })
  assert.deepEqual(await (await call('new-test@example.com')).json(), { id: null, teams: [], maintainer_teams: [], admin: false, admin_teams: [] })
  assert.equal(u.registry.idFor('new-test@example.com'), undefined, 'asking does not register')
  assert.equal((await call('alice-test@example.com', 'wrong')).status, 401)
  assert.equal((await call('not-an-email')).status, 400)
  assert.deepEqual(touched, [])
})

test('userd /whois applies the allow-list', () => {
  const { u } = userd({ allowedEmails: ['alice-test@example.com'] })
  assert.deepEqual(u.whois('eve-test@example.com'), { error: 'not_invited' })
})

test('teams.json names members and maintainers; a bad file means no teams', () => {
  const dir = mkdtempSync(join(tmpdir(), 'teams-'))
  writeFileSync(join(dir, 'teams.json'), JSON.stringify({
    research: { members: ['Bob-Test@example.com'], maintainers: ['Alice-Test@example.com'] },
    'Bad Team': { members: ['alice-test@example.com'] },
  }))
  const teams = readTeams(dir)
  assert.deepEqual(teamsFor('alice-test@example.com', teams), { teams: ['research'], maintainer_teams: ['research'] })
  assert.deepEqual(teamsFor('bob-test@example.com', teams), { teams: ['research'], maintainer_teams: [] })
  writeFileSync(join(dir, 'teams.json'), '{')
  assert.deepEqual(readTeams(dir), {})
})

test('userd /whois returns team membership from teams.json', async () => {
  const usersDir = mkdtempSync(join(tmpdir(), 'userd-teams-'))
  writeFileSync(join(usersDir, 'teams.json'), JSON.stringify({
    research: { members: ['bob-test@example.com'], maintainers: ['alice-test@example.com'] },
  }))
  const { u } = userd({ usersDir })
  const alice = u.registry.create('alice-test@example.com')
  u.registry.create('bob-test@example.com')
  const port = await listen(u.server)
  closers.push(() => u.server.close())
  const call = (email) => fetch(`http://127.0.0.1:${port}/whois`, {
    method: 'POST', body: JSON.stringify({ email }), headers: { authorization: 'Bearer t' },
  })
  assert.deepEqual(await (await call('alice-test@example.com')).json(), {
    id: alice, teams: ['research'], maintainer_teams: ['research'], admin: false, admin_teams: [],
  })
  assert.deepEqual(await (await call('bob-test@example.com')).json(), {
    id: u.registry.idFor('bob-test@example.com'), teams: ['research'], maintainer_teams: [], admin: false, admin_teams: [],
  })
})

test('admins.json names server admins; a bad file means no admins', () => {
  const dir = mkdtempSync(join(tmpdir(), 'admins-'))
  writeFileSync(join(dir, 'admins.json'), JSON.stringify(['Admin-Test@example.com', 'nope']))
  assert.deepEqual(readAdmins(dir), ['admin-test@example.com'])
  assert.equal(isAdmin('admin-test@example.com', readAdmins(dir)), true)
  writeFileSync(join(dir, 'admins.json'), '{')
  assert.deepEqual(readAdmins(dir), [])
})

test('userd /whois returns admin and every team slug from admins.json', async () => {
  const usersDir = mkdtempSync(join(tmpdir(), 'userd-admins-'))
  writeFileSync(join(usersDir, 'teams.json'), JSON.stringify({
    research: { members: ['alice-test@example.com'], maintainers: ['alice-test@example.com'] },
    ops: { members: [], maintainers: [] },
  }))
  writeFileSync(join(usersDir, 'admins.json'), JSON.stringify(['admin-test@example.com']))
  const { u } = userd({ usersDir })
  const admin = u.registry.create('admin-test@example.com')
  u.registry.create('alice-test@example.com')
  const port = await listen(u.server)
  closers.push(() => u.server.close())
  const call = (email) => fetch(`http://127.0.0.1:${port}/whois`, {
    method: 'POST', body: JSON.stringify({ email }), headers: { authorization: 'Bearer t' },
  })
  assert.deepEqual(await (await call('admin-test@example.com')).json(), {
    id: admin, teams: [], maintainer_teams: [], admin: true, admin_teams: ['ops', 'research'],
  })
  assert.deepEqual(await (await call('alice-test@example.com')).json(), {
    id: u.registry.idFor('alice-test@example.com'), teams: ['research'], maintainer_teams: ['research'],
    admin: false, admin_teams: [],
  })
})

// ---- page pieces ----------------------------------------------------------------

test('only skills a person may switch get a switch', () => {
  const enabled = { skills: ['on-skill'] }
  assert.deepEqual(skillSwitch(skill('on-skill'), enabled), { slug: 'on-skill', on: true })
  assert.deepEqual(skillSwitch(skill('opt', { default_for: 'opt-in' }), enabled), { slug: 'opt', on: false })
  assert.equal(skillSwitch(skill('locked', { default_for: 'none' }), enabled), undefined)
  assert.equal(skillSwitch({ ...skill('p'), kind: 'plugin' }, enabled), undefined)
  assert.equal(skillSwitch(skill('Bad Slug'), enabled), undefined)
})

test('form posts count only from the same site', () => {
  const req = (headers) => ({ headers: { host: 'agent.example:8443', ...headers } })
  assert.equal(sameOrigin(req({ 'sec-fetch-site': 'same-origin' })), true)
  assert.equal(sameOrigin(req({ 'sec-fetch-site': 'cross-site', origin: 'https://agent.example:8443' })), false)
  assert.equal(sameOrigin(req({ origin: 'https://agent.example:8443' })), true)
  assert.equal(sameOrigin(req({ origin: 'https://evil.example' })), false)
  assert.equal(sameOrigin(req({ origin: 'null' })), false)
  assert.equal(sameOrigin(req({})), false)
})

test('the page escapes catalog text and locks down what it can load', () => {
  const out = (accept) => {
    const res = { head: null, body: '', writeHead(status, headers) { this.head = { status, headers } }, end(text) { this.body = text } }
    catalogPage({ url: '/m/catalog', headers: { accept } }, res, {
      entries: [skill('evil', { title: '<script>alert(1)</script>', description: '"><img src=x>' })],
      enabled: { skills: ['evil'] },
    })
    return res
  }
  const html = out('text/html')
  assert.equal(html.head.status, 200)
  assert.ok(!html.body.includes('<script>alert'))
  assert.ok(!html.body.includes('<img src=x'))
  assert.match(html.body, /&#60;script&#62;/)
  assert.match(html.head.headers['content-security-policy'], /default-src 'none'.*form-action 'self'/)
  assert.match(html.body, /Turn off/)
  assert.match(html.head.headers['content-security-policy'], /frame-ancestors 'self'/, 'only Agent Cloud itself may frame it')
  assert.equal(JSON.parse(out('application/json').body).entries[0].slug, 'evil')
})

test('the page groups items by kind and, inside Agent Cloud, drops its own navigation', () => {
  const render = (url) => {
    const res = { head: null, body: '', writeHead(status, headers) { this.head = { status, headers } }, end(text) { this.body = text } }
    catalogPage({ url, headers: { accept: 'text/html' } }, res, {
      entries: [skill('spec-writer'), { ...skill('github'), kind: 'mcp_server', title: 'GitHub' }, { ...skill('dsh-catalog'), kind: 'harness_plugin' }],
      enabled: { skills: ['spec-writer'] },
    })
    return res.body
  }
  const page = render('/m/catalog')
  const order = ['Skills', 'MCP servers', 'Plugins', 'Harness plugins'].map((h) => page.indexOf(`<h2>${h} `))
  assert.ok(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1])), 'sections in order')
  assert.match(page, /<h2>Plugins <span class="count">0<\/span>/)
  assert.match(page, /Open Agent Cloud/)
  assert.match(page, /action="\/m\/catalog"/)
  const inside = render('/m/catalog?embed=1')
  assert.doesNotMatch(inside, /Open Agent Cloud/)
  assert.match(inside, /action="\/m\/catalog\?embed=1"/)
})

// ---- gate against a stand-in catalogd ---------------------------------------------

// One key for every rig: the gate caches Access keys for the whole process.
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })

async function rig() {
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1' }
  const jwt = (email) => {
    const now = Math.floor(Date.now() / 1000)
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1' })).toString('base64url')
    const b = Buffer.from(JSON.stringify({ iss: 'https://team.example', aud: ['aud'], email, exp: now + 300 })).toString('base64url')
    return `${h}.${b}.${createSign('RSA-SHA256').update(`${h}.${b}`).sign(privateKey).toString('base64url')}`
  }
  const certs = http.createServer((req, res) => res.end(JSON.stringify({ keys: [jwk] })))
  const userdAsked = []
  const fakeUserd = http.createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    userdAsked.push(`${req.method} ${req.url}`)
    if (req.url === '/ensure') return res.end('{"id":"uaaaaaaaaaaaa","state":"ready","host":"localhost"}')
    if (req.url.endsWith('/browser-secret')) return res.end(JSON.stringify({ secret: Buffer.alloc(32, 7).toString('base64url') }))
    if (req.url.endsWith('/activity')) { res.statusCode = 204; return res.end() }
    const { email } = JSON.parse(body)
    if (email === 'eve-test@example.com') { res.statusCode = 403; return res.end('{"error":"not_invited"}') }
    const known = email !== 'new-test@example.com'
    res.end(JSON.stringify({
      id: known ? 'uaaaaaaaaaaaa' : null,
      teams: known ? ['research'] : [],
      maintainer_teams: email === 'alice-test@example.com' ? ['research'] : [],
      admin: email === 'admin-test@example.com',
      admin_teams: email === 'admin-test@example.com' ? ['research'] : [],
    }))
  })
  const state = {
    enabled: [], disabled: [], down: false, plugins: [],
    sources: [], installs: [], updates: [], requests: [],
    sourcePlugins: {},
    discovered: [{
      id: 'plugin/anthropic-skills/document-skills', slug: 'document-skills', title: 'document-skills', kind: 'plugin',
      description: 'Office <documents>', trust_tier: 'official_directory', lifecycle: 'discovered',
      components: { skills: ['xlsx', 'docx', 'pptx', 'pdf'], mcp_servers: [] },
      sources: [{ registry_id: 'anthropic-skills', repo: 'https://github.com/anthropics/skills.git' }],
    }],
  }
  const catalogdAsked = []
  const fakeCatalogd = http.createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    catalogdAsked.push({
      method: req.method, url: req.url, auth: req.headers.authorization, user: req.headers['x-agent-os-user'],
      role: req.headers['x-agent-os-role'], teams: req.headers['x-agent-os-teams'],
      maintainers: req.headers['x-agent-os-maintainer-teams'], body,
    })
    if (state.down) { res.statusCode = 503; return res.end('{"error":"catalog unavailable"}') }
    if (req.url.startsWith('/entries?') && new URL(req.url, 'http://c').searchParams.get('lifecycle') === 'discovered') {
      return res.end(JSON.stringify({ total: state.discovered.length + 40, entries: state.discovered }))
    }
    if (req.url.startsWith('/entries')) return res.end(JSON.stringify({ total: 2, entries: [skill('spec-writer'), skill('tax-helper', { default_for: 'opt-in' })] }))
    if (req.method === 'GET' && req.url === '/registries') {
      return res.end(JSON.stringify({ registries: [
        { id: 'anthropic-skills', title: 'Anthropic Agent Skills', enabled: true, snapshot_present: true, entry_count: 5 },
        { id: 'glama', title: 'Glama', enabled: false, snapshot_present: false, entry_count: 0 },
      ] }))
    }
    if (req.method === 'POST' && req.url === '/requests') {
      const { entry_id: entryId } = JSON.parse(body)
      if (!state.discovered.some((e) => e.id === entryId)) { res.statusCode = 404; return res.end('{"error":"catalog entry not found"}') }
      const row = { id: `req-${state.requests.length + 1}`, entry_id: entryId, status: 'pending', requested_by: req.headers['x-agent-os-user'] }
      state.requests.push(row)
      res.statusCode = 201
      return res.end(JSON.stringify(row))
    }
    if (req.url === '/people/uaaaaaaaaaaaa/enabled') {
      const skills = ['spec-writer', ...state.enabled].filter((s) => !state.disabled.includes(s))
      return res.end(JSON.stringify({ enabled: state.enabled, disabled: state.disabled, skills }))
    }
    if (req.method === 'GET' && req.url === '/teams/research/plugins') {
      return res.end(JSON.stringify({ plugins: state.plugins }))
    }
    if (req.method === 'GET' && req.url === '/requests') {
      const admin = req.headers['x-agent-os-role'] === 'admin'
      const rows = admin ? state.requests : state.requests.filter((row) => row.requested_by === req.headers['x-agent-os-user'])
      return res.end(JSON.stringify({ requests: rows }))
    }
    if (req.headers['x-agent-os-role'] !== 'admin' && (req.url === '/sources' || req.url.startsWith('/sources/') || req.url === '/updates' || req.url.startsWith('/plugins/'))) {
      res.statusCode = 403
      return res.end('{"error":"forbidden"}')
    }
    if (req.method === 'GET' && req.url === '/sources') {
      return res.end(JSON.stringify({ sources: state.sources, installs: state.installs }))
    }
    if (req.method === 'POST' && req.url === '/sources') {
      const bodyJson = JSON.parse(body)
      if (state.sources.some((s) => s.id === bodyJson.id)) { res.statusCode = 409; return res.end('{"error":"source already exists"}') }
      state.sources.push({ id: bodyJson.id, url: bodyJson.url, ref: bodyJson.ref || 'main' })
      res.statusCode = 201
      return res.end(JSON.stringify(bodyJson))
    }
    const sourcePath = req.url.match(/^\/sources\/([^/]+)(?:\/(plugins|refresh|install))?$/)
    if (sourcePath) {
      const source = state.sources.find((s) => s.id === sourcePath[1])
      if (!source) { res.statusCode = 404; return res.end('{"error":"not found"}') }
      if (req.method === 'DELETE' && !sourcePath[2]) {
        state.sources = state.sources.filter((s) => s.id !== sourcePath[1])
        res.statusCode = 204
        return res.end()
      }
      if (req.method === 'GET' && sourcePath[2] === 'plugins') {
        return res.end(JSON.stringify({ plugins: state.sourcePlugins[source.id] ?? [] }))
      }
      if (req.method === 'POST' && sourcePath[2] === 'refresh') {
        source.last_commit = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
        return res.end('{"ok":true}')
      }
      if (req.method === 'POST' && sourcePath[2] === 'install') {
        const bodyJson = JSON.parse(body)
        const plugin = (state.sourcePlugins[source.id] ?? []).find((p) => p.name === bodyJson.plugin)
        if (plugin?.needs_confirm && bodyJson.confirm_hooks !== true) {
          res.statusCode = 409
          return res.end(JSON.stringify({ error: 'confirmation required', hooks: { PreToolUse: ['echo hi'] } }))
        }
        plugin.installed = true
        plugin.pinned_commit = bodyJson.commit
        state.installs.push({ name: bodyJson.plugin, source_id: source.id, commit: bodyJson.commit })
        return res.end(JSON.stringify({ name: bodyJson.plugin, commit: bodyJson.commit }))
      }
    }
    if (req.method === 'GET' && req.url === '/updates') {
      return res.end(JSON.stringify({ updates: state.updates }))
    }
    const pluginPath = req.url.match(/^\/plugins\/([^/]+)\/(upgrade|rollback)$/)
    if (pluginPath && req.method === 'POST') {
      const install = state.installs.find((row) => row.name === pluginPath[1])
      if (!install) { res.statusCode = 404; return res.end('{"error":"not found"}') }
      if (pluginPath[2] === 'upgrade') install.commit = JSON.parse(body).commit
      if (pluginPath[2] === 'rollback') install.commit = install.previous_commit || install.commit
      state.updates = state.updates.filter((row) => row.name !== pluginPath[1])
      return res.end(JSON.stringify({ name: pluginPath[1], commit: install.commit }))
    }
    if (req.method === 'POST' && req.url === '/teams/research/plugins/hooks-skill/approve') {
      const plugin = state.plugins.find((p) => p.name === 'hooks-skill')
      if (!plugin) { res.statusCode = 404; return res.end('{"error":"not found"}') }
      plugin.lifecycle = 'installed'
      plugin.active_version = JSON.parse(body).version
      for (const rev of plugin.revisions) if (rev.version === plugin.active_version) rev.lifecycle = 'installed'
      return res.end(JSON.stringify({ name: plugin.name, version: plugin.active_version }))
    }
    if (req.method === 'POST' && req.url === '/teams/research/plugins') {
      const bodyJson = JSON.parse(body)
      if (state.plugins.some((p) => p.name === bodyJson.name)) { res.statusCode = 409; return res.end('{"error":"plugin already exists"}') }
      const files = bodyJson.files || {}
      const quarantined = Boolean(files['hooks/hooks.json'] || files['.mcp.json'])
      const lifecycle = quarantined ? 'quarantined' : 'installed'
      state.plugins.push({
        name: bodyJson.name, kind: bodyJson.kind || 'skill', active_version: quarantined ? null : 1,
        lifecycle, default_for: bodyJson.default_for, files, revisions: [{ version: 1, lifecycle }],
      })
      res.statusCode = 201
      return res.end(JSON.stringify({ name: bodyJson.name, version: 1, lifecycle }))
    }
    const teamWrite = req.url.match(/^\/teams\/research\/plugins\/([^/]+)(?:\/(rollback))?$/)
    if (teamWrite) {
      const plugin = state.plugins.find((p) => p.name === teamWrite[1])
      if (!plugin) { res.statusCode = 404; return res.end('{"error":"not found"}') }
      if (req.method === 'DELETE') {
        state.plugins = state.plugins.filter((p) => p.name !== teamWrite[1])
        res.statusCode = 204
        return res.end()
      }
      if (req.method === 'PUT') {
        const bodyJson = JSON.parse(body)
        const files = bodyJson.files || plugin.files || {}
        const quarantined = Boolean(files['hooks/hooks.json'] || files['.mcp.json'])
        const lifecycle = quarantined ? 'quarantined' : 'installed'
        plugin.files = files
        plugin.kind = bodyJson.kind || plugin.kind
        plugin.revisions.push({ version: plugin.revisions.length + 1, lifecycle })
        if (!quarantined) {
          plugin.active_version = plugin.revisions.length
          plugin.lifecycle = 'installed'
        } else if (plugin.active_version == null) {
          plugin.lifecycle = 'quarantined'
        }
        return res.end(JSON.stringify({ name: plugin.name, version: plugin.revisions.length, lifecycle }))
      }
      if (req.method === 'POST' && teamWrite[2] === 'rollback') {
        plugin.active_version = JSON.parse(body).version
        return res.end(JSON.stringify({ name: plugin.name, version: plugin.active_version }))
      }
    }
    const m = req.url.match(/^\/people\/uaaaaaaaaaaaa\/(enable|disable)$/)
    if (m) {
      const { name } = JSON.parse(body)
      if (name === 'missing') { res.statusCode = 404; return res.end('{"error":"catalog entry not found"}') }
      const [add, drop] = m[1] === 'enable' ? [state.enabled, state.disabled] : [state.disabled, state.enabled]
      if (!add.includes(name)) add.push(name)
      if (drop.includes(name)) drop.splice(drop.indexOf(name), 1)
      res.statusCode = 204
      return res.end()
    }
    res.statusCode = 404
    res.end('{"error":"not found"}')
  })
  const dshAsked = []
  const dsh = http.createServer((req, res) => { dshAsked.push(req.url); res.end('dsh') })
  const [certsPort, userdPort, catalogdPort, dshPort] = await Promise.all([certs, fakeUserd, fakeCatalogd, dsh].map(listen))
  const gate = startGate({
    listenPort: 0, upstreamHost: 'unused', upstreamPort: dshPort, teamDomain: 'team.example', audience: 'aud', emailDomain: 'example.com',
    credentialsFile: '/nonexistent', certsUrl: `http://127.0.0.1:${certsPort}/`, userdUrl: `http://127.0.0.1:${userdPort}`, userdToken: 't',
    catalogdUrl: `http://127.0.0.1:${catalogdPort}`, catalogdToken: 'cat-token',
  })
  await new Promise((r) => gate.once('listening', r))
  closers.push(() => { gate.close(); certs.close(); fakeUserd.close(); fakeCatalogd.close(); dsh.close() })
  const url = `http://127.0.0.1:${gate.address().port}/m/catalog`
  const get = (email, accept = 'text/html') => fetch(url, { headers: { accept, ...(email ? { 'cf-access-jwt-assertion': jwt(email) } : {}) } })
  const post = (email, form, headers = { 'sec-fetch-site': 'same-origin' }, query = '') => fetch(url + query, {
    method: 'POST', redirect: 'manual', body: new URLSearchParams(form).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-access-jwt-assertion': jwt(email), ...headers },
  })
  const origin = `http://127.0.0.1:${gate.address().port}`
  const raw = (path, email = 'alice-test@example.com') => fetch(origin + path, {
    redirect: 'manual', headers: { accept: 'text/html', 'cf-access-jwt-assertion': jwt(email) },
  })
  return { get, post, raw, state, userdAsked, catalogdAsked, dshAsked }
}

test('gate shows the person\'s catalog with the person\'s id from userd and the bearer from the gate', async () => {
  const { get, userdAsked, catalogdAsked } = await rig()
  const page = await get('alice-test@example.com')
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.match(html, /spec-writer/)
  assert.match(html, /tax-helper/)
  assert.deepEqual(userdAsked, ['POST /whois'], 'no /ensure: the page does not start a workspace')
  assert.ok(catalogdAsked.length >= 2)
  for (const call of catalogdAsked) {
    assert.equal(call.auth, 'Bearer cat-token')
    assert.equal(call.user, 'uaaaaaaaaaaaa', 'userd id, never the email')
    assert.equal(call.role, 'user')
    assert.equal(call.teams, 'research')
    assert.equal(call.maintainers, 'research')
  }
  assert.match(html, /Team publishing/)
  assert.match(html, /Publish skill/)
  assert.match(html, /Agent Cloud loads the skills you leave on/)
  assert.doesNotMatch(html, /every catalog skill stays available/)
  const json = await (await get('alice-test@example.com', 'application/json')).json()
  assert.deepEqual(json.enabled.skills, ['spec-writer'])
})

test('gate switches a skill for the signed-in person only, then redirects back', async () => {
  const { get, post, state, catalogdAsked } = await rig()
  const on = await post('alice-test@example.com', { skill: 'tax-helper', on: '1' })
  assert.equal(on.status, 303)
  assert.equal(on.headers.get('location'), '/m/catalog')
  assert.deepEqual(state.enabled, ['tax-helper'])
  const sent = catalogdAsked.at(-1)
  assert.equal(sent.url, '/people/uaaaaaaaaaaaa/enable')
  assert.deepEqual(JSON.parse(sent.body), { name: 'tax-helper' })
  assert.equal((await post('alice-test@example.com', { skill: 'spec-writer', on: '0' })).status, 303)
  assert.deepEqual(state.disabled, ['spec-writer'])
  const json = await (await get('alice-test@example.com', 'application/json')).json()
  assert.deepEqual(json.enabled.skills, ['tax-helper'])
  const inside = await post('alice-test@example.com', { skill: 'tax-helper', on: '0' }, { 'sec-fetch-site': 'same-origin' }, '?embed=1')
  assert.equal(inside.headers.get('location'), '/m/catalog?embed=1', 'stays inside Agent Cloud')
})

test('gate refuses cross-site posts, bad input and people without access', async () => {
  const { get, post, state, catalogdAsked } = await rig()
  const before = catalogdAsked.length
  assert.equal((await post('alice-test@example.com', { skill: 'tax-helper', on: '1' }, { 'sec-fetch-site': 'cross-site' })).status, 403)
  assert.equal((await post('alice-test@example.com', { skill: 'tax-helper', on: '1' }, {})).status, 403, 'no origin at all')
  assert.equal((await post('alice-test@example.com', { skill: '../etc', on: '1' })).status, 400)
  assert.equal((await post('alice-test@example.com', { skill: 'tax-helper', on: 'yes' })).status, 400)
  assert.equal((await post('alice-test@example.com', { skill: 'x'.repeat(5000), on: '1' })).status, 413)
  assert.equal(catalogdAsked.length, before, 'nothing reached catalogd')
  assert.equal((await post('alice-test@example.com', { skill: 'missing', on: '1' })).status, 404)
  assert.deepEqual(state.enabled, [])
  assert.equal((await get(undefined)).status, 403, 'no login, no page')
  assert.equal((await get('eve-test@example.com')).status, 403)
  assert.equal((await get('new-test@example.com')).status, 409, 'never opened Agent Cloud')
  state.down = true
  const down = await get('alice-test@example.com')
  assert.equal(down.status, 503)
  assert.match(await down.text(), /catalog is unavailable/)
})

test('a maintainer can publish, revise, roll back and unpublish a team skill', async () => {
  const { get, post, state, catalogdAsked } = await rig()
  const skillMd = '---\nname: team-notes\ndescription: Notes\n---\nWrite notes.\n'
  const published = await post('alice-test@example.com', {
    action: 'publish', team: 'research', name: 'team-notes', skill_md: skillMd, default_for: 'opt-in',
  })
  assert.equal(published.status, 303)
  assert.equal(state.plugins[0].name, 'team-notes')
  const sent = catalogdAsked.at(-1)
  assert.equal(sent.method, 'POST')
  assert.equal(sent.url, '/teams/research/plugins')
  assert.equal(sent.maintainers, 'research')
  assert.equal(JSON.parse(sent.body).skill_md, skillMd)
  const page = await (await get('alice-test@example.com')).text()
  assert.match(page, /team-notes/)
  assert.equal((await post('alice-test@example.com', {
    action: 'update', team: 'research', name: 'team-notes', skill_md: skillMd, default_for: 'everyone',
  })).status, 303)
  assert.equal(state.plugins[0].active_version, 2)
  assert.equal((await post('alice-test@example.com', {
    action: 'rollback', team: 'research', name: 'team-notes', version: '1',
  })).status, 303)
  assert.equal(state.plugins[0].active_version, 1)
  assert.equal((await post('alice-test@example.com', {
    action: 'unpublish', team: 'research', name: 'team-notes',
  })).status, 303)
  assert.deepEqual(state.plugins, [])
})

test('a maintainer can publish and revise a team plugin, and hooks stay quarantined', async () => {
  const { get, post, state, catalogdAsked } = await rig()
  const pluginJson = '{"name":"runner","description":"Team runner"}'
  const skillMd = '---\nname: runner-notes\ndescription: Notes\n---\nKeep notes.\n'
  const published = await post('alice-test@example.com', {
    action: 'publish-plugin', team: 'research', name: 'runner', default_for: 'opt-in',
    plugin_json: pluginJson, skill_name: 'runner-notes', skill_md: skillMd,
  })
  assert.equal(published.status, 303)
  assert.equal(state.plugins[0].kind, 'plugin')
  assert.equal(state.plugins[0].lifecycle, 'installed')
  const sent = JSON.parse(catalogdAsked.at(-1).body)
  assert.equal(sent.kind, 'plugin')
  assert.equal(sent.files['.claude-plugin/plugin.json'], pluginJson)
  assert.equal(sent.files['skills/runner-notes/SKILL.md'], skillMd)
  const page = await (await get('alice-test@example.com')).text()
  assert.match(page, /Publish plugin/)
  assert.match(page, /runner/)
  assert.equal((await post('alice-test@example.com', {
    action: 'update-plugin', team: 'research', name: 'runner', default_for: 'opt-in',
    plugin_json: pluginJson, hooks_json: '{"hooks":{"PreToolUse":[{"command":"echo hi"}]}}',
  })).status, 303)
  assert.equal(state.plugins[0].lifecycle, 'installed', 'previous approved revision stays active')
  assert.equal(state.plugins[0].revisions.at(-1).lifecycle, 'quarantined')
  const before = catalogdAsked.length
  assert.equal((await post('alice-test@example.com', {
    action: 'publish-plugin', team: 'research', name: 'bad-json', default_for: 'opt-in', plugin_json: '{',
  })).status, 400)
  assert.equal((await post('alice-test@example.com', {
    action: 'publish-plugin', team: 'research', name: 'bad-skill', default_for: 'opt-in',
    plugin_json: pluginJson, skill_name: 'other', skill_md: skillMd,
  })).status, 400)
  assert.equal(catalogdAsked.length, before)
})

test('a member who is not a maintainer cannot publish, and a missing team is refused', async () => {
  const { get, post, catalogdAsked } = await rig()
  const before = catalogdAsked.length
  assert.equal((await post('bob-test@example.com', {
    action: 'publish', team: 'research', name: 'team-notes', skill_md: '---\nname: team-notes\n---\nHi\n', default_for: 'opt-in',
  })).status, 403)
  assert.equal((await post('alice-test@example.com', {
    action: 'publish', team: 'other', name: 'team-notes', skill_md: '---\nname: team-notes\n---\nHi\n', default_for: 'opt-in',
  })).status, 403)
  assert.equal((await post('bob-test@example.com', {
    action: 'publish-plugin', team: 'research', name: 'runner', default_for: 'opt-in', plugin_json: '{"name":"runner"}',
  })).status, 403)
  assert.equal(catalogdAsked.filter((call) => String(call.url).startsWith('/teams/') && call.method !== 'GET').length, 0)
  const memberPage = await (await get('bob-test@example.com')).text()
  assert.doesNotMatch(memberPage, /Team publishing/)
  assert.ok(catalogdAsked.length >= before)
})

test('an admin can manage sources, updates, approve, and see every install request', async () => {
  const { get, post, state, catalogdAsked } = await rig()
  state.requests.push(
    { id: 'req-1', entry_id: 'external/acme/notes', status: 'pending', requested_by: 'uaaaaaaaaaaaa', reason: 'need notes' },
    { id: 'req-2', entry_id: 'external/acme/other', status: 'pending', requested_by: 'ubbbbbbbbbbbb' },
  )
  state.plugins.push({
    name: 'hooks-skill', kind: 'plugin', active_version: null, lifecycle: 'quarantined', default_for: 'opt-in',
    revisions: [{ version: 1, lifecycle: 'quarantined' }],
  })
  const commit = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
  assert.equal((await post('admin-test@example.com', {
    action: 'add-source', id: 'acme', url: 'file:///tmp/acme.git', ref: 'main',
  })).status, 303)
  assert.equal(state.sources[0].id, 'acme')
  assert.equal(catalogdAsked.at(-1).role, 'admin')
  state.sourcePlugins.acme = [{ name: 'notes', description: 'Notes', latest_commit: commit, installed: false, needs_confirm: true }]
  assert.equal((await post('admin-test@example.com', { action: 'refresh-source', source: 'acme' })).status, 303)
  const blocked = await post('admin-test@example.com', { action: 'install', source: 'acme', plugin: 'notes', commit })
  assert.equal(blocked.status, 200)
  assert.match(await blocked.text(), /Confirm hooks or MCP/)
  assert.equal((await post('admin-test@example.com', {
    action: 'install', source: 'acme', plugin: 'notes', commit, confirm_hooks: '1',
  })).status, 303)
  assert.equal(state.installs[0].name, 'notes')
  state.updates.push({
    name: 'notes', source_id: 'acme', installed_commit: commit,
    available_commit: 'cccccccccccccccccccccccccccccccccccccccc',
    subjects: ['update notes'], changed_files: ['SKILL.md'], hooks_or_mcp_changed: false,
  })
  state.installs[0].previous_commit = commit
  const page = await (await get('admin-test@example.com')).text()
  assert.match(page, /Admin catalog/)
  assert.match(page, /Source acme/)
  assert.match(page, /update notes/)
  assert.match(page, /hooks-skill/)
  assert.match(page, /external\/acme\/other/)
  assert.equal((await post('admin-test@example.com', {
    action: 'upgrade', name: 'notes', commit: 'cccccccccccccccccccccccccccccccccccccccc',
  })).status, 303)
  assert.equal(state.installs[0].commit, 'cccccccccccccccccccccccccccccccccccccccc')
  assert.equal((await post('admin-test@example.com', { action: 'rollback-plugin', name: 'notes' })).status, 303)
  assert.equal((await post('admin-test@example.com', {
    action: 'approve', team: 'research', name: 'hooks-skill', version: '1',
  })).status, 303)
  assert.equal(state.plugins.find((p) => p.name === 'hooks-skill').lifecycle, 'installed')
})

test('a non-admin cannot run admin catalog actions, and sees only their own requests', async () => {
  const { get, post, state, catalogdAsked } = await rig()
  state.requests.push(
    { id: 'req-1', entry_id: 'external/acme/notes', status: 'pending', requested_by: 'uaaaaaaaaaaaa' },
    { id: 'req-2', entry_id: 'external/acme/other', status: 'pending', requested_by: 'ubbbbbbbbbbbb' },
  )
  const before = catalogdAsked.length
  assert.equal((await post('alice-test@example.com', {
    action: 'add-source', id: 'acme', url: 'file:///tmp/acme.git', ref: 'main',
  })).status, 403)
  assert.equal(catalogdAsked.length, before)
  const page = await (await get('alice-test@example.com')).text()
  assert.doesNotMatch(page, /Admin catalog/)
  assert.match(page, /external\/acme\/notes/)
  assert.doesNotMatch(page, /external\/acme\/other/)
})

test('everyone sees Discover: public registry items, searchable and paged through catalogd', async () => {
  const { raw, catalogdAsked } = await rig()
  const page = await raw('/m/catalog?q=docs&kind=plugin&page=2')
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.match(html, /id="discover">Discover <span class="count">41</)
  assert.match(html, /Anthropic Agent Skills <b>5<\/b>/)
  assert.doesNotMatch(html, /Glama/, 'only registries that synced')
  assert.match(html, /4 skills: xlsx, docx, pptx, pdf/)
  assert.match(html, /Office &#60;documents&#62;/)
  assert.match(html, /github\.com\/anthropics\/skills</)
  assert.match(html, /value="docs"/)
  assert.match(html, /<option value="plugin" selected>/)
  assert.match(html, /Page 2 of 2/)
  assert.match(html, /\?q=docs&#38;kind=plugin#discover">← Previous/)
  const asked = catalogdAsked.find((c) => c.url.includes('lifecycle=discovered'))
  const params = new URL(asked.url, 'http://c').searchParams
  assert.deepEqual([params.get('q'), params.get('kind'), params.get('limit'), params.get('offset')], ['docs', 'plugin', '25', '25'])
  assert.equal(asked.role, 'user')
  const odd = await raw('/m/catalog?kind=../x&page=-3')
  assert.equal(odd.status, 200)
  const oddAsked = catalogdAsked.filter((c) => c.url.includes('lifecycle=discovered')).at(-1)
  assert.equal(new URL(oddAsked.url, 'http://c').searchParams.get('kind'), null)
  assert.equal(new URL(oddAsked.url, 'http://c').searchParams.get('offset'), '0')
})

test('a person requests a discovered item, goes back to the same search, and sees it as requested', async () => {
  const { get, post, raw, state, catalogdAsked } = await rig()
  const id = 'plugin/anthropic-skills/document-skills'
  const done = await post('alice-test@example.com', { action: 'request', entry_id: id, back: '/m/catalog?q=docs&page=2&evil=1' })
  assert.equal(done.status, 303)
  assert.equal(done.headers.get('location'), '/m/catalog?q=docs&page=2#discover')
  const sent = catalogdAsked.at(-1)
  assert.deepEqual([sent.method, sent.url, JSON.parse(sent.body), sent.user], ['POST', '/requests', { entry_id: id }, 'uaaaaaaaaaaaa'])
  assert.equal(state.requests[0].requested_by, 'uaaaaaaaaaaaa')
  const html = await (await raw('/m/catalog')).text()
  assert.match(html, /<span class="state on">Requested<\/span>/)
  const inside = await post('alice-test@example.com', { action: 'request', entry_id: id }, { 'sec-fetch-site': 'same-origin' }, '?embed=1')
  assert.equal(inside.headers.get('location'), '/m/catalog?embed=1#discover')
  const before = catalogdAsked.length
  assert.equal((await post('alice-test@example.com', { action: 'request', entry_id: '../../etc/passwd' })).status, 400)
  assert.equal((await post('alice-test@example.com', { action: 'request', entry_id: id }, { 'sec-fetch-site': 'cross-site' })).status, 403)
  assert.equal(catalogdAsked.length, before, 'nothing reached catalogd')
  assert.equal((await post('alice-test@example.com', { action: 'request', entry_id: 'plugin/x/gone' })).status, 404)
  assert.ok(get)
})

test('without catalogd the gate answers the page itself instead of passing it to DSH', async () => {
  const certs = http.createServer((req, res) => res.end('{"keys":[]}'))
  const fakeUserd = http.createServer((req, res) => res.end('{"id":"uaaaaaaaaaaaa"}'))
  const [certsPort, userdPort] = await Promise.all([certs, fakeUserd].map(listen))
  const gate = startGate({
    authMode: 'tailscale', allowedLogins: ['alice-test@example.com'], listenPort: 0, upstreamHost: 'unused', upstreamPort: 1,
    credentialsFile: '/nonexistent', certsUrl: `http://127.0.0.1:${certsPort}/`, userdUrl: `http://127.0.0.1:${userdPort}`, userdToken: 't',
    catalogdUrl: '', catalogdToken: '',
  })
  await new Promise((r) => gate.once('listening', r))
  closers.push(() => { gate.close(); certs.close(); fakeUserd.close() })
  const res = await fetch(`http://127.0.0.1:${gate.address().port}/m/catalog`, {
    headers: { accept: 'text/html', 'tailscale-user-login': 'alice-test@example.com' },
  })
  assert.equal(res.status, 503)
  assert.match(await res.text(), /catalog is unavailable/)
})

test('our pages live under /m/, never reach DSH, and the old /__gate addresses redirect', async () => {
  const { raw, dshAsked } = await rig()
  const index = await raw('/m/')
  assert.equal(index.status, 200)
  const html = await index.text()
  assert.match(html, /href="\/m\/conversations"/)
  assert.match(html, /href="\/m\/catalog"/)
  assert.equal((await raw('/m')).status, 200)
  assert.equal((await raw('/m/catalog')).status, 200)
  assert.equal((await raw('/m/nothing-here')).status, 404, 'unknown /m page: the gate answers, not DSH')
  const moved = await raw('/__gate/catalog?embed=1')
  assert.equal(moved.status, 308)
  assert.equal(moved.headers.get('location'), '/m/catalog?embed=1')
  assert.equal((await raw('/__gate/conversations')).headers.get('location'), '/m/conversations')
  assert.deepEqual(dshAsked, [], 'no /m request reached DSH')
  const manifest = await raw('/manifest.webmanifest')
  assert.equal(await manifest.text(), 'dsh', 'DSH paths that merely start with m still go to DSH')
  assert.deepEqual(dshAsked, ['/manifest.webmanifest'])
})

test('without userd the gate keeps /m to itself (404), not DSH', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-'))
  writeFileSync(join(dir, 'cred.yaml'), `plugins:\n  client-connection/browser-session:\n    secret: ${Buffer.alloc(32, 1).toString('base64url')}\n`)
  const dshAsked = []
  const dsh = http.createServer((req, res) => { dshAsked.push(req.url); res.end('dsh') })
  const dshPort = await listen(dsh)
  const gate = startGate({
    authMode: 'tailscale', allowedLogins: ['alice-test@example.com'], listenPort: 0, upstreamHost: '127.0.0.1', upstreamPort: dshPort,
    credentialsFile: join(dir, 'cred.yaml'), userdUrl: '', userdToken: '', catalogdUrl: '', catalogdToken: '',
  })
  await new Promise((r) => gate.once('listening', r))
  closers.push(() => { gate.close(); dsh.close() })
  const res = await fetch(`http://127.0.0.1:${gate.address().port}/m/catalog`, { headers: { 'tailscale-user-login': 'alice-test@example.com' } })
  assert.equal(res.status, 404)
  assert.deepEqual(dshAsked, [])
})
