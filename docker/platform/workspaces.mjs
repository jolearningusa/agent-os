// Workspace folders, manifests and DSH registry rows (slices W1 and W2).
// Spec: docs/dsh_specs/dsh-workspaces-specialists.md
//
// A workspace is a folder under the person's /workspace plus a row in
// storages/workspace.json. The optional manifest is
// <ws>/.agent-os/workspace.yaml. Node services have no YAML library, so this
// file parses the restricted subset the schema allows.
import { randomUUID } from 'node:crypto'
import {
  cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join, normalize, relative, sep } from 'node:path'
import { CODING_DEFAULT_SPECIALIST, CODING_SPECIALIST_NAMES, codingSpecialists } from './coding-presets.mjs'

export const ICON_MAX_BYTES = 256 * 1024
export const TITLE_MAX = 80
const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/
export const SKILL_NAME = SLUG_RE
export const SKILL_MAX_BYTES = 64 * 1024
const PLUGIN_MARK = '.from-plugin'
const COLOR_RE = /^#[0-9A-Fa-f]{6}$/
const CATALOG_ICON = /^catalog:([a-z0-9]+(-[a-z0-9]+)*)$/
const WORKSPACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ALLOWED_TOP = new Set([
  'version', 'title', 'icon', 'color', 'model', 'inherit',
  'skills', 'plugins', 'harness_plugins', 'mcp', 'specialists',
  'kind', 'repos', 'toolchains', 'lsp',
])
const ICON_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.svg']
// Coding workspaces (docs/dsh_specs/dsh-coding-workspace.md, CW1).
export const WORKSPACE_KINDS = ['general', 'coding']
export const TOOLCHAINS = ['node', 'python', 'rust', 'cpp']
const REPO_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/
const BRANCH_NAME = /^[A-Za-z0-9._/-]{1,100}$/
const REPO_URL_BAD = /[\s'"]/

const fail = (path, message) => ({ ok: false, path, message })

/** True when `candidate` is `root` or a path inside it, after realpath. */
export function inside(root, candidate) {
  try {
    const base = realpathSync(root)
    const resolved = realpathSync(candidate)
    return resolved === base || resolved.startsWith(base.endsWith(sep) ? base : `${base}${sep}`)
  } catch {
    return false
  }
}

function insideOrMissing(root, candidate) {
  const resolvedRoot = existsSync(root) ? realpathSync(root) : normalize(root)
  let resolved
  try { resolved = realpathSync(candidate) } catch {
    resolved = normalize(candidate)
    const parent = dirname(resolved)
    if (existsSync(parent)) resolved = join(realpathSync(parent), basename(resolved))
  }
  return resolved === resolvedRoot || resolved.startsWith(resolvedRoot.endsWith(sep) ? resolvedRoot : `${resolvedRoot}${sep}`)
}

/** Restricted YAML: comments, maps, lists, scalars, `|` blocks. Rejects tags such as !!js. */
export function parseManifestYaml(text) {
  if (typeof text !== 'string') return fail('', 'manifest is not text')
  if (text.includes('\0')) return fail('', 'manifest contains a NUL byte')
  if (/!!/.test(text) || /(^|\s)!/.test(text.replace(/'[^']*'|"[^"]*"/g, ''))) {
    return fail('', 'manifest uses a YAML tag')
  }
  const rawLines = text.split(/\r?\n/)
  const lines = []
  for (const [i, raw] of rawLines.entries()) {
    if (/^\s*#/.test(raw) || raw.trim() === '') continue
    if (/\t/.test(raw)) return fail(`line ${i + 1}`, 'tabs are not allowed')
    const indent = raw.match(/^ */)[0].length
    if (indent % 2 !== 0) return fail(`line ${i + 1}`, 'indent must be a multiple of 2')
    lines.push({ n: i + 1, indent, text: raw.trim() })
  }
  if (lines.length === 0) return { ok: true, value: {} }
  try {
    const { value, next } = parseBlock(lines, 0, lines[0].indent, rawLines)
    if (next !== lines.length) return fail(`line ${lines[next].n}`, 'unexpected indent')
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return fail('', 'manifest must be a mapping')
    }
    return { ok: true, value }
  } catch (err) {
    return fail(err.path ?? '', err.message)
  }
}

/** Read a `|` literal block that starts after `keyLine` (1-based). */
function parseLiteralBlock(rawLines, keyLine, keyIndent) {
  const collected = []
  let i = keyLine
  let minIndent = Infinity
  while (i < rawLines.length) {
    const raw = rawLines[i]
    if (raw.trim() === '') {
      collected.push('')
      i += 1
      continue
    }
    if (/\t/.test(raw)) {
      const err = new Error('tabs are not allowed')
      err.path = `line ${i + 1}`
      throw err
    }
    const indent = raw.match(/^ */)[0].length
    if (indent <= keyIndent) break
    minIndent = Math.min(minIndent, indent)
    collected.push(raw)
    i += 1
  }
  while (collected.length && collected[collected.length - 1] === '') collected.pop()
  const strip = minIndent === Infinity ? 0 : minIndent
  const value = collected.map((line) => (line === '' ? '' : line.slice(strip))).join('\n')
  return { value, nextLine: i + 1 }
}

function skipConsumed(lines, start, nextLine) {
  let i = start
  while (i < lines.length && lines[i].n < nextLine) i += 1
  return i
}

function parseBlock(lines, start, indent, rawLines) {
  if (start >= lines.length) return { value: {}, next: start }
  if (lines[start].text.startsWith('- ')) return parseList(lines, start, indent, rawLines)
  return parseMap(lines, start, indent, rawLines)
}

function parseMap(lines, start, indent, rawLines) {
  const value = {}
  let i = start
  while (i < lines.length) {
    const line = lines[i]
    if (line.indent < indent) break
    if (line.indent > indent) {
      const err = new Error('unexpected indent')
      err.path = `line ${line.n}`
      throw err
    }
    if (line.text.startsWith('- ')) {
      const err = new Error('expected a mapping key')
      err.path = `line ${line.n}`
      throw err
    }
    const colon = splitKey(line.text)
    if (!colon) {
      const err = new Error('expected key: value')
      err.path = `line ${line.n}`
      throw err
    }
    const { key, rest } = colon
    if (Object.hasOwn(value, key)) {
      const err = new Error(`duplicate key ${key}`)
      err.path = key
      throw err
    }
    if (rest === '|') {
      const block = parseLiteralBlock(rawLines, line.n, line.indent)
      value[key] = block.value
      i = skipConsumed(lines, i + 1, block.nextLine)
      continue
    }
    if (rest === '') {
      const next = lines[i + 1]
      if (next && next.indent > indent) {
        const nested = parseBlock(lines, i + 1, next.indent, rawLines)
        value[key] = nested.value
        i = nested.next
        continue
      }
      value[key] = null
      i += 1
      continue
    }
    value[key] = parseScalar(rest, line.n)
    i += 1
  }
  return { value, next: i }
}

function parseList(lines, start, indent, rawLines) {
  const value = []
  let i = start
  while (i < lines.length) {
    const line = lines[i]
    if (line.indent < indent) break
    if (line.indent > indent) {
      const err = new Error('unexpected indent')
      err.path = `line ${line.n}`
      throw err
    }
    if (!line.text.startsWith('- ')) {
      const err = new Error('expected a list item')
      err.path = `line ${line.n}`
      throw err
    }
    const rest = line.text.slice(2).trim()
    if (rest === '') {
      const next = lines[i + 1]
      if (next && next.indent > indent) {
        const nested = parseBlock(lines, i + 1, next.indent, rawLines)
        value.push(nested.value)
        i = nested.next
        continue
      }
      value.push(null)
      i += 1
      continue
    }
    const asKey = splitKey(rest)
    if (asKey && asKey.rest !== undefined) {
      const itemLines = [{ n: line.n, indent: indent + 2, text: rest }]
      let j = i + 1
      while (j < lines.length && lines[j].indent > indent) {
        itemLines.push(lines[j])
        j += 1
      }
      const nested = parseMap(itemLines, 0, indent + 2, rawLines)
      value.push(nested.value)
      i = j
      continue
    }
    value.push(parseScalar(rest, line.n))
    i += 1
  }
  return { value, next: i }
}

function splitKey(text) {
  const m = text.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:(?:\s+(.*))?$/)
  if (!m) return undefined
  return { key: m[1], rest: m[2] === undefined ? '' : m[2] }
}

function parseScalar(text, line) {
  if (text === 'null' || text === '~') return null
  if (text === 'true') return true
  if (text === 'false') return false
  if (/^-?\d+$/.test(text)) return Number(text)
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1)
  }
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim()
    if (inner === '') return []
    return inner.split(',').map((part) => parseScalar(part.trim(), line))
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    const err = new Error('flow mappings are not allowed')
    err.path = `line ${line}`
    throw err
  }
  return text
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringList(value, path) {
  if (!Array.isArray(value)) return fail(path, 'must be a list')
  for (const [i, item] of value.entries()) {
    if (typeof item !== 'string' || item.length < 1 || item.length > 80) {
      return fail(`${path}[${i}]`, 'must be a short string')
    }
  }
  return { ok: true }
}

