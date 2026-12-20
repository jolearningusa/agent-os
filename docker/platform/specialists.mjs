// Specialist files and DSH preset rendering (slice W3).
// Spec: docs/dsh_specs/dsh-workspaces-specialists.md
import {
  existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  SKILL_NAME, hostDirFor, inside, listCatalogPlugins, listInheritedSkills,
  parseManifestYaml, readManifest, readRegistry, updateWorkspace, writeManifest,
} from './workspaces.mjs'

export const PATCH_NAME = 'agent-os-specialists.patch.yml'
const PERSONA_MAX = 16000
const TITLE_MAX = 80
const ALLOWED_TOP = new Set([
  'version', 'name', 'title', 'icon', 'description', 'persona', 'model',
  'skills', 'plugins', 'mcp', 'delegates_to',
])
const CATALOG_ITEM = /^catalog:([a-z0-9]+(-[a-z0-9]+)*)$/
const FILE_ITEM = /^specialist\.([a-z0-9]+(-[a-z0-9]+)*)\.yaml$/

const fail = (path, message) => ({ ok: false, path, message })

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringList(value, path, { slug = false } = {}) {
  if (!Array.isArray(value)) return fail(path, 'must be a list')
  for (const [i, item] of value.entries()) {
    if (typeof item !== 'string' || item.length < 1 || item.length > 80) {
      return fail(`${path}[${i}]`, 'must be a short string')
    }
    if (slug && (!SKILL_NAME.test(item) || item.length > 64)) {
      return fail(`${path}[${i}]`, 'must be kebab-case')
    }
  }
  return { ok: true }
}

function allowDeny(value, path) {
  if (!isPlainObject(value)) return fail(path, 'must be a mapping')
  for (const key of Object.keys(value)) {
    if (key !== 'allow' && key !== 'deny') return fail(`${path}.${key}`, 'unknown field')
  }
  if (value.allow !== undefined) {
    const err = stringList(value.allow, `${path}.allow`)
    if (!err.ok) return err
  }
  if (value.deny !== undefined) {
    const err = stringList(value.deny, `${path}.deny`)
    if (!err.ok) return err
  }
  return { ok: true }
}

