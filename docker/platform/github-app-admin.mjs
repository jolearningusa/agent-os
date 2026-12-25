// The platform's own GitHub App, created and checked from /m/admin/github.
// Spec: docs/dsh_specs/dsh-coding-workspace.md, "Owner setup from the web app
// (CW4a)" and "Who may connect GitHub".
//
// Runs inside userd. The gate authenticates the admin and passes their email;
// this module never trusts the browser for anything but the GitHub `code`,
// `installation_id` and our own single-use `state`.
//
// Files in <dir> (userd's users dir + /github-app), owned by userd, mode 0600:
//   app.json     org, App id, slug, Client ID, device flow, installations,
//                who may connect. Public facts, but only userd reads it.
//   secret.json  pem, client_secret, webhook_secret from GitHub. Used only to
//                sign App JWTs here. Never returned, logged or rendered.
import { createSign, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const GITHUB = 'https://github.com'
export const GITHUB_API = 'https://api.github.com'
export const STATE_TTL_MS = 10 * 60 * 1000
const ORG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,99}$/
const CODE_RE = /^[A-Za-z0-9_-]{8,200}$/
const STATE_RE = /^[A-Za-z0-9_-]{43}$/
const CLIENT_ID_RE = /^[A-Za-z0-9._-]{1,80}$/
const EMAIL_RE = /^[^\s@,]+@[^\s@,]+$/

/** Permissions from the spec. Members: read lets a later org-member check see private membership. */
export const APP_PERMISSIONS = Object.freeze({
  contents: 'write',
  pull_requests: 'write',
  metadata: 'read',
  checks: 'read',
  actions: 'read',
  statuses: 'read',
  members: 'read',
})

/** The manifest GitHub registers the App from. URLs are the platform's own address. */
export function buildManifest({ name, publicUrl }) {
  const base = publicUrl.replace(/\/+$/, '')
  return {
    name,
    url: base,
    description: 'Agent OS coding workspaces: clone, push and open PRs as the person who connected.',
    public: false,
    redirect_url: `${base}/m/admin/github/created`,
    setup_url: `${base}/m/admin/github/installed`,
    setup_on_update: true,
    request_oauth_on_install: false,
    hook_attributes: { url: `${base}/m/admin/github/webhook`, active: false },
    default_events: [],
    default_permissions: { ...APP_PERMISSIONS },
  }
}