/** Validate a parsed manifest against schemas/workspace.schema.json. */
export function validateManifest(value) {
  if (!isPlainObject(value)) return fail('', 'manifest must be a mapping')
  for (const key of Object.keys(value)) {
    if (!ALLOWED_TOP.has(key)) return fail(key, 'unknown field')
  }
  if (value.version !== 1) return fail('version', 'must be 1')
  if (typeof value.title !== 'string' || value.title.trim() === '' || value.title.length > TITLE_MAX) {
    return fail('title', 'must be a short non-empty string')
  }
  if (value.icon !== undefined) {
    if (typeof value.icon !== 'string' || value.icon.length < 1 || value.icon.length > 200) {
      return fail('icon', 'must be a short string')
    }
    const iconErr = checkIconValue(value.icon)
    if (iconErr) return iconErr
  }
  if (value.color !== undefined && (typeof value.color !== 'string' || !COLOR_RE.test(value.color))) {
    return fail('color', 'must be #RRGGBB')
  }
  if (value.model !== undefined && (typeof value.model !== 'string' || value.model.length < 1 || value.model.length > 120)) {
    return fail('model', 'must be a short string')
  }
  if (value.inherit !== undefined && value.inherit !== 'person' && value.inherit !== 'none') {
    return fail('inherit', 'must be person or none')
  }
  if (value.skills !== undefined) {
    if (!isPlainObject(value.skills)) return fail('skills', 'must be a mapping')
    for (const key of Object.keys(value.skills)) {
      if (key !== 'allow' && key !== 'deny') return fail(`skills.${key}`, 'unknown field')
    }
    if (value.skills.allow !== undefined) {
      const err = stringList(value.skills.allow, 'skills.allow')
      if (!err.ok) return err
    }
    if (value.skills.deny !== undefined) {
      const err = stringList(value.skills.deny, 'skills.deny')
      if (!err.ok) return err
    }
  }
  if (value.plugins !== undefined) {
    if (!isPlainObject(value.plugins)) return fail('plugins', 'must be a mapping')
    for (const key of Object.keys(value.plugins)) {
      if (key !== 'allow' && key !== 'deny') return fail(`plugins.${key}`, 'unknown field')
    }
    if (value.plugins.allow !== undefined) {
      const err = stringList(value.plugins.allow, 'plugins.allow')
      if (!err.ok) return err
    }
    if (value.plugins.deny !== undefined) {
      const err = stringList(value.plugins.deny, 'plugins.deny')
      if (!err.ok) return err
    }
  }
  if (value.mcp !== undefined) {
    if (!isPlainObject(value.mcp)) return fail('mcp', 'must be a mapping')
    for (const key of Object.keys(value.mcp)) {
      if (key !== 'allow') return fail(`mcp.${key}`, 'unknown field')
    }
    if (value.mcp.allow !== undefined) {
      const err = stringList(value.mcp.allow, 'mcp.allow')
      if (!err.ok) return err
    }
  }
  if (value.harness_plugins !== undefined) {
    if (!Array.isArray(value.harness_plugins)) return fail('harness_plugins', 'must be a list')
    for (const [i, item] of value.harness_plugins.entries()) {
      if (!isPlainObject(item)) return fail(`harness_plugins[${i}]`, 'must be a mapping')
      for (const key of Object.keys(item)) {
        if (key !== 'name') return fail(`harness_plugins[${i}].${key}`, 'unknown field')
      }
      if (typeof item.name !== 'string' || item.name.length < 1 || item.name.length > 120) {
        return fail(`harness_plugins[${i}].name`, 'must be a short string')
      }
    }
  }
  if (value.specialists !== undefined) {
    if (!isPlainObject(value.specialists)) return fail('specialists', 'must be a mapping')
    for (const key of Object.keys(value.specialists)) {
      if (key !== 'default' && key !== 'items') return fail(`specialists.${key}`, 'unknown field')
    }
    if (value.specialists.default !== undefined) {
      if (typeof value.specialists.default !== 'string' || value.specialists.default.length < 1 || value.specialists.default.length > 80) {
        return fail('specialists.default', 'must be a short string')
      }
    }
    if (value.specialists.items !== undefined) {
      if (!Array.isArray(value.specialists.items)) return fail('specialists.items', 'must be a list')
      for (const [i, item] of value.specialists.items.entries()) {
        if (typeof item !== 'string' || item.length < 1 || item.length > 200) {
          return fail(`specialists.items[${i}]`, 'must be a short string')
        }
      }
    }
  }
  if (value.kind !== undefined && !WORKSPACE_KINDS.includes(value.kind)) {
    return fail('kind', `must be one of ${WORKSPACE_KINDS.join(', ')}`)
  }
  if (value.repos !== undefined) {
    if (!Array.isArray(value.repos)) return fail('repos', 'must be a list')
    if (value.repos.length > 32) return fail('repos', 'at most 32 repositories')
    const names = new Set()
    for (const [i, repo] of value.repos.entries()) {
      if (!isPlainObject(repo)) return fail(`repos[${i}]`, 'must be a mapping')
      for (const key of Object.keys(repo)) {
        if (key !== 'name' && key !== 'url' && key !== 'branch') {
          return fail(`repos[${i}].${key}`, 'unknown field')
        }
      }
      if (typeof repo.name !== 'string' || !REPO_NAME.test(repo.name)) {
        return fail(`repos[${i}].name`, 'must be a folder name: lowercase letters, digits and dashes')
      }
      if (names.has(repo.name)) return fail(`repos[${i}].name`, 'workspace/duplicate-repo-name')
      names.add(repo.name)
      if (typeof repo.url !== 'string' || repo.url.length < 1 || repo.url.length > 500
        || REPO_URL_BAD.test(repo.url) || /^[a-z][a-z0-9+.-]*:(?!\/\/)/i.test(repo.url)) {
        return fail(`repos[${i}].url`, 'must be a Git URL without whitespace')
      }
      if (repo.branch !== undefined) {
        if (typeof repo.branch !== 'string' || !BRANCH_NAME.test(repo.branch) || repo.branch.includes('..')) {
          return fail(`repos[${i}].branch`, 'must be a branch name')
        }
      }
    }
  }
  if (value.toolchains !== undefined) {
    if (!Array.isArray(value.toolchains)) return fail('toolchains', 'must be a list')
    for (const [i, item] of value.toolchains.entries()) {
      if (!TOOLCHAINS.includes(item)) return fail(`toolchains[${i}]`, `must be one of ${TOOLCHAINS.join(', ')}`)
    }
  }
  if (value.lsp !== undefined) {
    if (value.lsp === 'auto') {
      // auto: servers for the detected toolchains
    } else if (!Array.isArray(value.lsp)) {
      return fail('lsp', 'must be auto or a list of toolchains')
    } else {
      for (const [i, item] of value.lsp.entries()) {
        if (!TOOLCHAINS.includes(item)) return fail(`lsp[${i}]`, `must be one of ${TOOLCHAINS.join(', ')}`)
      }
    }
  }
  return { ok: true, value }
}

