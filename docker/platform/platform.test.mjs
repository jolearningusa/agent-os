// Tests for userd, model-proxy and the gate's per-person mode:
//   node --test docker/platform/platform.test.mjs
// A fake Docker API (in memory) and fake upstreams stand in for the real
// ones, so this runs offline with no Docker.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, utimesSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { dshCookieName } from '../access-gate/gate.mjs'
import { loginHeaders, startTailnetGate } from '../access-gate/platform-test.mjs'
import { collectUsage, createModelProxy, usageScanner } from './model-proxy.mjs'
import { modelToken, userFromModelToken } from './tokens.mjs'
import { browserSecret, createUserd, imageReference, newUserId } from './userd.mjs'

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)))
const closers = []
after(() => closers.forEach((c) => c()))

// ---- a fake Docker Engine -------------------------------------------------

function fakeDocker() {
  const containers = new Map()
  const networks = new Map()
  const images = new Set(['agent-os-dsh:test', 'agent-os-dsh-dev:test'])
  const err = (status, message) => Object.assign(new Error(message), { status })
  return {
    containers, networks, images, health: 'healthy',
    async inspectContainer(name) {
      const c = containers.get(name)
      if (!c) return undefined
      return { ...c, State: { ...c.State, Health: { Status: this.health } } }
    },
    async listContainers(labels) {
      const [k, v] = labels[0].split('=')
      return [...containers.values()].filter((c) => c.Config.Labels[k] === v)
        .map((c) => ({ Labels: c.Config.Labels, State: c.State.Running ? 'running' : 'exited' }))
    },
    async createContainer(name, config) {
      if (containers.has(name)) throw err(409, 'exists')
      containers.set(name, { Name: name, Config: { ...config, Labels: config.Labels }, HostConfig: config.HostConfig, State: { Running: false } })
    },
    async startContainer(name) { containers.get(name).State = { Running: true, StartedAt: new Date().toISOString() } },
    async stopContainer(name) { if (!containers.has(name)) throw err(404, 'no'); containers.get(name).State.Running = false },
    async removeContainer(name) { if (!containers.delete(name)) throw err(404, 'no') },
    async inspectImage(ref) { return this.images.has(ref) ? { Id: `sha256:${ref}` } : undefined },
    async inspectNetwork(name) { return networks.get(name) },
    async createNetwork(name) { networks.set(name, { Name: name, Containers: {} }) },
    async removeNetwork(name) { networks.delete(name) },
    async connectNetwork(net, container) {
      if (container === 'missing-service') throw err(404, 'no such container')
      networks.get(net).Containers[container] = { Name: container }
    },
    async disconnectNetwork(net, container) { delete networks.get(net)?.Containers[container] },
  }
}

const secret32 = randomBytes(32)
const credentials = (secret) => `version: 1
records:
  client-connection/browser-session:
    kind: grant
    payload:
      version: 1
      secret: ${secret.toString('base64url')}
`

function userdFixture(overrides = {}) {
  const usersDir = mkdtempSync(join(tmpdir(), 'userd-'))
  const docker = fakeDocker()
  const cfg = {
    token: 'userd-token', usersDir, image: 'agent-os-dsh:test', maxRunning: 2, idleMs: 30 * 60000,
    cpus: 2, memoryMb: 3072, pids: 512,
    attach: ['agent-os-access-gate:gateway', 'agent-os-model-proxy:model-proxy'],
    modelProxyUrl: 'http://model-proxy:8090', modelProxySecret: 'proxy-secret',
    publicUrl: 'https://agent.example/', trustedHosts: 'agent.example', allowedEmails: [], usageFile: '',
    ollamaModel: 'qwen3:8b', ollamaContext: '16384', ...overrides,
  }
  const logs = []
  const userd = createUserd(cfg, docker, (line) => logs.push(line))
  const settle = () => new Promise((r) => setTimeout(r, 20)) // let background starts finish
  return { cfg, docker, userd, logs, settle, usersDir }
}

// ---- userd ------------------------------------------------------------------

test('user ids are docker-safe and tokens bind to one id', () => {
  const id = newUserId()
  assert.match(id, /^u[a-z2-7]{12}$/)
  const token = modelToken('s', id)
  assert.equal(userFromModelToken('s', token), id)
  assert.equal(userFromModelToken('other-secret', token), undefined)
  const other = newUserId()
  assert.equal(userFromModelToken('s', token.replace(id, other)), undefined, 'swapping the id breaks the token')
})

test('first visit registers the person and starts an isolated, limited container', async () => {
  const { userd, docker, settle, usersDir } = userdFixture()
  const first = await userd.ensure('Alice-Test@Example.com')
  assert.equal(first.state, 'starting')
  await settle()
  const { id } = first
  const c = docker.containers.get(`dsh-${id}`)
  assert.ok(c, 'container created')
  const env = Object.fromEntries(c.Config.Env.map((e) => e.split(/=(.*)/s).slice(0, 2)))
  assert.equal(env.DEEPSEEK_BASE_URL, 'http://model-proxy:8090/anthropic')
  assert.equal(userFromModelToken('proxy-secret', env.DEEPSEEK_API_KEY), id, 'DSH gets a per-person token, not a real key')
  assert.equal(env.OLLAMA_MODEL, 'qwen3:8b')
  assert.equal(env.OLLAMA_BASE_URL, 'http://model-proxy:8090/ollama/v1')
  assert.deepEqual(c.HostConfig.Binds, [`${usersDir}/${id}/home:/data/dsh-home`, `${usersDir}/${id}/workspace:/workspace`])
  assert.equal(c.HostConfig.NetworkMode, `agent-os-u-${id}`)
  assert.equal(c.HostConfig.Memory, 3072 * 1024 * 1024)
  assert.equal(c.HostConfig.NanoCpus, 2e9)
  assert.equal(c.HostConfig.PidsLimit, 512)
  assert.deepEqual(c.HostConfig.CapDrop, ['ALL'])
  const members = Object.keys(docker.networks.get(`agent-os-u-${id}`).Containers).sort()
  assert.deepEqual(members, ['agent-os-access-gate', 'agent-os-model-proxy'], 'only the gate and proxy join the person network')
  // Same email (any case) -> same id; registry on disk.
  assert.equal((await userd.ensure('alice-test@example.com')).id, id)
  assert.equal(JSON.parse(readFileSync(join(usersDir, 'registry.json'), 'utf8')).users['alice-test@example.com'].id, id)
})

