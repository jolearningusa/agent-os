// Tests for the conversation list (slice M2): the log reader, userd's
// /conversations call and the gate's page.
//   node --test docker/platform/conversations.test.mjs
// Logs are written the way DSH writes them: a header line, one event per
// line, and for compressed logs one zstd frame per append batch.
import assert from 'node:assert/strict'
import { createSign, generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import zlib from 'node:zlib'
import { conversationsPage, start as startGate } from '../access-gate/gate.mjs'
import { conversationIndex, logLines, zstdFrameLength } from './sessions.mjs'
import { createUserd } from './userd.mjs'

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)))
const closers = []
after(() => closers.forEach((c) => c()))

const header = (id, extra = {}) => ({ type: 'session', version: 4, id, createdAt: Date.UTC(2026, 11, 1), cwd: '/workspace', isSeeded: false, delegationDepth: 0, ...extra })
const prompt = (text, kind = 'user') => ({ type: 'user/message', data: { content: [{ type: 'text', text }], source: { kind } } })
const title = (text) => ({ type: 'session/title', data: { title: text, messageSeqs: [1], source: { kind: 'fallback' } } })
const jsonl = (events) => events.map((e) => JSON.stringify(e)).join('\n') + '\n'

/** Writes a session the way DSH's JSONL backend lays it out. */
function writeSession(home, id, batches, { zstd = true, version = 4, project = '--workspace--', mtime } = {}) {
  const dir = join(home, 'sessions', project, id)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `session.v${version}.jsonl${zstd ? '.zstd' : ''}`)
  const bytes = zstd
    ? Buffer.concat(batches.map((b) => zlib.zstdCompressSync(jsonl(b))))
    : Buffer.from(batches.map(jsonl).join(''))
  writeFileSync(file, bytes)
  if (mtime) utimesSync(file, mtime, mtime)
  return file
}

// ---- log reader ---------------------------------------------------------------

test('zstd logs are read frame by frame, and a torn last frame is dropped', () => {
  const frames = [jsonl([header('s1')]), jsonl([prompt('hello there')]), jsonl([title('Greeting')])].map((t) => zlib.zstdCompressSync(t))
  const whole = Buffer.concat(frames)
  assert.equal(zstdFrameLength(whole, 0), frames[0].length)
  assert.equal(logLines(whole, true).length, 3, 'zlib alone would stop after the first frame')
  const torn = whole.subarray(0, whole.length - 5)
  assert.deepEqual(logLines(torn, true).map((l) => JSON.parse(l).type), ['session', 'user/message'])
  assert.throws(() => logLines(Buffer.from('not zstd at all'), true), /not a zstd frame/)
})

test('raw logs drop a half-written last line', () => {
  const text = jsonl([header('s1'), prompt('hi')]) + '{"type":"session/ti'
  assert.equal(logLines(Buffer.from(text), false).length, 2)
})

test('one row per conversation: latest title, human prompts only, newest first, no subagents', () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  writeSession(home, 'old', [[header('old')], [prompt('Plan the trip to Kyoto in April'), title('Kyoto trip')], [title('Kyoto trip, final')]],
    { mtime: new Date('2026-12-10T08:00:00Z') })
  writeSession(home, 'new', [[header('new'), prompt('runtime context', 'runtime-context'), prompt('Fix the failing build please now and explain why')]],
    { zstd: false, version: 3, mtime: new Date('2026-12-15T08:00:00Z') })
  writeSession(home, 'child', [[header('child', { origin: 'subagent', parentSession: 'new', delegationDepth: 1 }), prompt('sub task')]])
  // An older generation beside a newer one: only the newest counts.
  writeSession(home, 'old', [[header('old'), title('stale v3 title')]], { version: 3 })

  const rows = conversationIndex().list(home)
  assert.deepEqual(rows.map((r) => [r.id, r.title, r.messages, r.source]), [
    ['new', 'Fix the failing build please now and explain', 1, 'dsh'],
    ['old', 'Kyoto trip, final', 1, 'dsh'],
  ])
  assert.equal(rows[0].updated_at, '2026-12-15T08:00:00.000Z')
  assert.equal(rows[1].cwd, '/workspace')
  assert.ok(!JSON.stringify(rows).includes('Plan the trip'), 'no message text beyond the title')
})