function checkIconValue(icon) {
  if (CATALOG_ICON.test(icon)) return undefined
  if (icon.includes('/') || icon.includes('\\') || icon.includes('..')) {
    if (icon.startsWith('/') || icon.includes('..') || icon.includes('\\') || icon.includes('\0')) {
      return fail('icon', 'path must stay inside the workspace')
    }
    return undefined
  }
  if (icon.includes(':')) return fail('icon', 'must be a path, catalog:<name>, or an emoji')
  return undefined
}

export function readManifest(workspaceDir) {
  const file = join(workspaceDir, '.agent-os', 'workspace.yaml')
  if (!existsSync(file)) return { missing: true }
  let text
  try { text = readFileSync(file, 'utf8') } catch {
    return { error: { path: 'workspace.yaml', message: 'cannot read settings file' } }
  }
  const parsed = parseManifestYaml(text)
  if (!parsed.ok) return { error: { path: parsed.path || 'workspace.yaml', message: parsed.message } }
  const valid = validateManifest(parsed.value)
  if (!valid.ok) return { error: { path: valid.path || 'workspace.yaml', message: valid.message } }
  return { manifest: valid.value }
}

export function dumpManifest(manifest) {
  const lines = [`version: 1`, `title: ${yamlScalar(manifest.title)}`]
  if (manifest.icon) lines.push(`icon: ${yamlScalar(manifest.icon)}`)
  if (manifest.color) lines.push(`color: ${yamlScalar(manifest.color)}`)
  if (manifest.model) lines.push(`model: ${yamlScalar(manifest.model)}`)
  if (manifest.inherit) lines.push(`inherit: ${manifest.inherit}`)
  if (manifest.skills) {
    lines.push('skills:')
    if (manifest.skills.allow) lines.push(`  allow: ${yamlList(manifest.skills.allow)}`)
    if (manifest.skills.deny) lines.push(`  deny: ${yamlList(manifest.skills.deny)}`)
  }
  if (manifest.plugins) {
    lines.push('plugins:')
    if (manifest.plugins.allow) lines.push(`  allow: ${yamlList(manifest.plugins.allow)}`)
    if (manifest.plugins.deny) lines.push(`  deny: ${yamlList(manifest.plugins.deny)}`)
  }
  if (manifest.harness_plugins) {
    lines.push('harness_plugins:')
    for (const item of manifest.harness_plugins) lines.push(`  - name: ${yamlScalar(item.name)}`)
  }
  if (manifest.mcp?.allow) {
    lines.push('mcp:')
    lines.push(`  allow: ${yamlList(manifest.mcp.allow)}`)
  }
  if (manifest.specialists) {
    lines.push('specialists:')
    if (manifest.specialists.default) lines.push(`  default: ${yamlScalar(manifest.specialists.default)}`)
    if (manifest.specialists.items) {
      lines.push('  items:')
      for (const item of manifest.specialists.items) lines.push(`    - ${yamlScalar(item)}`)
    }
  }
  if (manifest.kind) lines.push(`kind: ${yamlScalar(manifest.kind)}`)
  if (manifest.repos) {
    lines.push('repos:')
    for (const repo of manifest.repos) {
      lines.push(`  - name: ${yamlScalar(repo.name)}`)
      lines.push(`    url: ${yamlScalar(repo.url)}`)
      if (repo.branch) lines.push(`    branch: ${yamlScalar(repo.branch)}`)
    }
  }
  if (manifest.toolchains) lines.push(`toolchains: ${yamlList(manifest.toolchains)}`)
  if (manifest.lsp !== undefined) {
    lines.push(Array.isArray(manifest.lsp) ? `lsp: ${yamlList(manifest.lsp)}` : `lsp: ${yamlScalar(manifest.lsp)}`)
  }
  return `${lines.join('\n')}\n`
}

function yamlScalar(value) {
  const text = String(value)
  if (text === '' || /[:#{}[\],&*?|<>=!%@`'"\\]/.test(text) || /^\s|\s$/.test(text)) {
    return JSON.stringify(text)
  }
  return text
}

function yamlList(items) {
  return `[${items.map((item) => yamlScalar(item)).join(', ')}]`
}

export function writeManifest(workspaceDir, manifest) {
  const dir = join(workspaceDir, '.agent-os')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'workspace.yaml')
  const tmp = `${file}.tmp`
  writeFileSync(tmp, dumpManifest(manifest), { mode: 0o600 })
  renameSync(tmp, file)
}

export function slugFromTitle(title) {
  const slug = String(title ?? '')
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40)
  return SLUG_RE.test(slug) ? slug : 'workspace'
}

export function hostDirFor(workspaceRoot, containerPath) {
  if (containerPath === '/workspace') return workspaceRoot
  if (typeof containerPath !== 'string' || !containerPath.startsWith('/workspace/')) return undefined
  const rel = containerPath.slice('/workspace/'.length)
  if (!rel || rel.includes('..') || rel.startsWith('/') || rel.includes('\0')) return undefined
  const host = join(workspaceRoot, rel)
  if (!insideOrMissing(workspaceRoot, host) && existsSync(workspaceRoot)) {
    if (!insideOrMissing(workspaceRoot, dirname(host))) return undefined
  }
  return host
}