test('the platform catalog is mounted read-only as DSH bundled skills, only when it exists', async () => {
  const catalogDir = mkdtempSync(join(tmpdir(), 'catalog-'))
  const envOf = (c) => Object.fromEntries(c.Config.Env.map((e) => e.split(/=(.*)/s).slice(0, 2)))
  // Folder without skills/ yet (never fetched): nothing mounted.
  let f = userdFixture({ catalogDir })
  let { id } = await f.userd.ensure('carol-test@example.com')
  await f.settle()
  let c = f.docker.containers.get(`dsh-${id}`)
  assert.equal(c.HostConfig.Binds.length, 2)
  assert.equal(envOf(c).DSH_BUNDLED_SKILL_DIR, undefined)
  assert.equal(envOf(c).DSH_CATALOG_PATCH, undefined)
  // After a fetch: mounted read-only, and DSH reads its skills/ folder and plugins patch.
  mkdirSync(join(catalogDir, 'skills'))
  f = userdFixture({ catalogDir })
  ;({ id } = await f.userd.ensure('dave-test@example.com'))
  await f.settle()
  c = f.docker.containers.get(`dsh-${id}`)
  assert.equal(c.HostConfig.Binds[2], `${catalogDir}:/opt/agent-os/catalog:ro`)
  assert.equal(envOf(c).DSH_BUNDLED_SKILL_DIR, '/data/dsh-home/.catalog-skills')
  assert.equal(envOf(c).DSH_CATALOG_PATCH, '/opt/agent-os/catalog/plugins.patch.yml')
  assert.equal(envOf(c).CATALOGD_TOKEN, undefined)
  assert.equal(lstatSync(join(f.usersDir, id, 'home', '.catalog-skills')).isDirectory(), true)
})

test('userd refreshes .catalog-skills from catalogd before the container starts', async () => {
  const catalogDir = mkdtempSync(join(tmpdir(), 'catalog-'))
  mkdirSync(join(catalogDir, 'skills', 'spec-writer'), { recursive: true })
  mkdirSync(join(catalogDir, 'skills', 'tax-helper'), { recursive: true })
  writeFileSync(join(catalogDir, 'skills', 'spec-writer', 'SKILL.md'), '---\nname: spec-writer\n---\n')
  writeFileSync(join(catalogDir, 'skills', 'tax-helper', 'SKILL.md'), '---\nname: tax-helper\n---\n')
  const asked = []
  const catalogd = http.createServer((req, res) => {
    asked.push({ url: req.url, user: req.headers['x-agent-os-user'], auth: req.headers.authorization, role: req.headers['x-agent-os-role'] })
    if (req.url === '/people/' + req.headers['x-agent-os-user'] + '/enabled') {
      return res.end(JSON.stringify({ enabled: [], disabled: ['tax-helper'], skills: ['spec-writer'] }))
    }
    if (req.url.startsWith('/entries')) {
      return res.end(JSON.stringify({
        entries: [
          { slug: 'spec-writer', kind: 'skill', lifecycle: 'installed', scope: 'platform', default_for: 'everyone' },
          { slug: 'tax-helper', kind: 'skill', lifecycle: 'installed', scope: 'platform', default_for: 'opt-in' },
        ],
      }))
    }
    res.statusCode = 404
    res.end('{}')
  })
  const catalogPort = await listen(catalogd)
  closers.push(() => catalogd.close())
  const f = userdFixture({
    catalogDir, catalogToken: 'cat-token', catalogUrl: `http://127.0.0.1:${catalogPort}`,
  })
  const { id } = await f.userd.ensure('erin-test@example.com')
  for (let i = 0; i < 50 && !f.docker.containers.get(`dsh-${id}`); i++) await f.settle()
  const links = join(f.usersDir, id, 'home', '.catalog-skills')
  assert.deepEqual(readdirSync(links), ['spec-writer'])
  assert.equal(readlinkSync(join(links, 'spec-writer')), '/opt/agent-os/catalog/skills/spec-writer')
  assert.equal(asked.every((call) => call.auth === 'Bearer cat-token' && call.user === id && call.role === 'user'), true)
  const env = Object.fromEntries(f.docker.containers.get(`dsh-${id}`).Config.Env.map((e) => e.split(/=(.*)/s).slice(0, 2)))
  assert.equal(env.DSH_BUNDLED_SKILL_DIR, '/data/dsh-home/.catalog-skills')
  assert.equal(env.CATALOGD_TOKEN, undefined)
})