/** Validate a parsed specialist against schemas/specialist.schema.json. */
export function validateSpecialist(value, expectedName) {
  if (!isPlainObject(value)) return fail('', 'specialist must be a mapping')
  for (const key of Object.keys(value)) {
    if (!ALLOWED_TOP.has(key)) return fail(key, 'unknown field')
  }
  if (value.version !== 1) return fail('version', 'must be 1')
  if (typeof value.name !== 'string' || !SKILL_NAME.test(value.name) || value.name.length > 64) {
    return fail('name', 'must be kebab-case')
  }
  if (expectedName && value.name !== expectedName) return fail('name', 'must match the file name')
  if (typeof value.title !== 'string' || value.title.trim() === '' || value.title.length > TITLE_MAX) {
    return fail('title', 'must be a short non-empty string')
  }
  if (value.icon !== undefined && (typeof value.icon !== 'string' || value.icon.length < 1 || value.icon.length > 200)) {
    return fail('icon', 'must be a short string')
  }
  if (value.description !== undefined && (typeof value.description !== 'string' || value.description.length > 400)) {
    return fail('description', 'must be a short string')
  }
  if (value.persona !== undefined && (typeof value.persona !== 'string' || value.persona.length > PERSONA_MAX)) {
    return fail('persona', 'must be a string')
  }
  if (value.model !== undefined && (typeof value.model !== 'string' || value.model.length < 1 || value.model.length > 120)) {
    return fail('model', 'must be a short string')
  }
  if (value.skills !== undefined) {
    const err = allowDeny(value.skills, 'skills')
    if (!err.ok) return err
  }
  if (value.plugins !== undefined) {
    const err = allowDeny(value.plugins, 'plugins')
    if (!err.ok) return err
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
  if (value.delegates_to !== undefined) {
    const err = stringList(value.delegates_to, 'delegates_to', { slug: true })
    if (!err.ok) return err
  }
  return { ok: true, value }
}

export function specialistFileName(name) {
  return `specialist.${name}.yaml`
}

export function readSpecialistFile(file, expectedName) {
  if (!existsSync(file)) return { missing: true }
  let text
  try { text = readFileSync(file, 'utf8') } catch {
    return { error: { path: basename(file), message: 'cannot read settings file' } }
  }
  const parsed = parseManifestYaml(text)
  if (!parsed.ok) return { error: { path: parsed.path || basename(file), message: parsed.message } }
  const valid = validateSpecialist(parsed.value, expectedName)
  if (!valid.ok) return { error: { path: valid.path || basename(file), message: valid.message } }
  return { specialist: valid.value }
}

function yamlScalar(value) {
  const text = String(value)
  if (text === '' || /[:#{}[\],&*?|<>=!%@`'"\\]/.test(text) || /^\s|\s$/.test(text) || text.includes('\n')) {
    return JSON.stringify(text)
  }
  return text
}

function yamlList(items) {
  return `[${items.map((item) => yamlScalar(item)).join(', ')}]`
}

function dumpLiteral(text) {
  const body = String(text ?? '').replace(/\s+$/, '')
  if (!body.includes('\n')) return yamlScalar(body)
  return `|\n${body.split('\n').map((line) => `  ${line}`).join('\n')}`
}

export function dumpSpecialist(spec) {
  const lines = [
    'version: 1',
    `name: ${yamlScalar(spec.name)}`,
    `title: ${yamlScalar(spec.title)}`,
  ]
  if (spec.icon) lines.push(`icon: ${yamlScalar(spec.icon)}`)
  if (spec.description) lines.push(`description: ${yamlScalar(spec.description)}`)
  if (spec.persona) {
    const dumped = dumpLiteral(spec.persona)
    lines.push(dumped.startsWith('|') ? `persona: ${dumped}` : `persona: ${dumped}`)
  }
  if (spec.model) lines.push(`model: ${yamlScalar(spec.model)}`)
  if (spec.skills) {
    lines.push('skills:')
    if (spec.skills.allow) lines.push(`  allow: ${yamlList(spec.skills.allow)}`)
    if (spec.skills.deny) lines.push(`  deny: ${yamlList(spec.skills.deny)}`)
  }
  if (spec.plugins) {
    lines.push('plugins:')
    if (spec.plugins.allow) lines.push(`  allow: ${yamlList(spec.plugins.allow)}`)
    if (spec.plugins.deny) lines.push(`  deny: ${yamlList(spec.plugins.deny)}`)
  }
  if (spec.mcp?.allow) {
    lines.push('mcp:')
    lines.push(`  allow: ${yamlList(spec.mcp.allow)}`)
  }
  if (spec.delegates_to) lines.push(`delegates_to: ${yamlList(spec.delegates_to)}`)
  return `${lines.join('\n')}\n`
}

function writeAtomic(file, text) {
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, text, { mode: 0o600 })
  renameSync(tmp, file)
}

function catalogSpecialistDirs(catalogDir) {
  if (!catalogDir) return []
  return [
    join(catalogDir, 'repo', 'catalog', 'specialists'),
    join(catalogDir, 'specialists'),
  ].filter((dir) => existsSync(dir))
}

function listYamlSpecialists(dir, layer, extra = {}) {
  if (!dir || !existsSync(dir)) return []
  const rows = []
  let names
  try { names = readdirSync(dir) } catch { return [] }
  for (const file of names.sort()) {
    const match = file.match(FILE_ITEM)
    if (!match) continue
    const path = join(dir, file)
    try {
      if (!inside(dir, path)) continue
    } catch { continue }
    const read = readSpecialistFile(path, match[1])
    if (read.error) {
      rows.push({
        name: match[1], title: match[1], description: '', layer, path, error: read.error, ...extra,
      })
      continue
    }
    const spec = read.specialist
    rows.push({
      name: spec.name,
      title: spec.title,
      description: spec.description ?? '',
      icon: spec.icon ?? null,
      persona: spec.persona ?? '',
      model: spec.model ?? null,
      skills: spec.skills ?? null,
      plugins: spec.plugins ?? null,
      mcp: spec.mcp ?? null,
      delegates_to: spec.delegates_to ?? [],
      layer,
      path,
      error: null,
      ...extra,
    })
  }
  return rows
}

function workspaceSlug(containerPath) {
  if (containerPath === '/workspace') return 'workspace'
  if (typeof containerPath === 'string' && containerPath.startsWith('/workspace/')) {
    return containerPath.slice('/workspace/'.length).split('/')[0] || 'workspace'
  }
  return 'workspace'
}

function workspaceRows(home, workspaceRoot) {
  const registry = readRegistry(home)
  const ids = registry.global?.workspaceIds ?? Object.keys(registry.tables?.workspaces ?? {})
  const rows = []
  for (const id of ids) {
    const rec = registry.tables?.workspaces?.[id]
    if (!rec || typeof rec.path !== 'string') continue
    const host = hostDirFor(workspaceRoot, rec.path)
    if (!host) continue
    const read = existsSync(host) ? readManifest(host) : { missing: true }
    rows.push({
      id,
      rec,
      host,
      path: rec.path,
      slug: workspaceSlug(rec.path),
      title: read.manifest?.title || rec.title || basename(rec.path) || 'workspace',
      manifest: read.manifest,
      error: read.error,
    })
  }
  return rows
}

function loadCatalogSpecialist(catalogDir, name) {
  for (const dir of catalogSpecialistDirs(catalogDir)) {
    const file = join(dir, specialistFileName(name))
    const read = readSpecialistFile(file, name)
    if (read.specialist) return { specialist: read.specialist, path: file }
    if (read.error) return { error: read.error, path: file }
  }
  return undefined
}

export function listSpecialists({ home, workspaceRoot, catalogDir }) {
  const rows = []
  rows.push(...listYamlSpecialists(join(home, 'specialists'), 'person'))
  for (const dir of catalogSpecialistDirs(catalogDir)) {
    for (const row of listYamlSpecialists(dir, 'catalog')) {
      if (!rows.some((item) => item.layer === 'catalog' && item.name === row.name)) rows.push(row)
    }
  }
  for (const ws of workspaceRows(home, workspaceRoot)) {
    const items = ws.manifest?.specialists?.items ?? []
    const seen = new Set()
    for (const item of items) {
      const fileMatch = String(item).match(FILE_ITEM)
      const catalogMatch = String(item).match(CATALOG_ITEM)
      if (fileMatch) {
        const file = join(ws.host, '.agent-os', fileMatch[0])
        const listed = listYamlSpecialists(join(ws.host, '.agent-os'), 'workspace', {
          workspace_id: ws.id, workspace_title: ws.title, workspace_slug: ws.slug,
        }).filter((row) => row.name === fileMatch[1])
        if (listed.length) {
          rows.push(...listed)
          seen.add(fileMatch[1])
        } else {
          const read = readSpecialistFile(file, fileMatch[1])
          rows.push({
            name: fileMatch[1], title: fileMatch[1], description: '', layer: 'workspace',
            workspace_id: ws.id, workspace_title: ws.title, workspace_slug: ws.slug,
            path: file, error: read.error ?? { path: fileMatch[0], message: 'missing specialist file' },
          })
        }
      } else if (catalogMatch) {
        const loaded = loadCatalogSpecialist(catalogDir, catalogMatch[1])
        if (loaded?.specialist) {
          rows.push({
            name: loaded.specialist.name,
            title: loaded.specialist.title,
            description: loaded.specialist.description ?? '',
            icon: loaded.specialist.icon ?? null,
            persona: loaded.specialist.persona ?? '',
            model: loaded.specialist.model ?? null,
            skills: loaded.specialist.skills ?? null,
            plugins: loaded.specialist.plugins ?? null,
            mcp: loaded.specialist.mcp ?? null,
            delegates_to: loaded.specialist.delegates_to ?? [],
            layer: 'catalog',
            workspace_id: ws.id,
            workspace_title: ws.title,
            workspace_slug: ws.slug,
            path: loaded.path,
            error: null,
          })
        }
      }
    }
    for (const row of listYamlSpecialists(join(ws.host, '.agent-os'), 'workspace', {
      workspace_id: ws.id, workspace_title: ws.title, workspace_slug: ws.slug,
    })) {
      if (!seen.has(row.name) && !rows.some((item) => item.layer === 'workspace' && item.workspace_id === ws.id && item.name === row.name)) {
        rows.push(row)
      }
    }
  }
  return rows
}

export function updateWorkspaceSpecialistSettings({ catalogDir, ...options }) {
  return updateWorkspace({
    ...options,
    hasDefaultSpecialist: (name) => listSpecialists({ ...options, catalogDir }).some(
      (row) => row.workspace_id === options.id && row.name === name && !row.error,
    ),
  })
}

function splitNames(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean)
  return String(value ?? '').split(/[\s,]+/).map((item) => item.trim()).filter(Boolean)
}

