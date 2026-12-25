// Coding bundles for coding workspaces (docs/dsh_specs/dsh-coding-workspace.md,
// slices CW1 and CW4).
//
// DSH has one config tree per container, not per workspace, so the coding rows
// (LSP servers, worktrees and change requests, persistent terminals, GitHub
// App connector) are rendered into one patch when at least one of the person's
// workspaces has `kind: coding`. A person without one (AC-6) gets no file and
// the entrypoint passes no `--patch`.
//
// The patch is plain YAML (no `!!js` tags): DSH's restricted parser rejects
// tags and the terminal bundle's Windows shell list is the only default we
// drop. Language servers are listed only when their binary exists: a single
// missing command makes `dsh-lsp-stdio` refuse to load every server.
import { accessSync, constants, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { guardRow } from './coding-guard.mjs'
import { hostDirFor, readManifest, readRegistry } from './workspaces.mjs'

export const CODING_PATCH_NAME = 'agent-os-coding.patch.yml'
/** Last launcher layer: the platform's GitHub App Client ID for the github-app row, however that row was added. */
export const GITHUB_PATCH_NAME = 'agent-os-github.patch.yml'
/** Documented placeholder until the operator sets a real public Client ID. */
export const GITHUB_APP_CLIENT_ID_PLACEHOLDER = 'GITHUB_APP_CLIENT_ID'
export const GITHUB_APP_PACKAGE = '@jolearningusa/dsh-github-app'
export const GITHUB_CONNECTION_ID = 'agent-os'
export const GITHUB_ACCOUNT_KEY = `${GITHUB_APP_PACKAGE}#${GITHUB_CONNECTION_ID}`
export const GH_COMMAND = '/usr/local/bin/gh'

const CLIENT_ID_RE = /^[A-Za-z0-9._-]{1,80}$/
const SECRET_VALUE = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bghs_[A-Za-z0-9_]+\b|\bghu_[A-Za-z0-9_]+\b|\bghp_[A-Za-z0-9_]+\b|\bghr_[A-Za-z0-9_]+\b/

/**
 * Public GitHub App Client ID for the rendered connection. Empty, the
 * documented placeholder, or a value that looks like a secret falls back to
 * the placeholder. The Client ID is public; this never writes a token.
 */
export function resolveGithubClientId(raw) {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (value === '' || value === GITHUB_APP_CLIENT_ID_PLACEHOLDER) return GITHUB_APP_CLIENT_ID_PLACEHOLDER
  if (SECRET_VALUE.test(value) || !CLIENT_ID_RE.test(value)) return GITHUB_APP_CLIENT_ID_PLACEHOLDER
  return value
}

/** The user-mode GitHub App connector row for Agent OS. */
export function githubAppRow(clientId = GITHUB_APP_CLIENT_ID_PLACEHOLDER) {
  return {
    id: 'github-app',
    name: GITHUB_APP_PACKAGE,
    config: {
      connections: [{
        id: GITHUB_CONNECTION_ID,
        host: 'github.com',
        mode: 'user',
        owners: ['*'],
        clientId: resolveGithubClientId(clientId),
      }],
    },
  }
}

/** Language servers we know how to start, keyed by the manifest toolchain. */
export const LSP_SERVERS = {
  node: {
    command: 'typescript-language-server',
    args: ['--stdio'],
    extensionToLanguage: { '.ts': 'typescript', '.tsx': 'typescriptreact', '.js': 'javascript', '.jsx': 'javascriptreact' },
  },
  python: {
    command: 'pyright-langserver',
    args: ['--stdio'],
    extensionToLanguage: { '.py': 'python', '.pyi': 'python' },
  },
  rust: {
    command: 'rust-analyzer',
    extensionToLanguage: { '.rs': 'rust' },
  },
  cpp: {
    command: 'clangd',
    extensionToLanguage: { '.c': 'c', '.h': 'c', '.cc': 'cpp', '.cpp': 'cpp', '.cxx': 'cpp', '.hpp': 'cpp', '.hh': 'cpp' },
  },
}

/** Persistent terminals (the terminal bundle's own rows, without `!!js`). */
export const TERMINAL_ROWS = [
  {
    id: 'optional-persistent-terminals',
    name: 'cordis:group',
    group: true,
    isolate: { terminals: true },
    config: [
      { id: 'optional-terminal-registry', name: '@deepseek-ai/dsh-terminal' },
      // No config: the panel's preferredShells default ([]) picks the
      // platform's default shell, and a `!!js` expression cannot be written here.
      { id: 'optional-terminal-panel', name: '@deepseek-ai/dsh-terminal-panel' },
      { id: 'optional-tool-terminal', name: '@deepseek-ai/dsh-tool-terminal' },
    ],
  },
]

/** The forge bundle's rows: worktrees, the change-request panel, GitHub/GitLab. */
export const FORGE_ROWS = [
  { id: 'worktree', name: '@deepseek-ai/dsh-experimental-worktree' },
  { id: 'tool-worktree', name: '@deepseek-ai/dsh-experimental-tool-worktree' },
  { id: 'forge', name: '@deepseek-ai/dsh-experimental-forge' },
  {
    id: 'forge-github',
    name: '@deepseek-ai/dsh-experimental-forge-github',
    config: { hosts: ['github.com'], ghCommand: GH_COMMAND },
  },
  { id: 'forge-gitlab', name: '@deepseek-ai/dsh-forge-gitlab' },
  { id: 'forge-session', name: '@deepseek-ai/dsh-experimental-forge-session' },
  { id: 'forge-panel', name: '@deepseek-ai/dsh-experimental-client-ui-forge' },
]

/** Toolchains a coding workspace wants LSP servers for: `toolchains` plus `lsp` when it is a list. */
function wantedToolchains(manifest) {
  const want = new Set(manifest.toolchains ?? [])
  if (Array.isArray(manifest.lsp)) {
    for (const item of manifest.lsp) want.add(item)
  }
  return want
}

/**
 * True when `command` is an executable found on PATH (or an absolute path).
 * On Windows, where PATH entries are mostly `.exe`/`.cmd` shims, those
 * extensions are tried besides the bare name so tests can run there too; the
 * container is Linux, where the bare name is the only form.
 */
export function commandExists(command) {
  if (!command || command.includes('/') || command.includes('\\')) {
    try { accessSync(command, constants.X_OK); return true } catch { return false }
  }
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : ['']
  for (const dir of String(process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    for (const ext of exts) {
      try { accessSync(join(dir, command + ext), constants.X_OK); return true } catch { /* next */ }
    }
  }
  return false
}

function codingWorkspaces({ home, workspaceRoot }) {
  const registry = readRegistry(home)
  const ids = registry.global?.workspaceIds ?? Object.keys(registry.tables?.workspaces ?? {})
  const out = []
  for (const id of ids) {
    const rec = registry.tables?.workspaces?.[id]
    if (!rec || typeof rec.path !== 'string') continue
    const host = hostDirFor(workspaceRoot, rec.path)
    if (!host || !existsSync(host)) continue
    const read = readManifest(host)
    if (read.error || read.manifest?.kind !== 'coding') continue
    out.push({ id, path: rec.path, manifest: read.manifest })
  }
  return out
}

/**
 * The patch rows for a person's coding workspaces, or [] when they have none.
 *
 * @param {object} opts
 * @param {string} opts.home person's DSH home
 * @param {string} opts.workspaceRoot person's /workspace root
 * @param {(command: string) => boolean} [opts.hasCommand] how the image is probed
 * @param {string} [opts.clientId] public GitHub App Client ID, or the placeholder
 * @param {string} [opts.guardPlugin] catalog guard bundle name, empty until it exists
 * @param {boolean} [opts.github] false when an admin has not allowed this person
 *   to connect GitHub (CW4a): no GitHub App connection row is rendered
 */
export function renderCodingPatch({ home, workspaceRoot, hasCommand = commandExists, clientId, guardPlugin, github = true } = {}) {
  const workspaces = codingWorkspaces({ home, workspaceRoot })
  if (workspaces.length === 0) return []

  // Only servers whose binary is present, and only for toolchains a coding
  // workspace wants. A person can have several coding workspaces.
  const wanted = new Set()
  for (const ws of workspaces) {
    for (const toolchain of wantedToolchains(ws.manifest)) wanted.add(toolchain)
  }
  const servers = {}
  for (const toolchain of Object.keys(LSP_SERVERS)) {
    if (!wanted.has(toolchain)) continue
    const server = LSP_SERVERS[toolchain]
    if (!hasCommand(server.command)) continue
    servers[toolchain] = server
  }

  const insert = []
  if (Object.keys(servers).length > 0) {
    insert.push({ id: 'lsp', name: '@deepseek-ai/dsh-lsp' })
    insert.push({ id: 'lsp-stdio', name: '@deepseek-ai/dsh-lsp-stdio', config: { servers } })
    insert.push({ id: 'tool-lsp', name: '@deepseek-ai/dsh-tool-lsp' })
  }
  // CW3: load the guard bundle only when the catalog actually provides one.
  // The permission table and its decision function are in coding-guard.mjs;
  // inserting a package that does not exist would make DSH fail to start.
  if (guardPlugin) insert.push(guardRow(guardPlugin))
  if (github) insert.push(githubAppRow(clientId))
  insert.push(...structuredClone(FORGE_ROWS))
  insert.push(...structuredClone(TERMINAL_ROWS))
  return [{ insert }]
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Plain YAML scalar; quotes anything a parser could read as structure. */
function scalar(value) {
  const text = String(value)
  if (text === '' || /[:#{}[\],&*?|<>=!%@`'"\\]/.test(text) || /^\s|\s$/.test(text)) {
    return JSON.stringify(text)
  }
  return text
}

/** Map a JS value to YAML lines. Arrays of mappings use `- key: value` on one line. */
function emit(value, indent) {
  const pad = ' '.repeat(indent)
  const lines = []
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue
    lines.push(...emitKey(pad, key, item, indent))
  }
  return lines
}

function emitKey(pad, key, item, indent) {
  const head = `${pad}${key}:`
  if (Array.isArray(item)) {
    if (item.length === 0) return [`${head} []`]
    return [head, ...emitList(item, indent + 2)]
  }
  if (isPlainObject(item)) {
    if (Object.keys(item).length === 0) return [`${head} {}`]
    return [head, ...emit(item, indent + 2)]
  }
  return [`${head} ${scalar(item)}`]
}

function emitList(list, indent) {
  const pad = ' '.repeat(indent)
  const lines = []
  for (const item of list) {
    if (Array.isArray(item)) {
      lines.push(`${pad}-`, ...emitList(item, indent + 2))
    } else if (isPlainObject(item) && Object.keys(item).length > 0) {
      const nested = emit(item, indent + 2)
      lines.push(`${pad}- ${nested[0].trimStart()}`, ...nested.slice(1))
    } else if (isPlainObject(item)) {
      lines.push(`${pad}- {}`)
    } else {
      lines.push(`${pad}- ${scalar(item)}`)
    }
  }
  return lines
}

/** Serialize patch rows to YAML. No tags; flow style only for empty lists/maps. */
export function dumpCodingPatch(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return ''
  return `${emitList(rows, 0).join('\n')}\n`
}

/**
 * Write or remove `<home>/agent-os-coding.patch.yml`. Returns the path when
 * the file exists afterwards, or '' when it was removed (no coding workspaces).
 */
export function writeCodingPatch({ home, workspaceRoot, hasCommand, clientId, guardPlugin, github } = {}) {
  const file = join(home, CODING_PATCH_NAME)
  const rows = renderCodingPatch({ home, workspaceRoot, hasCommand, clientId, guardPlugin, github })
  if (rows.length === 0) {
    if (existsSync(file)) rmSync(file, { force: true })
    return ''
  }
  const text = dumpCodingPatch(rows)
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, text, { mode: 0o600 })
  renameSync(tmp, file)
  return file
}

/**
 * The GitHub layer (CW4a). The github-app row can come from the coding patch,
 * from the bundle's own patch when the plugin was installed from Discover, or
 * from the catalog; each of those carries the placeholder Client ID except
 * the coding patch. This layer is passed last, so its override reaches the
 * row whichever layer inserted it. It never inserts the plugin itself.
 *  - allowed with a real Client ID: replace the row's config with ours
 *  - not allowed by the admin: turn the row off
 *  - otherwise: no layer
 */
export function renderGithubPatch({ clientId, allowed = true } = {}) {
  if (!allowed) return [{ id: 'github-app', name: GITHUB_APP_PACKAGE, disabled: true }]
  const id = resolveGithubClientId(clientId)
  if (id === GITHUB_APP_CLIENT_ID_PLACEHOLDER) return []
  const { config } = githubAppRow(id)
  return [{ id: 'github-app', name: GITHUB_APP_PACKAGE, config }]
}

/** Write or remove `<home>/agent-os-github.patch.yml`; returns the path, or '' when removed. */
export function writeGithubPatch({ home, clientId, allowed } = {}) {
  const file = join(home, GITHUB_PATCH_NAME)
  const rows = renderGithubPatch({ clientId, allowed })
  if (rows.length === 0) {
    if (existsSync(file)) rmSync(file, { force: true })
    return ''
  }
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, dumpCodingPatch(rows), { mode: 0o600 })
  renameSync(tmp, file)
  return file
}
