// Tests for coding workspaces (docs/dsh_specs/dsh-coding-workspace.md, CW1
// and CW4): manifest fields, the coding bundles patch, GitHub App rows, and
// userd's choice of the dsh-dev image. No Docker: userd gets a fake Docker API.
//   node --test docker/platform/coding.test.mjs
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import {
  CODING_PATCH_NAME, GH_COMMAND, GITHUB_ACCOUNT_KEY, GITHUB_APP_CLIENT_ID_PLACEHOLDER,
  GITHUB_APP_PACKAGE, commandExists, dumpCodingPatch, renderCodingPatch,
  resolveGithubClientId, writeCodingPatch,
} from './coding.mjs'
import { createUserd } from './userd.mjs'
import {
  createWorkspace, hasCodingWorkspace, listWorkspaces, parseManifestYaml, readManifest,
  seedHomeWorkspace, updateWorkspace, validateManifest,
} from './workspaces.mjs'

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)))
const closers = []
after(() => closers.forEach((c) => c()))

function fresh() {
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  const root = mkdtempSync(join(tmpdir(), 'root-'))
  seedHomeWorkspace(home, root)
  return { home, root }
}

const REPOS = [
  { name: 'web', url: 'https://github.com/acme/web.git', branch: 'main' },
  { name: 'api', url: 'https://github.com/acme/api.git', branch: 'release/1.0' },
]

test('a coding manifest round-trips through validation, dump and the restricted parser', () => {
  const { home, root } = fresh()
  const made = createWorkspace({
    home, workspaceRoot: root, title: 'Web app', kind: 'coding',
    repos: REPOS, toolchains: ['node', 'python', 'rust', 'cpp'],
  })
  assert.equal(made.kind, 'coding')
  assert.equal(made.lsp, 'auto', 'a coding workspace defaults to lsp: auto')
  assert.deepEqual(made.repos, REPOS)
  const text = readFileSync(join(root, 'web-app', '.agent-os', 'workspace.yaml'), 'utf8')
  assert.match(text, /^kind: coding$/m)
  assert.match(text, /^toolchains: \[node, python, rust, cpp\]$/m)
  assert.match(text, /^lsp: auto$/m)
  const parsed = parseManifestYaml(text)
  assert.equal(parsed.ok, true, parsed.message)
  assert.equal(parsed.value.kind, 'coding')
  assert.deepEqual(parsed.value.repos, REPOS)
  assert.deepEqual(parsed.value.toolchains, ['node', 'python', 'rust', 'cpp'])
  assert.equal(parsed.value.lsp, 'auto')
  const rows = listWorkspaces({ home, workspaceRoot: root, conversations: [] })
  const row = rows.find((w) => w.id === made.id)
  assert.equal(row.kind, 'coding')
  assert.deepEqual(row.repos, REPOS)
  assert.deepEqual(row.toolchains, ['node', 'python', 'rust', 'cpp'])
  assert.equal(row.lsp, 'auto')
  // A general workspace keeps the defaults: no coding fields in its file.
  const plain = createWorkspace({ home, workspaceRoot: root, title: 'Notes' })
  assert.equal(plain.kind, undefined)
  assert.doesNotMatch(readFileSync(join(root, 'notes', '.agent-os', 'workspace.yaml'), 'utf8'), /kind|lsp|repos/)
  const plainRow = listWorkspaces({ home, workspaceRoot: root, conversations: [] }).find((w) => w.id === plain.id)
  assert.equal(plainRow.kind, 'general')
  assert.deepEqual(plainRow.repos, [])
  assert.deepEqual(plainRow.toolchains, [])
  assert.equal(plainRow.lsp, 'auto')
})