export function readRegistry(home) {
  const file = join(home, 'storages', 'workspace.json')
  if (!existsSync(file)) {
    return {
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: { workspaces: {} },
    }
  }
  return JSON.parse(readFileSync(file, 'utf8'))
}

export function writeRegistry(home, data) {
  const dir = join(home, 'storages')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'workspace.json')
  const tmp = `${file}.tmp`
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, file)
}

/**
 * Seed a new person's DSH registry with /workspace/home.
 * Existing files are left alone.
 */
export function seedHomeWorkspace(home, workspaceRoot, now = new Date().toISOString()) {
  mkdirSync(join(workspaceRoot, 'home', '.dsh', 'skills'), { recursive: true, mode: 0o700 })
  mkdirSync(join(workspaceRoot, 'home', '.agent-os', 'memory'), { recursive: true, mode: 0o700 })
  mkdirSync(join(home, 'memory'), { recursive: true, mode: 0o700 })
  const id = randomUUID()
  mkdirSync(join(home, 'storages'), { recursive: true })
  const file = join(home, 'storages', 'workspace.json')
  if (!existsSync(file)) {
    writeRegistry(home, {
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: [id], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: { workspaces: { [id]: { path: '/workspace/home', title: 'Home', sessionIds: [], createdAt: now, updatedAt: now } } },
    })
  }
  const manifestDir = join(workspaceRoot, 'home')
  if (!existsSync(join(manifestDir, '.agent-os', 'workspace.yaml'))) {
    writeManifest(manifestDir, { version: 1, title: 'Home', icon: '🏠', inherit: 'person' })
  }
  return id
}

function sniffIcon(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { type: 'image/png', body: buf }
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { type: 'image/jpeg', body: buf }
  }
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return { type: 'image/webp', body: buf }
  }
  const text = buf.toString('utf8')
  if (/^\s*(<\?xml[\s\S]*?\?>)?\s*<svg[\s>]/i.test(text)) {
    return { type: 'image/svg+xml', body: Buffer.from(sanitizeSvg(text), 'utf8') }
  }
  return undefined
}