test('a catalogd outage keeps existing .catalog-skills links and still starts DSH', async () => {
  const catalogDir = mkdtempSync(join(tmpdir(), 'catalog-'))
  mkdirSync(join(catalogDir, 'skills', 'spec-writer'), { recursive: true })
  writeFileSync(join(catalogDir, 'skills', 'spec-writer', 'SKILL.md'), '---\nname: spec-writer\n---\n')
  const catalogd = http.createServer((_req, res) => { res.statusCode = 503; res.end('{"error":"down"}') })
  const catalogPort = await listen(catalogd)
  closers.push(() => catalogd.close())
  const f = userdFixture({
    catalogDir, catalogToken: 'cat-token', catalogUrl: `http://127.0.0.1:${catalogPort}`,
  })
  const id = f.userd.registry.create('erin-test@example.com')
  const links = join(f.usersDir, id, 'home', '.catalog-skills')
  mkdirSync(links, { recursive: true })
  writeFileSync(join(links, 'kept'), 'placeholder')
  await f.userd.ensure('erin-test@example.com')
  for (let i = 0; i < 50 && !f.docker.containers.get(`dsh-${id}`); i++) await f.settle()
  assert.deepEqual(readdirSync(links), ['kept'])
  assert.ok(f.docker.containers.get(`dsh-${id}`), 'container still starts')
})

test('the catalog admin token is a file bind, not a DSH environment variable', async () => {
  const catalogDir = mkdtempSync(join(tmpdir(), 'catalog-'))
  mkdirSync(join(catalogDir, 'skills'))
  const token = 'test-catalog-token'
  const f = userdFixture({ catalogDir, catalogToken: token })
  const { id } = await f.userd.ensure('erin-test@example.com')
  await f.settle()
  const c = f.docker.containers.get(`dsh-${id}`)
  const env = Object.fromEntries(c.Config.Env.map((e) => e.split(/=(.*)/s).slice(0, 2)))
  assert.equal(env.CATALOGD_TOKEN, undefined)
  assert.equal(env.DSH_CATALOG_TOKEN_FILE, '/run/agent-os/catalog-secret/token')
  assert.equal(c.Config.Env.join('\n').includes(token), false)
  const bind = c.HostConfig.Binds.find((item) => item.endsWith(':/run/agent-os/catalog-secret'))
  assert.ok(bind)
  assert.equal(readFileSync(join(bind.slice(0, bind.lastIndexOf(':')), 'token'), 'utf8'), token)
  const bare = userdFixture({ catalogToken: token })
  const started = await bare.userd.ensure('frank-test@example.com')
  await bare.settle()
  const withoutCatalog = bare.docker.containers.get(`dsh-${started.id}`)
  assert.equal(withoutCatalog.HostConfig.Binds.some((item) => item.includes('catalog-secret')), false)
  assert.equal(withoutCatalog.Config.Env.some((item) => item.startsWith('CATALOGD_TOKEN=')), false)
})

test('ready only once healthy and DSH has written its browser secret', async () => {
  const { userd, settle, usersDir } = userdFixture()
  const { id } = await userd.ensure('bob-test@example.com')
  await settle()
  assert.equal((await userd.ensure('bob-test@example.com')).state, 'starting', 'no secret yet')
  writeFileSync(join(usersDir, id, 'home', '.credentials.yaml'), credentials(secret32))
  assert.equal((await userd.ensure('bob-test@example.com')).state, 'ready')
  assert.equal(browserSecret(credentials(secret32)), secret32.toString('base64url'))
})

test('a running container with old address settings is replaced on the next visit (dsh-per-user AC-10)', async () => {
  const usersDir = mkdtempSync(join(tmpdir(), 'userd-'))
  const docker = fakeDocker()
  const base = {
    token: 't', usersDir, image: 'agent-os-dsh:test', maxRunning: 1, idleMs: 30 * 60000,
    cpus: 2, memoryMb: 3072, pids: 512, attach: [], modelProxyUrl: 'http://model-proxy:8090',
    modelProxySecret: 's', publicUrl: 'https://agent.example/', trustedHosts: 'agent.example',
    allowedEmails: [], usageFile: '', ollamaModel: '', ollamaContext: '16384',
  }
  const settle = () => new Promise((r) => setTimeout(r, 20))
  const old = createUserd(base, docker, () => {})
  const { id } = await old.ensure('carol-test@example.com')
  await settle()
  writeFileSync(join(usersDir, id, 'home', '.credentials.yaml'), credentials(secret32))
  assert.equal((await old.ensure('carol-test@example.com')).state, 'ready')

  // Same settings: still ready, nothing replaced.
  const same = createUserd(base, docker, () => {})
  assert.equal((await same.ensure('carol-test@example.com')).state, 'ready')

  // A new public address in .env (userd restarted with it): replaced even at full capacity.
  const logs = []
  const cfg = { ...base, trustedHosts: 'agent.example agent-cloud.example.ts.net' }
  const fresh = createUserd(cfg, docker, (line) => logs.push(line))
  assert.equal((await fresh.ensure('carol-test@example.com')).state, 'starting')
  await settle()
  const env = docker.containers.get(`dsh-${id}`).Config.Env
  assert.ok(env.includes('DSH_TRUSTED_HOSTS=agent.example agent-cloud.example.ts.net'), 'new container has the new list')
  assert.ok(logs.some((l) => l.includes('address settings changed')))
  assert.ok(readdirSync(join(usersDir, id, 'home')).includes('.credentials.yaml'), 'home kept')
  assert.equal((await fresh.ensure('carol-test@example.com')).state, 'ready')
})