function workspaceById(home, workspaceRoot, id) {
  return workspaceRows(home, workspaceRoot).find((row) => row.id === id)
}

export function saveSpecialist({
  home, workspaceRoot, catalogDir, name, title, description, persona, model, icon,
  skills_allow, skills_deny, mcp_allow, plugins_allow, delegates_to, workspace_id, action,
}) {
  const specName = String(name ?? '').trim()
  if (!SKILL_NAME.test(specName) || specName.length > 64) {
    return { error: 'bad_request', message: 'specialist name must be kebab-case', path: 'name' }
  }
  let dir = join(home, 'specialists')
  let workspace
  if (workspace_id) {
    workspace = workspaceById(home, workspaceRoot, workspace_id)
    if (!workspace) return { error: 'not_found', message: 'unknown workspace' }
    dir = join(workspace.host, '.agent-os')
  }
  const file = join(dir, specialistFileName(specName))
  if (action === 'remove') {
    if (existsSync(file) && inside(dir, file)) rmSync(file, { force: true })
    if (workspace) {
      const current = readManifest(workspace.host)
      if (current.manifest) {
        const items = (current.manifest.specialists?.items ?? []).filter((item) => item !== specialistFileName(specName))
        const next = { ...current.manifest, specialists: { ...(current.manifest.specialists ?? {}), items } }
        if (next.specialists.default === specName) delete next.specialists.default
        writeManifest(workspace.host, next)
      }
    }
    const rendered = writeSpecialistsPatch({ home, workspaceRoot, catalogDir })
    return { name: specName, removed: true, rendered: rendered.ok }
  }
  if (action !== 'save') return { error: 'bad_request', message: 'unknown specialist action' }
  const spec = {
    version: 1,
    name: specName,
    title: String(title ?? '').trim(),
  }
  if (icon) spec.icon = String(icon).trim()
  if (description) spec.description = String(description).trim()
  if (persona) spec.persona = String(persona)
  if (model) spec.model = String(model).trim()
  const skillsAllow = splitNames(skills_allow)
  const skillsDeny = splitNames(skills_deny)
  if (skillsAllow.length || skillsDeny.length) spec.skills = { allow: skillsAllow, deny: skillsDeny }
  const pluginsAllow = splitNames(plugins_allow)
  if (pluginsAllow.length) spec.plugins = { allow: pluginsAllow }
  const mcpAllow = splitNames(mcp_allow)
  if (mcpAllow.length) spec.mcp = { allow: mcpAllow }
  const delegates = splitNames(delegates_to)
  if (delegates.length) spec.delegates_to = delegates
  const valid = validateSpecialist(spec, specName)
  if (!valid.ok) return { error: 'bad_request', message: valid.message, path: valid.path }
  writeAtomic(file, dumpSpecialist(valid.value))
  if (workspace) {
    const current = readManifest(workspace.host)
    const manifest = current.manifest
      ? { ...current.manifest }
      : { version: 1, title: workspace.title, inherit: 'person' }
    const items = new Set(manifest.specialists?.items ?? [])
    items.add(specialistFileName(specName))
    manifest.specialists = { ...(manifest.specialists ?? {}), items: [...items] }
    writeManifest(workspace.host, manifest)
  }
  const rendered = writeSpecialistsPatch({ home, workspaceRoot, catalogDir })
  return { name: specName, layer: workspace ? 'workspace' : 'person', path: file, rendered: rendered.ok }
}

