// Tests for the platform GitHub App admin (CW4a): node --test docker/platform/github-app-admin.test.mjs
// A fake fetch stands in for github.com, so this runs offline.
import assert from 'node:assert/strict'
import { createVerify, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, statSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { accessOf, appJwt, buildManifest, githubAppAdmin } from './github-app-admin.mjs'

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const PEM = privateKey.export({ type: 'pkcs1', format: 'pem' })
const URL_ = 'https://agent-cloud.tailaeff92.ts.net'
const ADMIN = 'boss@example.com'

/** A fake GitHub: records calls and answers the endpoints the module uses. */
function fakeGithub({ deviceFlow = true, installs = { 77: { account: 'jolearningusa', repos: ['jolearningusa/agent-os'] } } } = {}) {
  const calls = []
  const answer = (status, body) => ({ status, json: async () => body })
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body })
    let m
    if ((m = url.match(/\/app-manifests\/([^/]+)\/conversions$/))) {
      if (m[1] !== 'goodcode123') return answer(422, { message: 'expired' })
      return answer(201, { id: 4242, slug: 'agent-os', client_id: 'Iv23liEXAMPLE', client_secret: 'cs-secret', webhook_secret: 'wh-secret', pem: PEM, owner: { login: 'jolearningusa' }, html_url: 'https://github.com/apps/agent-os' })
    }
    if (url.endsWith('/login/device/code')) {
      return deviceFlow ? answer(200, { device_code: 'dc', user_code: 'ABCD-1234' }) : answer(400, { error: 'device_flow_disabled' })
    }
    if ((m = url.match(/\/app\/installations\/(\d+)$/))) {
      const inst = installs[m[1]]
      return inst ? answer(200, { id: Number(m[1]), account: { login: inst.account }, repository_selection: 'selected' }) : answer(404, {})
    }
    if ((m = url.match(/\/app\/installations\/(\d+)\/access_tokens$/))) return answer(201, { token: `ghs_inst${m[1]}` })
    if (url.includes('/installation/repositories')) {
      const id = String(init.headers.authorization).replace('token ghs_inst', '')
      return answer(200, { repositories: (installs[id]?.repos ?? []).map((full_name) => ({ full_name })) })
    }
    if (url.endsWith('/app/installations?per_page=100')) return answer(200, Object.keys(installs).map((id) => ({ id: Number(id) })))
    return answer(404, {})
  }
  return { calls, fetchImpl }
}

const make = (opts = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-app-'))
  const gh = fakeGithub(opts)
  const lines = []
  const admin = githubAppAdmin({ dir, publicUrl: URL_, stack: 'agent-os', fetchImpl: gh.fetchImpl, log: (l) => lines.push(l), ...opts.extra })
  return { dir, gh, lines, admin }
}

const stateOf = (url) => new URL(url).searchParams.get('state')

test('manifest: our URLs, webhook off, spec permissions, private App', () => {
  const m = buildManifest({ name: 'Agent OS', publicUrl: `${URL_}/` })
  assert.equal(m.redirect_url, `${URL_}/m/admin/github/created`)
  assert.equal(m.setup_url, `${URL_}/m/admin/github/installed`)
  assert.deepEqual(m.hook_attributes, { url: `${URL_}/m/admin/github/webhook`, active: false })
  assert.equal(m.public, false)
  assert.deepEqual(m.default_events, [])
  assert.deepEqual(m.default_permissions, { contents: 'write', pull_requests: 'write', metadata: 'read', checks: 'read', actions: 'read', statuses: 'read', members: 'read' })
})

test('App JWT is RS256, issued as the App, under ten minutes', () => {
  const now = 1_800_000_000_000
  const [h, p, sig] = appJwt({ appId: 4242, pem: PEM, now }).split('.')
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'RS256', typ: 'JWT' })
  const claims = JSON.parse(Buffer.from(p, 'base64url'))
  assert.equal(claims.iss, '4242')
  assert.ok(claims.exp - claims.iat <= 600)
  assert.ok(createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(sig, 'base64url')))
})