test('a staging stack names, labels and counts only its own containers (dsh-staging AC-3)', async () => {
  const { userd, docker, settle, usersDir } = userdFixture({
    stack: 'agent-os-staging', maxRunning: 1,
    attach: ['agent-os-staging-access-gate:gateway', 'agent-os-staging-model-proxy:model-proxy'],
  })
  // A live person's container from before the stack label existed.
  docker.containers.set('dsh-ulive00000000', {
    Name: 'dsh-ulive00000000', Config: { Labels: { 'agent-os.role': 'user-dsh', 'agent-os.user': 'ulive00000000' } }, State: { Running: true },
  })
  assert.deepEqual(await userd.runningUsers(), [], 'live containers are not staging\'s')
  const { id } = await userd.ensure('alice-test@example.com')
  await settle()
  const c = docker.containers.get(`agent-os-staging-dsh-${id}`)
  assert.ok(c, 'container named with the stack')
  assert.equal(c.Config.Labels['agent-os.stack'], 'agent-os-staging')
  assert.equal(c.HostConfig.NetworkMode, `agent-os-staging-u-${id}`)
  assert.deepEqual(Object.keys(docker.networks.get(`agent-os-staging-u-${id}`).Containers).sort(),
    ['agent-os-staging-access-gate', 'agent-os-staging-model-proxy'])
  assert.equal(docker.containers.has('dsh-ulive00000000'), true)
  // The live container does not use up staging's one slot, and the reaper leaves it alone.
  assert.deepEqual(await userd.runningUsers(), [id])
  writeFileSync(join(usersDir, id, 'home', '.credentials.yaml'), credentials(secret32))
  assert.deepEqual(await userd.ensure('alice-test@example.com'), { id, state: 'ready', host: `agent-os-staging-dsh-${id}` })
  await userd.reap(Date.now() + 2 * 60 * 60000)
  assert.equal(docker.containers.get('dsh-ulive00000000').State.Running, true)
  assert.equal(docker.containers.has(`agent-os-staging-dsh-${id}`), false, 'its own idle container is reaped')
})

test('the live stack keeps its names and reports the host to the gate', async () => {
  const { userd, settle, usersDir } = userdFixture()
  const { id } = await userd.ensure('carol-test@example.com')
  await settle()
  writeFileSync(join(usersDir, id, 'home', '.credentials.yaml'), credentials(secret32))
  assert.deepEqual(await userd.ensure('carol-test@example.com'), { id, state: 'ready', host: `dsh-${id}` })
  assert.equal(userd.containerConfig(id).Labels['agent-os.stack'], 'agent-os')
})

test('two people get two containers on two networks', async () => {
  const { userd, docker, settle } = userdFixture()
  const a = await userd.ensure('alice-test@example.com')
  const b = await userd.ensure('bob-test@example.com')
  await settle()
  assert.notEqual(a.id, b.id)
  assert.ok(docker.containers.has(`dsh-${a.id}`) && docker.containers.has(`dsh-${b.id}`))
  assert.notEqual(docker.containers.get(`dsh-${a.id}`).HostConfig.NetworkMode, docker.containers.get(`dsh-${b.id}`).HostConfig.NetworkMode)
})

test('capacity_full beyond USERD_MAX_RUNNING, then room after a stop', async () => {
  const { userd, settle } = userdFixture({ maxRunning: 1 })
  const a = await userd.ensure('alice-test@example.com')
  await settle()
  assert.equal((await userd.ensure('bob-test@example.com')).state, 'capacity_full')
  await userd.stop(a.id, 'test')
  assert.equal((await userd.ensure('bob-test@example.com')).state, 'starting')
})

test('allow-list refuses other addresses', async () => {
  const { userd } = userdFixture({ allowedEmails: ['alice-test@example.com'] })
  assert.deepEqual(await userd.ensure('carol-test@example.com'), { error: 'not_invited' })
  assert.equal((await userd.ensure('alice-test@example.com')).state, 'starting')
})

test('idle reaper stops quiet containers but not ones writing session logs', async () => {
  const { userd, docker, settle, usersDir } = userdFixture({ idleMs: 1000 })
  const a = await userd.ensure('alice-test@example.com')
  const b = await userd.ensure('bob-test@example.com')
  await settle()
  const later = Date.now() + 5000
  // Bob's agent is still writing (a long turn with the tab closed).
  mkdirSync(join(usersDir, b.id, 'home', 'sessions'), { recursive: true })
  const log = join(usersDir, b.id, 'home', 'sessions', 's.jsonl')
  writeFileSync(log, '{}\n')
  utimesSync(log, later / 1000, later / 1000)
  const stopped = await userd.reap(later)
  assert.deepEqual(stopped, [a.id])
  assert.ok(!docker.containers.has(`dsh-${a.id}`), 'idle container removed')
  assert.ok(!docker.networks.has(`agent-os-u-${a.id}`), 'its network removed')
  assert.ok(docker.containers.has(`dsh-${b.id}`), 'busy container kept')
  // The next visit starts it again with the same folders.
  assert.equal((await userd.ensure('alice-test@example.com')).id, a.id)
})

test('the HTTP API needs the bearer token', async () => {
  const { userd } = userdFixture()
  const port = await listen(userd.server)
  closers.push(() => userd.server.close())
  const call = (path, init = {}) => fetch(`http://127.0.0.1:${port}${path}`, init)
  assert.equal((await call('/health')).status, 200)
  assert.equal((await call('/users')).status, 401)
  assert.equal((await call('/ensure', { method: 'POST', body: '{"email":"x@example.com"}', headers: { authorization: 'Bearer wrong' } })).status, 401)
  const ok = await call('/ensure', { method: 'POST', body: '{"email":"alice-test@example.com"}', headers: { authorization: 'Bearer userd-token' } })
  assert.equal(ok.status, 200)
  const { id } = await ok.json()
  const secret = await call(`/users/${id}/browser-secret`, { headers: { authorization: 'Bearer userd-token' } })
  assert.equal(secret.status, 409, 'no secret before ready')
  assert.equal((await call('/users/unotregistered1/stop', { method: 'POST', headers: { authorization: 'Bearer userd-token' } })).status, 404)
})