function listSkillFolder(root) {
  if (!root || !existsSync(root)) return []
  const names = []
  let entries
  try { entries = readdirSync(root) } catch { return [] }
  for (const name of entries) {
    if (SKILL_NAME.test(name) && existsSync(join(root, name, 'SKILL.md'))) names.push(name)
  }
  return names
}

function offeredSkills({ home, workspace, inheritNone }) {
  const local = listSkillFolder(join(workspace.host, '.dsh', 'skills'))
  if (inheritNone) return local
  const inherited = listInheritedSkills({ home, catalogDir: '' }).map((row) => row.name)
  return [...new Set([...local, ...inherited])]
}

function excludedSkills({ home, workspace, specialist }) {
  const inheritNone = workspace?.manifest?.inherit === 'none'
  const offered = workspace
    ? offeredSkills({ home, workspace, inheritNone })
    : listInheritedSkills({ home, catalogDir: '' }).map((row) => row.name)
  const wsAllow = workspace?.manifest?.skills?.allow ?? []
  const wsDeny = new Set(workspace?.manifest?.skills?.deny ?? [])
  const specAllow = specialist.skills?.allow ?? []
  const specDeny = new Set(specialist.skills?.deny ?? [])
  const local = new Set(workspace ? listSkillFolder(join(workspace.host, '.dsh', 'skills')) : [])
  const excluded = []
  const inherited = inheritNone
    ? listInheritedSkills({ home, catalogDir: '' }).map((row) => row.name).filter((name) => !local.has(name))
    : []
  for (const name of [...new Set([...offered, ...inherited, ...wsDeny, ...specDeny])]) {
    let hide = false
    if (inherited.includes(name) && !local.has(name)) hide = true
    if (wsDeny.has(name) && !local.has(name)) hide = true
    if (wsAllow.length && !wsAllow.includes(name) && !local.has(name)) hide = true
    if (specDeny.has(name)) hide = true
    if (specAllow.length && !specAllow.includes(name)) hide = true
    if (hide) excluded.push(name)
  }
  return [...new Set(excluded)].sort()
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return undefined }
}

