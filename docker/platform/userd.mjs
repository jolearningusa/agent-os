// userd: starts one DSH container per person on demand and stops it when idle.
// Spec: docs/dsh_specs/dsh-multi-user-platform.md (layer 3) and
// docs/dsh_specs/dsh-per-user.md (what M1 builds).
//
// The only platform service with the Docker socket. It listens on the
// internal agent-os network; every call except /health needs the bearer
// USERD_TOKEN, which only the gateway (access-gate) has.
//
// Per person (id u + 12 base32 chars, from users/registry.json):
//   folders   <PLATFORM_USERS_DIR>/<id>/home -> /data/dsh-home
//             <PLATFORM_USERS_DIR>/<id>/workspace -> /workspace
//   network   agent-os-u-<id>: only this person's DSH, the gateway and the
//             model proxy are on it, so people's containers cannot reach
//             each other
//   container dsh-<id>, limits from USERD_CPUS / USERD_MEMORY_MB / USERD_PIDS
//   model     DEEPSEEK_API_KEY is a per-person token for the model proxy,
//             never the real key
import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { join } from 'node:path'
import { TOKEN_DIR, TOKEN_FILE } from './dsh-catalog.mjs'
import { dockerClient } from './docker-api.mjs'
import { nestConversations } from './delegation.mjs'
import { conversationIndex } from './sessions.mjs'
import { hasBearer, modelToken, readBody, sendJson, USER_ID_RE } from './tokens.mjs'
import {
  addWorkspaceRepo, applyAllWorkspacePlugins, createWorkspace, hasCodingWorkspace, listWorkspaces, saveWorkspaceSkill,
  seedHomeWorkspace, setWorkspacePlugin, workspaceIcon, workspaceRootOf,
} from './workspaces.mjs'
import { writeCodingPatch } from './coding.mjs'
import { listSpecialists, saveSpecialist, updateWorkspaceSpecialistSettings, writeSpecialistsPatch } from './specialists.mjs'

const env = (name, fallback) => {
  const value = process.env[name] ?? fallback
  if (value === undefined || value === '') throw new Error(`userd: ${name} is required`)
  return value
}

const list = (text) => String(text ?? '').split(/[\s,]+/).map((s) => s.trim()).filter(Boolean)