test('an invalid coding manifest reports the field path', () => {
  const good = { version: 1, title: 'x', kind: 'coding' }
  const path = (patch) => {
    const v = validateManifest({ ...good, ...patch })
    assert.equal(v.ok, false, JSON.stringify(patch))
    return v.path
  }
  assert.equal(path({ kind: 'coder' }), 'kind')
  assert.equal(path({ repos: [{ name: 'web', url: 'https://github.com/a/web.git' }, { name: 'web', url: 'https://github.com/a/web2.git' }] }), 'repos[1].name')
  assert.equal(validateManifest({ ...good, repos: [{ name: 'web', url: 'https://github.com/a/web.git' }, { name: 'web', url: 'https://github.com/a/web2.git' }] }).message, 'workspace/duplicate-repo-name')
  assert.equal(path({ repos: [{ name: 'Web', url: 'https://github.com/a/web.git' }] }), 'repos[0].name')
  assert.equal(path({ repos: [{ name: '../etc', url: 'https://github.com/a/web.git' }] }), 'repos[0].name')
  assert.equal(path({ repos: [{ name: 'web', url: 'not a url' }] }), 'repos[0].url')
  assert.equal(path({ repos: [{ name: 'web', url: 'https://github.com/a/web.git', branch: 'a..b' }] }), 'repos[0].branch')
  assert.equal(path({ repos: [{ name: 'web', url: 'https://github.com/a/web.git', extra: 1 }] }), 'repos[0].extra')
  assert.equal(path({ toolchains: ['node', 'go'] }), 'toolchains[1]')
  assert.equal(path({ lsp: 'node' }), 'lsp')
  assert.equal(path({ lsp: ['node', 'go'] }), 'lsp[1]')
  assert.equal(validateManifest({ ...good, lsp: ['node'] }).ok, true)
  // A list of up to 32 repos is fine, 33 is not.
  const many = (n) => Array.from({ length: n }, (_, i) => ({ name: `r${i}`, url: `https://github.com/a/r${i}.git` }))
  assert.equal(validateManifest({ ...good, repos: many(32) }).ok, true)
  assert.equal(validateManifest({ ...good, repos: many(33) }).path, 'repos')
  // createWorkspace refuses before it makes the folder.
  const { home, root } = fresh()
  const bad = createWorkspace({
    home, workspaceRoot: root, title: 'Dup', kind: 'coding',
    repos: [{ name: 'web', url: 'https://github.com/a/web.git' }, { name: 'web', url: 'https://github.com/a/web2.git' }],
  })
  assert.equal(bad.error, 'bad_request')
  assert.equal(bad.path, 'repos[1].name')
  assert.equal(existsSync(join(root, 'dup')), false)
})

test('update switches kind and edits coding fields; hasCodingWorkspace follows it', () => {
  const { home, root } = fresh()
  assert.equal(hasCodingWorkspace({ home, workspaceRoot: root }), false)
  const ws = createWorkspace({ home, workspaceRoot: root, title: 'Mixed' })
  assert.equal(hasCodingWorkspace({ home, workspaceRoot: root }), false)
  // A general workspace refuses coding fields; omitting kind with them makes a coding workspace.
  const refused = createWorkspace({ home, workspaceRoot: root, title: 'Bad', kind: 'general', toolchains: ['node'] })
  assert.equal(refused.error, 'bad_request')
  assert.equal(refused.path, 'kind')
  assert.equal(existsSync(join(root, 'bad')), false)
  const implicit = createWorkspace({ home, workspaceRoot: root, title: 'Implicit', toolchains: ['node'] })
  assert.equal(implicit.kind, 'coding')
  assert.equal(implicit.lsp, 'auto')
  const made = updateWorkspace({
    home, workspaceRoot: root, id: ws.id, kind: 'coding', lsp: ['python', 'cpp'], repos: REPOS, toolchains: ['node'],
  })
  assert.equal(made.error, undefined)
  assert.equal(made.kind, 'coding')
  assert.deepEqual(made.lsp, ['python', 'cpp'])
  assert.deepEqual(made.repos, REPOS)
  assert.deepEqual(readManifest(join(root, 'mixed')).manifest.toolchains, ['node'])
  assert.equal(hasCodingWorkspace({ home, workspaceRoot: root }), true)
  // Comma-separated toolchains; a bad value changes nothing.
  const edited = updateWorkspace({ home, workspaceRoot: root, id: ws.id, toolchains: 'rust, cpp' })
  assert.deepEqual(edited.toolchains, ['rust', 'cpp'])
  const bad = updateWorkspace({ home, workspaceRoot: root, id: ws.id, kind: 'general', toolchains: ['go'] })
  assert.equal(bad.error, 'bad_request')
  assert.equal(bad.path, 'kind')
  const bad2 = updateWorkspace({ home, workspaceRoot: root, id: ws.id, toolchains: ['go'] })
  assert.equal(bad2.path, 'toolchains[0]')
  assert.equal(readManifest(join(root, 'mixed')).manifest.kind, 'coding', 'a refused update writes nothing')
  // Coding fields on a general workspace are refused; switching to coding needs no lsp (auto).
  assert.equal(updateWorkspace({ home, workspaceRoot: root, id: implicit.id, kind: 'general', lsp: ['node'] }).path, 'kind')
  updateWorkspace({ home, workspaceRoot: root, id: implicit.id, kind: 'general' })
  assert.equal(updateWorkspace({ home, workspaceRoot: root, id: implicit.id, toolchains: ['node'] }).path, 'kind')
  // Back to general: the coding fields go, hasCodingWorkspace is false again.
  const back = updateWorkspace({ home, workspaceRoot: root, id: ws.id, kind: 'general' })
  assert.equal(back.kind, 'general')
  assert.equal(hasCodingWorkspace({ home, workspaceRoot: root }), false)
  const text = readFileSync(join(root, 'mixed', '.agent-os', 'workspace.yaml'), 'utf8')
  assert.doesNotMatch(text, /^kind:/m)
})