test('full setup: create, device flow, install; secrets stay in a 0600 file and out of status and logs', async () => {
  const { dir, gh, lines, admin } = make()
  assert.equal(admin.status().configured, false)
  assert.equal(admin.clientIdFor('a@example.com').clientId, null)

  const start = admin.startCreate({ actor: ADMIN, org: 'jolearningusa', name: '' })
  assert.match(start.action, /^https:\/\/github\.com\/organizations\/jolearningusa\/settings\/apps\/new\?state=[A-Za-z0-9_-]{43}$/)
  assert.equal(JSON.parse(start.manifest).name, 'Agent OS')

  const created = await admin.finishCreate({ actor: ADMIN, state: stateOf(start.action), code: 'goodcode123' })
  assert.equal(created.configured, true)
  assert.equal(created.app.app_id, 4242)
  assert.equal(created.app.client_id, 'Iv23liEXAMPLE')
  assert.equal(created.ready, false)
  // Not ready yet: nobody gets the stored Client ID.
  assert.equal(admin.clientIdFor('a@example.com').clientId, null)

  const secretFile = join(dir, 'secret.json')
  assert.equal(statSync(secretFile).mode & 0o777, 0o600)
  assert.equal(statSync(join(dir, 'app.json')).mode & 0o777, 0o600)
  assert.equal(JSON.parse(readFileSync(secretFile, 'utf8')).pem, PEM)
  assert.doesNotMatch(readFileSync(join(dir, 'app.json'), 'utf8'), /PRIVATE KEY|cs-secret|wh-secret/)

  const flow = await admin.checkDeviceFlow()
  assert.equal(flow.device_flow, true)
  const deviceCall = gh.calls.find((c) => c.url.endsWith('/login/device/code'))
  assert.equal(deviceCall.body, 'client_id=Iv23liEXAMPLE')

  const install = admin.startInstall({ actor: ADMIN })
  assert.match(install.url, /^https:\/\/github\.com\/apps\/agent-os\/installations\/new\?state=/)
  const done = await admin.finishInstall({ actor: ADMIN, state: stateOf(install.url), installationId: '77' })
  assert.equal(done.ready, true)
  assert.deepEqual(done.installations[0].repos, ['jolearningusa/agent-os'])
  // The installation check was made as the App (JWT), the repo list with the installation token.
  assert.match(gh.calls.find((c) => c.url.endsWith('/app/installations/77')).headers.authorization, /^Bearer ey/)

  assert.deepEqual(admin.clientIdFor('anyone@example.com'), { allowed: true, clientId: 'Iv23liEXAMPLE' })

  const everything = JSON.stringify(admin.status()) + lines.join('\n')
  for (const leak of ['PRIVATE KEY', 'cs-secret', 'wh-secret', 'goodcode123', 'ghs_inst', ADMIN]) {
    assert.ok(!everything.includes(leak), `status or logs contain ${leak}`)
  }
})

test('state is single use, bound to the admin who started, and expires', async () => {
  let clock = 1_000_000
  const { admin } = make({ extra: { now: () => clock } })
  const s1 = stateOf(admin.startCreate({ actor: ADMIN, org: 'jolearningusa' }).action)
  assert.deepEqual(await admin.finishCreate({ actor: 'other@example.com', state: s1, code: 'goodcode123' }), { error: 'bad_state' })
  // Wrong actor burned it: the right actor can't reuse it either.
  assert.deepEqual(await admin.finishCreate({ actor: ADMIN, state: s1, code: 'goodcode123' }), { error: 'bad_state' })
  const s2 = stateOf(admin.startCreate({ actor: ADMIN, org: 'jolearningusa' }).action)
  clock += 11 * 60 * 1000
  assert.deepEqual(await admin.finishCreate({ actor: ADMIN, state: s2, code: 'goodcode123' }), { error: 'bad_state' })
  assert.deepEqual(await admin.finishCreate({ actor: ADMIN, state: 'x', code: 'goodcode123' }), { error: 'bad_state' })
  assert.equal(admin.status().configured, false)
})

test('a failed conversion stores nothing; a second App is refused', async () => {
  const { dir, admin } = make()
  const s = stateOf(admin.startCreate({ actor: ADMIN, org: 'jolearningusa' }).action)
  assert.equal((await admin.finishCreate({ actor: ADMIN, state: s, code: 'expiredcode1' })).error, 'conversion_failed')
  assert.ok(!existsSync(join(dir, 'secret.json')))
  const s2 = stateOf(admin.startCreate({ actor: ADMIN, org: 'jolearningusa' }).action)
  await admin.finishCreate({ actor: ADMIN, state: s2, code: 'goodcode123' })
  assert.deepEqual(admin.startCreate({ actor: ADMIN, org: 'jolearningusa' }), { error: 'already_configured' })
})

