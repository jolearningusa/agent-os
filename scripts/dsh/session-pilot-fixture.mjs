import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { zstdCompressSync } from 'node:zlib'

const staging = process.env.SESSION_INDEX_MODE === 'staging'
const root = staging && process.argv[2] === 'check' ? '/homes' : '/fixtures'
const ownerId = owner => staging ? { alice: 'uaaaaaaaaaaaa', bob: 'ubbbbbbbbbbbb' }[owner] : owner
const [action, mode, cursor] = process.argv.slice(2)
const shared = 'session-shared'
const line = event => `${JSON.stringify(event)}\n`
const text = value => ({ type: 'text', text: value })
const prompt = value => ({ type: 'user/message', time: 1764547200000, data: { source: { kind: 'user' }, content: [text(value)] } })
const reply = value => ({
  type: 'assistant/message',
  time: 1764547200001,
  data: { turn: 1, step: 0, message: { role: 'assistant', content: [
    { type: 'reasoning', text: 'hidden-thought' }, text(value),
  ] }, stream: [] },
})
const end = { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }

function fixture(owner, id, version = 4) {
  const dir = join(root, ownerId(owner), ...(staging ? ['home'] : []), 'sessions', '--workspace--', id)
  mkdirSync(dir, { recursive: true })
  return join(dir, `session.v${version}.jsonl${owner === 'bob' ? '.zstd' : ''}`)
}

function seed(owner, id, records, version) {
  const file = fixture(owner, id, version)
  const batches = [[{ type: 'session', id, owner: 'forged-owner', createdAt: 1764547200000 }], records]
  writeFileSync(file, Buffer.concat(batches.map(batch => {
    const bytes = Buffer.from(batch.map(line).join(''))
    return owner === 'bob' ? zstdCompressSync(bytes) : bytes
  })))
}

const appended = line(prompt('[synthetic] Alice increment'))
const writes = {
  seed() {
    writeFileSync(join(root, '.synthetic-session-pilot'), 'synthetic session fixtures\n')
    seed('alice', shared, [
      prompt('[synthetic] Alice initial alice@example.invalid tok_FAKE0001'),
      { type: 'tool/result', data: { message: { content: [text('tool-secret')] } } },
      prompt('unmarked-body'),
      reply('[synthetic] Alice reply'), end,
    ])
    seed('alice', 'session-alice-only', [prompt('[synthetic] Alice private')])
    seed('bob', shared, [prompt('[synthetic] Bob initial'), reply('[synthetic] Bob reply'), end])
    seed('bob', 'session-bob-only', [prompt('[synthetic] Bob private')])
    if (staging) seed('alice', 'session-unmarked', [prompt('unmarked-body')])
  },
  partial: () => appendFileSync(fixture('alice', shared), appended.slice(0, -4)),
  finish: () => appendFileSync(fixture('alice', shared), appended.slice(-4)),
  offline: () => appendFileSync(fixture('alice', shared), line(prompt('[synthetic] Alice while indexer stopped'))),
  databaseOffline: () => appendFileSync(fixture('bob', shared), zstdCompressSync(line(prompt('[synthetic] Bob while database stopped')))),
  generation: () => seed('alice', shared, [prompt('[synthetic] Alice replacement'), reply('[synthetic] Replacement reply'), end], 5),
}

async function request(owner, route, body = {}) {
  const owners = JSON.parse(readFileSync('/run/secrets/owners', 'utf8'))
  const token = owners.find(entry => entry.owner === ownerId(owner))?.token
  const response = await fetch(`http://127.0.0.1:8080/v1/sessions/${route}`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  })
  return { status: response.status, body: await response.json() }
}

async function messages(owner) {
  const result = await request(owner, 'events', { session_id: shared })
  assert.equal(result.status, 200)
  return result.body.rows.map(row => row.message)
}