test('no coding workspace renders no rows (AC-6); a coding one gets LSP, forge and terminal rows', () => {
  const { home, root } = fresh()
  // Only a general workspace: nothing, not even the forge or terminal bundle.
  assert.deepEqual(renderCodingPatch({ home, workspaceRoot: root, hasCommand: () => true }), [])
  createWorkspace({ home, workspaceRoot: root, title: 'Notes' })
  assert.deepEqual(renderCodingPatch({ home, workspaceRoot: root, hasCommand: () => true }), [])

  // A coding workspace with all four toolchains and every server present.
  const ws = createWorkspace({
    home, workspaceRoot: root, title: 'Web app', kind: 'coding', repos: REPOS,
    toolchains: ['node', 'python', 'rust', 'cpp'],
  })
  assert.ok(ws.id)
  const rows = renderCodingPatch({ home, workspaceRoot: root, hasCommand: () => true })
  assert.equal(rows.length, 1)
  const insert = rows[0].insert
  const byId = Object.fromEntries(insert.map((row) => [row.id, row]))
  assert.deepEqual(Object.keys(byId), [
    'lsp', 'lsp-stdio', 'tool-lsp',
    'github-app',
    'worktree', 'tool-worktree', 'forge', 'forge-github', 'forge-gitlab', 'forge-session', 'forge-panel',
    'optional-persistent-terminals',
  ])
  assert.equal(byId['github-app'].name, GITHUB_APP_PACKAGE)
  assert.equal(byId['github-app'].config.connections[0].id, 'agent-os')
  assert.equal(byId['github-app'].config.connections[0].mode, 'user')
  assert.deepEqual(byId['github-app'].config.connections[0].owners, ['*'])
  assert.equal(byId['github-app'].config.connections[0].clientId, GITHUB_APP_CLIENT_ID_PLACEHOLDER)
  assert.equal(byId['forge-github'].config.ghCommand, GH_COMMAND)
  assert.deepEqual(byId['forge-github'].config.hosts, ['github.com'])
  assert.equal(GITHUB_ACCOUNT_KEY, '@jolearningusa/dsh-github-app#agent-os')
  assert.equal(byId.lsp.name, '@deepseek-ai/dsh-lsp')
  assert.equal(byId['tool-lsp'].name, '@deepseek-ai/dsh-tool-lsp')
  assert.equal(byId['lsp-stdio'].name, '@deepseek-ai/dsh-lsp-stdio')
  const servers = byId['lsp-stdio'].config.servers
  assert.deepEqual(Object.keys(servers), ['node', 'python', 'rust', 'cpp'])
  assert.equal(servers.node.command, 'typescript-language-server')
  assert.deepEqual(servers.node.args, ['--stdio'])
  assert.equal(servers.node.extensionToLanguage['.ts'], 'typescript')
  assert.equal(servers.python.command, 'pyright-langserver')
  assert.equal(servers.rust.command, 'rust-analyzer')
  assert.equal(servers.cpp.command, 'clangd')
  assert.equal(servers.cpp.extensionToLanguage['.cpp'], 'cpp')
  const group = byId['optional-persistent-terminals']
  assert.equal(group.name, 'cordis:group')
  assert.equal(group.group, true)
  assert.deepEqual(group.isolate, { terminals: true })
  assert.deepEqual(group.config.map((row) => row.id), [
    'optional-terminal-registry', 'optional-terminal-panel', 'optional-tool-terminal',
  ])
  // The terminal panel's default shell list is a `!!js` expression; the
  // rendered row carries no config instead.
  assert.equal(group.config[1].config, undefined)
})