export function config() {
  return {
    port: Number(env('USERD_PORT', '8070')),
    token: env('USERD_TOKEN'),
    usersDir: env('PLATFORM_USERS_DIR'),
    image: env('USERD_IMAGE', 'agent-os-dsh:local'),
    // The dsh-dev image (docs/dsh_specs/dsh-coding-workspace.md): toolchains and
    // language servers. Used instead of `image` when the person has a coding
    // workspace, else the slim image. Empty: always the slim image.
    imageDev: process.env.USERD_IMAGE_DEV ?? '',
    stack: env('USERD_STACK', DEFAULT_STACK),
    dockerSocket: env('DOCKER_SOCKET', '/var/run/docker.sock'),
    maxRunning: Number(env('USERD_MAX_RUNNING', '8')),
    idleMs: Number(env('USERD_IDLE_MINUTES', '30')) * 60 * 1000,
    cpus: Number(env('USERD_CPUS', '2')),
    memoryMb: Number(env('USERD_MEMORY_MB', '3072')),
    pids: Number(env('USERD_PIDS', '512')),
    // "container:alias" pairs joined to every person's network.
    attach: list(env('USERD_ATTACH', 'agent-os-access-gate:gateway agent-os-model-proxy:model-proxy')),
    modelProxyUrl: env('USERD_MODEL_PROXY_URL', 'http://model-proxy:8090'),
    modelProxySecret: env('MODEL_PROXY_SECRET'),
    publicUrl: process.env.DSH_PUBLIC_URL ?? '',
    trustedHosts: process.env.DSH_TRUSTED_HOSTS ?? '',
    allowedEmails: list(process.env.PLATFORM_ALLOWED_EMAILS).map((e) => e.toLowerCase()),
    usageFile: process.env.USAGE_FILE ?? '',
    // Empty: no Ollama route, DeepSeek stays the default model.
    ollamaModel: process.env.OLLAMA_MODEL ?? '',
    ollamaContext: process.env.OLLAMA_CONTEXT_LENGTH ?? '16384',
    // Platform catalog (docs/dsh_specs/dsh-workspaces-specialists.md, W2):
    // mounted read-only into every person's DSH. DSH's bundled skill root is
    // the person's .catalog-skills links. Empty or missing: no catalog.
    catalogDir: process.env.PLATFORM_CATALOG_DIR ?? '',
    // catalogd, used to refresh .catalog-skills before a container starts.
    catalogUrl: process.env.CATALOGD_URL ?? '',
    // Admin bearer for catalogd. Written to a file bind, never to DSH's environment.
    catalogToken: process.env.CATALOGD_TOKEN ?? '',
    // Public GitHub App Client ID (docs/dsh_specs/dsh-coding-workspace.md, CW4).
    // Empty keeps the documented placeholder. Never a private key or token.
    githubClientId: process.env.GITHUB_APP_CLIENT_ID ?? '',
    // CW3: name of the catalog guard bundle. Empty until the catalog ships it,
    // so no missing package is inserted into the coding patch.
    guardPlugin: process.env.DSH_GUARD_PLUGIN ?? '',
  }
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567'
export function newUserId() {
  const bytes = randomBytes(12)
  return 'u' + [...bytes].map((b) => BASE32[b % 32]).join('')
}

// STACK (docs/dsh_specs/dsh-staging.md) keeps a second copy of the platform
// on the same host apart. The live stack, agent-os, keeps its original names.
export const DEFAULT_STACK = 'agent-os'
export const containerNameFor = (stack, id) => (stack === DEFAULT_STACK ? `dsh-${id}` : `${stack}-dsh-${id}`)
export const networkNameFor = (stack, id) => `${stack}-u-${id}`
/** The stack a person's container belongs to; containers from before the label are the live stack's. */
export const stackOf = (labels) => labels?.['agent-os.stack'] ?? DEFAULT_STACK

const TEAM_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/

/** Team membership from teams.json. A missing or bad file means no teams. */
export function readTeams(usersDir) {
  try {
    const raw = JSON.parse(readFileSync(join(usersDir, 'teams.json'), 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const teams = {}
    for (const [slug, value] of Object.entries(raw)) {
      if (!TEAM_SLUG.test(slug) || !value || typeof value !== 'object') continue
      const emails = (list) => [...new Set((Array.isArray(list) ? list : [])
        .map((item) => String(item ?? '').trim().toLowerCase())
        .filter((item) => item.includes('@')))]
      const maintainers = emails(value.maintainers)
      const members = [...new Set([...emails(value.members), ...maintainers])]
      teams[slug] = { members, maintainers }
    }
    return teams
  } catch {
    return {}
  }
}

/** Team slugs this email belongs to, and the ones it maintains. */
export function teamsFor(email, teams) {
  email = String(email ?? '').trim().toLowerCase()
  const member = []
  const maintainer = []
  for (const [slug, team] of Object.entries(teams ?? {})) {
    if (team.members.includes(email) || team.maintainers.includes(email)) member.push(slug)
    if (team.maintainers.includes(email)) maintainer.push(slug)
  }
  return { teams: member.sort(), maintainer_teams: maintainer.sort() }
}

/** Server-admin emails from admins.json. A missing or bad file means no admins. */
export function readAdmins(usersDir) {
  try {
    const raw = JSON.parse(readFileSync(join(usersDir, 'admins.json'), 'utf8'))
    if (!Array.isArray(raw)) return []
    return [...new Set(raw.map((item) => String(item ?? '').trim().toLowerCase()).filter((item) => item.includes('@')))]
  } catch {
    return []
  }
}

export function isAdmin(email, admins) {
  return (admins ?? []).includes(String(email ?? '').trim().toLowerCase())
}

// ---- registry: email -> user id ---------------------------------------------

export class Registry {
  constructor(dir) {
    this.file = join(dir, 'registry.json')
    this.dir = dir
    this.data = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : { users: {} }
  }

  idFor(email) { return this.data.users[email]?.id }

  emailFor(id) { return Object.keys(this.data.users).find((e) => this.data.users[e].id === id) }

  entries() { return Object.entries(this.data.users).map(([email, u]) => ({ email, ...u })) }

  create(email) {
    const id = newUserId()
    for (const sub of ['home', 'workspace']) mkdirSync(join(this.dir, id, sub), { recursive: true, mode: 0o700 })
    mkdirSync(join(this.dir, id, 'home', 'memory'), { recursive: true, mode: 0o700 })
    seedWorkspace(join(this.dir, id, 'home'), undefined, join(this.dir, id, 'workspace'))
    this.data.users[email] = { id, created_at: new Date().toISOString() }
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(this.data, null, 2) + '\n', { mode: 0o600 })
    renameSync(tmp, this.file)
    return id
  }
}

/**
 * Give a new person's DSH one workspace, /workspace/home, so later
 * workspaces can sit beside it. Existing people whose registry still
 * points at /workspace keep that root. Same file DSH writes (unit
 * workspace v2). Spec: docs/dsh_specs/dsh-workspaces-specialists.md (W1).
 */
export function seedWorkspace(home, now = new Date().toISOString(), workspaceRoot) {
  if (workspaceRoot) return seedHomeWorkspace(home, workspaceRoot, now)
  const id = randomUUID()
  mkdirSync(join(home, 'storages'), { recursive: true })
  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: [id], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: { [id]: { path: '/workspace', title: 'workspace', sessionIds: [], createdAt: now, updatedAt: now } } },
  }, null, 2) + '\n')
}

/** Newest modification time (ms) of anything in a folder, a few levels deep. */
export function newestWrite(dir, depth = 4, budget = { left: 5000 }) {
  let newest = 0
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return 0 }
  for (const entry of entries) {
    if (budget.left-- <= 0) break
    const path = join(dir, entry.name)
    try {
      if (entry.isDirectory()) {
        if (depth > 0) newest = Math.max(newest, newestWrite(path, depth - 1, budget))
      } else {
        newest = Math.max(newest, statSync(path).mtimeMs)
      }
    } catch { /* vanished while walking */ }
  }
  return newest
}