function builtinMemoryFile() {
  return join(dirname(fileURLToPath(import.meta.url)), 'memory.mcp.json')
}

function catalogMcpFile(catalogDir, name) {
  if (!SKILL_NAME.test(name)) return undefined
  if (catalogDir) {
    const candidates = [
      join(catalogDir, 'mcp', `${name}.json`),
      join(catalogDir, 'repo', 'catalog', 'mcp', `${name}.json`),
    ]
    const found = candidates.find((file) => existsSync(file))
    if (found) return found
  }
  if (name === 'memory' && existsSync(builtinMemoryFile())) return builtinMemoryFile()
  return undefined
}

function bindMemoryConfig(cfg, workspace) {
  if (!cfg || typeof cfg.command !== 'string') return cfg
  const command = cfg.command.trim()
  if (command !== 'agent-os-memory' && !command.endsWith('/agent-os-memory')) return cfg
  const args = ['--home', '/data/dsh-home']
  if (workspace?.path) args.push('--workspace', workspace.path)
  else args.push('--workspace-from-cwd')
  return { ...cfg, command: 'agent-os-memory', args }
}

function mcpClientConfig(name, spec) {
  if (!spec || typeof spec !== 'object') return undefined
  const command = spec.command
  const url = spec.url
  if (typeof command === 'string' && command.trim()) {
    const cfg = {
      transport: 'stdio',
      serverName: name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32),
      command: command.trim(),
      args: Array.isArray(spec.args) ? spec.args.map(String) : [],
      failOnStartupError: false,
    }
    if (spec.env && typeof spec.env === 'object') cfg.env = spec.env
    if (typeof spec.cwd === 'string' && spec.cwd.trim()) cfg.cwd = spec.cwd.trim()
    return cfg
  }
  if (typeof url === 'string' && url.trim()) {
    const cfg = {
      transport: spec.transport === 'sse' ? 'streamable-http' : (spec.transport || 'streamable-http'),
      serverName: name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32),
      url: url.trim(),
      failOnStartupError: false,
    }
    if (spec.headers && typeof spec.headers === 'object') cfg.headers = spec.headers
    return cfg
  }
  if (spec.transport && (spec.command || spec.url)) return mcpClientConfig(name, spec)
  return undefined
}

function catalogMcpRows(catalogDir, names, prefix, workspace) {
  const rows = []
  for (const name of names) {
    const file = catalogMcpFile(catalogDir, name)
    if (!file) continue
    const cfg = bindMemoryConfig(mcpClientConfig(name, readJson(file)), workspace)
    if (!cfg) continue
    rows.push({
      id: `${prefix}-mcp-${name}`,
      name: '@deepseek-ai/dsh-mcp-client',
      config: cfg,
    })
  }
  return rows
}

function pluginRootHost(catalogDir, plugin) {
  if (!catalogDir) return undefined
  const dir = join(catalogDir, 'plugins', plugin)
  return existsSync(dir) ? dir : undefined
}

function pluginRootContainer(plugin) {
  return `/opt/agent-os/catalog/plugins/${plugin}`
}