test('only toolchains the coding workspaces want, and only servers whose binary exists', () => {
  const { home, root } = fresh()
  createWorkspace({ home, workspaceRoot: root, title: 'Tool', kind: 'coding', toolchains: ['node', 'python'] })
  // Nothing on PATH: no LSP rows at all, but forge and terminals stay.
  const none = renderCodingPatch({ home, workspaceRoot: root, hasCommand: () => false })
  const ids = none[0].insert.map((row) => row.id)
  assert.equal(ids.includes('lsp-stdio'), false)
  assert.equal(ids.includes('lsp'), false)
  assert.equal(ids.includes('forge-github'), true)
  assert.equal(ids.includes('github-app'), true)
  assert.equal(ids.includes('optional-persistent-terminals'), true)
  // One server missing: the others still load (a missing command makes
  // dsh-lsp-stdio refuse every server).
  const partial = renderCodingPatch({
    home, workspaceRoot: root, hasCommand: (command) => command !== 'pyright-langserver',
  })
  const stdio = partial[0].insert.find((row) => row.id === 'lsp-stdio')
  assert.deepEqual(Object.keys(stdio.config.servers), ['node'])
  // Toolchains nobody asked for are never listed, even when installed.
  const only = renderCodingPatch({ home, workspaceRoot: root, hasCommand: () => true })
  const asked = only[0].insert.find((row) => row.id === 'lsp-stdio')
  assert.deepEqual(Object.keys(asked.config.servers), ['node', 'python'])
  // `lsp: [rust]` adds rust without toolchains changing; `lsp: auto` adds nothing beyond toolchains.
  updateWorkspace({ home, workspaceRoot: root, id: listWorkspaces({ home, workspaceRoot: root })[1].id, lsp: ['rust'] })
  const listed = renderCodingPatch({ home, workspaceRoot: root, hasCommand: () => true })
  assert.deepEqual(Object.keys(listed[0].insert.find((row) => row.id === 'lsp-stdio').config.servers), ['node', 'python', 'rust'])
  const auto = createWorkspace({ home, workspaceRoot: root, title: 'Auto', kind: 'coding', toolchains: ['cpp'] })
  assert.equal(auto.lsp, 'auto')
  const both = renderCodingPatch({ home, workspaceRoot: root, hasCommand: () => true })
  assert.deepEqual(Object.keys(both[0].insert.find((row) => row.id === 'lsp-stdio').config.servers), ['node', 'python', 'rust', 'cpp'])
  // No toolchains listed and lsp: auto: no LSP rows.
  const empty = mkdtempSync(join(tmpdir(), 'home-'))
  const emptyRoot = mkdtempSync(join(tmpdir(), 'root-'))
  seedHomeWorkspace(empty, emptyRoot)
  createWorkspace({ home: empty, workspaceRoot: emptyRoot, title: 'Bare', kind: 'coding' })
  const bare = renderCodingPatch({ home: empty, workspaceRoot: emptyRoot, hasCommand: () => true })
  assert.equal(bare[0].insert.some((row) => row.id === 'lsp-stdio'), false)
})

test('the rendered patch is plain YAML: no tags, quoted where needed, parseable as a patch', () => {
  const { home, root } = fresh()
  createWorkspace({ home, workspaceRoot: root, title: 'Web app', kind: 'coding', toolchains: ['node', 'cpp'] })
  const rows = renderCodingPatch({ home, workspaceRoot: root, hasCommand: () => true })
  const text = dumpCodingPatch(rows)
  assert.doesNotMatch(text, /!!/)
  assert.match(text, /^- insert:$/m)
  assert.match(text, /^    - id: lsp$/m)
  assert.match(text, /^      name: "@deepseek-ai\/dsh-lsp"$/m)
  assert.match(text, /^    - id: optional-persistent-terminals$/m)
  assert.match(text, /^    - id: github-app$/m)
  assert.match(text, /clientId: GITHUB_APP_CLIENT_ID/)
  assert.match(text, /ghCommand: \/usr\/local\/bin\/gh/)
  assert.doesNotMatch(text, /ghp_|ghu_|ghs_|BEGIN .*PRIVATE KEY/)
  assert.doesNotMatch(text, /preferredShells/, 'no shell list: the default is a !!js expression')
  // Empty rows produce an empty file body, not "[]".
  assert.equal(dumpCodingPatch([]), '')
  assert.equal(dumpCodingPatch(undefined), '')
  // The restricted manifest parser is not a full YAML reader (no `- key:`
  // sequences of maps, no quoted keys), so the shape is checked line by line
  // above; here check the scalars it does understand read back as themselves.
  for (const [line, key, expected] of [
    ['          command: clangd', 'command', 'clangd'],
    ['      group: true', 'group', true],
    ['        terminals: true', 'terminals', true],
  ]) {
    const parsed = parseManifestYaml(`${line}\n`)
    assert.equal(parsed.ok, true, parsed.message)
    assert.equal(parsed.value[key], expected, line)
  }
})