// ---- model-proxy -------------------------------------------------------------

test('usage is read from Anthropic and OpenAI stream events', () => {
  const into = {}
  const scan = usageScanner(into)
  scan.push(Buffer.from('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":120,"cache_read_input_tokens":100}}}\n\n'))
  scan.push(Buffer.from('data: {"type":"message_delta","usage":{"output_tokens":7}}\n'))
  scan.push(Buffer.from('data: {"type":"message_delta","usa'))
  scan.push(Buffer.from('ge":{"output_tokens":42}}\n'))
  assert.deepEqual(scan.end(), { input_tokens: 120, output_tokens: 42, cache_read_tokens: 100 })
  assert.deepEqual(collectUsage({ usage: { prompt_tokens: 9, completion_tokens: 3 } }, {}), { input_tokens: 9, output_tokens: 3 })
})

test('model proxy swaps tokens for the real key, routes Ollama, counts usage', async () => {
  const seen = []
  const fake = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      seen.push({ url: req.url, headers: req.headers, body })
      if (req.url.startsWith('/v1/chat')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end('data: {"choices":[]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":5}}\n\ndata: [DONE]\n\n')
      } else {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ content: [], usage: { input_tokens: 30, output_tokens: 4 } }))
      }
    })
  })
  const fakePort = await listen(fake)
  const usageFile = join(mkdtempSync(join(tmpdir(), 'usage-')), 'usage.jsonl')
  const proxy = createModelProxy({
    secret: 'proxy-secret', deepseekKey: 'sk-real', deepseekUpstream: `http://127.0.0.1:${fakePort}`,
    ollamaUrl: `http://127.0.0.1:${fakePort}`, usageFile,
  }, () => {})
  const port = await listen(proxy)
  closers.push(() => { proxy.close(); fake.close() })
  const id = newUserId()
  const token = modelToken('proxy-secret', id)
  const post = (path, headers, body) => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })

  assert.equal((await post('/anthropic/v1/messages', { 'x-api-key': 'sk-guess' }, {})).status, 401)
  assert.equal(seen.length, 0, 'bad tokens never reach upstream')

  const ds = await post('/anthropic/v1/messages', { 'x-api-key': token }, { model: 'deepseek-flash', messages: [] })
  assert.equal(ds.status, 200)
  await ds.text()
  assert.equal(seen[0].url, '/anthropic/v1/messages')
  assert.equal(seen[0].headers['x-api-key'], 'sk-real')
  assert.equal(seen[0].headers.authorization, 'Bearer sk-real')

  const ol = await post('/ollama/v1/chat/completions', { authorization: `Bearer ${token}` }, { model: 'qwen3:8b', stream: true, messages: [] })
  assert.match(await ol.text(), /prompt_tokens/)
  assert.equal(seen[1].url, '/v1/chat/completions')
  assert.equal(seen[1].headers.authorization, undefined, 'Ollama never sees a key')
  assert.deepEqual(JSON.parse(seen[1].body).stream_options, { include_usage: true })

  await new Promise((r) => setTimeout(r, 20))
  const rows = readFileSync(usageFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual(rows.map((r) => [r.user, r.route, r.model, r.input_tokens, r.output_tokens]), [
    [id, 'deepseek', 'deepseek-flash', 30, 4],
    [id, 'ollama', 'qwen3:8b', 11, 5],
  ])
  assert.ok(!readFileSync(usageFile, 'utf8').includes('messages'), 'no request content stored')
})

// ---- BYOC: custom images and node hosts (docs/dsh_specs/dsh-byoc.md, BY1) ----

test('imageReference takes a validated image name and rejects whitespace, control characters and argument prefixes', () => {
  for (const ok of ['ghcr.io/me/my-dsh:2026-12', 'registry.example:5000/team/dsh@sha256:abc123', 'my-dsh:latest', 'agent-os-dsh:local']) {
    assert.deepEqual(imageReference(ok), { image: ok })
  }
  for (const bad of ['', '   ', 'my dsh', 'ghcr.io/me/dsh ', ' my-dsh', 'my-dsh\n--privileged', '-my-dsh', '--rm', 'my-dsh;rm -rf /', 'my$image', null, undefined, 'x'.repeat(513)]) {
    assert.ok(imageReference(bad).error, `rejected: ${JSON.stringify(bad)}`)
  }
  assert.equal(imageReference(undefined).error, 'image_required')
  assert.equal(imageReference('bad image').error, 'bad_image_reference')
  assert.equal(imageReference('bad\nimage').error, 'bad_image_reference')
})

