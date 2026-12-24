// Profile load and catalogd forwarder for @jolearningusa/dsh-catalog.
//   node --test docker/platform/dsh-catalog.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync,
} from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  DEFAULT_PLUGIN_DIR, EXEMPT_DSH_VERSION, EXEMPT_PLUGIN_VERSION, PLUGIN_NAME,
  WEB_PROFILE_BUNDLES, ensureProfile, prepare, readRuntimeVersion, routeAllowed,
  spawnDetachedForwarder, startForwarder,
} from './dsh-catalog.mjs'

const PLUGIN_DIR = fileURLToPath(new URL('../../llm-agents/catalog/harness-plugins/dsh-catalog/', import.meta.url))
const BUNDLES_TS = fileURLToPath(new URL('../../vendor/dsh/packages/util/official-bundles/src/bundles.ts', import.meta.url))
const pluginCheckedOut = existsSync(join(PLUGIN_DIR, 'src/client.ts'))
const closers = []
after(() => Promise.all(closers.splice(0).map((close) => close())))

function tempHome() {
  return mkdtempSync(join(tmpdir(), 'dsh-catalog-'))
}

// CI checks out this repo with submodules off. Profile tests use this stand-in
// package. The real plugin client runs only when llm-agents is checked out.
function fixturePlugin() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-plugin-'))
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
    name: PLUGIN_NAME,
    version: EXEMPT_PLUGIN_VERSION,
  })}\n`)
  return dir
}

const ENTRY = {
  id: 'first-party/skill/spec-writer',
  slug: 'spec-writer',
  title: 'Spec Writer',
  description: 'Write a design spec before implementing changes.',
  kind: 'skill',
  origin: 'first_party',
  scope: 'platform',
  lifecycle: 'installed',
  trust_tier: 'first_party',
  distributions: [{ id: 'files', mode: 'static_files', transport: 'none' }],
  sources: [],
}

test('web profile bundles match the pinned DSH template', {
  skip: existsSync(BUNDLES_TS) ? false : 'vendor/dsh is not checked out',
}, () => {
  const source = readFileSync(BUNDLES_TS, 'utf8')
  const match = source.match(/web:\s*\{\s*bundles:\s*\[([^\]]+)\]/)
  assert.ok(match, 'web template missing')
  const bundles = [...match[1].matchAll(/'([^']+)'/g)].map((item) => item[1])
  assert.deepEqual(bundles, WEB_PROFILE_BUNDLES)
})

test('a new web profile gains the catalog bundle, symlink, and the checked exemption only', () => {
  const home = tempHome()
  const pluginDir = fixturePlugin()
  const first = ensureProfile({ home, pluginDir, runtimeVersion: EXEMPT_DSH_VERSION })
  assert.equal(first.exempted, true)
  assert.equal(first.version, EXEMPT_PLUGIN_VERSION)
  const manifest = JSON.parse(readFileSync(join(first.dir, 'package.json'), 'utf8'))
  assert.deepEqual(manifest.dsh.profile.bundles, [...WEB_PROFILE_BUNDLES, PLUGIN_NAME])
  assert.equal(readlinkSync(join(first.dir, 'node_modules', '@jolearningusa', 'dsh-catalog')), resolve(pluginDir))
  const exemption = JSON.parse(readFileSync(join(first.dir, 'compatibility.json'), 'utf8'))
  assert.deepEqual(exemption[`${PLUGIN_NAME}@${EXEMPT_PLUGIN_VERSION}`], [EXEMPT_DSH_VERSION])
  ensureProfile({ home, pluginDir, runtimeVersion: EXEMPT_DSH_VERSION })
  const again = JSON.parse(readFileSync(join(first.dir, 'package.json'), 'utf8'))
  assert.deepEqual(again.dsh.profile.bundles, manifest.dsh.profile.bundles)
  assert.equal(existsSync(join(first.dir, 'cordis.patch.yml')), true)
  assert.equal(existsSync(join(first.dir, 'pnpm-workspace.yaml')), true)
})

test('an existing profile keeps its bundles and an unknown dsh version is not exempted', () => {
  const home = tempHome()
  const dir = join(home, 'profiles', 'web')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-web',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@example/extra'] } },
  }, null, 2)}\n`)
  writeFileSync(join(dir, 'compatibility.json'), '{"not": "a list"}\n')
  const pluginDir = fixturePlugin()
  const broken = ensureProfile({ home, pluginDir, runtimeVersion: EXEMPT_DSH_VERSION })
  assert.equal(broken.exempted, false)
  assert.equal(readFileSync(join(dir, 'compatibility.json'), 'utf8'), '{"not": "a list"}\n')
  const kept = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  assert.deepEqual(kept.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@example/extra', PLUGIN_NAME])

  const other = tempHome()
  const skipped = ensureProfile({ home: other, pluginDir, runtimeVersion: '9.9.9' })
  assert.equal(skipped.exempted, false)
  assert.equal(existsSync(join(skipped.dir, 'compatibility.json')), false)
})