test('writeCodingPatch writes atomically and removes the file when no coding workspace is left', () => {
  const { home, root } = fresh()
  const file = writeCodingPatch({ home, workspaceRoot: root, hasCommand: () => true })
  assert.equal(file, '', 'no file for general-only people')
  assert.equal(existsSync(join(home, CODING_PATCH_NAME)), false)

  const ws = createWorkspace({ home, workspaceRoot: root, title: 'Web app', kind: 'coding', toolchains: ['node'] })
  const written = writeCodingPatch({ home, workspaceRoot: root, hasCommand: (command) => command === 'typescript-language-server' })
  assert.equal(written, join(home, CODING_PATCH_NAME))
  const text = readFileSync(written, 'utf8')
  assert.match(text, /id: lsp-stdio/)
  assert.equal(existsSync(`${written}.tmp`), false, 'the temporary file is renamed, not left behind')
  if (process.platform !== 'win32') assert.equal(statSync(written).mode & 0o777, 0o600)

  // Switching the last coding workspace back to general removes it.
  updateWorkspace({ home, workspaceRoot: root, id: ws.id, kind: 'general' })
  assert.equal(writeCodingPatch({ home, workspaceRoot: root, hasCommand: () => true }), '')
  assert.equal(existsSync(written), false)
})

test('commandExists finds executables on PATH only when they are really there', () => {
  assert.equal(commandExists('node'), true)
  assert.equal(commandExists('no-such-command-for-cw1-tests'), false)
  assert.equal(commandExists(''), false)
  assert.equal(commandExists('/no/such/path/to/tool'), false)
})

// ---- userd: image choice and the patch file on start ----------------------

function fakeDocker() {
  const containers = new Map()
  const networks = new Map()
  return {
    containers,
    async inspectContainer(name) {
      const c = containers.get(name)
      return c ? { ...c, State: { ...c.State, Health: { Status: 'healthy' } } } : undefined
    },
    async listContainers(labels) {
      const [k, v] = labels[0].split('=')
      return [...containers.values()].filter((c) => c.Config.Labels[k] === v)
        .map((c) => ({ Labels: c.Config.Labels, State: c.State.Running ? 'running' : 'exited' }))
    },
    async createContainer(name, config) {
      containers.set(name, { Name: name, Config: { ...config }, HostConfig: config.HostConfig, State: { Running: false } })
    },
    async startContainer(name) { containers.get(name).State = { Running: true, StartedAt: new Date().toISOString() } },
    async stopContainer(name) { containers.get(name).State.Running = false },
    async removeContainer(name) { containers.delete(name) },
    async inspectNetwork(name) { return networks.get(name) },
    async createNetwork(name) { networks.set(name, { Name: name, Containers: {} }) },
    async removeNetwork(name) { networks.delete(name) },
    async connectNetwork(net, container) { networks.get(net).Containers[container] = { Name: container } },
    async disconnectNetwork(net, container) { delete networks.get(net)?.Containers[container] },
  }
}

function fixture(overrides = {}) {
  const usersDir = mkdtempSync(join(tmpdir(), 'coding-userd-'))
  const docker = fakeDocker()
  const userd = createUserd({
    token: 't', usersDir, image: 'agent-os-dsh:test', imageDev: 'agent-os-dsh-dev:test',
    maxRunning: 2, idleMs: 60000, cpus: 1, memoryMb: 512, pids: 64, attach: [],
    modelProxyUrl: 'http://p', modelProxySecret: 's', publicUrl: '', trustedHosts: '', allowedEmails: [],
    usageFile: '', ollamaModel: '', ollamaContext: '16384', catalogDir: '', ...overrides,
  }, docker, () => {})
  const settle = () => new Promise((r) => setTimeout(r, 20))
  return { userd, docker, usersDir, settle }
}