test('bad input: org, name, code, no https public URL', async () => {
  const { admin } = make()
  assert.deepEqual(admin.startCreate({ actor: ADMIN, org: 'bad org' }), { error: 'bad_org' })
  assert.deepEqual(admin.startCreate({ actor: ADMIN, org: 'jolearningusa', name: 'x'.repeat(35) }), { error: 'bad_name' })
  const s = stateOf(admin.startCreate({ actor: ADMIN, org: 'jolearningusa' }).action)
  assert.deepEqual(await admin.finishCreate({ actor: ADMIN, state: s, code: '../../x' }), { error: 'bad_code' })
  const plain = githubAppAdmin({ dir: mkdtempSync(join(tmpdir(), 'gh-app-')), publicUrl: 'http://x', fetchImpl: async () => { throw new Error('no') } })
  assert.deepEqual(plain.startCreate({ actor: ADMIN, org: 'jolearningusa' }), { error: 'no_public_url' })
})

async function readyAdmin(opts) {
  const ctx = make(opts)
  const { admin } = ctx
  await admin.finishCreate({ actor: ADMIN, state: stateOf(admin.startCreate({ actor: ADMIN, org: 'jolearningusa' }).action), code: 'goodcode123' })
  await admin.checkDeviceFlow()
  await admin.finishInstall({ actor: ADMIN, state: stateOf(admin.startInstall({ actor: ADMIN }).url), installationId: 77 })
  return ctx
}

test('device flow off is reported, and keeps the App not ready', async () => {
  const { admin } = make({ deviceFlow: false })
  await admin.finishCreate({ actor: ADMIN, state: stateOf(admin.startCreate({ actor: ADMIN, org: 'jolearningusa' }).action), code: 'goodcode123' })
  assert.equal((await admin.checkDeviceFlow()).device_flow, false)
  await admin.finishInstall({ actor: ADMIN, state: stateOf(admin.startInstall({ actor: ADMIN }).url), installationId: 77 })
  assert.equal(admin.status().ready, false)
})

test('an installation of another App is refused', async () => {
  const { admin } = make()
  await admin.finishCreate({ actor: ADMIN, state: stateOf(admin.startCreate({ actor: ADMIN, org: 'jolearningusa' }).action), code: 'goodcode123' })
  const out = await admin.finishInstall({ actor: ADMIN, state: stateOf(admin.startInstall({ actor: ADMIN }).url), installationId: 99 })
  assert.equal(out.error, 'not_this_app')
  assert.deepEqual(admin.status().installations, [])
})

test('only listed people get the connection; everyone else gets none', async () => {
  const { admin } = await readyAdmin()
  admin.setAccess({ mode: 'listed', emails: ['Alice@Example.com', 'not-an-email'] })
  assert.deepEqual(admin.status().access, { mode: 'listed', emails: ['alice@example.com'] })
  assert.deepEqual(admin.clientIdFor('alice@example.com'), { allowed: true, clientId: 'Iv23liEXAMPLE' })
  assert.deepEqual(admin.clientIdFor('bob@example.com'), { allowed: false, clientId: null })
  assert.deepEqual(admin.setAccess({ mode: 'some' }), { error: 'bad_mode' })
  admin.setAccess({ mode: 'everyone', emails: ['alice@example.com'] })
  assert.equal(admin.clientIdFor('bob@example.com').allowed, true)
  assert.deepEqual(accessOf(null), { mode: 'everyone', emails: [] })
})

test('refresh re-reads installations; forget removes both files and falls back to the env Client ID', async () => {
  const { dir, admin } = await readyAdmin({ extra: { envClientId: 'Iv23liHAND' } })
  assert.equal((await admin.refresh()).installations.length, 1)
  admin.forget()
  assert.ok(!existsSync(join(dir, 'app.json')) && !existsSync(join(dir, 'secret.json')))
  assert.equal(admin.status().configured, false)
  assert.deepEqual(admin.clientIdFor('a@example.com'), { allowed: true, clientId: 'Iv23liHAND' })
})