export function sanitizeSvg(text) {
  return String(text)
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject\b[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|xlink:href)\s*=\s*("|')\s*javascript:[^"']*\2/gi, '')
    .replace(/javascript:/gi, '')
}

function readIconFile(file, root) {
  if (!existsSync(file) || !inside(root, file)) return undefined
  const st = lstatSync(file)
  if (!st.isFile() || st.size > ICON_MAX_BYTES) return undefined
  const buf = readFileSync(file)
  if (buf.length > ICON_MAX_BYTES) return undefined
  return sniffIcon(buf)
}

function catalogIconFile(catalogDir, name) {
  if (!catalogDir) return undefined
  const roots = [
    join(catalogDir, 'repo', 'catalog', 'icons'),
    join(catalogDir, 'icons'),
  ]
  for (const root of roots) {
    if (!existsSync(root)) continue
    for (const ext of ICON_EXTS) {
      const file = join(root, `${name}${ext}`)
      const got = readIconFile(file, root)
      if (got) return got
    }
    const bare = join(root, name)
    const got = readIconFile(bare, root)
    if (got) return got
  }
  return undefined
}

export function iconKind(icon) {
  if (!icon) return { kind: 'none' }
  if (CATALOG_ICON.test(icon)) return { kind: 'catalog', name: icon.slice('catalog:'.length) }
  if (icon.includes('/') || ICON_EXTS.some((ext) => icon.toLowerCase().endsWith(ext))) {
    return { kind: 'path', path: icon }
  }
  return { kind: 'emoji', emoji: icon }
}

export function loadIcon({ workspaceDir, catalogDir, icon }) {
  const kind = iconKind(icon)
  if (kind.kind === 'emoji' || kind.kind === 'none') return undefined
  if (kind.kind === 'catalog') return catalogIconFile(catalogDir, kind.name)
  const rel = kind.path
  if (rel.startsWith('/') || rel.includes('..') || rel.includes('\\') || rel.includes('\0')) return undefined
  const file = join(workspaceDir, rel)
  return readIconFile(file, workspaceDir)
}

function skillFile(root, name, { follow = false } = {}) {
  if (!SKILL_NAME.test(name) || name.length > 64) return undefined
  const dir = join(root, name)
  const file = join(dir, 'SKILL.md')
  if (!existsSync(file)) return undefined
  try {
    if (!follow && (!inside(root, dir) || !inside(root, file))) return undefined
    const st = follow ? statSync(file) : lstatSync(file)
    if (!st.isFile() || st.size > SKILL_MAX_BYTES) return undefined
  } catch {
    return undefined
  }
  return file
}

function parseSkillMd(text, expectedName) {
  const lines = String(text ?? '').split(/\r?\n/)
  if (lines[0]?.trim() !== '---') return undefined
  const fields = {}
  let end = -1
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') { end = i; break }
    const colon = lines[i].indexOf(':')
    if (colon > 0) fields[lines[i].slice(0, colon).trim()] = lines[i].slice(colon + 1).trim().replace(/^['"]|['"]$/g, '')
  }
  if (end < 0 || fields.name !== expectedName) return undefined
  return { name: expectedName, description: fields.description ?? '', body: lines.slice(end + 1).join('\n').trim() }
}

function readSkill(root, name, opts) {
  const file = skillFile(root, name, opts)
  if (!file) return undefined
  try {
    return parseSkillMd(readFileSync(file, 'utf8'), name)
  } catch {
    return undefined
  }
}

function listSkillRoot(root, opts) {
  if (!root || !existsSync(root)) return []
  const rows = []
  let names
  try { names = readdirSync(root) } catch { return [] }
  for (const name of names.sort()) {
    const skill = readSkill(root, name, opts)
    if (skill) rows.push(skill)
  }
  return rows
}

function dumpSkillMd({ name, description, body }) {
  const desc = String(description ?? '').replace(/\r?\n/g, ' ').trim()
  return `---\nname: ${name}\ndescription: ${desc}\n---\n\n${String(body ?? '').trim()}\n`
}

function skillsDir(workspaceDir) {
  return join(workspaceDir, '.dsh', 'skills')
}

function ensureSkillsDir(workspaceDir) {
  mkdirSync(skillsDir(workspaceDir), { recursive: true, mode: 0o700 })
}

function ensureMemoryDir(workspaceDir) {
  mkdirSync(join(workspaceDir, '.agent-os', 'memory'), { recursive: true, mode: 0o700 })
}

function pluginManifestOk(pluginDir) {
  return existsSync(join(pluginDir, '.claude-plugin', 'plugin.json'))
    || existsSync(join(pluginDir, '.codex-plugin', 'plugin.json'))
}

function listCatalogMcpNames(catalogDir) {
  const names = new Set(['memory'])
  if (catalogDir) {
    for (const dir of [join(catalogDir, 'mcp'), join(catalogDir, 'repo', 'catalog', 'mcp')]) {
      if (!existsSync(dir)) continue
      try {
        for (const file of readdirSync(dir)) {
          if (file.endsWith('.json') && SKILL_NAME.test(file.slice(0, -5))) names.add(file.slice(0, -5))
        }
      } catch { /* unreadable catalog mcp folder */ }
    }
  }
  return [...names].sort()
}

export function listCatalogPlugins(catalogDir) {
  if (!catalogDir) return []
  const root = join(catalogDir, 'plugins')
  if (!existsSync(root)) return []
  const rows = []
  for (const name of readdirSync(root).sort()) {
    if (!SKILL_NAME.test(name) || name.length > 64) continue
    const dir = join(root, name)
    try {
      if (!statSync(dir).isDirectory() || !inside(root, dir) || !pluginManifestOk(dir)) continue
    } catch { continue }
    rows.push({ name, skills: listSkillRoot(join(dir, 'skills')).map((s) => s.name) })
  }
  return rows
}

export function listInheritedSkills({ home, catalogDir }) {
  const seen = new Map()
  for (const skill of listSkillRoot(join(home, '.catalog-skills'), { follow: true })) {
    seen.set(skill.name, { ...skill, layer: 'catalog' })
  }
  for (const skill of listSkillRoot(join(home, 'skills'))) {
    seen.set(skill.name, { ...skill, layer: 'person' })
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** DSH rank: workspace .dsh/skills (100) beats person (400) beats catalog (600). */
export function winningSkill({ name, workspaceDir, home, catalogDir }) {
  const workspace = readSkill(skillsDir(workspaceDir), name)
  if (workspace) return { ...workspace, layer: 'workspace' }
  const person = readSkill(join(home, 'skills'), name)
  if (person) return { ...person, layer: 'person' }
  const linked = readSkill(join(home, '.catalog-skills'), name, { follow: true })
  if (linked) return { ...linked, layer: 'catalog' }
  if (catalogDir) {
    const catalog = readSkill(join(catalogDir, 'skills'), name)
    if (catalog) return { ...catalog, layer: 'catalog' }
  }
  return undefined
}

function pluginMarkPath(workspaceDir, skillName) {
  return join(skillsDir(workspaceDir), skillName, PLUGIN_MARK)
}

function copySkillTree(srcRoot, destRoot, name) {
  const src = join(srcRoot, name)
  const dest = join(destRoot, name)
  if (!readSkill(srcRoot, name)) return false
  if (!inside(srcRoot, src)) return false
  mkdirSync(destRoot, { recursive: true, mode: 0o700 })
  rmSync(dest, { recursive: true, force: true })
  cpSync(src, dest, { recursive: true })
  return true
}

export function applyWorkspacePlugins({ workspaceDir, catalogDir, manifest }) {
  ensureSkillsDir(workspaceDir)
  const allow = new Set((manifest?.plugins?.allow ?? []).filter((name) => SKILL_NAME.test(name)))
  const deny = new Set((manifest?.plugins?.deny ?? []).filter((name) => SKILL_NAME.test(name)))
  const wanted = [...allow].filter((name) => !deny.has(name))
  const dest = skillsDir(workspaceDir)
  if (existsSync(dest)) {
    for (const skillName of readdirSync(dest)) {
      const mark = pluginMarkPath(workspaceDir, skillName)
      if (!existsSync(mark)) continue
      let owner = ''
      try { owner = readFileSync(mark, 'utf8').trim() } catch { owner = '' }
      if (!wanted.includes(owner)) rmSync(join(dest, skillName), { recursive: true, force: true })
    }
  }
  if (!catalogDir) return
  const pluginsRoot = join(catalogDir, 'plugins')
  for (const plugin of wanted) {
    const pluginDir = join(pluginsRoot, plugin)
    if (!existsSync(pluginDir) || !inside(pluginsRoot, pluginDir) || !pluginManifestOk(pluginDir)) continue
    const srcSkills = join(pluginDir, 'skills')
    for (const skill of listSkillRoot(srcSkills)) {
      const target = join(dest, skill.name)
      if (existsSync(target) && !existsSync(pluginMarkPath(workspaceDir, skill.name))) continue
      if (existsSync(target) && existsSync(pluginMarkPath(workspaceDir, skill.name))) {
        const owner = readFileSync(pluginMarkPath(workspaceDir, skill.name), 'utf8').trim()
        if (owner !== plugin) continue
      }
      if (!copySkillTree(srcSkills, dest, skill.name)) continue
      writeFileSync(pluginMarkPath(workspaceDir, skill.name), `${plugin}\n`, { mode: 0o600 })
    }
  }
}

export function applyAllWorkspacePlugins({ home, workspaceRoot, catalogDir }) {
  const registry = readRegistry(home)
  const ids = registry.global?.workspaceIds ?? Object.keys(registry.tables?.workspaces ?? {})
  for (const id of ids) {
    const rec = registry.tables?.workspaces?.[id]
    if (!rec || typeof rec.path !== 'string') continue
    const host = hostDirFor(workspaceRoot, rec.path)
    if (!host || !existsSync(host)) continue
    const read = readManifest(host)
    if (read.error) continue
    ensureMemoryDir(host)
    applyWorkspacePlugins({ workspaceDir: host, catalogDir, manifest: read.manifest ?? { plugins: { allow: [] } } })
  }
}

function workspaceHost(home, workspaceRoot, id) {
  if (!WORKSPACE_ID.test(String(id ?? ''))) return { error: 'bad_request', message: 'unknown workspace' }
  const rec = readRegistry(home).tables?.workspaces?.[id]
  if (!rec) return { error: 'not_found' }
  const host = hostDirFor(workspaceRoot, rec.path)
  if (!host) return { error: 'bad_request', message: 'workspace path is invalid' }
  mkdirSync(host, { recursive: true, mode: 0o700 })
  ensureSkillsDir(host)
  ensureMemoryDir(host)
  return { rec, host }
}

function currentManifest(host, rec) {
  const current = readManifest(host)
  if (current.error) return { error: 'bad_request', message: 'settings file has an error', path: current.error.path }
  return { manifest: current.manifest ? { ...current.manifest } : { version: 1, title: rec.title || 'workspace', inherit: 'person' } }
}

export function saveWorkspaceSkill({ home, workspaceRoot, catalogDir, id, name, description, body, action }) {
  const found = workspaceHost(home, workspaceRoot, id)
  if (found.error) return found
  const skillName = String(name ?? '').trim()
  if (!SKILL_NAME.test(skillName) || skillName.length > 64) {
    return { error: 'bad_request', message: 'skill name must be kebab-case', path: 'name' }
  }
  const dest = skillsDir(found.host)
  if (action === 'remove') {
    const dir = join(dest, skillName)
    if (existsSync(dir) && inside(dest, dir)) rmSync(dir, { recursive: true, force: true })
    return { id, name: skillName, removed: true }
  }
  if (action === 'override') {
    const inherited = listInheritedSkills({ home, catalogDir }).find((row) => row.name === skillName)
    if (!inherited) return { error: 'bad_request', message: 'no inherited skill with that name', path: 'name' }
    const srcRoot = inherited.layer === 'person' ? join(home, 'skills') : join(home, '.catalog-skills')
    const srcFile = skillFile(srcRoot, skillName, { follow: inherited.layer !== 'person' })
    if (!srcFile) return { error: 'bad_request', message: 'could not copy the inherited skill', path: 'name' }
    mkdirSync(dest, { recursive: true, mode: 0o700 })
    const target = join(dest, skillName)
    rmSync(target, { recursive: true, force: true })
    mkdirSync(target, { recursive: true, mode: 0o700 })
    writeFileSync(join(target, 'SKILL.md'), readFileSync(srcFile), { mode: 0o600 })
    const mark = pluginMarkPath(found.host, skillName)
    if (existsSync(mark)) rmSync(mark, { force: true })
    return { id, name: skillName, layer: 'workspace' }
  }
  if (action !== 'save') return { error: 'bad_request', message: 'unknown skill action' }
  const text = dumpSkillMd({ name: skillName, description, body })
  if (Buffer.byteLength(text) > SKILL_MAX_BYTES) {
    return { error: 'bad_request', message: 'skill is too large', path: 'body' }
  }
  const dir = join(dest, skillName)
  if (existsSync(dir) && !insideOrMissing(dest, dir)) {
    return { error: 'bad_request', message: 'skill path escapes the workspace', path: 'name' }
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'SKILL.md')
  const tmp = `${file}.tmp`
  writeFileSync(tmp, text, { mode: 0o600 })
  renameSync(tmp, file)
  const mark = pluginMarkPath(found.host, skillName)
  if (existsSync(mark)) rmSync(mark, { force: true })
  return { id, name: skillName, layer: 'workspace' }
}

export function setWorkspacePlugin({ home, workspaceRoot, catalogDir, id, plugin, on }) {
  const found = workspaceHost(home, workspaceRoot, id)
  if (found.error) return found
  const pluginName = String(plugin ?? '').trim()
  if (!SKILL_NAME.test(pluginName) || pluginName.length > 64) {
    return { error: 'bad_request', message: 'plugin name must be kebab-case', path: 'plugin' }
  }
  const known = listCatalogPlugins(catalogDir).some((row) => row.name === pluginName)
  if (on && !known) return { error: 'bad_request', message: 'unknown catalog plugin', path: 'plugin' }
  const loaded = currentManifest(found.host, found.rec)
  if (loaded.error) return loaded
  const next = loaded.manifest
  const allow = new Set(next.plugins?.allow ?? [])
  const deny = new Set(next.plugins?.deny ?? [])
  if (on) {
    allow.add(pluginName)
    deny.delete(pluginName)
  } else {
    allow.delete(pluginName)
    deny.add(pluginName)
  }
  next.plugins = { allow: [...allow].sort(), deny: [...deny].sort() }
  const valid = validateManifest(next)
  if (!valid.ok) return { error: 'bad_request', message: valid.message, path: valid.path }
  writeManifest(found.host, valid.value)
  applyWorkspacePlugins({ workspaceDir: found.host, catalogDir, manifest: valid.value })
  found.rec.updatedAt = new Date().toISOString()
  const registry = readRegistry(home)
  if (registry.tables?.workspaces?.[id]) {
    registry.tables.workspaces[id].updatedAt = found.rec.updatedAt
    writeRegistry(home, registry)
  }
  return { id, plugin: pluginName, on: Boolean(on) }
}

function threadCount(conversations, containerPath) {
  let n = 0
  for (const row of conversations) {
    if (workspaceForCwd(row.cwd, [{ path: containerPath }])) n += 1
  }
  return n
}

/** Longest matching workspace path for a thread cwd. */
export function workspaceForCwd(cwd, workspaces) {
  if (typeof cwd !== 'string' || cwd === '') return undefined
  let best
  for (const ws of workspaces) {
    const path = ws.path
    if (cwd === path || cwd.startsWith(`${path}/`)) {
      if (!best || path.length > best.path.length) best = ws
    }
  }
  return best
}

function defaultSpecialist(manifest) {
  return manifest?.specialists?.default ?? null
}

/** Same options as createWorkspace, for the coding fields only. */
function codingFields(value) {
  return validateManifest({ version: 1, title: 'probe', ...value })
}

/** Same options as updateWorkspace, for the coding fields only. */
/** True for the `specialists` fragment CW3 wrote itself (not a person's own). */
function isPlatformCodingSpecialists(value) {
  if (!isPlainObject(value)) return false
  if (value.default !== undefined && value.default !== CODING_DEFAULT_SPECIALIST) return false
  const items = value.items
  if (!Array.isArray(items) || items.length !== CODING_SPECIALIST_NAMES.length) return false
  return items.every((item, i) => item === `catalog:${CODING_SPECIALIST_NAMES[i]}`)
}

function applyCodingFields(next, { kind, repos, toolchains, lsp }) {
  if (kind !== undefined) {
    if (kind === '' || kind === null) delete next.kind
    else next.kind = String(kind)
  }
  // CW3: switching back to general drops the coding fields, including the
  // coder/planner/reviewer starters we added, so AC-6 still holds. A person's
  // own specialists survive (different default or a different items list).
  if (kind === 'general' || kind === '' || kind === null) {
    delete next.repos
    delete next.toolchains
    delete next.lsp
    if (isPlatformCodingSpecialists(next.specialists)) delete next.specialists
  }
  for (const value of [repos, toolchains, lsp]) {
    if (value !== undefined && next.kind !== 'coding') {
      return fail('kind', 'repos, toolchains and lsp need kind: coding')
    }
  }
  if (repos !== undefined) {
    if (repos === null) delete next.repos
    else if (!Array.isArray(repos)) return fail('repos', 'must be a list')
    else {
      next.repos = repos.map((repo) => (isPlainObject(repo)
        ? Object.fromEntries(['name', 'url', 'branch'].filter((key) => repo[key] !== undefined).map((key) => [key, repo[key]]))
        : repo))
    }
  }
  if (toolchains !== undefined) {
    if (toolchains === null || (Array.isArray(toolchains) && toolchains.length === 0)) delete next.toolchains
    else if (typeof toolchains === 'string') next.toolchains = toolchains.split(/[\s,]+/).filter(Boolean)
    else next.toolchains = toolchains
  }
  if (lsp !== undefined) {
    if (lsp === null || lsp === '') delete next.lsp
    else if (typeof lsp === 'string') next.lsp = lsp.trim()
    else next.lsp = lsp
  }
  // CW3: a coding workspace offers the coder/planner/reviewer catalog starters
  // and starts threads as coder. Existing coding workspaces get them on their
  // next edit; a manifest that already has specialists keeps its own choices.
  if (next.kind === 'coding' && !next.specialists) next.specialists = codingSpecialists()
  return { ok: true }
}

// CW2 (docs/dsh_specs/dsh-coding-workspace.md): toolchain detection and the
// root AGENTS.md. Cloning is CW4, so until then no checkout directory exists
// and detection returns nothing — the fail-closed state.
const TOOLCHAIN_MARKERS = [
  ['node', ['package.json']],
  ['python', ['pyproject.toml', 'requirements.txt']],
  ['rust', ['Cargo.toml']],
  ['cpp', ['CMakeLists.txt', 'Makefile', 'compile_commands.json']],
]

/** Toolchains implied by marker file names at a repository's root. */
export function detectToolchains(names) {
  const files = new Set(names.map((name) => basename(String(name))))
  return TOOLCHAIN_MARKERS
    .filter(([, markers]) => markers.some((marker) => files.has(marker)))
    .map(([toolchain]) => toolchain)
}

/** Union of toolchains over the repos checked out in a coding workspace. */
export function detectWorkspaceToolchains(workspaceDir, repos = []) {
  const found = new Set()
  for (const repo of repos) {
    if (!REPO_NAME.test(String(repo?.name ?? ''))) continue
    try {
      for (const name of readdirSync(join(workspaceDir, repo.name))) found.add(name)
    } catch { /* no checkout yet (CW4 clones it), or unreadable */ }
  }
  return detectToolchains([...found])
}

/** Root AGENTS.md naming every repository (AC-1). No URLs or credentials. */
export function agentsMd(title, repos) {
  const lines = [`# ${title}`, '', 'Coding workspace. Each repository is checked out in its own folder:', '']
  for (const repo of repos) {
    lines.push(`- \`${repo.name}/\`${repo.branch ? ` (branch \`${repo.branch}\`)` : ''}`)
  }
  lines.push('', 'Read the AGENTS.md inside the repository you are working on before editing.',
    'Worktrees belong to that repository, not to this workspace root.', '')
  return lines.join('\n')
}

/** Write (or remove) the root AGENTS.md of a coding workspace. */
export function writeAgentsMd(workspaceDir, title, repos = []) {
  const file = join(workspaceDir, 'AGENTS.md')
  if (!repos.length) {
    if (existsSync(file)) rmSync(file)
    return null
  }
  const tmp = `${file}.tmp`
  writeFileSync(tmp, agentsMd(title, repos), { mode: 0o600 })
  renameSync(tmp, file)
  return file
}

/** CW2: add or remove one repository on an existing coding workspace. */
export function addWorkspaceRepo({ home, workspaceRoot, id, name, url, branch, action = 'add' }) {
  if (!WORKSPACE_ID.test(String(id ?? ''))) return { error: 'bad_request', message: 'unknown workspace' }
  const registry = readRegistry(home)
  const rec = registry.tables?.workspaces?.[id]
  if (!rec) return { error: 'not_found' }
  const host = hostDirFor(workspaceRoot, rec.path)
  if (!host) return { error: 'bad_request', message: 'workspace path is invalid' }
  const current = readManifest(host)
  if (current.error) return { error: 'bad_request', message: current.error.message, path: current.error.path }
  if (current.manifest?.kind !== 'coding') {
    return { error: 'bad_request', message: 'add repository needs a coding workspace', path: 'kind' }
  }
  const repos = current.manifest.repos ?? []
  const cleanName = String(name ?? '').trim()
  const next = action === 'remove'
    ? repos.filter((repo) => repo.name !== cleanName)
    : [...repos, {
      name: cleanName,
      url: String(url ?? '').trim(),
      ...(branch ? { branch: String(branch).trim() } : {}),
    }]
  const out = updateWorkspace({ home, workspaceRoot, id, repos: next })
  if (out.error) return out
  // CW4 clones with the person's GitHub grant. Until then nothing is checked
  // out; the page tells them to connect on the DSH Plugins page.
  return { ...out, clone: 'pending' }
}

export function listWorkspaces({ home, workspaceRoot, catalogDir, conversations = [] }) {
  const registry = readRegistry(home)
  const ids = registry.global?.workspaceIds ?? Object.keys(registry.tables?.workspaces ?? {})
  const rows = []
  for (const id of ids) {
    const rec = registry.tables?.workspaces?.[id]
    if (!rec || typeof rec.path !== 'string') continue
    const host = hostDirFor(workspaceRoot, rec.path)
    const read = host && existsSync(host) ? readManifest(host) : { missing: true }
    const manifest = read.manifest
    const title = manifest?.title || rec.title || basename(rec.path) || 'workspace'
    const icon = read.error ? null : (manifest?.icon ?? null)
    const kind = iconKind(icon)
    const allow = new Set(manifest?.plugins?.allow ?? [])
    const deny = new Set(manifest?.plugins?.deny ?? [])
    rows.push({
      id,
      title,
      icon,
      icon_kind: kind.kind,
      color: manifest?.color ?? null,
      threads: threadCount(conversations, rec.path),
      default_specialist: read.error ? null : defaultSpecialist(manifest),
      path: rec.path,
      kind: read.error ? 'general' : (manifest?.kind ?? 'general'),
      repos: read.error ? [] : (manifest?.repos ?? []),
      toolchains: read.error ? [] : (manifest?.toolchains ?? []),
      lsp: read.error ? 'auto' : (manifest?.lsp ?? 'auto'),
      skills: manifest?.skills ?? null,
      plugins: manifest?.plugins ?? null,
      mcp: manifest?.mcp ?? null,
      workspace_skills: host && existsSync(host) ? listSkillRoot(skillsDir(host)) : [],
      inherited_skills: listInheritedSkills({ home, catalogDir }),
      catalog_plugins: listCatalogPlugins(catalogDir).map((plugin) => ({
        ...plugin,
        on: allow.has(plugin.name) && !deny.has(plugin.name),
      })),
      catalog_mcp: listCatalogMcpNames(catalogDir),
      error: read.error ? { path: read.error.path, message: read.error.message } : null,
    })
  }
  return rows
}

function uniqueSlug(workspaceRoot, title) {
  const base = slugFromTitle(title)
  let slug = base
  let n = 2
  while (existsSync(join(workspaceRoot, slug))) {
    slug = `${base}-${n}`
    n += 1
    if (n > 1000) throw new Error('could not allocate a workspace folder')
  }
  return slug
}

export function createWorkspace({
  home, workspaceRoot, title, icon, kind, repos, toolchains, lsp, specialists,
  now = new Date().toISOString(),
}) {
  const clean = String(title ?? '').trim()
  if (!clean || clean.length > TITLE_MAX) return { error: 'bad_request', message: 'title is required' }
  if (icon !== undefined && icon !== null && icon !== '') {
    const iconErr = checkIconValue(String(icon))
    if (iconErr) return { error: 'bad_request', message: iconErr.message, path: 'icon' }
  }
  // Coding workspace (docs/dsh_specs/dsh-coding-workspace.md, CW1). A coding
  // workspace may exist before its repositories are added (CW2), so repos is
  // optional here; when given it is validated like any other manifest field.
  const kindGiven = kind !== undefined && kind !== null && kind !== ''
  const isCoding = kind === 'coding'
  if (kindGiven && !isCoding && kind !== 'general') {
    return { error: 'bad_request', message: `kind must be one of ${WORKSPACE_KINDS.join(', ')}`, path: 'kind' }
  }
  // The coding fields describe a coding workspace; a general one may not carry
  // them (AC-6). `kind` may be omitted when any of them is given: that is a
  // coding workspace too.
  const codingGiven = [repos, toolchains, lsp].some((value) => value !== undefined)
  if (codingGiven && kindGiven && !isCoding) {
    return { error: 'bad_request', message: 'repos, toolchains and lsp need kind: coding', path: 'kind' }
  }
  const coding = isCoding || codingGiven
  const manifest = { version: 1, title: clean, inherit: 'person' }
  if (icon) manifest.icon = String(icon)
  if (coding) {
    manifest.kind = 'coding'
    if (repos !== undefined) manifest.repos = repos
    if (toolchains !== undefined) manifest.toolchains = toolchains
    // A coding workspace gets `lsp: auto` unless it says otherwise (spec,
    // Workspace manifest additions).
    manifest.lsp = lsp !== undefined ? lsp : 'auto'
    // CW3: coder is the default specialist; the three catalog starters are
    // offered to this workspace. A caller may supply its own specialists.
    manifest.specialists = specialists ?? codingSpecialists()
  }
  const valid = validateManifest(manifest)
  if (!valid.ok) return { error: 'bad_request', message: valid.message, path: valid.path }
  mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 })
  const slug = uniqueSlug(workspaceRoot, clean)
  const host = join(workspaceRoot, slug)
  mkdirSync(join(host, '.dsh', 'skills'), { recursive: true, mode: 0o700 })
  mkdirSync(join(host, '.agent-os', 'memory'), { recursive: true, mode: 0o700 })
  // CW2: detect toolchains from checkouts when the caller did not choose them.
  // Until CW4 clones, there are no checkouts and the list stays empty.
  const detected = coding && toolchains === undefined
    ? detectWorkspaceToolchains(host, valid.value.repos ?? [])
    : []
  const finalManifest = detected.length ? { ...valid.value, toolchains: detected } : valid.value
  writeManifest(host, finalManifest)
  if (coding) writeAgentsMd(host, clean, finalManifest.repos ?? [])
  const registry = readRegistry(home)
  const id = randomUUID()
  registry.tables ??= { workspaces: {} }
  registry.tables.workspaces ??= {}
  registry.global ??= { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] }
  registry.global.workspaceIds ??= []
  registry.tables.workspaces[id] = {
    path: `/workspace/${slug}`,
    title: clean,
    sessionIds: [],
    createdAt: now,
    updatedAt: now,
  }
  registry.global.workspaceIds.push(id)
  registry.global.initialized = true
  writeRegistry(home, registry)
  const out = { id, title: clean, path: `/workspace/${slug}`, icon: manifest.icon ?? null }
  if (coding) {
    out.kind = 'coding'
    out.repos = finalManifest.repos ?? []
    out.toolchains = finalManifest.toolchains ?? []
    out.lsp = finalManifest.lsp
    out.default_specialist = finalManifest.specialists?.default ?? null
  }
  return out
}

export function updateWorkspace({
  home, workspaceRoot, id, title, icon, color, default_specialist, mcp_allow, hasDefaultSpecialist,
  kind, repos, toolchains, lsp,
}) {
  if (!WORKSPACE_ID.test(String(id ?? ''))) return { error: 'bad_request', message: 'unknown workspace' }
  const registry = readRegistry(home)
  const rec = registry.tables?.workspaces?.[id]
  if (!rec) return { error: 'not_found' }
  const host = hostDirFor(workspaceRoot, rec.path)
  if (!host) return { error: 'bad_request', message: 'workspace path is invalid' }
  mkdirSync(host, { recursive: true, mode: 0o700 })
  const current = readManifest(host)
  const next = current.manifest ? { ...current.manifest } : { version: 1, title: rec.title || 'workspace', inherit: 'person' }
  if (title !== undefined) {
    const clean = String(title).trim()
    if (!clean || clean.length > TITLE_MAX) return { error: 'bad_request', message: 'title is required' }
    next.title = clean
    rec.title = clean
  }
  if (icon !== undefined) {
    if (icon === '' || icon === null) delete next.icon
    else {
      const iconErr = checkIconValue(String(icon))
      if (iconErr) return { error: 'bad_request', message: iconErr.message, path: 'icon' }
      next.icon = String(icon)
    }
  }
  if (color !== undefined) {
    if (color === '' || color === null) delete next.color
    else if (!COLOR_RE.test(String(color))) return { error: 'bad_request', message: 'color must be #RRGGBB', path: 'color' }
    else next.color = String(color)
  }
  if (default_specialist !== undefined) {
    const name = String(default_specialist ?? '').trim()
    next.specialists = { ...(next.specialists ?? {}) }
    if (!name) delete next.specialists.default
    else if (!SLUG_RE.test(name) || name.length > 80) {
      return { error: 'bad_request', message: 'default specialist must be kebab-case', path: 'specialists.default' }
    } else if (!hasDefaultSpecialist?.(name)) {
      return { error: 'bad_request', message: 'default specialist must belong to this workspace',
        path: 'specialists.default' }
    } else next.specialists.default = name
    if (!next.specialists.default && !(next.specialists.items ?? []).length) delete next.specialists
  }
  if (mcp_allow !== undefined) {
    const names = Array.isArray(mcp_allow)
      ? mcp_allow
      : String(mcp_allow ?? '').split(/[\s,]+/).map((item) => item.trim()).filter(Boolean)
    for (const name of names) {
      if (!SLUG_RE.test(name) || name.length > 80) {
        return { error: 'bad_request', message: 'tool name must be kebab-case', path: 'mcp.allow' }
      }
    }
    if (names.length) next.mcp = { allow: [...new Set(names)].sort() }
    else delete next.mcp
  }
  const coding = applyCodingFields(next, { kind, repos, toolchains, lsp })
  if (!coding.ok) return { error: 'bad_request', message: coding.message, path: coding.path }
  // Explicit `general` is the default, so it is written as no field at all
  // (dumpManifest would otherwise keep "kind: general" in the file).
  if (next.kind === 'general') delete next.kind
  if (next.kind === 'coding' && next.lsp === undefined) next.lsp = 'auto'
  const valid = validateManifest(next)
  if (!valid.ok) return { error: 'bad_request', message: valid.message, path: valid.path }
  writeManifest(host, valid.value)
  if (next.kind === 'coding') writeAgentsMd(host, next.title ?? rec.title ?? 'workspace', next.repos ?? [])
  rec.updatedAt = new Date().toISOString()
  writeRegistry(home, registry)
  return {
    id,
    title: next.title,
    icon: next.icon ?? null,
    color: next.color ?? null,
    path: rec.path,
    default_specialist: next.specialists?.default ?? null,
    mcp: next.mcp ?? null,
    kind: next.kind ?? 'general',
    repos: next.repos ?? [],
    toolchains: next.toolchains ?? [],
    lsp: next.lsp ?? 'auto',
  }
}

export function workspaceIcon({ home, workspaceRoot, catalogDir, id }) {
  if (!WORKSPACE_ID.test(String(id ?? ''))) return undefined
  const rec = readRegistry(home).tables?.workspaces?.[id]
  if (!rec) return undefined
  const host = hostDirFor(workspaceRoot, rec.path)
  if (!host || !existsSync(host)) return undefined
  const read = readManifest(host)
  if (read.error || !read.manifest?.icon) return undefined
  return loadIcon({ workspaceDir: host, catalogDir, icon: read.manifest.icon })
}

export function workspaceRootOf(usersDir, id) {
  return join(usersDir, id, 'workspace')
}

/** True when at least one of the person's workspaces has `kind: coding`. */
export function hasCodingWorkspace({ home, workspaceRoot }) {
  return listWorkspaces({ home, workspaceRoot }).some((row) => row.kind === 'coding')
}

export { WORKSPACE_ID, readdirSync, relative, statSync }