/** DSH's browser-session secret (base64url) from its credentials file, or undefined. */
export function browserSecret(yamlText) {
  const block = yamlText.split(/\n(?=  \S)/).find((b) => b.trimStart().startsWith('client-connection/browser-session:'))
  return block?.match(/^\s+secret:\s*['"]?([A-Za-z0-9_-]{43})['"]?\s*$/m)?.[1]
}

// ---- the service -------------------------------------------------------------

export function createUserd(cfg, docker = dockerClient(cfg.dockerSocket), log = console.log) {
  const registry = new Registry(cfg.usersDir)
  const activity = new Map() // id -> last gateway activity (ms)
  const starting = new Map() // id -> promise
  const failedAt = new Map() // id -> ms of the last failed start

  const stack = cfg.stack ?? DEFAULT_STACK
  const containerName = (id) => containerNameFor(stack, id)
  const networkName = (id) => networkNameFor(stack, id)
  const homeOf = (id) => join(cfg.usersDir, id, 'home')
  const conversations = conversationIndex({ log })
  const secretOf = (id) => {
    try { return browserSecret(readFileSync(join(homeOf(id), '.credentials.yaml'), 'utf8')) } catch { return undefined }
  }

  /** Image for a person's container: dsh-dev when they have a coding workspace, else the slim image. */
  const imageFor = (id) => {
    if (!cfg.imageDev) return cfg.image
    const coding = hasCodingWorkspace({ home: homeOf(id), workspaceRoot: workspaceRootOf(cfg.usersDir, id) })
    return coding ? cfg.imageDev : cfg.image
  }

  /** Render (or remove) the coding bundles patch in the person's DSH home. */
  const refreshCodingPatch = (id) => writeCodingPatch({
    home: homeOf(id),
    workspaceRoot: workspaceRootOf(cfg.usersDir, id),
    clientId: cfg.githubClientId,
    guardPlugin: cfg.guardPlugin,
  })

  const CATALOG_MOUNT = '/opt/agent-os/catalog'
  const CATALOG_SKILLS = '/data/dsh-home/.catalog-skills'
  const SKILL_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/
  // Only an existing folder is mounted: Docker would create a missing one as root.
  const catalogOn = () => Boolean(cfg.catalogDir) && existsSync(join(cfg.catalogDir, 'skills'))

  const inside = (root, candidate) => {
    try {
      const base = realpathSync(root)
      const resolved = realpathSync(candidate)
      return resolved === base || resolved.startsWith(`${base}/`)
    } catch {
      return false
    }
  }

  const skillDirOk = (dir) => {
    try {
      return statSync(dir).isDirectory() && inside(cfg.catalogDir, dir) && inside(cfg.catalogDir, join(dir, 'SKILL.md'))
    } catch {
      return false
    }
  }

  /** Same candidate order as catalogd's skill_rel_path. */
  function skillRelPath(entry) {
    const slug = entry.slug
    if (!SKILL_SLUG.test(slug) || slug.length > 64) return ''
    const candidates = []
    if (entry.scope === 'platform' || !entry.scope) {
      candidates.push(join(cfg.catalogDir, 'skills', slug), join(cfg.catalogDir, 'repo', 'shared', 'skills', slug))
    } else if (String(entry.scope).startsWith('team:')) {
      const team = String(entry.scope).slice(5)
      if (!SKILL_SLUG.test(team)) return ''
      const teamRoot = join(cfg.catalogDir, 'teams', team)
      candidates.push(join(teamRoot, 'skills', slug), join(teamRoot, 'plugins', slug, 'active'))
      try {
        for (const plugin of readdirSync(join(teamRoot, 'plugins'))) {
          candidates.push(join(teamRoot, 'plugins', plugin, 'active', 'skills', slug))
        }
      } catch { /* no team plugins yet */ }
    }
    const source = entry.source
    if (typeof source === 'string' && source && !source.startsWith('/') && !source.includes('\\')
      && source.split('/').every((seg) => seg && seg !== '.' && seg !== '..')) {
      candidates.push(join(cfg.catalogDir, 'repo', source), join(cfg.catalogDir, source))
    }
    for (const dir of candidates) {
      if (!skillDirOk(dir)) continue
      const rel = dir.slice(cfg.catalogDir.length).replace(/^\/+/, '').replaceAll('\\', '/')
      if (rel && !rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) return rel
    }
    return ''
  }

  async function catalogJson(path, id, teams) {
    const headers = {
      authorization: `Bearer ${cfg.catalogToken}`,
      'x-agent-os-user': id,
      'x-agent-os-role': 'user',
      'x-agent-os-teams': teams.join(','),
    }
    const res = await fetch(`${cfg.catalogUrl.replace(/\/$/, '')}${path}`, { headers })
    if (!res.ok) throw new Error(`catalogd ${path} ${res.status}`)
    return res.json()
  }

  /** Create .catalog-skills and, when catalogd is reachable, refresh its links. */
  async function refreshCatalogSkills(id) {
    const home = homeOf(id)
    mkdirSync(home, { recursive: true, mode: 0o700 })
    if (!inside(cfg.usersDir, home)) throw new Error('person home escapes users root')
    const skillsDir = join(home, '.catalog-skills')
    mkdirSync(skillsDir, { recursive: true, mode: 0o700 })
    if (!cfg.catalogUrl || !cfg.catalogToken) return
    const email = registry.emailFor(id)
    const teams = teamsFor(email, readTeams(cfg.usersDir)).teams
    let enabled
    let listed
    try {
      enabled = await catalogJson(`/people/${id}/enabled`, id, teams)
      listed = await catalogJson('/entries?limit=200', id, teams)
    } catch (err) {
      log(`userd: catalog skills for ${id} unchanged: ${err.message}`)
      return
    }
    const wanted = new Set((enabled.skills ?? []).filter((slug) => SKILL_SLUG.test(slug)))
    const bySlug = new Map()
    for (const entry of listed.entries ?? []) {
      if (entry.kind !== 'skill' || entry.lifecycle !== 'installed' || !wanted.has(entry.slug)) continue
      const current = bySlug.get(entry.slug)
      if (!current || (String(entry.scope ?? '').startsWith('team:') && !String(current.scope ?? '').startsWith('team:'))) {
        bySlug.set(entry.slug, entry)
      }
    }
    const staging = join(home, '.catalog-skills.staging')
    rmSync(staging, { recursive: true, force: true })
    mkdirSync(staging, { mode: 0o700 })
    for (const slug of [...wanted].sort()) {
      const entry = bySlug.get(slug)
      const rel = entry ? skillRelPath(entry) : ''
      if (!rel) continue
      symlinkSync(`${CATALOG_MOUNT}/${rel}`, join(staging, slug))
    }
    rmSync(skillsDir, { recursive: true, force: true })
    renameSync(staging, skillsDir)
  }

  function catalogTokenHost(id) {
    if (!catalogOn() || !cfg.catalogToken) return ''
    const hostDir = join(cfg.usersDir, id, 'catalog-secret')
    mkdirSync(hostDir, { recursive: true, mode: 0o700 })
    const hostPath = join(hostDir, 'token')
    writeFileSync(hostPath, cfg.catalogToken, { mode: 0o600 })
    chmodSync(hostPath, 0o600)
    return hostDir
  }

  function containerConfig(id) {
    const net = networkName(id)
    const catalog = catalogOn()
    const tokenHost = catalogTokenHost(id)
    const base = cfg.modelProxyUrl.replace(/\/$/, '')
    const membership = teamsFor(registry.emailFor(id), readTeams(cfg.usersDir))
    const image = imageFor(id)
    return {
      Image: image,
      Env: [
        'DSH_HOME=/data/dsh-home',
        'DSH_PORT=3080',
        `DSH_PUBLIC_URL=${cfg.publicUrl}`,
        `DSH_TRUSTED_HOSTS=${cfg.trustedHosts}`,
        `DEEPSEEK_BASE_URL=${base}/anthropic`,
        `DEEPSEEK_SEARCH_BASE_URL=${base}/anthropic/v1`,
        `DEEPSEEK_API_KEY=${modelToken(cfg.modelProxySecret, id)}`,
        `AGENT_OS_USER=${id}`,
        ...membership.teams.length ? [`AGENT_OS_TEAMS=${membership.teams.join(',')}`] : [],
        ...catalog ? [
          `DSH_BUNDLED_SKILL_DIR=${CATALOG_SKILLS}`,
          `DSH_CATALOG_PATCH=${CATALOG_MOUNT}/plugins.patch.yml`,
        ] : [],
        ...tokenHost ? [`DSH_CATALOG_TOKEN_FILE=${TOKEN_FILE}`] : [],
        ...cfg.ollamaModel ? [
          `OLLAMA_BASE_URL=${base}/ollama/v1`,
          `OLLAMA_MODEL=${cfg.ollamaModel}`,
          `OLLAMA_CONTEXT_LENGTH=${cfg.ollamaContext}`,
          `OLLAMA_API_KEY=${modelToken(cfg.modelProxySecret, id)}`,
        ] : [],
      ],
      Labels: { 'agent-os.role': 'user-dsh', 'agent-os.stack': stack, 'agent-os.user': id, 'agent-os.image': image },
      Healthcheck: {
        Test: ['CMD', 'node', '/usr/local/lib/dsh-healthcheck.mjs'],
        Interval: 10e9, Timeout: 5e9, Retries: 5, StartPeriod: 120e9, StartInterval: 1e9,
      },
      HostConfig: {
        Binds: [
          `${homeOf(id)}:/data/dsh-home`,
          `${join(cfg.usersDir, id, 'workspace')}:/workspace`,
          ...catalog ? [`${cfg.catalogDir}:${CATALOG_MOUNT}:ro`] : [],
          ...tokenHost ? [`${tokenHost}:${TOKEN_DIR}`] : [],
        ],
        NanoCpus: Math.round(cfg.cpus * 1e9),
        Memory: cfg.memoryMb * 1024 * 1024,
        MemorySwap: cfg.memoryMb * 1024 * 1024,
        PidsLimit: cfg.pids,
        CapDrop: ['ALL'],
        // Same as the single dsh service in compose.yaml: DSH runs agent shell
        // commands under bubblewrap, which Docker's seccomp filter and masked
        // /proc paths block. Dropped once tool work moves to sandboxes (M4).
        SecurityOpt: ['no-new-privileges:true', 'seccomp=unconfined'],
        MaskedPaths: [],
        ReadonlyPaths: [],
        RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 3 },
        LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
        NetworkMode: net,
      },
      NetworkingConfig: { EndpointsConfig: { [net]: {} } },
    }
  }

  async function attachShared(id) {
    const net = await docker.inspectNetwork(networkName(id))
    if (!net) return
    const present = new Set(Object.values(net.Containers ?? {}).map((c) => c.Name))
    for (const pair of cfg.attach) {
      const [container, alias] = pair.split(':')
      if (present.has(container)) continue
      try {
        await docker.connectNetwork(networkName(id), container, alias ? [alias] : [])
      } catch (err) {
        // 404: that service is not running (yet); the next reconcile retries.
        if (err.status !== 404 && !/already exists/i.test(err.message)) throw err
      }
    }
  }

  async function runningUsers() {
    const all = (await docker.listContainers(['agent-os.role=user-dsh'])).filter((c) => stackOf(c.Labels) === stack)
    // A restarting container still holds its memory: it counts.
    return all.filter((c) => c.State === 'running' || c.State === 'restarting').map((c) => c.Labels['agent-os.user'])
  }

  async function start(id) {
    const net = networkName(id)
    if (!await docker.inspectNetwork(net)) {
      await docker.createNetwork(net, { 'agent-os.role': 'user-net', 'agent-os.stack': stack, 'agent-os.user': id })
    }
    const name = containerName(id)
    if (await docker.inspectContainer(name)) await docker.removeContainer(name)
    if (catalogOn()) await refreshCatalogSkills(id)
    mkdirSync(join(homeOf(id), 'memory'), { recursive: true, mode: 0o700 })
    applyAllWorkspacePlugins({
      home: homeOf(id),
      workspaceRoot: workspaceRootOf(cfg.usersDir, id),
      catalogDir: cfg.catalogDir,
    })
    writeSpecialistsPatch({
      home: homeOf(id),
      workspaceRoot: workspaceRootOf(cfg.usersDir, id),
      catalogDir: cfg.catalogDir,
    })
    refreshCodingPatch(id)
    await docker.createContainer(name, containerConfig(id))
    await docker.startContainer(name)
    await attachShared(id)
    log(`userd: started ${name} (${imageFor(id)})`)
  }

  /** True when a container was created with other address settings than
   *  userd's current ones (spec dsh-per-user AC-10): DSH reads them once at
   *  start, so it would refuse a newly added public address with 403. */
  function addressStale(c) {
    const env = c.Config?.Env
    if (!Array.isArray(env)) return false
    const want = [`DSH_PUBLIC_URL=${cfg.publicUrl}`, `DSH_TRUSTED_HOSTS=${cfg.trustedHosts}`]
    return want.some((line) => !env.includes(line))
  }

  async function state(id) {
    const c = await docker.inspectContainer(containerName(id))
    if (!c) return { state: starting.has(id) ? 'starting' : 'stopped' }
    const out = { started_at: c.State.StartedAt, image: c.Config?.Labels?.['agent-os.image'] }
    if (c.State.Running && addressStale(c)) return { ...out, state: 'stale' }
    if (c.State.Restarting) return { ...out, state: 'starting' }
    if (!c.State.Running) {
      // Crashed (and Docker gave up restarting it) a moment ago: failed, so
      // a reload does not start it again in a loop. Later visits retry.
      const crashedRecently = c.State.ExitCode !== 0 && Date.now() - (Date.parse(c.State.FinishedAt) || 0) < 60000
      return { ...out, state: crashedRecently ? 'failed' : 'stopped' }
    }
    const health = c.State.Health?.Status
    if (health === 'unhealthy') return { ...out, state: 'failed' }
    if (health === 'healthy' && secretOf(id)) return { ...out, state: 'ready' }
    return { ...out, state: 'starting' }
  }

  async function ensure(email) {
    email = String(email ?? '').trim().toLowerCase()
    if (!email.includes('@')) return { error: 'bad_request' }
    if (cfg.allowedEmails.length > 0 && !cfg.allowedEmails.includes(email)) return { error: 'not_invited' }
    const id = registry.idFor(email) ?? registry.create(email)
    activity.set(id, Date.now())
    if (starting.has(id)) return { id, state: 'starting' }
    const now = await state(id)
    if (now.state === 'ready') {
      await attachShared(id)
      return { id, state: 'ready', host: containerName(id) }
    }
    if (now.state === 'starting') return { id, state: 'starting' }
    if (now.state === 'failed' || Date.now() - (failedAt.get(id) ?? 0) < 60000) {
      return { id, state: 'failed' }
    }
    if (now.state === 'stale') {
      // Same person, same slot: replace without a capacity check.
      log(`userd: replacing ${containerName(id)} (address settings changed)`)
    } else {
    // stopped: start it if there is room.
    const running = await runningUsers()
    if (running.length >= cfg.maxRunning) {
      log(`userd: capacity_full for ${id} (${running.length}/${cfg.maxRunning} running)`)
      return { id, state: 'capacity_full' }
    }
    }
    const job = start(id)
      .catch((err) => {
        failedAt.set(id, Date.now())
        log(`userd: start of ${containerName(id)} failed: ${err.message}`)
      })
      .finally(() => starting.delete(id))
    starting.set(id, job)
    return { id, state: 'starting' }
  }

  /**
   * A person's conversations, read from their DSH chat logs. Never starts
   * their container, and never reads anyone else's home.
   */
  function conversationsOf(email) {
    email = String(email ?? '').trim().toLowerCase()
    if (!email.includes('@')) return { error: 'bad_request' }
    if (cfg.allowedEmails.length > 0 && !cfg.allowedEmails.includes(email)) return { error: 'not_invited' }
    const id = registry.idFor(email)
    if (!id) return { id: null, conversations: [] }
    return {
      id,
      conversations: nestConversations({
        home: homeOf(id),
        workspaceRoot: workspaceRootOf(cfg.usersDir, id),
        catalogDir: cfg.catalogDir,
      }),
    }
  }

  function personHome(email) {
    email = String(email ?? '').trim().toLowerCase()
    if (!email.includes('@')) return { error: 'bad_request' }
    if (cfg.allowedEmails.length > 0 && !cfg.allowedEmails.includes(email)) return { error: 'not_invited' }
    const id = registry.idFor(email)
    return { email, id }
  }

  /** Workspaces of one person. Never starts their container. */
  function workspacesOf(email) {
    const who = personHome(email)
    if (who.error) return who
    if (!who.id) return { id: null, workspaces: [] }
    const listed = conversations.list(homeOf(who.id))
    return {
      id: who.id,
      workspaces: listWorkspaces({
        home: homeOf(who.id),
        workspaceRoot: workspaceRootOf(cfg.usersDir, who.id),
        catalogDir: cfg.catalogDir,
        conversations: listed,
      }),
    }
  }

  function createWorkspaceOf(email, title, icon, coding = {}) {
    const who = personHome(email)
    if (who.error) return who
    if (!who.id) return { error: 'no_workspace' }
    const out = createWorkspace({
      home: homeOf(who.id),
      workspaceRoot: workspaceRootOf(cfg.usersDir, who.id),
      title,
      icon,
      kind: coding.kind,
      repos: coding.repos,
      toolchains: coding.toolchains,
      lsp: coding.lsp,
    })
    if (!out.error) {
      writeSpecialistsPatch({
        home: homeOf(who.id),
        workspaceRoot: workspaceRootOf(cfg.usersDir, who.id),
        catalogDir: cfg.catalogDir,
      })
      refreshCodingPatch(who.id)
    }
    return out
  }

  /** CW2: add or remove one repository; the clone step stays pending (CW4). */
  function repoOf(email, fields) {
    const who = personHome(email)
    if (who.error) return who
    if (!who.id) return { error: 'no_workspace' }
    const out = addWorkspaceRepo({
      home: homeOf(who.id),
      workspaceRoot: workspaceRootOf(cfg.usersDir, who.id),
      id: fields.id,
      name: fields.name,
      url: fields.url,
      branch: fields.branch,
      action: fields.action === 'remove' ? 'remove' : 'add',
    })
    if (!out.error) refreshCodingPatch(who.id)
    return out
  }

  function updateWorkspaceOf(email, fields) {
    const who = personHome(email)
    if (who.error) return who
    if (!who.id) return { error: 'no_workspace' }
    const out = updateWorkspaceSpecialistSettings({
      catalogDir: cfg.catalogDir,
      home: homeOf(who.id),
      workspaceRoot: workspaceRootOf(cfg.usersDir, who.id),
      id: fields.id,
      title: fields.title,
      icon: fields.icon,
      color: fields.color,
      default_specialist: fields.default_specialist,
      mcp_allow: fields.mcp_allow,
      kind: fields.kind,
      repos: fields.repos,
      toolchains: fields.toolchains,
      lsp: fields.lsp,
    })
    if (!out.error) {
      writeSpecialistsPatch({
        home: homeOf(who.id),
        workspaceRoot: workspaceRootOf(cfg.usersDir, who.id),
        catalogDir: cfg.catalogDir,
      })
      refreshCodingPatch(who.id)
    }
    return out
  }

  function specialistsOf(email) {
    const who = personHome(email)
    if (who.error) return who
    if (!who.id) return { id: null, specialists: [] }
    return {
      id: who.id,
      specialists: listSpecialists({
        home: homeOf(who.id),
        workspaceRoot: workspaceRootOf(cfg.usersDir, who.id),
        catalogDir: cfg.catalogDir,
      }),
    }
  }

  function saveSpecialistOf(email, fields) {
    const who = personHome(email)
    if (who.error) return who
    if (!who.id) return { error: 'no_workspace' }
    return saveSpecialist({
      home: homeOf(who.id),
      workspaceRoot: workspaceRootOf(cfg.usersDir, who.id),
      catalogDir: cfg.catalogDir,
      ...fields,
    })
  }

  function skillOf(email, fields) {
    const who = personHome(email)
    if (who.error) return who
    if (!who.id) return { error: 'no_workspace' }
    const out = saveWorkspaceSkill({
      home: homeOf(who.id),
      workspaceRoot: workspaceRootOf(cfg.usersDir, who.id),
      catalogDir: cfg.catalogDir,
      id: fields.id,
      name: fields.name,
      description: fields.description,
      body: fields.body,
      action: fields.action,
    })
    if (!out.error) {
      writeSpecialistsPatch({
        home: homeOf(who.id),
        workspaceRoot: workspaceRootOf(cfg.usersDir, who.id),
        catalogDir: cfg.catalogDir,
      })
    }
    return out
  }

  function pluginOf(email, fields) {
    const who = personHome(email)
    if (who.error) return who
    if (!who.id) return { error: 'no_workspace' }
    const out = setWorkspacePlugin({
      home: homeOf(who.id),
      workspaceRoot: workspaceRootOf(cfg.usersDir, who.id),
      catalogDir: cfg.catalogDir,
      id: fields.id,
      plugin: fields.plugin,
      on: fields.on === true || fields.on === 1 || fields.on === '1',
    })
    if (!out.error) {
      writeSpecialistsPatch({
        home: homeOf(who.id),
        workspaceRoot: workspaceRootOf(cfg.usersDir, who.id),
        catalogDir: cfg.catalogDir,
      })
    }
    return out
  }

  function iconOf(email, workspaceId) {
    const who = personHome(email)
    if (who.error) return who
    if (!who.id) return { error: 'not_found' }
    const icon = workspaceIcon({
      home: homeOf(who.id),
      workspaceRoot: workspaceRootOf(cfg.usersDir, who.id),
      catalogDir: cfg.catalogDir,
      id: workspaceId,
    })
    return icon ?? { error: 'not_found' }
  }

  /** The person's id, or null when they never opened Agent Cloud. Read-only. */
  function whois(email) {
    email = String(email ?? '').trim().toLowerCase()
    if (!email.includes('@')) return { error: 'bad_request' }
    if (cfg.allowedEmails.length > 0 && !cfg.allowedEmails.includes(email)) return { error: 'not_invited' }
    const teams = readTeams(cfg.usersDir)
    const admin = isAdmin(email, readAdmins(cfg.usersDir))
    return {
      id: registry.idFor(email) ?? null,
      ...teamsFor(email, teams),
      admin,
      admin_teams: admin ? Object.keys(teams).sort() : [],
    }
  }

  async function stop(id, why) {
    const name = containerName(id)
    try { await docker.stopContainer(name, 30) } catch (err) { if (err.status !== 404 && err.status !== 304) throw err }
    try { await docker.removeContainer(name) } catch (err) { if (err.status !== 404) throw err }
    for (const pair of cfg.attach) {
      try { await docker.disconnectNetwork(networkName(id), pair.split(':')[0]) } catch { /* not connected */ }
    }
    try { await docker.removeNetwork(networkName(id)) } catch { /* already gone */ }
    activity.delete(id)
    log(`userd: stopped ${name} (${why})`)
  }

  /** Last sign of use: gateway traffic, a write to the person's DSH home, or the start. */
  async function lastUsed(id) {
    const c = await docker.inspectContainer(containerName(id))
    const startedAt = c ? Date.parse(c.State.StartedAt) || 0 : 0
    return Math.max(activity.get(id) ?? 0, newestWrite(homeOf(id)), startedAt)
  }

  async function reap(now = Date.now()) {
    const stopped = []
    for (const id of await runningUsers()) {
      if (!id || starting.has(id)) continue
      if (now - await lastUsed(id) >= cfg.idleMs) {
        await stop(id, 'idle')
        stopped.push(id)
      } else {
        await attachShared(id) // after a gateway or proxy restart
      }
    }
    return stopped
  }

  function usage(days = 30) {
    const since = Date.now() - days * 86400000
    const totals = {}
    let text = ''
    try { text = cfg.usageFile ? readFileSync(cfg.usageFile, 'utf8') : '' } catch { /* no usage yet */ }
    for (const line of text.split('\n')) {
      if (!line) continue
      let row
      try { row = JSON.parse(line) } catch { continue }
      if (Date.parse(row.ts) < since) continue
      const key = `${row.user} ${row.ts.slice(0, 10)}`
      const t = totals[key] ??= { user: row.user, email: registry.emailFor(row.user) ?? null, day: row.ts.slice(0, 10), requests: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 }
      t.requests += 1
      t.input_tokens += row.input_tokens ?? 0
      t.output_tokens += row.output_tokens ?? 0
      t.cache_read_tokens += row.cache_read_tokens ?? 0
    }
    return Object.values(totals).sort((a, b) => a.day.localeCompare(b.day) || a.user.localeCompare(b.user))
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://userd')
    try {
      if (url.pathname === '/health') return sendJson(res, 200, { ok: true })
      if (!hasBearer(req, cfg.token)) return sendJson(res, 401, { error: 'unauthorized' })

      if (req.method === 'POST' && url.pathname === '/ensure') {
        const body = JSON.parse((await readBody(req)) || '{}')
        const out = await ensure(body.email)
        return sendJson(res, out.error ? (out.error === 'not_invited' ? 403 : 400) : 200, out)
      }
      if (req.method === 'GET' && url.pathname === '/users') {
        const rows = []
        for (const u of registry.entries()) {
          const s = await state(u.id)
          rows.push({ id: u.id, email: u.email, created_at: u.created_at, ...s, last_activity: activity.has(u.id) ? new Date(activity.get(u.id)).toISOString() : null })
        }
        return sendJson(res, 200, { max_running: cfg.maxRunning, users: rows })
      }
      if (req.method === 'POST' && url.pathname === '/conversations') {
        // Email in the body, not the URL, so it stays out of access logs.
        const body = JSON.parse((await readBody(req)) || '{}')
        const out = conversationsOf(body.email)
        return sendJson(res, out.error ? (out.error === 'not_invited' ? 403 : 400) : 200, out)
      }
      if (req.method === 'POST' && url.pathname === '/workspaces/list') {
        const body = JSON.parse((await readBody(req)) || '{}')
        const out = workspacesOf(body.email)
        return sendJson(res, out.error ? (out.error === 'not_invited' ? 403 : 400) : 200, out)
      }
      if (req.method === 'POST' && url.pathname === '/workspaces') {
        const body = JSON.parse((await readBody(req)) || '{}')
        const out = createWorkspaceOf(body.email, body.title, body.icon, {
          kind: body.kind,
          repos: body.repos,
          toolchains: body.toolchains,
          lsp: body.lsp,
        })
        const status = out.error === 'not_invited' ? 403 : out.error === 'no_workspace' ? 409 : out.error ? 400 : 200
        return sendJson(res, status, out)
      }
      if (req.method === 'POST' && url.pathname === '/workspaces/update') {
        const body = JSON.parse((await readBody(req)) || '{}')
        const out = updateWorkspaceOf(body.email, body)
        const status = out.error === 'not_invited' ? 403 : out.error === 'not_found' ? 404 : out.error === 'no_workspace' ? 409 : out.error ? 400 : 200
        return sendJson(res, status, out)
      }
      if (req.method === 'POST' && url.pathname === '/workspaces/repo') {
        const body = JSON.parse((await readBody(req)) || '{}')
        const out = repoOf(body.email, body)
        const status = out.error === 'not_invited' ? 403 : out.error === 'not_found' ? 404 : out.error ? 400 : 200
        return sendJson(res, status, out)
      }
      if (req.method === 'POST' && url.pathname === '/workspaces/skill') {
        const body = JSON.parse((await readBody(req, 80 * 1024)) || '{}')
        const out = skillOf(body.email, body)
        const status = out.error === 'not_invited' ? 403 : out.error === 'not_found' ? 404 : out.error === 'no_workspace' ? 409 : out.error ? 400 : 200
        return sendJson(res, status, out)
      }
      if (req.method === 'POST' && url.pathname === '/workspaces/plugin') {
        const body = JSON.parse((await readBody(req)) || '{}')
        const out = pluginOf(body.email, body)
        const status = out.error === 'not_invited' ? 403 : out.error === 'not_found' ? 404 : out.error === 'no_workspace' ? 409 : out.error ? 400 : 200
        return sendJson(res, status, out)
      }
      if (req.method === 'POST' && url.pathname === '/specialists/list') {
        const body = JSON.parse((await readBody(req)) || '{}')
        const out = specialistsOf(body.email)
        return sendJson(res, out.error ? (out.error === 'not_invited' ? 403 : 400) : 200, out)
      }
      if (req.method === 'POST' && url.pathname === '/specialists') {
        const body = JSON.parse((await readBody(req, 32 * 1024)) || '{}')
        const out = saveSpecialistOf(body.email, body)
        const status = out.error === 'not_invited' ? 403 : out.error === 'not_found' ? 404 : out.error === 'no_workspace' ? 409 : out.error ? 400 : 200
        return sendJson(res, status, out)
      }
      if (req.method === 'POST' && url.pathname === '/workspaces/icon') {
        const body = JSON.parse((await readBody(req)) || '{}')
        const out = iconOf(body.email, body.id)
        if (out.error) return sendJson(res, out.error === 'not_invited' ? 403 : out.error === 'bad_request' ? 400 : 404, { error: out.error })
        res.writeHead(200, { 'content-type': out.type, 'content-length': out.body.length, 'cache-control': 'no-store' })
        return res.end(out.body)
      }
      if (req.method === 'POST' && url.pathname === '/whois') {
        // The person's id for the gate's catalog page. Never starts a
        // container and never registers anyone.
        const body = JSON.parse((await readBody(req)) || '{}')
        const out = whois(body.email)
        return sendJson(res, out.error ? (out.error === 'not_invited' ? 403 : 400) : 200, out)
      }
      if (req.method === 'GET' && url.pathname === '/usage') {
        return sendJson(res, 200, { usage: usage(Number(url.searchParams.get('days') ?? 30)) })
      }
      const m = url.pathname.match(/^\/users\/([^/]+)\/(browser-secret|activity|stop)$/)
      if (m && USER_ID_RE.test(m[1]) && registry.emailFor(m[1])) {
        const [, id, action] = m
        if (req.method === 'GET' && action === 'browser-secret') {
          const s = await state(id)
          const secret = s.state === 'ready' ? secretOf(id) : undefined
          return secret ? sendJson(res, 200, { secret }) : sendJson(res, 409, { error: 'workspace_starting' })
        }
        if (req.method === 'POST' && action === 'activity') {
          activity.set(id, Date.now())
          return sendJson(res, 204)
        }
        if (req.method === 'POST' && action === 'stop') {
          await stop(id, 'admin')
          return sendJson(res, 202, { id, state: 'stopped' })
        }
      }
      return sendJson(res, 404, { error: 'not_found' })
    } catch (err) {
      log(`userd: ${req.method} ${url.pathname} failed: ${err.message}`)
      return sendJson(res, 500, { error: 'internal' })
    }
  })

  return { server, ensure, stop, reap, state, usage, registry, containerConfig, activity, conversationsOf, workspacesOf, specialistsOf, whois, runningUsers }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let cfg
  try { cfg = config() } catch (err) { console.error(err.message); process.exit(1) }
  const userd = createUserd(cfg)
  // Every 30 s: stop idle containers and rejoin the gate and proxy to every
  // running person's network (a deploy recreates them without those links).
  // Runs at start too, which adopts containers from before a userd restart.
  const reap = () => userd.reap().catch((err) => console.log(`userd: reap failed: ${err.message}`))
  setTimeout(reap, 2000).unref()
  setInterval(reap, 30000).unref()
  userd.server.listen(cfg.port, () => {
    console.log(`userd: listening on :${cfg.port}, stack ${cfg.stack}, image ${cfg.image}${cfg.imageDev ? ` (coding: ${cfg.imageDev})` : ''}, max ${cfg.maxRunning} running, idle ${cfg.idleMs / 60000} min, users in ${cfg.usersDir}`)
  })
}
