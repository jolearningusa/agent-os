// model-proxy: the one place that holds the real DeepSeek key. Each person's
// DSH calls it with its own token (from userd), the proxy checks the token,
// swaps in the real key and counts tokens per person.
// Spec: docs/dsh_specs/dsh-per-user.md ("Model proxy").
//
//   /ollama/...   -> OLLAMA_URL/...            (local Qwen on the server's GPU)
//   anything else -> DEEPSEEK_UPSTREAM/...     (DeepSeek's API, real key added)
//
// Usage rows go to USAGE_FILE as JSON lines: time, user id, route, model and
// token counts. No prompt or reply text is ever logged or stored.
import { appendFileSync, mkdirSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { dirname } from 'node:path'
import { readBody, sendJson, userFromModelToken } from './tokens.mjs'

const env = (name, fallback) => {
  const value = process.env[name] ?? fallback
  if (value === undefined || value === '') throw new Error(`model-proxy: ${name} is required`)
  return value
}

export function config() {
  return {
    port: Number(env('MODEL_PROXY_PORT', '8090')),
    secret: env('MODEL_PROXY_SECRET'),
    deepseekKey: process.env.DEEPSEEK_API_KEY ?? '',
    deepseekUpstream: env('DEEPSEEK_UPSTREAM', 'https://api.deepseek.com'),
    ollamaUrl: env('OLLAMA_URL', 'http://ollama:11434'),
    usageFile: env('USAGE_FILE', '/data/usage/usage.jsonl'),
  }
}

const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'host', 'content-length', 'authorization', 'x-api-key', 'accept-encoding'])

/** Token counts from one parsed JSON object (Anthropic or OpenAI style), merged into `into`. */
export function collectUsage(obj, into) {
  const u = obj?.usage ?? obj?.message?.usage
  if (!u || typeof u !== 'object') return into
  const max = (key, value) => { if (typeof value === 'number') into[key] = Math.max(into[key] ?? 0, value) }
  max('input_tokens', u.input_tokens ?? u.prompt_tokens)
  max('output_tokens', u.output_tokens ?? u.completion_tokens)
  max('cache_read_tokens', u.cache_read_input_tokens ?? u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens)
  return into
}

/** Feed response bytes; returns a function that, given a chunk, scans complete SSE/JSON lines for usage. */
export function usageScanner(into) {
  let pending = ''
  let whole = ''
  const scanLine = (line) => {
    const data = line.startsWith('data:') ? line.slice(5).trim() : ''
    if (!data || !data.includes('"usage"')) return
    try { collectUsage(JSON.parse(data), into) } catch { /* not JSON: ignore this line */ }
  }
  return {
    push(chunk) {
      const text = chunk.toString('utf8')
      if (whole.length < 4 * 1024 * 1024) whole += text
      pending += text
      const lines = pending.split('\n')
      pending = lines.pop()
      lines.forEach(scanLine)
    },
    end() {
      scanLine(pending)
      if (!into.input_tokens && !into.output_tokens) {
        try { collectUsage(JSON.parse(whole), into) } catch { /* a stream or not JSON */ }
      }
      return into
    },
  }
}

export function createModelProxy(cfg, log = console.log) {
  mkdirSync(dirname(cfg.usageFile), { recursive: true })
  const record = (row) => {
    try { appendFileSync(cfg.usageFile, JSON.stringify(row) + '\n') } catch (err) { log(`model-proxy: cannot write usage: ${err.message}`) }
  }

  return http.createServer(async (req, res) => {
    if (req.url === '/health') return sendJson(res, 200, { ok: true })
    const auth = req.headers['x-api-key'] ?? (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
    const user = userFromModelToken(cfg.secret, auth)
    if (!user) {
      log(`model-proxy: rejected ${req.method} (bad token)`)
      return sendJson(res, 401, { error: { type: 'authentication_error', message: 'invalid platform model token' } })
    }

    const isOllama = req.url.startsWith('/ollama/')
    const route = isOllama ? 'ollama' : 'deepseek'
    if (!isOllama && !cfg.deepseekKey) {
      return sendJson(res, 503, { error: { type: 'api_error', message: 'DeepSeek key is not set on the server' } })
    }
    let body
    try { body = await readBody(req, 64 * 1024 * 1024) } catch {
      return sendJson(res, 413, { error: { type: 'invalid_request_error', message: 'request too large' } })
    }
    let model
    if (body && (req.headers['content-type'] ?? '').includes('json')) {
      try {
        const parsed = JSON.parse(body)
        model = typeof parsed.model === 'string' ? parsed.model : undefined
        // Ollama's OpenAI endpoint reports usage in a stream only when asked.
        if (isOllama && parsed.stream === true && !parsed.stream_options?.include_usage) {
          parsed.stream_options = { ...parsed.stream_options, include_usage: true }
          body = JSON.stringify(parsed)
        }
      } catch { /* not JSON: forward unchanged */ }
    }

    const target = new URL(isOllama ? req.url.slice('/ollama'.length) : req.url, isOllama ? cfg.ollamaUrl : cfg.deepseekUpstream)
    const headers = {}
    for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k)) headers[k] = v
    headers['accept-encoding'] = 'identity'
    if (body) headers['content-length'] = Buffer.byteLength(body)
    if (!isOllama) {
      headers['x-api-key'] = cfg.deepseekKey
      headers.authorization = `Bearer ${cfg.deepseekKey}`
    }

    const started = Date.now()
    const client = target.protocol === 'https:' ? https : http
    const upstream = client.request(target, { method: req.method, headers }, (up) => {
      const out = {}
      for (const [k, v] of Object.entries(up.headers)) if (!HOP.has(k) || k === 'content-length') out[k] = v
      res.writeHead(up.statusCode ?? 502, out)
      const scan = usageScanner({})
      up.on('data', (c) => { scan.push(c); res.write(c) })
      up.on('end', () => {
        res.end()
        const usage = scan.end()
        if (req.method === 'POST') {
          record({ ts: new Date().toISOString(), user, route, model: model ?? null, status: up.statusCode, ms: Date.now() - started, ...usage })
        }
        log(`model-proxy: ${user} ${route} ${req.method} ${target.pathname} -> ${up.statusCode} in ${Date.now() - started} ms`)
      })
      up.on('error', () => res.destroy())
    })
    upstream.on('error', (err) => {
      log(`model-proxy: ${user} ${route} upstream error: ${err.code ?? err.message}`)
      if (!res.headersSent) sendJson(res, 502, { error: { type: 'api_error', message: `${route} is not answering` } })
      else res.destroy()
    })
    // The client went away mid-answer: stop the upstream request too.
    res.on('close', () => { if (!res.writableEnded) upstream.destroy() })
    upstream.end(body || undefined)
  })
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let cfg
  try { cfg = config() } catch (err) { console.error(err.message); process.exit(1) }
  createModelProxy(cfg).listen(cfg.port, () => {
    console.log(`model-proxy: listening on :${cfg.port}; deepseek ${cfg.deepseekKey ? 'key set' : 'NO KEY'}; ollama ${cfg.ollamaUrl}`)
  })
}