/** A JWT GitHub accepts as the App itself: RS256, issued a minute ago, 9 minutes long. */
export function appJwt({ appId, pem, now = Date.now() }) {
  const iat = Math.floor(now / 1000) - 60
  const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')
  const body = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({ iat, exp: iat + 600, iss: String(appId) })}`
  const sig = createSign('RSA-SHA256').update(body).sign(pem).toString('base64url')
  return `${body}.${sig}`
}

const normEmail = (value) => String(value ?? '').trim().toLowerCase()

function readJson(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

function writeJson(dir, name, value) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, name)
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, file)
}

/** The access rule in app.json, cleaned. Missing means everyone. */
export function accessOf(app) {
  const raw = app?.access
  if (raw?.mode !== 'listed') return { mode: 'everyone', emails: [] }
  const emails = [...new Set((Array.isArray(raw.emails) ? raw.emails : []).map(normEmail).filter((e) => EMAIL_RE.test(e)))].sort()
  return { mode: 'listed', emails }
}

/**
 * @param {object} opts
 * @param {string} opts.dir           where app.json and secret.json live
 * @param {string} opts.publicUrl     the platform's address (DSH_PUBLIC_URL)
 * @param {string} [opts.stack]       agent-os or agent-os-staging, for the default name
 * @param {string} [opts.envClientId] GITHUB_APP_CLIENT_ID, used only when no App is stored
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {() => number} [opts.now]
 * @param {(line: string) => void} [opts.log] content-free log lines only
 */
export function githubAppAdmin({ dir, publicUrl = '', stack = 'agent-os', envClientId = '', fetchImpl = fetch, now = Date.now, log = () => {} }) {
  const states = new Map() // state -> { kind, actor, until }
  const appFile = join(dir, 'app.json')
  const secretFile = join(dir, 'secret.json')
  const load = () => readJson(appFile)
  const save = (app) => writeJson(dir, 'app.json', app)
  const secret = () => readJson(secretFile)

  const defaultName = stack === 'agent-os' ? 'Agent OS' : `Agent OS ${stack.replace(/^agent-os-/, '')}`

  function newState(kind, actor) {
    for (const [key, value] of states) if (value.until < now()) states.delete(key)
    const state = randomBytes(32).toString('base64url')
    states.set(state, { kind, actor: normEmail(actor), until: now() + STATE_TTL_MS })
    return state
  }

  /** Single use: a state is gone after the first check, right or wrong. */
  function takeState(state, kind, actor) {
    if (typeof state !== 'string' || !STATE_RE.test(state)) return false
    const hit = states.get(state)
    states.delete(state)
    return Boolean(hit && hit.kind === kind && hit.actor === normEmail(actor) && hit.until >= now())
  }

  async function github(method, url, { token, jwt, form, json } = {}) {
    const headers = { accept: 'application/vnd.github+json', 'user-agent': 'agent-os-userd', 'x-github-api-version': '2022-11-28' }
    if (token) headers.authorization = `token ${token}`
    if (jwt) headers.authorization = `Bearer ${jwt}`
    let body
    if (form) { headers['content-type'] = 'application/x-www-form-urlencoded'; headers.accept = 'application/json'; body = new URLSearchParams(form).toString() }
    if (json) { headers['content-type'] = 'application/json'; body = JSON.stringify(json) }
    const res = await fetchImpl(url, { method, headers, body, signal: AbortSignal.timeout(15000) })
    let data = {}
    try { data = await res.json() } catch { /* empty or not JSON */ }
    return { status: res.status, data }
  }

  const jwtNow = () => {
    const app = load()
    const keys = secret()
    if (!app?.app_id || typeof keys?.pem !== 'string') return null
    return appJwt({ appId: app.app_id, pem: keys.pem, now: now() })
  }

  /** Repositories one installation can reach, read with a short-lived installation token. */
  async function installationFacts(jwt, id) {
    const got = await github('GET', `${GITHUB_API}/app/installations/${id}`, { jwt })
    if (got.status !== 200) return { error: got.status === 404 ? 'not_this_app' : 'github_error', status: got.status }
    const account = typeof got.data.account?.login === 'string' ? got.data.account.login : null
    const selection = got.data.repository_selection === 'all' ? 'all' : 'selected'
    const suspended = Boolean(got.data.suspended_at)
    const tok = await github('POST', `${GITHUB_API}/app/installations/${id}/access_tokens`, { jwt, json: {} })
    const repos = []
    if (tok.status === 201 && typeof tok.data.token === 'string') {
      for (let page = 1; page <= 10; page += 1) {
        const list = await github('GET', `${GITHUB_API}/installation/repositories?per_page=100&page=${page}`, { token: tok.data.token })
        if (list.status !== 200) break
        const names = (list.data.repositories ?? []).map((r) => r.full_name).filter((n) => typeof n === 'string')
        repos.push(...names)
        if (names.length < 100) break
      }
    }
    return { id, account, selection, suspended, repos: repos.sort(), checked_at: new Date(now()).toISOString() }
  }

  /** What the page shows. Never a secret. */
  function status() {
    const app = load()
    const base = {
      stack,
      public_url: publicUrl,
      default_name: defaultName,
      env_client_id: Boolean(envClientId),
      access: accessOf(app),
    }
    if (!app?.app_id) return { ...base, configured: false }
    const installations = Array.isArray(app.installations) ? app.installations : []
    return {
      ...base,
      configured: true,
      app: {
        org: app.org, app_id: app.app_id, slug: app.slug, client_id: app.client_id,
        html_url: app.html_url, created_at: app.created_at,
        settings_url: `${GITHUB}/organizations/${app.org}/settings/apps/${app.slug}`,
        advanced_url: `${GITHUB}/organizations/${app.org}/settings/apps/${app.slug}/advanced`,
      },
      device_flow: app.device_flow === true,
      installations,
      ready: app.device_flow === true && installations.some((i) => !i.suspended),
      has_key: typeof secret()?.pem === 'string',
    }
  }

  /** Step 1: a state and the manifest the browser posts to GitHub. */
  function startCreate({ actor, org, name }) {
    if (!publicUrl || !/^https:\/\//.test(publicUrl)) return { error: 'no_public_url' }
    if (load()?.app_id) return { error: 'already_configured' }
    org = String(org ?? '').trim()
    name = String(name ?? '').trim() || defaultName
    if (!ORG_RE.test(org)) return { error: 'bad_org' }
    if (name.length > 34 || /[\x00-\x1f\x7f]/.test(name)) return { error: 'bad_name' }
    const state = newState('create', actor)
    log(`userd: github-app create started for org ${org}`)
    return {
      action: `${GITHUB}/organizations/${encodeURIComponent(org)}/settings/apps/new?state=${state}`,
      manifest: JSON.stringify(buildManifest({ name, publicUrl })),
    }
  }

  /** Step 1 callback: exchange GitHub's one-hour code for the App's id and keys. */
  async function finishCreate({ actor, state, code }) {
    if (!takeState(state, 'create', actor)) return { error: 'bad_state' }
    if (typeof code !== 'string' || !CODE_RE.test(code)) return { error: 'bad_code' }
    if (load()?.app_id) return { error: 'already_configured' }
    const got = await github('POST', `${GITHUB_API}/app-manifests/${code}/conversions`)
    if (got.status !== 201) {
      log(`userd: github-app conversion failed with ${got.status}`)
      return { error: 'conversion_failed', status: got.status }
    }
    const d = got.data
    if (!Number.isSafeInteger(d.id) || !SLUG_RE.test(String(d.slug ?? '')) || !CLIENT_ID_RE.test(String(d.client_id ?? '')) || typeof d.pem !== 'string') {
      log('userd: github-app conversion answer was incomplete')
      return { error: 'conversion_failed', status: got.status }
    }
    writeJson(dir, 'secret.json', { pem: d.pem, client_secret: d.client_secret ?? null, webhook_secret: d.webhook_secret ?? null })
    save({
      org: typeof d.owner?.login === 'string' ? d.owner.login : null,
      app_id: d.id,
      slug: d.slug,
      client_id: d.client_id,
      html_url: typeof d.html_url === 'string' ? d.html_url : `${GITHUB}/apps/${d.slug}`,
      created_at: new Date(now()).toISOString(),
      device_flow: false,
      installations: [],
      access: { mode: 'everyone', emails: [] },
    })
    log(`userd: github-app ${d.slug} (${d.id}) created`)
    return status()
  }

  /** Step 2: ask GitHub for a device code. A code means device flow is on; it is dropped at once. */
  async function checkDeviceFlow() {
    const app = load()
    if (!app?.client_id) return { error: 'not_configured' }
    const got = await github('POST', `${GITHUB}/login/device/code`, { form: { client_id: app.client_id } })
    let on
    if (got.status === 200 && typeof got.data.device_code === 'string') on = true
    else if (got.data?.error === 'device_flow_disabled') on = false
    else {
      log(`userd: github-app device flow check failed with ${got.status}`)
      return { error: 'github_error', status: got.status }
    }
    save({ ...load(), device_flow: on })
    log(`userd: github-app device flow ${on ? 'on' : 'off'}`)
    return status()
  }

  /** Step 3: where the owner installs the App; GitHub returns to setup_url with our state. */
  function startInstall({ actor }) {
    const app = load()
    if (!app?.slug) return { error: 'not_configured' }
    return { url: `${GITHUB}/apps/${app.slug}/installations/new?state=${newState('install', actor)}` }
  }

  /** Step 3 callback: keep the installation only if GitHub says it is ours. */
  async function finishInstall({ actor, state, installationId }) {
    if (!takeState(state, 'install', actor)) return { error: 'bad_state' }
    const id = Number(installationId)
    if (!Number.isSafeInteger(id) || id <= 0) return { error: 'bad_installation' }
    const jwt = jwtNow()
    if (!jwt) return { error: 'not_configured' }
    const facts = await installationFacts(jwt, id)
    if (facts.error) {
      log(`userd: github-app installation ${id} refused (${facts.status})`)
      return facts
    }
    const app = load()
    const others = (app.installations ?? []).filter((i) => i.id !== id)
    save({ ...app, installations: [...others, facts].sort((a, b) => a.id - b.id) })
    log(`userd: github-app installation ${id} recorded (${facts.repos.length} repos)`)
    return status()
  }

  /** Re-read every installation of the App from GitHub (repositories added, removed or suspended there). */
  async function refresh() {
    const jwt = jwtNow()
    if (!jwt) return { error: 'not_configured' }
    const got = await github('GET', `${GITHUB_API}/app/installations?per_page=100`, { jwt })
    if (got.status !== 200 || !Array.isArray(got.data)) return { error: 'github_error', status: got.status }
    const installations = []
    for (const inst of got.data) {
      if (!Number.isSafeInteger(inst?.id)) continue
      const facts = await installationFacts(jwt, inst.id)
      if (!facts.error) installations.push(facts)
    }
    save({ ...load(), installations })
    log(`userd: github-app refreshed (${installations.length} installations)`)
    return status()
  }

  /** Who may connect: everyone, or only the listed emails. */
  function setAccess({ mode, emails }) {
    const app = load()
    if (!app?.app_id) return { error: 'not_configured' }
    if (mode !== 'everyone' && mode !== 'listed') return { error: 'bad_mode' }
    const list = Array.isArray(emails) ? emails : []
    if (list.length > 1000) return { error: 'too_many' }
    const access = accessOf({ access: { mode, emails: list } })
    save({ ...app, access })
    log(`userd: github-app access ${access.mode} (${access.emails.length} people)`)
    return status()
  }

  /** Delete both local files. The App itself stays on GitHub until the owner deletes it there. */
  function forget() {
    const app = load()
    rmSync(secretFile, { force: true })
    rmSync(appFile, { force: true })
    states.clear()
    if (app?.slug) log(`userd: github-app ${app.slug} forgotten`)
    return status()
  }

  /**
   * The Client ID to render for this person, or null for no GitHub connection.
   * A stored App counts only once device flow is on and it is installed; before
   * that, GITHUB_APP_CLIENT_ID (an App made by hand) is used if set.
   */
  function clientIdFor(email) {
    const app = load()
    if (app?.app_id) {
      const access = accessOf(app)
      if (access.mode === 'listed' && !access.emails.includes(normEmail(email))) return { allowed: false, clientId: null }
      const s = status()
      if (s.ready) return { allowed: true, clientId: app.client_id }
    }
    return { allowed: true, clientId: envClientId || null }
  }

  return { status, startCreate, finishCreate, checkDeviceFlow, startInstall, finishInstall, refresh, setAccess, forget, clientIdFor, defaultName }
}

export const githubAppDir = (usersDir) => join(usersDir, 'github-app')
export const hasStoredApp = (usersDir) => existsSync(join(githubAppDir(usersDir), 'app.json'))