test('runtime version is read from app-boot when the caller does not pass one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'app-boot-'))
  const pkg = join(dir, 'package.json')
  writeFileSync(pkg, '{"version":"0.2.2-alpha.2"}\n')
  assert.equal(readRuntimeVersion(undefined, pkg), '0.2.2-alpha.2')
  assert.equal(readRuntimeVersion('1.2.3', pkg), '1.2.3')
  assert.equal(readRuntimeVersion(undefined, join(dir, 'missing.json')), undefined)
})

test('an ambient CATALOGD_TOKEN is not copied into the plugin overlay', async () => {
  const home = tempHome()
  const patch = join(home, 'overlay.yml')
  const result = await prepare({
    DSH_HOME: home,
    DSH_CATALOG_PLUGIN_DIR: fixturePlugin(),
    DSH_RUNTIME_VERSION: EXEMPT_DSH_VERSION,
    DSH_CATALOG_PLUGIN_PATCH: patch,
    AGENT_OS_USER: 'uabc123',
    AGENT_OS_TEAMS: 'research,ops',
    CATALOGD_TOKEN: 'should-not-be-copied',
  }, {
    spawnForwarder: async () => {
      throw new Error('forwarder should not start without a token file')
    },
  })
  assert.equal(result.forwarder, null)
  assert.equal(result.patch, patch)
  const text = readFileSync(patch, 'utf8')
  assert.equal(text.includes('should-not-be-copied'), false)
  assert.equal(text.includes('CATALOGD_TOKEN'), false)
  assert.match(text, /userId: uabc123/)
  assert.match(text, /teams: \[research, ops\]/)
  assert.equal(text.includes('baseUrl'), false)
})