test('unchanged logs are served from the cache; a corrupt rewrite keeps the last good row', () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  const file = writeSession(home, 's1', [[header('s1'), title('First title')]])
  const logs = []
  const index = conversationIndex({ log: (l) => logs.push(l) })
  assert.equal(index.list(home)[0].title, 'First title')
  writeFileSync(file, 'garbage that is not zstd')
  assert.equal(index.list(home)[0].title, 'First title')
  assert.match(logs[0], /cannot read session\.v4\.jsonl\.zstd in s1/)
  assert.deepEqual(conversationIndex().list(join(home, 'missing')), [])
})

// ---- userd ------------------------------------------------------------------

function userd(overrides = {}) {
  const usersDir = mkdtempSync(join(tmpdir(), 'userd-'))
  const started = []
  const docker = new Proxy({}, { get: (_, name) => async (...args) => { started.push(name, args[0]) } })
  const u = createUserd({
    token: 't', usersDir, image: 'img', maxRunning: 2, idleMs: 60000, cpus: 1, memoryMb: 512, pids: 64, attach: [],
    modelProxyUrl: 'http://p', modelProxySecret: 's', publicUrl: '', trustedHosts: '', allowedEmails: [], usageFile: '',
    ollamaModel: '', ollamaContext: '16384', ...overrides,
  }, docker, () => {})
  return { u, usersDir, started }
}

test('userd lists only the asking person\'s conversations and starts no container', async () => {
  const { u, usersDir, started } = userd()
  const alice = u.registry.create('alice-test@example.com')
  const bob = u.registry.create('bob-test@example.com')
  writeSession(join(usersDir, alice, 'home'), 'a1', [[header('a1'), title('Alice only')]])
  writeSession(join(usersDir, bob, 'home'), 'b1', [[header('b1'), title('Bob only')]])

  const port = await listen(u.server)
  closers.push(() => u.server.close())
  const call = (email, token = 't') => fetch(`http://127.0.0.1:${port}/conversations`, {
    method: 'POST', body: JSON.stringify({ email }), headers: { authorization: `Bearer ${token}` },
  })
  const res = await call(' Alice-Test@example.com ')
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.id, alice)
  assert.deepEqual(body.conversations.map((r) => r.title), ['Alice only'])
  assert.deepEqual(started, [], 'listing never touches Docker')

  writeSession(join(usersDir, alice, 'home'), 'child', [[
    header('child', { origin: 'subagent', parentSession: 'a1', delegationDepth: 1, agentPreset: 'standard' }),
    title('Alice child'),
  ]])
  const nested = await (await call('alice-test@example.com')).json()
  assert.equal(nested.conversations[0].title, 'Alice only')
  assert.equal(nested.conversations[0].children[0].title, 'Alice child')
  assert.equal(nested.conversations[0].children[0].origin, 'subagent')

  assert.deepEqual(await (await call('new-test@example.com')).json(), { id: null, conversations: [] })
  assert.equal((await call('alice-test@example.com', 'wrong')).status, 401)
  assert.equal((await call('not-an-email')).status, 400)
})

test('userd allow-list applies to the list too', () => {
  const { u } = userd({ allowedEmails: ['alice-test@example.com'] })
  assert.deepEqual(u.conversationsOf('eve-test@example.com'), { error: 'not_invited' })
})

// ---- gate ---------------------------------------------------------------------

