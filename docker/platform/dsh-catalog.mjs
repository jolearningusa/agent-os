// Load @jolearningusa/dsh-catalog into the DSH web profile.
// Spec: docs/dsh_specs/dsh-workspaces-specialists.md (AC-17).
//
// The plugin never sees CATALOGD_TOKEN. When userd supplies that admin token
// as a file, this process reads it, deletes the file, and a loopback
// forwarder is the only thing that sends it — with x-agent-os-role forced
// to user, and only for the plugin's own catalogd routes.

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PLUGIN_NAME = '@jolearningusa/dsh-catalog'
// Shipped web profile in vendor/dsh packages/util/official-bundles/src/bundles.ts.
export const WEB_PROFILE_BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']
// Checked pair: plugin 0.1.0 on app-boot 0.2.2-alpha.2 (the previous DSH pin).
// engines.dsh asks for >=0.3.0-rc.1, which the current pin (0.3.0-rc.4) meets
// without an exemption; this keeps images built from the old pin working.
export const EXEMPT_PLUGIN_VERSION = '0.1.0'
export const EXEMPT_DSH_VERSION = '0.2.2-alpha.2'
// Directory, not a file. Docker makes a bind-mounted file a mount point, and
// unlinking a mount point fails, so the token would stay readable. The file
// inside this directory can be unlinked after the forwarder reads it.
export const TOKEN_DIR = '/run/agent-os/catalog-secret'
export const TOKEN_FILE = `${TOKEN_DIR}/token`
export const DEFAULT_UPSTREAM = 'http://catalogd:8075'
export const DEFAULT_PLUGIN_DIR = '/opt/agent-os/catalog/repo/catalog/harness-plugins/dsh-catalog'
export const DEFAULT_PATCH = '/tmp/agent-os-dsh-catalog.patch.yml'

const PROFILE_PATCH_TEMPLATE = `# Your patch layer for this dsh profile, applied after every bundle layer:
# a top-level YAML array of loader patch entries (id-targeted config
# overrides, disables, and insert lists; \`!!js\` expressions allowed).
[]
`
const PROFILE_PNPM_WORKSPACE = `packages:
  - .

nodeLinker: hoisted
autoInstallPeers: false
`
const MAX_BODY = 64 * 1024
const USER_ID_RE = /^[A-Za-z0-9_.:@+-]+$/

export function readRuntimeVersion(explicit, packagePath = '/opt/dsh/packages/boot/app-boot/package.json') {
  if (explicit) return explicit
  try {
    const version = JSON.parse(readFileSync(packagePath, 'utf8')).version
    return typeof version === 'string' ? version : undefined
  } catch {
    return undefined
  }
}

function readPluginPackage(pluginDir) {
  const manifest = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'))
  if (manifest.name !== PLUGIN_NAME) {
    throw new Error(`dsh-catalog: ${pluginDir} is not ${PLUGIN_NAME}`)
  }
  return manifest
}