test('the forwarder forces role user, serves search and inspect, and blocks admin paths', async () => {
  const seen = []
  const upstream = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      seen.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        role: req.headers['x-agent-os-role'],
        user: req.headers['x-agent-os-user'],
        teams: req.headers['x-agent-os-teams'],
        maintainers: req.headers['x-agent-os-maintainer-teams'],
        body: Buffer.concat(chunks).toString('utf8'),
      })
      if (req.method === 'GET' && req.url.startsWith('/entries?')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ total: 1, offset: 0, limit: 25, entries: [ENTRY] }))
        return
      }
      if (req.method === 'GET' && req.url === '/entries/first-party/skill/spec-writer') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(ENTRY))
        return
      }
      if (req.method === 'POST' && (req.url === '/people/uperson/enable' || req.url === '/people/uperson/disable')) {
        res.writeHead(204)
        res.end()
        return
      }
      if (req.method === 'POST' && req.url === '/requests') {
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 'req-1', status: 'pending', entry_id: ENTRY.id }))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'not found' }))
    })
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  closers.push(() => new Promise((resolve) => upstream.close(resolve)))
  const token = 'test-catalog-token'
  const forwarder = await startForwarder({
    token,
    upstream: `http://127.0.0.1:${upstream.address().port}`,
    userId: 'uperson',
    teams: ['research'],
  })
  closers.push(() => forwarder.close())

  const admin = await fetch(`${forwarder.url}/sources`, {
    headers: { authorization: 'Bearer attacker', 'x-agent-os-role': 'admin' },
  })
  assert.equal(admin.status, 403)
  assert.equal(seen.length, 0)

  const clientHeaders = { 'x-agent-os-role': 'admin', 'x-agent-os-user': 'someone', 'x-agent-os-teams': 'spoofed', 'x-agent-os-maintainer-teams': 'research' }
  const listed = await fetch(`${forwarder.url}/entries?q=spec`, { headers: clientHeaders })
  assert.equal(listed.status, 200)
  assert.equal((await listed.json()).entries[0].id, ENTRY.id)
  assert.equal(seen[0].teams, 'research')
  assert.equal(seen[0].maintainers, undefined)
  const teamWrite = await fetch(`${forwarder.url}/teams/research/plugins`, { method: 'POST', headers: clientHeaders })
  assert.equal(teamWrite.status, 403)
  const inspected = await fetch(`${forwarder.url}/entries/${ENTRY.id}`, { headers: clientHeaders })
  assert.equal(inspected.status, 200)
  assert.equal((await inspected.json()).slug, 'spec-writer')
  const toggle = await fetch(`${forwarder.url}/people/uperson/enable`, {
    method: 'POST',
    headers: { ...clientHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'spec-writer' }),
  })
  assert.equal(toggle.status, 204)
  const alias = await fetch(`${forwarder.url}/people/uperson/skills/spec-writer`, {
    method: 'POST', headers: clientHeaders,
  })
  assert.equal(alias.status, 404)
  const requested = await fetch(`${forwarder.url}/requests`, {
    method: 'POST',
    headers: { ...clientHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ entry_id: ENTRY.id }),
  })
  assert.equal(requested.status, 201)

  if (pluginCheckedOut) {
    const plugin = pathToPlugin(PLUGIN_DIR)
    const { CatalogClient } = await import(plugin.client)
    const { createCatalogTool } = await import(plugin.tools)
    const client = new CatalogClient({ baseUrl: forwarder.url, userId: 'uperson' })
    const tool = createCatalogTool(client)
    const exec = { signal: AbortSignal.timeout(5000) }
    const enabled = JSON.parse(await tool.execute({ action: 'toggle_skill', skill: 'spec-writer', enabled: true }, exec))
    assert.equal(enabled.skill, 'spec-writer')
    assert.equal(enabled.enabled, true)
    const installed = JSON.parse(await tool.execute({ action: 'request_install', id: ENTRY.id }, exec))
    assert.equal(installed.entryId, ENTRY.id)
    assert.equal(installed.status, 'pending')
  }
  assert.equal(seen.every((call) => call.authorization === `Bearer ${token}`), true)
  assert.equal(seen.every((call) => call.role === 'user'), true)
  assert.equal(seen.some((call) => call.url.startsWith('/entries?')), true)
  assert.equal(seen.some((call) => call.url === '/entries/first-party/skill/spec-writer'), true)
  assert.equal(seen.some((call) => call.method === 'POST' && call.url === '/people/uperson/enable'), true)
  assert.equal(seen.some((call) => call.method === 'POST' && call.url.includes('/skills/')), true)
  assert.equal(seen.some((call) => call.method === 'POST' && call.url === '/requests'), true)
  assert.equal(seen.some((call) => call.url.startsWith('/sources')), false)
})

test('prepare reads the token file, deletes it, and does not put it in the overlay', async () => {
  const home = tempHome()
  const tokenFile = join(home, 'catalog-token')
  const token = 'test-catalog-token'
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 })
  chmodSync(tokenFile, 0o600)
  let captured
  const patch = join(home, 'overlay.yml')
  const result = await prepare({
    DSH_HOME: home,
    DSH_CATALOG_PLUGIN_DIR: fixturePlugin(),
    DSH_RUNTIME_VERSION: EXEMPT_DSH_VERSION,
    DSH_CATALOG_TOKEN_FILE: tokenFile,
    DSH_CATALOG_PLUGIN_PATCH: patch,
    DSH_CATALOG_UPSTREAM: 'http://127.0.0.1:9',
    AGENT_OS_USER: 'uabc123',
    CATALOGD_TOKEN: token,
  }, {
    spawnForwarder: async (options) => {
      captured = options
      return { url: 'http://127.0.0.1:3210', close: async () => {} }
    },
  })
  assert.equal(existsSync(tokenFile), false)
  assert.equal(captured.token, token)
  assert.equal(captured.userId, 'uabc123')
  const text = readFileSync(result.patch, 'utf8')
  assert.equal(text.includes(token), false)
  assert.match(text, /baseUrl: http:\/\/127\.0\.0\.1:3210/)
  assert.match(text, /userId: uabc123/)
})