test('gate page escapes titles and folders, and answers JSON to API clients', () => {
  const rows = [{
    id: 'x', title: '<img src=x onerror=alert(1)>', cwd: '/workspace/"a"', messages: 3, source: 'dsh',
    specialist: '<Tax>', updated_at: '2026-12-15T08:00:00.000Z',
    children: [{ id: 'c', title: 'Child <b>', cwd: '/workspace/"a"', messages: 1, source: 'dsh', origin: 'subagent', specialist: 'Researcher', updated_at: '2026-12-15T08:00:00.000Z' }],
  }]
  const out = (accept) => {
    const res = { head: null, body: '', writeHead(status, headers) { this.head = { status, headers } }, end(text) { this.body = text } }
    conversationsPage({ headers: { accept } }, res, rows)
    return res
  }
  const html = out('text/html')
  assert.equal(html.head.status, 200)
  assert.ok(!html.body.includes('<img src=x'))
  assert.match(html.body, /&#60;img src=x onerror=alert\(1\)&#62;/)
  assert.match(html.body, /\/workspace\/&#34;a&#34;/)
  assert.match(html.body, /Specialist/)
  assert.match(html.body, /&#60;Tax&#62;/)
  assert.match(html.body, /Child &#60;b&#62;/)
  assert.match(html.body, /sub-agent/)
  assert.match(html.body, /<tr class="nest"><td class="t"><span class="branch" aria-hidden="true">↳<\/span>Child &#60;b&#62;/)
  assert.ok(html.body.indexOf('&#60;img src=x') < html.body.indexOf('Child &#60;b&#62;'), 'nested child follows its parent')
  assert.match(html.body, /padding-left:2\.6rem/)
  assert.ok(!html.body.includes('<Tax>'))
  assert.match(html.head.headers['content-security-policy'], /default-src 'none'/)
  assert.deepEqual(JSON.parse(out('application/json').body), { conversations: rows })
  assert.match(out('text/html').body, /1 conversation, grouped by workspace/)
})

test('gate serves the signed-in person\'s list from userd, never from their DSH', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1' }
  const jwt = (email) => {
    const now = Math.floor(Date.now() / 1000)
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1' })).toString('base64url')
    const b = Buffer.from(JSON.stringify({ iss: 'https://team.example', aud: ['aud'], email, exp: now + 300 })).toString('base64url')
    return `${h}.${b}.${createSign('RSA-SHA256').update(`${h}.${b}`).sign(privateKey).toString('base64url')}`
  }
  const certs = http.createServer((req, res) => res.end(JSON.stringify({ keys: [jwk] })))
  const asked = []
  const fakeUserd = http.createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    asked.push(`${req.method} ${req.url} ${body}`)
    const { email } = JSON.parse(body)
    if (email === 'eve-test@example.com') { res.statusCode = 403; return res.end('{"error":"not_invited"}') }
    if (req.url === '/workspaces/list') {
      return res.end(JSON.stringify({ id: 'uaaaaaaaaaaaa', workspaces: [{ id: '11111111-1111-4111-8111-111111111111', title: 'Home', icon: '🏠', icon_kind: 'emoji', threads: 1, path: '/workspace' }] }))
    }
    res.end(JSON.stringify({ id: 'uaaaaaaaaaaaa', conversations: [{ id: 'a1', title: 'Alice only', cwd: '/workspace', messages: 2, source: 'dsh', updated_at: '2026-12-15T08:00:00.000Z' }] }))
  })
  const [certsPort, userdPort] = [await listen(certs), await listen(fakeUserd)]
  const gate = startGate({
    listenPort: 0, upstreamHost: 'unused', upstreamPort: 1, teamDomain: 'team.example', audience: 'aud', emailDomain: 'example.com',
    credentialsFile: '/nonexistent', certsUrl: `http://127.0.0.1:${certsPort}/`, userdUrl: `http://127.0.0.1:${userdPort}`, userdToken: 't',
  })
  await new Promise((r) => gate.once('listening', r))
  closers.push(() => { gate.close(); certs.close(); fakeUserd.close() })
  const get = (email, accept = 'text/html') => fetch(`http://127.0.0.1:${gate.address().port}/m/conversations`, {
    headers: { accept, ...(email ? { 'cf-access-jwt-assertion': jwt(email) } : {}) },
  })

  const page = await get('alice-test@example.com')
  assert.equal(page.status, 200)
  assert.match(await page.text(), /Alice only/)
  assert.deepEqual(asked, [
    'POST /conversations {"email":"alice-test@example.com"}',
    'POST /workspaces/list {"email":"alice-test@example.com"}',
  ], 'no /ensure: the list does not start a workspace')
  assert.match(await (await get('alice-test@example.com')).text(), /Home/)
  assert.equal((await get(undefined)).status, 403, 'no Access login, no list')
  assert.equal((await get('eve-test@example.com')).status, 403)
})

// Keeps the fixture helper honest about the layout DSH uses.
test('fixture layout matches DSH\'s session folder layout', () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  const file = writeSession(home, 's1', [[header('s1')]], { zstd: false })
  assert.match(file, /sessions\/--workspace--\/s1\/session\.v4\.jsonl$/)
  assert.equal(JSON.parse(readFileSync(file, 'utf8').split('\n')[0]).type, 'session')
})