function grantExemption(dir, key, runtimeVersion) {
  const filename = join(dir, 'compatibility.json')
  let data = {}
  if (existsSync(filename)) {
    let parsed
    try {
      parsed = JSON.parse(readFileSync(filename, 'utf8'))
    } catch {
      return false
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    for (const value of Object.values(parsed)) {
      if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) return false
    }
    data = parsed
  }
  const versions = data[key] ?? []
  if (!versions.includes(runtimeVersion)) data[key] = [...versions, runtimeVersion]
  writeFileSync(filename, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  chmodSync(filename, 0o600)
  return true
}

/** Point the profile at the catalog bundle and exempt only the checked version pair. */
export function ensureProfile({ home, profile = 'web', pluginDir, runtimeVersion }) {
  const absPlugin = resolve(pluginDir)
  const pkg = readPluginPackage(absPlugin)
  const dir = join(home, 'profiles', profile)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const manifestPath = join(dir, 'package.json')
  let manifest
  if (!existsSync(manifestPath)) {
    const bundles = profile === 'web' ? [...WEB_PROFILE_BUNDLES] : ['@deepseek-ai/dsh-base']
    bundles.push(PLUGIN_NAME)
    manifest = {
      name: `dsh-profile-${profile}`,
      private: true,
      dependencies: {},
      dsh: { profile: { bundles } },
    }
  } else {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const bundles = manifest?.dsh?.profile?.bundles
    if (!Array.isArray(bundles)) throw new Error('dsh-catalog: profile bundles missing')
    if (!bundles.includes(PLUGIN_NAME)) bundles.push(PLUGIN_NAME)
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  const userPatch = join(dir, 'cordis.patch.yml')
  if (!existsSync(userPatch)) writeFileSync(userPatch, PROFILE_PATCH_TEMPLATE)
  const workspace = join(dir, 'pnpm-workspace.yaml')
  if (!existsSync(workspace)) writeFileSync(workspace, PROFILE_PNPM_WORKSPACE)

  const linkParent = join(dir, 'node_modules', '@jolearningusa')
  mkdirSync(linkParent, { recursive: true })
  const link = join(linkParent, 'dsh-catalog')
  let existing
  try {
    existing = lstatSync(link)
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }
  if (existing?.isSymbolicLink()) {
    if (readlinkSync(link) !== absPlugin) {
      unlinkSync(link)
      symlinkSync(absPlugin, link)
    }
  } else if (existing) {
    throw new Error('dsh-catalog: profile node_modules entry is not a symlink')
  } else {
    symlinkSync(absPlugin, link)
  }

  const exemptKey = `${PLUGIN_NAME}@${pkg.version}`
  const exempted = pkg.version === EXEMPT_PLUGIN_VERSION && runtimeVersion === EXEMPT_DSH_VERSION
    && grantExemption(dir, exemptKey, runtimeVersion)
  return { dir, exempted, version: pkg.version }
}

const TEAM_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/

export function parseTeams(raw) {
  return String(raw ?? '').split(',').map((item) => item.trim()).filter((item) => TEAM_SLUG.test(item))
}

export function renderOverlay({ baseUrl, userId, teams } = {}) {
  if (userId !== undefined && userId !== '' && !USER_ID_RE.test(userId)) {
    throw new Error('dsh-catalog: refusing unsafe user id')
  }
  if (baseUrl !== undefined && !/^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl)) {
    throw new Error('dsh-catalog: forwarder baseUrl must be loopback')
  }
  const teamList = parseTeams(Array.isArray(teams) ? teams.join(',') : teams)
  if (!baseUrl && !userId && teamList.length === 0) return ''
  const lines = [
    '# Generated at container start for @jolearningusa/dsh-catalog.',
    '# The admin bearer is not written here.',
    '- id: catalog-client',
    '  config:',
  ]
  if (baseUrl) lines.push(`    baseUrl: ${baseUrl}`)
  if (userId) lines.push(`    userId: ${userId}`)
  if (teamList.length) lines.push(`    teams: [${teamList.join(', ')}]`)
  return `${lines.join('\n')}\n`
}

export function routeAllowed(method, pathname) {
  if (pathname.includes('\\') || pathname.split('/').includes('..')) return false
  if (method === 'GET' && (pathname === '/healthz' || pathname === '/entries' || pathname === '/registries')) {
    return true
  }
  if (method === 'GET' && pathname.startsWith('/entries/')) return true
  if (method === 'POST' && /^\/people\/[^/]+\/(enable|disable)$/.test(pathname)) {
    return true
  }
  if ((method === 'POST' || method === 'DELETE') && /^\/people\/[^/]+\/skills\/[^/]+$/.test(pathname)) {
    return true
  }
  return method === 'POST' && pathname === '/requests'
}

function checkUpstream(raw) {
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new Error('dsh-catalog: upstream URL is invalid')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('dsh-catalog: upstream must be http or https')
  }
  if (url.username || url.password) throw new Error('dsh-catalog: upstream must not carry credentials')
  return url
}

export function startForwarder({ token, upstream, userId, teams }) {
  if (!token) throw new Error('dsh-catalog: forwarder requires a token')
  const upstreamUrl = checkUpstream(upstream)
  const teamHeader = parseTeams(Array.isArray(teams) ? teams.join(',') : teams).join(',')
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (!routeAllowed(req.method, url.pathname)) {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'forbidden' }))
      return
    }
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > MAX_BODY) {
        res.writeHead(413, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'payload too large' }))
        return
      }
      chunks.push(chunk)
    }
    const body = Buffer.concat(chunks)
    const headers = {
      accept: 'application/json',
      authorization: `Bearer ${token}`,
      'x-agent-os-role': 'user',
    }
    const incomingUser = req.headers['x-agent-os-user']
    if (typeof incomingUser === 'string' && incomingUser.trim() !== '') headers['x-agent-os-user'] = incomingUser
    else if (userId) headers['x-agent-os-user'] = userId
    if (teamHeader) headers['x-agent-os-teams'] = teamHeader
    if (body.length > 0) headers['content-type'] = 'application/json'
    const target = new URL(url.pathname + url.search, upstreamUrl)
    try {
      const upstreamRes = await fetch(target, {
        method: req.method,
        headers,
        body: body.length > 0 ? body : undefined,
        signal: AbortSignal.timeout(10_000),
      })
      const payload = Buffer.from(await upstreamRes.arrayBuffer())
      const out = {}
      const type = upstreamRes.headers.get('content-type')
      if (type) out['content-type'] = type
      res.writeHead(upstreamRes.status, out)
      res.end(payload)
    } catch {
      if (res.headersSent) return
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'catalog unavailable' }))
    }
  })
  return new Promise((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolvePromise({
        port,
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(() => done())),
      })
    })
  })
}

function readToken(env) {
  // Only the file userd bind-mounts. CATALOGD_TOKEN in the process environment
  // is ignored so a leaked admin variable is never copied into the forwarder;
  // the entrypoint unsets it before DSH starts.
  const tokenFile = env.DSH_CATALOG_TOKEN_FILE
  if (!tokenFile || !existsSync(tokenFile)) return ''
  const token = readFileSync(tokenFile, 'utf8').trim()
  unlinkSync(tokenFile)
  return token
}