test('a detached forwarder process does not receive the admin token', { skip: process.platform !== 'linux' && 'reads /proc, Linux only' }, async () => {
  const token = 'test-catalog-token'
  const previous = process.env.CATALOGD_TOKEN
  process.env.CATALOGD_TOKEN = token
  let forwarder
  try {
    forwarder = await spawnDetachedForwarder({
      token, upstream: 'http://127.0.0.1:9', userId: 'uabc123',
    })
    const environ = readFileSync(`/proc/${forwarder.pid}/environ`).toString('utf8')
    const cmdline = readFileSync(`/proc/${forwarder.pid}/cmdline`).toString('utf8')
    assert.equal(environ.includes(token), false)
    assert.equal(environ.includes('CATALOGD_TOKEN'), false)
    assert.equal(cmdline.includes(token), false)
    const health = await fetch(`${forwarder.url}/healthz`)
    assert.equal(health.status, 502)
  } finally {
    if (previous === undefined) delete process.env.CATALOGD_TOKEN
    else process.env.CATALOGD_TOKEN = previous
    if (forwarder?.pid) {
      try { process.kill(forwarder.pid, 'SIGTERM') } catch { /* already exited */ }
    }
  }
})

test('missing plugin directory prepares nothing', async () => {
  const result = await prepare({
    DSH_HOME: tempHome(),
    DSH_CATALOG_PLUGIN_DIR: join(tmpdir(), 'no-such-dsh-catalog'),
    CATALOGD_TOKEN: 'test-catalog-token',
  })
  assert.equal(result.patch, '')
  assert.equal(result.forwarder, null)
})

test('route allow-list matches the plugin actions and refuses admin paths', () => {
  assert.equal(routeAllowed('GET', '/healthz'), true)
  assert.equal(routeAllowed('GET', '/entries'), true)
  assert.equal(routeAllowed('GET', '/entries/first-party/skill/spec-writer'), true)
  assert.equal(routeAllowed('GET', '/registries'), true)
  assert.equal(routeAllowed('POST', '/people/me/enable'), true)
  assert.equal(routeAllowed('POST', '/people/me/disable'), true)
  assert.equal(routeAllowed('POST', '/people/me/skills/spec-writer'), true)
  assert.equal(routeAllowed('DELETE', '/people/me/skills/spec-writer'), true)
  assert.equal(routeAllowed('POST', '/requests'), true)
  assert.equal(routeAllowed('GET', '/people/me/enabled'), false)
  assert.equal(routeAllowed('GET', '/sources'), false)
  assert.equal(routeAllowed('POST', '/plugins/example/upgrade'), false)
  assert.equal(routeAllowed('GET', '/teams/research/plugins'), false)
  assert.equal(routeAllowed('POST', '/teams/research/plugins'), false)
  assert.equal(routeAllowed('GET', '/entries/../sources'), false)
  assert.equal(DEFAULT_PLUGIN_DIR.endsWith('/catalog/harness-plugins/dsh-catalog'), true)
})

test('the entrypoint prepares the plugin and drops CATALOGD_TOKEN before exec', () => {
  const entrypoint = fileURLToPath(new URL('../dsh/entrypoint.sh', import.meta.url))
  const entry = readFileSync(entrypoint, 'utf8')
  const image = readFileSync(fileURLToPath(new URL('../dsh/Dockerfile', import.meta.url)), 'utf8')
  assert.match(entry, /dsh-catalog\.mjs prepare/)
  assert.match(entry, /^unset CATALOGD_TOKEN$/m)
  assert.match(entry, /catalog_plugin_patch/)
  assert.match(image, /dsh-catalog\.mjs/)
  const syntax = spawnSync('sh', ['-n', entrypoint])
  assert.equal(syntax.status, 0)
})

function pathToPlugin(dir) {
  const root = pathToFileURL(dir.endsWith('/') ? dir : `${dir}/`)
  return {
    client: new URL('src/client.ts', root),
    tools: new URL('src/tools.ts', root),
  }
}