function pluginMcpRows(catalogDir, plugin, prefix) {
  const host = pluginRootHost(catalogDir, plugin)
  if (!host) return []
  const raw = readJson(join(host, '.mcp.json'))
  const servers = raw?.mcpServers && typeof raw.mcpServers === 'object' ? raw.mcpServers : raw
  if (!servers || typeof servers !== 'object') return []
  const rows = []
  for (const [rawName, spec] of Object.entries(servers)) {
    const cfg = mcpClientConfig(`${plugin}-${rawName}`.slice(0, 32), spec)
    if (!cfg) continue
    if (typeof cfg.command === 'string') {
      cfg.command = cfg.command.replaceAll('${CLAUDE_PLUGIN_ROOT}', pluginRootContainer(plugin))
      cfg.args = (cfg.args ?? []).map((arg) => String(arg).replaceAll('${CLAUDE_PLUGIN_ROOT}', pluginRootContainer(plugin)))
    }
    rows.push({
      id: `${prefix}-plugin-${plugin}-mcp-${cfg.serverName}`,
      name: '@deepseek-ai/dsh-mcp-client',
      config: cfg,
    })
  }
  return rows
}

function pluginHookRows(catalogDir, plugin, prefix) {
  const host = pluginRootHost(catalogDir, plugin)
  if (!host || !existsSync(join(host, 'hooks', 'hooks.json'))) return []
  const codex = existsSync(join(host, '.codex-plugin', 'plugin.json'))
    && !existsSync(join(host, '.claude-plugin', 'plugin.json'))
  const root = pluginRootContainer(plugin)
  if (codex) {
    return [{
      id: `${prefix}-plugin-${plugin}-hooks`,
      name: '@deepseek-ai/dsh-hooks-codex',
      config: { configPath: `${root}/hooks/hooks.json` },
    }]
  }
  return [{
    id: `${prefix}-plugin-${plugin}-hooks`,
    name: '@deepseek-ai/dsh-hooks-claude-code',
    config: { configPath: `${root}/hooks/hooks.json`, pluginRoot: root },
  }]
}