test('a node host reports ready, offline and needs_upgrade from the node state; no platform container is ever created', async () => {
  const { userd, docker, settle } = userdFixture()
  const registered = userd.registerNode('alice-test@example.com', { id: 'n_abcdefgh1234', name: 'alice-pc', host: 'alice.example', contract_version: 1 })
  assert.equal(registered.node.state, 'offline', 'a node is offline until it connects')
  const { id } = registered
  // The node comes online: /ensure answers ready with the node id as its host.
  assert.deepEqual(await userd.ensure('alice-test@example.com'), { id, state: 'offline', host: 'n_abcdefgh1234', image: null, node: true, contract_version: 1 })
  userd.reportNode('n_abcdefgh1234', { online: true })
  assert.deepEqual(await userd.ensure('alice-test@example.com'), { id, state: 'ready', host: 'n_abcdefgh1234', image: null, node: true, contract_version: 1 })
  // A node below the platform minimum is refused, and still is not replaced.
  userd.reportNode('n_abcdefgh1234', { contract_version: 0 })
  assert.deepEqual(await userd.ensure('alice-test@example.com'), { id, state: 'needs_upgrade', host: 'n_abcdefgh1234', image: null, node: true, contract_version: 0 })
  // Missing or malformed contract metadata is below every minimum, 0 included.
  for (const missing of [undefined, null, '', 'v1', -1, 1.5, 'abc']) {
    userd.reportNode('n_abcdefgh1234', { contract_version: missing })
    assert.equal((await userd.ensure('alice-test@example.com')).state, 'needs_upgrade', `missing/contract ${JSON.stringify(missing)}`)
  }
  // A node that is offline is offline, not needs_upgrade.
  userd.reportNode('n_abcdefgh1234', { contract_version: 1, online: false })
  assert.equal((await userd.ensure('alice-test@example.com')).state, 'offline')
  // A revoked node is offline even if it reports itself online.
  assert.equal(userd.revokeNode('n_abcdefgh1234').node.state, 'offline')
  userd.reportNode('n_abcdefgh1234', { online: true })
  assert.equal((await userd.ensure('alice-test@example.com')).state, 'offline')
  assert.equal(userd.nodesOf('alice-test@example.com').nodes[0].state, 'offline', 'the devices page shows a revoked node as offline')
  // Nothing above created a container, a network, or a platform start job.
  assert.equal(docker.containers.size, 0, 'no platform container for a node host')
  assert.equal(docker.networks.size, 0, 'no platform network for a node host')
  await settle()
  assert.equal(docker.containers.size, 0)
})

test('a node host at capacity still reports its own state: the platform limit does not apply', async () => {
  const { userd, docker } = userdFixture({ maxRunning: 0 })
  userd.registerNode('alice-test@example.com', { id: 'n_abcdefgh1234', contract_version: 1 })
  userd.reportNode('n_abcdefgh1234', { online: true })
  assert.equal((await userd.ensure('alice-test@example.com')).state, 'ready')
  assert.equal(docker.containers.size, 0)
})

test('BYOC_MIN_CONTRACT_VERSION sets the floor; 0 disables it deliberately', async () => {
  const atFloor = userdFixture({ byocMinContractVersion: 2 })
  const { id } = atFloor.userd.registerNode('alice-test@example.com', { id: 'n_abcdefgh1234', contract_version: 1 })
  atFloor.userd.reportNode('n_abcdefgh1234', { online: true })
  assert.deepEqual(await atFloor.userd.ensure('alice-test@example.com'), { id, state: 'needs_upgrade', host: 'n_abcdefgh1234', image: null, node: true, contract_version: 1 })
  atFloor.userd.reportNode('n_abcdefgh1234', { contract_version: 2 })
  assert.equal((await atFloor.userd.ensure('alice-test@example.com')).state, 'ready')
  atFloor.userd.reportNode('n_abcdefgh1234', { contract_version: 3 })
  assert.equal((await atFloor.userd.ensure('alice-test@example.com')).state, 'ready', 'a newer contract than the minimum runs')

  const floorOff = userdFixture({ byocMinContractVersion: 0 })
  const off = floorOff.userd.registerNode('alice-test@example.com', { id: 'n_abcdefgh1234', contract_version: 0 })
  floorOff.userd.reportNode('n_abcdefgh1234', { online: true })
  assert.equal((await floorOff.userd.ensure('alice-test@example.com')).state, 'ready')
  // Even with the floor off, an image that reports nothing is not runnable.
  floorOff.userd.reportNode('n_abcdefgh1234', { contract_version: undefined })
  assert.equal((await floorOff.userd.ensure('alice-test@example.com')).state, 'needs_upgrade')
  assert.equal(off.id, floorOff.userd.findNode('n_abcdefgh1234').owner_user_id)
})

test('the owner sets the node image reference; it is stored as given and never replaced by the platform', async () => {
  const { userd, docker } = userdFixture()
  const { id } = userd.registerNode('alice-test@example.com', { id: 'n_abc12345678', name: 'alice-pc', contract_version: 1 })
  assert.equal((await userd.setNodeImage('alice-test@example.com', 'n_abc12345678', 'ghcr.io/alice/dsh-cuda:2026-12')).node.image, 'ghcr.io/alice/dsh-cuda:2026-12')
  userd.reportNode('n_abc12345678', { online: true })
  // /ensure reports the person's image; it does not fall back to USERD_IMAGE or USERD_IMAGE_DEV.
  const out = await userd.ensure('alice-test@example.com')
  assert.equal(out.image, 'ghcr.io/alice/dsh-cuda:2026-12')
  assert.equal(out.node, true)
  assert.equal(userd.findNode('n_abc12345678').image, 'ghcr.io/alice/dsh-cuda:2026-12', 'stored value unchanged')
  assert.equal(docker.containers.size, 0)
  // The node's host in /ensure is its node id, never a container name.
  assert.equal(out.host, 'n_abc12345678')
  assert.equal(out.id, id)
})