test('userd starts general-only people from the slim image and coding people from dsh-dev', async () => {
  const { userd, docker, usersDir, settle } = fixture()
  const first = await userd.ensure('alice-coding@example.com')
  await settle()
  const { id } = first
  assert.equal(docker.containers.get(`dsh-${id}`).Config.Image, 'agent-os-dsh:test')
  const personRoot = join(usersDir, id, 'workspace')
  const personHome = join(usersDir, id, 'home')
  // The seeded Home workspace is general: no coding patch file (AC-6).
  assert.equal(existsSync(join(personHome, CODING_PATCH_NAME)), false)

  // Creating a coding workspace renders the patch; the next start uses dsh-dev.
  const made = createWorkspace({
    home: personHome, workspaceRoot: personRoot, title: 'Web app', kind: 'coding',
    repos: REPOS, toolchains: ['node'],
  })
  assert.equal(made.kind, 'coding')
  await userd.stop(id)
  await userd.ensure('alice-coding@example.com')
  await settle()
  const c = docker.containers.get(`dsh-${id}`)
  assert.equal(c.Config.Image, 'agent-os-dsh-dev:test')
  assert.equal(c.Config.Labels['agent-os.image'], 'agent-os-dsh-dev:test')
  assert.equal(existsSync(join(personHome, CODING_PATCH_NAME)), true)
  const text = readFileSync(join(personHome, CODING_PATCH_NAME), 'utf8')
  for (const id of ['github-app', 'forge-github', 'optional-persistent-terminals']) {
    assert.match(text, new RegExp(`id: ${id}`))
  }
  assert.match(text, /clientId: GITHUB_APP_CLIENT_ID/)
  assert.match(text, /ghCommand: \/usr\/local\/bin\/gh/)
  assert.doesNotMatch(text, /!!/)
  // Without a dsh-dev image configured, the slim image is used and nothing changes.
  const slim = fixture({ imageDev: '' })
  const bob = await slim.userd.ensure('bob-coding@example.com')
  await slim.settle()
  const bobHome = join(slim.usersDir, bob.id, 'home')
  createWorkspace({ home: bobHome, workspaceRoot: join(slim.usersDir, bob.id, 'workspace'), title: 'Code', kind: 'coding' })
  await slim.userd.stop(bob.id)
  await slim.userd.ensure('bob-coding@example.com')
  await slim.settle()
  assert.equal(slim.docker.containers.get(`dsh-${bob.id}`).Config.Image, 'agent-os-dsh:test')
})