export async function prepare(env, deps = {}) {
  const pluginDir = env.DSH_CATALOG_PLUGIN_DIR || DEFAULT_PLUGIN_DIR
  if (!existsSync(join(pluginDir, 'package.json'))) return { patch: '', forwarder: null }
  if (!env.DSH_HOME) throw new Error('dsh-catalog: DSH_HOME is required')
  const runtimeVersion = readRuntimeVersion(env.DSH_RUNTIME_VERSION, env.DSH_APP_BOOT_PACKAGE)
  const profile = ensureProfile({
    home: env.DSH_HOME,
    profile: env.DSH_PROFILE || 'web',
    pluginDir,
    runtimeVersion,
  })
  const token = readToken(env)
  if (token && /[\r\n\0]/.test(token)) throw new Error('dsh-catalog: token contains forbidden characters')
  const userId = env.AGENT_OS_USER || ''
  const teams = parseTeams(env.AGENT_OS_TEAMS)
  let forwarder = null
  let baseUrl
  if (token) {
    const upstream = env.DSH_CATALOG_UPSTREAM || DEFAULT_UPSTREAM
    const start = deps.spawnForwarder ?? startForwarder
    forwarder = await start({ token, upstream, userId, teams })
    baseUrl = forwarder.url
  }
  const yaml = renderOverlay({ baseUrl, userId, teams })
  if (!yaml) return { patch: '', forwarder, profile }
  const patchPath = env.DSH_CATALOG_PLUGIN_PATCH || DEFAULT_PATCH
  writeFileSync(patchPath, yaml, { mode: 0o644 })
  return { patch: patchPath, forwarder, profile }
}

function waitForPortFile(portFile) {
  const started = Date.now()
  return new Promise((resolvePromise, reject) => {
    const tick = () => {
      if (existsSync(portFile)) {
        const port = readFileSync(portFile, 'utf8').trim()
        if (/^\d+$/.test(port)) {
          resolvePromise(Number(port))
          return
        }
      }
      if (Date.now() - started > 2000) {
        reject(new Error('dsh-catalog: forwarder did not bind'))
        return
      }
      setTimeout(tick, 20)
    }
    tick()
  })
}

/** Child process so the token stays out of DSH's environment and argv. */
export async function spawnDetachedForwarder({ token, upstream, userId, teams }) {
  const portFile = join(tmpdir(), `dsh-catalog-${randomBytes(6).toString('hex')}.port`)
  const childEnv = { ...process.env, DSH_CATALOG_UPSTREAM: upstream, DSH_CATALOG_PORT_FILE: portFile }
  if (userId) childEnv.AGENT_OS_USER = userId
  else delete childEnv.AGENT_OS_USER
  const teamHeader = parseTeams(Array.isArray(teams) ? teams.join(',') : teams).join(',')
  if (teamHeader) childEnv.AGENT_OS_TEAMS = teamHeader
  else delete childEnv.AGENT_OS_TEAMS
  delete childEnv.CATALOGD_TOKEN
  delete childEnv.DSH_CATALOG_TOKEN_FILE
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'forward'], {
    detached: true,
    stdio: ['pipe', 'ignore', 'inherit'],
    env: childEnv,
  })
  child.stdin.end(token)
  child.unref()
  try {
    const port = await waitForPortFile(portFile)
    try { unlinkSync(portFile) } catch { /* the child may already have removed it */ }
    return { url: `http://127.0.0.1:${port}`, pid: child.pid, portFile }
  } catch (err) {
    if (child.pid) {
      try { process.kill(child.pid, 'SIGTERM') } catch { /* already gone */ }
    }
    throw err
  }
}

async function forwardMain() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const token = Buffer.concat(chunks).toString('utf8').trim()
  const portFile = process.env.DSH_CATALOG_PORT_FILE
  if (!token || !portFile) process.exit(1)
  const forwarder = await startForwarder({
    token,
    upstream: process.env.DSH_CATALOG_UPSTREAM || DEFAULT_UPSTREAM,
    userId: process.env.AGENT_OS_USER || '',
    teams: process.env.AGENT_OS_TEAMS || '',
  })
  writeFileSync(portFile, String(forwarder.port), { mode: 0o600 })
}

function invokedDirectly() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return resolve(entry) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
}

if (invokedDirectly()) {
  const command = process.argv[2] || 'prepare'
  if (command === 'forward') {
    forwardMain().catch(() => process.exit(1))
  } else if (command === 'prepare') {
    prepare(process.env, { spawnForwarder: spawnDetachedForwarder })
      .then((result) => {
        process.stdout.write(result.patch ? `${result.patch}\n` : '')
      })
      .catch((err) => {
        process.stderr.write(`dsh-catalog: ${err.message}\n`)
        process.exit(1)
      })
  } else {
    process.stderr.write('dsh-catalog: unknown command\n')
    process.exit(1)
  }
}