test('nodes are owner-scoped: another person cannot list or change them', async () => {
  const { userd, settle } = userdFixture()
  const { id: alice } = userd.registerNode('alice-test@example.com', { id: 'n_abcdefgh1234', name: 'alice-pc', contract_version: 1 })
  const listed = userd.nodesOf('alice-test@example.com')
  assert.equal(listed.id, alice)
  assert.deepEqual(listed.nodes.map((n) => [n.id, n.name, n.state]), [['n_abcdefgh1234', 'alice-pc', 'offline']])
  // Bob sees none of Alice's nodes and cannot change them.
  assert.deepEqual(userd.nodesOf('bob-test@example.com').nodes, [])
  assert.equal(userd.setNodeImage('bob-test@example.com', 'n_abcdefgh1234', 'ghcr.io/bob/x:1').error, 'not_found')
  assert.equal(userd.findNode('n_abcdefgh1234').image, null)
  // One host per person: a second node is refused.
  assert.equal(userd.registerNode('alice-test@example.com', { id: 'n_zzzzzzzz9999' }).error, 'node_exists')
  // Unknown node id, bad ids and bad inputs are refused; nothing is half-written.
  assert.equal(userd.setNodeImage('alice-test@example.com', 'n_doesnotexist', 'ghcr.io/x/y:1').error, 'not_found')
  assert.equal(userd.registerNode('alice-test@example.com', { id: 'not a node' }).error, 'bad_node_id')
  assert.equal(userd.setNodeImage('alice-test@example.com', 'n_abcdefgh1234', 'bad image').error, 'bad_image_reference')
  assert.equal(userd.findNode('n_abcdefgh1234').image, null)
  assert.equal(userd.nodesOf('not-an-email').error, 'bad_request')
  // Bob's own node does not disturb Alice's host.
  userd.registerNode('bob-test@example.com', { id: 'n_bobbbbbbbb' })
  assert.equal((await userd.ensure('alice-test@example.com')).host, 'n_abcdefgh1234')
  await settle()
})

test('the node HTTP API is bearer-protected and owner-scoped', async () => {
  const { userd } = userdFixture()
  const port = await listen(userd.server)
  closers.push(() => userd.server.close())
  const call = (path, init = {}) => fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: 'Bearer userd-token', 'content-type': 'application/json' }, ...init })
  assert.equal((await fetch(`http://127.0.0.1:${port}/nodes?owner_email=alice-test@example.com`)).status, 401)
  const reg = await call('/nodes', { method: 'POST', body: JSON.stringify({ owner_email: 'alice-test@example.com', id: 'n_abcdefgh1234', name: 'alice-pc' }) })
  assert.equal(reg.status, 200)
  assert.ok((await reg.json()).id)
  assert.equal((await call('/nodes', { method: 'POST', body: JSON.stringify({ owner_email: 'alice-test@example.com', id: 'n_second00000' }) })).status, 409)
  const listed = await call(`/nodes?owner_email=${encodeURIComponent('alice-test@example.com')}`)
  assert.equal(listed.status, 200)
  const body = await listed.json()
  assert.deepEqual(body.nodes.map((n) => [n.id, n.state, n.image]), [['n_abcdefgh1234', 'offline', null]])
  const ref = await call('/nodes/n_abcdefgh1234/image-reference', { method: 'POST', body: JSON.stringify({ owner_email: 'alice-test@example.com', image: 'ghcr.io/alice/dsh:1' }) })
  assert.equal(ref.status, 200)
  assert.equal((await ref.json()).node.image, 'ghcr.io/alice/dsh:1')
  const bad = await call('/nodes/n_abcdefgh1234/image-reference', { method: 'POST', body: JSON.stringify({ owner_email: 'alice-test@example.com', image: 'bad image' }) })
  assert.equal(bad.status, 400)
  assert.equal((await bad.json()).error, 'bad_image_reference')
  const other = await call('/nodes/n_abcdefgh1234/image-reference', { method: 'POST', body: JSON.stringify({ owner_email: 'bob-test@example.com', image: 'ghcr.io/bob/dsh:1' }) })
  assert.equal(other.status, 404)
  // The node list never carries another person's node.
  assert.deepEqual((await (await call(`/nodes?owner_email=${encodeURIComponent('bob-test@example.com')}`)).json()).nodes, [])
  // A node reports itself online; /ensure answers from that state and creates no container.
  const reported = await call('/nodes/n_abcdefgh1234/report', { method: 'POST', body: JSON.stringify({ online: true, contract_version: 1 }) })
  assert.equal(reported.status, 200)
  const ensured = await call('/ensure', { method: 'POST', body: JSON.stringify({ email: 'alice-test@example.com' }) })
  assert.equal(ensured.status, 200)
  const ensuredBody = await ensured.json()
  assert.equal(ensuredBody.state, 'ready')
  assert.equal(ensuredBody.node, true)
  assert.equal(ensuredBody.image, 'ghcr.io/alice/dsh:1')
})

test('a node host is not reaped and does not count as a platform container', async () => {
  const { userd, docker } = userdFixture({ maxRunning: 1 })
  userd.registerNode('alice-test@example.com', { id: 'n_abcdefgh1234', contract_version: 1 })
  userd.reportNode('n_abcdefgh1234', { online: true })
  assert.equal((await userd.ensure('alice-test@example.com')).state, 'ready')
  // The platform has a free slot: the node host used none of it.
  assert.deepEqual(await userd.runningUsers(), [])
  assert.deepEqual(await userd.reap(Date.now() + 10 * 60 * 60000), [])
  assert.equal(userd.findNode('n_abcdefgh1234').online, true, 'the reaper leaves the node alone')
  assert.equal(docker.containers.size, 0)
})

// ---- gate in per-person mode ---------------------------------------------------