function parseAgentMd(text, fallback) {
  const lines = String(text ?? '').split(/\r?\n/)
  if (lines[0]?.trim() !== '---') return { name: fallback, description: '', body: text.trim() }
  const fields = {}
  let end = -1
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') { end = i; break }
    const colon = lines[i].indexOf(':')
    if (colon > 0) fields[lines[i].slice(0, colon).trim()] = lines[i].slice(colon + 1).trim().replace(/^['"]|['"]$/g, '')
  }
  if (end < 0) return undefined
  return {
    name: fields.name || fallback,
    description: fields.description ?? '',
    body: lines.slice(end + 1).join('\n').trim(),
  }
}

function pluginAgentPresets(catalogDir, plugin, workspace) {
  const host = pluginRootHost(catalogDir, plugin)
  const agents = host && join(host, 'agents')
  if (!agents || !existsSync(agents)) return []
  const rows = []
  for (const file of readdirSync(agents).sort()) {
    if (!file.endsWith('.md')) continue
    const parsed = parseAgentMd(readFileSync(join(agents, file), 'utf8'), file.slice(0, -3))
    if (!parsed?.body || !SKILL_NAME.test(parsed.name)) continue
    const id = workspace
      ? `ws-${workspace.slug}--plugin-${plugin}--${parsed.name}`
      : `plugin-${plugin}--${parsed.name}`
    rows.push({
      id: `preset-${id}`,
      name: '@deepseek-ai/dsh-agent-preset',
      config: {
        id,
        name: workspace ? `${parsed.name} (${workspace.title})` : `${parsed.name} (${plugin})`,
        description: parsed.description,
        plugins: standardPlugins({
          persona: parsed.body,
          excluded: [],
          inheritNone: false,
          workspacePath: workspace?.path,
          mcpRows: [],
          hookRows: [],
          delegates: [],
        }),
      },
    })
  }
  return rows
}

function standardPlugins({
  persona, excluded, inheritNone, workspacePath, mcpRows, hookRows, delegates,
}) {
  const skillFs = { }
  if (excluded.length) { /* excludedSkills lives on tool-skill */ }
  if (inheritNone && workspacePath) {
    skillFs.includeDefaultRoots = false
    skillFs.customSkillDirs = [`${workspacePath}/.dsh/skills`]
  }
  const plugins = [
    { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: persona || 'You are a careful specialist.' } },
    { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
    { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
    { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash' },
    { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
    { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
    { id: 'tool-jobs', name: '@deepseek-ai/dsh-tool-jobs' },
    { id: 'tool-schedule', name: '@deepseek-ai/dsh-tool-schedule' },
    { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem', ...(Object.keys(skillFs).length ? { config: skillFs } : {}) },
    {
      id: 'tool-skill',
      name: '@deepseek-ai/dsh-tool-skill',
      ...(excluded.length ? { config: { excludedSkills: excluded } } : {}),
    },
    { id: 'command-goal', name: '@deepseek-ai/dsh-command-goal' },
    { id: 'tool-goal', name: '@deepseek-ai/dsh-tool-goal' },
    { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' },
    { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
    { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: { fetch: true, searchTimeoutMs: 60000 } },
    { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
    { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
    {
      id: 'tool-result-pruner',
      name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
      config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
    },
  ]
  if (delegates.length) {
    plugins.push({
      id: 'tool-subagent',
      name: '@deepseek-ai/dsh-tool-subagent',
      config: { provider: 'spawn', toolName: 'subagent', allowedAgentPresets: delegates, maxDepth: 2 },
    })
  }
  plugins.push(...mcpRows, ...hookRows)
  return plugins
}

function yamlDump(value, indent = 0) {
  const pad = ' '.repeat(indent)
  if (Array.isArray(value)) {
    if (!value.length) return [`${pad}[]`]
    const lines = []
    for (const item of value) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const nested = yamlDump(item, indent + 2)
        lines.push(`${pad}- ${nested[0].trimStart()}`)
        lines.push(...nested.slice(1))
      } else if (Array.isArray(item)) {
        lines.push(`${pad}-`)
        lines.push(...yamlDump(item, indent + 2))
      } else {
        lines.push(`${pad}- ${yamlScalar(item)}`)
      }
    }
    return lines
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value)
    if (!keys.length) return [`${pad}{}`]
    const lines = []
    for (const key of keys) {
      const item = value[key]
      if (item && typeof item === 'object') {
        lines.push(`${pad}${key}:`)
        lines.push(...yamlDump(item, indent + 2))
      } else if (typeof item === 'boolean' || typeof item === 'number') {
        lines.push(`${pad}${key}: ${item}`)
      } else {
        lines.push(`${pad}${key}: ${yamlScalar(item)}`)
      }
    }
    return lines
  }
  return [`${pad}${yamlScalar(value)}`]
}

function resolveDelegateIds(name, workspace, specialists) {
  const ids = []
  for (const target of specialists) {
    if (target.error || target.name !== name) continue
    if (workspace && target.workspace_id === workspace.id) {
      ids.push(`ws-${workspace.slug}--${target.name}`)
    } else if (!target.workspace_id && target.layer === 'person') {
      ids.push(`me--${target.name}`)
    } else if (workspace && target.layer === 'catalog' && target.workspace_id === workspace.id) {
      ids.push(`ws-${workspace.slug}--${target.name}`)
    }
  }
  return ids
}

function presetFor({ spec, workspace, home, catalogDir, listed }) {
  const id = workspace ? `ws-${workspace.slug}--${spec.name}` : `me--${spec.name}`
  const title = workspace ? `${spec.title} (${workspace.title})` : spec.title
  const excluded = excludedSkills({ home, workspace, specialist: spec })
  const mcpNames = spec.mcp?.allow?.length
    ? spec.mcp.allow
    : (workspace?.manifest?.mcp?.allow ?? [])
  const pluginAllow = [
    ...(workspace?.manifest?.plugins?.allow ?? []),
    ...(spec.plugins?.allow ?? []),
  ].filter((name, i, all) => SKILL_NAME.test(name) && all.indexOf(name) === i)
  const pluginDeny = new Set([
    ...(workspace?.manifest?.plugins?.deny ?? []),
    ...(spec.plugins?.deny ?? []),
  ])
  const plugins = pluginAllow.filter((name) => !pluginDeny.has(name))
  const prefix = id
  const mcpRows = [
    ...catalogMcpRows(catalogDir, mcpNames, prefix, workspace),
    ...plugins.flatMap((plugin) => pluginMcpRows(catalogDir, plugin, prefix)),
  ]
  const hookRows = plugins.flatMap((plugin) => pluginHookRows(catalogDir, plugin, prefix))
  const delegates = (spec.delegates_to ?? []).flatMap((name) => resolveDelegateIds(name, workspace, listed))
  return {
    row: {
      id: `preset-${id}`,
      name: '@deepseek-ai/dsh-agent-preset',
      config: {
        id,
        name: title,
        description: spec.description ?? '',
        plugins: standardPlugins({
          persona: spec.persona ?? '',
          excluded,
          inheritNone: workspace?.manifest?.inherit === 'none',
          workspacePath: workspace?.path,
          mcpRows,
          hookRows,
          delegates,
        }),
      },
    },
    pluginAgents: plugins.flatMap((plugin) => pluginAgentPresets(catalogDir, plugin, workspace)),
  }
}

function homeWorkspace(workspaces) {
  return workspaces.find((row) => row.path === '/workspace/home' || row.slug === 'home') ?? workspaces[0]
}

export function renderSpecialistsPatch({ home, workspaceRoot, catalogDir }) {
  const listed = listSpecialists({ home, workspaceRoot, catalogDir })
  const workspaces = workspaceRows(home, workspaceRoot)
  const insert = []
  const seen = new Set()
  const homeWs = homeWorkspace(workspaces)
  const fallback = homeWs?.manifest?.specialists?.default
  let defaultPreset
  for (const row of listed) {
    if (row.error) continue
    const spec = {
      name: row.name,
      title: row.title,
      description: row.description,
      persona: row.persona,
      skills: row.skills,
      plugins: row.plugins,
      mcp: row.mcp,
      delegates_to: row.delegates_to,
    }
    if (row.layer === 'person') {
      const built = presetFor({ spec, workspace: undefined, home, catalogDir, listed })
      if (!seen.has(built.row.config.id)) {
        insert.push(built.row)
        seen.add(built.row.config.id)
      }
      continue
    }
    if (!row.workspace_id) continue
    const targets = workspaces.filter((ws) => ws.id === row.workspace_id)
    for (const ws of targets) {
      if (ws.error) continue
      const built = presetFor({ spec, workspace: ws, home, catalogDir, listed })
      if (seen.has(built.row.config.id)) continue
      insert.push(built.row)
      seen.add(built.row.config.id)
      if (ws.id === homeWs?.id && row.name === fallback) defaultPreset = built.row.config.id
      for (const extra of built.pluginAgents) {
        if (!seen.has(extra.config.id)) {
          insert.push(extra)
          seen.add(extra.config.id)
        }
      }
    }
  }
  const patch = []
  if (defaultPreset) {
    patch.push({
      id: 'agent-preset-registry',
      name: '@deepseek-ai/dsh-agent-preset-registry',
      config: { default: defaultPreset },
    })
  }
  // W4: depth 2 so a child may delegate only when its specialist lists
  // delegates_to; at most 3 running children in one thread's tree.
  if (insert.some((row) => (row.config?.plugins ?? []).some((plugin) => plugin.id === 'tool-subagent'))) {
    patch.push({
      id: 'subagent',
      name: '@deepseek-ai/dsh-subagent',
      config: { maxDepth: 2, maxActiveSubagents: 3 },
    })
  }
  if (insert.length) patch.push({ insert })
  if (!patch.length) return { ok: true, text: '', presets: [] }
  const text = `# Generated by userd from specialist files. Do not edit.\n${yamlDump(patch).join('\n')}\n`
  if (text.includes('!!')) return { ok: false, message: 'rendered patch used a YAML tag' }
  return { ok: true, text, presets: insert.map((row) => row.config.id) }
}

export function writeSpecialistsPatch({ home, workspaceRoot, catalogDir }) {
  const file = join(home, PATCH_NAME)
  let rendered
  try {
    rendered = renderSpecialistsPatch({ home, workspaceRoot, catalogDir })
  } catch (err) {
    return { ok: false, message: err.message }
  }
  if (!rendered.ok) return rendered
  try {
    if (!rendered.text) {
      if (existsSync(file)) rmSync(file, { force: true })
      return { ok: true, path: file, empty: true }
    }
    writeAtomic(file, rendered.text)
    return { ok: true, path: file }
  } catch (err) {
    return { ok: false, message: err.message }
  }
}

export function listCatalogMcp(catalogDir) {
  const names = new Set(['memory'])
  if (catalogDir) {
    for (const dir of [join(catalogDir, 'mcp'), join(catalogDir, 'repo', 'catalog', 'mcp')]) {
      if (!existsSync(dir)) continue
      for (const file of readdirSync(dir)) {
        if (file.endsWith('.json') && SKILL_NAME.test(file.slice(0, -5))) names.add(file.slice(0, -5))
      }
    }
  }
  return [...names].sort()
}

export { listCatalogPlugins }