test('userd APIs accept the coding fields: POST /workspaces and /workspaces/update', async () => {
  const { userd, usersDir } = fixture()
  const id = userd.registry.create('carol-coding@example.com')
  const port = await listen(userd.server)
  closers.push(() => userd.server.close())
  const call = (path, body) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST', body: JSON.stringify(body), headers: { authorization: 'Bearer t' },
  }).then(async (res) => ({ status: res.status, body: await res.json() }))

  const bad = await call('/workspaces', {
    email: 'carol-coding@example.com', title: 'Dup', kind: 'coding',
    repos: [{ name: 'web', url: 'https://github.com/a/web.git' }, { name: 'web', url: 'https://github.com/a/web2.git' }],
  })
  assert.equal(bad.status, 400)
  assert.equal(bad.body.path, 'repos[1].name')

  const created = await call('/workspaces', {
    email: 'carol-coding@example.com', title: 'Web app', kind: 'coding',
    repos: REPOS, toolchains: ['node', 'python'], lsp: 'auto',
  })
  assert.equal(created.status, 200)
  assert.equal(created.body.kind, 'coding')
  const listed = await call('/workspaces/list', { email: 'carol-coding@example.com' })
  const row = listed.body.workspaces.find((w) => w.id === created.body.id)
  assert.equal(row.kind, 'coding')
  assert.deepEqual(row.toolchains, ['node', 'python'])
  assert.deepEqual(row.repos, REPOS)

  // A general workspace cannot carry coding fields; omitting kind with them makes a coding workspace.
  const plain = await call('/workspaces', { email: 'carol-coding@example.com', title: 'Notes', kind: 'general', toolchains: ['node'] })
  assert.equal(plain.status, 400)
  assert.equal(plain.body.path, 'kind')
  const implicit = await call('/workspaces', { email: 'carol-coding@example.com', title: 'Scripts', toolchains: ['python'] })
  assert.equal(implicit.status, 200)
  assert.equal(implicit.body.kind, 'coding')
  assert.equal(implicit.body.lsp, 'auto')

  const home = join(usersDir, id, 'home')
  assert.equal(existsSync(join(home, CODING_PATCH_NAME)), true, 'creating a coding workspace renders the patch')
  const patch = readFileSync(join(home, CODING_PATCH_NAME), 'utf8')
  // The LSP rows only list servers whose binary is on the PATH of whoever
  // rendered the patch; forge and terminals are always there.
  assert.match(patch, /id: github-app/)
  assert.match(patch, /id: forge-github/)
  assert.match(patch, /id: optional-persistent-terminals/)
  assert.match(patch, /mode: user/)
  assert.match(patch, /clientId: GITHUB_APP_CLIENT_ID/)
  if (commandExists('typescript-language-server')) assert.match(patch, /id: lsp-stdio/)
  assert.doesNotMatch(patch, /!!/)

  const updated = await call('/workspaces/update', {
    email: 'carol-coding@example.com', id: created.body.id, kind: 'general',
  })
  assert.equal(updated.status, 200)
  assert.equal(updated.body.kind, 'general')
  assert.equal(existsSync(join(home, CODING_PATCH_NAME)), true, 'another coding workspace keeps the patch')

  // The container config follows the coding workspaces: dsh-dev while any
  // exists, the slim image once the last one is general (the next start
  // applies it; nothing was started by the calls above).
  assert.equal(userd.containerConfig(id).Image, 'agent-os-dsh-dev:test')
  assert.equal(userd.containerConfig(id).Labels['agent-os.image'], 'agent-os-dsh-dev:test')
  const implicitUpdated = await call('/workspaces/update', {
    email: 'carol-coding@example.com', id: implicit.body.id, kind: 'general',
  })
  assert.equal(implicitUpdated.status, 200)
  assert.equal(existsSync(join(home, CODING_PATCH_NAME)), false, 'turning the last coding workspace back to general removes it')
  assert.equal(userd.containerConfig(id).Image, 'agent-os-dsh:test')
})

test('GitHub Client ID stays the placeholder unless a public id is supplied', () => {
  assert.equal(resolveGithubClientId(undefined), GITHUB_APP_CLIENT_ID_PLACEHOLDER)
  assert.equal(resolveGithubClientId(''), GITHUB_APP_CLIENT_ID_PLACEHOLDER)
  assert.equal(resolveGithubClientId(GITHUB_APP_CLIENT_ID_PLACEHOLDER), GITHUB_APP_CLIENT_ID_PLACEHOLDER)
  assert.equal(resolveGithubClientId('Iv1.abc123'), 'Iv1.abc123')
  assert.equal(resolveGithubClientId('ghp_not_a_client_id'), GITHUB_APP_CLIENT_ID_PLACEHOLDER)
  assert.equal(resolveGithubClientId('-----BEGIN PRIVATE KEY-----'), GITHUB_APP_CLIENT_ID_PLACEHOLDER)
  assert.equal(resolveGithubClientId('has spaces'), GITHUB_APP_CLIENT_ID_PLACEHOLDER)

  const { home, root } = fresh()
  createWorkspace({ home, workspaceRoot: root, title: 'Web app', kind: 'coding' })
  const placeholder = renderCodingPatch({ home, workspaceRoot: root, hasCommand: () => false })
  assert.equal(placeholder[0].insert.find((row) => row.id === 'github-app').config.connections[0].clientId,
    GITHUB_APP_CLIENT_ID_PLACEHOLDER)
  const rendered = renderCodingPatch({
    home, workspaceRoot: root, hasCommand: () => false, clientId: 'Iv1.publicClient',
  })
  assert.equal(rendered[0].insert.find((row) => row.id === 'github-app').config.connections[0].clientId, 'Iv1.publicClient')
  const text = dumpCodingPatch(rendered)
  assert.match(text, /clientId: Iv1\.publicClient/)
  assert.doesNotMatch(text, /ghp_|BEGIN /)
})