test('gate routes each signed-in person to their own DSH and shows a starting page', async () => {
  // One echo server stands in for each person's DSH.
  const dsh = http.createServer((req, res) => res.end(JSON.stringify({ cookie: req.headers.cookie, user: req.headers['x-agent-os-user'] })))
  const dshPort = await listen(dsh)

  const states = { 'alice-test@example.com': 'ready', 'bob-test@example.com': 'starting' }
  const ids = { 'alice-test@example.com': 'uaaaaaaaaaaaa', 'bob-test@example.com': 'ubbbbbbbbbbbb' }
  const secrets = { uaaaaaaaaaaaa: randomBytes(32) }
  const userd = http.createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    // Ignore probes that are not the gate (HEAD /, health checks).
    if (req.url !== '/ensure' && !/^\/users\/\w+\/browser-secret$/.test(req.url ?? '')) {
      res.statusCode = 404
      return res.end()
    }
    assert.equal(req.headers.authorization, 'Bearer t')
    if (req.url === '/ensure') {
      const { email } = JSON.parse(body)
      return res.end(JSON.stringify({ id: ids[email], state: states[email] }))
    }
    const m = req.url.match(/^\/users\/(\w+)\/browser-secret$/)
    res.end(JSON.stringify({ secret: secrets[m[1]].toString('base64url') }))
  })
  const userdPort = await listen(userd)

  const { port: gatePort, close } = await startTailnetGate({
    upstreamHost: 'unused', upstreamPort: dshPort, userdUrl: `http://127.0.0.1:${userdPort}`, userdToken: 't',
    hostFor: (id) => (id === 'uaaaaaaaaaaaa' ? '127.0.0.1' : `dsh-${id}`),
  })
  closers.push(() => { close(); dsh.close(); userd.close() })

  const get = (email, accept = 'text/html') => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: gatePort, path: '/', headers: { host: 'agent.example', accept, ...loginHeaders(email) } }, (res) => {
      let text = ''
      res.on('data', (c) => { text += c })
      res.on('end', () => resolve({ status: res.statusCode, text, headers: res.headers }))
    }).on('error', reject)
  })

  const bob = await get('bob-test@example.com')
  assert.equal(bob.status, 503)
  assert.match(bob.text, /Starting your workspace/)
  assert.match(bob.text, /http-equiv="refresh"/)
  const bobApi = await get('bob-test@example.com', 'application/json')
  assert.deepEqual(JSON.parse(bobApi.text), { error: 'workspace_starting' })

  // Alice is ready: her request reaches her DSH, logged in with a cookie
  // signed by her DSH's own secret.
  const alice = await get('alice-test@example.com')
  assert.equal(alice.status, 200)
  const seen = JSON.parse(alice.text)
  assert.equal(seen.user, 'alice-test@example.com')
  assert.ok(seen.cookie.includes(`${dshCookieName('agent.example')}=v1.`))

  // Her container vanishes: the reconnecting page, never a raw error.
  ids['alice-test@example.com'] = 'ucccccccccccc'
  secrets.ucccccccccccc = randomBytes(32)
  await new Promise((r) => setTimeout(r, 15100)) // let the 15 s cache lapse
  const gone = await get('alice-test@example.com')
  assert.equal(gone.status, 503)
  assert.match(gone.text, /Lost connection to your workspace/)
  assert.ok(!gone.text.includes('ENOTFOUND'))
})

test('gate refuses a Needs upgrade node host, shows the status page, and never routes to a container', async () => {
  // No DSH is running: if the gate routed anywhere, this never answers and the test fails on the status code.
  const dsh = http.createServer((req, res) => { res.writeHead(500); res.end('should not be reached') })
  const dshPort = await listen(dsh)

  const states = { 'alice-test@example.com': 'needs_upgrade', 'bob-test@example.com': 'offline' }
  const ids = { 'alice-test@example.com': 'uaaaaaaaaaaaa', 'bob-test@example.com': 'ubbbbbbbbbbbb' }
  const asks = []
  const userd = http.createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    asks.push({ url: req.url, body: body ? JSON.parse(body) : null })
    if (req.url === '/ensure') {
      const { email } = JSON.parse(body)
      // A node host's /ensure answer: host is the node id, node: true.
      return res.end(JSON.stringify({ id: ids[email], state: states[email], host: 'n_abcdefgh1234', image: 'ghcr.io/alice/dsh:1', node: true, contract_version: 0 }))
    }
    res.end('{}')
  })
  const userdPort = await listen(userd)

  const { port: gatePort, close } = await startTailnetGate({
    upstreamHost: 'unused', upstreamPort: dshPort, userdUrl: `http://127.0.0.1:${userdPort}`, userdToken: 't',
    // Even if the gate looked for a container, this would map it to the echo server.
    hostFor: () => '127.0.0.1',
  })
  closers.push(() => { close(); dsh.close(); userd.close() })
  const get = (email, accept = 'text/html') => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: gatePort, path: '/api/x', headers: { host: 'agent.example', accept, ...loginHeaders(email) } }, (res) => {
      let text = ''
      res.on('data', (c) => { text += c })
      res.on('end', () => resolve({ status: res.statusCode, text, headers: res.headers }))
    }).on('error', reject)
  })

  const page = await get('alice-test@example.com')
  assert.equal(page.status, 503, 'the gate refuses to route a node below the minimum')
  assert.match(page.text, /<h1>Needs upgrade<\/h1>/)
  assert.match(page.text, /does not replace it/)
  assert.equal(page.headers['retry-after'], undefined, 'no auto-reload: the owner has to update the image')
  const api = await get('alice-test@example.com', 'application/json')
  assert.deepEqual(JSON.parse(api.text), { error: 'needs_upgrade' })

  // Offline is its own, retrying page, never routed either.
  const offline = await get('bob-test@example.com')
  assert.equal(offline.status, 503)
  assert.match(offline.text, /Your device is offline/)
  assert.equal(offline.headers['retry-after'], '2')

  // The gate asked /ensure (never /browser-secret) and never reached the upstream echo server.
  assert.ok(asks.some((a) => a.url === '/ensure'))
  assert.equal(asks.some((a) => a.url.includes('browser-secret')), false)
})