const alice = ['Alice initial [email] [secret]', 'Alice reply']
const bob = ['Bob initial', 'Bob reply']
const checks = {
  async history() {
    assert.deepEqual(await messages('alice'), alice)
    assert.deepEqual(await messages('bob'), bob)
    console.log('PASS history: Alice 2 messages (raw JSONL), Bob 2 messages (multi-frame zstd)')
  },
  async isolation() {
    for (const [owner, other] of [['alice', 'bob'], ['bob', 'alice']]) {
      const { status, body } = await request(owner, 'list', { limit: 1 })
      const only = `session-${owner}-only`
      assert.equal(status, 200)
      assert.deepEqual(body.rows.map(row => row.session_id), [only])
      const nextPage = await request(owner, 'list', { after: body.next, limit: 1 })
      assert.deepEqual(nextPage.body.rows.map(row => row.session_id), [shared])
      const first = await request(owner, 'events', { session_id: shared, limit: 1 })
      assert.equal(first.status, 200)
      assert.equal(first.body.rows.length, 1)
      const second = await request(owner, 'events', { session_id: shared, limit: 1, after: first.body.next })
      assert.equal(second.status, 200)
      assert.equal(second.body.rows.length, 1)
      assert.equal(second.body.next, null)
      assert.deepEqual(await request(owner, 'events', { session_id: `session-${other}-only` }),
        { status: 404, body: { error: 'not_found' } })
      assert.equal((await request(owner, 'list', { owner_id: other })).status, 400)
    }
    assert.equal((await request(null, 'list')).status, 401)
    console.log('PASS isolation: Alice → Bob 404; Bob → Alice 404; same ID stays separate, forged owner rejected, anonymous 401')
  },
  async partial() {
    await delay(1300)
    assert.deepEqual(await messages('alice'), alice)
    console.log('PASS partial line: Alice remains at 2 messages')
  },
  async increment() {
    assert.deepEqual(await messages('alice'), [...alice, 'Alice increment'])
    assert.deepEqual(await messages('bob'), bob)
    console.log('PASS increment: Alice 2 → 3 messages; Bob remains at 2')
  },
  async restart() {
    assert.deepEqual(await messages('alice'), [...alice, 'Alice increment', 'Alice while indexer stopped'])
    console.log('PASS service restart: Alice 3 → 4 messages exactly once')
  },
  async databaseUnavailable() {
    assert.equal((await request('bob', 'list')).status, 503)
    console.log('PASS database unavailable: API returns 503 while source logs can still be appended')
  },
  async databaseRestart() {
    assert.deepEqual(await messages('bob'), [...bob, 'Bob while database stopped'])
    console.log('PASS database restart: Bob 2 → 3 messages exactly once')
  },
  async privacy() {
    const banned = /tok_|@example\.invalid|hidden-thought|tool-secret|unmarked-body/
    for (const owner of ['alice', 'bob']) {
      const list = await request(owner, 'list')
      const events = await request(owner, 'events', { session_id: shared })
      assert.equal(list.status, 200)
      assert.equal(events.status, 200)
      assert.doesNotMatch(JSON.stringify([list.body, events.body]), banned)
    }
    console.log('PASS API privacy: no seeded sensitive content in list or message responses')
  },
  async parity() {
    const { conversationIndex } = await import('/app/sessions.mjs')
    const disk = conversationIndex()
    for (const owner of ['alice', 'bob']) {
      const list = await request(owner, 'list')
      assert.equal(list.status, 200)
      const summary = list.body.rows.map(({ session_id, prompt_count }) => [session_id, prompt_count])
      const local = disk.list(join(root, ownerId(owner), 'home'))
      assert.deepEqual(summary, local.filter(row => row.id !== 'session-unmarked')
        .map(row => [row.id, row.messages]).sort(([a], [b]) => a.localeCompare(b)))
      if (owner === 'alice') {
        assert.ok(local.some(row => row.id === 'session-unmarked'))
        assert.equal((await request(owner, 'events', { session_id: 'session-unmarked' })).status, 404)
      }
    }
    console.log('PASS staging layout: two owner lists match disk IDs and prompt counts; unmarked session stays on disk')
  },
  async cursorBefore() {
    const result = await request('alice', 'events', { session_id: shared, limit: 1 })
    assert.equal(result.status, 200)
    assert.ok(result.body.next?.generation > 0)
    console.log(JSON.stringify(result.body.next))
  },
  async staleCursor() {
    const after = JSON.parse(cursor)
    assert.deepEqual(await request('alice', 'events', { session_id: shared, after }),
      { status: 409, body: { error: 'stale_cursor' } })
    assert.deepEqual(await messages('alice'), ['Alice replacement', 'Replacement reply'])
    console.log('PASS cursor: stale generation rejected; restart shows complete replacement')
  },
  async generation() {
    assert.deepEqual(await messages('alice'), ['Alice replacement', 'Replacement reply'])
    assert.deepEqual(await messages('bob'), [...bob, 'Bob while database stopped'])
    console.log('PASS generation: replacement is visible atomically; Bob remains at 3')
  },
}

if (action === 'write' && Object.hasOwn(writes, mode)) {
  writes[mode]()
} else if (action === 'check' && Object.hasOwn(checks, mode)) {
  const deadline = Date.now() + 120000
  for (;;) {
    try {
      await checks[mode]()
      break
    } catch (error) {
      if (Date.now() >= deadline) throw error
      await delay(500)
    }
  }
} else {
  throw new Error('invalid fixture action or phase')
}
