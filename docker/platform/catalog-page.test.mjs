// Tests for the Catalog page (/__gate/catalog): userd's /whois call and the
// gate's page and form, against a stand-in catalogd.
//   node --test docker/platform/catalog-page.test.mjs
// Spec: docs/dsh_specs/dsh-workspaces-specialists.md ("catalogd", first
// version of the page).
import assert from 'node:assert/strict'
import { createSign, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { catalogPage, sameOrigin, skillSwitch, start as startGate } from '../access-gate/gate.mjs'
import { createUserd } from './userd.mjs'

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
  assert.deepEqual(await (await call(' Alice-Test@example.com ')).json(), { id: alice })
  assert.deepEqual(await (await call('new-test@example.com')).json(), { id: null })
  assert.equal(u.registry.idFor('new-test@example.com'), undefined, 'asking does not register')
  assert.equal((await call('alice-test@example.com', 'wrong')).status, 401)
  assert.equal((await call('not-an-email')).status, 400)
  assert.deepEqual(touched, [])
})

test('userd /whois applies the allow-list', () => {
  const { u } = userd({ allowedEmails: ['alice-test@example.com'] })
  assert.deepEqual(u.whois('eve-test@example.com'), { error: 'not_invited' })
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
    catalogPage({ headers: { accept } }, res, {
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
  assert.equal(JSON.parse(out('application/json').body).entries[0].slug, 'evil')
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
    const { email } = JSON.parse(body)
    if (email === 'eve-test@example.com') { res.statusCode = 403; return res.end('{"error":"not_invited"}') }
    res.end(JSON.stringify({ id: email === 'new-test@example.com' ? null : 'uaaaaaaaaaaaa' }))
  })
  const state = { enabled: [], disabled: [], down: false }
  const catalogdAsked = []
  const fakeCatalogd = http.createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    catalogdAsked.push({ method: req.method, url: req.url, auth: req.headers.authorization, user: req.headers['x-agent-os-user'], role: req.headers['x-agent-os-role'], body })
    if (state.down) { res.statusCode = 503; return res.end('{"error":"catalog unavailable"}') }
    if (req.url.startsWith('/entries')) return res.end(JSON.stringify({ total: 2, entries: [skill('spec-writer'), skill('tax-helper', { default_for: 'opt-in' })] }))
    if (req.url === '/people/uaaaaaaaaaaaa/enabled') {
      const skills = ['spec-writer', ...state.enabled].filter((s) => !state.disabled.includes(s))
      return res.end(JSON.stringify({ enabled: state.enabled, disabled: state.disabled, skills }))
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
  const dsh = http.createServer((req, res) => res.end('dsh'))
  const [certsPort, userdPort, catalogdPort, dshPort] = await Promise.all([certs, fakeUserd, fakeCatalogd, dsh].map(listen))
  const gate = startGate({
    listenPort: 0, upstreamHost: 'unused', upstreamPort: dshPort, teamDomain: 'team.example', audience: 'aud', emailDomain: 'example.com',
    credentialsFile: '/nonexistent', certsUrl: `http://127.0.0.1:${certsPort}/`, userdUrl: `http://127.0.0.1:${userdPort}`, userdToken: 't',
    catalogdUrl: `http://127.0.0.1:${catalogdPort}`, catalogdToken: 'cat-token',
  })
  await new Promise((r) => gate.once('listening', r))
  closers.push(() => { gate.close(); certs.close(); fakeUserd.close(); fakeCatalogd.close(); dsh.close() })
  const url = `http://127.0.0.1:${gate.address().port}/__gate/catalog`
  const get = (email, accept = 'text/html') => fetch(url, { headers: { accept, ...(email ? { 'cf-access-jwt-assertion': jwt(email) } : {}) } })
  const post = (email, form, headers = { 'sec-fetch-site': 'same-origin' }) => fetch(url, {
    method: 'POST', redirect: 'manual', body: new URLSearchParams(form).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-access-jwt-assertion': jwt(email), ...headers },
  })
  return { get, post, state, userdAsked, catalogdAsked }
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
  }
  const json = await (await get('alice-test@example.com', 'application/json')).json()
  assert.deepEqual(json.enabled.skills, ['spec-writer'])
})

test('gate switches a skill for the signed-in person only, then redirects back', async () => {
  const { get, post, state, catalogdAsked } = await rig()
  const on = await post('alice-test@example.com', { skill: 'tax-helper', on: '1' })
  assert.equal(on.status, 303)
  assert.equal(on.headers.get('location'), '/__gate/catalog')
  assert.deepEqual(state.enabled, ['tax-helper'])
  const sent = catalogdAsked.at(-1)
  assert.equal(sent.url, '/people/uaaaaaaaaaaaa/enable')
  assert.deepEqual(JSON.parse(sent.body), { name: 'tax-helper' })
  assert.equal((await post('alice-test@example.com', { skill: 'spec-writer', on: '0' })).status, 303)
  assert.deepEqual(state.disabled, ['spec-writer'])
  const json = await (await get('alice-test@example.com', 'application/json')).json()
  assert.deepEqual(json.enabled.skills, ['tax-helper'])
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
  const res = await fetch(`http://127.0.0.1:${gate.address().port}/__gate/catalog`, {
    headers: { accept: 'text/html', 'tailscale-user-login': 'alice-test@example.com' },
  })
  assert.equal(res.status, 503)
  assert.match(await res.text(), /catalog is unavailable/)
})
