// Tests for the model proxy and per-person model tokens:
//   node --test docker/platform/platform.test.mjs
// A fake upstream stands in for DeepSeek and Ollama, so this runs offline.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { collectUsage, createModelProxy, usageScanner } from './model-proxy.mjs'
import { modelToken, userFromModelToken } from './tokens.mjs'

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)))
const closers = []
after(() => closers.forEach((c) => c()))

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567'
const newUserId = () => 'u' + [...randomBytes(12)].map((b) => BASE32[b % 32]).join('')

// ---- tokens ------------------------------------------------------------------

test('model tokens bind to one person id', () => {
  const id = newUserId()
  const token = modelToken('s', id)
  assert.equal(userFromModelToken('s', token), id)
  assert.equal(userFromModelToken('other-secret', token), undefined)
  const other = newUserId()
  assert.equal(userFromModelToken('s', token.replace(id, other)), undefined, 'swapping the id breaks the token')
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