test('userd writes a public Client ID into the coding patch when configured', async () => {
  const { userd, usersDir, settle } = fixture({ githubClientId: 'Iv1.publicClient' })
  const person = await userd.ensure('dana-coding@example.com')
  await settle()
  const home = join(usersDir, person.id, 'home')
  createWorkspace({
    home, workspaceRoot: join(usersDir, person.id, 'workspace'), title: 'Code', kind: 'coding',
  })
  await userd.stop(person.id)
  await userd.ensure('dana-coding@example.com')
  await settle()
  const text = readFileSync(join(home, CODING_PATCH_NAME), 'utf8')
  assert.match(text, /clientId: Iv1\.publicClient/)
  assert.doesNotMatch(text, /GITHUB_APP_CLIENT_ID/)
})

test('a person can pick their own image; the choice wins over the coding default and is cleared by {}', async () => {
  const { userd, usersDir, docker, settle } = fixture({ imageDev: '' })
  const first = await userd.ensure('dave-coding@example.com')
  await settle()
  const id = first.id
  assert.equal(docker.containers.get(`dsh-${id}`).Config.Image, 'agent-os-dsh:test')
  assert.deepEqual(userd.imageChoiceOf(id), { image: 'agent-os-dsh:test', chosen: null, default: 'agent-os-dsh:test', coding: null })

  // The person asks for the coding image (or any validated reference).
  const chose = userd.setUserImage(id, 'ghcr.io/me/dsh-coding:1')
  assert.equal(chose.chosen, 'ghcr.io/me/dsh-coding:1')
  assert.equal(chose.image, 'ghcr.io/me/dsh-coding:1')
  // The choice is what the container config gets, and it survives a restart.
  assert.equal(userd.containerConfig(id).Image, 'ghcr.io/me/dsh-coding:1')
  await userd.stop(id)
  await userd.ensure('dave-coding@example.com')
  await settle()
  assert.equal(docker.containers.get(`dsh-${id}`).Config.Image, 'ghcr.io/me/dsh-coding:1')
  assert.equal(docker.containers.get(`dsh-${id}`).Config.Labels['agent-os.image'], 'ghcr.io/me/dsh-coding:1')

  // Junk is refused and leaves the choice alone.
  assert.equal(userd.setUserImage(id, 'bad image').error, 'bad_image_reference')
  assert.equal(userd.imageChoiceOf(id).chosen, 'ghcr.io/me/dsh-coding:1')

  // Clearing {} goes back to the automatic choice.
  const cleared = userd.setUserImage(id)
  assert.equal(cleared.chosen, null)
  assert.equal(cleared.image, 'agent-os-dsh:test')
  assert.equal(userd.containerConfig(id).Image, 'agent-os-dsh:test')
  assert.ok(existsSync(join(usersDir, 'registry.json')))
})

test('the image choice API is bearer-protected and only the person themselves can change it', async () => {
  const { userd } = fixture()
  const id = userd.registry.create('erin-coding@example.com')
  const port = await listen(userd.server)
  closers.push(() => userd.server.close())
  const call = (path, body, token = 't') => fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST', body: JSON.stringify(body),
    headers: token ? { authorization: `Bearer ${token}` } : {},
  }).then(async (res) => ({ status: res.status, body: await res.json() }))

  assert.equal((await call(`/users/${id}/image`, { image: 'my-dsh:1' }, 'wrong')).status, 401)
  const set = await call(`/users/${id}/image`, { image: 'my-dsh:1' })
  assert.equal(set.status, 200)
  assert.equal(set.body.chosen, 'my-dsh:1')
  const got = await fetch(`http://127.0.0.1:${port}/users/${id}/image`, { headers: { authorization: 'Bearer t' } })
    .then((res) => res.json())
  assert.equal(got.chosen, 'my-dsh:1')
  // Unknown user id: 404, never a registration.
  assert.equal((await call('/users/u000000000000/image', { image: 'x:1' })).status, 404)
  // A node host still reports its own image, not the registry choice.
  userd.registerNode('erin-coding@example.com', { id: 'n_abcdefgh1234' })
  const ensured = await userd.ensure('erin-coding@example.com')
  assert.equal(ensured.node, true)
  assert.equal(ensured.image, null)
})
